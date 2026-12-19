-- BARD-LENS v3.6.9 (Sprint #2) — stock columns.
-- Already applied to production D1 on 2026-12-07 (Version 70,
-- deploy verified by PRAGMA read-back). Additive only: two columns,
-- no DROP / TRUNCATE / DELETE / DROP COLUMN.
ALTER TABLE products ADD COLUMN stock_qty INTEGER;
ALTER TABLE products ADD COLUMN stock_updated_at TEXT;
