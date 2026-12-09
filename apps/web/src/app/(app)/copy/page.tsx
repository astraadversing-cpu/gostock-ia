import Link from "next/link";
import { Activity, Crown, ShieldAlert, Wallet } from "lucide-react";
import type { WorkerInfo } from "@gostock/core";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, timeAgo } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const usd = (v: number, sign = false) => `${sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : ""}US$ ${Math.abs(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const bigUsd = (v: number) =>
  Math.abs(v) >= 1_000_000 ? `US$ ${(v / 1_000_000).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} mi` : `US$ ${Math.round(v / 1000).toLocaleString("pt-BR")} mil`;
const tone = (v: number) => (v > 0 ? "text-[#1fd17a]" : v < 0 ? "text-[#ff6b7a]" : "text-muted");

type Pos = {
  id: string;
  mint: string;
  symbol: string | null;
  status: string;
  cost_usd: number;
  cost_basis_usd: number | null;
  last_value_usd: number | null;
  realized_pnl_usd: number | null;
  opened_at: string;
  closed_at: string | null;
  exit_reason: string | null;
  copied_from: string;
};

/** Net result of a copy: what was realized plus, while open, what the rest is worth now. */
const result = (p: Pos) => Number(p.realized_pnl_usd ?? 0) + (p.status === "closed" ? 0 : Number(p.last_value_usd ?? p.cost_basis_usd ?? 0) - Number(p.cost_basis_usd ?? 0));

type FeedItem = { at: string; kind: "trader_buy" | "trader_sell" | "copy_buy" | "copy_sell" | "skip"; wallet: string; mint: string; symbol: string | null; text: string; value?: number; note?: string };

export default async function CopyTraderPage() {
  const supabase = await createSupabaseServer();
  const now = Date.now();
  const { data: traders } = await supabase
    .from("smart_wallets")
    .select("address,display_name,realized_usd_90d,realized_usd_30d,win_rate,trades_90d,tx_per_day,last_buy_at")
    .eq("status", "copy")
    .order("realized_usd_90d", { ascending: false });
  const wallets = (traders ?? []).map((t) => t.address as string);
  const [{ data: trades }, { data: positions }, { data: skips }, { data: hb }] = await Promise.all([
    wallets.length
      ? supabase.from("smart_buys").select("id,wallet,mint,symbol,sol_spent,at,side,fraction").in("wallet", wallets).order("at", { ascending: false }).limit(40)
      : Promise.resolve({ data: [] as Record<string, unknown>[] }),
    supabase
      .from("positions")
      .select("id,mint,symbol,status,cost_usd,cost_basis_usd,last_value_usd,realized_pnl_usd,opened_at,closed_at,exit_reason,copied_from")
      .not("copied_from", "is", null)
      .neq("mode", "paper")
      .order("opened_at", { ascending: false })
      .limit(60),
    supabase.from("agent_events").select("id,subject,payload,created_at").eq("agent", "copy_trader").eq("type", "copy.skipped").order("created_at", { ascending: false }).limit(15),
    supabase.from("worker_heartbeats").select("info").eq("worker_id", "engine-1").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const s = (hb?.info as WorkerInfo | undefined)?.smart;
  const pos = (positions ?? []) as unknown as Pos[];
  const name = new Map((traders ?? []).map((t) => [t.address as string, (t.display_name as string) ?? short(t.address as string)]));
  const who = (w: string) => name.get(w) ?? short(w);

  const open = pos.filter((p) => p.status !== "closed");
  const total = pos.reduce((a, p) => a + result(p), 0);
  const closed = pos.filter((p) => p.status === "closed");
  const wins = closed.filter((p) => Number(p.realized_pnl_usd ?? 0) > 0).length;
  const live = s?.enabled && s.ws === "open" && (s.copying ?? 0) > 0;

  const feed: FeedItem[] = [];
  const copiedMints = new Set(pos.map((p) => `${p.copied_from}|${p.mint}`));
  for (const t of trades ?? []) {
    const sell = t.side === "sell";
    const had = copiedMints.has(`${t.wallet}|${t.mint}`);
    feed.push({
      note: sell && !had ? "O robô não tinha esta moeda: o trader comprou antes de começarmos a copiá-lo." : undefined,
      at: t.at as string,
      kind: sell ? "trader_sell" : "trader_buy",
      wallet: t.wallet as string,
      mint: t.mint as string,
      symbol: (t.symbol as string) ?? null,
      text: sell
        ? `VENDEU ${t.fraction != null ? `${Math.round(Number(t.fraction) * 100)}% da posição` : ""} (recebeu ${Number(t.sol_spent).toFixed(2)} SOL) em`
        : `COMPROU ${Number(t.sol_spent).toFixed(2)} SOL de`,
    });
  }
  for (const p of pos) {
    feed.push({ at: p.opened_at, kind: "copy_buy", wallet: p.copied_from, mint: p.mint, symbol: p.symbol, text: `Robô copiou: comprou ${usd(Number(p.cost_usd))} de` });
    if (p.closed_at) feed.push({ at: p.closed_at, kind: "copy_sell", wallet: p.copied_from, mint: p.mint, symbol: p.symbol, text: "Robô vendeu", value: Number(p.realized_pnl_usd ?? 0) });
  }
  for (const k of skips ?? []) {
    const pl = (k.payload ?? {}) as { wallet?: string; reason?: string };
    feed.push({ at: k.created_at as string, kind: "skip", wallet: pl.wallet ?? "", mint: (k.subject as string) ?? "", symbol: null, text: `Robô não copiou: ${pl.reason ?? "filtro de segurança"}` });
  }
  feed.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const symbolOf = new Map<string, string>();
  for (const f of feed) if (f.symbol) symbolOf.set(f.mint, f.symbol);

  const DOT: Record<FeedItem["kind"], string> = {
    trader_buy: "bg-[#5ab0ff]",
    trader_sell: "bg-[#f5c46b]",
    copy_buy: "bg-[#A8F02E]",
    copy_sell: "bg-[#A8F02E]",
    skip: "bg-muted",
  };

  return (
    <>
      <AutoRefresh everyMs={8_000} />
      <PageHeader
        title="Copy Trader"
        subtitle="Cópias DESLIGADAS: desde dez/2026 a sala inicial segue as mesmas regras da Sala Pump. Os traders com mais lucro continuam sendo acompanhados aqui só como informação."
      >
        <span className={`chip ${live ? "text-[#1fd17a] border-[#1fd17a]/40" : "text-muted border-line"}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${live ? "bg-current animate-pulse" : "bg-[#ff4d5e]"}`} />
          {live ? "AO VIVO" : s?.leadersError ? "SEM RANKING" : s?.ws === "connecting" ? "CONECTANDO" : "PARADO"}
        </span>
      </PageHeader>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 mb-4">
        <Stat label="Traders copiados" value={String(s?.copying ?? traders?.length ?? 0)} hint={s?.leadersAt ? `ranking de ${timeAgo(s.leadersAt, now)}` : "aguardando ranking"} />
        <Stat label="Cópias feitas" value={String(pos.length)} hint={`${open.length} aberta(s) · ${closed.length ? `${wins}/${closed.length} no lucro` : "nenhuma fechada"}`} />
        <Stat label="Resultado das cópias" value={usd(total, true)} valueClass={tone(total)} hint="líquido de taxas" />
        <Stat
          label="Velocidade da última cópia"
          value={s?.copy?.lastLatencyMs != null ? `${(s.copy.lastLatencyMs / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} s` : "—"}
          hint="do aviso da rede até a ordem"
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Traders em alta" icon={Crown} className="lg:col-span-1">
          {!traders?.length ? (
            <Empty icon={Crown} title="Buscando o ranking">
              {s?.leadersError ? `Ranking indisponível: ${s.leadersError}.` : "O ranking é buscado alguns segundos depois que o motor inicia e atualizado uma vez por dia."}
            </Empty>
          ) : (
            <ul className="space-y-2">
              {traders.map((t, i) => {
                const mine = pos.filter((p) => p.copied_from === t.address);
                const r = mine.reduce((a, p) => a + result(p), 0);
                return (
                  <li key={t.address} className="rounded-xl border border-line bg-graphite-2/40 p-3">
                    <div className="flex items-center gap-2">
                      <span className="h-6 w-6 rounded-full bg-[#A8F02E]/15 text-[#CFFF6B] text-[11px] font-semibold grid place-items-center">{i + 1}</span>
                      <a href={`https://solscan.io/account/${t.address}`} target="_blank" rel="noreferrer" className="font-mono text-[13px] text-[#CFFF6B]">
                        {t.display_name ?? short(t.address)}
                      </a>
                      <span className="ml-auto text-[11px] text-muted">{t.last_buy_at ? `comprou ${timeAgo(t.last_buy_at, now)}` : "sem compra vista"}</span>
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-2 text-[12px]">
                      <div>
                        <p className="text-muted">90 dias</p>
                        <p className="font-mono text-[#1fd17a]">{bigUsd(Number(t.realized_usd_90d ?? 0))}</p>
                      </div>
                      <div>
                        <p className="text-muted">30 dias</p>
                        <p className="font-mono text-[#1fd17a]">{bigUsd(Number(t.realized_usd_30d ?? 0))}</p>
                      </div>
                      <div>
                        <p className="text-muted">Acerto</p>
                        <p className="font-mono">{t.win_rate != null ? `${Math.round(Number(t.win_rate) * 100)}%` : "—"}</p>
                      </div>
                    </div>
                    <p className="mt-2 text-[11px] text-muted">
                      {Math.round(Number(t.tx_per_day ?? 0))} operações/dia · cópias: {mine.length}
                      {mine.length > 0 && <span className={`ml-1 font-mono ${tone(r)}`}>{usd(r, true)}</span>}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel title="Ao vivo" icon={Activity} className="lg:col-span-2">
          {!feed.length ? (
            <Empty icon={Activity} title="Esperando o primeiro movimento">
              Cada compra e venda dos traders aparece aqui em segundos, junto com o que o robô fez: copiou, vendeu junto ou não copiou (e por quê).
            </Empty>
          ) : (
            <ul className="divide-y divide-line/70">
              {feed.slice(0, 40).map((f, i) => {
                const sym = f.symbol ?? symbolOf.get(f.mint) ?? (f.mint ? short(f.mint) : "");
                const robot = f.kind === "copy_buy" || f.kind === "copy_sell" || f.kind === "skip";
                return (
                  <li key={`${f.kind}-${f.at}-${i}`} className="py-2 flex items-start gap-3 text-[13px]">
                    <span className={`mt-1.5 h-2 w-2 rounded-full shrink-0 ${DOT[f.kind]}`} />
                    <div className="flex-1 min-w-0">
                      <p className={robot ? (f.kind === "skip" ? "text-muted" : "text-ink") : "text-ink/90"}>
                        {!robot && <span className="font-mono text-[#5ab0ff] mr-1">{who(f.wallet)}</span>}
                        {f.text}{" "}
                        {f.mint && (
                          <Link href={`/mercado/${f.mint}`} className="font-medium text-ink">
                            {sym}
                          </Link>
                        )}
                        {f.kind === "copy_sell" && f.value != null && <span className={`ml-1 font-mono ${tone(f.value)}`}>{usd(f.value, true)}</span>}
                      </p>
                      {robot && f.wallet && <p className="text-[11px] text-muted">copiando {who(f.wallet)}</p>}
                      {f.note && <p className="text-[11px] text-muted">{f.note}</p>}
                    </div>
                    <span className="text-muted text-[11px] shrink-0">{timeAgo(f.at, now)}</span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
            <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-[#5ab0ff]" /> trader comprou</span>
            <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-[#f5c46b]" /> trader vendeu</span>
            <span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-[#A8F02E]" /> robô copiou</span>
          </p>
        </Panel>

        <Panel title="Cópias abertas" icon={Wallet} className="lg:col-span-3">
          {!open.length ? (
            <p className="text-[13px] text-muted">Nenhuma cópia aberta agora.</p>
          ) : (
            <ul className="divide-y divide-line/70">
              {open.map((p) => {
                const r = result(p);
                const pct = Number(p.cost_usd) > 0 ? (r / Number(p.cost_usd)) * 100 : 0;
                return (
                  <li key={p.id} className="py-2 flex items-center gap-3 text-[13px]">
                    <Link href={`/mercado/${p.mint}`} className="font-medium w-24 truncate">{p.symbol ?? short(p.mint)}</Link>
                    <span className="flex-1 text-[12px] text-muted truncate">de {who(p.copied_from)} · {timeAgo(p.opened_at, now)}</span>
                    <span className="font-mono">{usd(Number(p.last_value_usd ?? p.cost_basis_usd ?? 0))}</span>
                    <span className={`font-mono w-16 text-right ${tone(r)}`}>{pct > 0 ? "+" : ""}{pct.toFixed(1)}%</span>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        {s?.copy?.lastSkip && (
          <Panel title="Proteções" icon={ShieldAlert} className="lg:col-span-3">
            <p className="text-[13px] text-muted">
              Cópias recusadas pelos filtros de segurança: <span className="font-mono text-ink">{s.copy.skipped}</span> desde o último reinício. Última: {s.copy.lastSkip}.
            </p>
            <p className="text-[11px] text-muted mt-2">
              O robô só copia moedas com liquidez travada, sem risco crítico no RugCheck, com liquidez mínima e cotação de venda comprovada, dentro dos limites de saldo e de 3 posições abertas.
            </p>
          </Panel>
        )}
      </div>
    </>
  );
}

function Stat({ label, value, hint, valueClass = "" }: { label: string; value: string; hint?: string; valueClass?: string }) {
  return (
    <div className="rounded-2xl border border-line bg-graphite/60 p-3">
      <p className="text-[11px] uppercase tracking-[0.12em] text-muted">{label}</p>
      <p className={`mt-1 text-[20px] font-semibold font-mono ${valueClass}`}>{value}</p>
      {hint && <p className="text-[11px] text-muted mt-0.5">{hint}</p>}
    </div>
  );
}

export const metadata = { title: "Copy Trader · GoStock.IA" };
