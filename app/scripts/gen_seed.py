"""Generate app/seed.sql from the verified ../data/catalog_master.json.

Search enrichment (index-only, never shown to users): appends the integer
width, AC capacity digits, and Arabic door-count words to search_normalized
so messy real-world queries ("حلويات 150", "مكيف 24", "بابين") hit FTS5.
"""
import json
import os
import re
import sqlite3

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "..", "data", "catalog_master.json")
OUT = os.path.join(HERE, "..", "seed.sql")

DOOR_WORDS = {1: "باب واحد", 2: "بابين", 3: "ثلاث ابواب", 4: "اربع ابواب",
              5: "خمس ابواب", 6: "ست ابواب"}


def q(v):
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("'", "''") + "'"


def main():
    with open(SRC, encoding="utf-8") as f:
        master = json.load(f)
    lines = ["-- BARD-LENS seed: generated from data/catalog_master.json "
             "(178 SKUs / 82 families, Checkpoint 1 rulings applied)",
             "INSERT OR IGNORE INTO tenants (id, showroom_name_ar, "
             "phone_whatsapp, currency, vat_rate, updated_at) VALUES "
             "('default', NULL, NULL, 'SAR', 0.15, NULL);"]
    cols = ["tenant_id", "sku_code", "sku_key", "brand", "brand_book",
            "catalog_page", "catalog_pages", "page_image_path", "thumb_path",
            "category_en", "category_ar", "equipment_type", "cooling_mode",
            "orientation", "door_type", "door_count", "glass_shape",
            "body_material", "colors", "raw_dimensions", "raw_unit_detected",
            "width_cm", "depth_cm", "height_cm", "volume_liters", "weight_kg",
            "shelf_count", "temp_range_c", "compressor_brand",
            "target_business_types_ar", "features_ar", "features_en",
            "visual_cues", "visual_family_id", "search_normalized",
            "extraction_confidence", "needs_review", "dimension_note_ar",
            "derived_entry", "cost_price", "wholesale_price", "retail_price",
            "variants_json",
            "family_prefix", "visual_twin_group", "ref_image_key",
            "body_finish", "canopy_style", "vent_position",
            "handle_style", "visual_signature",
            "stock_status", "warranty_months", "notes_ar", "updated_at"]
    for s in master["skus"]:
        search = s["search_normalized"]
        extra = []
        if s.get("width_cm"):
            extra.append(str(int(round(s["width_cm"]))))
        m = re.search(r"-(\d+)K$", s["sku_code"])
        if m:
            extra += [m.group(1), m.group(1) + "k", "مكيف", "تكييف", "سبليت"]
        if s.get("door_count") in DOOR_WORDS:
            extra.append(DOOR_WORDS[s["door_count"]])
        if s.get("brand_book") == "furat":
            extra += ["brand_b"]
        if extra:
            search = search + " " + " ".join(extra)
        vals = {
            "tenant_id": "default",
            "sku_code": s["sku_code"],
            "sku_key": re.sub(r"[^a-z0-9]", "", s["sku_code"].lower()),
            "brand": s.get("brand"), "brand_book": s.get("brand_book"),
            "catalog_page": s.get("catalog_page"),
            "catalog_pages": json.dumps(s.get("catalog_pages") or [],
                                        ensure_ascii=False),
            "page_image_path": s.get("page_image_path"),
            "thumb_path": s.get("thumb_path"),
            "category_en": s.get("category_en"),
            "category_ar": s.get("category_ar"),
            "equipment_type": s.get("equipment_type"),
            "cooling_mode": s.get("cooling_mode"),
            "orientation": s.get("orientation"),
            "door_type": s.get("door_type"),
            "door_count": s.get("door_count"),
            "glass_shape": s.get("glass_shape"),
            "body_material": s.get("body_material"),
            "colors": json.dumps(s.get("colors") or [], ensure_ascii=False),
            "raw_dimensions": s.get("raw_dimensions"),
            "raw_unit_detected": s.get("raw_unit_detected"),
            "width_cm": s.get("width_cm"), "depth_cm": s.get("depth_cm"),
            "height_cm": s.get("height_cm"),
            "volume_liters": s.get("volume_liters"),
            "weight_kg": s.get("weight_kg"),
            "shelf_count": s.get("shelf_count"),
            "temp_range_c": s.get("temp_range_c"),
            "compressor_brand": s.get("compressor_brand"),
            "target_business_types_ar": json.dumps(
                s.get("target_business_types_ar") or [], ensure_ascii=False),
            "features_ar": json.dumps(s.get("features_ar") or [],
                                      ensure_ascii=False),
            "features_en": json.dumps(s.get("features_en") or [],
                                      ensure_ascii=False),
            "visual_cues": s.get("visual_cues"),
            "visual_family_id": s.get("visual_family_id"),
            "search_normalized": search,
            "extraction_confidence": s.get("extraction_confidence"),
            "needs_review": 1 if s.get("needs_review") else 0,
            "dimension_note_ar": s.get("dimension_note_ar"),
            "derived_entry": 1 if s.get("derived_entry") else 0,
            "cost_price": None, "wholesale_price": None, "retail_price": None,
            "variants_json": s.get("variants_json"),
            "family_prefix": s.get("family_prefix"),
            "visual_twin_group": s.get("visual_twin_group"),
            "ref_image_key": s.get("ref_image_key"),
            "body_finish": s.get("body_finish"),
            "canopy_style": s.get("canopy_style"),
            "vent_position": s.get("vent_position"),
            "handle_style": s.get("handle_style"),
            "visual_signature": s.get("visual_signature"),
            "stock_status": None, "warranty_months": None, "notes_ar": None,
            "updated_at": None,
        }
        lines.append("INSERT INTO products (" + ", ".join(cols) + ") VALUES ("
                     + ", ".join(q(vals[c]) for c in cols) + ");")
    sql = "\n".join(lines) + "\n"
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(sql)
    # proof-execute against a scratch SQLite db with the real schema
    db = sqlite3.connect(":memory:")
    with open(os.path.join(HERE, "..", "schema.sql"), encoding="utf-8") as f:
        db.executescript(f.read())
    db.executescript(sql)
    n, fams, rev = db.execute(
        "SELECT COUNT(*), COUNT(DISTINCT visual_family_id), "
        "SUM(needs_review) FROM products").fetchone()
    hits = db.execute(
        "SELECT p.sku_code FROM products_fts f JOIN products p "
        "ON p.rowid = f.rowid WHERE products_fts MATCH ? "
        "ORDER BY bm25(products_fts) ASC LIMIT 3",
        ('"مكيف"* AND ("24"* OR "ال24"*)',)).fetchall()
    print(f"seed.sql written: {n} products, {fams} families, {rev} flagged; "
          f"sample FTS 'مكيف 24' -> {hits}")


if __name__ == "__main__":
    main()
