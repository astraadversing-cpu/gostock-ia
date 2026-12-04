"use server";

import { revalidatePath } from "next/cache";
import { validateNewPassword } from "@gostock/core";
import { sessionGate } from "@/lib/session";

export type FormState = { ok?: string; error?: string };

const MIME_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MAX_BYTES = 5 * 1024 * 1024;

export async function updateName(_prev: FormState, form: FormData): Promise<FormState> {
  const { gate, supabase, user } = await sessionGate();
  if (gate !== "ok" || !user) return { error: "Sessão expirada." };
  const name = String(form.get("display_name") ?? "").trim();
  if (name.length < 1 || name.length > 60) return { error: "Use entre 1 e 60 caracteres." };
  const { error } = await supabase.from("profiles").update({ display_name: name }).eq("id", user.id);
  if (error) return { error: error.message };
  revalidatePath("/", "layout");
  return { ok: "Nome atualizado." };
}

export async function uploadAvatar(_prev: FormState, form: FormData): Promise<FormState> {
  const { gate, supabase, user } = await sessionGate();
  if (gate !== "ok" || !user) return { error: "Sessão expirada." };
  const file = form.get("avatar");
  if (!(file instanceof File) || file.size === 0) return { error: "Escolha uma imagem." };
  const ext = MIME_EXT[file.type];
  if (!ext) return { error: "Formatos aceitos: JPG, PNG ou WEBP." };
  if (file.size > MAX_BYTES) return { error: "A imagem precisa ter até 5 MB." };

  const { data: current } = await supabase.from("profiles").select("avatar_path").eq("id", user.id).single();
  const path = `${user.id}/avatar-${Date.now()}.${ext}`;
  const { error: upErr } = await supabase.storage.from("avatars").upload(path, file, { contentType: file.type, upsert: false });
  if (upErr) return { error: `Falha no envio: ${upErr.message}` };

  const { error } = await supabase.from("profiles").update({ avatar_path: path }).eq("id", user.id);
  if (error) {
    await supabase.storage.from("avatars").remove([path]);
    return { error: error.message };
  }
  if (current?.avatar_path) await supabase.storage.from("avatars").remove([current.avatar_path]);
  revalidatePath("/", "layout");
  return { ok: "Foto atualizada." };
}

export async function changeOwnPassword(_prev: FormState, form: FormData): Promise<FormState> {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return { error: "Sessão expirada." };
  const pw = String(form.get("password") ?? "");
  if (pw !== String(form.get("confirm") ?? "")) return { error: "As senhas não conferem." };
  const problem = validateNewPassword(pw);
  if (problem) return { error: problem };
  const { error } = await supabase.auth.updateUser({ password: pw });
  if (error) return { error: error.message };
  await supabase.rpc("complete_password_change");
  return { ok: "Senha alterada." };
}
