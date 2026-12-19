# BARD-LENS (Public Showcase)

Sanitized public showcase of **BARD-LENS** — a **single-showroom production architecture with a multi-tenant-ready D1 schema** for commercial refrigeration sales, built on **Cloudflare Workers + WhatsApp (Green API) + Web**.

> All client-specific catalog data, live resource IDs, personal phone numbers, internal URLs, and environment secrets have been stripped from this repository. Synthetic sample data matching `app/schema.sql` lives in `app/seed.example.sql`.

## Architecture

Single-origin Cloudflare Worker (`app/src/index.ts`) serving both static RTL PWA assets and API/webhook routes:

- **Runtime:** Cloudflare Workers (TypeScript)
- **Database:** Cloudflare D1 (SQLite + FTS5 with canonical Arabic normalization)
- **State / Cache:** Cloudflare KV (rate limits, session `jti` revocation, pending OCR price drafts, WhatsApp conversation memory, alert cooldowns)
- **Media:** Cloudflare R2 (catalog images served via HMAC-signed URLs)
- **WhatsApp:** Green API webhooks (`app/src/whatsapp.ts`) for Arabic text, photo, and price-sheet workflows with strict media-domain SSRF allowlisting and Owner confirmation (`تأكيد` / `إلغاء`) before OCR price updates
- **LLM & Vision Failover:** Groq Chat Completions → optional Worker service bindings (`SOL_PROXY` / `UNIFIED_PROXY`) → Workers AI → deterministic fallback
- **Auth & Security:** PBKDF2-SHA256 salted PIN hashes (strict iteration bounds `10,000–300,000`), `HttpOnly; SameSite=Lax` HMAC session cookies with per-session `jti` revoked in KV on `POST /api/auth/logout`, same-origin CSRF check on mutating `/api/*` routes, strict HTML escaping + URL allowlisting on the frontend, and server-side Owner vs. Sales role filtering

## Key Modules (`app/src/`)

- `index.ts` — HTTP router, cookie-only auth & CSRF guard, shared validated catalog/settings/product/import APIs, camera identify endpoint, snapshot export
- `whatsapp.ts` — Green API webhook handler, SSRF media URL allowlist, Owner-confirmed OCR price drafts, dynamic tenant VAT math, Arabic retrieval stack, numbered menus, CSV/XLSX price updates
- `arabic.ts` — Arabic text normalization, FTS5 query builder, and OCR-aware fuzzy code matching
- `vision.ts` — Dual-engine equipment/nameplate vision extraction and strict price-pair validation via `parsePrice`
- `llm.ts` — Multi-provider LLM failover chain
- `quotes.ts` — Collision-safe VAT quotation numbering, HTML-escaped printable `/q/` page, and Sales note/variant sanitization
- `pricesheet.ts` — CSV/XLSX price sheet parsing with strict negative/zero/overflow price rejection
- `auth.ts` — PBKDF2 PIN verification, HMAC session cookies with KV-backed `jti` revocation, asset signing, KV rate limiting
- `alerts.ts` — Deduplicated error triage notifications

## Current Scope & Known Trade-offs

This codebase is a **single-showroom deployment** whose D1 tables carry `tenant_id` columns for future expansion—it is **not** a turnkey multi-tenant SaaS yet:

1. **Single-tenant runtime (`TENANT = "default"`):** Worker routes currently bind to `TENANT = "default"` and verify against Worker-level `OWNER_PIN_HASH` / `SALES_PIN_HASH` secrets. Supporting multiple isolated showrooms requires moving PIN hashes into `tenants`, issuing `tenant_id` inside the signed session token, and replacing the `TENANT` constant with the verified token claim (see `SAAS_SCALE_NOTES.md`).
2. **KV rate limiting is eventually consistent:** `rateLimited()` uses KV read-modify-write counters, which work for low-traffic showroom protection but can allow bursts under concurrent edge requests. Put Cloudflare WAF Rate Limiting rules or a Durable Object counter in front of `/api/auth/login` and `/api/identify` for strict global enforcement.
3. **KV-backed session revocation (`jti`) is eventually consistent:** `POST /api/auth/logout` revokes the token's `jti` in KV (`revoked_jti:<jti>`) for its remaining lifetime and `verifyToken()` fails closed when revoked or when KV reads error. Because Cloudflare KV is globally replicated asynchronously, a revoked cookie can take up to tens of seconds to propagate to distant POPs; rotate `SESSION_SECRET` (or use a Durable Object) for immediate global invalidation.
4. **Offline snapshot price staleness:** The PWA caches the catalog snapshot in IndexedDB for weak-reception showroom use; prices shown offline reflect the last synced snapshot until connectivity returns.

## Local Setup & Verification

```bash
cd app
npm install
npm run typecheck
npm test

# Create your own D1 database, KV namespace, and R2 bucket, then update wrangler.jsonc IDs
npx wrangler d1 execute bard-lens-db --local --file=./schema.sql
npx wrangler d1 execute bard-lens-db --local --file=./seed.example.sql
cp ../.env.example .dev.vars
# Generate PBKDF2 PIN hashes:
node scripts/hash_pin.mjs 123456
npm run dev
```

`npm test` runs Node 22 unit and smoke tests covering `arabic.ts`, `pricesheet.ts`, `quotes.ts`, `auth.ts`, `index.ts` CSRF/validation/logout routes, and real in-memory SQLite execution of `schema.sql` + `seed.example.sql` with FTS5 queries.

Built by [Abdallah ElQady (Maverick)](https://github.com/heat911x-droid).
