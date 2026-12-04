"use server";

import { redirect } from "next/navigation";
import { createSupabaseServer } from "@/lib/supabase/server";
import { requestMeta } from "@/lib/session";

export type EnrollState = { factorId?: string; qr?: string; secret?: string; error?: string };
export type VerifyState = { error?: string };

export async function startEnrollment(): Promise<EnrollState> {
  const supabase = await createSupabaseServer();
  const { data: factors } = await supabase.auth.mfa.listFactors();
  // Remove abandoned, unverified factors before creating a new one.
  for (const f of factors?.all ?? []) {
    if (f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id });
  }
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: "totp",
    issuer: "GoStock.IA",
    friendlyName: `GoStock.IA ${new Date().toISOString().slice(0, 16)}`,
  });
  if (error || !data) return { error: error?.message ?? "Não foi possível iniciar o 2FA." };
  return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
}

export async function verifyCode(_prev: VerifyState, form: FormData): Promise<VerifyState> {
  const factorId = String(form.get("factorId") ?? "");
  const code = String(form.get("code") ?? "").replace(/\s/g, "");
  const enrolling = form.get("enrolling") === "1";
  if (!/^\d{6}$/.test(code)) return { error: "Digite os 6 números do aplicativo autenticador." };

  const supabase = await createSupabaseServer();
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) return { error: "Código inválido ou expirado." };

  const { ip, ua } = await requestMeta();
  await supabase.rpc("record_auth_event", {
    p_action: enrolling ? "auth.mfa_enrolled" : "auth.mfa_verified",
    p_ip: ip,
    p_ua: ua,
    p_details: {},
  });
  redirect("/");
}

export async function logout() {
  const supabase = await createSupabaseServer();
  const { ip, ua } = await requestMeta();
  await supabase.rpc("record_auth_event", { p_action: "auth.logout", p_ip: ip, p_ua: ua, p_details: {} }).then(
    () => undefined,
    () => undefined,
  );
  await supabase.auth.signOut();
  redirect("/login");
}
