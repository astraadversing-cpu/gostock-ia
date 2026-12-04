import Link from "next/link";
import { Activity, Radar, ShieldAlert } from "lucide-react";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, timeAgo } from "@/components/ui";
import { age, buyRatio, pct, pctTone, price, usd } from "@/lib/format";
import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const SORTS = {
  volume: { col: "volume_h1", label: "Volume 1h" },
  momentum: { col: "change_h1", label: "Variação 1h" },
  fast: { col: "change_m5", label: "Variação 5m" },
  liquidity: { col: "liquidity_usd", label: "Liquidez" },
  new: { col: "pair_created_at", label: "Mais novos" },
} as const;
type SortKey = keyof typeof SORTS;

const SOURCE_LABEL: Record<string, string> = { dexscreener: "DexScreener", geckoterminal: "GeckoTerminal", rugcheck: "RugCheck" };

function RiskBadge({ level }: { level: string | null }) {
  if (!level) return <span className="chip !h-5 text-muted">pendente</span>;
  const map: Record<string, string> = {
    ok: "text-[#1fd17a] border-[#1fd17a]/40",
    warn: "text-[#f5a524] border-[#f5a524]/40",
    danger: "text-[#ff6b7a] border-[#ff4d5e]/50",
    unknown: "text-muted",
  };
  const label: Record<string, string> = { ok: "ok", warn: "atenção", danger: "crítico", unknown: "sem dados" };
  return <span className={`chip !h-5 ${map[level] ?? "text-muted"}`}>{label[level] ?? level}</span>;
}

export default async function MarketPage({ searchParams }: { searchParams: Promise<{ sort?: string }> }) {
  const { sort } = await searchParams;
  const sortKey: SortKey = sort && sort in SORTS ? (sort as SortKey) : "volume";
  const supabase = await createSupabaseServer();
  const now = Date.now();

  const [{ data: tokens }, { data: sources }, { count: known }] = await Promise.all([
    supabase
      .from("tokens")
      .select("mint,symbol,name,pair_created_at,price_usd,liquidity_usd,volume_h1,buys_m5,sells_m5,change_m5,change_h1,change_h24,market_cap_usd,snapshot_at,risk_level")
      .eq("tracked", true)
      .order(SORTS[sortKey].col, { ascending: false, nullsFirst: false })
      .limit(100),
    supabase.from("data_sources").select("*").order("id"),
    supabase.from("tokens").select("mint", { count: "exact", head: true }),
  ]);

  const newest = tokens?.reduce<string | null>((m, t) => (t.snapshot_at && (!m || t.snapshot_at > m) ? t.snapshot_at : m), null) ?? null;
  const stale = newest ? now - Date.parse(newest) > 3 * 60_000 : true;

  return (
    <>
      <AutoRefresh everyMs={30_000} />
      <PageHeader
        title="Market Radar"
        subtitle={`${tokens?.length ?? 0} memecoins monitoradas · ${known ?? 0} descobertas · dados de ${newest ? timeAgo(newest, now) : "—"}`}
      >
        <Link href="/smart" className="chip text-[#CFFF6B] border-[#A8F02E]/40">SMART MONEY →</Link>
        {stale && tokens?.length ? <span className="chip text-[#f5a524] border-[#f5a524]/40">DADOS ATRASADOS</span> : null}
      </PageHeader>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-4">
        <Panel title="Tokens monitorados" icon={Radar} className="lg:col-span-3 !p-0 overflow-hidden">
          <div className="px-5 pb-3 flex flex-wrap gap-1.5">
            {(Object.keys(SORTS) as SortKey[]).map((k) => (
              <Link key={k} href={`/mercado?sort=${k}`} className={`chip ${k === sortKey ? "text-ink border-[#A8F02E]/60 bg-[#A8F02E]/10" : "text-muted"}`}>
                {SORTS[k].label}
              </Link>
            ))}
          </div>
          {!tokens?.length ? (
            <Empty icon={Radar} title="Coletando os primeiros dados">
              O motor descobre tokens novos e em alta a cada minuto e passa a monitorar os que têm pelo menos US$ 10 mil de liquidez. A lista aparece em poucos minutos.
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="tbl min-w-[860px]">
                <thead>
                  <tr>
                    <th className="!pl-5">Token</th>
                    <th>Idade</th>
                    <th>Preço</th>
                    <th>5m</th>
                    <th>1h</th>
                    <th>24h</th>
                    <th>Volume 1h</th>
                    <th>Liquidez</th>
                    <th>Compras 5m</th>
                    <th>Risco</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((t) => {
                    const ratio = buyRatio(t.buys_m5, t.sells_m5);
                    return (
                      <tr key={t.mint} className="hover:bg-graphite-2/60">
                        <td className="!pl-5">
                          <Link href={`/mercado/${t.mint}`} className="block">
                            <span className="font-semibold">{t.symbol ?? t.mint.slice(0, 6)}</span>
                            <span className="block text-[11px] text-muted font-mono">{t.mint.slice(0, 4)}…{t.mint.slice(-4)}</span>
                          </Link>
                        </td>
                        <td className="text-muted">{age(t.pair_created_at, now)}</td>
                        <td className="font-mono">{price(t.price_usd)}</td>
                        <td className={`font-mono ${pctTone(t.change_m5)}`}>{pct(t.change_m5)}</td>
                        <td className={`font-mono ${pctTone(t.change_h1)}`}>{pct(t.change_h1)}</td>
                        <td className={`font-mono ${pctTone(t.change_h24)}`}>{pct(t.change_h24)}</td>
                        <td className="font-mono">{usd(t.volume_h1)}</td>
                        <td className="font-mono">{usd(t.liquidity_usd)}</td>
                        <td>
                          {ratio == null ? (
                            <span className="text-muted">—</span>
                          ) : (
                            <div className="flex items-center gap-2" title={`${t.buys_m5} compras · ${t.sells_m5} vendas`}>
                              <div className="h-1.5 w-16 rounded-full bg-[#ff4d5e]/40 overflow-hidden">
                                <div className="h-full bg-[#1fd17a]" style={{ width: `${Math.round(ratio * 100)}%` }} />
                              </div>
                              <span className="font-mono text-[12px]">{Math.round(ratio * 100)}%</span>
                            </div>
                          )}
                        </td>
                        <td>
                          <RiskBadge level={t.risk_level} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <div className="grid grid-cols-1 gap-4 content-start">
          <Panel title="Fontes de dados" icon={Activity}>
            {!sources?.length ? (
              <p className="text-[13px] text-muted">Aguardando as primeiras chamadas do motor.</p>
            ) : (
              <ul className="space-y-3 text-[13px]">
                {sources.map((s) => {
                  const fresh = s.last_ok_at && now - Date.parse(s.last_ok_at) < 5 * 60_000;
                  return (
                    <li key={s.id}>
                      <div className="flex items-center gap-2">
                        <span className={`h-1.5 w-1.5 rounded-full ${fresh ? "bg-[#1fd17a]" : "bg-[#ff4d5e]"}`} />
                        <span>{SOURCE_LABEL[s.id] ?? s.id}</span>
                        <span className="ml-auto text-[11px] text-muted">{s.last_latency_ms != null ? `${s.last_latency_ms} ms` : ""}</span>
                      </div>
                      <p className="text-[11px] text-muted pl-3.5">
                        {s.calls_ok} ok · {s.calls_err} falhas · último ok {timeAgo(s.last_ok_at, now)}
                      </p>
                      {s.last_error && s.last_error_at && now - Date.parse(s.last_error_at) < 30 * 60_000 && (
                        <p className="text-[11px] text-[#f5a524] pl-3.5 break-words">{s.last_error}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
          <Panel title="O que esta tela é" icon={ShieldAlert}>
            <p className="text-[12px] text-muted">
              Dados públicos lidos pelo motor, sem nenhuma compra. Entram tokens da Solana com 72 h ou menos de par e liquidez acima de US$ 10 mil; saem se a liquidez ficar abaixo de US$ 5 mil por 15 minutos. O risco vem do RugCheck e não garante que o token é seguro.
            </p>
          </Panel>
        </div>
      </div>
    </>
  );
}
