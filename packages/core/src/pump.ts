// Sala Pump — pure rules for trading fresh pump.fun memecoins (shared by engine and web, unit-tested).
// These coins are extremely risky: most die within minutes. The rules below only decide *when* to try a
// small, fixed share of the room's own balance and how fast to leave. They never touch the main wallet.

import type { Snapshot } from "./market.ts";

/** Fixed rules (owner wants them fixed and automatic, no knobs to babysit). */
export const PUMP_RULES = {
  /** Coins younger than this are skipped: the first minutes are snipers and instant rugs. */
  minAgeMin: 3,
  /** Older than this is no longer a fresh launch. */
  maxAgeMin: 360,
  minMcapUsd: 12_000,
  maxMcapUsd: 2_500_000,
  /** After graduating to a real pool (PumpSwap/Raydium), minimum pool liquidity. */
  minLiquidityGraduatedUsd: 8_000,
  minVolumeM5Usd: 4_000,
  minTrades5m: 40,
  minBuyRatio: 0.55,
  /** 5-minute move window: rising, but not a vertical candle we'd be buying the top of. */
  minChangeM5: 3,
  maxChangeM5: 120,
  /** Already up this much in 1h = late. */
  maxChangeH1: 1_500,
  /** Score needed to ask for a quote / the AI. */
  minScore: 62,
  /** Real round trip (buy then sell back) above this is vetoed. */
  maxRoundTrip: 0.08,
  /** AI "contra" at or above this confidence blocks the entry. */
  aiVetoConfidence: 0.7,
  /** Size: share of the room's free capital per trade, with floor and cap. */
  positionPct: 0.2,
  minTradeUsd: 2,
  maxTradeUsd: 50,
  maxOpen: 3,
  /** New entries pause for the day after losing this share of the day's starting equity. */
  dailyLossPct: 0.35,
  /** SOL kept for network fees; the rest of any SOL deposit becomes USDC capital. */
  reserveSol: 0.03,
  minSolForFees: 0.012,
  /** Same coin is not bought again for this long after leaving it. */
  cooldownMin: 120,
} as const;

/** Exit rules (owner rule: at the profit target sell everything and move on). */
export const PUMP_EXIT = {
  /** Owner rule (dez/2026): net profit of at least R$ 15 → sell everything and go to the next coin. */
  profitTargetBrl: 15,
  /** Same target in dollars when the USD-BRL quote is unavailable. */
  profitTargetUsdFallback: 3,
  /** Estimated network fee of the sell, discounted before comparing with the target. */
  sellFeeUsd: 0.05,
  stopLoss: -0.22,
  takeProfit: 0.6,
  /** Trailing: once up this much, leaving if it gives back `trailGiveBack` of the peak value. */
  trailArm: 0.3,
  trailGiveBack: 0.2,
  /** Time stop: if it never reached +`timeStopMinPeak` within this many minutes, out. */
  timeStopMin: 20,
  timeStopMinPeak: 0.15,
  maxHoldMin: 120,
  /** Sellers dominating this many checks in a row while under water. */
  sellsDominantChecks: 3,
} as const;

export interface PumpFeatures {
  ageMin: number | null;
  mcapUsd: number | null;
  liquidityUsd: number | null;
  volumeM5: number | null;
  trades5m: number;
  buyRatio: number | null;
  m5: number | null;
  h1: number | null;
  graduated: boolean;
  dexId: string | null;
}

/** pump.fun mints end in "pump" (vanity suffix the launchpad grinds). */
export function isPumpMint(mint: string): boolean {
  return /pump$/.test(mint);
}

export function pumpFeatures(s: Snapshot, createdAtMs: number | null, now: number): PumpFeatures {
  const created = createdAtMs ?? (s.pairCreatedAt ? Date.parse(s.pairCreatedAt) : null);
  const buys = s.buysM5 ?? 0;
  const sells = s.sellsM5 ?? 0;
  const trades = buys + sells;
  const dex = s.dexId ?? null;
  return {
    ageMin: created != null && Number.isFinite(created) ? Math.max(0, (now - created) / 60_000) : null,
    mcapUsd: s.marketCapUsd ?? s.fdvUsd ?? null,
    liquidityUsd: s.liquidityUsd,
    volumeM5: s.volumeM5,
    trades5m: trades,
    buyRatio: trades > 0 ? buys / trades : null,
    m5: s.changeM5,
    h1: s.changeH1,
    graduated: dex != null && dex !== "pumpfun",
    dexId: dex,
  };
}

/** Hard filters. Empty list = the coin may be scored. */
export function pumpVetoes(f: PumpFeatures, r = PUMP_RULES): string[] {
  const out: string[] = [];
  if (f.ageMin == null) out.push("idade desconhecida");
  else if (f.ageMin < r.minAgeMin) out.push(`lançada há menos de ${r.minAgeMin} min`);
  else if (f.ageMin > r.maxAgeMin) out.push("lançamento antigo");
  if (f.mcapUsd == null || f.mcapUsd < r.minMcapUsd) out.push(`valor de mercado abaixo de US$ ${(r.minMcapUsd / 1000).toFixed(0)} mil`);
  else if (f.mcapUsd > r.maxMcapUsd) out.push("valor de mercado alto demais para a sala");
  if (f.graduated && (f.liquidityUsd ?? 0) < r.minLiquidityGraduatedUsd) out.push("liquidez baixa no pool");
  if ((f.volumeM5 ?? 0) < r.minVolumeM5Usd) out.push("volume de 5 min fraco");
  if (f.trades5m < r.minTrades5m) out.push("poucas negociações em 5 min");
  if (f.buyRatio == null || f.buyRatio < r.minBuyRatio) out.push("vendedores dominando");
  if (f.m5 == null || f.m5 < r.minChangeM5) out.push("sem impulso em 5 min");
  else if (f.m5 > r.maxChangeM5) out.push("vela vertical (topo provável)");
  if (f.h1 != null && f.h1 > r.maxChangeH1) out.push("já subiu demais na hora");
  return out;
}

export interface PumpScore {
  score: number;
  components: Record<string, number>;
}

/** 0–100. Rewards a steady push with real buyers and volume, not a single spike. */
export function pumpScore(f: PumpFeatures): PumpScore {
  const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
  const m5 = f.m5 ?? 0;
  // Momentum peaks around +15–40% in 5 min; beyond that it's increasingly a chase.
  const momentum = m5 <= 0 ? 0 : m5 <= 30 ? clamp(m5 / 30) * 25 : clamp(1 - (m5 - 30) / 120) * 25;
  const pressure = clamp(((f.buyRatio ?? 0) - 0.5) / 0.25) * 25;
  const turnover = f.mcapUsd ? clamp((f.volumeM5 ?? 0) / f.mcapUsd / 0.25) * 20 : 0;
  const activity = clamp((f.trades5m - 40) / 260) * 15;
  const stage = f.graduated ? 10 : (f.mcapUsd ?? 0) >= 35_000 ? 7 : 3;
  const late = f.h1 != null && f.h1 > 400 ? -8 : 0;
  const components = { momentum, pressure, turnover, activity, stage, late };
  const score = Math.round(Math.max(0, Math.min(100, momentum + pressure + turnover + activity + stage + late + 5)));
  return { score, components };
}

/** USD size of a new entry from the room's free capital. 0 = too small to trade. */
export function pumpSize(freeUsd: number, equityUsd: number, r = PUMP_RULES): number {
  const size = Math.min(equityUsd * r.positionPct, freeUsd, r.maxTradeUsd);
  if (size < r.minTradeUsd) return 0;
  return Math.floor(size * 100) / 100;
}

export interface PumpOpen {
  costBasisUsd: number;
  /** Already booked on the position (the buy's network fee comes in negative). */
  realizedUsd: number;
  peakValueUsd: number;
  openedAt: string;
  sellsDominantCount: number;
}

export type PumpExit = { action: "hold"; reason: null } | { action: "exit"; reason: string };

/** Profit target in US$ from the R$ target at the current quote (fallback when the quote is missing). */
export function pumpProfitTargetUsd(usdBrl: number | null, x = PUMP_EXIT): number {
  return usdBrl != null && usdBrl > 0 ? Math.round((x.profitTargetBrl / usdBrl) * 100) / 100 : x.profitTargetUsdFallback;
}

export function evaluatePumpExit(p: PumpOpen, valueUsd: number, now: number, targetUsd: number = PUMP_EXIT.profitTargetUsdFallback, x = PUMP_EXIT): PumpExit {
  const basis = p.costBasisUsd;
  if (!(basis > 0)) return { action: "exit", reason: "posição sem custo registrado" };
  const ret = valueUsd / basis - 1;
  const peak = Math.max(p.peakValueUsd, valueUsd);
  const peakRet = peak / basis - 1;
  const ageMin = (now - Date.parse(p.openedAt)) / 60_000;
  const pct = (v: number) => `${v >= 0 ? "+" : ""}${Math.round(v * 100)}%`;
  if (ret <= x.stopLoss) return { action: "exit", reason: `stop: ${pct(ret)}` };
  const netGain = valueUsd - basis + p.realizedUsd - x.sellFeeUsd;
  if (netGain >= targetUsd) return { action: "exit", reason: `meta de lucro: +US$ ${netGain.toFixed(2)} líquido (${pct(ret)})` };
  if (ret >= x.takeProfit) return { action: "exit", reason: `meta de lucro: ${pct(ret)}` };
  if (peakRet >= x.trailArm && valueUsd <= peak * (1 - x.trailGiveBack)) return { action: "exit", reason: `stop móvel: devolveu ${Math.round(x.trailGiveBack * 100)}% do topo (${pct(ret)})` };
  if (ageMin >= x.timeStopMin && peakRet < x.timeStopMinPeak) return { action: "exit", reason: `tempo: ${x.timeStopMin} min sem decolar (${pct(ret)})` };
  if (ageMin >= x.maxHoldMin) return { action: "exit", reason: `tempo máximo de ${x.maxHoldMin} min (${pct(ret)})` };
  if (p.sellsDominantCount >= x.sellsDominantChecks && ret < 0) return { action: "exit", reason: `compradores sumiram: vendedores dominando (${pct(ret)})` };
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
  /** Live launch feed (PumpPortal websocket). */
  feed: "off" | "connecting" | "open";
  feed_source: string;
  watching: number;
  launches_seen: number;
  analyzed: number;
  entered_today: number;
  open: number;
  executing: number;
  last_cycle_at: string | null;
  /** Why new entries are on hold while the robot is on (null = free to trade). */
  blocked: string | null;
  ai: string | null;
  /** Last thing the room's AI decided, in plain words (shown on the room's hero). */
  thought: { at: string; text: string } | null;
}
