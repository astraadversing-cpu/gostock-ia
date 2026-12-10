import QRCode from "qrcode";
import { ArrowDownToLine, History, Lock } from "lucide-react";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { CopyAddress } from "./carteira/wallet-forms";

export const dynamic = "force-dynamic";

// Cofre (decisão do Eddy, 2026-12-10): GoStock vira cofre de depósito.
// Compra/venda/ordens suspensas; saque travado até a data abaixo.
// A tela mostra UM único valor: o total guardado. Sem saldo livre/Earn separados.
const VAULT_UNLOCK_LABEL = "4 de abril de 2027";

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const usd = (v: number) => `US$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const brl = (v: number) => `R$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default async function VaultPage() {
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
                Rede <b>Solana</b>. Envie USDC (dólar digital) e/ou SOL. Tudo que entrar soma no total guardado e fica travado até {VAULT_UNLOCK_LABEL}.
              </p>
            </div>
          ) : (
            <Empty icon={Lock} title="Cofre sendo preparado">
              O endereço de depósito aparece aqui em instantes.
            </Empty>
          )}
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
