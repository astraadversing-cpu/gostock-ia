"use client";

import type { ReactNode } from "react";
import { timeAgo } from "@/components/ui";
import { useStatus } from "@/components/status-provider";
import { BalanceHero } from "./balance-hero";

const fmt = (v: number) => v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Deriv balance, live: re-read from the engine's heartbeat every few seconds (the engine refreshes Deriv every 20 s
 * and pushes a heartbeat as soon as a balance changes). Total = Options (what the robot trades) + Deriv wallet + older account.
 */
export function LiveBalanceHero({ enabled, children }: { enabled: boolean; children?: ReactNode }) {
  const { data, now, online } = useStatus();
  const info = data?.heartbeat?.info;
  const b = info?.binary;
  const brl = info?.fx?.usd_brl ?? null;
  const connected = online && b?.state === "conectado";
  const on = (b?.enabled ?? enabled) && connected;

  const options = connected ? (b?.balance ?? 0) : 0;
  const wallet = (b?.wallets ?? []).reduce((a, w) => a + (w.total_usd ?? (w.balances.USD ?? 0) + (w.balances.USDC ?? 0)), 0);
  const legacy = (b?.legacy ?? []).filter((l) => l.currency === "USD" || l.currency === "USDC").reduce((a, l) => a + l.balance, 0);
  const total = options + wallet + legacy;
  const parts = [`Opções (robô) US$ ${fmt(options)}`, `Carteira Deriv US$ ${fmt(wallet)}`, ...(legacy > 0 ? [`Conta antiga US$ ${fmt(legacy)}`] : [])];

  return (
    <BalanceHero
      mode={connected ? (on ? "trading" : "idle") : "still"}
      balance={connected ? `US$ ${fmt(total)}` : "—"}
      brl={connected && brl != null ? `R$ ${fmt(total * brl)}` : null}
      accountLabel={
        connected
          ? `${parts.join(" · ")}${b?.balance_at ? ` · atualizado ${timeAgo(b.balance_at, now)}` : ""}`
          : b?.state === "erro" && b.last_error
            ? `Deriv: ${b.last_error}`
            : "Conectando à Deriv…"
      }
      status={
        connected
          ? on
            ? { text: "OPERANDO", cls: "text-[#1fd17a] border-[#1fd17a]/40" }
            : { text: "AO VIVO", cls: "text-[#C9F59A] border-[#A8F02E]/50" }
          : b?.state === "erro"
            ? { text: "ERRO", cls: "text-[#ff8a95] border-[#ff4d5e]/40" }
            : { text: "CONECTANDO", cls: "text-muted border-line" }
      }
    >
      {children}
    </BalanceHero>
  );
}
