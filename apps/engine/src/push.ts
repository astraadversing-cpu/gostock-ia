// Web Push: every new alert reaches the owner's installed app (iPhone lock screen) even with the app closed.
// The engine generates its own VAPID keys on first start: private key in app_secrets (service role only),
// public key in app_config (readable by the owner with 2FA).

import type { SupabaseClient } from "@supabase/supabase-js";
import webpush from "web-push";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

/** Simulated trades stay in the app; everything real or risk-related is pushed. */
const SILENT_TYPES = new Set(["PAPER_BUY", "PAPER_SELL", "PAPER_PARTIAL"]);

export class Pusher {
  ready = false;
  sent = 0;
  private readonly db: SupabaseClient;
  private readonly log: Log;

  constructor(db: SupabaseClient, log: Log) {
    this.db = db;
    this.log = log;
  }

  async init() {
    const { data: secret } = await this.db.from("app_secrets").select("value").eq("key", "vapid_private").maybeSingle();
    const { data: pub } = await this.db.from("app_config").select("value").eq("key", "vapid_public").maybeSingle();
    let publicKey = pub?.value as string | undefined;
    let privateKey = secret?.value as string | undefined;
    if (!publicKey || !privateKey) {
      const keys = webpush.generateVAPIDKeys();
      publicKey = keys.publicKey;
      privateKey = keys.privateKey;
      const { error: e1 } = await this.db.from("app_secrets").upsert({ key: "vapid_private", value: privateKey });
      const { error: e2 } = await this.db.from("app_config").upsert({ key: "vapid_public", value: publicKey, updated_at: new Date().toISOString() });
      if (e1 || e2) throw new Error(`VAPID: ${(e1 ?? e2)!.message}`);
      this.log("info", "chaves de notificação geradas");
    }
    // Apple rejects VAPID tokens whose subject is not a real https URL or mailto (BadJwtToken).
    webpush.setVapidDetails("https://gostock-ia.vercel.app", publicKey, privateKey);
    this.ready = true;
  }

  /**
   * Periodic "everything is running" note. Sent straight to the devices (not stored as an alert),
   * with a fixed tag so each one replaces the previous on the lock screen.
   */
  async sendStatus(userId: string, note: StatusNote): Promise<number> {
    if (!this.ready) return 0;
    const { data: subs } = await this.db.from("push_subscriptions").select("id,endpoint,p256dh,auth").eq("user_id", userId);
    let n = 0;
    for (const s of subs ?? []) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint as string, keys: { p256dh: s.p256dh as string, auth: s.auth as string } },
          JSON.stringify({ title: note.title, body: note.body, tag: "gostock-status", url: "/" }),
          { TTL: 600, urgency: note.ok ? "low" : "normal", timeout: 10_000 },
        );
        n++;
        await this.db.from("push_subscriptions").update({ last_ok_at: new Date().toISOString() }).eq("id", s.id);
      } catch (e) {
        this.log("warn", "falha no aviso de status", { code: (e as { statusCode?: number }).statusCode });
      }
    }
    return n;
  }

  async flush() {
    if (!this.ready) return;
    const { data: alerts } = await this.db
      .from("alerts")
      .select("id,user_id,level,type,title,body,data,created_at")
      .is("pushed_at", null)
      .order("created_at", { ascending: true })
      .limit(20);
    if (!alerts?.length) return;
    // Mark first so a slow push service never causes duplicates.
    await this.db.from("alerts").update({ pushed_at: new Date().toISOString() }).in("id", alerts.map((a) => a.id));

    const { data: subs } = await this.db.from("push_subscriptions").select("id,user_id,endpoint,p256dh,auth,failures");
    if (!subs?.length) return;
    for (const a of alerts) {
      if (SILENT_TYPES.has(a.type as string)) continue;
      // Stale backlog (e.g. engine was down) is not news.
      if (Date.now() - Date.parse(a.created_at as string) > 30 * 60_000) continue;
      const payload = JSON.stringify({
        title: `GoStock.IA · ${a.title}`,
        body: a.body ?? "",
        tag: a.id,
        url: urlFor(a.type as string),
        level: a.level,
      });
      for (const s of subs.filter((x) => x.user_id === a.user_id)) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint as string, keys: { p256dh: s.p256dh as string, auth: s.auth as string } }, payload, {
            TTL: 3600,
            urgency: a.level === "critical" || a.type === "APPROVAL_REQUIRED" ? "high" : "normal",
            timeout: 10_000,
          });
          this.sent++;
          await this.db.from("push_subscriptions").update({ last_ok_at: new Date().toISOString(), failures: 0 }).eq("id", s.id);
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410 || Number(s.failures) >= 9) {
            await this.db.from("push_subscriptions").delete().eq("id", s.id);
            this.log("warn", "assinatura de notificação removida (aparelho desinscrito)", { code });
          } else {
            await this.db.from("push_subscriptions").update({ failures: Number(s.failures) + 1 }).eq("id", s.id);
            const body = String((e as { body?: unknown }).body ?? "").slice(0, 160);
            this.log("warn", "falha ao enviar notificação", { code, body, error: (e as Error).message.slice(0, 160) });
          }
        }
      }
    }
  }
}

export interface StatusNote {
  ok: boolean;
  title: string;
  body: string;
}

export interface PusherStatus {
  sendStatus(userId: string, note: StatusNote): Promise<number>;
}

function urlFor(type: string) {
  if (type === "APPROVAL_REQUIRED" || type.startsWith("BUY") || type.startsWith("SELL") || type.includes("REALIZED") || type === "EXECUTION_FAILED") return "/operacoes";
  if (type.startsWith("DEPOSIT") || type.startsWith("WITHDRAWAL") || type.startsWith("CONVERSION") || type === "WALLET_CREATED") return "/carteira";
  return "/alertas";
}
