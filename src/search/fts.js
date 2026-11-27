// Turns free text into a safe FTS5 query. Every term is quoted, so FTS5 syntax
// in the input (NEAR, column filters, parentheses, quotes, stars) is never
// interpreted. Terms are joined with OR and ranked by bm25.
const STOP = new Set(
  'a an and are as at be but by can did do does for from had has have how i if in into is it its me my of on or our so that the their them then there these this to was we were what when where which who why will with you your'.split(
    ' ',
  ),
);

/** @returns {string|null} an FTS5 MATCH expression, or null when no term is left */
export function ftsQuery(text, { maxTerms = 24 } = {}) {
  const terms = [];
  const seen = new Set();
  for (const m of String(text ?? '').normalize('NFKC').matchAll(/[\p{L}\p{N}]+/gu)) {
    const t = m[0].toLowerCase().slice(0, 64);
    if (STOP.has(t) || seen.has(t)) continue;
    seen.add(t);
    terms.push(t);
    if (terms.length >= maxTerms) break;
  }
  if (terms.length === 0) return null;
  return terms.map((t) => (t.length >= 3 ? `"${t}"*` : `"${t}"`)).join(' OR ');
}
