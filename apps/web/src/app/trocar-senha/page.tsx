import { requireGate } from "@/lib/session";
import { Logo } from "@/components/logo";
import { PasswordForm } from "./password-form";

export const dynamic = "force-dynamic";

export default async function ChangePasswordPage() {
  await requireGate("password");
  return (
    <main className="auth-shell">
      <div className="auth-card">
        <Logo size="lg" />
        <h1 className="text-[15px] font-semibold mt-6">Defina sua senha definitiva</h1>
        <p className="text-[13px] text-muted mt-1 mb-6">
          A senha inicial só serve para o primeiro acesso. Use 12 ou mais caracteres com maiúsculas, minúsculas, número e símbolo.
        </p>
        <PasswordForm />
      </div>
    </main>
  );
}
