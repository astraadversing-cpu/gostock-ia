import Link from "next/link";
import QRCode from "qrcode";
import { ArrowDownToLine, ArrowUpFromLine, Bot, BrainCircuit, FlaskConical, History, Rocket, ShieldAlert, Wallet } from "lucide-react";
import { PUMP_EXIT, PUMP_RULES, refundableRentUsd, type PumpStudy, type WorkerInfo } from "@gostock/core";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { CopyAddress } from "../carteira/wallet-forms";
import { ClosePosition, PumpToggle, PumpWithdrawForm } from "./forms";
import { PumpEngineStats, PumpHero } from "./hero";

export const dynamic = "force-dynamic";

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const usd = (v: number) => `${v < 0 ? "−" : ""}US$ ${Math.abs(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tone = (v: number) => (v > 0 ? "text-[#1fd17a]" : v < 0 ? "text-[#ff6b7a]" : "text-muted");
const DECISION: Record<string, { label: string; cls: string }> = {
  entered: { label: "COMPROU", cls: "text-[#1fd17a] border-[#1fd17a]/40" },
  attempted: { label: "TENTOU", cls: "text-amber-300 border-amber-400/40" },
  failed: { label: "FALHOU", cls: "text-red-300 border-red-400/40" },
  rejected: { label: "IA VETOU", cls: "text-[#f5a524] border-[#f5a524]/40" },
  vetoed: { label: "FORA", cls: "text-muted border-line" },
};
const WD_STATUS: Record<string, string> = { reserved: "reservado", submitted: "enviado", finalized: "concluído", failed: "falhou (estornado)", requested: "aguardando" };

export default async function PumpPage() {
  const supabase = await createSupabaseServer();
  const now = Date.now();
  const [{ data: ps }, { data: wallets }, { data: pumpBalances }, { data: open }, { data: closed }, { data: cands }, { data: withdrawals }, { data: deposits }, { data: settings }, { data: studyRow }, { data: hb }] = await Promise.all([
    supabase.from("pump_settings").select("enabled").maybeSingle(),
    supabase.from("wallets").select("kind,address,active_from,revoked_at,created_at,sol_balance,usdc_balance").is("revoked_at", null),
    supabase.from("pump_balances").select("account,asset,amount"),
    supabase.from("pump_positions").select("id,mint,symbol,name,status,cost_usd,cost_basis_usd,last_value_usd,peak_value_usd,score,entry_reason,opened_at,graduated,target_usd,realized_pnl_usd,fees_usd,rent_reclaimed_at,partials").in("status", ["open", "closing", "exit_stuck"]).order("opened_at", { ascending: false }),
    supabase.from("pump_positions").select("id,mint,symbol,cost_usd,realized_pnl_usd,exit_reason,opened_at,closed_at").eq("status", "closed").order("closed_at", { ascending: false }).limit(15),
    supabase.from("pump_candidates").select("id,mint,symbol,name,score,decision,reasons,ai,size_usd,created_at").order("created_at", { ascending: false }).limit(15),
    supabase.from("pump_withdrawals").select("id,asset,amount,status,error,requested_at").order("requested_at", { ascending: false }).limit(5),
    supabase.from("pump_deposits").select("id,asset,amount,detected_at").order("detected_at", { ascending: false }).limit(5),
    supabase.from("settings").select("real_trading_unlocked").maybeSingle(),
    supabase.from("pump_study").select("at,result").maybeSingle(),
    supabase.from("worker_heartbeats").select("info,last_seen").eq("worker_id", "engine-1").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const info = (hb?.info ?? {}) as WorkerInfo;
  const usdBrl = info.fx?.usd_brl ?? null;
  const study = (studyRow?.result ?? null) as PumpStudy | null;
  const grp = (k: string) => study?.groups.find((g) => g.group === k) ?? null;
  const at = (g: ReturnType<typeof grp>, r: number) => (g ? g.hit[g.r.findIndex((x) => Math.abs(Number(x) - r) < 1e-6)] : undefined);
  const STUDY_ROWS: [string, string][] = [
    ["A", "Pool +30% e preço +20% em 30 min"],
    ["B", "Pool +15% e preço +10% em 30 min"],
    ["Z", "Resto do mercado (comparação)"],
  ];

  const pumpWallet = wallets?.find((w) => w.kind === "pump");
  const withdrawalDest = wallets?.filter((w) => w.kind === "withdrawal").sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null;
  const destinationActive = Boolean(withdrawalDest && Date.parse(withdrawalDest.active_from) <= now);
  const lastHeartbeat = hb?.last_seen ? Date.parse(String(hb.last_seen)) : 0;
  const pumpEngineReady = lastHeartbeat > 0 && now - lastHeartbeat <= 90_000 && info.pump?.wallet?.status === "ready";
  const pumpAvailable = (asset: string) => n(pumpBalances?.find((r) => r.account === "available" && r.asset === asset)?.amount);
  const pumpUsdc = pumpAvailable("USDC");
  const pumpSol = pumpAvailable("SOL");
  const qr = pumpWallet ? await QRCode.toString(pumpWallet.address, { type: "svg", margin: 1, width: 168, color: { dark: "#e8eefb", light: "#00000000" } }) : null;

  const closedRows = closed ?? [];
  const wins = closedRows.filter((r) => n(r.realized_pnl_usd) > 0).length;
  const pnl = closedRows.reduce((a, r) => a + n(r.realized_pnl_usd), 0); const solUsd = info.fx?.sol_usd ?? 0; const walletsUsd = (wallets ?? []).reduce((a, w) => a + n(w.usdc_balance) + (solUsd ? n(w.sol_balance) * solUsd : 0), 0); const earnUsd = info.earn?.value ?? 0; const positionsUsd = (open ?? []).reduce((a, p) => a + (p.last_value_usd != null ? n(p.last_value_usd) : n(p.cost_basis_usd)), 0); const totalUsd = walletsUsd + earnUsd + positionsUsd; // Saldo total consolidado: SOL convertido + USDC de TODAS as carteiras (trading, pump, main, deriv, withdrawal) + Earn + posições abertas.

  return (
    <>
      <AutoRefresh everyMs={10_000} />
      <PageHeader title="Sala Pump" subtitle="Robô de IA com metas sobre o patrimônio total, proteção móvel de 20% e carteira independente" />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <section className="panel p-5 lg:col-span-2 relative overflow-hidden">
          <PumpHero totalUsd={totalUsd} walletsUsd={walletsUsd} earnUsd={earnUsd} positionsUsd={positionsUsd} />
        </section>

        <Panel title="Robô Pump" icon={Bot}>
          <PumpEngineStats />
          <div className="mt-4">
            <PumpToggle initial={Boolean(ps?.enabled)} />
          </div>
          {!settings?.real_trading_unlocked && <p className="text-[12px] text-[#f5a524] mt-3">Para ligar, o dinheiro real precisa estar desbloqueado na Carteira.</p>}
          <p className="text-[12px] text-muted mt-3">Desligar bloqueia compras novas. Não vende nada: as posições abertas continuam com stop, meta e saída de emergência.</p>
        </Panel>

        <Panel title={`Posições abertas · ${open?.length ?? 0}`} icon={Rocket} className="lg:col-span-2" action={open && open.length > 1 ? <ClosePosition id={null} label="Encerrar todas" /> : undefined}>
          {!open?.length ? (
            <Empty icon={Rocket} title="Nenhuma posição aberta">
              Quando o robô comprar, cada moeda aparece aqui com o valor de venda ao vivo.
            </Empty>
          ) : (
            <ul className="divide-y divide-line/70">
              {open.map((p) => {
                const basis = n(p.cost_basis_usd);
                const value = p.last_value_usd != null ? n(p.last_value_usd) : basis;
                const ret = basis > 0 ? value / basis - 1 : 0;
                // Same math the robot uses: sale value − cost + fees already booked (account rent comes back) − sell fee.
                const net = value - basis + n(p.realized_pnl_usd) + refundableRentUsd(p.fees_usd, p.rent_reclaimed_at) - PUMP_EXIT.sellFeeUsd;
                const brl = (v: number) => (usdBrl ? `R$ ${(v * usdBrl).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : usd(v));
                const age = Math.round((now - Date.parse(p.opened_at)) / 60_000);
                return (
                  <li key={p.id} className="py-3 flex items-start gap-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-[14px] font-medium">
                        {p.symbol ?? p.mint.slice(0, 6)}
                        <span className="text-muted font-normal text-[12px]"> · {p.name ?? ""} · {age} min · {p.graduated ? "pool" : "curva pump.fun"}</span>
                        {p.status === "exit_stuck" && <span className="chip !h-5 !text-[10px] ml-2 text-[#ff8a95] border-[#ff8a95]/40">SAÍDA TRAVADA</span>}
                      </p>
                      <p className="text-[12px] text-muted mt-0.5 line-clamp-2">{p.entry_reason}</p>
                      <a className="text-[11px] text-[#CFFF6B]" href={`https://pump.fun/coin/${p.mint}`} target="_blank" rel="noreferrer">
                        ver na pump.fun ↗
                      </a>
                    </div>
                    <div className="text-right font-mono text-[12px] leading-5 shrink-0">
                      <p>{usd(value)}</p>
                      <p className={tone(ret)}>{`${ret >= 0 ? "+" : ""}${(ret * 100).toFixed(1)}%`}</p>
                      <p className="text-muted">custo {usd(basis)}</p>
                      <p className={tone(net)}>líquido {net >= 0 ? "+" : "−"}{brl(Math.abs(net))}</p>
                      <p className="text-[#CFFF6B]">saída pela meta global da carteira</p>
                      <div className="mt-1">
                        <ClosePosition id={p.id} />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel title="Depositar na Sala Pump" icon={ArrowDownToLine}>
          {pumpWallet ? (
            <div className="space-y-3">
              {qr && <div className="mx-auto w-fit rounded-xl border border-line p-2" dangerouslySetInnerHTML={{ __html: qr }} />}
              <p className="font-mono text-[12px] break-all text-center">{pumpWallet.address}</p>
              <CopyAddress address={pumpWallet.address} />
              <p className="text-[12px] text-muted">
                Rede <b>Solana</b>. Envie SOL e/ou USDC. Com o robô ligado, o SOL acima de {PUMP_RULES.reserveSol} SOL vira USDC sozinho (o resto fica para taxas). Este endereço é só da Sala Pump: não
                mexe no saldo da tela inicial. O robô dimensiona cada entrada conforme o estudo histórico, o saldo disponível e os custos reais.
              </p>
              {deposits && deposits.length > 0 && (
                <ul className="text-[12px] space-y-1 border-t border-line pt-2">
                  {deposits.map((d) => (
                    <li key={d.id} className="flex justify-between">
                      <span className="text-muted">{fmtDateTime(d.detected_at)}</span>
                      <span className="font-mono text-[#1fd17a]">+{d.asset === "SOL" ? n(d.amount).toFixed(4) : n(d.amount).toFixed(2)} {d.asset}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <Empty icon={Wallet} title="Carteira sendo criada">
              O motor cria a carteira da Sala Pump no próximo início (até 2 min após a publicação). O endereço aparece aqui.
            </Empty>
          )}
        </Panel>

        <Panel title="O que a IA analisou" icon={BrainCircuit} className="lg:col-span-2">
          {!cands?.length ? (
            <p className="text-[13px] text-muted">Nada ainda. Com o robô ligado, cada moeda com pool crescendo forte aparece aqui com a chance calculada, a decisão e o motivo.</p>
          ) : (
            <ul className="divide-y divide-line/70">
              {cands.map((c) => {
                const d = DECISION[c.decision] ?? DECISION.vetoed!;
                const ai = c.ai as { verdict?: string; confidence?: number; thesis?: string } | null;
                const reasons = (c.reasons as string[] | null) ?? [];
                return (
                  <li key={c.id} className="py-2.5">
                    <div className="flex items-center gap-2">
                      <span className={`chip !h-5 !text-[10px] ${d.cls}`}>{d.label}</span>
                      <span className="text-[13px] font-medium">{c.symbol ?? c.mint.slice(0, 6)}</span>
                      {c.score != null && <span className="text-[12px] text-muted">chance {Math.round(n(c.score))}%</span>}
                      {c.size_usd != null && <span className="text-[12px] font-mono">{usd(n(c.size_usd))}</span>}
                      <span className="ml-auto text-[11px] text-muted">{fmtDateTime(c.created_at)}</span>
                    </div>
                    <p className="text-[12px] text-muted mt-0.5">{ai?.thesis ? `IA (${ai.verdict}, ${Math.round(n(ai.confidence) * 100)}%): ${ai.thesis}` : reasons[0] ?? ""}</p>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel title="Regras fixas do robô" icon={ShieldAlert}>
          <ul className="text-[12px] space-y-1.5 text-muted">
            <li>Nada de moeda recém-lançada: só pares com {PUMP_RULES.minPairAgeMin} min ou mais e pool de US$ {PUMP_RULES.minPoolUsd / 1000} mil ou mais.</li>
            <li>Entra só com pool +{PUMP_RULES.groupB.pool * 100}% e preço +{PUMP_RULES.groupB.price * 100}% em 30 min (ou mais), perto da máxima e com mais compradores que vendedores.</li>
            <li>O objetivo de cada entrada é calculado pelo estudo de 72 h: probabilidade conservadora mínima de {Math.round(PUMP_RULES.minProbLower * 100)}% e resultado esperado positivo, sem take-profit fixo por operação.</li>
            <li>Tamanho dinâmico conforme patrimônio, saldo livre, probabilidade histórica e custos; uma moeda por vez somando as duas salas.</li>
            <li>RugCheck sem risco crítico, custo de ida e volta até {PUMP_RULES.maxRoundTrip * 100}% e a IA não pode vetar.</li>
            <li>Meta global inicial no próximo múltiplo de R$ 10 (ex.: R$ 90); depois avança em metas de R$ 10, liquidando todas as posições ao atingir cada uma.</li>
            <li>Proteção móvel: liquida a carteira se o patrimônio cair 20% desde o maior valor registrado; após esse acionamento, pausa novas entradas.</li>
            <li>Proteções adicionais por posição: stop {PUMP_EXIT.stopLoss * 100}% e tempo máximo de {PUMP_EXIT.maxHoldMin} min; perda diária máxima de {PUMP_RULES.dailyLossPct * 100}% e quarentena de {PUMP_RULES.cooldownMin / 60} h para a mesma moeda.</li>
          </ul>
        </Panel>

        <Panel title="Estudo do histórico" icon={FlaskConical} className="lg:col-span-3">
          {!study ? (
            <p className="text-[13px] text-muted">O motor calcula o estudo alguns segundos depois de iniciar e refaz a cada 30 min.</p>
          ) : (
            <>
              <p className="text-[12px] text-muted mb-3">
                {fmtDateTime(study.at)} · últimas {study.hours} h de preços por minuto. Em quantos casos parecidos o preço subiu X% antes de cair {Math.round(study.stop * 100)}%, em até {study.horizon_min} min. Casos
                da mesma moeda se parecem, então o robô decide pela chance conservadora (contando moedas, não leituras).
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-[12px] font-mono">
                  <thead>
                    <tr className="text-muted text-left">
                      <th className="font-normal pr-3 py-1">Situação</th>
                      <th className="font-normal px-2">casos · moedas</th>
                      <th className="font-normal px-2">+5%</th>
                      <th className="font-normal px-2">+10%</th>
                      <th className="font-normal px-2">+15%</th>
                      <th className="font-normal px-2">+20%</th>
                      <th className="font-normal px-2">+30%</th>
                    </tr>
                  </thead>
                  <tbody>
                    {STUDY_ROWS.map(([k, label]) => {
                      const g = grp(k);
                      return (
                        <tr key={k} className={`border-t border-line/60 ${k === "Z" ? "text-muted" : ""}`}>
                          <td className="pr-3 py-1.5 font-sans">{label}</td>
                          <td className="px-2">{g ? `${g.n} · ${g.mints}` : "—"}</td>
                          {[0.05, 0.1, 0.15, 0.2, 0.3].map((r) => {
                            const v = at(g, r);
                            return (
                              <td key={r} className={`px-2 ${k !== "Z" && v != null && v >= 0.6 ? "text-[#1fd17a]" : ""}`}>
                                {v != null ? `${Math.round(Number(v) * 100)}%` : "—"}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="text-[11px] text-muted mt-2">Probabilidade não é certeza: o estudo mostra o que costuma acontecer, e cada operação ainda pode bater o stop.</p>
            </>
          )}
        </Panel>

        <Panel title={`Encerradas · ${closedRows.length ? `${wins}/${closedRows.length} com lucro · ${usd(pnl)}` : "nenhuma"}`} icon={History} className="lg:col-span-2">
          {!closedRows.length ? (
            <p className="text-[13px] text-muted">As operações encerradas da sala aparecem aqui, com o resultado líquido de taxas.</p>
          ) : (
            <ul className="divide-y divide-line/70">
              {closedRows.map((r) => (
                <li key={r.id} className="py-2 flex items-center gap-3 text-[13px]">
                  <div className="flex-1 min-w-0">
                    <p className="font-medium">
                      {r.symbol ?? r.mint.slice(0, 6)} <span className="text-muted font-normal text-[12px]">· {r.exit_reason}</span>
                    </p>
                    <p className="text-[11px] text-muted">{r.closed_at ? fmtDateTime(r.closed_at) : ""} · custo {usd(n(r.cost_usd))}</p>
                  </div>
                  <span className={`font-mono text-[12px] ${tone(n(r.realized_pnl_usd))}`}>{usd(n(r.realized_pnl_usd))}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Sacar saldo da Sala Pump" icon={ArrowUpFromLine}>
          <div className="grid grid-cols-2 gap-3 mb-3">
            <div className="rounded-xl border border-line p-3">
              <p className="text-[11px] text-muted">USDC disponível</p>
              <p className="font-mono text-[17px]">{pumpUsdc.toFixed(2)}</p>
            </div>
            <div className="rounded-xl border border-line p-3">
              <p className="text-[11px] text-muted">SOL disponível</p>
              <p className="font-mono text-[17px]">{pumpSol.toFixed(4)}</p>
            </div>
          </div>
          <p className="text-[12px] text-muted mb-3">Saque independente: o valor sai diretamente da carteira da Sala Pump, sem passar pela carteira inicial.</p>
          {!destinationActive && (
            <div className="rounded-xl border border-[#f5a524]/40 bg-[#f5a524]/5 p-3 mb-3">
              <p className="text-[12px] text-[#f5c46b]">
                {withdrawalDest ? `O destino cadastrado libera em ${fmtDateTime(withdrawalDest.active_from)}.` : "Cadastre um endereço de saque na página Carteira. Por segurança, ele libera após 24 horas."}
              </p>
              <Link href="/carteira" className="text-[12px] underline mt-2 inline-block">Cadastrar ou consultar destino de saque</Link>
            </div>
          )}
          {!pumpEngineReady && (
            <p className="text-[12px] text-[#f5c46b] mb-3">Motor da Sala Pump offline ou carteira indisponível. O botão fica bloqueado para não reservar seu saldo sem possibilidade de envio.</p>
          )}
          <PumpWithdrawForm maxUsdc={pumpUsdc} maxSol={pumpSol} disabled={!pumpWallet || !destinationActive || !pumpEngineReady} />
          {withdrawals && withdrawals.length > 0 && (
            <ul className="text-[12px] space-y-1 border-t border-line pt-2 mt-3">
              {withdrawals.map((w) => (
                <li key={w.id} className="flex justify-between gap-2">
                  <span className="text-muted">{fmtDateTime(w.requested_at)} · {WD_STATUS[w.status] ?? w.status}</span>
                  <span className="font-mono">{w.asset === "SOL" ? n(w.amount).toFixed(4) : n(w.amount).toFixed(2)} {w.asset}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}
