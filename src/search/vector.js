// Vectors as float32 BLOBs, L2 normalised at write time, so cosine similarity
// is a plain dot product.
export function normalize(values) {
  const v = Float32Array.from(values);
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const len = Math.sqrt(sum);
  if (!Number.isFinite(len) || len === 0) throw new Error('vector has zero length');
  for (let i = 0; i < v.length; i++) v[i] /= len;
  return v;
}

export function toBlob(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function fromBlob(blob) {
  const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  // Copy so the Float32Array is aligned whatever the source offset is.
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export function dot(a, b) {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** Top k by cosine. rows: [{id, vec: Float32Array}] */
export function topK(query, rows, k) {
  const scored = [];
  for (const r of rows) if (r.vec.length === query.length) scored.push({ id: r.id, score: dot(query, r.vec) });
  scored.sort((a, b) => b.score - a.score || a.id - b.id);
  return scored.slice(0, k);
}
