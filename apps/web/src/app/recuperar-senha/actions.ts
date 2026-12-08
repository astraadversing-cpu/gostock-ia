"use server";

import { headers } from "next/headers";
import { createSupabaseServer } from "@/lib/supabase/server";

export type RecoveryState = { error?: string; success?: string };

const ALLOWED_HOSTS = new Set([
  "gostockweb-production.up.railway.app",
  "gostock-web-alt-production.up.railway.app",
]);

export async function requestPasswordReset(_prev: RecoveryState, form: FormData): Promise<RecoveryState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { error: "Informe um e-mail válido." };
  }

  const h = await headers();
  const origin = h.get("origin");
  if (!origin) return { error: "Não foi possível validar o endereço desta sessão. Recarregue a página." };

  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return { error: "Endereço de recuperação inválido." };
  }
  if (!ALLOWED_HOSTS.has(base.hostname)) {
    return { error: "Use o endereço oficial da GoStock para solicitar a recuperação." };
  }

  const supabase = await createSupabaseServer();
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${base.origin}/auth/confirm?next=/redefinir-senha`,
  });
  if (error) return { error: "Não foi possível enviar o e-mail agora. Tente novamente em alguns minutos." };

  return { success: "Se esse e-mail estiver cadastrado, você receberá um link para criar uma nova senha." };
}
