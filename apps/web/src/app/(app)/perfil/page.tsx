import { History, KeyRound, ShieldCheck, UserRound } from "lucide-react";
import { PageHeader, Panel, fmtDateTime } from "@/components/ui";
import { createSupabaseServer } from "@/lib/supabase/server";
import { AvatarForm, NameForm, PasswordForm } from "./forms";

export const dynamic = "force-dynamic";

const ACTION_LABEL: Record<string, string> = {
  "auth.login": "Login",
  "auth.login_failed": "Tentativa de login falhou",
  "auth.mfa_verified": "Código 2FA verificado",
  "auth.mfa_enrolled": "2FA cadastrado",
  "auth.password_changed": "Senha alterada",
  "auth.logout": "Saída",
  "auth.signup_requested": "Conta criada",
  "auth.email_confirmed_manually": "E-mail confirmado pelo administrador",
  "profile.updated": "Perfil alterado",
  "bot.stop_requested": "STOP BOT acionado",
};

function device(ua: string | null) {
  if (!ua) return "—";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  if (/Mac OS/.test(ua)) return "Mac";
  return "Outro";
}

export default async function ProfilePage() {
  const supabase = await createSupabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const [{ data: profile }, { data: factors }, { data: log }] = await Promise.all([
    supabase.from("profiles").select("display_name,avatar_path").eq("id", user!.id).single(),
    supabase.auth.mfa.listFactors(),
    supabase.from("audit_log").select("id,action,ip,user_agent,created_at").order("created_at", { ascending: false }).limit(30),
  ]);
  let avatarUrl: string | null = null;
  if (profile?.avatar_path) {
    const { data } = await supabase.storage.from("avatars").createSignedUrl(profile.avatar_path, 3600);
    avatarUrl = data?.signedUrl ?? null;
  }
  const totp = factors?.totp?.filter((f) => f.status === "verified") ?? [];

  return (
    <>
      <PageHeader title="Perfil" subtitle={user?.email ?? ""} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Identidade" icon={UserRound}>
          <AvatarForm avatarUrl={avatarUrl} initials={(profile?.display_name ?? "GS").slice(0, 2).toUpperCase()} />
          <div className="mt-5">
            <NameForm current={profile?.display_name ?? ""} />
          </div>
        </Panel>
        <Panel title="Segurança" icon={ShieldCheck}>
          <dl className="space-y-2 text-[13px]">
            <div className="flex justify-between"><dt className="text-muted">2FA</dt><dd className="text-[#1fd17a]">{totp.length ? "ativo" : "inativo"}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Autenticador</dt><dd>{totp[0]?.friendly_name ?? "—"}</dd></div>
            <div className="flex justify-between"><dt className="text-muted">Recuperação por e-mail</dt><dd className="text-muted">indisponível (e-mail fictício)</dd></div>
          </dl>
          <p className="text-[12px] text-muted mt-3">Perdeu o celular do autenticador? A recuperação é feita pelo administrador direto no banco, com registro na auditoria.</p>
        </Panel>
        <Panel title="Alterar senha" icon={KeyRound}>
          <PasswordForm />
        </Panel>
        <Panel title="Histórico de acesso e auditoria" icon={History} className="lg:col-span-3">
          <div className="overflow-x-auto">
            <table className="tbl">
              <thead>
                <tr><th>Data</th><th>Evento</th><th>Dispositivo</th><th>IP</th></tr>
              </thead>
              <tbody>
                {log?.map((l) => (
                  <tr key={l.id}>
                    <td className="text-muted whitespace-nowrap">{fmtDateTime(l.created_at)}</td>
                    <td className={l.action === "auth.login_failed" ? "text-[#ff8a95]" : ""}>{ACTION_LABEL[l.action] ?? l.action}</td>
                    <td>{device(l.user_agent)}</td>
                    <td className="font-mono text-muted">{l.ip ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[12px] text-muted mt-3">Tentativas falhas sem login não aparecem aqui por segurança; ficam registradas no banco.</p>
        </Panel>
      </div>
    </>
  );
}
