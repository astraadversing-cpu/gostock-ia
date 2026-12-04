import { Gauge } from "lucide-react";
import { PageHeader, Panel, Stage } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { Preferences } from "./preferences";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const supabase = await createSupabaseServer();
  const { data: s } = await supabase
    .from("settings")
    .select("max_exposure_pct,position_size_pct,max_per_trade_usd,max_loss_per_trade_usd,max_daily_loss_usd,max_drawdown_pct,max_open_positions,max_slippage_bps,min_operational_capital_usd")
    .single();

  const limits: [string, string][] = s
    ? [
        ["Exposição máxima", `${s.max_exposure_pct}% do capital`],
        ["Tamanho por oportunidade", `${s.position_size_pct}% do disponível`],
        ["Valor máximo por operação", `US$ ${s.max_per_trade_usd}`],
        ["Perda máxima por operação", `US$ ${s.max_loss_per_trade_usd}`],
        ["Perda máxima diária", `US$ ${s.max_daily_loss_usd}`],
        ["Limite de drawdown", `${s.max_drawdown_pct}%`],
        ["Posições simultâneas", `${s.max_open_positions}`],
        ["Slippage máximo", `${(s.max_slippage_bps / 100).toFixed(1)}%`],
        ["Capital mínimo operacional", `US$ ${s.min_operational_capital_usd}`],
      ]
    : [];

  return (
    <>
      <PageHeader title="Ajustes" subtitle="Preferências salvas no servidor e aplicadas em qualquer aparelho." />
      <div className="grid gap-4 lg:grid-cols-3">
        <Preferences />
        <Panel title="Limites de risco" icon={Gauge} className="lg:col-span-3" action={<Stage n={4} />}>
          <dl className="grid sm:grid-cols-3 gap-x-6 gap-y-2 text-[13px]">
            {limits.map(([k, v]) => (
              <div key={k} className="flex justify-between border-b border-line/50 py-1.5">
                <dt className="text-muted">{k}</dt>
                <dd className="font-mono">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="text-[12px] text-muted mt-3">Valores padrão, conservadores. A edição (com senha e 2FA, registrada na auditoria) chega junto com o motor de risco na etapa 4.</p>
        </Panel>
      </div>
    </>
  );
}
