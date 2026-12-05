"use client";

import { useActionState, useState, useTransition } from "react";
import { Power, Unplug } from "lucide-react";
import { removeDerivCredentials, requestDerivTransfer, saveBinarySettings, saveDerivCredentials, sendToDeriv, setBinaryEnabled, setDerivAddress, type ActionState } from "./actions";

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

export function CredentialsForm({ connected, tokenHint, appId }: { connected: boolean; tokenHint: string | null; appId: string | null }) {
  const [state, action, pending] = useActionState(saveDerivCredentials, {});
  const [msg, setMsg] = useState<ActionState>({});
  const [removing, startRemove] = useTransition();
  const [open, setOpen] = useState(!connected);
  if (connected && !open) {
    return (
      <div className="space-y-3">
        <p className="text-[13px]">
          App ID <span className="font-mono">{appId}</span> · token terminado em <span className="font-mono">…{tokenHint}</span>
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-ghost !border-line !h-9" onClick={() => setOpen(true)}>
            Trocar token
          </button>
          <button
            type="button"
            className="btn-ghost !border-line !h-9 inline-flex items-center gap-2 text-[#ff8a95]"
            disabled={removing}
            onClick={() => startRemove(async () => setMsg(await removeDerivCredentials()))}
          >
            <Unplug size={14} /> {removing ? "Removendo…" : "Desconectar"}
          </button>
        </div>
        <Msg s={msg} />
      </div>
    );
  }
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>App ID (do app tipo PAT que você registrou na Deriv)</span>
        <input name="app_id" placeholder="ex.: 12345" required autoComplete="off" spellCheck={false} defaultValue={appId ?? ""} />
      </label>
      <label className="field">
        <span>Token pessoal (Personal Access Token) com permissão de trade</span>
        <input name="token" type="password" placeholder="cole o token aqui" required autoComplete="off" spellCheck={false} />
      </label>
      <CodeField />
      <button className="btn-primary w-full" disabled={pending}>
        {pending ? "Conectando…" : "Conectar Deriv"}
      </button>
      <p className="text-[11px] text-muted">O token fica guardado só no servidor do robô. O app nunca mostra ele de volta.</p>
      <Msg s={state} />
    </form>
  );
}

const SYMBOLS: [string, string][] = [
  ["R_100", "Volatility 100 Index"],
  ["R_75", "Volatility 75 Index"],
  ["R_50", "Volatility 50 Index"],
  ["R_25", "Volatility 25 Index"],
  ["R_10", "Volatility 10 Index"],
  ["1HZ100V", "Volatility 100 (1s) Index"],
  ["1HZ50V", "Volatility 50 (1s) Index"],
  ["1HZ10V", "Volatility 10 (1s) Index"],
];

export type SettingsView = {
  account_type: string;
  symbol: string;
  stake: number;
  duration: number;
  duration_unit: string;
  max_trades_day: number;
  daily_loss_limit: number;
  max_consecutive_losses: number;
  min_confidence: number;
  min_payout_pct: number;
};

export function SettingsForm({ s }: { s: SettingsView }) {
  const [state, action, pending] = useActionState(saveBinarySettings, {});
  const known = SYMBOLS.some(([k]) => k === s.symbol);
  return (
    <form action={action} className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="field">
          <span>Conta da Deriv</span>
          <select name="account_type" defaultValue={s.account_type}>
            <option value="real">Real (dinheiro de verdade)</option>
            <option value="demo">Demo (dinheiro de teste)</option>
          </select>
        </label>
        <label className="field">
          <span>Ativo</span>
          <select name="symbol" defaultValue={s.symbol}>
            {!known && <option value={s.symbol}>{s.symbol}</option>}
            {SYMBOLS.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Valor por operação (US$)</span>
          <input name="stake" inputMode="decimal" defaultValue={String(s.stake).replace(".", ",")} required />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="field">
            <span>Duração</span>
            <input name="duration" inputMode="numeric" defaultValue={s.duration} required />
          </label>
          <label className="field">
            <span>Unidade</span>
            <select name="duration_unit" defaultValue={s.duration_unit}>
              <option value="m">minutos</option>
              <option value="t">ticks</option>
            </select>
          </label>
        </div>
        <label className="field">
          <span>Máximo de operações por dia</span>
          <input name="max_trades_day" inputMode="numeric" defaultValue={s.max_trades_day} required />
        </label>
        <label className="field">
          <span>Perda máxima por dia (US$)</span>
          <input name="daily_loss_limit" inputMode="decimal" defaultValue={String(s.daily_loss_limit).replace(".", ",")} required />
        </label>
        <label className="field">
          <span>Pausar depois de quantas perdas seguidas</span>
          <input name="max_consecutive_losses" inputMode="numeric" defaultValue={s.max_consecutive_losses} required />
        </label>
        <label className="field">
          <span>Confiança mínima da IA (%)</span>
          <input name="min_confidence" inputMode="numeric" defaultValue={s.min_confidence} required />
        </label>
        <label className="field">
          <span>Pagamento mínimo (% de lucro se acertar)</span>
          <input name="min_payout_pct" inputMode="numeric" defaultValue={s.min_payout_pct} required />
        </label>
      </div>
      <button className="btn-ghost !border-line w-full" disabled={pending}>
        {pending ? "Salvando…" : "Salvar ajustes"}
      </button>
      <Msg s={state} />
    </form>
  );
}

export function PowerForm({ enabled, connected, accountType }: { enabled: boolean; connected: boolean; accountType: string }) {
  const [state, action, pending] = useActionState(setBinaryEnabled, {});
  const [confirming, setConfirming] = useState(false);
  if (enabled) {
    return (
      <form action={action} className="space-y-2">
        <input type="hidden" name="on" value="0" />
        <button className="btn-stop w-full inline-flex items-center justify-center gap-2" disabled={pending}>
          <Power size={15} /> {pending ? "Desligando…" : "Desligar robô de binárias"}
        </button>
        <Msg s={state} />
      </form>
    );
  }
  if (!confirming) {
    return (
      <div className="space-y-2">
        <button type="button" className="btn-primary w-full inline-flex items-center justify-center gap-2" disabled={!connected} onClick={() => setConfirming(true)}>
          <Power size={15} /> Ligar robô de binárias
        </button>
        {!connected && <p className="text-[11px] text-muted">Conecte a Deriv primeiro.</p>}
        <Msg s={state} />
      </div>
    );
  }
  return (
    <form action={action} className="rounded-xl border border-[#f5a524]/40 bg-[#f5a524]/5 p-4 space-y-3">
      <input type="hidden" name="on" value="1" />
      <p className="text-[13px]">
        {accountType === "real" ? (
          <>
            O robô vai operar com <b>dinheiro real</b> da sua conta Deriv. Cada operação perdida perde o valor apostado inteiro.
          </>
        ) : (
          <>O robô vai operar na conta <b>demo</b> (dinheiro de teste).</>
        )}
      </p>
      <CodeField />
      <div className="flex gap-2">
        <button type="button" className="btn-ghost !border-line flex-1" onClick={() => setConfirming(false)}>
          Cancelar
        </button>
        <button className="btn-primary flex-1" disabled={pending}>
          {pending ? "Ligando…" : "Confirmar e ligar"}
        </button>
      </div>
      <Msg s={state} />
    </form>
  );
}

export function TransferForm({ walletUsd, optionsUsd }: { walletUsd: number | null; optionsUsd: number | null }) {
  const [state, action, pending] = useActionState(requestDerivTransfer, {});
  const [dir, setDir] = useState<"to_options" | "to_wallet">("to_options");
  const max = dir === "to_options" ? walletUsd : optionsUsd;
  return (
    <form action={action} className="space-y-3">
      <div className="seg w-full" role="group" aria-label="Direção">
        <button type="button" className="flex-1" aria-pressed={dir === "to_options"} onClick={() => setDir("to_options")}>
          Carteira → Opções
        </button>
        <button type="button" className="flex-1" aria-pressed={dir === "to_wallet"} onClick={() => setDir("to_wallet")}>
          Opções → Carteira
        </button>
      </div>
      <input type="hidden" name="direction" value={dir} />
      <label className="field">
        <span>Valor em US${max != null ? ` (disponível ${max.toFixed(2)})` : ""}</span>
        <input name="amount" inputMode="decimal" placeholder="10,00" required />
      </label>
      <CodeField />
      <button className="btn-primary w-full" disabled={pending}>
        {pending ? "Enviando…" : dir === "to_options" ? "Transferir para Opções" : "Devolver para a carteira"}
      </button>
      <Msg s={state} />
    </form>
  );
}

export function DerivAddressForm({ current }: { current: string | null }) {
  const [state, action, pending] = useActionState(setDerivAddress, {});
  const [open, setOpen] = useState(!current);
  if (!open) {
    return (
      <button type="button" className="text-[12px] text-muted underline" onClick={() => setOpen(true)}>
        Trocar endereço da Deriv
      </button>
    );
  }
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>Endereço de depósito da Deriv para USDC na rede Solana</span>
        <input name="address" placeholder="Deriv → Deposit → Crypto → USDC → Solana → Copy" required autoComplete="off" spellCheck={false} />
      </label>
      <CodeField />
      <button className="btn-ghost !border-line w-full" disabled={pending}>
        {pending ? "Salvando…" : "Salvar endereço da Deriv"}
      </button>
      <p className="text-[11px] text-muted">
        Use o endereço da tela <b>USDC → Solana</b> (não o de SOL). Por segurança, um endereço novo só recebe envios 24 h depois de cadastrado.
      </p>
      <Msg s={state} />
    </form>
  );
}

export function SendToDerivForm({ minimum, freeUsdc, brl, ready }: { minimum: number | null; freeUsdc: number; brl: number | null; ready: boolean }) {
  const [state, action, pending] = useActionState(sendToDeriv, {});
  const [amount, setAmount] = useState("");
  const v = Number(amount.replace(",", "."));
  const low = minimum != null && v > 0 && v < minimum;
  return (
    <form action={action} className="space-y-3">
      <label className="field">
        <span>
          USDC a enviar (livre no GoStock: {freeUsdc.toFixed(2)}
          {minimum != null ? ` · mínimo ${minimum.toFixed(2)} = R$ 65` : ""})
        </span>
        <div className="flex gap-2">
          <input name="amount" inputMode="decimal" placeholder={minimum != null ? minimum.toFixed(2).replace(".", ",") : "12,00"} value={amount} onChange={(e) => setAmount(e.target.value)} required />
          {minimum != null && (
            <button type="button" className="btn-ghost !border-line !h-11 px-3 text-[12px] shrink-0" onClick={() => setAmount(minimum.toFixed(2).replace(".", ","))}>
              Mínimo
            </button>
          )}
        </div>
      </label>
      {v > 0 && brl != null && <p className={`text-[12px] ${low ? "text-[#f5c46b]" : "text-muted"}`}>≈ R$ {(v * brl).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}{low ? " · abaixo do mínimo de R$ 65" : ""}</p>}
      <CodeField />
      <button className="btn-primary w-full" disabled={pending || !ready || low}>
        {pending ? "Enviando…" : "Enviar para a Deriv"}
      </button>
      <Msg s={state} />
    </form>
  );
}
