"use client";

import { useState, useTransition } from "react";
import { closePosition } from "@/app/actions";

/** Manual market exit. Two clicks: the first arms, the second sends. Works with the bot stopped. */
export function ClosePositionButton({ id, all = false }: { id: string | null; all?: boolean }) {
  const [armed, setArmed] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, start] = useTransition();
  if (msg) return <span className="text-[11px] text-[#C9F59A]">{msg}</span>;
  return (
    <button
      className={`${armed ? "btn-stop" : "btn-ghost !border-line"} !h-7 !px-2.5 !text-[11px]`}
      disabled={busy}
      onBlur={() => setArmed(false)}
      onClick={() => {
        if (!armed) return setArmed(true);
        start(async () => {
          const r = await closePosition(id);
          setMsg(r.message);
        });
      }}
    >
      {busy ? "Enviando…" : armed ? "Confirmar venda" : all ? "Encerrar todas" : "Encerrar"}
    </button>
  );
}
