"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import type { BotStatus } from "@gostock/core";
import {
  Bell,
  BriefcaseBusiness,
  LayoutDashboard,
  LogOut,
  Maximize,
  Network,
  OctagonX,
  Radar,
  Settings,
  Wallet,
  Wifi,
  WifiOff,
  type LucideIcon,
  Crosshair,
  Rocket,
} from "lucide-react";
import { Logo } from "./logo";
import { ApprovalBanner } from "./approval-banner";
import { useStatus } from "./status-provider";
import { stopBot } from "@/app/actions";
import { logout } from "@/app/mfa/actions";

type NavItem = { href: string; label: string; icon: LucideIcon; mobile?: boolean };

// Menu completo (app_config.vault_mode=false): interface normal.
const NAV_FULL: NavItem[] = [
  { href: "/", label: "Terminal", icon: LayoutDashboard, mobile: true },
  { href: "/mercado", label: "Mercado", icon: Radar, mobile: true },
  { href: "/operacoes", label: "Operações", icon: BriefcaseBusiness, mobile: true },
  { href: "/agentes", label: "Agentes", icon: Network },
  { href: "/pump", label: "Sala Pump", icon: Rocket },
  { href: "/smart", label: "Smart Money", icon: Crosshair },
  { href: "/carteira", label: "Carteira", icon: Wallet, mobile: true },
  { href: "/alertas", label: "Alertas", icon: Bell },
  { href: "/configuracoes", label: "Ajustes", icon: Settings, mobile: true },
];

// Menu reduzido só quando app_config.vault_mode=true.
const NAV_VAULT: NavItem[] = [
  { href: "/", label: "Cofre", icon: Wallet, mobile: true },
  { href: "/configuracoes", label: "Ajustes", icon: Settings, mobile: true },
];

const STATUS_TONE: Record<BotStatus, string> = {
  OFFLINE: "text-[#ff8a95] border-[#ff4d5e]/40",
  STOPPED: "text-muted border-line",
  "BOT ONLINE": "text-[#C9F59A] border-[#ffffff]/50",
  "MONITORING MARKET": "text-[#C9F59A] border-[#ffffff]/50",
  "POSITION OPEN": "text-[#C9F59A] border-[#ffffff]/50",
  "EXECUTING ORDER": "text-[#C9F59A] border-[#ffffff]/50",
  "PROTECTING PROFITS": "text-[#ffffff] border-[#ffffff]/50",
};

function Clock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!now) return null;
  const fmt = (tz: string) => now.toLocaleTimeString("pt-BR", { timeZone: tz, hour12: false });
  return <span className="font-mono text-[12px] text-muted hidden lg:inline">BRT {fmt("America/Sao_Paulo")} · UTC {fmt("UTC")}</span>;
}

export function AppShell({ displayName, avatarUrl, vaultMode = false, children }: { displayName: string; avatarUrl: string | null; vaultMode?: boolean; children: React.ReactNode }) {
  const path = usePathname();
  const { status, online, connError, data, refresh, cue } = useStatus();
  const [stopOpen, setStopOpen] = useState(false);
  const [stopMsg, setStopMsg] = useState<string | null>(null);
  const [stopping, startStop] = useTransition();
  const unread = data?.unreadAlerts ?? 0;
  const smartHb = data?.heartbeat?.info?.smart;
  const copyLive = online && smartHb?.ws === "open" && (smartHb.copying ?? 0) > 0;
  const pumpHb = data?.heartbeat?.info?.pump;
  const pumpLive = online && pumpHb?.enabled === true && !pumpHb.blocked;
  const nav = vaultMode ? NAV_VAULT : NAV_FULL;
  const isActive = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));

  const confirmStop = () =>
    startStop(async () => {
      const r = await stopBot();
      setStopMsg(r.message);
      await refresh();
    });

  return (
    <div className="min-h-dvh pb-24 md:pb-10">
      <header className="sticky top-0 z-30 border-b border-line bg-void/85 backdrop-blur pt-[env(safe-area-inset-top)]">
        <div className="mx-auto max-w-6xl px-4 h-14 flex items-center gap-3">
          <Link href="/" onClick={() => cue("nav")}>
            <Logo />
          </Link>
          {!vaultMode && (
            <span className={`hidden sm:inline-flex items-center gap-2 rounded-full border px-2.5 py-1 font-mono text-[11px] ${STATUS_TONE[status]}`}>
              {status}
              {copyLive && <span>COPY LIVE</span>}
              {pumpLive && <span>PUMP LIVE</span>}
            </span>
          )}
          <div className="ml-auto flex items-center gap-3">
            <Clock />
            <button className="hidden md:inline-flex text-muted hover:text-ink" title="Tela cheia" aria-label="Tela cheia" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen(); }}><Maximize size={17} /></button>
            <span title={connError ? `Sem conexão: ${connError}` : "Conectado ao servidor"} className={connError ? "text-[#ff8a95]" : "text-[#ffffff]"}>
              {connError ? <WifiOff size={16} /> : <Wifi size={16} />}
            </span>
            <Link href="/alertas" className="relative text-muted hover:text-ink md:hidden" aria-label="Alertas">
              <Bell size={17} />
              {unread > 0 && <span className="absolute -top-1.5 -right-1.5 min-w-4 h-4 px-1 rounded-full bg-[#ffffff] text-[10px] text-[#06140a] font-semibold grid place-items-center">{unread}</span>}
            </Link>
            {!vaultMode && (
              <button className="hidden sm:inline-flex items-center gap-1 rounded-lg border border-[#ff4d5e]/50 px-3 py-1.5 text-[12px] font-semibold text-[#ff8a95]" onClick={() => { setStopMsg(null); setStopOpen(true); }}>
                <OctagonX size={14} /> STOP BOT
              </button>
            )}
            <Link href="/perfil" title={displayName} className="h-8 w-8 rounded-full overflow-hidden border border-line bg-graphite-2 grid place-items-center text-[11px] font-semibold" onClick={() => cue("nav")}>
              {avatarUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={avatarUrl} alt="" className="h-full w-full object-cover" />
              ) : (
                displayName.slice(0, 2).toUpperCase()
              )}
            </Link>
            <form action={logout} className="hidden sm:block">
              <button className="text-muted hover:text-ink" title="Sair" aria-label="Sair">
                <LogOut size={16} />
              </button>
            </form>
          </div>
        </div>
        <nav className="hidden md:block border-t border-line/60">
          <div className="mx-auto max-w-6xl px-4 flex gap-1 h-11 items-center">
            {nav.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                onClick={() => cue("nav")}
                className={`relative h-8 px-3 rounded-lg inline-flex items-center gap-2 text-[13px] transition-colors ${isActive(n.href) ? "bg-graphite-2 text-ink" : "text-muted hover:text-ink"}`}
              >
                <n.icon size={14} />
                {n.label}
                {n.href === "/alertas" && unread > 0 && <span className="ml-0.5 min-w-4 h-4 px-1 rounded-full bg-[#ffffff] text-[10px] text-[#06140a] font-semibold grid place-items-center">{unread}</span>}
                {isActive(n.href) && <span className="absolute -bottom-[7px] left-3 right-3 h-[2px] rounded-full bg-[#ffffff]" />}
              </Link>
            ))}
          </div>
        </nav>
      </header>

      <main className="mx-auto max-w-6xl px-4 pt-6 page-enter" key={path}>
        <ApprovalBanner />
        {children}
      </main>

      {/* iPhone tab bar */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 border-t border-line bg-void/95 backdrop-blur pb-[env(safe-area-inset-bottom)]">
        <div className="grid grid-cols-5">
          {nav.filter((n) => n.mobile).map((n) => (
            <Link key={n.href} href={n.href} onClick={() => cue("nav")} className={`flex flex-col items-center gap-1 py-2.5 text-[10px] ${isActive(n.href) ? "text-[#ffffff]" : "text-muted"}`}>
              <n.icon size={20} />
              {n.label}
            </Link>
          ))}
        </div>
      </nav>

      {stopOpen && (
        <div className="fixed inset-0 z-50 grid place-items-end sm:place-items-center bg-black/70 backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-labelledby="stop-title">
          <div className="w-full max-w-md panel p-6 modal-enter">
            <div className="flex items-center gap-2 text-[#ff8a95]">
              <OctagonX size={18} />
              <h2 id="stop-title" className="font-semibold tracking-wide">STOP BOT</h2>
            </div>
            {stopMsg ? (
              <>
                <p className="text-[14px] mt-3">{stopMsg}</p>
                <PositionsNote />
                <button className="btn-primary w-full mt-5" onClick={() => setStopOpen(false)}>
                  Fechar
                </button>
              </>
            ) : (
              <>
                <p className="text-[14px] mt-3">Bloqueia imediatamente a abertura de novas posições, no banco e no motor.</p>
                <p className="text-[13px] text-muted mt-2">Não vende nada sozinho. Posições abertas continuam protegidas pelos stops e você decide depois se encerra.</p>
                <div className="flex gap-2 mt-5">
                  <button className="btn-stop flex-1" onClick={confirmStop} disabled={stopping}>
                    {stopping ? "PARANDO…" : "CONFIRMAR PARADA"}
                  </button>
                  <button className="btn-ghost" onClick={() => setStopOpen(false)}>
                    Cancelar
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function PositionsNote() {
  const { data } = useStatus();
  const open = data?.heartbeat?.info?.open_positions ?? 0;
  return (
    <p className="text-[13px] text-muted mt-2">
      {open > 0 ? `${open} posição(ões) aberta(s) seguem protegidas. Veja em Operações.` : "Não há posições abertas."}
    </p>
  );
}
