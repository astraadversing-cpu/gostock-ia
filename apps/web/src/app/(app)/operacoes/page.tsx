import Link from "next/link";
import { BriefcaseBusiness, CircleDollarSign, FlaskConical, History, Microscope, Radar } from "lucide-react";
import { AutoRefresh } from "@/components/auto-refresh";
import { ClosePositionButton } from "@/components/close-position";
import { Empty, PageHeader, Panel, fmtDateTime, timeAgo } from "@/components/ui";
import { pct, pctTone, usd } from "@/lib/format";
import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const money = (v: number | null | undefined) =>
  v == null || !Number.isFinite(v) ? "—" : `${v < 0 ? "−" : ""}US$ ${Math.abs(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tone = (v: number) => (v > 0 ? "text-[#1fd17a]" : v < 0 ? "text-[#ff6b7a]" : "text-muted");

const DECISION: Record<string, string> = { entered: "entrou", rejected: "descartada", vetoed: "vetada", expired: "expirou" };

export default async function OperationsPage() {
  const supabase = await createSupabaseServer();
  const now = Date.now();
  const [{ data: open }, { data: closed }, { data: sells }, { data: opps }, { data: settings }, { data: lab }] = await Promise.all([
    supabase.from("positions").select("*").in("status", ["open", "closing", "exit_stuck"]).order("opened_at", { ascending: false }),
    supabase.from("positions").select("*").eq("status", "closed").order("closed_at", { ascending: false }).limit(50),
    supabase.from("orders").select("realized_pnl_usd,fee_usd,mode,side,status").in("status", ["finalized", "failed"]),
    supabase.from("opportunities").select("id,symbol,mint,score,decision,reasons,ai,round_trip_cost,size_usd,analysis_ms,created_at").order("created_at", { ascending: false }).limit(25),
    supabase.from("settings").select("paper_capital_usd,mode,trading_enabled").single(),
    supabase.from("filter_lab").select("bucket,candidates,completed,avg_15,avg_30,avg_60,avg_max,avg_min,win_60").order("candidates", { ascending: false }),
  ]);

  const capital = Number(settings?.paper_capital_usd ?? 1000);
  const isPaper = (m: string) => m === "paper";
  const perf = (real: boolean) => {
    const sel = (m: string) => (real ? !isPaper(m) : isPaper(m));
    const done = (closed ?? []).filter((p) => sel(p.mode));
    const opened = (open ?? []).filter((p) => sel(p.mode));
    const results = done.map((p) => Number(p.realized_pnl_usd ?? 0));
    const wins = results.filter((r) => r > 0);
    const losses = results.filter((r) => r <= 0);
    const grossWin = wins.reduce((a, b) => a + b, 0);
    const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
    const realized = results.reduce((a, b) => a + b, 0) + opened.reduce((a, p) => a + Number(p.realized_pnl_usd ?? 0), 0);
    const unrealized = opened.filter((p) => p.last_value_usd != null).reduce((a, p) => a + Number(p.last_value_usd) - Number(p.cost_basis_usd ?? 0), 0);
    const fees = (sells ?? []).filter((o) => sel(o.mode)).reduce((a, o) => a + Number(o.fee_usd ?? 0), 0);
    const holdMin = done.filter((p) => p.closed_at).map((p) => (Date.parse(p.closed_at) - Date.parse(p.opened_at)) / 60_000);
    const rows: [string, React.ReactNode][] = [
      ...(real ? [] : ([["Patrimônio simulado", <span key="e" className="font-mono">{money(capital + realized + unrealized)}</span>]] as [string, React.ReactNode][])),
      ["Resultado realizado", <span key="r" className={`font-mono ${tone(realized)}`}>{money(realized)}</span>],
      ["Não realizado", <span key="u" className={`font-mono ${tone(unrealized)}`}>{money(unrealized)}</span>],
      ["Operações encerradas", <span key="n" className="font-mono">{done.length}</span>],
      ["Taxa de acerto", <span key="w" className="font-mono">{results.length ? `${Math.round((wins.length / results.length) * 100)}%` : "—"}</span>],
      ["Profit factor", <span key="pf" className="font-mono">{grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : wins.length ? "∞" : "—"}</span>],
      ["Ganho médio", <span key="gw" className="font-mono text-[#1fd17a]">{wins.length ? money(grossWin / wins.length) : "—"}</span>],
      ["Perda média", <span key="gl" className="font-mono text-[#ff6b7a]">{losses.length ? money(-grossLoss / losses.length) : "—"}</span>],
      ["Permanência média", <span key="h" className="font-mono">{holdMin.length ? `${Math.round(holdMin.reduce((a, b) => a + b, 0) / holdMin.length)} min` : "—"}</span>],
      [real ? "Taxas de rede pagas" : "Taxas estimadas", <span key="f" className="font-mono">{money(fees)}</span>],
    ];
    return { rows, any: done.length + opened.length > 0 };
  };
  // Written-off positions (rug pull, nobody buys) count in the results above but are not listed.
  const listed = (closed ?? []).filter((p) => !(p.exit_detail as { written_off?: boolean } | null)?.written_off);
  const paperPerf = perf(false);
  const realPerf = perf(true);
  const mode = settings?.mode ?? "paper";
  const metrics = paperPerf.rows;

  return (
    <>
      <AutoRefresh everyMs={20_000} />
      <PageHeader
        title="Operações"
        subtitle={mode === "paper" ? "Paper Trading: compras e vendas simuladas a preço de cotação real da Jupiter. Nenhum dinheiro se move." : "Dinheiro real: valores de compra e venda vêm das transações finalizadas na blockchain."}
      >
        <span className={`chip ${mode === "paper" ? "text-[#f5a524] border-[#f5a524]/40" : "text-[#1fd17a] border-[#1fd17a]/40"}`}>{mode === "paper" ? "PAPER" : mode === "assisted" ? "REAL · ASSISTIDO" : "REAL · AUTÔNOMO"}</span>
      </PageHeader>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {(realPerf.any || mode !== "paper") && (
          <Panel title="Desempenho real" icon={CircleDollarSign} className="lg:col-span-3">
            <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-8 gap-y-1.5 text-[13px]">
              {realPerf.rows.map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3">
                  <dt className="text-muted">{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <p className="text-[11px] text-muted mt-3">Resultados líquidos de taxas de rede, calculados a partir das transações finalizadas. Poucas operações não têm valor estatístico.</p>
          </Panel>
        )}
        <Panel title="Desempenho simulado (paper)" icon={FlaskConical}>
          <dl className="space-y-1.5 text-[13px]">
            {metrics.map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-muted">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <p className="text-[11px] text-muted mt-3">
            Capital simulado de {money(capital)}. Resultados de simulação não são resultados reais e não garantem desempenho futuro; com poucas operações, as métricas não têm valor estatístico.
          </p>
        </Panel>

        <Panel title="Posições abertas" icon={BriefcaseBusiness} className="lg:col-span-2" action={open && open.length > 1 ? <ClosePositionButton id={null} all /> : undefined}>
          {!open?.length ? (
            <Empty icon={BriefcaseBusiness} title="Nenhuma posição aberta">
              {settings?.trading_enabled ? "O Hunter está procurando entradas que passem por todos os filtros." : "Ligue o bot em Paper Trading no Terminal para o Hunter começar a operar em simulação."}
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[640px]">
                <thead>
                  <tr>
                    <th>Token</th>
                    <th>Custo</th>
                    <th>Valor de saída</th>
                    <th>Resultado</th>
                    <th>Pico</th>
                    <th>Parciais</th>
                    <th>Aberta</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {open.map((p) => {
                    const basis = Number(p.cost_basis_usd ?? 0);
                    const val = p.last_value_usd != null ? Number(p.last_value_usd) : null;
                    const r = val != null && basis > 0 ? (val / basis - 1) * 100 : null;
                    const peak = p.peak_value_usd != null && basis > 0 ? (Number(p.peak_value_usd) / basis - 1) * 100 : null;
                    return (
                      <tr key={p.id}>
                        <td>
                          <Link href={`/mercado/${p.mint}`} className="font-semibold">{p.symbol ?? p.mint.slice(0, 6)}</Link>
                          <span className={`chip !h-4 !px-1.5 ml-2 !text-[9px] ${p.mode === "paper" ? "text-[#f5a524] border-[#f5a524]/40" : "text-[#1fd17a] border-[#1fd17a]/40"}`}>{p.mode === "paper" ? "PAPER" : "REAL"}</span>
                          {p.status !== "open" && <span className="chip !h-4 !px-1.5 ml-1 !text-[9px] text-[#ff8a95] border-[#ff8a95]/40">{p.status === "closing" ? "VENDENDO" : "SAÍDA TRAVADA"}</span>}
                          <p className="text-[11px] text-muted max-w-[280px]">{p.entry_reason}</p>
                        </td>
                        <td className="font-mono">{money(basis)}</td>
                        <td className="font-mono">{money(val)}</td>
                        <td className={`font-mono ${pctTone(r)}`}>{pct(r)}</td>
                        <td className="font-mono text-muted">{pct(peak)}</td>
                        <td className="font-mono">{p.partials}</td>
                        <td className="text-muted">{timeAgo(p.opened_at, now)}</td>
                        <td>{p.status !== "closing" && <ClosePositionButton id={p.id} />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Oportunidades analisadas" icon={Radar} className="lg:col-span-3">
          {!opps?.length ? (
            <Empty icon={Radar} title="Nenhuma análise registrada ainda">
              São gravadas as análises com score 50 ou mais, inclusive as descartadas e vetadas, com o motivo de cada decisão.
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[860px]">
                <thead>
                  <tr>
                    <th>Hora</th>
                    <th>Token</th>
                    <th>Score</th>
                    <th>Decisão</th>
                    <th>Custo ida/volta</th>
                    <th>IA</th>
                    <th>Motivos</th>
                  </tr>
                </thead>
                <tbody>
                  {opps.map((o) => {
                    const reasons = (Array.isArray(o.reasons) ? o.reasons : []) as string[];
                    const ai = o.ai as { verdict?: string; confidence?: number; thesis?: string } | null;
                    return (
                      <tr key={o.id}>
                        <td className="text-muted whitespace-nowrap">{timeAgo(o.created_at, now)}</td>
                        <td>
                          <Link href={`/mercado/${o.mint}`}>{o.symbol ?? o.mint.slice(0, 6)}</Link>
                        </td>
                        <td className="font-mono">{o.score ?? "—"}</td>
                        <td className={o.decision === "entered" ? "text-[#1fd17a]" : o.decision === "vetoed" ? "text-[#ff8a95]" : "text-muted"}>{DECISION[o.decision ?? ""] ?? o.decision}</td>
                        <td className="font-mono">{o.round_trip_cost != null ? `${(Number(o.round_trip_cost) * 100).toFixed(1)}%` : "—"}</td>
                        <td className="text-[12px]" title={ai?.thesis}>
                          {ai ? `${ai.verdict} ${Math.round((ai.confidence ?? 0) * 100)}%` : "—"}
                        </td>
                        <td className="text-[12px] text-muted max-w-[360px]">{reasons.join(" · ") || "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>


        <Panel title="Laboratório de filtros" icon={Microscope} className="lg:col-span-3">
          <p className="text-[12px] text-muted mb-3">
            O que aconteceu com o preço 15, 30 e 60 minutos depois de cada candidato (nota 65 ou mais), tenha o bot entrado ou não. Mostra quais filtros barram boas entradas e quais protegem. Preço do mercado, sem custo de compra e venda.
          </p>
          {!lab?.length ? (
            <Empty icon={Microscope} title="Coletando dados">
              Os primeiros resultados aparecem 15 minutos após os primeiros candidatos. Com 2 a 3 dias de dados as conclusões ficam confiáveis.
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[760px]">
                <thead>
                  <tr>
                    <th>Grupo</th>
                    <th>Candidatos</th>
                    <th>Após 15 min</th>
                    <th>Após 30 min</th>
                    <th>Após 60 min</th>
                    <th>Subiram em 60 min</th>
                    <th>Pico médio</th>
                    <th>Pior queda média</th>
                  </tr>
                </thead>
                <tbody>
                  {lab.map((g) => {
                    const p = (v: unknown) => (v == null ? null : Number(v) * 100);
                    return (
                      <tr key={g.bucket}>
                        <td className={g.bucket === "entrou" ? "text-[#1fd17a] font-medium" : ""}>{g.bucket}</td>
                        <td className="font-mono">
                          {g.candidates}
                          <span className="text-muted text-[11px]"> ({g.completed} completos)</span>
                        </td>
                        <td className={`font-mono ${pctTone(p(g.avg_15))}`}>{pct(p(g.avg_15))}</td>
                        <td className={`font-mono ${pctTone(p(g.avg_30))}`}>{pct(p(g.avg_30))}</td>
                        <td className={`font-mono ${pctTone(p(g.avg_60))}`}>{pct(p(g.avg_60))}</td>
                        <td className="font-mono">{g.win_60 != null ? `${Math.round(Number(g.win_60) * 100)}%` : "—"}</td>
                        <td className="font-mono text-[#1fd17a]">{pct(p(g.avg_max))}</td>
                        <td className="font-mono text-[#ff6b7a]">{pct(p(g.avg_min))}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Histórico de operações encerradas" icon={History} className="lg:col-span-3">
          {!listed.length ? (
            <Empty icon={History} title="Nenhuma operação encerrada" />
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[760px]">
                <thead>
                  <tr>
                    <th>Encerrada</th>
                    <th>Token</th>
                    <th>Modo</th>
                    <th>Custo</th>
                    <th>Resultado líquido</th>
                    <th>Permanência</th>
                    <th>Motivo da saída</th>
                  </tr>
                </thead>
                <tbody>
                  {listed.map((p) => {
                    const r = Number(p.realized_pnl_usd ?? 0);
                    const summary = (p.exit_detail as { ai_summary?: string } | null)?.ai_summary;
                    return (
                      <tr key={p.id}>
                        <td className="text-muted whitespace-nowrap">{p.closed_at ? fmtDateTime(p.closed_at) : "—"}</td>
                        <td>{p.symbol ?? p.mint.slice(0, 6)}</td>
                        <td>{p.mode}</td>
                        <td className="font-mono">{money(Number(p.cost_usd))}</td>
                        <td className={`font-mono ${tone(r)}`}>
                          {money(r)} <span className="text-[11px]">({pct((r / Number(p.cost_usd || 1)) * 100)})</span>
                        </td>
                        <td className="text-muted">{p.closed_at ? `${Math.round((Date.parse(p.closed_at) - Date.parse(p.opened_at)) / 60_000)} min` : "—"}</td>
                        <td className="text-[12px] text-muted max-w-[360px]">
                          {p.exit_reason}
                          {summary && <span className="block mt-1 text-ink/80">IA: {summary}</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
      <p className="text-[11px] text-muted mt-4">Valores de saída vêm de cotações de venda da Jupiter para a quantidade exata da posição. Paper: taxa de rede estimada em {usd(0.02, false)} por swap; real: taxa efetivamente paga, lida da transação.</p>
    </>
  );
}
