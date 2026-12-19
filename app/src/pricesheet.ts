// Price-sheet import/export for the WhatsApp bot.
// Import: CSV (plain) or XLSX (fflate unzip + a small sheet-XML
// reader — Workers have no DOMParser). Rows are matched to catalog
// SKUs by their normalized code key; unknown codes are skipped and
// reported, never created. ROLE GUARDRAIL: sales uploads apply
// retail_price ONLY — cost/wholesale columns in a sales file are
// ignored even when present. Owner uploads may set all three.
// Export: UTF-8 CSV with BOM (Excel + Arabic safe) holding
// sku/name/category/dimensions/retail_price — the same column names
// the importer accepts, so an exported file can be edited and
// re-imported directly.
import { unzipSync, strFromU8 } from "fflate";
import type { Env, Role } from "./auth";
import { codeKey, normalizeArabic, normalizeDigits } from "./arabic";

export interface PriceRow {
  sku: string;
  retail?: number;
  cost?: number;
  wholesale?: number;
  /** v3.6.9: integer stock count (owner only). */
  stock?: number;
  /** v3.6.9: the stock cell existed but was not a valid integer —
   * refuse the stock field only, apply the other valid fields. */
  stockInvalid?: boolean;
}

export interface ImportOutcome {
  updated: { sku: string; fields: string[] }[];
  skipped: string[];
  ignoredPrivileged: boolean;
  /** v3.6.9: SKUs whose stock cell was refused (non-integer). */
  stockRefused: string[];
}

const MAX_ROWS = 500;

export function parsePrice(v: unknown): number | undefined {
  if (v == null) return undefined;
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else {
    const raw = normalizeDigits(String(v)).trim();
    if (!raw) return undefined;
    // Reject negative values BEFORE stripping punctuation so "-500" never becomes 500.
    if (/^[-−–]/.test(raw)) return undefined;
    const cleaned = raw.replace(/[^0-9.]/g, "");
    if (!cleaned || cleaned === ".") return undefined;
    n = Number(cleaned);
  }
  return Number.isFinite(n) && n > 0 && n <= 10_000_000 ? n : undefined;
}

/** Stock counts are integers: a fraction (1.9) or a negative is
 * refused outright, never silently truncated to an integer. */
function parseStock(v: unknown): {
  stock?: number; stockInvalid?: boolean;
} {
  if (v == null || String(v).trim() === "") return {};
  const raw = String(v).trim();
  if (raw.startsWith("-")) return { stockInvalid: true };
  const n = typeof v === "number" ? v
    : Number(normalizeDigits(raw).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n) ||
      n > 1_000_000) return { stockInvalid: true };
  return { stock: n };
}

type ColMap = {
  sku: number; retail: number; cost: number; wholesale: number;
  stock: number;
};

function mapColumns(headers: string[]): ColMap | null {
  const norm = headers.map((h) =>
    normalizeArabic(String(h || "")).toLowerCase()
      .replace(/[\s_\-]+/g, ""));
  const find = (...needles: string[]) =>
    norm.findIndex((h) => needles.some((n) => h.includes(
      normalizeArabic(n).toLowerCase().replace(/[\s_\-]+/g, ""))));
  const map: ColMap = {
    sku: find("sku", "code", "الكود", "كود", "الموديل", "model", "item"),
    retail: find("retail", "سعرالبيع", "البيع"),
    cost: find("cost", "التكلفة", "تكلفة", "الشراء"),
    wholesale: find("wholesale", "الجملة", "جملة"),
    stock: find("stockqty", "stock", "المخزون", "مخزون"),
  };
  if (map.retail < 0) {
    // Fallback: a bare "السعر / سعر / price" column means retail —
    // but only when it is not already claimed as sku/cost/wholesale
    // (an exact match, so سعر التكلفة can never be stolen).
    const taken = new Set([map.sku, map.cost, map.wholesale]);
    map.retail = norm.findIndex((h, i) =>
      !taken.has(i) && ["السعر", "سعر", "price"].includes(h));
  }
  if (map.sku < 0) return null;
  if (map.retail < 0 && map.cost < 0 && map.wholesale < 0 &&
      map.stock < 0) return null;
  return map;
}

function rowsFromGrid(grid: unknown[][]): PriceRow[] {
  if (!grid.length) return [];
  // Real sheets often carry a title banner above the table — scan
  // the first 10 rows for the actual header row.
  let headerIdx = -1;
  let map: ColMap | null = null;
  for (let i = 0; i < Math.min(10, grid.length); i++) {
    map = mapColumns((grid[i] || []).map((c) => String(c ?? "")));
    if (map) { headerIdx = i; break; }
  }
  if (!map || headerIdx < 0) return [];
  const out: PriceRow[] = [];
  for (const cells of grid.slice(headerIdx + 1)) {
    const sku = String(cells[map.sku] ?? "").trim();
    if (!sku) continue;
    const st = map.stock >= 0 ? parseStock(cells[map.stock]) : {};
    const row: PriceRow = {
      sku,
      retail: map.retail >= 0 ? parsePrice(cells[map.retail]) : undefined,
      cost: map.cost >= 0 ? parsePrice(cells[map.cost]) : undefined,
      wholesale: map.wholesale >= 0
        ? parsePrice(cells[map.wholesale]) : undefined,
      ...st,
    };
    if (row.retail !== undefined || row.cost !== undefined ||
        row.wholesale !== undefined || row.stock !== undefined ||
        row.stockInvalid) out.push(row);
    if (out.length >= MAX_ROWS) break;
  }
  return out;
}

// ---------- CSV ----------

/** Delimiter sniffing: Arabic/Windows Excel exports CSVs with ";"
 * (the list separator follows the locale's decimal comma). Count
 * both candidates on the first non-empty line, outside quotes. */
function sniffDelimiter(clean: string): string {
  const firstLine = (clean.split(/\r?\n/)
    .find((l) => l.trim() !== "") || "");
  let semis = 0, commas = 0, quoted = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ";") semis++;
    else if (!quoted && ch === ",") commas++;
  }
  return semis > commas ? ";" : ",";
}

function parseCsvGrid(text: string): unknown[][] {
  const clean = text.replace(/^\ufeff/, "");
  const delim = sniffDelimiter(clean);
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

// ---------- XLSX ----------

function xmlUnescape(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) =>
      String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  for (const si of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    const parts = [...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
      .map((m) => xmlUnescape(m[1]));
    out.push(parts.join(""));
  }
  return out;
}

function colIndex(ref: string): number {
  const letters = (ref.match(/[A-Z]+/) || [""])[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheetGrid(xml: string, shared: string[]): unknown[][] {
  const grid: unknown[][] = [];
  for (const rowM of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: unknown[] = [];
    const cellRe = /<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    for (const c of rowM[1].matchAll(cellRe)) {
      const attrs = c[1], inner = c[2] || "";
      const ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1] || "";
      const type = (attrs.match(/t="([^"]+)"/) || [])[1] || "";
      const vM = inner.match(/<v>([\s\S]*?)<\/v>/);
      let val: unknown = "";
      if (type === "s" && vM) val = shared[Number(vM[1])] ?? "";
      else if (type === "inlineStr") {
        val = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
          .map((m) => xmlUnescape(m[1])).join("");
      } else if (vM) {
        const raw = xmlUnescape(vM[1]);
        const num = Number(raw);
        val = raw.trim() !== "" && Number.isFinite(num) ? num : raw;
      }
      cells[colIndex(ref)] = val;
    }
    grid.push(cells);
  }
  return grid;
}

function parseXlsxGrid(bytes: Uint8Array): unknown[][] {
  const files = unzipSync(bytes);
  const shared = files["xl/sharedStrings.xml"]
    ? parseSharedStrings(strFromU8(files["xl/sharedStrings.xml"]))
    : [];
  const sheetName = Object.keys(files)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort()[0];
  if (!sheetName) return [];
  return parseSheetGrid(strFromU8(files[sheetName]), shared);
}

// ---------- public API ----------

export function parsePriceSheet(
  bytes: Uint8Array, fileName: string,
): PriceRow[] {
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isZip || /\.xlsx$/i.test(fileName)) {
    return rowsFromGrid(parseXlsxGrid(bytes));
  }
  return rowsFromGrid(parseCsvGrid(new TextDecoder("utf-8").decode(bytes)));
}

export async function applyPriceRows(
  env: Env, tenant: string, role: Role, rows: PriceRow[],
): Promise<ImportOutcome> {
  const out: ImportOutcome = {
    updated: [], skipped: [], ignoredPrivileged: false,
    stockRefused: [] };
  const now = new Date().toISOString();
  // ONE lookup for the whole sheet (sku_key -> canonical code),
  // then batched UPDATEs in chunks of 50 — a 500-row import is a
  // handful of round-trips instead of ~1,000.
  const all = await env.DB.prepare(
    "SELECT sku_key, sku_code FROM products WHERE tenant_id=?")
    .bind(tenant).all<{ sku_key: string; sku_code: string }>()
    .catch(() => null);
  const byKey = new Map(
    (all?.results || []).map((r) => [r.sku_key, r.sku_code]));
  const stmts: D1PreparedStatement[] = [];
  for (const row of rows) {
    const key = codeKey(row.sku);
    if (!key) { out.skipped.push(row.sku); continue; }
    const found = byKey.get(key);
    if (!found) { out.skipped.push(row.sku); continue; }
    const sets: string[] = [];
    const binds: unknown[] = [];
    if (row.retail !== undefined) {
      sets.push("retail_price=?"); binds.push(row.retail);
    }
    if (role === "owner") {
      if (row.cost !== undefined) {
        sets.push("cost_price=?"); binds.push(row.cost);
      }
      if (row.wholesale !== undefined) {
        sets.push("wholesale_price=?"); binds.push(row.wholesale);
      }
      // Stock is owner-only like cost/wholesale. A valid integer
      // writes stock_qty + stock_updated_at; an invalid cell refuses
      // ONLY the stock field — the other valid fields still apply.
      if (row.stock !== undefined) {
        sets.push("stock_qty=?", "stock_updated_at=?");
        binds.push(row.stock, now);
      } else if (row.stockInvalid) {
        out.stockRefused.push(found);
      }
    } else if (row.cost !== undefined || row.wholesale !== undefined ||
        row.stock !== undefined || row.stockInvalid) {
      out.ignoredPrivileged = true;
    }
    if (!sets.length) { out.skipped.push(row.sku); continue; }
    stmts.push(env.DB.prepare(
      `UPDATE products SET ${sets.join(", ")}, updated_at=? ` +
      "WHERE tenant_id=? AND sku_key=?")
      .bind(...binds, now, tenant, key));
    out.updated.push({ sku: found, fields: sets.map(
      (s) => s.split("=")[0])
      .filter((f) => f !== "stock_updated_at")
      .map((f) => f.replace("_price", "")) });
  }
  for (let i = 0; i < stmts.length; i += 50) {
    await env.DB.batch(stmts.slice(i, i + 50));
  }
  return out;
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function buildPricesCsv(
  env: Env, tenant: string,
): Promise<string> {
  const res = await env.DB.prepare(
    "SELECT sku_code, category_ar, category_en, width_cm, " +
    "depth_cm, height_cm, retail_price, stock_qty FROM products " +
    "WHERE tenant_id=? ORDER BY category_ar, sku_code")
    .bind(tenant).all<Record<string, unknown>>();
  const lines = ["sku,name,category,dimensions,retail_price,stock_qty"];
  for (const p of res.results || []) {
    // The catalog carries no per-SKU display name — the category is
    // the descriptive label staff recognise.
    const name = p.category_ar || p.category_en || "";
    const cm = (v: unknown) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return "";
      return Number.isInteger(n) ? String(n) : n.toFixed(1);
    };
    const dims = [cm(p.width_cm), cm(p.depth_cm), cm(p.height_cm)]
      .filter(Boolean).join("×");
    lines.push([
      csvCell(p.sku_code),
      csvCell(name),
      csvCell(p.category_ar || ""),
      csvCell(dims ? `${dims} سم` : ""),
      csvCell(p.retail_price),
      csvCell(p.stock_qty),
    ].join(","));
  }
  return "\ufeff" + lines.join("\r\n");
}
