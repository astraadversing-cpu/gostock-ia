// Sala Pump — AI robot for fresh pump.fun memecoins, with its OWN wallet, ledger and positions.
// Launches arrive live from PumpPortal; DexScreener gives the numbers; RugCheck flags scams; the room's own
// AI analyst may veto; Jupiter quotes and executes. The main Hunter wallet and books are never touched.
// The robot starts OFF and only buys while the owner keeps it switched on in the app.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  PUMP_RULES,
  bestSnapshots,
  chunk,
  effectiveRisk,
  evaluatePumpExit,
  isPumpMint,
  isSolanaAddress,
  pumpFeatures,
  pumpScore,
  pumpSize,
  pumpProfitTargetUsd,
  pumpVetoes,
  riskFromRugcheck,
  type PumpInfo,
  type Snapshot,
} from "@gostock/core";
import type { Analyst } from "./ai.ts";
import { Source } from "./http.ts";
import { USDC_MINT, type Jupiter } from "./jupiter.ts";
import { SOL_MINT, type Executor, type SwapFill } from "./executor.ts";
import type { WalletService } from "./wallet.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

const FEED_URL = "wss://pumpportal.fun/api/data";
const DEX = "https://api.dexscreener.com";
const RUG = "https://api.rugcheck.xyz";
/** Launches kept in memory; the oldest beyond this are dropped. */
const MAX_WATCH = 4_000;
/** Mints refreshed on DexScreener per cycle (30 per call). */
const PER_CYCLE = 120;
/** A coin that showed no trading this long after launch is forgotten. */
const DEAD_AFTER_MIN = 15;
const MAX_FINALISTS = 2;
const EMERGENCY_QUOTE_MISSES = 3;
const MAX_EXIT_FAILURES = 5;
const DUST_USD = 0.05;

interface Watched {
  mint: string;
  symbol: string | null;
  name: string | null;
  createdAt: number | null;
  migratedAt: number | null;
  seenAt: number;
  lastChecked: number;
  /** Showed real trading on the last check: re-checked every cycle. */
  hot: boolean;
}

export class PumpRoom {
  private readonly watch = new Map<string, Watched>();
  private ws: WebSocket | null = null;
  private feed: PumpInfo["feed"] = "off";
  private launchesSeen = 0;
  private analyzed = 0;
  private enteredToday = 0;
  private enteredDay = "";
  private openCount = 0;
  private executing = 0;
  private lastCycleAt: string | null = null;
  private blocked: string | null = null;
  private enabled = false;
  private thought: PumpInfo["thought"] = null;
  /** USD-BRL quote set by the engine (for the R$ profit target). */
  usdBrl: number | null = null;
  private ownerId: string | null = null;
  private busy = new Set<string>();
  private quoteMisses = new Map<string, number>();
  private exitFailures = new Map<string, number>();
  private readonly sources = {
    dex: new Source("pump_dexscreener", 1_100, 8_000),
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
    return [this.sources.dex, this.sources.rug];
  }

  info(): PumpInfo {
    const w = this.wallet.info();
    return {
      enabled: this.enabled,
      wallet: { status: w.status, address: w.address, sol: w.sol, usdc: w.usdc, checked_at: w.checked_at, reconciled: w.reconciled, reconcile_note: w.reconcile_note },
      feed: this.feed,
      feed_source: "PumpPortal (lançamentos pump.fun ao vivo) · DexScreener",
      watching: this.watch.size,
      launches_seen: this.launchesSeen,
      analyzed: this.analyzed,
      entered_today: this.enteredToday,
      open: this.openCount,
      executing: this.executing,
      last_cycle_at: this.lastCycleAt,
      blocked: this.blocked,
      ai: this.ai.enabled ? this.ai.model : this.ai.disabledReason,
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
    this.thought = { at: new Date().toISOString(), text: text.slice(0, 280) };
  }

  // ------------------------------------------------------------------ live launch feed
  startFeed() {
    if (this.ws) return;
    this.feed = "connecting";
    let ws: WebSocket;
    try {
      // The free launch/migration streams need no key; PUMPPORTAL_API_KEY is optional.
      ws = new WebSocket(process.env.PUMPPORTAL_API_KEY ? `${FEED_URL}?api-key=${encodeURIComponent(process.env.PUMPPORTAL_API_KEY)}` : FEED_URL);
    } catch (e) {
      this.feed = "off";
      this.log("warn", "sala pump: feed indisponível", { error: (e as Error).message });
      setTimeout(() => this.startFeed(), 30_000);
      return;
    }
    this.ws = ws;
    let retried = false;
    const retry = () => {
      if (retried) return;
      retried = true;
      this.ws = null;
      this.feed = "off";
      setTimeout(() => this.startFeed(), 15_000);
    };
    ws.addEventListener("open", () => {
      this.feed = "open";
      ws.send(JSON.stringify({ method: "subscribeNewToken" }));
      ws.send(JSON.stringify({ method: "subscribeMigration" }));
      this.log("info", "sala pump: feed de lançamentos conectado");
    });
    ws.addEventListener("message", (ev) => {
      try {
        this.onFeed(JSON.parse(String(ev.data)) as Record<string, unknown>);
      } catch {
        /* non-JSON keepalive or notice */
      }
    });
    ws.addEventListener("close", retry);
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      retry();
    });
  }

  private onFeed(m: Record<string, unknown>) {
    const mint = m.mint;
    if (!isSolanaAddress(mint)) return;
    const now = Date.now();
    const cur = this.watch.get(mint);
    if (m.txType === "create") {
      this.launchesSeen++;
      if (cur) return;
      this.add({ mint, symbol: str(m.symbol), name: str(m.name), createdAt: now, migratedAt: null, seenAt: now, lastChecked: 0, hot: false });
    } else if (m.txType === "migrate" || "pool" in m) {
      // Graduated to a real pool: worth an immediate look.
      if (cur) {
        cur.migratedAt = now;
        cur.hot = true;
      } else this.add({ mint, symbol: null, name: null, createdAt: null, migratedAt: now, seenAt: now, lastChecked: 0, hot: true });
    }
  }

  private add(w: Watched) {
    this.watch.set(w.mint, w);
    if (this.watch.size > MAX_WATCH) {
      const oldest = [...this.watch.values()].filter((x) => !x.hot).sort((a, b) => a.seenAt - b.seenAt).slice(0, this.watch.size - MAX_WATCH);
      for (const o of oldest) this.watch.delete(o.mint);
    }
  }

  /** Backup discovery when the feed is down: fresh pump.fun profiles and boosts listed on DexScreener. */
  async discoverFallback() {
    if (this.feed === "open") return;
    const now = Date.now();
    for (const path of ["token-profiles/latest/v1", "token-boosts/latest/v1"]) {
      try {
        const list = (await this.sources.dex.getJson(`${DEX}/${path}`, 1)) as { chainId?: string; tokenAddress?: string }[];
        for (const t of Array.isArray(list) ? list : []) {
          if (t.chainId !== "solana" || !isSolanaAddress(t.tokenAddress) || !isPumpMint(t.tokenAddress)) continue;
          if (!this.watch.has(t.tokenAddress)) this.add({ mint: t.tokenAddress, symbol: null, name: null, createdAt: null, migratedAt: null, seenAt: now, lastChecked: 0, hot: true });
        }
      } catch {
        /* recorded in source stats */
      }
    }
  }

  // ------------------------------------------------------------------ hunt
  async hunt() {
    const now = Date.now();
    this.rollDay();
    const { data: ps } = await this.db.from("pump_settings").select("enabled").limit(1).maybeSingle();
    this.enabled = Boolean(ps?.enabled);
    this.prune(now);
    if (!this.enabled) {
      this.blocked = null;
      this.think(`Robô desligado. Acompanhando ${this.watch.size} lançamentos da pump.fun sem operar.`);
      return;
    }

    // Pick what to refresh: hot coins first, then the ones checked longest ago (newest launches first on ties).
    const all = [...this.watch.values()];
    const hot = all.filter((w) => w.hot).sort((a, b) => (b.migratedAt ?? b.seenAt) - (a.migratedAt ?? a.seenAt));
    const rest = all.filter((w) => !w.hot && (w.createdAt == null || now - w.createdAt >= 2 * 60_000)).sort((a, b) => a.lastChecked - b.lastChecked || b.seenAt - a.seenAt);
    const pick = [...hot, ...rest].slice(0, PER_CYCLE);
    if (!pick.length) {
      this.think(this.feed === "open" ? "Esperando os primeiros lançamentos ficarem com alguns minutos de vida." : "Feed de lançamentos reconectando…");
      return;
    }
    const snaps = new Map<string, Snapshot>();
    for (const group of chunk(pick.map((w) => w.mint), 30)) {
      try {
        for (const [m, s] of bestSnapshots(await this.sources.dex.getJson(`${DEX}/tokens/v1/solana/${group.join(",")}`, 1))) snaps.set(m, s);
      } catch {
        /* recorded in source stats */
      }
    }

    type Scored = { w: Watched; s: Snapshot; f: ReturnType<typeof pumpFeatures>; score: number; components: Record<string, number> };
    const ok: Scored[] = [];
    let best: { sym: string; score: number; why: string } | null = null;
    for (const w of pick) {
      w.lastChecked = now;
      const s = snaps.get(w.mint);
      if (!s) {
        w.hot = false;
        if (now - (w.createdAt ?? w.seenAt) > DEAD_AFTER_MIN * 60_000) this.watch.delete(w.mint);
        continue;
      }
      w.symbol = w.symbol ?? s.symbol;
      w.name = w.name ?? s.name;
      const f = pumpFeatures(s, w.createdAt, now);
      w.hot = (s.volumeM5 ?? 0) >= 1_000 || w.migratedAt != null && now - w.migratedAt < 30 * 60_000;
      if (!w.hot && (s.volumeH1 ?? 0) < 1_000 && (f.ageMin ?? 0) > DEAD_AFTER_MIN) {
        this.watch.delete(w.mint);
        continue;
      }
      this.analyzed++;
      const vetoes = pumpVetoes(f);
      const sc = pumpScore(f);
      if (!vetoes.length && sc.score >= PUMP_RULES.minScore) ok.push({ w, s, f, score: sc.score, components: sc.components });
      else if (!vetoes.length && (!best || sc.score > best.score)) best = { sym: label(w), score: sc.score, why: `nota ${sc.score} abaixo de ${PUMP_RULES.minScore}` };
    }
    this.lastCycleAt = new Date().toISOString();

    const block = await this.entryBlock();
    this.blocked = block;
    if (block) {
      this.think(`Entradas em espera: ${block}. ${ok.length} moeda(s) passaram nos filtros neste ciclo.`);
      return;
    }
    if (!ok.length) {
      this.think(`Analisei ${snaps.size} lançamentos agora; nenhum com força suficiente.${best ? ` Mais perto: ${best.sym} (${best.why}).` : ""}`);
      return;
    }

    ok.sort((a, b) => b.score - a.score);
    for (const c of ok.slice(0, MAX_FINALISTS)) {
      if (await this.entryBlock()) break;
      await this.consider(c.w, c.s, c.f, c.score, c.components);
    }
  }

  private rollDay() {
    const day = brtDay();
    if (day !== this.enteredDay) {
      this.enteredDay = day;
      this.enteredToday = 0;
    }
  }

  private prune(now: number) {
    for (const [mint, w] of this.watch) {
      const age = now - (w.createdAt ?? w.seenAt);
      if (age > PUMP_RULES.maxAgeMin * 60_000) this.watch.delete(mint);
    }
  }

  /** Null when a new entry may happen; otherwise why not, in plain words. */
  private async entryBlock(): Promise<string | null> {
    const { data: s } = await this.db.from("settings").select("real_trading_unlocked").limit(1).maybeSingle();
    if (!s?.real_trading_unlocked) return "dinheiro real bloqueado na Carteira";
    if (!this.wallet.ready) return "carteira da sala indisponível (chave mestra)";
    if (this.wallet.reconciled !== true) return "conferindo a carteira da sala com a blockchain";
    const l = await this.wallet.ledger();
    if ((l["available:SOL"] ?? 0) < PUMP_RULES.minSolForFees) return `deposite um pouco de SOL para as taxas (mínimo ${PUMP_RULES.minSolForFees} SOL)`;
    const p = await this.portfolio(l);
    if (p.open >= PUMP_RULES.maxOpen) return `${p.open} posições abertas (máximo ${PUMP_RULES.maxOpen})`;
    if (p.free < PUMP_RULES.minTradeUsd) return (l["available:SOL"] ?? 0) > PUMP_RULES.reserveSol + 0.02 ? "convertendo o SOL depositado em USDC" : "saldo livre abaixo de US$ 2 — deposite na carteira da sala";
    const startOfDay = p.equity - p.realizedToday;
    if (p.realizedToday < 0 && -p.realizedToday >= PUMP_RULES.dailyLossPct * startOfDay) return `perda do dia passou de ${Math.round(PUMP_RULES.dailyLossPct * 100)}% (volta amanhã)`;
    return null;
  }

  private async portfolio(l?: Record<string, number>) {
    const led = l ?? (await this.wallet.ledger());
    const [{ data: open }, { data: today }] = await Promise.all([
      this.db.from("pump_positions").select("mint,cost_basis_usd,last_value_usd").in("status", ["open", "closing", "exit_stuck"]),
      this.db.from("pump_orders").select("realized_pnl_usd").eq("side", "sell").eq("status", "finalized").gte("created_at", startOfDayBrt().toISOString()),
    ]);
    const free = led["available:USDC"] ?? 0;
    const openValue = (open ?? []).reduce((a, r) => a + Number(r.last_value_usd ?? r.cost_basis_usd ?? 0), 0);
    this.openCount = open?.length ?? 0;
    return {
      free,
      equity: free + openValue,
      open: open?.length ?? 0,
      openMints: new Set((open ?? []).map((r) => r.mint as string)),
      realizedToday: (today ?? []).reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0),
    };
  }

  private async consider(w: Watched, s: Snapshot, f: ReturnType<typeof pumpFeatures>, score: number, components: Record<string, number>) {
    const sym = label(w);
    const reasons: string[] = [];
    let decision: "entered" | "rejected" | "vetoed" = "vetoed";
    let size = 0;
    let rt: Awaited<ReturnType<Jupiter["roundTrip"]>> | null = null;
    let aiView: Awaited<ReturnType<Analyst["assess"]>> = null;
    let risk: ReturnType<typeof riskFromRugcheck> | null = null;

    const p = await this.portfolio();
    const since = new Date(Date.now() - PUMP_RULES.cooldownMin * 60_000).toISOString();
    const { count: recent } = await this.db.from("pump_positions").select("id", { count: "exact", head: true }).eq("mint", w.mint).gte("opened_at", since);
    if (p.openMints.has(w.mint)) return;
    if ((recent ?? 0) > 0) reasons.push("já operada nas últimas 2 h (quarentena)");

    if (!reasons.length) {
      try {
        risk = riskFromRugcheck(await this.sources.rug.getJson(`${RUG}/v1/tokens/${w.mint}/report/summary`, 1));
      } catch {
        risk = null;
      }
      const eff = risk ? effectiveRisk(risk.level === "unknown" ? null : risk.level, risk.flags) : null;
      if (!risk || risk.level === "unknown") reasons.push("RugCheck sem resposta (sem análise de golpe, sem entrada)");
      else if (eff?.level === "danger") reasons.push(`RugCheck: risco crítico (${risk.flags.filter((x) => x.level === "danger").map((x) => x.name).slice(0, 2).join(", ")})`);
    }
    if (!reasons.length) {
      size = pumpSize(p.free, p.equity);
      if (!size) reasons.push("tamanho abaixo de US$ 2");
    }
    if (!reasons.length) {
      try {
        rt = await this.jupiter.roundTrip(w.mint, size, true);
        if (rt.cost > PUMP_RULES.maxRoundTrip) reasons.push(`custo de ida e volta ${(rt.cost * 100).toFixed(1)}% (máx. ${PUMP_RULES.maxRoundTrip * 100}%)`);
      } catch (e) {
        reasons.push(`Jupiter: ${(e as Error).message.slice(0, 100)}`);
      }
    }
    if (!reasons.length && rt) {
      aiView = await this.ai.assess({
        contexto: `Sala Pump: memecoin recém-lançada na pump.fun. Altíssimo risco; a maioria morre em minutos. Saída: stop -22%, vende tudo ao lucrar US$ ${pumpProfitTargetUsd(this.usdBrl).toFixed(2)} (R$ 15) líquidos ou +60%, stop móvel e tempo máximo.`,
        token: w.symbol ?? s.symbol,
        nome: w.name ?? s.name,
        idade_min: round1(f.ageMin),
        graduada_para_pool: f.graduated,
        dex: f.dexId,
        valor_mercado_usd: f.mcapUsd,
        liquidez_usd: f.liquidityUsd,
        volume_5m_usd: f.volumeM5,
        negociacoes_5m: f.trades5m,
        proporcao_compras_5m: f.buyRatio != null ? round2(f.buyRatio) : null,
        variacao_5m_pct: f.m5,
        variacao_1h_pct: f.h1,
        rugcheck: risk?.level,
        alertas_rugcheck: risk?.flags.slice(0, 5).map((x) => `${x.name} (${x.level})`),
        custo_ida_volta: round3(rt.cost),
        nota: score,
      });
      if (aiView && aiView.verdict === "contra" && aiView.confidence >= PUMP_RULES.aiVetoConfidence) {
        decision = "rejected";
        reasons.push(`IA contra (${Math.round(aiView.confidence * 100)}%): ${aiView.thesis.slice(0, 160)}`);
      } else decision = "entered";
    }

    const { data: cand } = await this.db
      .from("pump_candidates")
      .insert({
        user_id: await this.owner(),
        mint: w.mint,
        symbol: w.symbol ?? s.symbol,
        name: w.name ?? s.name,
        score,
        decision,
        reasons: decision === "entered" ? [`nota ${score}`] : reasons,
        features: { ...f, components, rugcheck: risk?.level ?? null, round_trip_cost: rt?.cost ?? null },
        ai: aiView,
        size_usd: decision === "entered" ? size : null,
      })
      .select("id")
      .single();

    if (decision !== "entered" || !rt) {
      this.think(`${sym}: nota ${score}, mas ${decision === "rejected" ? "a IA vetou" : "fiquei de fora"} — ${reasons[0] ?? "sem cotação"}.`);
      return;
    }
    const why = `nota ${score}; ${f.graduated ? "já no pool" : "na curva da pump.fun"}, ${round1(f.ageMin)} min de vida; 5m ${fmtPct(f.m5)}; compras ${f.buyRatio != null ? Math.round(f.buyRatio * 100) : "?"}%; valor de mercado US$ ${Math.round((f.mcapUsd ?? 0) / 1000)} mil; custo ida e volta ${(rt.cost * 100).toFixed(1)}%`;
    this.think(`Entrando em ${sym} com US$ ${size.toFixed(2)}: ${aiView ? aiView.thesis.slice(0, 160) : why}`);
    await this.buy({ mint: w.mint, symbol: w.symbol ?? s.symbol, name: w.name ?? s.name, size, score, reason: why, aiThesis: aiView?.thesis ?? null, candidateId: (cand?.id as string) ?? null, quotedSellUsd: rt.sellUsd, mcap: f.mcapUsd, liquidity: f.liquidityUsd, graduated: f.graduated });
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

  private async buy(plan: { mint: string; symbol: string | null; name: string | null; size: number; score: number; reason: string; aiThesis: string | null; candidateId: string | null; quotedSellUsd: number; mcap: number | null; liquidity: number | null; graduated: boolean }) {
    const owner = await this.owner();
    const l = await this.wallet.ledger();
    if ((l["available:USDC"] ?? 0) < plan.size) return;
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
    this.enteredToday++;
    this.openCount++;
    await this.alert("success", "BUY_EXECUTED", "COMPRA EXECUTADA", `${sym}: US$ ${spent.toFixed(2)} da carteira da sala, confirmada on-chain. ${plan.reason}.`, { mint: plan.mint, size_usd: spent, signature: fill.signature });
    this.log("info", "sala pump: compra executada", { symbol: sym, spent, signature: fill.signature });
  }

  /** Every 15 s, also with the robot off: protection of open positions never stops. */
  async manage() {
    const { data: positions } = await this.db.from("pump_positions").select("*").eq("status", "open");
    this.openCount = positions?.length ?? 0;
    if (!positions?.length || !this.wallet.ready) return;
    const snaps = new Map<string, Snapshot>();
    try {
      for (const [m, s] of bestSnapshots(await this.sources.dex.getJson(`${DEX}/tokens/v1/solana/${positions.map((p) => p.mint).join(",")}`, 1))) snaps.set(m, s);
    } catch {
      /* exits still work from Jupiter quotes alone */
    }
    const now = Date.now();
    for (const p of positions) {
      const id = p.id as string;
      if (this.busy.has(id)) continue;
      const sym = (p.symbol as string) ?? String(p.mint).slice(0, 6);
      let value: number;
      try {
        value = (await this.jupiter.sellValueUsd(p.mint as string, toAtomic(p.qty), true)).usd;
        this.quoteMisses.delete(id);
      } catch (e) {
        const misses = (this.quoteMisses.get(id) ?? 0) + 1;
        this.quoteMisses.set(id, misses);
        if (misses >= 2 && Number(p.last_value_usd ?? 1) !== 0) await this.db.from("pump_positions").update({ last_value_usd: 0 }).eq("id", id);
        if (misses === EMERGENCY_QUOTE_MISSES) await this.alert("warning", "EMERGENCY_EXIT", "SAÍDA DE EMERGÊNCIA", `${sym}: sem cotação de venda (${(e as Error).message.slice(0, 80)}). Tentando vender tudo.`, { position_id: id });
        if (misses >= EMERGENCY_QUOTE_MISSES) await this.sell(p, `saída de emergência: sem cotação há ${misses} ciclos`);
        continue;
      }
      const s = snaps.get(p.mint as string);
      const sellsDominant = s && (s.sellsM5 ?? 0) > (s.buysM5 ?? 0) ? Number(p.sells_dominant_count) + 1 : 0;
      const peak = Math.max(Number(p.peak_value_usd ?? 0), value);
      await this.db.from("pump_positions").update({ last_value_usd: value, peak_value_usd: peak, sells_dominant_count: sellsDominant, last_check_at: new Date().toISOString() }).eq("id", id);
      const d = evaluatePumpExit(
        { costBasisUsd: Number(p.cost_basis_usd), realizedUsd: Number(p.realized_pnl_usd ?? 0), peakValueUsd: peak, openedAt: p.opened_at as string, sellsDominantCount: sellsDominant },
        value,
        now,
        pumpProfitTargetUsd(this.usdBrl),
      );
      if (d.action === "exit") await this.sell({ ...p, last_value_usd: value }, d.reason);
    }
  }

  private async sell(p: Record<string, unknown>, reason: string) {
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
      const { data: order } = await this.db
        .from("pump_orders")
        .insert({ user_id: owner, position_id: id, idempotency_key: `pump-sell-${id}-${Date.now()}`, side: "sell", mint, amount_in: qty, status: "pending", reason })
        .select("id")
        .single();
      if (!order) return;
      await this.db.from("pump_positions").update({ status: "closing" }).eq("id", id);
      const fill = await this.exec.swap(mint, USDC_MINT, qty, async (sig, meta) => {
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
      const soldAtomic = fill.inputSpent > 0n ? fill.inputSpent : BigInt(qty);
      const remaining = BigInt(toAtomic(p.qty)) - soldAtomic > 0n ? BigInt(toAtomic(p.qty)) - soldAtomic : 0n;
      // Anything left is dust or transfer fees: the whole basis is closed with this sell.
      const basis = Number(p.cost_basis_usd);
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
      const total = Number(p.realized_pnl_usd ?? 0) + realized;
      await this.db.from("pump_orders").update({ status: "finalized", actual_out: got, expected_out: got, fee_sol: -fill.solDelta, fee_usd: feeUsd, realized_pnl_usd: realized, finalized_at: new Date().toISOString() }).eq("id", order.id);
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

  /** Keeps the analysis feed small: 3 days of history. */
  async pruneHistory() {
    await this.db.from("pump_candidates").delete().lt("created_at", new Date(Date.now() - 3 * 86_400_000).toISOString());
  }
}

function str(v: unknown) {
  return typeof v === "string" && v.length ? v.slice(0, 40) : null;
}

function label(w: { symbol: string | null; mint: string }) {
  return w.symbol ?? `${w.mint.slice(0, 4)}…`;
}

function toAtomic(v: unknown): string {
  if (typeof v === "string") return v.split(".")[0] || "0";
  const n = Number(v);
  return Number.isFinite(n) ? BigInt(Math.floor(n)).toString() : "0";
}

const round1 = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);
const round2 = (v: number) => Math.round(v * 100) / 100;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const fmtPct = (v: number | null) => (v == null ? "?" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);

function startOfDayBrt() {
  const brt = new Date(Date.now() - 3 * 3_600_000);
  return new Date(Date.UTC(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate()) + 3 * 3_600_000);
}

function brtDay() {
  return new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
}
