import "server-only";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { createSupabaseServer } from "@/lib/supabase/server";

export async function requestMeta() {
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "").split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  const ua = h.get("user-agent") ?? "";
  return { ip, ua };
}

export type Gate = "login" | "mfa" | "password" | "ok";

/** Where must this session go next? Login → 2FA → password change → terminal. */
export async function sessionGate() {
  const supabase = await createSupabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { gate: "login" as Gate, supabase, user: null };

  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel !== "aal2") return { gate: "mfa" as Gate, supabase, user };

  const { data: profile } = await supabase.from("profiles").select("must_change_password").eq("id", user.id).single();
  if (!profile || profile.must_change_password) return { gate: "password" as Gate, supabase, user };

  return { gate: "ok" as Gate, supabase, user };
}

const GATE_PATH: Record<Gate, string> = { login: "/login", mfa: "/mfa", password: "/trocar-senha", ok: "/" };

/** Use at the top of a page: sends the user to the step they must complete. */
export async function requireGate(expected: Gate) {
  const s = await sessionGate();
  if (s.gate !== expected) redirect(GATE_PATH[s.gate]);
  return s;
}
