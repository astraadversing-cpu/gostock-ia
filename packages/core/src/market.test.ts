import { test } from "node:test";
import assert from "node:assert/strict";
import { bestSnapshots, chunk, geckoAddress, isTrackable, num, riskFromRugcheck, snapshotFromDexPair, tokensFromDexList, tokensFromGeckoPools } from "./market.ts";

const MEME = "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";
const SOL = "So11111111111111111111111111111111111111112";

const pair = (over: Record<string, unknown> = {}) => ({
  chainId: "solana",
  dexId: "raydium",
  pairAddress: "Pair1111111111111111111111111111111111111111",
  baseToken: { address: MEME, name: "Meme", symbol: "MEME" },
  quoteToken: { address: SOL, name: "Wrapped SOL", symbol: "SOL" },
  priceUsd: "0.0001234",
  txns: { m5: { buys: 40, sells: 12 }, h1: { buys: 400, sells: 220 } },
  volume: { m5: 5000, h1: 80000, h24: 900000 },
  priceChange: { m5: 3.2, h1: 25.1, h6: 40, h24: 120 },
  liquidity: { usd: 55000, base: 1, quote: 2 },
  fdv: 1200000,
  marketCap: 1100000,
  pairCreatedAt: 1796390000000,
  ...over,
});

test("num handles strings, NaN and junk", () => {
  assert.equal(num("1.5"), 1.5);
  assert.equal(num(""), null);
  assert.equal(num("abc"), null);
  assert.equal(num(Infinity), null);
  assert.equal(num(null), null);
});

test("dex pair becomes a snapshot with real fields only", () => {
  const s = snapshotFromDexPair(pair())!;
  assert.equal(s.mint, MEME);
  assert.equal(s.priceUsd, 0.0001234);
  assert.equal(s.buysM5, 40);
  assert.equal(s.changeH1, 25.1);
  assert.equal(s.liquidityUsd, 55000);
  assert.equal(s.pairCreatedAt, new Date(1796390000000).toISOString());
});

test("dex pair missing data stays null instead of zero", () => {
  const s = snapshotFromDexPair(pair({ liquidity: undefined, priceChange: undefined, txns: {} }))!;
  assert.equal(s.liquidityUsd, null);
  assert.equal(s.changeM5, null);
  assert.equal(s.buysM5, null);
});

test("non-solana and quote tokens are ignored", () => {
  assert.equal(snapshotFromDexPair(pair({ chainId: "ethereum" })), null);
  assert.equal(snapshotFromDexPair(pair({ baseToken: { address: SOL } })), null);
  assert.equal(snapshotFromDexPair(pair({ baseToken: { address: "not-an-address" } })), null);
});

test("best pair per token is the deepest liquidity", () => {
  const m = bestSnapshots([pair({ liquidity: { usd: 1000 } }), pair({ liquidity: { usd: 90000 }, dexId: "meteora" })]);
  assert.equal(m.get(MEME)!.dexId, "meteora");
});

test("dex lists keep only solana tokens, deduplicated", () => {
  const t = tokensFromDexList(
    [
      { chainId: "solana", tokenAddress: MEME },
      { chainId: "solana", tokenAddress: MEME },
      { chainId: "base", tokenAddress: "0xabc" },
    ],
    "dex_profiles",
  );
  assert.equal(t.length, 1);
});

test("gecko pools map base or quote side to the memecoin", () => {
  assert.equal(geckoAddress(`solana_${MEME}`), MEME);
  const body = {
    data: [
      { attributes: { name: "MEME / SOL", address: "Pool1" }, relationships: { base_token: { data: { id: `solana_${MEME}` } }, quote_token: { data: { id: `solana_${SOL}` } } } },
      { attributes: { name: "SOL / MEME" }, relationships: { base_token: { data: { id: `solana_${SOL}` } }, quote_token: { data: { id: `solana_${MEME}` } } } },
    ],
  };
  const t = tokensFromGeckoPools(body, "gecko_new");
  assert.equal(t.length, 1);
  assert.equal(t[0]!.symbol, "MEME");
});

test("rugcheck danger dominates, errors are unknown", () => {
  const r = riskFromRugcheck({ score: 5000, score_normalised: 60, risks: [{ name: "Mint Authority still enabled", level: "danger" }, { name: "Low Liquidity", level: "warn" }], lpLockedPct: 0 });
  assert.equal(r.level, "danger");
  assert.equal(r.flags.length, 2);
  assert.equal(riskFromRugcheck({ error: "not found" }).level, "unknown");
  assert.equal(riskFromRugcheck({ score: 1, risks: [] }).level, "ok");
});

test("tracking rules", () => {
  const now = 1796390000000 + 3_600_000;
  const s = snapshotFromDexPair(pair())!;
  assert.equal(isTrackable(s, now), true);
  assert.equal(isTrackable({ ...s, liquidityUsd: 3000 }, now), false);
  assert.equal(isTrackable(s, now + 100 * 3_600_000), false);
});

test("chunk", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
