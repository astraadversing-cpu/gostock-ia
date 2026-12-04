"use client";

import { useState, useTransition } from "react";
import { Play } from "lucide-react";
import { startBot } from "@/app/actions";
import { useStatus } from "./status-provider";

/** Turns new entries on (paper mode). Stopping is the STOP BOT button in the header. */
export function BotControl() {
  const { data, online, refresh } = useStatus();
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const enabled = data?.settings?.trading_enabled ?? false;
  const hunter = data?.heartbeat?.info?.modules?.hunter ?? false;
  const last = data?.commands?.[0];

  if (enabled) return <p className="text-[12px] text-[#1fd17a]">Novas entradas liberadas em modo {data?.settings?.mode}. Use o STOP BOT no topo para bloquear.</p>;

  return (
    <div className="space-y-2">
      <button
        className="btn-primary w-full inline-flex items-center justify-center gap-2 disabled:opacity-50"
        disabled={pending || !online || !hunter}
        onClick={() =>
          start(async () => {
            const r = await startBot();
            setMsg(r.message);
            setTimeout(refresh, 3000);
          })
        }
      >
        <Play size={15} /> {pending ? "Enviando…" : "Ligar bot em Paper Trading"}
      </button>
      {!online && <p className="text-[12px] text-muted">Motor offline.</p>}
      {online && !hunter && <p className="text-[12px] text-muted">Hunter não instalado (falta JUPITER_API_KEY no motor).</p>}
      {msg && <p className="text-[12px] text-[#8fb6ff]">{msg}</p>}
      {last?.type === "START_BOT" && last.status === "failed" && <p className="text-[12px] text-[#ff8a95]">Motor recusou: {last.result?.message}</p>}
    </div>
  );
}
