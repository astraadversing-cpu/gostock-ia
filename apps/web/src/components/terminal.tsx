"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import {
  INTEGRATIONS,
  deriveBotStatus,
  deriveCoreState,
  isWorkerOnline,
  type BotStatus,
  type Heartbeat,
  type TradingMode,
} from "@gostock/core";
import { Activity, ArrowDownToLine, ArrowUpFromLine, Database, LogOut, OctagonX, Server, ShieldCheck, Wifi, WifiOff } from "lucide-react";
import { AICore } from "./ai-core";
import { Logo } from "./logo";
import { stopBot } from "@/app/actions";
import { logout } from "@/app/mfa/actions";

interface StatusPayload {
  serverTime: string;
  database: { ok: boolean; error?: string };
  heartbeat: Heartbeat | null;
  settings: { mode: TradingMode; trading_enabled: boolean; real_trading_unlocked: boolean } | null;
  alerts: { id: string; level: string; type: string; title: string; body: string | null; created_at: string }[];
  commands: { id: string; type: string; status: string; result: { message?: string } | null; created_at: string }[];
}

const POLL_MS = 5_000;

const STATUS_TONE: Record<BotStatus, string> = {
  OFFLINE: "text-[#ff8a95] border-[#ff4d5e]/40",
  STOPPED: "text-muted border-line",
  "BOT ONLINE": "text-[#8fb6ff] border-[#176BFF]/50",
  "MONITORING MARKET": "text-[#8fb6ff] border-[#176BFF]/50",
  "POSITION OPEN": "text-[#8fb6ff] border-[#176BFF]/50",
  "EXECUTING ORDER": "text-[#8fb6ff] border-[#176BFF]/50",
  "PROTECTING PROFITS": "text-[#1fd17a] border-[#1fd17a]/50",
};

const MODE_LABEL: Record<TradingMode, string> = { paper: "Paper Trading", assisted: "Assisted Trading", autonomous: "Autonomous Trading" };

function timeAgo(iso: string | undefined, now: number) {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `há ${s}s`;
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  return `há ${Math.round(s / 3600)} h`;
}

function Clock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!now) return <span className="font-mono text-[12px] text-muted">--:--:--</span>;
  const fmt = (tz: string) => now.toLocaleTimeString("pt-BR", { timeZone: tz, hour12: false });
  return (
    <span className="font-mono text-[12px] text-muted hidden sm:inline">
      BRT {fmt("America/Sao_Paulo")} · UTC {fmt("UTC")}
    </span>
  );
}

export function Terminal({ displayName }: { displayName: string }) {
  const [data, setData] = useState<StatusPayload | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [confirming, setConfirming] = useState(false);
  const [stopMsg, setStopMsg] = useState<string | null>(null);
  const [stopping, startStop] = useTransition();

  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/status", { cache: "no-store" });
      if (r.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setData(await r.json());
      setConnError(null);
    } catch (e) {
      setConnError((e as Error).message);
    } finally {
      setNow(Date.now());
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  const hb = data?.heartbeat ?? null;
  const online = isWorkerOnline(hb, now);
  const status = deriveBotStatus(hb, data?.settings?.trading_enabled ?? false, now);
  const core = deriveCoreState(status, Boolean(hb?.info?.last_error) && online);
  const initials = displayName.slice(0, 2).toUpperCase();

  const onStop = () => {
    startStop(async () => {
      const r = await stopBot();
      setStopMsg(r.message);
      setConfirming(false);
      await refresh();
    });
  };

  return (
    <div className="min-h-dvh pb-28 sm:pb-10">
      {/* Top bar */}
      <header className="sticky top-0 z-20 border-b border-line bg-void/85 backdrop-blur">
        <div className="mx-auto max-w-6xl px-4 h-14 flex items-center gap-3">
          <Logo />
          <span className={`chip ml-1 ${STATUS_TONE[status]}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${online ? "bg-current" : "bg-[#ff4d5e]"}`} />
            {status}
          </span>
          <div className="ml-auto flex items-center gap-4">
            <Clock />
            <span title={connError ? `Sem conexão: ${connError}` : "Conectado"} className={connError ? "text-[#ff8a95]" : "text-[#1fd17a]"}>
              {connError ? <WifiOff size={16} /> : <Wifi size={16} />}
            </span>
            <div className="h-8 w-8 rounded-full bg-graphite-2 border border-line grid place-items-center text-[11px] font-semibold" title={displayName}>
              {initials}
            </div>
            <form action={logout}>
              <button className="text-muted hover:text-ink" title="Sair" aria-label="Sair">
                <LogOut size={16} />
              </button>
            </form>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 pt-6 grid gap-4 lg:grid-cols-3">
        {/* Treasury + AI Core */}
        <section className="panel p-5 lg:col-span-2">
          <div className="flex flex-col sm:flex-row sm:items-center gap-6">
            <div className="flex-1">
              <p className="panel-title">Patrimônio total</p>
              <p className="mt-2 text-[34px] font-semibold tracking-tight text-muted">—</p>
              <p className="text-[13px] text-muted mt-1">
                Nenhuma carteira conectada. Saldos reais aparecem a partir da etapa 5, conferidos contra a blockchain.
              </p>
              <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3 text-[12px]">
                {["Disponível", "Em posições", "Lucro realizado", "Não realizado"].map((k) => (
                  <div key={k} className="rounded-lg border border-line px-3 py-2">
                    <p className="text-muted">{k}</p>
                    <p className="font-mono mt-0.5 text-muted">sem dados</p>
                  </div>
                ))}
              </div>
            </div>
            <div className="flex flex-col items-center">
              <AICore state={core} />
              <p className="panel-title mt-1">AI Core · {core}</p>
            </div>
          </div>

          <div className="hidden sm:flex mt-6 gap-3">
            <button className="btn-primary inline-flex items-center gap-2" disabled title="Disponível na etapa 5">
              <ArrowDownToLine size={16} /> DEPOSITAR
            </button>
            <button className="btn-ghost inline-flex items-center gap-2 border-line" disabled title="Disponível na etapa 5">
              <ArrowUpFromLine size={16} /> SACAR
            </button>
            <StopButton confirming={confirming} setConfirming={setConfirming} onStop={onStop} stopping={stopping} className="ml-auto" />
          </div>
          {stopMsg && <p className="mt-3 text-[13px] text-[#8fb6ff]">{stopMsg}</p>}
        </section>

        {/* Bot */}
        <section className="panel p-5">
          <p className="panel-title">Motor de trading</p>
          <dl className="mt-3 space-y-2 text-[13px]">
            <Row k="Modo" v={data?.settings ? MODE_LABEL[data.settings.mode] : "—"} />
            <Row k="Novas entradas" v={data?.settings ? (data.settings.trading_enabled ? "liberadas" : "bloqueadas") : "—"} />
            <Row k="Dinheiro real" v={data?.settings?.real_trading_unlocked ? "desbloqueado" : "bloqueado"} />
            <Row k="Hunter" v={hb?.info?.modules?.hunter ? "instalado" : "não instalado (etapa 4)"} />
            <Row k="Execução" v={hb?.info?.modules?.execution ? "instalada" : "não instalada (etapa 6)"} />
          </dl>
          <p className="text-[12px] text-muted mt-4">
            O STOP BOT bloqueia novas entradas no banco e no motor. Ele não vende posições sozinho.
          </p>
        </section>

        {/* System health */}
        <section className="panel p-5">
          <p className="panel-title">System Health</p>
          <ul className="mt-3 space-y-3 text-[13px]">
            <HealthRow
              icon={<Server size={15} />}
              label="Worker 24/7"
              ok={online}
              detail={hb ? `${hb.worker_id} · v${hb.version ?? "?"} · ${timeAgo(hb.last_seen, now)}` : "nunca conectou (falta publicar no Railway)"}
            />
            <HealthRow
              icon={<Database size={15} />}
              label="Banco (Supabase SP)"
              ok={data?.database.ok ?? false}
              detail={data ? (data.database.ok ? "respondendo" : data.database.error ?? "erro") : "verificando…"}
            />
            <HealthRow icon={<ShieldCheck size={15} />} label="Sessão" ok detail="senha + 2FA verificados" />
            <HealthRow
              icon={<Activity size={15} />}
              label="Último erro do motor"
              ok={!hb?.info?.last_error}
              detail={hb?.info?.last_error ?? "nenhum"}
            />
          </ul>
        </section>

        {/* Integrations */}
        <section className="panel p-5">
          <p className="panel-title">Integrações</p>
          <ul className="mt-3 space-y-2.5 text-[13px]">
            {INTEGRATIONS.map((i) => {
              const present = hb?.info?.integrations?.[i.id];
              const label = !online
                ? "desconhecido · worker offline"
                : i.envVars.length === 0
                  ? `API pública · entra na etapa ${i.stage}`
                  : present
                    ? "credencial presente"
                    : `pendente · falta ${i.envVars.join(", ")}`;
              const tone = online && present && i.envVars.length > 0 ? "text-[#1fd17a]" : "text-muted";
              return (
                <li key={i.id} className="flex flex-col">
                  <span className="text-ink">{i.name}</span>
                  <span className={`text-[12px] ${tone}`}>{label}</span>
                </li>
              );
            })}
          </ul>
        </section>

        {/* Alerts */}
        <section className="panel p-5">
          <p className="panel-title">Alertas</p>
          {data && data.alerts.length === 0 && <p className="text-[13px] text-muted mt-3">Nenhum alerta ainda.</p>}
          <ul className="mt-3 space-y-3">
            {data?.alerts.map((a) => (
              <li key={a.id} className="text-[13px]">
                <div className="flex items-center gap-2">
                  <span className={`h-1.5 w-1.5 rounded-full ${a.level === "critical" ? "bg-[#ff4d5e]" : a.level === "warning" ? "bg-[#f5a524]" : a.level === "success" ? "bg-[#1fd17a]" : "bg-[#347EFF]"}`} />
                  <span className="font-semibold tracking-wide">{a.title}</span>
                  <span className="ml-auto text-[11px] text-muted">{timeAgo(a.created_at, now)}</span>
                </div>
                {a.body && <p className="text-muted mt-0.5 pl-3.5">{a.body}</p>}
              </li>
            ))}
          </ul>
          {data && data.commands.length > 0 && (
            <>
              <p className="panel-title mt-5">Últimos comandos</p>
              <ul className="mt-2 space-y-1.5 text-[12px]">
                {data.commands.map((c) => (
                  <li key={c.id} className="flex gap-2">
                    <span className="font-mono">{c.type}</span>
                    <span className="text-muted">{c.status}</span>
                    <span className="ml-auto text-muted">{timeAgo(c.created_at, now)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      </main>

      {/* Mobile action bar: STOP BOT always reachable */}
      <nav className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-line bg-void/95 backdrop-blur px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))] grid grid-cols-3 gap-2">
        <button className="btn-primary text-[12px] px-2" disabled title="Disponível na etapa 5">DEPOSITAR</button>
        <button className="btn-ghost text-[12px] border-line" disabled title="Disponível na etapa 5">SACAR</button>
        <StopButton confirming={confirming} setConfirming={setConfirming} onStop={onStop} stopping={stopping} compact />
      </nav>
    </div>
  );
}

function StopButton(props: {
  confirming: boolean;
  setConfirming: (v: boolean) => void;
  onStop: () => void;
  stopping: boolean;
  compact?: boolean;
  className?: string;
}) {
  const { confirming, setConfirming, onStop, stopping, compact, className = "" } = props;
  if (confirming) {
    return (
      <div className={`flex gap-2 ${className}`}>
        <button className="btn-stop flex-1" onClick={onStop} disabled={stopping}>
          {stopping ? "PARANDO…" : compact ? "CONFIRMAR" : "CONFIRMAR PARADA"}
        </button>
        {!compact && (
          <button className="btn-ghost" onClick={() => setConfirming(false)}>
            Cancelar
          </button>
        )}
      </div>
    );
  }
  return (
    <button className={`btn-stop inline-flex items-center justify-center gap-2 ${compact ? "text-[12px] px-2" : ""} ${className}`} onClick={() => setConfirming(true)}>
      <OctagonX size={16} /> STOP BOT
    </button>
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
        <p className="text-ink">{label}</p>
        <p className="text-[12px] text-muted break-words">{detail}</p>
      </div>
    </li>
  );
}
