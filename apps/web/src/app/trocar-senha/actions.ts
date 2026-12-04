"use server";

import { redirect } from "next/navigation";
import { validateNewPassword } from "@gostock/core";
import { createSupabaseServer } from "@/lib/supabase/server";

export type PwState = { error?: string };

export async function changePassword(_prev: PwState, form: FormData): Promise<PwState> {
  const pw = String(form.get("password") ?? "");
  const confirm = String(form.get("confirm") ?? "");
  if (pw !== confirm) return { error: "As senhas não conferem." };
  const problem = validateNewPassword(pw);
  if (problem) return { error: problem };
  if (pw === process.env.OWNER_INITIAL_PASSWORD) return { error: "A nova senha não pode ser igual à senha inicial." };

  const supabase = await createSupabaseServer();
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel !== "aal2") redirect("/mfa");

  const { error } = await supabase.auth.updateUser({ password: pw });
  if (error) return { error: `Não foi possível trocar a senha: ${error.message}` };

  const { error: rpcErr } = await supabase.rpc("complete_password_change");
  if (rpcErr) return { error: "Senha trocada, mas não foi possível registrar. Tente de novo." };
  redirect("/");
}
