// BARD-LENS — unified Worker: /api/* runs here, everything else is served
// from Static Assets (public/) on the same origin. Zero CORS.

import {
  type Env, type Role, verifyPin, issueToken, verifyToken, revokeToken,
  tokenFromRequest, rateLimited, signAssetPath, verifyAssetSig,
} from "./auth";
import { buildFtsQuery, codeKey, normalizeArabic, widthHintFromQuery } from "./arabic";
import { getVision, matchFamilies, DEMO_VISION } from "./vision";
import { handleWhatsAppWebhook } from "./whatsapp";
import { reportError } from "./alerts";
import {
  createQuote, getQuote, quoteLinkExp, signQuote, verifyQuoteSig,
  renderQuoteHtml, sanitizeNotesForSales, stripVariantsForSales,
} from "./quotes";
import { parsePrice } from "./pricesheet";

const TENANT = "default";

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}
const err = (status: number, code: string) => json({ error: code }, status);

const MAINTENANCE_HTML =
  "<!DOCTYPE html><html lang=\"ar\" dir=\"rtl\"><head>" +
  "<meta charset=\"UTF-8\">" +
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
  "<meta http-equiv=\"refresh\" content=\"10\">" +
  "<title>BARD-LENS</title></head>" +
  "<body style=\"font-family:system-ui;text-align:center;padding:3rem 1rem\">" +
  "<h2>المعرض بيتم تحديثه دلوقتي</h2>" +
  "<p>ثواني وارجع — الصفحة هتتحدث تلقائيًا.</p></body></html>";

type Row = Record<string, unknown>;

async function assetUrl(env: Env, storedPath: unknown): Promise<string | null> {
  if (typeof storedPath !== "string" || !storedPath) return null;
  const key = storedPath.replace(/^assets\//, "");
  const exp = Math.floor(Date.now() / 1000) + 86400;
  const sig = await signAssetPath(env, key, exp);
  return `/api/assets/${key}?exp=${exp}&sig=${sig}`;
}

/** Shape a DB row for the wire. SALES NEVER receives cost/wholesale/
 * min_price, pre-25% base list prices, or margin figures. */
async function shapeProduct(
  env: Env, row: Row, role: Role, keepSearch = false): Promise<Row> {
  const parse = (v: unknown) => {
    try { return JSON.parse((v as string) || "[]"); } catch { return []; }
  };
  const out: Row = { ...row };
  out.catalog_pages = parse(row.catalog_pages);
  out.colors = parse(row.colors);
  out.target_business_types_ar = parse(row.target_business_types_ar);
  out.features_ar = parse(row.features_ar);
  out.features_en = parse(row.features_en);
  out.needs_review = row.needs_review === 1 || row.needs_review === true;
  out.derived_entry = row.derived_entry === 1 || row.derived_entry === true;
  if (!keepSearch) delete out.search_normalized;
  delete out.tenant_id;
  if (role === "sales") {
    delete out.cost_price;
    delete out.wholesale_price;
    delete out.min_price;
    if (typeof out.notes_ar === "string") {
      out.notes_ar = sanitizeNotesForSales(out.notes_ar);
    }
    if ("variants_json" in out && out.variants_json != null) {
      out.variants_json = stripVariantsForSales(out.variants_json);
    }
  }
  out.thumb_url = await assetUrl(env, row.thumb_path);
  out.page_url = await assetUrl(env, row.page_image_path);
  return out;
}

async function shapeMany(env: Env, rows: Row[], role: Role): Promise<Row[]> {
  return Promise.all(rows.map((r) => shapeProduct(env, r, role)));
}

async function requireAuth(env: Env, req: Request): Promise<Role | null> {
  return verifyToken(env, tokenFromRequest(req));
}

// ---------------- auth routes ----------------

export function isSameOriginMutation(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method !== "POST" && method !== "PATCH" && method !== "DELETE" && method !== "PUT") {
    return true;
  }
  const expectedOrigin = new URL(req.url).origin;
  const origin = req.headers.get("origin");
  if (origin !== null) {
    return origin === expectedOrigin;
  }
  const referer = req.headers.get("referer");
  if (referer !== null) {
    try {
      return new URL(referer).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite !== null) {
    return fetchSite === "same-origin" || fetchSite === "none";
  }
  // Non-browser API clients without Origin/Referer/Sec-Fetch-Site headers pass.
  return true;
}

export function clampPagination(
  limitRaw: string | null, offsetRaw: string | null,
): { limit: number; offset: number } {
  const parsedLimit = parseInt(limitRaw ?? "", 10);
  const limit = Math.min(200, Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 60));
  const parsedOffset = parseInt(offsetRaw ?? "", 10);
  const offset = Math.max(0, Number.isFinite(parsedOffset) ? parsedOffset : 0);
  return { limit, offset };
}

async function login(env: Env, req: Request): Promise<Response> {
  const ip = req.headers.get("cf-connecting-ip") || "local";
  if (await rateLimited(env, `login:${ip}`, 10, 900)) {
    return err(429, "too_many_attempts");
  }
  const body = (await req.json().catch(() => ({}))) as { pin?: string };
  if (!body.pin) return err(400, "pin_required");
  let role: Role | null = null;
  if (env.OWNER_PIN_HASH && (await verifyPin(body.pin, env.OWNER_PIN_HASH))) role = "owner";
  else if (env.SALES_PIN_HASH && (await verifyPin(body.pin, env.SALES_PIN_HASH))) role = "sales";
  if (!role) return err(401, "invalid_pin");
  const token = await issueToken(env, role);
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return json({ ok: true, role }, 200, {
    "Set-Cookie": `bardlens_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${12 * 3600}`,
  });
}

async function logout(env: Env, req: Request): Promise<Response> {
  await revokeToken(env, tokenFromRequest(req)).catch(() => false);
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return json({ ok: true }, 200, {
    "Set-Cookie": `bardlens_session=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`,
  });
}

// ---------------- products ----------------

const FILTER_COLS: Record<string, string> = {
  brand: "brand", equipment_type: "equipment_type",
  cooling_mode: "cooling_mode",
};

async function listProducts(env: Env, req: Request, role: Role): Promise<Response> {
  const u = new URL(req.url);
  const q = u.searchParams.get("q") || "";
  const { limit, offset } = clampPagination(
    u.searchParams.get("limit"),
    u.searchParams.get("offset"),
  );
  const where: string[] = ["p.tenant_id = ?"];
  const binds: unknown[] = [TENANT];
  for (const [param, col] of Object.entries(FILTER_COLS)) {
    const v = u.searchParams.get(param);
    if (v) { where.push(`p.${col} = ?`); binds.push(v); }
  }
  const biz = u.searchParams.get("business_type");
  if (biz) { where.push("p.target_business_types_ar LIKE ?"); binds.push(`%"${biz}"%`); }
  const minW = parseFloat(u.searchParams.get("min_width_cm") || "");
  if (!Number.isNaN(minW)) { where.push("p.width_cm >= ?"); binds.push(minW); }
  const maxW = parseFloat(u.searchParams.get("max_width_cm") || "");
  if (!Number.isNaN(maxW)) { where.push("p.width_cm <= ?"); binds.push(maxW); }
  if (u.searchParams.get("priced_only") === "1") where.push("p.retail_price IS NOT NULL");
  if (u.searchParams.get("needs_review") === "1") where.push("p.needs_review = 1");
  if (u.searchParams.get("in_stock") === "1") where.push("p.stock_qty > 0");

  let rows: Row[] = [];
  if (q.trim()) {
    // SKU code path first: exact/prefix on the stripped code key.
    const key = codeKey(normalizeArabic(q).replace(/\s+/g, ""));
    if (key.length >= 3 && /^[a-z0-9]+$/.test(key)) {
      const { results } = await env.DB.prepare(
        `SELECT p.* FROM products p WHERE ${where.join(" AND ")} AND p.sku_key LIKE ? ` +
        `ORDER BY CASE WHEN p.sku_key = ? THEN 0 ELSE 1 END, p.sku_code LIMIT ?`)
        .bind(...binds, `${key}%`, key, limit).all();
      rows = results as Row[];
      // Numeric-only fragment ("8703"): the digits live INSIDE the
      // code key (mcf8703), so fall back to a contains match.
      if (!rows.length && /^\d{3,}$/.test(key)) {
        const part = await env.DB.prepare(
          `SELECT p.* FROM products p WHERE ${where.join(" AND ")} ` +
          `AND p.sku_key LIKE ? ORDER BY length(p.sku_key) LIMIT ?`)
          .bind(...binds, `%${key}%`, limit).all();
        rows = part.results as Row[];
      }
    }
    if (!rows.length) {
      const widthHint = widthHintFromQuery(q);
      for (const joiner of ["AND", "OR"] as const) {
        const match = buildFtsQuery(q, joiner);
        if (!match) break;
        // bm25() returns NEGATIVE floats in FTS5: LOWER = MORE RELEVANT.
        const { results } = await env.DB.prepare(
          `SELECT p.* FROM products_fts f JOIN products p ON p.rowid = f.rowid ` +
          `WHERE products_fts MATCH ? AND ${where.join(" AND ")} ` +
          `ORDER BY bm25(products_fts) ASC LIMIT ?`)
          .bind(match, ...binds, limit * 2).all();
        rows = results as Row[];
        if (rows.length) break;
      }
      if (widthHint != null && rows.length > 1) {
        const inBand = (r: Row) =>
          typeof r.width_cm === "number" &&
          Math.abs((r.width_cm as number) - widthHint) <= 15;
        rows = [...rows.filter(inBand), ...rows.filter((r) => !inBand(r))];
      }
      rows = rows.slice(0, limit);
    }
  } else {
    const { results } = await env.DB.prepare(
      `SELECT p.* FROM products p WHERE ${where.join(" AND ")} ` +
      `ORDER BY p.brand, p.category_en, p.sku_code LIMIT ? OFFSET ?`)
      .bind(...binds, limit, offset).all();
    rows = results as Row[];
  }
  return json({ products: await shapeMany(env, rows, role), count: rows.length });
}

async function exportSnapshot(env: Env, role: Role): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM products WHERE tenant_id=? ORDER BY brand, category_en, sku_code")
    .bind(TENANT).all();
  const tenant = await env.DB.prepare("SELECT * FROM tenants WHERE id=?")
    .bind(TENANT).first();
  return json({
    generated_at: new Date().toISOString(),
    tenant,
    // Snapshot keeps search_normalized: it powers full offline search in IndexedDB.
    products: await Promise.all((results as Row[]).map(
      (r) => shapeProduct(env, r, role, true))),
  });
}

const PATCHABLE = ["cost_price", "wholesale_price", "retail_price",
  "min_price", "stock_qty", "stock_status", "warranty_months",
  "notes_ar", "needs_review"] as const;

const STOCK_STATUS_ALLOWLIST = ["متوفر", "غير متوفر", "قريبا"] as const;
const PRICE_FIELDS = ["cost_price", "wholesale_price", "retail_price", "min_price"] as const;
const MAX_PRICE = 10_000_000;
const MAX_STOCK_QTY = 1_000_000;
const MAX_WARRANTY_MONTHS = 240;

export function validatePrice(
  v: unknown,
  opts?: { parseFormatted?: boolean },
): { ok: true; value: number | null } | { ok: false } {
  if (v === null) return { ok: true, value: null };
  if (opts?.parseFormatted) {
    const p = parsePrice(v);
    return p !== undefined ? { ok: true, value: p } : { ok: false };
  }
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed || /^[-−–]/.test(trimmed)) return { ok: false };
    n = Number(trimmed);
  } else {
    return { ok: false };
  }
  return Number.isFinite(n) && n > 0 && n <= MAX_PRICE
    ? { ok: true, value: n }
    : { ok: false };
}

export function validateStockQty(
  v: unknown,
): { ok: true; value: number | null } | { ok: false } {
  if (v === null) return { ok: true, value: null };
  const n = typeof v === "number"
    ? v
    : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
  return Number.isFinite(n) && n >= 0 && n <= MAX_STOCK_QTY && Number.isInteger(n)
    ? { ok: true, value: n }
    : { ok: false };
}

export function validateWarrantyMonths(
  v: unknown,
): { ok: true; value: number | null } | { ok: false } {
  if (v === null) return { ok: true, value: null };
  const n = typeof v === "number"
    ? v
    : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
  return Number.isFinite(n) && n >= 0 && n <= MAX_WARRANTY_MONTHS && Number.isInteger(n)
    ? { ok: true, value: n }
    : { ok: false };
}

export function validateStockStatus(
  v: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (v === null) return { ok: true, value: null };
  if (
    typeof v === "string" &&
    (STOCK_STATUS_ALLOWLIST as readonly string[]).includes(v)
  ) {
    return { ok: true, value: v };
  }
  return { ok: false };
}

export function validateProductPatch(
  raw: Row,
): { ok: true; patch: Row } | { ok: false; error: string } {
  const patch: Row = {};
  for (const field of PRICE_FIELDS) {
    if (!(field in raw)) continue;
    const res = validatePrice(raw[field]);
    if (!res.ok) return { ok: false, error: `${field}_must_be_positive` };
    patch[field] = res.value;
  }
  if ("stock_qty" in raw) {
    const res = validateStockQty(raw.stock_qty);
    if (!res.ok) return { ok: false, error: "stock_qty_must_be_non_negative_integer" };
    patch.stock_qty = res.value;
  }
  if ("warranty_months" in raw) {
    const res = validateWarrantyMonths(raw.warranty_months);
    if (!res.ok) return { ok: false, error: "invalid_warranty_months" };
    patch.warranty_months = res.value;
  }
  if ("stock_status" in raw) {
    const res = validateStockStatus(raw.stock_status);
    if (!res.ok) return { ok: false, error: "invalid_stock_status" };
    patch.stock_status = res.value;
  }
  if ("notes_ar" in raw) {
    if (raw.notes_ar === null) {
      patch.notes_ar = null;
    } else if (typeof raw.notes_ar === "string" && raw.notes_ar.length <= 2000) {
      patch.notes_ar = raw.notes_ar;
    } else {
      return { ok: false, error: "invalid_notes" };
    }
  }
  if ("needs_review" in raw) {
    patch.needs_review = raw.needs_review ? 1 : 0;
  }
  return { ok: true, patch };
}

async function patchProduct(
  env: Env, sku: string, req: Request): Promise<Response> {
  const rawBody = (await req.json().catch(() => ({}))) as Row;
  const validated = validateProductPatch(rawBody);
  if (!validated.ok) return err(400, validated.error);
  const body = validated.patch;
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const col of PATCHABLE) {
    if (col in body) {
      sets.push(`${col} = ?`);
      binds.push(body[col]);
    }
  }
  if (!sets.length) return err(400, "no_fields");
  // Read BEFORE the write and merge in memory: D1 read replicas can lag
  // a beat behind the primary, so a post-UPDATE SELECT may return the
  // stale row and make the UI look like the save was lost.
  const before = await env.DB.prepare(
    "SELECT * FROM products WHERE tenant_id=? AND sku_code=?")
    .bind(TENANT, sku).first() as Row | null;
  if (!before) return err(404, "sku_not_found");
  const merged: Row = { ...before };
  for (const col of PATCHABLE) {
    if (col in body) {
      merged[col] = col === "needs_review" ? (body[col] ? 1 : 0) : body[col];
    }
  }
  sets.push("updated_at = ?");
  binds.push(new Date().toISOString());
  merged.updated_at = binds[binds.length - 1];
  const res = await env.DB.prepare(
    `UPDATE products SET ${sets.join(", ")} WHERE tenant_id=? AND sku_code=?`)
    .bind(...binds, TENANT, sku).run();
  if (!res.meta.changes) return err(404, "sku_not_found");
  const warning = typeof merged.min_price === "number" &&
    typeof merged.retail_price === "number" &&
    merged.min_price > merged.retail_price
    ? "min_price أعلى من سعر البيع الحالي — راجع الرقمين"
    : undefined;
  return json({ product: await shapeProduct(env, merged, "owner"),
    ...(warning ? { warning } : {}) });
}

async function importPrices(env: Env, req: Request): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { rows?: Row[] };
  if (!Array.isArray(body.rows)) return err(400, "rows_required");
  // ONE lookup for the whole import (same pattern as the WhatsApp
  // sheet importer), change-detection in memory, then batched
  // UPDATEs in chunks of 50 — a 1,000-row import is a handful of
  // round-trips instead of up to 2,000 sequential queries.
  const all = await env.DB.prepare(
    "SELECT sku_code, cost_price, wholesale_price, retail_price, " +
    "stock_qty, stock_status, warranty_months, notes_ar FROM products " +
    "WHERE tenant_id=?").bind(TENANT)
    .all<Row>().catch(() => null);
  const bySku = new Map(
    (all?.results || []).map((r) => [String(r.sku_code), r]));
  const fields = ["cost_price", "wholesale_price", "retail_price",
    "stock_qty", "stock_status", "warranty_months", "notes_ar"] as const;
  const now = new Date().toISOString();
  let updated = 0, unchanged = 0;
  const unknown: string[] = [];
  const rejected: { sku: string; field: string }[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const r of body.rows.slice(0, 1000)) {
    const sku = String(r.sku_code || "");
    if (!sku) continue;
    const cur = bySku.get(sku);
    if (!cur) { unknown.push(sku); continue; }
    const row = { ...r };
    if (row.stock_qty !== undefined) {
      const res = validateStockQty(row.stock_qty);
      if (!res.ok) {
        delete row.stock_qty;
        rejected.push({ sku, field: "stock_qty" });
      } else {
        row.stock_qty = res.value;
      }
    }
    for (const f of ["cost_price", "wholesale_price",
                     "retail_price"] as const) {
      if (row[f] === undefined) continue;
      const res = validatePrice(row[f], { parseFormatted: true });
      if (!res.ok) {
        delete row[f];
        rejected.push({ sku, field: f });
      } else {
        row[f] = res.value;
      }
    }
    if (row.stock_status !== undefined) {
      const res = validateStockStatus(row.stock_status);
      if (!res.ok) {
        delete row.stock_status;
        rejected.push({ sku, field: "stock_status" });
      } else {
        row.stock_status = res.value;
      }
    }
    if (row.warranty_months !== undefined) {
      const res = validateWarrantyMonths(row.warranty_months);
      if (!res.ok) {
        delete row.warranty_months;
        rejected.push({ sku, field: "warranty_months" });
      } else {
        row.warranty_months = res.value;
      }
    }
    if (row.notes_ar !== undefined && row.notes_ar !== null) {
      if (typeof row.notes_ar !== "string" || row.notes_ar.length > 2000) {
        delete row.notes_ar;
        rejected.push({ sku, field: "notes_ar" });
      }
    }
    const changed = fields.some(
      (f) => row[f] !== undefined && row[f] !== cur[f]);
    if (!changed) { unchanged++; continue; }
    const sets = fields.filter((f) => row[f] !== undefined)
      .map((f) => `${f} = ?`);
    const binds = fields.filter((f) => row[f] !== undefined)
      .map((f) => row[f]);
    stmts.push(env.DB.prepare(
      `UPDATE products SET ${sets.join(", ")}, updated_at=? ` +
      `WHERE tenant_id=? AND sku_code=?`)
      .bind(...binds, now, TENANT, sku));
    updated++;
  }
  for (let i = 0; i < stmts.length; i += 50) {
    await env.DB.batch(stmts.slice(i, i + 50));
  }
  return json({ updated, unchanged, unknown, ...(rejected.length ? { rejected } : {}) });
}

// ---------------- settings ----------------

async function getSettings(env: Env): Promise<Response> {
  const t = await env.DB.prepare("SELECT * FROM tenants WHERE id=?")
    .bind(TENANT).first();
  return json({ settings: t });
}

const CURRENCY_ALLOWLIST = ["SAR", "EGP", "USD", "AED"] as const;

export function validateSettingsPatch(
  raw: Row,
): { ok: true; patch: Row } | { ok: false; error: string } {
  const patch: Row = {};
  if ("vat_rate" in raw) {
    const v = raw.vat_rate;
    const rate = typeof v === "number" ? v : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
    if (!Number.isFinite(rate) || rate < 0 || rate > 0.40) {
      return { ok: false, error: "invalid_vat_rate" };
    }
    patch.vat_rate = rate;
  }
  if ("currency" in raw) {
    if (
      typeof raw.currency === "string" &&
      (CURRENCY_ALLOWLIST as readonly string[]).includes(raw.currency)
    ) {
      patch.currency = raw.currency;
    } else {
      return { ok: false, error: "invalid_currency" };
    }
  }
  if ("showroom_name_ar" in raw) {
    if (raw.showroom_name_ar === null) {
      patch.showroom_name_ar = null;
    } else if (typeof raw.showroom_name_ar === "string") {
      const s = raw.showroom_name_ar.trim();
      if (s.length > 120) return { ok: false, error: "invalid_showroom_name" };
      patch.showroom_name_ar = s || null;
    } else {
      return { ok: false, error: "invalid_showroom_name" };
    }
  }
  if ("phone_whatsapp" in raw) {
    if (raw.phone_whatsapp === null) {
      patch.phone_whatsapp = null;
    } else if (typeof raw.phone_whatsapp === "string") {
      const s = raw.phone_whatsapp.trim();
      if (s.length > 32 || !/^[+\d\s()-]{0,32}$/.test(s)) {
        return { ok: false, error: "invalid_phone_whatsapp" };
      }
      patch.phone_whatsapp = s || null;
    } else {
      return { ok: false, error: "invalid_phone_whatsapp" };
    }
  }
  return { ok: true, patch };
}

async function patchSettings(env: Env, req: Request): Promise<Response> {
  const rawBody = (await req.json().catch(() => ({}))) as Row;
  const validated = validateSettingsPatch(rawBody);
  if (!validated.ok) return err(400, validated.error);
  const body = validated.patch;
  const cols = ["showroom_name_ar", "phone_whatsapp", "currency", "vat_rate"] as const;
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const c of cols) {
    if (c in body) { sets.push(`${c} = ?`); binds.push(body[c]); }
  }
  if (!sets.length) return err(400, "no_fields");
  sets.push("updated_at = ?");
  binds.push(new Date().toISOString());
  // The 'default' tenant row is created by seed.sql; ensure it exists, then update.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO tenants (id, currency, vat_rate) VALUES (?, 'SAR', 0.15)")
    .bind(TENANT).run();
  await env.DB.prepare(
    `UPDATE tenants SET ${sets.join(", ")} WHERE id=?`)
    .bind(...binds, TENANT).run();
  return getSettings(env);
}

// ---------------- identify ----------------

async function identify(
  env: Env, req: Request, role: Role, ctx: ExecutionContext): Promise<Response> {
  const tokenHash = (tokenFromRequest(req) || "anon").slice(0, 24);
  const vLimit = parseInt(env.VISION_RATE_LIMIT || "60", 10) || 60;
  if (await rateLimited(env, `vision:${tokenHash}`, vLimit, 3600)) {
    return err(429, "vision_rate_limit");
  }
  let imageB64 = "";
  let hint: { cooling_mode?: string; business_type?: string } = {};
  let demo = false;
  const ctype = req.headers.get("content-type") || "";
  if (ctype.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("image");
    if (file && typeof file !== "string") {
      // Reject oversize uploads from the declared size BEFORE
      // buffering the whole body into memory.
      if (file.size > 2 * 1024 * 1024) return err(413, "image_too_large");
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      }
      imageB64 = btoa(bin);
    }
    demo = form.get("demo") === "true";
    const h = form.get("hint");
    if (typeof h === "string") { try { hint = JSON.parse(h); } catch { /* ignore */ } }
  } else {
    const body = (await req.json().catch(() => ({}))) as {
      image_base64?: string; hint?: typeof hint; demo?: boolean;
    };
    imageB64 = (body.image_base64 || "").replace(/^data:image\/\w+;base64,/, "");
    hint = body.hint || {};
    demo = body.demo === true;
  }
  if (!demo && (!imageB64 || imageB64.length * 0.75 > 2 * 1024 * 1024)) {
    return err(413, "image_required_or_too_large");
  }

  const started = Date.now();
  let vision, engine: string, primaryError: string | undefined;
  if (demo && env.ALLOW_DEMO === "true") {
    vision = DEMO_VISION;
    engine = "demo";
  } else {
    try {
      const out = await getVision(env, imageB64, req);
      vision = out.vision;
      engine = out.engine;
      primaryError = out.primaryError;
    } catch (e) {
      return json({ error: "vision_unavailable",
        detail: e instanceof Error ? e.message : String(e) }, 502);
    }
  }
  const latency = Date.now() - started;

  const { matchType, families } =
    await matchFamilies(env.DB, TENANT, vision, hint);

  ctx.waitUntil(env.DB.prepare(
    "INSERT INTO lookup_logs (tenant_id, created_at, role, engine, latency_ms, " +
    "nameplate_code, matched_family_id, top_family_ids, vision_confidence) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(TENANT, new Date().toISOString(), role, engine, latency,
      vision.nameplate_code, families[0]?.family_id || null,
      JSON.stringify(families.map((f) => f.family_id)),
      vision.fingerprint.confidence).run()
    .catch(() => undefined));

  return json({
    engine, latency_ms: latency, match_type: matchType,
    ...(primaryError ? { primary_error: primaryError } : {}),
    nameplate_code: vision.nameplate_code,
    fingerprint: vision.fingerprint,
    families: await Promise.all(families.map(async (f) => ({
      family_id: f.family_id, score: f.score,
      products: await shapeMany(env, f.products, role),
    }))),
  });
}

// ---------------- assets & health ----------------

const CTYPES: Record<string, string> = {
  png: "image/png", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg",
};

async function serveAsset(env: Env, req: Request): Promise<Response> {
  const u = new URL(req.url);
  const key = decodeURIComponent(u.pathname.replace(/^\/api\/assets\//, ""));
  if (!key || key.includes("..")) return err(400, "bad_key");
  const role = await requireAuth(env, req);
  if (!role) {
    const exp = parseInt(u.searchParams.get("exp") || "0", 10);
    const sig = u.searchParams.get("sig") || "";
    if (!(await verifyAssetSig(env, key, exp, sig))) return err(401, "unauthorized");
  }
  const obj = await env.BUCKET.get(key);
  if (!obj) return err(404, "asset_not_found");
  const ext = key.split(".").pop()?.toLowerCase() || "";
  return new Response(obj.body, {
    headers: {
      "Content-Type": CTYPES[ext] || "application/octet-stream",
      "Cache-Control": "private, max-age=86400",
      ETag: obj.httpEtag,
    },
  });
}

async function health(env: Env): Promise<Response> {
  let d1Count: number | null = null;
  try {
    const r = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM products WHERE tenant_id=?")
      .bind(TENANT).first() as Row | null;
    d1Count = (r?.n as number) ?? null;
  } catch { /* schema not applied yet */ }
  return json({
    ok: d1Count !== null,
    d1_products: d1Count,
    r2_bound: !!env.BUCKET,
    sol_proxy_bound: !!env.SOL_PROXY,
    workers_ai_bound: !!env.AI,
  });
}

// ---------------- V2 quotes ----------------

/** Public printable quote page. The HMAC signature is verified
 * BEFORE any DB read, and verification fails closed when
 * SESSION_SECRET is empty — an unsigned or badly signed link gets
 * a flat 403 with no quote data. */
async function serveQuotePage(
  env: Env, u: URL, path: string,
): Promise<Response> {
  const quoteNo = decodeURIComponent(path.slice(3)).trim();
  const ok = await verifyQuoteSig(env, TENANT, quoteNo,
    u.searchParams.get("sig"), u.searchParams.get("exp"));
  if (!ok) {
    return new Response("رابط غير صالح أو منتهي.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const quote = await getQuote(env, TENANT, quoteNo);
  if (!quote) return err(404, "quote_not_found");
  const t = await env.DB.prepare(
    "SELECT showroom_name_ar, currency FROM tenants WHERE id=?")
    .bind(TENANT).first();
  return new Response(renderQuoteHtml(quote,
    (t?.showroom_name_ar as string) || "المعرض",
    (t?.currency as string) || "SAR"), {
    headers: { "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store" } });
}

async function createQuoteApi(
  env: Env, req: Request, role: Role,
): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as {
    customer_name?: string;
    items?: { sku: string; qty: number; retail_price?: number;
              variant?: string }[];
    valid_days?: number; notes_ar?: string;
  };
  const res = await createQuote(env, TENANT, role, {
    customer_name: body.customer_name,
    items: Array.isArray(body.items) ? body.items : [],
    valid_days: body.valid_days, notes_ar: body.notes_ar,
  });
  if ("error" in res) {
    return json({ error: res.error, skus: res.skus },
      res.error === "db" ? 500 : 422);
  }
  const exp = quoteLinkExp(res.quote);
  const sig = await signQuote(env, TENANT, res.quote.quote_no, exp);
  const url = sig
    ? `${new URL(req.url).origin}/q/${res.quote.quote_no}` +
      `?exp=${exp}&sig=${sig}`
    : null;
  // The response carries retail-priced items only — cost, wholesale
  // and min_price are never part of a quote by construction.
  return json({ quote: res.quote, url });
}

// ---------------- router ----------------

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      // Unhandled failure (D1 errors land here): alert the owner
      // without delaying the 500, and never leak internals.
      console.log("unhandled http error:",
        e instanceof Error ? e.message : e);
      ctx.waitUntil(reportError(env, {
        subsystem: "http",
        route: `${req.method} ${new URL(req.url).pathname}`,
        error: e,
      }, req));
      return err(500, "internal_error");
    }
  },
};

async function route(
  req: Request, env: Env, ctx: ExecutionContext,
): Promise<Response> {
    const u = new URL(req.url);
    const path = u.pathname;
    // Public signed quote page (HMAC in ?sig=, fail-closed) — must
    // run before the Static Assets branch below.
    if (path.startsWith("/q/") && req.method === "GET") {
      return serveQuotePage(env, u, path);
    }
    if (!path.startsWith("/api/")) {
      // During a deploy rollout the new script version can serve a
      // request in the brief window before its ASSETS binding is
      // attached (seen live 2026-12-01: env.ASSETS undefined ->
      // TypeError -> 500 + alert). Degrade to a friendly auto-
      // refreshing maintenance page instead of throwing.
      const assetsDown = !env.ASSETS ||
        (env.ALLOW_TEST_HOOKS === "true" &&
          req.headers.get("x-test-no-assets") === "1");
      if (assetsDown) {
        return new Response(MAINTENANCE_HTML, {
          status: 503,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Retry-After": "15",
          },
        });
      }
      return env.ASSETS.fetch(req);
    }

    if (path === "/api/health") return health(env);
    // WhatsApp webhook has its own secret + staff-whitelist auth (not browser cookies).
    if (path === "/api/whatsapp/webhook" && req.method === "POST") {
      return handleWhatsAppWebhook(env, req, ctx);
    }
    // Lightweight CSRF protection alongside SameSite=Lax cookies.
    if (!isSameOriginMutation(req)) {
      return err(403, "csrf_origin_mismatch");
    }
    if (path === "/api/auth/login" && req.method === "POST") return login(env, req);
    if (path === "/api/auth/logout" && req.method === "POST") return logout(env, req);
    // Assets do their own auth (session token OR signed URL) — must run
    // before the global gate below.
    if (path.startsWith("/api/assets/") && req.method === "GET") {
      return serveAsset(env, req);
    }

    const role = await requireAuth(env, req);
    if (!role) return err(401, "unauthorized");

    if (path === "/api/auth/me") return json({ role });
    if (path === "/api/products" && req.method === "GET") return listProducts(env, req, role);
    if (path === "/api/products/export-snapshot" && req.method === "GET") {
      return exportSnapshot(env, role);
    }
    if (path.startsWith("/api/products/") && req.method === "PATCH") {
      if (role !== "owner") return err(403, "owner_only");
      return patchProduct(env, decodeURIComponent(path.slice("/api/products/".length)), req);
    }
    if (path === "/api/prices/import" && req.method === "POST") {
      if (role !== "owner") return err(403, "owner_only");
      return importPrices(env, req);
    }
    if (path === "/api/quotes" && req.method === "POST") {
      return createQuoteApi(env, req, role);
    }
    if (path === "/api/settings" && req.method === "GET") return getSettings(env);
    if (path === "/api/settings" && req.method === "PATCH") {
      if (role !== "owner") return err(403, "owner_only");
      return patchSettings(env, req);
    }
    if (path === "/api/identify" && req.method === "POST") return identify(env, req, role, ctx);
    return err(404, "not_found");
}
