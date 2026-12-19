// Sala Pump v2 — AI robot for memecoins whose POOL is already growing hard, with its OWN wallet, ledger and
// positions. Sala Pump uses its own wallet and ledger. It enters only when the historical study and risk checks
// support the setup; exits are driven by total-wallet BRL milestones and a persistent 20% high-water drawdown guard.
// The 72 h study still estimates per-entry objectives and probability, but those are not fixed take-profit orders.
// The main Hunter wallet and books are never touched.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  PUMP_EXIT,
  PUMP_RULES,
  EXIT_COOLDOWN,
  inCooldown,
  classifyPumpSetup,
  effectiveRisk,
  unlockedLpAllowed,
  UNLOCKED_LP,
  planPumpEntry,
  planPumpEntryDynamic,
  pumpProfitCapUsd,
  pumpProfitTargetUsd,
  riskFromRugcheck,
  type LiveSetup,
  type PumpInfo,
  type PumpStudy,
  type SetupView,
} from "@gostock/core";
import type { Analyst } from "./ai.ts";
import { Source } from "./http.ts";
import { USDC_MINT, fractionOf, type Jupiter } from "./jupiter.ts";
import { SOL_MINT, type Executor, type SwapFill } from "./executor.ts";
import type { WalletService } from "./wallet.ts";
import { isNotMemecoin } from "./titan.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

const RUG = "https://api.rugcheck.xyz";
/** Setups looked at per cycle, best pool growth first (coins already vetoed are skipped quickly, so they no longer hide the others). */
const MAX_FINALISTS = 6;
const EMERGENCY_QUOTE_MISSES = 3;
const MAX_EXIT_FAILURES = 5;
const DUST_USD = 0.05;
/** The study is recomputed every 30 min (it replays 72 h of snapshots). */
const STUDY_EVERY_MS = 30 * 60_000;
/** Round-trip cost assumed before the real Jupiter quote (then re-checked with the real one). */
const ROUND_TRIP_GUESS = 0.03;
/** An AI verdict on a coin is reused for 10 min. */
const AI_CACHE_MS = 10 * 60_000;
/** One-off exception requested for the currently held LAURA position. */
const LAURA_SYMBOL = "LAURA";
const LAURA_MIN_GROSS_EXIT_BRL = 100;


/** Prioritize an established setup whose short-term price, volume and buyer flow are accelerating. */
function pumpMomentumScore(x: LiveSetup, v: SetupView): number {
  const changeM5 = Number(x.change_m5 ?? 0);
  const volumeM5 = Math.max(0, Number(x.vol_m5 ?? 0));
  const buyRatio = v.buyRatio ?? 0.5;
  const poolGrowth = v.poolGrowth ?? 0;
  return changeM5 * 0.5 + Math.min(Math.log10(1 + volumeM5), 5) * 2 +
    (buyRatio - 0.5) * 20 + poolGrowth * 10;
}

/** What a room plugs into the shared analysis (Sala Pump itself, or the main room with its own wallet). */
export interface EntryRoom {
  key: "pump" | "main";
  /** Plain-words name for texts ("Sala Pump", "sala inicial"). */
  label: string;
  /** Null when a new entry may happen; otherwise why not. */
  block(): Promise<string | null>;
  portfolio(): Promise<{ free: number; equity: number; openMints: Set<string> }>;
  /** Opened in this room since `sinceIso` (quarantine). */
  recentlyTraded(mint: string, sinceIso: string): Promise<boolean>;
  record(c: RoomCandidate): Promise<string | null>;
  buy(b: RoomBuy): Promise<"entered" | "pending" | "failed" | void>; updateCandidate?(id: string, decision: "entered" | "failed"): Promise<void>;
  /** Latest line of reasoning, shown in the app. */
  note(text: string): void;
}

export interface RoomCandidate {
  mint: string;
  symbol: string | null;
  name: string | null;
  scorePct: number | null;
  decision: "entered" | "attempted" | "failed" | "rejected" | "vetoed";
  reasons: string[];
  features: Record<string, unknown>;
  ai: unknown;
  sizeUsd: number | null;
  roundTripCost: number | null;
  analysisMs: number;
}

export interface RoomBuy {
  mint: string;
  symbol: string | null;
  name: string | null;
  size: number;
  target: number;
  score: number;
  reason: string;
  aiThesis: string | null;
  candidateId: string | null;
  quotedTokenAtomic: string;
  quotedSellUsd: number;
  roundTripCost: number;
  mcap: number | null;
  liquidity: number | null;
  priceUsd: number | null;
  volumeM5: number | null;
  riskLevel: string | null;
  graduated: boolean;
}


async function birdeyeOverview(mint: string) {
  const key = process.env.BIRDEYE_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch(`https://public-api.birdeye.so/defi/token_overview?address=${mint}`, { headers: { "X-API-KEY": key, "x-chain": "solana" }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const j: any = await r.json(); const d = j?.data ?? {};
    return { liquidez_usd: d.liquidity ?? null, holders: d.holder ?? null, preco_usd: d.price ?? null, volume_24h_usd: d.v24hUSD ?? null, trades_24h: d.trade24h ?? null };
  } catch { return null; }
}


async function solanaTrackerToken(mint: string) {
  const key = process.env.SOLANA_TRACKER_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch(`https://data.solanatracker.io/tokens/${mint}`, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const j: any = await r.json(); const p = j?.pools?.[0] ?? {}; const t = j?.token ?? {};
    return { liquidez_usd: p.liquidity?.usd ?? null, holders: j?.holders ?? null, preco_usd: p.price?.usd ?? null, risco: t.risk ?? null };
  } catch { return null; }
}


async function holderConcentration(mint: string) {
  const rpc = process.env.SOLANA_RPC_URL;
  if (!rpc) return null;
  try {
    const call = async (method: string) => { const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [mint] }), signal: AbortSignal.timeout(4000) }); return (await r.json())?.result; };
    const [largest, supply] = await Promise.all([call("getTokenLargestAccounts"), call("getTokenSupply")]);
    const total = Number(supply?.value?.uiAmount ?? 0); if (!total) return null;
    const top = (largest?.value ?? []).map((a: any) => Number(a.uiAmount ?? 0));
    const pct = (n: number) => Math.round(top.slice(0, n).reduce((a: number, b: number) => a + b, 0) / total * 1000) / 10;
    return { top1_pct: pct(1), top5_pct: pct(5), top10_pct: pct(10) };
  } catch { return null; }
}


async function lunarCrushSentiment(symbol: string) {
  const key = process.env.LUNARCRUSH_API_KEY;
  if (!key || !symbol) return null;
  try {
    const r = await fetch(`https://lunarcrush.com/api4/public/coins/${encodeURIComponent(symbol)}/v1`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const j: any = await r.json(); const d = j?.data ?? {};
    return { galaxy_score: d.galaxy_score ?? null, alt_rank: d.alt_rank ?? null, sentimento: d.sentiment ?? null, mencoes_24h: d.interactions_24h ?? null };
  } catch { return null; }
}

export class PumpRoom {
  /** Owner rule (dez/2026): the main room runs exactly this analysis with its own wallet (set by the engine). */
  mainRoom: EntryRoom | null = null;
  private watching = 0;
  private setupsNow = 0;
  private analyzed = 0;
  private enteredToday = 0;
  private enteredDay = "";
  private openCount = 0;
  private executing = 0;
  private lastCycleAt: string | null = null;
  private blocked: string | null = null;
  private enabled = false;
  private thought: PumpInfo["thought"] = null;
  private study: PumpStudy | null = null;
  private studyLoadedAt = 0;
  /** USD-BRL quote set by the engine (for the R$ profit target). */
  usdBrl: number | null = null;
  private ownerId: string | null = null;
  private busy = new Set<string>();
  private quoteMisses = new Map<string, number>();
  /** Last AI verdict per coin, shared by both rooms (the same coin is re-checked every 30 s). */
  private aiCache = new Map<string, { at: number; view: NonNullable<Awaited<ReturnType<Analyst["assess"]>>> }>();
  private exitFailures = new Map<string, number>();
  private guardNotice: string | null = null;
  private guardUnavailable = true;
  private guardInfo: PumpInfo["equity_guard"] = {
    equity_usd: null, peak_equity_usd: null, peak_equity_brl: null, next_target_brl: null,
    drawdown_trigger_brl: null, liquidation_reason: null, halted: false,
  };
  private readonly sources = {
    rug: new Source("pump_rugcheck", 2_000, 8_000),
  };

  constructor(
    private readonly db: SupabaseClient,
    private readonly jupiter: Jupiter,
    private readonly ai: Analyst,
    private readonly wallet: WalletService,
    private readonly exec: Executor,
    private readonly log: Log,
  ) {}

  get sourceList() {
    return [this.sources.rug];
  }

  info(): PumpInfo {
    const w = this.wallet.info();
    return {
      enabled: this.enabled,
      wallet: { status: w.status, address: w.address, sol: w.sol, usdc: w.usdc, checked_at: w.checked_at, reconciled: w.reconciled, reconcile_note: w.reconcile_note },
      watching: this.watching,
      setups_now: this.setupsNow,
      analyzed: this.analyzed,
      entered_today: this.enteredToday,
      open: this.openCount,
      executing: this.executing,
      last_cycle_at: this.lastCycleAt,
      study_at: this.study?.at ?? null,
      target_usd: pumpProfitTargetUsd(this.usdBrl),
      cap_usd: pumpProfitCapUsd(this.usdBrl),
      equity_guard: this.guardInfo,
      blocked: this.blocked,
      ai: this.ai.enabled ? this.ai.model : this.ai.disabledReason,
      ai_stats: this.ai.stats,
      thought: this.thought,
    };
  }

  private async owner() {
    if (this.ownerId) return this.ownerId;
    const { data } = await this.db.from("settings").select("user_id").limit(1).single();
    this.ownerId = (data?.user_id as string) ?? null;
    return this.ownerId;
  }

  private async alert(level: string, type: string, title: string, body: string, data: Record<string, unknown>) {
    await this.db.from("alerts").insert({ user_id: await this.owner(), level, type, title: `PUMP · ${title}`, body, data: { ...data, room: "pump" } });
  }

  private think(text: string) {
    this.thought = { at: new Date().toISOString(), text: text.slice(0, 300) };
  }

  // ------------------------------------------------------------------ study
  /** Replays the recorded history and keeps the hit rates per setup group (also saved for the app). */
  async refreshStudy(force = false) {
    if (!force && this.study && Date.now() - this.studyLoadedAt < STUDY_EVERY_MS) return;
    const { data, error } = await this.db.rpc("pump_study_stats", { p_hours: 72, p_stop: 0.2, p_horizon_min: 90 });
    if (error || !data) {
      this.log("warn", "sala pump: estudo indisponível", { error: error?.message });
      // Keep the last good study for up to 3 h; older than that is not trusted.
      if (this.study && Date.now() - this.studyLoadedAt > 3 * 3_600_000) this.study = null;
      return;
    }
    this.study = data as PumpStudy;
    this.studyLoadedAt = Date.now();
    await this.db.from("pump_study").upsert({ id: 1, at: new Date().toISOString(), result: data });
    const g = (k: string) => this.study?.groups.find((x) => x.group === k);
    this.log("info", "sala pump: estudo atualizado", { A: g("A")?.n ?? 0, B: g("B")?.n ?? 0 });
  }

  // ------------------------------------------------------------------ hunt
  async hunt() {
    const now = Date.now();
    this.rollDay();
    const { data: ps } = await this.db.from("pump_settings").select("enabled").limit(1).maybeSingle();
    this.enabled = Boolean(ps?.enabled);
    await this.refreshStudy();

    const { data, error } = await this.db.rpc("pump_live_setups");
    if (error) throw new Error(`pump_live_setups: ${error.message}`);
    const rows = (Array.isArray(data) ? data : []) as LiveSetup[];
    this.watching = rows.length;
    this.lastCycleAt = new Date().toISOString();
    const views = rows.map((x) => ({ x, v: classifyPumpSetup(x, now) })).filter(({ x }) => !isNotMemecoin(x.mint, x.symbol, x.p, this.wallet.solUsd));
    this.analyzed += views.length;
    const setups = views.filter((s) => s.v.group).sort((a, b) => pumpMomentumScore(b.x, b.v) - pumpMomentumScore(a.x, a.v));
    this.setupsNow = setups.length;

    const rooms: EntryRoom[] = [];
    if (!this.enabled) {
      this.blocked = null;
      this.think(`Robô desligado. Estudando ${rows.length} moedas monitoradas: ${setups.length} com pool crescendo forte agora.`);
    } else rooms.push(this.selfRoom());
    if (this.mainRoom) rooms.push(this.mainRoom);

    for (const room of rooms) {
      if (!this.study) {
        if (room.key === "pump") this.blocked = "estudo do histórico ainda não carregou";
        room.note("Sem estudo do histórico, não entro em nada. Tentando de novo em instantes.");
        continue;
      }
      // Owner rule (dez/2026): ONE coin at a time across both rooms; the next buy only after the sale.
      const held = await this.heldAnywhere();
      const block = held.size > 0 ? `já tem ${held.size === 1 ? "uma moeda aberta" : `${held.size} moedas abertas`} (uma por vez: a próxima só depois da venda)` : await room.block();
      if (room.key === "pump") this.blocked = block;
      if (block) {
        room.note(`Entradas em espera: ${block}. ${setups.length} moeda(s) com pool crescendo forte agora.`);
        continue;
      }
      if (!setups.length) {
        const close = views.filter((s) => (s.v.poolGrowth ?? 0) > 0.05 && (s.v.priceGrowth ?? 0) > 0.05).length;
        room.note(`Estudei ${rows.length} moedas com pool: nenhuma com pool +15% e preço +10% em 30 min agora${close ? ` (${close} crescendo devagar)` : ""}. Sigo esperando a alta certa.`);
        continue;
      }
      let lastReason: string | null = null;
      let bought = false;
      for (const s of setups.slice(0, MAX_FINALISTS)) {
        if (await room.block()) break;
        lastReason = await this.consider(room, s.x, s.v);
        if (!lastReason) {
          bought = true;
          break;
        }
      }
      if (bought) break; // the other room waits for this sale (one coin at a time)
      if (lastReason) room.note(lastReason);
    }
  }

  /** The Sala Pump's own wallet and tables as an EntryRoom. */
  private selfRoom(): EntryRoom {
    return {
      key: "pump",
      label: "Sala Pump",
      block: () => this.entryBlock(),
      portfolio: () => this.portfolio(),
      recentlyTraded: async (mint, since) => {
        const { data } = await this.db.from("pump_positions").select("symbol,cost_usd,realized_pnl_usd,closed_at").eq("mint", mint).eq("status", "closed").gte("closed_at", since);
        if ((data ?? []).some((r) => String(r.symbol ?? "").toUpperCase() === LAURA_SYMBOL)) return false;
        const now = Date.now();
        return (data ?? []).some((r) => r.closed_at && inCooldown(r.closed_at as string, Number(r.realized_pnl_usd ?? 0), Number(r.cost_usd ?? 0), now));
      },
      record: async (c) => {
        const { data } = await this.db
          .from("pump_candidates")
          .insert({ user_id: await this.owner(), mint: c.mint, symbol: c.symbol, name: c.name, score: c.scorePct, decision: c.decision, reasons: c.reasons, features: c.features, ai: c.ai, size_usd: c.sizeUsd })
          .select("id")
          .single();
        return (data?.id as string) ?? null;
      },
      buy: (b) => this.buy(b), updateCandidate: async (id, decision) => { await this.db.from("pump_candidates").update({ decision }).eq("id", id).eq("user_id", await this.owner()).eq("decision", "attempted"); },
      note: (text) => this.think(text),
    };
  }

  /** A strong AI "contra" on this mint in either room since `sinceIso`. */
  private async aiVetoedRecently(mint: string, sinceIso: string): Promise<boolean> {
    const veto = (rows: { ai: unknown }[] | null) =>
      (rows ?? []).some((r) => {
        const a = r.ai as { verdict?: string; confidence?: number } | null;
        return a?.verdict === "contra" && Number(a.confidence ?? 0) >= PUMP_RULES.aiVetoConfidence;
      });
    const [{ data: a }, { data: b }] = await Promise.all([
      this.db.from("pump_candidates").select("ai").eq("mint", mint).gte("created_at", sinceIso).not("ai", "is", null),
      this.db.from("opportunities").select("ai").eq("mint", mint).gte("created_at", sinceIso).not("ai", "is", null),
    ]);
    return veto(a) || veto(b);
  }

  /** Mints held right now in either room: one coin at a time across both (owner rule, dez/2026). */
  private async heldAnywhere(): Promise<Set<string>> {
    const [{ data: a }, { data: b }] = await Promise.all([
      this.db.from("pump_positions").select("mint").in("status", ["open", "closing", "exit_stuck"]),
      this.db.from("positions").select("mint").neq("mode", "paper").in("status", ["open", "closing", "exit_stuck"]),
    ]);
    return new Set([...(a ?? []), ...(b ?? [])].map((r) => r.mint as string));
  }

  private rollDay() {
    const day = brtDay();
    if (day !== this.enteredDay) {
      this.enteredDay = day;
      this.enteredToday = 0;
    }
  }

  /** Null when a new entry may happen; otherwise why not, in plain words. */
  private async entryBlock(): Promise<string | null> {
    const { data: s } = await this.db.from("settings").select("real_trading_unlocked").limit(1).maybeSingle();
    if (!s?.real_trading_unlocked) return "dinheiro real bloqueado na Carteira";
    if (!this.wallet.ready) return "carteira da sala indisponível (chave mestra)";
    if (this.wallet.reconciled !== true) return "conferindo a carteira da sala com a blockchain";
    const { data: guard, error: guardError } = await this.db.from("pump_equity_guard").select("halted,liquidation_reason,next_target_brl").eq("id", 1).maybeSingle();
    if (guardError || !guard || this.guardUnavailable) return "proteção de patrimônio ainda inicializando";
    if (this.usdBrl == null || this.usdBrl <= 0) return "cotação USD-BRL indisponível; proteção global aguardando preço confiável";
    if (guard.halted) return "proteção de patrimônio acionada: novas entradas suspensas após perda máxima";
    if (guard.liquidation_reason) return "liquidação global da Sala Pump em andamento";
    const l = await this.wallet.ledger();
    if ((l["available:SOL"] ?? 0) < PUMP_RULES.minSolForFees) { await this.ensurePumpFunding(0); return "abastecendo o SOL de taxas da Pump a partir da operação"; }
    if ((l["available:SOL"] ?? 0) > 0 && (this.wallet.solUsd == null || this.wallet.solUsd <= 0)) return "cotação do SOL indisponível; proteção de patrimônio aguardando preço confiável";
    const p = await this.portfolio(l);
    if (p.open >= PUMP_RULES.maxOpen) return `${p.open} posições abertas (máximo ${PUMP_RULES.maxOpen})`;
    if (p.free < PUMP_RULES.minTradeUsd) return (l["available:SOL"] ?? 0) > PUMP_RULES.reserveSol + 0.02 ? "convertendo o SOL depositado em USDC" : `saldo livre total abaixo de US$ ${PUMP_RULES.minTradeUsd} — deposite na carteira da sala`;
    const startOfDay = p.equity - p.realizedToday;
    if (p.realizedToday < 0 && -p.realizedToday >= PUMP_RULES.dailyLossPct * startOfDay) {
      const { data: o } = await this.db.from("app_config").select("value").eq("key", "pump_loss_guard_off_day").maybeSingle();
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
      if (o?.value !== today) return `perda do dia passou de ${Math.round(PUMP_RULES.dailyLossPct * 100)}% (volta amanhã)`;
    }
    return null;
  }

  private async tradingLedger(): Promise<Record<string, number>> {     const { data } = await this.db.from("balances").select("account,asset,amount");     const out: Record<string, number> = {};     for (const r of data ?? []) out[`${r.account}:${r.asset}`] = Number(r.amount ?? 0);     return out;   }    /** Unified balance: Pump entries are funded from the operating wallet on demand. Returns false while a transfer is in flight; the next cycle re-evaluates the setup with the credited balance. */   private async ensurePumpFunding(sizeUsd: number): Promise<boolean> {     const led = await this.wallet.ledger();     const pumpFree = Math.max(0, led["available:USDC"] ?? 0);     const pumpSol = led["available:SOL"] ?? 0;     if (pumpFree >= sizeUsd && pumpSol >= PUMP_RULES.reserveSol) return true;     const { data: inflight } = await this.db.from("withdrawals").select("id").eq("internal_transfer", true).in("status", ["reserved", "processing", "submitted"]).limit(1);     if (inflight?.length) { this.think("abastecendo a Pump a partir da operação — aguardando confirmação da transferência interna"); return false; }     const trading = await this.tradingLedger();     if (pumpSol < PUMP_RULES.reserveSol) {       const amount = Math.min(PUMP_RULES.reserveSol - pumpSol, Math.max(0, (trading["available:SOL"] ?? 0) - PUMP_RULES.reserveSol));       if (amount > 0) {         const { error } = await this.db.rpc("request_trading_to_pump_sol_topup", { p_amount: amount, p_ref: `pump-sol-${Date.now()}` });         if (!error) this.think("abastecendo o SOL de taxas da Pump a partir da operação — aguardando confirmação");         return false;       }     }     if (pumpFree < sizeUsd) {       const amount = Math.min(sizeUsd - pumpFree, Math.max(0, trading["available:USDC"] ?? 0));       if (amount <= 0) return false;       const { error } = await this.db.rpc("request_trading_to_pump_usdc_funding", { p_amount: amount, p_ref: `pump-fund-${Date.now()}` });       if (!error) this.think(`abastecendo a Pump com US$ ${amount.toFixed(2)} da operação para a entrada — aguardando confirmação`);       return false;     }     return true;   }    private async reconcileAttempted(): Promise<void> { const owner = await this.owner(); if (!owner) return; const cutoff = new Date(Date.now() - 10 * 60_000).toISOString(); const { data: inflight } = await this.db.from("withdrawals").select("id").eq("user_id", owner).eq("internal_transfer", true).in("status", ["reserved", "processing", "submitted"]).limit(1); if (inflight?.length) return; await this.db.from("pump_candidates").update({ decision: "failed" }).eq("user_id", owner).eq("decision", "attempted").lt("created_at", cutoff); }
  private async portfolio(l?: Record<string, number>) { await this.reconcileAttempted().catch(() => undefined);
    const led = l ?? (await this.wallet.ledger());
    const [{ data: open }, { data: today }] = await Promise.all([
      this.db.from("pump_positions").select("mint,cost_basis_usd,last_value_usd").in("status", ["open", "closing", "exit_stuck"]),
      this.db.from("pump_orders").select("realized_pnl_usd").eq("side", "sell").eq("status", "finalized").gte("created_at", startOfDayBrt().toISOString()),
    ]);
    const { data: reserveRow } = await this.db.from("app_config").select("value").eq("key", "pump_reserve_usd").maybeSingle();
    const reserveUsd = Math.max(0, Number(reserveRow?.value ?? 0) || 0);
    const trading = await this.tradingLedger();    const tradingFree = Math.max(0, trading["available:USDC"] ?? 0) + Math.max(0, trading["withdrawing:USDC"] ?? 0);    const free = Math.max(0, (led["available:USDC"] ?? 0) - reserveUsd) + tradingFree + Math.max(0, led["withdrawing:USDC"] ?? 0);
    const withdrawingUsdc = led["withdrawing:USDC"] ?? 0;
    const solValue = ((led["available:SOL"] ?? 0) + (led["withdrawing:SOL"] ?? 0) + (led["earn:SOL"] ?? 0)) * (this.wallet.solUsd ?? 0);
    const openValue = (open ?? []).reduce((a, r) => a + Number(r.last_value_usd ?? r.cost_basis_usd ?? 0), 0);
    this.openCount = open?.length ?? 0;
    return {
      free,
      equity: (led["available:USDC"] ?? 0) + (led["earn:USDC"] ?? 0) + withdrawingUsdc + solValue + openValue + tradingFree + Math.max(0, trading["earn:USDC"] ?? 0) + Math.max(0, trading["withdrawing:USDC"] ?? 0) + ((trading["available:SOL"] ?? 0) + (trading["withdrawing:SOL"] ?? 0)) * (this.wallet.solUsd ?? 0),
      open: open?.length ?? 0,
      openMints: new Set((open ?? []).map((r) => r.mint as string)),
      realizedToday: (today ?? []).reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0),
    };
  }

  /** Returns null when it bought; otherwise the plain-words reason it stayed out. */
  private async consider(room: EntryRoom, x: LiveSetup, v: SetupView): Promise<string | null> {
    const t0 = Date.now();
    const sym = x.symbol ?? `${x.mint.slice(0, 4)}…`;
    const group = v.group!;
    const maxTarget = room.key === "pump" ? 0 : pumpProfitTargetUsd(this.usdBrl);
    const reasons: string[] = [];
    let decision: "entered" | "attempted" | "failed" | "rejected" | "vetoed" = "vetoed";
    let rt: Awaited<ReturnType<Jupiter["roundTrip"]>> | null = null;
    let aiView: Awaited<ReturnType<Analyst["assess"]>> = null;
    let overBudget = false;

    const p = await room.portfolio();
    if (p.openMints.has(x.mint)) return `${sym}: já estou nela.`;
    if ((await this.heldAnywhere()).has(x.mint)) return `${sym}: a outra sala já está nela (uma moeda por vez).`;
    const tradeSince = new Date(Date.now() - Math.max(EXIT_COOLDOWN.afterSevereLossH, EXIT_COOLDOWN.afterProfitH) * 3_600_000).toISOString();
    if (await room.recentlyTraded(x.mint, tradeSince)) reasons.push("quarentena por resultado recente: perda alta (4 h) ou lucro (2 h)");
    const aiSince = new Date(Date.now() - PUMP_RULES.cooldownMin * 60_000).toISOString();

    // 1) Study: the Sala Pump derives an objective from historical moves; the main room keeps its legacy target planner.
    let plan = reasons.length ? null : room.key === "pump"
      ? planPumpEntryDynamic({ study: this.study, group, equityUsd: p.equity, freeUsd: p.free, roundTrip: ROUND_TRIP_GUESS })
      : planPumpEntry({ study: this.study, group, equityUsd: p.equity, freeUsd: p.free, maxTargetUsd: maxTarget, roundTrip: ROUND_TRIP_GUESS });
    if (plan && !plan.plan) reasons.push(plan.reason);

    // 2) Scam check: the collector's RugCheck if fresh, otherwise a direct one.
    let risk = x.risk_level;
    let flags = x.risk_flags;
    if (!reasons.length && (!risk || risk === "unknown")) {
      try {
        const r = riskFromRugcheck(await this.sources.rug.getJson(`${RUG}/v1/tokens/${x.mint}/report/summary`, 1));
        risk = r.level;
        flags = r.flags;
      } catch {
        risk = "unknown";
      }
    }
    if (!reasons.length) {
      const eff = risk && risk !== "unknown" ? effectiveRisk(risk, flags) : null;
      if (!eff) reasons.push("RugCheck sem resposta (sem análise de golpe, sem entrada)");
      else if (eff.level === "danger") reasons.push(`RugCheck: risco crítico (${(flags ?? []).filter((f) => f.level === "danger").map((f) => f.name).slice(0, 2).join(", ")})`);
      // P=NIS (dez/2026): pool of US$ 49k with unlocked liquidity was pulled 4 min after the buy. Unlocked LP only on
      // big, older pools — the same rule the main room had (≥ US$ 100k and ≥ 24 h).
      else if (eff.lpUnlocked && !unlockedLpAllowed({ liquidityUsd: x.l, pairAgeH: v.ageMin != null ? v.ageMin / 60 : null })) {
        reasons.push(`liquidez destravada (o criador pode tirar o dinheiro da pool): só entro com pool ≥ US$ ${UNLOCKED_LP.minLiquidityUsd / 1000} mil e ≥ ${UNLOCKED_LP.minPairAgeH} h`);
      }
    }
    // A strong AI "contra" keeps the coin out of both rooms for the quarantine window (no retry until it says yes).
    if (!reasons.length && (await this.aiVetoedRecently(x.mint, aiSince))) reasons.push("a IA foi contra esta moeda há pouco (fica de fora por 2 h)");

    // 3) Real cost at that size, then the study again with the real cost.
    if (!reasons.length && plan?.plan) {
      try {
        rt = await this.jupiter.roundTrip(x.mint, plan.plan.sizeUsd, true);
        if (rt.cost > PUMP_RULES.maxRoundTrip) reasons.push(`custo de ida e volta ${(rt.cost * 100).toFixed(1)}% (máx. ${PUMP_RULES.maxRoundTrip * 100}%)`);
        else {
          const quotedSize = plan.plan.sizeUsd;
          plan = room.key === "pump"
            ? planPumpEntryDynamic({ study: this.study, group, equityUsd: p.equity, freeUsd: p.free, roundTrip: rt.cost })
            : planPumpEntry({ study: this.study, group, equityUsd: p.equity, freeUsd: p.free, maxTargetUsd: maxTarget, roundTrip: rt.cost });
          if (!plan.plan) reasons.push(plan.reason);
          else if (Math.abs(plan.plan.sizeUsd - quotedSize) > 0.01) {
            rt = await this.jupiter.roundTrip(x.mint, plan.plan.sizeUsd, true);
            if (rt.cost > PUMP_RULES.maxRoundTrip) reasons.push(`custo de ida e volta ${(rt.cost * 100).toFixed(1)}% (máx. ${PUMP_RULES.maxRoundTrip * 100}%)`);
          }
        }
      } catch (e) {
        reasons.push(`Jupiter: ${(e as Error).message.slice(0, 100)}`);
      }
    }

    // 4) AI analyst reads the numbers and the study; a strong "contra" vetoes.
    const pl = plan?.plan ?? null;
    const target = pl?.targetUsd ?? maxTarget;
    if (!reasons.length && pl && rt) {
      const cached = this.aiCache.get(x.mint);
      if (cached && Date.now() - cached.at < AI_CACHE_MS) aiView = cached.view;
      else {
        overBudget = !this.ai.budgetOk();
        aiView = overBudget ? null : await this.ai.assess({
        birdeye: await birdeyeOverview(x.mint),
        solana_tracker: await solanaTrackerToken(x.mint),
        concentracao_holders: await holderConcentration(x.mint),
        sentimento_social: await lunarCrushSentiment(x.symbol),
        contexto: room.key === "pump"
          ? `${room.label}: memecoin com pool já crescendo forte. O objetivo por operação é estimado pelo estudo histórico, mas não existe take-profit fixo individual; a carteira inteira é liquidada nas metas globais progressivas em BRL ou ao atingir drawdown global de 20%. Stop individual -20%; no máximo 90 min. `
          : `${room.label}: memecoin com pool já crescendo forte. Plano: comprar US$ ${pl.sizeUsd.toFixed(2)} e vender tudo automaticamente ao lucrar +US$ ${target.toFixed(2)} líquidos; stop -20%; no máximo 90 min. ` +
          "O estudo do histórico de 72 h (snapshots de 1 min) diz com que frequência setups iguais atingiram a alta necessária antes do stop. Seja cético: diga contra se os números parecerem pump artificial, distribuição ou exaustão.",
        token: x.symbol,
        nome: x.name,
        grupo: group === "A" ? "pool +30% e preço +20% em 30 min" : "pool +15% e preço +10% em 30 min",
        crescimento_pool_30m_pct: pct1(v.poolGrowth),
        alta_preco_30m_pct: pct1(v.priceGrowth),
        distancia_da_maxima_30m_pct: pct1(v.fromHigh),
        proporcao_compras_5m: v.buyRatio != null ? Math.round(v.buyRatio * 100) / 100 : null,
        pool_usd: x.l,
        valor_mercado_usd: x.mcap,
        volume_5m_usd: x.vol_m5,
        variacao_5m_pct: x.change_m5,
        variacao_1h_pct: x.change_h1,
        idade_par_horas: v.ageMin != null ? Math.round(v.ageMin / 6) / 10 : null,
        rugcheck: risk,
        custo_ida_volta: Math.round(rt.cost * 1000) / 1000,
        alta_necessaria_pct: pct1(pl.move),
        estudo_chance_bater_meta_pct: Math.round(pl.chance.p * 100),
        estudo_chance_conservadora_pct: Math.round(pl.chance.lower * 100),
        estudo_chance_stop_antes_pct: Math.round(pl.chance.stopFirst * 100),
        estudo_amostras: pl.chance.n,
        estudo_moedas: pl.chance.mints,
      });
        if (aiView) this.aiCache.set(x.mint, { at: Date.now(), view: aiView });
      }
      if (!aiView) {
        // No answer is not a yes (P=NIS entered 40 s after a 78% "contra" because the next call returned nothing).
        decision = "rejected";
        reasons.push(overBudget ? "limite de consultas à IA nesta hora (sem análise, sem entrada; volta em minutos)" : "IA não respondeu (sem análise, sem entrada)");
      } else if (aiView.verdict === "contra" && aiView.confidence >= PUMP_RULES.aiVetoConfidence) {
        decision = "rejected";
        reasons.push(`IA contra (${Math.round(aiView.confidence * 100)}%): ${aiView.thesis.slice(0, 160)}`);
      } else decision = "attempted";
    }

    const studyNote = pl ? `objetivo estimado +US$ ${pl.targetUsd.toFixed(2)}; alta necessária +${(pl.move * 100).toFixed(1)}%; estudo: ${Math.round(pl.chance.p * 100)}% bateram antes do stop (conservador ${Math.round(pl.chance.lower * 100)}%, ${pl.chance.mints} moedas)` : null;
    const candId = await room.record({
      mint: x.mint,
      symbol: x.symbol,
      name: x.name,
      scorePct: pl ? Math.round(pl.chance.lower * 100) : null,
      decision,
      reasons: decision === "attempted" ? [studyNote!] : reasons,
      features: { group, pool_growth: v.poolGrowth, price_growth: v.priceGrowth, from_high: v.fromHigh, buy_ratio: v.buyRatio, pool_usd: x.l, mcap: x.mcap, rugcheck: risk, round_trip_cost: rt?.cost ?? null, plan: pl, target_usd: target },
      ai: aiView,
      sizeUsd: decision === "attempted" && pl ? pl.sizeUsd : null,
      roundTripCost: rt?.cost ?? null,
      analysisMs: Date.now() - t0,
    });

    if (decision !== "attempted" || !pl || !rt) {
      return `${sym} (pool ${pct1(v.poolGrowth)}% em 30 min): ${decision === "rejected" ? "a IA vetou" : "fiquei de fora"} — ${reasons[0] ?? "sem cotação"}.`;
    }
    const why = `pool ${fmtPct(v.poolGrowth)} e preço ${fmtPct(v.priceGrowth)} em 30 min; ${studyNote}; custo ida e volta ${(rt.cost * 100).toFixed(1)}%`;
    room.note(room.key === "pump"
      ? `Entrando em ${sym} com US$ ${pl.sizeUsd.toFixed(2)}; objetivo estimado pelo estudo, com saída guiada pelo patrimônio total da Sala Pump. ${aiView ? aiView.thesis.slice(0, 110) : why}`
      : `Entrando em ${sym} com US$ ${pl.sizeUsd.toFixed(2)} para buscar +US$ ${target.toFixed(2)}: ${aiView ? aiView.thesis.slice(0, 140) : why}`);
    let outcome: "entered" | "pending" | "failed" | void; try { outcome = await room.buy({ mint: x.mint, symbol: x.symbol, name: x.name, size: pl.sizeUsd, target: pl.targetUsd, score: Math.round(pl.chance.lower * 100), reason: why, aiThesis: aiView?.thesis ?? null, candidateId: candId, quotedTokenAtomic: rt.tokenAtomic, quotedSellUsd: rt.sellUsd, roundTripCost: rt.cost, mcap: x.mcap, liquidity: x.l, priceUsd: x.p ?? null, volumeM5: x.vol_m5 ?? null, riskLevel: risk ?? null, graduated: true }); } catch (e) { if (candId) await room.updateCandidate?.(candId, "failed"); throw e; } if (candId && outcome !== "pending") await room.updateCandidate?.(candId, outcome === "entered" ? "entered" : "failed");
    return null;
  }

  // ------------------------------------------------------------------ execution
  private feeUsd(fill: SwapFill): number | null {
    if (!fill.landed) return null;
    const sol = this.wallet.solUsd;
    return sol != null ? Math.max(0, -fill.solDelta) * sol : null;
  }

  private async settleFees(fill: SwapFill, orderId: string) {
    if (fill.landed && fill.solDelta !== 0) await this.wallet.postLedger(this.wallet.solFeeEntries(fill.solDelta), "order_fee", orderId, "taxa de rede");
  }

  private async buy(plan: RoomBuy) {
    const owner = await this.owner();
    const l = await this.wallet.ledger();
    if (!(await this.ensurePumpFunding(plan.size))) return "pending";
    const { data: order, error } = await this.db
      .from("pump_orders")
      .insert({ user_id: owner, idempotency_key: `pump-buy-${plan.candidateId ?? crypto.randomUUID()}`, side: "buy", mint: plan.mint, amount_in: plan.size, status: "pending", reason: plan.reason })
      .select("id")
      .single();
    if (error || !order) {
      this.log("error", "sala pump: falha ao registrar compra", { error: error?.message });
      return;
    }
    this.executing++;
    let fill: SwapFill;
    try {
      fill = await this.exec.swap(USDC_MINT, plan.mint, String(Math.round(plan.size * 1e6)), async (sig, meta) => {
        await this.db.from("pump_orders").update({ status: "submitted", signature: sig, quote: meta }).eq("id", order.id);
      }, { priority: true });
    } finally {
      this.executing--;
    }
    await this.settleFees(fill, order.id as string);
    const feeUsd = this.feeUsd(fill);
    const sym = plan.symbol ?? plan.mint.slice(0, 6);
    if (!fill.ok) {
      const spent = Number(fill.inputSpent) / 1e6;
      if (spent > 0) await this.wallet.postLedger([{ account: "available", asset: "USDC", amount: -spent }, { account: "fees", asset: "USDC", amount: spent }], "order", order.id as string, "compra sem tokens recebidos");
      await this.db.from("pump_orders").update({ status: "failed", error: fill.error, fee_sol: fill.landed ? -fill.solDelta : null, fee_usd: feeUsd }).eq("id", order.id);
      await this.alert("warning", "EXECUTION_FAILED", "COMPRA NÃO EXECUTADA", `${sym}: ${fill.error ?? "falha"}. Nenhuma posição aberta.`, { order_id: order.id, signature: fill.signature });
      this.think(`Compra de ${sym} não executou: ${fill.error ?? "falha"}.`);
      return;
    }
    const spent = Number(fill.inputSpent) / 1e6;
    await this.wallet.postLedger(
      [
        { account: "available", asset: "USDC", amount: -spent },
        { account: "positions", asset: "USDC", amount: spent },
      ],
      "order",
      order.id as string,
      `compra ${sym}`,
    );
    const est = plan.quotedSellUsd * (spent / plan.size);
    const { data: pos, error: pErr } = await this.db
      .from("pump_positions")
      .insert({
        user_id: owner,
        mint: plan.mint,
        symbol: plan.symbol,
        name: plan.name,
        status: "open",
        qty: fill.outputReceived.toString(),
        cost_usd: spent,
        cost_basis_usd: spent,
        fees_usd: feeUsd ?? 0,
        realized_pnl_usd: -(feeUsd ?? 0),
        last_value_usd: est,
        peak_value_usd: est,
        score: plan.score,
        target_usd: plan.target,
        entry_mcap_usd: plan.mcap,
        entry_liquidity_usd: plan.liquidity,
        graduated: plan.graduated,
        entry_reason: plan.aiThesis ? `${plan.reason}. IA: ${plan.aiThesis.slice(0, 220)}` : plan.reason,
        candidate_id: plan.candidateId,
        last_check_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (pErr || !pos) this.log("error", "sala pump: compra executada mas posição não gravada", { error: pErr?.message, signature: fill.signature });
    await this.db.from("pump_orders").update({ status: "finalized", position_id: pos?.id ?? null, actual_out: fill.outputReceived.toString(), fee_sol: -fill.solDelta, fee_usd: feeUsd, finalized_at: new Date().toISOString() }).eq("id", order.id);
    this.enteredToday++; return "entered";
    this.openCount++;
    await this.alert("success", "BUY_EXECUTED", "COMPRA EXECUTADA", `${sym}: US$ ${spent.toFixed(2)} da carteira da Sala Pump, compra confirmada on-chain. A saída agora é guiada pelo patrimônio total: metas globais progressivas e proteção móvel de 20%; stop individual -20% e limite de 90 min. ${plan.reason}.`, { mint: plan.mint, size_usd: spent, signature: fill.signature });
    this.log("info", "sala pump: compra executada", { symbol: sym, spent, signature: fill.signature });
  }

  /**
   * Sala Pump equity guard: marks USDC + SOL + all open positions, persists the high-water mark,
   * liquidates the whole room at the next BRL milestone or at a 20% drawdown from the peak.
   * Per-position exits remain only as secondary stop-loss/time protections.
   */
  async manage() {
    if (!this.wallet.ready) return;
    const { data: positions, error } = await this.db.from("pump_positions").select("*").in("status", ["open", "closing", "exit_stuck"]);
    if (error) throw new Error(`pump positions: ${error.message}`);
    this.openCount = (positions ?? []).filter((p) => p.status !== "closed").length;
    const rows = positions ?? [];
    const now = Date.now();

    // A closing position is already being handled by a swap; wait for its final ledger update.
    if (rows.some((p) => p.status === "closing")) return;

    const ledger = await this.wallet.ledger();
    const freeUsdc = ledger["available:USDC"] ?? 0;
    const withdrawingUsdc = ledger["withdrawing:USDC"] ?? 0;
    const freeSol = ledger["available:SOL"] ?? 0;
    const withdrawingSol = ledger["withdrawing:SOL"] ?? 0;
    const solUsd = this.wallet.solUsd;
    const usdBrl = this.usdBrl;
    let openValueUsd = 0;
    let quotesComplete = true;
    const marked = new Map<string, number>();

    for (const p of rows) {
      const id = p.id as string;
      const sym = (p.symbol as string) ?? String(p.mint).slice(0, 6);
      try {
        const value = (await this.jupiter.sellValueUsd(p.mint as string, toAtomic(p.qty), true)).usd;
        this.quoteMisses.delete(id);
        const peak = Math.max(Number(p.peak_value_usd ?? 0), value);
        await this.db.from("pump_positions").update({ last_value_usd: value, peak_value_usd: peak, last_check_at: new Date().toISOString() }).eq("id", id);
        marked.set(id, value);
        openValueUsd += value;
      } catch (e) {
        quotesComplete = false;
        const misses = (this.quoteMisses.get(id) ?? 0) + 1;
        this.quoteMisses.set(id, misses);
        if (misses >= 2 && Number(p.last_value_usd ?? 1) !== 0) await this.db.from("pump_positions").update({ last_value_usd: 0 }).eq("id", id);
        if (misses === EMERGENCY_QUOTE_MISSES) await this.alert("warning", "EMERGENCY_EXIT", "SAÍDA DE EMERGÊNCIA", `${sym}: sem cotação de venda (${(e as Error).message.slice(0, 80)}). Tentando vender tudo.`, { position_id: id });
        if (misses >= EMERGENCY_QUOTE_MISSES) await this.sell(p, `saída de emergência: sem cotação há ${misses} ciclos`);
      }
    }

    // Do not move the high-water mark using stale marks or missing FX. Entries remain blocked by entryBlock().
    if (quotesComplete && this.wallet.reconciled === true && usdBrl != null && usdBrl > 0 && solUsd != null && solUsd > 0) {
      const equityUsd = freeUsdc + (ledger["earn:USDC"] ?? 0) + withdrawingUsdc + (freeSol + withdrawingSol + (ledger["earn:SOL"] ?? 0)) * solUsd + openValueUsd;
      const { data: guardRows, error: guardError } = await this.db.rpc("pump_equity_guard_update", {
        p_user: await this.owner(),
        p_equity_usd: equityUsd,
        p_usd_brl: usdBrl,
      });
      if (guardError) {
        this.guardUnavailable = true;
        this.blocked = "proteção de patrimônio indisponível; novas entradas bloqueadas";
        this.log("error", "Sala Pump: falha ao atualizar proteção de patrimônio", { error: guardError.message });
      } else {
        this.guardUnavailable = false;
        const guard = Array.isArray(guardRows) ? guardRows[0] : guardRows;
        if (!guard) {
          this.guardUnavailable = true;
          this.blocked = "proteção de patrimônio sem resposta; novas entradas bloqueadas";
          return;
        }
        if (guard) this.guardInfo = {
          equity_usd: equityUsd,
          peak_equity_usd: Number(guard.peak_equity_usd),
          peak_equity_brl: Number(guard.peak_equity_brl),
          next_target_brl: Number(guard.next_target_brl),
          drawdown_trigger_brl: Number(guard.peak_equity_brl) * 0.8,
          liquidation_reason: guard.liquidation_reason ?? null,
          halted: Boolean(guard.halted),
        };
        if (guard?.halted) {
          this.blocked = "proteção de patrimônio acionada: perda máxima de 20%; Sala Pump pausada";
          this.think(this.blocked);
          return;
        }
        if (guard?.liquidation_reason) {
          const reason = guard.liquidation_reason === "drawdown"
            ? "proteção global: patrimônio caiu 20% desde o maior saldo registrado"
            : `meta global de patrimônio atingida: R$ ${Number(guard.liquidation_target_brl).toFixed(2)}`;
          if (this.guardNotice !== guard.liquidation_reason) {
            this.guardNotice = guard.liquidation_reason;
            await this.alert(guard.liquidation_reason === "drawdown" ? "critical" : "success", "EQUITY_LIQUIDATION", guard.liquidation_reason === "drawdown" ? "LIQUIDAÇÃO GLOBAL DA SALA PUMP" : "META GLOBAL DA SALA PUMP", reason + (guard.liquidation_reason === "drawdown" ? ". Encerrando todas as posições da carteira da Sala Pump." : ". Operações continuam; avançando para a próxima meta."), {
              reason: guard.liquidation_reason,
              equity_usd: equityUsd,
              equity_brl: equityUsd * this.usdBrl,
              peak_equity_usd: Number(guard.peak_equity_usd),
              next_target_brl: Number(guard.next_target_brl),
            });
          }
          this.blocked = "liquidação global em andamento; novas entradas bloqueadas";
          for (const p of rows) {
            const isLaura = String(p.symbol ?? "").toUpperCase() === LAURA_SYMBOL;
            // Keep LAURA open when a profit milestone is reached; global drawdown protection still applies.
            if (guard.liquidation_reason === "milestone") continue;
            if (p.status === "open" || p.status === "exit_stuck") await this.sell(p, reason);
          }
          const { data: remaining } = await this.db.from("pump_positions").select("id,symbol,last_value_usd").in("status", ["open", "closing", "exit_stuck"]).neq("symbol", LAURA_SYMBOL);
          // A milestone (including one crossed by a deposit) never sells or blocks the room:
          // complete it immediately and advance the target from the true total equity.
          if (guard.liquidation_reason === "milestone" || !remaining?.length) {
            const finalLedger = await this.wallet.ledger();
            const lauraValueUsd = rows.filter((p) => String(p.symbol ?? "").toUpperCase() === LAURA_SYMBOL && (p.status === "open" || p.status === "exit_stuck"))
              .reduce((sum, p) => sum + Number(marked.get(String(p.id)) ?? p.last_value_usd ?? 0), 0);
            const finalEquity = guard.liquidation_reason === "milestone" ? equityUsd :
              (finalLedger["available:USDC"] ?? 0) + (finalLedger["earn:USDC"] ?? 0) +
              (finalLedger["withdrawing:USDC"] ?? 0) +
              ((finalLedger["available:SOL"] ?? 0) + (finalLedger["withdrawing:SOL"] ?? 0) + (finalLedger["earn:SOL"] ?? 0)) * solUsd + lauraValueUsd;
            const { error: completeError } = await this.db.rpc("pump_equity_guard_complete", {
              p_equity_usd: finalEquity,
              p_usd_brl: usdBrl,
            });
            if (completeError) throw new Error(`concluir liquidação global: ${completeError.message}`);
            this.guardNotice = null;
            this.guardInfo = {
              equity_usd: finalEquity,
              peak_equity_usd: guard.liquidation_reason === "drawdown" ? finalEquity : Number(guard.peak_equity_usd),
              peak_equity_brl: guard.liquidation_reason === "drawdown"
                ? finalEquity * usdBrl
                : Number(guard.peak_equity_brl),
              next_target_brl: guard.liquidation_reason === "milestone"
                ? (Math.floor(finalEquity * usdBrl / 10) + 1) * 10
                : Number(guard.next_target_brl),
              drawdown_trigger_brl: (guard.liquidation_reason === "drawdown"
                ? finalEquity * usdBrl
                : Number(guard.peak_equity_brl)) * 0.8,
              liquidation_reason: null,
              halted: false,
            };
            if (guard.liquidation_reason === "drawdown") {
              this.blocked = null;
              this.think("Proteção global concluída. Pico de referência reiniciado após a liquidação; Sala Pump retomará automaticamente.");
            } else {
              this.blocked = null;
              this.think(`Meta global concluída. Próxima meta: R$ ${(Math.floor(finalEquity * usdBrl / 10) + 1) * 10}.`);
            }
          }
          return;
        }
        this.guardNotice = null;
        this.blocked = null;
      }
    } else {
      this.guardUnavailable = true;
      this.blocked = this.wallet.reconciled !== true
        ? "aguardando conferência da carteira da Sala Pump com a blockchain"
        : "aguardando cotações confiáveis de SOL/USD e USD/BRL para proteção global";
    }

    // If a global liquidation was already persisted, honor it even when a fresh market/FX quote is unavailable.
    if (this.guardUnavailable) {
      const { data: persistedGuard } = await this.db.from("pump_equity_guard")
        .select("halted,liquidation_reason,liquidation_target_brl")
        .eq("id", 1).maybeSingle();
      if (persistedGuard?.halted) {
        this.blocked = "proteção de patrimônio acionada: perda máxima de 20%; Sala Pump pausada";
        this.think(this.blocked);
        return;
      }
      if (persistedGuard?.liquidation_reason) {
        this.blocked = "liquidação global em andamento; novas entradas bloqueadas";
        const reason = persistedGuard.liquidation_reason === "drawdown"
          ? "proteção global: patrimônio caiu 20% desde o maior saldo registrado"
          : `meta global de patrimônio atingida: R$ ${Number(persistedGuard.liquidation_target_brl).toFixed(2)}`;
        for (const p of rows) {
          const isLaura = String(p.symbol ?? "").toUpperCase() === LAURA_SYMBOL;
          if (persistedGuard.liquidation_reason === "milestone") continue;
          if (p.status === "open" || p.status === "exit_stuck") await this.sell(p, reason);
        }
        return;
      }
    }

    const flowByMint = new Map<string, Record<string, unknown>>();
    if (rows.length) {
      const { data: flowRows } = await this.db.from("tokens")
        .select("mint,change_m5,change_h1,buys_m5,sells_m5,volume_m5,liquidity_usd,snapshot_at")
        .in("mint", rows.map((p) => p.mint as string));
      for (const r of flowRows ?? []) flowByMint.set(String(r.mint), r as Record<string, unknown>);
    }

    // LAURA has a one-off gross proceeds target of R$100; all other positions retain the normal Pump exits.
    // Hard stop-loss and max-hold protections remain active for every token, including LAURA.
    for (const p of rows) {
      if (p.status !== "open") continue;
      const id = p.id as string;
      const value = marked.get(id);
      if (value == null) continue;
      const basis = Number(p.cost_basis_usd ?? 0);
      if (!(basis > 0)) {
        await this.sell({ ...p, last_value_usd: value }, "posição sem custo registrado");
        continue;
      }
      const ret = value / basis - 1;
      const ageMin = (now - Date.parse(p.opened_at as string)) / 60_000;
      const isLaura = String(p.symbol ?? "").toUpperCase() === LAURA_SYMBOL;
      if (isLaura && usdBrl != null && usdBrl > 0 && value * usdBrl >= LAURA_MIN_GROSS_EXIT_BRL) {
        await this.sell({ ...p, last_value_usd: value }, `LAURA: valor bruto estimado de venda atingiu R$ ${(value * usdBrl).toFixed(2)} (meta R$ ${LAURA_MIN_GROSS_EXIT_BRL.toFixed(2)})`);
        continue;
      }
      // Hard per-position loss cap in BRL. Include already-realized P&L/fees from this position,
      // convert using the live USD-BRL quote, and close the whole position on the next 5 s manage cycle.
      const netPnlUsd = value - basis + Number(p.realized_pnl_usd ?? 0);
      const partials = Number(p.partials ?? 0);
      const peakValue = Math.max(Number(p.peak_value_usd ?? 0), value);
      // Momentum-aware runner: distinguish a healthy dip (buyers + liquidity holding)
      // from distribution (sellers dominating, liquidity leaving, sharp 5m reversal).
      // Owner rule: exceptional spike lock. Below +R$100 keep momentum config;
      // at +R$100 net or more, sell everything before a violent reversal.
      if (!isLaura && usdBrl != null && usdBrl > 0 && netPnlUsd * usdBrl >= 100) {
        await this.sell({ ...p, last_value_usd: value }, `pico excepcional de +R$ ${(netPnlUsd * usdBrl).toFixed(2)}: vendendo tudo para travar o lucro antes de uma possível despencada`);
        continue;
      }
      const flow = flowByMint.get(String(p.mint));
      const buys = Number(flow?.buys_m5 ?? 0), sells = Number(flow?.sells_m5 ?? 0);
      const buyShare = buys + sells > 0 ? buys / (buys + sells) : null;
      const changeM5 = flow?.change_m5 == null ? null : Number(flow.change_m5);
      const liqNow = flow?.liquidity_usd == null ? null : Number(flow.liquidity_usd);
      const liqEntry = Number(p.entry_liquidity_usd ?? 0);
      const liqRatio = liqNow != null && liqEntry > 0 ? liqNow / liqEntry : null;
      const explosive = buyShare != null && buyShare >= 0.65 && changeM5 != null && changeM5 >= 15 && (liqRatio == null || liqRatio >= 1);
      const healthyDip = buyShare != null && buyShare >= 0.55 && (liqRatio == null || liqRatio >= 0.95) && (changeM5 == null || changeM5 >= -8);
      const distribution = (buyShare != null && buyShare <= 0.42 && changeM5 != null && changeM5 <= -5) ||
        (liqRatio != null && liqRatio <= 0.85) || (changeM5 != null && changeM5 <= -18 && buyShare != null && buyShare < 0.5);
      if (!isLaura && distribution && netPnlUsd > 0 && peakValue > 0 && value <= peakValue * 0.93) {
        await this.sell({ ...p, last_value_usd: value }, `distribuição detectada (compradores ${buyShare == null ? "?" : Math.round(buyShare*100)}%, 5m ${changeM5?.toFixed(1) ?? "?"}%, liquidez ${liqRatio == null ? "?" : Math.round(liqRatio*100)+"% da entrada"}): garantindo lucro antes da queda maior`);
        continue;
      }
      if (!isLaura && distribution && ret <= -0.10) {
        await this.sell({ ...p, last_value_usd: value }, `distribuição confirmada em posição negativa (${Math.round(ret*100)}%): saindo antes do stop máximo`);
        continue;
      }
      // Anti-oscillation: long sideways position, already positive, no buyer strength
      // for another leg up -> bank the positive result instead of round-tripping it.
      if (!isLaura && netPnlUsd > 0 && ageMin >= 40 && peakValue > 0 && value <= peakValue * 0.92 && !healthyDip && !explosive) {
        await this.sell({ ...p, last_value_usd: value }, `oscilação sem força para novo pico após ${Math.round(ageMin)} min: saindo positivo com +US$ ${netPnlUsd.toFixed(2)}`);
        continue;
      }
      if (!isLaura && netPnlUsd > 0 && ageMin >= 75 && !explosive && (buyShare == null || buyShare < 0.55) && (changeM5 == null || changeM5 <= 2)) {
        await this.sell({ ...p, last_value_usd: value }, `posição lateral longa sem impulso comprador: travando resultado positivo de +US$ ${netPnlUsd.toFixed(2)}`);
        continue;
      }
      if (!isLaura && partials === 0 && usdBrl != null && usdBrl > 0 && netPnlUsd * usdBrl >= PUMP_EXIT.profitTargetBrl) {
        const fraction = explosive ? 0.5 : 0.5;
        await this.sell({ ...p, last_value_usd: value }, `meta inicial de +R$ ${(netPnlUsd * usdBrl).toFixed(2)}: realizando ${Math.round(fraction*100)}%${explosive ? " (boom forte: deixando 75% correr)" : ""} e protegendo o restante`, fraction);
        continue;
      }
      const trail = 0.1 ? 0.1 : healthyDip ? 0.22 : 0.15;
      if (!isLaura && partials > 0 && peakValue > 0 && value <= peakValue * (1 - trail) && netPnlUsd > 0) {
        await this.sell({ ...p, last_value_usd: value }, `proteção móvel de ${Math.round(trail*100)}%: força compradora/liquidez não sustentou mais o topo; garantindo lucro de +US$ ${netPnlUsd.toFixed(2)}`);
        continue;
      }
      const stopLossUsd = usdBrl != null && usdBrl > 0 ? PUMP_EXIT.stopLossBrl / usdBrl : null;
      if (stopLossUsd != null && netPnlUsd <= -stopLossUsd) {
        const lossBrl = Math.abs(netPnlUsd * usdBrl);
        await this.sell({ ...p, last_value_usd: value }, `stop de perda: prejuízo de R$ ${lossBrl.toFixed(2)} (limite R$ ${PUMP_EXIT.stopLossBrl.toFixed(2)})`);
      } else if (ret <= PUMP_EXIT.stopLoss) {
        await this.sell({ ...p, last_value_usd: value }, `stop percentual de segurança: ${Math.round(ret * 100)}%`);
      } else if (ageMin >= (partials > 0 ? 240 : PUMP_EXIT.maxHoldMin)) {
        await this.sell({ ...p, last_value_usd: value }, `tempo máximo de ${partials > 0 ? 240 : PUMP_EXIT.maxHoldMin} min (${Math.round(ret * 100)}%)`);
      }
    }
  }

  /** Sells `fraction` of the position (1 = everything). A partial sell keeps the rest open. */
  private async sell(p: Record<string, unknown>, reason: string, fraction = 1) {
    const id = p.id as string;
    if (this.busy.has(id)) return;
    this.busy.add(id);
    this.executing++;
    try {
      const owner = await this.owner();
      const mint = p.mint as string;
      const sym = (p.symbol as string) ?? mint.slice(0, 6);
      let qty = toAtomic(p.qty);
      const held = (await this.wallet.rpc.tokenAccounts(this.wallet.address!, mint).catch(() => null))?.reduce((a, acc) => a + BigInt(acc.amount), 0n);
      if (held != null && held < BigInt(qty)) qty = held.toString();
      if (qty === "0") {
        await this.writeOff(p, "sem tokens na carteira");
        return;
      }
      const partial = fraction < 1;
      const sellQty = partial ? fractionOf(qty, fraction) : qty;
      if (sellQty === "0") return;
      const { data: order } = await this.db
        .from("pump_orders")
        .insert({ user_id: owner, position_id: id, idempotency_key: `pump-sell-${id}-${Date.now()}`, side: "sell", mint, amount_in: sellQty, status: "pending", reason })
        .select("id")
        .single();
      if (!order) return;
      await this.db.from("pump_positions").update({ status: "closing" }).eq("id", id);
      const fill = await this.exec.swap(mint, USDC_MINT, sellQty, async (sig, meta) => {
        await this.db.from("pump_orders").update({ status: "submitted", signature: sig, quote: meta }).eq("id", order.id);
      }, { urgent: true, priority: true });
      await this.settleFees(fill, order.id as string);
      const feeUsd = this.feeUsd(fill);

      if (!fill.ok) {
        const fails = (this.exitFailures.get(id) ?? 0) + 1;
        this.exitFailures.set(id, fails);
        await this.db.from("pump_orders").update({ status: "failed", error: fill.error, fee_sol: fill.landed ? -fill.solDelta : null, fee_usd: feeUsd }).eq("id", order.id);
        const stuck = fails >= MAX_EXIT_FAILURES;
        if (stuck && /quote|route|cotação/i.test(fill.error ?? "")) {
          this.exitFailures.delete(id);
          await this.writeOff(p, "baixa como perda: ninguém compra mais (sem rota de venda)");
          return;
        }
        await this.db.from("pump_positions").update(stuck ? { status: "exit_stuck", last_value_usd: 0 } : { status: "open" }).eq("id", id);
        if (fails === 1 || stuck) await this.alert(stuck ? "critical" : "warning", "EXECUTION_FAILED", stuck ? "SAÍDA TRAVADA" : "VENDA NÃO EXECUTADA", `${sym}: ${fill.error ?? "falha"}.${stuck ? " Marcada para revisão; use Encerrar na Sala Pump." : " Nova tentativa no próximo ciclo."}`, { position_id: id });
        return;
      }
      this.exitFailures.delete(id);
      const got = Number(fill.outputReceived) / 1e6;
      const soldAtomic = fill.inputSpent > 0n ? fill.inputSpent : BigInt(sellQty);
      const remaining = BigInt(toAtomic(p.qty)) - soldAtomic > 0n ? BigInt(toAtomic(p.qty)) - soldAtomic : 0n;
      // Full exit: anything left is dust or transfer fees, so the whole basis is closed with this sell.
      const soldShare = partial ? Math.min(1, Number(soldAtomic) / Number(BigInt(qty))) : 1;
      const basis = Number(p.cost_basis_usd) * soldShare;
      const gross = got - basis;
      await this.wallet.postLedger(
        [
          { account: "available", asset: "USDC", amount: got },
          { account: "positions", asset: "USDC", amount: -basis },
          { account: "realized_pnl", asset: "USDC", amount: -gross },
        ],
        "order",
        order.id as string,
        `venda ${sym}`,
      );
      const realized = gross - (feeUsd ?? 0);
      if (realized > 0) {
        const { data: reserveRow } = await this.db.from("app_config").select("value").eq("key", "pump_reserve_usd").maybeSingle();
        const reserveUsd = Math.max(0, Number(reserveRow?.value ?? 0) || 0) + realized * 0.30;
        await this.db.from("app_config").upsert({ key: "pump_reserve_usd", value: reserveUsd.toFixed(6), updated_at: new Date().toISOString() }, { onConflict: "key" });
      }
      const total = Number(p.realized_pnl_usd ?? 0) + realized;
      await this.db.from("pump_orders").update({ status: "finalized", actual_out: got, expected_out: got, fee_sol: -fill.solDelta, fee_usd: feeUsd, realized_pnl_usd: realized, finalized_at: new Date().toISOString() }).eq("id", order.id);
      if (partial && remaining > 0n) {
        const kept = 1 - soldShare;
        await this.db
          .from("pump_positions")
          .update({
            status: "open",
            qty: remaining.toString(),
            cost_basis_usd: Number(p.cost_basis_usd) - basis,
            realized_pnl_usd: total,
            fees_usd: Number(p.fees_usd ?? 0) + (feeUsd ?? 0),
            partials: Number(p.partials ?? 0) + 1,
            // the runner's trailing starts from what is left now
            peak_value_usd: Number(p.last_value_usd ?? 0) * kept,
            last_value_usd: Number(p.last_value_usd ?? 0) * kept,
          })
          .eq("id", id);
        await this.alert("success", "SELL_EXECUTED", "METADE VENDIDA", `${sym}: ${reason}. Esta venda: +US$ ${realized.toFixed(2)}; garantido até agora: +US$ ${total.toFixed(2)} (líquido de taxas).`, { mint, realized_usd: realized, signature: fill.signature });
        this.think(`${sym}: vendi metade com lucro garantido de +US$ ${total.toFixed(2)}. A outra metade segue até R$ 10 (sai se cair 10% do topo).`);
        this.log("info", "sala pump: metade vendida", { symbol: sym, realized, total });
        return;
      }
      await this.db
        .from("pump_positions")
        .update({ status: "closed", qty: remaining.toString(), cost_basis_usd: 0, realized_pnl_usd: total, fees_usd: Number(p.fees_usd ?? 0) + (feeUsd ?? 0), closed_at: new Date().toISOString(), exit_reason: reason, last_value_usd: 0 })
        .eq("id", id);
      this.openCount = Math.max(0, this.openCount - 1);
      const win = total >= 0;
      await this.alert(win ? "success" : "warning", win ? "PROFIT_REALIZED" : "LOSS_REALIZED", win ? "LUCRO REALIZADO" : "PERDA REALIZADA", `${sym}: ${reason}. Resultado: ${win ? "+" : "−"}US$ ${Math.abs(total).toFixed(2)} (líquido de taxas), confirmado on-chain.`, { mint, realized_usd: total, signature: fill.signature });
      this.think(`Saí de ${sym}: ${reason}. Resultado ${win ? "+" : "−"}US$ ${Math.abs(total).toFixed(2)}.`);
      this.log("info", "sala pump: posição encerrada", { symbol: sym, realized: total, reason });
      void this.reclaimRent(id, mint);
    } finally {
      this.busy.delete(id);
      this.executing--;
    }
  }

  /** Rug pull / drained curve: the remaining cost is booked as a loss and the position leaves the open list. */
  private async writeOff(p: Record<string, unknown>, reason: string) {
    const id = p.id as string;
    const basis = Number(p.cost_basis_usd ?? 0);
    const { data: order } = await this.db
      .from("pump_orders")
      .upsert({ user_id: await this.owner(), position_id: id, idempotency_key: `pump-writeoff-${id}`, side: "sell", mint: p.mint, amount_in: toAtomic(p.qty), expected_out: 0, actual_out: 0, fee_usd: 0, realized_pnl_usd: -basis, status: "finalized", reason, finalized_at: new Date().toISOString() }, { onConflict: "idempotency_key", ignoreDuplicates: true })
      .select("id")
      .maybeSingle();
    if (!order) return;
    if (basis > 0) await this.wallet.postLedger([{ account: "positions", asset: "USDC", amount: -basis }, { account: "realized_pnl", asset: "USDC", amount: basis }], "order", order.id as string, `baixa ${p.symbol ?? String(p.mint).slice(0, 6)}`);
    await this.db
      .from("pump_positions")
      .update({ status: "closed", closed_at: new Date().toISOString(), exit_reason: reason, exit_detail: { written_off: true, tokens_left: String(p.qty) }, realized_pnl_usd: Number(p.realized_pnl_usd ?? 0) - basis, cost_basis_usd: 0, last_value_usd: 0 })
      .eq("id", id);
    await this.alert("critical", "LOSS_REALIZED", "POSIÇÃO BAIXADA COMO PERDA", `${p.symbol ?? String(p.mint).slice(0, 6)}: ${reason}. US$ ${basis.toFixed(2)} lançados como prejuízo.`, { position_id: id });
  }

  private async reclaimRent(positionId: string, mint: string) {
    const { count } = await this.db.from("pump_positions").select("id", { count: "exact", head: true }).eq("mint", mint).in("status", ["open", "closing", "exit_stuck"]);
    if ((count ?? 0) > 0) return;
    const { sol, done } = await this.wallet.reclaimTokenAccounts(mint, async (atomic) => {
      try {
        return (await this.jupiter.sellValueUsd(mint, atomic.toString())).usd < DUST_USD;
      } catch {
        return false;
      }
    });
    const usd = sol > 0 && this.wallet.solUsd != null ? sol * this.wallet.solUsd : 0;
    const { data: p } = await this.db.from("pump_positions").select("realized_pnl_usd,fees_usd").eq("id", positionId).maybeSingle();
    if (!p) return;
    await this.db
      .from("pump_positions")
      .update({ rent_reclaimed_at: done ? new Date().toISOString() : null, realized_pnl_usd: Number(p.realized_pnl_usd ?? 0) + usd, fees_usd: Math.max(0, Number(p.fees_usd ?? 0) - usd) })
      .eq("id", positionId);
  }

  /** PUMP_CLOSE: manual exit of one or all positions, also with the robot off. */
  async close(positionId: string | null): Promise<{ ok: boolean; message: string }> {
    if (!this.wallet.ready) return { ok: false, message: "carteira da sala indisponível" };
    let q = this.db.from("pump_positions").select("*").in("status", ["open", "exit_stuck"]);
    if (positionId) q = q.eq("id", positionId);
    const { data } = await q;
    if (!data?.length) return { ok: false, message: "nenhuma posição aberta" };
    for (const p of data) {
      this.exitFailures.delete(p.id as string);
      await this.sell(p, "encerramento manual");
    }
    return { ok: true, message: `${data.length} posição(ões) enviadas para venda` };
  }

  /** Deposited SOL above the fee reserve becomes USDC capital (only while the robot is on). */
  async convertSol() {
    if (!this.enabled || !this.wallet.ready || this.wallet.reconciled !== true || this.executing > 0) return;
    const l = await this.wallet.ledger();
    const extra = (l["available:SOL"] ?? 0) - PUMP_RULES.reserveSol;
    if (extra < 0.02) return;
    const amount = Math.floor(extra * 1e6) / 1e6;
    const { data: order } = await this.db
      .from("pump_orders")
      .insert({ user_id: await this.owner(), idempotency_key: `pump-convert-${Date.now()}`, side: "convert", mint: SOL_MINT, amount_in: amount, status: "pending", reason: "conversão SOL → USDC (capital da sala)" })
      .select("id")
      .single();
    if (!order) return;
    this.executing++;
    let fill: SwapFill;
    try {
      fill = await this.exec.swap(SOL_MINT, USDC_MINT, String(Math.round(amount * 1e9)), async (sig, meta) => {
        await this.db.from("pump_orders").update({ status: "submitted", signature: sig, quote: meta }).eq("id", order.id);
      });
    } finally {
      this.executing--;
    }
    if (!fill.ok) {
      await this.settleFees(fill, order.id as string);
      await this.db.from("pump_orders").update({ status: "failed", error: fill.error }).eq("id", order.id);
      this.log("warn", "sala pump: conversão SOL → USDC falhou", { error: fill.error });
      return;
    }
    const got = Number(fill.outputReceived) / 1e6;
    await this.wallet.postLedger(
      [
        { account: "available", asset: "SOL", amount: fill.solDelta },
        { account: "conversion", asset: "SOL", amount: -fill.solDelta },
        { account: "conversion", asset: "USDC", amount: -got },
        { account: "available", asset: "USDC", amount: got },
      ],
      "conversion",
      order.id as string,
      "conversão SOL → USDC",
    );
    await this.db.from("pump_orders").update({ status: "finalized", actual_out: got, fee_sol: -fill.solDelta - amount, finalized_at: new Date().toISOString() }).eq("id", order.id);
    await this.alert("success", "CONVERSION_DONE", "SOL CONVERTIDO", `${amount} SOL → ${got.toFixed(2)} USDC para a sala operar (ficam ${PUMP_RULES.reserveSol} SOL para taxas).`, { signature: fill.signature });
  }

  /** After a restart: orders mid-flight are marked failed; reconciliation re-checks the chain before new entries. */
  async recoverInterrupted() {
    const { data } = await this.db.from("pump_orders").update({ status: "failed", error: "motor reiniciado durante a execução; conferido pela reconciliação" }).in("status", ["pending", "submitted"]).select("id");
    if (data?.length) await this.alert("critical", "EXECUTION_FAILED", "ORDENS INTERROMPIDAS", `${data.length} ordem(ns) da sala estavam em execução quando o motor reiniciou. A carteira da sala será conferida antes de novas entradas.`, {});
    await this.db.from("pump_positions").update({ status: "open" }).eq("status", "closing");
  }

  /** Keeps the analysis feed small: 3 days of history, deleted in small batches so the cleanup
   * itself never becomes the heavy query that overloads the database. */
  async pruneHistory() {
    const cutoff = new Date(Date.now() - 3 * 86_400_000).toISOString();
    for (let batch = 0; batch < 10; batch++) {
      const { data, error } = await this.db.from("pump_candidates").select("id").lt("created_at", cutoff).limit(1000);
      if (error) throw new Error(`pump.prune: ${error.message}`);
      if (!data?.length) return;
      const { error: delError } = await this.db.from("pump_candidates").delete().in("id", data.map((r) => r.id));
      if (delError) throw new Error(`pump.prune: ${delError.message}`);
      if (data.length < 1000) return;
    }
  }
}


function toAtomic(v: unknown): string {
  if (typeof v === "string") return v.split(".")[0] || "0";
  const n = Number(v);
  return Number.isFinite(n) ? BigInt(Math.floor(n)).toString() : "0";
}

/** Fraction → percent with one decimal (0.153 → 15.3). */
const pct1 = (v: number | null) => (v == null ? null : Math.round(v * 1000) / 10);
/** Fraction → signed percent text (0.153 → "+15.3%"). */
const fmtPct = (v: number | null) => (v == null ? "?" : `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}%`);

function startOfDayBrt() {
  const brt = new Date(Date.now() - 3 * 3_600_000);
  return new Date(Date.UTC(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate()) + 3 * 3_600_000);
}

function brtDay() {
  return new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
}

// Strong-uptrend-only entry + rug emergency guard (owner order 2026-12-19).
// Entry: buyers must be at least 2x sellers in 5m and 5m volume at least $10k,
// on top of the tightened core rules (pool >= $150k, age >= 60m, pool/price
// +50%/+35% or +35%/+25% in 30m, no parabolic run over +80% in 30m).
Object.assign(PUMP_RULES as unknown as Record<string, unknown>, { nearHigh: 0.97 });
const rugBaseline = new Map<string, { liq: number; price: number; vol: number }>();
const rugSelling = new Set<string>();
const origConsider = (PumpRoom.prototype as any).consider;
(PumpRoom.prototype as any).consider = async function (room: any, x: any, v: any) {
  if (!x || x.bu < 2 * x.se) return "buyer dominance below 2x in 5m";
  if ((x.vol_m5 ?? 0) < 10000) return "volume m5 below $10k";
  return origConsider.call(this, room, x, v);
};
const origManage = PumpRoom.prototype.manage;
PumpRoom.prototype.manage = async function (this: any) {
  try { await rugGuardCheck(this); } catch { /* never block normal exits */ }
  return origManage.call(this);
};
async function rugGuardCheck(self: any) {
  if (!self.wallet?.ready) return;
  const { data } = await self.db.from("pump_positions").select("*").eq("status", "open");
  for (const p of data ?? []) {
    if (!p.mint || rugSelling.has(p.id)) continue;
    let pair: any = null;
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${p.mint}`);
      const j: any = await r.json();
      pair = (j.pairs ?? []).filter((q: any) => q.chainId === "solana")
        .sort((a: any, b: any) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
    } catch { pair = null; }
    if (!pair) continue;
    const liq = pair.liquidity?.usd ?? 0;
    const price = Number(pair.priceUsd ?? 0);
    const vol = pair.volume?.m5 ?? 0;
    const buys = pair.txns?.m5?.buys ?? 0;
    const sells = pair.txns?.m5?.sells ?? 0;
    const base = rugBaseline.get(p.id);
    let reason = "";
    if (liq > 0 && liq < 100000) reason = `rug guard: liquidity below $100k ($${Math.round(liq)})`;
    else if (base && base.liq > 0 && liq < base.liq * 0.7) reason = `rug guard: liquidity dropped over 30% ($${Math.round(base.liq)} -> $${Math.round(liq)})`;
    else if (base && base.price > 0 && price > 0 && price < base.price * 0.75) reason = "rug guard: price dropped over 25% between checks";
    else if (sells >= 30 && sells >= 3 * Math.max(buys, 1)) reason = `rug guard: sell pressure ${sells} sells vs ${buys} buys in 5m`;
    else if (base && base.vol > 10000 && vol < base.vol * 0.3 && sells > 2 * buys) reason = "rug guard: volume collapsed over 70% with sellers dominant";
    if (!reason) {
      try {
        const rr = await fetch(`https://api.rugcheck.xyz/v1/tokens/${p.mint}/report`);
        const rep: any = await rr.json();
        const lpUnlocked = rep.markets?.[0]?.lp?.lpUnlockedPct ?? rep.lpUnlockedPct;
        const topRaw = rep.topHolders?.[0]?.pct;
        const topPct = typeof topRaw === "number" ? (topRaw <= 1 ? topRaw * 100 : topRaw) : undefined;
        if (rep.mintAuthority) reason = "rug guard: mint authority still active";
        else if (rep.freezeAuthority) reason = "rug guard: freeze authority still active";
        else if (typeof lpUnlocked === "number" && lpUnlocked > 10) reason = `rug guard: LP unlocked ${lpUnlocked.toFixed(1)}%`;
        else if (topPct !== undefined && topPct > 25) reason = `rug guard: top holder ${topPct.toFixed(1)}%`;
      } catch { /* RugCheck unavailable: DexScreener triggers still apply */ }
    }
    rugBaseline.set(p.id, {
      liq: Math.max(liq, base?.liq ?? 0),
      price: price || base?.price || 0,
      vol: Math.max(vol, base?.vol ?? 0),
    });
    if (reason) {
      rugSelling.add(p.id);
      try { await self.sell(p, reason); }
      finally { rugSelling.delete(p.id); rugBaseline.delete(p.id); }
    }
  }
}

// Daily-loss counter reset (owner order 2026-12-19, after new deposit).
// app_config.pump_daily_reset_at marks the new baseline: only realized PnL
// from positions closed at/after that moment counts toward the daily loss
// gate, so pre-deposit losses no longer block entries. Protection stays on:
// the gate cap is pinned to US$0.50 of current equity from the reset on.
const origPortfolio = (PumpRoom.prototype as any).portfolio;
(PumpRoom.prototype as any).portfolio = async function (...args: any[]) {
  const pf = await origPortfolio.apply(this, args);
  try {
    const { data: cfg } = await this.db.from("app_config").select("value").eq("key", "pump_daily_reset_at").maybeSingle();
    const resetAt = cfg?.value ? String(cfg.value).replace(/^"|"$/g, "") : "";
    if (resetAt) {
      const { data: rows } = await this.db.from("pump_positions").select("realized_pnl_usd").gte("closed_at", resetAt);
      pf.realizedToday = (rows ?? []).reduce((s: number, r: any) => s + (Number(r.realized_pnl_usd) || 0), 0);
    }
    if (pf.equityUsd > 0) {
      Object.assign(PUMP_RULES as unknown as Record<string, unknown>, { dailyLossPct: 0.5 / pf.equityUsd });
    }
  } catch { /* keep original portfolio values on failure */ }
  return pf;
};
// Portfolio equity field is pf.equity: pin the daily-loss cap to US$0.50.
const origPortfolioCap = (PumpRoom.prototype as any).portfolio;
(PumpRoom.prototype as any).portfolio = async function (...args: any[]) {
  const pf = await origPortfolioCap.apply(this, args);
  const eq = Number(pf?.equity ?? pf?.equityUsd ?? 0);
  if (eq > 0) Object.assign(PUMP_RULES as unknown as Record<string, unknown>, { dailyLossPct: 0.5 / eq });
  return pf;
};
