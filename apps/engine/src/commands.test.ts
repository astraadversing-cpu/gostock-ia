import { test } from "node:test";
import assert from "node:assert/strict";
import { decideCommand, type SettingsRow } from "./commands.ts";

const settings: SettingsRow = { user_id: "u", mode: "paper", trading_enabled: true, real_trading_unlocked: false };
const cmd = (type: any, payload = {}) => ({ id: "c", user_id: "u", type, payload });

test("STOP_BOT always disables new entries", () => {
  const r = decideCommand(cmd("STOP_BOT"), settings, {});
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.settingsPatch, { trading_enabled: false });
});

test("START_BOT refused while hunter is not installed", () => {
  const r = decideCommand(cmd("START_BOT"), { ...settings, trading_enabled: false }, { hunter: false });
  assert.equal(r.ok, false);
});

test("SET_MODE autonomous refused without unlock", () => {
  const r = decideCommand(cmd("SET_MODE", { mode: "autonomous" }), settings, { hunter: true, execution: true, wallet: true });
  assert.equal(r.ok, false);
});
