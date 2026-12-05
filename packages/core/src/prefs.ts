// Owner UI preferences, stored in settings.ui_prefs (jsonb).

export type SoundCategory = "ui" | "trades" | "profit" | "risk" | "system";
export type MotionLevel = "full" | "reduced" | "off";
/** Sound played when a notification (alert) arrives. "classic" = one sound per event type. */
export type AlertTone = "classic" | "chime" | "coin" | "marimba" | "crystal" | "bubble" | "soft" | "harp";
export const ALERT_TONES: AlertTone[] = ["classic", "chime", "coin", "marimba", "crystal", "bubble", "soft", "harp"];

export interface UiPrefs {
  sound: {
    enabled: boolean;
    ambient: boolean;
    volume: number; // 0..1
    tone: AlertTone;
    categories: Record<SoundCategory, boolean>;
  };
  motion: MotionLevel;
  notifications: { browser: boolean };
  dashboard: { showCore: boolean; showHealth: boolean; showIntegrations: boolean; showAlerts: boolean };
}

export const DEFAULT_PREFS: UiPrefs = {
  sound: {
    enabled: false, // browsers require an explicit user gesture before audio
    ambient: false,
    volume: 0.6,
    tone: "classic",
    categories: { ui: true, trades: true, profit: true, risk: true, system: true },
  },
  motion: "full",
  notifications: { browser: false },
  dashboard: { showCore: true, showHealth: true, showIntegrations: true, showAlerts: true },
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Merge stored (possibly partial or malformed) prefs over defaults. Never throws. */
export function normalizePrefs(raw: unknown): UiPrefs {
  const r = isObj(raw) ? raw : {};
  const s = isObj(r.sound) ? r.sound : {};
  const cats = isObj(s.categories) ? s.categories : {};
  const n = isObj(r.notifications) ? r.notifications : {};
  const d = isObj(r.dashboard) ? r.dashboard : {};
  const bool = (v: unknown, dflt: boolean) => (typeof v === "boolean" ? v : dflt);
  const vol = typeof s.volume === "number" && Number.isFinite(s.volume) ? Math.min(1, Math.max(0, s.volume)) : DEFAULT_PREFS.sound.volume;
  const motion: MotionLevel = r.motion === "reduced" || r.motion === "off" || r.motion === "full" ? r.motion : DEFAULT_PREFS.motion;
  const dc = DEFAULT_PREFS.sound.categories;
  return {
    sound: {
      enabled: bool(s.enabled, DEFAULT_PREFS.sound.enabled),
      ambient: bool(s.ambient, DEFAULT_PREFS.sound.ambient),
      volume: vol,
      tone: ALERT_TONES.includes(s.tone as AlertTone) ? (s.tone as AlertTone) : DEFAULT_PREFS.sound.tone,
      categories: {
        ui: bool(cats.ui, dc.ui),
        trades: bool(cats.trades, dc.trades),
        profit: bool(cats.profit, dc.profit),
        risk: bool(cats.risk, dc.risk),
        system: bool(cats.system, dc.system),
      },
    },
    motion,
    notifications: { browser: bool(n.browser, DEFAULT_PREFS.notifications.browser) },
    dashboard: {
      showCore: bool(d.showCore, true),
      showHealth: bool(d.showHealth, true),
      showIntegrations: bool(d.showIntegrations, true),
      showAlerts: bool(d.showAlerts, true),
    },
  };
}

/** Sound cue for each real alert type. Unknown types fall back by level. */
export type SoundCue =
  | "tap"
  | "nav"
  | "confirm"
  | "deposit"
  | "withdraw"
  | "buy"
  | "sell"
  | "profit_small"
  | "profit_big"
  | "loss"
  | "opportunity"
  | "risk"
  | "bot_start"
  | "bot_stop";

const ALERT_CUES: Record<string, { cue: SoundCue; category: SoundCategory }> = {
  DEPOSIT_CONFIRMED: { cue: "deposit", category: "system" },
  WITHDRAWAL_REQUESTED: { cue: "withdraw", category: "system" },
  BUY_EXECUTED: { cue: "buy", category: "trades" },
  SELL_EXECUTED: { cue: "sell", category: "trades" },
  PROFIT_REALIZED: { cue: "profit_small", category: "profit" },
  LOSS_REALIZED: { cue: "loss", category: "trades" },
  OPPORTUNITY_FOUND: { cue: "opportunity", category: "trades" },
  RISK_CRITICAL: { cue: "risk", category: "risk" },
  CAPITAL_PROTECTION: { cue: "risk", category: "risk" },
  EXECUTION_FAILED: { cue: "risk", category: "risk" },
  EMERGENCY_EXIT: { cue: "risk", category: "risk" },
  BOT_STARTED: { cue: "bot_start", category: "system" },
  BOT_STOPPED: { cue: "bot_stop", category: "system" },
  // Simulated trades get a neutral tap, never the profit/loss sounds of real executions.
  PAPER_BUY: { cue: "tap", category: "trades" },
  PAPER_SELL: { cue: "tap", category: "trades" },
  PAPER_PARTIAL: { cue: "tap", category: "trades" },
  APPROVAL_REQUIRED: { cue: "opportunity", category: "trades" },
  WITHDRAWAL_SENT: { cue: "withdraw", category: "system" },
  // Opções binárias (Deriv)
  BINARY_BUY: { cue: "buy", category: "trades" },
  BINARY_WIN: { cue: "profit_small", category: "profit" },
  BINARY_LOSS: { cue: "loss", category: "trades" },
  BINARY_PAUSED: { cue: "risk", category: "risk" },
};

export function cueForAlert(alert: { type: string; level: string; data?: Record<string, unknown> | null }): { cue: SoundCue; category: SoundCategory } {
  const known = ALERT_CUES[alert.type];
  if (known) {
    // A realized profit above US$ 25 gets the stronger cue. Only realized values, never unrealized.
    if (known.cue === "profit_small" && typeof alert.data?.realized_usd === "number" && alert.data.realized_usd >= 25) {
      return { cue: "profit_big", category: "profit" };
    }
    return known;
  }
  if (alert.level === "critical" || alert.level === "warning") return { cue: "risk", category: "risk" };
  return { cue: "confirm", category: "system" };
}
