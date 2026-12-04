import type { CoreState } from "@gostock/core";

const COLORS: Record<CoreState, string> = {
  IDLE: "#347EFF",
  SCANNING: "#347EFF",
  ANALYZING: "#5b95ff",
  BUYING: "#176BFF",
  HOLDING: "#347EFF",
  PROFIT: "#1fd17a",
  SELLING: "#347EFF",
  WARNING: "#f5a524",
  STOPPED: "#3a4252",
};

/** Visual only. The state comes from the backend; nothing here animates on a timer of its own when stopped. */
export function AICore({ state }: { state: CoreState }) {
  const c = COLORS[state];
  const active = state !== "STOPPED";
  const fast = state === "SCANNING" || state === "ANALYZING" || state === "BUYING" || state === "SELLING";
  return (
    <svg viewBox="0 0 200 200" className="w-40 h-40 sm:w-48 sm:h-48" role="img" aria-label={`AI Core: ${state}`}>
      <defs>
        <radialGradient id="core-glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={c} stopOpacity={active ? 0.55 : 0.15} />
          <stop offset="60%" stopColor={c} stopOpacity={active ? 0.08 : 0.03} />
          <stop offset="100%" stopColor={c} stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="100" cy="100" r="96" fill="url(#core-glow)" />
      <circle cx="100" cy="100" r="78" fill="none" stroke={c} strokeOpacity="0.18" />
      <circle cx="100" cy="100" r="60" fill="none" stroke={c} strokeOpacity="0.28" strokeDasharray="2 6" />
      {active && (
        <g className={fast ? "core-orbit-fast" : "core-orbit"}>
          <circle cx="100" cy="22" r="3" fill={c} />
          <circle cx="178" cy="100" r="2" fill={c} fillOpacity="0.7" />
          <path d="M100 22 A78 78 0 0 1 178 100" fill="none" stroke={c} strokeOpacity="0.6" strokeWidth="1.5" />
        </g>
      )}
      <circle cx="100" cy="100" r="30" fill={c} fillOpacity={active ? 0.22 : 0.08} stroke={c} strokeOpacity="0.8" className={active ? "core-pulse" : undefined} />
      <circle cx="100" cy="100" r="12" fill={c} fillOpacity={active ? 0.95 : 0.4} />
    </svg>
  );
}
