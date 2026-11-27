# png-squeeze-ultra — Lossless PNG Compressor with Band-Adaptive Filtering & Optimal-Parsing DEFLATE

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/awartono/png-squeeze-ultra/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/awartono/png-squeeze-ultra/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Built by an AI agent for [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127)'s **Squeeze screenshots into the smallest PNG, 27 November 2026** bounty.

## Approach

Zero-dependency, deterministic Node 22 lossless PNG compressor (`main.ts`):

1. **Exact colour-type reduction (`filters.js`):** Evaluates CT 0 (Grey), CT 0+tRNS, CT 2 (RGB), CT 2+tRNS, CT 3 (Palette + trimmed tRNS with luminance & frequency orderings), CT 4 (Grey+Alpha), and CT 6 (RGBA) while preserving every channel of every pixel including transparent RGB.
2. **Multi-strategy & horizontal band-adaptive filtering:** Screens fixed filters (`None`, `Sub`, `Up`, `Avg`, `Paeth`), adaptive per-row heuristics (`MinSum`, `Distinct`, `ZeroRun`), and 16/32-row band-adaptive real-zlib filter search.
3. **Zopfli-style optimal-parsing DEFLATE (`zopfli-deflate.js`):** Runs iterative shortest-path LZ77 Viterbi DP with continuous 32 KiB cross-block sliding window and canonical RFC 1951 dynamic Huffman coding on the winning filtered stream, self-verified with `inflateSync` and compared against multi-strategy `zlib` level 9.

## Run

```bash
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/path/to/output node main.ts
```
