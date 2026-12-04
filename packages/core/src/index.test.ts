import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedModes, deriveBotStatus, deriveCoreState, isWorkerOnline, validateNewPassword, type Heartbeat } from "./index.ts";

const now = Date.parse("2026-12-04T12:00:00Z");
const hb = (ageMs: number, info: Heartbeat["info"] = {}): Heartbeat => ({
  worker_id: "engine-1",
  status: "running",
  version: "0.1.0",
  info,
  started_at: null,
  last_seen: new Date(now - ageMs).toISOString(),
});

test("worker offline when heartbeat is missing or stale", () => {
  assert.equal(isWorkerOnline(null, now), false);
  assert.equal(isWorkerOnline(hb(61_000), now), false);
  assert.equal(isWorkerOnline(hb(5_000), now), true);
});

test("status never claims monitoring when hunter is not installed", () => {
  assert.equal(deriveBotStatus(hb(1000, { modules: { hunter: false } }), true, now), "BOT ONLINE");
  assert.equal(deriveBotStatus(hb(1000, { modules: { hunter: true } }), true, now), "MONITORING MARKET");
});

test("stopped and offline take priority", () => {
  assert.equal(deriveBotStatus(hb(1000, { open_positions: 2 }), false, now), "STOPPED");
  assert.equal(deriveBotStatus(hb(120_000, { open_positions: 2 }), true, now), "OFFLINE");
  assert.equal(deriveCoreState("OFFLINE"), "STOPPED");
});

test("real modes require unlock and installed modules", () => {
  assert.deepEqual(allowedModes({ realTradingUnlocked: true, modules: {} }), []);
  assert.deepEqual(allowedModes({ realTradingUnlocked: false, modules: { hunter: true, execution: true, wallet: true } }), ["paper"]);
  assert.deepEqual(allowedModes({ realTradingUnlocked: true, modules: { hunter: true, execution: true, wallet: true } }), ["paper", "assisted", "autonomous"]);
});

test("password policy", () => {
  assert.ok(validateNewPassword("curta"));
  assert.ok(validateNewPassword("semnumeroSIMBOLO"));
  assert.equal(validateNewPassword("Gostock#2026Seguro"), null);
});
