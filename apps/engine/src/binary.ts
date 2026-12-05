// Opções binárias na Deriv (nova API: token pessoal + App ID → OTP → WebSocket).
// Separate from the Solana side: the money stays in the owner's Deriv account and nothing here touches the ledger.
// The robot only opens contracts while binary_settings.enabled is true; otherwise it just shows the connection and balance.
// One contract at a time, fixed stake, daily trade/loss limits and a loss-streak pause (see binary-core.ts).

import type { SupabaseClient } from "@supabase/supabase-js";
import type { BinaryInfo } from "@gostock/core";
import type { Analyst } from "./ai.ts";
import { dayStats, entryBlock, features, payoutPct, saoPauloDayStart, type BinarySettings, type Candle } from "./binary-core.ts";
import { armId, armStatus, candidates, deskLines, STRATEGIES, type ArmStats, type Line, type Mode } from "./binary-strategies.ts";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
type Msg = Record<string, unknown> & { msg_type?: string; req_id?: number; error?: { code?: string; message?: string } };
type SettingsRow = BinarySettings & { user_id: string };

const API = "https://api.derivws.com";
/** One AI decision every 3 min at most (the binary analyst has its own budget of 20 calls/hour). */
const DECISION_EVERY_MS = 180_000;
/** Pause after a contract settles before looking for the next entry. */
const COOLDOWN_MS = 60_000;

/** Latest balance_after from a legacy statement (any envelope: array, { transactions }, { statement: { transactions } }…). */
export function latestBalance(raw: unknown): number | null {
  const find = (v: unknown, depth = 0): Record<string, unknown>[] | null => {
    if (Array.isArray(v)) return v.length && typeof v[0] === "object" ? (v as Record<string, unknown>[]) : null;
    if (v && typeof v === "object" && depth < 3) for (const x of Object.values(v)) { const r = find(x, depth + 1); if (r) return r; }
    return null;
  };
  const txs = (find(raw) ?? []).filter((t) => t.balance_after != null && Number.isFinite(Number(t.balance_after)));
  if (!txs.length) return null;
  const time = (t: Record<string, unknown>) => Number(t.transaction_time ?? 0);
  txs.sort((a, b) => time(b) - time(a) || Number(b.transaction_id ?? 0) - Number(a.transaction_id ?? 0));
  return Number(txs[0].balance_after);
}

type WalletRow = { wallet_id: string; type: string; balances?: Record<string, { balance?: string }>; total_usd?: number | null };

/**
 * The wallets list as documented is an array; accept the other shapes the API may use too
 * ({ wallets: [...] }, { items: [...] }, or one object per id) and report anything else once.
 */
export function walletList(raw: unknown, onUnknown?: (keys: string[]) => void): WalletRow[] {
  const norm = (w: Record<string, unknown>, id?: string): WalletRow => {
    let balances = w.balances as WalletRow["balances"] | undefined;
    // Also accept a flat { currency, balance } wallet.
    if (!balances && typeof w.currency === "string") balances = { [w.currency]: { balance: String(w.balance ?? 0) } };
    // And balances given as a list of { currency, balance }.
    if (Array.isArray(balances)) {
      balances = Object.fromEntries((balances as { currency?: string; balance?: unknown }[]).filter((b) => b.currency).map((b) => [b.currency!, { balance: String(b.balance ?? 0) }]));
    }
    // Balances may also come as plain strings: { USD: "0.02" }.
    if (balances && !Array.isArray(balances)) {
      balances = Object.fromEntries(
        Object.entries(balances as Record<string, unknown>).map(([c, b]) => [c, typeof b === "object" && b ? (b as { balance?: string }) : { balance: String(b) }]),
      );
    }
    const tb = w.total_balance as { approximate_total_balance?: string } | undefined;
    const total = tb?.approximate_total_balance != null ? Number(tb.approximate_total_balance) : null;
    return { wallet_id: String(w.wallet_id ?? w.id ?? id ?? ""), type: String(w.type ?? w.wallet_type ?? "main"), balances, total_usd: Number.isFinite(total) ? total : null };
  };
  if (Array.isArray(raw)) return raw.map((w) => norm(w as Record<string, unknown>));
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    for (const k of ["wallets", "items", "data", "list"]) if (Array.isArray(o[k])) return (o[k] as Record<string, unknown>[]).map((w) => norm(w));
    if ("wallet_id" in o || "balances" in o) return [norm(o)];
    const vals = Object.entries(o).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v));
    if (vals.length && vals.every(([, v]) => "balances" in (v as object) || "currency" in (v as object))) return vals.map(([id, v]) => norm(v as Record<string, unknown>, id));
    onUnknown?.(Object.keys(o).slice(0, 12));
  }
  return [];
}
type AccountRow = { account_id: string; account_type: string; currency: string; balance: number; status: string };

/** Active Options account of the wanted type; when there are several, the one holding the most money. */
export function pickAccount(accounts: AccountRow[], type: "real" | "demo"): AccountRow | undefined {
  return accounts
    .filter((a) => a.account_type === type && a.status === "active")
    .sort((a, b) => Number(b.balance) - Number(a.balance))[0];
}

export class BinaryTrader {
  info: BinaryInfo = {
    state: "sem_credenciais",
    enabled: false,
    account_id: null,
    account_type: null,
    currency: null,
    balance: null,
    balance_at: null,
    open: 0,
    today: { trades: 0, wins: 0, losses: 0, profit: 0 },
    paused: null,
    last_decision: null,
    last_error: null,
    ai: null,
  };

  private ws: WebSocket | null = null;
  private wsKey: string | null = null; // credentials + account type the socket was opened with
  private reqId = 1;
  private readonly pending = new Map<number, { resolve: (m: Msg) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** contract_id → binary_trades.id, for contracts being followed until they settle. */
  private readonly watching = new Map<number, string>();
  private ping: NodeJS.Timeout | null = null;
  private lastDecisionAt = 0;
  private lastSettledAt = 0;
  private busy = false;
  private connecting = false;
  private aiReady = false;
  private lastPauseAlert: string | null = null;
  private lastRestBalanceAt = 0;
  /** Called when a Deriv balance changes, so the engine can publish it at once (the app shows it live). */
  onChange: (() => void) | null = null;
  private lastSnapshot = "";
  private creds: { appId: string; token: string } | null = null;

  constructor(
    private readonly db: SupabaseClient,
    private readonly analyst: Analyst,
    private readonly log: Log,
  ) {}

  /** Runs every 10 s: keep the connection matching the saved credentials, refresh the day, trade if allowed. */
  async tick() {
    const { data: row } = await this.db.from("binary_settings").select("*").order("updated_at", { ascending: false }).limit(1).maybeSingle();
    const s = row ? this.toSettings(row) : null;
    this.info.enabled = Boolean(s?.enabled);
    const creds = await this.credentials();
    if (!s || !creds) {
      this.disconnect();
      this.info.state = "sem_credenciais";
      this.info.account_id = this.info.account_type = this.info.currency = null;
      this.info.balance = null;
      this.info.paused = null;
      return;
    }
    this.creds = creds;
    const key = `${creds.appId}|${creds.token.slice(-6)}|${s.account_type}`;
    if (this.wsKey !== key || !this.ws || this.ws.readyState > 1) {
      if (!this.connecting) await this.connect(creds, s.account_type, key);
    }
    await this.refreshDay(s.user_id);
    if (this.info.state !== "conectado") return;
    await this.refreshBalanceRest(s.account_type);
    await this.recoverOpen(s.user_id);
    await this.refreshDesk(s).catch(() => {});
    if (s.enabled) await this.maybeTrade(s);
    else this.info.paused = null;
  }

  private toSettings(r: Record<string, unknown>): SettingsRow {
    return {
      user_id: String(r.user_id),
      enabled: Boolean(r.enabled),
      account_type: r.account_type === "demo" ? "demo" : "real",
      symbol: String(r.symbol),
      stake: Number(r.stake),
      duration: Number(r.duration),
      duration_unit: r.duration_unit === "t" ? "t" : "m",
      max_trades_day: Number(r.max_trades_day),
      daily_loss_limit: Number(r.daily_loss_limit),
      max_consecutive_losses: Number(r.max_consecutive_losses),
      min_confidence: Number(r.min_confidence),
      min_payout_pct: Number(r.min_payout_pct),
    };
  }

  private async credentials(): Promise<{ appId: string; token: string } | null> {
    const { data } = await this.db.from("app_secrets").select("key,value").in("key", ["deriv_app_id", "deriv_pat"]);
    const m = new Map((data ?? []).map((r) => [r.key as string, r.value as string]));
    const appId = m.get("deriv_app_id");
    const token = m.get("deriv_pat");
    return appId && token ? { appId, token } : null;
  }

  // ---------- connection ----------

  private async rest(path: string, creds: { appId: string; token: string }, method = "GET", payload?: Record<string, unknown>) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${creds.token}`,
        "Deriv-App-ID": creds.appId,
        accept: "application/json",
        ...(payload ? { "content-type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as { data?: unknown; errors?: { message?: string }[] };
    if (!res.ok) throw new Error(`Deriv HTTP ${res.status}: ${body.errors?.[0]?.message ?? res.statusText}`);
    return body.data !== undefined ? body.data : body;
  }

  private async connect(creds: { appId: string; token: string }, type: "real" | "demo", key: string) {
    this.connecting = true;
    this.disconnect();
    this.info.state = "conectando";
    try {
      const accounts = (await this.rest("/trading/v1/options/accounts", creds)) as {
        account_id: string;
        account_type: string;
        currency: string;
        balance: number;
        status: string;
      }[];
      this.info.accounts = (accounts ?? []).map((a) => ({ id: a.account_id, type: a.account_type, status: a.status, currency: a.currency, balance: Number(a.balance) }));
      const acc = pickAccount(accounts ?? [], type);
      if (!acc) throw new Error(type === "real" ? "nenhuma conta REAL de opções ativa na Deriv" : "nenhuma conta DEMO de opções na Deriv");
      this.info.account_id = acc.account_id;
      this.info.account_type = type;
      this.info.currency = acc.currency;
      this.info.balance = Number(acc.balance);
      this.info.balance_at = new Date().toISOString();
      const otp = (await this.rest(`/trading/v1/options/accounts/${encodeURIComponent(acc.account_id)}/otp`, creds, "POST")) as { url?: string };
      if (!otp?.url) throw new Error("Deriv não devolveu o endereço de conexão");
      await this.openSocket(otp.url);
      this.wsKey = key;
      this.info.state = "conectado";
      this.info.last_error = null;
      // Live balance (deposits show up on their own). A REST read every minute covers a silent stream.
      this.lastRestBalanceAt = Date.now();
      void this.send({ balance: 1, subscribe: 1 }).catch((e) => this.log("warn", "deriv: saldo ao vivo indisponível", { error: (e as Error).message }));
      // Re-follow contracts that were open before a reconnect.
      for (const cid of this.watching.keys()) void this.follow(cid).catch(() => {});
      this.log("info", "deriv conectada", { account: acc.account_id, type });
    } catch (e) {
      this.info.state = "erro";
      this.info.last_error = (e as Error).message.slice(0, 200);
      this.disconnect();
      this.log("warn", "deriv: falha na conexão", { error: this.info.last_error });
    } finally {
      this.connecting = false;
    }
  }

  private openSocket(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const t = setTimeout(() => {
        ws.close();
        reject(new Error("tempo esgotado ao conectar na Deriv"));
      }, 15_000);
      ws.onopen = () => {
        clearTimeout(t);
        this.ws = ws;
        this.ping = setInterval(() => void this.send({ ping: 1 }).catch(() => {}), 30_000);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(t);
        reject(new Error("erro no WebSocket da Deriv"));
      };
      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
          this.wsKey = null;
          if (this.info.state === "conectado") this.info.state = "conectando";
        }
        for (const [, p] of this.pending) p.reject(new Error("conexão com a Deriv caiu"));
        this.pending.clear();
      };
      ws.onmessage = (ev) => {
        let m: Msg;
        try {
          m = JSON.parse(String(ev.data)) as Msg;
        } catch {
          return;
        }
        this.onMessage(m);
      };
    });
  }

  private disconnect() {
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    const ws = this.ws;
    this.ws = null;
    this.wsKey = null;
    ws?.close();
  }

  private send(req: Record<string, unknown>, timeoutMs = 20_000): Promise<Msg> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error("sem conexão com a Deriv"));
    const id = this.reqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Deriv não respondeu (${Object.keys(req)[0]})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ ...req, req_id: id }));
    });
  }

  private onMessage(m: Msg) {
    // Streams (balance, open contracts) keep sending after the first answer.
    if (m.msg_type === "balance" && !m.error) {
      const b = m.balance as { balance?: number; currency?: string } | undefined;
      if (b && Number.isFinite(Number(b.balance))) {
        this.info.balance = Number(b.balance);
        if (b.currency) this.info.currency = b.currency;
        this.info.balance_at = new Date().toISOString();
        this.changed();
      }
    }
    if (m.msg_type === "proposal_open_contract" && !m.error) void this.onContract(m.proposal_open_contract as Record<string, unknown>);
    const p = m.req_id != null ? this.pending.get(m.req_id) : undefined;
    if (!p) return;
    this.pending.delete(m.req_id!);
    clearTimeout(p.timer);
    if (m.error) p.reject(new Error(`Deriv: ${m.error.message ?? m.error.code ?? "erro"}`));
    else p.resolve(m);
  }

  /**
   * Every minute: re-read the accounts over REST. Keeps the balance right even if the stream is silent, and moves the robot
   * to the account that actually holds the money (e.g. the owner funded another Options account of the same type).
   */
  private async refreshBalanceRest(type: "real" | "demo") {
    if (!this.creds || Date.now() - this.lastRestBalanceAt < 20_000) return;
    this.lastRestBalanceAt = Date.now();
    try {
      const accounts = (await this.rest("/trading/v1/options/accounts", this.creds)) as AccountRow[];
      this.info.accounts = (accounts ?? []).map((a) => ({ id: a.account_id, type: a.account_type, status: a.status, currency: a.currency, balance: Number(a.balance) }));
      const cur = (accounts ?? []).find((a) => a.account_id === this.info.account_id);
      if (cur) {
        this.info.balance = Number(cur.balance);
        this.info.balance_at = new Date().toISOString();
      }
      await this.refreshWallets();
      this.changed();
      const best = pickAccount(accounts ?? [], type);
      if (best && best.account_id !== this.info.account_id && this.info.open === 0 && this.watching.size === 0) {
        this.log("info", "deriv: trocando para a conta com saldo", { from: this.info.account_id, to: best.account_id });
        this.wsKey = null; // next tick reconnects to the funded account
      }
    } catch (e) {
      this.log("warn", "deriv: falha ao ler contas", { error: (e as Error).message });
    }
  }

  private changed() {
    const snap = JSON.stringify([this.info.balance, this.info.wallets?.map((w) => w.balances), this.info.legacy?.map((l) => l.balance)]);
    if (snap === this.lastSnapshot) return;
    this.lastSnapshot = snap;
    this.onChange?.();
  }

  /** Deriv wallets (where deposits land). Needs the Payments scope; without it the room explains how to enable it. */
  private async refreshWallets() {
    if (!this.creds) return;
    try {
      let unknownKeys: string[] | null = null;
      const raw = await this.rest("/wallet/v1/wallets?conversion_currency=USD", this.creds);
      const list = walletList(raw, (keys) => {
        unknownKeys = keys;
        this.log("warn", "deriv: formato de carteiras desconhecido", { keys });
      });
      if (unknownKeys) {
        this.info.wallets = null;
        this.info.wallets_error = `formato desconhecido: ${(unknownKeys as string[]).join(",")}`;
        return;
      }
      this.info.wallets = list.map((w) => ({
        id: w.wallet_id,
        type: w.type,
        balances: Object.fromEntries(Object.entries(w.balances ?? {}).map(([cur, b]) => [cur, Number(b?.balance ?? 0)])),
        total_usd: w.total_usd ?? null,
      }));
      this.info.wallets_error = null;
      // Diagnostics: the raw shape (ids and balances only) while the format is being confirmed.
      this.info.wallets_raw = JSON.stringify(raw).slice(0, 600);
      await this.refreshLegacy();
    } catch (e) {
      const m = (e as Error).message;
      this.info.wallets = null;
      this.info.wallets_error = /HTTP 403/.test(m) ? "sem_permissao" : m.slice(0, 160);
    }
  }

  /** Options accounts from before Deriv's new platform (e.g. CR…): shown so the total matches the Deriv app. */
  private lastProbe = 0;

  /**
   * Diagnostic (dez/2026): the owner's money is in the older Deriv structure (CR account + app wallet), which the
   * new API does not show. Checks whether the classic WebSocket API (the one CryptoMom used) accepts this token,
   * and records what it sees (account ids and balances only) plus the migration status.
   */
  private async legacyProbe() {
    if (!this.creds || Date.now() - this.lastProbe < 300_000) return;
    this.lastProbe = Date.now();
    const out: Record<string, unknown> = {};
    try {
      out.migration = await this.rest("/trading/v1/options/legacy/migration-status", this.creds);
    } catch (e) {
      out.migration = `erro: ${(e as Error).message.slice(0, 120)}`;
    }
    // Wallet movements as the new API sees them (did the app's Wallet → Options / Options → Wallet transfers land here?).
    for (const [k, path] of [
      ["wallets_plain", "/wallet/v1/wallets"],
      ["tx_main", "/wallet/v1/transactions/main?limit=10"],
      ["accounts", "/trading/v1/options/accounts"],
    ] as const) {
      try {
        out[k] = await this.rest(path, this.creds);
      } catch (e) {
        out[k] = `erro: ${(e as Error).message.slice(0, 160)}`;
      }
    }
    const ids: string[] = [];
    for (const appId of ids) {
      out[`ws_${appId}`] = await new Promise<unknown>((resolve) => {
        let ws: WebSocket;
        const done = (v: unknown) => {
          clearTimeout(t);
          try {
            ws?.close();
          } catch {}
          resolve(v);
        };
        const t = setTimeout(() => done("tempo esgotado"), 15_000);
        try {
          ws = new WebSocket(`wss://ws.derivws.com/websockets/v3?app_id=${appId}`);
        } catch (e) {
          return done(`erro: ${(e as Error).message}`);
        }
        const res: Record<string, unknown> = {};
        ws.onopen = () => ws.send(JSON.stringify({ authorize: this.creds!.token, req_id: 1 }));
        ws.onerror = () => done("erro de conexão");
        ws.onmessage = (ev) => {
          const m = JSON.parse(String(ev.data)) as Record<string, any>;
          if (m.error) return done({ ...res, erro: `${m.msg_type}: ${m.error.code} ${m.error.message}` });
          if (m.msg_type === "authorize") {
            const a = m.authorize ?? {};
            res.authorize = {
              loginid: a.loginid,
              balance: a.balance,
              currency: a.currency,
              scopes: a.scopes,
              accounts: (a.account_list ?? []).map((x: Record<string, unknown>) => ({ id: x.loginid, cur: x.currency, virtual: x.is_virtual, cat: x.account_category, type: x.account_type, disabled: x.is_disabled })),
            };
            ws.send(JSON.stringify({ balance: 1, account: "all", req_id: 2 }));
          } else if (m.msg_type === "balance") {
            const accs = (m.balance?.accounts ?? {}) as Record<string, Record<string, unknown>>;
            res.balances = Object.fromEntries(Object.entries(accs).map(([k, v]) => [k, { b: v.balance, cur: v.currency, type: v.type, virtual: v.demo_account }]));
            done(res);
          }
        };
      });
    }
    this.info.legacy_probe = JSON.stringify(out).slice(0, 3000);
    this.log("info", "deriv: teste da API clássica", { result: this.info.legacy_probe.slice(0, 400) });
  }

  private async refreshLegacy() {
    if (!this.creds) return;
    await this.legacyProbe().catch((e) => (this.info.legacy_probe = `erro: ${(e as Error).message}`));
    try {
      const raw = (await this.rest("/trading/v1/options/legacy/accounts", this.creds)) as { loginids?: Record<string, Record<string, unknown>[]> } | null;
      this.info.legacy_raw = String(JSON.stringify(raw) ?? "vazio").slice(0, 600);
      const out: { id: string; currency: string; balance: number }[] = [];
      for (const [loginid, list] of Object.entries(raw?.loginids ?? {})) {
        const acc = ((Array.isArray(list) ? list : [list])[0] ?? {}) as Record<string, unknown>;
        let bal = Number(acc.balance ?? NaN);
        if (!Number.isFinite(bal)) {
          // The legacy list has no balance: the latest statement entry's balance_after is the current balance.
          // Without a date range the statement only covers recent days: ask from 2015 on (oldest entries are enough to find the last one).
          const from = Math.floor(Date.UTC(2015, 0, 1) / 1000);
          const to = Math.floor(Date.now() / 1000);
          const st = await this.rest(`/trading/v1/options/legacy/statement?loginid=${encodeURIComponent(loginid)}&limit=500&date_from=${from}&date_to=${to}`, this.creds);
          bal = latestBalance(st) ?? NaN;
          if (!Number.isFinite(bal)) this.info.legacy_raw = `extrato ${loginid}: ${String(JSON.stringify(st) ?? "vazio").slice(0, 500)}`;
        }
        if (Number.isFinite(bal)) out.push({ id: loginid, currency: String(acc.currency ?? "USD"), balance: bal });
      }
      this.info.legacy = out;
    } catch (e) {
      this.info.legacy = null;
      this.info.legacy_raw = `erro: ${(e as Error).message.slice(0, 160)}`;
    }
  }

  /**
   * Owner-requested move inside Deriv: wallet → Options (to_options) or Options → wallet (to_wallet).
   * Only between the owner's own Deriv accounts; nothing leaves Deriv.
   */
  async transfer(amount: number, direction: "to_options" | "to_wallet"): Promise<{ ok: boolean; message: string }> {
    const creds = this.creds ?? (await this.credentials());
    if (!creds) return { ok: false, message: "Deriv não conectada" };
    if (!this.info.account_id || this.info.account_type !== "real") return { ok: false, message: "transferências só para a conta REAL de Opções (conecte e escolha conta real)" };
    if (!(amount > 0)) return { ok: false, message: "valor inválido" };
    const currency = this.info.currency ?? "USD";
    let wallets: WalletRow[];
    try {
      wallets = walletList(await this.rest("/wallet/v1/wallets", creds));
    } catch (e) {
      const m = (e as Error).message;
      return { ok: false, message: /HTTP 403/.test(m) ? "o token não tem a permissão Payments: crie um token com Trade + Payments e troque em Gerenciar conexão" : m };
    }
    const bal = (w: WalletRow, c = currency) => Number(w.balances?.[c]?.balance ?? 0);
    const holders = wallets.filter((w) => w.balances && currency in w.balances).sort((a, b) => (a.type === "main" ? -1 : 0) - (b.type === "main" ? -1 : 0) || bal(b) - bal(a));
    let wallet = direction === "to_options" ? holders.find((w) => bal(w) >= amount) : holders[0];
    // Money sent from GoStock lands in the Deriv USDC wallet: convert USDC → USD on the way into Options.
    let cross: { wallet_currency: string; exchange_rate: string; rate_token: string } | null = null;
    if (!wallet && direction === "to_options") {
      const usdc = wallets.filter((w) => bal(w, "USDC") >= amount * 1.02).sort((a, b) => bal(b, "USDC") - bal(a, "USDC"))[0];
      if (usdc && currency !== "USDC") {
        try {
          const q = (await this.rest(`/wallet/v1/exchange-rate?source_currency=USDC&destination_currency=${encodeURIComponent(currency)}`, creds)) as { exchange_rate?: string; rate_token?: string };
          if (q?.exchange_rate && q.rate_token) {
            wallet = usdc;
            cross = { wallet_currency: "USDC", exchange_rate: q.exchange_rate, rate_token: q.rate_token };
          }
        } catch (e) {
          return { ok: false, message: `cotação USDC→${currency} indisponível: ${(e as Error).message.slice(0, 120)}` };
        }
      }
    }
    if (!wallet) {
      const have = holders.length ? Math.max(...holders.map((w) => bal(w))) : 0;
      return {
        ok: false,
        message: direction === "to_options" ? `saldo insuficiente na carteira Deriv em ${currency} (tem ${have.toFixed(2)})` : `nenhuma carteira Deriv em ${currency} para receber`,
      };
    }
    if (direction === "to_wallet" && this.info.balance != null && amount > this.info.balance) {
      return { ok: false, message: `a conta de Opções tem só ${this.info.balance.toFixed(2)} ${currency}` };
    }
    if (direction === "to_wallet" && (this.info.open > 0 || this.watching.size > 0)) return { ok: false, message: "espere o contrato aberto terminar" };
    try {
      await this.rest("/wallet/v1/transfers/platforms", creds, "POST", {
        wallet_id: wallet.wallet_id,
        amount: amount.toFixed(2),
        currency,
        direction: direction === "to_options" ? "from_wallet" : "to_wallet",
        platform_name: "options",
        platform_account_id: this.info.account_id,
        request_id: crypto.randomUUID(),
        description: "GoStock.IA",
        ...(cross ?? {}),
      });
    } catch (e) {
      const m = (e as Error).message;
      return { ok: false, message: /HTTP 403/.test(m) ? "o token não tem a permissão Payments: crie um token com Trade + Payments e troque em Gerenciar conexão" : m.slice(0, 200) };
    }
    this.lastRestBalanceAt = 0; // re-read balances on the next tick
    this.log("info", "deriv: transferência feita", { amount, direction, account: this.info.account_id });
    return {
      ok: true,
      message: direction === "to_options" ? `${amount.toFixed(2)} ${currency} enviados da carteira Deriv para Opções` : `${amount.toFixed(2)} ${currency} devolvidos de Opções para a carteira Deriv`,
    };
  }

  // ---------- day state ----------

  private async refreshDay(userId: string) {
    const { data } = await this.db
      .from("binary_trades")
      .select("status,profit")
      .eq("user_id", userId)
      .gte("opened_at", saoPauloDayStart())
      .order("opened_at", { ascending: true });
    const d = dayStats((data ?? []) as { status: string; profit: number | null }[]);
    this.info.today = { trades: d.trades, wins: d.wins, losses: d.losses, profit: d.profit };
    const { count } = await this.db.from("binary_trades").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", "open");
    this.info.open = count ?? 0;
    return d;
  }

  /** Contracts left open by a restart are followed again until they settle. */
  private async recoverOpen(userId: string) {
    const { data } = await this.db.from("binary_trades").select("id,contract_id,opened_at").eq("user_id", userId).eq("status", "open");
    for (const r of data ?? []) {
      const cid = Number(r.contract_id);
      if (!r.contract_id) {
        // Buy was interrupted before Deriv answered: unknown outcome, never left hanging as "open".
        if (Date.now() - Date.parse(r.opened_at as string) > 120_000) {
          await this.db.from("binary_trades").update({ status: "failed", error: "compra interrompida antes da confirmação; confira na Deriv", closed_at: new Date().toISOString() }).eq("id", r.id);
        }
        continue;
      }
      if (!this.watching.has(cid)) {
        this.watching.set(cid, r.id as string);
        void this.follow(cid).catch(() => {});
      }
    }
  }

  // ---------- trading ----------

  private async maybeTrade(s: SettingsRow) {
    if (this.busy) return;
    const day = await this.refreshDay(s.user_id);
    const block = entryBlock(s, day, this.info.open, this.info.balance);
    if (block) {
      this.info.paused = block;
      // Notify once when a protective limit stops the robot for the day.
      if (/limite|seguidas/.test(block) && this.lastPauseAlert !== `${saoPauloDayStart()}|${block}`) {
        this.lastPauseAlert = `${saoPauloDayStart()}|${block}`;
        await this.alert(s.user_id, "warning", "BINARY_PAUSED", "Binárias: robô em pausa", block, {});
      }
      return;
    }
    if (!this.aiReady) {
      await this.analyst.init();
      this.aiReady = true;
    }
    this.info.ai = this.analyst.enabled ? (this.analyst.failing ? "falhando" : "ativa") : (this.analyst.disabledReason ?? "indisponível");
    if (!this.analyst.enabled) {
      this.info.paused = `IA indisponível: ${this.info.ai}`;
      return;
    }
    const now = Date.now();
    if (now - this.lastSettledAt < COOLDOWN_MS) {
      this.info.paused = "intervalo depois do último contrato";
      return;
    }
    if (now - this.lastDecisionAt < DECISION_EVERY_MS) {
      this.info.paused = null;
      return;
    }
    this.busy = true;
    this.lastDecisionAt = now;
    this.info.paused = null;
    try {
      await this.decideAndBuy(s);
    } catch (e) {
      this.info.last_error = (e as Error).message.slice(0, 200);
      this.log("warn", "binárias: falha na decisão/compra", { error: this.info.last_error });
    } finally {
      this.busy = false;
    }
  }

  private async decideAndBuy(s: SettingsRow) {
    const candles = await this.candles(s.symbol, 60);
    if (candles.length < 30) throw new Error("histórico de velas insuficiente");
    // Pro-trader flow: every strategy reads the chart (a favor and contra the pattern); results decide which ones live.
    const breakEven = 1 / (1 + s.min_payout_pct / 100);
    const stats = await this.armStats(s.user_id);
    const list = candidates(candles, stats, breakEven).slice(0, 6);
    if (!list.length) {
      this.decision("nenhuma estratégia viva deu sinal agora: fico de fora");
      this.think("Mercado sem setup das estratégias que estão funcionando. Espero o próximo.", null);
      return;
    }
    const pickReq = await this.analyst.binaryPick({
      ativo: s.symbol,
      duracao: `${s.duration} ${s.duration_unit === "m" ? "minuto(s)" : "tick(s)"}`,
      ponto_de_equilibrio_acerto: `${(breakEven * 100).toFixed(0)}%`,
      indicadores_velas_1min: features(candles),
      setups: list.map((c, i) => ({
        i,
        estrategia: c.strategy.name,
        ideia: c.strategy.idea,
        modo: c.mode === "favor" ? "a favor do padrão" : "contra o padrão",
        direcao: c.dir === "CALL" ? "SOBE" : "DESCE",
        leitura: c.signal.note,
        forca: Number(c.signal.strength.toFixed(2)),
        placar: c.stats ? `${c.stats.wins}/${c.stats.n} acertos, ${c.stats.profit >= 0 ? "+" : ""}${c.stats.profit.toFixed(2)}` : "sem operações",
        status: c.status,
      })),
    });
    if (!pickReq) {
      this.decision("IA não respondeu; sem entrada");
      return;
    }
    const chosen = pickReq.pick >= 0 ? list[pickReq.pick] : undefined;
    if (!chosen || pickReq.confidence < s.min_confidence) {
      this.decision(`fico de fora (${!chosen ? "nenhum setup convenceu" : `confiança ${pickReq.confidence}% < ${s.min_confidence}%`}): ${pickReq.comment}`);
      this.think(pickReq.comment, chosen ?? null);
      return;
    }
    const call = { direction: chosen.dir, confidence: pickReq.confidence, reason: `${chosen.strategy.name} (${chosen.mode === "favor" ? "a favor" : "contra"}): ${pickReq.comment}` };
    const prop = await this.send({
      proposal: 1,
      amount: s.stake,
      basis: "stake",
      contract_type: call.direction,
      currency: this.info.currency ?? "USD",
      duration: s.duration,
      duration_unit: s.duration_unit,
      underlying_symbol: s.symbol,
    });
    const p = prop.proposal as { id?: string; ask_price?: number; payout?: number } | undefined;
    if (!p?.id || !p.payout) throw new Error("proposta inválida da Deriv");
    const pp = payoutPct(s.stake, Number(p.payout));
    if (pp < s.min_payout_pct) {
      this.decision(`sem entrada: pagamento de ${pp.toFixed(0)}% abaixo do mínimo de ${s.min_payout_pct}%`);
      return;
    }
    // Row first, so a crash mid-buy never leaves an untracked contract.
    const { data: row, error } = await this.db
      .from("binary_trades")
      .insert({
        user_id: s.user_id,
        account_id: this.info.account_id,
        account_type: s.account_type,
        symbol: s.symbol,
        direction: call.direction,
        stake: s.stake,
        payout: Number(p.payout),
        duration: s.duration,
        duration_unit: s.duration_unit,
        confidence: call.confidence,
        reason: call.reason,
        strategy: chosen.strategy.id,
        mode: chosen.mode,
        meta: { lines: chosen.signal.lines, note: chosen.signal.note, status: chosen.status },
      })
      .select("id")
      .single();
    if (error || !row) throw new Error(`binary_trades: ${error?.message}`);
    let bought: { contract_id?: number; buy_price?: number; payout?: number };
    try {
      const r = await this.send({ buy: p.id, price: s.stake });
      bought = r.buy as typeof bought;
      if (!bought?.contract_id) throw new Error("Deriv não confirmou a compra");
    } catch (e) {
      await this.db.from("binary_trades").update({ status: "failed", error: (e as Error).message.slice(0, 200), closed_at: new Date().toISOString() }).eq("id", row.id);
      throw e;
    }
    await this.db.from("binary_trades").update({ contract_id: bought.contract_id, stake: bought.buy_price ?? s.stake, payout: bought.payout ?? p.payout }).eq("id", row.id);
    this.watching.set(bought.contract_id, row.id);
    this.info.open = 1;
    this.think(pickReq.comment, chosen);
    const now = Math.floor(Date.now() / 1000);
    if (this.info.desk) {
      this.info.desk.entry = {
        dir: chosen.dir,
        epoch: now,
        expiry: now + (s.duration_unit === "m" ? s.duration * 60 : s.duration * 2),
        spot: candles[candles.length - 1]!.close,
        strategy: chosen.strategy.name,
        mode: chosen.mode,
      };
      this.info.desk.lines = chosen.signal.lines;
    }
    this.decision(`${call.direction === "CALL" ? "SOBE" : "DESCE"} com ${call.confidence}% de confiança: ${call.reason}`);
    await this.alert(
      s.user_id,
      "info",
      "BINARY_BUY",
      `Binárias: entrou ${call.direction === "CALL" ? "SOBE ↑" : "DESCE ↓"}`,
      `${s.symbol} · ${s.stake.toFixed(2)} ${this.info.currency ?? ""} por ${s.duration}${s.duration_unit} · paga ${Number(bought.payout ?? p.payout).toFixed(2)} se acertar`,
      { contract_id: bought.contract_id },
    );
    this.log("info", "binárias: contrato comprado", { contract: bought.contract_id, direction: call.direction, stake: s.stake });
    await this.follow(bought.contract_id);
  }

  private async follow(contractId: number) {
    await this.send({ proposal_open_contract: 1, contract_id: contractId, subscribe: 1 });
  }

  private async onContract(c: Record<string, unknown> | undefined) {
    if (!c) return;
    const cid = Number(c.contract_id);
    const rowId = this.watching.get(cid);
    if (!rowId || Number(c.is_sold) !== 1) return;
    this.watching.delete(cid);
    const profit = Number(c.profit);
    const status = c.status === "won" || c.status === "lost" || c.status === "sold" || c.status === "cancelled" ? (c.status as string) : profit >= 0 ? "won" : "lost";
    const { data: updated } = await this.db
      .from("binary_trades")
      .update({
        status,
        profit: Number.isFinite(profit) ? profit : null,
        entry_spot: c.entry_spot != null ? Number(c.entry_spot) : null,
        exit_spot: c.exit_spot != null ? Number(c.exit_spot) : null,
        closed_at: new Date(Number(c.sell_time ?? c.date_settlement ?? Date.now() / 1000) * 1000).toISOString(),
      })
      .eq("id", rowId)
      .eq("status", "open")
      .select("user_id,symbol,direction")
      .maybeSingle();
    this.lastSettledAt = Date.now();
    if (this.info.desk) {
      this.info.desk.last_result = { won: profit > 0, profit, at: new Date().toISOString() };
      this.info.desk.entry = null;
    }
    this.boardAt = 0; // refresh the scoreboard with this result
    this.info.open = Math.max(0, this.info.open - 1);
    if (!updated) return; // already settled (duplicate stream message)
    const won = profit > 0;
    await this.alert(
      updated.user_id as string,
      won ? "success" : "warning",
      won ? "BINARY_WIN" : "BINARY_LOSS",
      won ? `Binárias: acertou +${profit.toFixed(2)}` : `Binárias: errou ${profit.toFixed(2)}`,
      `${updated.symbol} · ${updated.direction === "CALL" ? "SOBE" : "DESCE"} · resultado ${profit >= 0 ? "+" : ""}${profit.toFixed(2)} ${this.info.currency ?? ""}`,
      { contract_id: cid, realized_usd: profit },
    );
    this.log("info", "binárias: contrato encerrado", { contract: cid, status, profit });
  }

  // ---------- trader desk ----------

  private boardAt = 0;
  private deskAt = 0;

  private async candles(symbol: string, count: number): Promise<Candle[]> {
    const hist = await this.send({ ticks_history: symbol, end: "latest", count, style: "candles", granularity: 60 });
    return ((hist.candles as Record<string, unknown>[]) ?? []).map(
      (c): Candle => ({ epoch: Number(c.epoch), open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close) }),
    );
  }

  /** Recent results per strategy × mode (last 30 settled trades of each arm). */
  private async armStats(userId: string): Promise<Map<string, ArmStats>> {
    const { data } = await this.db
      .from("binary_trades")
      .select("strategy,mode,profit,status")
      .eq("user_id", userId)
      .in("status", ["won", "lost"])
      .not("strategy", "is", null)
      .order("opened_at", { ascending: false })
      .limit(400);
    const m = new Map<string, ArmStats>();
    for (const r of data ?? []) {
      const arm = armId(String(r.strategy), r.mode === "contra" ? "contra" : "favor");
      const cur = m.get(arm) ?? { arm, n: 0, wins: 0, profit: 0 };
      if (cur.n >= 30) continue;
      cur.n++;
      if (Number(r.profit) > 0) cur.wins++;
      cur.profit += Number(r.profit ?? 0);
      m.set(arm, cur);
    }
    return m;
  }

  /** Every ~15 s: fresh candles and the lines the analyst is watching, for the live desk in the app. */
  private async refreshDesk(s: SettingsRow) {
    if (Date.now() - this.deskAt < 14_000) return;
    this.deskAt = Date.now();
    const c = await this.candles(s.symbol, 45);
    if (!c.length) return;
    const prev = this.info.desk;
    const open = prev?.entry && prev.entry.expiry * 1000 > Date.now() - 5_000 ? prev.entry : null;
    this.info.desk = {
      symbol: s.symbol,
      candles: c.map((x) => [x.epoch, x.open, x.high, x.low, x.close]),
      // While a contract runs, keep the lines of the setup that triggered it on the chart.
      lines: open && prev ? prev.lines : deskLines(c),
      thought: prev?.thought ?? null,
      strategy: prev?.strategy ?? null,
      mode: prev?.mode ?? null,
      at: new Date().toISOString(),
      entry: open,
      last_result: prev?.last_result ?? null,
    };
    if (Date.now() - this.boardAt > 60_000) {
      this.boardAt = Date.now();
      const stats = await this.armStats(s.user_id);
      const be = 1 / (1 + s.min_payout_pct / 100);
      this.info.board = STRATEGIES.flatMap((st) =>
        (["favor", "contra"] as Mode[]).map((mode) => {
          const x = stats.get(armId(st.id, mode));
          return { arm: armId(st.id, mode), name: st.name, mode, n: x?.n ?? 0, wins: x?.wins ?? 0, profit: Number((x?.profit ?? 0).toFixed(2)), status: armStatus(x, be) };
        }),
      );
    }
  }

  private think(text: string, chosen: { strategy: { name: string }; mode: Mode; signal: { lines: Line[] } } | null) {
    if (!this.info.desk) return;
    this.info.desk.thought = text.slice(0, 300);
    this.info.desk.strategy = chosen?.strategy.name ?? null;
    this.info.desk.mode = chosen?.mode ?? null;
    if (chosen) this.info.desk.lines = chosen.signal.lines;
  }

  private decision(text: string) {
    this.info.last_decision = { at: new Date().toISOString(), text: text.slice(0, 300) };
  }

  private async alert(userId: string, level: string, type: string, title: string, body: string, data: Record<string, unknown>) {
    await this.db.from("alerts").insert({ user_id: userId, level, type, title, body, data });
  }
}
