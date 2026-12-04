"use client";

import { AGENTS, type AgentDef } from "./agents";
import { useStatus } from "@/components/status-provider";



export function AgentNetwork() {
  const { data, online, prefs } = useStatus();
  const modules = data?.heartbeat?.info?.modules ?? {};
  const isOn = (a: AgentDef) => online && a.module != null && Boolean(modules[a.module]);
  const coreOn = online && AGENTS.some(isOn);
  const animate = prefs.motion !== "off";
  const cx = 360;
  const cy = 230;
  const r = 175;
  const pos = AGENTS.map((_, i) => {
    const a = (i / AGENTS.length) * Math.PI * 2 - Math.PI / 2;
    return { x: cx + Math.cos(a) * r * 1.35, y: cy + Math.sin(a) * r };
  });

  return (
    <div>
      <svg viewBox="0 0 720 460" className="w-full h-auto" role="img" aria-label="Rede de agentes TITAN">
        {AGENTS.map((a, i) => (
          <line key={a.id} x1={cx} y1={cy} x2={pos[i].x} y2={pos[i].y} stroke={isOn(a) ? "#B8F548" : "#222834"} strokeWidth={isOn(a) ? 1.4 : 1} strokeDasharray={isOn(a) ? undefined : "3 5"} />
        ))}
        {AGENTS.map((a, i) =>
          isOn(a) && animate ? (
            <circle key={`p-${a.id}`} r="2.5" fill="#CFFF6B">
              <animateMotion dur={`${2 + (i % 3)}s`} repeatCount="indefinite" path={`M${pos[i].x},${pos[i].y} L${cx},${cy}`} />
            </circle>
          ) : null,
        )}
        <g>
          <circle cx={cx} cy={cy} r="46" fill={coreOn ? "rgba(168, 240, 46,0.16)" : "rgba(58,66,82,0.12)"} stroke={coreOn ? "#A8F02E" : "#3a4252"} strokeWidth="1.5" />
          <text x={cx} y={cy - 2} textAnchor="middle" fill="#e8ecf3" fontSize="14" fontWeight="600">TITAN</text>
          <text x={cx} y={cy + 16} textAnchor="middle" fill="#8a93a6" fontSize="11">{coreOn ? "orquestrando" : "inativo"}</text>
        </g>
        {AGENTS.map((a, i) => {
          const on = isOn(a);
          return (
            <g key={a.id}>
              <rect x={pos[i].x - 62} y={pos[i].y - 22} width="124" height="44" rx="10" fill="#101319" stroke={on ? "#A8F02E" : "#222834"} />
              <text x={pos[i].x} y={pos[i].y - 3} textAnchor="middle" fill={on ? "#e8ecf3" : "#8a93a6"} fontSize="12" fontWeight="600">{a.name}</text>
              <text x={pos[i].x} y={pos[i].y + 13} textAnchor="middle" fill={on ? "#1fd17a" : "#5c6577"} fontSize="10">{on ? "ativo" : `etapa ${a.stage}`}</text>
            </g>
          );
        })}
      </svg>
      <p className="text-[12px] text-muted mt-2">
        Linhas tracejadas e &quot;etapa N&quot; indicam agentes ainda não instalados no motor. A rede só mostra atividade quando o worker reporta o módulo ligado.
      </p>
    </div>
  );
}
