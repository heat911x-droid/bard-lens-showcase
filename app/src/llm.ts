// Chat LLM for the WhatsApp consultant, with layered failover:
//   A) Groq free tier (OpenAI-compatible Chat Completions) — PRIMARY
//      for live showroom text: model qwen/qwen3.8-27b (a Preview
//      reasoning model), automatic retry on the Production model
//      openai/gpt-oss-120b when the primary errors (429/400/404/5xx/
//      timeout) OR returns empty output — qwen can burn its whole
//      token budget inside <think>...</think> and answer with
//      nothing. temperature 0.6, max_tokens 1800, 28 s timeout,
//      <think> blocks stripped;
//   T2) Unified Proxy assistant (gpt-6.1-sol-low, 12 s) — when Groq
//      fails, and as the clean-retry path when the post-LLM price
//      verifier rejects a reply (callers pass skipGroq);
//   T3) Unified Proxy emergency backup (deepseek-v4.1-flash, 10 s)
//      on an independent upstream;
//   B) the SOL_PROXY service binding (legacy proxy) — GATED OFF by
//      default (SOL_PROXY_ENABLED="true" re-enables it): the proxy
//      upstream account is inactive and it would also receive Groq's
//      model ID, which it does not serve;
//   C) Cloudflare Workers AI (llama-4-scout) — always bound;
// text is null when every leg fails so callers fall back to the
// deterministic D1 formatter. The bot never goes dark.
import type { Env } from "./auth";

export interface ChatMsg {
  role: "system" | "user" | "assistant";
  content: string;
}

const BROWSER_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1";
const AI_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const TIMEOUT_MS = 12_000;
const LEG_A_TIMEOUT_MS = 28_000;
const GROQ_DEFAULT_URL =
  "https://api.groq.com/openai/v1/chat/completions";
const GROQ_DEFAULT_MODEL = "qwen/qwen3.8-27b";
const GROQ_FALLBACK_MODEL = "openai/gpt-oss-120b";

/** Defensive secret hygiene: strip surrounding whitespace, accidental
 * surrounding quotes, and a duplicated "Bearer " prefix before the
 * key is placed in the Authorization header. */
export function cleanKey(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let k = raw.trim().replace(/^["']+|["']+$/g, "").trim();
  if (/^bearer\s+/i.test(k)) k = k.replace(/^bearer\s+/i, "").trim();
  return k || undefined;
}

/** Normalize a base URL to its Chat Completions endpoint, never
 * duplicating /v1: a full ".../chat/completions" stays as-is,
 * ".../v1" gains "/chat/completions", anything else gains
 * "/v1/chat/completions". */
function chatUrl(base: string): string {
  const b = base.replace(/\/+$/, "");
  if (b.endsWith("/chat/completions")) return b;
  if (b.endsWith("/v1")) return `${b}/chat/completions`;
  return `${b}/v1/chat/completions`;
}

/** qwen3 may emit <think>...</think> reasoning before the answer —
 * WhatsApp must only ever receive the clean final response. An
 * unclosed trailing <think> (truncated reply) is dropped whole. */
export function stripThink(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/i, "")
    .trim();
}

function extractContent(data: unknown): string | null {
  const d = data as {
    choices?: { message?: { content?: string } }[];
    response?: string;
  };
  const c = d?.choices?.[0]?.message?.content;
  if (typeof c === "string" && c.trim()) return c.trim();
  if (typeof d?.response === "string" && d.response.trim()) {
    return d.response.trim();
  }
  return null;
}

type HttpError = Error & { status?: number };

/** One Groq Chat Completions call. Errors carry the HTTP status and
 * the first 200 chars of the provider's error body (provider text
 * only — never request data or credentials). */
async function postGroqOnce(
  url: string, apiKey: string | undefined, model: string,
  messages: ChatMsg[],
): Promise<string | null> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model, messages, temperature: 0.6, max_tokens: 1800,
    }),
    signal: AbortSignal.timeout(LEG_A_TIMEOUT_MS),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    const err = new Error(
      `HTTP ${res.status}: ${bodyText.slice(0, 200)}`) as HttpError;
    err.status = res.status;
    throw err;
  }
  const text = extractContent(await res.json());
  return text ? stripThink(text) || null : null;
}

/** Leg A: primary model first; retry ONCE with the Production
 * fallback model when the primary (a) throws a retryable error —
 * 429 (rate limit), 400 (model rejected), 404 (model not on this
 * org), any 5xx, or a status-less failure such as a timeout — or
 * (b) returns EMPTY output: the qwen Preview reasoning model can
 * exhaust max_tokens inside <think>...</think>, leaving nothing
 * after stripping, and that must fall back exactly like an error. */
async function postGroq(
  base: string, apiKey: string | undefined, model: string,
  messages: ChatMsg[],
): Promise<string | null> {
  const url = chatUrl(base);
  const canFallBack = model !== GROQ_FALLBACK_MODEL;
  let text: string | null;
  try {
    text = await postGroqOnce(url, apiKey, model, messages);
  } catch (e) {
    const status = (e as HttpError)?.status;
    const retryable = status === undefined || status === 429 ||
      status === 400 || status === 404 || status >= 500;
    if (retryable && canFallBack) {
      console.log(`groq ${model} failed (${status ?? "no-status"}); ` +
        `retrying with ${GROQ_FALLBACK_MODEL}`);
      return await postGroqOnce(url, apiKey, GROQ_FALLBACK_MODEL,
        messages);
    }
    throw e;
  }
  if (!text && canFallBack) {
    console.log(`groq ${model} returned empty output ` +
      `(think-budget exhaustion?); retrying with ` +
      GROQ_FALLBACK_MODEL);
    return await postGroqOnce(url, apiKey, GROQ_FALLBACK_MODEL,
      messages);
  }
  return text;
}

const VALID_ROLES = new Set(["system", "user", "assistant"]);

/** Strictly sanitize outbound Chat Completions messages before ANY
 * provider leg sees them:
 *  - Drops malformed items or unsupported roles.
 *  - Coerces content to a trimmed string (extracting .text parts if
 *    an array/object slips in, never emitting "[object Object]").
 *  - Drops empty/whitespace turns so Groq never returns HTTP 400
 *    ("'messages.1' : for 'role:user' ...").
 *  - Strips extra keys (strictly { role, content }).
 *  - Ensures at least one non-empty user turn exists. */
export function sanitizeMessages(messages: unknown[]): ChatMsg[] {
  const out: ChatMsg[] = [];
  for (const raw of Array.isArray(messages) ? messages : []) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as { role?: unknown; content?: unknown };
    const role = typeof rec.role === "string" ? rec.role.trim() : "";
    if (!VALID_ROLES.has(role)) continue;
    let content = "";
    if (typeof rec.content === "string") {
      content = rec.content.trim();
    } else if (Array.isArray(rec.content)) {
      content = rec.content
        .map((p) => {
          if (typeof p === "string") return p.trim();
          if (p && typeof p === "object" &&
              typeof (p as { text?: unknown }).text === "string") {
            return ((p as { text: string }).text).trim();
          }
          return "";
        })
        .filter(Boolean)
        .join("\n")
        .trim();
    } else if (rec.content && typeof rec.content === "object" &&
        typeof (rec.content as { text?: unknown }).text === "string") {
      content = (rec.content as { text: string }).text.trim();
    }
    if (!content) continue;
    out.push({ role: role as ChatMsg["role"], content });
  }
  if (!out.some((m) => m.role === "user")) {
    out.push({ role: "user", content: "[رسالة بدون نص]" });
  }
  return out;
}

/** Detect same-zone Cloudflare *.workers.dev URLs that Cloudflare
 * blocks with HTTP 404 error code 1042 when invoked via public
 * fetch() from another Worker. Such Workers MUST be reached through
 * a Service Binding (Fetcher), never public fetch(). */
export function isSameZoneWorkersDev(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host.endsWith(".workers.dev");
  } catch {
    return false;
  }
}

/** One Unified Proxy Chat Completions call (Tiers 2/3). Same
 * consultant parameters as Groq (temperature 0.6, max_tokens 1800)
 * and the same <think> stripping — a proxy reply is held to exactly
 * the same standard as a Groq reply before the verifier sees it.
 * Uses a Cloudflare Service Binding when provided to avoid 1042. */
async function postProxyOnce(
  url: string, apiKey: string, model: string, messages: ChatMsg[],
  timeoutMs: number, viaBinding?: Fetcher,
): Promise<string | null> {
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": BROWSER_UA,
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model, messages, temperature: 0.6, max_tokens: 1800,
    }),
    signal: AbortSignal.timeout(Math.max(1_000, timeoutMs)),
  };
  const res = viaBinding
    ? await viaBinding.fetch(new Request(url, init))
    : await fetch(url, init);
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    const err = new Error(
      `HTTP ${res.status}: ${bodyText.slice(0, 200)}`) as HttpError;
    err.status = res.status;
    throw err;
  }
  const text = extractContent(await res.json());
  return text ? stripThink(text) || null : null;
}

async function postChat(
  url: string, apiKey: string | undefined, model: string,
  messages: ChatMsg[], viaBinding?: Fetcher,
): Promise<string | null> {
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": BROWSER_UA,
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ model, messages, temperature: 0.2 }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  const res = viaBinding ? await viaBinding.fetch(new Request(url, init))
    : await fetch(url, init);
  if (!res.ok) throw new Error(`llm_http_${res.status}`);
  return extractContent(await res.json());
}

function testHook(env: Env, req: Request | undefined, name: string) {
  if (env.ALLOW_TEST_HOOKS !== "true" || !req) return null;
  return req.headers.get(name);
}

export interface LLMResult {
  text: string | null;
  engine: string;
  /** Sanitized last-leg failure (error class/status only — never
   * credentials), present when every leg failed. */
  error?: string;
  /** Leg A (Groq) diagnostics — ALWAYS populated, even when a
   * fallback leg served the reply, so /status can show the real
   * reason Leg A did not serve. error is null only on Leg A success. */
  legA: { ms: number; error: string | null };
  /** Every failed leg in order (tier + sanitized reason) — feeds
   * the diag ring buffer so fast multi-tier failures stay
   * inspectable after the fact. */
  legs: { leg: string; error: string }[];
}

export async function callLLM(
  env: Env, messages: ChatMsg[], req?: Request,
  opts?: { skipGroq?: boolean; deadlineAt?: number },
): Promise<LLMResult> {
  // Always sanitize messages BEFORE any provider leg sees them.
  const safeMessages = sanitizeMessages(messages);
  // Total deadline budget for the whole message path (Cloudflare kills
  // ctx.waitUntil work at ~30s): callers pass deadlineAt = message start
  // + 25s. The last-resort retry below only fires when at least 8s of
  // budget remain, so a doomed retry never eats the template fallback.
  const dlHook = testHook(env, req, "x-test-deadline-ms");
  const deadlineAt = dlHook && Number.isFinite(Number(dlHook))
    ? Date.now() + Number(dlHook)
    : (opts?.deadlineAt ?? Date.now() + 25_000);
  const model = (env.LLM_PROXY_MODEL || GROQ_DEFAULT_MODEL).trim();
  let lastError = "no_leg_configured";
  const legA: LLMResult["legA"] = { ms: 0, error: "missing_env" };
  const legs: LLMResult["legs"] = [];
  const note = (leg: string, e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    lastError = `${leg}: ${msg}`.slice(0, 160);
    legs.push({ leg, error: msg.slice(0, 120) });
    console.log(`llm ${leg} leg failed:`, msg);
  };
  // Leg A — Groq Chat Completions (or the test mock, via header
  // hook). Env values are trimmed defensively (a stray space in a
  // secret would otherwise fail every call silently). Skipped when
  // the caller is the post-LLM verifier asking for a clean retry:
  // re-asking the engine that just hallucinated helps no one.
  const testUrl = testHook(env, req, "x-test-llm-url");
  const proxyUrl = (testUrl || env.LLM_PROXY_URL ||
    GROQ_DEFAULT_URL).trim();
  const proxyKey = cleanKey(env.LLM_PROXY_API_KEY);
  if (opts?.skipGroq) {
    legA.error = "skipped_verifier_retry";
  } else if (proxyUrl && (proxyKey || testUrl)) {
    const a0 = Date.now();
    try {
      const text = await postGroq(proxyUrl, proxyKey, model, safeMessages);
      legA.ms = Date.now() - a0;
      if (text) {
        legA.error = null;
        return { legs, text, engine: "groq", legA };
      }
      legA.error = "empty_output";
      lastError = "groq: empty_output";
    } catch (e) {
      legA.ms = Date.now() - a0;
      legA.error = (e instanceof Error ? e.message : String(e))
        .slice(0, 220);
      note("groq", e);
    }
  }
  // Tiers 2/3 — Unified Proxy assistants. Prefer Cloudflare Service
  // Binding (env.UNIFIED_PROXY -> unified-proxy) to avoid Cloudflare
  // same-zone public fetch error 1042. Public fetch() is allowed ONLY
  // for non-workers.dev external routes (or local test hooks).
  const testUpUrl = testHook(env, req, "x-test-unified-url");
  const upUrlRaw = (testUpUrl || env.UNIFIED_PROXY_URL || "").trim();
  const upKey = cleanKey(testHook(env, req, "x-test-unified-key") ||
    env.UNIFIED_PROXY_KEY || undefined);
  const upBinding = testUpUrl ? undefined : env.UNIFIED_PROXY;
  const upTarget = upUrlRaw ||
    (upBinding ? "https://unified-proxy.internal/v1/chat/completions" : "");
  if (upTarget && upKey) {
    if (!upBinding && isSameZoneWorkersDev(upTarget)) {
      // Never issue a doomed same-zone *.workers.dev public fetch (1042).
      note("proxy_sol",
        new Error("same_zone_workers_dev_requires_service_binding"));
    } else {
      const tiers: [string, string, number][] = [
        ["proxy_sol",
          (env.UNIFIED_PROXY_TEXT_MODEL || "gpt-6.1-sol-low").trim(),
          12_000],
        ["proxy_deepseek",
          (env.UNIFIED_PROXY_BACKUP_MODEL || "deepseek-v4.1-flash").trim(),
          10_000],
      ];
      for (const [engine, tierModel, timeoutMs] of tiers) {
        const rem = deadlineAt - Date.now();
        if (rem < 1_500) break;
        try {
          const text = await postProxyOnce(
            upTarget, upKey, tierModel, safeMessages,
            Math.min(timeoutMs, rem), upBinding);
          if (text) return { legs, text, engine, legA };
          lastError = `${engine}: empty_response`;
        } catch (e) {
          note(engine, e);
        }
      }
    }
  }
  // Leg B — service binding to the legacy proxy. GATED OFF unless
  // SOL_PROXY_ENABLED="true": the proxy upstream is inactive, and
  // this leg would send it Groq's model ID, which it never served.
  if (env.SOL_PROXY_ENABLED === "true" && env.SOL_PROXY &&
      env.SOL_PROXY_API_KEY) {
    try {
      const text = await postChat(
        "https://sol-proxy.internal/v1/chat/completions",
        env.SOL_PROXY_API_KEY, model, safeMessages, env.SOL_PROXY);
      if (text) return { legs, text, engine: "llm_binding", legA };
      lastError = "binding: empty_response";
    } catch (e) {
      note("binding", e);
    }
  }
  // Leg C — Workers AI (test hook mocks this leg locally). A timeout on
  // this last-resort leg is transient by nature, so it gets ONE retry
  // (same 12s window) before the failure is reported — but only when the
  // caller's total deadline budget still has >= 8s left, so the retry can
  // never push the request past Cloudflare's ~30s waitUntil ceiling
  // (2026-12-03 alert: a single 12s ai_timeout dropped the user to the
  // template while every upstream leg was briefly down). The mock
  // honours {timeout_once: true} so tests can drive the retry path
  // deterministically.
  const aiMock = testHook(env, req, "x-test-ai-mock");
  let aiMockParsed: { content?: unknown; timeout_once?: unknown } | null =
    null;
  if (aiMock) {
    try {
      aiMockParsed = JSON.parse(new TextDecoder().decode(
        Uint8Array.from(atob(aiMock.replace(/-/g, "+").replace(/_/g, "/")),
          (c) => c.charCodeAt(0))));
    } catch { /* fall through to the real binding */ }
  }
  if (env.AI || aiMockParsed?.content) {
    const windows = [TIMEOUT_MS, TIMEOUT_MS];
    for (let attempt = 0; attempt < windows.length; attempt++) {
      try {
        let text: string | null = null;
        if (aiMockParsed?.content) {
          if (aiMockParsed.timeout_once && attempt === 0) {
            throw new Error("ai_timeout");
          }
          text = String(aiMockParsed.content);
        } else if (env.AI) {
          const out = await Promise.race([
            env.AI.run(AI_MODEL, { messages: safeMessages, max_tokens: 1024 }),
            new Promise((_, rej) => setTimeout(
              () => rej(new Error("ai_timeout")), windows[attempt])),
          ]);
          text = extractContent(out);
        }
        if (text) return { legs, text, engine: "workers_ai", legA };
        lastError = "workers_ai: empty_response";
        break;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("ai_timeout") &&
            attempt < windows.length - 1 &&
            deadlineAt - Date.now() >= 8_000) continue;
        note("workers_ai", e);
        break;
      }
    }
  }
  return { legs, text: null, engine: "none", error: lastError, legA };
}
