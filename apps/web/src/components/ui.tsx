import type { LucideIcon } from "lucide-react";

export function timeAgo(iso: string | null | undefined, now: number) {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `há ${s}s`;
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  if (s < 86400) return `há ${Math.round(s / 3600)} h`;
  return `há ${Math.round(s / 86400)} d`;
}

export function fmtDateTime(iso: string) {
  return new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "medium" });
}

export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end gap-3 mb-5">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="text-[13px] text-muted mt-1">{subtitle}</p>}
      </div>
      {children && <div className="ml-auto flex gap-2">{children}</div>}
    </div>
  );
}

export function Panel({ title, icon: Icon, children, className = "", action }: { title?: string; icon?: LucideIcon; children: React.ReactNode; className?: string; action?: React.ReactNode }) {
  return (
    <section className={`panel p-5 ${className}`}>
      {title && (
        <div className="flex items-center gap-2 mb-3">
          {Icon && <Icon size={14} className="text-[#347EFF]" />}
          <p className="panel-title">{title}</p>
          {action && <div className="ml-auto">{action}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Empty({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center text-center py-10 px-4">
      <div className="h-11 w-11 rounded-xl border border-line grid place-items-center text-[#347EFF] mb-3">
        <Icon size={18} />
      </div>
      <p className="text-[14px] font-medium">{title}</p>
      {children && <div className="text-[13px] text-muted mt-1 max-w-md">{children}</div>}
    </div>
  );
}

export function Stage({ n }: { n: number }) {
  return <span className="chip text-muted border-line">ETAPA {n}</span>;
}

export const LEVEL_DOT: Record<string, string> = {
  critical: "bg-[#ff4d5e]",
  warning: "bg-[#f5a524]",
  success: "bg-[#1fd17a]",
  info: "bg-[#347EFF]",
};
