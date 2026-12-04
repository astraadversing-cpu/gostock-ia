import type { CommandType, TradingMode, WorkerInfo } from "@gostock/core";
import { allowedModes } from "@gostock/core";

export interface CommandRow {
  id: string;
  user_id: string;
  type: CommandType;
  payload: Record<string, unknown>;
}

export interface SettingsRow {
  user_id: string;
  mode: TradingMode;
  trading_enabled: boolean;
  real_trading_unlocked: boolean;
}

export type CommandOutcome =
  | { ok: true; settingsPatch?: Partial<SettingsRow>; alert?: { level: "info" | "success" | "warning" | "critical"; type: string; title: string; body: string }; message: string }
  | { ok: false; message: string };

/**
 * Pure decision for a command. The engine applies the returned patch.
 * STOP_BOT is always accepted and never liquidates positions.
 */
export function decideCommand(cmd: CommandRow, settings: SettingsRow, modules: WorkerInfo["modules"]): CommandOutcome {
  switch (cmd.type) {
    case "STOP_BOT":
      return {
        ok: true,
        settingsPatch: { trading_enabled: false },
        alert: {
          level: "warning",
          type: "BOT_STOPPED",
          title: "BOT INTERROMPIDO",
          body: "Novas entradas bloqueadas. Posições abertas continuam protegidas e aguardam sua decisão.",
        },
        message: "Novas entradas bloqueadas no motor.",
      };
    case "START_BOT": {
      const modes = allowedModes({ realTradingUnlocked: settings.real_trading_unlocked, modules });
      if (!modes.includes(settings.mode)) {
        return { ok: false, message: `Modo ${settings.mode} indisponível nesta versão do motor (Hunter ainda não instalado).` };
      }
      return {
        ok: true,
        settingsPatch: { trading_enabled: true },
        alert: { level: "info", type: "BOT_STARTED", title: "BOT ONLINE", body: `Motor liberado em modo ${settings.mode}.` },
        message: "Motor liberado.",
      };
    }
    case "SET_MODE": {
      const target = cmd.payload?.mode as TradingMode | undefined;
      const modes = allowedModes({ realTradingUnlocked: settings.real_trading_unlocked, modules });
      if (!target || !modes.includes(target)) {
        return { ok: false, message: `Modo ${String(target)} bloqueado: requisitos da etapa ainda não cumpridos.` };
      }
      return { ok: true, settingsPatch: { mode: target, trading_enabled: false }, message: `Modo alterado para ${target}; motor parado até nova liberação.` };
    }
    case "CLOSE_POSITION":
    case "CLOSE_ALL":
      if (!modules?.execution) return { ok: false, message: "Execução ainda não instalada; não há posições reais." };
      return { ok: false, message: "Encerramento será tratado pelo módulo de execução." };
    default:
      return { ok: false, message: "Comando desconhecido." };
  }
}
