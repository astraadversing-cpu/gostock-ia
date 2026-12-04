"use client";

import Link from "next/link";
import { INTEGRATIONS, type TradingMode } from "@gostock/core";
import { Activity, ArrowDownToLine, ArrowUpFromLine, Bell, Bot, Cable, Database, Server, ShieldCheck } from "lucide-react";
import { AICore } from "@/components/ai-core";
import { BotControl } from "@/components/bot-control";
import { useStatus } from "@/components/status-provider";
import { LEVEL_DOT, Panel, timeAgo } from "@/components/ui";

const MODE_LABEL: Record<TradingMode, string> = { paper: "Paper Trading", assisted: "Assisted Trading", autonomous: "Autonomous Trading" };

export default function TerminalPage() {
  const { data, now, online, core, prefs } = useStatus();
  const hb = data?.heartbeat ?? null;
  const d = prefs.dashboard;

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <section className="panel p-5 lg:col-span-2 relative overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center gap-6">
          <div className="flex-1">
            <p className="panel-title">Patrimônio total</p>
            <p className="mt-2 text-[34px] font-semibold tracking-tight text-muted">—</p>
            <p className="text-[13px] text-muted mt-1">Nenhuma carteira conectada. Saldos reais aparecem na etapa 5, conferidos contra a blockchain.</p>
            <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3 text-[12px]">
              {["Disponível", "Em posições", "Lucro realizado", "Não realizado"].map((k) => (
                <div key={k} className="rounded-lg border border-line px-3 py-2">
                  <p className="text-muted">{k}</p>
                  <p className="font-mono mt-0.5 text-muted">sem dados</p>
                </div>
              ))}
            </div>
            <div className="hidden sm:flex mt-6 gap-3">
              <Link href="/carteira" className="btn-primary inline-flex items-center gap-2">
                <ArrowDownToLine size={16} /> DEPOSITAR
              </Link>
              <Link href="/carteira" className="btn-ghost inline-flex items-center gap-2 !border-line">
                <ArrowUpFromLine size={16} /> SACAR
              </Link>
            </div>
          </div>
          {d.showCore && (
            <div className="flex flex-col items-center">
              <AICore state={core} motion={prefs.motion} />
              <p className="panel-title mt-1">GoStock AI Core · {core}</p>
            </div>
          )}
        </div>
      </section>

      <Panel title="Motor de trading" icon={Bot}>
        <dl className="space-y-2 text-[13px]">
          <Row k="Modo" v={data?.settings ? MODE_LABEL[data.settings.mode] : "—"} />
          <Row k="Novas entradas" v={data?.settings ? (data.settings.trading_enabled ? "liberadas" : "bloqueadas") : "—"} />
          <Row k="Dinheiro real" v={data?.settings?.real_trading_unlocked ? "desbloqueado" : "bloqueado"} />
          <Row k="Coletor de mercado" v={hb?.info?.modules?.market ? `${hb.info.market?.tracked ?? 0} tokens · ${timeAgo(hb.info.market?.last_snapshot_at, now)}` : "não instalado"} />
          <Row k="Hunter" v={hb?.info?.modules?.hunter ? `${hb.info.hunter?.analyzed ?? 0} análises · ${hb.info.hunter?.enteredToday ?? 0} entradas paper` : "não instalado"} />
          <Row k="IA (OpenAI)" v={hb?.info?.hunter?.ai_model ? `${hb.info.hunter.ai_model}` : hb?.info?.hunter?.ai_status ?? "—"} />
          <Row k="Posições abertas" v={String(hb?.info?.open_positions ?? 0)} />
          <Row k="Execução" v={hb?.info?.modules?.execution ? "instalada" : "não instalada (etapa 6)"} />
        </dl>
        <div className="mt-4">
          <BotControl />
        </div>
        <p className="text-[12px] text-muted mt-3">O STOP BOT bloqueia novas entradas no banco e no motor. Ele não vende posições sozinho; o gestor continua protegendo as abertas.</p>
      </Panel>

      {d.showHealth && (
        <Panel title="System Health" icon={Activity}>
          <ul className="space-y-3 text-[13px]">
            <HealthRow icon={<Server size={15} />} label="Worker 24/7" ok={online} detail={hb ? `${hb.worker_id} · v${hb.version ?? "?"} · ${timeAgo(hb.last_seen, now)}` : "nunca conectou (falta publicar no Railway)"} />
            <HealthRow icon={<Database size={15} />} label="Banco (Supabase SP)" ok={data?.database.ok ?? false} detail={data ? (data.database.ok ? "respondendo" : data.database.error ?? "erro") : "verificando…"} />
            <HealthRow icon={<ShieldCheck size={15} />} label="Sessão" ok detail="senha + 2FA verificados" />
            <HealthRow icon={<Activity size={15} />} label="Último erro do motor" ok={!hb?.info?.last_error} detail={hb?.info?.last_error ?? "nenhum"} />
          </ul>
        </Panel>
      )}

      {d.showIntegrations && (
        <Panel title="Integrações" icon={Cable}>
          <ul className="space-y-2.5 text-[13px]">
            {INTEGRATIONS.map((i) => {
              const present = hb?.info?.integrations?.[i.id];
              const publicInUse = i.envVars.length === 0 && Boolean(hb?.info?.modules?.market);
              const label = !online ? "desconhecido · worker offline" : i.envVars.length === 0 ? (publicInUse ? "API pública · em uso pelo coletor" : `API pública · entra na etapa ${i.stage}`) : present ? "credencial presente" : `pendente · falta ${i.envVars.join(", ")}`;
              const tone = online && (publicInUse || (present && i.envVars.length > 0)) ? "text-[#1fd17a]" : "text-muted";
              return (
                <li key={i.id} className="flex flex-col">
                  <span>{i.name}</span>
                  <span className={`text-[12px] ${tone}`}>{label}</span>
                </li>
              );
            })}
          </ul>
        </Panel>
      )}

      {d.showAlerts && (
        <Panel title="Alertas" icon={Bell} action={<Link href="/alertas" className="text-[12px] text-[#CFFF6B]">ver todos</Link>}>
          {data && data.alerts.length === 0 && <p className="text-[13px] text-muted">Nenhum alerta ainda.</p>}
          <ul className="space-y-3">
            {data?.alerts.slice(0, 5).map((a) => (
              <li key={a.id} className="text-[13px]">
                <div className="flex items-center gap-2">
                  <span className={`h-1.5 w-1.5 rounded-full ${LEVEL_DOT[a.level]}`} />
                  <span className="font-semibold tracking-wide">{a.title}</span>
                  <span className="ml-auto text-[11px] text-muted">{timeAgo(a.created_at, now)}</span>
                </div>
                {a.body && <p className="text-muted mt-0.5 pl-3.5">{a.body}</p>}
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}


function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted">{k}</dt>
      <dd className="text-right">{v}</dd>
    </div>
  );
}

function HealthRow({ icon, label, ok, detail }: { icon: React.ReactNode; label: string; ok: boolean; detail: string }) {
  return (
    <li className="flex gap-3">
      <span className={ok ? "text-[#1fd17a]" : "text-[#ff8a95]"}>{icon}</span>
      <div className="min-w-0">
        <p>{label}</p>
        <p className="text-[12px] text-muted break-words">{detail}</p>
      </div>
    </li>
  );
}
