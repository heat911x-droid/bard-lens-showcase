// V2 Saudi VAT quotations: collision-safe numbering, HMAC-signed
// public links, strict HTML escaping on the printable /q/ page.
// Money is rounded to halalas (2dp) at every step; items carry the
// LIVE retail_price only — cost/wholesale/min_price can never enter
// a quote by construction.
import type { Env, Role } from "./auth";
import { normalizeArabic, normalizeDigits } from "./arabic";

export interface QuoteItem {
  sku: string; qty: number; retail_price: number;
  /** Canonical variant label (e.g. "أرفف إستيل") — its price comes
   * from variants_json (base × 0.75, precomputed at population
   * time), never from the client. */
  variant?: string;
}

export interface VariantEntry {
  label_ar: string; erp_code?: string;
  base_price: number; retail_price: number;
}

const SALES_SENSITIVE_NOTE_LINE =
  /(?:السعر\s+)?الاساسي|سعر\s+القائم|اسعار\s+قائم|بعد\s+خصم|قبل\s+الخصم|خصم\s*\d+\s*%|شامل\s+ضريب|هامش|ربح|مكسب|سعر\s+التكلف|التكلفه|سعر\s+الجمل|الجمله|اقل\s+سعر\s+مسموح|حد\s+التفاوض|base\s*price|list\s*price|wholesale|cost\s*price|profit\s*margin|\bmargin\b/i;

/** Strip pre-25% base list prices, discount/margin lines, and variant
 * base prices from notes_ar for Sales while keeping ERP codes and
 * variant labels intact. */
export function sanitizeNotesForSales(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const kept: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const norm = normalizeArabic(trimmed);
    if (norm.includes("كل النسخ في القائمه") ||
        norm.includes("كل النسخ")) {
      const colonIdx = trimmed.indexOf(":");
      const tail = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
      const segs = tail.split(/[؛،,]/).map((seg) => {
        const erpM = seg.match(/\(ERP[^)]*\)/i);
        const label = normalizeDigits(seg)
          .replace(/\(ERP[^)]*\)/gi, "")
          .replace(/[:\-–—]?\s*\d{1,3}(?:[,٬]\d{3})+(?:\.\d+)?\s*(?:ر\.س\.?|ريال|SAR)?/gi, "")
          .replace(/[:\-–—]?\s*\d+(?:\.\d+)?\s*(?:ر\.س\.?|ريال|SAR)?/gi, "")
          .replace(/[:\s]+$/g, "")
          .trim();
        if (!label && !erpM) return "";
        return erpM ? `${label} ${erpM[0]}`.trim() : label;
      }).filter(Boolean);
      if (segs.length) kept.push(`النسخ المتوفرة: ${segs.join("؛ ")}`);
      continue;
    }
    if (SALES_SENSITIVE_NOTE_LINE.test(norm) ||
        SALES_SENSITIVE_NOTE_LINE.test(trimmed)) {
      continue;
    }
    kept.push(trimmed);
  }
  return kept.join("\n");
}

/** Strip base_price (and any owner-only fields) from variants_json
 * for Sales. Accepts either a JSON string or an already-parsed array. */
export function stripVariantsForSales(raw: unknown): unknown {
  const cleanEntry = (v: unknown) => {
    if (!v || typeof v !== "object") return v;
    const c = { ...(v as Record<string, unknown>) };
    delete c.base_price;
    delete c.cost_price;
    delete c.wholesale_price;
    delete c.min_price;
    return c;
  };
  if (Array.isArray(raw)) return raw.map(cleanEntry);
  if (typeof raw === "string") {
    if (!raw.trim()) return raw;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return JSON.stringify(parsed.map(cleanEntry));
      }
      return null;
    } catch {
      return null;
    }
  }
  return raw;
}

/** Extract all pre-25% base list prices from a product row's
 * variants_json and notes_ar so the output guard can catch leaks
 * even if the LLM guesses or recalls them. */
export function extractBasePrices(
  product: { variants_json?: unknown; notes_ar?: unknown },
): number[] {
  const out = new Set<number>();
  const addNum = (raw: string | number) => {
    const n = typeof raw === "number"
      ? raw
      : Number(normalizeDigits(raw).replace(/[,٬]/g, ""));
    if (Number.isFinite(n) && n >= 100) out.add(n);
  };
  if (typeof product.variants_json === "string" && product.variants_json) {
    try {
      const vs = JSON.parse(product.variants_json);
      if (Array.isArray(vs)) {
        for (const v of vs) {
          if (typeof v?.base_price === "number") addNum(v.base_price);
        }
      }
    } catch { /* ignore malformed */ }
  } else if (Array.isArray(product.variants_json)) {
    for (const v of product.variants_json as Record<string, unknown>[]) {
      if (typeof v?.base_price === "number") addNum(v.base_price);
    }
  }
  if (typeof product.notes_ar === "string" && product.notes_ar) {
    for (const line of product.notes_ar.split(/\r?\n/)) {
      const normLine = normalizeDigits(line);
      const baseM = normLine.match(
        /(?:السعر\s+)?(?:الأساسي|الاساسي|سعر\s+القائمة|سعر\s+القائمه|base\s*price|list\s*price)\s*[:：]?\s*(\d{1,3}(?:[,٬]\d{3})+|\d+(?:\.\d+)?)/i);
      if (baseM) addNum(baseM[1]);
      if (normalizeArabic(line).includes("كل النسخ")) {
        const colonIdx = normLine.indexOf(":");
        const tail = (colonIdx >= 0 ? normLine.slice(colonIdx + 1) : normLine)
          .replace(/\(ERP[^)]*\)/gi, "");
        for (const m of tail.matchAll(
          /\d{1,3}(?:[,٬]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)) {
          addNum(m[0]);
        }
      }
    }
  }
  return [...out];
}

/** Keyword routes from a free-text variant request ("أرفف ستيل",
 * "اسود", "فضي"...) to the label vocabulary of the 2026 list. */
const VARIANT_WANTS: [RegExp, RegExp][] = [
  [/استيل|ستانلس|ستيل/, /استيل|ستيل/],
  [/اسود/, /اسود/], [/رمادي/, /رمادي/], [/ابيض/, /ابيض/],
  [/ذهبي/, /ذهبي/], [/فضي|سلفر/, /فضي|سلفر/],
  [/عادي/, /عادي/], [/تمر/, /تمر/],
  [/بلاستيك/, /بلاستيك/], [/درفه/, /درفه/], [/سحاب/, /سحاب/],
];

/** Resolve a requested variant against a product: STRUCTURED
 * variants_json first (exact label, then keyword route), then the
 * legacy notes_ar "كل النسخ" line (base × 0.75 on the fly).
 * Returns the canonical label + the variant's retail price. */
export function resolveVariant(
  product: { variants_json?: unknown; notes_ar?: unknown },
  variantText: string,
): { price: number; label: string } | null {
  if (!variantText) return null;
  const vt = normalizeArabic(variantText);
  let entries: VariantEntry[] = [];
  if (typeof product.variants_json === "string" &&
      product.variants_json) {
    try {
      const parsed = JSON.parse(product.variants_json);
      if (Array.isArray(parsed)) entries = parsed;
    } catch { /* fall through to notes */ }
  }
  if (entries.length) {
    const exact = entries.find((e) =>
      normalizeArabic(e.label_ar) === vt);
    if (exact) return { price: exact.retail_price,
      label: exact.label_ar };
    for (const [want, inLabel] of VARIANT_WANTS) {
      if (want.test(vt)) {
        const hit = entries.find((e) =>
          inLabel.test(normalizeArabic(e.label_ar)));
        if (hit) return { price: hit.retail_price,
          label: hit.label_ar };
      }
    }
    return null;
  }
  if (typeof product.notes_ar !== "string") return null;
  const line = product.notes_ar.split("\n")
    .find((l) => l.includes("كل النسخ في القائمة"));
  if (!line) return null;
  const legacy = line.slice(line.indexOf(":") + 1).split("؛")
    .map((e) => {
      const m = e.match(/(.+?):\s*([\d,]+)\s*ر\.س/);
      return m ? { label: m[1].trim(),
        base: Number(m[2].replace(/,/g, "")) } : null;
    }).filter((e): e is { label: string; base: number } => !!e);
  for (const [want, inLabel] of VARIANT_WANTS) {
    if (want.test(vt)) {
      const hit = legacy.find((e) =>
        inLabel.test(normalizeArabic(e.label)));
      if (hit) return { price: Math.round(hit.base * 0.75),
        label: hit.label };
    }
  }
  return null;
}
export interface Quote {
  quote_no: string; created_at: string; created_by_role: string | null;
  customer_name: string | null; items: QuoteItem[];
  subtotal: number; vat_rate: number; vat_amount: number; total: number;
  valid_days: number; notes_ar: string | null; status: string;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
export const fmt = (n: number) =>
  Number.isInteger(n) ? String(n) : n.toFixed(2);

/** Strict HTML escaping for EVERY dynamic value on the /q/ page. */
export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ---------- HMAC link signing (fail-closed on empty secret) --------

async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key,
    new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Public-link expiry (epoch seconds): the quote's own validity
 * window when available, otherwise 30 days from now. */
export function quoteLinkExp(
  q: Pick<Quote, "created_at" | "valid_days">,
): number {
  const createdMs = Date.parse(q.created_at);
  const validDays = Number(q.valid_days);
  if (Number.isFinite(createdMs) && Number.isFinite(validDays) &&
      validDays > 0) {
    return Math.floor(createdMs / 1000) +
      Math.floor(validDays) * 86400;
  }
  return Math.floor(Date.now() / 1000) + 30 * 86400;
}

export async function signQuote(
  env: Env, tenant: string, quoteNo: string, exp: number,
): Promise<string | null> {
  if (!env.SESSION_SECRET) return null; // cannot sign -> no link
  return hmacHex(env.SESSION_SECRET, `${tenant}:${quoteNo}:${exp}`);
}

export async function verifyQuoteSig(
  env: Env, tenant: string, quoteNo: string, sig: string | null,
  expRaw: string | null,
): Promise<boolean> {
  // Fail closed: no secret, no signature, or no valid future exp
  // (including legacy links issued without exp) never verifies.
  if (!env.SESSION_SECRET || !sig || !expRaw) return false;
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) ||
      exp <= Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacHex(env.SESSION_SECRET,
    `${tenant}:${quoteNo}:${exp}`);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  }
  return diff === 0;
}

// ---------- creation (atomic counter + UNIQUE backstop) -----------

export type CreateResult =
  | { quote: Quote }
  | { error: "unknown_sku" | "unpriced_sku" | "no_items" | "db" |
             "override_forbidden" | "below_min_price";
      skus: string[] };

export async function createQuote(
  env: Env, tenant: string, role: Role,
  input: { customer_name?: string;
           items: { sku: string; qty: number;
                    retail_price?: number; variant?: string }[];
           valid_days?: number; notes_ar?: string },
): Promise<CreateResult> {
  const items = (input.items || []).filter((i) => i && i.sku).slice(0, 50);
  if (!items.length) return { error: "no_items", skus: [] };
  const codes = items.map((i) => String(i.sku));
  const ph = codes.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT sku_code, retail_price, min_price, variants_json, notes_ar ` +
    `FROM products WHERE tenant_id=? ` +
    `AND sku_code IN (${ph})`).bind(tenant, ...codes).all();
  const byCode = new Map((results as Record<string, unknown>[])
    .map((r) => [String(r.sku_code), r]));
  const unknown = codes.filter((c) => !byCode.has(c));
  if (unknown.length) return { error: "unknown_sku", skus: unknown };
  // Pricing per item (indexed, so multi-item quotes with repeated
  // SKUs or variants are validated independently per item):
  // (1) a requested variant resolved SERVER-SIDE from variants_json /
  //     notes_ar — the client never names that price;
  // (2) an explicit retail_price override, which is OWNER-ONLY and
  //     may never go below min_price (or <= 0);
  // (3) the live retail_price. Items with none of these are unpriced
  //     and reject the whole quote.
  const hasExplicitPrice = (i: { retail_price?: number }) =>
    i.retail_price !== undefined && i.retail_price !== null;
  const hasValidPositivePrice = (i: { retail_price?: number }) =>
    typeof i.retail_price === "number" &&
    Number.isFinite(i.retail_price) && i.retail_price > 0;
  const resolvedVar = new Map<number, { price: number; label: string }>();
  for (let idx = 0; idx < items.length; idx++) {
    const i = items[idx];
    if (i.variant) {
      const row = byCode.get(String(i.sku));
      const v = row ? resolveVariant(row, i.variant) : null;
      if (v) resolvedVar.set(idx, v);
    }
  }
  // A server-resolved variant price echoed verbatim is not a caller
  // override; ANY other explicit retail_price on an item IS an override.
  const isCallerOverride = (
    i: { sku: string; retail_price?: number }, idx: number,
  ): boolean => {
    if (!hasExplicitPrice(i)) return false;
    const v = resolvedVar.get(idx);
    if (v && hasValidPositivePrice(i) &&
        Math.abs((i.retail_price as number) - v.price) <= 0.01) {
      return false;
    }
    return true;
  };
  const overrideEntries = items
    .map((i, idx) => ({ i, idx }))
    .filter(({ i, idx }) => isCallerOverride(i, idx));
  if (overrideEntries.length && role !== "owner") {
    return { error: "override_forbidden",
      skus: [...new Set(overrideEntries.map(({ i }) => String(i.sku)))] };
  }
  const belowFloor = overrideEntries.filter(({ i }) => {
    if (!hasValidPositivePrice(i)) return true;
    const floor = byCode.get(String(i.sku))?.min_price;
    return typeof floor === "number" && Number.isFinite(floor) &&
      (i.retail_price as number) < floor;
  });
  if (belowFloor.length) {
    return { error: "below_min_price",
      skus: [...new Set(belowFloor.map(({ i }) => String(i.sku)))] };
  }
  const unpriced = items
    .filter((i, idx) =>
      !resolvedVar.has(idx) && !isCallerOverride(i, idx) &&
      (typeof byCode.get(String(i.sku))?.retail_price !== "number" ||
       (byCode.get(String(i.sku))?.retail_price as number) <= 0))
    .map((i) => String(i.sku));
  if (unpriced.length) {
    return { error: "unpriced_sku", skus: [...new Set(unpriced)] };
  }
  const quoteItems: QuoteItem[] = items.map((i, idx) => {
    const v = resolvedVar.get(idx);
    const overridden = isCallerOverride(i, idx);
    return {
      sku: String(i.sku),
      qty: Math.min(1000, Math.max(1, Math.floor(Number(i.qty) || 1))),
      retail_price: overridden ? (i.retail_price as number)
        : v ? v.price
        : byCode.get(String(i.sku))?.retail_price as number,
      ...(v ? { variant: v.label }
        : i.variant && overridden ? { variant: i.variant } : {}),
    };
  });
  const t = await env.DB.prepare(
    "SELECT vat_rate, currency FROM tenants WHERE id=?")
    .bind(tenant).first();
  const vatRate = typeof t?.vat_rate === "number" ? t.vat_rate : 0.15;
  const subtotal = r2(quoteItems.reduce(
    (s, i) => s + i.retail_price * i.qty, 0));
  const vatAmount = r2(subtotal * vatRate);
  const total = r2(subtotal + vatAmount);
  const now = new Date();
  const year = now.getUTCFullYear();
  const validDays = Math.min(90, Math.max(1,
    Math.floor(Number(input.valid_days) || 7)));
  // Atomic per-(tenant, year) sequence; UNIQUE(tenant_id, quote_no)
  // is the hard backstop, and a constraint hit retries with the
  // next sequence value instead of ever duplicating a number.
  for (let attempt = 0; attempt < 3; attempt++) {
    const seqRow = await env.DB.prepare(
      "INSERT INTO quote_counters (tenant_id, year, seq) " +
      "VALUES (?, ?, 1) ON CONFLICT(tenant_id, year) " +
      "DO UPDATE SET seq = seq + 1 RETURNING seq")
      .bind(tenant, year).first();
    const seq = Number(seqRow?.seq);
    if (!Number.isFinite(seq) || seq <= 0) return { error: "db", skus: [] };
    const quoteNo = `QT-${year}-${String(seq).padStart(4, "0")}`;
    const quote: Quote = {
      quote_no: quoteNo, created_at: now.toISOString(),
      created_by_role: role,
      customer_name: input.customer_name || null,
      items: quoteItems, subtotal, vat_rate: vatRate,
      vat_amount: vatAmount, total, valid_days: validDays,
      notes_ar: input.notes_ar || null, status: "active",
    };
    try {
      await env.DB.prepare(
        "INSERT INTO quotes (tenant_id, quote_no, created_at, " +
        "created_by_role, customer_name, items_json, subtotal, " +
        "vat_rate, vat_amount, total, valid_days, notes_ar, status) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(tenant, quote.quote_no, quote.created_at, role,
          quote.customer_name, JSON.stringify(quoteItems), subtotal,
          vatRate, vatAmount, total, validDays, quote.notes_ar,
          "active").run();
      return { quote };
    } catch (e) {
      if (String(e).includes("UNIQUE") && attempt < 2) continue;
      throw e;
    }
  }
  return { error: "db", skus: [] };
}

export async function getQuote(
  env: Env, tenant: string, quoteNo: string,
): Promise<Quote | null> {
  const row = await env.DB.prepare(
    "SELECT * FROM quotes WHERE tenant_id=? AND quote_no=?")
    .bind(tenant, quoteNo).first() as Record<string, unknown> | null;
  if (!row) return null;
  return {
    quote_no: String(row.quote_no), created_at: String(row.created_at),
    created_by_role: (row.created_by_role as string) || null,
    customer_name: (row.customer_name as string) || null,
    items: JSON.parse(String(row.items_json)) as QuoteItem[],
    subtotal: Number(row.subtotal), vat_rate: Number(row.vat_rate),
    vat_amount: Number(row.vat_amount), total: Number(row.total),
    valid_days: Number(row.valid_days),
    notes_ar: (row.notes_ar as string) || null,
    status: String(row.status),
  };
}

// ---------- presentation (customer-safe: retail prices only) ------

export function quoteCardText(q: Quote, currency: string): string {
  const lines = q.items.map((i) =>
    `• ${i.sku}${i.variant ? ` (${i.variant})` : ""} × ${i.qty} — ` +
    `${fmt(i.retail_price)} × ${i.qty} = ` +
    `${fmt(r2(i.retail_price * i.qty))} ${currency}`);
  return (
    `*عرض سعر ${q.quote_no}*\n` +
    (q.customer_name ? `العميل: ${q.customer_name}\n` : "") +
    lines.join("\n") +
    `\nالمجموع قبل الضريبة: ${fmt(q.subtotal)} ${currency}` +
    `\nضريبة القيمة المضافة ${Math.round(q.vat_rate * 100)}%: ` +
    `${fmt(q.vat_amount)} ${currency}` +
    `\n*الإجمالي شامل الضريبة: ${fmt(q.total)} ${currency}*` +
    `\nصالح لمدة ${q.valid_days} أيام من ${q.created_at.slice(0, 10)}` +
    (q.notes_ar ? `\nملاحظات: ${q.notes_ar}` : "")
  );
}

/** Compact RTL print page. Every dynamic field passes esc(). */
export function renderQuoteHtml(
  q: Quote, showroom: string, currency: string,
): string {
  const validUntil = new Date(new Date(q.created_at).getTime() +
    q.valid_days * 86400000).toISOString().slice(0, 10);
  const rows = q.items.map((i) =>
    `<tr><td>${esc(i.variant ? `${i.sku} (${i.variant})` : i.sku)}</td>` +
    `<td>${esc(i.qty)}</td>` +
    `<td>${esc(fmt(i.retail_price))}</td>` +
    `<td>${esc(fmt(r2(i.retail_price * i.qty)))}</td></tr>`).join("");
  return `<!doctype html><html lang="ar" dir="rtl"><head>` +
    `<meta charset="utf-8"><meta name="viewport" ` +
    `content="width=device-width,initial-scale=1">` +
    `<title>عرض سعر ${esc(q.quote_no)}</title><style>` +
    `body{font-family:system-ui;margin:24px}h1{font-size:20px;margin:0}` +
    `table{border-collapse:collapse;width:100%;margin:14px 0}` +
    `td,th{border:1px solid #bbb;padding:6px;text-align:right}` +
    `.t{font-weight:700}.tot td{border:0;padding:2px 6px}` +
    `@media print{button{display:none}}</style></head><body>` +
    `<h1>${esc(showroom)}</h1><div>عرض سعر رقم: ` +
    `<span class="t">${esc(q.quote_no)}</span></div>` +
    (q.customer_name
      ? `<div>العميل: ${esc(q.customer_name)}</div>` : "") +
    `<div>التاريخ: ${esc(q.created_at.slice(0, 10))} · صالح حتى: ` +
    `${esc(validUntil)}</div>` +
    `<table><tr><th>الموديل</th><th>الكمية</th><th>سعر الوحدة</th>` +
    `<th>الإجمالي</th></tr>${rows}</table>` +
    `<table class="tot">` +
    `<tr><td>المجموع قبل الضريبة</td><td>${esc(fmt(q.subtotal))} ` +
    `${esc(currency)}</td></tr>` +
    `<tr><td>ضريبة القيمة المضافة ${esc(Math.round(q.vat_rate * 100))}%</td>` +
    `<td>${esc(fmt(q.vat_amount))} ${esc(currency)}</td></tr>` +
    `<tr class="t"><td>الإجمالي شامل الضريبة</td>` +
    `<td>${esc(fmt(q.total))} ${esc(currency)}</td></tr></table>` +
    (q.notes_ar ? `<div>ملاحظات: ${esc(q.notes_ar)}</div>` : "") +
    `<button onclick="window.print()">طباعة / حفظ PDF</button>` +
    `</body></html>`;
}
