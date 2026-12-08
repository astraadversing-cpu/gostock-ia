// Stage 3 — market data collector. Reads only public sources, writes only market tables.
// It never trades and never invents values: anything a source does not return stays null.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  DEFAULT_TRACKING,
  bestSnapshots,
  chunk,
  isTrackable,
  rankForTracking,
  riskFromRugcheck,
  tokensFromDexList,
  tokensFromGeckoPools,
  type DiscoveredToken,
  type Snapshot,
} from "@gostock/core";
import { Source } from "./http.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

const DEX = "https://api.dexscreener.com";
const GECKO = "https://api.geckoterminal.com/api/v2";
const RUG = "https://api.rugcheck.xyz";

export class MarketCollector {
  readonly sources = {
    dexscreener: new Source("dexscreener", 1_100),
    geckoterminal: new Source("geckoterminal", 10_000),
    rugcheck: new Source("rugcheck", 3_000),
  };
  private cycle = 0;
  lastSnapshotAt: string | null = null;
  lastDiscoveryAt: string | null = null;
  trackedCount = 0;
  knownCount = 0;

  constructor(
    private readonly db: SupabaseClient,
    private readonly log: Log,
  ) {}

  // ---------- discovery ----------
  async discover() {
    this.cycle++;
    const found: DiscoveredToken[] = [];
    const tryGet = async (src: Source, url: string, parse: (b: unknown) => DiscoveredToken[]) => {
      try {
        found.push(...parse(await src.getJson(url)));
      } catch {
        /* recorded in source stats */
      }
    };
    await tryGet(this.sources.geckoterminal, `${GECKO}/networks/solana/new_pools?page=1`, (b) => tokensFromGeckoPools(b, "gecko_new"));
    if (this.cycle % 2 === 0) {
      await tryGet(this.sources.geckoterminal, `${GECKO}/networks/solana/trending_pools?page=1`, (b) => tokensFromGeckoPools(b, "gecko_trending"));
    } else {
      await tryGet(this.sources.dexscreener, `${DEX}/token-profiles/latest/v1`, (b) => tokensFromDexList(b, "dex_profiles"));
      await tryGet(this.sources.dexscreener, `${DEX}/token-boosts/latest/v1`, (b) => tokensFromDexList(b, "dex_boosts"));
    }
    if (!found.length) return;

    const byMint = new Map(found.map((t) => [t.mint, t]));
    const now = new Date().toISOString();
    const rows = [...byMint.values()].map((t) => ({
      mint: t.mint,
      symbol: t.symbol,
      pair_address: t.pairAddress ?? null,
      pair_created_at: t.pairCreatedAt ?? null,
      sources: [t.source],
      first_seen: now,
      last_seen: now,
    }));
    // New tokens are inserted; existing ones only get last_seen refreshed.
    const { error } = await this.db.from("tokens").upsert(rows, { onConflict: "mint", ignoreDuplicates: true });
    if (error) this.log("error", "falha ao gravar tokens descobertos", { error: error.message });
    await this.db.from("tokens").update({ last_seen: now }).in("mint", [...byMint.keys()]);
    this.lastDiscoveryAt = now;
  }

  // ---------- snapshots + tracking universe ----------
  /** Current USD price per mint straight from DexScreener (for tokens outside the tracked set). */
  async prices(mints: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const group of chunk([...new Set(mints)], 30)) {
      try {
        const body = await this.sources.dexscreener.getJson(`${DEX}/tokens/v1/solana/${group.join(",")}`);
        for (const [m, s] of bestSnapshots(body)) if (s.priceUsd != null && s.priceUsd > 0) out.set(m, s.priceUsd);
      } catch {
        /* recorded in source stats */
      }
    }
    return out;
  }

  async snapshot() {
    const nowMs = Date.now();
    const { data: tracked, error: tErr } = await this.db.from("tokens").select("mint,low_liq_since").eq("tracked", true);
    // Tokens just bought by watched smart-money wallets jump the queue (up to 10 extra slots).
    const { data: pinnedRows } = await this.db.from("tokens").select("mint").eq("tracked", false).gt("smart_until", new Date(nowMs).toISOString()).limit(20);
    const pinned = new Set((pinnedRows ?? []).map((r) => r.mint as string));
    if (tErr) throw new Error(`tokens: ${tErr.message}`);
    const { data: candidates } = await this.db
      .from("tokens")
      .select("mint")
      .eq("tracked", false)
      .gte("last_seen", new Date(nowMs - 2 * 3_600_000).toISOString())
      .or(`snapshot_at.is.null,snapshot_at.lt.${new Date(nowMs - 10 * 60_000).toISOString()}`)
      .order("volume_m5", { ascending: false, nullsFirst: false })
      .order("volume_h1", { ascending: false, nullsFirst: false })
      .order("liquidity_usd", { ascending: false, nullsFirst: false })
      .limit(400);

    const trackedSet = new Map((tracked ?? []).map((t) => [t.mint as string, t.low_liq_since as string | null]));
    const mints = [...new Set([...trackedSet.keys(), ...pinned, ...(candidates ?? []).map((c) => c.mint as string)])];
    if (!mints.length) return;

    const snaps = new Map<string, Snapshot>();
    for (const group of chunk(mints, 30)) {
      try {
        const body = await this.sources.dexscreener.getJson(`${DEX}/tokens/v1/solana/${group.join(",")}`);
        for (const [m, s] of bestSnapshots(body)) snaps.set(m, s);
      } catch {
        /* recorded */
      }
    }

    const ts = new Date().toISOString();
    const rules = DEFAULT_TRACKING;
    let slots = rules.maxTracked - trackedSet.size;
    const newlyTracked = new Set<string>();
    let extra = 10;
    for (const s of [...snaps.values()].filter((x) => pinned.has(x.mint) && !trackedSet.has(x.mint))) {
      if (extra <= 0) break;
      if (isTrackable(s, nowMs, rules)) {
        newlyTracked.add(s.mint);
        extra--;
      }
    }
    for (const s of rankForTracking([...snaps.values()].filter((s) => !trackedSet.has(s.mint) && !newlyTracked.has(s.mint)))) {
      if (slots <= 0) break;
      if (isTrackable(s, nowMs, rules)) {
        newlyTracked.add(s.mint);
        slots--;
      }
    }

    const tokenRows: Record<string, unknown>[] = [];
    const snapshotRows: Record<string, unknown>[] = [];
    const untrack: { mint: string; reason: string }[] = [];

    for (const mint of mints) {
      const s = snaps.get(mint);
      const isTracked = trackedSet.has(mint) || newlyTracked.has(mint);
      if (!s) {
        if (trackedSet.has(mint)) untrack.push({ mint, reason: "sem par com dados na DexScreener" });
        continue;
      }
      let lowLiqSince = trackedSet.get(mint) ?? null;
      const low = (s.liquidityUsd ?? 0) < rules.dropLiquidityBelow;
      if (low && !lowLiqSince) lowLiqSince = ts;
      if (!low) lowLiqSince = null;
      if (trackedSet.has(mint) && lowLiqSince && nowMs - Date.parse(lowLiqSince) > rules.dropAfterLowLiqMinutes * 60_000) {
        untrack.push({ mint, reason: `liquidez abaixo de US$ ${rules.dropLiquidityBelow} por ${rules.dropAfterLowLiqMinutes} min` });
      }
      tokenRows.push({
        mint,
        symbol: s.symbol,
        name: s.name,
        pair_address: s.pairAddress,
        dex_id: s.dexId,
        pair_created_at: s.pairCreatedAt,
        price_usd: s.priceUsd,
        liquidity_usd: s.liquidityUsd,
        volume_m5: s.volumeM5,
        volume_h1: s.volumeH1,
        volume_h24: s.volumeH24,
        buys_m5: s.buysM5,
        sells_m5: s.sellsM5,
        buys_h1: s.buysH1,
        sells_h1: s.sellsH1,
        change_m5: s.changeM5,
        change_h1: s.changeH1,
        change_h6: s.changeH6,
        change_h24: s.changeH24,
        fdv_usd: s.fdvUsd,
        market_cap_usd: s.marketCapUsd,
        snapshot_at: ts,
        snapshot_source: s.source,
        low_liq_since: lowLiqSince,
      });
      if (isTracked) {
        snapshotRows.push({
          mint,
          ts,
          price_usd: s.priceUsd,
          liquidity_usd: s.liquidityUsd,
          volume_m5: s.volumeM5,
          volume_h1: s.volumeH1,
          buys_m5: s.buysM5,
          sells_m5: s.sellsM5,
          change_m5: s.changeM5,
          change_h1: s.changeH1,
          market_cap_usd: s.marketCapUsd,
          source: s.source,
        });
      }
    }

    if (tokenRows.length) {
      const { error } = await this.db.from("tokens").upsert(tokenRows, { onConflict: "mint", defaultToNull: false });
      if (error) this.log("error", "falha ao atualizar tokens", { error: error.message });
    }
    if (snapshotRows.length) {
      const { error } = await this.db.from("market_snapshots").insert(snapshotRows);
      if (error) this.log("error", "falha ao gravar snapshots", { error: error.message });
      else this.lastSnapshotAt = ts;
    }
    if (newlyTracked.size) {
      const { error } = await this.db
        .from("tokens")
        .update({ tracked: true, tracked_since: ts, untracked_reason: null })
        .in("mint", [...newlyTracked]);
      if (error) this.log("error", "falha ao marcar tokens monitorados", { error: error.message });
    }
    for (const u of untrack) {
      await this.db.from("tokens").update({ tracked: false, untracked_reason: u.reason, low_liq_since: null }).eq("mint", u.mint);
    }
    if (newlyTracked.size || untrack.length) {
      this.log("info", "universo monitorado atualizado", { entrou: newlyTracked.size, saiu: untrack.length });
    }
    this.trackedCount = trackedSet.size + newlyTracked.size - untrack.length;
  }

  // ---------- copy trading: one token, right now ----------
  /** Dedicated sources so a copy is not stuck behind the regular scan queues. */
  private readonly fast = { dex: new Source("dexscreener_copy", 250, 6_000), rug: new Source("rugcheck_copy", 500, 6_000) };

  /**
   * Fresh market data and risk for a token a copied trader just bought: DexScreener snapshot and RugCheck
   * (reused if checked in the last 30 min), fetched in parallel and saved to `tokens`. Returns false if no pair.
   */
  async refreshToken(mint: string): Promise<boolean> {
    const { data: cur } = await this.db.from("tokens").select("risk_checked_at").eq("mint", mint).maybeSingle();
    const riskFresh = cur?.risk_checked_at && Date.now() - Date.parse(cur.risk_checked_at as string) < 30 * 60_000;
    const [dex, rug] = await Promise.all([
      this.fast.dex.getJson(`${DEX}/tokens/v1/solana/${mint}`, 1).catch(() => null),
      riskFresh ? Promise.resolve(undefined) : this.fast.rug.getJson(`${RUG}/v1/tokens/${mint}/report/summary`, 1).catch(() => null),
    ]);
    const s = dex ? bestSnapshots(dex).get(mint) : undefined;
    if (!s) return false;
    const ts = new Date().toISOString();
    const row: Record<string, unknown> = {
      mint,
      symbol: s.symbol,
      name: s.name,
      pair_address: s.pairAddress,
      dex_id: s.dexId,
      pair_created_at: s.pairCreatedAt,
      price_usd: s.priceUsd,
      liquidity_usd: s.liquidityUsd,
      volume_m5: s.volumeM5,
      volume_h1: s.volumeH1,
      volume_h24: s.volumeH24,
      buys_m5: s.buysM5,
      sells_m5: s.sellsM5,
      buys_h1: s.buysH1,
      sells_h1: s.sellsH1,
      change_m5: s.changeM5,
      change_h1: s.changeH1,
      change_h6: s.changeH6,
      change_h24: s.changeH24,
      fdv_usd: s.fdvUsd,
      market_cap_usd: s.marketCapUsd,
      snapshot_at: ts,
      snapshot_source: s.source,
      last_seen: ts,
    };
    if (rug !== undefined) {
      const risk = riskFromRugcheck(rug);
      Object.assign(row, { risk_score: risk.score, risk_score_norm: risk.scoreNorm, risk_level: risk.level, risk_flags: risk.flags, lp_locked_pct: risk.lpLockedPct, risk_checked_at: ts });
    }
    const { error } = await this.db.from("tokens").upsert(row, { onConflict: "mint", defaultToNull: false });
    if (error) this.log("error", "falha ao gravar token copiado", { mint, error: error.message });
    return !error;
  }

  get copySources() {
    return [this.fast.dex, this.fast.rug];
  }

  // ---------- RugCheck risk ----------
  async checkRisk() {
    const stale = new Date(Date.now() - 30 * 60_000).toISOString();
    const { data } = await this.db
      .from("tokens")
      .select("mint")
      .eq("tracked", true)
      .or(`risk_checked_at.is.null,risk_checked_at.lt.${stale}`)
      .order("risk_checked_at", { ascending: true, nullsFirst: true })
      .limit(3);
    for (const row of data ?? []) {
      let risk;
      try {
        risk = riskFromRugcheck(await this.sources.rugcheck.getJson(`${RUG}/v1/tokens/${row.mint}/report/summary`, 1));
      } catch {
        risk = riskFromRugcheck(null);
      }
      await this.db
        .from("tokens")
        .update({
          risk_score: risk.score,
          risk_score_norm: risk.scoreNorm,
          risk_level: risk.level,
          risk_flags: risk.flags,
          lp_locked_pct: risk.lpLockedPct,
          risk_checked_at: new Date().toISOString(),
        })
        .eq("mint", row.mint);
    }
  }

  // ---------- housekeeping ----------
  async flushSourceStats(extra: Source[] = []) {
    for (const src of [...Object.values(this.sources), ...extra]) {
      const s = src.drain();
      if (!s.ok && !s.err) continue;
      const { error } = await this.db.rpc("record_source_calls", {
        p_id: src.id,
        p_ok: s.ok,
        p_err: s.err,
        p_latency: s.lastLatency,
        p_error: s.lastError,
      });
      if (error) this.log("error", "falha ao gravar saúde da fonte", { source: src.id, error: error.message });
    }
    const { count } = await this.db.from("tokens").select("mint", { count: "exact", head: true });
    this.knownCount = count ?? this.knownCount;
  }

  async prune() {
    const { data, error } = await this.db.rpc("prune_market_data");
    if (error) this.log("error", "falha na limpeza de dados antigos", { error: error.message });
    else this.log("info", "limpeza de dados antigos", data as Record<string, unknown>);
  }
}
