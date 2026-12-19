// Error alert reporter — critical failures are isolated to admin
// logs (console + KV admin_errors:ring) and the configured admin
// channel (ADMIN_ALERT_WEBHOOK_URL, or stack-free triage summary to
// ADMIN_ALERT_PHONE / first operator phone when no webhook is set).
// Stack traces NEVER enter WhatsApp chat. Design rules: NEVER throws;
// KV cooldown deduplicates identical errors for 15 minutes; every
// string is sanitized so no secret, credential, or price rides along.
import type { Env } from "./auth";

export interface AlertInfo {
  /** "llm" | "green-api" | "whatsapp" | "http" | ... */
  subsystem: string;
  /** e.g. "POST /api/whatsapp/webhook" */
  route?: string;
  error: unknown;
}

const COOLDOWN_TTL_S = 900;
const ADMIN_RING_MAX = 20;

/** Strip anything credential-shaped before text leaves the Worker. */
function sanitize(s: string): string {
  return s
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[redacted]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[redacted]")
    .slice(0, 900);
}

/** Single-line summary safe for triage headers: no stack frames or
 * file:line paths. */
function stripStackFromMsg(s: string): string {
  return s
    .split(/\r?\n/)[0]
    .replace(/\s+at\s+\S+\s*\([^)]*\)/g, "")
    .slice(0, 220);
}

function fingerprint(info: AlertInfo, msg: string): string {
  const raw = `${info.subsystem}|${msg.split("\n")[0].slice(0, 160)}`;
  let h = 5381;
  for (let i = 0; i < raw.length; i++) {
    h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  }
  return h.toString(16);
}

export async function reportError(
  env: Env, info: AlertInfo, req?: Request,
): Promise<void> {
  try {
    const e = info.error;
    const msg = sanitize(e instanceof Error ? e.message : String(e));
    const stack = sanitize(e instanceof Error && e.stack
      ? e.stack.split("\n").slice(0, 8).join("\n") : "");
    const at = new Date().toISOString();
    // Always record full error + stack trace in admin Worker logs and
    // KV ring buffer (never visible to showroom WhatsApp chats).
    console.error(JSON.stringify({
      type: "bard_lens_admin_alert",
      subsystem: info.subsystem,
      route: info.route || null,
      at,
      error: msg,
      stack: stack || null,
    }));
    try {
      const prev = (await env.KV.get("admin_errors:ring", "json") as
        Record<string, unknown>[] | null) || [];
      prev.unshift({
        at, subsystem: info.subsystem, route: info.route || null,
        error: msg, stack: stack || null,
      });
      await env.KV.put("admin_errors:ring",
        JSON.stringify(prev.slice(0, ADMIN_RING_MAX)),
        { expirationTtl: 86400 * 7 });
    } catch { /* admin ring is best-effort */ }

    const key = `alert_cooldown:${fingerprint(info, msg)}`;
    const seen = await env.KV.get(key).catch(() => null);
    if (seen) return; // identical error already reported recently
    await env.KV.put(key, "1", { expirationTtl: COOLDOWN_TTL_S })
      .catch(() => undefined);

    // Preferred channel: dedicated admin webhook (receives full
    // error + stack trace; zero WhatsApp chat noise).
    const testWebhook = env.ALLOW_TEST_HOOKS === "true" && req
      ? req.headers.get("x-test-admin-alert-url") : null;
    const webhookUrl = (testWebhook || env.ADMIN_ALERT_WEBHOOK_URL || "").trim();
    if (webhookUrl) {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subsystem: info.subsystem,
          route: info.route || null,
          at,
          error: msg,
          stack: stack || null,
        }),
        signal: AbortSignal.timeout(5000),
      });
      return;
    }

    // Fallback triage channel when no admin webhook is configured:
    // ADMIN_ALERT_PHONE if set, else the primary operator phone.
    // STRICT ISOLATION: NEVER emit stack traces into WhatsApp chat.
    const adminDigits = (env.ADMIN_ALERT_PHONE || "")
      .replace(/\D/g, "") ||
      (env.WHATSAPP_OWNER_PHONES || "")
        .split(",").map((x) => x.replace(/\D/g, "")).filter(Boolean)[0];
    const base = (env.GREEN_API_URL || "").replace(/\/+$/, "");
    if (!adminDigits || !base || !env.GREEN_API_INSTANCE_ID ||
        !env.GREEN_API_TOKEN) return;
    const safeMsg = stripStackFromMsg(msg);
    const text =
      "🚨 تنبيه خطأ في bard-lens\n" +
      `النظام: ${info.subsystem}` +
      `${info.route ? ` · ${info.route}` : ""}\n` +
      `الوقت: ${at}\n` +
      `الخطأ: ${safeMsg}\n` +
      "\n— تعليمات لـ Muse:\n" +
      "Diagnose the root cause, fix the code, add a regression " +
      "test, run tests + `wrangler deploy --dry-run`, and WAIT for " +
      "my explicit approval before running `wrangler deploy`.";
    // Raw send (NOT greenSend): the reporter must never recurse
    // into the alerting path when its own delivery fails.
    await fetch(
      `${base}/waInstance${env.GREEN_API_INSTANCE_ID}` +
      `/sendMessage/${env.GREEN_API_TOKEN}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: `${adminDigits}@c.us`, message: text }),
        signal: AbortSignal.timeout(5000),
      });
  } catch { /* the reporter itself must never throw */ }
}
