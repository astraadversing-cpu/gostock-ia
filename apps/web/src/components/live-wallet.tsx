"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { ArrowDownLeft, ArrowUpRight, History, Repeat, ShoppingCart, Tag } from "lucide-react";
import { useStatus } from "./status-provider";
import { AnimatedNumber } from "./animated-number";
import { Panel, timeAgo } from "./ui";

const usd = (v: number) => `US$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (v: number, digits: number, unit: string) =>
  `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${unit}`;
const tone = (v: number) => (v > 0 ? "text-[#1fd17a]" : v < 0 ? "text-[#ff6b7a]" : "text-muted");

/** Play one fixed cue when the live portfolio trend changes into profit or loss. */
function WalletTrendSound({ total, unrealized, openPositions }: { total: number; unrealized: number; openPositions: number }) {
  const { cue } = useStatus();
  const previous = useRef<{ total: number; direction: "up" | "down" | "flat" } | null>(null);

  useEffect(() => {
    const prev = previous.current;
    if (prev) {
      const direction = total > prev.total + 0.01 ? "up" : total < prev.total - 0.01 ? "down" : "flat";
      if (direction === "up" && prev.direction !== "up" && openPositions > 0 && unrealized > 0.01) {
        cue("profit_small", "profit");
      } else if (direction === "down" && prev.direction !== "down" && openPositions > 0 && unrealized < -0.01) {
        cue("loss", "trades");
      }
      previous.current = { total, direction };
    } else {
      previous.current = { total, direction: "flat" };
    }
  }, [total, unrealized, openPositions, cue]);

  return null;
}

/** Live equity from the ledger (+ current value of open real positions), refreshed with the status feed. */
export function WalletHero() {
  const { data, now } = useStatus();
  const w = data?.wallet;
  const fx = data?.heartbeat?.info?.fx;
  const solUsd = fx?.sol_usd ?? null;
  const brl = fx?.usd_brl ?? null;

  if (!w) {
    return (
      <>
        <p className="panel-title">Patrimônio total</p>
        <p className="mt-2 text-[34px] font-semibold tracking-tight text-muted">—</p>
        <p className="text-[13px] text-muted mt-1">Carteira de trading ainda não criada.</p>
      </>
    );
  }

  const solTotal = w.availableSol + w.withdrawingSol;
  const earn = w.earnUsdc ?? 0;
  const apy = data?.heartbeat?.info?.earn?.apy ?? null;
  const total = w.availableUsdc + earn + w.withdrawingUsdc + w.positionsValueUsd + (solUsd != null ? solTotal * solUsd : 0);
  const unrealized = w.positionsValueUsd - w.positionsCostUsd;
  const tiles: [string, string, string?, string?][] = [
    ["Disponível", `${w.availableUsdc.toFixed(2)} USDC`, brl != null ? `R$ ${(w.availableUsdc * brl).toFixed(2)}` : undefined],
    ["Rendendo", usd(earn), `${apy != null ? `${apy.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}% ao ano · ` : ""}juros +US$ ${(w.interestUsd ?? 0).toLocaleString("pt-BR", { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`, "text-[#CFFF6B]"],
    ["Em posições", usd(w.positionsValueUsd), `${w.openPositions} aberta(s)`],
    ["SOL (taxas)", `${w.availableSol.toFixed(4)} SOL`, solUsd != null ? usd(w.availableSol * solUsd) : undefined],
    ["Resultado realizado", usd(w.realizedUsd), w.openPositions ? `não realizado ${unrealized >= 0 ? "+" : "−"}${usd(Math.abs(unrealized))}` : undefined, tone(w.realizedUsd)],
  ];

  return (
    <>
      <WalletTrendSound total={total} unrealized={unrealized} openPositions={w.openPositions} />
      <div className="flex items-center gap-2">
        <p className="panel-title">Patrimônio total</p>
        <span className={`chip !h-5 !text-[10px] ${w.reconciled ? "text-[#1fd17a] border-[#1fd17a]/40" : w.reconciled === false ? "text-[#ff8a95] border-[#ff8a95]/40" : "text-muted border-line"}`}>
          {w.reconciled ? "CONFERIDO ON-CHAIN" : w.reconciled === false ? "DIVERGENTE" : "CONFERINDO"}
        </span>
      </div>
      <p className="mt-2 text-[34px] font-semibold tracking-tight font-mono">
        <AnimatedNumber value={total} format={(v) => usd(v)} />
      </p>
      <p className="text-[13px] text-muted mt-0.5 font-mono">
        {brl != null ? <AnimatedNumber value={total * brl} format={(v) => `R$ ${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`} /> : "R$ indisponível"}
        {w.checkedAt ? ` · blockchain lida ${timeAgo(w.checkedAt, now)}` : ""}
      </p>
      <div className="mt-5 grid grid-cols-2 sm:grid-cols-5 gap-3 text-[12px]">
        {tiles.map(([k, v, sub, cls]) => (
          <div key={k} className="rounded-lg border border-line px-3 py-2">
            <p className="text-muted">{k}</p>
            <p className={`font-mono mt-0.5 ${cls ?? ""}`}>{v}</p>
            {sub && <p className="text-[11px] text-muted font-mono">{sub}</p>}
          </div>
        ))}
      </div>
    </>
  );
}

const KIND: Record<string, { label: string; icon: typeof History }> = {
  deposit: { label: "Depósito", icon: ArrowDownLeft },
  conversion: { label: "Conversão", icon: Repeat },
  withdrawal: { label: "Saque", icon: ArrowUpRight },
  withdrawal_refund: { label: "Saque estornado", icon: ArrowDownLeft },
  rent: { label: "Aluguel recuperado", icon: ArrowDownLeft },
  earn_deposit: { label: "Aplicado no rendimento", icon: ArrowUpRight },
  earn_withdraw: { label: "Resgate do rendimento", icon: ArrowDownLeft },
  earn_interest: { label: "Juros do rendimento", icon: ArrowDownLeft },
};

/** Every balance change, newest first: what moved in USDC and SOL after each action. */
export function ActivityPanel() {
  const { data, now } = useStatus();
  const rows = data?.activity ?? [];
  return (
    <Panel title="Movimentações" icon={History} className="lg:col-span-3" action={<Link href="/carteira" className="text-[12px] text-[#CFFF6B]">Carteira →</Link>}>
      {!rows.length ? (
        <p className="text-[13px] text-muted">Nenhuma movimentação ainda.</p>
      ) : (
        <ul className="divide-y divide-line/70">
          {rows.map((r) => {
            const buy = r.kind === "order" && r.positions > 0;
            const sell = r.kind === "order" && r.positions < 0;
            const meta = buy ? { label: "Compra", icon: ShoppingCart } : sell ? { label: "Venda", icon: Tag } : KIND[r.kind] ?? { label: r.kind, icon: History };
            const Icon = meta.icon;
            return (
              <li key={r.id} className="py-2.5 flex items-center gap-3">
                <span className="h-8 w-8 shrink-0 rounded-lg border border-line grid place-items-center text-[#B8F548]">
                  <Icon size={15} />
                </span>
                <div className="flex-1">
                  <p className="text-[13px] font-medium">
                    {meta.label}
                    <span className="text-muted font-normal"> · {r.memo}</span>
                  </p>
                  <p className="text-[11px] text-muted">{timeAgo(r.at, now)}</p>
                </div>
                <div className="text-right font-mono text-[12px] leading-5">
                  {Math.abs(r.usdc) > 1e-9 && <p className={tone(r.usdc)}>{signed(r.usdc, 2, "USDC")}</p>}
                  {Math.abs(r.sol) > 1e-9 && <p className={tone(r.sol)}>{signed(r.sol, 4, "SOL")}</p>}
                  {sell && <p className={tone(r.realized)}>resultado {signed(r.realized, 2, "US$")}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
