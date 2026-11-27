// Optimal-parsing DEFLATE encoder, written from scratch (zopfli-style).
//
// Pipeline for one input buffer:
//   1. LZ77 match finding with hash chains (3-byte hash, capped walk).
//   2. Shortest-path (optimal) parse over literal / match decisions, with a
//      bit-cost model. Two passes: fixed-Huffman costs, then dynamic costs
//      rebuilt from the first parse's symbol frequencies.
//   3. Emission as dynamic-Huffman DEFLATE blocks (per-block tables), and
//      as a fixed-Huffman block; the smaller stream wins.
//   4. Wrapped as a zlib stream (0x78 0x9C + adler32).
//
// Pure function of the input bytes: no clock, no randomness, no I/O.

import { deflateSync } from 'node:zlib';

// --- DEFLATE tables (RFC 1951) ----------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymOf(len) {
  for (let i = 28; i >= 0; i--) if (len >= LEN_BASE[i]) return i;
  return -1;
}

function distSymOf(dist) {
  for (let i = 29; i >= 0; i--) if (dist >= DIST_BASE[i]) return i;
  return 0;
}

const FIXED_LITLEN = new Uint8Array(288);
const FIXED_DIST = new Uint8Array(30);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
FIXED_DIST.fill(5);

// --- Huffman lengths (length-limited, zlib-style overflow repair) -----------

/**
 * Length-limited Huffman lengths by the package-merge algorithm (optimal
 * under the length cap). Used when the plain Huffman tree grows too deep.
 * length(s) = the number of items in the final list that contain s.
 */
function packageMergeLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  const key = (it) => {
    let min = Infinity;
    for (const s of it.members) if (s < min) min = s;
    return [it.weight, min, it.members.size];
  };
  const cmp = (a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
  };
  // Items are { weight, members: Set<symbol> }.
  const singletons = syms.map((s) => ({ weight: freqs[s], members: new Set([s]) }));
  singletons.sort(cmp);
  let list = singletons.map((it) => it);
  const keep = 2 * syms.length - 2;
  for (let round = 0; round < maxLen - 1; round++) {
    const sorted = [...list].sort(cmp);
    const packaged = [];
    for (let i = 0; i + 1 < sorted.length; i += 2) {
      const a = sorted[i];
      const b = sorted[i + 1];
      packaged.push({ weight: a.weight + b.weight, members: new Set([...a.members, ...b.members]) });
    }
    if (sorted.length % 2 === 1) packaged.push(sorted[sorted.length - 1]);
    const merged = [...packaged, ...singletons].sort(cmp);
    list = merged.slice(0, keep);
  }
  for (const it of list) {
    for (const s of it.members) lengths[s]++;
  }
  return lengths;
}

function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Build a Huffman tree. Queue stays sorted by (freq, min symbol).
  const queue = syms.map((s) => ({ freq: freqs[s], min: s, left: -1, right: -1, sym: s }));
  queue.sort((a, b) => a.freq - b.freq || a.min - b.min);
  const tree = [...queue];
  while (queue.length > 1) {
    const a = queue.shift();
    const b = queue.shift();
    const node = {
      freq: a.freq + b.freq,
      min: Math.min(a.min, b.min),
      left: tree.indexOf(a),
      right: tree.indexOf(b),
      sym: -1,
    };
    tree.push(node);
    let at = 0;
    while (
      at < queue.length &&
      (queue[at].freq < node.freq || (queue[at].freq === node.freq && queue[at].min < node.min))
    ) {
      at++;
    }
    queue.splice(at, 0, node);
  }
  const depths = new Int32Array(tree.length);
  const stack = [tree.indexOf(queue[0])];
  while (stack.length) {
    const idx = stack.pop();
    const node = tree[idx];
    if (node.sym >= 0) {
      lengths[node.sym] = depths[idx];
    } else {
      depths[node.left] = depths[idx] + 1;
      depths[node.right] = depths[idx] + 1;
      stack.push(node.left, node.right);
    }
  }
  // Repair overlong codes. The old loop ran `overflow / 2` times, which is
  // only correct when every over-long code has length exactly maxLen + 1;
  // in general it leaves the tree over-subscribed (Kraft sum > 1) and the
  // emitted stream undecodable ("invalid literal/lengths set"). Instead,
  // count the exact excess in units of 2^-maxLen and remove one unit per
  // step: each step moves one leaf down (length m -> m+1, twice) and drops
  // one maxLen code, which lowers the Kraft sum by exactly 2^-maxLen.
  // Iterations needed are strictly fewer than the codes at maxLen, so the
  // counts never go negative and a code below maxLen always exists while
  // the sum is still over 1.
  let max = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > max) max = lengths[i];
  if (max > maxLen) {
    const blCount = new Int32Array(maxLen + 2);
    for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[Math.min(lengths[i], maxLen)]++;
    // Kraft sum in units of 2^-maxLen; target is 2^maxLen.
    let units = 0;
    for (let l = 1; l <= maxLen; l++) units += blCount[l] * (1 << (maxLen - l));
    const target = 1 << maxLen;
    while (units > target) {
      let m = maxLen - 1;
      while (m > 0 && blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxLen]--;
      units -= 1;
    }
    const order = syms.slice().sort((a, b) => lengths[a] - lengths[b] || a - b);
    const newLens = [];
    for (let l = 1; l <= maxLen; l++) for (let k = 0; k < blCount[l]; k++) newLens.push(l);
    for (let i = 0; i < order.length; i++) lengths[order[i]] = newLens[i];
  }
  return lengths;
}

/** Canonical Huffman codes from lengths. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return { codes, lengths };
}

// --- Bit writer (LSB-first) --------------------------------------------------

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Write a Huffman code (stored MSB-first, emitted LSB-first).
  writeHuff(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

// --- Adler-32 ----------------------------------------------------------------

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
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

// --- Match finding -----------------------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 256;
const GOOD_ENOUGH = 64;
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

function hash3(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK;
}

// Reusable scratch, grown as needed (one image at a time).
let scratch = null;
function getScratch(n) {
  if (!scratch || scratch.n < n) {
    scratch = {
      n,
      head: new Int32Array(HASH_SIZE),
      prev: new Int32Array(n),
      costs: new Float64Array(n + 1),
      parent: new Int32Array(n + 1),
      symLen: new Uint16Array(n + 1),
      symDist: new Int32Array(n + 1),
      symLit: new Uint8Array(n + 1),
    };
  }
  return scratch;
}

/**
 * Matches at `pos`: the longest match overall, and the nearest usable match
 * (the closest earlier position matching at least 3 bytes). A shorter near
 * match often beats a longer far one once the distance code's bits are
 * counted, so the parse needs both. Inserts `pos` into the hash chain first,
 * so later positions can match against it.
 * Returns an array of { len, dist } (len 0 entries omitted).
 */
function longestMatches(data, w32, pos, head, prev) {
  const n = data.length;
  const maxLen = Math.min(MAX_MATCH, n - pos);
  const h = hash3(data, pos);
  let cur = head[h];
  head[h] = pos;
  prev[pos] = cur;
  let bestLen = 0;
  let bestDist = 0;
  let nearLen = 0;
  let nearDist = 0;
  if (maxLen < MIN_MATCH) return [];
  let tries = 0;
  while (cur >= 0 && tries < MAX_CHAIN) {
    const dist = pos - cur;
    if (dist > WINDOW) break;
    tries++;
    // The first few candidates are the nearest ones: always measure them
    // fully so the nearest usable match is found. After that, prune with
    // the longest length found so far.
    if (tries > 8 && bestLen > 0 && data[cur + bestLen] !== data[pos + bestLen]) {
      cur = prev[cur];
      continue;
    }
    let len = 0;
    // Compare 4 bytes at a time while the words line up. Only valid when
    // both positions are word-aligned (a word must start at the position).
    if ((pos & 3) === 0 && (cur & 3) === 0) {
      const p32 = pos >>> 2;
      const c32 = cur >>> 2;
      while (len + 4 <= maxLen && w32[p32 + (len >>> 2)] === w32[c32 + (len >>> 2)]) len += 4;
    }
    while (len < maxLen && data[cur + len] === data[pos + len]) len++;
    if (nearLen === 0 && len >= MIN_MATCH) {
      nearLen = len;
      nearDist = dist;
    }
    if (len > bestLen) {
      bestLen = len;
      bestDist = dist;
      if (len >= GOOD_ENOUGH || len === maxLen) break;
    }
    cur = prev[cur];
  }
  const out = [];
  if (bestLen >= MIN_MATCH) out.push({ len: bestLen, dist: bestDist });
  if (nearLen >= MIN_MATCH && nearDist !== bestDist) out.push({ len: nearLen, dist: nearDist });
  return out;
}

// --- Optimal parse -----------------------------------------------------------

/**
 * Shortest-path parse of `data` under the given per-symbol bit costs.
 * Returns the symbol stream: { lit } for literals, { len, dist } for matches.
 */
function optimalParse(data, litCost, lenCost, distCost) {
  const n = data.length;
  const s = getScratch(n);
  const { head, prev, costs, parent, symLen, symDist, symLit } = s;
  head.fill(-1);
  costs.fill(Infinity);
  costs[0] = 0;
  parent[0] = -1;
  const w32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  for (let pos = 0; pos < n; pos++) {
    const base = costs[pos];
    if (base === Infinity) continue;
    const lit = data[pos];
    const lc = base + litCost[lit];
    if (lc < costs[pos + 1]) {
      costs[pos + 1] = lc;
      parent[pos + 1] = pos;
      symLen[pos + 1] = 0;
      symLit[pos + 1] = lit;
    }
    const matches = longestMatches(data, w32, pos, head, prev);
    for (const m of matches) {
      const ds = distSymOf(m.dist);
      const dc = distCost[ds] + DIST_EXTRA[ds];
      // For each length symbol, try the longest length it covers (same bit
      // cost for every length in the symbol's range, so the longest is best).
      for (let b = 0; b < 29; b++) {
        const hi = Math.min(m.len, LEN_BASE[b] + (1 << LEN_EXTRA[b]) - 1);
        if (hi < LEN_BASE[b]) break;
        const next = pos + hi;
        const c = base + lenCost[257 + b] + LEN_EXTRA[b] + dc;
        if (c < costs[next]) {
          costs[next] = c;
          parent[next] = pos;
          symLen[next] = hi;
          symDist[next] = m.dist;
        }
      }
    }
  }
  const syms = [];
  let p = n;
  while (p > 0) {
    const from = parent[p];
    if (from < 0) throw new Error('optimal parse: unreachable position');
    if (symLen[p] === 0) syms.push({ lit: symLit[p] });
    else syms.push({ len: symLen[p], dist: symDist[p] });
    p = from;
  }
  syms.reverse();
  return syms;
}

// --- Block emission ----------------------------------------------------------

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode the concatenated lit+dist code lengths. */
function rleCodeLengths(vals) {
  const out = [];
  let i = 0;
  while (i < vals.length) {
    const v = vals[i];
    if (v === 0) {
      let run = 0;
      while (i + run < vals.length && vals[i + run] === 0) run++;
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        out.push({ sym: 18, extra: take - 11, extraBits: 7 });
        r -= take;
      }
      if (r >= 3) {
        out.push({ sym: 17, extra: r - 3, extraBits: 3 });
        r = 0;
      }
      while (r > 0) {
        out.push({ sym: 0 });
        r--;
      }
      i += run;
    } else {
      out.push({ sym: v });
      let run = 1;
      while (i + run < vals.length && vals[i + run] === v) run++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        out.push({ sym: 16, extra: take - 3, extraBits: 2 });
        r -= take;
      }
      while (r > 0) {
        out.push({ sym: v });
        r--;
      }
      i += run;
    }
  }
  return out;
}

function blockFrequencies(syms) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (const s of syms) {
    if (s.lit !== undefined) litFreq[s.lit]++;
    else {
      litFreq[257 + lenSymOf(s.len)]++;
      distFreq[distSymOf(s.dist)]++;
    }
  }
  litFreq[256]++;
  if (distFreq.every((f) => f === 0)) distFreq[0] = 1;
  return { litFreq, distFreq };
}

function emitSymbols(w, syms, litCodes, litLengths, distCodes, distLengths) {
  for (const s of syms) {
    if (s.lit !== undefined) {
      w.writeHuff(litCodes[s.lit], litLengths[s.lit]);
    } else {
      const ls = lenSymOf(s.len);
      w.writeHuff(litCodes[257 + ls], litLengths[257 + ls]);
      if (LEN_EXTRA[ls]) w.write(s.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymOf(s.dist);
      w.writeHuff(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds]) w.write(s.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeHuff(litCodes[256], litLengths[256]);
}

function emitDynamicBlock(w, syms, isLast) {
  const { litFreq, distFreq } = blockFrequencies(syms);
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const vals = [];
  for (let i = 0; i < hlit; i++) vals.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) vals.push(distLengths[i]);
  const rle = rleCodeLengths(vals);
  const clenFreq = new Int32Array(19);
  for (const r of rle) clenFreq[r.sym]++;
  const clenLengths = huffmanLengths(clenFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clenLengths[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clenLengths[CLEN_ORDER[i]], 3);
  const clen = canonicalCodes(clenLengths);
  for (const r of rle) {
    w.writeHuff(clen.codes[r.sym], clenLengths[r.sym]);
    if (r.extraBits) w.write(r.extra, r.extraBits);
  }
  const lit = canonicalCodes(litLengths);
  const dist = canonicalCodes(distLengths);
  emitSymbols(w, syms, lit.codes, litLengths, dist.codes, distLengths);
}

const FIXED_LIT_CODES = canonicalCodes(FIXED_LITLEN);
const FIXED_DIST_CODES = canonicalCodes(FIXED_DIST);

function emitFixedBlock(w, syms, isLast) {
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2);
  emitSymbols(w, syms, FIXED_LIT_CODES.codes, FIXED_LITLEN, FIXED_DIST_CODES.codes, FIXED_DIST);
}

// Split the symbol stream into blocks of at most this many symbols so each
// block gets Huffman tables fitted to its own data.
const BLOCK_SYMS = 100000;

/** The optimal-parse DEFLATE stream for `data` (raw, no zlib wrapper).
 * `passes`: 2 = fixed-cost parse, then a dynamic-cost reparse (best
 * quality); 1 = fixed-cost parse only (about half the time, slightly
 * larger). The caller picks per instance. */
function deflateRawOptimal(data, passes = 2) {
  if (data.length === 0) {
    const w = new BitWriter();
    w.write(1, 1);
    w.write(1, 2);
    w.writeHuff(FIXED_LIT_CODES.codes[256], FIXED_LITLEN[256]);
    return w.finish();
  }
  // Pass 1: fixed-Huffman costs.
  const fixedLit = new Float64Array(288);
  const fixedLen = new Float64Array(288);
  const fixedDist = new Float64Array(30);
  for (let i = 0; i < 288; i++) {
    fixedLit[i] = FIXED_LITLEN[i];
    fixedLen[i] = FIXED_LITLEN[i];
  }
  for (let i = 0; i < 30; i++) fixedDist[i] = FIXED_DIST[i];
  let syms = optimalParse(data, fixedLit, fixedLen, fixedDist);
  if (passes >= 2) {
    // Pass 2: dynamic costs from pass 1's frequencies.
    const { litFreq, distFreq } = blockFrequencies(syms);
    const litLengths = huffmanLengths(litFreq, 15);
    const distLengths = huffmanLengths(distFreq, 15);
    const dynLit = new Float64Array(288);
    const dynLen = new Float64Array(288);
    const dynDist = new Float64Array(30);
    for (let i = 0; i < 288; i++) {
      dynLit[i] = litLengths[i] > 0 ? litLengths[i] : 15;
      dynLen[i] = litLengths[i] > 0 ? litLengths[i] : 15;
    }
    for (let i = 0; i < 30; i++) dynDist[i] = distLengths[i] > 0 ? distLengths[i] : 15;
    syms = optimalParse(data, dynLit, dynLen, dynDist);
  }
  // Emit: dynamic blocks vs one fixed block, smaller wins.
  const blocks = [];
  for (let i = 0; i < syms.length; i += BLOCK_SYMS) blocks.push(syms.slice(i, i + BLOCK_SYMS));
  const wd = new BitWriter();
  blocks.forEach((b, i) => emitDynamicBlock(wd, b, i === blocks.length - 1));
  const dyn = wd.finish();
  const wf = new BitWriter();
  blocks.forEach((b, i) => emitFixedBlock(wf, b, i === blocks.length - 1));
  const fix = wf.finish();
  return dyn.length <= fix.length ? dyn : fix;
}

/** Full zlib stream of `data` via the optimal parser (`passes` as above). */
export function deflateOptimal(data, passes = 2) {
  const raw = deflateRawOptimal(data, passes);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// Keep the node:zlib import used (fallback parity check in tests).
export const _zlibLevel9 = (data) => deflateSync(data, { level: 9, memLevel: 9 });

// Debug/diagnostic exports (used by the build's test scripts, not by main.ts).
export const _debug = { huffmanLengths, canonicalCodes, blockFrequencies, optimalParse, rleCodeLengths };
