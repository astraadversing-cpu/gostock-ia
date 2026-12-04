import { NextResponse } from "next/server";
import { sessionGate } from "@/lib/session";

export const dynamic = "force-dynamic";

// Polled by the terminal every few seconds. Reads with the owner's own session (RLS + 2FA).
export async function GET() {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return NextResponse.json({ error: "acesso negado" }, { status: 401 });

  const [hb, settings, alerts, commands] = await Promise.all([
    supabase.from("worker_heartbeats").select("*").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("settings").select("mode,trading_enabled,real_trading_unlocked").maybeSingle(),
    supabase.from("alerts").select("id,level,type,title,body,created_at").order("created_at", { ascending: false }).limit(8),
    supabase.from("commands").select("id,type,status,result,created_at").order("created_at", { ascending: false }).limit(5),
  ]);

  const dbError = hb.error ?? settings.error ?? alerts.error ?? commands.error;
  return NextResponse.json(
    {
      serverTime: new Date().toISOString(),
      database: dbError ? { ok: false, error: dbError.message } : { ok: true },
      heartbeat: hb.data ?? null,
      settings: settings.data ?? null,
      alerts: alerts.data ?? [],
      commands: commands.data ?? [],
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
