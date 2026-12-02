// Multi-word unsigned 32-bit bitset helpers for representing presence across
// all 89 IBRA7 bioregions without 32-bit integer overflow (3 x 32-bit words).

export const DEFAULT_BITSET_WORDS = 3;

export function wordCountForLength(length) {
  return Math.max(1, Math.ceil((Number(length) || 0) / 32));
}

export function createBitset(wordCount = DEFAULT_BITSET_WORDS) {
  return new Array(wordCount).fill(0);
}

export function normalizeBitset(value, wordCount = DEFAULT_BITSET_WORDS) {
  if (!value) return null;
  if (Array.isArray(value)) {
    let any = false;
    const out = new Array(Math.max(wordCount, value.length)).fill(0);
    for (let i = 0; i < value.length; i += 1) {
      const w = (value[i] >>> 0);
      out[i] = w;
      if (w !== 0) any = true;
    }
    return any ? out : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value !== 0) {
    const out = new Array(wordCount).fill(0);
    out[0] = value >>> 0;
    return out;
  }
  return null;
}

export function isBitsetEmpty(bs) {
  if (!bs) return true;
  if (typeof bs === 'number') return bs === 0;
  if (!Array.isArray(bs)) return true;
  for (let i = 0; i < bs.length; i += 1) {
    if ((bs[i] >>> 0) !== 0) return false;
  }
  return true;
}

export function setBit(bs, index) {
  if (!Array.isArray(bs) || index < 0) return bs;
  const wordIdx = index >>> 5;
  while (bs.length <= wordIdx) bs.push(0);
  bs[wordIdx] = (bs[wordIdx] | (1 << (index & 31))) >>> 0;
  return bs;
}

export function hasBit(bs, index) {
  if (!bs || index < 0) return false;
  if (typeof bs === 'number') {
    return index < 32 && ((bs >>> 0) & (1 << index)) !== 0;
  }
  const wordIdx = index >>> 5;
  if (wordIdx >= bs.length) return false;
  return (((bs[wordIdx] >>> 0) & (1 << (index & 31))) !== 0);
}

export function orBitset(target, source) {
  if (!source) return false;
  if (typeof source === 'number') {
    const prev = target[0] >>> 0;
    const next = (prev | (source >>> 0)) >>> 0;
    if (next !== prev) {
      target[0] = next;
      return true;
    }
    return false;
  }
  let changed = false;
  const len = source.length;
  while (target.length < len) target.push(0);
  for (let i = 0; i < len; i += 1) {
    const prev = target[i] >>> 0;
    const next = (prev | (source[i] >>> 0)) >>> 0;
    if (next !== prev) {
      target[i] = next;
      changed = true;
    }
  }
  return changed;
}

export function bitsetIntersects(a, b) {
  if (!a || !b) return false;
  if (typeof a === 'number' && typeof b === 'number') {
    return ((a >>> 0) & (b >>> 0)) !== 0;
  }
  const arrA = typeof a === 'number' ? [a >>> 0] : a;
  const arrB = typeof b === 'number' ? [b >>> 0] : b;
  const len = Math.min(arrA.length, arrB.length);
  for (let i = 0; i < len; i += 1) {
    if (((arrA[i] >>> 0) & (arrB[i] >>> 0)) !== 0) return true;
  }
  return false;
}

export function bitsetFromCodes(codes, codeToIndex, wordCount = DEFAULT_BITSET_WORDS) {
  if (!codes || !codeToIndex) return null;
  const isArray = Array.isArray(codeToIndex);
  const bs = createBitset(wordCount);
  let any = false;
  for (const raw of codes) {
    const code = String(raw || '').trim();
    const idx = !code
      ? -1
      : isArray
        ? codeToIndex.indexOf(code)
        : codeToIndex.get(code);
    if (idx !== undefined && idx >= 0) {
      setBit(bs, idx);
      any = true;
    }
  }
  return any ? bs : null;
}
