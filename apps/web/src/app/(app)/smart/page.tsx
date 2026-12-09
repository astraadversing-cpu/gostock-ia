import Link from "next/link";
import { Crosshair, Radio, Search, Users } from "lucide-react";
import type { WorkerInfo } from "@gostock/core";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, timeAgo } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const STATUS: Record<string, { label: string; cls: string }> = {
  watch: { label: "VIGIANDO", cls: "text-[#1fd17a] border-[#1fd17a]/40" },
  candidate: { label: "EM ANÁLISE", cls: "text-[#f5c46b] border-[#f5c46b]/40" },
  rejected: { label: "DESCARTADA", cls: "text-muted border-line" },
};

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export default async function SmartMoneyPage() {
  const supabase = await createSupabaseServer();
  const now = Date.now();
  const [{ data: wallets }, { data: buys }, { data: scans }, { data: hb }] = await Promise.all([
    supabase
      .from("smart_wallets")
      .select("address,status,reason,early_hits,closed_trades,win_rate,realized_sol,median_hold_min,tx_per_day,ai_verdict,ai_note,profiled_at,last_buy_at")
      .order("status", { ascending: false })
      .order("realized_sol", { ascending: false, nullsFirst: false })
      .order("early_hits", { ascending: false })
      .limit(80),
    supabase.from("smart_buys").select("id,wallet,mint,symbol,sol_spent,at").eq("side", "buy").order("at", { ascending: false }).limit(30),
    supabase.from("smart_scans").select("mint,symbol,scanned_at,early_buyers,detail").order("scanned_at", { ascending: false }).limit(10),
    supabase.from("worker_heartbeats").select("info").eq("worker_id", "engine-1").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const s = (hb?.info as WorkerInfo | undefined)?.smart;
  const order = { watch: 0, candidate: 1, rejected: 2 } as Record<string, number>;
  const list = [...(wallets ?? [])].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3));
  const count = (st: string) => list.filter((w) => w.status === st).length;

  return (
    <>
      <AutoRefresh everyMs={20_000} />
      <PageHeader
        title="Smart Money"
        subtitle="Carteiras que compraram cedo tokens que depois explodiram, analisadas pela IA e vigiadas em tempo real. É informação para o radar e o laboratório, nunca uma regra de compra."
      >
        <span className={`chip ${s?.ws === "open" ? "text-[#1fd17a] border-[#1fd17a]/40" : "text-muted border-line"}`}>
          {s?.enabled ? (s.ws === "open" ? "AO VIVO" : s.ws === "connecting" ? "CONECTANDO" : "SEM CARTEIRAS VIGIADAS") : "DESLIGADO"}
        </span>
      </PageHeader>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Resumo" icon={Users}>
          <dl className="space-y-2 text-[13px]">
            <div className="flex justify-between"><dt className="text-muted">Vigiando agora</dt><dd className="font-mono">{count("watch")}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Em análise</dt><dd className="font-mono">{count("candidate")}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Descartadas (robôs, snipers, resultado fraco)</dt><dd className="font-mono">{count("rejected")}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Compras delas hoje</dt><dd className="font-mono">{s?.buysToday ?? 0}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Transações lidas hoje</dt><dd className="font-mono">{s?.parsesToday ?? 0} / 2.500</dd></div>
          </dl>
          <p className="text-[11px] text-muted mt-3">
            Como funciona: a cada 30 min o agente varre tokens que subiram 100% ou mais e anota quem comprou nos primeiros 45 min. Depois lê o histórico dessas carteiras, calcula acerto e lucro e a IA aponta armadilhas.
          </p>
        </Panel>

        <Panel title="Compras recentes das carteiras vigiadas" icon={Radio} className="lg:col-span-2">
          {!buys?.length ? (
            <Empty icon={Radio} title="Nenhuma compra registrada ainda">
              Assim que houver carteiras aprovadas, cada compra delas aparece aqui em segundos, o token entra no radar do Hunter e o resultado é medido no Laboratório de filtros.
            </Empty>
          ) : (
            <ul className="divide-y divide-line/70">
              {buys.map((b) => (
                <li key={b.id} className="py-2 flex items-center gap-3 text-[13px]">
                  <span className="font-mono text-muted w-24">{short(b.wallet)}</span>
                  <Link href={`/mercado/${b.mint}`} className="font-medium flex-1">{b.symbol ?? short(b.mint)}</Link>
                  <span className="font-mono">{Number(b.sol_spent).toFixed(2)} SOL</span>
                  <span className="text-muted text-[12px] w-20 text-right">{timeAgo(b.at, now)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Carteiras" icon={Crosshair} className="lg:col-span-3">
          {!list.length ? (
            <Empty icon={Crosshair} title="Descobrindo carteiras">
              A primeira varredura acontece alguns minutos após o motor iniciar e depende de existir algum token recente que tenha subido 100% ou mais.
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[860px]">
                <thead>
                  <tr>
                    <th>Carteira</th>
                    <th>Status</th>
                    <th>Vencedores cedo</th>
                    <th>Operações fechadas</th>
                    <th>Acerto</th>
                    <th>Lucro realizado</th>
                    <th>Tempo mediano</th>
                    <th>Análise</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((w) => {
                    const st = STATUS[w.status] ?? STATUS.candidate!;
                    const pnl = w.realized_sol != null ? Number(w.realized_sol) : null;
                    return (
                      <tr key={w.address}>
                        <td>
                          <a className="font-mono text-[#CFFF6B]" href={`https://solscan.io/account/${w.address}`} target="_blank" rel="noreferrer">{short(w.address)}</a>
                          {w.last_buy_at && <span className="block text-[11px] text-muted">última compra {timeAgo(w.last_buy_at, now)}</span>}
                        </td>
                        <td><span className={`chip !h-5 !text-[10px] ${st.cls}`}>{st.label}</span></td>
                        <td className="font-mono">{w.early_hits}</td>
                        <td className="font-mono">{w.closed_trades ?? "—"}</td>
                        <td className="font-mono">{w.win_rate != null ? `${Math.round(Number(w.win_rate) * 100)}%` : "—"}</td>
                        <td className={`font-mono ${pnl == null ? "" : pnl > 0 ? "text-[#1fd17a]" : "text-[#ff6b7a]"}`}>{pnl != null ? `${pnl > 0 ? "+" : ""}${pnl.toFixed(2)} SOL` : "—"}</td>
                        <td className="font-mono">{w.median_hold_min != null ? `${Math.round(Number(w.median_hold_min))} min` : "—"}</td>
                        <td className="text-[12px] text-muted max-w-[320px]">
                          {w.ai_note ? <span className="text-ink/80">IA ({w.ai_verdict}): {w.ai_note}</span> : w.reason ?? (w.profiled_at ? "" : "aguardando análise")}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Tokens vencedores varridos" icon={Search} className="lg:col-span-3">
          {!scans?.length ? (
            <p className="text-[13px] text-muted">Nenhuma varredura ainda.</p>
          ) : (
            <ul className="text-[13px] divide-y divide-line/70">
              {scans.map((x) => (
                <li key={x.mint} className="py-2 flex gap-3">
                  <Link href={`/mercado/${x.mint}`} className="font-medium w-32">{x.symbol ?? short(x.mint)}</Link>
                  <span className="flex-1 text-muted">
                    {(x.detail as { skipped?: string } | null)?.skipped ?? `${x.early_buyers ?? 0} compradores iniciais encontrados`}
                  </span>
                  <span className="text-muted text-[12px]">{timeAgo(x.scanned_at, now)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}
