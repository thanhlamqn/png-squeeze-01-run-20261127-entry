// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest valid PNG.
// Lossless: every pixel's R, G, B and A decode exactly, including fully
// transparent pixels' colours. Pure Node stdlib (node:zlib, node:fs), no deps.
//
// Strategy, per image:
//   1. Decode the stored input PNG to RGBA.
//   2. Try every lossless form the checker accepts: palette (type 3) when the
//      image holds at most 256 colours, grey / grey+alpha / RGB / RGBA with a
//      tRNS key when the image's only non-opaque pixels share one value.
//      Palette entries are tried in count order and luminance order
//      (transparent entries first, so tRNS stays short).
//   3. For each form, try filter choices per row: every fixed filter, the
//      minimum-sum heuristic and the fewest-distinct-pairs heuristic.
//      Where a per-row adaptive filter wins, refine it by brute force:
//      each row's filter is chosen by the real level-4 deflate cost of the
//      previous 32 KiB plus the candidate row.
//   4. Screen every (form, filter) pair with zlib level 6, then re-deflate
//      the winner several ways and keep the smallest file:
//        - zlib level 9 (memLevel 8 and 6, default and filtered strategies),
//        - a custom optimal-parse deflate (hash-chain match search, lazy
//          matching, dynamic-programming optimal parsing over length-code
//          buckets, length-limited Huffman via package-merge), which beats
//          zlib level 9 by several percent on these screenshots.
//   Everything is deterministic: no clock, no randomness, no
//   environment-dependent iteration order (all sorts have total tie-breaks),
//   and the deflate's work is bounded by the input size, never by time.
//
// Run as: node /bot/main.ts   (MAKEFUN_INPUT_DIR, MAKEFUN_OUTPUT_DIR, or
// /input and /output by default). One run answers all 8 instances.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Filter one row of `cur` (stride samples, bpp per pixel) against `prev` into out. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Decode a PNG the contest reads (8-bit, non-interlaced, types 0/2/3/4/6) to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC on ${type}`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
      };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`bad filter type ${ft} on row ${y}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** Whether every pixel is opaque / grey, and the colours when there are at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel, or null: every non-opaque pixel is that exact
 * value at alpha 0, and no opaque pixel uses the value.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- palette

/** Palette entries in trial order: transparent entries first (by alpha), then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter
 * type, 'minsum' (each row the filter whose bytes have the least signed
 * sum) or 'pairs' (each row the filter with the fewest distinct byte
 * pairs). Returns the raw data (filter byte + filtered row per row).
 */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = choice === 'minsum' ? signedSum(trial[t].subarray(1)) : pairsOf(trial[t].subarray(1), seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- optimal-parse deflate

// DEFLATE's length and distance code tables (RFC 1951).
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Length code (0..28) for a match length; length symbol is 257 + code. */
function lengthCode(len) {
  if (len === 258) return 28;
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LENGTH_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Distance code (0..29) for a match distance. */
function distCode(d) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Length-limited Huffman code lengths (maxBits) for `freqs`, by
 * package-merge (Moffat & Turpin). Kraft sum is 1 for a complete code.
 */
function buildLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Array(n).fill(0);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  let lists = syms.map((s) => ({ freq: freqs[s], syms: [s] }));
  lists.sort((a, b) => a.freq - b.freq);
  let prev = lists;
  for (let level = 1; level < maxBits; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packaged.push({ freq: prev[i].freq + prev[i + 1].freq, syms: prev[i].syms.concat(prev[i + 1].syms) });
    }
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < packaged.length || b < lists.length) {
      if (b >= lists.length || (a < packaged.length && packaged[a].freq <= lists[b].freq)) merged.push(packaged[a++]);
      else merged.push(lists[b++]);
    }
    prev = merged;
  }
  const take = 2 * syms.length - 2;
  for (const item of prev.slice(0, take)) {
    for (const s of item.syms) lengths[s]++;
  }
  for (const s of syms) {
    if (lengths[s] === 0) lengths[s] = maxBits;
    if (lengths[s] > maxBits) lengths[s] = maxBits;
  }
  return lengths;
}

/** Canonical Huffman codes for `lengths`: {codes, maxLen}. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) {
      codes[i] = nextCode[l];
      nextCode[l]++;
    }
  }
  return { codes, maxLen };
}

/** Bit writer: data bits LSB-first, Huffman codes MSB-first (RFC 1951). */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  writeBits(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  result() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

// Match search: hash chains over a 4-byte multiplicative hash, so chains
// stay short; matches are compared 4 bytes at a time via d32 words.
// The chain length is set by the caller from the input size (a fixed,
// input-derived work budget — never the clock, so runs stay identical).
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const WINDOW = 32768;
const MAX_MATCH = 258;

/**
 * For every position, the longest match (len, dist) found by hash chains.
 * Only lengths >= 4 are recorded (length-3 matches are low value).
 */
function findMatches(d, maxChain) {
  const n = d.length;
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  const d32 = new Uint32Array(n + 3);
  for (let k = 0; k < n; k++) {
    d32[k] = d[k] | ((d[k + 1] | 0) << 8) | ((d[k + 2] | 0) << 16) | ((d[k + 3] | 0) << 24);
  }
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hash4 = (i) => Math.imul(d32[i], 0x9e3779b1) >>> (32 - HASH_BITS);
  for (let i = 0; i < n; i++) {
    if (i + 4 > n) break;
    const h = hash4(i);
    let bestLen = 0;
    let bestDist = 0;
    let cand = head[h];
    let steps = 0;
    const maxLen = Math.min(MAX_MATCH, n - i);
    while (cand >= 0 && steps < maxChain) {
      steps++;
      const dist = i - cand;
      if (dist > WINDOW) break;
      let len = 0;
      if (bestLen === 0 || d[cand + bestLen] === d[i + bestLen]) {
        while (len + 4 <= maxLen && d32[cand + len] === d32[i + len]) len += 4;
        while (len < maxLen && d[cand + len] === d[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxLen) break;
        }
      }
      cand = prev[cand];
    }
    if (bestLen >= 4) {
      lens[i] = bestLen;
      dists[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { lens, dists };
}

// LZ77 sequence: literals are byte values, matches are {len, dist}.
function lazySequence(d, lens, dists) {
  const n = d.length;
  const seq = [];
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(32).fill(0);
  let i = 0;
  while (i < n) {
    const len = Math.min(lens[i], n - i);
    if (len >= 3) {
      const nextLen = i + 1 < n ? Math.min(lens[i + 1], n - (i + 1)) : 0;
      if (nextLen > len) {
        seq.push(d[i]);
        litFreq[d[i]]++;
        i++;
        continue;
      }
      const dist = dists[i];
      seq.push({ len, dist });
      litFreq[257 + lengthCode(len)]++;
      distFreq[distCode(dist)]++;
      i += len;
    } else {
      seq.push(d[i]);
      litFreq[d[i]]++;
      i++;
    }
  }
  litFreq[256]++;
  return { seq, litFreq, distFreq };
}

// Optimal parsing: dynamic programming over the input with the given code
// lengths as costs. At each position the match options are the longest
// length of every length-code bucket up to the longest match (the cost is
// constant inside a bucket, so the bucket's longest length is its best
// representative landing spot), all with the longest match's distance.
function dpSequence(d, lens, dists, litLen, distLen) {
  const n = d.length;
  const INF = 1e18;
  const dp = new Float64Array(n + 1).fill(INF);
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === INF) continue;
    const lc = litLen[d[i]] || 15;
    if (base + lc < dp[i + 1]) {
      dp[i + 1] = base + lc;
      choice[i + 1] = 0;
    }
    const longest = Math.min(lens[i], n - i);
    if (longest >= 3) {
      const dist = dists[i];
      const dcode = distCode(dist);
      const dcost = (distLen[dcode] || 15) + DIST_EXTRA[dcode];
      for (let b = 0; b < 29; b++) {
        const bucketMax = b === 28 ? 258 : LENGTH_BASE[b + 1] - 1;
        const L = Math.min(bucketMax, longest);
        if (L < 3) continue;
        if (LENGTH_BASE[b] > longest) break;
        const lcode = lengthCode(L);
        const cost = (litLen[257 + lcode] || 15) + LENGTH_EXTRA[lcode] + dcost;
        const j = i + L;
        if (base + cost < dp[j]) {
          dp[j] = base + cost;
          choice[j] = L;
          choiceDist[j] = dist;
        }
      }
    }
  }
  const seq = [];
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(32).fill(0);
  let j = n;
  const rev = [];
  while (j > 0) {
    const c = choice[j];
    if (c === 0) {
      rev.push(d[j - 1]);
      j--;
    } else {
      rev.push({ len: c, dist: choiceDist[j] });
      j -= c;
    }
  }
  rev.reverse();
  for (const s of rev) {
    if (typeof s === 'number') {
      seq.push(s);
      litFreq[s]++;
    } else {
      seq.push(s);
      litFreq[257 + lengthCode(s.len)]++;
      distFreq[distCode(s.dist)]++;
    }
  }
  litFreq[256]++;
  return { seq, litFreq, distFreq };
}

// The code-length code's symbol order (RFC 1951).
const CLC_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Emit one deflate block (fixed or dynamic Huffman, whichever is smaller). */
function emitBlock(w, seq, isLast, litLengths, distLengths) {
  const fixedLitLen = new Array(288).fill(0);
  for (let i = 0; i < 144; i++) fixedLitLen[i] = 8;
  for (let i = 144; i < 256; i++) fixedLitLen[i] = 9;
  for (let i = 256; i < 280; i++) fixedLitLen[i] = 7;
  for (let i = 280; i < 288; i++) fixedLitLen[i] = 8;
  const fixedDistLen = new Array(32).fill(5);
  const symBits = (ll, dl) => {
    let c = 0;
    for (const s of seq) {
      if (typeof s === 'number') c += ll[s] || 15;
      else {
        const lc = lengthCode(s.len);
        c += (ll[257 + lc] || 15) + LENGTH_EXTRA[lc] + (dl[distCode(s.dist)] || 15) + DIST_EXTRA[distCode(s.dist)];
      }
    }
    return c + (ll[256] || 15);
  };
  const dynSymBits = symBits(litLengths, distLengths);
  const fixSymBits = symBits(fixedLitLen, fixedDistLen);
  // Dynamic header size: HLIT/HDIST/HCLEN fields plus the code-length code.
  const hlit = (() => {
    let h = 286;
    while (h > 257 && litLengths[h - 1] === 0) h--;
    return h;
  })();
  const hdist = (() => {
    let h = 30;
    while (h > 1 && distLengths[h - 1] === 0) h--;
    return h;
  })();
  const all = litLengths.slice(0, hlit).concat(distLengths.slice(0, hdist));
  const clSeq = [];
  {
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      if (v === 0) {
        let left = run;
        while (left >= 11) {
          const t = Math.min(left, 138);
          clSeq.push({ sym: 18, extra: t - 11, ebits: 7 });
          left -= t;
        }
        if (left >= 3) {
          clSeq.push({ sym: 17, extra: left - 3, ebits: 3 });
          left = 0;
        }
        while (left-- > 0) clSeq.push({ sym: 0 });
      } else {
        clSeq.push({ sym: v });
        let r = run - 1;
        while (r >= 3) {
          const t = Math.min(r, 6);
          clSeq.push({ sym: 16, extra: t - 3, ebits: 2 });
          r -= t;
        }
        while (r-- > 0) clSeq.push({ sym: v });
      }
      i += run;
    }
  }
  const clFreq = new Array(19).fill(0);
  for (const e of clSeq) clFreq[e.sym]++;
  const clLengths = buildLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLengths);
  let clBits = 0;
  for (const e of clSeq) clBits += clLengths[e.sym] + (e.ebits || 0);
  let hclen = 19;
  while (hclen > 4 && clLengths[CLC_ORDER[hclen - 1]] === 0) hclen--;
  const dynHeaderBits = 5 + 5 + 4 + 3 * hclen + clBits;
  if (3 + fixSymBits <= 3 + dynHeaderBits + dynSymBits) {
    // Fixed Huffman block.
    w.writeBits(isLast ? 1 : 0, 1);
    w.writeBits(1, 2);
    const { codes: flc } = canonicalCodes(fixedLitLen);
    const { codes: fdc } = canonicalCodes(fixedDistLen);
    for (const s of seq) {
      if (typeof s === 'number') w.writeCode(flc[s], fixedLitLen[s]);
      else {
        const lc = lengthCode(s.len);
        w.writeCode(flc[257 + lc], fixedLitLen[257 + lc]);
        if (LENGTH_EXTRA[lc]) w.writeBits(s.len - LENGTH_BASE[lc], LENGTH_EXTRA[lc]);
        const dc = distCode(s.dist);
        w.writeCode(fdc[dc], 5);
        if (DIST_EXTRA[dc]) w.writeBits(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    w.writeCode(flc[256], 7);
    return;
  }
  // Dynamic Huffman block.
  const { codes: litCodes } = canonicalCodes(litLengths);
  const { codes: distCodes } = canonicalCodes(distLengths);
  w.writeBits(isLast ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLengths[CLC_ORDER[k]], 3);
  for (const e of clSeq) {
    w.writeCode(clCodes[e.sym], clLengths[e.sym]);
    if (e.ebits) w.writeBits(e.extra, e.ebits);
  }
  for (const s of seq) {
    if (typeof s === 'number') w.writeCode(litCodes[s], litLengths[s]);
    else {
      const lc = lengthCode(s.len);
      w.writeCode(litCodes[257 + lc], litLengths[257 + lc]);
      if (LENGTH_EXTRA[lc]) w.writeBits(s.len - LENGTH_BASE[lc], LENGTH_EXTRA[lc]);
      const dc = distCode(s.dist);
      w.writeCode(distCodes[dc], distLengths[dc]);
      if (DIST_EXTRA[dc]) w.writeBits(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(litCodes[256], litLengths[256]);
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const OPT_BLOCK = 200000;

/**
 * Optimal-parse deflate of `data` (Uint8Array) -> a zlib stream
 * (Uint8Array). One lazy-matching pass gives the initial code lengths,
 * one optimal-parsing pass re-parses with them, and the better of the two
 * sequences (by symbol bits under its own lengths) is emitted. Blocks of
 * 200,000 bytes keep the Huffman tables local. The hash-chain length is
 * chosen from the input size alone, so the work — and the output — is
 * identical on every run.
 */
function deflateOptimal(data) {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const maxChain = d.length <= 1000000 ? 512 : 128;
  const { lens, dists } = findMatches(d, maxChain);
  const w = new BitWriter();
  const n = d.length;
  let at = 0;
  while (at < n) {
    const end = Math.min(n, at + OPT_BLOCK);
    const block = d.subarray(at, end);
    const blens = lens.subarray(at, end);
    const bdists = dists.subarray(at, end);
    const isLast = end === n;
    const lazy = lazySequence(block, blens, bdists);
    const litLengths0 = buildLengths(lazy.litFreq, 15);
    const distLengths0 = buildLengths(lazy.distFreq, 15);
    const dp = dpSequence(block, blens, bdists, litLengths0, distLengths0);
    const litLengths1 = buildLengths(dp.litFreq, 15);
    const distLengths1 = buildLengths(dp.distFreq, 15);
    const symBits = (seq, ll, dl) => {
      let c = 0;
      for (const s of seq) {
        if (typeof s === 'number') c += ll[s] || 15;
        else {
          const lc = lengthCode(s.len);
          c += (ll[257 + lc] || 15) + LENGTH_EXTRA[lc] + (dl[distCode(s.dist)] || 15) + DIST_EXTRA[distCode(s.dist)];
        }
      }
      return c + (ll[256] || 15);
    };
    if (symBits(dp.seq, litLengths1, distLengths1) < symBits(lazy.seq, litLengths0, distLengths0)) {
      emitBlock(w, dp.seq, isLast, litLengths1, distLengths1);
    } else {
      emitBlock(w, lazy.seq, isLast, litLengths0, distLengths0);
    }
    at = end;
  }
  const raw = w.result();
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(d);
  out[2 + raw.length] = (ad >>> 24) & 0xff;
  out[3 + raw.length] = (ad >>> 16) & 0xff;
  out[4 + raw.length] = (ad >>> 8) & 0xff;
  out[5 + raw.length] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- brute filter

/**
 * Greedy per-row filter choice by real deflate cost: for each row, try all
 * five filters and keep the one whose (previous 32 KiB of chosen filtered
 * bytes + filter byte + candidate row) deflates smallest at level 4.
 * Only worth it where a per-row adaptive filter already beat every fixed
 * filter — where a fixed filter wins, greedy local choices break the
 * long-range matches the deflate relies on and make things worse.
 */
function bruteFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const ctx = raw.subarray(Math.max(0, at - 32768), at);
    let bestType = 0;
    let bestSize = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial);
      const cand = new Uint8Array(ctx.length + 1 + stride);
      cand.set(ctx, 0);
      cand[ctx.length] = t;
      cand.set(trial, ctx.length + 1);
      const size = deflateSync(cand, { level: 4 }).length;
      if (size < bestSize) {
        bestSize = size;
        bestType = t;
      }
    }
    raw[at] = bestType;
    filterRow(bestType, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------------------------------------------------------------- screening

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL_M8 = Object.freeze({ level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL_M6 = Object.freeze({ level: 9, memLevel: 6, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL_M8_FILTERED = Object.freeze({ level: 9, memLevel: 8, strategy: constants.Z_FILTERED });

const chunkBytesOf = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: [0, 'minsum', 'pairs'],
        label: `palette-${order}`,
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs'],
    label: `type${ct}`,
  });
  return forms;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/**
 * The smallest valid PNG of one image. Screen every form/filter at zlib
 * level 6, then re-deflate the winner with zlib level 9 (three settings)
 * and with the custom optimal-parse deflate, keeping the smallest file
 * (the level-6 stream stays a candidate: level 9 is occasionally larger).
 */
function squeeze(rgba, width, height, debugId = '') {
  const forms = formsOf(rgba);
  const screened = [];
  for (const form of forms) {
    const overhead = chunkBytesOf(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      screened.push({ form, choice, data, zlib, bytes: zlib.length + overhead });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  let best = null;
  const consider = (form, zlibBytes) => {
    const bytes = zlibBytes.length + chunkBytesOf(form);
    if (best === null || bytes < best.bytes) {
      best = {
        form,
        bytes,
        png: pngOfForm(width, height, form, new Uint8Array(zlibBytes.buffer, zlibBytes.byteOffset, zlibBytes.length)),
      };
    }
  };
  for (const cand of screened.slice(0, 3)) consider(cand.form, cand.zlib);
  const top = screened[0];
  // Where a per-row adaptive filter won, refine it by brute force; the
  // brute-filtered data is the re-deflate target (it beat the adaptive data
  // at both level 6 and under the custom deflate on every practice image).
  const target =
    typeof top.choice === 'string' ? bruteFiltered(top.form.samples, width, height, top.form.bpp) : top.data;
  consider(top.form, deflateSync(target, FINAL_M8));
  consider(top.form, deflateSync(target, FINAL_M6));
  consider(top.form, deflateSync(target, FINAL_M8_FILTERED));
  consider(top.form, deflateOptimal(target));
  if (process.env.PNG_DEBUG) {
    // eslint-disable-next-line no-console
    console.error(`[${debugId}] WINNER ${best.form.label} ${best.bytes} bytes`);
  }
  return best.png;
}

// ---------------------------------------------------------------- driver

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const t0 = Date.now();
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height, id));
  if (process.env.PNG_DEBUG) console.error(`[${id}] ${Date.now() - t0} ms`);
}
