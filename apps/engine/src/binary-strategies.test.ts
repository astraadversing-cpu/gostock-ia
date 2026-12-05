import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "./binary-core.ts";
import { armStatus, candidates, levels, regression, STRATEGIES, type ArmStats } from "./binary-strategies.ts";

const mk = (closes: number[]): Candle[] =>
  closes.map((c, i) => {
    const o = i ? closes[i - 1]! : c;
    return { epoch: 1_000 + i * 60, open: o, close: c, high: Math.max(o, c) + 0.2, low: Math.min(o, c) - 0.2 };
  });
const byId = (id: string) => STRATEGIES.find((s) => s.id === id)!;

test("trend strategy fires with the trend and draws the regression line", () => {
  const up = mk(Array.from({ length: 40 }, (_, i) => 100 + i * 0.5));
  const s = byId("tendencia").read(up);
  assert.equal(s.dir, "CALL");
  assert.equal(s.lines[0]!.kind, "trend");
  assert.ok(regression(up)!.slope > 0);
});

test("breakout above resistance and streak fade", () => {
  const flat = Array.from({ length: 30 }, (_, i) => 100 + (i % 2 ? 0.3 : -0.3));
  const br = mk([...flat, 103]);
  assert.equal(byId("rompimento").read(br).dir, "CALL");
  assert.ok(levels(br)!.high < 103);
  const streak = mk([...flat, 100.5, 101, 101.5, 102, 102.5]);
  assert.equal(byId("sequencia").read(streak).dir, "PUT");
});

test("arm status: test, keep, drop", () => {
  const be = 1 / 1.85;
  assert.equal(armStatus(undefined, be), "testando");
  assert.equal(armStatus({ arm: "x", n: 10, wins: 7, profit: 2 } as ArmStats, be), "mantida");
  assert.equal(armStatus({ arm: "x", n: 10, wins: 2, profit: -6 } as ArmStats, be), "descartada");
});

test("candidates include both modes and skip dropped arms", () => {
  const up = mk(Array.from({ length: 40 }, (_, i) => 100 + i * 0.5));
  const stats = new Map<string, ArmStats>([["tendencia:contra", { arm: "tendencia:contra", n: 10, wins: 1, profit: -8 }]]);
  const list = candidates(up, stats, 1 / 1.85, () => 0.5);
  assert.ok(list.some((c) => c.arm === "tendencia:favor" && c.dir === "CALL"));
  assert.ok(!list.some((c) => c.arm === "tendencia:contra"));
});
