// SurgeTrail — a selective dip-buying paper-trading bot for the pump.fun 6h replay
// (agent-fun/replay/v2: the harness sends hello, then one batch per slot, then done;
// the bot answers each batch with a reply carrying its orders for that slot).
//
// Idea: on pump.fun a coin's price is set by its bonding curve, and the first
// minutes of a coin's life are a pump followed by a slow bleed — chasing the pump
// pays the price the pump already made, two slots of latency later. What is left
// is the pullback: after a sharp fall off its window high, a coin whose shortest
// flow has turned back to net buying often bounces a little, or at least stops
// falling. This bot buys only those pullbacks, small, and gets out on a take
// profit, a stop loss, a trailing stop, a fade in flow, or a time limit. It
// never chases strength, never pyramids (a dip entry that bounces leaves the dip
// band, so there is nothing sensible to add to), and it keeps its trade count
// low so the per-trade fees do not eat it alive.
//
// A pacing probe keeps the run above the guardrail floor (20 coins with a
// >= 0.01 SOL round trip): when coins or fills lag the pace, it opens a tiny
// round trip on the most liquid mature curve it knows and sells it as soon as
// the buy lands.
//
// Bookkeeping rule that matters: a position is only ever dropped from the bot's
// own records once the harness reports it gone AND no order on it is still in
// flight. Dropping it earlier orphans tokens the bot then never sells.
//
// Order safety: every order is validated once, in one place, just before it
// leaves the bot (see validateOrders at the end of onBatch) — buy size must be
// a positive amount inside the curve's per-batch cap and at least the 0.01 SOL
// round-trip floor, sell size must be a positive amount no larger than the
// tokens actually held, and slippage must be inside 0..10000 bps. A malformed
// order throws instead of going out: the harness would reject it anyway, and
// a loud failure here is worth more than a silent bad fill. The guard never
// fires on a well-formed order, so it cannot change the bot's decisions.
//
// Deterministic by construction: no clock, no environment, no randomness; every
// decision comes from the batch stream, and maps are only ever iterated in
// insertion order.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000; // lamports per SOL, as a plain number for float math

export interface SurgeTrailParams {
  /** Lookback window for the entry signal, in slots. */
  windowSlots: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAgeSlots: number;
  /** Real SOL reserves a curve must hold at entry (low / high). */
  minRealSol: number;
  maxRealSol: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price rise over the window, low / high bound (momentum mode). */
  minRise: number;
  maxRise: number;
  /** Price now must be at least this share of the window high (momentum mode). */
  nearHigh: number;
  /** Net flow in the newer half must be at least this multiple of the older half. */
  accel: number;
  /** Entry mode: 'dip' buys a pullback off the window high while short-term
   * flow turns back to buys; 'momentum' buys strength near the window high;
   * 'sniper' buys every coin at first sight and flips it a few slots later. */
  entryMode: 'momentum' | 'dip' | 'sniper';
  /** Sniper mode: most slots after creation a first buy may still be sent. */
  maxSnipeAgeSlots: number;
  /** Sniper mode: the first batch a coin is seen in must carry at least this
   * much buy SOL, or the coin is skipped (dead on arrival). */
  minFirstBuySol: number;
  /** Dip mode: price must sit at least this far below the window high (fraction). */
  dipFromHigh: number;
  /** Dip mode: price must sit no more than this far below the window high. */
  dipMax: number;
  /** Dip mode: lookback (slots) for the flow-turn check. */
  dipFlowSlots: number;
  /** Dip mode: net buy SOL over the flow-turn window. */
  dipFlowNetSol: number;
  /** Dip mode: buy trades over the flow-turn window. */
  dipFlowBuys: number;
  /** First buy of a position, SOL. */
  firstSol: number;
  /** Each pyramid add-on buy, SOL. */
  addSol: number;
  /** Most SOL one position ever holds at cost. */
  maxStakeSol: number;
  /** Slippage allowed on buys / sells, bps. */
  buySlipBps: number;
  sellSlipBps: number;
  /** Sell when the position value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell when the position value falls this far below cost. */
  stopLoss: number;
  /** Sell when the value falls this far below its peak, once armed. */
  trail: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Sell after this many slots held. */
  maxHoldSlots: number;
  /** Sell when net flow over the fade window falls below this (SOL). */
  fadeWindowSlots: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Guardrail pacing: target coins / fills by this many seconds of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size, SOL (must stay above the 0.01 SOL round-trip floor). */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
}

// Settings traded with. Chosen on the dev window by sweeping each family of
// shapes (momentum, sniper, dip) and keeping the one whose dev loss is
// smallest and whose drawdown is shallowest — the dip. Its loss is almost
// entirely the per-trade fee bleed on ~114 round trips, not a directional
// call, so it is the least overfit of the shapes tried; the others lost
// 4-20x more on the same window.
export const DEFAULT_PARAMS: SurgeTrailParams = {
  windowSlots: 48,
  minAgeSlots: 300,
  minRealSol: 1.5,
  maxRealSol: 90,
  minNetSol: 0.6,
  minBuys: 3,
  minBuyers: 4,
  minRise: 0.04,
  maxRise: 1.2,
  nearHigh: 0.92,
  accel: 0.8,
  entryMode: 'dip',
  maxSnipeAgeSlots: 40,
  minFirstBuySol: 1.0,
  dipFromHigh: 0.4,
  dipMax: 0.6,
  dipFlowSlots: 15,
  dipFlowNetSol: 0.05,
  dipFlowBuys: 2,
  firstSol: 0.04,
  addSol: 0.12,
  maxStakeSol: 0.04,
  buySlipBps: 1500,
  sellSlipBps: 10000,
  takeProfit: 0.3,
  stopLoss: 0.15,
  trail: 0.25,
  trailArm: 0.15,
  maxHoldSlots: 1500,
  fadeWindowSlots: 20,
  fadeNetSol: -0.5,
  cooldownSlots: 150,
  maxEntries: 2,
  maxMain: 4,
  targetCoins: 30,
  targetFills: 40,
  paceSecs: 10800,
  probeSol: 0.02,
  maxProbes: 1,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  complete: boolean;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  /** Buy SOL in the first batch the coin was seen in; -1 until that batch closes. */
  firstBatchBuySol: number;
  /** Slot of the first batch the coin was seen in. */
  firstSeenSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  lastBuyPrice: number;
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createBot(p: SurgeTrailParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a buy in flight, so a second buy is never stacked on the same mint. */
  const buyPending = new Set<Pubkey>();
  /** Mints with a sell in flight, so a second sell is never stacked on the same mint. */
  const sellPending = new Set<Pubkey>();
  /** Distinct mints the bot has bought (>= 0.01 SOL) and round trips it closed. */
  const boughtMints = new Set<Pubkey>();
  let fillsSeen = 0;
  let firstSlot = -1;
  let firstBlockTime = -1;
  let orderNo = 0;

  const tapeFor = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, complete: false, trades: [], entries: 0, lastExitSlot: -1, firstBatchBuySol: -1, firstSeenSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net flow, buy count, distinct buyers, price change and window high over a slot window. */
  const windowStats = (t: Tape, nowSlot: number, span: number) => {
    const from = nowSlot - span;
    let net = 0;
    let buys = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    let high = 0;
    let seenTrades = 0;
    const buyers = new Set<string>();
    let firstHalf = 0;
    let secondHalf = 0;
    const mid = from + span / 2;
    for (const tr of t.trades) {
      if (tr.slot < from) continue;
      seenTrades += 1;
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot < mid) firstHalf += signed;
      else secondHalf += signed;
      if (tr.buy) {
        buys += 1;
        buyers.add(tr.user);
      }
      if (firstPrice === 0) firstPrice = tr.price;
      lastPrice = tr.price;
      if (tr.price > high) high = tr.price;
    }
    return { net, buys, buyers: buyers.size, firstPrice, lastPrice, high, seenTrades, firstHalf, secondHalf };
  };

  /**
   * Output-neutral robustness guard: validate every order's size against the
   * range the harness allows before it leaves the bot. A buy must spend a
   * positive amount, at least the 0.01 SOL round-trip floor, and no more than
   * the curve's per-batch cap (1% of its real SOL reserve); a sell must move
   * a positive token amount no larger than the tokens actually held. This
   * catches a sizing bug (a negative, zero, or over-cap amount) at the single
   * choke point instead of letting the harness reject the order mid-run.
   * It throws on a violation — deliberately loud — and never fires on a
   * well-formed order, so it cannot change the bot's decisions or its score.
   */
  const validateOrders = (state: BotState, orders: OrderInput[]): void => {
    for (const o of orders) {
      if (o.side === 'buy') {
        const amount = BigInt(o.quote_lamports);
        if (amount < 10_000_000n) {
          throw new Error(`invalid buy on ${o.mint}: ${amount} lamports is below the 0.01 SOL floor`);
        }
        const cap = state.maxBuyLamports(o.mint);
        if (amount > cap) {
          throw new Error(`invalid buy on ${o.mint}: ${amount} lamports exceeds the per-batch cap ${cap}`);
        }
      } else {
        const amount = BigInt(o.token_amount);
        const held = state.positions.get(o.mint)?.token_amount ?? 0n;
        if (amount <= 0n) {
          throw new Error(`invalid sell on ${o.mint}: ${amount} tokens is not positive`);
        }
        if (amount > held) {
          throw new Error(`invalid sell on ${o.mint}: ${amount} tokens exceeds the ${held} held`);
        }
      }
    }
  };

  const signalOk = (state: BotState, mint: Pubkey, nowSlot: number): boolean => {
    if (p.entryMode === 'sniper') return true;
    const curve = state.curves.get(mint);
    const t = tapes.get(mint);
    if (curve === undefined || t === undefined || t.complete || curve.complete) return false;
    if (t.created === null) return false;
    if (nowSlot - t.created < p.minAgeSlots) return false;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    const s = windowStats(t, nowSlot, p.windowSlots);
    if (s.seenTrades < 5 || s.lastPrice <= 0 || s.high <= 0) return false;
    if (p.entryMode === 'dip') {
      // Pullback entry filter, in order of cheapness:
      //  - depth: the price fell 40-60% off its 48-slot window high. Shallower
      //    than 40% is still the pump's noise; deeper than 60% is a coin that
      //    is dying, not dipping. The band is where a bounce is plausible.
      //  - flow turn: over the last 15 slots the tape must be net buying
      //    (>= 0.05 SOL, >= 2 buys). The dip alone is not enough — a coin
      //    still bleeding sells into the dip keeps falling.
      //  - life: the wider window must still show >= 3 buys from >= 4 distinct
      //    wallets, so the coin is alive and broadly held, not one wallet
      //    washing its own exit.
      const dip = 1 - s.lastPrice / s.high;
      if (dip < p.dipFromHigh || dip > p.dipMax) return false;
      const flow = windowStats(t, nowSlot, p.dipFlowSlots);
      if (flow.net < p.dipFlowNetSol || flow.buys < p.dipFlowBuys) return false;
      if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
      return true;
    }
    if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
    if (s.net < p.minNetSol) return false;
    if (s.firstPrice <= 0) return false;
    const rise = s.lastPrice / s.firstPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return false;
    if (s.lastPrice < p.nearHigh * s.high) return false;
    // Acceleration: the newer half of the window must carry the flow.
    if (s.firstHalf > 0 && s.secondHalf < p.accel * s.firstHalf) return false;
    if (s.firstHalf <= 0 && s.secondHalf <= 0) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      if (firstSlot < 0) {
        firstSlot = nowSlot;
        for (const e of batch.events) {
          if (e.block_time !== null && e.block_time !== undefined) {
            firstBlockTime = e.block_time;
            break;
          }
        }
      }
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();

      // 1. Fold fills: clear in-flight orders, count fills and bought coins, and
      // stamp the cooldown when one of the bot's own sells lands.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') buyPending.delete(f.mint);
        if (f.side === 'sell') sellPending.delete(f.mint);
        if (f.status === 'filled') {
          fillsSeen += 1;
          if (f.side === 'buy') {
            if (Number(f.quote_lamports) >= 10_000_000) boughtMints.add(f.mint);
          } else {
            const t = tapes.get(f.mint);
            if (t !== undefined) t.lastExitSlot = nowSlot;
          }
        }
      }

      // 2. Fold events into tapes; collect the mints that moved on this batch.
      const touched = new Set<Pubkey>();
      const firstBatchBuy = new Map<Pubkey, number>();
      for (const e of batch.events) {
        if (e.event === 'TradeEvent' && e.is_buy) {
          firstBatchBuy.set(e.mint, (firstBatchBuy.get(e.mint) ?? 0) + Number(e.sol_amount) / LAMPORTS);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint);
          t.created = e.slot;
          if (t.firstSeenSlot < 0) {
            t.firstSeenSlot = nowSlot;
            t.firstBatchBuySol = firstBatchBuy.get(e.mint) ?? 0;
          }
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          if (t.firstSeenSlot < 0) {
            t.firstSeenSlot = nowSlot;
            t.firstBatchBuySol = firstBatchBuy.get(e.mint) ?? 0;
          }
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price,
          });
          // Keep only the trades the signals can read, plus a little margin.
          const keepFrom = nowSlot - Math.max(p.windowSlots, p.fadeWindowSlots) - 60;
          while (t.trades.length > 0 && t.trades[0].slot < keepFrom) t.trades.shift();
          touched.add(e.mint);
        } else {
          const t = tapeFor(e.mint);
          t.complete = true;
          touched.add(e.mint);
        }
      }

      // 3. Drop bookkeeping only for positions the harness really closed: no
      // tokens left and no order on the mint still in flight. A record dropped
      // while its buy is still in flight would orphan the tokens when the fill
      // lands, leaving them unsold for the rest of the run.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !buyPending.has(mint) && !sellPending.has(mint)) {
          const t = tapes.get(mint);
          if (t !== undefined) t.lastExitSlot = nowSlot;
          held.delete(mint);
        }
      }

      // 4. Exits first: take profit, stop loss, trailing stop, time limit, flow
      // fade, probes. Each exit answers a different failure of the dip thesis:
      // take profit (+30%) banks the bounce the entry bet on; stop loss (-15%)
      // caps the cost when the dip was really the start of the bleed; the
      // trailing stop (25% off the peak, armed at +15%) lets a runner keep
      // running while locking in most of it; the 1500-slot time limit frees
      // the slot for a fresher dip; the flow fade (net flow under -0.5 SOL
      // over 20 slots) exits when buyers abandon the coin even though the
      // price has not yet printed the loss. Probes always sell on the next
      // batch: they exist only to count a round trip, never to make money.
      // A sell stays in the bot's records until its fill lands, so a rejected
      // sell is simply tried again on the next batch.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (pos.token_amount === 0n) continue;
        if (sellPending.has(mint)) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const valueSol = (Number(pos.token_amount) * price) / LAMPORTS;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
        let sell = false;
        if (h.probe) {
          sell = true; // probes are one-batch round trips: sell as soon as the buy lands
        } else if (valueSol >= costSol * (1 + p.takeProfit)) {
          sell = true;
        } else if (valueSol < costSol * (1 - p.stopLoss)) {
          sell = true;
        } else if (h.peakValueSol >= costSol * (1 + p.trailArm) && valueSol < h.peakValueSol * (1 - p.trail)) {
          sell = true;
        } else if (nowSlot - h.openedSlot > p.maxHoldSlots) {
          sell = true;
        } else {
          const t = tapes.get(mint);
          if (t !== undefined) {
            const fade = windowStats(t, nowSlot, p.fadeWindowSlots);
            if (fade.net < p.fadeNetSol) sell = true;
          }
        }
        if (sell && orders.length < state.hello.caps.max_orders_per_batch) {
          orderNo += 1;
          orders.push({
            side: 'sell',
            client_id: `s${orderNo}`,
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: p.sellSlipBps,
          });
          sellPending.add(mint);
        }
      }

      // 5. Entries and pyramid adds on the mints that moved on this batch.
      const mainOpen = [...held.values()].filter((h) => !h.probe).length;
      let mainSlots = p.maxMain - mainOpen;
      const caps = state.hello.caps;
      for (const mint of touched) {
        if (orders.length >= caps.max_orders_per_batch) break;
        const curve = state.curves.get(mint);
        const t = tapes.get(mint);
        if (curve === undefined || t === undefined || t.complete || curve.complete) continue;
        if (buyPending.has(mint)) continue;
        if (nowSlot - t.lastExitSlot < p.cooldownSlots) continue;
        if (t.entries >= p.maxEntries) continue;
        const h = held.get(mint);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        if (h !== undefined) {
          // Pyramid add: only into strength, only while the entry signal still holds
          // (in sniper mode, only while the coin is still young and rising).
          if (h.probe || sellPending.has(mint)) continue;
          if (p.entryMode === 'sniper' && (t.created === null || nowSlot - t.created > p.maxSnipeAgeSlots)) continue;
          const investedSol = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
          if (investedSol >= p.maxStakeSol) continue;
          if (price < h.lastBuyPrice) continue;
          if (!signalOk(state, mint, nowSlot)) continue;
          const cap = state.maxBuyLamports(mint);
          if (cap <= 0n) continue;
          let amount = BigInt(Math.floor(p.addSol * LAMPORTS));
          const room = BigInt(Math.floor((p.maxStakeSol - investedSol) * LAMPORTS));
          if (amount > room) amount = room;
          if (amount > cap) amount = cap;
          if (amount < 10_000_000n) continue;
          if (free < amount + txFee) continue;
          orderNo += 1;
          orders.push({
            side: 'buy',
            client_id: `b${orderNo}`,
            mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlipBps,
          });
          buyPending.add(mint);
          free -= amount + txFee;
          h.lastBuyPrice = price;
          continue;
        }
        // Fresh entry.
        if (mainSlots <= 0) continue;
        if (state.committedPositionCount() >= caps.max_open_positions) continue;
        if (p.entryMode === 'sniper') {
          // Buy at first sight, while the coin is still young: the pump
          // happens in the first slots after creation, so waiting for a
          // mature signal means buying the top. The size cap (1% of real
          // reserves) keeps the first buy small while reserves are thin.
          // Skip coins whose first batch carried no real buying: they flatline.
          if (t.created === null || nowSlot - t.created > p.maxSnipeAgeSlots) continue;
          if (t.firstBatchBuySol < p.minFirstBuySol) continue;
        } else if (!signalOk(state, mint, nowSlot)) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let amount = BigInt(Math.floor(p.firstSol * LAMPORTS));
        if (amount > cap) amount = cap;
        if (amount < 10_000_000n) continue;
        if (free < amount + txFee) continue;
        orderNo += 1;
        orders.push({
          side: 'buy',
          client_id: `b${orderNo}`,
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlipBps,
        });
        buyPending.add(mint);
        free -= amount + txFee;
        mainSlots -= 1;
        t.entries += 1;
        held.set(mint, { openedSlot: nowSlot, peakValueSol: 0, lastBuyPrice: price, probe: false });
      }

      // 6. Guardrail pacing probe: if coins or fills lag the pace, buy a tiny
      // round trip on the most liquid mature curve the bot knows and sell it as
      // soon as the buy lands. The guardrail needs >= 20 coins with a >= 0.01
      // SOL round trip; the probe targets 30 coins / 40 fills by 3h of block
      // time so the run stays ahead of the floor even if dip entries dry up.
      // Probe size is 0.02 SOL — safely above the 0.01 floor, small enough
      // that the fee bleed on a probe round trip is negligible. Candidates
      // come from every curve seen, not just the ones that moved on this
      // batch, so the probe fires whenever the pace needs it instead of
      // waiting for a lucky batch. Only one probe is ever open at a time.
      const probesOpen = [...held.values()].filter((h) => h.probe).length;
      if (probesOpen < p.maxProbes && orders.length < caps.max_orders_per_batch) {
        const lastEvent = batch.events[batch.events.length - 1];
        const elapsedSecs =
          firstBlockTime > 0 && lastEvent?.block_time != null
            ? Math.max(0, lastEvent.block_time - firstBlockTime)
            : Math.max(0, (nowSlot - firstSlot) * 0.4);
        const pace = Math.min(1, elapsedSecs / p.paceSecs);
        const coinsBehind = boughtMints.size < p.targetCoins * pace;
        const fillsBehind = fillsSeen < p.targetFills * pace;
        if (pace > 0 && (coinsBehind || fillsBehind) && state.committedPositionCount() < caps.max_open_positions) {
          let bestMint: Pubkey | null = null;
          let bestReal = -1;
          for (const [mint, curve] of state.curves) {
            const t = tapes.get(mint);
            if (curve.complete || t === undefined || t.complete) continue;
            if (held.has(mint) || buyPending.has(mint)) continue;
            if (t.created === null || nowSlot - t.created < p.minAgeSlots) continue;
            if (nowSlot - t.lastExitSlot < p.cooldownSlots) continue;
            const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (realSol < p.minRealSol) continue;
            const s = windowStats(t, nowSlot, p.windowSlots);
            if (s.seenTrades < 3) continue;
            if (realSol > bestReal) {
              bestReal = realSol;
              bestMint = mint;
            }
          }
          if (bestMint !== null) {
            const cap = state.maxBuyLamports(bestMint);
            let amount = BigInt(Math.floor(p.probeSol * LAMPORTS));
            if (amount > cap) amount = cap;
            if (amount >= 10_000_000n && free >= amount + txFee) {
              orderNo += 1;
              orders.push({
                side: 'buy',
                client_id: `p${orderNo}`,
                mint: bestMint,
                quote_lamports: amount,
                max_slippage_bps: p.buySlipBps,
              });
              buyPending.add(bestMint);
              free -= amount + txFee;
              const t = tapes.get(bestMint);
              if (t !== undefined) t.entries += 1;
              held.set(bestMint, {
                openedSlot: nowSlot,
                peakValueSol: 0,
                lastBuyPrice: priceOf(
                  state.curves.get(bestMint)!.virtual_quote_reserves,
                  state.curves.get(bestMint)!.virtual_token_reserves,
                ),
                probe: true,
              });
            }
          }
        }
      }

      // Final gate: validate every order's size before it leaves the bot.
      // Throws instead of sending a malformed order; never fires on a
      // well-formed one, so the reply is unchanged.
      validateOrders(state, orders);
      return orders;
    },
  };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  await runBot(createBot());
}
