// Opções binárias — a pro trader's playbook (pure, testable).
// Each strategy reads 1-minute candles and may fire CALL/PUT, plus the lines it "draws" on the chart.
// Every strategy can be played "a favor" (as is) or "contra" (inverted: betting against the pattern).
// The arms (strategy × mode) are scored on their own recent results: new ones are tested, winners are kept,
// losers are dropped — and a dropped one can come back if the window of recent results improves.

import { ema, rsi, type Candle } from "./binary-core.ts";

export type Dir = "CALL" | "PUT";
export type Mode = "favor" | "contra";

export interface Line {
  kind: "support" | "resistance" | "trend" | "level";
  from: [number, number]; // [epoch s, price]
  to: [number, number];
  label: string;
}

export interface Signal {
  dir: Dir | null;
  /** 0..1, how clean the setup is. */
  strength: number;
  note: string;
  lines: Line[];
}

export interface Strategy {
  id: string;
  name: string;
  idea: string;
  read: (c: Candle[]) => Signal;
}

const last = <T>(a: T[]) => a[a.length - 1]!;
const avgRange = (c: Candle[], n = 20) => {
  const s = c.slice(-n);
  return s.reduce((a, x) => a + (x.high - x.low), 0) / Math.max(1, s.length);
};
const none = (note: string, lines: Line[] = []): Signal => ({ dir: null, strength: 0, note, lines });
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** Least-squares line over the last n closes: slope per candle and the two end points. */
export function regression(c: Candle[], n = 20) {
  const s = c.slice(-n);
  const m = s.length;
  if (m < 3) return null;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  s.forEach((x, i) => {
    sx += i;
    sy += x.close;
    sxy += i * x.close;
    sxx += i * i;
  });
  const slope = (m * sxy - sx * sy) / (m * sxx - sx * sx || 1);
  const icpt = (sy - slope * sx) / m;
  return { slope, from: [s[0]!.epoch, icpt] as [number, number], to: [last(s).epoch, icpt + slope * (m - 1)] as [number, number] };
}

/** Recent swing support/resistance from the last n candles (excluding the current one). */
export function levels(c: Candle[], n = 15) {
  const s = c.slice(-n - 1, -1);
  if (!s.length) return null;
  return { high: Math.max(...s.map((x) => x.high)), low: Math.min(...s.map((x) => x.low)), from: s[0]!.epoch, to: last(c).epoch };
}

export const STRATEGIES: Strategy[] = [
  {
    id: "tendencia",
    name: "Seguir a tendência",
    idea: "Médias de 9 e 21 alinhadas e inclinação da regressão no mesmo sentido.",
    read: (c) => {
      const closes = c.map((x) => x.close);
      const e9 = ema(closes, 9);
      const e21 = ema(closes, 21);
      const r = regression(c, 20);
      if (e9 == null || e21 == null || !r) return none("dados insuficientes");
      const line: Line = { kind: "trend", from: r.from, to: r.to, label: "tendência" };
      const ar = avgRange(c) || 1e-9;
      const slopeK = r.slope / ar;
      if (e9 > e21 && slopeK > 0.04) return { dir: "CALL", strength: clamp01(slopeK * 3), note: "médias alinhadas para cima", lines: [line] };
      if (e9 < e21 && slopeK < -0.04) return { dir: "PUT", strength: clamp01(-slopeK * 3), note: "médias alinhadas para baixo", lines: [line] };
      return none("sem tendência clara", [line]);
    },
  },
  {
    id: "rsi",
    name: "Reversão por RSI",
    idea: "RSI esticado (acima de 70 ou abaixo de 30) tende a voltar.",
    read: (c) => {
      const v = rsi(c.map((x) => x.close), 14);
      if (v == null) return none("dados insuficientes");
      const p = last(c).close;
      const lv: Line = { kind: "level", from: [c[Math.max(0, c.length - 10)]!.epoch, p], to: [last(c).epoch, p], label: `RSI ${v.toFixed(0)}` };
      if (v >= 70) return { dir: "PUT", strength: clamp01((v - 70) / 20), note: `RSI ${v.toFixed(0)}: sobrecomprado`, lines: [lv] };
      if (v <= 30) return { dir: "CALL", strength: clamp01((30 - v) / 20), note: `RSI ${v.toFixed(0)}: sobrevendido`, lines: [lv] };
      return none(`RSI ${v.toFixed(0)} neutro`);
    },
  },
  {
    id: "rompimento",
    name: "Rompimento",
    idea: "Fechamento acima da máxima (ou abaixo da mínima) das últimas 15 velas.",
    read: (c) => {
      const L = levels(c, 15);
      if (!L) return none("dados insuficientes");
      const lines: Line[] = [
        { kind: "resistance", from: [L.from, L.high], to: [L.to, L.high], label: "resistência" },
        { kind: "support", from: [L.from, L.low], to: [L.to, L.low], label: "suporte" },
      ];
      const p = last(c).close;
      const ar = avgRange(c) || 1e-9;
      if (p > L.high) return { dir: "CALL", strength: clamp01((p - L.high) / ar), note: "rompeu a resistência", lines };
      if (p < L.low) return { dir: "PUT", strength: clamp01((L.low - p) / ar), note: "perdeu o suporte", lines };
      return none("dentro do canal", lines);
    },
  },
  {
    id: "suporte",
    name: "Toque em suporte/resistência",
    idea: "Preço encostando na zona (sem romper) costuma ricochetear.",
    read: (c) => {
      const L = levels(c, 20);
      if (!L) return none("dados insuficientes");
      const lines: Line[] = [
        { kind: "resistance", from: [L.from, L.high], to: [L.to, L.high], label: "resistência" },
        { kind: "support", from: [L.from, L.low], to: [L.to, L.low], label: "suporte" },
      ];
      const p = last(c).close;
      const zone = (avgRange(c) || 1e-9) * 0.35;
      if (p <= L.high && L.high - p < zone) return { dir: "PUT", strength: clamp01(1 - (L.high - p) / zone), note: "encostou na resistência", lines };
      if (p >= L.low && p - L.low < zone) return { dir: "CALL", strength: clamp01(1 - (p - L.low) / zone), note: "encostou no suporte", lines };
      return none("longe das zonas", lines);
    },
  },
  {
    id: "sequencia",
    name: "Contra a sequência",
    idea: "Depois de 4+ velas da mesma cor, aposta na correção.",
    read: (c) => {
      let n = 0;
      const up = last(c).close > last(c).open;
      for (let i = c.length - 1; i >= 0; i--) {
        const u = c[i]!.close > c[i]!.open;
        if (u !== up || c[i]!.close === c[i]!.open) break;
        n++;
      }
      if (n < 4) return none(`${n} vela(s) seguidas`);
      const first = c[c.length - n]!;
      const lines: Line[] = [{ kind: "trend", from: [first.epoch, first.open], to: [last(c).epoch, last(c).close], label: `${n} seguidas` }];
      return { dir: up ? "PUT" : "CALL", strength: clamp01((n - 3) / 4), note: `${n} velas ${up ? "de alta" : "de baixa"} seguidas`, lines };
    },
  },
  {
    id: "media",
    name: "Retorno à média",
    idea: "Preço muito longe da média de 21 tende a voltar para ela.",
    read: (c) => {
      const closes = c.map((x) => x.close);
      const e21 = ema(closes, 21);
      if (e21 == null) return none("dados insuficientes");
      const p = last(closes);
      const ar = avgRange(c) || 1e-9;
      const k = (p - e21) / ar;
      const lines: Line[] = [{ kind: "level", from: [c[Math.max(0, c.length - 21)]!.epoch, e21], to: [last(c).epoch, e21], label: "média 21" }];
      if (k > 2.2) return { dir: "PUT", strength: clamp01((k - 2.2) / 2), note: "esticado acima da média", lines };
      if (k < -2.2) return { dir: "CALL", strength: clamp01((-k - 2.2) / 2), note: "esticado abaixo da média", lines };
      return none("perto da média", lines);
    },
  },
];

export const armId = (strategy: string, mode: Mode) => `${strategy}:${mode}`;
export const flip = (d: Dir): Dir => (d === "CALL" ? "PUT" : "CALL");

export interface ArmStats {
  arm: string;
  n: number;
  wins: number;
  profit: number;
}

export type ArmStatus = "testando" | "mantida" | "descartada" | "observando";

/**
 * Status of an arm from its recent window. Break-even win rate comes from the payout
 * (pays 85% → must win 1/1.85 = 54% of the time just to break even).
 */
export function armStatus(s: ArmStats | undefined, breakEven: number): ArmStatus {
  if (!s || s.n < 4) return "testando";
  const rate = (s.wins + 1) / (s.n + 2);
  if (s.n >= 8 && rate < breakEven - 0.08) return "descartada";
  if (rate >= breakEven && s.profit >= 0) return "mantida";
  return "observando";
}

/** Thompson-style score from Beta(wins+1, losses+1) with a deterministic draw (for tests) or Math.random. */
export function sampleRate(s: ArmStats | undefined, rnd: () => number = Math.random): number {
  const a = (s?.wins ?? 0) + 1;
  const b = (s?.n ?? 0) - (s?.wins ?? 0) + 1;
  // Mean ± spread that shrinks with more trades (cheap Beta approximation).
  const mean = a / (a + b);
  const sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));
  return mean + (rnd() * 2 - 1) * 1.6 * sd;
}

export interface Candidate {
  arm: string;
  strategy: Strategy;
  mode: Mode;
  dir: Dir;
  signal: Signal;
  status: ArmStatus;
  score: number;
  stats: ArmStats | undefined;
}

/** All arms firing right now, best first (dropped arms excluded unless nothing else fires). */
export function candidates(c: Candle[], stats: Map<string, ArmStats>, breakEven: number, rnd: () => number = Math.random): Candidate[] {
  const out: Candidate[] = [];
  for (const strategy of STRATEGIES) {
    const signal = strategy.read(c);
    if (!signal.dir) continue;
    for (const mode of ["favor", "contra"] as const) {
      const arm = armId(strategy.id, mode);
      const st = stats.get(arm);
      const status = armStatus(st, breakEven);
      // Untested arms get a small bonus so every idea is tried; signal strength nudges the choice.
      const score = sampleRate(st, rnd) + (status === "testando" ? 0.05 : 0) + signal.strength * 0.03;
      out.push({ arm, strategy, mode, dir: mode === "favor" ? signal.dir : flip(signal.dir), signal, status, score, stats: st });
    }
  }
  out.sort((a, b) => b.score - a.score);
  const live = out.filter((x) => x.status !== "descartada");
  return live.length ? live : [];
}

/** Lines of every strategy on the current chart (for the live desk), deduplicated by label. */
export function deskLines(c: Candle[]): Line[] {
  const seen = new Set<string>();
  const out: Line[] = [];
  for (const s of STRATEGIES) {
    for (const l of s.read(c).lines) {
      const k = `${l.kind}:${l.label}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(l);
    }
  }
  return out.slice(0, 6);
}
