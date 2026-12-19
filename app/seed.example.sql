-- Synthetic sample catalog for local development only (no real client SKUs or prices)
INSERT OR IGNORE INTO tenants (id, name, phone, currency, vat_rate)
VALUES ('demo', 'Demo Refrigeration Showroom', '15550000000', 'USD', 0.15);

INSERT OR REPLACE INTO products (tenant_id, sku, brand, category, name_ar, name_en, mode, width_cm, volume_l, cost, wholesale, retail, notes)
VALUES
  ('demo', 'DR-120', 'DEMO_A', 'display', 'ثلاجة عرض حلويات 120 سم', 'Pastry Display Cooler 120cm', 'chiller', 120, 420, 900, 1050, 1290, 'Curved glass'),
  ('demo', 'DR-150', 'DEMO_A', 'display', 'ثلاجة عرض حلويات 150 سم', 'Pastry Display Cooler 150cm', 'chiller', 150, 560, 1100, 1280, 1550, 'LED interior'),
  ('demo', 'FR-400', 'DEMO_B', 'freezer', 'فريزر أفقي 400 لتر', 'Chest Freezer 400L', 'freezer', 135, 400, 420, 500, 620, 'Dual sliding lid'),
  ('demo', 'UR-600', 'DEMO_B', 'upright', 'ثلاجة ستانلس عمودية 600 لتر', 'Upright Stainless Chiller 600L', 'chiller', 70, 600, 780, 920, 1120, 'Commercial kitchen'),
  ('demo', 'IS-200', 'DEMO_C', 'island', 'ثلاجة جزيرة مجمدة 200 سم', 'Island Display Freezer 200cm', 'freezer', 200, 820, 1450, 1680, 1990, 'Low-E glass');
