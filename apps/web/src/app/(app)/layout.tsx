import { normalizePrefs } from "@gostock/core";
import { requireGate } from "@/lib/session";
import { isVaultMode } from "@/lib/vault";
import { AppShell } from "@/components/app-shell";
import { StatusProvider } from "@/components/status-provider";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { supabase, user } = await requireGate("ok");
  const [{ data: profile }, { data: settings }, vaultMode] = await Promise.all([
    supabase.from("profiles").select("display_name,avatar_path").eq("id", user!.id).single(),
    supabase.from("settings").select("ui_prefs").eq("user_id", user!.id).single(),
    // Cofre só com app_config.vault_mode=true; false = menu completo.
    isVaultMode(supabase),
  ]);

  let avatarUrl: string | null = null;
  if (profile?.avatar_path) {
    const { data } = await supabase.storage.from("avatars").createSignedUrl(profile.avatar_path, 60 * 60);
    avatarUrl = data?.signedUrl ?? null;
  }

  return (
    <StatusProvider initialPrefs={normalizePrefs(settings?.ui_prefs)}>
      <AppShell displayName={profile?.display_name ?? "Proprietário"} avatarUrl={avatarUrl} vaultMode={vaultMode}>
        {children}
      </AppShell>
    </StatusProvider>
  );
}
