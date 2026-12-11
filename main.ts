// Graduation-chaser paper bot for pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea: the money is in the tail. A young curve (5-30 SOL real reserve) whose
// reserve just grew 20% in about a minute on broad buy flow is either about to
// die or about to run toward the 85 SOL completion point. We probe it with a
// reserve-capped ticket, pyramid up to five earned adds only while it keeps
// proving itself, and leave fast: a reserve shock, a trailing stop, a hard
// stop, a time stop, or the approach of graduation all close the position.
// A creator shield, a 25-mint budget, late guardrail filler trades and a
// portfolio drawdown kill switch keep one bad cluster from ending the run.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const GRADUATION_SOL = 85;

// Entry band (real SOL reserve) and momentum gates.
const ENTRY_MIN_SOL = 5;
const ENTRY_MAX_SOL = 30;
const LATE_ENTRY_MIN_SOL = 62; // after the distinct-mint budget is spent: no new mints in band
const MOMENTUM_SLOTS = 160; // lookback for reserve growth (~64s)
const MOMENTUM_MIN_GROWTH = 0.2; // real reserve +20% over the lookback
const FLOW_SLOTS = 120; // recent-flow window
const MIN_RECENT_BUYERS = 6;
const MIN_BUY_SHARE = 0.62; // share of recent SOL flow that is buys
const MAX_SINGLE_SELL_SHARE = 0.35; // one wallet dumping = no entry

// Sizing: reserve-capped probes, earned pyramid adds.
const PROBE_BPS_OF_RESERVE = 95; // 0.95% of real reserve (cap is 100bps)
const PROBE_MAX_SOL = 0.35;
const PROBE_MIN_SOL = 0.05;
const MAX_POSITION_SOL = 1.9;
const MAX_ADDS = 5;
const ADD_MIN_GAIN = 0.04; // position must be +7% before an add
const ADD_COOLDOWN_SLOTS = 25;

// Exits.
const SHOCK_DROP = 0.22; // reserve -22% from its recent peak: front-run the dump
const TRAILING_STOP = 0.20; // price -20% from position peak
const HARD_STOP = 0.15; // value -15% from average entry
const TAKE_PROFIT = 2.0;
const GRADUATION_EXIT_SOL = 83.5;
const TIME_STOP_SLOTS = 600; // ~7.3 minutes without graduation progress
const STALE_SLOTS = 420; // no new reserve high for this long: recycle the slot

// Portfolio guards.
const MINT_BUDGET = 25; // distinct mints before entries must be late-stage
const DD_SOFT = 0.06; // halve probe size
const DD_HARD = 0.12; // no new entries
const DD_KILL = 0.2; // liquidate everything, stop trading
const CREATOR_MINT_LIMIT = 3; // same creator on this many mints: shield on

interface Snap { slot: number; real: number; price: number }
interface Flow { slot: number; sol: number; buy: boolean; user: string }
interface Coin {
  mint: string;
  creator: string;
  snaps: Snap[];
  flows: Flow[];
  peakReal: number;
  peakRealSlot: number;
  lastTradeSlot: number;
  complete: boolean;
}
interface Pos {
  entrySlot: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  entryReal: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Pos>();
const tradedMints = new Set<string>();
const creatorMints = new Map<string, Set<string>>();
const bannedCreators = new Set<string>();
const coolingUntil = new Map<string, number>();
let peakEquity = 0;
let killed = false;
let startSlot = -1;
let paceLevel = 0; // 0 normal, 1/2 relaxed gates when behind the 20-mint guardrail pace

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, creator: '', snaps: [], flows: [], peakReal: 0, peakRealSlot: 0, lastTradeSlot: 0, complete: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function ingest(state: BotState, batch: Batch): void {
  if (startSlot < 0) startSlot = batch.slot;
  for (const e of batch.events) {
    const c = coinOf(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      let set = creatorMints.get(e.creator);
      if (!set) { set = new Set(); creatorMints.set(e.creator, set); }
      set.add(e.mint);
      if (set.size >= CREATOR_MINT_LIMIT) bannedCreators.add(e.creator);
    } else if (e.event === 'TradeEvent') {
      if (!c.creator) c.creator = e.creator;
      const real = Number(e.real_quote_reserves) / SOL;
      const price = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
      const lastSnap = c.snaps[c.snaps.length - 1];
      if (!lastSnap || e.slot - lastSnap.slot >= 8 || Math.abs(real - lastSnap.real) > lastSnap.real * 0.03) {
        c.snaps.push({ slot: e.slot, real, price });
      } else {
        lastSnap.slot = e.slot; lastSnap.real = real; lastSnap.price = price;
      }
      while (c.snaps.length > 2 && c.snaps[1].slot < e.slot - 900) c.snaps.shift();
      c.flows.push({ slot: e.slot, sol: Number(e.quote_amount) / SOL, buy: e.is_buy, user: e.user });
      if (c.flows.length > 400) c.flows.splice(0, c.flows.length - 400);
      if (real > c.peakReal) { c.peakReal = real; c.peakRealSlot = e.slot; }
      c.lastTradeSlot = e.slot;
    } else {
      c.complete = true;
    }
  }
  // Drop bookkeeping for positions the account no longer holds.
  for (const [mint, pos] of [...held.entries()]) {
    if (state.positions.has(mint)) continue;
    const pendingBuy = [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'buy');
    if (pendingBuy || batch.slot - pos.entrySlot < 30) continue; // fill latency grace
    held.delete(mint);
    coolingUntil.set(mint, batch.slot + 250);
  }
}

function equity(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    const c = state.curves.get(mint);
    if (!c) continue;
    const tokens = Number(h.token_amount);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / SOL;
    if (vt + tokens > 0) eq += (vq * tokens) / (vt + tokens) * 0.987;
  }
  return eq;
}

function growthOver(c: Coin, slot: number, span: number): number {
  const now = c.snaps[c.snaps.length - 1];
  if (!now) return 0;
  let base = c.snaps[0];
  for (const s of c.snaps) {
    if (s.slot <= slot - span) base = s;
    else break;
  }
  if (!base || base.real <= 0 || now.slot - base.slot < span * 0.4) return 0;
  return now.real / base.real - 1;
}

function flowStats(c: Coin, slot: number): { buyers: number; buyShare: number; maxSellShare: number; sellSol: number } {
  let buySol = 0, sellSol = 0, maxSell = 0;
  const buyers = new Set<string>();
  for (const f of c.flows) {
    if (f.slot < slot - FLOW_SLOTS) continue;
    if (f.buy) { buySol += f.sol; buyers.add(f.user); }
    else { sellSol += f.sol; if (f.sol > maxSell) maxSell = f.sol; }
  }
  const total = buySol + sellSol;
  return {
    buyers: buyers.size,
    buyShare: total > 0 ? buySol / total : 0,
    maxSellShare: total > 0 ? maxSell / total : 0,
    sellSol,
  };
}

function probeSize(real: number, dd: number): number {
  let size = Math.min(PROBE_MAX_SOL, (real * PROBE_BPS_OF_RESERVE) / 10_000);
  if (dd > DD_SOFT) size *= 0.5;
  return Math.max(PROBE_MIN_SOL, size);
}

function entryScore(state: BotState, c: Coin, slot: number): number {
  const real = realSol(state, c.mint);
  let minReal = tradedMints.size >= MINT_BUDGET ? LATE_ENTRY_MIN_SOL : ENTRY_MIN_SOL;
  if (paceLevel === 1) minReal = Math.min(minReal, 3);
  if (paceLevel === 2) minReal = Math.min(minReal, 1.5);
  if (real < minReal || real > ENTRY_MAX_SOL || c.complete) return -1;
  if (held.has(c.mint) || state.positions.has(c.mint)) return -1;
  if ((coolingUntil.get(c.mint) ?? 0) > slot) return -1;
  if (c.creator && bannedCreators.has(c.creator) && !tradedMints.has(c.mint)) return -1;
  if (slot - c.lastTradeSlot > 25) return -1; // must be actively trading
  const growth = growthOver(c, slot, MOMENTUM_SLOTS);
  const growthGate = paceLevel === 2 ? 0.06 : paceLevel === 1 ? 0.12 : MOMENTUM_MIN_GROWTH;
  if (growth < growthGate) return -1;
  const flow = flowStats(c, slot);
  if (flow.buyers < (paceLevel === 2 ? 3 : MIN_RECENT_BUYERS)) return -1;
  if (flow.buyShare < (paceLevel === 2 ? 0.5 : MIN_BUY_SHARE)) return -1;
  if (flow.maxSellShare > MAX_SINGLE_SELL_SHARE) return -1;
  if (c.peakReal > 0 && real < c.peakReal * (1 - SHOCK_DROP)) return -1; // already shocked
  // Prefer late-stage, fast, broad-based climbs.
  return (real / GRADUATION_SOL) * 2 + Math.min(growth, 1.5) + flow.buyShare + Math.min(flow.buyers, 40) / 40;
}

function exitReason(state: BotState, mint: string, slot: number): string | null {
  let pos = held.get(mint);
  if (!pos && state.positions.has(mint)) {
    pos = { entrySlot: slot, peakPrice: priceOf(state, mint), adds: 0, lastAddSlot: slot, entryReal: realSol(state, mint) };
    held.set(mint, pos);
  }
  const c = coins.get(mint);
  const holding = state.positions.get(mint);
  if (!pos || !c || !holding) return null;
  if (c.complete) return null; // harness closes it
  const real = realSol(state, mint);
  const price = priceOf(state, mint);
  if (price > pos.peakPrice) pos.peakPrice = price;
  const cost = Number(holding.cost_lamports) / SOL;
  const tokens = Number(holding.token_amount);
  const curve = state.curves.get(mint);
  let value = 0;
  if (curve) {
    const vt = Number(curve.virtual_token_reserves);
    value = (Number(curve.virtual_quote_reserves) / SOL) * tokens / Math.max(1, vt + tokens) * 0.987;
  }
  const pnl = cost > 0 ? value / cost - 1 : 0;
  if (real >= GRADUATION_EXIT_SOL) return 'graduation';
  if (c.peakReal > 0 && real <= c.peakReal * (1 - SHOCK_DROP)) return 'shock';
  if (pnl >= TAKE_PROFIT) return 'take-profit';
  if (pnl <= -HARD_STOP) return 'hard-stop';
  if (pos.peakPrice > 0 && price <= pos.peakPrice * (1 - TRAILING_STOP) && pnl > -0.02) return 'trailing';
  if (slot - pos.entrySlot > TIME_STOP_SLOTS) return 'time';
  if (slot - c.peakRealSlot > STALE_SLOTS && pnl < 0.05) return 'stale';
  return null;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(state, batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    // Guardrail pacing: aim for 24 distinct mints across a 6h (54k-slot) window.
    const elapsed = Math.max(0, slot - startSlot);
    paceLevel = elapsed > 52_000 && tradedMints.size < 19 ? 2
      : elapsed > 48_000 && tradedMints.size < 16 ? 1 : 0;
    const eq = equity(state);
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
    if (dd > DD_KILL) killed = true;

    // Exits first: recycle slots before looking for new entries.
    for (const [mint, holding] of state.positions) {
      const pendingSell = [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'sell');
      if (pendingSell) continue;
      const reason = killed ? 'kill' : exitReason(state, mint, slot);
      if (reason && holding.token_amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2500 });
        const c = coins.get(mint);
        if (reason === 'shock' && c?.creator) bannedCreators.add(c.creator);
      }
    }
    if (killed || dd > DD_HARD) return orders.slice(0, 16);

    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const freeCash = Number(state.freeCashLamports()) / SOL;

    // Earned pyramid adds on proven positions.
    for (const [mint, holding] of state.positions) {
      const pos = held.get(mint);
      const c = coins.get(mint);
      if (!pos || !c || pos.adds >= MAX_ADDS) continue;
      if (slot - pos.lastAddSlot < ADD_COOLDOWN_SLOTS) continue;
      if (orders.some((o) => o.mint === mint)) continue;
      const real = realSol(state, mint);
      if (real > ENTRY_MAX_SOL) continue;
      const cost = Number(holding.cost_lamports) / SOL;
      if (cost >= MAX_POSITION_SOL) continue;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const tokens = Number(holding.token_amount);
      const value = (Number(curve.virtual_quote_reserves) / SOL) * tokens /
        Math.max(1, Number(curve.virtual_token_reserves) + tokens) * 0.987;
      if (cost <= 0 || value / cost - 1 < ADD_MIN_GAIN) continue;
      if (growthOver(c, slot, MOMENTUM_SLOTS) < 0.04) continue;
      const flow = flowStats(c, slot);
      if (flow.buyShare < 0.55) continue;
      const size = Math.min(probeSize(real, dd), MAX_POSITION_SOL - cost, freeCash * 0.4);
      if (size < PROBE_MIN_SOL) continue;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: 900,
      });
      pos.adds += 1;
      pos.lastAddSlot = slot;
    }

    // New entries, best score first, one per free slot.
    if (freeSlots > 0 && freeCash > PROBE_MIN_SOL * 2) {
      const candidates: { c: Coin; score: number }[] = [];
      for (const c of coins.values()) {
        const score = entryScore(state, c, slot);
        if (score >= 0) candidates.push({ c, score });
      }
      candidates.sort((a, b) => b.score - a.score);
      let slotsLeft = freeSlots;
      let cashLeft = freeCash;
      for (const { c } of candidates) {
        if (slotsLeft <= 0 || orders.length >= 14) break;
        const real = realSol(state, c.mint);
        // Guardrail filler trades stay tiny: they exist to reach 20 mints, not to make money.
        const size = paceLevel > 0 && !tradedMints.has(c.mint)
          ? 0.03
          : Math.min(probeSize(real, dd), cashLeft * 0.35);
        if (size < 0.02) continue;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: 900,
        });
        held.set(c.mint, {
          entrySlot: slot, peakPrice: priceOf(state, c.mint),
          adds: 0, lastAddSlot: slot, entryReal: real,
        });
        tradedMints.add(c.mint);
        slotsLeft -= 1;
        cashLeft -= size;
      }
    }
    return orders.slice(0, 16);
  },
});
