"use client";

import { useTransition } from "react";
import { markAlertsRead } from "../shell-actions";
import { useStatus } from "@/components/status-provider";

export function MarkAllRead() {
  const [pending, start] = useTransition();
  const { refresh } = useStatus();
  return (
    <button
      className="btn-ghost !border-line"
      disabled={pending}
      onClick={() =>
        start(async () => {
          await markAlertsRead();
          await refresh();
        })
      }
    >
      {pending ? "Marcando…" : "Marcar todos como lidos"}
    </button>
  );
}
