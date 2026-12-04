import { test } from "node:test";
import assert from "node:assert/strict";
import { decryptSecret, encryptSecret, fingerprint } from "./vault.ts";

const master = "a".repeat(64);

test("round trip encrypts and decrypts", () => {
  const secret = new Uint8Array(64).map((_, i) => i);
  const enc = encryptSecret(secret, master);
  assert.notEqual(enc.ciphertext, Buffer.from(secret).toString("base64"));
  assert.deepEqual(decryptSecret(enc, master), secret);
});

test("wrong master key fails loudly", () => {
  const enc = encryptSecret(new Uint8Array(64).fill(7), master);
  assert.throws(() => decryptSecret(enc, "b".repeat(64)));
});

test("tampered ciphertext fails", () => {
  const enc = encryptSecret(new Uint8Array(64).fill(7), master);
  const bad = Buffer.from(enc.ciphertext, "base64");
  bad[0] = bad[0]! ^ 1;
  assert.throws(() => decryptSecret({ ...enc, ciphertext: bad.toString("base64") }, master));
});

test("fingerprint is stable and non-revealing", () => {
  assert.equal(fingerprint(master), fingerprint(master));
  assert.equal(fingerprint(master).length, 16);
  assert.ok(!fingerprint(master).includes("aaaa"));
});
