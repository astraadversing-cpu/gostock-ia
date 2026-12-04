import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ExternalLink, LineChart, ShieldAlert } from "lucide-react";
import { isSolanaAddress } from "@gostock/core";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, timeAgo } from "@/components/ui";
import { age, buyRatio, pct, pctTone, price, usd } from "@/lib/format";
import { createSupabaseServer } from "@/lib/supabase/server";
import { PriceChart } from "./price-chart";

export const dynamic = "force-dynamic";

export default async function TokenPage({ params }: { params: Promise<{ mint: string }> }) {
  const { mint } = await params;
  if (!isSolanaAddress(mint)) notFound();
  const supabase = await createSupabaseServer();
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const [{ data: t }, { data: points }] = await Promise.all([
    supabase.from("tokens").select("*").eq("mint", mint).maybeSingle(),
    supabase.from("market_snapshots").select("ts,price_usd,volume_m5,buys_m5,sells_m5").eq("mint", mint).gte("ts", since).order("ts", { ascending: true }).limit(1500),
  ]);
  if (!t) notFound();
  const now = Date.now();
  const ratio = buyRatio(t.buys_m5, t.sells_m5);
  const flags = (Array.isArray(t.risk_flags) ? t.risk_flags : []) as { name: string; level: string; value: string | null }[];

  const stats: [string, React.ReactNode][] = [
    ["Preço", <span key="p" className="font-mono">{price(t.price_usd)}</span>],
    ["Variação 5m", <span key="5" className={`font-mono ${pctTone(t.change_m5)}`}>{pct(t.change_m5)}</span>],
    ["Variação 1h", <span key="1" className={`font-mono ${pctTone(t.change_h1)}`}>{pct(t.change_h1)}</span>],
    ["Variação 6h", <span key="6" className={`font-mono ${pctTone(t.change_h6)}`}>{pct(t.change_h6)}</span>],
    ["Variação 24h", <span key="24" className={`font-mono ${pctTone(t.change_h24)}`}>{pct(t.change_h24)}</span>],
    ["Liquidez", <span key="l" className="font-mono">{usd(t.liquidity_usd)}</span>],
    ["Volume 1h", <span key="v1" className="font-mono">{usd(t.volume_h1)}</span>],
    ["Volume 24h", <span key="v24" className="font-mono">{usd(t.volume_h24)}</span>],
    ["Market cap", <span key="mc" className="font-mono">{usd(t.market_cap_usd)}</span>],
    ["Compras/vendas 5m", <span key="bs" className="font-mono">{t.buys_m5 ?? "—"} / {t.sells_m5 ?? "—"}{ratio != null ? ` (${Math.round(ratio * 100)}% compras)` : ""}</span>],
    ["Compras/vendas 1h", <span key="bs1" className="font-mono">{t.buys_h1 ?? "—"} / {t.sells_h1 ?? "—"}</span>],
    ["Idade do par", <span key="a">{age(t.pair_created_at, now)}</span>],
  ];

  return (
    <>
      <AutoRefresh everyMs={60_000} />
      <Link href="/mercado" className="inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-ink mb-3">
        <ArrowLeft size={14} /> Market Radar
      </Link>
      <PageHeader title={t.symbol ?? mint.slice(0, 6)} subtitle={`${t.name ?? ""} · ${t.dex_id ?? "dex ?"} · atualizado ${timeAgo(t.snapshot_at, now)} via ${t.snapshot_source ?? "—"}`}>
        <a href={`https://dexscreener.com/solana/${t.pair_address ?? mint}`} target="_blank" rel="noopener noreferrer" className="btn-ghost !border-line inline-flex items-center gap-1.5">
          DexScreener <ExternalLink size={13} />
        </a>
        <a href={`https://rugcheck.xyz/tokens/${mint}`} target="_blank" rel="noopener noreferrer" className="btn-ghost !border-line inline-flex items-center gap-1.5">
          RugCheck <ExternalLink size={13} />
        </a>
      </PageHeader>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Preço e volume (5 min) · últimas 24 h" icon={LineChart} className="lg:col-span-2">
          {(points?.length ?? 0) < 2 ? (
            <Empty icon={LineChart} title="Histórico curto demais">
              O gráfico usa só as leituras gravadas pelo motor desde que o token passou a ser monitorado, uma por minuto.
            </Empty>
          ) : (
            <PriceChart points={points!} />
          )}
          <p className="text-[11px] text-muted mt-2 font-mono break-all">{mint}</p>
        </Panel>
        <Panel title="Números">
          <dl className="space-y-1.5 text-[13px]">
            {stats.map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-muted">{k}</dt>
                <dd className="text-right">{v}</dd>
              </div>
            ))}
          </dl>
        </Panel>
        <Panel title="Riscos (RugCheck)" icon={ShieldAlert} className="lg:col-span-3">
          {!t.risk_checked_at ? (
            <p className="text-[13px] text-muted">Ainda não verificado. O motor consulta o RugCheck para cada token monitorado a cada 30 minutos.</p>
          ) : flags.length === 0 ? (
            <p className="text-[13px] text-muted">
              {t.risk_level === "unknown" ? "O RugCheck não retornou relatório para este token." : "Nenhum risco listado pelo RugCheck."} Verificado {timeAgo(t.risk_checked_at, now)}.
            </p>
          ) : (
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[13px]">
              {flags.map((f, i) => (
                <li key={i} className="flex items-start gap-2 rounded-lg border border-line px-3 py-2">
                  <span className={`mt-1.5 h-1.5 w-1.5 rounded-full shrink-0 ${f.level === "danger" ? "bg-[#ff4d5e]" : f.level === "warn" ? "bg-[#f5a524]" : "bg-[#B8F548]"}`} />
                  <span>
                    {f.name}
                    {f.value && <span className="text-muted"> · {f.value}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {t.lp_locked_pct != null && <p className="text-[12px] text-muted mt-3">Liquidez travada: {pct(t.lp_locked_pct).replace("+", "")}</p>}
        </Panel>
      </div>
    </>
  );
}
