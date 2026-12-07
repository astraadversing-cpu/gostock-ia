// Hunter Engine rules: features → score, Risk Guardian vetoes, sizing and exits.
// Pure functions. Thresholds follow the architecture document and are starting values
// to be recalibrated with paper-trading data. The score is a ranking, not a probability.

export interface TokenState {
  mint: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeM5: number | null;
  volumeH1: number | null;
  buysM5: number | null;
  sellsM5: number | null;
  changeM5: number | null;
  changeH1: number | null;
  marketCapUsd: number | null;
  snapshotAt: string | null;
  riskLevel: "ok" | "warn" | "danger" | "unknown" | null;
  riskCheckedAt: string | null;
  /** RugCheck's only "danger" is unlocked LP (see effectiveRisk): blocks new entries. */
  lpUnlocked?: boolean;
  /** When the pool was created (DexScreener), for the unlocked-LP exception. */
  pairCreatedAt?: string | null;
}

export interface HistoryPoint {
  ts: string;
  priceUsd: number | null;
  changeM5: number | null;
  volumeM5: number | null;
}

export interface Features {
  m5: number | null;
  h1: number | null;
  accel: number | null; // m5 now minus mean m5 of 5–15 min ago (percentage points)
  volRel: number | null; // 5m volume vs average 5m slice of the last hour
  buyRatio: number | null; // buys / (buys + sells), last 5 min
  trades5m: number | null;
  liquidityUsd: number | null;
  extension: number | null; // price / mean price of the last hour − 1
  sigma1m: number | null; // std dev of 1-minute returns
  liqToMcap: number | null;
  snapshotAgeS: number | null;
  riskLevel: TokenState["riskLevel"];
  lpUnlocked: boolean;
  /** Pool age in hours (null = unknown). */
  pairAgeH?: number | null;
  roundTripCost: number | null; // 0.03 = 3 %, from Jupiter quotes
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export function computeFeatures(t: TokenState, history: HistoryPoint[], now: number, roundTripCost: number | null = null): Features {
  const hist = [...history].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const older = hist.filter((p) => {
    const age = (now - Date.parse(p.ts)) / 60_000;
    return age >= 5 && age <= 15 && p.changeM5 != null;
  });
  const accel = t.changeM5 != null && older.length >= 3 ? t.changeM5 - mean(older.map((p) => p.changeM5!)) : null;

  const lastHour = hist.filter((p) => now - Date.parse(p.ts) <= 3_600_000 && p.priceUsd != null);
  const extension = t.priceUsd != null && lastHour.length >= 10 ? t.priceUsd / mean(lastHour.map((p) => p.priceUsd!)) - 1 : null;

  const recent = hist.filter((p) => now - Date.parse(p.ts) <= 30 * 60_000 && p.priceUsd != null && p.priceUsd > 0);
  let sigma1m: number | null = null;
  if (recent.length >= 10) {
    const rets: number[] = [];
    for (let i = 1; i < recent.length; i++) rets.push(recent[i]!.priceUsd! / recent[i - 1]!.priceUsd! - 1);
    const m = mean(rets);
    sigma1m = Math.sqrt(mean(rets.map((r) => (r - m) ** 2)));
  }

  const trades = t.buysM5 != null && t.sellsM5 != null ? t.buysM5 + t.sellsM5 : null;
  return {
    m5: t.changeM5,
    h1: t.changeH1,
    accel,
    volRel: t.volumeM5 != null && t.volumeH1 && t.volumeH1 > 0 ? t.volumeM5 / (t.volumeH1 / 12) : null,
    buyRatio: trades ? t.buysM5! / trades : null,
    trades5m: trades,
    liquidityUsd: t.liquidityUsd,
    extension,
    sigma1m,
    liqToMcap: t.liquidityUsd != null && t.marketCapUsd ? t.liquidityUsd / t.marketCapUsd : null,
    snapshotAgeS: t.snapshotAt ? Math.round((now - Date.parse(t.snapshotAt)) / 1000) : null,
    riskLevel: t.riskLevel,
    lpUnlocked: Boolean(t.lpUnlocked),
    pairAgeH: t.pairCreatedAt ? Math.max(0, (now - Date.parse(t.pairCreatedAt)) / 3_600_000) : null,
    roundTripCost,
  };
}

export interface ScoreResult {
  score: number;
  tier: "strong" | "moderate" | "rejected";
  components: Record<string, number>;
  penalties: string[];
}

/** 0–100 ranking. Missing inputs score zero for their component; they never help. */
export function scoreOpportunity(f: Features): ScoreResult {
  const c: Record<string, number> = {};
  let h1Part = f.h1 != null ? clamp01(f.h1 / 60) : 0;
  if (f.h1 != null && f.h1 > 300) h1Part *= 0.5; // already exploded: less upside, more reversal risk
  const m5Part = f.m5 != null && f.m5 > 0 ? clamp01(f.m5 / 8) : 0;
  const accelPart = f.accel != null && f.accel > 0 ? clamp01(f.accel / 5) : 0;
  c.momentum = 25 * (0.5 * h1Part + 0.3 * m5Part + 0.2 * accelPart);
  c.volume = 20 * (f.volRel != null ? clamp01((f.volRel - 1) / 2) : 0);
  c.buyPressure = 15 * (f.buyRatio != null ? clamp01((f.buyRatio - 0.5) / 0.2) : 0);
  c.liquidity = 15 * (f.liquidityUsd != null && f.liquidityUsd > 25_000 ? clamp01(Math.log10(f.liquidityUsd / 25_000) / Math.log10(8)) : 0);
  c.distribution = { ok: 10, warn: 5, unknown: 2, danger: 0 }[f.riskLevel ?? "unknown"] ?? 0;
  c.cost = f.roundTripCost == null ? 5 : 10 * clamp01((0.06 - f.roundTripCost) / 0.05);
  c.volatility = f.sigma1m == null ? 0 : f.sigma1m >= 0.005 && f.sigma1m <= 0.06 ? 5 : 2;

  const penalties: string[] = [];
  let penalty = 0;
  if (f.trades5m != null && f.trades5m < 20 && (f.volRel ?? 0) > 3) {
    penalty += 10;
    penalties.push("volume alto com poucas transações");
  }
  if (f.h1 != null && f.h1 > 500) {
    penalty += 10;
    penalties.push("alta acima de 500% em 1 h");
  }
  if (f.buyRatio != null && f.buyRatio > 0.97 && (f.trades5m ?? 0) > 30) {
    penalty += 5;
    penalties.push("quase nenhuma venda (possível bloqueio de venda)");
  }
  if (f.liqToMcap != null && f.liqToMcap < 0.03) {
    penalty += 5;
    penalties.push("liquidez menor que 3% do market cap");
  }
  c.manipulation = -Math.min(30, penalty);

  const score = Math.max(0, Math.min(100, Math.round(Object.values(c).reduce((a, b) => a + b, 0))));
  return { score, tier: score >= STRONG_SCORE ? "strong" : score >= 60 ? "moderate" : "rejected", components: c, penalties };
}

// ---------------- Risk Guardian ----------------

export interface Limits {
  maxExposurePct: number;
  positionSizePct: number;
  maxPerTradeUsd: number;
  maxLossPerTradeUsd: number;
  maxDailyLossUsd: number;
  maxDrawdownPct: number;
  maxOpenPositions: number;
  maxSlippageBps: number;
  minOperationalCapitalUsd: number;
}

export interface PortfolioState {
  equityUsd: number;
  availableUsd: number;
  openCostUsd: number;
  openPositions: number;
  openMints: Set<string>;
  /** Tokens exited recently and still in quarantine (see EXIT_COOLDOWN). */
  cooldownMints?: Set<string>;
  realizedTodayUsd: number;
  peakEquityUsd: number;
}

// ---------------- Risk classification ----------------

/**
 * RugCheck "danger" flags that alone do not mean a scam: unlocked LP is very common on memecoin pools.
 * Real scam signs (holder concentration, mint/freeze authority, anything unknown) stay hard vetoes.
 */
export const SOFT_DANGER_FLAGS = new Set(["Large Amount of LP Unlocked"]);

export function effectiveRisk(level: TokenState["riskLevel"], flags: { name: string; level: string }[] | null | undefined): { level: TokenState["riskLevel"]; lpUnlocked: boolean } {
  if (level !== "danger" || !Array.isArray(flags)) return { level, lpUnlocked: false };
  const danger = flags.filter((f) => f.level === "danger");
  if (danger.length > 0 && danger.every((f) => SOFT_DANGER_FLAGS.has(f.name))) return { level: "warn", lpUnlocked: true };
  return { level, lpUnlocked: false };
}

/** Score from which a position gets full size; between STRONG_SCORE and this, half size. */
export const FULL_SIZE_SCORE = 75;

/** Conviction sizing: half size for borderline scores or unlocked LP, full otherwise. */
export function convictionMultiplier(score: number, lpUnlocked: boolean): number {
  return score < FULL_SIZE_SCORE || lpUnlocked ? 0.5 : 1;
}

/** Aggressiveness fixed at "Moderado" by the owner: score ≥ 70 and price up to 60% above the 1h average. */
export const STRONG_SCORE = 70;

export const ENTRY_GATES = {
  minLiquidityUsd: 25_000,
  maxSnapshotAgeS: 150,
  maxExtension: 0.6,
  maxRoundTripCost: 0.06,
};

/**
 * Owner rule (dez/2026): only a material net loss triggers a 4 h token quarantine.
 * Small losses do not block a re-entry; profitable exits retain the 2 h cooldown.
 */
export const EXIT_COOLDOWN = { severeLossPct: 20, afterSevereLossH: 4, afterProfitH: 2 };

/** True while a recently closed token is quarantined. Loss severity is net realized loss / original cost. */
export function inCooldown(closedAt: string, realizedPnl: number, costBasisUsd: number, now: number): boolean {
  const ageH = (now - Date.parse(closedAt)) / 3_600_000;
  if (!Number.isFinite(ageH) || ageH < 0) return false;
  if (realizedPnl < 0) {
    if (!Number.isFinite(costBasisUsd) || costBasisUsd <= 0) return false;
    const lossPct = (-realizedPnl / costBasisUsd) * 100;
    return lossPct >= EXIT_COOLDOWN.severeLossPct && ageH < EXIT_COOLDOWN.afterSevereLossH;
  }
  return ageH < EXIT_COOLDOWN.afterProfitH;
}

/** Vetoes that do not depend on a quote. Any veto blocks the entry. */
export function preQuoteVetoes(mint: string, f: Features, p: PortfolioState, l: Limits): string[] {
  const v: string[] = [];
  if (f.riskLevel === "danger") v.push("RugCheck aponta risco crítico");
  if (f.riskLevel == null || f.riskLevel === "unknown") v.push("risco do token ainda não verificado");
  // Owner rule (dez/2026): pools with unlocked LP can be drained by the creator at any time. Allowing all of them
  // lost NOF, SHKRELI and Vtrain to rugs the same night (small, hours-old pools). Now only big, older pools pass
  // (half size + modo relâmpago); small or young ones stay blocked.
  if (f.lpUnlocked && !unlockedLpAllowed(f)) v.push(`liquidez do pool destravada (só libera com pool de US$ ${UNLOCKED_LP.minLiquidityUsd / 1000} mil e ${UNLOCKED_LP.minPairAgeH} h de vida)`);
  if ((f.liquidityUsd ?? 0) < ENTRY_GATES.minLiquidityUsd) v.push(`liquidez abaixo de US$ ${ENTRY_GATES.minLiquidityUsd / 1000} mil`);
  if (f.snapshotAgeS == null || f.snapshotAgeS > ENTRY_GATES.maxSnapshotAgeS) v.push("dados de mercado desatualizados");
  if (f.extension != null && f.extension > ENTRY_GATES.maxExtension) v.push(`preço mais de ${Math.round(ENTRY_GATES.maxExtension * 100)}% acima da média da última hora`);
  if (p.openMints.has(mint)) v.push("já existe posição neste token");
  if (p.cooldownMints?.has(mint)) v.push("quarentena: o bot saiu desta moeda há pouco");
  if (p.openPositions >= l.maxOpenPositions) v.push("limite de posições simultâneas atingido");
  if (p.realizedTodayUsd <= -l.maxDailyLossUsd) v.push("perda máxima diária atingida");
  if (p.peakEquityUsd > 0 && (p.peakEquityUsd - p.equityUsd) / p.peakEquityUsd >= l.maxDrawdownPct / 100) v.push("limite de drawdown atingido");
  if (p.equityUsd > 0 && (p.openCostUsd / p.equityUsd) * 100 >= l.maxExposurePct) v.push("exposição máxima atingida");
  if (p.availableUsd < l.minOperationalCapitalUsd) v.push("capital disponível abaixo do mínimo operacional");
  return v;
}

export function postQuoteVetoes(roundTripCost: number | null, l: Limits): string[] {
  if (roundTripCost == null) return ["sem cotação de ida e volta na Jupiter (saída não comprovada)"];
  const v: string[] = [];
  if (roundTripCost > ENTRY_GATES.maxRoundTripCost) v.push(`custo de ida e volta ${(roundTripCost * 100).toFixed(1)}% acima de 6%`);
  if (roundTripCost * 10_000 > 2 * l.maxSlippageBps) v.push("custo de ida e volta acima do dobro do slippage máximo configurado");
  return v;
}

/** Initial stop distance (fraction), volatility-based, between 6% and 15%. */
export function initialStopDistance(sigma1m: number | null): number {
  if (sigma1m == null) return 0.15;
  return Math.min(0.15, Math.max(0.06, 3 * sigma1m * Math.sqrt(5)));
}

/** Smallest of: % of available, per-trade cap, 2% of pool liquidity, and the size whose stop costs maxLoss. */
export function positionSize(p: PortfolioState, l: Limits, liquidityUsd: number, stopDistance: number): number {
  const exposureRoom = Math.max(0, (l.maxExposurePct / 100) * p.equityUsd - p.openCostUsd);
  const size = Math.min(
    (l.positionSizePct / 100) * p.availableUsd,
    l.maxPerTradeUsd,
    0.02 * liquidityUsd,
    l.maxLossPerTradeUsd / stopDistance,
    exposureRoom,
    p.availableUsd,
  );
  return Math.max(0, Math.floor(size * 100) / 100);
}

// ---------------- Exits ----------------

export interface OpenPosition {
  costBasisUsd: number; // cost of the remaining quantity
  peakValueUsd: number; // highest exit value seen for the remaining quantity
  partials: number;
  entryLiquidityUsd: number;
  peakVolumeM5: number;
  sellsDominantCount: number;
  openedAt: string;
  stopDistance: number;
  entryRiskLevel: TokenState["riskLevel"];
  /** Net result already booked on this position (entry fee, partial sales). */
  realizedUsd?: number;
  /** USD originally spent on the entry (whole position, before partial sales). */
  entryCostUsd?: number;
  /** Entered with unlocked LP: the creator can drain the pool at any time → "modo relâmpago". */
  lpUnlocked?: boolean;
  /** Copy trade: the copied trader decides profit-taking (we sell when they sell); only protective exits apply here. */
  copied?: boolean;
}

/**
 * Owner rule (dez/2026), "modo relâmpago" for unlocked-LP tokens: both rugs of the day (NOF, SHKRELI) rose
 * steadily for ~35 min and were drained at once. Take a quick +10% net or leave after 20 min, whatever comes first.
 */
export const FLASH_EXIT = { takeProfitPct: 0.1, maxHoldMin: 20 };

/** Unlocked LP is accepted only on pools this big and this old (owner choice, dez/2026). */
export const UNLOCKED_LP = { minLiquidityUsd: 100_000, minPairAgeH: 24 };

export function unlockedLpAllowed(f: Pick<Features, "liquidityUsd" | "pairAgeH">): boolean {
  return (f.liquidityUsd ?? 0) >= UNLOCKED_LP.minLiquidityUsd && (f.pairAgeH ?? 0) >= UNLOCKED_LP.minPairAgeH;
}

/** Copy trades: also leave at the profit target or after this long, even if the copied trader keeps holding. */
export const COPY_MAX_HOLD_H = 6;

/** Copy trades: trailing distance from the peak before we leave on our own (the trader usually exits first). */
export const COPY_TRAIL = 0.3;

/**
 * Owner rule (dez/2026), both rooms, profit in REAIS net of fees: at +R$ 3 it sells EVERYTHING at once and moves on
 * (R$ 10 was tried, but with the balances after the P=NIS rug no entry reached the 55% chance).
 * (floor = cap turns the two-step mode off; with floor < cap it would sell half at the floor and let the rest
 * run to the cap with a 10% trailing — the "half at R$ 4, rest to R$ 10" variant, kept in the code.)
 */
export const BRL_TARGET = { floorBrl: 4, capBrl: 4, firstSellFraction: 0.5, runnerTrail: 0.1, fallbackUsdBrl: 5.6, sellFeeUsd: 0.01 };

export type TargetDecision = { kind: "partial"; fraction: number; reason: string } | { kind: "exit"; reason: string } | null;

/**
 * R$ 4 / R$ 10 rule. `netNow` = total net result of the trade so far (already sold part + what is left, fees out);
 * `valueUsd`/`peakValueUsd`/`basisUsd` refer to what is still held; `partials` = sells already done.
 */
export function brlTargetDecision(o: { netNow: number; valueUsd: number; peakValueUsd: number; basisUsd: number; partials: number }, x: UsdTargets, t = BRL_TARGET): TargetDecision {
  const brl = (usd: number) => (usd * (t.capBrl / x.capUsd)).toFixed(2);
  if (o.netNow >= x.capUsd) return { kind: "exit", reason: `meta de R$ ${t.capBrl} atingida: +US$ ${o.netNow.toFixed(2)} líquido (≈ R$ ${brl(o.netNow)})` };
  if (x.floorUsd >= x.capUsd) return null; // single target: no half sale, no runner
  if (o.partials === 0) {
    if (o.netNow >= x.floorUsd) return { kind: "partial", fraction: t.firstSellFraction, reason: `R$ ${t.floorBrl} atingidos (+US$ ${o.netNow.toFixed(2)}): vende metade e garante o lucro; a outra metade segue até R$ ${t.capBrl}` };
    return null;
  }
  const peak = Math.max(o.peakValueUsd, o.valueUsd);
  if (peak > 0 && o.valueUsd <= peak * (1 - t.runnerTrail)) return { kind: "exit", reason: `stop móvel: a metade restante caiu ${Math.round(t.runnerTrail * 100)}% do topo (total +US$ ${o.netNow.toFixed(2)} ≈ R$ ${brl(o.netNow)})` };
  if (o.basisUsd > 0 && o.valueUsd <= o.basisUsd) return { kind: "exit", reason: `metade restante voltou ao preço de entrada (total +US$ ${o.netNow.toFixed(2)} ≈ R$ ${brl(o.netNow)})` };
  return null;
}

/**
 * Most of a buy's "fee" is the rent (~0.0015–0.002 SOL ≈ US$ 0.09) to open the token account, and it comes back
 * when the account is closed after the sale. Counting it as lost made the R$ 3 target need ~R$ 3.50 (PQC, dez/2026).
 * Exit rules add it back while the position is open; anything above 1 cent of booked fees is treated as rent.
 */
export function refundableRentUsd(feesUsd: unknown, rentReclaimedAt: unknown): number {
  if (rentReclaimedAt) return 0;
  const f = Number(feesUsd ?? 0);
  return Number.isFinite(f) ? Math.max(0, f - 0.01) : 0;
}

export interface UsdTargets {
  floorUsd: number;
  capUsd: number;
}

/** R$ 3 / R$ 10 in dollars at the current quote (fallback quote when it is missing). */
export function brlTargetsUsd(usdBrl: number | null | undefined, t = BRL_TARGET): UsdTargets {
  const r = usdBrl != null && usdBrl > 0 ? usdBrl : t.fallbackUsdBrl;
  return { floorUsd: Math.round((t.floorBrl / r) * 100) / 100, capUsd: Math.round((t.capBrl / r) * 100) / 100 };
}

export type ExitDecision =
  | { action: "hold"; stopRet: number }
  | { action: "partial"; fraction: number; reason: string; stopRet: number }
  | { action: "exit"; reason: string; stopRet: number };

/** Exit rules in priority order. valueUsd = Jupiter sell quote for the remaining quantity. */
export function evaluateExit(pos: OpenPosition, valueUsd: number, t: TokenState, now: number, targets: UsdTargets = brlTargetsUsd(null)): ExitDecision {
  const ret = valueUsd / pos.costBasisUsd - 1;
  const peakRet = Math.max(pos.peakValueUsd, valueUsd) / pos.costBasisUsd - 1;
  const trailing = peakRet >= 0.2;
  const trailDist = Math.max(0.1, pos.stopDistance);
  const stopRet = trailing ? Math.max(0.02, peakRet - trailDist) : -pos.stopDistance;

  if (t.riskLevel === "danger" && pos.entryRiskLevel !== "danger") return { action: "exit", reason: "RugCheck passou a apontar risco crítico", stopRet };
  if (t.liquidityUsd != null && t.liquidityUsd < 0.8 * pos.entryLiquidityUsd) return { action: "exit", reason: "liquidez caiu mais de 20% desde a entrada", stopRet };
  const invested = pos.entryCostUsd && pos.entryCostUsd > 0 ? pos.entryCostUsd : pos.costBasisUsd;
  const netProfit = (pos.realizedUsd ?? 0) + valueUsd - pos.costBasisUsd - BRL_TARGET.sellFeeUsd;
  const brl = brlTargetDecision({ netNow: netProfit, valueUsd, peakValueUsd: pos.peakValueUsd, basisUsd: pos.costBasisUsd, partials: pos.partials }, targets);
  // Unlocked LP (copies included): small and fast — the creator can pull the pool at any time.
  if (pos.lpUnlocked && invested > 0) {
    if (netProfit / invested >= FLASH_EXIT.takeProfitPct) {
      return { action: "exit", reason: `modo relâmpago: lucro de +${Math.round((netProfit / invested) * 100)}% (+US$ ${netProfit.toFixed(2)}) garantido antes do criador poder tirar a liquidez`, stopRet };
    }
    if ((now - Date.parse(pos.openedAt)) / 60_000 >= FLASH_EXIT.maxHoldMin) {
      return { action: "exit", reason: `modo relâmpago: ${FLASH_EXIT.maxHoldMin} min na posição (liquidez destravada)`, stopRet };
    }
  }
  // Copy trades: the trader decides when to take profit (we sell when they sell). We only keep the
  // protective exits: risk/liquidity above, the initial stop, and a wide trailing (30% off the peak).
  if (pos.copied) {
    // Owner rule (dez/2026): copies also take the R$ 5 / R$ 10 target and leave after 6 h, without waiting for the trader.
    if (brl?.kind === "exit") return { action: "exit", reason: `cópia: ${brl.reason}`, stopRet };
    if (brl?.kind === "partial") return { action: "partial", fraction: brl.fraction, reason: `cópia: ${brl.reason}`, stopRet };
    if ((now - Date.parse(pos.openedAt)) / 3_600_000 >= COPY_MAX_HOLD_H) {
      return { action: "exit", reason: `cópia: tempo máximo de ${COPY_MAX_HOLD_H} h (${netProfit >= 0 ? "+" : "−"}US$ ${Math.abs(netProfit).toFixed(2)})`, stopRet };
    }
    const copyStop = trailing ? peakRet - Math.max(COPY_TRAIL, pos.stopDistance) : -pos.stopDistance;
    if (ret <= copyStop) return { action: "exit", reason: trailing ? "cópia: proteção de lucro (caiu 30% do pico)" : "cópia: stop inicial atingido", stopRet: copyStop };
    return { action: "hold", stopRet: copyStop };
  }
  if (brl?.kind === "exit") return { action: "exit", reason: brl.reason, stopRet };
  if (brl?.kind === "partial") return { action: "partial", fraction: brl.fraction, reason: brl.reason, stopRet };
  if (ret <= stopRet) return { action: "exit", reason: trailing ? "trailing stop atingido" : "stop inicial atingido", stopRet };

  if (pos.partials === 0 && ret >= 0.4) return { action: "partial", fraction: 1 / 3, reason: "realização parcial em +40%", stopRet };
  if (pos.partials === 1 && ret >= 1.0) return { action: "partial", fraction: 1 / 2, reason: "realização parcial em +100%", stopRet };

  const volFaded = t.volumeM5 != null && pos.peakVolumeM5 > 0 && t.volumeM5 < 0.4 * pos.peakVolumeM5;
  if (volFaded && pos.sellsDominantCount >= 2) return { action: "exit", reason: "perda de momentum: volume caiu e vendas dominam", stopRet };

  const heldMin = (now - Date.parse(pos.openedAt)) / 60_000;
  if (heldMin >= 20 && Math.abs(ret) <= 0.05 && (t.changeM5 ?? 0) <= 0 && volFaded) return { action: "exit", reason: "movimento parado", stopRet };

  return { action: "hold", stopRet };
}
