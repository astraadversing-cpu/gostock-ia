"use client";

import { useEffect, useMemo, useState } from "react";
import { Brain, Trophy } from "lucide-react";
import { useStatus } from "@/components/status-provider";
import { Panel } from "@/components/ui";

const W = 640;
const H = 260;
const PAD = { l: 8, r: 64, t: 14, b: 22 };

const LINE_STYLE: Record<string, { color: string; dash: string }> = {
  support: { color: "#1fd17a", dash: "6 5" },
  resistance: { color: "#ff6b7a", dash: "6 5" },
  trend: { color: "#CFFF6B", dash: "0" },
  level: { color: "#5ab0ff", dash: "3 4" },
};

const STATUS_CHIP: Record<string, string> = {
  mantida: "text-[#1fd17a] border-[#1fd17a]/40",
  testando: "text-[#5ab0ff] border-[#5ab0ff]/40",
  observando: "text-[#f5c46b] border-[#f5c46b]/40",
  descartada: "text-muted border-line line-through",
};

/** Types the analyst's thought out, character by character, whenever it changes. */
function useTyped(text: string | null) {
  const [n, setN] = useState(0);
  useEffect(() => {
    setN(0);
    if (!text) return;
    const reduce = document.documentElement.dataset.motion === "off";
    if (reduce) return setN(text.length);
    const t = setInterval(() => setN((v) => (v >= text.length ? (clearInterval(t), v) : v + 2)), 18);
    return () => clearInterval(t);
  }, [text]);
  return text ? text.slice(0, n) : "";
}

export function TraderDesk() {
  const { data, now } = useStatus();
  const b = data?.heartbeat?.info?.binary;
  const desk = b?.desk ?? null;
  const board = b?.board ?? [];
  const typed = useTyped(desk?.thought ?? null);

  const view = useMemo(() => {
    if (!desk?.candles?.length) return null;
    const cs = desk.candles;
    const t0 = cs[0]![0];
    const lastT = cs[cs.length - 1]![0];
    const tEnd = Math.max(lastT + 60, desk.entry ? desk.entry.expiry + 30 : 0);
    let lo = Math.min(...cs.map((c) => c[3]));
    let hi = Math.max(...cs.map((c) => c[2]));
    for (const l of desk.lines) for (const p of [l.from[1], l.to[1]]) if (Number.isFinite(p)) (lo = Math.min(lo, p)), (hi = Math.max(hi, p));
    if (desk.entry) (lo = Math.min(lo, desk.entry.spot)), (hi = Math.max(hi, desk.entry.spot));
    const span = hi - lo || 1;
    lo -= span * 0.06;
    hi += span * 0.06;
    const x = (t: number) => PAD.l + ((t - t0) / (tEnd - t0)) * (W - PAD.l - PAD.r);
    const y = (p: number) => PAD.t + (1 - (p - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
    const cw = Math.max(2, ((W - PAD.l - PAD.r) / ((tEnd - t0) / 60)) * 0.62);
    return { cs, x, y, cw, lo, hi, last: cs[cs.length - 1]! };
  }, [desk]);

  const linesKey = JSON.stringify(desk?.lines ?? []);
  const nowS = Math.floor(now / 1000);
  const entry = desk?.entry ?? null;
  const left = entry ? Math.max(0, entry.expiry - nowS) : 0;
  const winning = entry && view ? (entry.dir === "CALL" ? view.last[4] > entry.spot : view.last[4] < entry.spot) : null;
  const recent = desk?.last_result && now - Date.parse(desk.last_result.at) < 90_000 ? desk.last_result : null;
  const fmt = (v: number) => v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  return (
    <Panel title="Mesa do trader" icon={Brain} className="mb-4">
      {!view ? (
        <p className="text-[13px] text-muted">O gráfico ao vivo aparece aqui assim que a Deriv estiver conectada.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 mb-2 text-[12px]">
            <span className="font-mono text-muted">{desk!.symbol} · 1 min</span>
            {desk!.strategy && (
              <span className="chip !h-6 text-[#CFFF6B] border-[#A8F02E]/40">
                {desk!.strategy} · {desk!.mode === "contra" ? "contra o algoritmo" : "a favor do algoritmo"}
              </span>
            )}
            {entry && (
              <span className={`chip !h-6 ${winning ? "text-[#1fd17a] border-[#1fd17a]/40" : "text-[#ff6b7a] border-[#ff6b7a]/40"}`}>
                {entry.dir === "CALL" ? "SOBE ↑" : "DESCE ↓"} · {winning ? "ganhando" : "perdendo"} · {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
              </span>
            )}
            {recent && !entry && (
              <span className={`chip !h-6 bx-pop ${recent.won ? "text-[#1fd17a] border-[#1fd17a]/50" : "text-[#ff6b7a] border-[#ff6b7a]/50"}`}>
                {recent.won ? `ACERTOU +${fmt(recent.profit)}` : `ERROU −${fmt(Math.abs(recent.profit))}`}
              </span>
            )}
          </div>

          <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto rounded-lg bg-black/30 border border-line/60" role="img" aria-label="Gráfico ao vivo com as linhas do analista">
            {[0.25, 0.5, 0.75].map((k) => (
              <line key={k} x1={PAD.l} x2={W - PAD.r} y1={PAD.t + k * (H - PAD.t - PAD.b)} y2={PAD.t + k * (H - PAD.t - PAD.b)} stroke="#fff" strokeOpacity="0.05" />
            ))}
            {view.cs.map(([t, o, h, l, c]) => {
              const up = c >= o;
              const col = up ? "#1fd17a" : "#ff6b7a";
              const cx = view.x(t);
              return (
                <g key={t}>
                  <line x1={cx} x2={cx} y1={view.y(h)} y2={view.y(l)} stroke={col} strokeOpacity="0.8" />
                  <rect x={cx - view.cw / 2} y={view.y(Math.max(o, c))} width={view.cw} height={Math.max(1, Math.abs(view.y(o) - view.y(c)))} fill={col} fillOpacity={up ? 0.85 : 0.7} rx="1" />
                </g>
              );
            })}

            {/* The analyst's drawings: re-drawn (animated) whenever they change. */}
            <g key={linesKey}>
              {(desk!.lines ?? []).map((ln, i) => {
                const st = LINE_STYLE[ln.kind] ?? LINE_STYLE.level!;
                const x1 = view.x(ln.from[0]);
                const x2 = Math.max(view.x(ln.to[0]), view.x(view.last[0]) + view.cw);
                const slope = ln.to[0] !== ln.from[0] ? (ln.to[1] - ln.from[1]) / (ln.to[0] - ln.from[0]) : 0;
                const y2p = ln.from[1] + slope * ((x2 === view.x(ln.to[0]) ? ln.to[0] : view.last[0] + 30) - ln.from[0]);
                return (
                  <g key={i}>
                    <line x1={x1} y1={view.y(ln.from[1])} x2={x2} y2={view.y(y2p)} stroke={st.color} strokeWidth="1.6" strokeDasharray={st.dash === "0" ? undefined : st.dash} className="bx-trace" style={{ animationDelay: `${i * 0.25}s` }} />
                    <text x={x2 + 4} y={view.y(y2p) + 3} fill={st.color} fontSize="10" className="bx-fade-in" style={{ animationDelay: `${0.6 + i * 0.25}s` }}>
                      {ln.label}
                    </text>
                  </g>
                );
              })}
            </g>

            {/* Last price */}
            <line x1={PAD.l} x2={W - PAD.r} y1={view.y(view.last[4])} y2={view.y(view.last[4])} stroke="#CFFF6B" strokeOpacity="0.35" strokeDasharray="2 3" />
            <rect x={W - PAD.r + 2} y={view.y(view.last[4]) - 8} width={PAD.r - 4} height="16" rx="3" fill="#A8F02E" />
            <text x={W - PAD.r + 6} y={view.y(view.last[4]) + 4} fontSize="10" fill="#040705" fontWeight="600">
              {view.last[4].toFixed(2)}
            </text>

            {/* Open contract: entry, target line to expiry, and the time left */}
            {entry && (
              <g>
                <line x1={view.x(entry.epoch)} x2={view.x(entry.expiry)} y1={view.y(entry.spot)} y2={view.y(entry.spot)} stroke={entry.dir === "CALL" ? "#1fd17a" : "#ff6b7a"} strokeWidth="1.5" strokeDasharray="5 4" />
                <line x1={view.x(entry.expiry)} x2={view.x(entry.expiry)} y1={PAD.t} y2={H - PAD.b} stroke="#fff" strokeOpacity="0.35" strokeDasharray="3 4" />
                <text x={view.x(entry.expiry) - 2} y={H - 6} fontSize="10" fill="#fff" fillOpacity="0.6" textAnchor="end">
                  vencimento
                </text>
                <circle cx={view.x(entry.epoch)} cy={view.y(entry.spot)} r="5" fill={entry.dir === "CALL" ? "#1fd17a" : "#ff6b7a"} className="bx-dot" />
                <text x={view.x(entry.epoch)} y={view.y(entry.spot) + (entry.dir === "CALL" ? 18 : -10)} fontSize="13" fill={entry.dir === "CALL" ? "#1fd17a" : "#ff6b7a"} textAnchor="middle" fontWeight="700">
                  {entry.dir === "CALL" ? "▲" : "▼"}
                </text>
              </g>
            )}
          </svg>

          <div className="mt-3 rounded-lg border border-line/70 bg-graphite-2/40 p-3">
            <p className="text-[11px] uppercase tracking-[0.12em] text-muted mb-1">Pensamento do analista</p>
            <p className="text-[13px] min-h-[1.5em]">
              {typed || <span className="text-muted">Lendo o gráfico…</span>}
              {desk!.thought && typed.length < desk!.thought.length && <span className="inline-block w-1.5 h-3.5 bg-[#CFFF6B] ml-0.5 align-middle animate-pulse" />}
            </p>
          </div>

          {board.length > 0 && (
            <div className="mt-4">
              <p className="flex items-center gap-1.5 text-[11px] uppercase tracking-[0.12em] text-muted mb-2">
                <Trophy size={12} /> Placar das estratégias (últimas 30 de cada)
              </p>
              <div className="overflow-x-auto">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th className="text-left">Estratégia</th>
                      <th className="text-right">Acertos</th>
                      <th className="text-right">Resultado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...board]
                      .sort((a, z) => (z.n ? z.wins / z.n : -1) - (a.n ? a.wins / a.n : -1) || z.profit - a.profit)
                      .map((r) => (
                        <tr key={r.arm} className={desk?.strategy === r.name && desk?.mode === r.mode ? "bg-[#A8F02E]/5" : ""}>
                          <td>
                            <span className="block leading-tight">{r.name}</span>
                            <span className={`text-[11px] ${r.mode === "contra" ? "text-[#f5c46b]" : "text-[#5ab0ff]"}`}>{r.mode === "contra" ? "contra o padrão" : "a favor"}</span>
                          </td>
                          <td className="text-right font-mono whitespace-nowrap">{r.n ? `${r.wins}/${r.n}` : "—"}{r.n ? <span className="block text-[11px] text-muted">{Math.round((r.wins / r.n) * 100)}%</span> : null}</td>
                          <td className={`text-right font-mono whitespace-nowrap ${r.profit > 0 ? "text-[#1fd17a]" : r.profit < 0 ? "text-[#ff6b7a]" : "text-muted"}`}>
                            {r.n ? `${r.profit > 0 ? "+" : r.profit < 0 ? "−" : ""}${fmt(Math.abs(r.profit))}` : "—"}
                            <span className={`block text-[11px] font-sans ${STATUS_CHIP[r.status]?.split(" ")[0] ?? "text-muted"} ${r.status === "descartada" ? "line-through" : ""}`}>{r.status}</span>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
