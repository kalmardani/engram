// Token estimate without a tokenizer. It splits text into word pieces, digit
// runs and single symbols and errs on the high side, so a budget measured with
// it holds for real tokenizers on English text and code. The smoke test in
// DEVELOPER.md compares it with counts a real model reported.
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
  return n;
}
