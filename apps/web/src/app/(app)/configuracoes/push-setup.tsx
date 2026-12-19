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

/** A subscription created under an old VAPID key can never receive pushes
 *  signed with the current key (the push service answers 403 forever), so
 *  it must be dropped and recreated instead of blindly reused. */
function subscriptionUsesKey(sub: PushSubscription, publicKey: string): boolean {
  const current = sub.options.applicationServerKey;
  if (!current) return false;
  const expected = b64ToBytes(publicKey);
  const actual = new Uint8Array(current);
  return actual.length === expected.length && actual.every((value, i) => value === expected[i]);
}

/** Ensure this device has a subscription under the current VAPID key AND
 *  that the server has it stored. Re-saving on every visit restores the
 *  server row if it was deleted (e.g. in the vault cleanup) — otherwise
 *  the UI said "on" while the engine had nowhere to send to. The save is
 *  an idempotent upsert by endpoint. */
async function syncSubscription(reg: ServiceWorkerRegistration): Promise<void> {
  const key = await getPushPublicKey();
  if (!key) throw new Error("Chave de notificações ainda não foi gerada pelo motor. Tente de novo em 1 minuto.");
  let sub = await reg.pushManager.getSubscription();
  if (sub && !subscriptionUsesKey(sub, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: b64ToBytes(key) as BufferSource,
    });
  }
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  const res = await savePushSubscription(json, navigator.userAgent);
  if (!res.ok) throw new Error(res.message);
}

/** Lock-screen notifications (Web Push). On iPhone this only works from
 *  the installed PWA (Add to Home Screen, iOS 16.4+): in Safari the Push
 *  API is absent, so we show install instructions instead. */
export function PushSetup() {
  const [state, setState] = useState<State>("checking");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
      const standalone =
        window.matchMedia("(display-mode: standalone)").matches ||
        (navigator as { standalone?: boolean }).standalone === true;
      if (isIos && !standalone) return setState("needs_install");
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window))
        return setState("unsupported");
      if (Notification.permission === "denied") return setState("denied");
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (!sub || Notification.permission !== "granted") return setState("off");
      // Device says subscribed: only show "on" after the server confirms
      // it has this endpoint stored under the current VAPID key.
      try {
        const registration = reg ?? (await navigator.serviceWorker.register("/sw.js"));
        await syncSubscription(registration);
        if (!cancelled) setState("on");
      } catch {
        if (!cancelled) {
          setState("off");
          setMsg({
            ok: false,
            text: "Não consegui sincronizar este aparelho com o servidor. Toque em Ativar notificações para tentar de novo.",
          });
        }
      }
    })().catch(() => {
      if (!cancelled) setState("off");
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function enable() {
    setBusy(true);
    setMsg(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") return setState(permission === "denied" ? "denied" : "off");
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      await syncSubscription(reg);
      setState("on");
      setMsg({ ok: true, text: "Notificações ativadas neste aparelho." });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Falha ao ativar." });
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await sendTestNotification();
      setMsg({ ok: res.ok, text: res.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <p className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
        <BellRing size={14} /> Notificações push (celular)
      </p>
      {state === "needs_install" && (
        <div className="space-y-1 text-[12px] text-muted">
          <p>No iPhone, as notificações só funcionam com o app na Tela de Início:</p>
          <p className="flex items-center gap-1">
            1. No Safari, toque em <Share size={13} /> Compartilhar
          </p>
          <p>
            2. <b className="text-ink">Adicionar à Tela de Início</b>
          </p>
          <p>3. Abra pelo ícone novo, volte aqui em Ajustes e toque em Ativar notificações</p>
        </div>
      )}
      {state === "unsupported" && (
        <p className="text-[12px] text-muted">Este navegador não suporta notificações push.</p>
      )}
      {state === "denied" && (
        <p className="text-[12px] text-muted">
          Notificações bloqueadas. Libere em Ajustes do iPhone → Notificações → GoStock e volte aqui.
        </p>
      )}
      {(state === "off" || state === "on") && (
        <div className="flex flex-wrap items-center gap-2">
          {state === "off" ? (
            <button type="button" className="btn-primary" disabled={busy} onClick={enable}>
              {busy ? "Ativando…" : "Ativar notificações"}
            </button>
          ) : (
            <>
              <span className="chip text-[11px] text-[#3fb950]">✓ Ativas e sincronizadas neste aparelho</span>
              <button type="button" className="btn-ghost" disabled={busy} onClick={test}>
                {busy ? "Enviando…" : "Enviar teste"}
              </button>
            </>
          )}
        </div>
      )}
      <p className="text-[11px] text-muted">
        Você recebe na tela de bloqueio: entrada e saída de operações do robô, lucro/prejuízo
        realizado, erros e parada do motor, e o resumo do dia.
      </p>
      {msg && (
        <p className={`text-[12px] ${msg.ok ? "text-[#3fb950]" : "text-[#f85149]"}`}>{msg.text}</p>
      )}
    </div>
  );
}
