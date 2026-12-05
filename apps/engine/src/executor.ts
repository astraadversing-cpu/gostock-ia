// Real swap execution (Stage 6): Jupiter /order with taker → sign in-process → /execute → confirm finalized on-chain.
// Amounts used for accounting come from the finalized transaction itself, never from the quote.

import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import type { Jupiter } from "./jupiter.ts";
import { deltasFor, type ParsedTx } from "./solana.ts";
import type { WalletService } from "./wallet.ts";

export const SOL_MINT = "So11111111111111111111111111111111111111112";

export interface SwapFill {
  ok: boolean;
  signature: string | null;
  /** Atomic units spent of the input mint (for SOL input: lamports including fees). */
  inputSpent: bigint;
  outputReceived: bigint;
  outputDecimals: number | null;
  /** Total SOL change of the wallet (fees, rent; and the amount when SOL is the input). */
  solDelta: number;
  error: string | null;
  landed: boolean;
}

/** Ceiling for priority fee + tips on routine swaps: 0.0001 SOL (≈ US$ 0.006). */
export const MAX_ROUTINE_PRIORITY_LAMPORTS = 100_000;

/** Exits that must land fast: no priority-fee cap. */
export function isUrgentExit(reason: string): boolean {
  return /emerg|stop|liquidez|crítico|compradores/i.test(reason);
}

export class Executor {
  private readonly jupiter: Jupiter;
  private readonly wallet: WalletService;

  constructor(jupiter: Jupiter, wallet: WalletService) {
    this.jupiter = jupiter;
    this.wallet = wallet;
  }

  /**
   * One swap, at most one submission. `onSubmitted` persists the signature before the network sees it,
   * so a restart can always find out what happened.
   */
  async swap(
    inputMint: string,
    outputMint: string,
    amountAtomic: string,
    onSubmitted: (signature: string | null, meta: Record<string, unknown>) => Promise<void>,
    opts: { urgent?: boolean; priority?: boolean } = {},
  ): Promise<SwapFill> {
    const empty: SwapFill = { ok: false, signature: null, inputSpent: 0n, outputReceived: 0n, outputDecimals: null, solDelta: 0, error: null, landed: false };
    const kp = this.wallet.signer();
    const owner = kp.publicKey.toBase58();
    this.wallet.inFlight++;
    try {
      // Owner rule (dez/2026): fees eat small positions. Routine swaps cap priority fee + tips;
      // urgent exits (stops, emergencies) keep Jupiter's automatic fee so they land fast.
      // Copy trades and urgent exits jump the Jupiter queue (free plan: 1 request/second shared by the whole bot).
      const jump = Boolean(opts.urgent || opts.priority);
      const order = await this.jupiter.order(inputMint, outputMint, amountAtomic, owner, opts.urgent ? undefined : MAX_ROUTINE_PRIORITY_LAMPORTS, jump);
      const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, "base64"));
      tx.sign([kp]);
      const feePayerIsUs = tx.message.staticAccountKeys[0]?.toBase58() === owner;
      let signature = feePayerIsUs ? bs58.encode(tx.signatures[0]!) : null;
      await onSubmitted(signature, { requestId: order.requestId, quotedOut: order.outAmount, router: order.router, feeBps: order.feeBps, feeLamports: order.feeLamports, urgent: Boolean(opts.urgent) });

      let exec: Awaited<ReturnType<Jupiter["execute"]>> | null = null;
      try {
        exec = await this.jupiter.execute(Buffer.from(tx.serialize()).toString("base64"), order.requestId, jump);
      } catch (e) {
        empty.error = `execute: ${(e as Error).message}`;
      }
      signature = exec?.signature ?? signature;
      if (!signature) return { ...empty, error: exec?.error ?? empty.error ?? `Jupiter: código ${exec?.code ?? "?"}` };
      if (!feePayerIsUs) await onSubmitted(signature, { requestId: order.requestId });

      const landed = await this.wallet.rpc.waitFinalized(signature, 120_000);
      if (!landed?.meta) {
        return { ...empty, signature, error: exec?.error ?? "transação não finalizou dentro do prazo" };
      }
      return fillFrom(landed, owner, inputMint, outputMint, signature, exec?.error ?? null);
    } catch (e) {
      return { ...empty, error: (e as Error).message.slice(0, 240) };
    } finally {
      this.wallet.inFlight--;
    }
  }
}

export function fillFrom(tx: ParsedTx, owner: string, inputMint: string, outputMint: string, signature: string, execError: string | null): SwapFill {
  const d = deltasFor(tx, owner);
  const failed = Boolean(tx.meta?.err);
  const inTok = d.tokens.get(inputMint);
  const outTok = d.tokens.get(outputMint);
  const inputSpent = inputMint === SOL_MINT ? BigInt(Math.round(-d.sol * 1e9)) : inTok ? -inTok.atomic : 0n;
  const outputReceived = outputMint === SOL_MINT ? 0n : outTok ? outTok.atomic : 0n;
  return {
    ok: !failed && outputReceived > 0n,
    signature,
    inputSpent: inputSpent < 0n ? 0n : inputSpent,
    outputReceived: outputReceived < 0n ? 0n : outputReceived,
    outputDecimals: outTok?.decimals ?? null,
    solDelta: d.sol,
    error: failed ? `falhou na rede: ${JSON.stringify(tx.meta?.err).slice(0, 120)}` : outputReceived > 0n ? null : execError ?? "nenhum token recebido",
    landed: true,
  };
}
