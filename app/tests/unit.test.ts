import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { normalizeArabic, normalizeDigits, buildFtsQuery, fuzzyBestKey } from "../src/arabic.ts";
import { parsePrice } from "../src/pricesheet.ts";
import { esc, sanitizeNotesForSales, stripVariantsForSales, createQuote, renderQuoteHtml } from "../src/quotes.ts";
import { verifyPin, b64, issueToken, verifyToken, revokeToken } from "../src/auth.ts";
import { validatePairs } from "../src/vision.ts";
import { isAllowedMediaUrl, handleWhatsAppWebhook } from "../src/whatsapp.ts";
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

// ---------- 7. V4 hardening regression tests ----------
function makeMockKV() {
  const store = new Map<string, { value: string; ttl?: number }>();
  return {
    store,
    async get(key: string, type?: string) {
      const entry = store.get(key);
      if (!entry) return null;
      return type === "json" ? JSON.parse(entry.value) : entry.value;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      store.set(key, { value, ttl: opts?.expirationTtl });
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(p: Promise<unknown>) { pending.push(p); },
      passThroughOnException() {},
    } as never,
    async flush() {
      await Promise.all(pending.splice(0));
    },
  };
}

function b64urlJson(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

test("vision validatePairs rejects negative strings/numbers, Arabic negatives, zero, and overflow", () => {
  const pairs = validatePairs([
    { sku: "DR-120", retail_price: 4600 },
    { sku: "DR-150", retail_price: "5,200.50" },
    { sku: "BAD-1", retail_price: "-500" },
    { sku: "BAD-2", retail_price: "-٥٠٠" },
    { sku: "BAD-3", retail_price: "−250" },
    { sku: "BAD-4", retail_price: -1 },
    { sku: "BAD-5", retail_price: 0 },
    { sku: "BAD-6", retail_price: 10_000_001 },
    { sku: "", retail_price: 1000 },
  ]);
  assert.deepEqual(pairs, [
    { sku: "DR-120", retail_price: 4600 },
    { sku: "DR-150", retail_price: 5200.5 },
  ]);
});

test("whatsapp isAllowedMediaUrl enforces HTTPS allowlist and blocks SSRF targets", () => {
  assert.equal(isAllowedMediaUrl("https://sw-media-1234.7103.api.green-api.com/file.jpg"), true);
  assert.equal(isAllowedMediaUrl("https://media.greenapi.com/a/b.ogg"), true);
  assert.equal(isAllowedMediaUrl("https://mmg.whatsapp.net/v/t62.123"), true);
  assert.equal(
    isAllowedMediaUrl("https://custom-green.example.com/file.csv", false, "https://custom-green.example.com"),
    true,
  );

  for (const bad of [
    "http://sw-media-1234.7103.api.green-api.com/file.jpg",
    "https://127.0.0.1/file.jpg",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.1/secret",
    "https://192.168.1.1/admin",
    "https://[::1]/file.jpg",
    "https://localhost/file.jpg",
    "https://evil.example.com/file.jpg",
    "not-a-url",
  ]) {
    assert.equal(isAllowedMediaUrl(bad, false, "https://api.green-api.com"), false, `Expected blocked: ${bad}`);
  }

  assert.equal(isAllowedMediaUrl("http://127.0.0.1:8787/mock.jpg", true), true);
  assert.equal(isAllowedMediaUrl("http://127.0.0.1:8787/mock.jpg", false), false);
});

test("whatsapp webhook rejects missing/wrong secret, holds OCR price updates in KV draft until owner confirms, and blocks sales", async () => {
  const db = loadDemoDb();
  const kv = makeMockKV();
  const sent: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/sendMessage/")) {
      const body = JSON.parse(String(init?.body || "{}")) as { message?: string };
      if (body.message) sent.push(body.message);
      return new Response(JSON.stringify({ idMessage: "out-1" }), { status: 200 });
    }
    if (url.includes("/sendReaction/")) {
      return new Response("{}", { status: 200 });
    }
    if (url.includes("api.green-api.com/media/price-sheet.jpg")) {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { status: 200 });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  };

  try {
    const env = {
      DB: makeSqliteD1(db),
      KV: kv,
      WHATSAPP_WEBHOOK_SECRET: "test-webhook-secret",
      WHATSAPP_OWNER_PHONES: "15550000001",
      WHATSAPP_SALES_PHONES: "15550000002",
      GREEN_API_URL: "https://api.green-api.com",
      GREEN_API_INSTANCE_ID: "123456",
      GREEN_API_TOKEN: "mock-token",
      ALLOW_TEST_HOOKS: "true",
    } as never;

    const makeHookReq = (body: unknown, secret?: string, mockHeader?: string) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (secret !== undefined) headers["x-webhook-secret"] = secret;
      if (mockHeader) headers["x-test-vision-mock"] = mockHeader;
      return new Request("https://app.example/api/whatsapp/webhook", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    };

    // 1. Missing and wrong secrets -> 401
    const rNoSecret = await handleWhatsAppWebhook(env, makeHookReq({}), undefined);
    assert.equal(rNoSecret.status, 401);
    const rBadSecret = await handleWhatsAppWebhook(env, makeHookReq({}), "wrong");
    assert.equal(rBadSecret.status, 401);

    // 2. Sales cannot initiate OCR price photo update
    const cSales = makeCtx();
    const visionMock = b64urlJson({ price_pairs: [{ sku: "DR-120", retail_price: 5100 }] });
    await handleWhatsAppWebhook(
      env,
      makeHookReq({
        typeWebhook: "incomingMessageReceived",
        idMessage: "m-sales-photo",
        senderData: { chatId: "15550000002@c.us", sender: "15550000002@c.us" },
        messageData: {
          typeMessage: "imageMessage",
          fileMessageData: {
            downloadUrl: "https://api.green-api.com/media/price-sheet.jpg",
            caption: "تحديث اسعار",
          },
        },
      }, "test-webhook-secret", visionMock),
      cSales.ctx,
    );
    await cSales.flush();
    assert.equal(kv.store.has("price_draft:15550000002"), false);
    assert.equal(
      (db.prepare("SELECT retail_price FROM products WHERE sku_code='DR-120'").get() as { retail_price: number }).retail_price,
      4600,
    );

    // 3. Owner OCR price photo stores KV draft (TTL 600) without writing D1
    sent.length = 0;
    const cOwnerPhoto = makeCtx();
    await handleWhatsAppWebhook(
      env,
      makeHookReq({
        typeWebhook: "incomingMessageReceived",
        idMessage: "m-owner-photo",
        senderData: { chatId: "15550000001@c.us", sender: "15550000001@c.us" },
        messageData: {
          typeMessage: "imageMessage",
          fileMessageData: {
            downloadUrl: "https://api.green-api.com/media/price-sheet.jpg",
            caption: "تحديث اسعار",
          },
        },
      }, "test-webhook-secret", visionMock),
      cOwnerPhoto.ctx,
    );
    await cOwnerPhoto.flush();
    const draftEntry = kv.store.get("price_draft:15550000001");
    assert.ok(draftEntry, "Expected pending OCR price draft in KV");
    assert.equal(draftEntry.ttl, 600);
    assert.match(sent[0] || "", /DR-120.*4,?600.*5,?100|DR-120.*4600.*5100/);
    assert.match(sent[0] || "", /تأكيد/);
    assert.equal(
      (db.prepare("SELECT retail_price FROM products WHERE sku_code='DR-120'").get() as { retail_price: number }).retail_price,
      4600,
      "D1 must NOT change before explicit owner confirmation",
    );

    // 4. Owner sends "إلغاء" -> deletes draft, D1 remains unchanged
    const cCancel = makeCtx();
    await handleWhatsAppWebhook(
      env,
      makeHookReq({
        typeWebhook: "incomingMessageReceived",
        idMessage: "m-owner-cancel",
        senderData: { chatId: "15550000001@c.us", sender: "15550000001@c.us" },
        messageData: { typeMessage: "textMessage", textMessageData: { textMessage: "إلغاء" } },
      }, "test-webhook-secret"),
      cCancel.ctx,
    );
    await cCancel.flush();
    assert.equal(kv.store.has("price_draft:15550000001"), false);
    assert.equal(
      (db.prepare("SELECT retail_price FROM products WHERE sku_code='DR-120'").get() as { retail_price: number }).retail_price,
      4600,
    );

    // 5. Re-stage draft, then Owner sends "تأكيد" -> writes D1 and deletes draft
    const cOwnerPhoto2 = makeCtx();
    await handleWhatsAppWebhook(
      env,
      makeHookReq({
        typeWebhook: "incomingMessageReceived",
        idMessage: "m-owner-photo-2",
        senderData: { chatId: "15550000001@c.us", sender: "15550000001@c.us" },
        messageData: {
          typeMessage: "imageMessage",
          fileMessageData: {
            downloadUrl: "https://api.green-api.com/media/price-sheet.jpg",
            caption: "تحديث اسعار",
          },
        },
      }, "test-webhook-secret", visionMock),
      cOwnerPhoto2.ctx,
    );
    await cOwnerPhoto2.flush();
    assert.equal(kv.store.has("price_draft:15550000001"), true);

    const cConfirm = makeCtx();
    await handleWhatsAppWebhook(
      env,
      makeHookReq({
        typeWebhook: "incomingMessageReceived",
        idMessage: "m-owner-confirm",
        senderData: { chatId: "15550000001@c.us", sender: "15550000001@c.us" },
        messageData: { typeMessage: "textMessage", textMessageData: { textMessage: "تأكيد" } },
      }, "test-webhook-secret"),
      cConfirm.ctx,
    );
    await cConfirm.flush();
    assert.equal(kv.store.has("price_draft:15550000001"), false);
    assert.equal(
      (db.prepare("SELECT retail_price FROM products WHERE sku_code='DR-120'").get() as { retail_price: number }).retail_price,
      5100,
    );

    // 6. Sales confirming cannot overwrite or succeed
    await kv.put("price_draft:15550000002", JSON.stringify({
      items: [{ sku: "DR-120", retail: 9999, oldPrice: 5100 }],
      skipped: [],
    }), { expirationTtl: 600 });
    const cSalesConfirm = makeCtx();
    await handleWhatsAppWebhook(
      env,
      makeHookReq({
        typeWebhook: "incomingMessageReceived",
        idMessage: "m-sales-confirm",
        senderData: { chatId: "15550000002@c.us", sender: "15550000002@c.us" },
        messageData: { typeMessage: "textMessage", textMessageData: { textMessage: "تأكيد" } },
      }, "test-webhook-secret"),
      cSalesConfirm.ctx,
    );
    await cSalesConfirm.flush();
    assert.equal(kv.store.has("price_draft:15550000002"), false);
    assert.equal(
      (db.prepare("SELECT retail_price FROM products WHERE sku_code='DR-120'").get() as { retail_price: number }).retail_price,
      5100,
    );
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

test("whatsapp order math uses dynamic tenants.vat_rate (e.g. 0.14) instead of hardcoded 0.15", async () => {
  const db = loadDemoDb();
  db.prepare("UPDATE tenants SET vat_rate = 0.14 WHERE id = 'default'").run();
  const kv = makeMockKV();
  const sent: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/sendMessage/")) {
      const body = JSON.parse(String(init?.body || "{}")) as { message?: string };
      if (body.message) sent.push(body.message);
      return new Response(JSON.stringify({ idMessage: "out-vat" }), { status: 200 });
    }
    if (url.includes("/sendReaction/")) return new Response("{}", { status: 200 });
    throw new Error(`Unexpected fetch in test: ${url}`);
  };
  try {
    const env = {
      DB: makeSqliteD1(db),
      KV: kv,
      WHATSAPP_WEBHOOK_SECRET: "test-webhook-secret",
      WHATSAPP_OWNER_PHONES: "15550000001",
      GREEN_API_URL: "https://api.green-api.com",
      GREEN_API_INSTANCE_ID: "123456",
      GREEN_API_TOKEN: "mock-token",
    } as never;
    const c = makeCtx();
    await handleWhatsAppWebhook(
      env,
      new Request("https://app.example/api/whatsapp/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-secret": "test-webhook-secret" },
        body: JSON.stringify({
          typeWebhook: "incomingMessageReceived",
          idMessage: "m-vat-14",
          senderData: { chatId: "15550000001@c.us", sender: "15550000001@c.us" },
          messageData: {
            typeMessage: "textMessage",
            textMessageData: { textMessage: "احسبلي 2 حبة DR-120 شامل الضريبة" },
          },
        }),
      }),
      c.ctx,
    );
    await c.flush();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /14%/);
    assert.match(sent[0], /1,?288/);
    assert.match(sent[0], /10,?488/);
    assert.doesNotMatch(sent[0], /15%/);
    assert.doesNotMatch(sent[0], /1,?380/);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

test("POST /api/prices/import rejects out-of-bounds stock_qty, warranty_months, and negative prices", async () => {
  const db = loadDemoDb();
  const kv = makeMockKV();
  const env = {
    DB: makeSqliteD1(db),
    KV: kv,
    SESSION_SECRET: "unit-test-secret-key-0123456789abcdef",
  } as never;
  const token = await issueToken(env, "owner");

  const res = await worker.fetch(
    new Request("https://app.example/api/prices/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://app.example",
        Cookie: `bardlens_session=${encodeURIComponent(token)}`,
      },
      body: JSON.stringify({
        rows: [
          { sku_code: "DR-120", stock_qty: 1_000_001, warranty_months: 241, retail_price: "-500" },
          { sku_code: "DR-150", stock_qty: 12, warranty_months: 24, retail_price: 5300 },
        ],
      }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  assert.equal(res.status, 200);
  const data = await res.json() as {
    updated: number;
    unchanged: number;
    rejected?: { sku: string; field: string }[];
  };
  assert.equal(data.updated, 1);
  assert.equal(data.unchanged, 1);
  assert.ok(Array.isArray(data.rejected) && data.rejected.length === 3);

  const dr120 = db.prepare("SELECT retail_price, stock_qty, warranty_months FROM products WHERE sku_code='DR-120'").get() as Record<string, unknown>;
  assert.equal(dr120.retail_price, 4600);
  assert.notEqual(dr120.stock_qty, 1_000_001);
  assert.notEqual(dr120.warranty_months, 241);

  const dr150 = db.prepare("SELECT retail_price, stock_qty, warranty_months FROM products WHERE sku_code='DR-150'").get() as Record<string, unknown>;
  assert.equal(dr150.retail_price, 5300);
  assert.equal(dr150.stock_qty, 12);
  assert.equal(dr150.warranty_months, 24);
  db.close();
});

test("issueToken + revokeToken + verifyToken immediately invalidate logged-out session tokens via KV jti", async () => {
  const kv = makeMockKV();
  const env = {
    KV: kv,
    SESSION_SECRET: "unit-test-secret-key-0123456789abcdef",
  } as never;

  const token = await issueToken(env, "owner");
  assert.equal(await verifyToken(env, token), "owner");

  // Direct revokeToken
  assert.equal(await revokeToken(env, token), true);
  assert.equal(await verifyToken(env, token), null);

  // Full POST /api/auth/logout -> GET /api/auth/me returns 401
  const token2 = await issueToken(env, "sales");
  assert.equal(await verifyToken(env, token2), "sales");

  const logoutRes = await worker.fetch(
    new Request("https://app.example/api/auth/logout", {
      method: "POST",
      headers: {
        Origin: "https://app.example",
        Cookie: `bardlens_session=${encodeURIComponent(token2)}`,
      },
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  assert.equal(logoutRes.status, 200);

  const meRes = await worker.fetch(
    new Request("https://app.example/api/auth/me", {
      method: "GET",
      headers: { Cookie: `bardlens_session=${encodeURIComponent(token2)}` },
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  assert.equal(meRes.status, 401);
});
