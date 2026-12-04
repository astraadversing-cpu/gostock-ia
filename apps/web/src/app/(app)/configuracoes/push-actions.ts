"use server";

import { sessionGate } from "@/lib/session";

export async function getPushPublicKey(): Promise<string | null> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return null;
  const { data } = await supabase.from("app_config").select("value").eq("key", "vapid_public").maybeSingle();
  return (data?.value as string) ?? null;
}

export async function savePushSubscription(sub: { endpoint: string; keys: { p256dh: string; auth: string } }, device: string) {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false, message: "Sessão sem 2FA. Entre novamente." };
  const { error } = await supabase.rpc("save_push_subscription", { p_endpoint: sub.endpoint, p_p256dh: sub.keys.p256dh, p_auth: sub.keys.auth, p_device: device });
  if (error) return { ok: false, message: error.message };
  return { ok: true, message: "Este aparelho vai receber notificações." };
}

export async function sendTestNotification() {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false, message: "Sessão sem 2FA. Entre novamente." };
  const { error } = await supabase.rpc("send_test_notification");
  if (error) return { ok: false, message: error.message };
  return { ok: true, message: "Teste enviado. Bloqueie a tela: deve chegar em poucos segundos." };
}
