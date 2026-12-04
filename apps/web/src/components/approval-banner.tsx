"use client";

import { useEffect, useState, useTransition } from "react";
import { Check, X, Zap } from "lucide-react";
import { decideOrder } from "@/app/actions";
import { useStatus } from "./status-provider";

/** Assisted mode: real entries waiting for the owner's decision, visible on every screen. */
export function ApprovalBanner() {
  const { data, refresh, cue } = useStatus();
  const [now, setNow] = useState(() => Date.now());
  const pendingCount = data?.approvals?.length ?? 0;
  useEffect(() => {
    if (!pendingCount) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pendingCount]);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const list = (data?.approvals ?? []).filter((a) => Date.parse(a.expiresAt) > now);
  if (!list.length && !msg) return null;

  return (
    <div className="mb-5 space-y-2">
      {list.map((a) => {
        const left = Math.max(0, Math.round((Date.parse(a.expiresAt) - now) / 1000));
        return (
          <div key={a.id} className="panel p-4 border-[#176BFF]/60 bg-[#176BFF]/10">
            <div className="flex flex-wrap items-center gap-3">
              <Zap size={16} className="text-[#5b95ff]" />
              <p className="text-[14px] font-semibold">
                Aprovar compra real: {a.symbol ?? a.mint.slice(0, 6)} · US$ {a.sizeUsd.toFixed(2)}
              </p>
              <span className="font-mono text-[12px] text-muted">expira em {left}s</span>
              <div className="ml-auto flex gap-2">
                <button
                  className="btn-primary !h-9 inline-flex items-center gap-1.5"
                  disabled={busy}
                  onClick={() =>
                    start(async () => {
                      cue("confirm");
                      const r = await decideOrder(a.id, true);
                      setMsg(r.message);
                      await refresh();
                    })
                  }
                >
                  <Check size={14} /> Aprovar
                </button>
                <button
                  className="btn-ghost !border-line !h-9 inline-flex items-center gap-1.5"
                  disabled={busy}
                  onClick={() =>
                    start(async () => {
                      const r = await decideOrder(a.id, false);
                      setMsg(r.message);
                      await refresh();
                    })
                  }
                >
                  <X size={14} /> Rejeitar
                </button>
              </div>
            </div>
            <p className="text-[12px] text-muted mt-2">
              Score {a.score ?? "—"} · custo de ida e volta {a.roundTripCost != null ? `${(a.roundTripCost * 100).toFixed(1)}%` : "—"}. {a.reason}
            </p>
            {a.aiThesis && <p className="text-[12px] text-ink/80 mt-1">IA: {a.aiThesis}</p>}
          </div>
        );
      })}
      {msg && <p className="text-[12px] text-[#8fb6ff]">{msg}</p>}
    </div>
  );
}
