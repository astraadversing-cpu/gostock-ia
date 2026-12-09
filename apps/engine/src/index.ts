// GoStock.IA engine — persistent worker (runs on Railway, never on Vercel).
// Heartbeat, commands, market data, Hunter/Titan, custody (wallet), real execution.
// Modules are reported as NOT ready until they really are, so the UI cannot show fake activity.

import { createClient } from "@supabase/supabase-js";
import { HEARTBEAT_INTERVAL_MS, INTEGRATIONS, type IntegrationId, type WorkerInfo } from "@gostock/core";
import { decideCommand, type CommandRow, type SettingsRow } from "./commands.ts";
import { MarketCollector } from "./market.ts";
import { Analyst } from "./ai.ts";
import { Jupiter } from "./jupiter.ts";
import { Titan } from "./titan.ts";
import { SolanaRpc } from "./solana.ts";
import { PUMP_BOOK, WalletService } from "./wallet.ts";
import { Executor } from "./executor.ts";
import { Source } from "./http.ts";
import { Pusher } from "./push.ts";
import { SmartMoney } from "./smartmoney.ts";
import { PumpRoom } from "./pump.ts";
import { Earn } from "./earn.ts";
import { backoffDelay, timedDbFetch } from "./resilience.ts";

const VERSION = "1.0.0";
const WORKER_ID = process.env.WORKER_ID ?? "engine-1";
const COMMAND_POLL_MS = 10_000;
// Emergency load-shedding: pause discovery/analytics, never custody or position exits.
const PAUSE_MARKET_RESEARCH = process.env.PAUSE_MARKET_RESEARCH !== "false";
// Load shedding: slow non-critical database polling while preserving position exits and payouts.
const SAFE_HEARTBEAT_INTERVAL_MS = Math.max(HEARTBEAT_INTERVAL_MS, 30_000);

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    log("fatal", `variável de ambiente ausente: ${name}`);
    process.exit(1);
  }
  return v;
}

function log(level: "info" | "warn" | "error" | "fatal", msg: string, extra: Record<string, unknown> = {}) {
  // Structured JSON logs; never include secrets.
  console.log(JSON.stringify({ t: new Date().toISOString(), level, worker: WORKER_ID, msg, ...extra }));
}

const supabase = createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false, autoRefreshToken: false },
  // Anti-travamento: toda chamada ao banco tem teto de tempo (ver resilience.ts).
  global: { fetch: timedDbFetch() },
});

const startedAt = new Date();
const market = new MarketCollector(supabase, (level, msg, extra) => log(level, msg, extra));
const jupiter = process.env.JUPITER_API_KEY ? new Jupiter(process.env.JUPITER_API_KEY) : null;
const analyst = new Analyst(process.env.OPENAI_API_KEY);
const rpc = new SolanaRpc();
const wallet = new WalletService(supabase, rpc, (level, msg, extra) => log(level, msg, extra));
const executor = jupiter ? new Executor(jupiter, wallet) : null;
const titan = jupiter ? new Titan(supabase, jupiter, analyst, (level, msg, extra) => log(level, msg, extra), executor, wallet) : null;
const smart = new SmartMoney(supabase, rpc, market, analyst, (level, msg, extra) => log(level, msg, extra));
if (titan) {
  titan.smartBuyers = (minutes) => smart.recentBuyers(minutes);
  titan.priceFallback = (mints) => market.prices(mints);
  smart.onBuy = (mint, symbol, wallets) => titan.trackSmart(mint, symbol, wallets);
  titan.refreshToken = (mint) => market.refreshToken(mint);
  // Copy trading OFF (owner rule, dez/2026): the main room follows the Sala Pump rules. Leaders keep being
  // watched for information only; titan.copyBuy/copySell stay in the code but are not wired.
}
// Rendimento do saldo parado: 50% of the free USDC earns interest in Jupiter Lend, pulled back when needed.
const earn = jupiter ? new Earn(supabase, wallet, jupiter.source, (level, msg, extra) => log(level, msg, extra)) : null;
if (earn) {
  wallet.ensureLiquid = (usd, why) => earn.ensureLiquid(usd, why);
  if (titan) titan.ensureLiquid = (usd, why) => earn.ensureLiquid(usd, why);
}
// Sala Pump: memecoins with a strongly growing pool, entered by probability; OWN wallet, ledger and AI budget; starts OFF.
const pumpWallet = new WalletService(supabase, rpc, (level, msg, extra) => log(level, msg, extra), undefined, PUMP_BOOK);
// Both rooms use this analyst (one shared analysis): 60 calls/hour, verdicts cached 10 min per coin.
const pumpAnalyst = new Analyst(process.env.OPENAI_API_KEY, 60);
const pump = jupiter ? new PumpRoom(supabase, jupiter, pumpAnalyst, pumpWallet, new Executor(jupiter, pumpWallet), (level, msg, extra) => log(level, msg, extra)) : null;
// Main room = same analysis and exits as the Sala Pump, with its own wallet (owner rule, dez/2026).
if (pump && titan) pump.mainRoom = titan.pumpStyleRoom();
const fxSource = new Source("fx", 2_000, 8_000);
const fx: NonNullable<WorkerInfo["fx"]> = { usd_brl: null, sol_usd: null, at: null, source: "AwesomeAPI (USD-BRL) · Jupiter (SOL)" };
let lastError: string | null = null;
let lastErrorAt = 0;
/** Failures per loop in the last 10 min: one timeout on a public API is noise, repeated failures are a problem. */
const recentFailures = new Map<string, number[]>();
function noteFailure(name: string) {
  const now = Date.now();
  const list = (recentFailures.get(name) ?? []).filter((t) => now - t < 600_000);
  list.push(now);
  recentFailures.set(name, list);
  lastErrorAt = now;
}
function persistentFailures(): string[] {
  const now = Date.now();
  return [...recentFailures.entries()].filter(([, ts]) => ts.filter((t) => now - t < 600_000).length >= 3).map(([n]) => n);
}
let stopping = false;

const modules: NonNullable<WorkerInfo["modules"]> = {
  market: true,
  hunter: Boolean(titan), // paper trading needs real Jupiter quotes
  risk: Boolean(titan),
  execution: false,
  wallet: false,
  ai: false,
};

function integrationPresence(): Partial<Record<IntegrationId, boolean>> {
  const out: Partial<Record<IntegrationId, boolean>> = {};
  for (const spec of INTEGRATIONS) {
    out[spec.id] = spec.envVars.every((v) => Boolean(process.env[v]));
  }
  return out;
}

async function beat(status: string) {
  const info: WorkerInfo = {
    modules,
    integrations: integrationPresence(),
    uptime_s: Math.round((Date.now() - startedAt.getTime()) / 1000),
    open_positions: titan?.openPositions ?? 0,
    executing_orders: titan?.executing ?? 0,
    protecting: (titan?.openPositions ?? 0) > 0,
    wallet: wallet.info(),
    smart: { ...smart.stats, copy: titan?.copyStats ?? null },
    pump: pump?.info(),
    earn: earn?.info,
    fx,
    last_error: lastError && Date.now() - lastErrorAt < 600_000 ? lastError : null,
    hunter: titan ? { ...titan.stats, ai_model: analyst.model, ai_status: !analyst.enabled ? analyst.disabledReason : analyst.stats.answered === 0 && analyst.stats.failed > 0 ? aiProblem(analyst.stats.lastError) : "ativo", ai_stats: analyst.stats } : undefined,
    market: {
      tracked: market.trackedCount,
      known: market.knownCount,
      last_snapshot_at: market.lastSnapshotAt,
      last_discovery_at: market.lastDiscoveryAt,
    },
  };
  const { error } = await supabase.from("worker_heartbeats").upsert({
    worker_id: WORKER_ID,
    status,
    version: VERSION,
    info,
    started_at: startedAt.toISOString(),
    last_seen: new Date().toISOString(),
  });
  if (error) {
    lastError = `heartbeat: ${error.message}`;
    noteFailure("heartbeat");
    log("error", "falha ao gravar heartbeat", { error: error.message });
    throw new Error(error.message);
  }
}

async function audit(userId: string | null, action: string, details: Record<string, unknown>) {
  const { error } = await supabase.from("audit_log").insert({ user_id: userId, actor: `engine:${WORKER_ID}`, action, details });
  if (error) log("error", "falha ao gravar auditoria", { error: error.message });
}

async function processCommands() {
  const { data: cmds, error } = await supabase
    .from("commands")
    .select("id,user_id,type,payload")
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(20);
  if (error) {
    lastError = `commands: ${error.message}`;
    noteFailure("commands");
    log("error", "falha ao ler comandos", { error: error.message });
    throw new Error(error.message);
  }
  for (const cmd of (cmds ?? []) as CommandRow[]) {
    if (ASYNC_COMMANDS.has(cmd.type)) {
      void runAsyncCommand(cmd);
      continue;
    }
    // Claim the command atomically so two workers never process it twice.
    const { data: claimed } = await supabase
      .from("commands")
      .update({ status: "acked" })
      .eq("id", cmd.id)
      .eq("status", "pending")
      .select("id");
    if (!claimed?.length) continue;

    const { data: settings, error: sErr } = await supabase
      .from("settings")
      .select("user_id,mode,trading_enabled,real_trading_unlocked")
      .eq("user_id", cmd.user_id)
      .single();
    if (sErr || !settings) {
      await supabase.from("commands").update({ status: "failed", result: { message: "configurações não encontradas" }, processed_at: new Date().toISOString() }).eq("id", cmd.id);
      continue;
    }

    const outcome = decideCommand(cmd, settings as SettingsRow, modules);
    if (outcome.ok && outcome.settingsPatch) {
      const { error: uErr } = await supabase
        .from("settings")
        .update({ ...outcome.settingsPatch, updated_at: new Date().toISOString() })
        .eq("user_id", cmd.user_id);
      if (uErr) {
        await supabase.from("commands").update({ status: "failed", result: { message: uErr.message }, processed_at: new Date().toISOString() }).eq("id", cmd.id);
        log("error", "falha ao aplicar comando", { type: cmd.type, error: uErr.message });
        continue;
      }
    }
    if (outcome.ok && outcome.alert) {
      await supabase.from("alerts").insert({ user_id: cmd.user_id, ...outcome.alert });
    }
    await supabase
      .from("commands")
      .update({ status: outcome.ok ? "done" : "failed", result: { message: outcome.message }, processed_at: new Date().toISOString() })
      .eq("id", cmd.id);
    await audit(cmd.user_id, `command.${cmd.type.toLowerCase()}`, { command_id: cmd.id, ok: outcome.ok, message: outcome.message });
    log("info", "comando processado", { type: cmd.type, ok: outcome.ok });
  }
}

// Commands that move money run in the background so STOP_BOT is never queued behind a swap.
const ASYNC_COMMANDS = new Set(["APPROVE_ORDER", "REJECT_ORDER", "CLOSE_POSITION", "CLOSE_ALL", "CONVERT_SOL", "PUMP_CLOSE"]);
const runningAsync = new Set<string>();

async function runAsyncCommand(cmd: CommandRow) {
  if (runningAsync.has(cmd.id)) return;
  const { data: claimed } = await supabase.from("commands").update({ status: "acked" }).eq("id", cmd.id).eq("status", "pending").select("id");
  if (!claimed?.length) return;
  runningAsync.add(cmd.id);
  let outcome: { ok: boolean; message: string };
  try {
    if (cmd.type === "PUMP_CLOSE") {
      outcome = pump ? await pump.close(cmd.payload?.position_id ? String(cmd.payload.position_id) : null) : { ok: false, message: "Sala Pump indisponível (Jupiter ausente)" };
    } else if (!titan) outcome = { ok: false, message: "Titan indisponível (Jupiter ausente)" };
    else if (cmd.type === "APPROVE_ORDER") outcome = await titan.approve(String(cmd.payload?.order_id));
    else if (cmd.type === "REJECT_ORDER") outcome = await titan.reject(String(cmd.payload?.order_id));
    else if (cmd.type === "CLOSE_POSITION") outcome = await titan.closePositions(String(cmd.payload?.position_id));
    else if (cmd.type === "CLOSE_ALL") outcome = await titan.closePositions(null);
    else if (cmd.type === "CONVERT_SOL") outcome = await titan.convertSol(Number(cmd.payload?.amount));
    else outcome = { ok: false, message: "comando desconhecido" };
  } catch (e) {
    outcome = { ok: false, message: (e as Error).message.slice(0, 200) };
    log("error", "falha em comando assíncrono", { type: cmd.type, error: (e as Error).message });
  } finally {
    runningAsync.delete(cmd.id);
  }
  await supabase.from("commands").update({ status: outcome.ok ? "done" : "failed", result: { message: outcome.message }, processed_at: new Date().toISOString() }).eq("id", cmd.id);
  await audit(cmd.user_id, `command.${cmd.type.toLowerCase()}`, { command_id: cmd.id, ok: outcome.ok, message: outcome.message });
  log("info", "comando processado", { type: cmd.type, ok: outcome.ok, message: outcome.message });
}

async function refreshFx() {
  // USD-BRL: ExchangeRate-API first (AwesomeAPI rate-limits shared server IPs), AwesomeAPI as fallback. Null if both fail — never invented.
  const sources: [string, string, (r: unknown) => number][] = [
    ["ExchangeRate-API", "https://open.er-api.com/v6/latest/USD", (r) => Number((r as { rates?: { BRL?: number } })?.rates?.BRL)],
    ["AwesomeAPI", "https://economia.awesomeapi.com.br/json/last/USD-BRL", (r) => Number((r as { USDBRL?: { bid?: string } })?.USDBRL?.bid)],
  ];
  for (const [name, url, pick] of sources) {
    try {
      const v = pick(await fxSource.getJson(url, 1));
      if (Number.isFinite(v) && v > 0) {
        fx.usd_brl = v;
        fx.at = new Date().toISOString();
        if (pump) pump.usdBrl = v;
        if (titan) titan.usdBrl = v;
        fx.source = `${name} (USD-BRL) · Jupiter (SOL)`;
        break;
      }
    } catch (e) {
      log("warn", "cotação USD-BRL indisponível", { source: name, error: (e as Error).message });
    }
  }
  if (jupiter) {
    try {
      const q = await jupiter.buyQuote("So11111111111111111111111111111111111111112", 1);
      const lamportsPerUsd = Number(q.outAmount);
      if (lamportsPerUsd > 0) {
        fx.sol_usd = 1e9 / lamportsPerUsd;
        wallet.solUsd = fx.sol_usd;
        pumpWallet.solUsd = fx.sol_usd;
        smart.solUsd = fx.sol_usd;
      }
    } catch (e) {
      log("warn", "preço SOL indisponível", { error: (e as Error).message });
    }
  }
}

function loop(fn: () => Promise<void>, everyMs: number, name: string) {
  let failures = 0;
  const run = async () => {
    if (stopping) return;
    try {
      await fn();
      failures = 0;
    } catch (e) {
      failures++;
      lastError = `${name}: ${(e as Error).message}`;
      noteFailure(name);
      log("error", `erro no ciclo ${name}`, { error: (e as Error).message, failures });
    }
    // Banco/API caído: espaça as tentativas (backoff) em vez de martelar a cada ciclo.
    if (!stopping) setTimeout(run, backoffDelay(everyMs, failures));
  };
  void run();
}

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log("info", "encerrando", { signal });
  await beat("offline").catch(() => {});
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (e) => {
  lastError = `unhandled: ${String(e)}`;
  noteFailure("unhandled");
  log("error", "promise rejeitada sem tratamento", { error: String(e) });
});

log("info", "GoStock.IA engine iniciando", { version: VERSION });
await beat("starting").catch((e) => log("error", "heartbeat inicial falhou (banco fora?); ciclos seguem com backoff", { error: (e as Error).message }));
loop(() => beat("running"), SAFE_HEARTBEAT_INTERVAL_MS, "heartbeat");
loop(processCommands, COMMAND_POLL_MS, "commands");
// Stage 3: market data (public sources only, no trading)
if (!PAUSE_MARKET_RESEARCH) {
  loop(() => market.discover(), 180_000, "market.discover");
  setTimeout(() => loop(() => market.snapshot(), 120_000, "market.snapshot"), 15_000);
  setTimeout(() => loop(() => market.checkRisk(), 120_000, "market.risk"), 30_000);
  loop(() => market.flushSourceStats([analyst.source, rpc.source, fxSource, ...market.copySources, ...(pump ? pump.sourceList : []), ...(smart.trackerSource ? [smart.trackerSource] : []), ...(jupiter ? [jupiter.source] : [])]), 120_000, "market.sources");
} else {
  log("warn", "pesquisa de mercado pausada temporariamente para recuperar o banco; custódia e saídas permanecem ativas");
}
// Lock-screen notifications (Web Push) for every new alert
const pusher = new Pusher(supabase, (level, msg, extra) => log(level, msg, extra));
try {
  await pusher.init();
  loop(() => pusher.flush(), 15_000, "push");
} catch (e) {
  log("error", "notificações push indisponíveis", { error: (e as Error).message });
}
// Status note every 10 min on the lock screen: proves the engine, agents and wallet are alive.
// If it stops arriving, the engine itself is down — that silence is the alarm.
let lastAnalyzed = 0;
async function statusNote() {
  const owner = wallet.owner;
  if (!owner || !pusher.ready) return;
  const { data: s } = await supabase.from("settings").select("mode,trading_enabled,real_trading_unlocked").eq("user_id", owner).single();
  const analyzed = titan ? titan.stats.analyzed - lastAnalyzed : 0;
  lastAnalyzed = titan?.stats.analyzed ?? 0;
  const issues: string[] = [];
  if (!s?.trading_enabled) issues.push("bot PARADO (novas entradas bloqueadas)");
  if (titan?.stats.blocked) issues.push(`entradas em espera: ${titan.stats.blocked}`);
  if (wallet.reconciled === false) issues.push("carteira DIVERGENTE da blockchain");
  if (!analyst.enabled) issues.push("IA indisponível");
  if (!titan) issues.push("Hunter desligado");
  const snapAge = market.lastSnapshotAt ? (Date.now() - Date.parse(market.lastSnapshotAt)) / 1000 : Infinity;
  if (snapAge > 300) issues.push("dados de mercado atrasados");
  const failing = persistentFailures();
  if (failing.length) issues.push(`falhas repetidas em: ${failing.join(", ")}`);

  let equity: string = "—";
  if (wallet.ready) {
    const l = await wallet.ledger();
    const { data: pos } = await supabase.from("positions").select("last_value_usd,cost_basis_usd").neq("mode", "paper").in("status", ["open", "closing", "exit_stuck"]);
    const posValue = (pos ?? []).reduce((a, p) => a + Number(p.last_value_usd ?? p.cost_basis_usd ?? 0), 0);
    const total = (l["available:USDC"] ?? 0) + (l["earn:USDC"] ?? 0) + posValue + (fx.sol_usd != null ? (l["available:SOL"] ?? 0) * fx.sol_usd : 0);
    equity = `US$ ${total.toFixed(2)}${fx.usd_brl != null ? ` (R$ ${(total * fx.usd_brl).toFixed(2)})` : ""}`;
  }
  const mode = s?.mode === "autonomous" ? "Autônomo" : s?.mode === "assisted" ? "Assistido" : "Paper";
  const hhmm = new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
  const lines = [
    `${mode}${s?.real_trading_unlocked && s?.mode !== "paper" ? " · dinheiro real" : ""} · ${titan?.openPositions ?? 0} posição(ões) · hoje ${titan?.stats.enteredToday ?? 0} entrada(s)`,
    `Hunter ${analyzed} análises/10 min · Risco ok · IA ${analyst.enabled ? "ativa" : "fora"} · Execução ${modules?.execution ? "pronta" : "fora"}`,
    `Patrimônio ${equity} · carteira ${wallet.reconciled ? "conferida" : "conferindo"}`,
    ...(smart.stats.enabled ? [`Smart money: ${smart.stats.watching} carteiras vigiadas · ${smart.stats.buysToday} compras delas hoje`] : []),
    ...(pump ? [`Sala Pump ${pump.info().enabled ? "ligada" : "desligada"} · ${pump.info().open} posição(ões) · hoje ${pump.info().entered_today} entrada(s)${pump.info().blocked && pump.info().enabled ? ` · em espera: ${pump.info().blocked}` : ""}`] : []),
  ];
  const ok = issues.length === 0;
  await pusher.sendStatus(owner, {
    ok,
    title: ok ? `✅ GoStock.IA ativo · ${hhmm}` : `⚠️ GoStock.IA precisa de atenção · ${hhmm}`,
    body: ok ? lines.join("\n") : [...issues, ...lines].join("\n"),
  });
}

// FX + SOL price (also proves the Jupiter key every 5 min)
loop(refreshFx, 600_000, "fx");
// Stage 5: custody — wallet, deposits, reconciliation, withdrawals.
// Anti-travamento: se o banco estiver fora na subida, cada carteira tenta de novo a cada minuto
// até carregar (sem precisar reiniciar o engine) e só então liga sync/saques/Earn e a recuperação
// de ordens — posição aberta volta a ser acompanhada assim que a carteira volta.
let walletLoopsStarted = false;
let ordersRecovered = false;
async function ensureWallet() {
  if (!wallet.ready) {
    try {
      await wallet.init();
    } catch (e) {
      wallet.status = "error";
      lastError = `wallet: ${(e as Error).message}`;
      noteFailure("wallet");
      log("error", "falha ao iniciar carteira (nova tentativa em 60s)", { error: (e as Error).message });
    }
  }
  modules.wallet = wallet.ready;
  modules.execution = wallet.ready && Boolean(executor);
  if (!wallet.ready) return;
  if (!ordersRecovered) {
    ordersRecovered = true;
    if (titan) await titan.recoverInterrupted().catch((e) => log("error", "falha na recuperação de ordens", { error: (e as Error).message }));
  }
  if (walletLoopsStarted) return;
  walletLoopsStarted = true;
  loop(async () => {
    await wallet.syncDeposits();
    await wallet.refresh();
  }, 60_000, "wallet.sync");
  loop(() => wallet.processWithdrawals(), 20_000, "wallet.withdrawals");
  // Rendimento: first run 90 s after the wallet is ready (reconciled), then every minute.
  if (earn) setTimeout(() => loop(() => earn.tick(), 60_000, "earn"), 90_000);
  log("info", "carteira pronta: sync, saques e Earn ligados");
}
await ensureWallet();
setTimeout(() => loop(ensureWallet, 60_000, "wallet.retry"), 60_000);
// Sala Pump custody: its own wallet (created on first start), deposits, reconciliation and withdrawals.
let pumpWalletLoopsStarted = false;
let pumpOrdersRecovered = false;
async function ensurePumpWallet() {
  if (!pumpWallet.ready) {
    try {
      await pumpWallet.init();
    } catch (e) {
      pumpWallet.status = "error";
      lastError = `pump.wallet: ${(e as Error).message}`;
      noteFailure("pump.wallet");
      log("error", "falha ao iniciar a carteira da Sala Pump (nova tentativa em 60s)", { error: (e as Error).message });
    }
  }
  if (!pumpWallet.ready) return;
  if (!pumpOrdersRecovered) {
    pumpOrdersRecovered = true;
    if (pump) await pump.recoverInterrupted().catch((e) => log("error", "sala pump: falha na recuperação de ordens", { error: (e as Error).message }));
  }
  if (pumpWalletLoopsStarted) return;
  pumpWalletLoopsStarted = true;
  loop(async () => {
    await pumpWallet.syncDeposits();
    await pumpWallet.refresh();
  }, 60_000, "pump.wallet.sync");
  loop(() => pumpWallet.processWithdrawals(), 20_000, "pump.wallet.withdrawals");
  log("info", "carteira da Sala Pump pronta: sync e saques ligados");
}
await ensurePumpWallet();
setTimeout(() => loop(ensurePumpWallet, 60_000, "pump.wallet.retry"), 60_000);
// Stage 4: Hunter + paper trading (only when the owner turns the bot on, mode paper)
await analyst.init();
modules.ai = analyst.enabled;
log("info", "analista de IA", { model: analyst.model, status: analyst.disabledReason ?? "ativo" });
if (titan && jupiter) {
  log("info", "jupiter ativo");
  // Entries come from the Sala Pump analysis (pump.hunt feeds both rooms); the old score Hunter is off.
  // Exits every 5 s, like the Sala Pump: a fixed R$ target on a fast coin is easy to miss between checks.
  loop(() => titan.manage(), 5_000, "titan.manage");
  setTimeout(() => loop(() => titan.updateOutcomes(), 300_000, "titan.lab"), 20_000);
  setTimeout(() => loop(() => titan.sweepRent(), 600_000, "titan.rent"), 90_000);
  loop(() => titan.dailySummary(), 600_000, "titan.daily");
} else {
  log("warn", "JUPITER_API_KEY ausente: Hunter, paper e execução desligados");
}
if (!PAUSE_MARKET_RESEARCH) setTimeout(() => loop(() => market.prune(), 3_600_000, "market.prune"), 120_000);
// Smart Money agent (needs the dedicated RPC): discovery, profiling, real-time watch.
if (smart.stats.enabled && !PAUSE_MARKET_RESEARCH) {
  setTimeout(() => loop(() => smart.refreshWatchList(), 600_000, "smart.watch"), 30_000);
  // Top traders to copy: checked hourly, refreshed from the leaderboard about once a day.
  setTimeout(() => loop(() => smart.importLeaders(), 3_600_000, "smart.leaders"), 15_000);
  setTimeout(() => loop(() => smart.discover(), 1_800_000, "smart.discover"), 180_000);
  setTimeout(() => loop(() => smart.profile(), 1_200_000, "smart.profile"), 420_000);
} else if (smart.stats.enabled) {
  log("warn", "pesquisa Smart Money pausada temporariamente para aliviar o banco");
} else {
  log("warn", "Smart Money desligado por configuração ou sem SOLANA_RPC_URL dedicada");
}
// Sala Pump: study of the recorded history + coins whose pool is growing; entries only while the owner keeps the robot on; exits always protected.
if (pump) {
  await pumpAnalyst.init();
  // recoverInterrupted roda em ensurePumpWallet, quando a carteira da sala carregar.
  // Study first (72 h replay), then the hunt every 30 s on the monitored universe.
  if (!PAUSE_MARKET_RESEARCH) {
    setTimeout(() => void pump.refreshStudy(true).catch((e) => log("warn", "sala pump: estudo inicial falhou", { error: (e as Error).message })), 40_000);
    setTimeout(() => loop(() => pump.hunt(), 30_000, "pump.hunt"), 60_000);
  } else {
    log("warn", "novas entradas da Sala Pump e estudo histórico pausados; gerenciamento de posições e saídas continua ativo");
  }
  // Every 5 s: refresh Sala Pump equity, enforce global BRL milestones / 20% drawdown, and apply per-position stop/time exits.
  loop(() => pump.manage(), 5_000, "pump.manage");
  setTimeout(() => loop(() => pump.convertSol(), 60_000, "pump.convert"), 90_000);
  if (!PAUSE_MARKET_RESEARCH) setTimeout(() => loop(() => pump.pruneHistory(), 3_600_000, "pump.prune"), 300_000);
}
// First status note 2 min after start (agents warmed up), then every 10 min.
setTimeout(() => loop(statusNote, 600_000, "status.note"), 120_000);
// While OpenAI keeps failing (e.g. no credits), re-test every 5 min so the app shows when it is back.
setTimeout(() => loop(async () => { if (analyst.failing) await analyst.selfTest(); }, 300_000, "ai.retest"), 300_000);

/** Short reason shown in the app when OpenAI calls fail (e.g. no credits) instead of a misleading "ativo". */
function aiProblem(err: string | null): string {
  if (!err) return "sem respostas";
  if (/credits|insufficient_quota|billing/i.test(err)) return "sem créditos na OpenAI";
  if (/HTTP 401/.test(err)) return "chave da OpenAI inválida";
  if (/HTTP 429/.test(err)) return "limite de uso da OpenAI";
  return `falhando: ${err.slice(0, 80)}`;
}
