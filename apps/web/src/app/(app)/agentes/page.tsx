import { MessagesSquare, Network } from "lucide-react";
import { Empty, PageHeader, Panel, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { AgentNetwork } from "./agent-network";
import { AGENTS } from "./agents";

export const dynamic = "force-dynamic";

export default async function AgentsPage() {
  const supabase = await createSupabaseServer();
  const { data: events } = await supabase.from("agent_events").select("id,agent,type,subject,created_at").order("created_at", { ascending: false }).limit(30);

  return (
    <>
      <PageHeader title="Agent Network" subtitle="Organização TITAN: quem analisa, quem veta e quem executa." />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Rede" icon={Network} className="lg:col-span-2">
          <AgentNetwork />
        </Panel>
        <Panel title="Papéis" icon={Network}>
          <ul className="space-y-2.5 text-[13px]">
            {AGENTS.map((a) => (
              <li key={a.id}>
                <p>{a.name}</p>
                <p className="text-[12px] text-muted">{a.role}</p>
              </li>
            ))}
          </ul>
        </Panel>
        <Panel title="Intelligence Feed" icon={MessagesSquare} className="lg:col-span-3">
          {!events?.length ? (
            <Empty icon={MessagesSquare} title="Sem mensagens entre agentes">
              Votos, vetos e decisões aparecem aqui quando os agentes forem instalados.
            </Empty>
          ) : (
            <table className="tbl">
              <thead>
                <tr><th>Hora</th><th>Agente</th><th>Evento</th><th>Assunto</th></tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id}><td className="text-muted">{fmtDateTime(e.created_at)}</td><td>{e.agent}</td><td className="font-mono">{e.type}</td><td>{e.subject ?? "—"}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </>
  );
}
