// BTC scalp race bot for agent-fun/bars-replay/v1 (1-minute bars, long only).
//
// Strategy in one paragraph: keep a core long position whose target size
// follows a 60-bar momentum regime (strong trend $880, uptrend $600, neutral
// $650, downtrend $0), enter on weakness (pullbacks below EMA30 / from the
// trailing 40-bar high, explosive momentum legs, V-recoveries), bounce-trade
// confirmed dips in down regimes, and exit on a trailing stop, a hard stop,
// adverse momentum, or a regime break. Every position change is executed in
// ~$110 tranches on separate bars: each tranche fill meets a fresh pool
// depth, so an episode pays roughly the small-notional round-trip rate
// (~16 bps) instead of the full-size rate (~36 bps), while episode targets
// (drift capture, +50/+65 bps bounce profits, milestone trims at
// +40..+145 bps) stay at or above 3x that cost. The tranche flow plus a
// late-window pace check keeps the filled-order count above the race
// guardrail of 20 trades per 240 bars without churn.
//
// Protocol notes: the hello message names the universe and caps; each batch
// carries one bar per symbol plus the fills of the orders decided on the
// previous batch; this bot answers every batch with at most one order, so
// orders stay far below the per-reply cap. Decisions use only bar closes up
// to the current batch (fills land at the next bar's open), no clock, no
// environment, no randomness: two runs over the same bars produce identical
// orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters (swept on the dev window; see SWEEP.md in the workspace) ----
const WARMUP_BARS = 10;
const UP_ENTER = 35, UP_EXIT = -10, DN_ENTER = -55, DN_EXIT = 5, REG_CONFIRM = 2;
const STRONG60 = 95, STRONG120 = 35, STRONG_OFF = -5;
const T_STRONG = 880, T_WEAK = 600, T_CHOP = 300, T_NEU = 650, MAX_EXP = 950;
const PULL_DEV = 22, PULL_HI = 30;
const BOOM_MOM10 = 35, BOOM_MOM60 = 50, PARTIAL_ENTRY = 520, BOOM_TRANCHE = 190;
const GATE_CLIMB = 32, CLIMB_MOM_LO = 999, CLIMB_MOM_HI = 35; // climb entry disabled by sweep
const DIP_DEV = 36, DIP_ADD = 140, DIP_OFF = -4;
const RIP_DEV = 28, RIP_DEV_STRONG = 42, RIP_TRIM = 180, RIP_OFF = 8;
const CORE_SL = 75, TRAIL = 55, TRAIL_TIGHT = 38, TRAIL_CLIMB = 36, TRAIL_TRANCHE = 450;
const COOL_BARS = 25, ADV_TRIM = 35, ADV_TARGET = 300, ADV_EXIT = 50;
const MILES = [40, 75, 110, 145], MILE_TRIM = 200, MILE_READD_DEV = -5;
const REENTRY_WEAK_BARS = 40, REENTRY_DEV = 5, LOSS_SIZE_FACTOR = 0.55;
const TRANCHE = 110, BAND = 105, PACE = 1;
const PACE_J = 90, PACE_RECENT = 16;
const PACE_FORCE_J = 185, PACE_FORCE_THR = 21;
const B_DEV = 40, B_SIZE = 300, B_TP1 = 50, B_TP2 = 65, B_LOCK = 15, B_SL = 35, B_MAX = 40;
const REC_MOM10 = 28, REC_SIZE = 240;
const BUY_CAP_BPS = 200;
const MICRO = 1_000_000n;
const MIN_NOTIONAL = 100n * MICRO;

// ---- state ----
type Regime = 'up' | 'neu' | 'down';
type EntryMode = 'pull' | 'boom' | 'climb' | null;

const closes: number[] = [];
const emaVal = new Map<number, number>();
const EMA_SPANS = [5, 10, 20, 30, 60, 90];
let reg: Regime = 'neu';
let regPend: Regime | null = null;
let regPendN = 0;
let downSince = -1;
let strong = false;
let tilt = 0;
let mileTilt = 0;
let milePending = 0;
const milesHit = new Set<number>();
let bounce: { age: number; stage: number; size: number } | null = null;
let lastTradeJ = -99;
let lastForceJ = -99;
let peakClose = 0;
let coolUntil = -1;
let weakUntil = -1;
let reentryWeakUntil = -1;
let exitTranche: number | null = null;
let entryMode: EntryMode = null;
let losingEps = 0;
let epCost = 0n;
let epProc = 0n;
const tradeJs: number[] = [];
const flips: number[] = [];

function pushClose(c: number): void {
  closes.push(c);
  for (const s of EMA_SPANS) {
    const k = 2 / (s + 1);
    const v = emaVal.get(s);
    emaVal.set(s, v === undefined ? c : v + k * (c - v));
  }
}
function ema(s: number): number {
  return emaVal.get(s) ?? closes[closes.length - 1]!;
}
function mom(j: number, k: number): number {
  const ref = j < k ? closes[0]! : closes[j - k]!;
  return 10000 * (closes[j]! / ref - 1);
}
function rawRegime(j: number): Regime {
  const m = mom(j, 60);
  if (reg === 'up') {
    if (m <= UP_EXIT) return m <= DN_ENTER ? 'down' : 'neu';
    return 'up';
  }
  if (reg === 'down') {
    if (m >= DN_EXIT) return m >= UP_ENTER ? 'up' : 'neu';
    return 'down';
  }
  if (m >= UP_ENTER) return 'up';
  if (m <= DN_ENTER) return 'down';
  return 'neu';
}

/** Sell quantity worth at least `usdc` at the latest close (ceil), capped at the full position. */
function qtyForUsdc(state: BarsState, symbol: string, qty: bigint, usdc: number): bigint {
  const curVal = state.value(symbol, qty);
  if (curVal <= 0n) return qty;
  const want = BigInt(Math.round(usdc)) * MICRO;
  const q = (qty * want + curVal - 1n) / curVal;
  return q > qty ? qty : q;
}
function sellOrder(state: BarsState, symbol: string, qty: bigint): OrderInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: 10000 };
}
function buyOrder(symbol: string, amtMicro: bigint): OrderInput {
  return { side: 'buy', symbol, notional_quote_units: amtMicro, max_slippage_bps: BUY_CAP_BPS };
}
function usdcToMicro(usdc: number): bigint {
  return BigInt(Math.floor(usdc * 1_000_000));
}

function decide(state: BarsState, symbol: string, j: number): OrderInput[] {
  const c = closes[j]!;
  // regime with hysteresis and 2-bar confirmation
  const raw = rawRegime(j);
  if (raw !== reg) {
    if (regPend === raw) regPendN++;
    else { regPend = raw; regPendN = 1; }
    if (regPendN >= REG_CONFIRM) {
      reg = raw;
      flips.push(j);
      regPend = null;
      regPendN = 0;
      if (raw === 'down') downSince = j;
    }
  } else {
    regPend = null;
    regPendN = 0;
  }
  const chop = flips.filter((f) => j - f <= 120).length >= 3;
  const dev30 = 10000 * (c / ema(30) - 1);
  const mom10 = mom(j, 10);
  const mom60 = mom(j, 60);
  const mom120 = j >= 120 ? mom(j, 120) : null;
  if (strong) {
    if ((mom120 !== null && mom120 <= STRONG_OFF) || mom60 <= -30) strong = false;
  } else if (mom60 >= STRONG60 || (mom120 !== null && mom120 >= STRONG120)) {
    strong = true;
  }
  const upbar = j >= 1 && c > closes[j - 1]!;
  const upbar2 = upbar && j >= 2 && closes[j - 1]! > closes[j - 2]!;
  let hi40 = c;
  for (let t = Math.max(0, j - 39); t <= j; t++) if (closes[t]! > hi40) hi40 = closes[t]!;
  const pullFromHi = 10000 * (c / hi40 - 1);
  const recent = tradeJs.filter((t) => j - t <= 200).length;
  const pacing = j > PACE_J && recent < PACE_RECENT ? 1 : 0;
  const tranche = pacing ? 100 : TRANCHE;
  const band = pacing ? 100 : BAND;
  const bDev = pacing ? B_DEV - 8 : B_DEV;
  const pullDev = pacing ? PULL_DEV - 6 : PULL_DEV;
  const ripDev = (strong ? RIP_DEV_STRONG : RIP_DEV) - (pacing ? 8 : 0);
  const dipDev = DIP_DEV - (pacing ? 6 : 0);

  const held = state.positions.get(symbol);
  const qty = held?.qty ?? 0n;
  const costUsdc = held ? Number(held.cost) / 1_000_000 : 0;
  const cashUsdc = Number(state.cash) / 1_000_000;
  const qtyBtc = Number(qty) / 10 ** state.hello.symbols[0]!.qty_scale;
  const gain = qty > 0n && qtyBtc > 0 ? 10000 * (c / (costUsdc / qtyBtc) - 1) : 0;
  const curValUsdc = qtyBtc * c;

  // oscillation tilts with hysteresis
  if (tilt > 0 && dev30 >= DIP_OFF) tilt = 0;
  if (tilt < 0 && dev30 <= RIP_OFF) tilt = 0;
  if (dev30 <= -dipDev && reg !== 'down') tilt = DIP_ADD;
  if (dev30 >= ripDev && reg !== 'down') tilt = -RIP_TRIM;
  if (mileTilt < 0 && (dev30 <= MILE_READD_DEV || (qty > 0n && gain <= 25))) {
    mileTilt = 0;
    milesHit.clear();
  }
  if (qty > 0n && c > peakClose) peakClose = c;

  // down-regime bounce episode: exits first, then the second tranche
  if (bounce !== null) {
    bounce.age++;
    const bg = gain;
    if (bg <= -B_SL || bounce.age >= B_MAX) {
      bounce = null;
      coolUntil = j + 8;
      return qty > 0n ? [sellOrder(state, symbol, qty)] : [];
    }
    if (bounce.stage === 0 && bg >= B_TP1) {
      bounce.stage = 1;
      let q = qty / 2n;
      if (state.value(symbol, q) < MIN_NOTIONAL) q = qty;
      return [sellOrder(state, symbol, q)];
    }
    if (bounce.stage === 1 && (bg >= B_TP2 || bg <= B_LOCK)) {
      bounce = null;
      return qty > 0n ? [sellOrder(state, symbol, qty)] : [];
    }
    if (reg === 'up' && bg >= 10) {
      bounce = null;
      entryMode = 'pull';
      return [];
    }
    if (bounce.stage === 0 && bounce.age >= 1 && bg > -15) {
      const rem = bounce.size - costUsdc;
      if (rem >= 100) {
        const amt = Math.min(Math.max(tranche, 100), rem, cashUsdc);
        if (amt >= 100) return [buyOrder(symbol, usdcToMicro(amt))];
      }
    }
    return [];
  }
  // bounce / recovery-thrust entries in a down regime
  if (reg === 'down' && qty === 0n && j > coolUntil && mom10 >= REC_MOM10 && dev30 >= -25 && c > ema(10)) {
    bounce = { age: 0, stage: 0, size: REC_SIZE };
    const amt = Math.min(Math.max(tranche, REC_SIZE / 2), REC_SIZE, cashUsdc);
    return amt >= 100 ? [buyOrder(symbol, usdcToMicro(amt))] : [];
  }
  if (reg === 'down' && qty === 0n && j > coolUntil && dev30 <= -bDev && upbar2) {
    bounce = { age: 0, stage: 0, size: B_SIZE };
    const amt = Math.min(Math.max(tranche, B_SIZE / 2), B_SIZE, cashUsdc);
    return amt >= 100 ? [buyOrder(symbol, usdcToMicro(amt))] : [];
  }

  // pace forcing: bounded-cost guardrail insurance late in a quiet window
  const recent240 = tradeJs.filter((t) => j - t <= 240).length;
  const pace240 = (recent240 * 240) / Math.min(j + 1, 240);
  if (j >= PACE_FORCE_J && pace240 < PACE_FORCE_THR && j - lastForceJ >= 8) {
    if (qty === 0n && upbar && ((dev30 <= 10 && reg !== 'down') || dev30 <= -25)) {
      lastForceJ = j;
      entryMode = 'pull';
      return cashUsdc >= 110 ? [buyOrder(symbol, 110n * MICRO)] : [];
    }
    if (qty > 0n && gain >= -10 && curValUsdc >= 220) {
      lastForceJ = j;
      return [sellOrder(state, symbol, qtyForUsdc(state, symbol, qty, 110))];
    }
  }

  // core exits: hard stop, trailing stop, milestone trims
  if (qty > 0n) {
    if (gain <= -CORE_SL) {
      coolUntil = j + 8;
      weakUntil = j + COOL_BARS;
      return [sellOrder(state, symbol, qty)];
    }
    const trail = gain >= 110 ? TRAIL_TIGHT : entryMode === 'climb' ? TRAIL_CLIMB : TRAIL;
    if (gain > 5 && peakClose > 0 && 10000 * (c / peakClose - 1) <= -trail) {
      coolUntil = j + 8;
      weakUntil = j + COOL_BARS;
      exitTranche = TRAIL_TRANCHE;
    }
    if (milePending >= 100 && curValUsdc >= 200) {
      milePending -= 100;
      lastTradeJ = j;
      return [sellOrder(state, symbol, qtyForUsdc(state, symbol, qty, 100))];
    }
    for (let mi = 0; mi < MILES.length; mi++) {
      if (gain >= MILES[mi]! && !milesHit.has(mi) && curValUsdc >= 320) {
        milesHit.add(mi);
        mileTilt -= MILE_TRIM;
        milePending = MILE_TRIM - 100;
        lastTradeJ = j;
        return [sellOrder(state, symbol, qtyForUsdc(state, symbol, qty, 100))];
      }
    }
  }

  // target exposure by regime, tilts and risk overlays
  let base: number;
  if (reg === 'up') {
    base = strong ? T_STRONG : T_WEAK;
    if (chop) base = Math.min(base, T_CHOP);
  } else if (reg === 'neu') {
    base = T_NEU;
  } else {
    base = 0;
  }
  if (losingEps >= 2) base *= LOSS_SIZE_FACTOR;
  let target = base + tilt + mileTilt;
  if (qty > 0n && mom10 <= -ADV_TRIM) target = Math.min(target, ADV_TARGET);
  if (qty > 0n && mom10 <= -ADV_EXIT) {
    target = 0;
    coolUntil = Math.max(coolUntil, j + 8);
    weakUntil = Math.max(weakUntil, j + 20);
  }
  target = Math.max(0, Math.min(MAX_EXP, target));
  if (j <= coolUntil) target = Math.min(target, costUsdc);
  if (exitTranche !== null) {
    if (qty <= 0n) exitTranche = null;
    else target = 0;
  }
  let diff = target - costUsdc;
  if (Math.abs(diff) < band) return [];
  if (j - lastTradeJ < PACE) return [];

  if (diff > 0) {
    const aligned = ema(10) > ema(30);
    const pull = (dev30 <= -pullDev || pullFromHi <= -PULL_HI) && upbar;
    const boom = mom10 >= BOOM_MOM10 && mom60 >= BOOM_MOM60;
    const climbCap = GATE_CLIMB + (mom120 !== null && mom120 >= 25 ? 20 : 0) + (pacing ? 10 : 0);
    const climbTrend = mom120 !== null ? mom120 >= 20 : j >= 60 && mom60 >= 55;
    const climb = reg === 'up' && aligned && j >= 55 && climbTrend && mom10 >= CLIMB_MOM_LO && mom10 <= CLIMB_MOM_HI && dev30 <= climbCap;
    const recovery = reg === 'up' && downSince >= 0 && j - downSince >= 50 && mom10 >= 10 && dev30 <= 55 && (mom120 === null || mom120 >= 0);
    if (costUsdc === 0) {
      if (pull) entryMode = 'pull';
      else if (boom) entryMode = 'boom';
      else if (climb || recovery) entryMode = 'climb';
      else if (pacing && dev30 <= 5) entryMode = 'pull';
      else if (pacing && j > 150 && dev30 <= -15 && upbar) entryMode = 'pull';
      else return [];
      if (j <= weakUntil && entryMode !== 'pull') return [];
      if (j <= reentryWeakUntil && entryMode !== 'pull' && dev30 > REENTRY_DEV) return [];
      if (entryMode === 'climb' || entryMode === 'boom') diff = Math.min(diff, PARTIAL_ENTRY);
    } else {
      const pyramid = gain >= 12 && dev30 <= 20 && mom10 >= -15;
      if (mom10 <= -25 && dev30 > -45) return [];
      const paceAdd = pacing === 1 && (gain >= -20 || dev30 <= -30);
      if (!(pull || boom || dev30 <= -pullDev + 8 || tilt > 0 || pyramid || paceAdd)) return [];
    }
    const tr = entryMode === 'boom' && costUsdc < PARTIAL_ENTRY ? BOOM_TRANCHE : entryMode === 'pull' ? 110 : tranche;
    const amt = Math.min(tr, diff, cashUsdc);
    if (amt < 100) return [];
    lastTradeJ = j;
    return [buyOrder(symbol, usdcToMicro(amt))];
  }

  const want = -diff;
  let qval = Math.min(exitTranche !== null ? exitTranche : tranche, want);
  if (qval < 100) qval = want;
  // a target at (or near) zero closes the position outright: no dust remainder
  const q = target <= 5 ? qty : qtyForUsdc(state, symbol, qty, qval);
  lastTradeJ = j;
  return [sellOrder(state, symbol, q)];
}

await runBars({
  onBatch(state, batch: Batch) {
    const sym = state.hello.symbols[0]!;
    const symbol = sym.symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    pushClose(Number(BigInt(bar.c)) / 10 ** sym.price_scale);
    const j = closes.length - 1;
    // fold this batch's fills into episode accounting
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      tradeJs.push(j);
      if (f.side === 'buy') epCost += BigInt(f.notional_quote_units);
      // a sell fill's notional is the proceeds with the fee already deducted
      else epProc += BigInt(f.notional_quote_units);
    }
    if (!state.positions.has(symbol) && epCost > 0n) {
      const lost = epProc < epCost;
      losingEps = lost ? losingEps + 1 : 0;
      epCost = 0n;
      epProc = 0n;
      if (lost) reentryWeakUntil = j + REENTRY_WEAK_BARS;
      peakClose = 0;
      milesHit.clear();
      mileTilt = 0;
      entryMode = null;
    }
    if (state.warmingUp || j < WARMUP_BARS) return [];
    return decide(state, symbol, j);
  },
});
