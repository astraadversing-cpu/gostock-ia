import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluatePumpExit, isPumpMint, pumpProfitTargetUsd, pumpFeatures, pumpScore, pumpSize, pumpVetoes, PUMP_RULES } from "./pump.ts";
import type { Snapshot } from "./market.ts";

const NOW = Date.parse("2026-12-05T20:00:00Z");

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    mint: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgpump",
    symbol: "MONK",
    name: "Monkey",
    pairAddress: null,
    dexId: "pumpfun",
    pairCreatedAt: new Date(NOW - 25 * 60_000).toISOString(),
    priceUsd: 0.00005,
    liquidityUsd: null,
    volumeM5: 9_000,
    volumeH1: 40_000,
    volumeH24: null,
    buysM5: 180,
    sellsM5: 90,
    buysH1: null,
    sellsH1: null,
    changeM5: 22,
    changeH1: 140,
    changeH6: null,
    changeH24: null,
    fdvUsd: 48_000,
    marketCapUsd: 48_000,
    source: "dexscreener",
    ...over,
  };
}

test("isPumpMint recognises the pump.fun suffix", () => {
  assert.equal(isPumpMint("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgpump"), true);
  assert.equal(isPumpMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), false);
});

test("a healthy bonding-curve push passes the filters and scores above the cut", () => {
  const f = pumpFeatures(snap(), null, NOW);
  assert.equal(f.graduated, false);
  assert.ok(Math.abs((f.ageMin ?? 0) - 25) < 0.01);
  assert.deepEqual(pumpVetoes(f), []);
  assert.ok(pumpScore(f).score >= PUMP_RULES.minScore, `score ${pumpScore(f).score}`);
});

test("vetoes: too young, vertical candle, sellers, thin graduated pool", () => {
  assert.ok(pumpVetoes(pumpFeatures(snap(), NOW - 60_000, NOW)).some((r) => r.includes("menos de")));
  assert.ok(pumpVetoes(pumpFeatures(snap({ changeM5: 300 }), null, NOW)).some((r) => r.includes("vertical")));
  assert.ok(pumpVetoes(pumpFeatures(snap({ buysM5: 60, sellsM5: 120 }), null, NOW)).includes("vendedores dominando"));
  assert.ok(pumpVetoes(pumpFeatures(snap({ dexId: "pumpswap", liquidityUsd: 3_000 }), null, NOW)).includes("liquidez baixa no pool"));
  assert.ok(pumpVetoes(pumpFeatures(snap({ marketCapUsd: 5_000, fdvUsd: 5_000 }), null, NOW)).some((r) => r.startsWith("valor de mercado abaixo")));
});

test("score prefers a steady push over a 100% spike", () => {
  const steady = pumpScore(pumpFeatures(snap({ changeM5: 25 }), null, NOW)).score;
  const spike = pumpScore(pumpFeatures(snap({ changeM5: 110 }), null, NOW)).score;
  assert.ok(steady > spike);
});

test("size: 20% of equity, capped by free cash and US$ 50, zero below US$ 2", () => {
  assert.equal(pumpSize(100, 100), 20);
  assert.equal(pumpSize(5, 100), 5);
  assert.equal(pumpSize(1000, 1000), 50);
  assert.equal(pumpSize(1.5, 100), 0);
  assert.equal(pumpSize(100, 8), 0);
});

test("exits: stop, profit target (sell all), trailing, time stop, max hold, sellers", () => {
  const opened = new Date(NOW - 5 * 60_000).toISOString();
  const base = { costBasisUsd: 10, realizedUsd: 0, peakValueUsd: 10, openedAt: opened, sellsDominantCount: 0 };
  assert.equal(evaluatePumpExit(base, 10.5, NOW).action, "hold");
  assert.match(evaluatePumpExit(base, 7.7, NOW).reason ?? "", /^stop/);
  assert.match(evaluatePumpExit(base, 16.2, NOW, 100).reason ?? "", /^meta de lucro/);
  assert.match(evaluatePumpExit({ ...base, peakValueUsd: 14 }, 11, NOW).reason ?? "", /^stop móvel/);
  assert.equal(evaluatePumpExit({ ...base, peakValueUsd: 14 }, 12, NOW, 100).action, "hold");
  const old = new Date(NOW - 21 * 60_000).toISOString();
  assert.match(evaluatePumpExit({ ...base, openedAt: old, peakValueUsd: 11 }, 10.4, NOW).reason ?? "", /^tempo: 20 min/);
  assert.equal(evaluatePumpExit({ ...base, openedAt: old, peakValueUsd: 12 }, 11.8, NOW).action, "hold");
  const veryOld = new Date(NOW - 121 * 60_000).toISOString();
  assert.match(evaluatePumpExit({ ...base, openedAt: veryOld, peakValueUsd: 13 }, 12.5, NOW).reason ?? "", /^tempo máximo/);
  assert.match(evaluatePumpExit({ ...base, sellsDominantCount: 3 }, 9.5, NOW).reason ?? "", /^compradores sumiram/);
  assert.equal(evaluatePumpExit({ ...base, sellsDominantCount: 3 }, 10.5, NOW).action, "hold");
});

test("R$ 15 net profit target: sells everything once the gain after fees reaches it", () => {
  assert.equal(pumpProfitTargetUsd(5), 3);
  assert.equal(pumpProfitTargetUsd(5.5), 2.73);
  assert.equal(pumpProfitTargetUsd(null), 3);
  const p = { costBasisUsd: 20, realizedUsd: -0.03, peakValueUsd: 20, openedAt: new Date(NOW - 3 * 60_000).toISOString(), sellsDominantCount: 0 };
  // +US$ 3.10 on the quote, minus the buy fee and the estimated sell fee = +US$ 3.02 → sell.
  assert.match(evaluatePumpExit(p, 23.1, NOW, 3).reason ?? "", /^meta de lucro: \+US\$ 3\.02/);
  // +US$ 3.05 on the quote is only +US$ 2.97 after fees → keeps holding.
  assert.equal(evaluatePumpExit(p, 23.05, NOW, 3).action, "hold");
});
