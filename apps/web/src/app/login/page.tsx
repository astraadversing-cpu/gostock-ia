import { Logo } from "@/components/logo";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

// Keep the public login screen independent from Supabase Auth availability.
// Authentication, MFA and the protected app gate remain enforced after submission.
export default function LoginPage() {
  return (
    <main className="auth-shell">
      <div className="auth-card">
        <Logo size="lg" />
        <p className="text-[13px] text-muted mt-2 mb-8">Terminal privado · acesso restrito ao proprietário</p>
        <LoginForm />
      </div>
    </main>
  );
}
