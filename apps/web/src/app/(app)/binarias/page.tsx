import { ArrowRightLeft, Banknote, Bot, ChartCandlestick, ExternalLink, History, KeyRound, SlidersHorizontal } from "lucide-react";
import type { WorkerInfo } from "@gostock/core";
import { AutoRefresh } from "@/components/auto-refresh";
import { Empty, PageHeader, Panel, fmtDateTime, timeAgo } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { CredentialsForm, DerivAddressForm, PowerForm, SendToDerivForm, SettingsForm, TransferForm, type SettingsView } from "./forms";
import { BalanceHero } from "./balance-hero";

export const dynamic = "force-dynamic";
export const metadata = { title: "Opções Binárias · GoStock.IA" };

const money = (v: number, cur: string | null, sign = false) =>
  `${sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : ""}${cur === "USD" || !cur ? "US$" : cur} ${Math.abs(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tone = (v: number) => (v > 0 ? "text-[#1fd17a]" : v < 0 ? "text-[#ff6b7a]" : "text-muted");

const STATUS: Record<string, { label: string; cls: string }> = {
  open: { label: "aberto", cls: "text-[#5ab0ff]" },
  won: { label: "acertou", cls: "text-[#1fd17a]" },
  lost: { label: "errou", cls: "text-[#ff6b7a]" },
  sold: { label: "vendido", cls: "text-muted" },
  cancelled: { label: "cancelado", cls: "text-muted" },
  failed: { label: "falhou", cls: "text-[#ff8a95]" },
};

type Trade = {
  id: string;
  direction: "CALL" | "PUT";
  symbol: string;
  stake: number;
  payout: number | null;
  status: string;
  profit: number | null;
  confidence: number | null;
  reason: string | null;
  error: string | null;
  account_type: string;
  duration: number;
  duration_unit: string;
  opened_at: string;
};

export default async function BinaryPage() {
  const supabase = await createSupabaseServer();
  const now = Date.now();
  const [{ data: st }, { data: trades }, { data: hb }, { data: cmds }, { data: derivWallet }, { data: ledger }, { data: minimum }, { data: sends }] = await Promise.all([
    supabase.from("binary_settings").select("*").maybeSingle(),
    supabase.from("binary_trades").select("id,direction,symbol,stake,payout,status,profit,confidence,reason,error,account_type,duration,duration_unit,opened_at").order("opened_at", { ascending: false }).limit(50),
    supabase.from("worker_heartbeats").select("info,last_seen").order("last_seen", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("commands").select("id,status,payload,result,created_at").eq("type", "BINARY_TRANSFER").order("created_at", { ascending: false }).limit(3),
    supabase.from("wallets").select("address,active_from").eq("kind", "deriv").is("revoked_at", null).order("created_at", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("ledger_entries").select("amount").eq("account", "available").eq("asset", "USDC"),
    supabase.rpc("deriv_send_minimum"),
    supabase.from("withdrawals").select("id,amount,status,error,requested_at,signature").eq("kind", "deriv").order("requested_at", { ascending: false }).limit(3),
  ]);
  const freeUsdc = (ledger ?? []).reduce((a, r) => a + Number(r.amount), 0);
  const derivReady = derivWallet ? Date.parse(derivWallet.active_from as string) <= now : false;
  const transfers = (cmds ?? []) as unknown as { id: string; status: string; payload: { amount: number; direction: string }; result: { message?: string } | null; created_at: string }[];
  const b = (hb?.info as WorkerInfo | undefined)?.binary;
  const usdBrl = (hb?.info as WorkerInfo | undefined)?.fx?.usd_brl ?? null;
  const engineOnline = hb?.last_seen ? now - Date.parse(hb.last_seen as string) < 60_000 : false;
  const hasCreds = Boolean(st?.credentials_at);
  const enabled = Boolean(st?.enabled);
  const connected = engineOnline && b?.state === "conectado";
  const list = (trades ?? []) as unknown as Trade[];
  const cur = b?.currency ?? "USD";
  const walletUsd = b?.wallets ? b.wallets.reduce((m, w) => Math.max(m, w.balances[cur] ?? 0), 0) : null;
  const settled = list.filter((t) => t.status === "won" || t.status === "lost");
  const allProfit = settled.reduce((a, t) => a + Number(t.profit ?? 0), 0);

  const settings: SettingsView = {
    account_type: (st?.account_type as string) ?? "real",
    symbol: (st?.symbol as string) ?? "R_100",
    stake: Number(st?.stake ?? 1),
    duration: Number(st?.duration ?? 5),
    duration_unit: (st?.duration_unit as string) ?? "m",
    max_trades_day: Number(st?.max_trades_day ?? 10),
    daily_loss_limit: Number(st?.daily_loss_limit ?? 5),
    max_consecutive_losses: Number(st?.max_consecutive_losses ?? 3),
    min_confidence: Number(st?.min_confidence ?? 65),
    min_payout_pct: Number(st?.min_payout_pct ?? 80),
  };

  const chip = !engineOnline
    ? { t: "MOTOR OFFLINE", c: "text-[#ff8a95] border-[#ff4d5e]/40" }
    : enabled && connected
      ? { t: "OPERANDO", c: "text-[#1fd17a] border-[#1fd17a]/40" }
      : connected
        ? { t: "PRONTO · DESLIGADO", c: "text-[#C9F59A] border-[#A8F02E]/50" }
        : !hasCreds
          ? { t: "AGUARDANDO DERIV", c: "text-muted border-line" }
          : b?.state === "erro"
            ? { t: "ERRO NA DERIV", c: "text-[#ff8a95] border-[#ff4d5e]/40" }
            : { t: "CONECTANDO", c: "text-muted border-line" };

  return (
    <>
      <AutoRefresh everyMs={15_000} />
      <PageHeader
        title="Opções Binárias"
        subtitle="Robô de Sobe/Desce na Deriv com análise da IA. O dinheiro fica na sua conta da Deriv, separado da carteira Solana do GoStock."
      >
        <span className={`chip ${chip.c}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${enabled && connected ? "bg-current animate-pulse" : "bg-current"}`} />
          {chip.t}
        </span>
      </PageHeader>

      {hasCreds && (
        <BalanceHero
          mode={connected ? (enabled ? "trading" : "idle") : "still"}
          balance={connected && b?.balance != null ? money(b.balance, cur) : "—"}
          brl={connected && b?.balance != null && usdBrl != null && cur === "USD" ? `R$ ${(b.balance * usdBrl).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : null}
          accountLabel={
            connected
              ? `Conta ${b?.account_type === "real" ? "real" : "demo"} ${b?.account_id ?? ""}${b?.balance_at ? ` · atualizado ${timeAgo(b.balance_at, now)}` : ""}`
              : b?.state === "erro" && b.last_error
                ? `Deriv: ${b.last_error}`
                : "Conectando à Deriv…"
          }
          status={
            connected
              ? enabled
                ? { text: "OPERANDO", cls: "text-[#1fd17a] border-[#1fd17a]/40" }
                : { text: "CONECTADA", cls: "text-[#C9F59A] border-[#A8F02E]/50" }
              : b?.state === "erro"
                ? { text: "ERRO", cls: "text-[#ff8a95] border-[#ff4d5e]/40" }
                : { text: "CONECTANDO", cls: "text-muted border-line" }
          }
        >
          <details className="mt-3 group">
            <summary className="text-[12px] text-muted cursor-pointer list-none inline-flex items-center gap-1 hover:text-ink">
              <KeyRound size={12} /> Gerenciar conexão
            </summary>
            <div className="mt-3 max-w-md">
              <CredentialsForm connected={hasCreds} tokenHint={(st?.token_hint as string) ?? null} appId={(st?.app_id_hint as string) ?? null} />
            </div>
          </details>
        </BalanceHero>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 mb-4">
        <Stat label="Robô" value={enabled ? "Ligado" : "Desligado"} valueClass={enabled ? "text-[#1fd17a]" : "text-muted"} hint={enabled ? (b?.paused ?? "procurando entrada") : "não abre operações"} />
        <Stat
          label="Hoje"
          value={b ? money(b.today.profit, cur, true) : "—"}
          valueClass={tone(b?.today.profit ?? 0)}
          hint={b ? `${b.today.trades} operação(ões) · ${b.today.wins} acerto(s) · ${b.today.losses} erro(s)` : undefined}
        />
        <Stat
          label="Desde o início"
          value={settled.length ? money(allProfit, cur, true) : "—"}
          valueClass={tone(allProfit)}
          hint={settled.length ? `acerto ${Math.round((settled.filter((t) => Number(t.profit) > 0).length / settled.length) * 100)}% em ${settled.length}` : "nenhuma operação"}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-1">
          {!hasCreds && (
          <Panel title="1 · Conectar a Deriv" icon={KeyRound}>
            {(
              <ol className="list-decimal pl-5 space-y-1 text-[12px] text-muted mb-3">
                <li>
                  Entre no painel de desenvolvedor da Deriv (
                  <a href="https://developers.deriv.com" target="_blank" rel="noreferrer" className="text-[#CFFF6B]">
                    developers.deriv.com
                  </a>
                  ) com a sua conta.
                </li>
                <li>Registre um aplicativo do tipo <b>PAT</b> e copie o <b>App ID</b>.</li>
                <li>
                  Crie um <b>Personal Access Token</b> só com a permissão <b>trade</b> (sem permissão de pagamentos/saques). Ele aparece uma vez só: copie.
                </li>
                <li>Cole os dois aqui com o código 2FA.</li>
              </ol>
            )}
            <CredentialsForm connected={false} tokenHint={null} appId={null} />
          </Panel>
          )}

          <Panel title={hasCreds ? "Depositar" : "2 · Depositar"} icon={Banknote}>
            <div className="space-y-3 text-[13px]">
              <a href="https://home.deriv.com" target="_blank" rel="noreferrer" className="btn-primary w-full inline-flex items-center justify-center gap-2">
                <ExternalLink size={15} /> Depositar na Deriv (Pix, cartão, cripto)
              </a>
              <p className="text-muted text-[12px]">
                Abre a Deriv: toque em <b>Deposit</b>. O dinheiro cai na sua carteira Deriv; depois mande para as Opções aqui embaixo.
              </p>
              {connected && b?.balance != null && (
                <p className={`text-[12px] ${b.balance >= settings.stake ? "text-[#1fd17a]" : "text-[#f5c46b]"}`}>
                  {b.balance >= settings.stake
                    ? `Opções: saldo para ${Math.floor(b.balance / settings.stake)} operação(ões) de ${money(settings.stake, cur)}.`
                    : `Opções: ${money(b.balance, cur)}. O robô precisa de pelo menos ${money(settings.stake, cur)}.`}
                </p>
              )}
              {hasCreds && (
                <div className="border-t border-line/60 pt-3 space-y-3">
                  <p className="panel-title">Transferir dentro da Deriv</p>
                  {b?.wallets_error === "sem_permissao" ? (
                    <p className="text-[12px] text-[#f5c46b]">
                      O token atual não tem a permissão <b>Payments</b>. Na Deriv, em API token, crie um token novo com <b>Trade + Payments</b> e troque em
                      &quot;Gerenciar conexão&quot; (no card do saldo).
                    </p>
                  ) : (
                    <>
                      {b?.wallets?.length ? (
                        <p className="text-[12px] text-muted">
                          Carteira Deriv:{" "}
                          {b.wallets
                            .flatMap((w) => Object.entries(w.balances).map(([c, v]) => `${v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${c}`))
                            .join(" · ") || "vazia"}
                        </p>
                      ) : null}
                      <TransferForm walletUsd={walletUsd} optionsUsd={connected ? (b?.balance ?? null) : null} />
                    </>
                  )}
                  {transfers.length > 0 && (
                    <ul className="space-y-1 text-[12px]">
                      {transfers.map((t) => (
                        <li key={t.id} className={t.status === "failed" ? "text-[#ff8a95]" : t.status === "done" ? "text-[#1fd17a]" : "text-muted"}>
                          {timeAgo(t.created_at, now)} · {t.payload.direction === "to_wallet" ? "Opções → carteira" : "carteira → Opções"} {Number(t.payload.amount).toFixed(2)}:{" "}
                          {t.status === "pending" || t.status === "acked" ? "processando…" : (t.result?.message ?? t.status)}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </Panel>

          {hasCreds && (
            <Panel title="Enviar do GoStock para a Deriv" icon={ArrowRightLeft}>
              <div className="space-y-3 text-[13px]">
                <p className="text-[12px] text-muted">
                  Manda parte do USDC livre da carteira do GoStock para a sua Deriv pela rede Solana (chega em ~1 min). Lá ele cai na carteira USDC; depois use
                  &quot;Carteira → Opções&quot; acima para o robô poder operar.
                </p>
                {derivWallet ? (
                  <p className="text-[12px]">
                    Destino: <span className="font-mono">{String(derivWallet.address).slice(0, 6)}…{String(derivWallet.address).slice(-4)}</span>{" "}
                    {derivReady ? (
                      <span className="text-[#1fd17a]">· liberado</span>
                    ) : (
                      <span className="text-[#f5c46b]">· libera {new Date(derivWallet.active_from as string).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
                    )}
                  </p>
                ) : null}
                {derivWallet && (
                  <SendToDerivForm minimum={minimum != null ? Number(minimum) : null} freeUsdc={freeUsdc} brl={usdBrl} ready={derivReady} />
                )}
                <DerivAddressForm current={(derivWallet?.address as string) ?? null} />
                {(sends ?? []).length > 0 && (
                  <ul className="space-y-1 text-[12px]">
                    {(sends ?? []).map((w) => (
                      <li key={w.id as string} className={w.status === "failed" ? "text-[#ff8a95]" : w.status === "finalized" ? "text-[#1fd17a]" : "text-muted"}>
                        {timeAgo(w.requested_at as string, now)} · {Number(w.amount).toFixed(2)} USDC ·{" "}
                        {w.status === "finalized" ? "enviado" : w.status === "failed" ? `falhou: ${w.error ?? ""}` : "enviando…"}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Panel>
          )}

          <Panel title={hasCreds ? "Ligar o robô" : "3 · Ligar o robô"} icon={Bot}>
            <PowerForm enabled={enabled} connected={connected} accountType={settings.account_type} />
            {enabled && b?.last_decision && (
              <p className="text-[12px] text-muted mt-3">
                Última análise {timeAgo(b.last_decision.at, now)}: {b.last_decision.text}
              </p>
            )}
            {enabled && b?.last_error && b.state === "conectado" && <p className="msg-error mt-2">{b.last_error}</p>}
          </Panel>
        </div>

        <div className="space-y-4 lg:col-span-2">
          <Panel title="Ajustes e proteções" icon={SlidersHorizontal}>
            <SettingsForm s={settings} />
            <p className="text-[11px] text-muted mt-3">
              Uma operação por vez. A IA analisa velas de 1 minuto no máximo a cada 3 minutos e só entra com a confiança mínima. Depois do limite de operações, da perda
              máxima do dia ou das perdas seguidas, o robô para sozinho até o dia seguinte (meia-noite de Brasília). Cada aviso chega no celular.
            </p>
          </Panel>

          <Panel title="Operações" icon={History}>
            {!list.length ? (
              <Empty icon={ChartCandlestick} title="Nenhuma operação ainda">
                Quando o robô estiver ligado, cada entrada aparece aqui com a direção, o motivo da IA e o resultado.
              </Empty>
            ) : (
              <ul className="divide-y divide-line/70">
                {list.map((t) => {
                  const s = STATUS[t.status] ?? { label: t.status, cls: "text-muted" };
                  return (
                    <li key={t.id} className="py-2.5 text-[13px]">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`font-semibold ${t.direction === "CALL" ? "text-[#1fd17a]" : "text-[#ff6b7a]"}`}>{t.direction === "CALL" ? "SOBE ↑" : "DESCE ↓"}</span>
                        <span className="font-mono text-muted">{t.symbol}</span>
                        <span className="font-mono">{money(Number(t.stake), cur)}</span>
                        <span className="text-muted text-[12px]">
                          {t.duration}
                          {t.duration_unit === "m" ? " min" : " ticks"}
                          {t.account_type === "demo" ? " · demo" : ""}
                        </span>
                        <span className={`ml-auto text-[12px] ${s.cls}`}>{s.label}</span>
                        {t.profit != null && <span className={`font-mono ${tone(Number(t.profit))}`}>{money(Number(t.profit), cur, true)}</span>}
                      </div>
                      <p className="text-[11px] text-muted mt-0.5">
                        {fmtDateTime(t.opened_at)}
                        {t.confidence != null && ` · confiança ${t.confidence}%`}
                        {t.reason && ` · ${t.reason}`}
                        {t.error && ` · ${t.error}`}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}

function Stat({ label, value, hint, valueClass = "" }: { label: string; value: string; hint?: string; valueClass?: string }) {
  return (
    <div className="rounded-2xl border border-line bg-graphite/60 p-3">
      <p className="text-[11px] uppercase tracking-[0.12em] text-muted">{label}</p>
      <p className={`mt-1 text-[20px] font-semibold font-mono ${valueClass}`}>{value}</p>
      {hint && <p className="text-[11px] text-muted mt-0.5 truncate">{hint}</p>}
    </div>
  );
}
