// Jupiter Swap API V2 — quotes only (no taker → no transaction). Used for paper fills and exit checks.
// Docs: GET https://api.jup.ag/swap/v2/order without `taker` returns a quote with transaction = null.

import { Source } from "./http.ts";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BASE = "https://api.jup.ag/swap/v2/order";

export interface Quote {
  inAmount: string;
  outAmount: string;
  router: string | null;
  feeBps: number | null;
}

export class Jupiter {
  readonly source: Source;

  constructor(apiKey: string) {
    // Free key: 1 request/second on a 60 s sliding window.
    this.source = new Source("jupiter", 1_100, 8_000, { "x-api-key": apiKey });
  }

  async quote(inputMint: string, outputMint: string, amountAtomic: string, priority = false): Promise<Quote> {
    const url = `${BASE}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountAtomic}`;
    const body = (await this.source.getJson(url, 1, priority)) as Record<string, unknown>;
    const out = body?.outAmount;
    if (typeof out !== "string" || !/^\d+$/.test(out) || out === "0") {
      const code = body?.errorCode ?? body?.error ?? "sem outAmount";
      throw new Error(`cotação indisponível (${String(code)})`);
    }
    return {
      inAmount: typeof body.inAmount === "string" ? body.inAmount : amountAtomic,
      outAmount: out,
      router: typeof body.router === "string" ? body.router : null,
      feeBps: typeof body.feeBps === "number" ? body.feeBps : null,
    };
  }

  /**
   * Order with taker: returns an unsigned transaction to sign plus the requestId for /execute.
   * `maxPriorityLamports` caps priority fee + tips (broadcastFeeType=maxCap); omitted = Jupiter's automatic fee.
   */
  async order(
    inputMint: string,
    outputMint: string,
    amountAtomic: string,
    taker: string,
    maxPriorityLamports?: number,
    priority = false,
  ): Promise<Quote & { transaction: string; requestId: string; feeLamports: { priority: number | null; signature: number | null; rent: number | null } }> {
    let url = `${BASE}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountAtomic}&taker=${taker}`;
    if (maxPriorityLamports != null) url += `&priorityFeeLamports=${Math.round(maxPriorityLamports)}&broadcastFeeType=maxCap`;
    const body = (await this.source.getJson(url, 1, priority)) as Record<string, unknown>;
    if (typeof body?.transaction !== "string" || !body.transaction || typeof body.requestId !== "string") {
      const code = body?.errorMessage ?? body?.error ?? body?.errorCode ?? "sem transação";
      throw new Error(`ordem recusada pela Jupiter (${String(code)})`);
    }
    return {
      inAmount: typeof body.inAmount === "string" ? body.inAmount : amountAtomic,
      outAmount: String(body.outAmount ?? "0"),
      router: typeof body.router === "string" ? body.router : null,
      feeBps: typeof body.feeBps === "number" ? body.feeBps : null,
      transaction: body.transaction,
      requestId: body.requestId,
      feeLamports: {
        priority: num(body.prioritizationFeeLamports),
        signature: num(body.signatureFeeLamports),
        rent: num(body.rentFeeLamports),
      },
    };
  }

  /** Submits the signed transaction. Jupiter lands it and reports the result. */
  async execute(signedTransaction: string, requestId: string, priority = false) {
    const body = (await this.source.postJson(`${BASE.replace(/order$/, "execute")}`, { signedTransaction, requestId }, 1, 60_000, priority)) as Record<string, unknown>;
    return {
      status: body?.status === "Success" ? ("Success" as const) : ("Failed" as const),
      signature: typeof body?.signature === "string" ? body.signature : null,
      code: typeof body?.code === "number" ? body.code : null,
      error: typeof body?.error === "string" ? body.error : null,
      totalInputAmount: typeof body?.totalInputAmount === "string" ? body.totalInputAmount : null,
      totalOutputAmount: typeof body?.totalOutputAmount === "string" ? body.totalOutputAmount : null,
    };
  }

  /** USD (USDC) → token: returns token atomic amount. */
  async buyQuote(mint: string, usd: number, priority = false) {
    return this.quote(USDC_MINT, mint, String(Math.round(usd * 1e6)), priority);
  }

  /** token atomic amount → USD value it would sell for now. */
  async sellValueUsd(mint: string, tokenAtomic: string, priority = false): Promise<{ usd: number; quote: Quote }> {
    const q = await this.quote(mint, USDC_MINT, tokenAtomic, priority);
    return { usd: Number(q.outAmount) / 1e6, quote: q };
  }

  /** Buy then sell the same amount: real round-trip cost at this size, no decimals needed. */
  async roundTrip(mint: string, usd: number, priority = false): Promise<{ cost: number; tokenAtomic: string; buy: Quote; sellUsd: number }> {
    const buy = await this.buyQuote(mint, usd, priority);
    const { usd: sellUsd } = await this.sellValueUsd(mint, buy.outAmount, priority);
    return { cost: 1 - sellUsd / usd, tokenAtomic: buy.outAmount, buy, sellUsd };
  }
}

/** Atomic amount × fraction, as an integer string (BigInt safe). */
export function fractionOf(atomic: string, fraction: number): string {
  const scaled = BigInt(Math.round(fraction * 1_000_000));
  return ((BigInt(atomic) * scaled) / 1_000_000n).toString();
}

function num(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}
