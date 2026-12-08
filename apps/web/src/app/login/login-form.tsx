"use client";

import { useActionState } from "react";
import { login, type LoginState } from "./actions";

export function LoginForm() {
  const [state, action, pending] = useActionState<LoginState, FormData>(login, {});
  return (
    <form action={action} className="space-y-4">
      <label className="field">
        <span>E-mail</span>
        <input name="email" type="email" autoComplete="username" required />
      </label>
      <label className="field">
        <span>Senha</span>
        <input name="password" type="password" autoComplete="current-password" required />
      </label>
      {state.error && <p className="msg-error" role="alert">{state.error}</p>}
      {state.info && <p className="msg-info" role="status">{state.info}</p>}
      <div className="text-right -mt-1"><a className="text-[12px] text-muted underline underline-offset-4" href="/recuperar-senha">Esqueci minha senha</a></div>
      <button className="btn-primary w-full" disabled={pending}>
        {pending ? "Verificando…" : "Entrar"}
      </button>
    </form>
  );
}
