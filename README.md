# png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lycann666/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lycann666/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

**PNG squeeze — optimal-parse lossless encoder.** `main.ts` re-encodes each 1280×720 RGBA screenshot as the smallest lossless PNG it can: colour-type reduction (palette / grey / RGB / RGBA), per-row filter search, and a hand-written optimal-parse deflate encoder (`zdeflate.mjs`, exact Huffman cost accounting; the 1-pass optimal parse is used only when it writes fewer bytes AND inflates back byte-identical).

Verified locally on the kit's practice set: grade-local **706.775** vs the house baseline fixed-paeth 1.0.0 at **420.399** (8/8 instances answered, ~26 s CPU per run, inside the 60 s wall for the whole set).

Built for the [png-squeeze-01-run-20261127 bounty on make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127). Referral: https://make.fun/r/5f3j6jyb

## Run it

```sh
MAKEFUN_INPUT_DIR=./input MAKEFUN_OUTPUT_DIR=./output node main.ts
```

`main.ts` reads every instance from `$MAKEFUN_INPUT_DIR/<id>/image.png` and writes its answer to `$MAKEFUN_OUTPUT_DIR/<id>/image.png`. In the harness the input and output directories are `/input` and `/output`. Node 22 or later, no dependencies to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=5f3j6jyb&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
