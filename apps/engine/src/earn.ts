// Rendimento do saldo parado (Jupiter Lend Earn, USDC).
// Owner rule (dez/2026): 50% of the free USDC stays ready for the robot; the rest earns interest.
// When the robot, a withdrawal or a send to Deriv needs more than is free, the needed part is pulled back first.
//
// Ledger: "earn" holds what is in the vault (principal + interest marked to market).
// Interest is booked against "interest" (negative = income), so every posting stays balanced.
// Reconciliation is unchanged: the vault is not in the wallet, so "earn" is not part of the on-chain USDC check.

import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EarnInfo } from "@gostock/core";
import type { Source } from "./http.ts";
import { USDC_MINT } from "./jupiter.ts";
import { deltasFor } from "./solana.ts";
import type { WalletService } from "./wallet.ts";
import { planEarn, ratePct, shortfallFor } from "./earn-core.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

const API = "https://api.jup.ag/lend/v1/earn";
export const RESERVE_PCT = 0.5;
/** Never let the wallet's SOL drop below this to pay for vault moves. */
const MIN_SOL = 0.01;

export class Earn {
  info: EarnInfo = { status: "iniciando", apy: null, value: 0, interest_today: 0, interest_total: 0, last_action: null, last_error: null, reserve_pct: RESERVE_PCT * 100 };
  private busy: Promise<unknown> | null = null;
  /** While a vault move is unresolved it counts as "in flight", so reconciliation waits instead of raising a false alarm. */
  private held = false;
  /** Receipt token (jlUSDC) of the USDC vault, read from Jupiter. */
  private receiptMint: string | null = null;

  constructor(
    private readonly db: SupabaseClient,
    private readonly wallet: WalletService,
    /** The Jupiter source (shared rate limit with swaps). */
    private readonly source: Source,
    private readonly log: Log,
  ) {}

  /** Every minute: mark interest, then rebalance toward the 50% reserve. */
  async tick() {
    if (!this.wallet.ready || !this.wallet.address) {
      this.info.status = "carteira indisponível";
      return;
    }
    if (this.busy || this.wallet.inFlight > (this.held ? 1 : 0)) return;
    await this.run(async () => {
      if (await this.resolvePending()) return; // a move is still unresolved: do nothing else until it is
      await this.markInterest();
      if (this.wallet.reconciled !== true) {
        this.info.status = "aguardando reconciliação";
        return;
      }
      const l = await this.wallet.ledger();
      if ((l["available:SOL"] ?? 0) < MIN_SOL) {
        this.info.status = "pouco SOL para taxas";
        return;
      }
      const plan = planEarn(l["available:USDC"] ?? 0, l["earn:USDC"] ?? 0, RESERVE_PCT);
      if (plan.action === "deposit") await this.move("deposit", plan.amount, "rebalanceamento (reserva de 50%)");
      else if (plan.action === "withdraw") await this.move("withdraw", plan.amount, "rebalanceamento (reserva de 50%)");
      this.info.status = "rendendo";
    });
  }

  /**
   * Makes sure `need` USDC is free in the wallet, pulling the difference out of the vault.
   * Used before robot buys, withdrawals and sends to Deriv. Returns whether it is free now.
   */
  async ensureLiquid(need: number, why: string): Promise<boolean> {
    if (!this.wallet.ready) return false;
    // Wait for a rebalance in progress instead of racing it.
    if (this.busy) await this.busy.catch(() => {});
    if (await this.resolvePending().catch(() => true)) return false; // a previous move is still unresolved
    const l = await this.wallet.ledger();
    const pull = shortfallFor(need, l["available:USDC"] ?? 0, l["earn:USDC"] ?? 0);
    if (pull <= 0) return (l["available:USDC"] ?? 0) >= need;
    await this.run(() => this.move("withdraw", pull, why));
    const after = await this.wallet.ledger();
    return (after["available:USDC"] ?? 0) >= need - 0.005;
  }

  private async run(fn: () => Promise<void>) {
    const p = fn().catch((e) => {
      this.info.last_error = (e as Error).message.slice(0, 200);
      this.log("warn", "rendimento: falha", { error: this.info.last_error });
    });
    this.busy = p;
    try {
      await p;
    } finally {
      if (this.busy === p) this.busy = null;
    }
  }

  /** Vault value from Jupiter vs. the ledger: the difference is interest earned since the last mark. */
  private async markInterest() {
    const owner = this.wallet.address!;
    const list = (await this.source.getJson(`${API}/positions?users=${owner}`, 1)) as Record<string, unknown>[];
    const pos = (Array.isArray(list) ? list : []).find((p) => {
      const t = p.token as Record<string, unknown> | undefined;
      return t?.assetAddress === USDC_MINT || (t?.asset as Record<string, unknown> | undefined)?.address === USDC_MINT;
    });
    if (!pos) {
      // No position yet: read the rate from the vault list so the app can show it before the first deposit.
      if (this.info.apy == null) {
        const vaults = (await this.source.getJson(`${API}/tokens`, 1).catch(() => [])) as Record<string, unknown>[];
        const v = (Array.isArray(vaults) ? vaults : []).find((t) => t.assetAddress === USDC_MINT);
        this.info.apy = v ? ratePct(v.totalRate) : null;
      }
      this.info.value = 0;
      return;
    }
    const token = pos.token as Record<string, unknown>;
    const decimals = Number((token.asset as Record<string, unknown> | undefined)?.decimals ?? 6);
    const value = Number(pos.underlyingAssets) / 10 ** decimals;
    this.info.apy = ratePct(token.totalRate);
    if (!Number.isFinite(value)) return;
    this.info.value = value;
    const l = await this.wallet.ledger();
    const booked = l["earn:USDC"] ?? 0;
    const delta = Math.round((value - booked) * 1e6) / 1e6;
    if (delta >= 0.000001 && delta < Math.max(1, booked * 0.01)) {
      const day = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
      await this.wallet.postLedger(
        [
          { account: "earn", asset: "USDC", amount: delta },
          { account: "interest", asset: "USDC", amount: -delta },
        ],
        "earn_interest",
        `juros-${day}`,
        "juros do rendimento (Jupiter Lend)",
      );
    } else if (delta <= -0.01) {
      this.log("warn", "rendimento: valor no cofre abaixo do livro-razão", { value, booked });
    }
    const after = await this.wallet.ledger();
    this.info.interest_total = -(after["interest:USDC"] ?? 0);
    const { data } = await this.db
      .from("ledger_entries")
      .select("amount")
      .eq("account", "interest")
      .eq("asset", "USDC")
      .gte("created_at", new Date(new Date().setUTCHours(3, 0, 0, 0) - (new Date().getUTCHours() < 3 ? 86_400_000 : 0)).toISOString());
    this.info.interest_today = -(data ?? []).reduce((a, r) => a + Number(r.amount), 0);
  }

  /** One deposit or withdrawal: Jupiter builds the transaction, we sign, send and book what really moved on-chain. */
  private async move(kind: "deposit" | "withdraw", amount: number, why: string) {
    const owner = this.wallet.address!;
    const atomic = Math.floor(amount * 1e6);
    if (atomic < 10_000) return; // < 0.01 USDC
    if (kind === "deposit") {
      // The deposit expects the receipt-token account to exist: open it once (one-time ~0.002 SOL rent).
      if (!this.receiptMint) {
        const vaults = (await this.source.getJson(`${API}/tokens`, 1)) as Record<string, unknown>[];
        const v = (Array.isArray(vaults) ? vaults : []).find((t) => t.assetAddress === USDC_MINT);
        this.receiptMint = typeof v?.address === "string" ? v.address : null;
      }
      if (!this.receiptMint) throw new Error("cofre USDC do Jupiter Lend não encontrado");
      if (!(await this.wallet.ensureTokenAccount(this.receiptMint, "conta do recibo do rendimento (jlUSDC) aberta"))) throw new Error("não deu para abrir a conta do recibo jlUSDC");
    }
    const body = (await this.source.postJson(`${API}/${kind}`, { asset: USDC_MINT, signer: owner, amount: String(atomic) }, 1, 20_000, true)) as { transaction?: string; error?: string };
    if (!body?.transaction) throw new Error(`Jupiter Lend (${kind}): ${body?.error ?? "sem transação"}`);
    const tx = VersionedTransaction.deserialize(Buffer.from(body.transaction, "base64"));
    if (tx.message.staticAccountKeys[0]?.toBase58() !== owner) throw new Error("transação do Jupiter Lend com pagador inesperado");
    tx.sign([this.wallet.signer()]);
    const signature = bs58.encode(tx.signatures[0]!);
    // Remember the move before the network sees it: a restart or a timeout can always book it later.
    await this.setPending({ signature, kind, why, at: Date.now() });
    try {
      await this.wallet.rpc.sendRaw(Buffer.from(tx.serialize()).toString("base64"));
      const landed = await this.wallet.rpc.waitFinalized(signature, 120_000);
      if (!landed?.meta) throw new Error(`transação ${signature.slice(0, 8)}… não finalizou no prazo (será conferida)`);
      await this.book(landed, signature, kind, why);
      await this.setPending(null);
    } catch (e) {
      // Not sent at all (preflight error): nothing moved, forget it. Otherwise it stays pending and is resolved later.
      if (/sendTransaction|preflight|simulat/i.test((e as Error).message)) await this.setPending(null);
      throw e;
    }
  }

  private async setPending(p: { signature: string; kind: "deposit" | "withdraw"; why: string; at: number } | null) {
    if (p) await this.db.from("app_config").upsert({ key: "earn_pending", value: JSON.stringify(p), updated_at: new Date().toISOString() });
    else await this.db.from("app_config").delete().eq("key", "earn_pending");
    this.hold(Boolean(p));
  }

  /** True while a previous move is still unresolved. */
  private async resolvePending(): Promise<boolean> {
    const { data } = await this.db.from("app_config").select("value").eq("key", "earn_pending").maybeSingle();
    if (!data?.value) {
      this.hold(false);
      return false;
    }
    this.hold(true); // e.g. found after a restart
    const p = JSON.parse(data.value as string) as { signature: string; kind: "deposit" | "withdraw"; why: string; at: number };
    const tx = await this.wallet.rpc.transaction(p.signature).catch(() => null);
    if (tx?.meta) {
      await this.book(tx, p.signature, p.kind, p.why);
      await this.setPending(null);
      return false;
    }
    if (Date.now() - p.at > 300_000) {
      // Blockhash long expired and the network never saw it: nothing moved.
      this.log("warn", "rendimento: movimentação não chegou à rede; descartada", { signature: p.signature });
      await this.setPending(null);
      return false;
    }
    return true;
  }

  private hold(on: boolean) {
    if (on && !this.held) this.wallet.inFlight++;
    if (!on && this.held) this.wallet.inFlight--;
    this.held = on;
  }

  /** Books what really moved on-chain (once per signature). */
  private async book(landed: NonNullable<Awaited<ReturnType<WalletService["rpc"]["transaction"]>>>, signature: string, kind: "deposit" | "withdraw", why: string) {
    const { count } = await this.db.from("ledger_entries").select("id", { count: "exact", head: true }).eq("ref_id", signature);
    if ((count ?? 0) > 0) return;
    const owner = this.wallet.address!;
    {
      const d = deltasFor(landed, owner);
      const fee = this.wallet.solFeeEntries(d.sol);
      if (landed.meta!.err) {
        await this.wallet.postLedger(fee, "earn_fee", signature, `taxa de ${kind === "deposit" ? "aplicação" : "resgate"} que falhou`);
        this.info.last_error = `${kind === "deposit" ? "aplicação" : "resgate"} falhou na rede`;
        return;
      }
      const usdc = Number(d.tokens.get(USDC_MINT)?.atomic ?? 0n) / 1e6; // negative on deposit, positive on withdraw
      const moved = Math.abs(usdc);
      await this.wallet.postLedger(
        [
          { account: "available", asset: "USDC", amount: usdc },
          { account: "earn", asset: "USDC", amount: -usdc },
          ...fee,
        ],
        kind === "deposit" ? "earn_deposit" : "earn_withdraw",
        signature,
        kind === "deposit" ? `aplicado no rendimento: ${why}` : `resgatado do rendimento: ${why}`,
      );
      this.info.last_action = { at: new Date().toISOString(), kind, amount: moved, why };
      this.info.last_error = null;
      this.log("info", `rendimento: ${kind === "deposit" ? "aplicado" : "resgatado"}`, { amount: moved, why, signature });
    }
  }
}
