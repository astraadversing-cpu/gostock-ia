// TITAN Core — Stage 4 (paper trading).
// Hunter proposes, Market Intelligence (AI) may argue against, Risk Guardian may veto, Core decides.
// Every vote is written to agent_events. Fills use real Jupiter quotes; nothing here signs or moves money.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  computeFeatures,
  evaluateExit,
  initialStopDistance,
  positionSize,
  postQuoteVetoes,
  preQuoteVetoes,
  scoreOpportunity,
  type HistoryPoint,
  type Limits,
  type OpenPosition,
  type PortfolioState,
  type TokenState,
} from "@gostock/core";
import { Analyst } from "./ai.ts";
import { Jupiter, fractionOf } from "./jupiter.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

const PAPER_FEE_PER_SWAP_USD = 0.02; // estimated network + priority fee per swap (quotes exclude it)
const RECORD_MIN_SCORE = 50; // below this an analysis is counted, not stored
const MAX_QUOTED_PER_CYCLE = 3;

export interface HunterStats {
  analyzed: number;
  recorded: number;
  strong: number;
  enteredToday: number;
  lastCycleAt: string | null;
  lastCycleMs: number | null;
}

export class Titan {
  stats: HunterStats = { analyzed: 0, recorded: 0, strong: 0, enteredToday: 0, lastCycleAt: null, lastCycleMs: null };
  openPositions = 0;
  private peakEquity = 0;
  private ownerId: string | null = null;

  constructor(
    private readonly db: SupabaseClient,
    private readonly jupiter: Jupiter,
    private readonly ai: Analyst,
    private readonly log: Log,
  ) {}

  private async owner() {
    if (this.ownerId) return this.ownerId;
    const { data } = await this.db.from("settings").select("user_id").limit(1).single();
    this.ownerId = (data?.user_id as string) ?? null;
    return this.ownerId;
  }

  private async event(agent: string, type: string, subject: string | null, payload: Record<string, unknown>) {
    await this.db.from("agent_events").insert({ user_id: await this.owner(), agent, type, subject, payload });
  }

  private async alert(level: string, type: string, title: string, body: string, data: Record<string, unknown>) {
    await this.db.from("alerts").insert({ user_id: await this.owner(), level, type, title, body, data });
  }

  private async settings() {
    const { data } = await this.db.from("settings").select("*").limit(1).single();
    return data as Record<string, unknown> | null;
  }

  private limits(s: Record<string, unknown>): Limits {
    const n = (k: string) => Number(s[k]);
    return {
      maxExposurePct: n("max_exposure_pct"),
      positionSizePct: n("position_size_pct"),
      maxPerTradeUsd: n("max_per_trade_usd"),
      maxLossPerTradeUsd: n("max_loss_per_trade_usd"),
      maxDailyLossUsd: n("max_daily_loss_usd"),
      maxDrawdownPct: n("max_drawdown_pct"),
      maxOpenPositions: n("max_open_positions"),
      maxSlippageBps: n("max_slippage_bps"),
      minOperationalCapitalUsd: n("min_operational_capital_usd"),
    };
  }

  /** Paper portfolio from the database: capital + realized − open cost, unrealized for equity. */
  async portfolio(capital: number): Promise<PortfolioState> {
    const [{ data: open }, { data: closedAgg }, { data: today }] = await Promise.all([
      this.db.from("positions").select("mint,cost_basis_usd,last_value_usd,realized_pnl_usd").eq("mode", "paper").in("status", ["open", "closing"]),
      this.db.from("positions").select("realized_pnl_usd").eq("mode", "paper").eq("status", "closed"),
      this.db
        .from("orders")
        .select("realized_pnl_usd")
        .eq("mode", "paper")
        .eq("side", "sell")
        .gte("created_at", startOfDayBrt().toISOString()),
    ]);
    const realizedClosed = (closedAgg ?? []).reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0);
    const realizedOpen = (open ?? []).reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0);
    const openCost = (open ?? []).reduce((a, r) => a + Number(r.cost_basis_usd ?? 0), 0);
    const unrealized = (open ?? []).reduce((a, r) => a + (r.last_value_usd != null ? Number(r.last_value_usd) - Number(r.cost_basis_usd ?? 0) : 0), 0);
    const equity = capital + realizedClosed + realizedOpen + unrealized;
    this.peakEquity = Math.max(this.peakEquity || capital, equity);
    this.openPositions = open?.length ?? 0;
    return {
      equityUsd: equity,
      availableUsd: capital + realizedClosed + realizedOpen - openCost,
      openCostUsd: openCost,
      openPositions: open?.length ?? 0,
      openMints: new Set((open ?? []).map((o) => o.mint as string)),
      realizedTodayUsd: (today ?? []).reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0),
      peakEquityUsd: this.peakEquity,
    };
  }

  // ------------------------------------------------------------------ hunt
  async hunt() {
    const started = Date.now();
    const s = await this.settings();
    if (!s || !s.trading_enabled || s.mode !== "paper") return;
    const limits = this.limits(s);
    const portfolio = await this.portfolio(Number(s.paper_capital_usd));
    const now = Date.now();

    const { data: tokens } = await this.db
      .from("tokens")
      .select("mint,symbol,price_usd,liquidity_usd,volume_m5,volume_h1,buys_m5,sells_m5,change_m5,change_h1,market_cap_usd,snapshot_at,risk_level,risk_checked_at")
      .eq("tracked", true)
      .gte("snapshot_at", new Date(now - 150_000).toISOString());
    if (!tokens?.length) return;

    const { data: hist } = await this.db
      .from("market_snapshots")
      .select("mint,ts,price_usd,change_m5,volume_m5")
      .in("mint", tokens.map((t) => t.mint))
      .gte("ts", new Date(now - 3_600_000).toISOString())
      .order("ts", { ascending: true })
      .limit(10_000);
    const byMint = new Map<string, HistoryPoint[]>();
    for (const h of hist ?? []) {
      const arr = byMint.get(h.mint as string) ?? [];
      arr.push({ ts: h.ts as string, priceUsd: h.price_usd as number | null, changeM5: h.change_m5 as number | null, volumeM5: h.volume_m5 as number | null });
      byMint.set(h.mint as string, arr);
    }

    const analyzed = tokens.map((row) => {
      const t = toState(row);
      const f = computeFeatures(t, byMint.get(t.mint) ?? [], now);
      return { row, t, f, pre: scoreOpportunity(f) };
    });
    this.stats.analyzed += analyzed.length;

    // Record the noteworthy analyses (score ≥ 50) so rejected setups can be audited later.
    const notable = analyzed.filter((a) => a.pre.score >= RECORD_MIN_SCORE).sort((a, b) => b.pre.score - a.pre.score);
    const toQuote = notable.filter((a) => a.pre.tier === "strong").slice(0, MAX_QUOTED_PER_CYCLE);
    const owner = await this.owner();

    for (const a of notable.filter((x) => !toQuote.includes(x))) {
      await this.db.from("opportunities").insert({
        user_id: owner,
        mint: a.t.mint,
        symbol: a.row.symbol,
        score: a.pre.score,
        tier: a.pre.tier,
        features: { ...a.f, components: a.pre.components, penalties: a.pre.penalties },
        decision: "rejected",
        reasons: [`score ${a.pre.score} abaixo de 75 (forte)`],
      });
      this.stats.recorded++;
    }

    for (const a of toQuote) {
      const t0 = Date.now();
      this.stats.strong++;
      await this.event("hunter", "opportunity.found", a.row.symbol ?? a.t.mint, { mint: a.t.mint, score: a.pre.score, components: a.pre.components });
      const reasons: string[] = [];
      let decision: "entered" | "rejected" | "vetoed" = "vetoed";
      let finalScore = a.pre.score;
      let sizeUsd = 0;
      let rt: Awaited<ReturnType<Jupiter["roundTrip"]>> | null = null;
      let aiView: Awaited<ReturnType<Analyst["assess"]>> = null;

      const pre = preQuoteVetoes(a.t.mint, a.f, portfolio, limits);
      const stopDistance = initialStopDistance(a.f.sigma1m);
      if (pre.length) {
        reasons.push(...pre);
        await this.event("risk_guardian", "veto.raised", a.row.symbol, { mint: a.t.mint, reasons: pre });
      } else {
        sizeUsd = positionSize(portfolio, limits, a.f.liquidityUsd ?? 0, stopDistance);
        if (sizeUsd < 1) {
          reasons.push("tamanho calculado abaixo de US$ 1");
          await this.event("risk_guardian", "veto.raised", a.row.symbol, { mint: a.t.mint, reasons });
        } else {
          try {
            rt = await this.jupiter.roundTrip(a.t.mint, sizeUsd);
          } catch (e) {
            reasons.push(`Jupiter: ${(e as Error).message}`);
          }
          const f2 = computeFeatures(a.t, byMint.get(a.t.mint) ?? [], now, rt?.cost ?? null);
          const final = scoreOpportunity(f2);
          finalScore = final.score;
          const post = postQuoteVetoes(rt?.cost ?? null, limits);
          if (post.length) {
            reasons.push(...post);
            await this.event("risk_guardian", "veto.raised", a.row.symbol, { mint: a.t.mint, reasons: post, round_trip_cost: rt?.cost ?? null });
          } else if (final.tier !== "strong") {
            decision = "rejected";
            reasons.push(`score caiu para ${final.score} com o custo real de saída`);
          } else {
            await this.event("risk_guardian", "vote.cast", a.row.symbol, { mint: a.t.mint, vote: "aprovado", size_usd: sizeUsd, round_trip_cost: rt!.cost });
            aiView = await this.ai.assess({
              token: a.row.symbol,
              liquidez_usd: a.f.liquidityUsd,
              variacao_5m_pct: a.f.m5,
              variacao_1h_pct: a.f.h1,
              aceleracao_pp: a.f.accel,
              volume_relativo_5m: a.f.volRel,
              proporcao_compras_5m: a.f.buyRatio,
              transacoes_5m: a.f.trades5m,
              extensao_sobre_media_1h: a.f.extension,
              volatilidade_1m: a.f.sigma1m,
              risco_rugcheck: a.f.riskLevel,
              custo_ida_volta: rt!.cost,
              score: final.score,
            });
            if (aiView) await this.event("market_intelligence", "vote.cast", a.row.symbol, { mint: a.t.mint, ...aiView, model: this.ai.model });
            if (aiView && aiView.verdict === "contra" && aiView.confidence >= 0.7) {
              decision = "rejected";
              reasons.push(`Market Intelligence contra (${Math.round(aiView.confidence * 100)}%): ${aiView.thesis.slice(0, 160)}`);
            } else {
              decision = "entered";
            }
          }
        }
      }

      const { data: opp } = await this.db
        .from("opportunities")
        .insert({
          user_id: owner,
          mint: a.t.mint,
          symbol: a.row.symbol,
          score: finalScore,
          tier: finalScore >= 75 ? "strong" : finalScore >= 60 ? "moderate" : "rejected",
          features: { ...a.f, components: a.pre.components, penalties: a.pre.penalties },
          decision,
          reasons,
          analysis_ms: Date.now() - t0,
          ai: aiView,
          size_usd: sizeUsd || null,
          round_trip_cost: rt?.cost ?? null,
        })
        .select("id")
        .single();
      this.stats.recorded++;
      await this.event("titan_core", "decision", a.row.symbol, { mint: a.t.mint, decision, reasons, score: finalScore });

      if (decision === "entered" && rt) {
        await this.openPaper(a, rt, sizeUsd, stopDistance, finalScore, opp?.id as string | undefined, aiView?.thesis ?? null);
        portfolio.openMints.add(a.t.mint);
        portfolio.openPositions++;
        portfolio.openCostUsd += sizeUsd;
        portfolio.availableUsd -= sizeUsd;
      }
    }
    this.stats.lastCycleAt = new Date().toISOString();
    this.stats.lastCycleMs = Date.now() - started;
  }

  private async openPaper(
    a: { row: Record<string, unknown>; t: TokenState; f: ReturnType<typeof computeFeatures> },
    rt: { cost: number; tokenAtomic: string; buy: { router: string | null }; sellUsd: number },
    sizeUsd: number,
    stopDistance: number,
    score: number,
    opportunityId: string | undefined,
    aiThesis: string | null,
  ) {
    const owner = await this.owner();
    const reason = `score ${score}; momentum 1h ${fmtPct(a.f.h1)}, 5m ${fmtPct(a.f.m5)}; compras ${a.f.buyRatio != null ? Math.round(a.f.buyRatio * 100) : "?"}%; custo ida e volta ${(rt.cost * 100).toFixed(1)}%`;
    const { data: pos, error } = await this.db
      .from("positions")
      .insert({
        user_id: owner,
        mode: "paper",
        mint: a.t.mint,
        symbol: a.row.symbol,
        status: "open",
        qty: rt.tokenAtomic,
        avg_entry_usd: a.t.priceUsd,
        cost_usd: sizeUsd,
        cost_basis_usd: sizeUsd,
        fees_usd: PAPER_FEE_PER_SWAP_USD,
        realized_pnl_usd: -PAPER_FEE_PER_SWAP_USD,
        entry_score: score,
        entry_liquidity_usd: a.f.liquidityUsd,
        stop_distance: stopDistance,
        last_value_usd: rt.sellUsd,
        peak_value_usd: rt.sellUsd,
        trough_value_usd: rt.sellUsd,
        peak_volume_m5: a.t.volumeM5,
        entry_risk_level: a.t.riskLevel,
        entry_reason: aiThesis ? `${reason}. IA: ${aiThesis.slice(0, 200)}` : reason,
        opportunity_id: opportunityId ?? null,
        last_check_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (error || !pos) {
      this.log("error", "falha ao abrir posição paper", { error: error?.message });
      return;
    }
    await this.db.from("orders").insert({
      user_id: owner,
      position_id: pos.id,
      idempotency_key: `paper-buy-${pos.id}`,
      mode: "paper",
      side: "buy",
      mint: a.t.mint,
      amount_in: sizeUsd,
      expected_out: rt.tokenAtomic,
      actual_out: rt.tokenAtomic,
      fee_usd: PAPER_FEE_PER_SWAP_USD,
      status: "finalized",
      finalized_at: new Date().toISOString(),
      reason,
    });
    this.stats.enteredToday++;
    await this.alert("info", "PAPER_BUY", "PAPER · ENTRADA SIMULADA", `${a.row.symbol ?? a.t.mint.slice(0, 6)}: US$ ${sizeUsd.toFixed(2)} a preço de cotação real. ${reason}.`, {
      mode: "paper",
      mint: a.t.mint,
      size_usd: sizeUsd,
    });
    this.log("info", "posição paper aberta", { symbol: a.row.symbol, size_usd: sizeUsd, score });
  }

  // ------------------------------------------------------------------ manage
  /** Runs even with the bot stopped: STOP blocks new entries, never protection of open positions. */
  async manage() {
    const { data: positions } = await this.db.from("positions").select("*").eq("mode", "paper").eq("status", "open");
    this.openPositions = positions?.length ?? 0;
    if (!positions?.length) return;
    const { data: tokens } = await this.db
      .from("tokens")
      .select("mint,symbol,price_usd,liquidity_usd,volume_m5,volume_h1,buys_m5,sells_m5,change_m5,change_h1,market_cap_usd,snapshot_at,risk_level,risk_checked_at")
      .in("mint", positions.map((p) => p.mint));
    const tokenBy = new Map((tokens ?? []).map((t) => [t.mint as string, toState(t)]));
    const now = Date.now();

    for (const p of positions) {
      const t = tokenBy.get(p.mint as string);
      if (!t) continue;
      let value: number;
      try {
        value = (await this.jupiter.sellValueUsd(p.mint as string, toAtomic(p.qty))).usd;
      } catch (e) {
        this.log("warn", "sem cotação de saída para posição paper", { symbol: p.symbol, error: (e as Error).message });
        continue;
      }
      const sellsDominant = (t.sellsM5 ?? 0) > (t.buysM5 ?? 0) ? Number(p.sells_dominant_count) + 1 : 0;
      const open: OpenPosition = {
        costBasisUsd: Number(p.cost_basis_usd),
        peakValueUsd: Math.max(Number(p.peak_value_usd ?? 0), value),
        partials: Number(p.partials),
        entryLiquidityUsd: Number(p.entry_liquidity_usd ?? 0),
        peakVolumeM5: Math.max(Number(p.peak_volume_m5 ?? 0), t.volumeM5 ?? 0),
        sellsDominantCount: sellsDominant,
        openedAt: p.opened_at as string,
        stopDistance: Number(p.stop_distance ?? 0.15),
        entryRiskLevel: (p.entry_risk_level as TokenState["riskLevel"]) ?? null,
      };
      const d = evaluateExit(open, value, t, now);
      await this.db
        .from("positions")
        .update({
          last_value_usd: value,
          peak_value_usd: open.peakValueUsd,
          trough_value_usd: Math.min(Number(p.trough_value_usd ?? value), value),
          peak_volume_m5: open.peakVolumeM5,
          sells_dominant_count: sellsDominant,
          stop_price_usd: t.priceUsd != null ? t.priceUsd * (1 + d.stopRet) * (Number(p.cost_basis_usd) / value) : null,
          last_check_at: new Date().toISOString(),
        })
        .eq("id", p.id);
      if (d.action === "hold") continue;
      await this.sellPaper(p, t, d.action === "exit" ? 1 : d.fraction, d.reason);
    }
  }

  private async sellPaper(p: Record<string, unknown>, t: TokenState, fraction: number, reason: string) {
    const owner = await this.owner();
    const qty = toAtomic(p.qty);
    const sellQty = fraction >= 1 ? qty : fractionOf(qty, fraction);
    let usd: number;
    try {
      usd = (await this.jupiter.sellValueUsd(t.mint, sellQty)).usd;
    } catch (e) {
      this.log("warn", "venda paper sem cotação; nova tentativa no próximo ciclo", { symbol: p.symbol, error: (e as Error).message });
      return;
    }
    const basisSold = Number(p.cost_basis_usd) * fraction;
    const realized = usd - basisSold - PAPER_FEE_PER_SWAP_USD;
    const full = fraction >= 1;
    const remainingQty = full ? "0" : (BigInt(qty) - BigInt(sellQty)).toString();
    const totalRealized = Number(p.realized_pnl_usd ?? 0) + realized;

    await this.db.from("orders").insert({
      user_id: owner,
      position_id: p.id,
      idempotency_key: `paper-sell-${p.id}-${Number(p.partials)}-${full ? "final" : "partial"}`,
      mode: "paper",
      side: "sell",
      mint: t.mint,
      amount_in: sellQty,
      expected_out: usd,
      actual_out: usd,
      fee_usd: PAPER_FEE_PER_SWAP_USD,
      status: "finalized",
      finalized_at: new Date().toISOString(),
      realized_pnl_usd: realized,
      reason,
    });
    await this.db
      .from("positions")
      .update({
        qty: remainingQty,
        cost_basis_usd: Number(p.cost_basis_usd) - basisSold,
        realized_pnl_usd: totalRealized,
        fees_usd: Number(p.fees_usd ?? 0) + PAPER_FEE_PER_SWAP_USD,
        partials: full ? Number(p.partials) : Number(p.partials) + 1,
        ...(full
          ? { status: "closed", closed_at: new Date().toISOString(), exit_reason: reason, last_value_usd: 0, peak_value_usd: 0 }
          : { peak_value_usd: Number(p.peak_value_usd ?? 0) * (1 - fraction), last_value_usd: Number(p.last_value_usd ?? 0) * (1 - fraction) }),
      })
      .eq("id", p.id);

    const label = p.symbol ?? t.mint.slice(0, 6);
    await this.alert(
      realized >= 0 ? "info" : "warning",
      full ? "PAPER_SELL" : "PAPER_PARTIAL",
      full ? "PAPER · SAÍDA SIMULADA" : "PAPER · REALIZAÇÃO PARCIAL SIMULADA",
      `${label}: ${reason}. Resultado simulado desta venda: ${realized >= 0 ? "+" : ""}US$ ${realized.toFixed(2)}.`,
      { mode: "paper", mint: t.mint, realized_usd_paper: realized },
    );
    this.log("info", full ? "posição paper encerrada" : "realização parcial paper", { symbol: label, realized, reason });

    if (full) {
      // Reporter explanation, off the critical path.
      void this.ai
        .explainExit({
          token: label,
          motivo_entrada: p.entry_reason,
          motivo_saida: reason,
          custo_usd: Number(p.cost_usd),
          resultado_liquido_usd: Number(totalRealized.toFixed(2)),
          aberta_em: p.opened_at,
          parciais: p.partials,
        })
        .then(async (summary) => {
          if (summary) await this.db.from("positions").update({ exit_detail: { ai_summary: summary, model: this.ai.model } }).eq("id", p.id);
        });
    }
  }
}

function toState(r: Record<string, unknown>): TokenState {
  const n = (k: string) => (r[k] == null ? null : Number(r[k]));
  return {
    mint: r.mint as string,
    priceUsd: n("price_usd"),
    liquidityUsd: n("liquidity_usd"),
    volumeM5: n("volume_m5"),
    volumeH1: n("volume_h1"),
    buysM5: n("buys_m5"),
    sellsM5: n("sells_m5"),
    changeM5: n("change_m5"),
    changeH1: n("change_h1"),
    marketCapUsd: n("market_cap_usd"),
    snapshotAt: (r.snapshot_at as string) ?? null,
    riskLevel: (r.risk_level as TokenState["riskLevel"]) ?? null,
    riskCheckedAt: (r.risk_checked_at as string) ?? null,
  };
}

/** numeric column → integer string, safe for BigInt even if PostgREST returned a JS number. */
function toAtomic(v: unknown): string {
  if (typeof v === "string") return v.split(".")[0] || "0";
  const n = Number(v);
  return Number.isFinite(n) ? BigInt(Math.floor(n)).toString() : "0";
}

function fmtPct(v: number | null) {
  return v == null ? "?" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
}

/** Midnight in São Paulo (UTC−3, no DST) as a Date. */
function startOfDayBrt() {
  const now = new Date();
  const brt = new Date(now.getTime() - 3 * 3_600_000);
  return new Date(Date.UTC(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate()) + 3 * 3_600_000);
}
