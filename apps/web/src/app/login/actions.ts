"use server";

import { createHash, timingSafeEqual } from "node:crypto";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { createSupabaseServer } from "@/lib/supabase/server";
import { OWNER_EMAIL } from "@/lib/env";
import { requestMeta } from "@/lib/session";

export type LoginState = { error?: string; info?: string };

const GENERIC = "E-mail ou senha inválidos.";

function sameSecret(a: string, b: string) {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export async function login(_prev: LoginState, form: FormData): Promise<LoginState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  if (!email || !password || password.length > 256) return { error: GENERIC };

  const supabase = await createSupabaseServer();
  const { ip, ua } = await requestMeta();

  const { data: allowed } = await supabase.rpc("login_guard", { p_ip: ip });
  if (allowed === false) {
    return { error: "Muitas tentativas. Aguarde 15 minutos." };
  }

  const fail = async (reason: string) => {
    await supabase.rpc("record_auth_event", { p_action: "auth.login_failed", p_ip: ip, p_ua: ua, p_details: { reason } });
    return { error: GENERIC };
  };

  if (email !== OWNER_EMAIL) return fail("email_not_owner");

  // First access: the owner account does not exist yet.
  const { data: exists } = await supabase.rpc("owner_exists");
  if (exists === false) {
    const initial = process.env.OWNER_INITIAL_PASSWORD;
    if (!initial) return { error: "Acesso inicial não configurado: defina OWNER_INITIAL_PASSWORD na Vercel." };
    if (!sameSecret(password, initial)) return fail("bad_initial_password");

    const h = await headers();
    const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${origin}/auth/confirm` },
    });
    if (error) return { error: `Não foi possível criar o acesso: ${error.message}` };
    await supabase.rpc("record_auth_event", { p_action: "auth.signup_requested", p_ip: ip, p_ua: ua, p_details: {} });
    if (!data.session) {
      return { info: "Conta criada. Confirme pelo link enviado para o seu e-mail e depois entre com a mesma senha." };
    }
    redirect("/mfa");
  }

  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) {
    if (/confirm/i.test(error.message)) return { error: "E-mail ainda não confirmado. Abra o link enviado para sua caixa de entrada." };
    return fail("bad_credentials");
  }
  await supabase.rpc("record_auth_event", { p_action: "auth.login", p_ip: ip, p_ua: ua, p_details: {} });
  redirect("/mfa");
}
