"use client";

import { PushSetup } from "./push-setup";
import { useState } from "react";
import type { MotionLevel, SoundCategory, SoundCue, UiPrefs } from "@gostock/core";
import { Bell, LayoutDashboard, Sparkles, Volume2 } from "lucide-react";
import { useStatus } from "@/components/status-provider";
import { Panel } from "@/components/ui";
import { sound } from "@/lib/sound";

const CATEGORIES: { id: SoundCategory; label: string; hint: string }[] = [
  { id: "ui", label: "Interface", hint: "Toques e navegação" },
  { id: "trades", label: "Operações", hint: "Compra, venda e oportunidades" },
  { id: "profit", label: "Lucro realizado", hint: "Só vendas confirmadas com lucro" },
  { id: "risk", label: "Riscos", hint: "Alertas de risco e falhas" },
  { id: "system", label: "Sistema", hint: "Depósitos, saques, bot ligado e parado" },
];

const PREVIEWS: { cue: SoundCue; cat: SoundCategory; label: string }[] = [
  { cue: "deposit", cat: "system", label: "Depósito" },
  { cue: "buy", cat: "trades", label: "Compra" },
  { cue: "sell", cat: "trades", label: "Venda" },
  { cue: "profit_small", cat: "profit", label: "Lucro" },
  { cue: "profit_big", cat: "profit", label: "Lucro alto" },
  { cue: "loss", cat: "trades", label: "Perda" },
  { cue: "opportunity", cat: "trades", label: "Oportunidade" },
  { cue: "risk", cat: "risk", label: "Risco" },
  { cue: "bot_start", cat: "system", label: "Bot ligado" },
  { cue: "bot_stop", cat: "system", label: "Bot parado" },
];

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className="toggle" onClick={() => onChange(!on)} />;
}

function Row({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-4 py-2.5">
      <div className="flex-1 min-w-0">
        <p className="text-[13px]">{title}</p>
        {hint && <p className="text-[12px] text-muted">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

export function Preferences() {
  const { prefs, updatePrefs } = useStatus();
  const [perm, setPerm] = useState<NotificationPermission | "unsupported">(() =>
    typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported",
  );
  const s = prefs.sound;
  const setSound = (patch: Partial<UiPrefs["sound"]>) => updatePrefs({ sound: { ...s, ...patch } });

  const enableSound = async () => {
    const ok = await sound?.unlock();
    await setSound({ enabled: Boolean(ok) });
    if (ok) sound?.play("confirm", "ui");
  };

  return (
    <>
      <Panel title="Sound Experience" icon={Volume2} className="lg:col-span-2">
        {!s.enabled || !sound?.unlocked ? (
          <div className="flex flex-wrap items-center gap-3 mb-3">
            <p className="text-[13px] text-muted flex-1 min-w-48">
              {s.enabled ? "O navegador pausou o áudio desde a última visita. Toque para reativar." : "Os navegadores só liberam som depois de um toque seu."}
            </p>
            <button className="btn-primary" onClick={enableSound}>Ativar sons</button>
          </div>
        ) : (
          <Row title="Sons ativados" hint="Só eventos reais tocam som. Nenhum lucro simulado.">
            <Toggle on={s.enabled} onChange={(v) => setSound({ enabled: v })} label="Sons" />
          </Row>
        )}
        <Row title="Volume">
          <input type="range" min={0} max={1} step={0.05} value={s.volume} onChange={(e) => setSound({ volume: Number(e.target.value) })} className="w-40" aria-label="Volume" />
        </Row>
        <Row title="Ambiente" hint="Textura eletrônica grave e discreta enquanto o terminal está aberto">
          <Toggle on={s.ambient} onChange={(v) => setSound({ ambient: v })} label="Som ambiente" />
        </Row>
        <div className="border-t border-line/60 mt-2 pt-2">
          {CATEGORIES.map((c) => (
            <Row key={c.id} title={c.label} hint={c.hint}>
              <Toggle on={s.categories[c.id]} onChange={(v) => setSound({ categories: { ...s.categories, [c.id]: v } })} label={c.label} />
            </Row>
          ))}
        </div>
        <div className="border-t border-line/60 mt-2 pt-3">
          <p className="text-[12px] text-muted mb-2">Ouvir prévia (só aqui, não gera alerta):</p>
          <div className="flex flex-wrap gap-2">
            {PREVIEWS.map((p) => (
              <button key={p.cue} className="btn-ghost !border-line !h-8 !text-[12px]" onClick={() => sound?.play(p.cue, p.cat)} disabled={!s.enabled}>
                {p.label}
              </button>
            ))}
          </div>
        </div>
      </Panel>

      <div className="grid grid-cols-1 gap-4">
        <Panel title="Animações" icon={Sparkles}>
          <div className="seg" role="group" aria-label="Intensidade das animações">
            {(["full", "reduced", "off"] as MotionLevel[]).map((m) => (
              <button key={m} aria-pressed={prefs.motion === m} onClick={() => updatePrefs({ motion: m })}>
                {m === "full" ? "Completas" : m === "reduced" ? "Reduzidas" : "Desligadas"}
              </button>
            ))}
          </div>
          <p className="text-[12px] text-muted mt-2">O ajuste de redução de movimento do iPhone sempre é respeitado.</p>
        </Panel>

        <Panel title="Notificações" icon={Bell}>
          <Row title="Notificações do navegador" hint={perm === "unsupported" ? "No iPhone, funciona com o app instalado na tela inicial." : perm === "denied" ? "Bloqueadas nas configurações do navegador." : "Aparecem quando o terminal está em segundo plano."}>
            <Toggle
              on={prefs.notifications.browser && perm === "granted"}
              label="Notificações"
              onChange={async (v) => {
                if (v && perm !== "granted" && perm !== "unsupported") {
                  const p = await Notification.requestPermission();
                  setPerm(p);
                  if (p !== "granted") return;
                }
                await updatePrefs({ notifications: { browser: v } });
              }}
            />
          </Row>
          <PushSetup />
        </Panel>

        <Panel title="Painéis do Terminal" icon={LayoutDashboard}>
          {(
            [
              ["showCore", "AI Core"],
              ["showHealth", "System Health"],
              ["showIntegrations", "Integrações"],
              ["showAlerts", "Alertas"],
            ] as const
          ).map(([k, label]) => (
            <Row key={k} title={label}>
              <Toggle on={prefs.dashboard[k]} onChange={(v) => updatePrefs({ dashboard: { ...prefs.dashboard, [k]: v } })} label={label} />
            </Row>
          ))}
        </Panel>
      </div>
    </>
  );
}
