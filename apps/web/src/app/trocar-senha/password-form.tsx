"use client";

import { useActionState } from "react";
import { changePassword, type PwState } from "./actions";

export function PasswordForm() {
  const [state, action, pending] = useActionState<PwState, FormData>(changePassword, {});
  return (
    <form action={action} className="space-y-4">
      <label className="field">
        <span>Nova senha</span>
        <input name="password" type="password" autoComplete="new-password" minLength={12} required />
      </label>
      <label className="field">
        <span>Repita a nova senha</span>
        <input name="confirm" type="password" autoComplete="new-password" minLength={12} required />
      </label>
      {state.error && <p className="msg-error" role="alert">{state.error}</p>}
      <button className="btn-primary w-full" disabled={pending}>
        {pending ? "Salvando…" : "Salvar senha"}
      </button>
    </form>
  );
}
