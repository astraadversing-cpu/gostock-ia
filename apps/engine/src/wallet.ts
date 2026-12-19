// Trading wallet custody (Stage 5): key generation, deposit detection, ledger, reconciliation, withdrawals.
// The secret key exists only in this process memory and, encrypted, in wallet_secrets (service role only).

import type { SupabaseClient } from "@supabase/supabase-js";
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createBurnInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import type { WorkerInfo } from "@gostock/core";
import { decryptSecret, encryptSecret, fingerprint, MIN_MASTER_KEY_LENGTH } from "./vault.ts";
import { SolanaRpc, USDC_MINT, deltasFor, isSigner, sleep, type ParsedTx } from "./solana.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
type Entry = { account: string; asset: "USDC" | "SOL"; amount: number };

/**
 * Which book this wallet keeps. The main Hunter wallet and the Sala Pump wallet are separate keys with
 * separate ledgers, deposits and withdrawals, so money of one room never mixes with the other.
 */
export interface WalletBook {
  kind: "trading" | "pump";
  label: string;
  ledgerRpc: string;
  balances: string;
  deposits: string;
  withdrawals: string;
  /** Tag added to alert data and prefix for alert titles (null = main room). */
  room: string | null;
}

export const MAIN_BOOK: WalletBook = { kind: "trading", label: "Carteira de trading", ledgerRpc: "post_ledger", balances: "balances", deposits: "deposits", withdrawals: "withdrawals", room: null };
export const PUMP_BOOK: WalletBook = { kind: "pump", label: "Carteira Sala Pump", ledgerRpc: "post_pump_ledger", balances: "pump_balances", deposits: "pump_deposits", withdrawals: "pump_withdrawals", room: "pump" };

const USDC = new PublicKey(USDC_MINT);
/** Tolerances for on-chain vs ledger reconciliation (rounding and dust). */
const TOL_USDC = 0.01;
const TOL_SOL = 0.0005;

export class WalletService {
  status: NonNullable<WorkerInfo["wallet"]>["status"] = "no_master_key";
  address: string | null = null;
  sol: number | null = null;
  usdc: number | null = null;
  checkedAt: string | null = null;
  reconciled: boolean | null = null;
  reconcileNote: string | null = null;
  solUsd: number | null = null;
  /** Count of swaps/withdrawals in flight; reconciliation pauses while > 0. */
  inFlight = 0;
  /** Rendimento: frees USDC from the interest vault for a withdrawal (null = no vault). */
  ensureLiquid: ((usd: number, why: string) => Promise<boolean>) | null = null;
  private keypair: Keypair | null = null;
  private walletId: string | null = null;
  private userId: string | null = null;
  private mismatchStreak = 0;
  private lastAlertedMismatch = false;

  constructor(
    private readonly db: SupabaseClient,
    readonly rpc: SolanaRpc,
    private readonly log: Log,
    private readonly master = process.env.WALLET_MASTER_KEY ?? "",
    readonly book: WalletBook = MAIN_BOOK,
  ) {}

  get ready() {
    return this.status === "ready" && this.keypair !== null;
  }

  get owner() {
    return this.userId;
  }

  /** Only the executor calls this; the secret never leaves this process. */
  signer(): Keypair {
    if (!this.keypair) throw new Error("carteira indisponível");
    return this.keypair;
  }

  info(): NonNullable<WorkerInfo["wallet"]> {
    return {
      status: this.status,
      address: this.address,
      sol: this.sol,
      usdc: this.usdc,
      checked_at: this.checkedAt,
      reconciled: this.reconciled,
      reconcile_note: this.reconcileNote,
      rpc: this.rpc.url.includes("mainnet-beta") ? "público" : "dedicado",
    };
  }

  async init() {
    const { data: s } = await this.db.from("settings").select("user_id").limit(1).single();
    this.userId = (s?.user_id as string) ?? null;
    if (!this.userId) {
      this.status = "error";
      this.log("error", "carteira: dono não encontrado");
      return;
    }
    const { data: existing } = await this.db
      .from("wallets")
      .select("id,address")
      .eq("kind", this.book.kind)
      .is("revoked_at", null)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (existing) this.address = existing.address as string;

    if (this.master.length < MIN_MASTER_KEY_LENGTH) {
      this.status = "no_master_key";
      this.log("warn", `WALLET_MASTER_KEY ausente ou curta: ${this.book.label} desligada`);
      return;
    }

    if (!existing) {
      const kp = Keypair.generate();
      const { data: w, error } = await this.db
        .from("wallets")
        .insert({ user_id: this.userId, chain: "solana", kind: this.book.kind, address: kp.publicKey.toBase58(), label: this.book.label })
        .select("id")
        .single();
      if (error || !w) throw new Error(`criar carteira: ${error?.message}`);
      const { error: sErr } = await this.db.from("wallet_secrets").insert({ wallet_id: w.id, ...encryptSecret(kp.secretKey, this.master) });
      if (sErr) {
        await this.db.from("wallets").delete().eq("id", w.id);
        throw new Error(`guardar segredo: ${sErr.message}`);
      }
      this.keypair = kp;
      this.walletId = w.id as string;
      this.address = kp.publicKey.toBase58();
      this.status = "ready";
      await this.db.from("audit_log").insert({ user_id: this.userId, actor: "engine", action: `wallet.${this.book.kind}_created`, details: { address: this.address } });
      await this.alert("success", "WALLET_CREATED", `${this.book.label.toUpperCase()} CRIADA`, `Endereço de depósito: ${this.address}. Envie USDC e/ou SOL (rede Solana) para começar.`, { address: this.address });
      this.log("info", "carteira criada", { book: this.book.kind, address: this.address });
      return;
    }

    this.walletId = existing.id as string;
    const { data: secret } = await this.db.from("wallet_secrets").select("ciphertext,iv,tag,key_fingerprint").eq("wallet_id", existing.id).single();
    if (!secret || secret.key_fingerprint !== fingerprint(this.master)) {
      this.status = "key_mismatch";
      this.log("error", "WALLET_MASTER_KEY não corresponde à chave usada para cifrar a carteira");
      return;
    }
    try {
      const kp = Keypair.fromSecretKey(decryptSecret(secret as { ciphertext: string; iv: string; tag: string }, this.master));
      if (kp.publicKey.toBase58() !== existing.address) throw new Error("endereço divergente");
      this.keypair = kp;
      this.status = "ready";
      this.log("info", "carteira carregada", { book: this.book.kind, address: this.address });
    } catch (e) {
      this.status = "key_mismatch";
      this.log("error", "falha ao abrir a carteira", { error: (e as Error).message });
    }
  }

  private async alert(level: string, type: string, title: string, body: string, data: Record<string, unknown>) {
    const t = this.book.room ? `${this.book.room.toUpperCase()} · ${title}` : title;
    await this.db.from("alerts").insert({ user_id: this.userId, level, type, title: t, body, data: this.book.room ? { ...data, room: this.book.room } : data });
  }

  async postLedger(entries: Entry[], refType: string, refId: string, memo: string) {
    const clean = entries.filter((e) => Math.abs(e.amount) > 1e-12).map((e) => ({ ...e, amount: round12(e.amount) }));
    // Re-balance rounding per asset onto the last entry of that asset.
    for (const asset of ["USDC", "SOL"] as const) {
      const rows = clean.filter((e) => e.asset === asset);
      if (!rows.length) continue;
      const sum = rows.reduce((a, e) => a + e.amount, 0);
      rows[rows.length - 1]!.amount = round12(rows[rows.length - 1]!.amount - sum);
      if (Math.abs(rows[rows.length - 1]!.amount) < 1e-12 && rows.length === 1) clean.splice(clean.indexOf(rows[0]!), 1);
    }
    if (!clean.length) return;
    const { error } = await this.db.rpc(this.book.ledgerRpc, { p_user: this.userId, p_entries: clean, p_ref_type: refType, p_ref_id: refId, p_memo: memo });
    if (error) throw new Error(`ledger: ${error.message}`);
  }

  /** Network fee / rent of a transaction we signed: the whole SOL change goes to the fees account. */
  solFeeEntries(solDelta: number): Entry[] {
    return [
      { account: "available", asset: "SOL", amount: solDelta },
      { account: "fees", asset: "SOL", amount: -solDelta },
    ];
  }

  async ledger(): Promise<Record<string, number>> {
    const { data } = await this.db.from(this.book.balances).select("account,asset,amount").eq("user_id", this.userId);
    const out: Record<string, number> = {};
    for (const r of data ?? []) out[`${r.account}:${r.asset}`] = Number(r.amount);
    return out;
  }

  // ------------------------------------------------------------ deposits
  async syncDeposits() {
    if (!this.address || !this.walletId) return;
    const { data: w } = await this.db.from("wallets").select("sync_cursor").eq("id", this.walletId).single();
    const cursor = parseCursor(w?.sync_cursor as string | null);
    const owner = this.address;
    const ata = getAssociatedTokenAddressSync(USDC, new PublicKey(owner)).toBase58();

    for (const [key, addr] of [["o", owner], ["u", ata]] as const) {
      const sigs = await this.rpc.signaturesSince(addr, cursor[key] ?? null);
      for (const sig of sigs) {
        if (!sig.err) await this.inspectForDeposit(sig.signature);
        cursor[key] = sig.signature;
      }
    }
    await this.db.from("wallets").update({ sync_cursor: JSON.stringify(cursor) }).eq("id", this.walletId);
  }

  private async inspectForDeposit(signature: string) {
    const tx = await this.rpc.transaction(signature);
    if (!tx?.meta || tx.meta.err) return;
    // Anything our wallet signed (swaps, withdrawals, conversions) is accounted by the executor.
    if (isSigner(tx, this.address!)) return;
    const d = deltasFor(tx, this.address!);
    const incoming: { asset: "SOL" | "USDC"; amount: number; mint: string | null }[] = [];
    if (d.sol > 0) incoming.push({ asset: "SOL", amount: d.sol, mint: null });
    const u = d.tokens.get(USDC_MINT);
    if (u && u.atomic > 0n) incoming.push({ asset: "USDC", amount: Number(u.atomic) / 1e6, mint: USDC_MINT });
    for (const inc of incoming) {
      const usd = inc.asset === "USDC" ? inc.amount : this.solUsd != null ? inc.amount * this.solUsd : null;
      const { data: dep, error } = await this.db
        .from(this.book.deposits)
        .insert({
          user_id: this.userId,
          signature,
          asset: inc.asset,
          mint: inc.mint,
          amount: inc.amount,
          usd_value: usd,
          status: "credited",
          slot: tx.slot,
          finalized_at: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : new Date().toISOString(),
        })
        .select("id")
        .single();
      if (error) {
        if (error.code !== "23505") this.log("error", "falha ao registrar depósito", { error: error.message });
        continue; // 23505 = already credited
      }
      await this.postLedger(
        [
          { account: "external", asset: inc.asset, amount: -inc.amount },
          { account: "available", asset: inc.asset, amount: inc.amount },
        ],
        "deposit",
        dep.id as string,
        `depósito ${signature.slice(0, 12)}`,
      );
      const amountTxt = inc.asset === "USDC" ? `${inc.amount.toFixed(2)} USDC` : `${inc.amount.toFixed(4)} SOL`;
      await this.alert("success", "DEPOSIT_CONFIRMED", "DEPÓSITO CONFIRMADO", `${amountTxt} creditado após finalização na rede Solana.`, {
        asset: inc.asset,
        amount: inc.amount,
        usd: usd,
        signature,
      });
      await this.db.from("audit_log").insert({ user_id: this.userId, actor: "engine", action: "wallet.deposit_credited", details: { signature, asset: inc.asset, amount: inc.amount } });
      this.log("info", "depósito creditado", { asset: inc.asset, amount: inc.amount });
    }
  }

  // ------------------------------------------------------------ balances + reconciliation
  async refresh() {
    if (!this.address) return;
    const [sol, usdc] = await Promise.all([this.rpc.solBalance(this.address), this.rpc.usdcBalance(this.address)]);
    this.sol = sol;
    this.usdc = usdc;
    this.checkedAt = new Date().toISOString();
    if (!this.walletId || !this.userId) return;

    let ok: boolean | null = this.reconciled;
    let detail: Record<string, unknown> = {};
    if (this.inFlight === 0) {
      const l = await this.ledger();
      const expUsdc = (l["available:USDC"] ?? 0) + (l["reserved:USDC"] ?? 0) + (l["withdrawing:USDC"] ?? 0);
      const expSol = (l["available:SOL"] ?? 0) + (l["reserved:SOL"] ?? 0) + (l["withdrawing:SOL"] ?? 0);
      const dU = usdc - expUsdc;
      const dS = sol - expSol;
      const match = Math.abs(dU) <= TOL_USDC && Math.abs(dS) <= TOL_SOL;
      this.mismatchStreak = match ? 0 : this.mismatchStreak + 1;
      // Two consecutive mismatches: avoids flagging a deposit that finalized between scan and balance read.
      ok = match ? true : this.mismatchStreak >= 2 ? false : this.reconciled;
      detail = { onchain: { usdc, sol }, ledger: { usdc: expUsdc, sol: expSol }, diff: { usdc: dU, sol: dS } };
      this.reconcileNote = match ? null : `diferença USDC ${dU.toFixed(4)}, SOL ${dS.toFixed(6)}`;
      if (ok === false && !this.lastAlertedMismatch) {
        this.lastAlertedMismatch = true;
        await this.alert("critical", "CAPITAL_PROTECTION", "RECONCILIAÇÃO DIVERGENTE", `Saldo on-chain difere do livro-razão (${this.reconcileNote}). Novas entradas reais bloqueadas até conferência.`, detail);
        await this.db.from("audit_log").insert({ user_id: this.userId, actor: "engine", action: "wallet.reconcile_mismatch", details: detail });
      }
      if (ok === true) this.lastAlertedMismatch = false;
    }
    this.reconciled = ok;
    await this.db
      .from("wallets")
      .update({ sol_balance: sol, usdc_balance: usdc, balance_checked_at: this.checkedAt, reconciled_ok: ok, ...(Object.keys(detail).length ? { reconcile_detail: detail } : {}) })
      .eq("id", this.walletId);
  }

  /**
   * Opens this wallet's token account for `mint` when it does not exist yet (e.g. the Jupiter Lend receipt token,
   * which its deposit transaction expects to exist). The rent (~0.002 SOL) is booked as a SOL cost.
   */
  async ensureTokenAccount(mint: string, memo: string): Promise<boolean> {
    if (!this.ready || !this.address) return false;
    if ((await this.rpc.tokenAccounts(this.address, mint)).length) return true;
    const info = await this.rpc.call<{ value: { owner: string } | null }>("getAccountInfo", [mint, { encoding: "base64" }]);
    if (!info?.value) throw new Error(`mint ${mint.slice(0, 6)}… não encontrado`);
    const program = new PublicKey(info.value.owner);
    const owner = this.signer().publicKey;
    const mintKey = new PublicKey(mint);
    const ata = getAssociatedTokenAddressSync(mintKey, owner, false, program);
    this.inFlight++;
    try {
      const { signature, tx } = await this.sendSigned([createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, mintKey, program)], async () => {});
      if (tx?.meta) await this.postLedger(this.solFeeEntries(deltasFor(tx, this.address).sol), "rent", signature, memo);
      return Boolean(tx?.meta && !tx.meta.err);
    } finally {
      this.inFlight--;
    }
  }

  // ------------------------------------------------------------ signing simple transfers
  private async sendSigned(ixs: TransactionInstruction[], onSignature: (sig: string) => Promise<void>): Promise<{ signature: string; tx: ParsedTx | null }> {
    const kp = this.signer();
    const { value } = await this.rpc.latestBlockhash();
    const tx = new Transaction({ feePayer: kp.publicKey, blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight }).add(...ixs);
    tx.sign(kp);
    const signature = bs58.encode(tx.signature!);
    await onSignature(signature);
    const raw = tx.serialize().toString("base64"); const deadline = Date.now() + 100_000; for (;;) { try { await this.rpc.sendRaw(raw); } catch { /* same signed tx: already processed or transient; status decides */ } const st = await this.rpc.status(signature).catch(() => null); if (st?.err || st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") break; if (Date.now() >= deadline) break; await sleep(2_000); }
    return { signature, tx: await this.rpc.waitFinalized(signature, 120_000) };
  }

  /**
   * After a full exit: closes the token account(s) of `mint` to recover their rent (~0.0015–0.002 SOL each).
   * Leftover tokens (dust, or a rugged token nobody buys) are burned first, only when `canBurn` agrees.
   * Returns the SOL recovered and whether every account was handled (false = try again later).
   */
  async reclaimTokenAccounts(mint: string, canBurn: (atomic: bigint) => Promise<boolean>): Promise<{ sol: number; done: boolean }> {
    if (!this.ready || mint === USDC_MINT) return { sol: 0, done: true };
    let accounts: { address: string; program: string; amount: string }[];
    try {
      accounts = await this.rpc.tokenAccounts(this.address!, mint);
    } catch {
      return { sol: 0, done: false };
    }
    let sol = 0;
    let done = true;
    for (const acc of accounts) {
      const owner = this.signer().publicKey;
      const program = new PublicKey(acc.program);
      const ixs: TransactionInstruction[] = [];
      const amount = BigInt(acc.amount);
      if (amount > 0n) {
        if (!(await canBurn(amount).catch(() => false))) {
          done = false;
          continue;
        }
        ixs.push(createBurnInstruction(new PublicKey(acc.address), new PublicKey(mint), owner, amount, [], program));
      }
      ixs.push(createCloseAccountInstruction(new PublicKey(acc.address), owner, owner, [], program));
      this.inFlight++;
      try {
        const { signature, tx } = await this.sendSigned(ixs, async () => {});
        if (tx?.meta && !tx.meta.err) {
          const d = deltasFor(tx, this.address!);
          sol += d.sol;
          await this.postLedger(this.solFeeEntries(d.sol), "rent", signature, amount > 0n ? "sobra de token queimada e conta fechada (aluguel recuperado)" : "conta de token vazia fechada (aluguel recuperado)");
        } else {
          done = false;
          if (tx?.meta) await this.postLedger(this.solFeeEntries(deltasFor(tx, this.address!).sol), "rent", signature, "falha ao fechar conta de token");
        }
      } catch (e) {
        done = false;
        this.log("warn", "não foi possível fechar conta de token", { mint, error: (e as Error).message });
      } finally {
        this.inFlight--;
      }
    }
    return { sol, done };
  }

  // ------------------------------------------------------------ withdrawals
  async processWithdrawals() {
    if (!this.ready) return;
    // Resolve anything left "submitted" by a restart.
    const W = this.book.withdrawals;
    const { data: stuck } = await this.db.from(W).select("*").eq("status", "submitted");
    for (const w of stuck ?? []) {
      if (!w.signature) {
        if (Date.now() - Date.parse(w.requested_at as string) > 300_000) await this.failWithdrawal(w, "interrompido antes do envio", null);
        continue;
      }
      const st = await this.rpc.status(w.signature as string).catch(() => null);
      if (st?.confirmationStatus === "finalized" || st?.err) {
        await this.settleWithdrawal(w, await this.rpc.transaction(w.signature as string));
      } else if (!st && Date.now() - Date.parse(w.requested_at as string) > 300_000) {
        await this.failWithdrawal(w, "transação não chegou à rede (expirada)", null);
      }
    }

    // Requests bigger than the free USDC wait here ("requested") while the needed part leaves the interest vault.
    const { data: waiting } = await this.db.from(W).select("*").eq("status", "requested").eq("asset", "USDC").order("requested_at").limit(3);
    for (const w of waiting ?? []) {
      const amount = Number(w.amount);
      const ok = this.ensureLiquid ? await this.ensureLiquid(amount, "saque").catch(() => false) : false;
      const l = await this.ledger();
      if (ok && (l["available:USDC"] ?? 0) >= amount) {
        const { data: claimed } = await this.db.from(W).update({ status: "reserved" }).eq("id", w.id).eq("status", "requested").select("id");
        if (!claimed?.length) continue;
        await this.postLedger(
          [
            { account: "available", asset: "USDC", amount: -amount },
            { account: "withdrawing", asset: "USDC", amount },
          ],
          "withdrawal",
          String(w.id),
          "saque (resgatado do rendimento)",
        );
      } else if (Date.now() - Date.parse(w.requested_at as string) > 600_000) {
        await this.db.from(W).update({ status: "failed", error: "não foi possível resgatar do rendimento a tempo", completed_at: new Date().toISOString() }).eq("id", w.id).eq("status", "requested");
        await this.alert("warning", "EXECUTION_FAILED", "ENVIO NÃO REALIZADO", `Não deu para liberar ${amount} USDC do rendimento a tempo. Nada saiu da carteira; tente de novo.`, { id: w.id });
      }
    }

    const { data: pending } = await this.db.from(W).select("*").eq("status", "reserved").order("requested_at").limit(5);
    for (const w of pending ?? []) {
      const { data: dest } = await this.db
        .from("wallets")
        .select("address")
        .eq("kind", (w as any).internal_transfer === true ? (this.book.kind === "pump" ? "trading" : "pump") : "withdrawal")
        .eq("address", w.destination)
        .is("revoked_at", null)
        .lte("active_from", new Date().toISOString())
        .maybeSingle();
      if (!dest) {
        await this.failWithdrawal(w, "destino não está mais ativo", null);
        continue;
      }
      const { data: claimed } = await this.db.from(W).update({ status: "submitted" }).eq("id", w.id).eq("status", "reserved").select("id");
      if (!claimed?.length) continue;

      this.inFlight++;
      try {
        const owner = this.signer().publicKey;
        const to = new PublicKey(w.destination as string);
        const amount = Number(w.amount);
        const ixs: TransactionInstruction[] =
          w.asset === "SOL"
            ? [SystemProgram.transfer({ fromPubkey: owner, toPubkey: to, lamports: Math.round(amount * 1e9) })]
            : (() => {
                const src = getAssociatedTokenAddressSync(USDC, owner);
                const dst = getAssociatedTokenAddressSync(USDC, to, true);
                return [
                  createAssociatedTokenAccountIdempotentInstruction(owner, dst, to, USDC),
                  createTransferCheckedInstruction(src, USDC, dst, owner, BigInt(Math.round(amount * 1e6)), 6),
                ];
              })();
        const { tx } = await this.sendSigned(ixs, async (sig) => {
          await this.db.from(W).update({ signature: sig }).eq("id", w.id);
        });
        const { data: fresh } = await this.db.from(W).select("*").eq("id", w.id).single();
        if (tx) await this.settleWithdrawal(fresh!, tx);
        // tx null: left as submitted; resolved on a later cycle (finalized or expired).
      } catch (e) {
        const { data: fresh } = await this.db.from(W).select("*").eq("id", w.id).single();
        if (fresh && !fresh.signature) await this.failWithdrawal(fresh, (e as Error).message.slice(0, 200), null);
        else this.log("warn", "saque enviado com erro de confirmação; será conferido no próximo ciclo", { id: w.id, error: (e as Error).message });
      } finally {
        this.inFlight--;
      }
    }
  }

  private async settleWithdrawal(w: Record<string, unknown>, tx: ParsedTx | null) {
    if (!tx?.meta) return;
    const amount = Number(w.amount);
    const asset = w.asset as "SOL" | "USDC";
    const d = deltasFor(tx, this.address!);
    if (tx.meta.err) {
      await this.postLedger(this.solFeeEntries(d.sol), "withdrawal_fee", String(w.id), "taxa de saque que falhou");
      await this.failWithdrawal(w, "transação falhou na rede", d.sol);
      return;
    }
    // For SOL withdrawals the SOL change includes the amount sent; the rest is fee.
    const feeSol = asset === "SOL" ? -d.sol - amount : -d.sol;
    await this.postLedger(
      [
        { account: "withdrawing", asset, amount: -amount },
        { account: "external", asset, amount },
        { account: "available", asset: "SOL", amount: -feeSol },
        { account: "fees", asset: "SOL", amount: feeSol },
      ],
      "withdrawal",
      String(w.id),
      "saque finalizado",
    );
    await this.db.from(this.book.withdrawals).update({ status: "finalized", fee: feeSol, completed_at: new Date().toISOString() }).eq("id", w.id);
    await this.alert("success", "WITHDRAWAL_SENT", "SAQUE CONCLUÍDO", `${amount} ${asset} enviado para ${String(w.destination).slice(0, 6)}…${String(w.destination).slice(-4)} e finalizado na rede.`, {
      asset,
      amount,
      signature: w.signature,
    });
    await this.db.from("audit_log").insert({ user_id: this.userId, actor: "engine", action: "wallet.withdrawal_finalized", details: { book: this.book.kind, id: w.id, signature: w.signature } });
  }

  private async failWithdrawal(w: Record<string, unknown>, reason: string, _solDelta: number | null) {
    const amount = Number(w.amount);
    const asset = w.asset as "SOL" | "USDC";
    await this.postLedger(
      [
        { account: "withdrawing", asset, amount: -amount },
        { account: "available", asset, amount },
      ],
      "withdrawal_refund",
      String(w.id),
      `saque não concluído: ${reason}`,
    );
    await this.db.from(this.book.withdrawals).update({ status: "failed", error: reason, completed_at: new Date().toISOString() }).eq("id", w.id);
    await this.alert("warning", "EXECUTION_FAILED", "SAQUE NÃO CONCLUÍDO", `${amount} ${asset}: ${reason}. Valor devolvido ao saldo disponível.`, { id: w.id });
    this.log("warn", "saque falhou e foi estornado", { id: w.id, reason });
  }
}

function parseCursor(v: string | null): { o?: string; u?: string } {
  try {
    return v ? (JSON.parse(v) as { o?: string; u?: string }) : {};
  } catch {
    return {};
  }
}

function round12(n: number) {
  return Math.round(n * 1e12) / 1e12;
}

export { sleep };
