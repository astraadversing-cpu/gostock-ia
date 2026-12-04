// Pure smart-money logic: read a wallet's trade from a parsed transaction, profile a trade history,
// and classify the wallet. No I/O here, so it is unit-tested.

import { USDC_MINT, deltasFor, type ParsedTx } from "./solana.ts";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
const QUOTES = new Set([WSOL_MINT, USDC_MINT]);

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

  let best: { mint: string; atomic: bigint } | null = null;
  for (const [mint, v] of d.tokens) {
    if (QUOTES.has(mint) || v.atomic === 0n) continue;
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
