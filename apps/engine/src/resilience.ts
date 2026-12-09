// Anti-travamento (incidente 2026-12-09): nenhuma chamada ao banco pode pendurar um ciclo do motor
// para sempre. Sem timeout, um Supabase sobrecarregado congelava heartbeat, comandos e a gestão de
// posições, e o engine subia sem carteira e nunca tentava de novo.

/** Teto para uma chamada comum ao banco. O estudo histórico é a única exceção (server: 150s). */
export const DB_TIMEOUT_MS = 15_000;
export const DB_STUDY_TIMEOUT_MS = 160_000;

/**
 * Fetch com timeout para o cliente Supabase: toda chamada REST/RPC aborta no teto em vez de
 * esperar o upstream responder um dia. `pump_study_stats` ganha o teto longo do próprio estudo.
 */
export function timedDbFetch(timeoutMs = DB_TIMEOUT_MS, studyTimeoutMs = DB_STUDY_TIMEOUT_MS): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const limit = url.includes("/rpc/pump_study_stats") ? studyTimeoutMs : timeoutMs;
    const signals = [AbortSignal.timeout(limit)];
    if (init?.signal) signals.push(init.signal);
    return fetch(input, { ...init, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] });
  };
}

/**
 * Pausa do próximo ciclo após falhas seguidas: dobra a cada falha, com teto.
 * Banco caído não pode ser martelado a cada 5s pelos loops de gestão/comandos.
 */
export function backoffDelay(everyMs: number, consecutiveFailures: number, capMs = 120_000): number {
  if (consecutiveFailures <= 0) return everyMs;
  return Math.min(capMs, everyMs * 2 ** Math.min(consecutiveFailures, 10));
}
