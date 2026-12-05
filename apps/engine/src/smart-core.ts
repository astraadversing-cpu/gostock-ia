// Pure smart-money logic: read a wallet's trade from a parsed transaction, profile a trade history,
// and classify the wallet. No I/O here, so it is unit-tested.

import { USDC_MINT, deltasFor, type ParsedTx } from "./solana.ts";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
const QUOTES = new Set([WSOL_MINT, USDC_MINT]);
/** Other dollar stablecoins: count as the quote leg (≈ US$ 1), never as the traded token. */
const STABLES = new Set([
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", // USDG
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", // USDS
]);
/** Liquid-staking SOL: count as the quote leg (≈ 1 SOL), never as the traded token. */
const STAKED_SOL = new Set([
  "Bybit2vBJGhPF52GBdNaQfUJ6ZpThSgHBobjWZpLPb4B", // bbSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // JitoSOL
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", // bSOL
  "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", // JupSOL
  "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm", // INF
]);

export interface Trade {
  mint: string;
  side: "buy" | "sell";
  /** Quote moved, in SOL (USDC converted with solUsd). Positive number. */
  sol: number;
  tokenAtomic: bigint;
  at: number; // ms
}

/** The wallet's swap in this transaction, or null (transfers, failed txs, multi-token noise). */
export function tradeFromTx(tx: ParsedTx, wallet: string, solUsd: number | null): Trade | null {
  if (!tx.meta || tx.meta.err) return null;
  const d = deltasFor(tx, wallet);
  let quote = d.sol; // native SOL
  const w = d.tokens.get(WSOL_MINT);
  if (w) quote += Number(w.atomic) / 1e9;
  const u = d.tokens.get(USDC_MINT);
  if (u && solUsd && solUsd > 0) quote += Number(u.atomic) / 1e6 / solUsd;
  for (const [mint, v] of d.tokens) {
    const ui = Number(v.atomic) / 10 ** v.decimals;
    if (STABLES.has(mint) && solUsd && solUsd > 0) quote += ui / solUsd;
    else if (STAKED_SOL.has(mint)) quote += ui;
  }

  let best: { mint: string; atomic: bigint } | null = null;
  for (const [mint, v] of d.tokens) {
    if (QUOTES.has(mint) || STABLES.has(mint) || STAKED_SOL.has(mint) || v.atomic === 0n) continue;
    const abs = v.atomic < 0n ? -v.atomic : v.atomic;
    if (!best || abs > (best.atomic < 0n ? -best.atomic : best.atomic)) best = { mint, atomic: v.atomic };
  }
  if (!best) return null;
  const at = (tx.blockTime ?? Math.floor(Date.now() / 1000)) * 1000;
  // Fees alone move a few thousand lamports: require a real quote leg.
  if (best.atomic > 0n && quote < -0.001) return { mint: best.mint, side: "buy", sol: -quote, tokenAtomic: best.atomic, at };
  if (best.atomic < 0n && quote > 0.001) return { mint: best.mint, side: "sell", sol: quote, tokenAtomic: -best.atomic, at };
  return null;
}

export interface WalletProfile {
  trades: number;
  closedTrades: number;
  wins: number;
  winRate: number | null;
  realizedSol: number;
  medianHoldMin: number | null;
  txPerDay: number;
}

/** Realized results per token: closed = sold at least 80% of what was bought. */
export function profileTrades(trades: Trade[]): WalletProfile {
  const byMint = new Map<string, Trade[]>();
  for (const t of [...trades].sort((a, b) => a.at - b.at)) {
    const arr = byMint.get(t.mint) ?? [];
    arr.push(t);
    byMint.set(t.mint, arr);
  }
  let closed = 0;
  let wins = 0;
  let realized = 0;
  const holds: number[] = [];
  for (const list of byMint.values()) {
    const buys = list.filter((t) => t.side === "buy");
    const sells = list.filter((t) => t.side === "sell");
    if (!buys.length || !sells.length) continue;
    const bought = buys.reduce((a, t) => a + t.tokenAtomic, 0n);
    const sold = sells.reduce((a, t) => a + t.tokenAtomic, 0n);
    if (bought === 0n || sold * 10n < bought * 8n) continue;
    const pnl = sells.reduce((a, t) => a + t.sol, 0) - buys.reduce((a, t) => a + t.sol, 0);
    closed++;
    if (pnl > 0) wins++;
    realized += pnl;
    holds.push((sells[sells.length - 1]!.at - buys[0]!.at) / 60_000);
  }
  holds.sort((a, b) => a - b);
  const span = trades.length > 1 ? (Math.max(...trades.map((t) => t.at)) - Math.min(...trades.map((t) => t.at))) / 86_400_000 : 0;
  return {
    trades: trades.length,
    closedTrades: closed,
    wins,
    winRate: closed ? wins / closed : null,
    realizedSol: realized,
    medianHoldMin: holds.length ? holds[Math.floor(holds.length / 2)]! : null,
    txPerDay: span > 0 ? trades.length / Math.max(span, 1 / 24) : trades.length,
  };
}

export function classifyWallet(p: WalletProfile): { status: "candidate" | "watch" | "rejected"; reason: string } {
  if (p.txPerDay > 150) return { status: "rejected", reason: "robô de alta frequência" };
  if (p.medianHoldMin != null && p.medianHoldMin < 1) return { status: "rejected", reason: "sniper: segura menos de 1 minuto" };
  if (p.closedTrades < 5) return { status: "candidate", reason: "histórico recente insuficiente (menos de 5 operações fechadas)" };
  if ((p.winRate ?? 0) >= 0.55 && p.realizedSol > 0) return { status: "watch", reason: "lucro consistente nas operações recentes" };
  return { status: "rejected", reason: "resultado fraco nas operações recentes" };
}

// ---------------- Copy trading: leaderboard selection ----------------

export interface Leader {
  wallet: string;
  name: string | null;
  realized90: number;
  realized30: number;
  winRate: number | null;
  trades90: number;
  tradingDays90: number;
  tradesPerDay: number;
}

const BAD_TYPES = new Set(["bot", "developer", "pool", "hacker", "spam_dusting", "exchange"]);
const BAD_TAGS = /bot|arbitrage|developer|pool|hacker|spam|exchange/i;
/** Above this many trades per active day the wallet is a machine we cannot keep up with. */
export const MAX_COPY_TRADES_PER_DAY = 150;
/** Below this the wallet is a whale moving size now and then (stables, staked SOL), not a memecoin trader. */
export const MIN_COPY_TRADES_PER_DAY = 5;

/** Stablecoins, staked SOL and majors: big wallets move these around; not memecoin trades. */
export function isNonMemeSymbol(symbol: string | null | undefined): boolean {
  if (!symbol) return false;
  const s = symbol.trim();
  return /^(.*USD.*|USDC|USDT|USDe|USDG|PYUSD|EURC|.*SOL|INF|w?BTC|cbBTC|tBTC|w?ETH|JUP|JTO|PYTH|RAY|BONK)$/i.test(s);
}

/**
 * Wallets whose observed swaps (last days) are mostly stables/staked SOL/majors are not copied.
 * `events` = symbols of the wallet's recorded buys and sells.
 */
export function mostlyNonMeme(events: (string | null)[], minEvents = 3, maxShare = 0.6): boolean {
  const known = events.filter((e): e is string => Boolean(e));
  if (known.length < minEvents) return false;
  return known.filter(isNonMemeSymbol).length / known.length >= maxShare;
}

function num(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/** Reads one Solana Tracker PnL v2 leaderboard entry (shape checked defensively). */
export function leaderFromEntry(e: unknown): (Omit<Leader, "realized30"> & { flagged: boolean }) | null {
  const t = rec(e);
  const wallet = typeof t.wallet === "string" ? t.wallet : null;
  if (!wallet) return null;
  const period = rec(t.period);
  const counts = rec(t.counts);
  const identity = rec(t.identity);
  const realized = num(period.realized) ?? num(rec(rec(t.ending).pnl).realized);
  if (realized == null) return null;
  const trades = num(counts.trades) ?? (num(counts.buys) ?? 0) + (num(counts.sells) ?? 0);
  const days = num(period.tradingDays) ?? 0;
  const tags = Array.isArray(identity.tags) ? identity.tags.map(String) : [];
  const flagged = BAD_TYPES.has(String(identity.type ?? "")) || tags.some((x) => BAD_TAGS.test(x)) || Boolean(identity.bot);
  const wr = num(t.winRate) ?? num(rec(period.days).winRate);
  return {
    wallet,
    name: typeof identity.name === "string" ? identity.name : null,
    realized90: realized,
    winRate: wr == null ? null : wr > 1 ? wr / 100 : wr,
    trades90: trades,
    tradingDays90: days,
    tradesPerDay: days > 0 ? trades / days : trades,
    flagged,
  };
}

/**
 * Owner rule (dez/2026): copy profitable traders over 90 days that are also profitable now ("em alta": positive in
 * the last 30 days) AND actually trade memecoins: bots, devs, pools, arbitrage, machines above
 * MAX_COPY_TRADES_PER_DAY, whales below MIN_COPY_TRADES_PER_DAY and wallets seen moving mostly stables/staked SOL
 * (`exclude`) are skipped. Ranked by the last 30 days, so the ones in form now come first.
 */
export function selectLeaders(top90: unknown[], top30: unknown[], max = 10, exclude: Set<string> = new Set()): Leader[] {
  const recent = new Map<string, number>();
  for (const e of top30) {
    const l = leaderFromEntry(e);
    if (l) recent.set(l.wallet, l.realized90);
  }
  const out: Leader[] = [];
  for (const e of top90) {
    const l = leaderFromEntry(e);
    if (!l || l.flagged || l.realized90 <= 0) continue;
    if (l.tradesPerDay > MAX_COPY_TRADES_PER_DAY || l.tradesPerDay < MIN_COPY_TRADES_PER_DAY) continue;
    if (exclude.has(l.wallet)) continue;
    const r30 = recent.get(l.wallet);
    if (r30 == null || r30 <= 0) continue;
    const { flagged: _f, ...leader } = l;
    out.push({ ...leader, realized30: r30 });
  }
  return out.sort((a, b) => b.realized30 - a.realized30 || b.realized90 - a.realized90).slice(0, max);
}

/** Share of the wallet's balance of `mint` that this transaction sold (0..1), from pre/post token balances. */
export function soldFraction(tx: ParsedTx, wallet: string, mint: string): number | null {
  const sum = (list: { mint: string; owner?: string; uiTokenAmount: { amount: string } }[] | undefined) =>
    (list ?? []).filter((b) => b.owner === wallet && b.mint === mint).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
  const pre = sum(tx.meta?.preTokenBalances);
  const post = sum(tx.meta?.postTokenBalances);
  if (pre <= 0n || post >= pre) return null;
  return Number(pre - post) / Number(pre);
}
