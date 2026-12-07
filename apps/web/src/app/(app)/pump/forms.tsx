"use client";

import { useActionState, useState, useTransition } from "react";
import { Power, X } from "lucide-react";
import { useStatus } from "@/components/status-provider";
import { closePumpPosition, requestPumpWithdrawal, setPumpEnabled, type ActionState } from "./actions";

function Msg({ s }: { s: ActionState }) {
  if (!s.message) return null;
  return <p className={`text-[12px] mt-2 ${s.ok ? "text-[#1fd17a]" : "text-[#ff8a95]"}`}>{s.message}</p>;
}


export function PumpWithdrawForm({ maxUsdc, maxSol, disabled }: { maxUsdc: number; maxSol: number; disabled: boolean }) {
  const [state, action, pending] = useActionState(requestPumpWithdrawal, {});
  const [asset, setAsset] = useState<"USDC" | "SOL">("USDC");
  const [amount, setAmount] = useState("");
  const max = asset === "USDC" ? Math.max(0, maxUsdc) : Math.max(0, maxSol - 0.01);
  const maxText = asset === "USDC" ? max.toFixed(2) : max.toFixed(4);

  return (
    <form action={action} className="space-y-3">
      <div className="grid grid-cols-[110px_1fr] gap-2">
        <label className="field">
          <span>Ativo</span>
          <select name="asset" value={asset} onChange={(e) => { setAsset(e.target.value as "USDC" | "SOL"); setAmount(""); }} className="h-11 rounded-xl bg-graphite-2 border border-line px-3 text-[16px]">
            <option value="USDC">USDC</option>
            <option value="SOL">SOL</option>
          </select>
        </label>
        <label className="field">
          <span>Valor · disponível {maxText} {asset}</span>
          <div className="flex gap-2">
            <input name="amount" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0,00" required className="min-w-0 flex-1" />
            <button type="button" className="btn-ghost !border-line !h-11 px-3 text-[12px]" disabled={max <= 0} onClick={() => setAmount(maxText.replace(".", ","))}>TUDO</button>
          </div>
        </label>
      </div>
      <label className="field">
        <span>Código 2FA</span>
        <input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000" required />
      </label>
      <button className="btn-primary w-full" disabled={pending || disabled || max <= 0}>
        {pending ? "Reservando…" : "SACAR DA SALA PUMP"}
      </button>
      <p className="text-[11px] text-muted">O saque sai diretamente da carteira Pump. Para SOL, 0,01 SOL fica reservado para taxas de rede.</p>
      <Msg s={state} />
    </form>
  );
}

/** On/off switch of the room's robot. Turning it off never sells: open positions stay protected. */
export function PumpToggle({ initial }: { initial: boolean }) {
  const { data, refresh, cue } = useStatus();
  const live = data?.pump?.enabled ?? initial;
  const [msg, setMsg] = useState<ActionState>({});
  const [busy, start] = useTransition();
  const [confirming, setConfirming] = useState(false);

  const apply = (on: boolean) =>
    start(async () => {
      const r = await setPumpEnabled(on);
      setMsg(r);
      setConfirming(false);
      cue(on ? "bot_start" : "bot_stop", "system");
      await refresh();
    });

  return (
    <div>
      {!live && confirming ? (
        <div className="rounded-xl border border-[#f5a524]/40 bg-[#f5a524]/5 p-3 text-[12px] space-y-3">
          <p>
            Memecoins da pump.fun são <b>altíssimo risco</b>: golpes e perdas rápidas são comuns. O robô usa só a carteira da Sala Pump, mantém uma posição por vez e liquida toda a sala ao atingir a próxima meta global ou uma queda de 20% desde o maior patrimônio registrado. Também mantém stop individual e limite de tempo. Mesmo assim, pode perder o valor depositado aqui.
          </p>
          <div className="flex gap-2">
            <button className="btn-primary flex-1" disabled={busy} onClick={() => apply(true)}>
              {busy ? "Ligando…" : "Entendi, ligar"}
            </button>
            <button className="btn-ghost !border-line" onClick={() => setConfirming(false)}>
              Cancelar
            </button>
          </div>
        </div>
      ) : (
        <button
          className={`w-full inline-flex items-center justify-center gap-2 ${live ? "btn-ghost !border-[#ff4d5e]/50 text-[#ff8a95]" : "btn-primary"}`}
          disabled={busy}
          onClick={() => (live ? apply(false) : setConfirming(true))}
        >
          <Power size={16} /> {busy ? "Enviando…" : live ? "DESLIGAR ROBÔ PUMP" : "LIGAR ROBÔ PUMP"}
        </button>
      )}
      <Msg s={msg} />
    </div>
  );
}

export function ClosePosition({ id, label }: { id: string | null; label?: string }) {
  const [msg, setMsg] = useState<ActionState>({});
  const [busy, start] = useTransition();
  const [sure, setSure] = useState(false);
  return (
    <div className="inline-flex flex-col items-end">
      <button
        className={`btn-ghost !h-8 !px-3 text-[12px] inline-flex items-center gap-1 ${sure ? "!border-[#ff4d5e]/60 text-[#ff8a95]" : "!border-line"}`}
        disabled={busy}
        onClick={() => {
          if (!sure) {
            setSure(true);
            setTimeout(() => setSure(false), 4000);
            return;
          }
          start(async () => setMsg(await closePumpPosition(id)));
        }}
      >
        <X size={13} /> {busy ? "Vendendo…" : sure ? "Confirmar venda" : label ?? "Encerrar"}
      </button>
      {msg.message && <span className={`text-[11px] mt-1 ${msg.ok ? "text-[#1fd17a]" : "text-[#ff8a95]"}`}>{msg.message}</span>}
    </div>
  );
}
