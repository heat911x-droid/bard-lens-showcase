# BARD-LENS — Multi-Tenant Upgrade Playbook

BARD-LENS currently runs as a **single-showroom production architecture** (`TENANT = "default"`) whose D1 schema (`app/schema.sql`) already carries `tenant_id` across products, settings, quotes, and logs so expanding to a second showroom does not require redesigning the tables.

> Note: Actual operating costs and database sharding thresholds depend on each deployment's traffic, catalog image sizes, LLM/vision usage, and Cloudflare plan. Measure query volume and R2 storage per showroom before setting quotas or pricing.

## What Changes to Support Multiple Showrooms

### 1. Create the tenant row + settings
```sql
INSERT INTO tenants (id, showroom_name_ar, phone_whatsapp, currency, vat_rate)
VALUES ('showroom2', 'معرض تجريبي', '15550000000', 'SAR', 0.15);
```
Currency (`SAR` / `EGP` / `USD` / `AED`) and `vat_rate` (`[0, 0.40]`) are stored per tenant and validated server-side.

### 2. Move from Worker-level PINs to per-tenant auth
Today `OWNER_PIN_HASH` / `SALES_PIN_HASH` live as Worker-level secrets and `app/src/index.ts` binds every request to `TENANT = "default"`. To isolate multiple showrooms:
1. Add `owner_pin_hash` and `sales_pin_hash` columns to `tenants` (generated via `app/scripts/hash_pin.mjs`).
2. Accept a showroom code (or subdomain/path) at `POST /api/auth/login` and verify against that tenant's hashes.
3. Include `tenant_id` inside the HMAC-signed session cookie payload and replace `TENANT` with the verified token claim in every handler.
4. For outbound WhatsApp credentials per showroom, move `GREEN_API_*` out of Worker secrets into per-tenant encrypted config or separate Green-API instances resolved by webhook/tenant mapping.

### 3. Per-tenant catalog ingestion
Keep catalog ingestion external to the Worker runtime, generating idempotent SQL upserts keyed by `(tenant_id, sku_code)` so live staff prices and stock counts are never overwritten and identical SKU codes from different showrooms never collide.

## Operational Considerations at Scale

- **Rate limiting:** KV-backed counters (`rateLimited()` in `app/src/auth.ts`) are eventually consistent; add Cloudflare WAF Rate Limiting rules or a Durable Object counter for strict global enforcement as traffic grows.
- **Session revocation:** Stateless 12-hour HMAC cookies cannot be individually revoked without rotating `SESSION_SECRET` or adding a revocation store.
- **Log retention:** `lookup_logs` and `demand_logs` grow continuously; schedule periodic archival/pruning via a Cron Trigger once volume warrants it.
- **Offline price staleness:** IndexedDB snapshots serve cached prices while offline; surface snapshot timestamps in the UI if showroom prices change frequently.
- **Database sizing:** Monitor D1 row reads and storage per tenant; evaluate per-tenant databases only when measured latency, isolation requirements, or storage limits justify the operational complexity.
