import { test } from "node:test";
import assert from "node:assert/strict";
import { Source } from "./http.ts";

test("priority calls jump ahead of queued normal calls and keep the spacing", async () => {
  const order: string[] = [];
  const times: number[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    order.push(new URL(url).pathname);
    times.push(Date.now());
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const s = new Source("t", 60);
    const calls = [s.getJson("https://x/n1", 1), s.getJson("https://x/n2", 1), s.getJson("https://x/n3", 1)];
    await new Promise((r) => setTimeout(r, 10)); // n1 already sent, n2/n3 queued
    calls.push(s.getJson("https://x/p1", 1, true));
    await Promise.all(calls);
    assert.deepEqual(order, ["/n1", "/p1", "/n2", "/n3"]);
    for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 55, `spacing ${times[i]! - times[i - 1]!} ms`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
