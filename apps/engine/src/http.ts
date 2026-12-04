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
  stats: SourceStats = { ok: 0, err: 0, lastLatency: null, lastError: null };

  constructor(
    readonly id: string,
    private readonly minIntervalMs: number,
    private readonly timeoutMs = 10_000,
  ) {}

  /** Serializes calls for this source and keeps at least minIntervalMs between them. */
  private async slot() {
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise((r) => (release = r));
    await prev;
    const wait = this.nextAt - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.nextAt = Date.now() + this.minIntervalMs;
    release();
  }

  async getJson(url: string, attempts = 2): Promise<unknown> {
    let lastErr: Error | null = null;
    for (let i = 0; i < attempts; i++) {
      await this.slot();
      const started = Date.now();
      try {
        const res = await fetch(url, {
          headers: { accept: "application/json", "user-agent": "GoStock.IA/0.2 (+private owner-only terminal)" },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        this.stats.lastLatency = Date.now() - started;
        if (res.status === 429 || res.status >= 500) {
          // Back off and retry; 429 means we must slow down.
          const retryAfter = Number(res.headers.get("retry-after"));
          this.nextAt = Date.now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5_000 * (i + 1));
          throw new Error(`HTTP ${res.status}`);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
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
