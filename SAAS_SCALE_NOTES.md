# BARD-LENS — Onboarding a Second Showroom (Multi-Tenant Playbook)

The schema was multi-tenant from Day 1: every product, setting and log
row carries `tenant_id`, and `tenants` holds per-showroom name,
WhatsApp number, currency and VAT. One Worker + one D1 + one R2 serve
all tenants; a new showroom is data, not infrastructure.

**Marginal cost ≈ $0** until shared free tiers are outgrown
(Workers 100k req/day, D1 5M row-reads/day, R2 10 GB — a showroom
catalog is ~200 SKUs and ~15 MB of images).

## The 3 steps

### 1. Create the tenant row + settings
```sql
INSERT INTO tenants (id, showroom_name_ar, phone_whatsapp, currency, vat_rate)
VALUES ('showroom2', 'معرض ...', '1555........', 'SAR', 0.15);
```
Currency (`SAR`/`EGP`/…) and VAT are already per-tenant and drive the
PWA quote math and the WhatsApp bot's price suffix. All API queries
scope by `tenant_id` — no code change.

### 2. Give the tenant its own access (PINs + WhatsApp)
- **PWA PINs — one honest caveat:** today `OWNER_PIN_HASH` /
  `SALES_PIN_HASH` are Worker-level secrets, i.e. one PIN pair for the
  whole deployment, and the API serves `TENANT = 'default'`. True
  per-tenant PINs need a small, contained upgrade (half a day, no
  schema breakage):
  1. Add `owner_pin_hash`, `sales_pin_hash` columns to `tenants`.
  2. Login takes a showroom code (or a per-tenant subdomain/path),
     verifies against that tenant's hashes, and the session token
     carries `tenant_id` — replace the `TENANT` constant with the
     token claim everywhere (handlers already pass `tenant` through
     the vision/search layer).
  3. Set the new tenant's hashes with `scripts/hash_pin.mjs` output
     written straight into D1 — PINs never stored in clear.
- **WhatsApp bot:** Green-API instances are per-number already. Add
  the tenant's staff numbers to the whitelist secrets
  (`WHATSAPP_OWNER_PHONES` / `WHATSAPP_SALES_PHONES`) and point the
  tenant's Green-API instance webhook at the same
  `/api/whatsapp/webhook?secret=...` URL. If a tenant needs its OWN
  instance credentials for outbound replies, move `GREEN_API_*` from
  Worker secrets into a `tenant_config` row (same upgrade window as
  the PINs) — the bot resolves config by the sender's tenant.

### 3. Ingest the tenant's catalogs
```bash
python3 ingestion/ingest_new_supplier.py \
  --pdf supplier-catalog.pdf --brand BRAND --tenant showroom2
```
Produces a delta price sheet (new SKUs only) + an idempotent upsert
(`ON CONFLICT(tenant_id, sku_code) DO UPDATE` — catalog fields only;
staff prices/stock are never overwritten, and `(tenant_id, sku_code)`
keeps tenants' catalogs fully separate even for identical codes).
Upload the page/thumbnail images to the same R2 bucket (keys are
content paths, tenant-agnostic), apply the SQL through the gated
deploy flow, and the tenant is live: their staff open the same PWA
URL, unlock with their PINs, and see only their catalog.

## What does NOT change per tenant
Worker code, bindings, schema, R2 bucket, KV namespace, deployment
pipeline (`scripts/deploy.py`), and the vision engines — the sol
proxy / Workers AI failover is shared. New D1 rows + R2 objects only.

## Watch items as tenants grow
- D1 is a single database for all tenants: fine to thousands of SKUs;
  shard per-tenant databases only past ~50 showrooms.
- `lookup_logs` grows with every photo lookup — add a monthly
  rollup/delete job before it matters (it doesn't yet).
- Green-API's 3-chat developer limit is per instance; each tenant
  brings their own instance, so the internal-bot design scales as-is.
