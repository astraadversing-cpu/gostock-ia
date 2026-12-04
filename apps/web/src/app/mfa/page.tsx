import { requireGate } from "@/lib/session";
import { Logo } from "@/components/logo";
import { MfaFlow } from "./mfa-flow";
import { logout } from "./actions";

export const dynamic = "force-dynamic";

export default async function MfaPage() {
  const { supabase } = await requireGate("mfa");
  const { data } = await supabase.auth.mfa.listFactors();
  const verified = data?.totp?.find((f) => f.status === "verified");

  return (
    <main className="auth-shell">
      <div className="auth-card">
        <Logo size="lg" />
        <h1 className="text-[15px] font-semibold mt-6">Verificação em duas etapas</h1>
        <p className="text-[13px] text-muted mt-1 mb-6">
          {verified
            ? "Digite o código de 6 números do seu aplicativo autenticador."
            : "Obrigatória para usar a GoStock.IA. Escaneie o QR code com Google Authenticator, 1Password ou Authy."}
        </p>
        <MfaFlow verifiedFactorId={verified?.id ?? null} />
        <form action={logout} className="mt-6">
          <button className="btn-ghost w-full">Sair</button>
        </form>
      </div>
    </main>
  );
}
