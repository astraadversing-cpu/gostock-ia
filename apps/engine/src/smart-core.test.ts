import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyWallet, isNonMemeSymbol, mostlyNonMeme, profileTrades, selectLeaders, soldFraction, tradeFromTx, WSOL_MINT, type Trade } from "./smart-core.ts";
import type { ParsedTx } from "./solana.ts";

const W = "Wa11et1111111111111111111111111111111111111";
const MEME = "Meme111111111111111111111111111111111111111";

function tx(preSol: number, postSol: number, pre: [string, string][], post: [string, string][], err: unknown = null): ParsedTx {
  const bal = (l: [string, string][]) => l.map(([mint, amount], i) => ({ accountIndex: i + 1, mint, owner: W, uiTokenAmount: { amount, decimals: 6 } }));
  return {
    slot: 1,
    blockTime: 1_700_000_000,
    meta: { err, fee: 5000, preBalances: [preSol], postBalances: [postSol], preTokenBalances: bal(pre), postTokenBalances: bal(post) },
    transaction: { message: { accountKeys: [{ pubkey: W, signer: true }] } },
  };
}

test("reads a SOL buy and a sell", () => {
  const buy = tradeFromTx(tx(2e9, 1.5e9, [], [[MEME, "1000"]]), W, 60)!;
  assert.equal(buy.side, "buy");
  assert.ok(Math.abs(buy.sol - 0.5) < 1e-9);
  const sell = tradeFromTx(tx(1e9, 1.8e9, [[MEME, "1000"]], []), W, 60)!;
  assert.equal(sell.side, "sell");
  assert.ok(Math.abs(sell.sol - 0.8) < 1e-9);
});

test("wrapped SOL counts as SOL; fee-only and failed txs are ignored", () => {
  const viaWsol = tradeFromTx(tx(1e9, 1e9 - 5000, [[WSOL_MINT, "500000000"]], [[MEME, "10"]]), W, 60)!;
  assert.equal(viaWsol.side, "buy");
  assert.equal(tradeFromTx(tx(1e9, 1e9 - 5000, [], []), W, 60), null);
  assert.equal(tradeFromTx(tx(2e9, 1.5e9, [], [[MEME, "1000"]], { err: 1 }), W, 60), null);
});

const t = (mint: string, side: "buy" | "sell", sol: number, atMin: number, amount = 100n): Trade => ({ mint, side, sol, tokenAtomic: amount, at: atMin * 60_000 });

test("profile and classification", () => {
  const trades: Trade[] = [];
  for (let i = 0; i < 6; i++) {
    trades.push(t(`M${i}`, "buy", 1, i * 300), t(`M${i}`, "sell", i < 4 ? 1.5 : 0.8, i * 300 + 30));
  }
  const p = profileTrades(trades);
  assert.equal(p.closedTrades, 6);
  assert.equal(p.wins, 4);
  assert.ok(p.realizedSol > 0);
  assert.equal(classifyWallet(p).status, "watch");
  const sniper = profileTrades([t("A", "buy", 1, 0), t("A", "sell", 2, 0.2)]);
  assert.equal(classifyWallet(sniper).status, "rejected");
  assert.equal(classifyWallet({ ...p, closedTrades: 3 }).status, "candidate");
});

test("copy trading: leaderboard selection keeps profitable humans that are also up in the last 30 days", () => {
  const e = (wallet: string, realized: number, extra: Record<string, unknown> = {}) => ({
    wallet,
    period: { realized, tradingDays: 60 },
    counts: { trades: 600 },
    winRate: 55,
    identity: {},
    ...extra,
  });
  const top90 = [
    e("A", 500_000),
    e("B", 400_000, { identity: { type: "bot" } }),
    e("C", 300_000, { counts: { trades: 60_000 } }), // 1000 trades/day
    e("D", 200_000),
    e("E", 100_000),
    e("F", -5),
  ];
  const top30 = [e("A", 20_000), e("D", -1_000), e("E", 5_000), e("C", 10_000)];
  const out = selectLeaders(top90, top30, 10);
  assert.deepEqual(out.map((l) => l.wallet), ["A", "E"]);
  assert.equal(out[0]!.winRate, 0.55);
  assert.equal(out[0]!.realized30, 20_000);
});

test("copy trading: share of the balance a sell transaction sold", () => {
  const sell = tx(1, 1.5, [[MEME, "1000"]], [[MEME, "250"]]);
  assert.equal(soldFraction(sell, W, MEME), 0.75);
  const buy = tx(1.5, 1, [[MEME, "250"]], [[MEME, "1000"]]);
  assert.equal(soldFraction(buy, W, MEME), null);
});

test("stablecoin and staked-SOL swaps are not trades; memecoins bought with USDG are", () => {
  const USDG = "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH";
  // USDG → SOL: a treasury move, not a memecoin trade
  assert.equal(tradeFromTx(tx(1, 12, [[USDG, "1000000000"]], [[USDG, "0"]]), W, 100), null);
  // USDG → MEME: a buy worth 500 USDG = 5 SOL at US$ 100
  const t = tradeFromTx(tx(1, 1, [[USDG, "500000000"], [MEME, "0"]], [[USDG, "0"], [MEME, "777"]]), W, 100);
  assert.equal(t?.side, "buy");
  assert.equal(t?.mint, MEME);
  assert.ok(Math.abs((t?.sol ?? 0) - 5) < 1e-9);
});

test("copy trading: whales moving stables/staked SOL are not copied; ranking by the last 30 days", () => {
  const e = (wallet: string, realized: number, trades: number) => ({ wallet, period: { realized, tradingDays: 60 }, counts: { trades }, identity: {} });
  const top90 = [e("WHALE", 4_000_000, 120), e("STABLES", 900_000, 900), e("M1", 300_000, 900), e("M2", 200_000, 1200)];
  const top30 = [e("WHALE", 900_000, 40), e("STABLES", 90_000, 300), e("M1", 10_000, 300), e("M2", 40_000, 400)];
  const out = selectLeaders(top90, top30, 10, new Set(["STABLES"]));
  assert.deepEqual(out.map((l) => l.wallet), ["M2", "M1"]); // WHALE trades 2/day; STABLES excluded; M2 better in 30d
  assert.ok(isNonMemeSymbol("USDG") && isNonMemeSymbol("bbSOL") && isNonMemeSymbol("USDe") && !isNonMemeSymbol("PENGU") && !isNonMemeSymbol("Blep"));
  assert.equal(mostlyNonMeme(["USDG", "USDG", "bbSOL", "PENGU"]), true);
  assert.equal(mostlyNonMeme(["GEOD", "GEOD", null, "USDe"]), false);
  assert.equal(mostlyNonMeme(["USDG", null]), false); // too few to judge
});
