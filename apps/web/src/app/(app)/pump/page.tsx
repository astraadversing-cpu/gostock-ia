import QRCode from "qrcode";
import { ArrowDownToLine, ArrowUpFromLine, Bot, BrainCircuit, History, Rocket, ShieldAlert, Wallet } from "lucide-react";
import { PUMP_EXIT, PUMP_RULES } from "@gostock/core";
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
  rejected: { label: "IA VETOU", cls: "text-[#f5a524] border-[#f5a524]/40" },
  vetoed: { label: "FORA", cls: "text-muted border-line" },
};
const WD_STATUS: Record<string, string> = { reserved: "reservado", submitted: "enviado", finalized: "concluído", failed: "falhou (estornado)", requested: "aguardando" };

export default async function PumpPage() {
  const supabase = await createSupabaseServer();
  const now = Date.now();
  const [{ data: ps }, { data: wallets }, { data: open }, { data: closed }, { data: cands }, { data: withdrawals }, { data: deposits }, { data: settings }] = await Promise.all([
    supabase.from("pump_settings").select("enabled").maybeSingle(),
    supabase.from("wallets").select("kind,address,active_from,revoked_at,created_at").in("kind", ["pump", "withdrawal"]).is("revoked_at", null),
    supabase.from("pump_positions").select("id,mint,symbol,name,status,cost_usd,cost_basis_usd,last_value_usd,peak_value_usd,score,entry_reason,opened_at,graduated").in("status", ["open", "closing", "exit_stuck"]).order("opened_at", { ascending: false }),
    supabase.from("pump_positions").select("id,mint,symbol,cost_usd,realized_pnl_usd,exit_reason,opened_at,closed_at").eq("status", "closed").order("closed_at", { ascending: false }).limit(15),
    supabase.from("pump_candidates").select("id,mint,symbol,name,score,decision,reasons,ai,size_usd,created_at").order("created_at", { ascending: false }).limit(15),
    supabase.from("pump_withdrawals").select("id,asset,amount,status,error,requested_at").order("requested_at", { ascending: false }).limit(5),
    supabase.from("pump_deposits").select("id,asset,amount,detected_at").order("detected_at", { ascending: false }).limit(5),
    supabase.from("settings").select("real_trading_unlocked").maybeSingle(),
  ]);

  const pumpWallet = wallets?.find((w) => w.kind === "pump");
  const dest = wallets?.filter((w) => w.kind === "withdrawal").sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null;
  const destActive = dest ? Date.parse(dest.active_from) <= now : false;
  const qr = pumpWallet ? await QRCode.toString(pumpWallet.address, { type: "svg", margin: 1, width: 168, color: { dark: "#e8eefb", light: "#00000000" } }) : null;

  const closedRows = closed ?? [];
  const wins = closedRows.filter((r) => n(r.realized_pnl_usd) > 0).length;
  const pnl = closedRows.reduce((a, r) => a + n(r.realized_pnl_usd), 0);

  return (
    <>
      <AutoRefresh everyMs={10_000} />
      <PageHeader title="Sala Pump" subtitle="Robô de IA para memecoins recém-lançadas na pump.fun · carteira e saldo separados da conta principal" />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <section className="panel p-5 lg:col-span-2 relative overflow-hidden">
          <PumpHero />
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
                mexe no saldo da tela inicial.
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
            <p className="text-[13px] text-muted">Nada ainda. Com o robô ligado, cada moeda que passa nos filtros aparece aqui com a decisão e o motivo.</p>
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
                      <span className="text-[12px] text-muted">nota {Math.round(n(c.score))}</span>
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
            <li>Só moedas da pump.fun com {PUMP_RULES.minAgeMin} min a {PUMP_RULES.maxAgeMin / 60} h de vida e valor de mercado entre US$ {PUMP_RULES.minMcapUsd / 1000} mil e US$ {PUMP_RULES.maxMcapUsd / 1_000_000} mi.</li>
            <li>Precisa de compradores dominando (≥ {PUMP_RULES.minBuyRatio * 100}%), volume real e alta de 5 min sem vela vertical.</li>
            <li>RugCheck sem risco crítico, custo de ida e volta até {PUMP_RULES.maxRoundTrip * 100}% e a IA não pode vetar.</li>
            <li>Até {PUMP_RULES.positionPct * 100}% do saldo por compra (US$ {PUMP_RULES.minTradeUsd}–{PUMP_RULES.maxTradeUsd}), máximo {PUMP_RULES.maxOpen} posições.</li>
            <li>Saída: vende tudo ao lucrar R$ {PUMP_EXIT.profitTargetBrl} líquidos (≈ US$ {PUMP_EXIT.profitTargetUsdFallback}) ou +{PUMP_EXIT.takeProfit * 100}%, stop {PUMP_EXIT.stopLoss * 100}%, stop móvel após +{PUMP_EXIT.trailArm * 100}%, {PUMP_EXIT.timeStopMin} min sem decolar, máximo {PUMP_EXIT.maxHoldMin} min.</li>
            <li>Pausa no dia se perder {PUMP_RULES.dailyLossPct * 100}% e não recompra a mesma moeda por {PUMP_RULES.cooldownMin / 60} h.</li>
          </ul>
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

        <Panel title="Sacar da Sala Pump" icon={ArrowUpFromLine}>
          {dest ? (
            <>
              <p className="text-[12px] text-muted mb-3">
                Vai para a sua carteira de saque <span className="font-mono">{dest.address.slice(0, 6)}…{dest.address.slice(-4)}</span>
                {destActive ? "." : ` (libera em ${fmtDateTime(dest.active_from)}).`}
              </p>
              <PumpWithdrawForm disabled={!destActive || !pumpWallet} />
            </>
          ) : (
            <p className="text-[13px] text-muted">Cadastre primeiro a carteira de saque na tela Carteira (o mesmo destino serve para as duas carteiras).</p>
          )}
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
