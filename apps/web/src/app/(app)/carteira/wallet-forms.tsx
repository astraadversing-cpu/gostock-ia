"use client";

import { useActionState, useState, useTransition } from "react";
import { Check, Copy, Lock, ShieldAlert } from "lucide-react";
import { useStatus } from "@/components/status-provider";
import { convertSol, lockRealTrading, requestWithdrawal, requestYieldWithdrawal, setMode, setWithdrawalWallet, unlockRealTrading, type ActionState } from "./actions";

function Msg({ s }: { s: ActionState }) {
  if (!s.message) return null;
  return <p className={`text-[12px] mt-2 ${s.ok ? "text-[#1fd17a]" : "text-[#ff8a95]"}`}>{s.message}</p>;
}

function CodeField() {
  return (
    <label className="field">
      <span>Código 2FA</span>
      <input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000" required />
    </label>
  );
}

export function CopyAddress({ address }: { address: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn-ghost !border-line w-full inline-flex items-center justify-center gap-2"
      onClick={async () => {
        await navigator.clipboard.writeText(address);
        setDone(true);
        setTimeout(() => setDone(false), 2000);
      }}
    >
      {done ? <Check size={14} /> : <Copy size={14} />} {done ? "Copiado" : "Copiar endereço"}
    </button>
  );
}

export function ConvertForm({ maxSol }: { maxSol: number }) {
  const [state, action, pending] = useActionState(convertSol, {});
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>SOL para converter em USDC (máx. {Math.max(0, maxSol).toFixed(4)})</span>
        <input name="amount" inputMode="decimal" placeholder="0,10" required />
      </label>
      <button className="btn-primary w-full" disabled={pending || maxSol <= 0}>
        {pending ? "Enviando…" : "Converter SOL → USDC"}
      </button>
      <Msg s={state} />
    </form>
  );
}

export function DestinationForm({ current }: { current: { address: string; active_from: string } | null }) {
  const [state, action, pending] = useActionState(setWithdrawalWallet, {});
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>{current ? "Trocar endereço de saque (Solana)" : "Endereço da sua carteira de saque (Solana)"}</span>
        <input name="address" placeholder="Endereço Solana (Phantom, Solflare, corretora…)" required autoComplete="off" spellCheck={false} />
      </label>
      <CodeField />
      <button className="btn-ghost !border-line w-full" disabled={pending}>
        {pending ? "Salvando…" : "Cadastrar destino"}
      </button>
      <p className="text-[11px] text-muted">Por segurança, um destino novo só pode receber saques 24 h depois de cadastrado.</p>
      <Msg s={state} />
    </form>
  );
}

export function WithdrawForm({ disabled }: { disabled: boolean }) {
  const [state, action, pending] = useActionState(requestWithdrawal, {});
  return (
    <form action={action} className="space-y-3">
      <div className="grid grid-cols-[110px_1fr] gap-2">
        <label className="field">
          <span>Ativo</span>
          <select name="asset" className="h-11 rounded-xl bg-graphite-2 border border-line px-3 text-[16px]">
            <option value="USDC">USDC</option>
            <option value="SOL">SOL</option>
          </select>
        </label>
        <label className="field">
          <span>Valor</span>
          <input name="amount" inputMode="decimal" placeholder="0,00" required />
        </label>
      </div>
      <CodeField />
      <button className="btn-primary w-full" disabled={pending || disabled}>
        {pending ? "Enviando…" : "SACAR"}
      </button>
      <Msg s={state} />
    </form>
  );
}

export function YieldWithdrawForm({ disabled, max }: { disabled: boolean; max: number }) {
  const [state, action, pending] = useActionState(requestYieldWithdrawal, {});
  const [amount, setAmount] = useState("");
  const none = max < 0.01;
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>Valor em USDC (máx. {max.toFixed(2)})</span>
        <div className="flex gap-2">
          <input name="amount" inputMode="decimal" placeholder="0,00" required value={amount} onChange={(e) => setAmount(e.target.value)} className="flex-1" />
          <button type="button" className="btn-ghost !border-line !h-11 px-3 text-[12px]" disabled={none} onClick={() => setAmount(max.toFixed(2).replace(".", ","))}>
            TUDO
          </button>
        </div>
      </label>
      <CodeField />
      <button className="btn-primary w-full" disabled={pending || disabled || none}>
        {pending ? "Enviando…" : "SACAR RENDIMENTO"}
      </button>
      <Msg s={state} />
    </form>
  );
}

const MODES = [
  { id: "paper", label: "Paper", desc: "Simulação com cotações reais. Nenhum dinheiro se move." },
  { id: "assisted", label: "Assistido", desc: "Dinheiro real. Cada compra espera sua aprovação (90 s). Saídas automáticas." },
  { id: "autonomous", label: "Autônomo", desc: "Dinheiro real. O bot compra e vende sozinho dentro dos limites." },
] as const;

export function RealTradingPanel({ unlocked, walletReady, hasFunds }: { unlocked: boolean; walletReady: boolean; hasFunds: boolean }) {
  const { data, refresh } = useStatus();
  const mode = data?.settings?.mode ?? "paper";
  const [state, action, pending] = useActionState(unlockRealTrading, {});
  const [msg, setMsg] = useState<ActionState>({});
  const [busy, start] = useTransition();
  const lastMode = data?.commands?.find((c) => c.type === "SET_MODE");

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {MODES.map((m) => {
          const real = m.id !== "paper";
          const blocked = real && (!unlocked || !walletReady);
          const active = mode === m.id;
          return (
            <button
              key={m.id}
              disabled={busy || blocked || active}
              onClick={() =>
                start(async () => {
                  setMsg(await setMode(m.id));
                  setTimeout(refresh, 3000);
                })
              }
              className={`text-left rounded-xl border p-3 transition-colors disabled:cursor-not-allowed ${active ? "border-[#A8F02E] bg-[#A8F02E]/10" : "border-line hover:border-[#B8F548]/60"} ${blocked ? "opacity-50" : ""}`}
            >
              <p className="text-[13px] font-semibold">
                {m.label} {active && <span className="text-[#CFFF6B] text-[11px]">· ATIVO</span>}
              </p>
              <p className="text-[11px] text-muted mt-1">{m.desc}</p>
            </button>
          );
        })}
      </div>
      <Msg s={msg} />
      {lastMode?.status === "failed" && <p className="text-[12px] text-[#ff8a95]">Motor recusou a troca de modo: {lastMode.result?.message}</p>}

      {!unlocked ? (
        <form action={action} className="rounded-xl border border-[#f5a524]/40 bg-[#f5a524]/5 p-4 space-y-3">
          <p className="text-[13px] flex items-center gap-2 text-[#f5c46b]">
            <ShieldAlert size={15} /> Desbloquear dinheiro real
          </p>
          <ul className="text-[12px] text-muted list-disc pl-4 space-y-1">
            <li>Memecoins são extremamente voláteis: você pode perder todo o valor depositado.</li>
            <li>O score é um ranking, não uma probabilidade de lucro. Paper não garante resultado real.</li>
            <li>Limite fixo nesta fase: no máximo US$ 10 por operação, além dos seus limites de risco.</li>
            <li>STOP BOT bloqueia novas entradas a qualquer momento; posições abertas seguem protegidas.</li>
          </ul>
          <label className="field">
            <span>Digite: OPERAR COM DINHEIRO REAL</span>
            <input name="phrase" autoComplete="off" spellCheck={false} required />
          </label>
          <CodeField />
          <button className="btn-primary w-full" disabled={pending || !walletReady || !hasFunds}>
            {pending ? "Verificando…" : "Desbloquear"}
          </button>
          {!walletReady && <p className="text-[11px] text-muted">Disponível quando a carteira de trading estiver ativa no motor.</p>}
          {walletReady && !hasFunds && <p className="text-[11px] text-muted">Disponível depois do primeiro depósito confirmado.</p>}
          <Msg s={state} />
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <span className="chip text-[#1fd17a] border-[#1fd17a]/40">DINHEIRO REAL DESBLOQUEADO</span>
          <button
            className="btn-ghost !border-line inline-flex items-center gap-2 !h-9"
            disabled={busy}
            onClick={() =>
              start(async () => {
                setMsg(await lockRealTrading());
                setTimeout(refresh, 2000);
              })
            }
          >
            <Lock size={14} /> Bloquear dinheiro real
          </button>
        </div>
      )}
    </div>
  );
}
