import { requireGate } from "@/lib/session";
import { Terminal } from "@/components/terminal";

export const dynamic = "force-dynamic";

export default async function Home() {
  const { supabase, user } = await requireGate("ok");
  const { data: profile } = await supabase.from("profiles").select("display_name").eq("id", user!.id).single();
  return <Terminal displayName={profile?.display_name ?? user!.email ?? "Proprietário"} />;
}
