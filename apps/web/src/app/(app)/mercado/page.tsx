import { Radar } from "lucide-react";
import { Empty, PageHeader, Panel, Stage } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const SOURCES = [
  { name: "DexScreener", role: "Pares novos, preço, volume, liquidez, compras e vendas", key: "sem chave" },
  { name: "RugCheck", role: "Authorities, holders, riscos do token", key: "sem chave" },
  { name: "Helius", role: "RPC Solana e transações em tempo real", key: "HELIUS_API_KEY" },
  { name: "Jupiter", role: "Cotação de ida e volta para medir custo de saída", key: "JUPITER_API_KEY" },
];

export default async function MarketPage() {
  const supabase = await createSupabaseServer();
  const { data: opps } = await supabase
    .from("opportunities")
    .select("id,symbol,mint,score,tier,decision,created_at")
    .order("created_at", { ascending: false })
    .limit(50);

  return (
    <>
      <PageHeader title="Market Radar" subtitle="Memecoins monitoradas pelo Hunter, com score e decisão.">
        <Stage n={3} />
      </PageHeader>
      <div className="grid gap-4 lg:grid-cols-3">
        <Panel title="Oportunidades" icon={Radar} className="lg:col-span-2">
          {!opps?.length ? (
            <Empty icon={Radar} title="Radar desligado">
              A coleta de mercado começa na etapa 3, com o worker online. Até lá esta lista fica vazia: nenhum token aparece aqui sem ter sido lido de uma fonte real.
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Token</th>
                    <th>Score</th>
                    <th>Classe</th>
                    <th>Decisão</th>
                  </tr>
                </thead>
                <tbody>
                  {opps.map((o) => (
                    <tr key={o.id}>
                      <td>{o.symbol ?? o.mint.slice(0, 6)}</td>
                      <td className="font-mono">{o.score ?? "—"}</td>
                      <td>{o.tier ?? "—"}</td>
                      <td>{o.decision ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        <Panel title="Fontes de dados">
          <ul className="space-y-3 text-[13px]">
            {SOURCES.map((s) => (
              <li key={s.name}>
                <p>{s.name}</p>
                <p className="text-[12px] text-muted">{s.role}</p>
                <p className="text-[11px] text-muted font-mono mt-0.5">{s.key}</p>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </>
  );
}
