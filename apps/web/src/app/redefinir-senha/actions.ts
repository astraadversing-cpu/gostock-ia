"use server";

import { redirect } from "next/navigation";
import { validateNewPassword } from "@gostock/core";
import { createSupabaseServer } from "@/lib/supabase/server";

export type ResetState = { error?: string };

export async function setRecoveredPassword(_prev: ResetState, form: FormData): Promise<ResetState> {
  const password = String(form.get("password") ?? "");
  const confirm = String(form.get("confirm") ?? "");
  if (password !== confirm) return { error: "As senhas não conferem." };
  const problem = validateNewPassword(password);
  if (problem) return { error: problem };

  const supabase = await createSupabaseServer();
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError || !user) return { error: "Link expirado ou inválido. Solicite uma nova recuperação." };

  const { error } = await supabase.auth.updateUser({ password });
  if (error) return { error: "Não foi possível atualizar a senha. Solicite um novo link e tente novamente." };

  await supabase.auth.signOut({ scope: "local" });
  redirect("/login");
}
