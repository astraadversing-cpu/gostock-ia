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

export async function setWithdrawalWallet(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const address = String(form.get("address") ?? "").trim();
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  const { data, error: e } = await supabase.rpc("set_withdrawal_wallet", { p_address: address });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/carteira");
  const at = new Date((data as { active_from: string }).active_from).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  return { ok: true, message: `Destino cadastrado. Por segurança, saques para ele liberam em ${at}.` };
}

export async function requestWithdrawal(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const asset = String(form.get("asset") ?? "");
  const amount = Number(String(form.get("amount") ?? "").replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Valor inválido." };
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  const { error: e } = await supabase.rpc("request_withdrawal", { p_asset: asset, p_amount: amount });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/carteira");
  return { ok: true, message: "Saque reservado. O motor envia em até 20 s e só marca como concluído após finalização na rede." };
}

export async function requestYieldWithdrawal(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const amount = Number(String(form.get("amount") ?? "").replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Valor inválido." };
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  // One withdrawal for both wallets (tela inicial + Sala Pump), counting the sum of the two results.
  const { data, error: e } = await supabase.rpc("request_yield_withdrawal_all", { p_amount: Math.floor(amount * 100) / 100 });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/carteira");
  const r = (data ?? {}) as { from_pump?: number; from_main?: number };
  const parts = [Number(r.from_pump) > 0 ? `US$ ${Number(r.from_pump).toFixed(2)} da Sala Pump` : null, Number(r.from_main) > 0 ? `US$ ${Number(r.from_main).toFixed(2)} da carteira principal` : null].filter(Boolean);
  return { ok: true, message: `Saque do rendimento reservado (${parts.join(" + ")}). O capital depositado continua operando. O motor envia em até 20 s.` };
}

export async function convertSol(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const amount = Number(String(form.get("amount") ?? "").replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Valor inválido." };
  const { error: e } = await supabase.rpc("request_convert_sol", { p_amount: amount });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  return { ok: true, message: "Conversão enviada ao motor. O resultado aparece nos alertas e nos saldos após a confirmação on-chain." };
}

export async function unlockRealTrading(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const phrase = String(form.get("phrase") ?? "").trim();
  if (phrase !== "OPERAR COM DINHEIRO REAL") return { ok: false, message: "Digite a frase exatamente como mostrada." };
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  const { error: e } = await supabase.rpc("unlock_real_trading", { p_confirm: phrase });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/carteira");
  return { ok: true, message: "Dinheiro real desbloqueado. Escolha o modo Assistido para aprovar cada entrada." };
}

export async function lockRealTrading(): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const { error: e } = await supabase.rpc("lock_real_trading");
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/carteira");
  return { ok: true, message: "Dinheiro real bloqueado, bot parado e modo Paper restaurado. Posições abertas seguem protegidas." };
}

export async function setMode(mode: "paper" | "assisted" | "autonomous"): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const { error: e } = await supabase.rpc("request_set_mode", { p_mode: mode });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  return { ok: true, message: "Pedido enviado. Ao trocar de modo o bot fica parado até você ligá-lo de novo." };
}
