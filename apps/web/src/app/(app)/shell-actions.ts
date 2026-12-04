"use server";

import { revalidatePath } from "next/cache";
import { normalizePrefs, type UiPrefs } from "@gostock/core";
import { sessionGate } from "@/lib/session";

export async function savePrefs(patch: Partial<UiPrefs>): Promise<{ ok: boolean; prefs?: UiPrefs; error?: string }> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false, error: "Sessão expirada." };
  // Normalize so only known, well-typed values reach the database.
  const clean = normalizePrefs(patch);
  const body: Record<string, unknown> = {};
  for (const k of Object.keys(patch) as (keyof UiPrefs)[]) body[k] = clean[k];
  const { data, error } = await supabase.rpc("update_ui_prefs", { p_prefs: body });
  if (error) return { ok: false, error: error.message };
  return { ok: true, prefs: normalizePrefs(data) };
}

export async function markAlertsRead(ids?: string[]): Promise<{ ok: boolean }> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { ok: false };
  let q = supabase.from("alerts").update({ read_at: new Date().toISOString() }).is("read_at", null);
  if (ids?.length) q = q.in("id", ids);
  const { error } = await q;
  revalidatePath("/alertas");
  return { ok: !error };
}
