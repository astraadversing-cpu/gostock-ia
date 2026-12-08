import { Logo } from "@/components/logo";
import { RecoveryForm } from "./recovery-form";

export const dynamic = "force-dynamic";

export default function RecoverPasswordPage() {
  return (
    <main className="auth-shell">
      <div className="auth-card">
        <Logo size="lg" />
        <h1 className="text-[15px] font-semibold mt-6">Recuperar acesso</h1>
        <p className="text-[13px] text-muted mt-1 mb-6">
          Informe o e-mail cadastrado. Enviaremos um link seguro para criar uma nova senha.
        </p>
        <RecoveryForm />
      </div>
    </main>
  );
}
