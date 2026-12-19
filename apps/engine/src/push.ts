// Web Push: every new alert reaches the owner's installed app (iPhone lock
// screen) even with the app closed. The engine generates its own VAPID keys
// on first run (or seeds them from VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY env
// vars when set): public key in app_config (readable by the web app so it
// can subscribe), private key in app_secrets (service-role only).
import type { SupabaseClient } from "@supabase/supabase-js";
import webpush from "web-push";

type Log = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;

/** Simulated trades stay in the app; everything real pushes. */
const SILENT_TYPES = new Set(["PAPER_BUY", "PAPER_SELL", "PAPER_PARTIAL"]);

/** VAPID subject: a real https URL of the deployed app (Apple rejects
 *  malformed subjects). Override with VAPID_SUBJECT when the domain moves. */
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "https://gostockweb-production.up.railway.app";

export class Pusher {
  ready = false;
  sent = 0;
  private readonly db: SupabaseClient;
  private readonly log: Log;

  constructor(db: SupabaseClient, log: Log) {
    this.db = db;
    this.log = log;
  }

  async init(): Promise<void> {
    const { data: secret } = await this.db.from("app_secrets").select("value").eq("key", "vapid_private").maybeSingle();
    const { data: pub } = await this.db.from("app_config").select("value").eq("key", "vapid_public").maybeSingle();
    let privateKey = secret?.value as string | undefined;
    let publicKey = pub?.value as string | undefined;
    if (!privateKey || !publicKey) {
      const envPublic = process.env.VAPID_PUBLIC_KEY;
      const envPrivate = process.env.VAPID_PRIVATE_KEY;
      if (envPublic && envPrivate) {
        publicKey = envPublic;
        privateKey = envPrivate;
        this.log("info", "push: chaves VAPID carregadas do ambiente");
      } else {
        const keys = webpush.generateVAPIDKeys();
        publicKey = keys.publicKey;
        privateKey = keys.privateKey;
        // A fresh pair orphans every existing subscription (bound to the old
        // public key, they would 403 forever). Clear them so the owner
        // re-subscribes cleanly from the app instead of silently never
        // receiving anything.
        const { data: cleared } = await this.db
          .from("push_subscriptions")
          .delete()
          .neq("endpoint", "")
          .select("id");
        this.log("warn", "push: novas chaves VAPID geradas; subscriptions antigas removidas", {
          cleared: cleared?.length ?? 0,
        });
      }
      const now = new Date().toISOString();
      const a = await this.db.from("app_secrets").upsert({ key: "vapid_private", value: privateKey, updated_at: now });
      const b = await this.db.from("app_config").upsert({ key: "vapid_public", value: publicKey, updated_at: now });
      if (a.error || b.error) throw new Error(`vapid persist: ${a.error?.message ?? b.error?.message}`);
      this.log("info", "push: chaves VAPID prontas");
    }
    webpush.setVapidDetails(VAPID_SUBJECT, publicKey, privateKey);
    this.ready = true;
  }

  /** Direct note (engine started/stopped) to every device of one user.
   *  Returns how many devices accepted it. */
  async sendStatus(userId: string, note: StatusNote): Promise<number> {
    if (!this.ready) return 0;
    const { data: subs } = await this.db
      .from("push_subscriptions")
      .select("id,endpoint,p256dh,auth,failures")
      .eq("user_id", userId);
    let delivered = 0;
    for (const s of subs ?? []) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({
            title: note.title,
            body: note.body,
            tag: "gostock-status",
            url: "/",
            level: note.ok ? "info" : "critical",
          }),
          { TTL: 600, urgency: note.ok ? "low" : "high", timeout: 10_000 },
        );
        delivered += 1;
        this.sent += 1;
        await this.db
          .from("push_subscriptions")
          .update({ failures: 0, last_ok_at: new Date().toISOString() })
          .eq("id", s.id);
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        this.log("warn", "push status falhou", { code: code ?? null });
        if (code === 404 || code === 410) await this.db.from("push_subscriptions").delete().eq("id", s.id);
      }
    }
    return delivered;
  }

  /** Send every alert created since the last flush. Marks pushed_at first
   *  (claiming the rows atomically) so a crash never re-sends the same
   *  batch; transient push-service failures un-mark the alert so the next
   *  flush retries it (bounded by the 30-minute staleness cutoff). */
  async flush(): Promise<void> {
    if (!this.ready) return;
    try {
      const { data: alerts } = await this.db
        .from("alerts")
        .select("id,user_id,type,level,title,body,data,created_at")
        .is("pushed_at", null)
        .order("created_at", { ascending: true })
        .limit(20);
      if (!alerts?.length) return;
      const { data: claimed } = await this.db
        .from("alerts")
        .update({ pushed_at: new Date().toISOString() })
        .in("id", alerts.map((a) => a.id))
        .is("pushed_at", null)
        .select("id");
      const claimedIds = new Set((claimed ?? []).map((row) => row.id));
      const mine = alerts.filter((a) => claimedIds.has(a.id));
      if (!mine.length) return;

      const { data: subs } = await this.db
        .from("push_subscriptions")
        .select("id,user_id,endpoint,p256dh,auth,failures");
      if (!subs?.length) return;

      const staleBefore = Date.now() - 30 * 60_000;
      for (const a of mine) {
        if (SILENT_TYPES.has(a.type as string)) continue;
        if (new Date(a.created_at).getTime() < staleBefore) continue; // engine was down; don't spam old news
        const payload = JSON.stringify({
          title: `GoStock.IA · ${a.title}`,
          body: a.body ?? "",
          tag: a.id,
          url: urlFor(a.type as string),
          level: a.level,
        });
        let delivered = 0;
        let transientFailures = 0;
        for (const s of subs.filter((x) => x.user_id === a.user_id)) {
          try {
            await webpush.sendNotification(
              { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
              payload,
              {
                TTL: 3600,
                urgency: a.level === "critical" || a.type === "APPROVAL_REQUIRED" ? "high" : "normal",
                timeout: 10_000,
              },
            );
            delivered += 1;
            this.sent += 1;
            await this.db
              .from("push_subscriptions")
              .update({ failures: 0, last_ok_at: new Date().toISOString() })
              .eq("id", s.id);
          } catch (e) {
            const code = (e as { statusCode?: number }).statusCode;
            if (code === 404 || code === 410) {
              await this.db.from("push_subscriptions").delete().eq("id", s.id);
              this.log("info", "push: subscription expirada removida");
            } else if (code === undefined || code === 429 || code >= 500) {
              // Push-service hiccup / network: don't count it against the
              // subscription; retry the alert on the next flush.
              transientFailures += 1;
              this.log("warn", "push: falha transitória, tentará de novo", { code: code ?? null, type: a.type });
            } else {
              s.failures += 1;
              if (s.failures >= 9) {
                await this.db.from("push_subscriptions").delete().eq("id", s.id);
                this.log("warn", "push: subscription removida após falhas", { code });
              } else {
                await this.db.from("push_subscriptions").update({ failures: s.failures }).eq("id", s.id);
                this.log("warn", "push falhou", { code, failures: s.failures });
              }
            }
          }
        }
        if (delivered === 0 && transientFailures > 0) {
          await this.db.from("alerts").update({ pushed_at: null }).eq("id", a.id);
        }
      }
    } catch (e) {
      this.log("warn", "push flush falhou", { error: e instanceof Error ? e.message : String(e) });
    }
  }
}

export interface StatusNote {
  ok: boolean;
  title: string;
  body: string;
}

export interface PusherStatus {
  sendStatus: (userId: string, note: StatusNote) => Promise<number>;
}

function urlFor(type: string): string {
  if (type === "APPROVAL_REQUIRED" || type.startsWith("BUY") || type.startsWith("SELL") || type.includes("REALIZED"))
    return "/operacoes";
  if (type.startsWith("DEPOSIT") || type.startsWith("WITHDRAWAL") || type.startsWith("CONVERSION") || type === "DAILY_SUMMARY")
    return "/";
  return "/alertas";
}
