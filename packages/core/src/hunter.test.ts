import { test } from "node:test";
import assert from "node:assert/strict";
import {
  convictionMultiplier,
  effectiveRisk,
  computeFeatures,
  evaluateExit,
  initialStopDistance,
  positionSize,
  postQuoteVetoes,
  preQuoteVetoes,
  inCooldown,
  scoreOpportunity,
  type Features,
  type Limits,
  type OpenPosition,
  type PortfolioState,
  type TokenState,
} from "./hunter.ts";

const now = Date.parse("2026-12-04T16:00:00Z");
const iso = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();

const limits: Limits = {
  maxExposurePct: 50,
  positionSizePct: 10,
  maxPerTradeUsd: 10,
  maxLossPerTradeUsd: 2,
  maxDailyLossUsd: 5,
  maxDrawdownPct: 20,
  maxOpenPositions: 3,
  maxSlippageBps: 300,
  minOperationalCapitalUsd: 20,
};
const port = (over: Partial<PortfolioState> = {}): PortfolioState => ({
  equityUsd: 1000,
  availableUsd: 1000,
  openCostUsd: 0,
  openPositions: 0,
  openMints: new Set(),
  realizedTodayUsd: 0,
  peakEquityUsd: 1000,
  ...over,
});

const strong: Features = {
  m5: 8,
  h1: 60,
  accel: 5,
  volRel: 3,
  buyRatio: 0.72,
  trades5m: 600,
  liquidityUsd: 200_000,
  extension: 0.1,
  sigma1m: 0.02,
  liqToMcap: 0.1,
  snapshotAgeS: 30,
  riskLevel: "ok",
  lpUnlocked: false,
  roundTripCost: 0.01,
};

test("a clean strong setup scores strong", () => {
  const r = scoreOpportunity(strong);
  assert.equal(r.tier, "strong");
  assert.ok(r.score >= 90, `score ${r.score}`);
});

test("missing data never raises the score", () => {
  const r = scoreOpportunity({ ...strong, m5: null, h1: null, accel: null, volRel: null, buyRatio: null, liquidityUsd: null, sigma1m: null });
  assert.equal(r.tier, "rejected");
});

test("manipulation penalties bite", () => {
  const r = scoreOpportunity({ ...strong, h1: 800, trades5m: 10, volRel: 6 });
  assert.ok(r.penalties.length >= 2);
  assert.ok(r.score < scoreOpportunity(strong).score - 15);
});

test("Risk Guardian vetoes dangerous, stale, unverified, extended and over-limit entries", () => {
  assert.deepEqual(preQuoteVetoes("A", strong, port(), limits), []);
  assert.ok(preQuoteVetoes("A", { ...strong, riskLevel: "danger" }, port(), limits).length);
  assert.ok(preQuoteVetoes("A", { ...strong, riskLevel: "unknown" }, port(), limits).length);
  assert.ok(preQuoteVetoes("A", { ...strong, lpUnlocked: true }, port(), limits).some((x) => x.includes("destravada")));
  assert.ok(preQuoteVetoes("A", strong, port({ cooldownMints: new Set(["A"]) }), limits).some((x) => x.includes("quarentena")));
  assert.ok(preQuoteVetoes("A", { ...strong, snapshotAgeS: 400 }, port(), limits).length);
  assert.ok(preQuoteVetoes("A", { ...strong, extension: 0.7 }, port(), limits).length);
  assert.ok(preQuoteVetoes("A", strong, port({ openMints: new Set(["A"]) }), limits).length);
  assert.ok(preQuoteVetoes("A", strong, port({ openPositions: 3 }), limits).length);
  assert.ok(preQuoteVetoes("A", strong, port({ realizedTodayUsd: -5 }), limits).length);
  assert.ok(preQuoteVetoes("A", strong, port({ equityUsd: 790, peakEquityUsd: 1000 }), limits).length);
});

test("no quote means no entry; expensive exits are vetoed", () => {
  assert.equal(postQuoteVetoes(null, limits).length, 1);
  assert.ok(postQuoteVetoes(0.08, limits).length >= 1);
  assert.deepEqual(postQuoteVetoes(0.02, limits), []);
});

test("position size is the tightest constraint", () => {
  assert.equal(positionSize(port(), limits, 200_000, 0.15), 10); // per-trade cap
  assert.equal(positionSize(port(), { ...limits, maxPerTradeUsd: 1000 }, 200_000, 0.15), 13.33); // loss cap 2/0.15
  assert.equal(positionSize(port({ availableUsd: 50 }), { ...limits, maxPerTradeUsd: 1000, maxLossPerTradeUsd: 100 }, 200_000, 0.1), 5); // 10% of 50
  assert.equal(positionSize(port(), { ...limits, maxPerTradeUsd: 1000, maxLossPerTradeUsd: 100 }, 1_000, 0.1), 20); // 2% of pool
});

test("stop distance is volatility based within 6%–15%", () => {
  assert.equal(initialStopDistance(null), 0.15);
  assert.equal(initialStopDistance(0.0001), 0.06);
  assert.equal(initialStopDistance(1), 0.15);
});

const token = (over: Partial<TokenState> = {}): TokenState => ({
  mint: "A",
  priceUsd: 1,
  liquidityUsd: 100_000,
  volumeM5: 10_000,
  volumeH1: 100_000,
  buysM5: 100,
  sellsM5: 50,
  changeM5: 2,
  changeH1: 30,
  marketCapUsd: 1_000_000,
  snapshotAt: iso(0),
  riskLevel: "ok",
  riskCheckedAt: iso(5),
  ...over,
});
const pos = (over: Partial<OpenPosition> = {}): OpenPosition => ({
  costBasisUsd: 10,
  peakValueUsd: 10,
  partials: 0,
  entryLiquidityUsd: 100_000,
  peakVolumeM5: 10_000,
  sellsDominantCount: 0,
  openedAt: iso(5),
  stopDistance: 0.1,
  entryRiskLevel: "ok",
  ...over,
});

/** Targets far away, to test the other exit rules in isolation. */
const FAR = { floorUsd: 100, capUsd: 200 };

test("exit: initial stop, trailing, partials", () => {
  assert.equal(evaluateExit(pos(), 8.9, token(), now, FAR).action, "exit");
  assert.equal(evaluateExit(pos(), 9.5, token(), now, FAR).action, "hold");
  const p = evaluateExit(pos(), 14.2, token(), now, FAR);
  assert.equal(p.action, "partial");
  // after a +55% peak, a fall to +44% hits the trailing stop (peak − 10%)
  assert.equal(evaluateExit(pos({ peakValueUsd: 15.5, partials: 1 }), 14.4, token(), now, FAR).action, "exit");
  // trailing never lets a +20% winner turn into a loss: floor at +2%
  assert.equal(evaluateExit(pos({ peakValueUsd: 12.1, partials: 0 }), 10.1, token(), now, FAR).action, "exit");
});

test("exit: fixed R$ 4 net target sells everything at once", async () => {
  const { brlTargetsUsd } = await import("./hunter.ts");
  const t = brlTargetsUsd(5); // R$ 4 = US$ 0.80
  assert.deepEqual(t, { floorUsd: 0.8, capUsd: 0.8 });
  const d = evaluateExit(pos({ entryCostUsd: 10 }), 10.82, token(), now, t) as { action: string; reason: string };
  assert.equal(d.action, "exit");
  assert.match(d.reason, /^meta de R\$ 4 atingida/);
  assert.equal(evaluateExit(pos({ entryCostUsd: 10, peakValueUsd: 10.79 }), 10.5, token(), now, t).action, "hold");
});

test("two-step variant (floor < cap): half at the floor, rest to the cap with a 10% trailing", async () => {
  const { brlTargetDecision, BRL_TARGET } = await import("./hunter.ts");
  const x = { floorUsd: 0.8, capUsd: 2 };
  const t = { ...BRL_TARGET, floorBrl: 4, capBrl: 10 };
  assert.equal(brlTargetDecision({ netNow: 0.82, valueUsd: 10.82, peakValueUsd: 10.82, basisUsd: 10, partials: 0 }, x, t)?.kind, "partial");
  assert.equal(brlTargetDecision({ netNow: 2.01, valueUsd: 6.6, peakValueUsd: 6.7, basisUsd: 5, partials: 1 }, x, t)?.kind, "exit");
  assert.match((brlTargetDecision({ netNow: 1.1, valueUsd: 5.75, peakValueUsd: 6.4, basisUsd: 5, partials: 1 }, x, t) as { reason: string }).reason, /^stop móvel/);
  assert.equal(brlTargetDecision({ netNow: 1.3, valueUsd: 5.9, peakValueUsd: 6.0, basisUsd: 5, partials: 1 }, x, t), null);
});

test("exit: modo relâmpago for unlocked LP (+10% net or 20 min)", () => {
  const d = evaluateExit(pos({ lpUnlocked: true, entryCostUsd: 10 }), 11.1, token(), now, FAR);
  assert.equal(d.action, "exit");
  assert.match((d as { reason: string }).reason, /relâmpago/);
  assert.equal(evaluateExit(pos({ lpUnlocked: true, entryCostUsd: 10 }), 10.5, token(), now, FAR).action, "hold");
  assert.equal(evaluateExit(pos({ lpUnlocked: true, entryCostUsd: 10, openedAt: iso(21) }), 10.5, token(), now, FAR).action, "exit");
  // locked LP keeps the normal rules
  assert.equal(evaluateExit(pos({ entryCostUsd: 10, openedAt: iso(21) }), 11.1, token(), now, FAR).action, "hold");
});

test("exit: copy trades follow the R$ 4 / R$ 10 rule, leave after 6 h, keep the protective exits", () => {
  const t = { floorUsd: 1, capUsd: 2 };
  assert.equal((evaluateExit(pos({ copied: true, entryCostUsd: 10, peakValueUsd: 11.1 }), 11.1, token(), now, t) as { action: string }).action, "partial");
  assert.match((evaluateExit(pos({ copied: true, entryCostUsd: 10, peakValueUsd: 12.1 }), 12.1, token(), now, t) as { reason: string }).reason, /^cópia: meta de R\$ 4/);
  assert.equal(evaluateExit(pos({ copied: true, entryCostUsd: 10, peakValueUsd: 10.6 }), 10.5, token(), now, t).action, "hold");
  assert.match((evaluateExit(pos({ copied: true, entryCostUsd: 10, openedAt: iso(6 * 60 + 1) }), 10.5, token(), now, t) as { reason: string }).reason, /^cópia: tempo máximo de 6 h/);
  assert.equal(evaluateExit(pos({ copied: true }), 8.9, token(), now, t).action, "exit");
  assert.match((evaluateExit(pos({ copied: true }), 10.5, token({ liquidityUsd: 70_000 }), now, t) as { reason: string }).reason, /liquidez/);
});

test("exit: liquidity pull and new critical risk exit immediately", () => {
  assert.match((evaluateExit(pos(), 10.5, token({ liquidityUsd: 70_000 }), now) as { reason: string }).reason, /liquidez/);
  assert.match((evaluateExit(pos(), 10.5, token({ riskLevel: "danger" }), now) as { reason: string }).reason, /crítico/);
});

test("exit: momentum loss needs both faded volume and two seller-dominated checks", () => {
  assert.equal(evaluateExit(pos({ sellsDominantCount: 2 }), 10.5, token({ volumeM5: 3000 }), now).action, "exit");
  assert.equal(evaluateExit(pos({ sellsDominantCount: 1 }), 10.5, token({ volumeM5: 3000 }), now).action, "hold");
});

test("features from history", () => {
  const hist = Array.from({ length: 40 }, (_, i) => ({ ts: iso(40 - i), priceUsd: 1 + i * 0.01, changeM5: 1, volumeM5: 1000 }));
  const f = computeFeatures(token({ priceUsd: 1.4, changeM5: 6 }), hist, now, 0.02);
  assert.ok(f.accel! > 4.9 && f.accel! < 5.1);
  assert.ok(f.extension! > 0);
  assert.ok(f.sigma1m! > 0);
  assert.equal(f.volRel, 1.2);
  assert.equal(f.roundTripCost, 0.02);
});

test("unlocked LP alone is soft risk; holder concentration stays danger", () => {
  const lp = effectiveRisk("danger", [{ name: "Large Amount of LP Unlocked", level: "danger" }, { name: "Low amount of LP Providers", level: "warn" }]);
  assert.deepEqual(lp, { level: "warn", lpUnlocked: true });
  const scam = effectiveRisk("danger", [{ name: "Large Amount of LP Unlocked", level: "danger" }, { name: "Single holder ownership", level: "danger" }]);
  assert.deepEqual(scam, { level: "danger", lpUnlocked: false });
  assert.deepEqual(effectiveRisk("danger", [{ name: "Something new", level: "danger" }]), { level: "danger", lpUnlocked: false });
  assert.deepEqual(effectiveRisk("ok", []), { level: "ok", lpUnlocked: false });
});

test("conviction sizing: half below 75 or with unlocked LP", () => {
  assert.equal(convictionMultiplier(72, false), 0.5);
  assert.equal(convictionMultiplier(80, true), 0.5);
  assert.equal(convictionMultiplier(80, false), 1);
});

test("quarentena: só prejuízo líquido de 20% ou mais bloqueia por 4 h; lucro mantém 2 h", () => {
  const now = Date.parse("2026-12-04T22:00:00Z");
  // Losses below 20% do not trigger quarantine.
  assert.equal(inCooldown("2026-12-04T21:50:00Z", -0.19, 1, now), false);
  // Exactly 20% and larger losses block for up to 4 hours.
  assert.equal(inCooldown("2026-12-04T21:50:00Z", -20, 100, now), true);
  assert.equal(inCooldown("2026-12-04T17:00:00Z", -25, 100, now), true);
  assert.equal(inCooldown("2026-12-04T17:00:00Z", -25, 100, now), true);
  assert.equal(inCooldown("2026-12-04T17:59:59Z", -25, 100, now), false);
  // Profitable exits keep the existing 2-hour cooldown.
  assert.equal(inCooldown("2026-12-04T21:00:00Z", 0.3, 1, now), true);
  assert.equal(inCooldown("2026-12-04T19:00:00Z", 0.3, 1, now), false);
  // Unknown cost basis cannot be classified as a high loss.
  assert.equal(inCooldown("2026-12-04T21:50:00Z", -1, 0, now), false);
});

test("unlocked LP: blocked on small/young pools, allowed on big pools 24 h+ old", async () => {
  const { unlockedLpAllowed } = await import("./hunter.ts");
  assert.equal(unlockedLpAllowed({ liquidityUsd: 50_000, pairAgeH: 100 }), false);
  assert.equal(unlockedLpAllowed({ liquidityUsd: 250_000, pairAgeH: 6 }), false);
  assert.equal(unlockedLpAllowed({ liquidityUsd: 250_000, pairAgeH: null }), false);
  assert.equal(unlockedLpAllowed({ liquidityUsd: 120_000, pairAgeH: 30 }), true);
});
