import type { CoreState, MotionLevel } from "@gostock/core";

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

/**
 * GoStock AI Core. Purely visual: the state comes from the backend heartbeat.
 * STOPPED never animates, so the core never suggests activity that is not happening.
 */
export function AICore({ state, motion = "full" }: { state: CoreState; motion?: MotionLevel }) {
  const c = COLORS[state];
  const active = state !== "STOPPED";
  const animate = active && motion !== "off";
  const fast = motion === "full" && (state === "SCANNING" || state === "ANALYZING" || state === "BUYING" || state === "SELLING");
  const burst = motion === "full" && (state === "BUYING" || state === "PROFIT" || state === "SELLING");
  return (
    <svg viewBox="0 0 200 200" className="w-40 h-40 sm:w-48 sm:h-48" role="img" aria-label={`GoStock AI Core: ${state}`}>
      <defs>
        <radialGradient id="core-glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={c} stopOpacity={active ? 0.55 : 0.12} />
          <stop offset="60%" stopColor={c} stopOpacity={active ? 0.08 : 0.02} />
          <stop offset="100%" stopColor={c} stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="100" cy="100" r="96" fill="url(#core-glow)" />
      {burst && <circle cx="100" cy="100" r="40" fill="none" stroke={c} strokeOpacity="0.6" className="core-burst" />}
      <circle cx="100" cy="100" r="86" fill="none" stroke={c} strokeOpacity="0.1" />
      <circle cx="100" cy="100" r="78" fill="none" stroke={c} strokeOpacity="0.18" />
      <g className={animate ? "core-orbit-rev" : undefined}>
        <circle cx="100" cy="100" r="68" fill="none" stroke={c} strokeOpacity="0.22" strokeDasharray="1 7" />
      </g>
      <circle cx="100" cy="100" r="60" fill="none" stroke={c} strokeOpacity="0.28" strokeDasharray="2 6" />
      {animate && (
        <g className={fast ? "core-orbit-fast" : "core-orbit"}>
          <circle cx="100" cy="22" r="3" fill={c} />
          <circle cx="178" cy="100" r="2" fill={c} fillOpacity="0.7" />
          <circle cx="45" cy="155" r="1.6" fill={c} fillOpacity="0.6" />
          <path d="M100 22 A78 78 0 0 1 178 100" fill="none" stroke={c} strokeOpacity="0.6" strokeWidth="1.5" strokeLinecap="round" />
        </g>
      )}
      {state === "ANALYZING" && animate && (
        <g className="core-orbit-fast" opacity="0.8">
          <path d="M100 52 A48 48 0 0 1 148 100" fill="none" stroke={c} strokeWidth="1" />
        </g>
      )}
      <circle cx="100" cy="100" r="30" fill={c} fillOpacity={active ? 0.22 : 0.06} stroke={c} strokeOpacity={active ? 0.8 : 0.35} className={animate ? "core-pulse" : undefined} />
      <circle cx="100" cy="100" r="12" fill={c} fillOpacity={active ? 0.95 : 0.35} />
    </svg>
  );
}
