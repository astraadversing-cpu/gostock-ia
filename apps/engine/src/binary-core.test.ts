import { test } from "node:test";
import assert from "node:assert/strict";
import { latestBalance, walletList } from "./binary.ts";
import { dayStats, ema, entryBlock, features, payoutPct, rsi, saoPauloDayStart, type BinarySettings, type Candle } from "./binary-core.ts";

const S: BinarySettings = {
  enabled: true,
  account_type: "real",
  symbol: "R_100",
  stake: 1,
  duration: 5,
  duration_unit: "m",
  max_trades_day: 10,
  daily_loss_limit: 5,
  max_consecutive_losses: 3,
  min_confidence: 65,
  min_payout_pct: 80,
};
const DAY = { trades: 0, wins: 0, losses: 0, profit: 0, lossStreak: 0 };

test("ema and rsi on simple series", () => {
  assert.equal(ema([1, 2, 3], 3), 2);
  assert.equal(ema([1, 2], 3), null);
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  assert.equal(rsi(up), 100);
  const flat = Array.from({ length: 30 }, () => 100);
  assert.equal(rsi(flat), 50);
});

test("features summarize candles without inventing values", () => {
  const candles: Candle[] = Array.from({ length: 40 }, (_, i) => ({ epoch: i * 60, open: 100 + i, high: 101.5 + i, low: 99.5 + i, close: 101 + i }));
  const f = features(candles);
  assert.equal(f.candles, 40);
  assert.equal(f.last, 140);
  assert.ok((f.ema9 ?? 0) > (f.ema21 ?? 0));
  assert.equal(f.up_candles_last_8, 8);
  assert.equal(features([]).last, null);
});

test("entry gates: off, open contract, balance, daily limits, loss streak", () => {
  assert.equal(entryBlock(S, DAY, 0, 10), null);
  assert.match(entryBlock({ ...S, enabled: false }, DAY, 0, 10)!, /desligado/);
  assert.match(entryBlock(S, DAY, 1, 10)!, /aberto/);
  assert.match(entryBlock(S, DAY, 0, 0.5)!, /saldo/);
  assert.match(entryBlock(S, { ...DAY, trades: 10 }, 0, 10)!, /limite de 10/);
  assert.match(entryBlock(S, { ...DAY, profit: -5 }, 0, 10)!, /perda do dia/);
  assert.match(entryBlock(S, { ...DAY, lossStreak: 3 }, 0, 10)!, /seguidas/);
});

test("payout percent and day stats", () => {
  assert.equal(Math.round(payoutPct(1, 1.85)), 85);
  const d = dayStats([
    { status: "won", profit: 0.85 },
    { status: "lost", profit: -1 },
    { status: "lost", profit: -1 },
    { status: "failed", profit: null },
    { status: "open", profit: null },
  ]);
  assert.deepEqual(d, { trades: 4, wins: 1, losses: 2, profit: -1.15, lossStreak: 2 });
});

test("São Paulo day starts at 03:00 UTC", () => {
  assert.equal(saoPauloDayStart(new Date("2026-12-05T15:00:00Z")), "2026-12-05T03:00:00.000Z");
  assert.equal(saoPauloDayStart(new Date("2026-12-05T02:00:00Z")), "2026-12-04T03:00:00.000Z");
});

test("Deriv wallet list in its possible shapes", () => {
  const doc = [{ wallet_id: "w1", type: "main", balances: { USD: { balance: "3.50" } } }];
  assert.equal(walletList(doc)[0].balances!.USD.balance, "3.50");
  assert.equal(walletList({ wallets: doc })[0].wallet_id, "w1");
  assert.equal(walletList({ w9: { type: "main", balances: { USDC: { balance: "12" } } } })[0].wallet_id, "w9");
  assert.equal(walletList({ wallet_id: "w2", currency: "USD", balance: 1 })[0].balances!.USD.balance, "1");
  assert.equal(walletList([{ id: "w3", balances: [{ currency: "USDC", balance: "7" }] }])[0].balances!.USDC.balance, "7");
  let seen: string[] = [];
  assert.deepEqual(walletList({ foo: 1 }, (k) => (seen = k)), []);
  assert.deepEqual(seen, ["foo"]);
});

test("legacy balance = balance_after of the newest statement entry", () => {
  const tx = [
    { transaction_id: 1, transaction_time: 100, balance_after: "5.00" },
    { transaction_id: 3, transaction_time: 300, balance_after: "0.96" },
    { transaction_id: 2, transaction_time: 200, balance_after: "2.10" },
  ];
  assert.equal(latestBalance(tx), 0.96);
  assert.equal(latestBalance({ statement: { transactions: tx } }), 0.96);
  assert.equal(latestBalance({ transactions: [] }), null);
});
