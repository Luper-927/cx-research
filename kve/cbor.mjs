// cx.validity/0.1 canonical encoding: a strict subset of deterministic CBOR (RFC 8949, section 4.2.1).
// Supported values: null, booleans, safe integers, text strings, byte strings (Uint8Array), arrays,
// and maps with text-string keys. Everything else is rejected. One value has exactly one encoding.

export class CborError extends Error {
  constructor(code, msg) {
    super(code + ': ' + msg);
    this.code = code;
  }
}

export const LIMITS = Object.freeze({ maxBytes: 65536, maxDepth: 16, maxItems: 4096 });

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const TWO32 = 4294967296;
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// ---------- encoding ----------

function wellFormed(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

function head(major, n, out) {
  const m = major << 5;
  if (n < 24) out.push(m | n);
  else if (n <= 0xff) out.push(m | 24, n);
  else if (n <= 0xffff) out.push(m | 25, n >> 8, n & 0xff);
  else if (n <= 0xffffffff) out.push(m | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  else {
    const hi = Math.floor(n / TWO32), lo = n >>> 0;
    out.push(m | 27, (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff,
      (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
  }
}

function text(s, out) {
  if (!wellFormed(s)) throw new CborError('E_STRING', 'string contains a lone surrogate');
  const b = utf8Enc.encode(s);
  head(3, b.length, out);
  for (const x of b) out.push(x);
}

function cmp(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

function enc(v, out, depth, limits) {
  if (v === null) { out.push(0xf6); return; }
  if (v === true) { out.push(0xf5); return; }
  if (v === false) { out.push(0xf4); return; }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new CborError('E_TYPE', 'only safe integers are allowed: ' + String(v));
    if (v >= 0) head(0, v, out); else head(1, -1 - v, out);
    return;
  }
  if (typeof v === 'string') { text(v, out); return; }
  if (v instanceof Uint8Array) {
    head(2, v.length, out);
    for (const x of v) out.push(x);
    return;
  }
  if (Array.isArray(v)) {
    if (depth >= limits.maxDepth) throw new CborError('E_DEPTH', 'nesting too deep');
    if (v.length > limits.maxItems) throw new CborError('E_TOO_LARGE', 'too many items');
    head(4, v.length, out);
    for (let i = 0; i < v.length; i++) {
      if (!(i in v)) throw new CborError('E_TYPE', 'sparse array');
      enc(v[i], out, depth + 1, limits);
    }
    return;
  }
  if (v && typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new CborError('E_TYPE', 'only plain objects are allowed');
    if (Object.getOwnPropertySymbols(v).length) throw new CborError('E_TYPE', 'symbol keys are not allowed');
    if (depth >= limits.maxDepth) throw new CborError('E_DEPTH', 'nesting too deep');
    const keys = Object.keys(v);
    if (keys.length > limits.maxItems) throw new CborError('E_TOO_LARGE', 'too many items');
    const entries = keys.map((k) => { const kb = []; text(k, kb); return { kb: Uint8Array.from(kb), k }; });
    entries.sort((a, b) => cmp(a.kb, b.kb));
    head(5, entries.length, out);
    for (const e of entries) {
      for (const x of e.kb) out.push(x);
      enc(v[e.k], out, depth + 1, limits);
    }
    return;
  }
  throw new CborError('E_TYPE', 'unsupported value of type ' + typeof v);
}

export function encode(value, limits = LIMITS) {
  const out = [];
  enc(value, out, 0, limits);
  if (out.length > limits.maxBytes) throw new CborError('E_TOO_LARGE', 'encoding exceeds ' + limits.maxBytes + ' bytes');
  return Uint8Array.from(out);
}

// ---------- decoding ----------

const nc = () => new CborError('E_NONCANONICAL_INT', 'integer or length is not in its shortest form');
const need = (r, n) => { if (r.b.length - r.i < n) throw new CborError('E_TRUNCATED', 'unexpected end of input'); };

function readUint(r, ai, isLength) {
  if (ai < 24) return ai;
  if (ai === 24) { need(r, 1); const v = r.b[r.i++]; if (v < 24) throw nc(); return v; }
  if (ai === 25) { need(r, 2); const v = (r.b[r.i] << 8) | r.b[r.i + 1]; r.i += 2; if (v <= 0xff) throw nc(); return v; }
  if (ai === 26) {
    need(r, 4);
    const v = r.b[r.i] * 16777216 + ((r.b[r.i + 1] << 16) | (r.b[r.i + 2] << 8) | r.b[r.i + 3]);
    r.i += 4; if (v <= 0xffff) throw nc(); return v;
  }
  if (ai === 27) {
    need(r, 8);
    const b = r.b, i = r.i;
    const hi = b[i] * 16777216 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
    const lo = b[i + 4] * 16777216 + ((b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]);
    r.i += 8;
    if (hi > 0x1fffff) throw new CborError(isLength ? 'E_TOO_LARGE' : 'E_INT_RANGE', 'value exceeds 2^53-1');
    const v = hi * TWO32 + lo;
    if (v <= 0xffffffff) throw nc();
    return v;
  }
  if (ai === 31) throw new CborError('E_INDEFINITE', 'indefinite-length items are not allowed');
  throw new CborError('E_MALFORMED', 'reserved additional information ' + ai);
}

function dec(r, depth, limits) {
  need(r, 1);
  const ib = r.b[r.i++], major = ib >> 5, ai = ib & 31;
  switch (major) {
    case 0: return readUint(r, ai, false);
    case 1: {
      const n = readUint(r, ai, false);
      if (n >= MAX_SAFE) throw new CborError('E_INT_RANGE', 'negative integer below -(2^53-1)');
      return -1 - n;
    }
    case 2: {
      const len = readUint(r, ai, true);
      need(r, len);
      const out = r.b.slice(r.i, r.i + len); r.i += len; return out;
    }
    case 3: {
      const len = readUint(r, ai, true);
      need(r, len);
      let s;
      try { s = utf8Dec.decode(r.b.subarray(r.i, r.i + len)); } catch (_) { throw new CborError('E_UTF8', 'text string is not valid UTF-8'); }
      r.i += len; return s;
    }
    case 4: {
      if (depth >= limits.maxDepth) throw new CborError('E_DEPTH', 'nesting too deep');
      const n = readUint(r, ai, true);
      if (n > limits.maxItems) throw new CborError('E_TOO_LARGE', 'too many items');
      if (n > r.b.length - r.i) throw new CborError('E_TRUNCATED', 'unexpected end of input');
      const a = [];
      for (let k = 0; k < n; k++) a.push(dec(r, depth + 1, limits));
      return a;
    }
    case 5: {
      if (depth >= limits.maxDepth) throw new CborError('E_DEPTH', 'nesting too deep');
      const n = readUint(r, ai, true);
      if (n > limits.maxItems) throw new CborError('E_TOO_LARGE', 'too many items');
      if (n > r.b.length - r.i) throw new CborError('E_TRUNCATED', 'unexpected end of input');
      const o = Object.create(null);
      let prev = null;
      for (let k = 0; k < n; k++) {
        need(r, 1);
        if ((r.b[r.i] >> 5) !== 3) throw new CborError('E_MAP_KEY_TYPE', 'map keys must be text strings');
        const start = r.i;
        const key = dec(r, depth + 1, limits);
        const kb = r.b.subarray(start, r.i);
        if (prev !== null && cmp(prev, kb) >= 0) throw new CborError('E_MAP_ORDER', 'map keys must be strictly increasing (sorted, no duplicates)');
        prev = kb;
        o[key] = dec(r, depth + 1, limits);
      }
      return o;
    }
    case 6: throw new CborError('E_UNSUPPORTED', 'tags are not allowed');
    default: {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai >= 28) throw new CborError('E_MALFORMED', 'reserved or break code');
      throw new CborError('E_UNSUPPORTED', 'floats, undefined and other simple values are not allowed');
    }
  }
}

export function decode(input, limits = LIMITS) {
  if (!(input instanceof Uint8Array)) throw new CborError('E_TYPE', 'input must be a Uint8Array');
  if (input.length > limits.maxBytes) throw new CborError('E_TOO_LARGE', 'input exceeds ' + limits.maxBytes + ' bytes');
  const r = { b: input, i: 0 };
  const v = dec(r, 0, limits);
  if (r.i !== input.length) throw new CborError('E_TRAILING', 'bytes remain after the value');
  return v;
}

export const toHex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join('');
export const fromHex = (h) => {
  if (!/^(?:[0-9a-f]{2})*$/.test(h)) throw new CborError('E_TYPE', 'bad hex');
  return Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
};
