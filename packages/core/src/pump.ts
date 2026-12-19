// Sala Pump v2 — pure rules (shared by engine and web, unit-tested).
import { BRL_TARGET, brlTargetDecision } from "./hunter.ts";
// Owner rule (dez/2026): no brand-new launches. Only memecoins whose POOL is already growing hard, entered only
// when the study of the recorded history says the move is likely to pay US$ 3 (R$ 15) before the stop.
// "Likely" is measured, never assumed: hit rates come from 1-minute snapshots of the last 72 h, and the robot
// uses the conservative lower bound of that rate. Nothing here can make a trade certain.

/** Fixed rules (the owner wants them fixed and automatic). */
export const PUMP_RULES = {
  /** Pool (liquidity) of at least this, now. */
  minPoolUsd: 50_000,
  /** Pair at least 15 minutes old; still requires liquidity, risk and momentum checks. */
  minPairAgeMin: 15,
  /** Setup A: pool +30% and price +20% in 30 min. Setup B: pool +15% and price +10% in 30 min. */
  groupA: { pool: 0.3, price: 0.2 },
  groupB: { pool: 0.15, price: 0.1 },
  /** Price more than this above 30 min ago = parabolic, skipped. */
  maxPriceRun30: 3,
  /** Still riding the move: no more than 8% below the 30-min high. */
  nearHigh: 0.96,
  /** Entry needs the conservative (lower-bound) chance of reaching the target first at or above this. */
  minProbLower: 0.6,
  /** Study must have at least this many samples and distinct coins in the group. */
  minStudyN: 100,
  minStudyMints: 20,
  /** Sizes tried, smallest first: share of the room's equity. A bigger size needs a smaller move for US$ 3. */
  sizeFractions: [0.3],
  /** Extra profit targets tried, as a share of the size. Empty: the target is the fixed R$ 5 (owner rule). */
  targetPcts: [] as number[],
  /** Never aim below this: smaller would be eaten by fees. */
  minTargetPct: 0.05,
  minTargetUsd: 0.2,
  minTradeUsd: 5,
  maxTradeUsd: 10,
  /** Owner rule (dez/2026): one coin at a time (across both rooms, enforced by the engine). */
  maxOpen: 1,
  /** Real round trip (buy then sell back) above this is vetoed. */
  maxRoundTrip: 0.06,
  /** Network fee estimate per swap, used in the plan (priority fee included, account rent comes back on close). */
  feeUsd: 0.03,
  /** Below this equity the room makes one trade at a time with its free balance. */
  smallRoomUsd: 30,
  aiVetoConfidence: 0.7,
  dailyLossPct: 0.35,
  reserveSol: 0.03,
  minSolForFees: 0.012,
  cooldownMin: 120,
} as const;

/** Sala Pump exits: fixed BRL loss cap, then percentage backup stop and time limit. */
export const PUMP_EXIT = {
  /** Close the full position when net unrealized + realized P&L reaches -R$ 7. */
  stopLossBrl: 7,
  /** Owner rule (dez/2026), both rooms: at +R$ 3 net sells everything at once. */
  profitTargetBrl: 3,
  profitCapBrl: 3,
  profitTargetUsdFallback: 0.53,
  /** Network fee of the sell itself (measured ≈ US$ 0.0004; a margin for priority fees). */
  sellFeeUsd: 0.01,
  stopLoss: -0.2,
  maxHoldMin: 90,
} as const;

// ------------------------------------------------------------------ live setup
/** One monitored token as returned by pump_live_setups(). */
export interface LiveSetup {
  mint: string;
  symbol: string | null;
  name: string | null;
  dex_id: string | null;
  pair_created_at: string | null;
  p: number | null;
  l: number | null;
  bu: number | null;
  se: number | null;
  vol_m5: number | null;
  change_m5: number | null;
  change_h1: number | null;
  mcap: number | null;
  risk_level: "ok" | "warn" | "danger" | "unknown" | null;
  risk_flags: { name: string; level: string }[] | null;
  p30: number | null;
  l30: number | null;
  hi30: number | null;
}

export type PumpGroup = "A" | "B";

export interface SetupView {
  group: PumpGroup | null;
  poolGrowth: number | null;
  priceGrowth: number | null;
  fromHigh: number | null;
  buyRatio: number | null;
  ageMin: number | null;
  /** Why it is not a setup (empty when group is set). */
  reasons: string[];
}

export function classifyPumpSetup(x: LiveSetup, now: number, r = PUMP_RULES): SetupView {
  const n = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const p = n(x.p), l = n(x.l), p30 = n(x.p30), l30 = n(x.l30), hi = n(x.hi30);
  const bu = n(x.bu) ?? 0, se = n(x.se) ?? 0;
  const created = x.pair_created_at ? Date.parse(x.pair_created_at) : NaN;
  const v: SetupView = {
    group: null,
    poolGrowth: l != null && l30 ? l / l30 - 1 : null,
    priceGrowth: p != null && p30 ? p / p30 - 1 : null,
    fromHigh: p != null && hi ? p / hi - 1 : null,
    buyRatio: bu + se > 0 ? bu / (bu + se) : null,
    ageMin: Number.isFinite(created) ? (now - created) / 60_000 : null,
    reasons: [],
  };
  if (v.poolGrowth == null || v.priceGrowth == null) v.reasons.push("sem 30 min de histórico");
  if ((l ?? 0) < r.minPoolUsd) v.reasons.push(`pool abaixo de US$ ${r.minPoolUsd / 1000} mil`);
  if (v.ageMin == null) v.reasons.push("idade do par indisponível");
  else if (v.ageMin < r.minPairAgeMin) v.reasons.push("moeda nova demais");
  if (v.fromHigh != null && v.fromHigh < r.nearHigh - 1) v.reasons.push("caiu da máxima de 30 min");
  if (bu < se) v.reasons.push("vendedores dominando");
  if (v.priceGrowth != null && v.priceGrowth > r.maxPriceRun30) v.reasons.push("alta vertical demais");
  if (v.reasons.length) return v;
  if (v.poolGrowth! >= r.groupA.pool && v.priceGrowth! >= r.groupA.price) v.group = "A";
  else if (v.poolGrowth! >= r.groupB.pool && v.priceGrowth! >= r.groupB.price) v.group = "B";
  else v.reasons.push("pool e preço sem crescimento forte em 30 min");
  return v;
}

// ------------------------------------------------------------------ study
export interface StudyGroup {
  group: string;
  n: number;
  mints: number;
  r: number[];
  hit: number[];
  stop_first: number[];
}

export interface PumpStudy {
  at: string;
  hours: number;
  stop: number;
  horizon_min: number;
  groups: StudyGroup[];
}

/** One-sided 95% Wilson lower bound. `n` should be the number of distinct coins (samples of one coin are correlated). */
export function wilsonLower(p: number, n: number, z = 1.645): number {
  if (n <= 0) return 0;
  const z2 = z * z;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return Math.max(0, (centre - margin) / (1 + z2 / n));
}

function interp(xs: number[], ys: number[], x: number): number | null {
  if (!xs.length || xs.length !== ys.length) return null;
  if (x <= xs[0]!) return ys[0]!;
  if (x > xs[xs.length - 1]!) return null;
  for (let i = 1; i < xs.length; i++) {
    if (x <= xs[i]!) {
      const t = (x - xs[i - 1]!) / (xs[i]! - xs[i - 1]!);
      return ys[i - 1]! + t * (ys[i]! - ys[i - 1]!);
    }
  }
  return null;
}

export interface HitChance {
  /** Share of past setups that reached the move before the stop, within the horizon. */
  p: number;
  /** Conservative estimate used for decisions. */
  lower: number;
  /** Share that hit the stop first. */
  stopFirst: number;
  n: number;
  mints: number;
}

/** Chance (from the study) that a setup of this group moves +`move` before −stop. Null = outside the study. */
export function hitChance(study: PumpStudy | null, group: string, move: number): HitChance | null {
  const g = study?.groups.find((x) => x.group === group);
  if (!g) return null;
  const p = interp(g.r.map(Number), g.hit.map(Number), move);
  const s = interp(g.r.map(Number), g.stop_first.map(Number), move);
  if (p == null || s == null) return null;
  return { p, lower: wilsonLower(p, g.mints), stopFirst: s, n: g.n, mints: g.mints };
}

/** Price move needed for `targetUsd` net at `sizeUsd`, after both network fees and the round-trip cost. */
export function requiredMove(targetUsd: number, sizeUsd: number, roundTrip: number, r = PUMP_RULES): number {
  return (targetUsd + 2 * r.feeUsd) / sizeUsd + roundTrip;
}

export interface EntryPlan {
  sizeUsd: number;
  /** Net profit (US$) that closes this trade: proportional to the size, at most R$ 15. */
  targetUsd: number;
  move: number;
  chance: HitChance;
  /** Expected result in US$ (study rates). */
  evUsd: number;
}

/**
 * Sizes to try. With a small fixed target (R$ 3) a big size risks a lot on the stop for little gain, and a tiny
 * one needs a big move: the planner tries shares of the balance plus a few fixed amounts and keeps the one with
 * the best expected result among those with a good chance.
 */
export function pumpSizes(equityUsd: number, freeUsd: number, r = PUMP_RULES): number[] {
  const cap = (v: number) => Math.floor(Math.min(v, freeUsd, r.maxTradeUsd) * 100) / 100;
  const fromShares = equityUsd < r.smallRoomUsd ? [0.25, 0.35].map((f) => freeUsd * f) : r.sizeFractions.map((f) => equityUsd * f);
  return [...new Set([...fromShares, 5, 6, 8, 10].map(cap))].filter((v) => v >= r.minTradeUsd).sort((a, b) => a - b);
}

/**
 * Owner rule (dez/2026): the profit target is proportional to the balance, up to R$ 15.
 * For each size, the largest target whose conservative chance of coming first is high enough and whose
 * expected result is positive; across sizes, the plan with the largest target (smaller size on ties).
 */
export function planPumpEntry(
  o: { study: PumpStudy | null; group: PumpGroup; equityUsd: number; freeUsd: number; maxTargetUsd: number; roundTrip: number },
  r = PUMP_RULES,
  x = PUMP_EXIT,
): { plan: EntryPlan; reason: null } | { plan: null; reason: string } {
  const g = o.study?.groups.find((s) => s.group === o.group);
  if (!g || g.n < r.minStudyN || g.mints < r.minStudyMints) return { plan: null, reason: `estudo ainda pequeno para o grupo ${o.group}` };
  if (o.freeUsd < r.minTradeUsd) return { plan: null, reason: `saldo livre abaixo de US$ ${r.minTradeUsd}` };
  let chosen: EntryPlan | null = null;
  let best: { lower: number; size: number; target: number } | null = null;
  for (const size of pumpSizes(o.equityUsd, o.freeUsd, r)) {
    const floor = Math.min(o.maxTargetUsd, Math.max(r.minTargetUsd, r.minTargetPct * size));
    const targets = [o.maxTargetUsd, ...r.targetPcts.map((p) => p * size)]
      .map((t) => Math.floor(Math.min(t, o.maxTargetUsd) * 100) / 100)
      .filter((t) => t >= floor);
    for (const target of [...new Set(targets)].sort((a, b) => b - a)) {
      const move = requiredMove(target, size, o.roundTrip, r);
      const chance = hitChance(o.study, o.group, move);
      if (!chance) continue;
      if (!best || chance.lower > best.lower) best = { lower: chance.lower, size, target };
      const loss = size * -x.stopLoss + 2 * r.feeUsd;
      const ev = chance.p * target - chance.stopFirst * loss - (1 - chance.p - chance.stopFirst) * 2 * r.feeUsd;
      if (chance.lower >= r.minProbLower && ev > 0) {
        if (!chosen || target > chosen.targetUsd || (target === chosen.targetUsd && ev > chosen.evUsd)) chosen = { sizeUsd: size, targetUsd: target, move, chance, evUsd: Math.round(ev * 100) / 100 };
        break;
      }
    }
  }
  if (chosen) return { plan: chosen, reason: null };
  if (!best) return { plan: null, reason: "nenhuma meta possível dentro do estudo com este saldo" };
  return { plan: null, reason: `melhor chance ${Math.round(best.lower * 100)}% (lucro de US$ ${best.target.toFixed(2)} com US$ ${best.size.toFixed(2)}); mínimo ${Math.round(r.minProbLower * 100)}% com resultado esperado positivo` };
}


/**
 * Sala Pump planner: choose the profit objective from the historical move distribution,
 * maximizing estimated value subject to the conservative probability floor. The main room
 * continues to use planPumpEntry and its existing rules.
 */
export function planPumpEntryDynamic(
  o: { study: PumpStudy | null; group: PumpGroup; equityUsd: number; freeUsd: number; roundTrip: number },
  r = PUMP_RULES,
  x = PUMP_EXIT,
): { plan: EntryPlan; reason: null } | { plan: null; reason: string } {
  const g = o.study?.groups.find((s) => s.group === o.group);
  if (!g || g.n < r.minStudyN || g.mints < r.minStudyMints) {
    return { plan: null, reason: `estudo ainda pequeno para o grupo ${o.group}` };
  }
  if (o.freeUsd < r.minTradeUsd) return { plan: null, reason: `saldo livre abaixo de US$ ${r.minTradeUsd}` };
  let chosen: EntryPlan | null = null;
  let best: { lower: number; size: number; target: number } | null = null;
  for (const size of pumpSizes(o.equityUsd, o.freeUsd, r)) {
    const moves = [...new Set(g.r.map(Number).filter((v) => Number.isFinite(v) && v > 0))].sort((a, b) => a - b);
    for (const move of moves) {
      const target = Math.floor((size * (move - o.roundTrip) - 2 * r.feeUsd) * 100) / 100;
      if (target < r.minTargetUsd) continue;
      const chance = hitChance(o.study, o.group, move);
      if (!chance) continue;
      if (!best || chance.lower > best.lower) best = { lower: chance.lower, size, target };
      const loss = size * -x.stopLoss + 2 * r.feeUsd;
      const ev = chance.p * target - chance.stopFirst * loss -
        Math.max(0, 1 - chance.p - chance.stopFirst) * 2 * r.feeUsd;
      if (chance.lower >= r.minProbLower && ev > 0) {
        if (!chosen || ev > chosen.evUsd || (ev === chosen.evUsd && target > chosen.targetUsd)) {
          chosen = { sizeUsd: size, targetUsd: target, move, chance, evUsd: Math.round(ev * 100) / 100 };
        }
      }
    }
  }
  if (chosen) return { plan: chosen, reason: null };
  if (!best) return { plan: null, reason: "nenhuma meta positiva dentro do estudo com este saldo" };
  return { plan: null, reason: `melhor chance ${Math.round(best.lower * 100)}% (meta estimada US$ ${best.target.toFixed(2)} com US$ ${best.size.toFixed(2)}); mínimo ${Math.round(r.minProbLower * 100)}% com resultado esperado positivo` };
}

// ------------------------------------------------------------------ exits
/** Profit target in US$ from the R$ target at the current quote (fallback when the quote is missing). */
export function pumpProfitTargetUsd(usdBrl: number | null, x = PUMP_EXIT): number {
  return usdBrl != null && usdBrl > 0 ? Math.round((x.profitTargetBrl / usdBrl) * 100) / 100 : x.profitTargetUsdFallback;
}

export interface PumpOpen {
  costBasisUsd: number;
  /** Sells already done on this position (0 = none). */
  partials?: number;
  /** Highest sell value seen (for the R$ 5 guarantee). */
  peakValueUsd: number;
  /** Already booked on the position (the buy's network fee comes in negative). */
  realizedUsd: number;
  openedAt: string;
}

export type PumpExit = { action: "hold"; reason: null } | { action: "exit"; reason: string } | { action: "partial"; fraction: number; reason: string };

/** R$ 10 cap in dollars at the current quote. */
export function pumpProfitCapUsd(usdBrl: number | null, x = PUMP_EXIT): number {
  return Math.round((x.profitCapBrl / (usdBrl != null && usdBrl > 0 ? usdBrl : x.profitTargetBrl / x.profitTargetUsdFallback)) * 100) / 100;
}

/**
 * Owner rule (dez/2026): when the coin swings up and down too much, take any profit of at least R$ 1 instead of
 * waiting for the R$ 3 target. "Too much" = in the last 3 min the sell value moved 8%+ from low to high AND turned
 * at least twice by 4%+ (a zigzag, not a clean climb).
 */
export const CHOP_EXIT = { windowMin: 3, minRangePct: 0.08, swingPct: 0.04, minSwings: 2, minSamples: 6, minNetBrl: 1 };

export interface ValueSample {
  t: number;
  v: number;
}

/** Zigzag check on the recent sell values of a position. */
export function choppiness(samples: ValueSample[], now: number, x = CHOP_EXIT): { choppy: boolean; rangePct: number; swings: number } {
  const vals = samples.filter((s) => now - s.t <= x.windowMin * 60_000 && s.v > 0).map((s) => s.v);
  if (vals.length < x.minSamples) return { choppy: false, rangePct: 0, swings: 0 };
  const hi = Math.max(...vals);
  const lo = Math.min(...vals);
  const rangePct = (hi - lo) / lo;
  // Zigzag: count reversals of at least swingPct (the first move is a direction, not a reversal).
  let swings = 0;
  let trend: 0 | 1 | -1 = 0;
  let ext = vals[0]!;
  let hi0 = vals[0]!;
  let lo0 = vals[0]!;
  for (const v of vals.slice(1)) {
    if (trend === 0) {
      hi0 = Math.max(hi0, v);
      lo0 = Math.min(lo0, v);
      if ((v - lo0) / lo0 >= x.swingPct) [trend, ext] = [1, v];
      else if ((hi0 - v) / hi0 >= x.swingPct) [trend, ext] = [-1, v];
    } else if (trend === 1) {
      if (v > ext) ext = v;
      else if ((ext - v) / ext >= x.swingPct) [swings, trend, ext] = [swings + 1, -1, v];
    } else {
      if (v < ext) ext = v;
      else if ((v - ext) / ext >= x.swingPct) [swings, trend, ext] = [swings + 1, 1, v];
    }
  }
  return { choppy: rangePct >= x.minRangePct && swings >= x.minSwings, rangePct, swings };
}

/** `targetUsd` = R$ 5 floor, `capUsd` = R$ 10, both in dollars. `chop` = choppiness of the recent sell values. */
export function evaluatePumpExit(
  p: PumpOpen,
  valueUsd: number,
  now: number,
  targetUsd: number = PUMP_EXIT.profitTargetUsdFallback,
  capUsd: number = targetUsd * 2,
  x = PUMP_EXIT,
  chop?: { choppy: boolean; rangePct: number; swings: number; minNetUsd: number } | null,
): PumpExit {
  const basis = p.costBasisUsd;
  if (!(basis > 0)) return { action: "exit", reason: "posição sem custo registrado" };
  const ret = valueUsd / basis - 1;
  const pct = (v: number) => `${v >= 0 ? "+" : ""}${Math.round(v * 100)}%`;
  const netGain = valueUsd - basis + p.realizedUsd - x.sellFeeUsd;
  const d = brlTargetDecision({ netNow: netGain, valueUsd, peakValueUsd: p.peakValueUsd, basisUsd: basis, partials: p.partials ?? 0 }, { floorUsd: targetUsd, capUsd }, { ...BRL_TARGET, floorBrl: x.profitTargetBrl, capBrl: x.profitCapBrl, sellFeeUsd: x.sellFeeUsd });
  if (d?.kind === "exit") return { action: "exit", reason: d.reason };
  if (d?.kind === "partial") return { action: "partial", fraction: d.fraction, reason: d.reason };
  if (chop?.choppy && netGain >= chop.minNetUsd) {
    const brl = netGain * (x.profitCapBrl / capUsd);
    return { action: "exit", reason: `moeda oscilando demais (${Math.round(chop.rangePct * 100)}% de sobe e desce em ${CHOP_EXIT.windowMin} min, ${chop.swings} viradas): garantindo o lucro de +US$ ${netGain.toFixed(2)} (≈ R$ ${brl.toFixed(2)})` };
  }
  if (ret <= x.stopLoss) return { action: "exit", reason: `stop: ${pct(ret)}` };
  const ageMin = (now - Date.parse(p.openedAt)) / 60_000;
  if (ageMin >= x.maxHoldMin) return { action: "exit", reason: `tempo máximo de ${x.maxHoldMin} min (${pct(ret)})` };
  return { action: "hold", reason: null };
}

/** Heartbeat block for the Sala Pump. */
export interface PumpInfo {
  enabled: boolean;
  wallet: {
    status: "no_master_key" | "ready" | "key_mismatch" | "error";
    address: string | null;
    sol: number | null;
    usdc: number | null;
    checked_at: string | null;
    reconciled: boolean | null;
    reconcile_note: string | null;
  };
  /** Coins monitored now and how many are in a growing-pool setup. */
  watching: number;
  setups_now: number;
  analyzed: number;
  entered_today: number;
  open: number;
  executing: number;
  last_cycle_at: string | null;
  /** Study behind every entry. */
  study_at: string | null;
  /** Legacy display fields retained for older clients; Sala Pump exits are equity-based. */
  target_usd: number;
  cap_usd?: number;
  equity_guard?: {
    equity_usd: number | null;
    peak_equity_usd: number | null;
    peak_equity_brl: number | null;
    next_target_brl: number | null;
    drawdown_trigger_brl: number | null;
    liquidation_reason: string | null;
    halted: boolean;
  };
  /** Why new entries are on hold while the robot is on (null = free to trade). */
  blocked: string | null;
  ai: string | null;
  /** Last thing the room's AI decided, in plain words. */
  ai_stats?: { answered: number; failed: number; lastError: string | null; lastAnswerAt: string | null };
  thought: { at: string; text: string } | null;
}
// owner small-balance exit rules 2026-12-19
/**
 * Owner small-balance profile (2026-12-19). The wallet is only a few
 * dollars, so a single pump position is capped near R$7 and the exit
 * rules below are the ones recorded in the database: hard stop -20%
 * (max loss about R$1.40 / US$0.25), sell 50% at +10%, then trail the
 * remainder by 10% from the peak, checking price at least every 15s.
 */
export const PUMP_SMALL_BALANCE = {
  maxPositionUsd: 1.25,
  maxLossPerTradeUsd: 0.25,
  maxDailyLossUsd: 0.5,
  hardStopPct: 0.2,
  partialTakeProfitPct: 0.1,
  partialFraction: 0.5,
  trailingStopPct: 0.1,
  priceCheckSeconds: 15,
} as const;

Object.assign(PUMP_RULES, {
  minTradeUsd: 1,
  maxTradeUsd: PUMP_SMALL_BALANCE.maxPositionUsd,
  dailyLossPct: 0.14,
});

const pumpExitMutable = PUMP_EXIT as unknown as Record<string, number>;
Object.assign(pumpExitMutable, {
  stopLossBrl: 1.4,
  profitTargetBrl: 0.7,
  profitCapBrl: 0.7,
  profitTargetUsdFallback: 0.13,
});
/**
 * Owner strong-uptrend-only profile (2026-12-19): enter only on a big,
 * confirmed rise, never on a weak or already-parabolic move.
 * - pool liquidity at least US$150k, pair at least 60 minutes old;
 * - group A: pool +50% and price +35% in 30m;
 * - group B: pool +35% and price +25% in 30m;
 * - reject if price already ran more than +80% in 30m (parabolic);
 * - price must be within 3% of the 30m high (still rising, not fading).
 * Buyer dominance is enforced in the engine scan (buys >= 2x sells).
 */
export const PUMP_STRONG_ENTRY = {
  minPoolUsd: 150_000,
  minPairAgeMin: 60,
  groupA: { pool: 0.5, price: 0.35 },
  groupB: { pool: 0.35, price: 0.25 },
  maxPriceRun30: 1.8,
  maxDropFromHigh: 0.03,
  minBuySellRatio: 2,
  minVolumeM5Usd: 10_000,
} as const;

const pumpRulesMutable = PUMP_RULES as unknown as Record<string, unknown>;
Object.assign(pumpRulesMutable, {
  minPoolUsd: PUMP_STRONG_ENTRY.minPoolUsd,
  minPairAgeMin: PUMP_STRONG_ENTRY.minPairAgeMin,
  maxPriceRun30: PUMP_STRONG_ENTRY.maxPriceRun30,
  maxDropFromHigh: PUMP_STRONG_ENTRY.maxDropFromHigh,
});
Object.assign(PUMP_RULES.groupA as unknown as Record<string, number>, PUMP_STRONG_ENTRY.groupA);
Object.assign(PUMP_RULES.groupB as unknown as Record<string, number>, PUMP_STRONG_ENTRY.groupB);

/** Rug emergency-exit thresholds, checked every manage cycle (5s). */
export const PUMP_RUG_GUARD = {
  liquidityDropPct: 0.3,
  minLiquidityUsd: 100_000,
  priceDropPct: 0.25,
  volumeCollapsePct: 0.7,
  sellBuyRatio: 3,
  maxLpUnlockedPct: 10,
  maxTopHolderPct: 25,
} as const;
