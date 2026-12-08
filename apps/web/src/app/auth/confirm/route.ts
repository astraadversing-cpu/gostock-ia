import { NextResponse, type NextRequest } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { createSupabaseServer } from "@/lib/supabase/server";

// Landing for the e-mail confirmation link. Supabase confirms the address before redirecting here;
// this route only tries to open the session in this browser.
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const code = searchParams.get("code");
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  const supabase = await createSupabaseServer();

  if (code) await supabase.auth.exchangeCodeForSession(code);
  else if (tokenHash && type) await supabase.auth.verifyOtp({ token_hash: tokenHash, type });

  const to = request.nextUrl.clone();
  const next = searchParams.get("next");
  to.pathname = type === "recovery" && next === "/redefinir-senha" ? "/redefinir-senha" : "/mfa";
  to.search = "";
  return NextResponse.redirect(to);
}
