"use client";

import { useActionState } from "react";
import { saveLimits, type LimitsState } from "./limits-actions";

export interface LimitField {
  key: string;
  label: string;
  unit: string;
  value: number;
  hint?: string;
  step?: string;
}

export function LimitsForm({ fields }: { fields: LimitField[] }) {
  const [state, action, pending] = useActionState<LimitsState, FormData>(saveLimits, {});
  return (
    <form action={action}>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-4">
        {fields.map((f) => (
          <label key={f.key} className="field">
            <span>
              {f.label} <span className="text-muted">({f.unit})</span>
            </span>
            <input name={f.key} type="number" inputMode="decimal" step={f.step ?? "any"} defaultValue={f.value} required />
            {f.hint && <span className="block text-[11px] text-muted mt-1">{f.hint}</span>}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3 mt-5">
        <button className="btn-primary" disabled={pending}>
          {pending ? "Salvando…" : "Salvar limites"}
        </button>
        {state.error && <p className="msg-error">{state.error}</p>}
        {state.ok && <p className="text-[13px] text-[#1fd17a]">{state.ok}</p>}
      </div>
    </form>
  );
}
