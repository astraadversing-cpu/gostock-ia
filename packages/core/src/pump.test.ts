import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyPumpSetup,
  evaluatePumpExit,
  hitChance,
  planPumpEntry,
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

test("required move: US$ 3 on US$ 40 with 3% round trip ≈ 10.75%", () => {
  assert.ok(Math.abs(requiredMove(3, 40, 0.03) - 0.1075) < 1e-9);
});

test("plan: target proportional to the balance, capped at R$ 15", () => {
  const rich = planPumpEntry({ study: STUDY, group: "B", equityUsd: 300, freeUsd: 300, maxTargetUsd: 2.73, roundTrip: 0.03 });
  assert.ok(rich.plan, rich.reason ?? "");
  assert.equal(rich.plan!.targetUsd, 2.73); // full R$ 15 with a big balance
  assert.ok(rich.plan!.chance.lower >= 0.55 && rich.plan!.evUsd > 0);
  const tiny = planPumpEntry({ study: STUDY, group: "B", equityUsd: 7.88, freeUsd: 7.88, maxTargetUsd: 2.64, roundTrip: 0.03 });
  assert.ok(tiny.plan, tiny.reason ?? "");
  assert.equal(tiny.plan!.sizeUsd, 7.88); // small room: one trade with the free balance
  assert.ok(tiny.plan!.targetUsd < 1 && tiny.plan!.targetUsd >= 0.39, String(tiny.plan!.targetUsd));
  assert.ok(tiny.plan!.chance.lower >= 0.55);
  const broke = planPumpEntry({ study: STUDY, group: "B", equityUsd: 4, freeUsd: 4, maxTargetUsd: 2.64, roundTrip: 0.03 });
  assert.match(broke.reason!, /^saldo livre abaixo/);
  const small = planPumpEntry({ study: { ...STUDY, groups: [{ ...STUDY.groups[1]!, mints: 5 }] }, group: "B", equityUsd: 500, freeUsd: 500, maxTargetUsd: 3, roundTrip: 0.03 });
  assert.match(small.reason!, /^estudo ainda pequeno/);
});

test("R$ 15 target in dollars follows the quote", () => {
  assert.equal(pumpProfitTargetUsd(5), 3);
  assert.equal(pumpProfitTargetUsd(5.5), 2.73);
  assert.equal(pumpProfitTargetUsd(null), 3);
});

test("exits: US$ target net of fees first, stop −20%, 90 minutes", () => {
  const p = { costBasisUsd: 40, realizedUsd: -0.03, openedAt: new Date(NOW - 10 * 60_000).toISOString() };
  assert.match(evaluatePumpExit(p, 43.1, NOW, 3).reason ?? "", /^meta de lucro: \+US\$ 3\.02/);
  assert.equal(evaluatePumpExit(p, 43.05, NOW, 3).action, "hold");
  assert.match(evaluatePumpExit(p, 31.9, NOW, 3).reason ?? "", /^stop/);
  assert.match(evaluatePumpExit({ ...p, openedAt: new Date(NOW - 91 * 60_000).toISOString() }, 41, NOW, 3).reason ?? "", /^tempo máximo de 90 min/);
});
