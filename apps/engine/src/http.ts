// Rate-limited JSON fetch with timeouts, retries and per-source health accounting.

export interface SourceStats {
  ok: number;
  err: number;
  lastLatency: number | null;
  lastError: string | null;
}

export class Source {
  private nextAt = 0;
  private queue: Promise<void> = Promise.resolve();
  private prioQueue: Promise<void> = Promise.resolve();
  private prioWaiting = 0;
  stats: SourceStats = { ok: 0, err: 0, lastLatency: null, lastError: null };

  constructor(
    readonly id: string,
    private readonly minIntervalMs: number,
    private readonly timeoutMs = 10_000,
    private readonly headers: Record<string, string> = {},
  ) {}

  /**
   * Serializes calls for this source and keeps at least minIntervalMs between them.
   * Priority calls (copy trades, urgent exits) jump ahead of every queued normal call; the spacing still holds.
   */
  private async slot(priority = false) {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    if (priority) {
      this.prioWaiting++;
      const prev = this.prioQueue;
      let release!: () => void;
      this.prioQueue = new Promise((r) => (release = r));
      try {
        await prev;
        const wait = this.nextAt - Date.now();
        if (wait > 0) await pause(wait);
        this.nextAt = Date.now() + this.minIntervalMs;
      } finally {
        this.prioWaiting--;
        release();
      }
      return;
    }
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise((r) => (release = r));
    await prev;
    // Re-check after every wait: a priority call may have gone first and pushed nextAt.
    for (;;) {
      if (this.prioWaiting > 0) {
        await pause(25);
        continue;
      }
      const wait = this.nextAt - Date.now();
      if (wait > 0) {
        await pause(wait);
        continue;
      }
      break;
    }
    this.nextAt = Date.now() + this.minIntervalMs;
    release();
  }

  getJson(url: string, attempts = 2, priority = false): Promise<unknown> {
    return this.request(url, { method: "GET" }, attempts, undefined, priority);
  }

  postJson(url: string, body: unknown, attempts = 1, timeoutMs?: number, priority = false): Promise<unknown> {
    return this.request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }, attempts, timeoutMs, priority);
  }

  private async request(url: string, init: RequestInit, attempts: number, timeoutMs = this.timeoutMs, priority = false): Promise<unknown> {
    let lastErr: Error | null = null;
    for (let i = 0; i < attempts; i++) {
      await this.slot(priority);
      const started = Date.now();
      try {
        const res = await fetch(url, {
          ...init,
          headers: {
            accept: "application/json",
            "user-agent": "GoStock.IA/0.3 (+private owner-only terminal)",
            ...this.headers,
            ...(init.headers as Record<string, string> | undefined),
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        this.stats.lastLatency = Date.now() - started;
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get("retry-after"));
          this.nextAt = Date.now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5_000 * (i + 1));
          // Keep the provider's reason (e.g. OpenAI "insufficient_quota" vs a plain rate limit).
          const text = (await res.text().catch(() => "")).slice(0, 160);
          throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ""}`);
        }
        if (!res.ok) {
          const text = (await res.text().catch(() => "")).slice(0, 160);
          throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ""}`);
        }
        const body = await res.json();
        this.stats.ok++;
        return body;
      } catch (e) {
        lastErr = e as Error;
      }
    }
    this.stats.err++;
    this.stats.lastError = `${lastErr?.name === "TimeoutError" ? "timeout" : lastErr?.message ?? "erro"} em ${new URL(url).pathname.slice(0, 60)}`;
    throw lastErr ?? new Error("falha");
  }

  /** Returns and resets the counters accumulated since the last flush. */
  drain(): SourceStats {
    const s = this.stats;
    this.stats = { ok: 0, err: 0, lastLatency: s.lastLatency, lastError: null };
    return s;
  }
}
