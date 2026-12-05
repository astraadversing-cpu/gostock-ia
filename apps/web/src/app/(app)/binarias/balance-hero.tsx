import type { ReactNode } from "react";

/** Candles (x, body top, body height, wick top, wick bottom, up?) for a 260×90 chart. Fixed shapes: only the animation moves. */
const CANDLES: [number, number, number, number, number, boolean][] = [
  [14, 52, 18, 44, 76, false],
  [38, 46, 16, 38, 68, true],
  [62, 40, 20, 30, 66, true],
  [86, 44, 14, 36, 64, false],
  [110, 34, 22, 24, 62, true],
  [134, 30, 16, 22, 52, true],
  [158, 36, 14, 28, 56, false],
  [182, 26, 20, 16, 52, true],
  [206, 20, 18, 12, 44, true],
  [230, 24, 14, 16, 46, false],
];
const LINE = "M14 62 L38 54 L62 50 L86 52 L110 45 L134 38 L158 43 L182 35 L206 28 L230 31 L250 22";

/**
 * Hero of the binary room: Deriv balance over a live-looking candle chart.
 * mode: "trading" (robot on, faster), "idle" (connected, robot off, slow and dim), "still" (not connected: no motion).
 */
export function BalanceHero({
  mode,
  balance,
  brl,
  accountLabel,
  status,
  children,
}: {
  mode: "trading" | "idle" | "still";
  balance: string;
  brl: string | null;
  accountLabel: string;
  status: { text: string; cls: string };
  children?: ReactNode;
}) {
  const up = mode === "trading" ? "#1fd17a" : "#A8F02E";
  const down = mode === "trading" ? "#ff6b7a" : "#5d6b50";
  const dim = mode === "still" ? 0.25 : mode === "idle" ? 0.55 : 0.9;
  return (
    <div className="panel relative overflow-hidden mb-4 p-5">
      <svg
        viewBox="0 0 260 90"
        preserveAspectRatio="xMaxYMid meet"
        aria-hidden="true"
        className={`absolute inset-y-0 right-0 h-full w-[68%] sm:w-[50%] ${mode === "trading" ? "" : mode === "idle" ? "bx-idle" : "bx-still"}`}
        style={{ opacity: dim, maskImage: "linear-gradient(to right, transparent, black 40%)", WebkitMaskImage: "linear-gradient(to right, transparent, black 40%)" }}
      >
        <defs>
          <linearGradient id="bx-scan-g" x1="0" x2="1">
            <stop offset="0" stopColor={up} stopOpacity="0" />
            <stop offset="1" stopColor={up} stopOpacity="0.35" />
          </linearGradient>
        </defs>
        {[22, 45, 68].map((y) => (
          <line key={y} x1="0" x2="260" y1={y} y2={y} stroke="#ffffff" strokeOpacity="0.05" strokeDasharray="2 4" />
        ))}
        {CANDLES.map(([x, top, h, wt, wb, isUp], i) => (
          <g key={x} className="bx-candle" style={{ animationDelay: `${-i * 0.37}s` }}>
            <line x1={x} x2={x} y1={wt} y2={wb} stroke={isUp ? up : down} strokeWidth="1.2" />
            <rect x={x - 5} y={top} width="10" height={h} rx="1.5" fill={isUp ? up : down} fillOpacity={isUp ? 0.85 : 0.6} />
          </g>
        ))}
        <path d={LINE} fill="none" stroke="#CFFF6B" strokeWidth="1.6" strokeLinejoin="round" className="bx-line" />
        <circle cx="250" cy="22" r="3" fill="#CFFF6B" className="bx-dot" />
        <rect x="0" y="0" width="22" height="90" fill="url(#bx-scan-g)" className="bx-scan" />
      </svg>

      <div className="relative">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="panel-title !mb-0">Saldo na Deriv</p>
          <span className={`chip !h-5 !text-[10px] ${status.cls}`}>
            <span className={`h-1.5 w-1.5 rounded-full bg-current ${mode === "still" ? "" : "animate-pulse"}`} />
            {status.text}
          </span>
        </div>
        <p className="mt-2 text-[34px] font-semibold tracking-tight font-mono">{balance}</p>
        <p className="text-[13px] text-muted mt-0.5 font-mono">{brl ?? "R$ indisponível"}</p>
        <p className="text-[12px] text-muted mt-1">{accountLabel}</p>
        {children}
      </div>
    </div>
  );
}
