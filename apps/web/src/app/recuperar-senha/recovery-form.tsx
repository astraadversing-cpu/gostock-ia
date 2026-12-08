"use client";

import { useActionState } from "react";
import { requestPasswordReset, type RecoveryState } from "./actions";

export function RecoveryForm() {
  const [state, action, pending] = useActionState<RecoveryState, FormData>(requestPasswordReset, {});
  return (
    <form action={action} className="space-y-4">
      <label className="field">
        <span>E-mail da conta</span>
        <input name="email" type="email" autoComplete="email" required />
      </label>
      {state.error && <p className="msg-error" role="alert">{state.error}</p>}
      {state.success && <p className="msg-info" role="status">{state.success}</p>}
      <button className="btn-primary w-full" disabled={pending}>
        {pending ? "Enviando…" : "Enviar link de recuperação"}
      </button>
      <p className="text-center text-[12px] text-muted"><a href="/login" className="underline underline-offset-4">Voltar ao login</a></p>
    </form>
  );
}
