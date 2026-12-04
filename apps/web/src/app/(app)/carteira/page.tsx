import { ArrowDownToLine, ArrowUpFromLine, Landmark, Wallet } from "lucide-react";
import { Empty, PageHeader, Panel, Stage, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function WalletPage() {
  const supabase = await createSupabaseServer();
  const [{ data: wallets }, { data: deposits }, { data: withdrawals }] = await Promise.all([
    supabase.from("wallets").select("kind,address,label,active_from"),
    supabase.from("deposits").select("id,asset,amount,status,signature,detected_at").order("detected_at", { ascending: false }).limit(20),
    supabase.from("withdrawals").select("id,asset,amount,fee,status,destination,requested_at").order("requested_at", { ascending: false }).limit(20),
  ]);
  const trading = wallets?.find((w) => w.kind === "trading");

  return (
    <>
      <PageHeader title="Carteira" subtitle="Saldos vêm do ledger conferido com a blockchain. Nada aparece antes da confirmação on-chain.">
        <Stage n={5} />
      </PageHeader>
      <div className="grid gap-4 lg:grid-cols-3">
        <Panel title="Depositar" icon={ArrowDownToLine}>
          {trading ? (
            <p className="font-mono text-[12px] break-all">{trading.address}</p>
          ) : (
            <p className="text-[13px] text-muted">
              Carteira de trading ainda não criada. Na etapa 5 ela recebe SOL ou USDC pela rede Solana. Depósito por Pix depende de contratar um provedor de on-ramp.
            </p>
          )}
          <button className="btn-primary w-full mt-4" disabled>
            DEPOSITAR
          </button>
        </Panel>
        <Panel title="Sacar" icon={ArrowUpFromLine}>
          <p className="text-[13px] text-muted">Saques vão só para a sua carteira fria cadastrada, com senha e código 2FA, até o saldo disponível.</p>
          <button className="btn-ghost w-full mt-4 !border-line" disabled>
            SACAR
          </button>
        </Panel>
        <Panel title="Saldos" icon={Landmark}>
          <dl className="space-y-2 text-[13px]">
            {["Disponível", "Reservado", "Em posições", "Lucro realizado"].map((k) => (
              <div key={k} className="flex justify-between">
                <dt className="text-muted">{k}</dt>
                <dd className="font-mono text-muted">sem dados</dd>
              </div>
            ))}
          </dl>
          <p className="text-[12px] text-muted mt-3">Cotação USD/BRL será exibida com fonte e horário. Sem cotação válida, aparece &quot;indisponível&quot;.</p>
        </Panel>
        <Panel title="Depósitos" icon={Wallet} className="lg:col-span-3">
          {!deposits?.length ? (
            <Empty icon={Wallet} title="Nenhum depósito" />
          ) : (
            <table className="tbl">
              <thead>
                <tr><th>Data</th><th>Ativo</th><th>Valor</th><th>Status</th></tr>
              </thead>
              <tbody>
                {deposits.map((d) => (
                  <tr key={d.id}><td>{fmtDateTime(d.detected_at)}</td><td>{d.asset}</td><td className="font-mono">{d.amount}</td><td>{d.status}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Saques" icon={ArrowUpFromLine} className="lg:col-span-3">
          {!withdrawals?.length ? (
            <Empty icon={ArrowUpFromLine} title="Nenhum saque" />
          ) : (
            <table className="tbl">
              <thead>
                <tr><th>Data</th><th>Ativo</th><th>Valor</th><th>Taxa</th><th>Status</th></tr>
              </thead>
              <tbody>
                {withdrawals.map((w) => (
                  <tr key={w.id}><td>{fmtDateTime(w.requested_at)}</td><td>{w.asset}</td><td className="font-mono">{w.amount}</td><td className="font-mono">{w.fee ?? "—"}</td><td>{w.status}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </>
  );
}
