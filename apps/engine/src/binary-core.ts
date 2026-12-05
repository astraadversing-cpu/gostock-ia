// Opções binárias: pure rules (no network), so they can be tested.
// Indicators fed to the AI, and the risk gates that decide whether a new entry is allowed at all.

export interface Candle {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface BinarySettings {
  enabled: boolean;
  account_type: "real" | "demo";
  symbol: string;
  stake: number;
  duration: number;
  duration_unit: "t" | "m";
  max_trades_day: number;
  daily_loss_limit: number;
  max_consecutive_losses: number;
  min_confidence: number;
  min_payout_pct: number;
}

export interface DayStats {
  trades: number;
  wins: number;
  losses: number;
  profit: number;
  /** Losses in a row, counting back from the latest settled trade of the day. */
  lossStreak: number;
}

export function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** Wilder RSI. */
export function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

const round = (v: number | null, d = 4) => (v == null || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

/** Compact numbers for the AI: trend, momentum, volatility and the last candles. Never invented values. */
export function features(candles: Candle[]) {
  const closes = candles.map((c) => c.close);
  const last = closes.at(-1) ?? null;
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const ranges = candles.slice(-20).map((c) => c.high - c.low);
  const avgRange = ranges.length ? ranges.reduce((a, b) => a + b, 0) / ranges.length : null;
  const pct = (a: number, b: number) => ((a - b) / b) * 100;
  const change = (n: number) => (closes.length > n && last != null ? round(pct(last, closes[closes.length - 1 - n]), 3) : null);
  const recent = candles.slice(-8);
  return {
    candles: candles.length,
    last,
    ema9: round(e9),
    ema21: round(e21),
    ema_gap_pct: e9 != null && e21 != null ? round(pct(e9, e21), 4) : null,
    rsi14: round(rsi(closes, 14), 1),
    change_5_pct: change(5),
    change_15_pct: change(15),
    change_30_pct: change(30),
    avg_range_pct: avgRange != null && last ? round((avgRange / last) * 100, 4) : null,
    up_candles_last_8: recent.filter((c) => c.close > c.open).length,
    last_8: recent.map((c) => ({ o: round(c.open), h: round(c.high), l: round(c.low), c: round(c.close) })),
  };
}

/** Why a new entry is NOT allowed right now (null = allowed). Open contracts block new ones (one at a time). */
export function entryBlock(s: BinarySettings, day: DayStats, open: number, balance: number | null): string | null {
  if (!s.enabled) return "robô desligado";
  if (open > 0) return "aguardando o contrato aberto terminar";
  if (balance != null && balance < s.stake) return `saldo insuficiente na Deriv (precisa de ${s.stake.toFixed(2)})`;
  if (day.trades >= s.max_trades_day) return `limite de ${s.max_trades_day} operações por dia atingido`;
  if (-day.profit >= s.daily_loss_limit) return `limite de perda do dia atingido (${day.profit.toFixed(2)})`;
  if (day.lossStreak >= s.max_consecutive_losses) return `${day.lossStreak} perdas seguidas: pausa até amanhã`;
  return null;
}

/** Profit if the contract wins, as % of the stake (payout 1.85 on stake 1 → 85). */
export function payoutPct(stake: number, payout: number): number {
  return stake > 0 ? ((payout - stake) / stake) * 100 : 0;
}

/** Settled trades of the day (oldest first) → day stats. */
export function dayStats(rows: { status: string; profit: number | null }[]): DayStats {
  const settled = rows.filter((r) => r.status === "won" || r.status === "lost" || r.status === "sold");
  let lossStreak = 0;
  for (let i = settled.length - 1; i >= 0; i--) {
    if (Number(settled[i].profit ?? 0) < 0) lossStreak++;
    else break;
  }
  return {
    trades: rows.filter((r) => r.status !== "failed" && r.status !== "cancelled").length,
    wins: settled.filter((r) => Number(r.profit ?? 0) > 0).length,
    losses: settled.filter((r) => Number(r.profit ?? 0) < 0).length,
    profit: Number(settled.reduce((a, r) => a + Number(r.profit ?? 0), 0).toFixed(2)),
    lossStreak,
  };
}

/** Start of "today" in São Paulo, as an ISO timestamp (trading limits reset at local midnight). */
export function saoPauloDayStart(now = new Date()): string {
  const local = new Date(now.getTime() - 3 * 3_600_000); // America/Sao_Paulo has no DST since 2019 (UTC-3)
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() + 3 * 3_600_000).toISOString();
}
