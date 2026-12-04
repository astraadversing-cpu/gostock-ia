// Minimal Solana JSON-RPC client with rate limiting and health accounting.
// Default is the public mainnet endpoint; set SOLANA_RPC_URL (e.g. Helius) for higher limits.

import { Source } from "./http.ts";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface ParsedTx {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBal[];
    postTokenBalances?: TokenBal[];
  } | null;
  transaction: { message: { accountKeys: ({ pubkey: string; signer: boolean } | string)[] } };
}

interface TokenBal {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}

export class SolanaRpc {
  readonly source: Source;
  readonly url: string;
  private id = 0;

  constructor(url = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com") {
    this.url = url;
    this.source = new Source("solana_rpc", url.includes("mainnet-beta") ? 300 : 160, 30_000);
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const body = (await this.source.postJson(this.url, { jsonrpc: "2.0", id: ++this.id, method, params }, 2)) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result as T;
  }

  async solBalance(address: string): Promise<number> {
    const r = await this.call<{ value: number }>("getBalance", [address, { commitment: "finalized" }]);
    return r.value / 1e9;
  }

  /** Total USDC (UI units) held by the wallet across its token accounts. */
  async usdcBalance(owner: string): Promise<number> {
    const r = await this.call<{ value: { account: { data: { parsed: { info: { tokenAmount: { uiAmountString: string } } } } } }[] }>(
      "getTokenAccountsByOwner",
      [owner, { mint: USDC_MINT }, { encoding: "jsonParsed", commitment: "finalized" }],
    );
    return r.value.reduce((a, v) => a + Number(v.account.data.parsed.info.tokenAmount.uiAmountString), 0);
  }

  /** Newest first. `until` stops at (excludes) a known signature; `before` pages further back. */
  signatures(address: string, until?: string | null, before?: string | null) {
    return this.call<{ signature: string; err: unknown; slot: number }[]>("getSignaturesForAddress", [
      address,
      { limit: 100, commitment: "finalized", ...(until ? { until } : {}), ...(before ? { before } : {}) },
    ]);
  }

  /** All finalized signatures newer than `until`, oldest first (pages back as needed, max 1000). */
  async signaturesSince(address: string, until: string | null) {
    const all: { signature: string; err: unknown; slot: number }[] = [];
    let before: string | null = null;
    for (let page = 0; page < 10; page++) {
      const batch = await this.signatures(address, until, before);
      all.push(...batch);
      if (batch.length < 100) break;
      before = batch[batch.length - 1]!.signature;
    }
    return all.reverse();
  }

  async tokenAccounts(owner: string, mint: string) {
    const r = await this.call<{ value: { pubkey: string; account: { owner: string; data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
      "getTokenAccountsByOwner",
      [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }],
    );
    return r.value.map((v) => ({ address: v.pubkey, program: v.account.owner, amount: v.account.data.parsed.info.tokenAmount.amount }));
  }

  transaction(signature: string, commitment: "finalized" | "confirmed" = "finalized") {
    return this.call<ParsedTx | null>("getTransaction", [signature, { encoding: "jsonParsed", commitment, maxSupportedTransactionVersion: 1 }]);
  }

  /** Raw page of signatures with block times (newest first), up to 1000 per call. */
  signaturePage(address: string, opts: { before?: string | null; limit?: number; commitment?: "finalized" | "confirmed" } = {}) {
    return this.call<{ signature: string; err: unknown; slot: number; blockTime: number | null }[]>("getSignaturesForAddress", [
      address,
      { limit: opts.limit ?? 1000, commitment: opts.commitment ?? "finalized", ...(opts.before ? { before: opts.before } : {}) },
    ]);
  }

  /** WebSocket endpoint of the same provider (Helius: https → wss). Null for the public RPC. */
  get wsUrl(): string | null {
    if (this.url.includes("mainnet-beta")) return null;
    return this.url.replace(/^https:/, "wss:");
  }

  get isDedicated() {
    return !this.url.includes("mainnet-beta");
  }

  latestBlockhash() {
    return this.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "finalized" }]);
  }

  sendRaw(base64: string) {
    return this.call<string>("sendTransaction", [base64, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 }]);
  }

  async status(signature: string): Promise<{ confirmationStatus: string | null; err: unknown } | null> {
    const r = await this.call<{ value: ({ confirmationStatus: string | null; err: unknown } | null)[] }>("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
    return r.value[0] ?? null;
  }

  /** Polls until finalized (or failed) and returns the parsed transaction. */
  async waitFinalized(signature: string, timeoutMs = 90_000): Promise<ParsedTx | null> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const s = await this.status(signature).catch(() => null);
      if (s?.err) return this.transaction(signature).catch(() => null);
      if (s?.confirmationStatus === "finalized") {
        for (let i = 0; i < 5; i++) {
          const tx = await this.transaction(signature).catch(() => null);
          if (tx) return tx;
          await sleep(2_000);
        }
      }
      await sleep(3_000);
    }
    return null;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Balance changes for `owner` in a parsed transaction: SOL in SOL units, tokens in atomic strings. */
export function deltasFor(tx: ParsedTx, owner: string): { sol: number; tokens: Map<string, { atomic: bigint; decimals: number }>; feePayer: string } {
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const idx = keys.indexOf(owner);
  const meta = tx.meta!;
  const sol = idx >= 0 ? (meta.postBalances[idx]! - meta.preBalances[idx]!) / 1e9 : 0;
  const tokens = new Map<string, { atomic: bigint; decimals: number }>();
  const add = (list: TokenBal[] | undefined, sign: 1n | -1n) => {
    for (const b of list ?? []) {
      if (b.owner !== owner) continue;
      const cur = tokens.get(b.mint) ?? { atomic: 0n, decimals: b.uiTokenAmount.decimals };
      cur.atomic += sign * BigInt(b.uiTokenAmount.amount);
      tokens.set(b.mint, cur);
    }
  };
  add(meta.postTokenBalances, 1n);
  add(meta.preTokenBalances, -1n);
  return { sol, tokens, feePayer: keys[0]! };
}

/** True when `address` signed the transaction (our own swaps, withdrawals and conversions). */
export function isSigner(tx: ParsedTx, address: string): boolean {
  return tx.transaction.message.accountKeys.some((k) => typeof k !== "string" && k.pubkey === address && k.signer);
}
