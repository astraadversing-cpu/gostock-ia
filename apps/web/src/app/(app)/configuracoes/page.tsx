import { Gauge } from "lucide-react";
import { PageHeader, Panel } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { LimitsForm, type LimitField } from "./limits-form";
import { Preferences } from "./preferences";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const supabase = await createSupabaseServer();
  const { data: s } = await supabase
    .from("settings")
    .select("max_exposure_pct,position_size_pct,max_per_trade_usd,max_loss_per_trade_usd,max_daily_loss_usd,max_drawdown_pct,max_open_positions,max_slippage_bps,min_operational_capital_usd,paper_capital_usd")
    .single();

  const n = (k: string) => Number((s as Record<string, unknown> | null)?.[k] ?? 0);
  const fields: LimitField[] = [
    { key: "position_size_pct", label: "Tamanho por oportunidade", unit: "% do disponível", value: n("position_size_pct"), hint: "Ex.: 50 testa posições de metade do capital, sempre limitadas pelos itens abaixo." },
    { key: "max_per_trade_usd", label: "Valor máximo por operação", unit: "US$", value: n("max_per_trade_usd") },
    { key: "max_loss_per_trade_usd", label: "Perda máxima por operação", unit: "US$", value: n("max_loss_per_trade_usd"), hint: "Define o tamanho: perda no stop nunca passa deste valor." },
    { key: "max_daily_loss_usd", label: "Perda máxima diária", unit: "US$", value: n("max_daily_loss_usd"), hint: "Atingida, novas entradas param até a meia-noite." },
    { key: "max_drawdown_pct", label: "Limite de drawdown", unit: "%", value: n("max_drawdown_pct") },
    { key: "max_exposure_pct", label: "Exposição máxima", unit: "% do patrimônio", value: n("max_exposure_pct") },
    { key: "max_open_positions", label: "Posições simultâneas", unit: "nº", value: n("max_open_positions"), step: "1" },
    { key: "max_slippage_bps", label: "Slippage máximo", unit: "bps, 100 = 1%", value: n("max_slippage_bps"), step: "1" },
    { key: "min_operational_capital_usd", label: "Capital mínimo operacional", unit: "US$", value: n("min_operational_capital_usd") },
    { key: "paper_capital_usd", label: "Capital simulado (Paper)", unit: "US$", value: n("paper_capital_usd"), hint: "Só para a simulação. Não é dinheiro real." },
  ];

  return (
    <>
      <PageHeader title="Ajustes" subtitle="Preferências salvas no servidor e aplicadas em qualquer aparelho." />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Preferences />
        <Panel title="Limites de risco" icon={Gauge} className="lg:col-span-3">
          <p className="text-[12px] text-muted mb-4">
            O tamanho de cada posição é o menor entre: o percentual do disponível, o valor máximo, 2% da liquidez do pool e o valor cuja perda no stop é a perda máxima por operação. A IA e o motor nunca alteram estes limites.
          </p>
          <LimitsForm fields={fields} />
        </Panel>
      </div>
    </>
  );
}
