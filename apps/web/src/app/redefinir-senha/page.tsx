import { Logo } from "@/components/logo";
import { ResetForm } from "./reset-form";

export const dynamic = "force-dynamic";

export default function ResetPasswordPage() {
  return (
    <main className="auth-shell">
      <div className="auth-card">
        <Logo size="lg" />
        <h1 className="text-[15px] font-semibold mt-6">Crie uma nova senha</h1>
        <p className="text-[13px] text-muted mt-1 mb-6">
          Use pelo menos 12 caracteres, com letras maiúsculas e minúsculas, número e símbolo.
        </p>
        <ResetForm />
      </div>
    </main>
  );
}
