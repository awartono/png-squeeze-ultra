import { inflateSync } from 'node:zlib';
import { adler32 } from './png-io.js';

// RFC 1951 length & distance tables
const LEN_BASE = new Int32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Int32Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

// Lookup tables for fast length/distance -> symbol mapping
const LEN_TO_SYM = new Uint16Array(259);
for (let s = 0; s < 29; s++) {
  const start = LEN_BASE[s];
  const end = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = start; l <= end; l++) LEN_TO_SYM[l] = 257 + s;
}

const DIST_TO_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const start = DIST_BASE[s];
  const end = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = start; d <= end; d++) DIST_TO_SYM[d] = s;
}

/**
 * Compute length-limited canonical Huffman code lengths (maxBits <= 15 or 7)
 * using Kraft-inequality-preserving tree construction + overflow redistribution.
 */
function buildCodeLengths(freqs, maxBits) {
  const n = freqs.length;
  const syms = [];
  for (let i = 0; i < n; i++) {
    if (freqs[i] > 0) syms.push(i);
  }
  const lengths = new Uint8Array(n);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }

  // Standard Huffman tree via sorted merge
  const nodes = syms.map((s) => ({ sym: s, freq: freqs[s], left: null, right: null }));
  nodes.sort((a, b) => a.freq - b.freq || a.sym - b.sym);

  // Use two-queue O(k) Huffman merge
  const q1 = nodes;
  const q2 = [];
  let i1 = 0;
  let i2 = 0;
  const popMin = () => {
    if (i1 < q1.length && (i2 >= q2.length || q1[i1].freq <= q2[i2].freq)) return q1[i1++];
    return q2[i2++];
  };
  while (q1.length - i1 + (q2.length - i2) > 1) {
    const a = popMin();
    const b = popMin();
    q2.push({ sym: -1, freq: a.freq + b.freq, left: a, right: b });
  }
  const root = popMin();

  const walk = (node, depth) => {
    if (node.sym >= 0) {
      lengths[node.sym] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(root, 0);

  // Enforce maxBits limit if any symbol exceeded maxBits
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (lengths[i] > maxBits) {
      lengths[i] = maxBits;
      overflow++;
    }
  }
  if (overflow > 0) {
    // Fix Kraft sum <= 1 << maxBits by lengthening shortest-cost symbols, then tightening
    const limit = 1 << maxBits;
    const active = syms.slice().sort((a, b) => freqs[a] - freqs[b] || a - b);
    let kraft = 0;
    for (const s of active) kraft += 1 << (maxBits - lengths[s]);

    while (kraft > limit) {
      // Find lowest-frequency symbol with length < maxBits and increment its length
      for (let i = 0; i < active.length; i++) {
        const s = active[i];
        if (lengths[s] < maxBits) {
          kraft -= 1 << (maxBits - lengths[s]);
          lengths[s]++;
          kraft += 1 << (maxBits - lengths[s]);
          break;
        }
      }
    }
    while (kraft < limit) {
      // Tighten highest-frequency symbol that fits
      let changed = false;
      for (let i = active.length - 1; i >= 0; i--) {
        const s = active[i];
        if (lengths[s] > 1) {
          const delta = 1 << (maxBits - lengths[s]);
          if (kraft + delta <= limit) {
            lengths[s]--;
            kraft += delta;
            changed = true;
            break;
          }
        }
      }
      if (!changed) break;
    }
  }
  return lengths;
}

function buildCanonicalCodes(lengths) {
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > maxLen) maxLen = lengths[i];
  }
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len > 0) {
      // Reverse bits for LSB-first DEFLATE bitstream
      let c = nextCode[len]++;
      let rev = 0;
      for (let b = 0; b < len; b++) {
        rev = (rev << 1) | (c & 1);
        c >>>= 1;
      }
      codes[i] = rev;
    }
  }
  return codes;
}

class BitWriter {
  constructor(initialCap = 65536) {
    this.buf = new Uint8Array(initialCap);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCount = 0;
  }
  ensure(extra) {
    if (this.pos + extra > this.buf.length) {
      let cap = this.buf.length;
      while (cap < this.pos + extra) cap <<= 1;
      const next = new Uint8Array(cap);
      next.set(this.buf.subarray(0, this.pos));
      this.buf = next;
    }
  }
  writeBits(val, nBits) {
    this.bitBuf |= val << this.bitCount;
    this.bitCount += nBits;
    while (this.bitCount >= 8) {
      if (this.pos >= this.buf.length) this.ensure(1024);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
  }
  flushByte() {
    if (this.bitCount > 0) {
      if (this.pos >= this.buf.length) this.ensure(16);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
  }
  finish() {
    this.flushByte();
    return this.buf.subarray(0, this.pos);
  }
}

function rleCodeLengths(allLengths) {
  const syms = [];
  const extras = [];
  const n = allLengths.length;
  for (let i = 0; i < n; ) {
    const v = allLengths[i];
    let run = 1;
    while (i + run < n && allLengths[i + run] === v) run++;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(138, run);
        syms.push(18);
        extras.push(take - 11);
        run -= take;
      }
      if (run >= 3) {
        syms.push(17);
        extras.push(run - 3);
        run = 0;
      }
      while (run-- > 0) {
        syms.push(0);
        extras.push(0);
      }
    } else {
      syms.push(v);
      extras.push(0);
      run--;
      while (run >= 3) {
        const take = Math.min(6, run);
        syms.push(16);
        extras.push(take - 3);
        run -= take;
      }
      while (run-- > 0) {
        syms.push(v);
        extras.push(0);
      }
    }
    i += run < 0 ? 1 : 0; // handled via loop advance below
    // Advance i by original run length
    let adv = 1;
    while (i + adv < n && allLengths[i + adv] === v) adv++;
    i += adv;
  }
  return { syms, extras };
}

function emitDynamicBlock(writer, litLens, dists, tokenCount, isFinal) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let i = 0; i < tokenCount; i++) {
    const ll = litLens[i];
    if (dists[i] === 0) {
      litFreq[ll]++;
    } else {
      litFreq[LEN_TO_SYM[ll]]++;
      distFreq[DIST_TO_SYM[dists[i]]]++;
    }
  }
  litFreq[256] = 1; // End of block

  // Ensure at least one distance code exists (RFC 1951 requirement)
  let hasDist = false;
  for (let i = 0; i < 30; i++) {
    if (distFreq[i] > 0) {
      hasDist = true;
      break;
    }
  }
  if (!hasDist) distFreq[0] = 1;

  const litLengths = buildCodeLengths(litFreq, 15);
  const distLengths = buildCodeLengths(distFreq, 15);
  const litCodes = buildCanonicalCodes(litLengths);
  const distCodes = buildCanonicalCodes(distLengths);

  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;

  const combined = new Uint8Array(hlit + hdist);
  combined.set(litLengths.subarray(0, hlit), 0);
  combined.set(distLengths.subarray(0, hdist), hlit);

  // Proper RLE encoding of combined code lengths
  const rleSyms = [];
  const rleExt = [];
  for (let i = 0; i < combined.length; ) {
    const v = combined[i];
    let run = 1;
    while (i + run < combined.length && combined[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(138, run);
        rleSyms.push(18);
        rleExt.push(take - 11);
        run -= take;
      }
      if (run >= 3) {
        rleSyms.push(17);
        rleExt.push(run - 3);
        run = 0;
      }
      while (run-- > 0) {
        rleSyms.push(0);
        rleExt.push(0);
      }
    } else {
      rleSyms.push(v);
      rleExt.push(0);
      run--;
      while (run >= 3) {
        const take = Math.min(6, run);
        rleSyms.push(16);
        rleExt.push(take - 3);
        run -= take;
      }
      while (run-- > 0) {
        rleSyms.push(v);
        rleExt.push(0);
      }
    }
  }

  const clFreq = new Int32Array(19);
  for (let i = 0; i < rleSyms.length; i++) clFreq[rleSyms[i]]++;
  const clLengths = buildCodeLengths(clFreq, 7);
  const clCodes = buildCanonicalCodes(clLengths);

  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;

  // Block header: BFINAL (1), BTYPE=10 (2), HLIT (5), HDIST (5), HCLEN (4)
  writer.writeBits(isFinal ? 1 : 0, 1);
  writer.writeBits(2, 2);
  writer.writeBits(hlit - 257, 5);
  writer.writeBits(hdist - 1, 5);
  writer.writeBits(hclen - 4, 4);

  for (let i = 0; i < hclen; i++) {
    writer.writeBits(clLengths[CL_ORDER[i]], 3);
  }
  for (let i = 0; i < rleSyms.length; i++) {
    const s = rleSyms[i];
    writer.writeBits(clCodes[s], clLengths[s]);
    if (s === 16) writer.writeBits(rleExt[i], 2);
    else if (s === 17) writer.writeBits(rleExt[i], 3);
    else if (s === 18) writer.writeBits(rleExt[i], 7);
  }

  // Emit tokens
  for (let i = 0; i < tokenCount; i++) {
    const ll = litLens[i];
    const dist = dists[i];
    if (dist === 0) {
      writer.writeBits(litCodes[ll], litLengths[ll]);
    } else {
      const lSym = LEN_TO_SYM[ll];
      const lIdx = lSym - 257;
      writer.writeBits(litCodes[lSym], litLengths[lSym]);
      const lExt = LEN_EXTRA[lIdx];
      if (lExt > 0) writer.writeBits(ll - LEN_BASE[lIdx], lExt);

      const dSym = DIST_TO_SYM[dist];
      writer.writeBits(distCodes[dSym], distLengths[dSym]);
      const dExt = DIST_EXTRA[dSym];
      if (dExt > 0) writer.writeBits(dist - DIST_BASE[dSym], dExt);
    }
  }
  // End of block (256)
  writer.writeBits(litCodes[256], litLengths[256]);
}

/**
 * Zopfli-style iterative optimal-parsing LZ77 over a single block [start, end).
 * Uses hash-chain match finder + Viterbi shortest-path DP with iterative bit-cost refinement.
 */
function optimalParseBlock(data, start, end, iterations) {
  const n = end - start;
  const winStart = Math.max(0, start - 32768);
  const maxChain = 48;
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const HASH_MASK = HASH_SIZE - 1;
  const WIN_MASK = 32767;

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(32768).fill(-1);

  // Seed hash table with up to 32 KiB preceding history for cross-block LZ77 matches
  for (let p = winStart; p < start; p++) {
    if (p + 2 < end) {
      const h = (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK);
      prev[p & WIN_MASK] = head[h];
      head[h] = p;
    }
  }

  // Precompute up to 2 best matches per position (longest + shortest-distance >= 3)
  const mLen1 = new Uint16Array(n);
  const mDist1 = new Uint16Array(n);
  const mLen2 = new Uint16Array(n);
  const mDist2 = new Uint16Array(n);

  for (let i = 0; i < n; i++) {
    const pos = start + i;
    if (pos + 2 < end) {
      const h = (((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK);
      let cur = head[h];
      prev[pos & WIN_MASK] = cur;
      head[h] = pos;

      let bestL = 2;
      let bestD = 0;
      let nearL = 0;
      let nearD = 0;
      const maxL = Math.min(258, end - pos);
      let steps = maxChain;

      while (cur >= winStart && steps-- > 0) {
        const dist = pos - cur;
        if (dist > 32768) break;
        if (data[cur + bestL] === data[pos + bestL] && data[cur] === data[pos] && data[cur + 1] === data[pos + 1]) {
          let l = 2;
          while (l < maxL && data[cur + l] === data[pos + l]) l++;
          if (l > bestL) {
            if (bestL >= 3 && nearL === 0) {
              nearL = bestL;
              nearD = bestD;
            }
            bestL = l;
            bestD = dist;
            if (l === maxL) break;
          }
        }
        cur = prev[cur & WIN_MASK];
      }

      if (bestL >= 3) {
        mLen1[i] = bestL;
        mDist1[i] = bestD;
        mLen2[i] = nearL;
        mDist2[i] = nearD;
      }
    }
  }

  // Initial bit-cost model (uniform / fixed Huffman approximation)
  const litCost = new Float32Array(286);
  const distCost = new Float32Array(30);
  for (let i = 0; i < 144; i++) litCost[i] = 8;
  for (let i = 144; i < 256; i++) litCost[i] = 9;
  for (let i = 256; i < 280; i++) litCost[i] = 7;
  for (let i = 280; i < 286; i++) litCost[i] = 8;
  distCost.fill(5);

  const dpCost = new Float32Array(n + 1);
  const dpLen = new Uint16Array(n + 1);
  const dpDist = new Uint16Array(n + 1);
  const litLens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  let tokenCount = 0;

  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);

  for (let iter = 0; iter < iterations; iter++) {
    dpCost.fill(1e30);
    dpCost[0] = 0;

    for (let i = 0; i < n; i++) {
      const base = dpCost[i];
      if (base >= 1e29) continue;

      // Literal transition
      const cLit = base + litCost[data[start + i]];
      if (cLit < dpCost[i + 1]) {
        dpCost[i + 1] = cLit;
        dpLen[i + 1] = 1;
        dpDist[i + 1] = 0;
      }

      // Match 1 (longest) — try full length and a few shorter lengths for optimal boundary alignment
      const l1 = mLen1[i];
      if (l1 >= 3) {
        const d1 = mDist1[i];
        const dSym = DIST_TO_SYM[d1];
        const dBits = distCost[dSym] + DIST_EXTRA[dSym];

        // Evaluate lengths: l1, l1-1, l1-2, plus min(l1, 3..8)
        const tryLen = (l) => {
          const lSym = LEN_TO_SYM[l];
          const c = base + litCost[lSym] + LEN_EXTRA[lSym - 257] + dBits;
          if (c < dpCost[i + l]) {
            dpCost[i + l] = c;
            dpLen[i + l] = l;
            dpDist[i + l] = d1;
          }
        };
        tryLen(l1);
        if (l1 > 3) tryLen(l1 - 1);
        if (l1 > 4) tryLen(l1 - 2);
        const cap = Math.min(l1 - 1, 10);
        for (let l = 3; l <= cap; l++) tryLen(l);
      }

      // Match 2 (closer distance)
      const l2 = mLen2[i];
      if (l2 >= 3) {
        const d2 = mDist2[i];
        const dSym = DIST_TO_SYM[d2];
        const dBits = distCost[dSym] + DIST_EXTRA[dSym];
        const lSym = LEN_TO_SYM[l2];
        const c = base + litCost[lSym] + LEN_EXTRA[lSym - 257] + dBits;
        if (c < dpCost[i + l2]) {
          dpCost[i + l2] = c;
          dpLen[i + l2] = l2;
          dpDist[i + l2] = d2;
        }
      }
    }

    // Backtrack optimal path
    let idx = 0;
    let p = n;
    while (p > 0) {
      const len = dpLen[p];
      const dist = dpDist[p];
      if (dist === 0) {
        litLens[idx] = data[start + p - 1];
        dists[idx] = 0;
      } else {
        litLens[idx] = len;
        dists[idx] = dist;
      }
      idx++;
      p -= len;
    }
    // Reverse in-place
    for (let a = 0, b = idx - 1; a < b; a++, b--) {
      const tl = litLens[a]; litLens[a] = litLens[b]; litLens[b] = tl;
      const td = dists[a]; dists[a] = dists[b]; dists[b] = td;
    }
    tokenCount = idx;

    // Update bit-cost model from actual symbol frequencies
    if (iter + 1 < iterations) {
      litFreq.fill(0);
      distFreq.fill(0);
      let litTotal = 1;
      let distTotal = 0;
      for (let t = 0; t < tokenCount; t++) {
        if (dists[t] === 0) {
          litFreq[litLens[t]]++;
          litTotal++;
        } else {
          litFreq[LEN_TO_SYM[litLens[t]]]++;
          distFreq[DIST_TO_SYM[dists[t]]]++;
          litTotal++;
          distTotal++;
        }
      }
      litFreq[256] = 1;
      const log2Lit = Math.log2(litTotal);
      for (let s = 0; s < 286; s++) {
        litCost[s] = litFreq[s] > 0 ? Math.max(1, log2Lit - Math.log2(litFreq[s])) : 15;
      }
      const log2Dist = distTotal > 0 ? Math.log2(distTotal) : 5;
      for (let s = 0; s < 30; s++) {
        distCost[s] = distFreq[s] > 0 ? Math.max(1, log2Dist - Math.log2(distFreq[s])) : 15;
      }
    }
  }

  return { litLens, dists, tokenCount };
}

/**
 * Zopfli-style optimal-parsing zlib stream encoder.
 * Splits large raw buffers into 128 KiB blocks for sharper local Huffman tables.
 */
export function zopfliZlib(raw, iterations = 4, blockSize = 131072) {
  const writer = new BitWriter(Math.max(4096, raw.length >>> 2));
  // Zlib header: CMF=0x78 (deflate, 32K window), FLG=0xDA (best compression, FCHECK valid)
  writer.buf[writer.pos++] = 0x78;
  writer.buf[writer.pos++] = 0xda;

  const n = raw.length;
  for (let start = 0; start < n; start += blockSize) {
    const end = Math.min(n, start + blockSize);
    const isFinal = end === n;
    const { litLens, dists, tokenCount } = optimalParseBlock(raw, start, end, iterations);
    emitDynamicBlock(writer, litLens, dists, tokenCount, isFinal);
  }
  if (n === 0) {
    emitDynamicBlock(writer, new Uint16Array(0), new Uint16Array(0), 0, true);
  }

  writer.flushByte();
  writer.ensure(4);
  const chk = adler32(raw);
  writer.buf[writer.pos++] = (chk >>> 24) & 0xff;
  writer.buf[writer.pos++] = (chk >>> 16) & 0xff;
  writer.buf[writer.pos++] = (chk >>> 8) & 0xff;
  writer.buf[writer.pos++] = chk & 0xff;

  const out = writer.buf.slice(0, writer.pos);
  // Self-verify lossless integrity before returning
  const check = inflateSync(out);
  if (check.length !== raw.length) throw new Error('zopfliZlib length mismatch');
  return out;
}
