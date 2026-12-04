import { NextResponse } from "next/server";
import { sessionGate } from "@/lib/session";

export const dynamic = "force-dynamic";

// Polled by the terminal every few seconds. Reads with the owner's own session (RLS + 2FA).
export async function GET() {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return NextResponse.json({ error: "acesso negado" }, { status: 401 });

  const [hb, settings, alerts, unread, commands, approvals] = await Promise.all([
    supabase.from("worker_heartbeats").select("*").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("settings").select("mode,trading_enabled,real_trading_unlocked").maybeSingle(),
    supabase.from("alerts").select("id,level,type,title,body,data,created_at,read_at").order("created_at", { ascending: false }).limit(10),
    supabase.from("alerts").select("id", { count: "exact", head: true }).is("read_at", null),
    supabase.from("commands").select("id,type,status,result,created_at").order("created_at", { ascending: false }).limit(5),
    supabase
      .from("orders")
      .select("id,mint,amount_in,reason,approval_expires_at,quote")
      .eq("status", "awaiting_approval")
      .gt("approval_expires_at", new Date().toISOString())
      .order("created_at", { ascending: false })
      .limit(5),
  ]);

  const dbError = hb.error ?? settings.error ?? alerts.error ?? commands.error;
  return NextResponse.json(
    {
      serverTime: new Date().toISOString(),
      database: dbError ? { ok: false, error: dbError.message } : { ok: true },
      heartbeat: hb.data ?? null,
      settings: settings.data ?? null,
      alerts: alerts.data ?? [],
      unreadAlerts: unread.count ?? 0,
      commands: commands.data ?? [],
      approvals: (approvals.data ?? []).map((o) => {
        const q = (o.quote ?? {}) as { symbol?: string | null; score?: number; roundTripCost?: number; aiThesis?: string | null };
        return {
          id: o.id as string,
          mint: o.mint as string,
          symbol: q.symbol ?? null,
          sizeUsd: Number(o.amount_in),
          score: q.score ?? null,
          roundTripCost: q.roundTripCost ?? null,
          reason: (o.reason as string) ?? null,
          aiThesis: q.aiThesis ?? null,
          expiresAt: o.approval_expires_at as string,
        };
      }),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
