"use server";

import { createHash, timingSafeEqual } from "node:crypto";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { createSupabaseServer } from "@/lib/supabase/server";
import { OWNER_EMAIL } from "@/lib/env";
import { requestMeta } from "@/lib/session";

export type LoginState = { error?: string; info?: string };

const GENERIC = "E-mail ou senha inválidos.";
const TEMPORARY = "A proteção de acesso está temporariamente indisponível. Aguarde alguns instantes e tente novamente.";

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
  const guardRequest = supabase
    .rpc("login_guard", { p_ip: ip })
    .abortSignal(AbortSignal.timeout(5000));
  const guardTimeout = new Promise<{ data: null; error: Error }>((resolve) =>
    setTimeout(() => resolve({ data: null, error: new Error("login_guard_timeout") }), 5500)
  );
  const { data: allowed, error: guardError } = await Promise.race([guardRequest, guardTimeout]);
  mark(guardError ? "login_guard:error" : "login_guard:done");

  // Fail closed: never authenticate when the rate-limit check could not be verified.
  if (guardError || typeof allowed !== "boolean") {
    console.error("[login-diagnostic] login_guard_unavailable", guardError?.message ?? "invalid response");
    return { error: TEMPORARY };
  }
  if (allowed === false) {
    return { error: "Muitas tentativas. Aguarde 15 minutos." };
  }

  const fail = async (reason: string): Promise<LoginState> => {
    mark("record_auth_event_failed:start");
    const { error: auditError } = await supabase
      .rpc("record_auth_event", {
        p_action: "auth.login_failed",
        p_ip: ip,
        p_ua: ua,
        p_details: { reason },
      })
      .abortSignal(AbortSignal.timeout(5000));
    mark(auditError ? "record_auth_event_failed:error" : "record_auth_event_failed:done");
    if (auditError) {
      console.error("[login-diagnostic] failed_attempt_audit_unavailable", auditError.message);
      return { error: TEMPORARY };
    }
    return { error: GENERIC };
  };

  if (email !== OWNER_EMAIL) return fail("email_not_owner");

  // First access: the owner account does not exist yet.
  mark("owner_exists:start");
  const { data: exists, error: ownerExistsError } = await supabase
    .rpc("owner_exists")
    .abortSignal(AbortSignal.timeout(8000));
  mark(ownerExistsError ? "owner_exists:error" : "owner_exists:done");
  if (ownerExistsError || typeof exists !== "boolean") {
    console.error("[login-diagnostic] owner_exists_unavailable", ownerExistsError?.message ?? "invalid response");
    return { error: TEMPORARY };
  }

  if (exists === false) {
    const initial = process.env.OWNER_INITIAL_PASSWORD;
    if (!initial) return { error: "Acesso inicial não configurado: defina OWNER_INITIAL_PASSWORD no ambiente do serviço." };
    if (!sameSecret(password, initial)) return fail("bad_initial_password");

    const h = await headers();
    const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${origin}/auth/confirm` },
    });
    if (error) return { error: "Não foi possível criar o acesso inicial. Tente novamente em instantes." };
    await supabase
      .rpc("record_auth_event", {
        p_action: "auth.signup_requested",
        p_ip: ip,
        p_ua: ua,
        p_details: {},
      })
      .abortSignal(AbortSignal.timeout(3000));
    if (!data.session) {
      return { info: "Conta criada. Confirme pelo link enviado para seu e-mail e depois entre com a mesma senha." };
    }
    redirect("/mfa");
  }

  mark("signInWithPassword:start");
  const signInRequest = supabase.auth.signInWithPassword({ email, password });
  const signInTimeout = new Promise<{ error: Error }>((resolve) =>
    setTimeout(() => resolve({ error: new Error("auth_service_timeout") }), 10000)
  );
  const { error } = await Promise.race([signInRequest, signInTimeout]);
  mark(error ? "signInWithPassword:error" : "signInWithPassword:done");
  if (error?.message === "auth_service_timeout") {
    console.error("[login-diagnostic] auth_service_unavailable: timeout");
    return { error: TEMPORARY };
  }
  if (error) {
    if (/confirm/i.test(error.message)) return { error: "E-mail ainda não confirmado. Abra o link enviado para sua caixa de entrada." };
    return fail("bad_credentials");
  }

  mark("record_auth_event_success:start");
  const { error: successAuditError } = await supabase
    .rpc("record_auth_event", {
      p_action: "auth.login",
      p_ip: ip,
      p_ua: ua,
      p_details: {},
    })
    .abortSignal(AbortSignal.timeout(3000));
  mark(successAuditError ? "record_auth_event_success:error" : "record_auth_event_success:done");
  if (successAuditError) {
    console.error("[login-diagnostic] successful_login_audit_unavailable", successAuditError.message);
  }
  redirect("/mfa");
}
