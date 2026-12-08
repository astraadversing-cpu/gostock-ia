"use client";

import { useEffect, useRef } from "react";
import type { CoreState } from "@gostock/core";
import { Bot } from "lucide-react";
import { AnimatedNumber } from "@/components/animated-number";
import { useStatus } from "@/components/status-provider";
import { timeAgo } from "@/components/ui";

const usd = (v: number) => `US$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tone = (v: number) => (v > 0 ? "text-[#1fd17a]" : v < 0 ? "text-[#ff6b7a]" : "text-muted");

/** Live balance of the Sala Pump wallet (its own books) + the room's AI core, like the home screen. */
export function PumpHero() {
  const { data, now, online, prefs, cue } = useStatus();
  const p = data?.pump;
  const info = data?.heartbeat?.info?.pump;
  const fx = data?.heartbeat?.info?.fx;
  const solUsd = fx?.sol_usd ?? null;
  const brl = fx?.usd_brl ?? null;

  const sol = p ? p.availableSol + p.withdrawingSol : 0;
  const total = p ? p.availableUsdc + p.withdrawingUsdc + p.positionsValueUsd + (solUsd != null ? sol * solUsd : 0) : 0;
  const unrealized = p ? p.positionsValueUsd - p.positionsCostUsd : 0;
  const previousTrend = useRef<{ total: number; direction: "up" | "down" | "flat" } | null>(null);

  useEffect(() => {
    const prev = previousTrend.current;
    if (!p) {
      previousTrend.current = null;
      return;
    }
    if (prev) {
      const direction = total > prev.total + 0.01 ? "up" : total < prev.total - 0.01 ? "down" : "flat";
      // Play on EVERY observed rise while the open position is profitable, not only when the trend first turns up.
      if (direction === "up" && p.openPositions > 0 && unrealized > 0.01) {
        cue("cash_register", "profit");
      } else if (direction === "down" && prev.direction !== "down" && p.openPositions > 0 && unrealized < -0.01) {
        cue("loss", "trades");
      }
      previousTrend.current = { total, direction };
    } else {
      previousTrend.current = { total, direction: "flat" };
    }
  }, [total, unrealized, p?.openPositions, cue]);

  const core: CoreState = !online || !info
    ? "STOPPED"
    : info.executing > 0
      ? "BUYING"
      : !info.enabled
        ? info.open > 0
          ? "HOLDING"
          : "STOPPED"
        : info.blocked
          ? "WARNING"
          : info.open > 0
            ? "HOLDING"
            : info.setups_now > 0
              ? "ANALYZING"
              : "SCANNING";
  const state = !online ? "MOTOR OFFLINE" : !info ? "SALA NÃO INSTALADA" : info.executing > 0 ? "EXECUTANDO ORDEM" : !info.enabled ? "ROBÔ DESLIGADO" : info.blocked ? "EM ESPERA" : info.open > 0 ? "PROTEGENDO POSIÇÕES" : "ESTUDANDO O MERCADO";

  const tiles: [string, string, string?, string?][] = p
    ? [
        ["Livre para operar", `${p.availableUsdc.toFixed(2)} USDC`, brl != null ? `R$ ${(p.availableUsdc * brl).toFixed(2)}` : undefined],
        ["Em posições", usd(p.positionsValueUsd), `${p.openPositions} aberta(s)`],
        ["SOL (taxas)", `${p.availableSol.toFixed(4)} SOL`, solUsd != null ? usd(p.availableSol * solUsd) : undefined],
        ["Resultado realizado", usd(p.realizedUsd), p.openPositions ? `não realizado ${unrealized >= 0 ? "+" : "−"}${usd(Math.abs(unrealized))}` : undefined, tone(p.realizedUsd)],
      ]
    : [];

  return (
    <div className="flex flex-col sm:flex-row sm:items-center gap-6">
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="panel-title">Saldo da Sala Pump</p>
          <span className={`chip !h-5 !text-[10px] ${info?.wallet.reconciled ? "text-[#1fd17a] border-[#1fd17a]/40" : info?.wallet.reconciled === false ? "text-[#ff8a95] border-[#ff8a95]/40" : "text-muted border-line"}`}>
            {info?.wallet.reconciled ? "CONFERIDO ON-CHAIN" : info?.wallet.reconciled === false ? "DIVERGENTE" : "CONFERINDO"}
          </span>
          <span className="chip !h-5 !text-[10px] text-[#CFFF6B] border-[#A8F02E]/40">CARTEIRA SEPARADA</span>
        </div>
        <p className="mt-2 text-[34px] font-semibold tracking-tight font-mono">{p ? <AnimatedNumber value={total} format={(v) => usd(v)} /> : "—"}</p>
        <p className="text-[13px] text-muted mt-0.5 font-mono">
          {p && brl != null ? <AnimatedNumber value={total * brl} format={(v) => `R$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`} /> : "R$ indisponível"}
          {info?.wallet.checked_at ? ` · blockchain lida ${timeAgo(info.wallet.checked_at, now)}` : ""}
        </p>
        {p && (
          <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3 text-[12px]">
            {tiles.map(([k, v, sub, cls]) => (
              <div key={k} className="rounded-lg border border-line px-3 py-2">
                <p className="text-muted">{k}</p>
                <p className={`font-mono mt-0.5 ${cls ?? ""}`}>{v}</p>
                {sub && <p className="text-[11px] text-muted font-mono">{sub}</p>}
              </div>
            ))}
          </div>
        )}
        {info?.thought && (
          <div className="mt-4 rounded-xl border border-[#A8F02E]/25 bg-[#A8F02E]/5 px-3 py-2.5">
            <p className="text-[11px] text-[#CFFF6B] tracking-wide">IA DA SALA · {timeAgo(info.thought.at, now)}</p>
            <p className="text-[13px] mt-0.5">{info.thought.text}</p>
          </div>
        )}
      </div>
      {prefs.dashboard.showCore && (
        <div className="w-full sm:w-[420px] shrink-0">
          <div className="flex items-center gap-2 mb-2">
            <span className="relative flex h-2.5 w-2.5"><span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-500 opacity-75" /><span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-red-500" /></span>
            <span className="text-[11px] font-bold tracking-widest text-red-400">AO VIVO</span>
            <Bot size={16} className="text-[#A8F02E]" />
            <p className="panel-title">Pump AI · {state}</p>
          </div>
          <iframe title="Gráfico ao vivo" className="w-full h-[260px] rounded-xl border border-[#A8F02E]/30" src="https://dexscreener.com/solana/hmajxxp3ja81jswigf6zgamt79hnzuczrw6i7ljtbonk?embed=1&info=0&theme=dark&chartTheme=dark&chartType=price&trades=1" />
          <p className="text-[11px] text-[#1fd17a] mt-2">● IA analisando o mercado em tempo real · comentários e trades ao vivo no gráfico</p>
        </div>
      )}
    </div>
  );
}

/** Engine-side numbers of the room (live from the heartbeat). */
export function PumpEngineStats() {
  const { data, now, online } = useStatus();
  const i = data?.heartbeat?.info?.pump;
  const usdBrl = data?.heartbeat?.info?.fx?.usd_brl ?? null;
  const rows: [string, string][] = !i
    ? [["Motor", online ? "sala ainda não instalada no motor (publicando)" : "offline"]]
    : [
        ["Robô", i.enabled ? "ligado" : "desligado"],
        ["Novas entradas", !i.enabled ? "bloqueadas (robô desligado)" : i.blocked ? `em espera: ${i.blocked}` : "liberadas"],
        ["Moedas estudadas agora", `${i.watching} com pool · ${i.setups_now} com pool crescendo forte`],
        ["Estudo do histórico", i.study_at ? `atualizado ${timeAgo(i.study_at, now)} (72 h)` : "carregando…"],
        ["Patrimônio monitorado", i.equity_guard?.equity_usd != null ? usdBrl != null ? `R$ ${(i.equity_guard.equity_usd * usdBrl).toFixed(2)}` : usd(i.equity_guard.equity_usd) : "aguardando cotação"],
        ["Maior patrimônio", i.equity_guard?.peak_equity_brl != null ? `R$ ${i.equity_guard.peak_equity_brl.toFixed(2)}` : "inicializando"],
        ["Próxima meta global", i.equity_guard?.next_target_brl != null ? `R$ ${i.equity_guard.next_target_brl.toFixed(2)}` : "calculando"],
        ["Proteção móvel", i.equity_guard?.halted ? "acionada · robô pausado" : i.equity_guard?.drawdown_trigger_brl != null ? `liquida em R$ ${i.equity_guard.drawdown_trigger_brl.toFixed(2)}` : "aguardando"],
        ["Saída por posição", "stop de perda R$ 4 · limite 90 min"],
        ["Entradas hoje", String(i.entered_today)],
        ["Posições abertas", `${i.open} de 1`],
        ["IA (OpenAI)", i.ai ?? "—"],
      ];
  return (
    <dl className="space-y-2 text-[13px]">
      {rows.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-3">
          <dt className="text-muted shrink-0">{k}</dt>
          <dd className="text-right">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
