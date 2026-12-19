-- Synthetic sample catalog matching app/schema.sql exactly (no real client SKUs, names, or prices).
-- Apply after schema.sql:
--   npx wrangler d1 execute bard-lens-db --local --file=./schema.sql
--   npx wrangler d1 execute bard-lens-db --local --file=./seed.example.sql

INSERT OR IGNORE INTO tenants (
  id, showroom_name_ar, phone_whatsapp, currency, vat_rate, updated_at
) VALUES (
  'default', 'معرض التبريد التجاري (نسخة تجريبية)', '15550000000', 'SAR', 0.15, '2026-12-19T00:00:00.000Z'
);

INSERT OR REPLACE INTO products (
  tenant_id, sku_code, sku_key, brand, category_en, category_ar,
  equipment_type, cooling_mode, orientation, door_type, door_count, glass_shape,
  body_material, colors, raw_dimensions, raw_unit_detected,
  width_cm, depth_cm, height_cm, volume_liters, temp_range_c, compressor_brand,
  target_business_types_ar, features_ar, features_en, visual_family_id,
  search_normalized, needs_review,
  cost_price, wholesale_price, retail_price, min_price,
  stock_status, warranty_months, notes_ar, stock_qty, updated_at
) VALUES
(
  'default', 'DR-120', 'dr120', 'DEMO_A', 'Pastry Display Cooler', 'ثلاجة عرض حلويات 120 سم',
  'display_cooler', 'cooler', 'horizontal', 'sliding', 2, 'curved',
  'stainless', '["أسود","فضي"]', '120x70x125 cm', 'cm',
  120, 70, 125, 420, '+2 / +8', 'DEMO-COMP',
  '["مخبز وحلويات","كافيه وعصائر"]', '["زجاج منحني مقاوم للتكثيف","إضاءة LED داخلية"]', '["Curved anti-fog glass","LED lighting"]', 'FAM-DR',
  'dr 120 dr120 demo a ثلاجه عرض حلويات 120 سم مخبز كافيه زجاج منحني تبريد', 0,
  3200, 3800, 4600, 4200,
  'متوفر', 24, 'صنف تجريبي للعرض المحلي فقط', 6, '2026-12-19T00:00:00.000Z'
),
(
  'default', 'DR-150', 'dr150', 'DEMO_A', 'Pastry Display Cooler', 'ثلاجة عرض حلويات 150 سم',
  'display_cooler', 'cooler', 'horizontal', 'sliding', 2, 'curved',
  'stainless', '["أسود"]', '150x70x125 cm', 'cm',
  150, 70, 125, 560, '+2 / +8', 'DEMO-COMP',
  '["مخبز وحلويات","كافيه وعصائر"]', '["أرفف زجاجية مزدوجة","تبريد مروحي متجانس"]', '["Double glass shelves","Forced-air cooling"]', 'FAM-DR',
  'dr 150 dr150 demo a ثلاجه عرض حلويات 150 سم مخبز كافيه زجاج منحني تبريد', 0,
  3900, 4550, 5400, 4950,
  'متوفر', 24, 'صنف تجريبي للعرض المحلي فقط', 4, '2026-12-19T00:00:00.000Z'
),
(
  'default', 'FR-400', 'fr400', 'DEMO_B', 'Chest Freezer', 'فريزر أفقي 400 لتر',
  'chest_freezer', 'freezer', 'horizontal', 'sliding', 2, 'flat',
  'steel', '["أبيض"]', '135x68x86 cm', 'cm',
  135, 68, 86, 400, '-18 / -22', 'DEMO-COMP',
  '["سوبر ماركت","ملحمة ولحوم"]', '["باب سحاب زجاجي","سلال تخزين داخلية"]', '["Sliding glass lid","Storage baskets"]', 'FAM-FR',
  'fr 400 fr400 demo b فريزر افقي 400 لتر تجميد سوبر ماركت ملحمه لحوم', 0,
  1650, 1950, 2400, 2150,
  'متوفر', 12, 'صنف تجريبي للعرض المحلي فقط', 9, '2026-12-19T00:00:00.000Z'
),
(
  'default', 'UR-600', 'ur600', 'DEMO_B', 'Upright Stainless Chiller', 'ثلاجة ستانلس عمودية 600 لتر',
  'upright_cooler', 'cooler', 'vertical', 'hinged', 1, 'flat',
  'stainless', '["فضي"]', '70x80x200 cm', 'cm',
  70, 80, 200, 600, '+1 / +6', 'DEMO-COMP',
  '["ملحمة ولحوم","مخبز وحلويات"]', '["هيكل ستانلس بالكامل","قفل أمان"]', '["Full stainless body","Door lock"]', 'FAM-UR',
  'ur 600 ur600 demo b ثلاجه ستانلس عموديه 600 لتر تبريد ملحمه مطبخ تجاري', 0,
  2950, 3450, 4200, 3850,
  'قريبا', 24, 'صنف تجريبي للعرض المحلي فقط', 0, '2026-12-19T00:00:00.000Z'
),
(
  'default', 'IS-200', 'is200', 'DEMO_C', 'Island Display Freezer', 'ثلاجة جزيرة مجمدة 200 سم',
  'island_freezer', 'freezer', 'horizontal', 'sliding', 2, 'flat',
  'coated_steel', '["رمادي","أسود"]', '200x85x90 cm', 'cm',
  200, 85, 90, 820, '-18 / -24', 'DEMO-COMP',
  '["سوبر ماركت","ملحمة ولحوم"]', '["زجاج منخفض الانبعاثية","إذابة ثلج تلقائية"]', '["Low-E glass","Auto defrost"]', 'FAM-IS',
  'is 200 is200 demo c ثلاجه جزيره مجمده 200 سم فريزر تجميد سوبر ماركت', 1,
  5400, 6200, 7500, 6900,
  'متوفر', 24, 'صنف تجريبي بانتظار مراجعة الأبعاد', 2, '2026-12-19T00:00:00.000Z'
),
(
  'default', 'MC-180', 'mc180', 'DEMO_C', 'Open Multideck Chiller', 'ثلاجة عرض مفتوحة 180 سم',
  'multideck_cooler', 'cooler', 'vertical', 'open', 0, 'none',
  'coated_steel', '["أسود"]', '180x78x202 cm', 'cm',
  180, 78, 202, 1150, '+2 / +6', 'DEMO-COMP',
  '["سوبر ماركت","كافيه وعصائر"]', '["ستارة ليلية موفرة للطاقة","أرفف قابلة للتعديل"]', '["Energy-saving night curtain","Adjustable shelves"]', 'FAM-MC',
  'mc 180 mc180 demo c ثلاجه عرض مفتوحه 180 سم سوبر ماركت كافيه عصائر تبريد', 0,
  6800, 7900, 9600, 8800,
  'غير متوفر', 24, 'صنف تجريبي للعرض المحلي فقط', 0, '2026-12-19T00:00:00.000Z'
);
