"use server";

import { revalidatePath } from "next/cache";
import { sessionGate } from "@/lib/session";
import { rpcMessage } from "@/lib/totp";

export type ActionState = { ok?: boolean; message?: string };

async function gate() {
  const g = await sessionGate();
  if (g.gate !== "ok") return { error: "Sessão sem 2FA. Entre novamente." as const, supabase: g.supabase };
  return { error: null, supabase: g.supabase };
}

export async function setPumpEnabled(enabled: boolean): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const { error: e } = await supabase.rpc("set_pump_enabled", { p_enabled: enabled });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/pump");
  return {
    ok: true,
    message: enabled
      ? "Robô ligado. Ele analisa os lançamentos a cada 30 s e só compra quando tudo passa nos filtros, no RugCheck e na IA."
      : "Robô desligado. Nenhuma compra nova; posições abertas continuam protegidas até sair.",
  };
}

export async function closePumpPosition(positionId: string | null): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const { error: e } = await supabase.rpc("request_pump_close", { p_position: positionId });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  return { ok: true, message: "Venda enviada ao motor. O resultado aparece nos alertas após a confirmação on-chain." };
}
