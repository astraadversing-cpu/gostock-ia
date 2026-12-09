import { NextResponse } from "next/server";
import { sessionGate } from "@/lib/session";

export const dynamic = "force-dynamic";

// Polled by the terminal every few seconds. Reads with the owner's own session (RLS + 2FA).
export async function GET() {
  const { gate, supabase } = await sessionGate();
  if (gate !== "ok") return NextResponse.json({ error: "acesso negado" }, { status: 401 });

  const [hb, settings, alerts, unread, commands, approvals, balances, wallet, positions, activity, pumpBal, pumpPos, pumpSet] = await Promise.all([
    supabase.from("worker_heartbeats").select("*").eq("worker_id", "engine-1").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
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
    supabase.from("balances").select("account,asset,amount"),
    supabase.from("wallets").select("address,sol_balance,usdc_balance,balance_checked_at,reconciled_ok").eq("kind", "trading").is("revoked_at", null).maybeSingle(),
    supabase.from("positions").select("cost_basis_usd,last_value_usd").neq("mode", "paper").in("status", ["open", "closing", "exit_stuck"]),
    supabase.from("wallet_activity").select("ref_id,kind,memo,at,usdc_delta,sol_delta,positions_delta,realized_usd").order("at", { ascending: false }).limit(8),
    supabase.from("pump_balances").select("account,asset,amount"),
    supabase.from("pump_positions").select("cost_basis_usd,last_value_usd").in("status", ["open", "closing", "exit_stuck"]),
    supabase.from("pump_settings").select("enabled").maybeSingle(),
  ]);
  const pbal = (account: string, asset: string) => Number(pumpBal.data?.find((r) => r.account === account && r.asset === asset)?.amount ?? 0);
  const pumpOpen = pumpPos.data ?? [];
  const bal = (account: string, asset: string) => Number(balances.data?.find((r) => r.account === account && r.asset === asset)?.amount ?? 0);
  const openReal = positions.data ?? [];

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
      wallet: wallet.data
        ? {
            address: wallet.data.address as string,
            availableUsdc: bal("available", "USDC"),
            availableSol: bal("available", "SOL"),
            positionsCostUsd: bal("positions", "USDC"),
            positionsValueUsd: openReal.reduce((a, p) => a + Number(p.last_value_usd ?? p.cost_basis_usd ?? 0), 0),
            openPositions: openReal.length,
            withdrawingUsdc: bal("withdrawing", "USDC"),
            withdrawingSol: bal("withdrawing", "SOL"),
            earnUsdc: bal("earn", "USDC"),
            interestUsd: -bal("interest", "USDC"),
            realizedUsd: -bal("realized_pnl", "USDC"),
            onchainSol: wallet.data.sol_balance != null ? Number(wallet.data.sol_balance) : null,
            onchainUsdc: wallet.data.usdc_balance != null ? Number(wallet.data.usdc_balance) : null,
            checkedAt: (wallet.data.balance_checked_at as string) ?? null,
            reconciled: (wallet.data.reconciled_ok as boolean | null) ?? null,
          }
        : null,
      pump: pumpBal.error
        ? null
        : {
            enabled: Boolean(pumpSet.data?.enabled),
            availableUsdc: pbal("available", "USDC"),
            availableSol: pbal("available", "SOL"),
            withdrawingUsdc: pbal("withdrawing", "USDC"),
            withdrawingSol: pbal("withdrawing", "SOL"),
            earnUsdc: pbal("earn", "USDC"),
            positionsCostUsd: pbal("positions", "USDC"),
            positionsValueUsd: pumpOpen.reduce((a, p) => a + Number(p.last_value_usd ?? p.cost_basis_usd ?? 0), 0),
            openPositions: pumpOpen.length,
            realizedUsd: -pbal("realized_pnl", "USDC"),
            depositedUsdc: -pbal("external", "USDC"),
            depositedSol: -pbal("external", "SOL"),
          },
      activity: (activity.data ?? []).map((a) => ({
        id: a.ref_id as string,
        kind: a.kind as string,
        memo: (a.memo as string) ?? "",
        at: a.at as string,
        usdc: Number(a.usdc_delta),
        sol: Number(a.sol_delta),
        positions: Number(a.positions_delta),
        realized: Number(a.realized_usd),
      })),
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
