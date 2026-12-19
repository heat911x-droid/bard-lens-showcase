// Vision engines: PRIMARY = the Unified Proxy (gpt-6.1-sol) when
// UNIFIED_PROXY_URL/KEY are configured — a frontier model reads
// nameplates far more reliably than the small failover models. Its
// failure (or absence) falls back to Cloudflare Workers AI vision
// (@cf/meta/llama-4-scout). The owner's sol-proxy proxy via
// SERVICE BINDING is GATED OFF by default (SOL_PROXY_ENABLED="true"
// restores it): its upstream account is inactive and it 401s every
// call, so trying it only added dead latency to every photo.
// Plus the deterministic family-scoring stage that runs on D1 data
// (no model involved).

import type { Env } from "./auth";
import { codeKey, fuzzyBestKey } from "./arabic";
import { cleanKey, isSameZoneWorkersDev } from "./llm";

export interface Fingerprint {
  equipment_type: string | null;
  cooling_mode_hint: string | null;
  orientation: string | null;
  door_type: string | null;
  door_count: number | null;
  body_material: string | null;
  glass_shape: string | null;
  color: string | null;
  visible_cues: string | null;
  confidence: number | null;
  reasoning_ar: string | null;
}

export interface VisionResult {
  nameplate_code: string | null;
  /** Rated temperature range read off the nameplate, raw text
   * (e.g. "-20~-15") or null when not visible. A sub-zero range is
   * hard evidence of a freezer — see coerceResult. */
  temp_range_c: string | null;
  /** Verbatim text read off the sticker (V2.5) — its tokens are
   * cross-verified against D1 SKUs with the OCR-confusion matcher. */
  raw_sticker_text: string | null;
  temp_min_c: number | null;
  temp_max_c: number | null;
  fingerprint: Fingerprint;
}

const BROWSER_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1";

const VISION_PROMPT = `You are the vision engine for a commercial refrigeration showroom catalog.
Look at the photo and answer with STRICT JSON ONLY (no markdown, no commentary):
{
  "nameplate_code": "<the model/SKU code EXACTLY as printed on a badge, label or the unit itself — or null>",
  "raw_sticker_text": "<ALL text visible on the rating sticker, copied verbatim in reading order — or null>",
  "temp_range_c": "<the rated temperature range printed on the nameplate, copied verbatim (e.g. '-20~-15' or '0~10') — or null if not visible>",
  "temp_min_c": <the LOWEST number of that range as a number (e.g. -20) — or null>,
  "temp_max_c": <the HIGHEST number of that range as a number (e.g. -15) — or null>,
  "fingerprint": {
    "equipment_type": "<one of: glass_display_cooler, glass_display_freezer, counter_chiller, counter_freezer, cake_showcase, deli_display_counter, meat_chiller, sushi_cooler, rose_cooler, chest_freezer_flat, chest_freezer_curved, solid_door_fridge, solid_door_freezer, open_chiller, back_bar_cooler, pharma_cooler, cold_room, evaporative_air_cooler, split_ac, unknown>",
    "cooling_mode_hint": "<one of: cooler, freezer, dual, ac_cool_heat, air_cooler, unknown>",
    "orientation": "<one of: vertical_upright, horizontal_chest, horizontal_deli, counter_top, under_counter, wall_mount, mobile_floor, walk_in, unknown>",
    "door_type": "<one of: glass_hinged, glass_sliding, solid_hinged, two_side_glass, four_side_glass, open_front, none, unknown>",
    "door_count": <integer or null>,
    "body_material": "<one of: stainless_steel, painted_metal, plastic, glass_frame, unknown>",
    "glass_shape": "<one of: flat, curved, square, none, unknown>",
    "color": "<dominant body color: white, black, silver, stainless, beige, other, unknown>",
    "visible_cues": "<short description of distinctive visual features>",
    "confidence": <0.0 to 1.0>,
    "reasoning_ar": "<one short Arabic sentence explaining the match reasoning>"
  }
}
Read the nameplate FIRST — an exact code beats any visual guess.
STRICT RULES: if no code is clearly legible, nameplate_code MUST be
null — never guess, complete, or "correct" a partial code from
memory or from what the unit looks like. Copy temp_range_c verbatim
from the rating label when visible; a range reaching below -10
means the unit is a freezer regardless of its shape.`;

/** Strip preambles/fences and parse the first JSON object. */
export function sanitizeJson(text: string): Record<string, unknown> | null {
  if (!text) return null;
  let t = text.trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch {
    return null;
  }
}

function coerceResult(raw: Record<string, unknown> | null): VisionResult | null {
  if (!raw) return null;
  const fp = (raw.fingerprint || {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v !== "unknown" ? v : null);
  const tempRange = typeof raw.temp_range_c === "string" && raw.temp_range_c
    ? raw.temp_range_c : null;
  // Structured temps win; the verbatim range text is the fallback
  // source (older prompts / test mocks provide only the text).
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v)
    ? v : null);
  let tempMin = num(raw.temp_min_c), tempMax = num(raw.temp_max_c);
  if ((tempMin === null || tempMax === null) && tempRange) {
    const nums = (tempRange.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    if (nums.length) {
      if (tempMin === null) tempMin = Math.min(...nums);
      if (tempMax === null) tempMax = Math.max(...nums);
    }
  }
  // Physics beats shape: a nameplate range reaching <= -10°C (or
  // topping out at/below 0) is a freezer, even if the vision model
  // guessed "cooler" from the unit's looks (dual keeps its hint).
  let coolingHint = str(fp.cooling_mode_hint);
  if (coolingHint !== "freezer" && coolingHint !== "dual" &&
      ((tempMin !== null && tempMin <= -10) ||
       (tempMax !== null && tempMax <= 0))) {
    coolingHint = "freezer";
  }
  return {
    nameplate_code: typeof raw.nameplate_code === "string" && raw.nameplate_code
      ? raw.nameplate_code : null,
    temp_range_c: tempRange,
    raw_sticker_text: typeof raw.raw_sticker_text === "string" &&
      raw.raw_sticker_text ? raw.raw_sticker_text : null,
    temp_min_c: tempMin,
    temp_max_c: tempMax,
    fingerprint: {
      equipment_type: str(fp.equipment_type),
      cooling_mode_hint: coolingHint,
      orientation: str(fp.orientation),
      door_type: str(fp.door_type),
      door_count: typeof fp.door_count === "number" ? fp.door_count : null,
      body_material: str(fp.body_material),
      glass_shape: str(fp.glass_shape),
      color: str(fp.color),
      visible_cues: typeof fp.visible_cues === "string" ? fp.visible_cues : null,
      confidence: typeof fp.confidence === "number" ? fp.confidence : null,
      reasoning_ar: typeof fp.reasoning_ar === "string" ? fp.reasoning_ar : null,
    },
  };
}

async function callSolProxy(env: Env, imageB64: string): Promise<VisionResult> {
  if (!env.SOL_PROXY) throw new Error("sol_proxy_binding_missing");
  const res = await env.SOL_PROXY.fetch(
    "https://sol-proxy.internal/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": BROWSER_UA,
        ...(env.SOL_PROXY_API_KEY
          ? { Authorization: `Bearer ${env.SOL_PROXY_API_KEY}` } : {}),
      },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        stream: false,
        max_completion_tokens: 1500,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: VISION_PROMPT },
            { type: "image_url", image_url: {
              url: `data:image/jpeg;base64,${imageB64}` } },
          ],
        }],
      }),
      signal: AbortSignal.timeout(12000),
    });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`sol_proxy_http_${res.status}:${body}`);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const out = coerceResult(sanitizeJson(data.choices?.[0]?.message?.content || ""));
  if (!out) throw new Error("sol_proxy_bad_json");
  return out;
}

async function callWorkersAI(env: Env, imageB64: string): Promise<VisionResult> {
  if (!env.AI) throw new Error("workers_ai_binding_missing");
  const result = (await env.AI.run("@cf/meta/llama-4-scout-17b-16e-instruct", {
    messages: [{
      role: "user",
      content: [
        { type: "text", text: VISION_PROMPT },
        { type: "image_url", image_url: {
          url: `data:image/jpeg;base64,${imageB64}` } },
      ],
    }],
    max_tokens: 1200,
  })) as { response?: unknown };
  const raw = typeof result.response === "string"
    ? result.response : JSON.stringify(result.response ?? result ?? "");
  const out = coerceResult(sanitizeJson(raw));
  if (!out) throw new Error("workers_ai_bad_json");
  return out;
}

const UNIFIED_VISION_PROMPT = `You are the vision engine for a commercial refrigeration showroom catalog.
Look at the photo and answer with STRICT JSON ONLY (no markdown, no commentary):
{
  "detected_code": "<the model/SKU code EXACTLY as printed on a badge, label or the unit itself — or null>",
  "raw_sticker_text": "<ALL text visible on the rating sticker, copied verbatim in reading order — or null>",
  "temp_min_c": <the LOWEST number of the rated temperature range on the nameplate as a number (e.g. -20) — or null>,
  "temp_max_c": <the HIGHEST number of that range as a number (e.g. -15) — or null>,
  "unit_type": "<one of: glass_display_cooler, glass_display_freezer, counter_chiller, counter_freezer, cake_showcase, deli_display_counter, meat_chiller, sushi_cooler, rose_cooler, chest_freezer_flat, chest_freezer_curved, solid_door_fridge, solid_door_freezer, open_chiller, back_bar_cooler, pharma_cooler, cold_room, evaporative_air_cooler, split_ac, unknown>",
  "door_count": <integer or null>,
  "confidence": <0.0 to 1.0>,
  "fingerprint": {
    "equipment_type": "<same unit_type value>",
    "cooling_mode_hint": "<one of: cooler, freezer, dual, ac_cool_heat, air_cooler, unknown>",
    "orientation": "<one of: vertical_upright, horizontal_chest, horizontal_deli, counter_top, under_counter, wall_mount, mobile_floor, walk_in, unknown>",
    "door_type": "<one of: glass_hinged, glass_sliding, solid_hinged, two_side_glass, four_side_glass, open_front, none, unknown>",
    "door_count": <integer or null>,
    "body_material": "<one of: stainless_steel, painted_metal, plastic, glass_frame, unknown>",
    "glass_shape": "<one of: flat, curved, square, none, unknown>",
    "color": "<dominant body color: white, black, silver, stainless, beige, other, unknown>",
    "visible_cues": "<short description of distinctive visual features>",
    "confidence": <0.0 to 1.0>,
    "reasoning_ar": "<one short Arabic sentence explaining the match reasoning>"
  }
}
Read the nameplate FIRST — an exact code beats any visual guess.
STRICT RULES: if no code is clearly legible, detected_code MUST be
null — never guess, complete, or "correct" a partial code from
memory or from what the unit looks like. Copy the temperature range
from the rating label when visible; a range reaching below -10
means the unit is a freezer regardless of its shape.`;

/** Map the Unified Proxy's flat schema onto the shared VisionResult
 * via the SAME coerceResult as every other engine — so the freezer
 * physics gate and every downstream guard apply identically. */
function coerceUnified(
  raw: Record<string, unknown> | null,
): VisionResult | null {
  if (!raw) return null;
  const fp = (raw.fingerprint || {}) as Record<string, unknown>;
  const unitType = typeof raw.unit_type === "string" ? raw.unit_type
    : null;
  const tMin = typeof raw.temp_min_c === "number" ? raw.temp_min_c
    : null;
  const tMax = typeof raw.temp_max_c === "number" ? raw.temp_max_c
    : null;
  const merged: Record<string, unknown> = {
    nameplate_code: raw.detected_code ?? raw.nameplate_code ?? null,
    raw_sticker_text: raw.raw_sticker_text ?? null,
    temp_min_c: tMin,
    temp_max_c: tMax,
    temp_range_c: typeof raw.temp_range_c === "string"
      ? raw.temp_range_c
      : (tMin !== null && tMax !== null ? `${tMin}~${tMax}` : null),
    fingerprint: {
      ...fp,
      equipment_type: fp.equipment_type ?? unitType,
      door_count: fp.door_count ?? raw.door_count ?? null,
      confidence: fp.confidence ?? raw.confidence ?? null,
    },
  };
  return coerceResult(merged);
}

// ---------- Native Gemini vision (V2.8) ----------
// Direct REST generateContent — NO /v1beta/openai shim (its base64
// vision handling is buggy), the key travels ONLY in the
// x-goog-api-key header (never a ?key= query param), and Gemini 3.x
// sampling params (temperature/top_p/top_k) are never sent.

type GeminiPart = { text: string } |
  { inlineData: { mimeType: string; data: string } };

function geminiCreds(env: Env, req: Request):
    { base: string; key: string } | null {
  const base = (env.ALLOW_TEST_HOOKS === "true"
    ? (req.headers.get("x-test-gemini-url") ||
       "https://generativelanguage.googleapis.com")
    : "https://generativelanguage.googleapis.com").trim();
  const key = cleanKey(env.ALLOW_TEST_HOOKS === "true"
    ? (req.headers.get("x-test-gemini-key") ||
       env.GEMINI_API_KEY || undefined)
    : env.GEMINI_API_KEY);
  return key ? { base, key } : null;
}

/** Engine label for /status: gemini-3.5-flash-lite ->
 * gemini_3.5_flash_lite. */
function geminiEngineName(model: string): string {
  return "gemini_" + model.replace(/^gemini-/, "").replace(/-/g, "_");
}

function splitDataUri(uri: string): { mimeType: string; data: string } {
  const m = /^data:([^;,]+)[;,]/.exec(uri);
  const comma = uri.indexOf(",");
  if (m && comma > 0) {
    return { mimeType: m[1], data: uri.slice(comma + 1) };
  }
  return { mimeType: "image/jpeg", data: uri };
}

/** One native generateContent vision call. Returns the parsed JSON
 * body of the model's reply; throws a compact, diag-friendly error
 * (status + finishReason preserved) on any failure. */
async function postGemini(
  creds: { base: string; key: string }, model: string,
  parts: GeminiPart[], thinkingLevel: "minimal" | "low",
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const res = await fetch(
    `${creds.base}/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": creds.key,
      },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseMimeType: "application/json",
          maxOutputTokens: 2048,
          thinkingConfig: { thinkingLevel },
        },
      }),
      signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
    });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 160);
    throw new Error(`gemini_http_${res.status}:${body}`);
  }
  const data = (await res.json()) as {
    candidates?: {
      finishReason?: string;
      content?: { parts?: { text?: string; thought?: boolean }[] };
    }[];
  };
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || "").join("").trim();
  if (!text) {
    throw new Error(
      `gemini_empty:${cand?.finishReason || "no_candidates"}`);
  }
  const parsed = sanitizeJson(text);
  if (!parsed) throw new Error("gemini_bad_json");
  return parsed;
}

async function callUnifiedProxy(
  env: Env, imageB64: string, url: string, key: string,
  viaBinding?: Fetcher,
): Promise<VisionResult> {
  if (!viaBinding && isSameZoneWorkersDev(url)) {
    throw new Error("same_zone_workers_dev_requires_service_binding");
  }
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": BROWSER_UA,
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: (env.UNIFIED_PROXY_VISION_MODEL ||
        "gpt-6.1-sol-medium").trim(),
      stream: false,
      max_tokens: 1500,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: UNIFIED_VISION_PROMPT },
          { type: "image_url", image_url: {
            url: `data:image/jpeg;base64,${imageB64}` } },
        ],
      }],
    }),
    signal: AbortSignal.timeout(40000),
  };
  const res = viaBinding
    ? await viaBinding.fetch(new Request(url, init))
    : await fetch(url, init);
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`unified_http_${res.status}:${body}`);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const out = coerceUnified(
    sanitizeJson(data.choices?.[0]?.message?.content || ""));
  if (!out) throw new Error("unified_bad_json");
  return out;
}

export type Engine = "unified_proxy" | "sol_proxy" | "workers_ai" |
  "demo" | "test_hook" | "gemini_3.5_flash_lite" |
  "gemini_3.1_flash_lite" | "gemini_3.8_flash";

/** Unified Proxy (gpt-6.1-sol) primary when configured; Workers AI
 * is the always-bound fallback; the legacy proxy is attempted ONLY
 * when SOL_PROXY_ENABLED="true". Throws if every engine fails. */
export async function getVision(
  env: Env, imageB64: string, req: Request,
): Promise<{ vision: VisionResult; engine: Engine; primaryError?: string }> {
  // Test-only hook (ALLOW_TEST_HOOKS is set ONLY in wrangler.test.jsonc).
  if (env.ALLOW_TEST_HOOKS === "true") {
    const mock = req.headers.get("x-test-vision-mock");
    if (mock) {
      // Header values are Latin-1 only: tests send base64url(UTF-8 JSON).
      let text = mock;
      if (!mock.startsWith("{")) {
        try {
          const b = atob(mock.replace(/-/g, "+").replace(/_/g, "/"));
          text = new TextDecoder().decode(
            Uint8Array.from(b, (c) => c.charCodeAt(0)));
        } catch { /* fall through with raw value */ }
      }
      const out = coerceResult(sanitizeJson(text));
      if (out) return { vision: out, engine: "test_hook" };
    }
  }
  if (env.VISION_MOCK_JSON) {
    const out = coerceResult(sanitizeJson(env.VISION_MOCK_JSON));
    if (out) return { vision: out, engine: "test_hook" };
  }
  let primaryError = "";
  // Unified Proxy config: prefer Service Binding (env.UNIFIED_PROXY)
  // in production to prevent same-zone 1042; test harness may point
  // it at its local mock via headers (ALLOW_TEST_HOOKS only).
  const uCreds = unifiedCreds(env, req);
  // V2.8: Native Gemini is the vision PRIMARY (the proxy's vision
  // path blanks/times out too often). Stage-1 model first, the
  // separate-quota fallback model second; the Unified Proxy leg
  // below remains as the cross-provider fallback.
  const gCreds = geminiCreds(env, req);
  if (gCreds) {
    const gParts: GeminiPart[] = [
      { text: UNIFIED_VISION_PROMPT },
      { text: "[USER PHOTO]" },
      { inlineData: { mimeType: "image/jpeg", data: imageB64 } },
    ];
    const gModels = [
      env.GEMINI_VISION_STAGE1_MODEL || "gemini-3.5-flash-lite",
      env.GEMINI_VISION_FALLBACK_MODEL || "gemini-3.1-flash-lite",
    ];
    for (const model of gModels) {
      try {
        const out = coerceUnified(
          await postGemini(gCreds, model, gParts, "minimal", 12000));
        if (!out) throw new Error("gemini_bad_schema");
        return { vision: out,
                 engine: geminiEngineName(model) as Engine };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        primaryError = primaryError
          ? `${primaryError} | ${model}: ${msg}` : `${model}: ${msg}`;
        console.log("vision gemini leg failed:", model, msg);
      }
    }
  }
  if (uCreds) {
    try {
      return { vision: await callUnifiedProxy(env, imageB64,
               uCreds.url, uCreds.key, uCreds.binding),
               engine: "unified_proxy" };
    } catch (e) {
      primaryError = `unified: ${
        e instanceof Error ? e.message : String(e)}`;
      // The fallback serving is NOT an error — but the reason the
      // primary missed must survive somewhere queryable (Worker
      // logs): a silent permanent fallback would otherwise look
      // identical to a healthy primary in every staff-facing path.
      console.log("vision unified primary failed:", primaryError);
    }
  }
  if (env.SOL_PROXY_ENABLED === "true") {
    try {
      return { vision: await callSolProxy(env, imageB64),
               engine: "sol_proxy" };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      primaryError = primaryError
        ? `${primaryError} | sol: ${msg}` : msg;
    }
  }
  try {
    const out = { vision: await callWorkersAI(env, imageB64),
                  engine: "workers_ai" as Engine,
                  ...(primaryError ? { primaryError } : {}) };
    return out;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`vision_all_failed: primary=${primaryError} ai=${msg}`);
  }
}

// ---------- printed price-list extraction (photo price updates) ----

const PRICE_LIST_PROMPT = `You are reading a photo of a PRINTED company price list for a commercial refrigeration showroom.
Extract EVERY row you can read and answer with STRICT JSON ONLY (no markdown, no commentary):
{"pairs": [{"sku": "<model code exactly as printed>", "retail_price": <selling price as a plain number>}]}
Rules: use the retail/selling price column when several prices exist; skip any row whose code or price is not clearly readable; never guess or invent a code or a price; if nothing is readable return {"pairs": []}.`;

async function callSolProxyText(
  env: Env, imageB64: string, prompt: string,
): Promise<string> {
  if (!env.SOL_PROXY) throw new Error("sol_proxy_binding_missing");
  const res = await env.SOL_PROXY.fetch(
    "https://sol-proxy.internal/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": BROWSER_UA,
        ...(env.SOL_PROXY_API_KEY
          ? { Authorization: `Bearer ${env.SOL_PROXY_API_KEY}` } : {}),
      },
      body: JSON.stringify({
        model: "gpt-6.1-sol",
        stream: false,
        max_completion_tokens: 2000,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: {
              url: `data:image/jpeg;base64,${imageB64}` } },
          ],
        }],
      }),
      signal: AbortSignal.timeout(15000),
    });
  if (!res.ok) throw new Error(`sol_proxy_http_${res.status}`);
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  return data.choices?.[0]?.message?.content || "";
}

async function callWorkersAIText(
  env: Env, imageB64: string, prompt: string,
): Promise<string> {
  if (!env.AI) throw new Error("workers_ai_binding_missing");
  const result = (await env.AI.run("@cf/meta/llama-4-scout-17b-16e-instruct", {
    messages: [{
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: {
          url: `data:image/jpeg;base64,${imageB64}` } },
      ],
    }],
    max_tokens: 1600,
  })) as { response?: unknown };
  return typeof result.response === "string"
    ? result.response : JSON.stringify(result.response ?? "");
}

export interface PricePair { sku: string; retail_price: number }

function validatePairs(arr: unknown[]): PricePair[] {
  const out: PricePair[] = [];
  for (const item of arr) {
    const r = (item ?? {}) as Record<string, unknown>;
    const sku = String(r.sku ?? "").trim();
    const price = typeof r.retail_price === "number"
      ? r.retail_price : Number(String(r.retail_price ?? "").replace(/[^0-9.]/g, ""));
    if (sku && sku.length <= 40 && Number.isFinite(price) &&
        price > 0 && price <= 10_000_000) {
      out.push({ sku, retail_price: price });
    }
    if (out.length >= 100) break;
  }
  return out;
}

/** Extract (SKU, retail_price) pairs from a photo of a printed price
 * list. Same dual-engine path as product vision; returns [] when
 * nothing readable is found (never fabricates). */
export async function extractPricePairs(
  env: Env, imageB64: string, req: Request,
): Promise<PricePair[]> {
  if (env.ALLOW_TEST_HOOKS === "true") {
    const mock = req.headers.get("x-test-vision-mock");
    if (mock) {
      let text = mock;
      if (!mock.startsWith("{")) {
        try {
          const b = atob(mock.replace(/-/g, "+").replace(/_/g, "/"));
          text = new TextDecoder().decode(
            Uint8Array.from(b, (c) => c.charCodeAt(0)));
        } catch { /* fall through */ }
      }
      const j = sanitizeJson(text);
      if (j && Array.isArray(j.price_pairs)) {
        return validatePairs(j.price_pairs as unknown[]);
      }
    }
  }
  let raw = "";
  if (env.SOL_PROXY_ENABLED === "true") {
    try {
      raw = await callSolProxyText(env, imageB64, PRICE_LIST_PROMPT);
    } catch { raw = ""; }
  }
  if (!raw) {
    try {
      raw = await callWorkersAIText(env, imageB64, PRICE_LIST_PROMPT);
    } catch { return []; }
  }
  const j = sanitizeJson(raw);
  return j && Array.isArray(j.pairs)
    ? validatePairs(j.pairs as unknown[]) : [];
}

export const DEMO_VISION: VisionResult = {
  nameplate_code: null,
  temp_range_c: null,
  raw_sticker_text: null,
  temp_min_c: null,
  temp_max_c: null,
  fingerprint: {
    equipment_type: "glass_display_cooler", cooling_mode_hint: "cooler",
    orientation: "vertical_upright", door_type: "glass_swing", door_count: 2,
    body_material: "painted_metal", glass_shape: "flat", color: "black",
    visible_cues: "demo mode sample fingerprint (black 2-door glass cooler)",
    confidence: 0.5, reasoning_ar: "وضع تجريبي — بصمة افتراضية لأغراض الاختبار فقط",
  },
};

// ---------- Stage 1: nameplate lookup ----------

export async function findByNameplate(
  db: D1Database, tenant: string, rawCode: string,
): Promise<Record<string, unknown> | null> {
  const key = codeKey(rawCode);
  if (!key) return null;
  const exact = await db.prepare(
    "SELECT * FROM products WHERE tenant_id=? AND sku_key=?")
    .bind(tenant, key).first();
  if (exact) return exact as Record<string, unknown>;
  if (key.length >= 4) {
    const fuzzy = await db.prepare(
      "SELECT * FROM products WHERE tenant_id=? AND " +
      "(sku_key LIKE ? OR ? LIKE '%' || sku_key || '%') " +
      "ORDER BY LENGTH(sku_key) ASC LIMIT 1")
      .bind(tenant, `%${key}%`, key).first();
    if (fuzzy) return fuzzy as Record<string, unknown>;
  }
  return null;
}

// ---------- Stage 2: deterministic family scoring ----------

const WEIGHTS: Record<string, number> = {
  equipment_type: 30, cooling_mode: 20, orientation: 12, door_type: 10,
  door_count: 10, glass_shape: 6, body_material: 6, color: 6,
};

function skuScore(fp: Fingerprint, p: Record<string, unknown>): number {
  let score = 0;
  const eq = (a: unknown, b: string | null) => !!b && a === b;
  if (fp.equipment_type) {
    if (eq(p.equipment_type, fp.equipment_type)) score += WEIGHTS.equipment_type;
    else if (
      // Same cabinet family, cooling-mode twin: partial credit.
      (fp.equipment_type === "glass_display_cooler" &&
        p.equipment_type === "glass_display_freezer") ||
      (fp.equipment_type === "glass_display_freezer" &&
        p.equipment_type === "glass_display_cooler") ||
      (fp.equipment_type === "counter_chiller" &&
        p.equipment_type === "counter_freezer") ||
      (fp.equipment_type === "counter_freezer" &&
        p.equipment_type === "counter_chiller") ||
      (fp.equipment_type === "chest_freezer_flat" &&
        p.equipment_type === "chest_freezer_curved") ||
      (fp.equipment_type === "chest_freezer_curved" &&
        p.equipment_type === "chest_freezer_flat")) score += 10;
  }
  if (fp.cooling_mode_hint) {
    if (eq(p.cooling_mode, fp.cooling_mode_hint)) score += WEIGHTS.cooling_mode;
    else if (p.cooling_mode === "dual") score += WEIGHTS.cooling_mode / 2;
  }
  if (fp.orientation && eq(p.orientation, fp.orientation)) score += WEIGHTS.orientation;
  if (fp.door_type && eq(p.door_type, fp.door_type)) score += WEIGHTS.door_type;
  if (fp.door_count != null && typeof p.door_count === "number") {
    if (p.door_count === fp.door_count) score += WEIGHTS.door_count;
    else if (Math.abs((p.door_count as number) - fp.door_count) === 1) {
      score += WEIGHTS.door_count / 2;
    }
  }
  if (fp.glass_shape && eq(p.glass_shape, fp.glass_shape)) score += WEIGHTS.glass_shape;
  if (fp.body_material && eq(p.body_material, fp.body_material)) score += WEIGHTS.body_material;
  if (fp.color) {
    const colors = JSON.parse((p.colors as string) || "[]") as string[];
    if (colors.includes(fp.color)) score += WEIGHTS.color;
  }
  return score;
}

// ---------- Stage 1+2 combined: nameplate first, fingerprint fallback --

// A hallucinated nameplate that coincides with a real SKU must not
// override a fingerprint that clearly describes a different type of
// equipment (cooler/freezer twins of the same cabinet are exempt).
const TWIN_TYPES: Record<string, string> = {
  glass_display_cooler: "glass_display_freezer",
  glass_display_freezer: "glass_display_cooler",
  counter_chiller: "counter_freezer",
  counter_freezer: "counter_chiller",
  chest_freezer_flat: "chest_freezer_curved",
  chest_freezer_curved: "chest_freezer_flat",
  solid_door_fridge: "solid_door_freezer",
  solid_door_freezer: "solid_door_fridge",
};

export async function matchFamilies(
  db: D1Database, tenant: string, vision: VisionResult,
  hint?: { cooling_mode?: string; business_type?: string },
): Promise<{ matchType: string; families: FamilyMatch[] }> {
  // Cross-verification (V2.5): a detected code that misses exactly
  // gets ONE OCR-confusion fuzzy pass over the catalog keys, and
  // the raw sticker text is scanned for a code token the same way —
  // a misread glyph (8 for B, 0 for O) must not sink the match.
  if (!vision.nameplate_code && vision.raw_sticker_text) {
    const { results } = await db.prepare(
      "SELECT sku_key FROM products WHERE tenant_id=?")
      .bind(tenant).all();
    const keys = (results as Record<string, unknown>[])
      .map((r) => String(r.sku_key));
    for (const tok of vision.raw_sticker_text
        .split(/[^A-Za-z0-9-]+/).filter((t) => t.length >= 4)) {
      const fk = fuzzyBestKey(codeKey(tok), keys);
      if (fk) {
        vision = { ...vision, nameplate_code: fk };
        break;
      }
    }
  }
  if (vision.nameplate_code) {
    let hit = await findByNameplate(db, tenant, vision.nameplate_code);
    if (!hit) {
      const { results } = await db.prepare(
        "SELECT sku_key FROM products WHERE tenant_id=?")
        .bind(tenant).all();
      const fk = fuzzyBestKey(codeKey(vision.nameplate_code),
        (results as Record<string, unknown>[])
          .map((r) => String(r.sku_key)));
      if (fk) hit = await findByNameplate(db, tenant, fk);
    }
    const fpType = vision.fingerprint.equipment_type;
    const hitType = hit?.equipment_type as string | undefined;
    const conflict = !!(hit && fpType && hitType && fpType !== hitType &&
      TWIN_TYPES[fpType] !== hitType);
    if (hit && !conflict) {
      const { results } = await db.prepare(
        "SELECT * FROM products WHERE tenant_id=? AND visual_family_id=? " +
        "ORDER BY sku_code").bind(tenant, hit.visual_family_id).all();
      return { matchType: "nameplate_exact", families: [{
        family_id: hit.visual_family_id as string, score: 100,
        products: results as Record<string, unknown>[],
      }] };
    }
  }
  let families = await rankFamilies(db, tenant, vision.fingerprint, hint);
  // PHYSICS SANITY GATE: a nameplate that tops out at/below 0°C is
  // a freezer — fingerprint ranking must NEVER surface a chiller
  // family for it. Families keep only their freezer/dual products;
  // families with none are dropped entirely.
  const freezerEvidence = (vision.temp_max_c !== null &&
      vision.temp_max_c <= 0) ||
    (vision.temp_min_c !== null && vision.temp_min_c <= -10);
  if (freezerEvidence) {
    families = families
      .map((f) => ({ ...f,
        products: f.products.filter((p) =>
          ["freezer", "dual"].includes(String(p.cooling_mode))) }))
      .filter((f) => f.products.length);
  }
  return { matchType: "fingerprint", families };
}

export interface FamilyMatch {
  family_id: string;
  score: number;
  products: Record<string, unknown>[];
}

export async function rankFamilies(
  db: D1Database, tenant: string, fp: Fingerprint,
  hint?: { cooling_mode?: string; business_type?: string },
): Promise<FamilyMatch[]> {
  const { results } = await db.prepare(
    "SELECT * FROM products WHERE tenant_id=?").bind(tenant).all();
  interface FamAcc { best: number; atBest: number; bestCode: string;
                     items: Record<string, unknown>[] }
  const byFamily = new Map<string, FamAcc>();
  for (const p of results as Record<string, unknown>[]) {
    let s = skuScore(fp, p);
    if (hint?.cooling_mode && p.cooling_mode === hint.cooling_mode) s += 4;
    if (hint?.business_type) {
      const types = JSON.parse((p.target_business_types_ar as string) || "[]") as string[];
      if (types.includes(hint.business_type)) s += 4;
    }
    const fam = p.visual_family_id as string;
    const cur = byFamily.get(fam) ||
      { best: -1, atBest: 0, bestCode: "", items: [] };
    if (s > cur.best) {
      cur.best = s; cur.atBest = 1; cur.bestCode = String(p.sku_code);
    } else if (s === cur.best) {
      cur.atBest++;
      if (String(p.sku_code) < cur.bestCode) cur.bestCode = String(p.sku_code);
    }
    cur.items.push(p);
    byFamily.set(fam, cur);
  }
  // Deterministic ranking: score, then #SKUs at that score, then family
  // size, then best SKU code — never insertion order.
  return [...byFamily.entries()]
    .map(([family_id, v]) => ({
      family_id, score: v.best, atBest: v.atBest, bestCode: v.bestCode,
      products: v.items.sort((a, b) =>
        String(a.sku_code).localeCompare(String(b.sku_code))),
    }))
    .sort((a, b) => b.score - a.score || b.atBest - a.atBest ||
      b.products.length - a.products.length ||
      a.bestCode.localeCompare(b.bestCode))
    .slice(0, 3)
    .map(({ family_id, score, products }) => ({ family_id, score, products }));
}

// ---------- V2.7: 2-stage exterior visual matching ----------
// Stage 1 (sol-low): exterior traits ONLY from the user's photo, then
// weighted soft scoring over the Visual DNA columns of ALL products
// with a strict diversity cap (max 1 representative per twin group AND
// per family prefix) so no family can monopolize the shortlist.
// Stage 2 (sol-medium): interleaved side-by-side verification against
// up to 4 catalog reference thumbnails with describe-before-decide
// auditing and an explicit none_match escape hatch. Both stages live
// inside the caller's 25s total deadline budget.

export interface ExteriorTraits {
  has_readable_nameplate: boolean;
  orientation: string | null;
  door_type: string | null;
  door_count: number | null;
  body_finish: string | null;
  canopy_style: string | null;
  vent_position: string | null;
  handle_style: string | null;
  distinctive_cues: string;
}

export interface ShortlistEntry {
  sku: string;
  twin_group: string | null;
  family_prefix: string | null;
  ref_image_key: string | null;
  visual_signature: string | null;
  category_ar: string | null;
  cooling_mode: string | null;
  width_cm: number | null;
  height_cm: number | null;
  retail_price: number | null;
  score: number;
}

export interface Stage2Verdict {
  match_status: "exact_match" | "twin_group_match" | "none_match";
  matched_sku: string | null;
  confidence: "high" | "medium" | "low";
  audit: unknown;
}

export interface VisualMatchResult {
  traits: ExteriorTraits;
  shortlist: ShortlistEntry[];
  verdict: Stage2Verdict | null;
  stage2Skipped: string | null;
  stage1Engine: string | null;
  stage2Engine: string | null;
  stage1Error: string | null;
  stage2Error: string | null;
}

const STAGE1_PROMPT = `STAGE1_EXTERIOR_TRAITS — You are the exterior-traits extractor for a commercial refrigeration showroom. Look at the user's photo and extract ONLY literally visible EXTERIOR traits.
HARD RULES: never mention or infer anything not visible: NO internal components (no compressor brands like Danfoss/Embraco), NO refrigerant, NO exact liters, NO exact dimensions, NO prices. If a trait is not clearly visible, use null.
LINEUP RULE: if the photo shows several units side by side (a showroom lineup or a catalog group shot), describe ONE representative unit only: the largest, most central one. Every trait, including door_count, is per that single unit, NEVER a sum across units.
PLACEMENT RULE: judge countertop vs floor-standing by the unit's OWN proportions (short compact base + small height, typically 1-2 shelves = countertop) — NOT by whether it is sitting on the floor in a showroom.
Answer with STRICT JSON ONLY:
{"has_readable_nameplate": <true only if a model code is legibly readable on a sticker in the photo>, "orientation": "upright | countertop | under_counter | chest | island | open_multideck | other | null", "door_type": "glass_hinged | glass_sliding | curved_glass | solid | open | null", "door_count": <integer or null>, "body_finish": "stainless | black | white | silver | wood_trim | glass | null", "canopy_style": "decorative_crown | flat_lightbox | curved_header | none | null", "vent_position": "bottom_louver | top_mount | side | none | null", "handle_style": "vertical_bar | recessed | horizontal_bar | sliding_groove | none | null", "distinctive_cues": "<one short sentence of visible silhouette cues>"}`;

const STAGE2_PROMPT = `STAGE2_PHOTO_MATCH — You are verifying whether the user's exterior fridge photo matches catalog reference photos.
You receive the [USER PHOTO] first, then labeled reference photos [REF 1..N] with their SKU and visual signature.
DESCRIBE-BEFORE-DECIDE: FIRST audit EVERY reference on 5 concrete anchors: (1) top crown/canopy shape, (2) bottom vent grill, (3) door frame/border, (4) handles/hinges/sliding rails, (5) height-to-width proportion. List matching anchors and disqualifying mismatches per ref.
OPEN-SET RULE: the user's unit may NOT be among the references at all. If every ref has structural mismatches, return none_match. NEVER force a match.
If the best ref's shell is shared by several sister SKUs (same body, e.g. cooler vs freezer variants of one shell), use twin_group_match with the representative SKU.
Answer with STRICT JSON ONLY:
{"per_candidate_audit": [{"ref_index": 1, "sku": "<sku>", "matching_anchors": ["..."], "disqualifying_mismatches": ["..."]}], "match_status": "exact_match | twin_group_match | none_match", "matched_sku": "<sku from refs or null>", "confidence": "high | medium | low"}`;

function unifiedCreds(env: Env, req: Request):
    { url: string; key: string; binding?: Fetcher } | null {
  const testUrl = env.ALLOW_TEST_HOOKS === "true"
    ? req.headers.get("x-test-unified-url") : null;
  const binding = testUrl ? undefined : env.UNIFIED_PROXY;
  const url = (testUrl || env.UNIFIED_PROXY_URL ||
    (binding ? "https://unified-proxy.internal/v1/chat/completions" : ""))
    .trim();
  const key = cleanKey(env.ALLOW_TEST_HOOKS === "true"
    ? (req.headers.get("x-test-unified-key") ||
       env.UNIFIED_PROXY_KEY || undefined)
    : env.UNIFIED_PROXY_KEY);
  return url && key ? { url, key, binding } : null;
}

async function postProxyVision(
  url: string, key: string, model: string,
  content: unknown[], timeoutMs: number, viaBinding?: Fetcher,
): Promise<Record<string, unknown>> {
  if (!viaBinding && isSameZoneWorkersDev(url)) {
    throw new Error("same_zone_workers_dev_requires_service_binding");
  }
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
      "User-Agent": BROWSER_UA,
    },
    body: JSON.stringify({
      model, stream: false, max_tokens: 1600,
      messages: [{ role: "user", content }],
    }),
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  };
  const res = viaBinding
    ? await viaBinding.fetch(new Request(url, init))
    : await fetch(url, init);
  if (!res.ok) throw new Error(`stage_http_${res.status}`);
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const text = String(data.choices?.[0]?.message?.content || "")
    .replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const parsed = sanitizeJson(text);
  if (!parsed) throw new Error("stage_bad_json");
  return parsed;
}

const TRAIT_ENUMS: Record<string, string[]> = {
  orientation: ["upright", "countertop", "under_counter", "chest",
    "island", "open_multideck", "other"],
  door_type: ["glass_hinged", "glass_sliding", "curved_glass", "solid",
    "open"],
  body_finish: ["stainless", "black", "white", "silver", "wood_trim",
    "glass"],
  canopy_style: ["decorative_crown", "flat_lightbox", "curved_header",
    "none"],
  vent_position: ["bottom_louver", "top_mount", "side", "none"],
  handle_style: ["vertical_bar", "recessed", "horizontal_bar",
    "sliding_groove", "none"],
};

function enumOrNull(field: string, v: unknown): string | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return TRAIT_ENUMS[field].includes(s) ? s : null;
}

function coerceTraits(out: Record<string, unknown>): ExteriorTraits {
  const dc = typeof out.door_count === "number" &&
    Number.isFinite(out.door_count)
    ? Math.round(out.door_count as number) : null;
  return {
    has_readable_nameplate: out.has_readable_nameplate === true,
    orientation: enumOrNull("orientation", out.orientation),
    door_type: enumOrNull("door_type", out.door_type),
    door_count: dc,
    body_finish: enumOrNull("body_finish", out.body_finish),
    canopy_style: enumOrNull("canopy_style", out.canopy_style),
    vent_position: enumOrNull("vent_position", out.vent_position),
    handle_style: enumOrNull("handle_style", out.handle_style),
    distinctive_cues: String(out.distinctive_cues || "").slice(0, 300),
  };
}

export interface Stage1Outcome {
  traits: ExteriorTraits;
  engine: string;
}

/** Stage 1 cascade (V2.8): Gemini stage-1 model -> Gemini fallback
 * model (separate free-quota bucket) -> Unified Proxy sol-MEDIUM
 * (never sol-low for images — that pairing produced the HTTP 400 /
 * blank-response spam). Returns null when every leg fails or the
 * deadline leaves no room; the last error is reported via `err`. */
export async function extractExteriorTraits(
  env: Env, req: Request, imageB64: string, deadlineAt: number,
  err?: { msg: string | null },
): Promise<Stage1Outcome | null> {
  const remaining = deadlineAt - Date.now();
  if (remaining - 10_000 < 1500) return null;
  const gCreds = geminiCreds(env, req);
  if (gCreds) {
    const parts: GeminiPart[] = [
      { text: STAGE1_PROMPT },
      { text: "[USER PHOTO]" },
      { inlineData: { mimeType: "image/jpeg", data: imageB64 } },
    ];
    const tiers: { model: string; timeout: number }[] = [
      { model: env.GEMINI_VISION_STAGE1_MODEL ||
          "gemini-3.5-flash-lite", timeout: 7000 },
      { model: env.GEMINI_VISION_FALLBACK_MODEL ||
          "gemini-3.1-flash-lite",
        timeout: Math.min(7000, remaining - 10_000) },
    ];
    for (const tier of tiers) {
      if (tier.timeout < 1500) continue;
      try {
        const out = await postGemini(gCreds, tier.model, parts,
          "minimal", tier.timeout);
        return { traits: coerceTraits(out),
                 engine: geminiEngineName(tier.model) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (err) err.msg = `${tier.model}: ${msg}`;
        console.log("stage1 gemini leg failed:", tier.model, msg);
      }
    }
  }
  const creds = unifiedCreds(env, req);
  if (creds) {
    const timeout = Math.min(8000, deadlineAt - Date.now() - 10_000);
    if (timeout >= 1500) {
      try {
        const out = await postProxyVision(creds.url, creds.key,
          env.UNIFIED_PROXY_VISION_MODEL || "gpt-6.1-sol-medium",
          [{ type: "text", text: STAGE1_PROMPT },
           { type: "image_url", image_url: {
               url: `data:image/jpeg;base64,${imageB64}` } }],
          timeout, creds.binding);
        return { traits: coerceTraits(out), engine: "unified_proxy" };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (err) err.msg = `proxy: ${msg}`;
        console.log("stage1 proxy leg failed:", msg);
      }
    }
  }
  return null;
}

export async function scoreShortlist(
  db: D1Database, tenant: string, traits: ExteriorTraits,
): Promise<ShortlistEntry[]> {
  const { results } = await db.prepare(
    "SELECT sku_code, family_prefix, visual_twin_group, ref_image_key, " +
    "visual_signature, category_ar, cooling_mode, width_cm, height_cm, " +
    "retail_price, orientation, door_type, door_count, body_finish, " +
    "canopy_style, vent_position, handle_style FROM products " +
    "WHERE tenant_id=?").bind(tenant).all();
  const rows = results as Record<string, unknown>[];
  const scored = rows.map((r) => {
    let s = 0;
    if (traits.orientation && r.orientation) {
      // Curved-glass bridge: countertop cases are routinely
      // photographed standing on showroom floors and read as
      // floor-standing (and vice versa) — when BOTH the photo and
      // the catalog row are curved_glass, an orientation mismatch
      // is neutral (0), never a penalty, so compact countertop
      // families (RTW, GN-CT) and tall floor-standing families
      // (DSC, WDF, GN-C) compete on their real anchors instead of
      // one class being excluded by placement alone.
      const curvedBridge = traits.door_type === "curved_glass" &&
        r.door_type === "curved_glass";
      s += r.orientation === traits.orientation ? 30
        : curvedBridge ? 0 : -6;
    }
    if (traits.door_type && r.door_type) {
      s += r.door_type === traits.door_type ? 25 : -5;
    }
    if (traits.door_count !== null && r.door_count !== null &&
        r.door_count !== undefined) {
      const d = Math.abs(Number(r.door_count) - traits.door_count);
      // ±1 door tolerance earns HALF the exact-match weight (V2.8):
      // showroom angles and catalog lineups routinely hide or merge
      // one door — zeroing it dropped true families like FC-DD126.
      s += d === 0 ? 20 : d === 1 ? 10 : -4;
    }
    if (traits.canopy_style && r.canopy_style &&
        r.canopy_style !== "unknown") {
      s += r.canopy_style === traits.canopy_style ? 10 : 0;
    }
    if (traits.vent_position && r.vent_position &&
        r.vent_position !== "unknown") {
      s += r.vent_position === traits.vent_position ? 8 : 0;
    }
    if (traits.body_finish && r.body_finish &&
        r.body_finish !== "unknown") {
      s += r.body_finish === traits.body_finish ? 7 : 0;
    }
    if (traits.handle_style && r.handle_style &&
        r.handle_style !== "unknown") {
      s += r.handle_style === traits.handle_style ? 6 : 0;
    }
    return { r, s };
  }).filter((x) => x.s > 0)
    // Deterministic order: score desc, then candidates WITH a
    // reference photo first (they can actually be verified in
    // Stage 2 — an exact-score tie must not drop them, V2.8),
    // then sku_code asc so ties never depend on row order.
    .sort((a, b) => b.s - a.s ||
      ((b.r.ref_image_key ? 1 : 0) - (a.r.ref_image_key ? 1 : 0)) ||
      String(a.r.sku_code).localeCompare(String(b.r.sku_code)));
  // Diversity cap: at most ONE representative per twin group and
  // per MODEL LINE across the whole shortlist. The model line is
  // derived from the SKU itself (leading letters of the first two
  // tokens: FC-DD126 -> FC-DD, MCF8703 -> MCF) — the raw
  // family_prefix column is just the cooling class (FC/FD), and
  // capping on it silently banned every other cooler of the class
  // once one scored high (the FC-DD126 tie-drop, V2.8).
  const out: ShortlistEntry[] = [];
  const seenGroups = new Set<string>();
  const seenPrefixes = new Set<string>();
  for (const { r, s } of scored) {
    const group = String(r.visual_twin_group || r.sku_code);
    const sku = String(r.sku_code);
    const prefix = sku.split("-").slice(0, 2)
      .map((tk) => (tk.match(/[A-Za-z]+/) || [tk])[0])
      .join("-");
    if (seenGroups.has(group) || seenPrefixes.has(prefix)) continue;
    seenGroups.add(group);
    seenPrefixes.add(prefix);
    out.push({
      sku: String(r.sku_code),
      twin_group: r.visual_twin_group as string | null,
      family_prefix: r.family_prefix as string | null,
      ref_image_key: r.ref_image_key as string | null,
      visual_signature: r.visual_signature as string | null,
      category_ar: r.category_ar as string | null,
      cooling_mode: r.cooling_mode as string | null,
      width_cm: r.width_cm as number | null,
      height_cm: r.height_cm as number | null,
      retail_price: r.retail_price as number | null,
      score: s,
    });
    if (out.length >= 6) break;
  }
  // Curved-glass proportion guarantee: when the photo is
  // curved_glass, the shortlist must carry BOTH proportion
  // classes — compact countertop units (height < 100 cm, e.g.
  // RTW) and tall floor-standing showcases (>= 100 cm, e.g.
  // DSC) — whenever a representative of the class scored > 0.
  // A missing class's best candidate is inserted at index 3 so
  // it also reaches Stage 2's reference pool.
  if (traits.door_type === "curved_glass" && out.length > 0) {
    const inOut = new Set(out.map((e) => e.sku));
    const bestOfClass = (compact: boolean) => scored
      .filter(({ r }) => r.door_type === "curved_glass" &&
        !inOut.has(String(r.sku_code)) &&
        (compact ? Number(r.height_cm ?? 999) < 100
                 : Number(r.height_cm ?? 0) >= 100))
      .map(({ r, s }): ShortlistEntry => ({
        sku: String(r.sku_code),
        twin_group: r.visual_twin_group as string | null,
        family_prefix: r.family_prefix as string | null,
        ref_image_key: r.ref_image_key as string | null,
        visual_signature: r.visual_signature as string | null,
        category_ar: r.category_ar as string | null,
        cooling_mode: r.cooling_mode as string | null,
        width_cm: r.width_cm as number | null,
        height_cm: r.height_cm as number | null,
        retail_price: r.retail_price as number | null,
        score: s,
      }))[0];
    const hasClass = (compact: boolean) => out.some((e) =>
      scored.find(({ r }) => String(r.sku_code) === e.sku)
        ?.r.door_type === "curved_glass" &&
      (compact ? Number(e.height_cm ?? 999) < 100
               : Number(e.height_cm ?? 0) >= 100));
    for (const compact of [true, false]) {
      if (hasClass(compact)) continue;
      const cand = bestOfClass(compact);
      if (!cand) continue;
      if (out.length >= 4) out.splice(3, 1, cand);
      else out.push(cand);
      inOut.add(cand.sku);
    }
  }
  return out;
}

function parseVerdict(
  out: Record<string, unknown>, refs: ShortlistEntry[],
): Stage2Verdict | null {
  const status = String(out.match_status || "");
  const conf = String(out.confidence || "");
  if (!["exact_match", "twin_group_match", "none_match"]
      .includes(status)) {
    return null;
  }
  const matched = typeof out.matched_sku === "string" &&
    refs.some((e) => e.sku === out.matched_sku)
    ? out.matched_sku : null;
  return {
    match_status: status as Stage2Verdict["match_status"],
    matched_sku: matched,
    confidence: (["high", "medium", "low"].includes(conf)
      ? conf : "low") as Stage2Verdict["confidence"],
    audit: out.per_candidate_audit ?? null,
  };
}

const LITE_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];

/** Lite-fallback confidence cap: a lite model may only keep a
 * "high" verdict when its own per-candidate audit for the matched
 * ref shows BOTH a base/vent anchor AND a proportion anchor among
 * the matching anchors AND zero disqualifying mismatches. Anything
 * less is downgraded to "medium", which routes the reply through
 * the Honest Uncertainty Gate instead of locking a wrong family
 * (the RTW-201L -> DSC failure mode while 3.8-flash is down). */
function applyLiteCap(v: Stage2Verdict): Stage2Verdict {
  if (v.confidence !== "high" || !v.matched_sku) return v;
  const audit = Array.isArray(v.audit)
    ? v.audit as Record<string, unknown>[] : [];
  const entry = audit.find((a) => a && a.sku === v.matched_sku);
  if (!entry) return { ...v, confidence: "medium" };
  const anchors = Array.isArray(entry.matching_anchors)
    ? entry.matching_anchors.map(String).join(" ").toLowerCase()
    : "";
  const mismatches = Array.isArray(entry.disqualifying_mismatches)
    ? entry.disqualifying_mismatches : null;
  const hasBase = /base|bottom|vent|grill|قاعدة|أسفل|فتحات/
    .test(anchors);
  const hasProp = /proportion|height|width|ratio|size|ارتفاع|عرض|نسب|مقاس/
    .test(anchors);
  if (!mismatches || mismatches.length > 0 || !hasBase || !hasProp) {
    return { ...v, confidence: "medium" };
  }
  return v;
}

export interface Stage2Outcome {
  verdict: Stage2Verdict | null;
  skipped: string | null;
  engine: string | null;
  error: string | null;
}

/** Stage 2 cascade (V2.8): Gemini stage-2 model (highest visual
 * precision) -> Gemini stage-1 model -> Gemini fallback model ->
 * Unified Proxy sol-medium. Skips cleanly when the 25 s budget
 * leaves < 7 s. Any tier's valid verdict wins; errors cascade. */
export async function stage2Verify(
  env: Env, req: Request, imageB64: string,
  shortlist: ShortlistEntry[], deadlineAt: number,
): Promise<Stage2Outcome> {
  const none: Stage2Outcome = { verdict: null, skipped: null,
    engine: null, error: null };
  const withRefs = shortlist.filter((e) => e.ref_image_key);
  if (!withRefs.length) return { ...none, skipped: "no_refs" };
  const remaining = deadlineAt - Date.now();
  if (remaining < 7000) return { ...none, skipped: "budget" };
  const keys = withRefs.slice(0, 4).map((e) => e.ref_image_key as string);
  const placeholders = keys.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT image_key, data_uri FROM catalog_ref_images ` +
    `WHERE image_key IN (${placeholders})`).bind(...keys).all();
  const byKey = new Map((results as Record<string, unknown>[]).map(
    (r) => [String(r.image_key), String(r.data_uri)]));
  const refs = withRefs.slice(0, 4)
    .filter((e) => byKey.has(e.ref_image_key as string));
  if (!refs.length) return { ...none, skipped: "refs_missing" };
  let lastErr: string | null = null;
  // Gemini tiers (native interleaved parts).
  const gCreds = geminiCreds(env, req);
  if (gCreds) {
    const parts: GeminiPart[] = [
      { text: STAGE2_PROMPT },
      { text: "[USER PHOTO]" },
      { inlineData: { mimeType: "image/jpeg", data: imageB64 } },
    ];
    refs.forEach((e, i) => {
      parts.push({ text:
        `[REF ${i + 1}: ${e.sku} | ${e.visual_signature || ""}]` });
      parts.push({ inlineData: splitDataUri(
        byKey.get(e.ref_image_key as string) as string) });
    });
    const tiers: { model: string; timeout: number }[] = [
      { model: env.GEMINI_VISION_STAGE2_MODEL || "gemini-3.8-flash",
        timeout: Math.min(10_000,
          deadlineAt - Date.now() - 4000) },
      { model: env.GEMINI_VISION_STAGE1_MODEL ||
          "gemini-3.5-flash-lite",
        timeout: Math.min(8000, deadlineAt - Date.now() - 4000) },
      { model: env.GEMINI_VISION_FALLBACK_MODEL ||
          "gemini-3.1-flash-lite",
        timeout: Math.min(8000, deadlineAt - Date.now() - 4000) },
    ];
    for (const tier of tiers) {
      if (tier.timeout < 1500) continue;
      if (tier.model === tiers[2].model &&
          deadlineAt - Date.now() < 7000) continue;
      try {
        const out = await postGemini(gCreds, tier.model, parts,
          "low", tier.timeout);
        const parsed = parseVerdict(out, refs);
        if (!parsed) {
          lastErr = `${tier.model}: bad_verdict`;
          continue;
        }
        const verdict = LITE_MODELS.includes(tier.model)
          ? applyLiteCap(parsed) : parsed;
        return { verdict, skipped: null,
                 engine: geminiEngineName(tier.model), error: null };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        lastErr = `${tier.model}: ${msg}`;
        console.log("stage2 gemini leg failed:", tier.model, msg);
      }
    }
  }
  // Cross-provider tier: Unified Proxy sol-medium.
  const creds = unifiedCreds(env, req);
  if (creds) {
    const content: unknown[] = [
      { type: "text", text: STAGE2_PROMPT },
      { type: "text", text: "[USER PHOTO]" },
      { type: "image_url", image_url: {
          url: `data:image/jpeg;base64,${imageB64}` } },
    ];
    refs.forEach((e, i) => {
      content.push({ type: "text",
        text: `[REF ${i + 1}: ${e.sku} | ${e.visual_signature || ""}]` });
      content.push({ type: "image_url", image_url: {
        url: byKey.get(e.ref_image_key as string) } });
    });
    const timeout = Math.min(10_000, deadlineAt - Date.now() - 4000);
    if (timeout >= 1500) {
      try {
        const out = await postProxyVision(creds.url, creds.key,
          env.UNIFIED_PROXY_VISION_MODEL || "gpt-6.1-sol-medium",
          content, timeout, creds.binding);
        const verdict = parseVerdict(out, refs);
        if (verdict) {
          return { verdict, skipped: null,
                   engine: "unified_proxy", error: null };
        }
        lastErr = "proxy: bad_verdict";
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        lastErr = `proxy: ${msg}`;
        console.log("stage2 proxy leg failed:", msg);
      }
    }
  }
  return { verdict: null, skipped: "stage2_error", engine: null,
           error: lastErr };
}

export async function visualMatch(
  env: Env, req: Request, imageB64: string, tenant: string,
  deadlineAt: number,
): Promise<VisualMatchResult | null> {
  const s1err: { msg: string | null } = { msg: null };
  const s1 = await extractExteriorTraits(env, req, imageB64,
    deadlineAt, s1err);
  if (!s1 || s1.traits.has_readable_nameplate) return null;
  const shortlist = await scoreShortlist(env.DB, tenant, s1.traits);
  if (!shortlist.length) return null;
  const s2 = await stage2Verify(env, req, imageB64, shortlist,
    deadlineAt);
  return { traits: s1.traits, shortlist, verdict: s2.verdict,
           stage2Skipped: s2.skipped, stage1Engine: s1.engine,
           stage2Engine: s2.engine, stage1Error: s1err.msg,
           stage2Error: s2.error };
}
