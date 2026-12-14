// Pump.fun 6h paper replay bot: proven-curve rider + guardrail probes.
//
// Paper money only: this bot speaks agent-fun/replay/v2 to the house replay
// harness, which simulates every fill on frozen chain data. Nothing here
// touches a wallet, a network, or real funds.
//
// Idea, in one paragraph: most fresh bonding curves die, and the curve fee
// (~1.25% round trip) plus the per-order tx fee punish churn. So the bot
// keeps two separate books. The rider book only buys curves that have
// already proven themselves -- a large real SOL reserve, a price well above
// the creation price, and broad, strongly positive buying flow in the last
// few dozen slots -- then rides with a take-profit / stop-loss bracket and
// bails out the moment the creator sells or a whale dumps. The probe book
// exists only to satisfy the guardrail (a >= 0.01 SOL round trip on at
// least 20 coins): it places small, clock-scheduled round trips on the
// deepest healthy curves it can find, sized just above the guardrail floor
// so the expected bleed stays tiny next to one good rider trade.
//
// Determinism: no clock, no randomness, no environment reads. Every price
// comparison is bigint cross-multiplication, so two runs over the same
// window produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- rider book parameters (scanned on the dev window, see STRATEGY.md) ---
const RIDER_MIN_REAL_RESERVE = 50n * SOL; // proven-curve gate
const RIDER_SIZE = 250_000_000n; // 0.25 SOL per rider entry (size scan: 0.10-0.30 all positive)
const RIDER_PRICE_NUM = 3n; // price >= 3/2 x creation price
const RIDER_PRICE_DEN = 2n;
const FLOW_WINDOW_SLOTS = 30; // recent-flow lookback
const FLOW_MIN_BUYERS = 8; // distinct buyers inside the window
const FLOW_MIN_NET = 2n * SOL; // net SOL inflow inside the window
const NEAR_HIGH_BPS = 9_500n; // price >= 95% of the window high
const RIDER_TAKE_BPS = 12_500n; // exit at +25% spot value vs cost
const RIDER_CUT_BPS = 8_800n; // exit at -12% spot value vs cost
const RIDER_MAX_HOLD_SLOTS = 1_500;

// --- probe book parameters (guardrail round trips) ---
const PROBE_TARGET = 26; // filled probes wanted (guardrail needs 20)
const PROBE_SIZE = 12_000_000n; // 0.012 SOL, just over the 0.01 floor
const PROBE_WARMUP_SLOTS = 2_000; // let the window populate first
const PROBE_EVERY_SLOTS = 600; // one probe falls due per interval (26 done by ~17k slots)
const PROBE_RECENT_SLOTS = 1_500; // candidate must have traded this recently
const PROBE_TAKE_BPS = 11_000n; // +10%
const PROBE_CUT_BPS = 8_000n; // -20%
const PROBE_MAX_HOLD_SLOTS = 1_800;
const PROBE_MAX_IN_FLIGHT = 3;
const PROBE_LAST_SLOT_RESERVE = 40_000; // after this offset probes may use the last slot

// --- shared risk marks ---
const WHALE_SELL = 3n * SOL; // a single sell this large taints a curve forever
const BUY_SLIPPAGE_BPS = 1_000; // 2-slot latency on a hot curve moves price; tight caps just reject
const SELL_SLIPPAGE_BPS = 1_000; // exits must land; a missed exit costs more

type Book = 'rider' | 'probe';

interface FlowTick {
  slot: number;
  user: string;
  buy: boolean;
  sol: bigint;
}

interface PriceTick {
  slot: number;
  vq: bigint; // virtual quote reserves after the trade
  vt: bigint; // virtual token reserves after the trade
}

interface CurveNote {
  creator: string | null;
  createVq: bigint; // virtual quote reserves at creation (0n = unknown)
  createVt: bigint;
  tainted: boolean;
  lastTradeSlot: number;
  flow: FlowTick[];
  prices: PriceTick[];
}

interface HeldNote {
  book: Book;
  decidedSlot: number;
}

const notes = new Map<string, CurveNote>();
const held = new Map<string, HeldNote>(); // mint -> note, from buy decision
const riderDone = new Set<string>(); // mints the rider already entered once
const probeDone = new Set<string>(); // mints already used for a probe
const sellSent = new Set<string>(); // mints with an exit order in flight
let firstSlot = -1;
let probesFilled = 0;

function noteFor(mint: string): CurveNote {
  let note = notes.get(mint);
  if (note === undefined) {
    note = {
      creator: null,
      createVq: 0n,
      createVt: 0n,
      tainted: false,
      lastTradeSlot: -1,
      flow: [],
      prices: [],
    };
    notes.set(mint, note);
  }
  return note;
}

function prune(note: CurveNote, slot: number): void {
  const floor = slot - FLOW_WINDOW_SLOTS;
  while (note.flow.length > 0 && note.flow[0].slot < floor) note.flow.shift();
  while (note.prices.length > 0 && note.prices[0].slot < floor) note.prices.shift();
}

// Fold this batch's events into the per-curve notes: creation price, creator,
// taint marks, and the short flow/price windows the rider gate reads.
function absorb(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const note = noteFor(e.mint);
      note.creator = e.creator;
      note.createVq = BigInt(e.virtual_quote_reserves);
      note.createVt = BigInt(e.virtual_token_reserves);
    } else if (e.event === 'TradeEvent') {
      const note = noteFor(e.mint);
      if (note.creator === null) note.creator = e.creator;
      const sol = BigInt(e.sol_amount);
      if (!e.is_buy && (e.user === note.creator || sol >= WHALE_SELL)) {
        note.tainted = true;
      }
      note.lastTradeSlot = e.slot;
      note.flow.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol });
      note.prices.push({
        slot: e.slot,
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
      });
      prune(note, e.slot);
    }
  }
}

// Reconcile the held-book notes with what actually filled. A rejected or
// failed buy frees the mint again (the rider may retry a failed entry, a
// probe slot is simply rescheduled); a filled probe counts toward the
// guardrail target exactly once.
function reconcile(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      const note = held.get(f.mint);
      if (f.status === 'filled') {
        if (note !== undefined && note.book === 'probe') probesFilled += 1;
      } else {
        held.delete(f.mint);
        if (note !== undefined && note.book === 'probe') probeDone.delete(f.mint);
      }
    } else {
      sellSent.delete(f.mint);
      if (f.status === 'filled') held.delete(f.mint);
    }
  }
}

// Spot value of a holding at the curve's current virtual reserves. This is
// a mark-to-spot estimate (it ignores the curve's own price impact on the
// way out), which makes the take-profit trigger a touch early -- the
// direction we prefer when the alternative is riding a curve back down.
function spotValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0n;
  return (curve.virtual_quote_reserves * tokens) / curve.virtual_token_reserves;
}

function exits(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    if (sellSent.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const note = notes.get(mint);
    const heldNote = held.get(mint);
    const book: Book = heldNote === undefined ? 'rider' : heldNote.book;
    const age = heldNote === undefined ? 0 : slot - heldNote.decidedSlot;
    const value = spotValue(state, mint, pos.token_amount);
    const cost = pos.cost_lamports;
    let leave = note !== undefined && note.tainted;
    if (book === 'rider') {
      if (value * 10_000n >= cost * RIDER_TAKE_BPS) leave = true;
      if (value * 10_000n <= cost * RIDER_CUT_BPS) leave = true;
      if (age >= RIDER_MAX_HOLD_SLOTS) leave = true;
    } else {
      if (value * 10_000n >= cost * PROBE_TAKE_BPS) leave = true;
      if (value * 10_000n <= cost * PROBE_CUT_BPS) leave = true;
      if (age >= PROBE_MAX_HOLD_SLOTS) leave = true;
    }
    if (leave) {
      sellSent.add(mint);
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// The rider gate: every condition must hold on the same batch. Returns the
// qualifying mints sorted by real reserve, deepest first, so a scarce
// position slot goes to the most proven curve.
function riderCandidates(state: BotState, slot: number): string[] {
  const out: { mint: string; reserve: bigint }[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete || riderDone.has(mint) || held.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    if (curve.real_quote_reserves < RIDER_MIN_REAL_RESERVE) continue;
    const note = notes.get(mint);
    if (note === undefined || note.tainted) continue;
    if (note.createVq === 0n || note.createVt === 0n) continue;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vq === 0n || vt === 0n) continue;
    // price now >= 3/2 x creation price, cross-multiplied:
    // vq/vt >= (3/2) * createVq/createVt
    if (vq * note.createVt * RIDER_PRICE_DEN < vt * note.createVq * RIDER_PRICE_NUM) continue;
    prune(note, slot);
    const buyers = new Set<string>();
    let net = 0n;
    for (const t of note.flow) {
      if (t.buy) {
        buyers.add(t.user);
        net += t.sol;
      } else {
        net -= t.sol;
      }
    }
    if (buyers.size < FLOW_MIN_BUYERS || net < FLOW_MIN_NET) continue;
    // Near the window high: current price >= 95% of every sampled price.
    let nearHigh = true;
    for (const p of note.prices) {
      if (p.vt === 0n) continue;
      // vq/vt >= (9500/10000) * p.vq/p.vt
      if (vq * p.vt * 10_000n < vt * p.vq * NEAR_HIGH_BPS) {
        nearHigh = false;
        break;
      }
    }
    if (!nearHigh) continue;
    out.push({ mint, reserve: curve.real_quote_reserves });
  }
  out.sort((a, b) => (a.reserve === b.reserve ? (a.mint < b.mint ? -1 : 1) : a.reserve > b.reserve ? -1 : 1));
  return out.map((x) => x.mint);
}

// Probes due by the slot clock: one per interval after warmup, capped at
// the target. Counting filled probes (not sent ones) makes the schedule
// self-correcting when an order fails or is rejected.
function probesDue(slot: number): number {
  const offset = slot - firstSlot;
  if (offset < PROBE_WARMUP_SLOTS) return 0;
  const due = 1 + Math.floor((offset - PROBE_WARMUP_SLOTS) / PROBE_EVERY_SLOTS);
  return Math.min(due, PROBE_TARGET);
}

function probesInFlight(): number {
  let n = 0;
  for (const [mint, note] of held) {
    if (note.book === 'probe' && !sellSent.has(mint)) n += 1;
  }
  return n;
}

// Deepest healthy curve that can absorb a probe inside the per-mint cap.
function probeCandidate(state: BotState, slot: number): string | null {
  let best: string | null = null;
  let bestReserve = 0n;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || probeDone.has(mint) || held.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const note = notes.get(mint);
    if (note === undefined || note.tainted) continue;
    if (slot - note.lastTradeSlot > PROBE_RECENT_SLOTS) continue;
    if (state.maxBuyLamports(mint) < PROBE_SIZE) continue;
    if (curve.real_quote_reserves > bestReserve) {
      best = mint;
      bestReserve = curve.real_quote_reserves;
    }
  }
  return best;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    absorb(batch);
    reconcile(batch);

    const orders: OrderInput[] = exits(state, batch.slot);
    const maxPositions = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // Rider entries first: they are the only trades expected to make money,
    // so they get first claim on position slots and cash.
    for (const mint of riderCandidates(state, batch.slot)) {
      if (committed >= maxPositions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      const size = cap < RIDER_SIZE ? cap : RIDER_SIZE;
      if (size < 10_000_000n) continue; // below guardrail floor: not worth the fees
      if (freeCash < size + txFee) break;
      riderDone.add(mint);
      held.set(mint, { book: 'rider', decidedSlot: batch.slot });
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      committed += 1;
      freeCash -= size + txFee;
    }

    // Then probes, but never into the last position slot while a rider
    // could still use it (late in the window a shortfall overrides that).
    const offset = batch.slot - firstSlot;
    const slotCeiling =
      offset >= PROBE_LAST_SLOT_RESERVE ? maxPositions : maxPositions - 1;
    while (
      probesFilled + probesInFlight() < probesDue(batch.slot) &&
      probesInFlight() < PROBE_MAX_IN_FLIGHT &&
      committed < slotCeiling &&
      orders.length < state.hello.caps.max_orders_per_batch &&
      freeCash >= PROBE_SIZE + txFee
    ) {
      const mint = probeCandidate(state, batch.slot);
      if (mint === null) break;
      probeDone.add(mint);
      held.set(mint, { book: 'probe', decidedSlot: batch.slot });
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: PROBE_SIZE,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      committed += 1;
      freeCash -= PROBE_SIZE + txFee;
    }

    return orders;
  },
});
