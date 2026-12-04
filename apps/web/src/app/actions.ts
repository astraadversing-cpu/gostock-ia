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

export async function startBot(): Promise<StopResult> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false, message: "Sessão sem 2FA. Entre novamente." };
  const { error } = await supabase.rpc("request_start_bot");
  if (error) return { ok: false, message: `Falha ao ligar: ${error.message}` };
  return { ok: true, message: "Pedido enviado ao motor." };
}

export async function decideOrder(orderId: string, approve: boolean): Promise<StopResult> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false, message: "Sessão sem 2FA. Entre novamente." };
  const { error } = await supabase.rpc("decide_order", { p_order: orderId, p_approve: approve });
  if (error) return { ok: false, message: error.message.replace(/_/g, " ") };
  return { ok: true, message: approve ? "Aprovada. O motor revalida o risco e a cotação antes de comprar." : "Entrada rejeitada." };
}

export async function closePosition(positionId: string | null): Promise<StopResult> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false, message: "Sessão sem 2FA. Entre novamente." };
  const { error } = await supabase.rpc("request_close_position", { p_position: positionId });
  if (error) return { ok: false, message: error.message.replace(/_/g, " ") };
  return { ok: true, message: positionId ? "Venda a mercado enviada ao motor." : "Encerramento de todas as posições enviado ao motor." };
}
