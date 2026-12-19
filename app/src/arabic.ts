// Canonical Arabic normalization (V2.5) — ONE pipeline for stored
// search_normalized (refreshed by ingestion/refresh_search.py with
// the identical fold set) and for every incoming query:
// أ/إ/آ/ٱ -> ا, ة -> ه, ى -> ي, ؤ -> و, ئ -> ي, strip tashkeel AND
// tatweel, Arabic-Indic/Persian digits -> 0-9.

const TASHKEEL = /[ً-ٰٟـ]/g;

export function normalizeArabic(s: string): string {
  if (!s) return "";
  let t = s.normalize("NFKC");
  t = t.replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي");
  t = t.replace(/ؤ/g, "و").replace(/ئ/g, "ي");
  t = t.replace(TASHKEEL, "");
  t = t.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  t = t.replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));
  t = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return t.replace(/\s+/g, " ");
}

/** Digits ONLY: Arabic-Indic (٠-٩) and Persian (۰-۹) -> ASCII 0-9.
 * Unlike normalizeArabic this touches nothing else, so it is safe
 * inside parsers (price commands, digit replies, sheet cells). */
export function normalizeDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));
}

/** Code stripped of separators, lowercase — e.g. "FC-BD126AH" -> "fcbd126ah". */
export function codeKey(code: string): string {
  return (code || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Build an FTS5 MATCH string from a raw user query.
 * Each token becomes a prefix term; Arabic tokens also get their
 * ال-prefixed / ال-stripped variant in an OR group. Groups are joined with
 * explicit AND (implicit AND before a parenthesized group is a syntax
 * error in FTS5 — verified). Caller may retry with OR when AND finds 0.
 */
export function buildFtsQuery(rawQuery: string, joiner: "AND" | "OR" = "AND"): string | null {
  const norm = normalizeArabic(rawQuery);
  if (!norm) return null;
  const tokens = [...new Set(norm.split(" ").filter((t) => t.length > 0))].slice(0, 8);
  if (!tokens.length) return null;
  const groups = tokens.map((t) => {
    const esc = t.replace(/"/g, "");
    if (/^[a-z0-9]+$/.test(esc)) return `"${esc}"*`;
    // Variants: with/without the definite article, and ة<->ات plurals
    // (query "ثلاجه" must match catalog text "ثلاجات").
    const vars = new Set<string>([esc]);
    if (esc.startsWith("ال") && esc.length > 3) vars.add(esc.slice(2));
    else vars.add(`ال${esc}`);
    for (const v of [...vars]) {
      if (v.endsWith("ه")) vars.add(`${v.slice(0, -1)}ات`);
      if (v.endsWith("ات") && v.length > 3) vars.add(`${v.slice(0, -2)}ه`);
    }
    return `(${[...vars].map((v) => `"${v}"*`).join(" OR ")})`;
  });
  return groups.join(` ${joiner} `);
}

/** OCR-confusion-aware weighted Levenshtein over code keys.
 * Substitution costs 0.5 when the pair is a known OCR confusion
 * (P↔B, 0↔O, 1↔I↔L, 5↔S, 8↔B, D↔O, 3↔8), else 1; indel costs 1.
 * fuzzyBestKey returns the UNIQUE best catalog key within distance
 * 1 — the deterministic resolver behind quote/search/vision code
 * correction (MCB8703 -> mcf8703). */
const CONFUSIONS: Record<string, string> = {
  p: "b", b: "p8", o: "0d", "0": "o", "1": "il", i: "1", l: "1",
  "5": "s", s: "5", "8": "b3", d: "o", "3": "8",
};
function subCost(a: string, b: string): number {
  if (a === b) return 0;
  return (CONFUSIONS[a] || "").includes(b) ? 0.5 : 1;
}
export function weightedLev(a: string, b: string): number {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1, cur[j - 1] + 1,
        prev[j - 1] + subCost(a[i - 1], b[j - 1]));
    }
    prev = cur;
  }
  return prev[n];
}
export function fuzzyBestKey(
  inputKey: string, catalogKeys: string[],
): string | null {
  if (inputKey.length < 4) return null;
  let best: string | null = null, bestD = Infinity, secondD = Infinity;
  for (const k of catalogKeys) {
    if (Math.abs(k.length - inputKey.length) > 1) continue;
    const d = weightedLev(inputKey, k);
    if (d < bestD) { secondD = bestD; bestD = d; best = k; }
    else if (d < secondD) { secondD = d; }
  }
  return best !== null && bestD <= 1 && bestD < secondD ? best : null;
}

/** First integer in the query that could be a width in cm (40..400). */
export function widthHintFromQuery(rawQuery: string): number | null {
  const norm = normalizeArabic(rawQuery);
  for (const tok of norm.split(" ")) {
    if (/^\d+$/.test(tok)) {
      const n = parseInt(tok, 10);
      if (n >= 40 && n <= 400) return n;
    }
  }
  return null;
}
