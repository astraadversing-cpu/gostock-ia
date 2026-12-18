import QRCode from "qrcode";
import { ArrowDownToLine, ArrowUpFromLine, CalendarDays, History, Lock, Wallet } from "lucide-react";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { CopyAddress } from "./carteira/wallet-forms";import { isVaultMode } from "@/lib/vault";

export const dynamic = "force-dynamic";

// Cofre (2026-12-10) só aparece com app_config.vault_mode=true.
// Compra/venda/ordens suspensas; saque travado até a data abaixo.
// A tela mostra UM único valor: o total guardado. Sem saldo livre/Earn separados.
const VAULT_UNLOCK_LABEL = "4 de abril de 2027";
const MIN_DEPOSIT_BRL = 700;
const MONTHS: [number, number][] = [[2026, 11], [2027, 0], [2027, 1], [2027, 2], [2027, 3]];
const MONTH_NAMES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const usd = (v: number) => `US$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const brl = (v: number) => `R$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function VaultPage() {
  const supabase = await createSupabaseServer();
  const [{ data: wallets }, { data: deposits }, { data: hb }] = await Promise.all([
    supabase.from("wallets").select("kind,address,sol_balance,usdc_balance,revoked_at").is("revoked_at", null),
    supabase.from("pump_deposits").select("id,asset,amount,detected_at").order("detected_at", { ascending: false }).limit(30),
    supabase.from("worker_heartbeats").select("info,last_seen").eq("worker_id", "engine-1").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
  ]);

  const info = (hb?.info ?? {}) as {
    fx?: { usd_brl: number | null; sol_usd: number | null };
    earn?: { value?: number | null };
  };
  const solUsd = info.fx?.sol_usd ?? null;
  const usdBrl = info.fx?.usd_brl ?? null;

  const held = (wallets ?? []).filter((w) => w.kind === "main" || w.kind === "trading" || w.kind === "pump");
  const totalUsdc = held.reduce((a, w) => a + n(w.usdc_balance), 0);
  const totalSol = held.reduce((a, w) => a + n(w.sol_balance), 0);
  const totalUsd = totalUsdc + n(info.earn?.value) + (solUsd ? totalSol * solUsd : 0);

  const depositWallet = (wallets ?? []).find((w) => w.kind === "pump") ?? held[0] ?? null;
  const qr = depositWallet
    ? await QRCode.toString(depositWallet.address, { type: "svg", margin: 1, width: 168, color: { dark: "#e8eefb", light: "#00000000" } })
    : null;

  return (
    <>
      <AutoRefresh everyMs={15_000} />
      <PageHeader title="Cofre" subtitle={`Guardado e trancado até ${VAULT_UNLOCK_LABEL} · só entra depósito`} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Total guardado" icon={Lock} className="lg:col-span-2">
          <div className="py-8 text-center">
            <p className="text-[44px] leading-none font-semibold tracking-tight">{usd(totalUsd)}</p>
            {usdBrl ? <p className="text-[15px] text-muted mt-2">{brl(totalUsd * usdBrl)}</p> : null}
            <p className="mt-5 inline-flex items-center gap-2 text-[13px] text-muted">
              <Lock size={14} /> Trancado a sete chaves até {VAULT_UNLOCK_LABEL}
            </p>
            <p className="text-[12px] text-muted mt-2">Compra, venda e ordens suspensas. Saque liberado só na data.</p>
          </div>
        </Panel>

        <Panel title="Depositar no cofre" icon={ArrowDownToLine}>
          {depositWallet ? (
            <div className="space-y-3">
              {qr && <div className="mx-auto w-fit rounded-xl border border-line p-2" dangerouslySetInnerHTML={{ __html: qr }} />}
              <p className="font-mono text-[12px] break-all text-center">{depositWallet.address}</p>
              <CopyAddress address={depositWallet.address} />
              <p className="text-[12px] text-muted">
                Rede <b>Solana</b>. Depósito mínimo: <b>R$ 700,00</b>{usdBrl ? ` (cerca de ${usd(MIN_DEPOSIT_BRL / usdBrl)})` : ""} em USDC (dólar digital) e/ou SOL. Tudo que entrar soma no total guardado e fica travado até {VAULT_UNLOCK_LABEL}.
              </p>
            </div>
          ) : (
            <Empty icon={Lock} title="Cofre sendo preparado">
              O endereço de depósito aparece aqui em instantes.
            </Empty>
          )}
        </Panel>

        <Panel title="Saque" icon={ArrowUpFromLine}>
          <div className="py-4 text-center space-y-2">
            <Lock className="mx-auto text-muted" size={22} />
            <p className="text-[14px] font-medium">Saque travado</p>
            <p className="text-[12px] text-muted">A área de saque libera em {VAULT_UNLOCK_LABEL}. Até lá, nenhum valor sai do cofre.</p>
            <button disabled className="btn-ghost w-full opacity-40 cursor-not-allowed">Sacar (libera em 04/04/2027)</button>
          </div>
        </Panel>

        <Panel title="Calendário de depósitos" icon={CalendarDays} className="lg:col-span-2">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
            {MONTHS.map(([year, month]) => {
              const first = new Date(Date.UTC(year, month, 1));
              const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
              const depositDays = new Set((deposits ?? []).map((d) => new Date(d.detected_at)).filter((d) => d.getUTCFullYear() === year && d.getUTCMonth() === month).map((d) => d.getUTCDate()));
              return (
                <div key={`${year}-${month}`}>
                  <p className="text-[12px] font-medium capitalize mb-2">{MONTH_NAMES[month]} {year}</p>
                  <div className="grid grid-cols-7 gap-1 text-center text-[10px]">
                    {Array.from({ length: first.getUTCDay() }).map((_, i) => <span key={`e${i}`} />)}
                    {Array.from({ length: days }, (_, i) => i + 1).map((day) => (
                      <span key={day} className={`rounded-md py-1 ${depositDays.has(day) ? "bg-[#1fd17a] text-black font-bold" : year === 2027 && month === 3 && day === 4 ? "border border-[#f5a524] text-[#f5a524] font-bold" : "text-muted"}`}>{day}</span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="text-[12px] text-muted mt-3">Dia verde = depósito realizado. Dia marcado em laranja (04/04/2027) = liberação do saque.</p>
        </Panel>

        <Panel title="Histórico de depósitos" icon={History} className="lg:col-span-3">
          {!deposits?.length ? (
            <Empty icon={History} title="Nenhum depósito ainda">
              Quando você depositar, fica registrado aqui.
            </Empty>
          ) : (
            <ul className="divide-y divide-line/70">
              {deposits.map((d) => (
                <li key={d.id} className="py-2.5 flex justify-between text-[13px]">
                  <span className="text-muted">{fmtDateTime(d.detected_at)}</span>
                  <span className="font-mono text-[#1fd17a]">
                    +{d.asset === "SOL" ? n(d.amount).toFixed(4) : n(d.amount).toFixed(2)} {d.asset}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </>
  );
}

// Porta de entrada: Cofre só com app_config.vault_mode=true.
// vault_mode=false = home limpa: só a carteira de operação (trading) e seu saldo.
export default async function HomePage() {
  const supabase = await createSupabaseServer();
  const vaultMode = await isVaultMode(supabase);
  if (!vaultMode) return <TradingWalletHome />;
  return <VaultPage />;
}

// Home limpa (ordem do dono, 2026-12-18): SOMENTE a carteira de operação
// (trading) com seu saldo. Nenhuma outra carteira (pump, deriv, withdrawal
// etc.) aparece como card/seção aqui — só exibição; nada é apagado do banco
// e as outras telas (Carteira, Sala Pump) seguem acessíveis pelo menu.
async function TradingWalletHome() {
  const supabase = await createSupabaseServer();
  const [{ data: wallets }, { data: hb }] = await Promise.all([
    supabase
      .from("wallets")
      .select("kind,address,sol_balance,usdc_balance,balance_checked_at,revoked_at")
      .eq("kind", "trading")
      .is("revoked_at", null),
    supabase.from("worker_heartbeats").select("info,last_seen").eq("worker_id", "engine-1").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const wallet = wallets?.[0] ?? null;
  const info = (hb?.info ?? {}) as { fx?: { usd_brl: number | null; sol_usd: number | null } };
  const solUsd = n(info.fx?.sol_usd);
  const usdBrl = n(info.fx?.usd_brl);
  const sol = n(wallet?.sol_balance);
  const usdc = n(wallet?.usdc_balance);
  const totalUsd = usdc + (solUsd > 0 ? sol * solUsd : 0);

  return (
    <>
      <AutoRefresh everyMs={15_000} />
      <PageHeader title="Início" subtitle="Carteira de operação" />
      <Panel title="Carteira de operação (trading)" icon={Wallet}>
        {!wallet ? (
          <Empty icon={Wallet} title="Carteira de operação não encontrada">
            Nenhuma carteira trading ativa no banco.
          </Empty>
        ) : (
          <div className="py-8 text-center space-y-3">
            <p className="text-[44px] leading-none font-semibold tracking-tight tabular-nums">{usd(totalUsd)}</p>
            {usdBrl > 0 && <p className="text-[15px] text-muted tabular-nums">≈ {brl(totalUsd * usdBrl)}</p>}
            <p className="text-[13px] text-muted font-mono tabular-nums">
              {sol.toFixed(4)} SOL · {usdc.toFixed(2)} USDC
            </p>
            <p className="font-mono text-[12px] text-muted break-all">{wallet.address}</p>
            <CopyAddress address={wallet.address} />
            {wallet.balance_checked_at && (
              <p className="text-[12px] text-muted">Saldo conferido em {fmtDateTime(wallet.balance_checked_at)}</p>
            )}
          </div>
        )}
      </Panel>
    </>
  );
}
