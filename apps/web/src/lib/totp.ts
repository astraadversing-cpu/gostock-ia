import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Fresh 2FA check for sensitive actions (withdrawals, real-money unlock). */
export async function verifyFreshTotp(supabase: SupabaseClient, code: string): Promise<string | null> {
  const clean = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return "Digite os 6 números do aplicativo autenticador.";
  const { data } = await supabase.auth.mfa.listFactors();
  const factor = data?.totp?.find((f) => f.status === "verified");
  if (!factor) return "Nenhum fator 2FA verificado.";
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code: clean });
  return error ? "Código 2FA inválido ou expirado." : null;
}

export function rpcMessage(message: string) {
  // Postgres exceptions come back as plain text; keep only the reason.
  return message.replace(/^.*?ERROR:\s*/i, "").replace(/_/g, " ");
}
