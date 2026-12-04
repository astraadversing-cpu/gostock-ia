import { redirect } from "next/navigation";
import { sessionGate } from "@/lib/session";
import { Logo } from "@/components/logo";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const s = await sessionGate();
  if (s.gate !== "login") redirect(s.gate === "ok" ? "/" : s.gate === "mfa" ? "/mfa" : "/trocar-senha");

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
