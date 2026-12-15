// Six-Hour Flow Surfer: a deterministic paper-trading bot for the pump.fun
// bonding-curve replay (agent-fun/replay/v2). Paper money only.
//
// Idea, in one paragraph: the final window is only six hours and the prize
// guardrail wants round trips on at least twenty different coins inside it,
// so this bot runs two tracks at once. The core track buys pullbacks: a
// mature curve (enough real SOL to matter, not near completion, past its
// first minutes) trading well below the peak it already proved it can
// reach, at the moment strong buy flow returns — several distinct buyers,
// buy volume clearly dominating sell volume, real net inflow. Core
// positions start small, scale in only while they are winning, cut at a
// fixed stop, leave if they go nowhere, and otherwise ride behind a wide
// trailing exit so the occasional moonshot pays for the many small losses.
// The breadth track keeps up to two tiny, fast filler positions rotating
// through fresh coins whenever the distinct-coin pace falls behind what a
// six-hour window demands, banking the guardrail cheaply; behind pace, the
// core entry bar also eases a little and its time stop shortens. Nothing
// here reads a clock, the environment, or a random source: decisions are a
// pure function of the batches received, so two executions produce
// byte-identical order logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = Number(LAMPORTS_PER_SOL);

// Entry selection.
const MIN_REAL_SOL = 6; // curve must already hold this much real SOL
const MAX_REAL_SOL = 50; // stay clear of the completion zone
const MIN_TRADES_SEEN = 25; // some history before trusting a curve
const MOMENTUM_LOOKBACK_SLOTS = 1500; // ~10 minutes at 0.4s slots
const MOMENTUM_MIN = -0.25; // not in freefall over the lookback
const MOMENTUM_MAX = 0.2; // ...and not already vertical
const SHORT_LOOKBACK_SLOTS = 300; // ~2 minutes
const SHORT_MIN = -0.06; // short trend not rolling over
const FLOW_WINDOW_SLOTS = 900; // ~6 minutes of flow
const FLOW_RATIO_MIN = 1.6; // buy SOL / sell SOL inside the window
const FLOW_NET_MIN_SOL = 0.4; // net inflow inside the window
const FLOW_BUYERS_MIN = 4; // distinct buyer wallets inside the window
const FLOW_BUYS_MIN = 6; // buy trades inside the window
const PEAK_DD_MIN = -0.55; // pullback from the highest price we have seen:
const PEAK_DD_MAX = -0.05; // deep enough to matter, not a dead coin
const MIN_AGE_SLOTS = 3000; // skip the first ~20 minutes of a coin's life
const MAX_AGE_SLOTS = 0; // 0 = no upper age bound; else only young coins
const NO_TRACTION_SLOTS = 3500; // 0 = off; else leave flat positions after this
const ADD_GAIN_STEP = 0.25; // scale in each time gain climbs another step
const ADD_ORDER_SOL = 0.32; // size of each scale-in, clipped by the cap
const MAX_ADDS = 3; // scale-ins per position

// Breadth filler: tiny, fast round trips on fresh coins, opened only while
// the distinct-coin pace is behind what a six-hour window demands. They
// exist to bank the guardrail cheaply, not to make money on their own.
const FILLER_ORDER_SOL = 0.03;
const FILLER_MAX_OPEN = 2;
const FILLER_TAKE_PROFIT = 0.08;
const FILLER_STOP_LOSS = -0.08;
const FILLER_MAX_HOLD_SLOTS = 2000; // ~13 minutes, then rotate

// Sizing and exits.
const TARGET_ORDER_SOL = 0.22; // per position, clipped by the size cap
const MIN_ORDER_SOL = 0.04; // below this the round trip is not worth fees
const TAKE_PROFIT = 3.0; // only a moonshot cap; the trail does the work
const STOP_LOSS = -0.1; // cut losers at -10%
const TRAIL_ARM = 0.2; // once +20% has been seen, arm the trailing exit
const TRAIL_GIVEBACK = 0.25; // exit after giving back 25% of the peak mark
const MAX_HOLD_SLOTS = 9000; // ~60 minutes, then rotate regardless
const STALE_SLOTS = 2400; // no trades for ~16 minutes: leave
const COOLDOWN_SLOTS = 9000; // before re-entering a coin we already traded
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1200;

// Breadth pacing against a six-hour final window (~54k slots).
const WINDOW_SLOTS = 54_000;
const BREADTH_TARGET = 32; // distinct round trips wanted inside the window
const FEE_BPS_ESTIMATE = 125; // protocol + creator, for valuing a position

// ------------------------------------------------------------- per-coin book

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PriceMark {
  slot: number;
  price: number;
}

interface CoinBook {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  marks: PriceMark[]; // sampled price trail, oldest first
  lastMarkSlot: number;
  flow: FlowTick[]; // recent trades inside FLOW_WINDOW_SLOTS
  flowHead: number; // prune cursor into flow
  peakPrice: number; // highest trade price seen since we started watching
}

interface OpenTrade {
  entrySlot: number; // slot the buy was decided on
  peakRatio: number; // best mark-to-cost ratio seen
  sellSent: boolean;
  adds: number; // scale-in buys sent so far
  lastAddSlot: number;
  filler: boolean; // breadth filler: small, fast exit, never scaled into
}

const books = new Map<string, CoinBook>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>(); // mints we have bought at least once
const lastExitSlot = new Map<string, number>();
let firstBatchSlot = -1;
let completedRoundTrips = 0;
const roundTripMints = new Set<string>();

function bookFor(mint: string, slot: number): CoinBook {
  let book = books.get(mint);
  if (book === undefined) {
    book = {
      firstSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      marks: [],
      lastMarkSlot: -1_000_000,
      flow: [],
      flowHead: 0,
      peakPrice: 0,
    };
    books.set(mint, book);
  }
  return book;
}

/** Price of one token unit in lamports, from the virtual reserves. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/**
 * Price recorded closest to `slot - lookback`. A coin younger than the
 * lookback has no mark that old; for it the earliest mark we saw (near its
 * launch) is the honest reference, provided we have watched it for at
 * least a few hundred slots. Null only when history is truly too short.
 */
function priceAgo(book: CoinBook, slot: number, lookback: number): number | null {
  const target = slot - lookback;
  if (book.marks.length === 0) return null;
  if (book.marks[0].slot > target) {
    return slot - book.marks[0].slot >= 300 ? book.marks[0].price : null;
  }
  let best: PriceMark | null = null;
  for (const mark of book.marks) {
    if (mark.slot > target) break;
    best = mark;
  }
  return best === null ? null : best.price;
}

interface FlowSummary {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
}

function summariseFlow(book: CoinBook, slot: number): FlowSummary {
  const cutoff = slot - FLOW_WINDOW_SLOTS;
  while (book.flowHead < book.flow.length && book.flow[book.flowHead].slot < cutoff) {
    book.flowHead += 1;
  }
  // Compact occasionally so a long run does not grow the array forever.
  if (book.flowHead > 512 && book.flowHead * 2 > book.flow.length) {
    book.flow = book.flow.slice(book.flowHead);
    book.flowHead = 0;
  }
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  const buyers = new Set<string>();
  for (let i = book.flowHead; i < book.flow.length; i += 1) {
    const tick = book.flow[i];
    if (tick.buy) {
      buySol += tick.sol;
      buys += 1;
      buyers.add(tick.user);
    } else {
      sellSol += tick.sol;
    }
  }
  return { buySol, sellSol, buys, buyers: buyers.size };
}

/**
 * What selling the whole holding would return right now, as a ratio of its
 * recorded cost. Constant-product curve math: selling t tokens into virtual
 * reserves (vq, vt) returns vq * t / (vt + t) before the curve fees.
 */
function exitRatio(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return null;
  const cost = Number(holding.cost_lamports);
  if (cost <= 0) return null;
  const tokens = Number(holding.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vq <= 0 || vt <= 0) return null;
  const gross = (vq * tokens) / (vt + tokens);
  const net = gross * (1 - FEE_BPS_ESTIMATE / 10_000);
  return net / cost;
}

// ------------------------------------------------------------------- entries

interface Candidate {
  mint: string;
  score: number;
  orderLamports: bigint;
}

/**
 * How far behind the breadth pace we are, in [0, 1]. Zero once the target
 * count of distinct round trips is banked or the six-hour window is over;
 * the entry bar only eases while this is positive.
 */
function breadthPressure(slot: number): number {
  if (firstBatchSlot < 0) return 0;
  const elapsed = slot - firstBatchSlot;
  if (elapsed <= 0 || elapsed >= WINDOW_SLOTS) return 0;
  const banked = roundTripMints.size + openTrades.size;
  if (banked >= BREADTH_TARGET) return 0;
  const wantedByNow = (BREADTH_TARGET * elapsed) / WINDOW_SLOTS;
  if (banked >= wantedByNow) return 0;
  return Math.min(1, (wantedByNow - banked) / 6);
}

function judgeCandidate(
  state: BotState,
  mint: string,
  slot: number,
  pressure: number,
): Candidate | null {
  const curve = state.curves.get(mint);
  const book = books.get(mint);
  if (curve === undefined || book === undefined || curve.complete) return null;
  if (state.positions.has(mint) || openTrades.has(mint)) return null;

  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  if (book.trades < MIN_TRADES_SEEN) return null;
  if (slot - book.lastTradeSlot > 150) return null; // must be trading now

  const exitedAt = lastExitSlot.get(mint);
  if (exitedAt !== undefined && slot - exitedAt < COOLDOWN_SLOTS) return null;

  const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;

  // A coin created inside the window must have survived its first minutes;
  // one first seen through a trade predates the window and counts as mature.
  if (curve.created_slot !== null && slot - curve.created_slot < MIN_AGE_SLOTS) return null;
  if (MAX_AGE_SLOTS > 0) {
    const born = curve.created_slot ?? book.firstSlot;
    if (slot - born > MAX_AGE_SLOTS) return null;
  }

  // The entry this bot wants is a pullback: well below the peak it already
  // proved it can reach, but not so far below that the coin looks finished.
  // Breadth pressure widens the acceptable band a little on both sides.
  if (book.peakPrice <= 0) return null;
  const drawdown = price / book.peakPrice - 1;
  if (drawdown < PEAK_DD_MIN - 0.08 * pressure) return null;
  if (drawdown > PEAK_DD_MAX + 0.05 * pressure) return null;

  const then = priceAgo(book, slot, MOMENTUM_LOOKBACK_SLOTS);
  if (then === null || then <= 0) return null;
  const momentum = price / then - 1;
  const momentumMin = MOMENTUM_MIN - 0.06 * pressure;
  if (momentum < momentumMin || momentum > MOMENTUM_MAX) return null;

  const recent = priceAgo(book, slot, SHORT_LOOKBACK_SLOTS);
  if (recent === null || recent <= 0) return null;
  if (price / recent - 1 < SHORT_MIN) return null;

  const flow = summariseFlow(book, slot);
  const ratioMin = FLOW_RATIO_MIN - 0.5 * pressure;
  if (flow.buySol < ratioMin * Math.max(flow.sellSol, 0.05)) return null;
  if (flow.buySol - flow.sellSol < FLOW_NET_MIN_SOL * (1 - 0.5 * pressure)) return null;
  if (flow.buyers < FLOW_BUYERS_MIN - Math.floor(2 * pressure)) return null;
  if (flow.buys < FLOW_BUYS_MIN) return null;

  const cap = state.maxBuyLamports(mint);
  const target = BigInt(Math.floor(TARGET_ORDER_SOL * SOL));
  const order = cap < target ? (cap * 95n) / 100n : target;
  if (order < BigInt(Math.floor(MIN_ORDER_SOL * SOL))) return null;

  // Rank: prefer coins we have never traded (breadth), then strong but not
  // exhausted momentum, then deep net inflow per unit of reserve.
  const freshBonus = tradedMints.has(mint) ? 0 : 2;
  const momentumScore = Math.min(momentum, 0.3);
  const flowScore = Math.min((flow.buySol - flow.sellSol) / Math.max(realSol, 1), 0.5);
  const score = freshBonus + momentumScore + flowScore;
  return { mint, score, orderLamports: order };
}

/**
 * A breadth filler candidate: a coin we have never traded, liquid enough
 * for a 0.03 SOL clip, still trading, and not in freefall. The bar is
 * deliberately low and the size deliberately tiny; the exit is fast.
 */
function judgeFiller(state: BotState, mint: string, slot: number): Candidate | null {
  if (tradedMints.has(mint) || roundTripMints.has(mint)) return null;
  const curve = state.curves.get(mint);
  const book = books.get(mint);
  if (curve === undefined || book === undefined || curve.complete) return null;
  if (state.positions.has(mint) || openTrades.has(mint)) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < 2.2 || realSol > 60) return null;
  if (book.trades < 12 || slot - book.lastTradeSlot > 150) return null;
  const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || book.peakPrice <= 0) return null;
  const drawdown = price / book.peakPrice - 1;
  if (drawdown < -0.65) return null;
  const then = priceAgo(book, slot, MOMENTUM_LOOKBACK_SLOTS);
  if (then !== null && then > 0 && price / then - 1 < -0.35) return null;
  const flow = summariseFlow(book, slot);
  if (flow.buyers < 2 || flow.buys < 3) return null;
  const cap = state.maxBuyLamports(mint);
  const target = BigInt(Math.floor(FILLER_ORDER_SOL * SOL));
  const order = cap < target ? (cap * 95n) / 100n : target;
  if (order < 15_000_000n) return null; // stay clear of the 0.01 guardrail
  // Prefer a healthy reserve and a modest pullback over a vertical chart.
  const score = Math.min(realSol, 30) / 30 - Math.abs(drawdown + 0.2);
  return { mint, score, orderLamports: order };
}

// --------------------------------------------------------------------- exits

function exitOrders(state: BotState, slot: number, pressure: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxHold = Math.floor(MAX_HOLD_SLOTS * (1 - 0.35 * pressure));
  for (const [mint, trade] of openTrades) {
    if (trade.sellSent) continue;
    const holding = state.positions.get(mint);
    if (holding === undefined) continue; // buy not filled yet (or rejected)
    const curve = state.curves.get(mint);
    if (curve !== undefined && curve.complete) continue; // harness closes it
    const ratio = exitRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;

    const book = books.get(mint);
    const heldSlots = slot - trade.entrySlot;
    const stale = book !== undefined && slot - book.lastTradeSlot > STALE_SLOTS;
    const gain = ratio - 1;
    const noTraction =
      NO_TRACTION_SLOTS > 0 &&
      heldSlots >= NO_TRACTION_SLOTS &&
      gain < 0.03 &&
      trade.peakRatio < 1.1;
    const takeProfit = trade.filler ? FILLER_TAKE_PROFIT : TAKE_PROFIT;
    const stopLoss = trade.filler ? FILLER_STOP_LOSS : STOP_LOSS;
    const holdLimit = trade.filler ? FILLER_MAX_HOLD_SLOTS : maxHold;
    const shouldExit =
      gain >= takeProfit ||
      gain <= stopLoss ||
      (!trade.filler &&
        trade.peakRatio - 1 >= TRAIL_ARM &&
        ratio <= trade.peakRatio * (1 - TRAIL_GIVEBACK)) ||
      heldSlots >= holdLimit ||
      (!trade.filler && noTraction) ||
      (stale && heldSlots > 600);
    if (!shouldExit) continue;

    trade.sellSent = true;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/**
 * Scale into positions that are proving themselves: each time the mark
 * climbs another ADD_GAIN_STEP above cost, add one more clip (still bound
 * by the per-order size cap, which grows as the curve's reserve grows).
 * Losers never get added to, so downside stays at the small initial size
 * while winners can become the position that pays for the rest.
 */
function scaleInOrders(state: BotState, slot: number, alreadyQueued: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (MAX_ADDS <= 0) return orders;
  let freeCash = state.freeCashLamports();
  for (const [mint, trade] of openTrades) {
    if (alreadyQueued + orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (trade.sellSent || trade.filler || trade.adds >= MAX_ADDS) continue;
    if (slot - trade.lastAddSlot < 750) continue;
    if (!state.positions.has(mint)) continue;
    let buyPending = false;
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'buy') buyPending = true;
    }
    if (buyPending) continue;
    const ratio = exitRatio(state, mint);
    if (ratio === null) continue;
    if (ratio - 1 < ADD_GAIN_STEP * (trade.adds + 1)) continue;
    const cap = state.maxBuyLamports(mint);
    const target = BigInt(Math.floor(ADD_ORDER_SOL * SOL));
    const order = cap < target ? (cap * 95n) / 100n : target;
    if (order < BigInt(Math.floor(MIN_ORDER_SOL * SOL))) continue;
    const needed = order + state.txFeeLamports();
    if (needed > freeCash) continue;
    freeCash -= needed;
    trade.adds += 1;
    trade.lastAddSlot = slot;
    // The add dilutes mark-to-cost; restart the trailing peak from here so
    // the dilution itself cannot trigger the trailing exit.
    trade.peakRatio = ratio;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: order,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// ------------------------------------------------------------------ main loop

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    const book = bookFor(event.mint, batch.slot);
    if (event.event === 'TradeEvent') {
      book.trades += 1;
      book.lastTradeSlot = event.slot;
      book.flow.push({
        slot: event.slot,
        buy: event.is_buy,
        sol: Number(BigInt(event.quote_amount)) / SOL,
        user: event.user,
      });
      const curve = state.curves.get(event.mint);
      const tradePrice = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      if (tradePrice > book.peakPrice) book.peakPrice = tradePrice;
      if (curve !== undefined && event.slot - book.lastMarkSlot >= 25) {
        const price = tradePrice;
        if (price > 0) {
          book.marks.push({ slot: event.slot, price });
          book.lastMarkSlot = event.slot;
          // Keep roughly the last 12k slots of trail; older marks only
          // serve the momentum lookback, which needs 1500.
          while (book.marks.length > 0 && book.marks[0].slot < event.slot - 12_000) {
            book.marks.shift();
          }
        }
      }
    }
    if (!seen.has(event.mint)) {
      seen.add(event.mint);
      touched.push(event.mint);
    }
  }
  return touched;
}

function reconcile(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      if (fill.status !== 'filled') {
        // Rejected or failed buy: forget the planned trade so the slot and
        // the coin are free again.
        if (!state.positions.has(fill.mint)) openTrades.delete(fill.mint);
      } else {
        tradedMints.add(fill.mint);
      }
    } else if (fill.status === 'filled') {
      if (!state.positions.has(fill.mint)) {
        openTrades.delete(fill.mint);
        lastExitSlot.set(fill.mint, batch.slot);
        if (!roundTripMints.has(fill.mint)) {
          roundTripMints.add(fill.mint);
          completedRoundTrips += 1;
        }
      }
    } else {
      // A sell that did not fill: allow the exit logic to try again.
      const trade = openTrades.get(fill.mint);
      if (trade !== undefined) trade.sellSent = false;
    }
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    const touched = ingest(state, batch);
    reconcile(state, batch);
    const pressure = breadthPressure(batch.slot);

    const orders: OrderInput[] = exitOrders(state, batch.slot, pressure);
    orders.push(...scaleInOrders(state, batch.slot, orders.length));

    const maxPositions = state.hello.caps.max_open_positions;
    const committed = state.committedPositionCount();
    let slotsFree = maxPositions - committed;

    // Breadth first while behind pace: up to FILLER_MAX_OPEN tiny filler
    // positions rotate through fresh coins; core entries take the rest.
    if (pressure > 0 && slotsFree > 0) {
      let fillerOpen = 0;
      for (const trade of openTrades.values()) if (trade.filler) fillerOpen += 1;
      const fillerRoom = Math.min(FILLER_MAX_OPEN - fillerOpen, slotsFree);
      if (fillerRoom > 0) {
        const fillers: Candidate[] = [];
        for (const mint of touched) {
          const candidate = judgeFiller(state, mint, batch.slot);
          if (candidate !== null) fillers.push(candidate);
        }
        fillers.sort((a, b) =>
          b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
        );
        let openedFillers = 0;
        for (const candidate of fillers) {
          if (openedFillers >= fillerRoom) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          openTrades.set(candidate.mint, {
            entrySlot: batch.slot,
            peakRatio: 1,
            sellSent: false,
            adds: 0,
            lastAddSlot: batch.slot,
            filler: true,
          });
          orders.push({
            side: 'buy',
            mint: candidate.mint,
            quote_lamports: candidate.orderLamports,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          openedFillers += 1;
          slotsFree -= 1;
        }
      }
    }

    if (slotsFree > 0) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        const candidate = judgeCandidate(state, mint, batch.slot, pressure);
        if (candidate !== null) candidates.push(candidate);
      }
      // Deterministic order: score descending, mint as the tie-break.
      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : 1,
      );
      let freeCash = state.freeCashLamports();
      let opened = 0;
      for (const candidate of candidates) {
        if (opened >= slotsFree) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const needed = candidate.orderLamports + state.txFeeLamports();
        if (needed > freeCash) continue;
        freeCash -= needed;
        openTrades.set(candidate.mint, {
          entrySlot: batch.slot,
          peakRatio: 1,
          sellSent: false,
          adds: 0,
          lastAddSlot: batch.slot,
          filler: false,
        });
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.orderLamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        opened += 1;
      }
    }
    return orders;
  },
});
