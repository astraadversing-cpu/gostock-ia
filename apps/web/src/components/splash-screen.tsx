"use client";

import { useEffect, useState } from "react";

/** How long the splash stays on screen when the app opens (owner request, dez/2026). */
const SHOW_MS = 4_000;
const FADE_MS = 450;

/**
 * Opening screen: animated crystal (base from Uiverse.io by Juanes200122) recoloured to the bot's neon green.
 * Rendered on the server too, so it covers the very first paint; it leaves after 4 s and is not shown again
 * on in-app navigation (only when the app is opened or reloaded).
 */
export function SplashScreen() {
  const [phase, setPhase] = useState<"show" | "fade" | "gone">("show");

  useEffect(() => {
    const t1 = setTimeout(() => setPhase("fade"), SHOW_MS);
    const t2 = setTimeout(() => setPhase("gone"), SHOW_MS + FADE_MS);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, []);

  if (phase === "gone") return null;

  return (
    <div className={`gs-splash ${phase === "fade" ? "gs-splash--out" : ""}`} role="status" aria-live="polite" aria-label="Carregando GoStock.IA">
      <div className="gs-splash__glow" />
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" className="gs-splash__crystal" aria-hidden="true">
        <defs>
          <linearGradient y2="100%" x2="10%" y1="0%" x1="0%" id="gs-grad-1">
            <stop offset="20%" stopColor="#0c1410" stopOpacity="1" />
            <stop offset="60%" stopColor="#1c2a20" stopOpacity="1" />
          </linearGradient>
          <linearGradient y2="100%" x2="0%" y1="-17%" x1="10%" id="gs-grad-2">
            <stop offset="20%" stopColor="#A8F02E" stopOpacity="0" />
            <stop offset="100%" stopColor="#A8F02E" stopOpacity="0.33" className="gs-splash__stop" />
          </linearGradient>
          <linearGradient y2="100%" x2="10%" y1="0%" x1="0%" id="gs-grad-3">
            <stop offset="20%" stopColor="#A8F02E" stopOpacity="0" />
            <stop offset="100%" stopColor="#A8F02E" stopOpacity="0.33" className="gs-splash__stop" />
          </linearGradient>
        </defs>
        <g>
          <polygon transform="rotate(45 100 100)" strokeWidth="1" stroke="#A8F02E" fill="none" points="70,70 148,50 130,130 50,150" className="gs-splash__bounce" />
          <polygon transform="rotate(45 100 100)" strokeWidth="1" stroke="#A8F02E" fill="none" points="70,70 148,50 130,130 50,150" className="gs-splash__bounce2" />
          <polygon transform="rotate(45 100 100)" fill="#1c2a20" points="70,70 150,50 130,130 50,150" />
          <polygon fill="url(#gs-grad-1)" points="100,70 150,100 100,130 50,100" />
          <polygon transform="translate(20, 31)" fill="#7FC31C" points="80,50 80,75 80,99 40,75" />
          <polygon transform="translate(20, 31)" fill="url(#gs-grad-2)" points="40,-40 80,-40 80,99 40,75" />
          <polygon transform="rotate(180 100 100) translate(20, 20)" fill="#A8F02E" points="80,50 80,75 80,99 40,75" />
          <polygon transform="rotate(0 100 100) translate(60, 20)" fill="url(#gs-grad-3)" points="40,-40 80,-40 80,85 40,110.2" />
          <polygon transform="rotate(45 100 100) translate(80, 95)" fill="#D9FF47" points="5,0 5,5 0,5 0,0" className="gs-splash__particle" />
          <polygon transform="rotate(45 100 100) translate(80, 55)" fill="#B8F548" points="6,0 6,6 0,6 0,0" className="gs-splash__particle" />
          <polygon transform="rotate(45 100 100) translate(70, 80)" fill="#ffffff" points="2,0 2,2 0,2 0,0" className="gs-splash__particle" />
          <polygon fill="#16221a" points="29.5,99.8 100,142 100,172 29.5,130" />
          <polygon transform="translate(50, 92)" fill="#0f1712" points="50,50 120.5,8 120.5,35 50,80" />
        </g>
      </svg>
      <p className="gs-splash__brand">
        GoStock<span>.IA</span>
      </p>
      <p className="gs-splash__hint">Iniciando o terminal…</p>
      <div className="gs-splash__bar">
        <span />
      </div>
    </div>
  );
}
