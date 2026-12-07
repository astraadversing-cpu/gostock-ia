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

  const startedAt = Date.now();
  const mark = (stage: string) => console.info("[login-diagnostic]", stage, Date.now() - startedAt);
  mark("begin");
  const supabase = await createSupabaseServer();
  mark("supabase-client-ready");
  const { ip, ua } = await requestMeta();
  mark("request-meta-ready");

  mark("login_guard:start");
  const { data: allowed, error: guardError } = await supabase.rpc("login_guard", { p_ip: ip });
  mark(guardError ? "login_guard:error" : "login_guard:done");
  if (allowed === false) {
    return { error: "Muitas tentativas. Aguarde 15 minutos." };
  }

  const fail = async (reason: string) => {
    mark("record_auth_event_failed:start");
    await supabase.rpc("record_auth_event", { p_action: "auth.login_failed", p_ip: ip, p_ua: ua, p_details: { reason } });
    mark("record_auth_event_failed:done");
    return { error: GENERIC };
  };

  if (email !== OWNER_EMAIL) return fail("email_not_owner");

  // First access: the owner account does not exist yet.
  mark("owner_exists:start");
  const { data: exists, error: ownerExistsError } = await supabase.rpc("owner_exists");
  mark(ownerExistsError ? "owner_exists:error" : "owner_exists:done");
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

  mark("signInWithPassword:start");
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  mark(error ? "signInWithPassword:error" : "signInWithPassword:done");
  if (error) {
    if (/confirm/i.test(error.message)) return { error: "E-mail ainda não confirmado. Abra o link enviado para sua caixa de entrada." };
    return fail("bad_credentials");
  }
  mark("record_auth_event_success:start");
  await supabase.rpc("record_auth_event", { p_action: "auth.login", p_ip: ip, p_ua: ua, p_details: {} });
  mark("record_auth_event_success:done");
  redirect("/mfa");
}
