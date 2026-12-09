import { test } from "node:test";
import assert from "node:assert/strict";
import { backoffDelay, timedDbFetch } from "./resilience.ts";

test("backoff: sem falha mantém o ritmo, falha seguida espaça com teto", () => {
  assert.equal(backoffDelay(5_000, 0), 5_000);
  assert.equal(backoffDelay(5_000, 1), 10_000);
  assert.equal(backoffDelay(5_000, 3), 40_000);
  assert.equal(backoffDelay(5_000, 30), 120_000);
  assert.equal(backoffDelay(60_000, 1), 120_000);
});

test("timedDbFetch: aborta chamada pendurada no teto", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
  try {
    await assert.rejects(timedDbFetch(20, 20)("https://example.invalid/rest/v1/tokens"));
  } finally {
    globalThis.fetch = original;
  }
});
