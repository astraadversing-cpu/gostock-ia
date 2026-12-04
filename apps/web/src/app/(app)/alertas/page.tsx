import { Bell } from "lucide-react";
import { Empty, LEVEL_DOT, PageHeader, Panel, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { MarkAllRead } from "./mark-all-read";

export const dynamic = "force-dynamic";

const LEVEL_LABEL: Record<string, string> = { info: "Info", success: "Sucesso", warning: "Atenção", critical: "Crítico" };

export default async function AlertsPage() {
  const supabase = await createSupabaseServer();
  const { data: alerts } = await supabase.from("alerts").select("id,level,type,title,body,created_at,read_at").order("created_at", { ascending: false }).limit(100);
  const unread = alerts?.filter((a) => !a.read_at).length ?? 0;

  return (
    <>
      <PageHeader title="Alertas" subtitle="Eventos reais do sistema. Lucro realizado e não realizado nunca aparecem misturados.">
        {unread > 0 && <MarkAllRead />}
      </PageHeader>
      <Panel>
        {!alerts?.length ? (
          <Empty icon={Bell} title="Nenhum alerta ainda" />
        ) : (
          <ul className="divide-y divide-line/60">
            {alerts.map((a) => (
              <li key={a.id} className={`py-3 flex gap-3 ${a.read_at ? "opacity-60" : ""}`}>
                <span className={`mt-1.5 h-2 w-2 rounded-full shrink-0 ${LEVEL_DOT[a.level]}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[13px] tracking-wide">{a.title}</span>
                    <span className="chip !h-5 text-muted">{LEVEL_LABEL[a.level] ?? a.level}</span>
                    <span className="ml-auto text-[11px] text-muted">{fmtDateTime(a.created_at)}</span>
                  </div>
                  {a.body && <p className="text-[13px] text-muted mt-0.5">{a.body}</p>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </>
  );
}
