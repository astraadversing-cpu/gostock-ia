// TITAN Core — paper (Stage 4) and real execution (Stage 6).
// Hunter proposes, Market Intelligence (AI) may argue against, Risk Guardian may veto, Core decides.
// Every vote is written to agent_events. Paper fills use real Jupiter quotes. Real fills come from
// finalized on-chain transactions signed by the Executor; the AI never touches keys or funds.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  computeFeatures,
  evaluateExit,
  initialStopDistance,
  positionSize,
  postQuoteVetoes,
  preQuoteVetoes,
  scoreOpportunity,
  STRONG_SCORE,
  FULL_SIZE_SCORE,
  convictionMultiplier,
  brlTargetsUsd,
  refundableRentUsd,
  effectiveRisk,
  inCooldown,
  EXIT_COOLDOWN,
  type HistoryPoint,
  type Limits,
  type OpenPosition,
  type PortfolioState,
  type TokenState,
  PUMP_RULES,
  PUMP_EXIT,
  CHOP_EXIT,
  choppiness,
  type ValueSample,
  evaluatePumpExit,
  pumpProfitCapUsd,
  pumpProfitTargetUsd,
} from "@gostock/core";
import type { EntryRoom } from "./pump.ts";
import { Analyst } from "./ai.ts";
import { Jupiter, USDC_MINT, fractionOf } from "./jupiter.ts";
import { isUrgentExit, type Executor, type SwapFill } from "./executor.ts";
import type { WalletService } from "./wallet.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

const PAPER_FEE_PER_SWAP_USD = 0.02; // estimated network + priority fee per swap (quotes exclude it)
const RECORD_MIN_SCORE = 50;
const TOKEN_COLS = "mint,symbol,pair_created_at,price_usd,liquidity_usd,volume_m5,volume_h1,buys_m5,sells_m5,change_m5,change_h1,market_cap_usd,snapshot_at,risk_level,risk_checked_at,risk_flags";
/** Filter lab: candidates at or above this score get their price followed for 60 min. */
const TRACK_MIN_SCORE = 65; // below this an analysis is counted, not stored
const MAX_QUOTED_PER_CYCLE = 3;
/** Hard cap per real trade in this phase, regardless of settings. */
export const REAL_MAX_TRADE_USD = 10;
/** SOL kept available for network fees; below it no new real entries. */
const MIN_SOL_FOR_FEES = 0.008;
const APPROVAL_WINDOW_MS = 90_000;
const MAX_EXIT_FAILURES = 5;
/** manage() cycles in a row without a sell quote before an emergency exit is attempted anyway. */
const EMERGENCY_QUOTE_MISSES = 3;
/** Below this pool liquidity a position whose exit got stuck is written off as a loss. */
const WRITE_OFF_MAX_LIQUIDITY_USD = 1_000;
/** Leftover tokens worth less than this are burned when their account is closed. */
const DUST_USD = 0.05;

type RealMode = "assisted" | "autonomous";
const PUMP_EXIT_STOP = -0.2;

/** Sala Pump exits (R$ 10 target, stop −20%, 90 min) in the main room's decision shape. */
function pumpStyleExit(o: OpenPosition, value: number, now: number, usdBrl: number | null, hist: ValueSample[]): ReturnType<typeof evaluateExit> {
  const chop = { ...choppiness(hist, now), minNetUsd: pumpProfitCapUsd(usdBrl) * (CHOP_EXIT.minNetBrl / PUMP_EXIT.profitCapBrl) };
  const d = evaluatePumpExit({ costBasisUsd: o.costBasisUsd, partials: 0, peakValueUsd: o.peakValueUsd, realizedUsd: o.realizedUsd ?? 0, openedAt: o.openedAt }, value, now, pumpProfitTargetUsd(usdBrl), pumpProfitCapUsd(usdBrl), PUMP_EXIT, chop);
  if (d.action === "hold") return { action: "hold", stopRet: PUMP_EXIT_STOP };
  if (d.action === "partial") return { action: "partial", fraction: d.fraction, reason: d.reason, stopRet: PUMP_EXIT_STOP };
  return { action: "exit", reason: d.reason, stopRet: PUMP_EXIT_STOP };
}
interface EntryPlan {
  mint: string;
  symbol: string | null;
  sizeUsd: number;
  score: number;
  stopDistance: number;
  liquidityUsd: number | null;
  volumeM5: number | null;
  riskLevel: TokenState["riskLevel"];
  priceUsd: number | null;
  reason: string;
  aiThesis: string | null;
  opportunityId: string | null;
  quotedTokenAtomic: string;
  quotedSellUsd: number;
  roundTripCost: number;
  lpUnlocked?: boolean;
  /** Copy trading: wallet of the trader this entry copies. */
  copiedFrom?: string | null;
}

export interface HunterStats {
  /** Latest line of reasoning of the main room (same analysis as the Sala Pump). */
  thought?: { at: string; text: string } | null;
  analyzed: number;
  recorded: number;
  strong: number;
  enteredToday: number;
  lastCycleAt: string | null;
  lastCycleMs: number | null;
  /** Why real entries are currently blocked (null = not blocked or paper mode). */
  blocked: string | null;
}

export class Titan {
  stats: HunterStats = { analyzed: 0, recorded: 0, strong: 0, enteredToday: 0, lastCycleAt: null, lastCycleMs: null, blocked: null };
  openPositions = 0;
  executing = 0;
  private peakEquity = 0;
  private peakRealEquity = 0;
  private ownerId: string | null = null;
  private busyPositions = new Set<string>();
  private exitFailures = new Map<string, number>();
  /** Consecutive manage() cycles without a Jupiter sell quote, per real position. */
  private quoteFailures = new Map<string, number>();
  private lastTracked = new Map<string, number>();
  /** Recent sell values per open position (for the "oscillating too much" exit). */
  private valueSamples = new Map<string, ValueSample[]>();
  /** Smart-money context (information only) and a direct price lookup for untracked tokens. */
  smartBuyers: ((minutes: number) => Promise<Map<string, number>>) | null = null;
  priceFallback: ((mints: string[]) => Promise<Map<string, number>>) | null = null;
  /** USD-BRL quote set by the engine (for the R$ 5 / R$ 10 profit target). */
  usdBrl: number | null = null;
  /** Rendimento: frees USDC from the interest vault before a buy (null = no vault). */
  ensureLiquid: ((usd: number, why: string) => Promise<boolean>) | null = null;

  constructor(
    private readonly db: SupabaseClient,
    private readonly jupiter: Jupiter,
    private readonly ai: Analyst,
    private readonly log: Log,
    private readonly exec: Executor | null = null,
    private readonly wallet: WalletService | null = null,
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
      cooldownMints: await this.cooldownMints(true),
      realizedTodayUsd: (today ?? []).reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0),
      peakEquityUsd: this.peakEquity,
    };
  }

  // ------------------------------------------------------------------ main room = Sala Pump rules
  /**
   * Owner rule (dez/2026): the main room uses exactly the Sala Pump's analysis and exits (study of the pool
   * growth, ≥ 55% conservative chance, R$ 10 target, stop −20%, 90 min), with its own wallet and books.
   * The old score-based Hunter and copy trading are off. One coin at a time across both rooms.
   */
  pumpStyleRoom(): EntryRoom {
    return {
      key: "main",
      label: "Sala inicial",
      block: async () => {
        const s = await this.settings();
        if (!s?.trading_enabled) return "robô desligado";
        if (s.mode === "paper") return "modo simulação";
        const b = await this.realBlock(s);
        await this.noteBlock(b);
        if (b) return b;
        const p = await this.realPortfolio();
        if (p.openPositions >= PUMP_RULES.maxOpen) return `${p.openPositions} posições abertas (máximo ${PUMP_RULES.maxOpen})`;
        if (p.availableUsd < PUMP_RULES.minTradeUsd) return `saldo livre abaixo de US$ ${PUMP_RULES.minTradeUsd}`;
        const startOfDay = p.equityUsd - p.realizedTodayUsd;
        if (p.realizedTodayUsd < 0 && -p.realizedTodayUsd >= PUMP_RULES.dailyLossPct * startOfDay) {
          // The owner can release the daily-loss pause for the current day (app_config main_loss_guard_off_day = YYYY-MM-DD, BRT).
          const { data: o } = await this.db.from("app_config").select("value").eq("key", "main_loss_guard_off_day").maybeSingle();
          const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
          if (o?.value !== today) return `perda do dia passou de ${Math.round(PUMP_RULES.dailyLossPct * 100)}% (volta amanhã)`;
        }
        return null;
      },
      portfolio: async () => {
        const p = await this.realPortfolio();
        return { free: Math.max(0, p.availableUsd), equity: p.equityUsd, openMints: p.openMints };
      },
      recentlyTraded: async (mint, since) => {
        const { data } = await this.db.from("positions").select("cost_usd,realized_pnl_usd,closed_at").neq("mode", "paper").eq("mint", mint).eq("status", "closed").gte("closed_at", since);
        const now = Date.now();
        return (data ?? []).some((r) => r.closed_at && inCooldown(r.closed_at as string, Number(r.realized_pnl_usd ?? 0), Number(r.cost_usd ?? 0), now));
      },
      record: async (c) => {
        this.stats.analyzed++;
        const { data } = await this.db
          .from("opportunities")
          .insert({
            user_id: await this.owner(),
            mint: c.mint,
            symbol: c.symbol,
            score: c.scorePct ?? 0,
            tier: c.decision === "entered" ? "strong" : "rejected",
            features: c.features,
            decision: c.decision,
            reasons: c.reasons,
            analysis_ms: c.analysisMs,
            ai: c.ai,
            size_usd: c.sizeUsd,
            round_trip_cost: c.roundTripCost,
          })
          .select("id")
          .single();
        this.stats.recorded++;
        return (data?.id as string) ?? null;
      },
      buy: async (b) => {
        const s = await this.settings();
        const plan: EntryPlan = {
          mint: b.mint,
          symbol: b.symbol,
          sizeUsd: b.size,
          score: b.score,
          stopDistance: -PUMP_EXIT_STOP,
          liquidityUsd: b.liquidity,
          volumeM5: b.volumeM5,
          riskLevel: (b.riskLevel as TokenState["riskLevel"]) ?? null,
          priceUsd: b.priceUsd,
          reason: b.reason,
          aiThesis: b.aiThesis,
          opportunityId: b.candidateId,
          quotedTokenAtomic: b.quotedTokenAtomic,
          quotedSellUsd: b.quotedSellUsd,
          roundTripCost: b.roundTripCost,
        };
        if (s?.mode === "assisted") await this.requestApproval(plan);
        else await this.openReal(plan, "autonomous", null);
      },
      note: (text) => {
        this.stats.thought = { at: new Date().toISOString(), text: text.slice(0, 300) };
        this.stats.lastCycleAt = new Date().toISOString();
      },
    };
  }

  // ------------------------------------------------------------------ hunt (old score-based Hunter, off since dez/2026)
  async hunt() {
    const started = Date.now();
    await this.expireApprovals();
    const s = await this.settings();
    if (!s || !s.trading_enabled) return;
    const real = s.mode !== "paper";
    let limits = this.limits(s);
    let portfolio: PortfolioState;
    if (real) {
      const block = await this.realBlock(s);
      await this.noteBlock(block);
      if (block) return;
      limits = { ...limits, maxPerTradeUsd: Math.min(limits.maxPerTradeUsd, REAL_MAX_TRADE_USD) };
      portfolio = await this.realPortfolio();
    } else {
      this.stats.blocked = null;
      portfolio = await this.portfolio(Number(s.paper_capital_usd));
    }
    const now = Date.now();

    const { data: tokens } = await this.db
      .from("tokens")
      .select(TOKEN_COLS)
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
    const smart = this.smartBuyers ? await this.smartBuyers(15).catch(() => new Map<string, number>()) : new Map<string, number>();

    // Record the noteworthy analyses (score ≥ 50) so rejected setups can be audited later.
    const notable = analyzed.filter((a) => a.pre.score >= RECORD_MIN_SCORE).sort((a, b) => b.pre.score - a.pre.score);
    const toQuote = notable.filter((a) => a.pre.tier === "strong").slice(0, MAX_QUOTED_PER_CYCLE);
    const owner = await this.owner();

    for (const a of notable.filter((x) => !toQuote.includes(x))) {
      const { data: rej } = await this.db.from("opportunities").insert({
        user_id: owner,
        mint: a.t.mint,
        symbol: a.row.symbol,
        score: a.pre.score,
        tier: a.pre.tier,
        features: { ...a.f, components: a.pre.components, penalties: a.pre.penalties, smartBuyers15m: smart.get(a.t.mint) ?? 0 },
        decision: "rejected",
        reasons: [`score ${a.pre.score} abaixo de ${STRONG_SCORE} (forte)`],
      }).select("id").single();
      this.stats.recorded++;
      if (a.pre.score >= TRACK_MIN_SCORE) await this.track(rej?.id as string | undefined, a, a.pre.score, "rejected", [`score ${a.pre.score}`]);
    }

    for (const a of toQuote) {
      const t0 = Date.now();
      this.stats.strong++;
      await this.event("hunter", "opportunity.found", a.row.symbol ?? a.t.mint, { mint: a.t.mint, score: a.pre.score, components: a.pre.components });
      const reasons: string[] = [];
      let decision: "entered" | "attempted" | "failed" | "rejected" | "vetoed" = "vetoed";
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
        // Conviction: half size for scores below 75 or unlocked LP.
        sizeUsd = Math.floor(sizeUsd * convictionMultiplier(a.pre.score, a.f.lpUnlocked) * 100) / 100;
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
              risco_rugcheck: a.f.lpUnlocked ? "liquidez desbloqueada (sem sinais de concentração de holders)" : a.f.riskLevel,
              custo_ida_volta: rt!.cost,
              carteiras_smart_money_compraram_15min: smart.get(a.t.mint) ?? 0,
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
          tier: finalScore >= STRONG_SCORE ? "strong" : finalScore >= 60 ? "moderate" : "rejected",
          features: { ...a.f, components: a.pre.components, penalties: a.pre.penalties, smartBuyers15m: smart.get(a.t.mint) ?? 0 },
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
      await this.track(opp?.id as string | undefined, a, finalScore, decision, reasons);

      if (decision === "entered" && rt) {
        if (!real) {
          await this.openPaper(a, rt, sizeUsd, stopDistance, finalScore, opp?.id as string | undefined, aiView?.thesis ?? null);
        } else {
          const plan: EntryPlan = {
            mint: a.t.mint,
            symbol: (a.row.symbol as string) ?? null,
            sizeUsd,
            score: finalScore,
            stopDistance,
            liquidityUsd: a.f.liquidityUsd,
            volumeM5: a.t.volumeM5,
            riskLevel: a.t.riskLevel,
            priceUsd: a.t.priceUsd,
            reason: entryReason(finalScore, a.f, rt.cost) + sizeNote(a.pre.score, a.f.lpUnlocked),
            aiThesis: aiView?.thesis ?? null,
            opportunityId: (opp?.id as string) ?? null,
            quotedTokenAtomic: rt.tokenAtomic,
            quotedSellUsd: rt.sellUsd,
            roundTripCost: rt.cost,
            lpUnlocked: a.f.lpUnlocked,
          };
          if (s.mode === "assisted") await this.requestApproval(plan);
          else await this.openReal(plan, "autonomous", null);
        }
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
    const reason = entryReason(score, a.f, rt.cost) + sizeNote(score, a.f.lpUnlocked);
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
        entry_lp_unlocked: a.f.lpUnlocked,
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

  // ------------------------------------------------------------------ copy trading
  /** Fresh token data for a copy (set by the engine: DexScreener + RugCheck right now). */
  refreshToken: ((mint: string) => Promise<boolean>) | null = null;
  private copyInFlight = new Set<string>();
  copyStats = { copied: 0, skipped: 0, lastSkip: null as string | null, lastLatencyMs: null as number | null };

  /**
   * Owner request (dez/2026): a copied top trader bought `mint` → buy it too, as fast as possible.
   * Safety filters still apply (real money unlocked, limits, RugCheck, locked liquidity, minimum liquidity,
   * quarantine, a real sell quote); the score/momentum filters and the AI opinion are skipped for speed.
   */
  async copyBuy(e: { wallet: string; name: string | null; mint: string; signature: string; detectedMs: number }) {
    if (this.copyInFlight.has(e.mint)) return;
    this.copyInFlight.add(e.mint);
    const who = e.name ?? `${e.wallet.slice(0, 4)}…${e.wallet.slice(-4)}`;
    const skip = async (reason: string, extra: Record<string, unknown> = {}) => {
      this.copyStats.skipped++;
      this.copyStats.lastSkip = `${who}: ${reason}`;
      await this.event("copy_trader", "copy.skipped", e.mint, { wallet: e.wallet, reason, signature: e.signature, ...extra });
    };
    try {
      const s = await this.settings();
      if (!s?.trading_enabled) return void (await skip("bot parado"));
      if (s.mode === "paper") return void (await skip("modo simulação"));
      const block = await this.realBlock(s);
      if (block) return void (await skip(block));
      const limits = { ...this.limits(s), maxPerTradeUsd: Math.min(this.limits(s).maxPerTradeUsd, REAL_MAX_TRADE_USD) };
      const [portfolio, fresh] = await Promise.all([this.realPortfolio(), this.refreshToken ? this.refreshToken(e.mint) : Promise.resolve(false)]);
      if (!fresh) return void (await skip("token sem dados de mercado"));
      const { data: row } = await this.db.from("tokens").select(TOKEN_COLS).eq("mint", e.mint).single();
      if (!row) return void (await skip("token sem dados de mercado"));
      const t = toState(row);
      const now = Date.now();
      const f = computeFeatures(t, [], now);
      const reasons = preQuoteVetoes(e.mint, f, portfolio, limits).filter((r) => !r.startsWith("preço mais de"));
      // Big wallets also move staked SOL and stablecoins (e.g. bbSOL → SOL). That is not a memecoin trade.
      if (isNotMemecoin(e.mint, (row.symbol as string) ?? null, t.priceUsd, this.wallet?.solUsd ?? null)) reasons.unshift("token de staking ou estável, não é memecoin");
      const stopDistance = initialStopDistance(null);
      // Unlocked LP (only big, older pools get past the veto): half size, like the Hunter's own entries.
      const sizeUsd = reasons.length ? 0 : Math.floor(positionSize(portfolio, limits, f.liquidityUsd ?? 0, stopDistance) * (f.lpUnlocked ? 0.5 : 1) * 100) / 100;
      if (!reasons.length && sizeUsd < 1) reasons.push("tamanho de posição abaixo de US$ 1");
      let rt: Awaited<ReturnType<Jupiter["roundTrip"]>> | null = null;
      if (!reasons.length) {
        try {
          rt = await this.jupiter.roundTrip(e.mint, sizeUsd, true);
          reasons.push(...postQuoteVetoes(rt.cost, limits));
        } catch (err) {
          reasons.push(`Jupiter: ${(err as Error).message}`);
        }
      }
      const symbol = (row.symbol as string) ?? null;
      const { data: opp } = await this.db
        .from("opportunities")
        .insert({
          user_id: await this.owner(),
          mint: e.mint,
          symbol,
          score: 0,
          tier: "strong",
          features: { ...f, copy: { wallet: e.wallet, name: e.name, signature: e.signature } },
          decision: reasons.length ? "vetoed" : "entered",
          reasons: reasons.length ? reasons : [`cópia de ${who}`],
          size_usd: reasons.length ? null : sizeUsd,
          round_trip_cost: rt?.cost ?? null,
        })
        .select("id")
        .single();
      if (reasons.length) return void (await skip(reasons[0]!, { reasons }));
      const plan: EntryPlan = {
        mint: e.mint,
        symbol,
        sizeUsd,
        score: 0,
        stopDistance,
        liquidityUsd: f.liquidityUsd,
        volumeM5: t.volumeM5,
        riskLevel: t.riskLevel,
        priceUsd: t.priceUsd,
        reason: `cópia de ${who} (top lucro 90 dias); custo ida e volta ${((rt!.cost ?? 0) * 100).toFixed(1)}%`,
        aiThesis: null,
        opportunityId: (opp?.id as string) ?? null,
        quotedTokenAtomic: rt!.tokenAtomic,
        quotedSellUsd: rt!.sellUsd,
        roundTripCost: rt!.cost,
        lpUnlocked: f.lpUnlocked,
        copiedFrom: e.wallet,
      };
      this.copyStats.lastLatencyMs = Date.now() - e.detectedMs;
      if (s.mode === "assisted") await this.requestApproval(plan);
      else await this.openReal(plan, "autonomous", null);
      this.copyStats.copied++;
      this.log("info", "cópia executada", { trader: who, symbol, size_usd: sizeUsd, ms_since_detected: Date.now() - e.detectedMs });
    } catch (err) {
      await skip(`erro: ${(err as Error).message.slice(0, 120)}`);
    } finally {
      this.copyInFlight.delete(e.mint);
    }
  }

  /** A copied trader sold part of `mint`: sell the same share of our copy (everything from 90% up). */
  async copySell(e: { wallet: string; name: string | null; mint: string; fraction: number }) {
    if (e.fraction < 0.15) return; // small trims are noise for a position this size
    const { data: positions } = await this.db.from("positions").select("*").eq("status", "open").eq("mint", e.mint).eq("copied_from", e.wallet);
    if (!positions?.length) return;
    const { data: row } = await this.db.from("tokens").select(TOKEN_COLS).eq("mint", e.mint).maybeSingle();
    const t: TokenState = row ? toState(row) : ({ mint: e.mint } as TokenState);
    const who = e.name ?? `${e.wallet.slice(0, 4)}…${e.wallet.slice(-4)}`;
    const fraction = e.fraction >= 0.9 ? 1 : e.fraction;
    for (const p of positions) {
      if (p.mode === "paper") continue;
      await this.sellReal(p, t, fraction, `cópia: ${who} vendeu ${Math.round(e.fraction * 100)}% da posição`);
    }
  }

  // ------------------------------------------------------------------ manage
  /** Runs even with the bot stopped: STOP blocks new entries, never protection of open positions. */
  async manage() {
    await this.expireApprovals();
    const { data: positions } = await this.db.from("positions").select("*").eq("status", "open");
    this.openPositions = positions?.length ?? 0;
    if (!positions?.length) return;
    const { data: tokens } = await this.db
      .from("tokens")
      .select(TOKEN_COLS)
      .in("mint", positions.map((p) => p.mint));
    const tokenBy = new Map((tokens ?? []).map((t) => [t.mint as string, toState(t)]));
    const now = Date.now();

    for (const p of positions) {
      const t = tokenBy.get(p.mint as string);
      if (!t) continue;
      const isReal = p.mode !== "paper";
      if (isReal && (!this.exec || !this.wallet?.ready)) continue;
      if (this.busyPositions.has(p.id as string)) continue;
      let value: number;
      try {
        value = (await this.jupiter.sellValueUsd(p.mint as string, toAtomic(p.qty))).usd;
        this.quoteFailures.delete(p.id as string);
      } catch (e) {
        const misses = (this.quoteFailures.get(p.id as string) ?? 0) + 1;
        this.quoteFailures.set(p.id as string, misses);
        this.log("warn", "sem cotação de saída", { symbol: p.symbol, misses, error: (e as Error).message });
        // No quote usually means the pool is being drained. Don't sit blind: try to get out.
        const entryLiq = Number(p.entry_liquidity_usd ?? 0);
        const liqCollapsed = t.liquidityUsd != null && entryLiq > 0 && t.liquidityUsd < 0.8 * entryLiq;
        const turnedDanger = t.riskLevel === "danger" && p.entry_risk_level !== "danger";
        // Patrimônio shows only what can really be sold: a position without a sell quote is worth zero until a quote returns.
        // A single miss can be a Jupiter hiccup, so the value is zeroed from the second miss (or at once if the pool collapsed).
        if (isReal && (liqCollapsed || turnedDanger || misses >= 2) && Number(p.last_value_usd ?? 1) !== 0) {
          await this.db.from("positions").update({ last_value_usd: 0 }).eq("id", p.id);
        }
        if (isReal && (liqCollapsed || turnedDanger || misses >= EMERGENCY_QUOTE_MISSES)) {
          const why = liqCollapsed ? "liquidez caiu" : turnedDanger ? "RugCheck passou a apontar risco crítico" : `${misses} ciclos sem cotação`;
          if (misses === 1 || misses === EMERGENCY_QUOTE_MISSES) {
            await this.alert("warning", "EMERGENCY_EXIT", "SAÍDA DE EMERGÊNCIA", `${p.symbol ?? t.mint.slice(0, 6)}: sem cotação de venda na Jupiter (${why}). Tentando vender a posição inteira.`, { position_id: p.id });
          }
          await this.sellReal(p, t, 1, `saída de emergência: sem cotação (${why})`);
        }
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
        realizedUsd: Number(p.realized_pnl_usd ?? 0) + refundableRentUsd(p.fees_usd, p.rent_reclaimed_at),
        entryCostUsd: Number(p.cost_usd ?? 0),
        lpUnlocked: Boolean(p.entry_lp_unlocked),
        copied: Boolean(p.copied_from),
      };
      const hist = (this.valueSamples.get(p.id as string) ?? []).filter((x) => now - x.t <= 5 * 60_000);
      hist.push({ t: now, v: value });
      this.valueSamples.set(p.id as string, hist);
      const d = isReal ? pumpStyleExit(open, value, now, this.usdBrl, hist) : evaluateExit(open, value, t, now, brlTargetsUsd(this.usdBrl));
      if (d.action !== "hold") this.valueSamples.delete(p.id as string);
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
      const fraction = d.action === "exit" ? 1 : d.fraction;
      if (isReal) await this.sellReal({ ...p, last_value_usd: value, peak_value_usd: open.peakValueUsd }, t, fraction, d.reason);
      else await this.sellPaper(p, t, fraction, d.reason);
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
  // ------------------------------------------------------------------ real mode
  /** Null when real entries may proceed; otherwise the human-readable reason. */
  private async realBlock(s: Record<string, unknown>): Promise<string | null> {
    if (!s.real_trading_unlocked) return "dinheiro real não desbloqueado";
    if (!this.exec || !this.wallet) return "módulo de execução indisponível";
    if (!this.wallet.ready) return "carteira de trading indisponível (chave mestra)";
    if (this.wallet.reconciled !== true) return "aguardando reconciliação da carteira";
    const l = await this.wallet.ledger();
    if ((l["available:SOL"] ?? 0) < MIN_SOL_FOR_FEES) return `menos de ${MIN_SOL_FOR_FEES} SOL disponível para taxas de rede`;
    return null;
  }

  private blockSince = 0;
  private blockAlerted: string | null = null;

  /** Alerts only when a block persists 3+ min (a restart waiting for the first reconciliation is not news). */
  private async noteBlock(reason: string | null) {
    if (reason !== this.stats.blocked) this.blockSince = Date.now();
    this.stats.blocked = reason;
    if (!reason) {
      this.blockAlerted = null;
      return;
    }
    if (this.blockAlerted !== reason && Date.now() - this.blockSince >= 180_000) {
      this.blockAlerted = reason;
      await this.alert("warning", "CAPITAL_PROTECTION", "ENTRADAS REAIS EM ESPERA", `O bot está ligado em modo real, mas não abrirá posições: ${reason}.`, { reason });
      this.log("warn", "entradas reais bloqueadas", { reason });
    }
  }

  async realPortfolio(): Promise<PortfolioState> {
    const l = await this.wallet!.ledger();
    const [{ data: open }, { data: today }, { data: pending }] = await Promise.all([
      this.db.from("positions").select("mint,cost_basis_usd,last_value_usd").neq("mode", "paper").in("status", ["open", "closing", "exit_stuck"]),
      this.db.from("orders").select("realized_pnl_usd").neq("mode", "paper").eq("side", "sell").eq("status", "finalized").gte("created_at", startOfDayBrt().toISOString()),
      this.db.from("orders").select("mint,amount_in").eq("status", "awaiting_approval").gt("approval_expires_at", new Date().toISOString()),
    ]);
    const pendingUsd = (pending ?? []).reduce((a, r) => a + Number(r.amount_in), 0);
    // USDC earning interest counts as free capital: it is pulled back automatically before a buy.
    const earning = l["earn:USDC"] ?? 0;
    const available = (l["available:USDC"] ?? 0) + earning - pendingUsd;
    const openCost = (open ?? []).reduce((a, r) => a + Number(r.cost_basis_usd ?? 0), 0) + pendingUsd;
    const openValue = (open ?? []).reduce((a, r) => a + Number(r.last_value_usd ?? r.cost_basis_usd ?? 0), 0);
    const equity = (l["available:USDC"] ?? 0) + earning + openValue;
    this.peakRealEquity = Math.max(this.peakRealEquity || equity, equity);
    return {
      equityUsd: equity,
      availableUsd: available,
      openCostUsd: openCost,
      openPositions: (open?.length ?? 0) + (pending?.length ?? 0),
      openMints: new Set([...(open ?? []).map((o) => o.mint as string), ...(pending ?? []).map((o) => o.mint as string)]),
      cooldownMints: await this.cooldownMints(false),
      realizedTodayUsd: (today ?? []).reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0),
      peakEquityUsd: this.peakRealEquity,
    };
  }

  /** Tokens closed recently (same paper/real side) that may not be bought again yet. */
  private async cooldownMints(paper: boolean): Promise<Set<string>> {
    const since = new Date(Date.now() - Math.max(EXIT_COOLDOWN.afterSevereLossH, EXIT_COOLDOWN.afterProfitH) * 3_600_000).toISOString();
    let q = this.db.from("positions").select("mint,realized_pnl_usd,cost_usd,closed_at").eq("status", "closed").gte("closed_at", since);
    q = paper ? q.eq("mode", "paper") : q.neq("mode", "paper");
    const { data } = await q;
    const now = Date.now();
    return new Set((data ?? []).filter((r) => r.closed_at && inCooldown(r.closed_at as string, Number(r.realized_pnl_usd ?? 0), Number(r.cost_usd ?? 0), now)).map((r) => r.mint as string));
  }

  private async expireApprovals() {
    const { data } = await this.db
      .from("orders")
      .update({ status: "cancelled", error: "aprovação expirou (90 s)" })
      .eq("status", "awaiting_approval")
      .lt("approval_expires_at", new Date().toISOString())
      .select("id,quote");
    for (const o of data ?? []) {
      const oppId = (o.quote as Record<string, unknown> | null)?.opportunity_id;
      if (oppId) await this.db.from("opportunities").update({ decision: "expired" }).eq("id", oppId);
    }
  }

  /** Assisted mode: the entry waits for the owner's approval in the terminal. */
  private async requestApproval(plan: EntryPlan) {
    const owner = await this.owner();
    const expires = new Date(Date.now() + APPROVAL_WINDOW_MS);
    const { data: order, error } = await this.db
      .from("orders")
      .insert({
        user_id: owner,
        idempotency_key: `approval-${plan.opportunityId ?? crypto.randomUUID()}`,
        mode: "assisted",
        side: "buy",
        mint: plan.mint,
        amount_in: plan.sizeUsd,
        expected_out: plan.quotedTokenAtomic,
        status: "awaiting_approval",
        approval_expires_at: expires.toISOString(),
        reason: plan.reason,
        quote: { ...plan, kind: "entry_plan" },
      })
      .select("id")
      .single();
    if (error || !order) {
      this.log("error", "falha ao criar pedido de aprovação", { error: error?.message });
      return;
    }
    await this.alert("info", "APPROVAL_REQUIRED", "APROVAÇÃO NECESSÁRIA", `${plan.symbol ?? plan.mint.slice(0, 6)}: compra de US$ ${plan.sizeUsd.toFixed(2)} (score ${plan.score}). Aprove em até 90 s na tela Operações.`, {
      order_id: order.id,
      mint: plan.mint,
      size_usd: plan.sizeUsd,
    });
    await this.event("titan_core", "approval.requested", plan.symbol, { order_id: order.id, size_usd: plan.sizeUsd });
  }

  /** APPROVE_ORDER: re-checks everything with fresh data before spending. */
  async approve(orderId: string): Promise<{ ok: boolean; message: string }> {
    const { data: o } = await this.db.from("orders").select("*").eq("id", orderId).single();
    if (!o || o.status !== "awaiting_approval") return { ok: false, message: "ordem não está aguardando aprovação" };
    if (Date.parse(o.approval_expires_at as string) < Date.now()) return { ok: false, message: "aprovação expirada" };
    const s = await this.settings();
    if (!s?.trading_enabled || s.mode === "paper") {
      await this.db.from("orders").update({ status: "cancelled", error: "bot parado ou modo alterado" }).eq("id", orderId);
      return { ok: false, message: "bot parado ou fora do modo real" };
    }
    const block = await this.realBlock(s);
    if (block) return { ok: false, message: `bloqueado: ${block}` };
    const plan = o.quote as unknown as EntryPlan;
    const { data: tok } = await this.db
      .from("tokens")
      .select(TOKEN_COLS)
      .eq("mint", plan.mint)
      .single();
    const t = tok ? toState(tok) : null;
    if (!t || t.riskLevel === "danger" || !t.snapshotAt || Date.now() - Date.parse(t.snapshotAt) > 150_000) {
      await this.db.from("orders").update({ status: "cancelled", error: "condições mudaram (risco ou dados desatualizados)" }).eq("id", orderId);
      return { ok: false, message: "condições mudaram desde a proposta" };
    }
    let rt;
    try {
      rt = await this.jupiter.roundTrip(plan.mint, plan.sizeUsd);
    } catch (e) {
      return { ok: false, message: `sem cotação: ${(e as Error).message}` };
    }
    const post = postQuoteVetoes(rt.cost, this.limits(s));
    if (post.length) {
      await this.db.from("orders").update({ status: "cancelled", error: post.join("; ") }).eq("id", orderId);
      return { ok: false, message: post.join("; ") };
    }
    // Claim the approval so a double click cannot buy twice.
    const { data: claimed } = await this.db.from("orders").update({ status: "pending" }).eq("id", orderId).eq("status", "awaiting_approval").select("id");
    if (!claimed?.length) return { ok: false, message: "ordem já processada" };
    await this.openReal({ ...plan, quotedTokenAtomic: rt.tokenAtomic, quotedSellUsd: rt.sellUsd, roundTripCost: rt.cost, liquidityUsd: t.liquidityUsd ?? plan.liquidityUsd }, "assisted", orderId);
    return { ok: true, message: "compra enviada" };
  }

  async reject(orderId: string): Promise<{ ok: boolean; message: string }> {
    const { data } = await this.db.from("orders").update({ status: "cancelled", error: "rejeitada pelo dono" }).eq("id", orderId).eq("status", "awaiting_approval").select("quote");
    if (!data?.length) return { ok: false, message: "ordem não estava aguardando aprovação" };
    const oppId = (data[0]!.quote as Record<string, unknown> | null)?.opportunity_id;
    if (oppId) await this.db.from("opportunities").update({ decision: "rejected", reasons: ["rejeitada pelo dono"] }).eq("id", oppId);
    return { ok: true, message: "entrada rejeitada" };
  }

  private async openReal(plan: EntryPlan, mode: RealMode, approvedOrderId: string | null) {
    const owner = await this.owner();
    const wallet = this.wallet!;
    let l = await wallet.ledger();
    if ((l["available:USDC"] ?? 0) < plan.sizeUsd && this.ensureLiquid && (l["earn:USDC"] ?? 0) > 0) {
      await this.ensureLiquid(plan.sizeUsd, "compra do robô").catch(() => false);
      l = await wallet.ledger();
    }
    if ((l["available:USDC"] ?? 0) < plan.sizeUsd) {
      if (approvedOrderId) await this.db.from("orders").update({ status: "failed", error: "saldo USDC insuficiente" }).eq("id", approvedOrderId);
      return;
    }
    let orderId = approvedOrderId;
    if (!orderId) {
      const { data, error } = await this.db
        .from("orders")
        .insert({
          user_id: owner,
          idempotency_key: `real-buy-${plan.opportunityId ?? crypto.randomUUID()}`,
          mode,
          side: "buy",
          mint: plan.mint,
          amount_in: plan.sizeUsd,
          expected_out: plan.quotedTokenAtomic,
          status: "pending",
          reason: plan.reason,
        })
        .select("id")
        .single();
      if (error || !data) {
        this.log("error", "falha ao registrar ordem real", { error: error?.message });
        return;
      }
      orderId = data.id as string;
    }

    this.executing++;
    let fill: SwapFill;
    try {
      fill = await this.exec!.swap(
        USDC_MINT,
        plan.mint,
        String(Math.round(plan.sizeUsd * 1e6)),
        async (sig, meta) => {
          await this.db.from("orders").update({ status: "submitted", signature: sig, quote: { ...meta, plan }, attempts: 1 }).eq("id", orderId);
        },
        { priority: Boolean(plan.copiedFrom) },
      );
    } finally {
      this.executing--;
    }
    await this.settleFees(fill, orderId!);
    const feeUsd = this.feeUsd(fill);

    if (!fill.ok) {
      const spent = Number(fill.inputSpent) / 1e6;
      if (spent > 0) {
        // Input consumed without tokens received: recorded as a loss so the books still match the chain.
        await wallet.postLedger([{ account: "available", asset: "USDC", amount: -spent }, { account: "fees", asset: "USDC", amount: spent }], "order", orderId!, "compra sem tokens recebidos");
      }
      await this.db.from("orders").update({ status: "failed", error: fill.error, fee_sol: -fill.solDelta, fee_usd: feeUsd }).eq("id", orderId);
      await this.alert("warning", "EXECUTION_FAILED", "COMPRA NÃO EXECUTADA", `${plan.symbol ?? plan.mint.slice(0, 6)}: ${fill.error ?? "falha"}. Nenhuma posição aberta.`, { order_id: orderId, signature: fill.signature });
      await this.event("execution", "order.failed", plan.symbol, { order_id: orderId, error: fill.error });
      return;
    }

    const spent = Number(fill.inputSpent) / 1e6;
    await wallet.postLedger(
      [
        { account: "available", asset: "USDC", amount: -spent },
        { account: "positions", asset: "USDC", amount: spent },
      ],
      "order",
      orderId!,
      `compra ${plan.symbol ?? plan.mint.slice(0, 6)}`,
    );
    const estValue = plan.quotedSellUsd * (spent / plan.sizeUsd);
    const { data: pos, error } = await this.db
      .from("positions")
      .insert({
        user_id: owner,
        mode,
        mint: plan.mint,
        symbol: plan.symbol,
        status: "open",
        qty: fill.outputReceived.toString(),
        avg_entry_usd: plan.priceUsd,
        cost_usd: spent,
        cost_basis_usd: spent,
        fees_usd: feeUsd ?? 0,
        realized_pnl_usd: -(feeUsd ?? 0),
        entry_score: plan.score,
        entry_liquidity_usd: plan.liquidityUsd,
        stop_distance: plan.stopDistance,
        last_value_usd: estValue,
        peak_value_usd: estValue,
        trough_value_usd: estValue,
        peak_volume_m5: plan.volumeM5,
        entry_risk_level: plan.riskLevel,
        entry_lp_unlocked: Boolean(plan.lpUnlocked),
        copied_from: plan.copiedFrom ?? null,
        entry_reason: plan.aiThesis ? `${plan.reason}. IA: ${plan.aiThesis.slice(0, 200)}` : plan.reason,
        opportunity_id: plan.opportunityId,
        last_check_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (error || !pos) this.log("error", "compra executada mas posição não gravada", { error: error?.message, signature: fill.signature });
    await this.db
      .from("orders")
      .update({ status: "finalized", position_id: pos?.id ?? null, actual_out: fill.outputReceived.toString(), fee_sol: -fill.solDelta, fee_usd: feeUsd, finalized_at: new Date().toISOString() })
      .eq("id", orderId);
    this.stats.enteredToday++;
    await this.alert("success", "BUY_EXECUTED", "COMPRA EXECUTADA", `${plan.symbol ?? plan.mint.slice(0, 6)}: US$ ${spent.toFixed(2)} em USDC, confirmada on-chain. ${plan.reason}.`, {
      mode,
      mint: plan.mint,
      size_usd: spent,
      signature: fill.signature,
    });
    await this.event("execution", "order.finalized", plan.symbol, { order_id: orderId, side: "buy", spent_usd: spent, signature: fill.signature });
    this.log("info", "compra real executada", { symbol: plan.symbol, spent, signature: fill.signature });
  }

  /**
   * The rent paid to open a token account on a buy comes back when the account is closed. It is credited
   * back to the position (rent_refund_usd and realized result) so fees show only what was really spent.
   */
  private async reclaimRent(positionId: string) {
    const wallet = this.wallet;
    if (!wallet?.ready) return;
    const { data: p } = await this.db.from("positions").select("id,mint,mode,status,exit_detail,realized_pnl_usd,fees_usd,rent_refund_usd,rent_reclaimed_at").eq("id", positionId).maybeSingle();
    if (!p || p.mode === "paper" || p.status !== "closed" || p.rent_reclaimed_at) return;
    const { count } = await this.db.from("positions").select("id", { count: "exact", head: true }).eq("mint", p.mint).in("status", ["open", "closing", "exit_stuck"]);
    if ((count ?? 0) > 0) return; // the account is in use by a newer position
    const writtenOff = Boolean((p.exit_detail as Record<string, unknown> | null)?.written_off);
    const { sol, done } = await wallet.reclaimTokenAccounts(p.mint as string, async (atomic) => {
      try {
        return (await this.jupiter.sellValueUsd(p.mint as string, atomic.toString())).usd < DUST_USD;
      } catch {
        // No quote: burn only what was already written off as a loss (nobody buys it).
        return writtenOff;
      }
    });
    if (!done && sol <= 0) return;
    const usd = sol > 0 && wallet.solUsd != null ? sol * wallet.solUsd : 0;
    await this.db
      .from("positions")
      .update({
        rent_reclaimed_at: done ? new Date().toISOString() : null,
        rent_refund_usd: Number(p.rent_refund_usd ?? 0) + usd,
        realized_pnl_usd: Number(p.realized_pnl_usd ?? 0) + usd,
        fees_usd: Math.max(0, Number(p.fees_usd ?? 0) - usd),
      })
      .eq("id", positionId);
    if (usd > 0) this.log("info", "aluguel da conta de token recuperado", { position_id: positionId, sol, usd });
  }

  /**
   * Owner request (dez/2026): one push at the end of the day (from 23:50 BRT) with trades, net result,
   * fees and the exit rule that sold most. Sent once per day.
   */
  async dailySummary() {
    const brt = new Date(Date.now() - 3 * 3_600_000);
    if (brt.getUTCHours() * 60 + brt.getUTCMinutes() < 23 * 60 + 50) return;
    const dayStart = startOfDayBrt().toISOString();
    const { count: sent } = await this.db.from("alerts").select("id", { count: "exact", head: true }).eq("type", "DAILY_SUMMARY").gte("created_at", dayStart);
    if ((sent ?? 0) > 0) return;
    const [{ data: closed }, { count: open }] = await Promise.all([
      this.db.from("positions").select("symbol,realized_pnl_usd,fees_usd,exit_reason").neq("mode", "paper").eq("status", "closed").gte("closed_at", dayStart),
      this.db.from("positions").select("id", { count: "exact", head: true }).neq("mode", "paper").in("status", ["open", "closing"]),
    ]);
    const rows = closed ?? [];
    const pnl = rows.reduce((a, r) => a + Number(r.realized_pnl_usd ?? 0), 0);
    const fees = rows.reduce((a, r) => a + Number(r.fees_usd ?? 0), 0);
    const wins = rows.filter((r) => Number(r.realized_pnl_usd ?? 0) > 0).length;
    const best = rows.reduce<{ s: string; v: number } | null>((b, r) => (Number(r.realized_pnl_usd ?? 0) > (b?.v ?? 0) ? { s: String(r.symbol ?? "?"), v: Number(r.realized_pnl_usd) } : b), null);
    const byRule = new Map<string, number>();
    for (const r of rows) {
      const rule = String(r.exit_reason ?? "outro").split(":")[0]!.trim();
      byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
    }
    const top = [...byRule.entries()].sort((a, b) => b[1] - a[1])[0];
    const money = (v: number) => `${v >= 0 ? "+" : "−"}US$ ${Math.abs(v).toFixed(2)}`;
    const body = rows.length
      ? [
          `${rows.length} operação(ões): ${wins} com lucro, ${rows.length - wins} com prejuízo.`,
          `Resultado do dia: ${money(pnl)} (líquido de taxas). Taxas: US$ ${fees.toFixed(2)}.`,
          best ? `Melhor: ${best.s} ${money(best.v)}.` : null,
          top ? `Regra que mais vendeu: ${top[0]} (${top[1]}x).` : null,
          `${open ?? 0} posição(ões) aberta(s) agora.`,
        ]
          .filter(Boolean)
          .join(" ")
      : `Nenhuma operação encerrada hoje. ${open ?? 0} posição(ões) aberta(s) agora.`;
    await this.alert(pnl >= 0 ? "success" : "info", "DAILY_SUMMARY", "RESUMO DO DIA", body, { trades: rows.length, wins, pnl_usd: pnl, fees_usd: fees });
  }

  /** Recovers rent of recent closed positions whose token account is still open (dust, write-offs, missed closes). */
  async sweepRent() {
    if (!this.wallet?.ready) return;
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { data } = await this.db.from("positions").select("id").neq("mode", "paper").eq("status", "closed").is("rent_reclaimed_at", null).gte("closed_at", since).order("closed_at").limit(10);
    for (const r of data ?? []) await this.reclaimRent(r.id as string);
  }

  private feeUsd(fill: SwapFill): number | null {
    if (!fill.landed) return null;
    const sol = this.wallet?.solUsd;
    return sol != null ? Math.max(0, -fill.solDelta) * sol : null;
  }

  private async settleFees(fill: SwapFill, orderId: string) {
    if (fill.landed && fill.solDelta !== 0) await this.wallet!.postLedger(this.wallet!.solFeeEntries(fill.solDelta), "order_fee", orderId, "taxa de rede");
  }

  private async sellReal(p: Record<string, unknown>, t: TokenState, fraction: number, reason: string) {
    const id = p.id as string;
    if (this.busyPositions.has(id)) return;
    this.busyPositions.add(id);
    this.executing++;
    try {
      const owner = await this.owner();
      const wallet = this.wallet!;
      let qty = toAtomic(p.qty);
      // Never try to sell more than the wallet really holds (transfer-fee tokens, dust).
      const held = (await wallet.rpc.tokenAccounts(wallet.address!, t.mint).catch(() => null))?.reduce((a, acc) => a + BigInt(acc.amount), 0n);
      if (held != null && held < BigInt(qty)) qty = held.toString();
      const full = fraction >= 1;
      const sellQty = full ? qty : fractionOf(qty, fraction);
      if (sellQty === "0") {
        this.log("warn", "posição real sem tokens na carteira", { symbol: p.symbol, mint: t.mint });
        return;
      }
      const { data: order } = await this.db
        .from("orders")
        .insert({
          user_id: owner,
          position_id: id,
          idempotency_key: `real-sell-${id}-${Date.now()}`,
          mode: p.mode,
          side: "sell",
          mint: t.mint,
          amount_in: sellQty,
          status: "pending",
          reason,
        })
        .select("id")
        .single();
      if (!order) return;
      await this.db.from("positions").update({ status: "closing" }).eq("id", id);
      const fill = await this.exec!.swap(
        t.mint,
        USDC_MINT,
        sellQty,
        async (sig, meta) => {
          await this.db.from("orders").update({ status: "submitted", signature: sig, quote: meta, attempts: 1 }).eq("id", order.id);
        },
        { urgent: isUrgentExit(reason), priority: Boolean(p.copied_from) && reason.startsWith("cópia") },
      );
      await this.settleFees(fill, order.id as string);
      const feeUsd = this.feeUsd(fill);

      if (!fill.ok) {
        const fails = (this.exitFailures.get(id) ?? 0) + 1;
        this.exitFailures.set(id, fails);
        const stuck = fails >= MAX_EXIT_FAILURES;
        await this.db.from("orders").update({ status: "failed", error: fill.error, fee_sol: fill.landed ? -fill.solDelta : null, fee_usd: feeUsd }).eq("id", order.id);
        // No buyers left (pool drained): book it as a realized loss and take it off the open list.
        const noMarket = (t.liquidityUsd != null && t.liquidityUsd < WRITE_OFF_MAX_LIQUIDITY_USD) || /quote|route/i.test(fill.error ?? "");
        if (stuck && noMarket) {
          this.exitFailures.delete(id);
          await this.writeOff(p, `baixa como perda: sem compradores (${fill.error?.includes("quote") ? "sem cotação" : "liquidez esgotada"})`);
          return;
        }
        // A position the bot cannot sell is worth zero in the totals until it is sold.
        await this.db.from("positions").update(stuck ? { status: "exit_stuck", last_value_usd: 0 } : { status: "open" }).eq("id", id);
        if (fails === 1 || stuck) {
          await this.alert(stuck ? "critical" : "warning", "EXECUTION_FAILED", stuck ? "SAÍDA TRAVADA" : "VENDA NÃO EXECUTADA", `${p.symbol ?? t.mint.slice(0, 6)}: ${fill.error ?? "falha"}.${stuck ? " Após 5 tentativas a posição foi marcada para revisão manual." : " Nova tentativa no próximo ciclo."}`, { position_id: id });
        }
        return;
      }
      this.exitFailures.delete(id);

      const got = Number(fill.outputReceived) / 1e6;
      const soldAtomic = fill.inputSpent > 0n ? fill.inputSpent : BigInt(sellQty);
      const remaining = BigInt(qty) - soldAtomic > 0n ? BigInt(qty) - soldAtomic : 0n;
      const closed = remaining === 0n;
      const basisSold = closed ? Number(p.cost_basis_usd) : Number(p.cost_basis_usd) * (Number(soldAtomic) / Number(qty));
      const gross = got - basisSold;
      await wallet.postLedger(
        [
          { account: "available", asset: "USDC", amount: got },
          { account: "positions", asset: "USDC", amount: -basisSold },
          { account: "realized_pnl", asset: "USDC", amount: -gross },
        ],
        "order",
        order.id as string,
        `venda ${p.symbol ?? t.mint.slice(0, 6)}`,
      );
      const realized = gross - (feeUsd ?? 0);
      const totalRealized = Number(p.realized_pnl_usd ?? 0) + realized;
      await this.db
        .from("orders")
        .update({ status: "finalized", actual_out: got, expected_out: got, fee_sol: -fill.solDelta, fee_usd: feeUsd, realized_pnl_usd: realized, finalized_at: new Date().toISOString() })
        .eq("id", order.id);
      const kept = Number(remaining) / Number(qty);
      await this.db
        .from("positions")
        .update({
          qty: remaining.toString(),
          cost_basis_usd: closed ? 0 : Number(p.cost_basis_usd) - basisSold,
          realized_pnl_usd: totalRealized,
          fees_usd: Number(p.fees_usd ?? 0) + (feeUsd ?? 0),
          partials: closed ? Number(p.partials) : Number(p.partials) + 1,
          ...(closed
            ? { status: "closed", closed_at: new Date().toISOString(), exit_reason: reason, last_value_usd: 0, peak_value_usd: 0 }
            : { status: "open", peak_value_usd: Number(p.peak_value_usd ?? 0) * kept, last_value_usd: Number(p.last_value_usd ?? 0) * kept }),
        })
        .eq("id", id);
      const label = (p.symbol as string) ?? t.mint.slice(0, 6);
      const sign = realized >= 0 ? "+" : "−";
      await this.alert(
        realized >= 0 ? "success" : "warning",
        closed ? (realized >= 0 ? "PROFIT_REALIZED" : "LOSS_REALIZED") : "SELL_EXECUTED",
        closed ? (realized >= 0 ? "LUCRO REALIZADO" : "PERDA REALIZADA") : "REALIZAÇÃO PARCIAL",
        `${label}: ${reason}. Resultado desta venda: ${sign}US$ ${Math.abs(realized).toFixed(2)} (líquido de taxas), confirmado on-chain.`,
        { mint: t.mint, realized_usd: realized, signature: fill.signature },
      );
      await this.event("execution", "order.finalized", label, { order_id: order.id, side: "sell", got_usd: got, realized_usd: realized, signature: fill.signature });
      this.log("info", closed ? "posição real encerrada" : "realização parcial real", { symbol: label, realized, reason });
      if (closed) {
        void this.reclaimRent(id);
        void this.ai
          .explainExit({ token: label, motivo_entrada: p.entry_reason, motivo_saida: reason, custo_usd: Number(p.cost_usd), resultado_liquido_usd: Number(totalRealized.toFixed(2)), aberta_em: p.opened_at, parciais: p.partials })
          .then(async (summary) => {
            if (summary) await this.db.from("positions").update({ exit_detail: { ai_summary: summary, model: this.ai.model } }).eq("id", id);
          });
      }
    } finally {
      this.busyPositions.delete(id);
      this.executing--;
    }
  }

  // ------------------------------------------------------------------ filter lab
  /** Starts following a candidate's price for 60 min, entered or not (one per token and bucket every 15 min). */
  private async track(opportunityId: string | undefined, a: { row: Record<string, unknown>; t: TokenState; f: ReturnType<typeof computeFeatures> }, score: number, decision: string, reasons: string[]) {
    if (!a.t.priceUsd || a.t.priceUsd <= 0) return;
    const bucket = bucketFor(decision, score, reasons);
    const key = `${a.t.mint}|${bucket}`;
    if (Date.now() - (this.lastTracked.get(key) ?? 0) < 15 * 60_000) return;
    this.lastTracked.set(key, Date.now());
    const { error } = await this.db.from("candidate_outcomes").insert({
      user_id: await this.owner(),
      opportunity_id: opportunityId ?? null,
      mint: a.t.mint,
      symbol: (a.row.symbol as string) ?? null,
      score,
      decision,
      bucket,
      lp_unlocked: a.f.lpUnlocked,
      entry_price: a.t.priceUsd,
    });
    if (error) this.log("warn", "laboratório: falha ao registrar candidato", { error: error.message });
  }

  /** Lab entry for a buy by watched smart-money wallets (information only, never an order). */
  async trackSmart(mint: string, symbol: string | null, wallets: number) {
    const bucket = wallets >= 2 ? "smart money: 2+ carteiras em 10 min" : "smart money: 1 carteira";
    const key = `${mint}|${bucket}`;
    if (Date.now() - (this.lastTracked.get(key) ?? 0) < 15 * 60_000) return;
    const { data: tok } = await this.db.from("tokens").select("price_usd,snapshot_at").eq("mint", mint).maybeSingle();
    let price = tok?.price_usd != null && tok.snapshot_at && Date.now() - Date.parse(tok.snapshot_at as string) < 180_000 ? Number(tok.price_usd) : null;
    if (price == null && this.priceFallback) price = (await this.priceFallback([mint]).catch(() => new Map<string, number>())).get(mint) ?? null;
    if (!price || price <= 0) return;
    this.lastTracked.set(key, Date.now());
    await this.db.from("candidate_outcomes").insert({ user_id: await this.owner(), mint, symbol, decision: "smart_money", bucket, entry_price: price });
  }

  /** Fills 15/30/60-min returns from fresh market prices only (stale prices are skipped, never guessed). */
  async updateOutcomes() {
    const since = new Date(Date.now() - 75 * 60_000).toISOString();
    const { data: rows } = await this.db.from("candidate_outcomes").select("*").is("ret_60", null).gte("created_at", since).limit(500);
    if (!rows?.length) return;
    const { data: prices } = await this.db
      .from("tokens")
      .select("mint,price_usd,snapshot_at")
      .in("mint", [...new Set(rows.map((r) => r.mint as string))]);
    const now = Date.now();
    const fresh = new Map(
      (prices ?? [])
        .filter((p) => p.price_usd != null && p.snapshot_at && now - Date.parse(p.snapshot_at as string) < 180_000)
        .map((p) => [p.mint as string, { price: Number(p.price_usd), at: p.snapshot_at as string }]),
    );
    const missing = [...new Set(rows.map((r) => r.mint as string))].filter((m) => !fresh.has(m));
    if (missing.length && this.priceFallback) {
      const got = await this.priceFallback(missing).catch(() => new Map<string, number>());
      const at = new Date().toISOString();
      for (const [m, p] of got) fresh.set(m, { price: p, at });
    }
    for (const r of rows) {
      const px = fresh.get(r.mint as string);
      if (!px) continue;
      const ret = px.price / Number(r.entry_price) - 1;
      const ageMin = (now - Date.parse(r.created_at as string)) / 60_000;
      const patch: Record<string, unknown> = {
        max_ret: Math.max(Number(r.max_ret ?? ret), ret),
        min_ret: Math.min(Number(r.min_ret ?? ret), ret),
        last_price_at: px.at,
      };
      if (ageMin >= 15 && r.ret_15 == null) patch.ret_15 = ret;
      if (ageMin >= 30 && r.ret_30 == null) patch.ret_30 = ret;
      if (ageMin >= 60 && r.ret_60 == null) patch.ret_60 = ret;
      await this.db.from("candidate_outcomes").update(patch).eq("id", r.id);
    }
  }

  /** After a restart: orders left mid-flight are marked for review; reconciliation verifies the chain. */
  async recoverInterrupted() {
    const { data } = await this.db
      .from("orders")
      .update({ status: "failed", error: "motor reiniciado durante a execução; conferido pela reconciliação" })
      .in("status", ["pending", "submitted"])
      .neq("mode", "paper")
      .select("id,signature,mint,side");
    if (data?.length) {
      await this.alert("critical", "EXECUTION_FAILED", "ORDENS INTERROMPIDAS", `${data.length} ordem(ns) estavam em execução quando o motor reiniciou. A reconciliação vai comparar a carteira com o livro-razão antes de novas entradas.`, { orders: data });
      this.log("warn", "ordens interrompidas no reinício", { count: data.length });
    }
    await this.db.from("positions").update({ status: "open" }).eq("status", "closing");
  }

  /**
   * Write-off of a position nobody can buy (rug pull / drained pool). The tokens stay in the wallet,
   * but the remaining cost is booked as a realized loss, a zero-proceeds sell order keeps every
   * total honest (results, daily loss, yield) and the position leaves the open list.
   */
  private async writeOff(p: Record<string, unknown>, reason: string) {
    const id = p.id as string;
    const basis = Number(p.cost_basis_usd ?? 0);
    const owner = await this.owner();
    const { data: order } = await this.db
      .from("orders")
      .upsert(
        {
          user_id: owner,
          position_id: id,
          idempotency_key: `writeoff-${id}`,
          mode: p.mode,
          side: "sell",
          mint: p.mint,
          amount_in: toAtomic(p.qty),
          expected_out: 0,
          actual_out: 0,
          fee_usd: 0,
          realized_pnl_usd: -basis,
          status: "finalized",
          reason,
          finalized_at: new Date().toISOString(),
        },
        { onConflict: "idempotency_key", ignoreDuplicates: true },
      )
      .select("id")
      .maybeSingle();
    if (!order) return; // already written off
    if (basis > 0) {
      await this.wallet!.postLedger(
        [
          { account: "positions", asset: "USDC", amount: -basis },
          { account: "realized_pnl", asset: "USDC", amount: basis },
        ],
        "order",
        order.id as string,
        `baixa ${p.symbol ?? String(p.mint).slice(0, 6)}`,
      );
    }
    await this.db
      .from("positions")
      .update({
        status: "closed",
        closed_at: new Date().toISOString(),
        exit_reason: reason,
        exit_detail: { written_off: true, tokens_left: String(p.qty) },
        realized_pnl_usd: Number(p.realized_pnl_usd ?? 0) - basis,
        cost_basis_usd: 0,
        last_value_usd: 0,
        peak_value_usd: 0,
      })
      .eq("id", id);
    await this.alert("critical", "LOSS_REALIZED", "POSIÇÃO BAIXADA COMO PERDA", `${p.symbol ?? String(p.mint).slice(0, 6)}: ninguém compra mais esta moeda. Os US$ ${basis.toFixed(2)} restantes foram lançados como prejuízo e a posição saiu da lista de abertas.`, { position_id: id });
    await this.event("execution", "position.written_off", p.symbol as string, { position_id: id, basis });
  }

  /** CLOSE_POSITION / CLOSE_ALL: manual exit at market, also with the bot stopped. */
  async closePositions(positionId: string | null): Promise<{ ok: boolean; message: string }> {
    let q = this.db.from("positions").select("*").in("status", ["open", "exit_stuck"]);
    if (positionId) q = q.eq("id", positionId);
    const { data: positions } = await q;
    if (!positions?.length) return { ok: false, message: "nenhuma posição aberta" };
    const { data: tokens } = await this.db
      .from("tokens")
      .select(TOKEN_COLS)
      .in("mint", positions.map((p) => p.mint));
    const tokenBy = new Map((tokens ?? []).map((t) => [t.mint as string, toState(t)]));
    let n = 0;
    for (const p of positions) {
      const t = tokenBy.get(p.mint as string) ?? toState({ mint: p.mint });
      if (p.mode === "paper") await this.sellPaper(p, t, 1, "encerramento manual");
      else if (this.exec && this.wallet?.ready) {
        this.exitFailures.delete(p.id as string);
        await this.sellReal(p, t, 1, "encerramento manual");
      } else continue;
      n++;
    }
    return { ok: n > 0, message: n ? `${n} posição(ões) enviadas para encerramento` : "execução indisponível" };
  }

  /** CONVERT_SOL: deposited SOL → USDC trading capital. */
  async convertSol(amountSol: number): Promise<{ ok: boolean; message: string }> {
    if (!this.exec || !this.wallet?.ready) return { ok: false, message: "carteira indisponível" };
    const l = await this.wallet.ledger();
    if (amountSol > (l["available:SOL"] ?? 0) - 0.03) return { ok: false, message: "mantenha ao menos 0,03 SOL para taxas" };
    const owner = await this.owner();
    const { data: order } = await this.db
      .from("orders")
      .insert({ user_id: owner, idempotency_key: `convert-${Date.now()}`, mode: "assisted", side: "sell", mint: "So11111111111111111111111111111111111111112", amount_in: amountSol, status: "pending", reason: "conversão SOL → USDC" })
      .select("id")
      .single();
    this.executing++;
    let fill: SwapFill;
    try {
      fill = await this.exec.swap("So11111111111111111111111111111111111111112", USDC_MINT, String(Math.round(amountSol * 1e9)), async (sig, meta) => {
        await this.db.from("orders").update({ status: "submitted", signature: sig, quote: meta }).eq("id", order!.id);
      });
    } finally {
      this.executing--;
    }
    if (!fill.ok) {
      await this.settleFees(fill, order!.id as string);
      await this.db.from("orders").update({ status: "failed", error: fill.error }).eq("id", order!.id);
      await this.alert("warning", "EXECUTION_FAILED", "CONVERSÃO NÃO EXECUTADA", `SOL → USDC: ${fill.error ?? "falha"}.`, {});
      return { ok: false, message: fill.error ?? "falha" };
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
      order!.id as string,
      "conversão SOL → USDC",
    );
    await this.db.from("orders").update({ status: "finalized", actual_out: got, fee_sol: -fill.solDelta - amountSol, finalized_at: new Date().toISOString() }).eq("id", order!.id);
    await this.alert("success", "CONVERSION_DONE", "CONVERSÃO CONCLUÍDA", `${amountSol} SOL → ${got.toFixed(2)} USDC, confirmada on-chain.`, { signature: fill.signature });
    return { ok: true, message: `${got.toFixed(2)} USDC recebidos` };
  }
}

function toState(r: Record<string, unknown>): TokenState {
  const risk = effectiveRisk((r.risk_level as TokenState["riskLevel"]) ?? null, r.risk_flags as { name: string; level: string }[] | null);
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
    riskLevel: risk.level,
    lpUnlocked: risk.lpUnlocked,
    riskCheckedAt: (r.risk_checked_at as string) ?? null,
    pairCreatedAt: (r.pair_created_at as string) ?? null,
  };
}

/** numeric column → integer string, safe for BigInt even if PostgREST returned a JS number. */
function toAtomic(v: unknown): string {
  if (typeof v === "string") return v.split(".")[0] || "0";
  const n = Number(v);
  return Number.isFinite(n) ? BigInt(Math.floor(n)).toString() : "0";
}

function entryReason(score: number, f: ReturnType<typeof computeFeatures>, cost: number) {
  return `score ${score}; momentum 1h ${fmtPct(f.h1)}, 5m ${fmtPct(f.m5)}; compras ${f.buyRatio != null ? Math.round(f.buyRatio * 100) : "?"}%; custo ida e volta ${(cost * 100).toFixed(1)}%`;
}

function sizeNote(score: number, lpUnlocked: boolean) {
  if (lpUnlocked) return "; meia posição (liquidez desbloqueada)";
  if (score < FULL_SIZE_SCORE) return `; meia posição (nota abaixo de ${FULL_SIZE_SCORE})`;
  return "";
}

/** Groups candidates for the filter lab by what decided them. */
function bucketFor(decision: string, score: number, reasons: string[]): string {
  if (decision === "entered") return "entrou";
  const r = reasons[0] ?? "";
  if (decision === "vetoed") {
    if (r.startsWith("custo de ida e volta")) return "vetado: custo de ida e volta alto";
    if (r.startsWith("Jupiter") || r.startsWith("sem cotação")) return "vetado: sem cotação de saída";
    if (r.startsWith("preço mais de")) return "vetado: preço esticado";
    if (r.startsWith("RugCheck")) return "vetado: risco de golpe (RugCheck)";
    if (r.startsWith("liquidez")) return "vetado: liquidez baixa";
    return `vetado: ${r.replace(/[0-9.,%$]+/g, "#").slice(0, 60)}`;
  }
  if (r.startsWith("Market Intelligence")) return "rejeitado pela IA";
  if (r.startsWith("score caiu")) return "rejeitado: nota caiu com o custo real";
  if (r === "rejeitada pelo dono") return "rejeitado pelo dono";
  return score >= STRONG_SCORE ? "rejeitado: outro" : `nota ${TRACK_MIN_SCORE}–${STRONG_SCORE - 1} (abaixo do corte)`;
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

/** Liquid-staking SOL tokens and stablecoins that big wallets move around; never copied. */
const NOT_MEMECOINS = new Set([
  "Bybit2vBJGhPF52GBdNaQfUJ6ZpThSgHBobjWZpLPb4B", // bbSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // JitoSOL
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", // bSOL
  "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", // JupSOL
  "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm", // INF
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export function isNotMemecoin(mint: string, symbol: string | null, priceUsd: number | null, solUsd: number | null): boolean {
  if (NOT_MEMECOINS.has(mint)) return true;
  const sym = (symbol ?? "").toUpperCase();
  if (priceUsd != null && solUsd != null && solUsd > 0 && /SOL/.test(sym) && priceUsd > 0.8 * solUsd && priceUsd < 2 * solUsd) return true; // other LSTs
  if (priceUsd != null && priceUsd > 0.95 && priceUsd < 1.05 && /USD|EUR|BRL/.test(sym)) return true; // stablecoins
  return false;
}
