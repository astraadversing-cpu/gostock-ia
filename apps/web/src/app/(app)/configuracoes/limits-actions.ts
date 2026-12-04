"use server";

import { revalidatePath } from "next/cache";
import { sessionGate } from "@/lib/session";

export type LimitsState = { ok?: string; error?: string };

// [min, max] per field. The database enforces the same limits again.
const RULES: Record<string, [number, number, boolean?]> = {
  max_exposure_pct: [1, 100],
  position_size_pct: [1, 100],
  max_per_trade_usd: [1, 100_000],
  max_loss_per_trade_usd: [0.5, 10_000],
  max_daily_loss_usd: [1, 100_000],
  max_drawdown_pct: [1, 100],
  max_open_positions: [1, 20, true],
  max_slippage_bps: [10, 2000, true],
  min_operational_capital_usd: [1, 100_000],
  paper_capital_usd: [100, 1_000_000],
};

export async function saveLimits(_prev: LimitsState, form: FormData): Promise<LimitsState> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { error: "Sessão expirada. Entre novamente com 2FA." };
  const patch: Record<string, number> = {};
  for (const [k, [min, max, isInt]] of Object.entries(RULES)) {
    const raw = String(form.get(k) ?? "").replace(",", ".").trim();
    if (raw === "") continue;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max || (isInt && !Number.isInteger(v))) return { error: `Valor inválido em ${k.replaceAll("_", " ")}: use entre ${min} e ${max}.` };
    patch[k] = v;
  }
  if (patch.max_loss_per_trade_usd != null && patch.max_per_trade_usd != null && patch.max_loss_per_trade_usd > patch.max_per_trade_usd) {
    return { error: "A perda máxima por operação não pode ser maior que o valor máximo por operação." };
  }
  const { error } = await supabase.rpc("update_risk_limits", { p: patch });
  if (error) return { error: error.message };
  revalidatePath("/configuracoes");
  return { ok: "Limites salvos e registrados na auditoria. O motor usa os novos valores no próximo ciclo." };
}
