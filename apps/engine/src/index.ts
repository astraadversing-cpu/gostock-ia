// GoStock.IA engine — persistent worker (runs on Railway, never on Vercel).
// Stage 1: heartbeat, command processing (STOP_BOT), integration presence report.
// Trading modules are reported as NOT installed until they exist, so the UI cannot show fake activity.

import { createClient } from "@supabase/supabase-js";
import { HEARTBEAT_INTERVAL_MS, INTEGRATIONS, type IntegrationId, type WorkerInfo } from "@gostock/core";
import { decideCommand, type CommandRow, type SettingsRow } from "./commands.ts";
import { MarketCollector } from "./market.ts";
import { Analyst } from "./ai.ts";
import { Jupiter } from "./jupiter.ts";
import { Titan } from "./titan.ts";

const VERSION = "0.3.1";
const WORKER_ID = process.env.WORKER_ID ?? "engine-1";
const COMMAND_POLL_MS = 2_000;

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
});

const startedAt = new Date();
const market = new MarketCollector(supabase, (level, msg, extra) => log(level, msg, extra));
const jupiter = process.env.JUPITER_API_KEY ? new Jupiter(process.env.JUPITER_API_KEY) : null;
const analyst = new Analyst(process.env.OPENAI_API_KEY);
const titan = jupiter ? new Titan(supabase, jupiter, analyst, (level, msg, extra) => log(level, msg, extra)) : null;
let lastError: string | null = null;
let stopping = false;

const modules: WorkerInfo["modules"] = {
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
    executing_orders: 0,
    protecting: false,
    last_error: lastError,
    hunter: titan ? { ...titan.stats, ai_model: analyst.model, ai_status: analyst.enabled ? "ativo" : analyst.disabledReason } : undefined,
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
    log("error", "falha ao gravar heartbeat", { error: error.message });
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
    log("error", "falha ao ler comandos", { error: error.message });
    return;
  }
  for (const cmd of (cmds ?? []) as CommandRow[]) {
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

function loop(fn: () => Promise<void>, everyMs: number, name: string) {
  const run = async () => {
    if (stopping) return;
    try {
      await fn();
    } catch (e) {
      lastError = `${name}: ${(e as Error).message}`;
      log("error", `erro no ciclo ${name}`, { error: (e as Error).message });
    }
    if (!stopping) setTimeout(run, everyMs);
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
  log("error", "promise rejeitada sem tratamento", { error: String(e) });
});

log("info", "GoStock.IA engine iniciando", { version: VERSION });
await beat("starting");
loop(() => beat("running"), HEARTBEAT_INTERVAL_MS, "heartbeat");
loop(processCommands, COMMAND_POLL_MS, "commands");
// Stage 3: market data (public sources only, no trading)
loop(() => market.discover(), 60_000, "market.discover");
setTimeout(() => loop(() => market.snapshot(), 60_000, "market.snapshot"), 15_000);
setTimeout(() => loop(() => market.checkRisk(), 20_000, "market.risk"), 30_000);
loop(() => market.flushSourceStats([analyst.source, ...(jupiter ? [jupiter.source] : [])]), 30_000, "market.sources");
// Stage 4: Hunter + paper trading (only when the owner turns the bot on, mode paper)
await analyst.init();
modules.ai = analyst.enabled;
log("info", "analista de IA", { model: analyst.model, status: analyst.disabledReason ?? "ativo" });
if (titan && jupiter) {
  // Health probe: quote US$ 1 → SOL every 10 min so the Jupiter key is proven even with no candidates.
  loop(async () => {
    try {
      const q = await jupiter.buyQuote("So11111111111111111111111111111111111111112", 1);
      log("info", "jupiter ok", { lamports_por_usd: q.outAmount, router: q.router });
    } catch (e) {
      log("warn", "jupiter indisponível", { error: (e as Error).message });
    }
  }, 600_000, "jupiter.health");
  setTimeout(() => loop(() => titan.hunt(), 60_000, "titan.hunt"), 45_000);
  loop(() => titan.manage(), 30_000, "titan.manage");
} else {
  log("warn", "JUPITER_API_KEY ausente: Hunter e paper trading desligados");
}
setTimeout(() => loop(() => market.prune(), 3_600_000, "market.prune"), 120_000);
