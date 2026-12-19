# BARD-LENS (Public Showcase)

Sanitized public showcase of **BARD-LENS** — a commercial refrigeration AI sales assistant built on **Cloudflare Workers + WhatsApp (Green API) + Web**.

> All client-specific catalog data, live resource IDs, personal phone numbers, internal URLs, and environment secrets have been stripped from this repository. Synthetic sample data lives in `app/seed.example.sql`.

## Architecture

Single-origin Cloudflare Worker (`app/src/index.ts`) serving both static RTL PWA assets and API/webhook routes:

- **Runtime:** Cloudflare Workers (TypeScript)
- **Database:** Cloudflare D1 (SQLite + FTS5 with Arabic normalization)
- **State / Cache:** Cloudflare KV (sessions, rate limits, WhatsApp conversation memory, webhook dedup, alert cooldowns)
- **Media:** Cloudflare R2 (catalog images served via signed URLs)
- **WhatsApp:** Green API webhooks (`app/src/whatsapp.ts`) for Arabic text, photo, and price-sheet workflows
- **LLM & Vision Failover:** Groq Chat Completions → optional Worker service bindings (`SOL_PROXY` / `UNIFIED_PROXY`) → Workers AI → deterministic fallback
- **Auth:** PBKDF2 PIN hashing, HMAC session tokens, strict server-side Owner vs. Sales role filtering

## Key Modules (`app/src/`)

- `index.ts` — HTTP router, catalog/search API, camera identify endpoint, snapshot export
- `whatsapp.ts` — Green API webhook handler, Arabic retrieval stack, numbered menus, quote math, CSV/XLSX price updates
- `arabic.ts` — Arabic text normalization for FTS5 indexing and query matching
- `vision.ts` — Dual-engine equipment/nameplate vision extraction
- `llm.ts` — Multi-provider LLM failover chain
- `quotes.ts` — Collision-safe VAT quotation numbering and signed view tokens
- `pricesheet.ts` — CSV/XLSX price sheet parsing & safe role-scoped updates
- `auth.ts` — PBKDF2 PIN verification, HMAC session tokens, KV rate limiting
- `alerts.ts` — Deduplicated error triage notifications

## Local Setup

```bash
cd app
npm install
# Create your own D1 database, KV namespace, and R2 bucket, then update wrangler.jsonc IDs
npx wrangler d1 execute bard-lens-db --local --file=./schema.sql
npx wrangler d1 execute bard-lens-db --local --file=./seed.example.sql
cp ../.env.example .dev.vars
# Generate PBKDF2 PIN hashes:
node scripts/hash_pin.mjs 123456
npm run dev
```

Built by [Abdallah ElQady (Maverick)](https://github.com/heat911x-droid).
