"use client";

import { useEffect, useState } from "react";
import { BellRing, Share } from "lucide-react";
import { getPushPublicKey, savePushSubscription, sendTestNotification } from "./push-actions";

type State = "checking" | "needs_install" | "unsupported" | "denied" | "off" | "on";

function b64ToBytes(b64: string) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Lock-screen notifications (Web Push). On iPhone this only works in the app added to the Home Screen. */
export function PushSetup() {
  const [state, setState] = useState<State>("checking");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
      const standalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        setState(ios && !standalone ? "needs_install" : "unsupported");
        return;
      }
      if (Notification.permission === "denied") return setState("denied");
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      setState(sub && Notification.permission === "granted" ? "on" : "off");
    })();
  }, []);

  const enable = async () => {
    setBusy(true);
    setMsg(null);
    try {
      // Permission first, straight from the tap (iOS requires a direct user gesture).
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setState(perm === "denied" ? "denied" : "off");
        return;
      }
      const key = await getPushPublicKey();
      if (!key) throw new Error("Motor ainda não publicou a chave de notificações. Tente em 1 minuto.");
      await navigator.serviceWorker.register("/sw.js");
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) }));
      const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
      const r = await savePushSubscription(json, navigator.userAgent);
      setMsg({ ok: r.ok, text: r.message });
      if (r.ok) setState("on");
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    const r = await sendTestNotification();
    setMsg({ ok: r.ok, text: r.message });
    setBusy(false);
  };

  return (
    <div className="space-y-3 pt-3 mt-3 border-t border-line">
      <p className="text-[13px] font-medium flex items-center gap-2">
        <BellRing size={14} className="text-[#B8F548]" /> Notificações na tela de bloqueio
      </p>
      {state === "needs_install" && (
        <div className="text-[12px] text-muted space-y-1">
          <p>No iPhone, as notificações só funcionam com o GoStock.IA instalado na Tela de Início:</p>
          <p className="flex items-center gap-1.5">
            1. No Safari, toque em <Share size={13} className="inline text-ink" /> <b className="text-ink">Compartilhar</b>
          </p>
          <p>2. <b className="text-ink">Adicionar à Tela de Início</b></p>
          <p>3. Abra pelo ícone novo e volte aqui em Ajustes.</p>
        </div>
      )}
      {state === "unsupported" && <p className="text-[12px] text-muted">Este navegador não suporta notificações push.</p>}
      {state === "denied" && <p className="text-[12px] text-[#ff8a95]">Notificações bloqueadas. No iPhone: Ajustes → Notificações → GoStock.IA → Permitir.</p>}
      {(state === "off" || state === "on") && (
        <div className="flex flex-wrap gap-2">
          {state === "off" ? (
            <button className="btn-primary !h-10" disabled={busy} onClick={enable}>
              {busy ? "Ativando…" : "Ativar notificações"}
            </button>
          ) : (
            <span className="chip text-[#1fd17a] border-[#1fd17a]/40">ATIVAS NESTE APARELHO</span>
          )}
          {state === "on" && (
            <button className="btn-ghost !border-line !h-10" disabled={busy} onClick={test}>
              Enviar teste
            </button>
          )}
        </div>
      )}
      <p className="text-[11px] text-muted">Chegam com o app fechado: compras, vendas, lucro/perda, depósitos, saques, aprovações e alertas de risco.</p>
      {msg && <p className={`text-[12px] ${msg.ok ? "text-[#1fd17a]" : "text-[#ff8a95]"}`}>{msg.text}</p>}
    </div>
  );
}
