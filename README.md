# PNG Squeeze — smallest lossless PNG for 1280×720 RGBA screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/thanhlamqn/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/thanhlamqn/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for make.fun's `png-squeeze-01-run-20261127` bounty: squeeze a 1280×720 RGBA
screenshot into the smallest valid PNG, losslessly — every pixel's R, G, B and A
decodes exactly, including fully transparent pixels' colours.

## How it works

Pure Node stdlib (`node:zlib`, `node:fs`), no dependencies. Per image:

1. Decode the stored input PNG to RGBA.
2. Try every lossless form the checker accepts: palette (type 3) when the image
   holds at most 256 colours, grey / grey+alpha / RGB / RGBA with a tRNS key
   when the image's only non-opaque pixels share one value. Palette entries are
   tried in count order and luminance order (transparent entries first, so tRNS
   stays short).
3. For each form, try filter choices per row: every fixed filter, the
   minimum-sum heuristic and the fewest-distinct-pairs heuristic. Where a
   per-row adaptive filter wins, refine it by brute force: each row's filter is
   chosen by the real level-4 deflate cost of the previous 32 KiB plus the
   candidate row.
4. Screen every (form, filter) pair with zlib level 6, then re-deflate the
   winner several ways and keep the smallest file: zlib level 9 (memLevel 8 and
   6, default and filtered strategies), plus a custom optimal-parse deflate
   (hash-chain match search, lazy matching, dynamic-programming optimal parsing
   over length-code buckets, length-limited Huffman via package-merge), which
   beats zlib level 9 by several percent on these screenshots.

Everything is deterministic: no clock, no randomness, no environment-dependent
iteration order (all sorts have total tie-breaks), and the deflate's work is
bounded by the input size, never by time.

## Run it

```sh
node /bot/main.ts
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`, or `/input` and `/output` by
default. One run answers all 8 instances.

Local practice grade: 725,777 vs the house baseline 420,399.
