// Token estimate without a tokenizer. It splits text into word pieces, digit
// runs and single symbols, then adds a margin. The margin comes from the smoke
// test in DEVELOPER.md: without it the count was 15 to 17 percent below what a
// real model reported, with it the estimate is a few percent above, so a budget
// measured with it holds.
export const MARGIN = 1.2;
const PIECE = /[A-Za-z]+|[0-9]+|\s+|[^\sA-Za-z0-9]/g;

export function estimateTokens(text) {
  const s = String(text ?? '');
  let n = 0;
  PIECE.lastIndex = 0;
  let m;
  while ((m = PIECE.exec(s)) !== null) {
    const t = m[0];
    const c = t.charCodeAt(0);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      // A single space usually merges into the next word; runs and newlines cost.
      if (t.length > 1) n += Math.ceil(t.length / 4);
    } else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
      n += Math.max(1, Math.ceil(t.length / 4));
    } else if (c >= 48 && c <= 57) {
      n += Math.ceil(t.length / 3);
    } else {
      n += 1;
    }
  }
  return Math.ceil(n * MARGIN);
}
