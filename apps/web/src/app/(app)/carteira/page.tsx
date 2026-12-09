import QRCode from "qrcode";
import { ArrowDownToLine, ArrowUpFromLine, Gauge, Landmark, PiggyBank, Repeat, ShieldCheck, Wallet } from "lucide-react";
import type { WorkerInfo } from "@gostock/core";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, fmtDateTime, timeAgo } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { ConvertForm, CopyAddress, DestinationForm, RealTradingPanel, WithdrawForm, YieldWithdrawForm } from "./wallet-forms";

export const dynamic = "force-dynamic";

const STATUS_PT: Record<string, string> = {
  credited: "creditado",
  finalized: "finalizado",
  reserved: "reservado",
  submitted: "enviado",
  failed: "falhou (estornado)",
  cancelled: "cancelado",
  detected: "detectado",
};

function n(v: unknown) {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

export default async function WalletPage() {
  const supabase = await createSupabaseServer();
  const now = Date.now();
  const [{ data: wallets }, { data: deposits }, { data: withdrawals }, { data: balances }, { data: settings }, { data: hb }, { data: yieldData }] = await Promise.all([
    supabase.from("wallets").select("kind,address,label,active_from,revoked_at,sol_balance,usdc_balance,balance_checked_at,reconciled_ok,reconcile_detail,created_at"),
    supabase.from("deposits").select("id,asset,amount,usd_value,status,signature,detected_at").order("detected_at", { ascending: false }).limit(20),
    supabase.from("withdrawals").select("id,asset,amount,fee,status,destination,signature,error,requested_at,kind").order("requested_at", { ascending: false }).limit(20),
    supabase.from("balances").select("account,asset,amount"),
    supabase.from("settings").select("real_trading_unlocked,mode,trading_enabled").single(),
    supabase.from("worker_heartbeats").select("info,last_seen").eq("worker_id", "engine-1").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
    supabase.rpc("get_yield_all"),
  ]);
  // Rendimento of BOTH wallets summed (owner request): a loss in one room is discounted from the other's profit.
  const y = (yieldData ?? {}) as { main_earned?: number; main_withdrawn?: number; pump_earned?: number; pump_withdrawn?: number; total_left?: number; withdrawable?: number };
  const yMain = n(y.main_earned);
  const yPump = n(y.pump_earned);
  const yEarned = yMain + yPump;
  const yWithdrawn = n(y.main_withdrawn) + n(y.pump_withdrawn);
  const yAvail = n(y.withdrawable);
  const yLeft = n(y.total_left);
  const info = (hb?.info ?? {}) as WorkerInfo;
  const fx = info.fx;
  const walletInfo = info.wallet;
  const trading = wallets?.find((w) => w.kind === "trading" && !w.revoked_at);
  const dest = wallets?.filter((w) => w.kind === "withdrawal" && !w.revoked_at).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null;
  const destActive = dest ? Date.parse(dest.active_from) <= now : false;

  const b = (account: string, asset: string) => n(balances?.find((r) => r.account === account && r.asset === asset)?.amount);
  const availUsdc = b("available", "USDC");
  const availSol = b("available", "SOL");
  const inPositions = b("positions", "USDC");
  const withdrawingUsdc = b("withdrawing", "USDC");
  const withdrawingSol = b("withdrawing", "SOL");
  const realized = -b("realized_pnl", "USDC");
  const feesSol = b("fees", "SOL");
  const deposited = -b("external", "USDC");
  const solUsd = fx?.sol_usd ?? null;
  const brl = fx?.usd_brl ?? null;

  const usdTxt = (v: number | null) => (v == null ? "—" : `US$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const brlTxt = (v: number | null) => (v == null || brl == null ? "R$ indisponível" : `R$ ${(v * brl).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const totalUsd = availUsdc + inPositions + withdrawingUsdc + (solUsd != null ? (availSol + withdrawingSol) * solUsd : 0);

  const qr = trading
    ? await QRCode.toString(trading.address, { type: "svg", margin: 1, width: 180, color: { dark: "#e8eefb", light: "#00000000" } })
    : null;

  const rows: [string, React.ReactNode, React.ReactNode][] = [
    ["Disponível para operar", `${availUsdc.toFixed(2)} USDC`, brlTxt(availUsdc)],
    ["Em posições (custo)", usdTxt(inPositions), brlTxt(inPositions)],
    ["SOL para taxas", `${availSol.toFixed(4)} SOL`, solUsd != null ? usdTxt(availSol * solUsd) : "—"],
    ["Em saque", `${withdrawingUsdc.toFixed(2)} USDC · ${withdrawingSol.toFixed(4)} SOL`, ""],
    ["Lucro/prejuízo realizado", <span key="r" className={realized > 0 ? "text-[#1fd17a]" : realized < 0 ? "text-[#ff6b7a]" : ""}>{usdTxt(realized)}</span>, brlTxt(realized)],
    ["Taxas de rede pagas", `${feesSol.toFixed(5)} SOL`, solUsd != null ? usdTxt(feesSol * solUsd) : "—"],
  ];

  return (
    <>
      <AutoRefresh everyMs={15_000} />
      <PageHeader title="Carteira" subtitle="Saldos do livro-razão, conferidos com a blockchain. Nada é creditado antes da finalização on-chain.">
        <span className={`chip ${settings?.real_trading_unlocked ? "text-[#1fd17a] border-[#1fd17a]/40" : "text-muted border-line"}`}>
          {settings?.real_trading_unlocked ? "REAL DESBLOQUEADO" : "REAL BLOQUEADO"}
        </span>
      </PageHeader>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Depositar" icon={ArrowDownToLine}>
          {trading ? (
            <div className="space-y-3">
              {qr && <div className="mx-auto w-[180px] rounded-xl border border-line p-2" dangerouslySetInnerHTML={{ __html: qr }} />}
              <p className="font-mono text-[12px] break-all text-center">{trading.address}</p>
              <CopyAddress address={trading.address} />
              <ul className="text-[12px] text-muted list-disc pl-4 space-y-1">
                <li>
                  Envie <b className="text-ink">USDC</b> e um pouco de <b className="text-ink">SOL</b> (~0,05 SOL para taxas), sempre pela <b className="text-ink">rede Solana</b>.
                </li>
                <li>Outras redes ou outros tokens não são creditados.</li>
                <li>O crédito aparece após a finalização (normalmente menos de 1 min).</li>
              </ul>
            </div>
          ) : (
            <Empty icon={Wallet} title="Carteira de trading ainda não criada">
              {walletInfo?.status === "no_master_key"
                ? "O motor precisa da variável WALLET_MASTER_KEY no Railway para gerar e cifrar a carteira."
                : walletInfo?.status === "key_mismatch"
                  ? "A WALLET_MASTER_KEY do motor não corresponde à usada para cifrar a carteira."
                  : "Aguardando o motor."}
            </Empty>
          )}
        </Panel>

        <Panel title="Saldos" icon={Landmark}>
          <p className="text-[26px] font-semibold font-mono">{usdTxt(totalUsd)}</p>
          <p className="text-[13px] text-muted font-mono">{brlTxt(totalUsd)}</p>
          <dl className="space-y-2 text-[13px] mt-4">
            {rows.map(([k, v, sub]) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-muted">{k}</dt>
                <dd className="text-right font-mono">
                  {v}
                  {sub && <span className="block text-[11px] text-muted">{sub}</span>}
                </dd>
              </div>
            ))}
          </dl>
          <p className="text-[11px] text-muted mt-3">
            Total depositado em USDC: {deposited.toFixed(2)}. Cotações: {fx?.usd_brl != null ? `US$ 1 = R$ ${fx.usd_brl.toFixed(4)}` : "USD/BRL indisponível"}
            {fx?.sol_usd != null ? ` · SOL = US$ ${fx.sol_usd.toFixed(2)}` : ""} ({fx?.source ?? "—"}
            {fx?.at ? `, ${timeAgo(fx.at, now)}` : ""}).
          </p>
        </Panel>

        <Panel title="Conferência on-chain" icon={ShieldCheck}>
          {trading?.balance_checked_at ? (
            <dl className="space-y-2 text-[13px]">
              <div className="flex justify-between"><dt className="text-muted">USDC na blockchain</dt><dd className="font-mono">{n(trading.usdc_balance).toFixed(2)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted">SOL na blockchain</dt><dd className="font-mono">{n(trading.sol_balance).toFixed(4)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted">Lida</dt><dd>{timeAgo(trading.balance_checked_at, now)}</dd></div>
              <div className="flex justify-between">
                <dt className="text-muted">Reconciliação</dt>
                <dd className={trading.reconciled_ok ? "text-[#1fd17a]" : trading.reconciled_ok === false ? "text-[#ff8a95]" : "text-muted"}>
                  {trading.reconciled_ok ? "confere" : trading.reconciled_ok === false ? "DIVERGENTE" : "aguardando"}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="text-[13px] text-muted">Sem leitura on-chain ainda.</p>
          )}
          <p className="text-[11px] text-muted mt-3">
            Entradas reais só acontecem com a reconciliação conferindo. A carteira em tokens de posições aparece em Operações. RPC: {walletInfo?.rpc ?? "—"}.
          </p>
        </Panel>

        <Panel title="Modo de operação" icon={Gauge} className="lg:col-span-2">
          <RealTradingPanel unlocked={Boolean(settings?.real_trading_unlocked)} walletReady={walletInfo?.status === "ready"} hasFunds={availUsdc > 0 || availSol > 0} />
        </Panel>

        <Panel title="Converter SOL" icon={Repeat}>
          <p className="text-[12px] text-muted mb-3">O bot opera em USDC. Se você depositou só SOL, converta o excedente mantendo ao menos 0,03 SOL para taxas.</p>
          <ConvertForm maxSol={availSol - 0.03} />
        </Panel>

        <Panel title="Sacar rendimento · as 2 salas somadas" icon={PiggyBank} className="lg:col-span-3">
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <div>
              <p className="text-[12px] text-muted">Disponível para saque agora</p>
              <p className={`text-[26px] font-semibold font-mono ${yAvail > 0 ? "text-[#1fd17a]" : ""}`}>{usdTxt(yAvail)}</p>
              <p className="text-[13px] text-muted font-mono">{brlTxt(yAvail)}</p>
              <dl className="space-y-2 text-[13px] mt-4">
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Tela inicial (GoStock)</dt>
                  <dd className={`font-mono ${yMain > 0 ? "text-[#1fd17a]" : yMain < 0 ? "text-[#ff6b7a]" : ""}`}>{usdTxt(yMain)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Sala Pump</dt>
                  <dd className={`font-mono ${yPump > 0 ? "text-[#1fd17a]" : yPump < 0 ? "text-[#ff6b7a]" : ""}`}>{usdTxt(yPump)}</dd>
                </div>
                <div className="flex justify-between gap-3 border-t border-line/60 pt-2">
                  <dt className="text-muted">Rendimento líquido das 2 salas</dt>
                  <dd className={`font-mono ${yEarned > 0 ? "text-[#1fd17a]" : yEarned < 0 ? "text-[#ff6b7a]" : ""}`}>{usdTxt(yEarned)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Rendimento já sacado</dt>
                  <dd className="font-mono">{usdTxt(yWithdrawn)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Saldo de rendimento</dt>
                  <dd className="font-mono">{usdTxt(yLeft)}</dd>
                </div>
              </dl>
              {yLeft > yAvail + 0.005 && yAvail >= 0 && yLeft > 0 && (
                <p className="text-[11px] text-[#f5c46b] mt-3">Parte do rendimento está dentro de posições abertas. Ela libera quando o bot vender.</p>
              )}
            </div>
            <div>
              <ul className="text-[12px] text-muted list-disc pl-4 space-y-1 mb-3">
                <li>Só conta lucro <b className="text-ink">já realizado</b> (vendas concluídas), com todas as taxas descontadas. Lucro de posição aberta não entra.</li>
                <li>O capital depositado não é tocado e o bot <b className="text-ink">continua operando</b> normalmente.</li>
                <li>Soma as <b className="text-ink">duas carteiras</b>: o prejuízo de uma sala é descontado do lucro da outra antes de liberar o saque.</li>
                <li>Um saque só: o motor tira primeiro da carteira da Sala Pump e o resto da carteira principal, e manda tudo em USDC para o seu destino cadastrado.</li>
              </ul>
              <YieldWithdrawForm disabled={!destActive || walletInfo?.status !== "ready"} max={yAvail} />
              {!destActive && <p className="text-[11px] text-muted mt-2">{dest ? `O destino libera em ${fmtDateTime(dest.active_from)}.` : "Cadastre um destino de saque abaixo."}</p>}
            </div>
          </div>
        </Panel>

        <Panel title="Sacar do saldo (2ª opção)" icon={ArrowUpFromLine} className="lg:col-span-3">
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <div>
              {dest ? (
                <div className="text-[13px] mb-4">
                  <p className="text-muted">Destino cadastrado</p>
                  <p className="font-mono break-all">{dest.address}</p>
                  <p className={`text-[12px] mt-1 ${destActive ? "text-[#1fd17a]" : "text-[#f5c46b]"}`}>
                    {destActive ? "Ativo para saques" : `Libera em ${fmtDateTime(dest.active_from)}`}
                  </p>
                </div>
              ) : (
                <p className="text-[13px] text-muted mb-4">Nenhum destino cadastrado. Saques só vão para a sua carteira cadastrada.</p>
              )}
              <DestinationForm current={dest ? { address: dest.address, active_from: dest.active_from } : null} />
            </div>
            <div>
              <p className="text-[13px] text-muted mb-3">
                Saque livre, inclusive do capital depositado (o bot passa a operar com menos). Disponível: {availUsdc.toFixed(2)} USDC · {Math.max(0, availSol - 0.01).toFixed(4)} SOL (0,01 SOL fica para a taxa). Valores em posições precisam ser vendidos antes.
              </p>
              <WithdrawForm disabled={!destActive || walletInfo?.status !== "ready"} />
            </div>
          </div>
        </Panel>

        <Panel title="Depósitos" icon={Wallet} className="lg:col-span-3">
          {!deposits?.length ? (
            <Empty icon={Wallet} title="Nenhum depósito" />
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[600px]">
                <thead>
                  <tr><th>Data</th><th>Ativo</th><th>Valor</th><th>US$ na hora</th><th>Status</th><th>Transação</th></tr>
                </thead>
                <tbody>
                  {deposits.map((d) => (
                    <tr key={d.id}>
                      <td>{fmtDateTime(d.detected_at)}</td>
                      <td>{d.asset}</td>
                      <td className="font-mono">{n(d.amount)}</td>
                      <td className="font-mono">{d.usd_value != null ? usdTxt(n(d.usd_value)) : "—"}</td>
                      <td>{STATUS_PT[d.status] ?? d.status}</td>
                      <td><a className="text-[#CFFF6B] font-mono text-[12px]" href={`https://solscan.io/tx/${d.signature}`} target="_blank" rel="noreferrer">{d.signature.slice(0, 10)}…</a></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Saques" icon={ArrowUpFromLine} className="lg:col-span-3">
          {!withdrawals?.length ? (
            <Empty icon={ArrowUpFromLine} title="Nenhum saque" />
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[640px]">
                <thead>
                  <tr><th>Data</th><th>Tipo</th><th>Ativo</th><th>Valor</th><th>Taxa (SOL)</th><th>Status</th><th>Transação</th></tr>
                </thead>
                <tbody>
                  {withdrawals.map((w) => (
                    <tr key={w.id}>
                      <td>{fmtDateTime(w.requested_at)}</td>
                      <td>{w.kind === "yield" ? "Rendimento" : "Saldo"}</td>
                      <td>{w.asset}</td>
                      <td className="font-mono">{n(w.amount)}</td>
                      <td className="font-mono">{w.fee != null ? n(w.fee).toFixed(6) : "—"}</td>
                      <td title={w.error ?? undefined}>{STATUS_PT[w.status] ?? w.status}</td>
                      <td>{w.signature ? <a className="text-[#CFFF6B] font-mono text-[12px]" href={`https://solscan.io/tx/${w.signature}`} target="_blank" rel="noreferrer">{w.signature.slice(0, 10)}…</a> : "—"}</td>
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
