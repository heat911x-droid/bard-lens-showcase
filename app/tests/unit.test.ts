import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { normalizeArabic, normalizeDigits, buildFtsQuery, fuzzyBestKey } from "../src/arabic.ts";
import { parsePrice } from "../src/pricesheet.ts";
import { esc, sanitizeNotesForSales, stripVariantsForSales, createQuote, renderQuoteHtml } from "../src/quotes.ts";
import { verifyPin, b64 } from "../src/auth.ts";
import worker, {
  isSameOriginMutation,
  clampPagination,
  validateProductPatch,
  validateSettingsPatch,
} from "../src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, "..");

function makeSqliteD1(db: DatabaseSync) {
  const wrap = (sql: string, params: unknown[] = []) => ({
    bind(...next: unknown[]) {
      return wrap(sql, next);
    },
    async first<T = Record<string, unknown>>() {
      const row = db.prepare(sql).get(...(params as never[]));
      return (row ?? null) as T | null;
    },
    async all<T = Record<string, unknown>>() {
      const results = db.prepare(sql).all(...(params as never[]));
      return { results: results as T[] };
    },
    async run() {
      const info = db.prepare(sql).run(...(params as never[]));
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return {
    prepare(sql: string) {
      return wrap(sql);
    },
    async batch(stmts: ReturnType<typeof wrap>[]) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

function loadDemoDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(APP_DIR, "schema.sql"), "utf8"));
  db.exec(fs.readFileSync(path.join(APP_DIR, "seed.example.sql"), "utf8"));
  return db;
}

// ---------- 1. arabic.ts ----------
test("normalizeArabic & normalizeDigits fold Arabic variants and digits", () => {
  assert.equal(normalizeArabic("ثَلَّاجَةُ حَلَوِيَّاتٍ ١٥٠"), "ثلاجه حلويات 150");
  assert.equal(normalizeArabic("أحمد إلى آلاء"), "احمد الي الاء");
  assert.equal(normalizeDigits("٠١٢٣٤٥٦٧٨٩ / ۰۱۲۳۴۵۶۷۸۹"), "0123456789 / 0123456789");
});

test("buildFtsQuery generates AND/OR prefix queries with ال and plural variants", () => {
  const q = buildFtsQuery("ثلاجة 150", "AND");
  assert.ok(q);
  assert.match(q, /"ثلاجه"\*/);
  assert.match(q, /"الثلاجه"\*/);
  assert.match(q, /"ثلاجات"\*/);
  assert.match(q, /"150"\*/);
  assert.match(q, / AND /);
  assert.equal(buildFtsQuery("   "), null);
});

test("fuzzyBestKey handles OCR confusions and rejects ties/short keys", () => {
  const catalog = ["mcf8703", "dr120", "fr400"];
  assert.equal(fuzzyBestKey("mcb8703", catalog), "mcf8703");
  assert.equal(fuzzyBestKey("dr1", catalog), null);
  assert.equal(fuzzyBestKey("dr120", ["dr12a", "dr12b"]), null);
});

// ---------- 2. pricesheet.ts ----------
test("parsePrice accepts valid positive numbers and rejects negative/zero/overflow", () => {
  assert.equal(parsePrice(500), 500);
  assert.equal(parsePrice("1,250.50"), 1250.5);
  assert.equal(parsePrice("١٢٥٠"), 1250);
  assert.equal(parsePrice("450 SAR"), 450);

  for (const bad of [-500, "-500", " -500", "-٥٠٠", "- 500", "−500", "–10", 0, "0", "", ".", NaN, Infinity, 10_000_001]) {
    assert.equal(parsePrice(bad), undefined, `Expected undefined for ${String(bad)}`);
  }
});

// ---------- 3. quotes.ts ----------
test("esc() escapes all HTML metacharacters", () => {
  assert.equal(
    esc(`<script>alert("x"&'y')</script>`),
    "&lt;script&gt;alert(&quot;x&quot;&amp;&#39;y&#39;)&lt;/script&gt;",
  );
});

test("sanitizeNotesForSales & stripVariantsForSales remove owner-only pricing", () => {
  const cleaned = sanitizeNotesForSales("سعر التكلفة: 3000\nضمان الضاغط سنتين\nmargin: 25%\nالنسخ المتوفرة: أرفف ستيل 4500 ر.س");
  assert.doesNotMatch(cleaned, /التكلفة|margin/i);
  assert.match(cleaned, /ضمان الضاغط سنتين/);

  const stripped = stripVariantsForSales(JSON.stringify([
    { label_ar: "أرفف ستيل", base_price: 5000, cost_price: 3000, wholesale_price: 3500, min_price: 4000, retail_price: 4500 },
  ])) as string;
  const parsed = JSON.parse(stripped);
  assert.equal(parsed[0].retail_price, 4500);
  assert.equal("base_price" in parsed[0], false);
  assert.equal("cost_price" in parsed[0], false);
  assert.equal("wholesale_price" in parsed[0], false);
  assert.equal("min_price" in parsed[0], false);
});

test("createQuote computes 15% VAT accurately, blocks sales overrides, and escapes renderQuoteHtml", async () => {
  const db = loadDemoDb();
  const env = { DB: makeSqliteD1(db) } as never;

  const salesOverride = await createQuote(env, "default", "sales", {
    items: [{ sku: "DR-120", qty: 1, retail_price: 4000 }],
  });
  assert.ok("error" in salesOverride && salesOverride.error === "override_forbidden");

  const ok = await createQuote(env, "default", "sales", {
    customer_name: `<img src=x onerror=alert(1)>`,
    items: [{ sku: "DR-120", qty: 2 }],
    notes_ar: `<b>note</b>`,
  });
  assert.ok("quote" in ok);
  assert.equal(ok.quote.subtotal, 9200);
  assert.equal(ok.quote.vat_rate, 0.15);
  assert.equal(ok.quote.vat_amount, 1380);
  assert.equal(ok.quote.total, 10580);

  const html = renderQuoteHtml(ok.quote, `<script>evil()</script>`, "SAR");
  assert.doesNotMatch(html, /<script>evil|<img src=x|<b>note/);
  assert.match(html, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);
  db.close();
});

// ---------- 4. auth.ts ----------
test("verifyPin validates PBKDF2 iterations strictly within [10_000, 300_000]", async () => {
  const salt = new Uint8Array(16).fill(7);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("246810"), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" }, key, 256);
  const validStored = `pbkdf2$100000$${b64(salt)}$${b64(new Uint8Array(bits))}`;

  assert.equal(await verifyPin("246810", validStored), true);
  assert.equal(await verifyPin("000000", validStored), false);

  for (const badIter of ["100", "9999", "300001", "abc", "", "100000abc"]) {
    assert.equal(
      await verifyPin("246810", `pbkdf2$${badIter}$${b64(salt)}$${b64(new Uint8Array(bits))}`),
      false,
      `Expected false for iteration=${badIter}`,
    );
  }
  assert.equal(await verifyPin("246810", `${validStored}$extra`), false);
});

// ---------- 5. index.ts security & validation helpers ----------
test("isSameOriginMutation allows same-origin and blocks cross-origin mutations", () => {
  assert.equal(isSameOriginMutation(new Request("https://app.example/api/settings", {
    method: "PATCH", headers: { Origin: "https://app.example" },
  })), true);
  assert.equal(isSameOriginMutation(new Request("https://app.example/api/settings", {
    method: "PATCH", headers: { Origin: "https://evil.example" },
  })), false);
  assert.equal(isSameOriginMutation(new Request("https://app.example/api/quotes", {
    method: "POST", headers: { Referer: "https://evil.example/page" },
  })), false);
  assert.equal(isSameOriginMutation(new Request("https://app.example/api/products", {
    method: "GET", headers: { Origin: "https://evil.example" },
  })), true);
});

test("clampPagination, validateSettingsPatch, and validateProductPatch enforce bounds", () => {
  assert.deepEqual(clampPagination("999", "-20"), { limit: 200, offset: 0 });
  assert.deepEqual(clampPagination("0", "15"), { limit: 1, offset: 15 });
  assert.deepEqual(clampPagination(null, null), { limit: 60, offset: 0 });

  assert.equal(validateSettingsPatch({ vat_rate: 0.15, currency: "SAR" }).ok, true);
  assert.equal(validateSettingsPatch({ vat_rate: 0.41 }).ok, false);
  assert.equal(validateSettingsPatch({ vat_rate: -0.05 }).ok, false);
  assert.equal(validateSettingsPatch({ currency: "BTC" }).ok, false);
  assert.equal(validateSettingsPatch({ showroom_name_ar: "x".repeat(121) }).ok, false);
  assert.equal(validateSettingsPatch({ phone_whatsapp: "bad-phone!" }).ok, false);

  assert.equal(validateProductPatch({ retail_price: 5000, warranty_months: 24, stock_status: "متوفر" }).ok, true);
  assert.equal(validateProductPatch({ cost_price: -1 }).ok, false);
  assert.equal(validateProductPatch({ wholesale_price: 0 }).ok, false);
  assert.equal(validateProductPatch({ retail_price: 10_000_001 }).ok, false);
  assert.equal(validateProductPatch({ warranty_months: 241 }).ok, false);
  assert.equal(validateProductPatch({ warranty_months: 12.5 }).ok, false);
  assert.equal(validateProductPatch({ stock_status: "unknown" }).ok, false);
});

test("POST /api/auth/logout clears bardlens_session cookie and CSRF blocks cross-origin", async () => {
  const res = await worker.fetch(
    new Request("https://app.example/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://app.example" },
    }),
    {} as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie") || "";
  assert.match(cookie, /bardlens_session=;/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Max-Age=0/);

  const csrf = await worker.fetch(
    new Request("https://app.example/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    }),
    {} as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  assert.equal(csrf.status, 403);
});

// ---------- 6. schema.sql + seed.example.sql + FTS5 smoke test ----------
test("schema.sql + seed.example.sql load cleanly into SQLite and match FTS5 searches", () => {
  const db = loadDemoDb();
  const tenant = db.prepare("SELECT id, currency, vat_rate FROM tenants WHERE id='default'").get() as Record<string, unknown>;
  assert.equal(tenant.id, "default");
  assert.equal(tenant.currency, "SAR");
  assert.equal(tenant.vat_rate, 0.15);

  const count = db.prepare("SELECT COUNT(*) AS n FROM products WHERE tenant_id='default'").get() as { n: number };
  assert.equal(count.n, 6);

  const q1 = buildFtsQuery("ثلاجة حلويات 150", "AND")!;
  const hits1 = db.prepare(
    "SELECT p.sku_code FROM products_fts f JOIN products p ON p.rowid = f.rowid WHERE products_fts MATCH ?",
  ).all(q1) as { sku_code: string }[];
  assert.ok(hits1.some((h) => h.sku_code === "DR-150"), `Expected DR-150 in ${JSON.stringify(hits1)}`);

  const q2 = buildFtsQuery("فريزر 400", "AND")!;
  const hits2 = db.prepare(
    "SELECT p.sku_code FROM products_fts f JOIN products p ON p.rowid = f.rowid WHERE products_fts MATCH ?",
  ).all(q2) as { sku_code: string }[];
  assert.ok(hits2.some((h) => h.sku_code === "FR-400"), `Expected FR-400 in ${JSON.stringify(hits2)}`);
  db.close();
});
