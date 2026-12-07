// Normalization of public market data (DexScreener, GeckoTerminal, RugCheck).
// Every reader is defensive: a missing or malformed field becomes null, never a made-up number.

export const SOL_MINT = "So11111111111111111111111111111111111111112";
const QUOTE_MINTS = new Set([
  SOL_MINT,
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export interface DiscoveredToken {
  mint: string;
  symbol: string | null;
  name: string | null;
  source: string;
  pairAddress?: string | null;
  pairCreatedAt?: string | null;
}

export interface Snapshot {
  mint: string;
  symbol: string | null;
  name: string | null;
  pairAddress: string | null;
  dexId: string | null;
  pairCreatedAt: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeM5: number | null;
  volumeH1: number | null;
  volumeH24: number | null;
  buysM5: number | null;
  sellsM5: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  changeM5: number | null;
  changeH1: number | null;
  changeH6: number | null;
  changeH24: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  source: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Finite number or null. Accepts numeric strings (GeckoTerminal sends strings). */
export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
const int = (v: unknown) => {
  const n = num(v);
  return n == null ? null : Math.round(n);
};
const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
const at = (o: unknown, ...path: string[]): unknown => {
  let cur: unknown = o;
  for (const p of path) {
    if (!isObj(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
};

/** Solana base58 address sanity check (32–44 chars, base58 alphabet). */
export function isSolanaAddress(s: unknown): s is string {
  return typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
}

/** Tokens we never treat as memecoin candidates. */
export function isQuoteMint(mint: string) {
  return QUOTE_MINTS.has(mint);
}

// ---------------- DexScreener ----------------

/** One DexScreener pair object → snapshot of its base token. Null if not a Solana pair with a valid base token. */
export function snapshotFromDexPair(pair: unknown): Snapshot | null {
  if (!isObj(pair) || pair.chainId !== "solana") return null;
  const mint = at(pair, "baseToken", "address");
  if (!isSolanaAddress(mint) || isQuoteMint(mint)) return null;
  const created = num(pair.pairCreatedAt);
  return {
    mint,
    symbol: str(at(pair, "baseToken", "symbol")),
    name: str(at(pair, "baseToken", "name")),
    pairAddress: str(pair.pairAddress),
    dexId: str(pair.dexId),
    pairCreatedAt: created ? new Date(created).toISOString() : null,
    priceUsd: num(pair.priceUsd),
    liquidityUsd: num(at(pair, "liquidity", "usd")),
    volumeM5: num(at(pair, "volume", "m5")),
    volumeH1: num(at(pair, "volume", "h1")),
    volumeH24: num(at(pair, "volume", "h24")),
    buysM5: int(at(pair, "txns", "m5", "buys")),
    sellsM5: int(at(pair, "txns", "m5", "sells")),
    buysH1: int(at(pair, "txns", "h1", "buys")),
    sellsH1: int(at(pair, "txns", "h1", "sells")),
    changeM5: num(at(pair, "priceChange", "m5")),
    changeH1: num(at(pair, "priceChange", "h1")),
    changeH6: num(at(pair, "priceChange", "h6")),
    changeH24: num(at(pair, "priceChange", "h24")),
    fdvUsd: num(pair.fdv),
    marketCapUsd: num(pair.marketCap),
    source: "dexscreener",
  };
}

/** For each token keep the pair with the deepest USD liquidity. */
export function bestSnapshots(pairs: unknown): Map<string, Snapshot> {
  const out = new Map<string, Snapshot>();
  if (!Array.isArray(pairs)) return out;
  for (const p of pairs) {
    const s = snapshotFromDexPair(p);
    if (!s) continue;
    const prev = out.get(s.mint);
    if (!prev || (s.liquidityUsd ?? -1) > (prev.liquidityUsd ?? -1)) out.set(s.mint, s);
  }
  return out;
}

/** token-profiles / token-boosts / community-takeovers lists → Solana token addresses. */
export function tokensFromDexList(list: unknown, source: string): DiscoveredToken[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: DiscoveredToken[] = [];
  for (const item of list) {
    if (!isObj(item) || item.chainId !== "solana") continue;
    const mint = item.tokenAddress;
    if (!isSolanaAddress(mint) || isQuoteMint(mint) || seen.has(mint)) continue;
    seen.add(mint);
    out.push({ mint, symbol: null, name: null, source });
  }
  return out;
}

// ---------------- GeckoTerminal ----------------

/** GeckoTerminal ids look like "solana_<address>". */
export function geckoAddress(id: unknown): string | null {
  if (typeof id !== "string") return null;
  const i = id.indexOf("_");
  const addr = i >= 0 ? id.slice(i + 1) : id;
  return isSolanaAddress(addr) ? addr : null;
}

/** /networks/solana/new_pools or /trending_pools → discovered base tokens. */
export function tokensFromGeckoPools(body: unknown, source: string): DiscoveredToken[] {
  const data = at(body, "data");
  if (!Array.isArray(data)) return [];
  const out: DiscoveredToken[] = [];
  const seen = new Set<string>();
  for (const pool of data) {
    if (!isObj(pool)) continue;
    let mint = geckoAddress(at(pool, "relationships", "base_token", "data", "id"));
    // If the base side is SOL/USDC, the memecoin is on the quote side.
    if (mint && isQuoteMint(mint)) mint = geckoAddress(at(pool, "relationships", "quote_token", "data", "id"));
    if (!mint || isQuoteMint(mint) || seen.has(mint)) continue;
    seen.add(mint);
    const name = str(at(pool, "attributes", "name"));
    out.push({
      mint,
      symbol: name ? name.split("/")[0]?.trim() || null : null,
      name: null,
      source,
      pairAddress: str(at(pool, "attributes", "address")),
      pairCreatedAt: str(at(pool, "attributes", "pool_created_at")),
    });
  }
  return out;
}

// ---------------- RugCheck ----------------

export interface RiskSummary {
  score: number | null;
  scoreNorm: number | null;
  level: "ok" | "warn" | "danger" | "unknown";
  flags: { name: string; level: string; value: string | null }[];
  lpLockedPct: number | null;
}

/** RugCheck /v1/tokens/{mint}/report/summary → normalized risk. "danger" if any risk is level danger. */
export function riskFromRugcheck(body: unknown): RiskSummary {
  if (!isObj(body) || str(body.error)) {
    return { score: null, scoreNorm: null, level: "unknown", flags: [], lpLockedPct: null };
  }
  const flags = Array.isArray(body.risks)
    ? body.risks.filter(isObj).map((r) => ({ name: str(r.name) ?? "?", level: (str(r.level) ?? "unknown").toLowerCase(), value: str(r.value) }))
    : [];
  const level: RiskSummary["level"] = flags.some((f) => f.level === "danger") ? "danger" : flags.some((f) => f.level === "warn") ? "warn" : "ok";
  return { score: int(body.score), scoreNorm: int(body.score_normalised), level, flags, lpLockedPct: num(body.lpLockedPct) };
}

// ---------------- Tracking universe ----------------

export interface TrackingRules {
  minLiquidityToTrack: number;
  dropLiquidityBelow: number;
  dropAfterLowLiqMinutes: number;
  maxPairAgeHours: number;
  maxTracked: number;
}

export const DEFAULT_TRACKING: TrackingRules = {
  minLiquidityToTrack: 10_000,
  dropLiquidityBelow: 5_000,
  dropAfterLowLiqMinutes: 15,
  maxPairAgeHours: 72,
  maxTracked: 120,
};

export function isTrackable(s: Snapshot, now: number, r: TrackingRules = DEFAULT_TRACKING): boolean {
  if ((s.liquidityUsd ?? 0) < r.minLiquidityToTrack) return false;
  if (s.priceUsd == null) return false;
  if (s.pairCreatedAt) {
    const ageH = (now - Date.parse(s.pairCreatedAt)) / 3_600_000;
    if (ageH > r.maxPairAgeHours) return false;
  }
  return true;
}

/** Rank candidates for tracking: prioritize immediate activity, then sustained volume and usable liquidity. */
export function rankForTracking(snaps: Snapshot[]): Snapshot[] {
  return [...snaps].sort((a, b) =>
    (b.volumeM5 ?? 0) - (a.volumeM5 ?? 0) ||
    (b.volumeH1 ?? 0) - (a.volumeH1 ?? 0) ||
    (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0)
  );
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
