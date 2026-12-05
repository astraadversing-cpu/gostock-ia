// Shared domain logic for GoStock.IA (web + engine).
// Everything here is pure and side-effect free so it can be unit-tested.

export const WORKER_STALE_AFTER_MS = 60_000;
export const HEARTBEAT_INTERVAL_MS = 15_000;

export type TradingMode = "paper" | "assisted" | "autonomous";

export type CommandType =
  | "STOP_BOT"
  | "START_BOT"
  | "SET_MODE"
  | "CLOSE_POSITION"
  | "CLOSE_ALL"
  | "APPROVE_ORDER"
  | "REJECT_ORDER"
  | "CONVERT_SOL"
  | "BINARY_TRANSFER";

/** Status labels shown in the terminal (spec: BOT ONLINE, MONITORING MARKET, ...). */
export type BotStatus =
  | "OFFLINE"
  | "BOT ONLINE"
  | "MONITORING MARKET"
  | "POSITION OPEN"
  | "EXECUTING ORDER"
  | "PROTECTING PROFITS"
  | "STOPPED";

/** Visual state of the AI Core animation. Must reflect real backend state only. */
export type CoreState =
  | "IDLE"
  | "SCANNING"
  | "ANALYZING"
  | "BUYING"
  | "HOLDING"
  | "PROFIT"
  | "SELLING"
  | "WARNING"
  | "STOPPED";

export interface Heartbeat {
  worker_id: string;
  status: string;
  version: string | null;
  info: WorkerInfo;
  started_at: string | null;
  last_seen: string;
}

export interface WorkerInfo {
  /** Which engine modules are actually installed in this build. */
  modules?: Partial<Record<EngineModule, boolean>>;
  /** Presence (never values) of credentials in the worker environment. */
  integrations?: Partial<Record<IntegrationId, boolean>>;
  uptime_s?: number;
  open_positions?: number;
  executing_orders?: number;
  protecting?: boolean;
  last_error?: string | null;
  market?: { tracked: number; known: number; last_snapshot_at: string | null; last_discovery_at: string | null };
  hunter?: {
    analyzed: number;
    recorded: number;
    strong: number;
    enteredToday: number;
    lastCycleAt: string | null;
    lastCycleMs: number | null;
    ai_model: string | null;
    ai_status: string | null;
    ai_stats?: { answered: number; failed: number; lastError: string | null; lastAnswerAt: string | null };
    /** Why real entries are on hold (real modes only). */
    blocked?: string | null;
  };
  /** Trading wallet state (public address only; the secret never leaves the worker). */
  wallet?: {
    status: "no_master_key" | "ready" | "key_mismatch" | "error";
    address: string | null;
    sol: number | null;
    usdc: number | null;
    checked_at: string | null;
    reconciled: boolean | null;
    reconcile_note: string | null;
    rpc: string;
  };
  /** Smart-money agent (information only). */
  smart?: {
    enabled: boolean;
    ws: "off" | "connecting" | "open";
    watching: number;
    candidates: number;
    buysToday: number;
    lastScan: string | null;
    parsesToday: number;
    /** Copy trading: top traders copied, their buys/sells seen, leaderboard refresh and our copies. */
    copying?: number;
    copyBuys?: number;
    copySells?: number;
    leadersAt?: string | null;
    leadersError?: string | null;
    copy?: { copied: number; skipped: number; lastSkip: string | null; lastLatencyMs: number | null } | null;
  };
  earn?: EarnInfo;
  /** Opções binárias na Deriv (sala separada; dinheiro fica na conta da Deriv). */
  binary?: BinaryInfo;
  /** Reference prices for display. Null when the source is unavailable — never invented. */
  fx?: { usd_brl: number | null; sol_usd: number | null; at: string | null; source: string };
}

/** Rendimento do saldo parado (Jupiter Lend). */
export interface EarnInfo {
  status: string;
  /** Annual rate in % (variable). */
  apy: number | null;
  /** USDC in the vault now, interest included. */
  value: number;
  interest_today: number;
  interest_total: number;
  reserve_pct: number;
  last_action: { at: string; kind: "deposit" | "withdraw"; amount: number; why: string } | null;
  last_error: string | null;
}

export interface BinaryInfo {
  /** sem_credenciais: Deriv not connected yet · conectando · conectado · erro */
  state: "sem_credenciais" | "conectando" | "conectado" | "erro";
  enabled: boolean;
  account_id: string | null;
  account_type: "real" | "demo" | null;
  currency: string | null;
  balance: number | null;
  balance_at: string | null;
  open: number;
  today: { trades: number; wins: number; losses: number; profit: number };
  /** Why new entries are on hold while the robot is on (limits, AI down…). Null = free to trade. */
  paused: string | null;
  last_decision: { at: string; text: string } | null;
  last_error: string | null;
  ai: string | null;
  /** Options accounts Deriv returned for this token (ids and balances only), to show which one the robot uses. */
  accounts?: { id: string; type: string; status: string; currency: string; balance: number }[];
  /** Deriv wallets (where deposits land) and their balances per currency. Null when the token lacks the Payments scope. */
  wallets?: { id: string; type: string; balances: Record<string, number>; total_usd?: number | null }[] | null;
  /** Older Options accounts (e.g. CR…) that the new API lists separately. */
  legacy?: { id: string; currency: string; balance: number }[] | null;
  /** Raw (truncated) API answers, ids and balances only, for diagnosing formats. */
  wallets_raw?: string | null;
  legacy_raw?: string | null;
  /** Trader desk: live chart, the analyst's lines, active setup and thought. */
  desk?: {
    symbol: string;
    candles: [number, number, number, number, number][]; // epoch, open, high, low, close
    lines: { kind: string; from: [number, number]; to: [number, number]; label: string }[];
    thought: string | null;
    strategy: string | null;
    mode: "favor" | "contra" | null;
    at: string;
    entry: { dir: "CALL" | "PUT"; epoch: number; expiry: number; spot: number; strategy: string; mode: "favor" | "contra" } | null;
    last_result: { won: boolean; profit: number; at: string } | null;
  } | null;
  /** Scoreboard of every strategy × mode on its recent results. */
  board?: { arm: string; name: string; mode: "favor" | "contra"; n: number; wins: number; profit: number; status: string }[];
  /** Diagnostic: what the classic Deriv WebSocket API sees for this token (ids and balances only). */
  legacy_probe?: string | null;
  /** "sem_permissao" when the token has no Payments scope. */
  wallets_error?: string | null;
}

export type EngineModule = "market" | "hunter" | "risk" | "execution" | "wallet" | "ai";

export type IntegrationId =
  | "supabase"
  | "helius"
  | "jupiter"
  | "dexscreener"
  | "rugcheck"
  | "openai"
  | "wallet_key"
  | "redis";

export interface IntegrationSpec {
  id: IntegrationId;
  name: string;
  purpose: string;
  /** Env vars the worker needs. Empty = public API, no credential. */
  envVars: string[];
  stage: number;
}

export const INTEGRATIONS: IntegrationSpec[] = [
  { id: "supabase", name: "Supabase", purpose: "Banco, autenticação e tempo real", envVars: ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"], stage: 1 },
  { id: "dexscreener", name: "DexScreener", purpose: "Pares, preço, volume e liquidez", envVars: [], stage: 3 },
  { id: "rugcheck", name: "RugCheck", purpose: "Riscos do token, authorities e holders", envVars: [], stage: 3 },
  { id: "helius", name: "RPC Solana dedicada", purpose: "Opcional: limites maiores que o RPC público", envVars: ["SOLANA_RPC_URL"], stage: 5 },
  { id: "jupiter", name: "Jupiter Swap API V2", purpose: "Cotação e execução de swaps", envVars: ["JUPITER_API_KEY"], stage: 4 },
  { id: "openai", name: "OpenAI", purpose: "Análise de mercado e justificativas", envVars: ["OPENAI_API_KEY"], stage: 4 },
  { id: "redis", name: "Upstash Redis", purpose: "Fila de ordens e barramento dos agentes", envVars: ["REDIS_URL"], stage: 4 },
  { id: "wallet_key", name: "Carteira de trading", purpose: "Assinatura de transações (só no worker)", envVars: ["WALLET_MASTER_KEY"], stage: 5 },
];

export function isWorkerOnline(hb: Pick<Heartbeat, "last_seen"> | null | undefined, now = Date.now()): boolean {
  if (!hb) return false;
  const seen = Date.parse(hb.last_seen);
  if (Number.isNaN(seen)) return false;
  return now - seen <= WORKER_STALE_AFTER_MS;
}

/**
 * Derive the public bot status from real state only.
 * A module that is not installed can never be reported as running.
 */
export function deriveBotStatus(
  hb: Heartbeat | null | undefined,
  tradingEnabled: boolean,
  now = Date.now(),
): BotStatus {
  if (!isWorkerOnline(hb, now)) return "OFFLINE";
  if (!tradingEnabled) return "STOPPED";
  const info = hb!.info ?? {};
  if ((info.executing_orders ?? 0) > 0) return "EXECUTING ORDER";
  if (info.protecting) return "PROTECTING PROFITS";
  if ((info.open_positions ?? 0) > 0) return "POSITION OPEN";
  if (info.modules?.hunter) return "MONITORING MARKET";
  return "BOT ONLINE";
}

export function deriveCoreState(status: BotStatus, hasWarning = false): CoreState {
  if (hasWarning) return "WARNING";
  switch (status) {
    case "OFFLINE":
    case "STOPPED":
      return "STOPPED";
    case "EXECUTING ORDER":
      return "BUYING";
    case "POSITION OPEN":
    case "PROTECTING PROFITS":
      return "HOLDING";
    case "MONITORING MARKET":
      return "SCANNING";
    default:
      return "IDLE";
  }
}

/** Modes that may be enabled given what is actually built and unlocked. */
export function allowedModes(opts: { realTradingUnlocked: boolean; modules: WorkerInfo["modules"] }): TradingMode[] {
  const modes: TradingMode[] = [];
  if (opts.modules?.hunter) modes.push("paper");
  if (opts.realTradingUnlocked && opts.modules?.execution && opts.modules?.wallet) {
    modes.push("assisted", "autonomous");
  }
  return modes;
}

export const OWNER_PASSWORD_MIN_LENGTH = 12;

export function validateNewPassword(pw: string): string | null {
  if (pw.length < OWNER_PASSWORD_MIN_LENGTH) return `A senha precisa de pelo menos ${OWNER_PASSWORD_MIN_LENGTH} caracteres.`;
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw)) return "Use letras maiúsculas e minúsculas.";
  if (!/[0-9]/.test(pw)) return "Inclua pelo menos um número.";
  if (!/[^A-Za-z0-9]/.test(pw)) return "Inclua pelo menos um símbolo.";
  return null;
}
export * from "./prefs.ts";
export * from "./market.ts";
export * from "./hunter.ts";
