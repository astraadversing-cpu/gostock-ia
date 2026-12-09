"use server";

import { revalidatePath } from "next/cache";
import { sessionGate } from "@/lib/session";
import { rpcMessage, verifyFreshTotp } from "@/lib/totp";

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


export async function requestPumpWithdrawal(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };

  const asset = String(form.get("asset") ?? "");
  if (asset !== "USDC" && asset !== "SOL") return { ok: false, message: "Ativo inválido." };
  const amount = Number(String(form.get("amount") ?? "").replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Valor inválido." };

  const { data: heartbeat } = await supabase
    .from("worker_heartbeats")
    .select("info,last_seen").eq("worker_id", "engine-1")
    .order("last_seen", { ascending: false })
    .limit(1)
    .maybeSingle();
  const workerInfo = (heartbeat?.info ?? {}) as { pump?: { wallet?: { status?: string } } };
  const lastSeen = heartbeat?.last_seen ? Date.parse(String(heartbeat.last_seen)) : 0;
  const engineReady = lastSeen > 0 && Date.now() - lastSeen <= 90_000 && workerInfo.pump?.wallet?.status === "ready";
  if (!engineReady) {
    return { ok: false, message: "Motor da Sala Pump offline ou carteira indisponível. Nenhum valor foi reservado. Tente quando o motor estiver online." };
  }

  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };

  const { error: e } = await supabase.rpc("request_pump_withdrawal", { p_asset: asset, p_amount: amount });
  if (e) return { ok: false, message: rpcMessage(e.message) };

  revalidatePath("/pump");
  revalidatePath("/carteira");
  return { ok: true, message: `Saque da Sala Pump reservado: ${amount} ${asset}. O motor envia em até 20 s e confirma somente após finalização na Solana.` };
}
