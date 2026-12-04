// Envelope encryption for the trading wallet secret.
// The 32-byte key is derived from WALLET_MASTER_KEY (Railway env only). The database
// stores ciphertext; the AI, the web app and the logs never see the secret.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const MIN_MASTER_KEY_LENGTH = 32;

function deriveKey(master: string): Buffer {
  return createHash("sha256").update(`gostock-ia/wallet/v1:${master}`).digest();
}

/** Short fingerprint to detect a changed master key without revealing it. */
export function fingerprint(master: string): string {
  return createHash("sha256").update(`fp:${master}`).digest("hex").slice(0, 16);
}

export function encryptSecret(secret: Uint8Array, master: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(master), iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(secret)), cipher.final()]);
  return { ciphertext: ciphertext.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), key_fingerprint: fingerprint(master) };
}

export function decryptSecret(row: { ciphertext: string; iv: string; tag: string }, master: string): Uint8Array {
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(master), Buffer.from(row.iv, "base64"));
  decipher.setAuthTag(Buffer.from(row.tag, "base64"));
  return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]));
}
