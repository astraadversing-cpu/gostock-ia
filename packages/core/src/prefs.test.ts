import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PREFS, cueForAlert, normalizePrefs } from "./prefs.ts";

test("normalizePrefs tolerates garbage and clamps volume", () => {
  assert.deepEqual(normalizePrefs(null), DEFAULT_PREFS);
  assert.deepEqual(normalizePrefs("x"), DEFAULT_PREFS);
  const p = normalizePrefs({ sound: { enabled: true, volume: 7, categories: { risk: false } }, motion: "warp" });
  assert.equal(p.sound.enabled, true);
  assert.equal(p.sound.volume, 1);
  assert.equal(p.sound.categories.risk, false);
  assert.equal(p.sound.categories.trades, true);
  assert.equal(p.motion, "full");
});

test("profit cue escalates only on realized value", () => {
  assert.equal(cueForAlert({ type: "PROFIT_REALIZED", level: "success", data: { realized_usd: 5 } }).cue, "profit_small");
  assert.equal(cueForAlert({ type: "PROFIT_REALIZED", level: "success", data: { realized_usd: 40 } }).cue, "profit_big");
  assert.equal(cueForAlert({ type: "PROFIT_REALIZED", level: "success", data: { unrealized_usd: 400 } }).cue, "profit_small");
});

test("unknown alerts fall back by level", () => {
  assert.equal(cueForAlert({ type: "X", level: "critical" }).category, "risk");
  assert.equal(cueForAlert({ type: "BOT_STOPPED", level: "warning" }).cue, "bot_stop");
});
