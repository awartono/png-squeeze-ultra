import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  applyAdaptiveFilter,
  applyBandZlibFilter,
  applyFixedFilter,
  buildColorCandidates,
  compressBestZlib,
} from './filters.js';
import { decodeRgbaPng, encodePng } from './png-io.js';
import { zopfliZlib } from './zopfli-deflate.js';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function squeezeOne(inputBytes) {
  const { width, height, rgba } = decodeRgbaPng(inputBytes);
  const colorCandidates = buildColorCandidates(rgba, width, height);

  let bestPng = null;
  let bestCandidateRaw = null;
  let bestCandidateMeta = null;
  let bestZlibIdat = null;

  // Stage 1: Fast level-4 screening over all colour & filter candidates
  for (const cand of colorCandidates) {
    const { colorType, bpp, data, plte, trns } = cand;
    const overhead = (plte ? 12 + plte.length : 0) + (trns ? 12 + trns.length : 0);

    const filteredStreams = [
      applyFixedFilter(data, width, height, bpp, 0),
      applyFixedFilter(data, width, height, bpp, 1),
      applyFixedFilter(data, width, height, bpp, 2),
      applyFixedFilter(data, width, height, bpp, 3),
      applyFixedFilter(data, width, height, bpp, 4),
      applyAdaptiveFilter(data, width, height, bpp, 'minsum'),
      applyAdaptiveFilter(data, width, height, bpp, 'distinct'),
      applyAdaptiveFilter(data, width, height, bpp, 'zerorun'),
      applyBandZlibFilter(data, width, height, bpp, 16),
      applyBandZlibFilter(data, width, height, bpp, 32),
    ];

    const ranked = filteredStreams
      .map((raw) => {
        const d1 = deflateSync(raw, { level: 4, memLevel: 8 }).length;
        return { raw, est: d1 };
      })
      .sort((a, b) => a.est - b.est);

    // Stage 2: Full level-9 multi-strategy zlib on top 3 streams (catches Z_RLE / Z_FILTERED winners)
    for (let k = 0; k < Math.min(3, ranked.length); k++) {
      const raw = ranked[k].raw;
      const idat = compressBestZlib(raw);
      const totalEst = overhead + idat.length + 57;
      if (bestZlibIdat === null || totalEst < bestZlibIdat.totalEst) {
        bestZlibIdat = { idat, totalEst };
        bestCandidateRaw = raw;
        bestCandidateMeta = { width, height, colorType, plte, trns };
      }
    }
  }

  let finalIdat = bestZlibIdat.idat;

  // Stage 3: Optimal-parsing Zopfli-style DEFLATE with continuous 32 KiB cross-block sliding window
  try {
    const optIdat = zopfliZlib(bestCandidateRaw, 5, 262144);
    if (optIdat.length < finalIdat.length) {
      finalIdat = optIdat;
    }
  } catch {
    // Fallback safely to zlib best
  }

  bestPng = encodePng({ ...bestCandidateMeta, idat: finalIdat });
  return bestPng;
}

const ids = readdirSync(INPUT_DIR)
  .filter((name) => /^i\d+$/.test(name))
  .sort();

for (const id of ids) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const inputBytes = readFileSync(inPath);
  const squeezed = squeezeOne(inputBytes);
  writeFileSync(join(outDir, 'image.png'), squeezed);
}
