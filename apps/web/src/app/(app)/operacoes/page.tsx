import { BriefcaseBusiness, History } from "lucide-react";
import { Empty, PageHeader, Panel, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const usd = (v: number | string | null) => (v == null ? "—" : Number(v).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 }));

export default async function OperationsPage() {
  const supabase = await createSupabaseServer();
  const [{ data: positions }, { data: orders }] = await Promise.all([
    supabase.from("positions").select("*").in("status", ["open", "closing", "exit_stuck"]).order("opened_at", { ascending: false }),
    supabase.from("orders").select("id,mode,side,mint,amount_in,actual_out,status,fee_usd,slippage_bps,signature,created_at").order("created_at", { ascending: false }).limit(50),
  ]);

  return (
    <>
      <PageHeader title="Operações" subtitle="Posições abertas e histórico de ordens, só com execuções confirmadas." />
      <div className="grid gap-4">
        <Panel title="Posições abertas" icon={BriefcaseBusiness}>
          {!positions?.length ? (
            <Empty icon={BriefcaseBusiness} title="Nenhuma posição aberta">
              Posições aparecem aqui a partir do paper trading (etapa 4). Paper e dinheiro real ficam marcados separadamente.
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Token</th>
                    <th>Modo</th>
                    <th>Entrada média</th>
                    <th>Custo</th>
                    <th>Stop</th>
                    <th>Status</th>
                    <th>Motivo da entrada</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p) => (
                    <tr key={p.id}>
                      <td>{p.symbol ?? p.mint.slice(0, 6)}</td>
                      <td>{p.mode}</td>
                      <td className="font-mono">{usd(p.avg_entry_usd)}</td>
                      <td className="font-mono">{usd(p.cost_usd)}</td>
                      <td className="font-mono">{usd(p.stop_price_usd)}</td>
                      <td>{p.status}</td>
                      <td className="text-muted">{p.entry_reason ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        <Panel title="Histórico de ordens" icon={History}>
          {!orders?.length ? (
            <Empty icon={History} title="Nenhuma ordem registrada" />
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Data</th>
                    <th>Lado</th>
                    <th>Modo</th>
                    <th>Token</th>
                    <th>Status</th>
                    <th>Taxa</th>
                    <th>Slippage</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.id}>
                      <td className="text-muted">{fmtDateTime(o.created_at)}</td>
                      <td className={o.side === "buy" ? "text-[#5b95ff]" : "text-[#f5a524]"}>{o.side === "buy" ? "compra" : "venda"}</td>
                      <td>{o.mode}</td>
                      <td className="font-mono">{o.mint.slice(0, 6)}…</td>
                      <td>{o.status}</td>
                      <td className="font-mono">{usd(o.fee_usd)}</td>
                      <td className="font-mono">{o.slippage_bps != null ? `${(o.slippage_bps / 100).toFixed(2)}%` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}
