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

const num = (v: FormDataEntryValue | null) => Number(String(v ?? "").replace(",", "."));

/** Saves the Deriv App ID + personal token (server-only storage). Needs a fresh 2FA code. */
export async function saveDerivCredentials(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  const { error: e } = await supabase.rpc("set_deriv_credentials", {
    p_app_id: String(form.get("app_id") ?? ""),
    p_token: String(form.get("token") ?? ""),
  });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/binarias");
  return { ok: true, message: "Deriv conectada. Em até 20 segundos a conta e o saldo aparecem aqui." };
}

export async function removeDerivCredentials(): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const { error: e } = await supabase.rpc("clear_deriv_credentials");
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/binarias");
  return { ok: true, message: "Conexão com a Deriv removida e robô desligado." };
}

export async function saveBinarySettings(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const p = {
    account_type: String(form.get("account_type")) === "demo" ? "demo" : "real",
    symbol: String(form.get("symbol") ?? "R_100"),
    stake: num(form.get("stake")),
    duration: Math.round(num(form.get("duration"))),
    duration_unit: String(form.get("duration_unit")) === "t" ? "t" : "m",
    max_trades_day: Math.round(num(form.get("max_trades_day"))),
    daily_loss_limit: num(form.get("daily_loss_limit")),
    max_consecutive_losses: Math.round(num(form.get("max_consecutive_losses"))),
    min_confidence: Math.round(num(form.get("min_confidence"))),
    min_payout_pct: Math.round(num(form.get("min_payout_pct"))),
  };
  if (Object.values(p).some((v) => typeof v === "number" && !Number.isFinite(v))) return { ok: false, message: "Confira os números." };
  const { error: e } = await supabase.rpc("set_binary_settings", { p });
  if (e) return { ok: false, message: /check constraint/i.test(e.message) ? "Algum valor está fora do permitido (aposta entre 0,35 e 50)." : rpcMessage(e.message) };
  revalidatePath("/binarias");
  return { ok: true, message: "Ajustes salvos." };
}

/** Turning the robot ON uses real money: fresh 2FA code required. Turning OFF never asks for anything. */
export async function setBinaryEnabled(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const on = String(form.get("on")) === "1";
  if (on) {
    const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
    if (totp) return { ok: false, message: totp };
  }
  const { error: e } = await supabase.rpc("set_binary_settings", { p: { enabled: on } });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/binarias");
  return { ok: true, message: on ? "Robô de binárias LIGADO." : "Robô de binárias desligado. Contrato aberto, se houver, termina sozinho no vencimento." };
}

/** Deriv wallet ⇄ Options account, run by the engine. Money never leaves Deriv. Fresh 2FA code required. */
export async function requestDerivTransfer(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const amount = num(form.get("amount"));
  const direction = String(form.get("direction")) === "to_wallet" ? "to_wallet" : "to_options";
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Digite um valor." };
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  const { error: e } = await supabase.rpc("request_binary_transfer", { p_amount: amount, p_direction: direction });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/binarias");
  return { ok: true, message: "Pedido enviado. Em alguns segundos o resultado aparece abaixo e o saldo atualiza." };
}

/** Registers the Deriv USDC (Solana) deposit address. Same rule as the withdrawal wallet: usable 24 h later. */
export async function setDerivAddress(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  const { data, error: e } = await supabase.rpc("set_deriv_deposit_address", { p_address: String(form.get("address") ?? "") });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/binarias");
  const at = new Date((data as { active_from: string }).active_from).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  return { ok: true, message: `Endereço da Deriv salvo. Por segurança, envios para ele liberam em ${at}.` };
}

/** Sends USDC from the GoStock wallet to the Deriv address (rede Solana). Fresh 2FA code required. */
export async function sendToDeriv(_p: ActionState, form: FormData): Promise<ActionState> {
  const { error, supabase } = await gate();
  if (error) return { ok: false, message: error };
  const amount = num(form.get("amount"));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, message: "Digite um valor." };
  const totp = await verifyFreshTotp(supabase, String(form.get("code") ?? ""));
  if (totp) return { ok: false, message: totp };
  const { error: e } = await supabase.rpc("request_deriv_deposit", { p_amount: Math.round(amount * 100) / 100 });
  if (e) return { ok: false, message: rpcMessage(e.message) };
  revalidatePath("/binarias");
  revalidatePath("/carteira");
  return { ok: true, message: "Envio solicitado. O motor assina na rede Solana; cai na Deriv em ~1 minuto." };
}
