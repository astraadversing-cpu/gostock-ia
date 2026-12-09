"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  cueForAlert,
  deriveBotStatus,
  deriveCoreState,
  isWorkerOnline,
  type BotStatus,
  type CoreState,
  type Heartbeat,
  type SoundCategory,
  type SoundCue,
  type TradingMode,
  type UiPrefs,
} from "@gostock/core";
import { sound } from "@/lib/sound";
import { savePrefs } from "@/app/(app)/shell-actions";

export interface AlertRow {
  id: string;
  level: "info" | "success" | "warning" | "critical";
  type: string;
  title: string;
  body: string | null;
  data: Record<string, unknown> | null;
  created_at: string;
  read_at: string | null;
}

export interface StatusPayload {
  serverTime: string;
  database: { ok: boolean; error?: string };
  heartbeat: Heartbeat | null;
  settings: { mode: TradingMode; trading_enabled: boolean; real_trading_unlocked: boolean } | null;
  alerts: AlertRow[];
  unreadAlerts: number;
  commands: { id: string; type: string; status: string; result: { message?: string } | null; created_at: string }[];
  approvals?: Approval[];
  wallet?: WalletSummary | null;
  activity?: ActivityRow[];
  pump?: PumpSummary | null;
}

/** Sala Pump: its own wallet and books (never mixed with the main wallet). */
export interface PumpSummary {
  enabled: boolean;
  availableUsdc: number;
  availableSol: number;
  withdrawingUsdc: number;
  withdrawingSol: number;
  earnUsdc?: number;
  positionsCostUsd: number;
  positionsValueUsd: number;
  openPositions: number;
  realizedUsd: number;
  depositedUsdc: number;
  depositedSol: number;
}

export interface WalletSummary {
  address: string;
  availableUsdc: number;
  availableSol: number;
  positionsCostUsd: number;
  positionsValueUsd: number;
  openPositions: number;
  withdrawingUsdc: number;
  withdrawingSol: number;
  /** USDC earning interest (Jupiter Lend), interest included. */
  earnUsdc: number;
  /** Interest earned since the start. */
  interestUsd: number;
  realizedUsd: number;
  onchainSol: number | null;
  onchainUsdc: number | null;
  checkedAt: string | null;
  reconciled: boolean | null;
}

export interface ActivityRow {
  id: string;
  kind: string;
  memo: string;
  at: string;
  usdc: number;
  sol: number;
  positions: number;
  realized: number;
}

export interface Approval {
  id: string;
  mint: string;
  symbol: string | null;
  sizeUsd: number;
  score: number | null;
  roundTripCost: number | null;
  reason: string | null;
  aiThesis: string | null;
  expiresAt: string;
}

interface Ctx {
  data: StatusPayload | null;
  connError: string | null;
  now: number;
  online: boolean;
  status: BotStatus;
  core: CoreState;
  prefs: UiPrefs;
  updatePrefs: (patch: Partial<UiPrefs>) => Promise<void>;
  refresh: () => Promise<void>;
  cue: (cue: SoundCue, category?: SoundCategory) => void;
}

const StatusContext = createContext<Ctx | null>(null);
// Near real time: every 3 s while the app is on screen, paused in background, immediate on return.
const POLL_MS = 3_000;

export function useStatus() {
  const c = useContext(StatusContext);
  if (!c) throw new Error("useStatus fora do StatusProvider");
  return c;
}

export function StatusProvider({ initialPrefs, children }: { initialPrefs: UiPrefs; children: React.ReactNode }) {
  const [data, setData] = useState<StatusPayload | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [prefs, setPrefs] = useState(initialPrefs);
  const seen = useRef<Set<string> | null>(null);
  const inflight = useRef(false);
  const router = useRouter();

  useEffect(() => {
    sound?.setPrefs(prefs.sound);
    document.documentElement.dataset.motion = prefs.motion;
  }, [prefs]);

  // Service worker for lock-screen notifications (registered early so the permission tap is a direct gesture).
  useEffect(() => {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  }, []);

  // Browsers need a gesture before audio, and phones pause it again on every lock/background.
  // Owner request (dez/2026): no more pressing "Ativar sons" — with sound on, ANY touch, click or key brings it back,
  // and coming back to the app tries to resume it on its own.
  useEffect(() => {
    if (!prefs.sound.enabled) return;
    const unlock = () => {
      if (!sound?.unlocked) void sound?.unlock();
    };
    const wake = () => {
      if (document.visibilityState === "visible") void sound?.wake();
    };
    const opts = { capture: true, passive: true } as const;
    const gestures = ["pointerdown", "touchend", "click", "keydown"] as const;
    for (const g of gestures) window.addEventListener(g, unlock, opts);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("pageshow", wake);
    return () => {
      for (const g of gestures) window.removeEventListener(g, unlock, opts);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pageshow", wake);
    };
  }, [prefs.sound.enabled]);

  const announce = useCallback(
    (alerts: AlertRow[]) => {
      // First load: remember what exists without replaying old alerts.
      if (!seen.current) {
        seen.current = new Set(alerts.map((a) => a.id));
        return;
      }
      const fresh = alerts.filter((a) => !seen.current!.has(a.id)).reverse();
      // Something happened (deposit, buy, sell…): re-render server pages so every screen shows it now.
      if (fresh.length) router.refresh();
      for (const a of fresh) {
        seen.current.add(a.id);
        const { cue, category } = cueForAlert(a);
        sound?.alert(cue, category);
        if (prefs.notifications.browser && "Notification" in window && Notification.permission === "granted" && document.visibilityState !== "visible") {
          new Notification(`GoStock.IA · ${a.title}`, { body: a.body ?? "", tag: a.id, icon: "/icon-192.png?v=crypto" });
        }
      }
    },
    [prefs.notifications.browser, router],
  );

  const refresh = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const r = await fetch("/api/status", { cache: "no-store" });
      if (r.status === 401) {
        window.location.href = "/login";
        return;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const payload = (await r.json()) as StatusPayload;
      setData(payload);
      setConnError(null);
      announce(payload.alerts);
    } catch (e) {
      setConnError((e as Error).message);
    } finally {
      inflight.current = false;
      setNow(Date.now());
    }
  }, [announce]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => document.visibilityState === "visible" && void refresh(), POLL_MS);
    const wake = () => document.visibilityState === "visible" && void refresh();
    // iPhone PWA: coming back from the background fires pageshow/focus, not always visibilitychange.
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("pageshow", wake);
    window.addEventListener("online", wake);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("online", wake);
    };
  }, [refresh]);

  const updatePrefs = useCallback(async (patch: Partial<UiPrefs>) => {
    setPrefs((p) => ({ ...p, ...patch }));
    const r = await savePrefs(patch);
    if (r.ok && r.prefs) setPrefs(r.prefs);
  }, []);

  const value = useMemo<Ctx>(() => {
    const hb = data?.heartbeat ?? null;
    const online = isWorkerOnline(hb, now);
    const status = deriveBotStatus(hb, data?.settings?.trading_enabled ?? false, now);
    const core = deriveCoreState(status, online && Boolean(hb?.info?.last_error));
    return {
      data,
      connError,
      now,
      online,
      status,
      core,
      prefs,
      updatePrefs,
      refresh,
      cue: (c, cat = "ui") => sound?.play(c, cat),
    };
  }, [data, connError, now, prefs, updatePrefs, refresh]);

  return <StatusContext.Provider value={value}>{children}</StatusContext.Provider>;
}
