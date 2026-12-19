// Two-tier PIN auth: PBKDF2-SHA256 salted PIN hashes in Worker secrets,
// HMAC-signed session tokens, KV-backed rate limiting.

export type Role = "owner" | "sales";

export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  SOL_PROXY?: Fetcher;
  /** Cloudflare Service Binding to the unified proxy Worker
   * (unified-proxy) — avoids same-zone *.workers.dev public fetch 1042. */
  UNIFIED_PROXY?: Fetcher;
  /** Legacy proxy legs (LLM Leg B + vision primary) run ONLY when
   * this is exactly "true" — the proxy upstream is inactive, so the
   * default path never wastes latency on it. */
  SOL_PROXY_ENABLED?: string;
  AI?: { run: (model: string, inputs: unknown) => Promise<unknown> };
  OWNER_PIN_HASH?: string;
  SALES_PIN_HASH?: string;
  SESSION_SECRET?: string;
  SOL_PROXY_API_KEY?: string;
  VISION_MOCK_JSON?: string;
  ALLOW_DEMO?: string;
  ALLOW_TEST_HOOKS?: string;
  VISION_RATE_LIMIT?: string;
  GREEN_API_URL?: string;
  GREEN_API_INSTANCE_ID?: string;
  GREEN_API_TOKEN?: string;
  WHATSAPP_WEBHOOK_SECRET?: string;
  WHATSAPP_OWNER_PHONES?: string;
  WHATSAPP_SALES_PHONES?: string;
  /** Dedicated admin error-alert channel (webhook URL or phone).
   * When ADMIN_ALERT_WEBHOOK_URL is set, alerts go there + logs only
   * (never into WhatsApp chat). */
  ADMIN_ALERT_WEBHOOK_URL?: string;
  ADMIN_ALERT_PHONE?: string;
  /** Per-number staff identities (v3.6.9): JSON object mapping
   * normalized digits -> {"name", "address"}. Staged as a secret at
   * deploy time; test configs carry test values. No number is ever
   * hardcoded in app source. */
  WHATSAPP_STAFF_IDENTITIES?: string;
  LLM_PROXY_URL?: string;
  LLM_PROXY_MODEL?: string;
  LLM_PROXY_API_KEY?: string;
  /** Unified Proxy Worker (role-optimized routing): Vision primary
   * + text Tier 2/3. URL/KEY are secrets; models are plain vars. */
  UNIFIED_PROXY_URL?: string;
  UNIFIED_PROXY_KEY?: string;
  UNIFIED_PROXY_VISION_MODEL?: string;
  UNIFIED_PROXY_TEXT_MODEL?: string;
  UNIFIED_PROXY_BACKUP_MODEL?: string;
  GEMINI_API_KEY?: string;
  GEMINI_VISION_STAGE1_MODEL?: string;
  GEMINI_VISION_STAGE2_MODEL?: string;
  GEMINI_VISION_FALLBACK_MODEL?: string;
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const b = atob(s);
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

/** Hash format: pbkdf2$<iterations>$<salt b64>$<hash b64> (see scripts/hash_pin.mjs). */
export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  try {
    if (typeof pin !== "string" || !pin || typeof stored !== "string") return false;
    const parts = stored.split("$");
    if (parts.length !== 4) return false;
    const [scheme, iterStr, saltB64, hashB64] = parts;
    if (scheme !== "pbkdf2") return false;
    if (!/^\d+$/.test(iterStr)) return false;
    const iterations = Number(iterStr);
    if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 300_000) {
      return false;
    }
    const salt = unb64(saltB64);
    const expected = unb64(hashB64);
    if (salt.length < 8 || expected.length < 16) return false;
    const key = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
      key, expected.length * 8);
    const got = new Uint8Array(bits);
    if (got.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < got.length; i++) diff |= got[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

interface TokenPayload {
  role: Role;
  exp: number;
  jti?: string;
}

async function parseVerifiedToken(env: Env, token: string | null): Promise<TokenPayload | null> {
  if (!token || !env.SESSION_SECRET) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = b64url(await hmac(env.SESSION_SECRET, body));
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as {
      role?: unknown;
      exp?: unknown;
      jti?: unknown;
    };
    if (payload.role !== "owner" && payload.role !== "sales") return null;
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
    const jti = typeof payload.jti === "string" && payload.jti ? payload.jti : undefined;
    return { role: payload.role, exp: payload.exp, jti };
  } catch {
    return null;
  }
}

export async function issueToken(env: Env, role: Role): Promise<string> {
  const payload = {
    role,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    jti: crypto.randomUUID(),
  };
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = b64url(await hmac(env.SESSION_SECRET || "", body));
  return `${body}.${sig}`;
}

export async function revokeToken(env: Env, token: string | null): Promise<boolean> {
  if (!env.KV) return false;
  const payload = await parseVerifiedToken(env, token);
  if (!payload || !payload.jti) return false;
  const remaining = Math.floor(payload.exp - Math.floor(Date.now() / 1000));
  if (remaining <= 0) return true;
  await env.KV.put(`revoked_jti:${payload.jti}`, "1", {
    expirationTtl: Math.max(60, remaining),
  });
  return true;
}

export async function verifyToken(env: Env, token: string | null): Promise<Role | null> {
  const payload = await parseVerifiedToken(env, token);
  if (!payload) return null;
  if (payload.exp < Math.floor(Date.now() / 1000)) return null;
  if (payload.jti) {
    if (!env.KV) return null;
    try {
      const revoked = await env.KV.get(`revoked_jti:${payload.jti}`);
      if (revoked !== null) return null;
    } catch {
      return null;
    }
  }
  return payload.role;
}

export function tokenFromRequest(req: Request): string | null {
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  const cookie = req.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)bardlens_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** KV counter rate limit; returns true when the caller is OVER the limit. */
export async function rateLimited(
  env: Env, key: string, limit: number, windowSec: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const bucket = Math.floor(now / windowSec);
  const k = `rl:${key}:${bucket}`;
  const cur = parseInt((await env.KV.get(k)) || "0", 10);
  if (cur >= limit) return true;
  await env.KV.put(k, String(cur + 1), { expirationTtl: windowSec * 2 });
  return false;
}

/** Signed URL signature for /api/assets/* (HMAC over path+exp). */
export async function signAssetPath(env: Env, path: string, exp: number): Promise<string> {
  return b64url(await hmac(env.SESSION_SECRET || "", `asset:${path}:${exp}`));
}
export async function verifyAssetSig(
  env: Env, path: string, exp: number, sig: string): Promise<boolean> {
  // No signing secret configured -> NOTHING is verifiable. Without
  // this guard the HMAC would be computed with an empty key, which
  // anyone can replicate.
  if (!env.SESSION_SECRET) return false;
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = await signAssetPath(env, path, exp);
  if (sig.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export { b64 };
