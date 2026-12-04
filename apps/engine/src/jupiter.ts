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

  async quote(inputMint: string, outputMint: string, amountAtomic: string): Promise<Quote> {
    const url = `${BASE}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountAtomic}`;
    const body = (await this.source.getJson(url, 1)) as Record<string, unknown>;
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

  /** USD (USDC) → token: returns token atomic amount. */
  async buyQuote(mint: string, usd: number) {
    return this.quote(USDC_MINT, mint, String(Math.round(usd * 1e6)));
  }

  /** token atomic amount → USD value it would sell for now. */
  async sellValueUsd(mint: string, tokenAtomic: string): Promise<{ usd: number; quote: Quote }> {
    const q = await this.quote(mint, USDC_MINT, tokenAtomic);
    return { usd: Number(q.outAmount) / 1e6, quote: q };
  }

  /** Buy then sell the same amount: real round-trip cost at this size, no decimals needed. */
  async roundTrip(mint: string, usd: number): Promise<{ cost: number; tokenAtomic: string; buy: Quote; sellUsd: number }> {
    const buy = await this.buyQuote(mint, usd);
    const { usd: sellUsd } = await this.sellValueUsd(mint, buy.outAmount);
    return { cost: 1 - sellUsd / usd, tokenAtomic: buy.outAmount, buy, sellUsd };
  }
}

/** Atomic amount × fraction, as an integer string (BigInt safe). */
export function fractionOf(atomic: string, fraction: number): string {
  const scaled = BigInt(Math.round(fraction * 1_000_000));
  return ((BigInt(atomic) * scaled) / 1_000_000n).toString();
}
