"use client";

import { useActionState, useState, useTransition } from "react";
import { startEnrollment, verifyCode, type EnrollState, type VerifyState } from "./actions";

export function MfaFlow({ verifiedFactorId }: { verifiedFactorId: string | null }) {
  const [enroll, setEnroll] = useState<EnrollState>({});
  const [loading, startLoading] = useTransition();
  const [state, action, pending] = useActionState<VerifyState, FormData>(verifyCode, {});

  const factorId = verifiedFactorId ?? enroll.factorId;

  if (!factorId) {
    return (
      <div className="space-y-3">
        {enroll.error && <p className="msg-error">{enroll.error}</p>}
        <button
          className="btn-primary w-full"
          disabled={loading}
          onClick={() => startLoading(async () => setEnroll(await startEnrollment()))}
        >
          {loading ? "Gerando…" : "Gerar QR code"}
        </button>
      </div>
    );
  }

  return (
    <form action={action} className="space-y-4">
      {!verifiedFactorId && enroll.qr && (
        <div className="space-y-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={enroll.qr} alt="QR code do autenticador" className="mx-auto w-48 h-48 rounded-lg bg-white p-2" />
          <p className="text-[12px] text-muted text-center break-all">
            Chave manual: <span className="font-mono text-ink">{enroll.secret}</span>
          </p>
        </div>
      )}
      <input type="hidden" name="factorId" value={factorId} />
      <input type="hidden" name="enrolling" value={verifiedFactorId ? "0" : "1"} />
      <label className="field">
        <span>Código</span>
        <input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required className="font-mono tracking-[0.3em] text-center" />
      </label>
      {state.error && <p className="msg-error" role="alert">{state.error}</p>}
      <button className="btn-primary w-full" disabled={pending}>
        {pending ? "Verificando…" : "Confirmar"}
      </button>
    </form>
  );
}
