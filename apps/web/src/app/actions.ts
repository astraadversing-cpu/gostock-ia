"use server";

import { sessionGate } from "@/lib/session";

export type StopResult = { ok: boolean; message: string };

export async function stopBot(): Promise<StopResult> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false, message: "Sessão sem 2FA. Entre novamente." };
  const { error } = await supabase.rpc("request_stop_bot");
  if (error) return { ok: false, message: `Falha ao parar: ${error.message}` };
  return { ok: true, message: "Novas entradas bloqueadas. Posições abertas seguem protegidas." };
}
