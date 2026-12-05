import { test } from "node:test";
import assert from "node:assert/strict";
import { planEarn, ratePct, shortfallFor } from "./earn-core.ts";

test("keeps half ready and puts the rest to work", () => {
  assert.deepEqual(planEarn(22.48, 0, 0.5), { action: "deposit", amount: 11.24 });
  // Already balanced (inside the band): nothing moves.
  assert.deepEqual(planEarn(11.3, 11.2, 0.5), { action: null, amount: 0 });
  // Robot spent free USDC: pull some back.
  assert.deepEqual(planEarn(4, 11.24, 0.5), { action: "withdraw", amount: 3.62 });
  // Too little to bother (fees).
  assert.deepEqual(planEarn(1.5, 0, 0.5), { action: null, amount: 0 });
});

test("shortfall to free a given amount, capped by what is earning", () => {
  assert.equal(shortfallFor(5, 10, 10), 0);
  assert.equal(shortfallFor(11.45, 6, 12), 5.5);
  assert.equal(shortfallFor(50, 6, 12), 12);
});

test("Jupiter rates have 1e4 decimals", () => {
  assert.equal(ratePct("432"), 4.32);
  assert.equal(ratePct("x"), null);
});
