// Modo Cofre controlado pelo banco: app_config.vault_mode.
// vault_mode=false (ou registro ausente/ilegível) = interface normal,
// com menu completo e saque liberado. Só vault_mode=true mostra o Cofre.
// Aceita tanto uma coluna vault_mode quanto linhas chave/valor.

function parseVaultValue(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(v)) return true;
    if (["false", "0", "no", "off", ""].includes(v)) return false;
    return null;
  }
  if (value && typeof value === "object" && "vault_mode" in value) {
    return parseVaultValue((value as Record<string, unknown>).vault_mode);
  }
  return null;
}

export async function isVaultMode(supabase: {
  from: (table: string) => any;
}): Promise<boolean> {
  try {
    const { data, error } = await supabase.from("app_config").select("*").limit(100);
    if (error || !data) return false;
    const rows = Array.isArray(data) ? data : [data];
    for (const row of rows as Record<string, unknown>[]) {
      if (!row || typeof row !== "object") continue;
      if ("vault_mode" in row) {
        const parsed = parseVaultValue(row.vault_mode);
        if (parsed !== null) return parsed;
      }
      const key = row.key ?? row.name ?? row.config_key;
      if (key === "vault_mode") {
        const parsed = parseVaultValue(row.value ?? row.config_value ?? row.valor);
        if (parsed !== null) return parsed;
      }
    }
  } catch {
    return false;
  }
  return false;
}
