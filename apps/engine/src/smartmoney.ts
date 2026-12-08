// Smart Money agent.
// A) Discovery: early buyers of tokens that later pumped become candidate wallets.
// B) Profiling: each candidate's recent trades → win rate, realized SOL, holding time; the AI flags traps.
// C) Watch: wallets that pass are followed in real time over the provider's WebSocket.
// Everything here is INFORMATION: it pulls tokens into the radar, feeds the AI and the filter lab.
// It never opens a position by itself.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Analyst } from "./ai.ts";
import type { MarketCollector } from "./market.ts";
import type { SolanaRpc } from "./solana.ts";
import { classifyWallet, mostlyNonMeme, profileTrades, selectLeaders, soldFraction, tradeFromTx, type Trade } from "./smart-core.ts";
import { Source } from "./http.ts";
import { sleep } from "./solana.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

const MAX_WATCHED = 25;
/** Copy trading: how many top traders are copied, and how often the leaderboard is refreshed. */
const MAX_COPIED = 10;
const LEADERS_REFRESH_MS = 20 * 3_600_000;
/** Version of the leader selection rule; changing it refreshes the copied list on the next check. */
const LEADERS_RULE = "memecoin-v2";
const TRACKER = "https://data.solanatracker.io";
const MIN_EARLY_BUY_SOL = 0.05;
/** Daily ceiling of parsed transactions for discovery + profiling (protects the free Helius quota). */
const DAILY_PARSE_BUDGET = 2_500;

export interface SmartStats {
  enabled: boolean;
  ws: "off" | "connecting" | "open";
  watching: number;
  candidates: number;
  buysToday: number;
  lastScan: string | null;
  parsesToday: number;
  copying: number;
  copyBuys: number;
  copySells: number;
  leadersAt: string | null;
  leadersError: string | null;
}

export interface CopyEvent {
  wallet: string;
  name: string | null;
  mint: string;
  symbol: string | null;
  signature: string;
  detectedMs: number;
}

export class SmartMoney {
  stats: SmartStats = { enabled: false, ws: "off", watching: 0, candidates: 0, buysToday: 0, lastScan: null, parsesToday: 0, copying: 0, copyBuys: 0, copySells: 0, leadersAt: null, leadersError: null };
  /** Copy trading hooks (set by the engine): a copied trader bought / sold `fraction` of a token. */
  onCopyBuy: ((e: CopyEvent) => Promise<void>) | null = null;
  onCopySell: ((e: CopyEvent & { fraction: number }) => Promise<void>) | null = null;
  private copied = new Map<string, string | null>(); // wallet → display name
  private tracker: Source | null;
  /** Called for every buy by a watched wallet (lab tracking). */
  onBuy: ((mint: string, symbol: string | null, wallets: number) => Promise<void>) | null = null;
  solUsd: number | null = null;

  private ws: WebSocket | null = null;
  private subs = new Map<number, string>(); // subscription id → wallet
  private pending = new Map<number, string>(); // request id → wallet
  private watched = new Set<string>();
  private reqId = 1;
  private budgetDay = "";
  private seen = new Set<string>();

  private readonly db: SupabaseClient;
  private readonly rpc: SolanaRpc;
  private readonly market: MarketCollector;
  private readonly ai: Analyst;
  private readonly log: Log;

  constructor(db: SupabaseClient, rpc: SolanaRpc, market: MarketCollector, ai: Analyst, log: Log) {
    this.db = db;
    this.rpc = rpc;
    this.market = market;
    this.ai = ai;
    this.log = log;
    this.stats.enabled = rpc.isDedicated && process.env.SMART_MONEY_ENABLED !== "false";
    const key = process.env.SOLANA_TRACKER_API_KEY?.trim();
    this.tracker = this.stats.enabled && key ? new Source("solanatracker", 400, 20_000, { "x-api-key": key }) : null;
    if (this.stats.enabled && !key) this.stats.leadersError = "SOLANA_TRACKER_API_KEY ausente";
  }

  get trackerSource() {
    return this.tracker;
  }

  // ------------------------------------------------------------------ copy trading: who to copy
  /**
   * Owner request (dez/2026): copy the traders with the most profit (longest window available: 90 days)
   * that are also profitable in the last 30 days. Refreshed about once a day (free plan: 2,500 requests/month).
   */
  async importLeaders(force = false) {
    if (!this.tracker) {
      // Fallback to the key saved in app_secrets (service role only), so it can be set without touching Railway.
      const { data } = await this.db.from("app_secrets").select("value").eq("key", "solana_tracker_api_key").maybeSingle();
      const key = (data?.value as string | undefined)?.trim();
      if (!key) return;
      this.tracker = new Source("solanatracker", 400, 20_000, { "x-api-key": key });
      this.stats.leadersError = null;
    }
    const { data: cfgs } = await this.db.from("app_config").select("key,value").in("key", ["copy_leaders_at", "copy_leaders_rule"]);
    const cfg = cfgs?.find((c) => c.key === "copy_leaders_at");
    const rule = cfgs?.find((c) => c.key === "copy_leaders_rule")?.value;
    const last = cfg?.value ? Date.parse(cfg.value as string) : 0;
    this.stats.leadersAt = last ? new Date(last).toISOString() : null;
    // A new selection rule refreshes the list at once instead of waiting for the daily refresh.
    if (rule !== LEADERS_RULE) force = true;
    if (!force && last && Date.now() - last < LEADERS_REFRESH_MS) return;
    // Wallets seen moving mostly stables / staked SOL / majors in the last 7 days are not memecoin traders.
    const { data: seen } = await this.db.from("smart_buys").select("wallet,symbol").gte("at", new Date(Date.now() - 7 * 86_400_000).toISOString()).limit(5000);
    const byWallet = new Map<string, (string | null)[]>();
    for (const r of seen ?? []) byWallet.set(r.wallet as string, [...(byWallet.get(r.wallet as string) ?? []), (r.symbol as string | null) ?? null]);
    const exclude = new Set([...byWallet.entries()].filter(([, ev]) => mostlyNonMeme(ev)).map(([w]) => w));
    const q = (days: number, minTrades: number, minDays: number, extra = "") =>
      `${TRACKER}/v2/pnl/leaderboard/top?days=${days}&sort=realized&direction=desc&limit=100&excludeArbitrage=true&minTrades=${minTrades}&minDays=${minDays}&minInvested=100${extra}`;
    // Paginated: top 200 of 90 days, and the top 500 of the last 30 days to tell who is still profitable
    // (≈ 7 requests per refresh, ≈ 210 per month on the 2,500 free plan).
    const pages = async (url: string, n: number) => {
      const out: unknown[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < n; i++) {
        const body = (await this.tracker!.getJson(cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url, 1)) as {
          traders?: unknown[];
          pagination?: { hasMore?: boolean; nextCursor?: string | null };
        };
        if (Array.isArray(body?.traders)) out.push(...body.traders);
        cursor = body?.pagination?.hasMore ? (body.pagination.nextCursor ?? null) : null;
        if (!cursor) break;
      }
      return out;
    };
    let top90: unknown[];
    let top30: unknown[];
    try {
      top90 = await pages(q(90, 40, 20, "&maxSingleTokenPct=35&minWinRate=40"), 2);
      top30 = await pages(q(30, 15, 7), 5);
    } catch (e) {
      this.stats.leadersError = (e as Error).message.slice(0, 200);
      this.log("warn", "falha ao buscar ranking de traders", { error: this.stats.leadersError });
      return;
    }
    const leaders = selectLeaders(top90, top30, MAX_COPIED, exclude);
    if (!leaders.length) {
      this.stats.leadersError = `ranking sem traders elegíveis (90d: ${top90.length}, 30d: ${top30.length})`;
      return;
    }
    const now = new Date().toISOString();
    const keep = new Set(leaders.map((l) => l.wallet));
    const { data: old } = await this.db.from("smart_wallets").select("address").eq("status", "copy");
    for (const o of old ?? []) {
      if (!keep.has(o.address as string)) {
        const why = exclude.has(o.address as string) ? "movimenta mais stablecoin/SOL em staking que memecoin" : "saiu do top (lucro, ritmo de trades ou memecoin)";
        await this.db.from("smart_wallets").update({ status: "candidate", reason: why, updated_at: now }).eq("address", o.address);
      }
    }
    for (const l of leaders) {
      await this.db.from("smart_wallets").upsert(
        {
          address: l.wallet,
          status: "copy",
          source: "leaderboard",
          display_name: l.name,
          reason: `trader de memecoin: lucro 30d US$ ${Math.round(l.realized30).toLocaleString("pt-BR")} · 90d US$ ${Math.round(l.realized90).toLocaleString("pt-BR")} · ${Math.round(l.tradesPerDay)} trades/dia`,
          realized_usd_90d: l.realized90,
          realized_usd_30d: l.realized30,
          win_rate: l.winRate,
          trades_90d: l.trades90,
          tx_per_day: l.tradesPerDay,
          profiled_at: now,
          updated_at: now,
        },
        { onConflict: "address" },
      );
    }
    await this.db.from("app_config").upsert([
      { key: "copy_leaders_at", value: now, updated_at: now },
      { key: "copy_leaders_rule", value: LEADERS_RULE, updated_at: now },
    ]);
    this.stats.leadersAt = now;
    this.stats.leadersError = null;
    this.log("info", "traders para copiar atualizados", { count: leaders.length, top: leaders[0]?.name ?? leaders[0]?.wallet.slice(0, 6) });
    await this.refreshWatchList();
  }

  private budgetLeft(n: number) {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.budgetDay) {
      this.budgetDay = day;
      this.stats.parsesToday = 0;
      this.stats.buysToday = 0;
    }
    return this.stats.parsesToday + n <= DAILY_PARSE_BUDGET;
  }

  private lastParseError: string | null = null;

  private async parse(signature: string, commitment: "finalized" | "confirmed" = "finalized") {
    this.stats.parsesToday++;
    return this.rpc.transaction(signature, commitment).catch((e) => {
      this.lastParseError = (e as Error).message.slice(0, 160);
      return null;
    });
  }

  // ------------------------------------------------------------------ A) discovery
  /** Picks up to 2 recent tokens that pumped ≥ 100% and records who bought them early (1–45 min after launch). */
  async discover() {
    if (!this.stats.enabled || !this.budgetLeft(250)) return;
    const now = Date.now();
    const { data: scanned } = await this.db.from("smart_scans").select("mint").gte("scanned_at", new Date(now - 7 * 86_400_000).toISOString());
    const skip = new Set((scanned ?? []).map((r) => r.mint as string));
    const { data: winners } = await this.db
      .from("tokens")
      .select("mint,symbol,pair_created_at,change_h6,change_h24,liquidity_usd")
      .gte("liquidity_usd", 20_000)
      .gte("pair_created_at", new Date(now - 24 * 3_600_000).toISOString())
      .lte("pair_created_at", new Date(now - 90 * 60_000).toISOString())
      .or("change_h6.gte.100,change_h24.gte.100")
      .order("change_h6", { ascending: false, nullsFirst: false })
      .limit(10);
    const picks = (winners ?? []).filter((w) => !skip.has(w.mint as string)).slice(0, 2);
    for (const w of picks) await this.scanToken(w.mint as string, (w.symbol as string) ?? null, Date.parse(w.pair_created_at as string));
    this.stats.lastScan = new Date().toISOString();
  }

  private async scanToken(mint: string, symbol: string | null, createdMs: number) {
    const from = createdMs + 60_000;
    const to = createdMs + 45 * 60_000;
    // Page back (1000 signatures per call) until we reach the launch window; skip very busy tokens.
    const inWindow: string[] = [];
    let before: string | null = null;
    let reached = false;
    for (let page = 0; page < 25 && !reached; page++) {
      const batch: { signature: string; err: unknown; blockTime: number | null }[] = await this.rpc.signaturePage(mint, { before, limit: 1000 }).catch(() => []);
      if (!batch.length) break;
      for (const s of batch) {
        const t = (s.blockTime ?? 0) * 1000;
        if (t && t < from) {
          reached = true;
          break;
        }
        if (!s.err && t >= from && t <= to) inWindow.push(s.signature);
      }
      before = batch[batch.length - 1]!.signature;
      if (batch.length < 1000) reached = true;
    }
    if (!reached) {
      await this.db.from("smart_scans").upsert({ mint, symbol, early_buyers: 0, detail: { skipped: "token com movimento demais para varrer no plano grátis" } });
      return;
    }
    // Even sample of up to 100 early transactions.
    const step = Math.max(1, Math.floor(inWindow.length / 100));
    const sample = inWindow.filter((_, i) => i % step === 0).slice(0, 100);
    const buyers = new Map<string, number>();
    const diag = { fetched: 0, missing: 0, trades: 0, buys: 0, sells: 0, otherMint: 0, small: 0 };
    for (const sig of sample) {
      if (!this.budgetLeft(1)) break;
      const tx = await this.parse(sig);
      if (!tx?.meta) {
        diag.missing++;
        continue;
      }
      diag.fetched++;
      const k = tx.transaction.message.accountKeys[0];
      const signer = typeof k === "string" ? k : k?.pubkey;
      if (!signer) continue;
      const tr = tradeFromTx(tx, signer, this.solUsd);
      if (!tr) continue;
      diag.trades++;
      if (tr.mint !== mint) {
        diag.otherMint++;
        continue;
      }
      if (tr.side === "sell") {
        diag.sells++;
        continue;
      }
      diag.buys++;
      if (tr.sol < MIN_EARLY_BUY_SOL) {
        diag.small++;
        continue;
      }
      buyers.set(signer, (buyers.get(signer) ?? 0) + tr.sol);
    }
    await this.db.from("smart_scans").upsert({ mint, symbol, early_buyers: buyers.size, detail: { sampled: sample.length, window_txs: inWindow.length, ...diag, last_error: diag.missing ? this.lastParseError : null } });
    if (!buyers.size) return;

    const addrs = [...buyers.keys()];
    const { data: existing } = await this.db.from("smart_wallets").select("address,early_hits,winner_tokens").in("address", addrs);
    const ex = new Map((existing ?? []).map((e) => [e.address as string, e]));
    const fresh = addrs.filter((a) => !ex.has(a)).map((a) => ({ address: a, early_hits: 1, winner_tokens: [mint] }));
    if (fresh.length) await this.db.from("smart_wallets").insert(fresh);
    for (const [a, e] of ex) {
      const tokens = (e.winner_tokens as string[]) ?? [];
      if (tokens.includes(mint)) continue;
      await this.db
        .from("smart_wallets")
        .update({ early_hits: Number(e.early_hits) + 1, winner_tokens: [...tokens, mint].slice(-20), updated_at: new Date().toISOString() })
        .eq("address", a);
    }
    this.log("info", "smart money: token vencedor varrido", { symbol, early_buyers: buyers.size, sampled: sample.length });
  }

  // ------------------------------------------------------------------ B) profiling
  /** Profiles up to 4 candidates per run from their last ~60 transactions; repeat-early-buyers first. */
  async profile() {
    if (!this.stats.enabled || !this.budgetLeft(60)) return;
    const stale = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const { data: cands } = await this.db
      .from("smart_wallets")
      .select("address,early_hits,status")
      .neq("status", "rejected")
      .or(`profiled_at.is.null,profiled_at.lt.${stale}`)
      .order("early_hits", { ascending: false })
      .limit(4);
    for (const c of cands ?? []) {
      if (!this.budgetLeft(60)) break;
      const sigs = await this.rpc.signaturePage(c.address as string, { limit: 100 }).catch(() => []);
      const trades: Trade[] = [];
      for (const s of sigs.filter((x) => !x.err).slice(0, 60)) {
        const tx = await this.parse(s.signature);
        const tr = tx ? tradeFromTx(tx, c.address as string, this.solUsd) : null;
        if (tr) trades.push(tr);
      }
      // Activity rate from signature timestamps (all txs, not only parsed ones).
      const times = sigs.map((s) => (s.blockTime ?? 0) * 1000).filter(Boolean);
      const spanDays = times.length > 1 ? (Math.max(...times) - Math.min(...times)) / 86_400_000 : 0;
      const p = profileTrades(trades);
      p.txPerDay = spanDays > 0 ? sigs.length / Math.max(spanDays, 1 / 24) : sigs.length;
      let { status, reason } = classifyWallet(p);
      let ai: Awaited<ReturnType<Analyst["profileWallet"]>> = null;
      if (status === "watch") {
        ai = await this.ai.profileWallet({
          operacoes_fechadas: p.closedTrades,
          taxa_de_acerto: p.winRate,
          lucro_realizado_sol: Number(p.realizedSol.toFixed(3)),
          tempo_mediano_posicao_min: p.medianHoldMin,
          transacoes_por_dia: Number(p.txPerDay.toFixed(1)),
          tokens_vencedores_comprados_cedo: c.early_hits,
        });
        if (ai?.verdict === "evitar") {
          status = "rejected";
          reason = `IA: ${ai.note}`;
        }
      }
      await this.db
        .from("smart_wallets")
        .update({
          status,
          reason,
          closed_trades: p.closedTrades,
          wins: p.wins,
          win_rate: p.winRate,
          realized_sol: p.realizedSol,
          median_hold_min: p.medianHoldMin,
          tx_per_day: p.txPerDay,
          ai_verdict: ai?.verdict ?? null,
          ai_note: ai?.note ?? null,
          profiled_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("address", c.address);
    }
    await this.refreshWatchList();
  }

  // ------------------------------------------------------------------ C) real-time watch
  async refreshWatchList() {
    const { data: copy } = await this.db.from("smart_wallets").select("address,display_name").eq("status", "copy").order("realized_usd_90d", { ascending: false, nullsFirst: false }).limit(MAX_COPIED);
    const { data: top } = await this.db
      .from("smart_wallets")
      .select("address")
      .eq("status", "watch")
      .order("realized_sol", { ascending: false, nullsFirst: false })
      .limit(MAX_WATCHED);
    const { count } = await this.db.from("smart_wallets").select("address", { count: "exact", head: true }).eq("status", "candidate");
    this.stats.candidates = count ?? 0;
    this.copied = new Map((copy ?? []).map((c) => [c.address as string, (c.display_name as string) ?? null]));
    this.stats.copying = this.copied.size;
    const next = new Set([...this.copied.keys(), ...(top ?? []).map((t) => t.address as string)].slice(0, MAX_WATCHED + MAX_COPIED));
    const changed = next.size !== this.watched.size || [...next].some((a) => !this.watched.has(a));
    this.watched = next;
    this.stats.watching = next.size;
    if (changed) this.reconnect();
  }

  private reconnect() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.subs.clear();
    this.pending.clear();
    if (!this.watched.size || !this.rpc.wsUrl) {
      this.stats.ws = "off";
      return;
    }
    this.connect();
  }

  private connect() {
    const url = this.rpc.wsUrl!;
    this.stats.ws = "connecting";
    const ws = new WebSocket(url);
    this.ws = ws;
    let ping: ReturnType<typeof setInterval> | null = null;
    ws.addEventListener("open", () => {
      this.stats.ws = "open";
      for (const wallet of this.watched) {
        const id = this.reqId++;
        this.pending.set(id, wallet);
        // Copied traders: "processed" is the earliest notification the node can give (~0.4 s after the slot).
        const commitment = this.copied.has(wallet) ? "processed" : "confirmed";
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "logsSubscribe", params: [{ mentions: [wallet] }, { commitment }] }));
      }
      ping = setInterval(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ jsonrpc: "2.0", id: this.reqId++, method: "getHealth" })), 50_000);
    });
    ws.addEventListener("message", (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id) && typeof msg.result === "number") {
        this.subs.set(msg.result, this.pending.get(msg.id)!);
        this.pending.delete(msg.id);
        return;
      }
      if (msg.method === "logsNotification") {
        const params = msg.params as { subscription: number; result: { value: { signature: string; err: unknown } } };
        const wallet = this.subs.get(params.subscription);
        const v = params.result?.value;
        if (wallet && v && !v.err) void this.handleActivity(wallet, v.signature);
      }
    });
    const retry = () => {
      if (ping) clearInterval(ping);
      if (this.ws !== ws) return; // replaced on purpose
      this.stats.ws = "off";
      setTimeout(() => this.ws === ws && this.connect(), 10_000);
    };
    ws.addEventListener("close", retry);
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    });
  }

  /** A "processed" notification can arrive before the transaction is readable at "confirmed": retry briefly. */
  private async parseSoon(signature: string) {
    for (let i = 0; i < 8; i++) {
      const tx = await this.parse(signature, "confirmed");
      if (tx?.meta) return tx;
      await sleep(350);
    }
    return null;
  }

  private async handleActivity(wallet: string, signature: string) {
    if (this.seen.has(signature)) return;
    this.seen.add(signature);
    if (this.seen.size > 5_000) this.seen = new Set([...this.seen].slice(-2_000));
    const detectedMs = Date.now();
    const isCopied = this.copied.has(wallet);
    const tx = isCopied ? await this.parseSoon(signature) : await this.parse(signature, "confirmed");
    const tr = tx ? tradeFromTx(tx, wallet, this.solUsd) : null;
    if (!tr) return;
    if (isCopied && tr.side === "sell" && this.onCopySell) {
      const fraction = soldFraction(tx!, wallet, tr.mint) ?? 1;
      this.stats.copySells++;
      const { data: tok } = await this.db.from("tokens").select("symbol").eq("mint", tr.mint).maybeSingle();
      void this.onCopySell({ wallet, name: this.copied.get(wallet) ?? null, mint: tr.mint, symbol: (tok?.symbol as string) ?? null, signature, detectedMs, fraction }).catch(() => {});
      // Shown in the Copy Trader room's live feed (with the token name, fetched if the bot never saw it).
      let symbol = (tok?.symbol as string) ?? null;
      if (!symbol && (await this.market.refreshToken(tr.mint).catch(() => false))) {
        const { data: t2 } = await this.db.from("tokens").select("symbol").eq("mint", tr.mint).maybeSingle();
        symbol = (t2?.symbol as string) ?? null;
      }
      await this.db.from("smart_buys").insert({ wallet, mint: tr.mint, symbol, sol_spent: tr.sol, signature, at: new Date(detectedMs).toISOString(), side: "sell", fraction });
      return;
    }
    if (tr.side !== "buy" || tr.sol < MIN_EARLY_BUY_SOL) return;
    if (isCopied && this.onCopyBuy) {
      this.stats.copyBuys++;
      // Fire the copy first; bookkeeping below must not delay it.
      void this.onCopyBuy({ wallet, name: this.copied.get(wallet) ?? null, mint: tr.mint, symbol: null, signature, detectedMs }).catch(() => {});
    }
    const now = new Date();
    const { data: tok } = await this.db.from("tokens").select("symbol").eq("mint", tr.mint).maybeSingle();
    const symbol = (tok?.symbol as string) ?? null;
    const { error } = await this.db.from("smart_buys").insert({ wallet, mint: tr.mint, symbol, sol_spent: tr.sol, signature, at: now.toISOString() });
    if (error) return; // duplicate signature
    this.stats.buysToday++;
    await this.db.from("smart_wallets").update({ last_buy_at: now.toISOString() }).eq("address", wallet);
    // Pull the token into the radar for 2 h so the Hunter analyzes it with fresh data.
    await this.db.from("tokens").upsert({ mint: tr.mint, sources: ["smart_money"], first_seen: now.toISOString(), last_seen: now.toISOString() }, { onConflict: "mint", ignoreDuplicates: true });
    await this.db.from("tokens").update({ smart_until: new Date(now.getTime() + 2 * 3_600_000).toISOString(), last_seen: now.toISOString() }).eq("mint", tr.mint);
    const { data: recent } = await this.db.from("smart_buys").select("wallet").eq("side", "buy").eq("mint", tr.mint).gte("at", new Date(now.getTime() - 10 * 60_000).toISOString());
    const wallets = new Set((recent ?? []).map((r) => r.wallet as string)).size;
    this.log("info", "smart money comprou", { symbol, sol: Number(tr.sol.toFixed(3)), wallets_10min: wallets });
    if (this.onBuy) await this.onBuy(tr.mint, symbol, wallets).catch(() => {});
  }

  /** Distinct watched wallets that bought each mint in the last `minutes`. */
  async recentBuyers(minutes = 15): Promise<Map<string, number>> {
    const { data } = await this.db.from("smart_buys").select("mint,wallet").eq("side", "buy").gte("at", new Date(Date.now() - minutes * 60_000).toISOString());
    const sets = new Map<string, Set<string>>();
    for (const r of data ?? []) {
      const s = sets.get(r.mint as string) ?? new Set<string>();
      s.add(r.wallet as string);
      sets.set(r.mint as string, s);
    }
    return new Map([...sets].map(([m, s]) => [m, s.size]));
  }

  /** Price lookup for lab tracking of tokens that are not in the tracked set yet. */
  prices(mints: string[]) {
    return this.market.prices(mints);
  }
}
