import { constants as Z, deflateSync } from 'node:zlib';

/**
 * Analyze RGBA image and build all lossless colour-type candidate representations
 * (CT 0, CT 0+tRNS, CT 2, CT 2+tRNS, CT 3+tRNS with multiple palette orderings, CT 4, CT 6).
 */
export function buildColorCandidates(rgba, width, height) {
  const nPixels = width * height;
  let allOpaque = true;
  let allGrey = true;
  let onlyBinaryAlpha = true;
  let transKey = -1; // 24-bit RGB key for A === 0 pixels
  let singleTransKey = true;

  const uniqueRgba = new Map();
  let tooManyColors = false;

  for (let i = 0; i < nPixels; i++) {
    const o = i << 2;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];

    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) {
      allOpaque = false;
      if (a !== 0) {
        onlyBinaryAlpha = false;
        singleTransKey = false;
      } else if (singleTransKey) {
        const rgb = (r << 16) | (g << 8) | b;
        if (transKey === -1) transKey = rgb;
        else if (transKey !== rgb) singleTransKey = false;
      }
    }

    if (!tooManyColors) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      const cnt = uniqueRgba.get(key);
      if (cnt === undefined) {
        if (uniqueRgba.size >= 256) {
          tooManyColors = true;
        } else {
          uniqueRgba.set(key, 1);
        }
      } else {
        uniqueRgba.set(key, cnt + 1);
      }
    }
  }

  // Verify single transparent RGB key never appears in any opaque pixel
  if (!allOpaque && onlyBinaryAlpha && singleTransKey && transKey !== -1) {
    const kr = (transKey >>> 16) & 0xff;
    const kg = (transKey >>> 8) & 0xff;
    const kb = transKey & 0xff;
    for (let i = 0; i < nPixels; i++) {
      const o = i << 2;
      if (rgba[o + 3] === 255 && rgba[o] === kr && rgba[o + 1] === kg && rgba[o + 2] === kb) {
        singleTransKey = false;
        break;
      }
    }
  }

  const candidates = [];

  // 1. Palette (CT 3) if <= 256 unique RGBA colors — try 2 distinct palette orderings
  if (!tooManyColors && uniqueRgba.size <= 256) {
    const entries = [];
    for (const [key, count] of uniqueRgba.entries()) {
      entries.push({
        key,
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        count,
      });
    }

    const buildPaletteCandidate = (sortedEntries, label) => {
      const k = sortedEntries.length;
      const plte = new Uint8Array(k * 3);
      let lastAlphaIdx = -1;
      const keyToIdx = new Map();
      for (let i = 0; i < k; i++) {
        const e = sortedEntries[i];
        plte[i * 3] = e.r;
        plte[i * 3 + 1] = e.g;
        plte[i * 3 + 2] = e.b;
        if (e.a < 255) lastAlphaIdx = i;
        keyToIdx.set(e.key, i);
      }
      let trns = null;
      if (lastAlphaIdx >= 0) {
        trns = new Uint8Array(lastAlphaIdx + 1);
        for (let i = 0; i <= lastAlphaIdx; i++) trns[i] = sortedEntries[i].a;
      }
      const data = new Uint8Array(nPixels);
      for (let i = 0; i < nPixels; i++) {
        const o = i << 2;
        const key = (((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0);
        data[i] = keyToIdx.get(key);
      }
      candidates.push({ label, colorType: 3, bpp: 1, data, plte, trns });
    };

    // Ordering A: transparent entries first, then luminance-sorted (minimizes Sub/Up/Paeth deltas)
    const lumSorted = [...entries].sort((x, y) => {
      const xa = x.a < 255 ? 0 : 1;
      const ya = y.a < 255 ? 0 : 1;
      if (xa !== ya) return xa - ya;
      const xl = x.r * 299 + x.g * 587 + x.b * 114;
      const yl = y.r * 299 + y.g * 587 + y.b * 114;
      if (xl !== yl) return xl - yl;
      return x.key - y.key;
    });
    buildPaletteCandidate(lumSorted, 'ct3-lum');

    // Ordering B: transparent entries first, then frequency descending
    const freqSorted = [...entries].sort((x, y) => {
      const xa = x.a < 255 ? 0 : 1;
      const ya = y.a < 255 ? 0 : 1;
      if (xa !== ya) return xa - ya;
      if (y.count !== x.count) return y.count - x.count;
      return x.key - y.key;
    });
    buildPaletteCandidate(freqSorted, 'ct3-freq');
  }

  // 2. Greyscale (CT 0) if allGrey and (allOpaque or singleTransKey)
  if (allGrey && (allOpaque || (onlyBinaryAlpha && singleTransKey && transKey !== -1))) {
    const data = new Uint8Array(nPixels);
    for (let i = 0; i < nPixels; i++) data[i] = rgba[i << 2];
    let trns = null;
    if (!allOpaque) {
      trns = Uint8Array.of(0, (transKey >>> 16) & 0xff);
    }
    candidates.push({ label: trns ? 'ct0-trns' : 'ct0', colorType: 0, bpp: 1, data, plte: null, trns });
  } else if (allGrey) {
    // 3. Greyscale + Alpha (CT 4)
    const data = new Uint8Array(nPixels * 2);
    for (let i = 0; i < nPixels; i++) {
      data[i << 1] = rgba[i << 2];
      data[(i << 1) + 1] = rgba[(i << 2) + 3];
    }
    candidates.push({ label: 'ct4', colorType: 4, bpp: 2, data, plte: null, trns: null });
  } else if (allOpaque || (onlyBinaryAlpha && singleTransKey && transKey !== -1)) {
    // 4. RGB (CT 2) with optional 6-byte tRNS
    const data = new Uint8Array(nPixels * 3);
    for (let i = 0; i < nPixels; i++) {
      const s = i << 2;
      const d = i * 3;
      data[d] = rgba[s];
      data[d + 1] = rgba[s + 1];
      data[d + 2] = rgba[s + 2];
    }
    let trns = null;
    if (!allOpaque) {
      trns = Uint8Array.of(0, (transKey >>> 16) & 0xff, 0, (transKey >>> 8) & 0xff, 0, transKey & 0xff);
    }
    candidates.push({ label: trns ? 'ct2-trns' : 'ct2', colorType: 2, bpp: 3, data, plte: null, trns });
  } else {
    // 5. Full RGBA (CT 6)
    candidates.push({ label: 'ct6', colorType: 6, bpp: 4, data: rgba, plte: null, trns: null });
  }

  return candidates;
}

function filterRow(data, y, stride, bpp, filterType, out, outOff) {
  const rowOff = y * stride;
  const prevOff = rowOff - stride;
  out[outOff] = filterType;
  const dst = outOff + 1;

  if (filterType === 0) {
    out.set(data.subarray(rowOff, rowOff + stride), dst);
  } else if (filterType === 1) {
    for (let x = 0; x < bpp; x++) out[dst + x] = data[rowOff + x];
    for (let x = bpp; x < stride; x++) out[dst + x] = (data[rowOff + x] - data[rowOff + x - bpp]) & 0xff;
  } else if (filterType === 2) {
    if (y === 0) {
      out.set(data.subarray(rowOff, rowOff + stride), dst);
    } else {
      for (let x = 0; x < stride; x++) out[dst + x] = (data[rowOff + x] - data[prevOff + x]) & 0xff;
    }
  } else if (filterType === 3) {
    if (y === 0) {
      for (let x = 0; x < bpp; x++) out[dst + x] = data[rowOff + x];
      for (let x = bpp; x < stride; x++) out[dst + x] = (data[rowOff + x] - (data[rowOff + x - bpp] >>> 1)) & 0xff;
    } else {
      for (let x = 0; x < bpp; x++) out[dst + x] = (data[rowOff + x] - (data[prevOff + x] >>> 1)) & 0xff;
      for (let x = bpp; x < stride; x++) {
        out[dst + x] = (data[rowOff + x] - ((data[rowOff + x - bpp] + data[prevOff + x]) >>> 1)) & 0xff;
      }
    }
  } else {
    // Paeth (4)
    if (y === 0) {
      for (let x = 0; x < bpp; x++) out[dst + x] = data[rowOff + x];
      for (let x = bpp; x < stride; x++) out[dst + x] = (data[rowOff + x] - data[rowOff + x - bpp]) & 0xff;
    } else {
      for (let x = 0; x < bpp; x++) out[dst + x] = (data[rowOff + x] - data[prevOff + x]) & 0xff;
      for (let x = bpp; x < stride; x++) {
        const a = data[rowOff + x - bpp];
        const b = data[prevOff + x];
        const c = data[prevOff + x - bpp];
        const p = a + b - c;
        const pa = p >= a ? p - a : a - p;
        const pb = p >= b ? p - b : b - p;
        const pc = p >= c ? p - c : c - p;
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        out[dst + x] = (data[rowOff + x] - pr) & 0xff;
      }
    }
  }
}

export function applyFixedFilter(data, width, height, bpp, filterType) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    filterRow(data, y, stride, bpp, filterType, raw, y * (stride + 1));
  }
  return raw;
}

export function applyAdaptiveFilter(data, width, height, bpp, mode) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const scratch = new Uint8Array(stride + 1);
  const bestRow = new Uint8Array(stride + 1);
  const seen = mode === 'distinct' ? new Uint8Array(256) : null;

  for (let y = 0; y < height; y++) {
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRow(data, y, stride, bpp, f, scratch, 0);
      let score = 0;
      if (mode === 'minsum') {
        for (let x = 1; x <= stride; x++) {
          const v = scratch[x];
          score += v < 128 ? v : 256 - v;
        }
      } else if (mode === 'distinct') {
        seen.fill(0);
        let uniq = 0;
        let transitions = 0;
        let prev = scratch[1];
        for (let x = 1; x <= stride; x++) {
          const v = scratch[x];
          if (seen[v] === 0) {
            seen[v] = 1;
            uniq++;
          }
          if (v !== prev) {
            transitions++;
            prev = v;
          }
        }
        score = transitions * 4 + uniq * 16;
      } else {
        // zerorun: maximize consecutive equal bytes (great for flat/text screenshots)
        let runs = 0;
        let nonZero = 0;
        let prev = -1;
        for (let x = 1; x <= stride; x++) {
          const v = scratch[x];
          if (v !== 0) nonZero++;
          if (v !== prev) {
            runs++;
            prev = v;
          }
        }
        score = runs * 3 + nonZero;
      }
      if (score < bestScore) {
        bestScore = score;
        bestRow.set(scratch);
      }
    }
    raw.set(bestRow, y * (stride + 1));
  }
  return raw;
}

/**
 * Horizontal band-adaptive real-zlib filter search:
 * Screenshots have distinct horizontal regions (title bar, toolbar, body, status bar).
 * For each band of `bandHeight` rows, compress all 5 filters with fast zlib (level 4)
 * and pick the filter that produces the smallest actual DEFLATE size for that band.
 */
export function applyBandZlibFilter(data, width, height, bpp, bandHeight) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const raw = new Uint8Array(height * rowLen);
  const bandBuf = new Uint8Array(bandHeight * rowLen);
  const bestBand = new Uint8Array(bandHeight * rowLen);

  for (let y0 = 0; y0 < height; y0 += bandHeight) {
    const rows = Math.min(bandHeight, height - y0);
    const sliceLen = rows * rowLen;
    let bestSize = Infinity;

    for (let f = 0; f < 5; f++) {
      for (let r = 0; r < rows; r++) {
        filterRow(data, y0 + r, stride, bpp, f, bandBuf, r * rowLen);
      }
      const compressed = deflateSync(bandBuf.subarray(0, sliceLen), { level: 4, memLevel: 8 });
      if (compressed.length < bestSize) {
        bestSize = compressed.length;
        bestBand.set(bandBuf.subarray(0, sliceLen), 0);
      }
    }
    raw.set(bestBand.subarray(0, sliceLen), y0 * rowLen);
  }
  return raw;
}

export function compressBestZlib(raw) {
  const strategies = [Z.Z_DEFAULT_STRATEGY, Z.Z_FILTERED, Z.Z_RLE];
  let best = null;
  for (const strategy of strategies) {
    const out = deflateSync(raw, { level: 9, memLevel: 9, strategy });
    if (best === null || out.length < best.length) best = out;
  }
  return best;
}
