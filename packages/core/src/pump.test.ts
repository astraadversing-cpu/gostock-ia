import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyPumpSetup,
  evaluatePumpExit,
  hitChance,
  planPumpEntry,
  pumpProfitCapUsd,
  pumpProfitTargetUsd,
  requiredMove,
  wilsonLower,
  type LiveSetup,
  type PumpStudy,
} from "./pump.ts";

const NOW = Date.parse("2026-12-05T20:00:00Z");

function live(over: Partial<LiveSetup> = {}): LiveSetup {
  return {
    mint: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgpump",
    symbol: "MONK",
    name: "Monkey",
    dex_id: "pumpswap",
    pair_created_at: new Date(NOW - 5 * 3_600_000).toISOString(),
    p: 0.0012,
    l: 80_000,
    bu: 300,
    se: 200,
    vol_m5: 20_000,
    change_m5: 4,
    change_h1: 40,
    mcap: 1_200_000,
    risk_level: "ok",
    risk_flags: [],
    p30: 0.001,
    l30: 64_000,
    hi30: 0.00122,
    ...over,
  };
}

// Real numbers of the first study run (72 h, stop −20%, 90 min).
const STUDY: PumpStudy = {
  at: "2026-12-05T20:58:33Z",
  hours: 72,
  stop: 0.2,
  horizon_min: 90,
  groups: [
    { group: "A", n: 263, mints: 68, r: [0.05, 0.075, 0.1, 0.125, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5], hit: [0.6692, 0.6426, 0.597, 0.5779, 0.5513, 0.4905, 0.4487, 0.3992, 0.3384, 0.2776], stop_first: [0.0875, 0.0989, 0.1141, 0.1179, 0.1293, 0.1521, 0.1635, 0.1749, 0.1901, 0.2053] },
    { group: "B", n: 378, mints: 80, r: [0.05, 0.075, 0.1, 0.125, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5], hit: [0.7593, 0.6931, 0.6534, 0.6138, 0.5714, 0.5344, 0.4683, 0.4339, 0.3492, 0.2804], stop_first: [0.1032, 0.127, 0.1429, 0.1614, 0.1799, 0.1825, 0.1931, 0.1931, 0.2063, 0.209] },
  ],
};

test("growing pool and price near the high → setup B; +30%/+20% → A", () => {
  assert.equal(classifyPumpSetup(live(), NOW).group, "B");
  assert.equal(classifyPumpSetup(live({ l: 90_000, l30: 60_000, p: 0.0013, p30: 0.001, hi30: 0.0013 }), NOW).group, "A");
});

test("no setup: new coin, small pool, fell from the high, sellers, flat", () => {
  assert.ok(classifyPumpSetup(live({ pair_created_at: new Date(NOW - 20 * 60_000).toISOString() }), NOW).reasons.includes("moeda nova demais"));
  assert.ok(classifyPumpSetup(live({ l: 20_000, l30: 15_000 }), NOW).reasons.some((r) => r.startsWith("pool abaixo")));
  assert.ok(classifyPumpSetup(live({ hi30: 0.0015 }), NOW).reasons.includes("caiu da máxima de 30 min"));
  assert.ok(classifyPumpSetup(live({ bu: 100, se: 200 }), NOW).reasons.includes("vendedores dominando"));
  const flat = classifyPumpSetup(live({ l30: 78_000, p30: 0.00118 }), NOW);
  assert.equal(flat.group, null);
  assert.ok(flat.reasons[0]!.startsWith("pool e preço sem crescimento"));
  assert.ok(classifyPumpSetup(live({ p30: null }), NOW).reasons.includes("sem 30 min de histórico"));
});

test("Wilson lower bound is below the rate and tightens with more coins", () => {
  assert.ok(wilsonLower(0.65, 80) < 0.65);
  assert.ok(wilsonLower(0.65, 400) > wilsonLower(0.65, 80));
  assert.equal(wilsonLower(0.5, 0), 0);
});

test("hit chance interpolates the study and refuses moves beyond it", () => {
  const c = hitChance(STUDY, "B", 0.1125)!;
  assert.ok(Math.abs(c.p - (0.6534 + 0.6138) / 2) < 1e-9);
  assert.equal(c.mints, 80);
  assert.equal(hitChance(STUDY, "B", 0.7), null);
  assert.equal(hitChance(STUDY, "Z", 0.1), null);
});

test("required move: US$ 3 on US$ 40 with 3% round trip ≈ 10.65%", () => {
  assert.ok(Math.abs(requiredMove(3, 40, 0.03) - 0.1065) < 1e-9);
});

test("plan: fixed R$ 4 target, about US$ 10 per trade, refused when the chance is too low", () => {
  for (const eq of [10, 30, 300]) {
    const ok = planPumpEntry({ study: STUDY, group: "B", equityUsd: eq, freeUsd: eq, maxTargetUsd: 0.7, roundTrip: 0.03 });
    assert.ok(ok.plan, ok.reason ?? "");
    assert.equal(ok.plan!.targetUsd, 0.7);
    assert.equal(ok.plan!.sizeUsd, 10);
    assert.ok(ok.plan!.chance.lower >= 0.55 && ok.plan!.evUsd > 0);
  }
  const tiny = planPumpEntry({ study: STUDY, group: "B", equityUsd: 7, freeUsd: 7, maxTargetUsd: 0.7, roundTrip: 0.03 });
  assert.equal(tiny.plan, null);
  assert.match(tiny.reason!, /^melhor chance/);
  const broke = planPumpEntry({ study: STUDY, group: "B", equityUsd: 4, freeUsd: 4, maxTargetUsd: 0.7, roundTrip: 0.03 });
  assert.match(broke.reason!, /^saldo livre abaixo/);
  const small = planPumpEntry({ study: { ...STUDY, groups: [{ ...STUDY.groups[1]!, mints: 5 }] }, group: "B", equityUsd: 500, freeUsd: 500, maxTargetUsd: 0.7, roundTrip: 0.03 });
  assert.match(small.reason!, /^estudo ainda pequeno/);
});

test("R$ 4 / R$ 10 in dollars follow the quote", () => {
  assert.equal(pumpProfitTargetUsd(5), 0.8);
  assert.equal(pumpProfitCapUsd(5), 2);
  assert.equal(pumpProfitTargetUsd(null), 0.71);
});

test("exits: half at +R$ 4, rest to +R$ 10 or 10% off its top, stop −20%, 90 minutes", () => {
  const p = { costBasisUsd: 10, peakValueUsd: 10, realizedUsd: -0.01, openedAt: new Date(NOW - 10 * 60_000).toISOString() };
  const half = evaluatePumpExit(p, 10.85, NOW, 0.8, 2);
  assert.equal(half.action, "partial");
  assert.match(half.reason ?? "", /^R\$ 4 atingidos/);
  assert.equal(evaluatePumpExit(p, 10.8, NOW, 0.8, 2).action, "hold");
  const runner = { costBasisUsd: 5, partials: 1, peakValueUsd: 5.9, realizedUsd: 0.41, openedAt: p.openedAt };
  assert.match(evaluatePumpExit(runner, 6.62, NOW, 0.8, 2).reason ?? "", /^meta de R\$ 10/);
  assert.match(evaluatePumpExit({ ...runner, peakValueUsd: 6.2 }, 5.55, NOW, 0.8, 2).reason ?? "", /^stop móvel/);
  assert.equal(evaluatePumpExit(runner, 5.8, NOW, 0.8, 2).action, "hold");
  assert.match(evaluatePumpExit(p, 7.9, NOW, 0.8, 2).reason ?? "", /^stop/);
  assert.match(evaluatePumpExit({ ...p, openedAt: new Date(NOW - 91 * 60_000).toISOString() }, 10.3, NOW, 0.8, 2).reason ?? "", /^tempo máximo de 90 min/);
});

test("PQC case: account rent is not a loss, so the target triggers at the real amount", async () => {
  const { refundableRentUsd } = await import("./hunter.ts");
  const rent = refundableRentUsd(0.087, null);
  assert.ok(Math.abs(rent - 0.077) < 1e-9);
  assert.equal(refundableRentUsd(0.087, "2026-12-05T22:05:00Z"), 0);
  const p = { costBasisUsd: 6.06, peakValueUsd: 6.6, realizedUsd: -0.087 + rent, openedAt: new Date(NOW - 8 * 60_000).toISOString() };
  // peak seen on PQC: 6.7228 → net ≈ +0.64 ≥ 0.53 → first sale happens (before the fix it held at +0.526)
  assert.equal(evaluatePumpExit(p, 6.7228, NOW, 0.53, 1.33).action, "partial");
});
