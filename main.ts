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
// pace projection (filled trades tracked against a linear schedule to 25
// per 240 bars, with bounded-cost probe/trim forcing and a final-window
// guarantee when the schedule slips) keeps the filled-order count above
// the race guardrail of 20 trades per 240 bars without churn, including
// in falling, flat and thin-depth windows where weakness entries starve.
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
const UP_ENTER = 42, UP_EXIT = -12, DN_ENTER = -66, DN_EXIT = 5, REG_CONFIRM = 3;
const STRONG60 = 95, STRONG120 = 23, STRONG_OFF = -5;
const T_STRONG = 880, T_WEAK = 528, T_CHOP = 300, T_NEU = 650, MAX_EXP = 950;
const PULL_DEV = 16, PULL_HI = 18;
const BOOM_MOM10 = 35, BOOM_MOM60 = 50, PARTIAL_ENTRY = 316, BOOM_TRANCHE = 152;
const GATE_CLIMB = 32, CLIMB_MOM_LO = 999, CLIMB_MOM_HI = 35; // climb entry disabled by sweep
const DIP_DEV = 36, DIP_ADD = 64, DIP_OFF = -4;
const RIP_DEV = 42, RIP_DEV_STRONG = 82, RIP_TRIM = 144, RIP_OFF = 8;
const CORE_SL = 90, TRAIL = 55, TRAIL_TIGHT = 22, TRAIL_CLIMB = 36, TRAIL_TRANCHE = 450;
const COOL_BARS = 25, ADV_TRIM = 35, ADV_TARGET = 144, ADV_EXIT = 50;
const MILES = [55, 90, 125, 160], MILE_TRIM = 200, MILE_READD_DEV = -7;
const REENTRY_WEAK_BARS = 40, REENTRY_DEV = 5, LOSS_SIZE_FACTOR = 0.4;
const TRANCHE = 110, BAND = 105, PACE = 1;
const PACE_J = 90, PACE_RECENT = 18;
// Pace projection: trades are scheduled against a linear path to PACE_TARGET
// filled trades per 240 bars (the race guardrail is 20; 25 keeps margin).
// paceDebt = trades behind that schedule; forcing starts once the debt is
// material instead of at a fixed late bar, and a final-window guarantee
// trades at a 2-bar cadence whenever the remaining bars could not otherwise
// fit the trades still needed.
const PACE_TARGET = 25, PACE_START_J = 45, PACE_DEBT_MIN = 2.0, PACE_DEBT_SEVERE = 4.5;
const PACE_TRIM_GAIN = -10, PACE_TRIM_GAIN_B = -35;
const PACE_PROBE_DEV_B = 5, PACE_PROBE_DEV_UP = 30, PACE_BOUNCE_DEV_B = 2;
const PACE_PULL_RELAX = 1, PACE_BOUNCE_RELAX = 1, PACE_PROBE_MAXAGE = 20;
const PACE_GUARANTEE_SPACING = 2, PACE_GUARANTEE_FACTOR = 4;
const PACE_CONVERT_MOM = 20, PACE_STAGE1_CONVERT = 1;
const B_DEV = 40, B_SIZE = 300, B_TP1 = 50, B_TP2 = 65, B_LOCK = 15, B_SL = 49, B_MAX = 40;
const REC_MOM10 = 28, REC_SIZE = 470;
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
let bounce: { age: number; stage: number; size: number; probe?: boolean } | null = null;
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
  // pace projection against the 240-bar schedule (trailing window once past it)
  const e240 = Math.min(j + 1, 240);
  const r240 = tradeJs.filter((t) => j - t < 240).length;
  const paceDebt = (PACE_TARGET * e240) / 240 - r240;
  const paceNeeded = PACE_TARGET - r240;
  const paceRemain = j < 240 ? 239 - j : 240;
  const paceBehind = j >= PACE_START_J && paceDebt >= PACE_DEBT_MIN;
  const paceSevere = j >= PACE_START_J && paceDebt >= PACE_DEBT_SEVERE;
  const paceGuarantee = j < 240 && paceNeeded > 0 && paceRemain <= paceNeeded * PACE_GUARANTEE_FACTOR + 12;
  const pacing = (j > PACE_J && recent < PACE_RECENT) || paceBehind ? 1 : 0;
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
    if (bg <= -B_SL || bounce.age >= (bounce.probe ? PACE_PROBE_MAXAGE : B_MAX)) {
      bounce = null;
      coolUntil = j + 8;
      return qty > 0n ? [sellOrder(state, symbol, qty)] : [];
    }
    if (bounce.probe && mom10 >= PACE_CONVERT_MOM && dev30 >= -30 && c > ema(10)) {
      // a real recovery signal supersedes pace insurance: the probe becomes
      // a full recovery episode at core size instead of flattening on the
      // probe's take-profits ahead of the recovery it was only bridging to
      bounce.probe = false;
      bounce.size = REC_SIZE;
    }
    if (bounce.stage === 0 && bg >= B_TP1) {
      bounce.stage = 1;
      let q = qty / 2n;
      if (state.value(symbol, q) < MIN_NOTIONAL) q = qty;
      return [sellOrder(state, symbol, q)];
    }
    if (bounce.stage === 1 && (bg >= B_TP2 || bg <= B_LOCK)) {
      if (bounce.probe && PACE_STAGE1_CONVERT === 1 && bg >= B_TP2 && mom10 >= 15 && reg !== 'down') {
        // the probe's remainder rides the recovery as a core position
        // instead of flattening into strength the core would have held
        bounce = null;
        entryMode = 'pull';
        return [];
      }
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
  if (reg === 'down' && qty === 0n && j > coolUntil && dev30 <= -bDev && (upbar2 || (PACE_BOUNCE_RELAX === 1 && paceBehind && upbar))) {
    bounce = { age: 0, stage: 0, size: B_SIZE };
    const amt = Math.min(Math.max(tranche, B_SIZE / 2), B_SIZE, cashUsdc);
    return amt >= 100 ? [buyOrder(symbol, usdcToMicro(amt))] : [];
  }

  // pace forcing: projection-driven guardrail insurance. Tier A keeps the
  // original confirmations; tier B (severe debt or the final-window
  // guarantee) drops the up-bar requirement but keeps every forced trade
  // inside an exit discipline whose targets are >=3x the ~15 bps tranche
  // round-trip cost: core pull entries exit on the trailing stop and
  // milestones, down-regime probes run as bounce episodes (+50/+65 bps
  // targets, -49 bps stop) with a shortened time stop so a starved window
  // cycles fast enough to clear the guardrail.
  const paceTierB = paceSevere || paceGuarantee;
  const paceSpacing = paceGuarantee ? PACE_GUARANTEE_SPACING : paceDebt >= 4 ? 3 : paceDebt >= 2.5 ? 5 : 8;
  if ((paceBehind || paceGuarantee) && j - lastForceJ >= paceSpacing) {
    if (qty > 0n && curValUsdc >= 220 && gain >= (paceTierB ? PACE_TRIM_GAIN_B : PACE_TRIM_GAIN)) {
      lastForceJ = j;
      return [sellOrder(state, symbol, qtyForUsdc(state, symbol, qty, 110))];
    }
    if (paceGuarantee && qty > 0n && gain >= -50 && paceNeeded >= 2) {
      lastForceJ = j;
      return [sellOrder(state, symbol, qty)];
    }
    if (qty === 0n && cashUsdc >= 110) {
      if (reg === 'down') {
        const okA = upbar && dev30 <= -25;
        const okB = dev30 <= PACE_BOUNCE_DEV_B && j > coolUntil - (paceGuarantee ? 6 : 4);
        if (paceTierB ? okB : okA) {
          lastForceJ = j;
          bounce = { age: 0, stage: 0, size: 220, probe: true };
          return [buyOrder(symbol, 110n * MICRO)];
        }
      } else {
        const okA = upbar && dev30 <= 10;
        const okB = dev30 <= PACE_PROBE_DEV_B || (reg === 'up' && dev30 <= PACE_PROBE_DEV_UP);
        if (paceTierB ? okB : okA) {
          lastForceJ = j;
          entryMode = 'pull';
          return [buyOrder(symbol, 110n * MICRO)];
        }
      }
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
    const pull = (dev30 <= -pullDev || pullFromHi <= -PULL_HI) && (upbar || (PACE_PULL_RELAX === 1 && paceSevere));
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
