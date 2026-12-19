-- BARD-LENS D1 schema (multi-tenant ready; tenant_id defaults to 'default')
-- Apply: wrangler d1 execute bard-lens-db --file schema.sql  (then seed.sql)

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY DEFAULT 'default',
  showroom_name_ar TEXT,
  phone_whatsapp TEXT,
  currency TEXT NOT NULL DEFAULT 'SAR',
  vat_rate REAL NOT NULL DEFAULT 0.15,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS products (
  tenant_id TEXT NOT NULL DEFAULT 'default',
  sku_code TEXT NOT NULL,
  sku_key TEXT NOT NULL,               -- code stripped of -/_/space, lowercase (prefix search)
  brand TEXT, brand_book TEXT,
  catalog_page INTEGER, catalog_pages TEXT,       -- JSON array
  page_image_path TEXT, thumb_path TEXT,
  category_en TEXT, category_ar TEXT,
  equipment_type TEXT, cooling_mode TEXT, orientation TEXT,
  door_type TEXT, door_count INTEGER, glass_shape TEXT,
  body_material TEXT, colors TEXT,                -- JSON array
  raw_dimensions TEXT, raw_unit_detected TEXT,
  width_cm REAL, depth_cm REAL, height_cm REAL,
  volume_liters REAL, weight_kg REAL, shelf_count INTEGER,
  temp_range_c TEXT, compressor_brand TEXT,
  target_business_types_ar TEXT,                  -- JSON array
  features_ar TEXT, features_en TEXT,             -- JSON arrays
  visual_cues TEXT, visual_family_id TEXT,
  search_normalized TEXT NOT NULL,
  extraction_confidence TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  dimension_note_ar TEXT, derived_entry INTEGER NOT NULL DEFAULT 0,
  cost_price REAL, wholesale_price REAL, retail_price REAL,
  min_price REAL,                        -- owner-only negotiation floor (V2)
  variants_json TEXT,                    -- structured variants [{label_ar, erp_code, base_price, retail_price}] (V2.5)
  family_prefix TEXT, visual_twin_group TEXT, ref_image_key TEXT,
  body_finish TEXT, canopy_style TEXT, vent_position TEXT,
  handle_style TEXT, visual_signature TEXT,   -- Visual DNA (V2.7)
  stock_status TEXT, warranty_months INTEGER, notes_ar TEXT,
  stock_qty INTEGER,             -- v3.6.9 (Sprint #2): units on hand (NULL = unknown)
  stock_updated_at TEXT,         -- v3.6.9: ISO timestamp of the last stock write
  updated_at TEXT,
  PRIMARY KEY (tenant_id, sku_code)
);
CREATE INDEX IF NOT EXISTS idx_products_family ON products(visual_family_id);
CREATE INDEX IF NOT EXISTS idx_products_sku_key ON products(sku_key);
CREATE INDEX IF NOT EXISTS idx_products_type ON products(equipment_type);
CREATE INDEX IF NOT EXISTS idx_products_review ON products(needs_review);

-- FTS5 external-content index over the pre-normalized search text.
-- Queries MUST be normalized with the same rules (see src/arabic.ts).
-- bm25(products_fts) is NEGATIVE: lower = more relevant -> ORDER BY bm25 ASC.
CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
  search_normalized, sku_code,
  content='products', content_rowid='rowid',
  tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS products_fts_ai AFTER INSERT ON products BEGIN
  INSERT INTO products_fts(rowid, search_normalized, sku_code)
  VALUES (new.rowid, new.search_normalized, new.sku_code);
END;
CREATE TRIGGER IF NOT EXISTS products_fts_ad AFTER DELETE ON products BEGIN
  INSERT INTO products_fts(products_fts, rowid, search_normalized, sku_code)
  VALUES ('delete', old.rowid, old.search_normalized, old.sku_code);
END;
CREATE TRIGGER IF NOT EXISTS products_fts_au AFTER UPDATE ON products BEGIN
  INSERT INTO products_fts(products_fts, rowid, search_normalized, sku_code)
  VALUES ('delete', old.rowid, old.search_normalized, old.sku_code);
  INSERT INTO products_fts(rowid, search_normalized, sku_code)
  VALUES (new.rowid, new.search_normalized, new.sku_code);
END;

CREATE TABLE IF NOT EXISTS lookup_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  role TEXT, engine TEXT,               -- sol_proxy | workers_ai | demo | test_hook
  latency_ms INTEGER,
  nameplate_code TEXT,
  matched_family_id TEXT,
  top_family_ids TEXT,                   -- JSON array
  vision_confidence REAL,
  user_confirmed INTEGER                 -- set later from the client when known
);
CREATE INDEX IF NOT EXISTS idx_lookup_time ON lookup_logs(created_at);

-- V2: Saudi VAT quotations. quote_no is collision-safe: a per-tenant
-- per-year atomic counter (quote_counters) + UNIQUE(tenant_id,
-- quote_no) as the hard backstop — never COUNT(*)+1.
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  quote_no TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by_role TEXT,
  customer_name TEXT,
  items_json TEXT NOT NULL,              -- [{sku, qty, retail_price}]
  subtotal REAL NOT NULL,
  vat_rate REAL NOT NULL DEFAULT 0.15,
  vat_amount REAL NOT NULL,
  total REAL NOT NULL,
  valid_days INTEGER NOT NULL DEFAULT 7,
  notes_ar TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  UNIQUE (tenant_id, quote_no)
);
CREATE TABLE IF NOT EXISTS quote_counters (
  tenant_id TEXT NOT NULL,
  year INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, year)
);

-- V2: Owner Demand Radar — one row per staff query (text/voice/photo)
-- with the SKUs it matched and the unpriced SKUs it surfaced.
CREATE TABLE IF NOT EXISTS demand_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  channel TEXT,                          -- text | voice | photo
  role TEXT, engine TEXT,
  matched_skus TEXT,                     -- JSON array of sku_code
  unpriced_skus TEXT,                    -- JSON array of sku_code (retail_price IS NULL)
  zero_hit INTEGER NOT NULL DEFAULT 0,   -- 1 when a genuine query matched nothing (V2.5)
  query_text TEXT                        -- raw staff query for zero-hit mining (V2.5)
);
CREATE INDEX IF NOT EXISTS idx_demand_time ON demand_logs(tenant_id, created_at);

-- Strongly-consistent webhook deduplication (V2.5): KV's eventual
-- consistency let concurrent Green-API retries double-reply; an
-- INSERT OR IGNORE here is atomic — changes=0 means duplicate.
CREATE TABLE IF NOT EXISTS processed_webhooks (
  id_message TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- V2.7: catalog reference photos for Stage-2 side-by-side matching.
-- Thumbnails live as pre-encoded data URIs (~22-36KB each) so Stage 2
-- fetches up to 4 in ONE query with zero runtime encoding work.
CREATE TABLE IF NOT EXISTS catalog_ref_images (
  image_key TEXT PRIMARY KEY,
  family_prefix TEXT,
  visual_twin_group TEXT,
  primary_sku TEXT,
  data_uri TEXT NOT NULL,
  source_pdf TEXT,
  source_page INTEGER
);
