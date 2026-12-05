import { test } from "node:test";
import assert from "node:assert/strict";
import { fillFrom } from "./executor.ts";
import { deltasFor, isSigner, USDC_MINT, type ParsedTx } from "./solana.ts";

const ME = "Me11111111111111111111111111111111111111111";
const OTHER = "Ot11111111111111111111111111111111111111111";
const MEME = "Meme111111111111111111111111111111111111111";

function tx(opts: { signerMe: boolean; err?: unknown; preSol: number; postSol: number; pre: [string, string][]; post: [string, string][] }): ParsedTx {
  const bal = (list: [string, string][]) =>
    list.map(([mint, amount], i) => ({ accountIndex: i + 2, mint, owner: ME, uiTokenAmount: { amount, decimals: mint === USDC_MINT ? 6 : 9 } }));
  return {
    slot: 1,
    blockTime: 1_700_000_000,
    meta: { err: opts.err ?? null, fee: 5000, preBalances: [opts.preSol, 0], postBalances: [opts.postSol, 0], preTokenBalances: bal(opts.pre), postTokenBalances: bal(opts.post) },
    transaction: { message: { accountKeys: [{ pubkey: ME, signer: opts.signerMe }, { pubkey: OTHER, signer: !opts.signerMe }] } },
  };
}

test("buy fill uses on-chain deltas, not the quote", () => {
  const t = tx({ signerMe: true, preSol: 50_000_000, postSol: 47_900_000, pre: [[USDC_MINT, "10000000"]], post: [[USDC_MINT, "5000000"], [MEME, "123456789"]] });
  const f = fillFrom(t, ME, USDC_MINT, MEME, "sig", null);
  assert.equal(f.ok, true);
  assert.equal(f.inputSpent, 5_000_000n);
  assert.equal(f.outputReceived, 123_456_789n);
  assert.ok(Math.abs(f.solDelta - -0.0021) < 1e-9);
});

test("failed transaction is not ok but still reports the fee", () => {
  const t = tx({ signerMe: true, err: { InstructionError: [2, "Custom"] }, preSol: 50_000_000, postSol: 49_995_000, pre: [[USDC_MINT, "10000000"]], post: [[USDC_MINT, "10000000"]] });
  const f = fillFrom(t, ME, USDC_MINT, MEME, "sig", null);
  assert.equal(f.ok, false);
  assert.equal(f.inputSpent, 0n);
  assert.ok(f.solDelta < 0);
});

test("incoming transfer is a deposit only when we did not sign", () => {
  const t = tx({ signerMe: false, preSol: 0, postSol: 0, pre: [], post: [[USDC_MINT, "25000000"]] });
  assert.equal(isSigner(t, ME), false);
  assert.equal(deltasFor(t, ME).tokens.get(USDC_MINT)?.atomic, 25_000_000n);
  const own = tx({ signerMe: true, preSol: 0, postSol: 0, pre: [], post: [[USDC_MINT, "25000000"]] });
  assert.equal(isSigner(own, ME), true);
});

import { isNotMemecoin } from "./titan.ts";

test("copy trading skips staked SOL and stablecoins", () => {
  assert.equal(isNotMemecoin("Bybit2vBJGhPF52GBdNaQfUJ6ZpThSgHBobjWZpLPb4B", "bbSOL", 62, 57), true);
  assert.equal(isNotMemecoin("X", "hSOL", 64, 57), true);
  assert.equal(isNotMemecoin("Y", "USDe", 1.0, 57), true);
  assert.equal(isNotMemecoin("Z", "SOLCAT", 0.0004, 57), false);
});
