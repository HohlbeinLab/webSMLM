# P2 gates: contract 2 runtime and export

Evidence for the gates of `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §9 that belong to sub-project P2, measured on
2026-12-30 on build `v0.13.11-dev · 2026-12-30a`. "Task n report" is `task-n-report.md` in
`.superpowers/sdd/2026-12-18-segmodel-v3-p2-contract2/` (local working notes, not in the repository). A number without a source was measured for
this note. The page tests of the table ran again on the same day, on the same build label, after the fixes of the final review; their counts are the ones given. No file of the kit changed, so its tests were
not repeated.

**All P2 gates pass in Chrome.** Conditions: Windows 10, installed Chrome through Playwright, one test at a time. GPU rows ran, none was skipped: on
`nvidia / ampere`, and the contract-2 GPU test also on the software adapter `google / swiftshader`. The CPU test of contract 2 and G0 also ran in Firefox and WebKit: see "To run elsewhere".

## Gates

Commands run from the repository root. Counts are ok / failed / skipped rows.

| Gate | Command | Result | Counts |
|---|---|---|---|
| G0: contract-1 outputs unchanged | `node tests/cpu/test-segmodel-regression.mjs` (no `--record`) | pass: hashes identical on the main thread and in the workers; GPU maps at most 2.92e-6 from the CPU's (limit 1e-4), labels within gate 2c | 39 / 0 / 0, GPU on nvidia |
| G2a: CPU against PyTorch | `node tests/cpu/test-segmodel-c2.mjs` | pass: fixtures at most 2.68e-7, p99 1.49e-7 (six static) and 2.98e-7, p99 1.19e-7 (`c2-tattn`, three availability cases); limits 1e-4 and 2e-5 | 226 / 0 / 1 for the whole file; the skipped row is the heavy one of G2e, which is off by default |
| G2b: GPU against CPU | `node tests/gpu/test-segmodel-c2-gpu.mjs` | pass: every op, fixture and clip within §4.6; the largest difference in any row is 4.77e-6 on an output map and 8.58e-6 on a feature map; weights in 3 to 12 buffers = in one bit for bit, without a CPU fall-back | 96 / 0 / 0 on nvidia / ampere |
| G2b on the software adapter | `WEBSMLM_TEST_WEBGPU=swiftshader node tests/gpu/test-segmodel-c2-gpu.mjs` | pass: at most 5.19e-6 on an output map and 1.14e-5 on a feature map | 96 / 0 / 0 on google / swiftshader |
| G2c: an unknown op throws | the two contract-2 tests above | pass: loader (R7), `segTileHalo`, `segForwardTile`, `segGpuCacheFor`, `segGpuEncodeTile` each name the op; so does an op whose GPU pipeline is absent | rows "G2c: …" and "refused R7" |
| G2d: the same tiles everywhere | `node tests/cpu/test-segmodel-c2.mjs` | pass: CPU, workers, GPU plan and a GPU run take exactly `segTilePlan(N, tile, halo)` at 100, 512, 513 and 1100 px and three memory budgets; an image of one tile = the single-tile forward bit for bit; `tile_seam` reported below | rows "G2d: …" |
| G2e: no size caps | `WEBSMLM_C2_BIG=1 node tests/cpu/test-segmodel-c2.mjs` | pass, see below | 227 / 0 / 0, 115 s |
| Contract-1 suites | `node tests/cpu/test-segmodel-cpu.mjs` | pass | 129 / 0 / 0 |
| | `node tests/io/test-segmodel-format.mjs` | pass | 85 / 0 / 0 |
| | `node tests/cpu/test-segmodel-parity.mjs` | pass | 22 of 22 table rows ok, 11 of them GPU (nvidia) |
| | `node tests/cpu/test-segmodel-headless.mjs` | pass | 36 / 0 / 0 |
| | `node tests/cpu/test-segmodel-conv-exact.mjs` | pass: bit-exact | 8 / 0 / 0 |
| | `node tests/gpu/test-segmodel-gpu.mjs` | pass | 33 / 0 / 0 on nvidia |
| | `node tests/cpu/test-segmodel-ui.mjs` | pass | 88 / 0 / 0 |
| | `node tests/cpu/test-segmodel-live.mjs` | pass | 84 / 0 / 0 |
| Kit | `python -m unittest discover -s tests` from `tools/segmodel`, run here module by module | pass, except the known version guard: `test_flows` fails one test because Cellpose 4.0.4 is installed and 4.2.1.1 is pinned | 44 modules, 852 tests: 803 passed, 1 failed, 48 skipped |

In PowerShell, set a variable first: `$env:WEBSMLM_C2_BIG='1'; node tests/cpu/test-segmodel-c2.mjs`.

Kit, per module (system Python 3.13, torch 2.13.0+cu126): the modules that test contract 2 all pass, `test_ops` 30, `test_c2fixtures` 24, `test_export` 35, `test_tune` 17. Skipped: `test_synth` 23,
`test_bridge` 13, `test_timelapse` 9 and `test_seeds`, `test_deepbacs_split`, `test_smoke` 1 each. They need the pinned inSiliScope module or a downloaded dataset (DeepBacs, Cas12a), which are not on this PC, and the
smoke test trains a model, so it was switched off with `WEBSMLM_SEGMODEL_SKIP_SMOKE=1`.

**`tile_seam` (G2d).** `c2-mix`, a 160×128 px image, 12 canonical tiles of 64 px with a halo of 16 px, against one tile that holds the image; mean
absolute difference (largest in brackets):

| Image | foreground | distance |
|---|---|---|
| noise, the same statistics in every tile | 2.40e-3 (7.07e-2) | 1.03e-3 (4.32e-2) |
| a dark and a bright half | 4.15e-2 (3.65e-1) | 1.57e-2 (3.71e-1) |

The weights of `c2-mix` are random, so this shows that the seam is real and grows when the tiles have different statistics. It says nothing about a trained model;
P3 measures that on validation scenes. The two rows were added to the test because no command measured the seam.

**No size caps (G2e).** Four checks:
- A 3×3 conv of 1940 → 1940 channels between two 1×1 convs: 33,882,102 parameters, above contract 1's 33,554,432, in a file of 135.5 MB. Load model with its
  self-test took 20.8 s (difference 5.96e-8), one 32 px tile 19.0 s in the workers (4.46e-8 from the closed form of the output). The repeat, with about 3 GB of commit memory left, took 32.3 s and 51.5 s with the same differences. The row was added to the test, off by
  default.
- 300 ops load and run (2.96e-8 from the expected map); 20,000 ops compile in 61 ms. The same 300 ops as contract 1 are refused (R6).
- An oversized activation is refused with the memory message: "the canonical tile of 512 px needs … of working memory; the hard limit here is …" (R13m), at load and at the
  run, before any tile runs.
- A contract-2 file reported as 300 MiB loads; the same size as contract 1 is refused (R0).

**Runs that gave no result.** The first run of G0 ended with `DataCloneError … out of memory` and the first headless run hung for ten minutes ("Target crashed" came
when it was stopped by hand), both while the PC had about 2 GB of commit memory left; run again, on the same files, both passed. The kit's `test_tune_parallel` had one error in the first
pass (Node: `VirtualAlloc failed`) and passed 4 of 4 with 9 GB free; the table counts the repeat. One SwiftShader run was cut off when the browser was closed from outside; it was repeated in full.

## Rulings made during execution

They are current behaviour. The plan's table "P2 rulings" holds them too.

| # | Ruling | Replaces | Why | Pinned by |
|---|---|---|---|---|
| RP4a | The CPU hard budget is `effectiveMemBudgetBytes()` − max(used heap, resident − worker copies) − worker copies. The used heap is the page's, when the browser reports it. Without a heap reading: budget − resident, and a set budget applies then too. | RP4's CPU sentence ("minus the used JS heap and resident bytes") | A 200 MB typed array on the main thread raises Chrome's `usedJSHeapSize` by 200 MB (Task 5 report), so the literal formula counts a cached movie twice. Worker memory is not in the page's figure. | `test-segmodel-c2.mjs`: "worker copies: budget - max(…)", "segForwardCpu refuses that example", "segFreeHeapBytes and segCpuHardBudget without performance.memory" |
| RP6a | A model with a `tattn` over more than 32 frames is not eligible for the GPU (reason `unsupported`, one logged line); the CPU runs it. | nothing, the plan was silent | The availability mask is one `u32`, and WGSL takes shifts modulo 32: frame 33 would silently read a wrong bit. | `test-segmodel-c2-gpu.mjs`: "tattn, 32 frames", "tattn with 33 frames"; `test-segmodel-c2.mjs`: "a tattn over 33 frames still falls back" |
| RP8a | A model of T > 1 frames run on one image through `segmentWithModelCore` (Apply segmentation, live, `analyze()`) runs the clip forward with only the current frame available, on the CPU and on the GPU (`segTileClip()`), with one logged line: Load model and `analyze()` say how many frames the model reads and that it runs with the current one only (`segFramesCaveat()`). | nothing, RP8 keeps the core single-image | It must neither crash nor compute something else without saying so; it is the single-frame equivalence of Review Focus 5. | `test-segmodel-c2.mjs`: "segmentWithModelCore on one image = the [0,0,1] case", "analyze() says once that c2-tattn reads 3 frames …", "Load model says the same once …", "all past frames unavailable = the same model for one frame"; `test-segmodel-c2-gpu.mjs`: "segmentWithModelCore with c2-tattn on one image" |
| RP9a | "Cancelled by the load's epoch" means that a stale self-test result is dropped and the model is not added; the worker finishes its job. | a reading of RP9 and spec §4.7 | It is how the app treats every stale action. | `test-segmodel-c2.mjs`: "a newer action during the self-test: the model is dropped" |
| RP10a | `receptive_halo()` includes `radius·2^l` for a `tattn` at level l. | spec §4.1, "from the convolutional receptive field" (changed there) | The radius is a spatial stencil, and the app uses `tiling.halo` as given: a halo that is too small shows as tile seams. | `tools/segmodel/tests/test_export.py`: `test_receptive_halo_covers_the_radius_of_tattn` |
| RP11 | The self-test image of a contract-2 file fits one canonical tile (each frame: H, W ≤ `tiling.canonical_tile`). The app refuses a larger one (R11, naming both sizes); the kit does not build one. | nothing, spec and kit were silent (added to spec §4.1) | The CPU self-test runs one tile, the GPU's the canonical plan. With statistics over a tile the two differ, and a correct model would fail on the GPU. | `test-segmodel-c2.mjs`: "a 32x32 self-test over a canonical tile of 24" and its neighbours; `test_export.py`: `test_contract_2_selftest_must_fit_the_canonical_tile` |

Behaviour the reviews confirmed where a brief said something else: the OOD feature is a `conv2d` at any level and may be frame-scope, while outputs are `conv2d` at level 0
and clip-scope; the attention scratch of `attn` is min(window, W)·min(window, H) values; the attention sums on the GPU are Kahan-compensated; the scope rules
hold for a one-frame model too; only the key/value/gate tensor of a `tattn` has one slot per frame; the kit requires `ood.feature` to be a `conv2d` for contract 2.

## Facts

- **G2a, "shapes incl. odd sizes and levels"** is met by two checks together: the app against PyTorch on each fixture's self-test image, and the app against independent
  naive loops in the test at 5×7, 1×1, 6×9, 33×17 and 9×2. The kernels are at most 1.18e-7 (`instance_norm`), 5.96e-8 (`attn`) and 5.96e-8 (`tattn`) from the loops; with
  logits in the thousands `tattn` reaches 1.59e-6 (limit there 1e-5).
- **G2b, "weights above one binding".** The repository's rows lower the buffer limit so that small models need 3, 4 and 12 buffers. A model really over the limit (144 MiB in two
  buffers of at most 128 MiB, with residual sums) ran on the GPU without a fall-back and agreed with the CPU to 4.8e-5. That was a scratch measurement (Task 7 report); no command in the
  repository repeats it.
- **Depth without residual sums.** A random 36-layer, 1024-channel conv + `instance_norm` chain without residual adds differed by 5.4e-3 between GPU and CPU. The cause is f32
  rounding amplified by depth, not the chunks: 1 to 36 chunks were bit-equal. Such a model fails the GPU self-test and runs on the CPU with a logged line. This too was a scratch
  measurement (Task 7 report): **the repository holds no command that reproduces the 5.4e-3.**
- **Why the attention sums are compensated.** With a plain f32 sum, a flat 128×128 global window was 2.09e-4 (p99 5.3e-5) off, above the limits of §4.6 (Task 8 report). Compensated: at most
  1.19e-7 in the same rows here.
- **`file://` pages.** On a page opened as `file://`, Chrome's `usedJSHeapSize` is stale: it stayed at 10 MB after a 200 MB allocation, while it followed over http. The hard
  budget then rests on the app's own resident estimate. A figure that is stale the other way, read while a large movie was cached, can refuse a model although the memory is free again;
  raising Total memory budget is the remedy (final review; reasoned, not measured). Source: the controller's ledger (`progress.md` in the same folder), not measured again; the cause is not verified.
- **No work limit.** A global `attn` window costs tokens² and goes out as one GPU dispatch: 16,384 tokens took up to 0.2 s on the NVIDIA GPU (64 channels, one head; Task 8 report) and 9.1 s on
  SwiftShader (the test's small graph). A clip is one submit: a `tattn` with 24,576 tokens per query took 14 ms on the NVIDIA GPU and 8.1 s on SwiftShader.
- **Fixture bytes.** The `producer` string of a fixture holds the torch version: the six static ones say 2.15.0+cu132, `c2-tattn` 2.13.0+cu126 (made on this PC in a scratch folder, only
  its two files were copied in; Task 9 report). Another torch build therefore changes the bytes. Regenerated here with 2.13.0, all tensors of the seven files are equal to the committed ones
  except `selftest.output` of `c2-attn-global` (6e-8), and `c2-tattn` with its cases file is byte-identical.

## From the final review

The review of the whole change (Tasks 5 to 12) found no critical issue and contract 1 untouched. Its fixes are in the numbers above: R11 names the file's own contract and
what that accepts for the tensor; `segTileClip()` throws on a frame of another length than its tile; a several-frame model says that it runs with the current frame only (RP8a);
two GPU rows assert the gate of §4.6 and no more; corrections in the documents. What follows is open.

**For the owner to decide.** Both change what contract 2 outputs or does, so neither is changed here.

1. **The last tile of an axis is not a canonical tile** (spec §4.5, not a mistake of the implementation). `segTilePlan()` ends each axis with a tile that is anywhere from 2·`halo` + 2^D to
   `canonical_tile` wide. A 1024×1024 image at tile 512 and halo 64 gives widths 512, 512 and 256, so five of its nine tiles are not 512×512. For contract 1 this is harmless (tiled = untiled). For
   contract 2 the statistics of `instance_norm` and an `attn` over the whole tile are taken over that smaller tile. The effect is not measured: the `tile_seam` images above have full tiles only.
   Proposed: put the last tile at N − E when N ≥ E, which keeps the cores, gives more halo and adds no tile. It changes contract-2 results, so it has to be decided before P3 trains or publishes a model.
2. **The self-test drop (RP9a) discards a correct model in ordinary use.** `loadSegModel()` reads the epoch when it starts, so any action that raises it before the self-test ends drops the model: a movie
   or CSV load, Localize, a crop, any statement in the terminal. The user is asked to load again, and the second self-test waits behind the first, which still runs in the first worker. A newer action
   does nothing that makes a model invalid, and contract-1 loads have no such check. With today's fixtures the self-test takes milliseconds; with a P3 model it is likely to happen (20.8 s for
   33.9 M parameters). Proposed: remove the drop, let the self-test finish and add the model. It changes the behaviour of Load model.

**Later**, by who decides or where it belongs:

- *Owner, together with RP9a:* a dropped self-test keeps the first worker busy; the steps under "Stopping a stale self-test" do not consider other runs on `pool[0]`.
- *Owner, before P3:* no work limit for an `attn` over the whole tile, and a clip is one submit; the decision needs the token counts of the real model.
- *P3:*
  - loading a contract-2 file that is already loaded repeats the self-test (look in the registry before the pending self-test);
  - R13m and R13w are checked one by one, never as a sum; in `analyze()` the self-test has no `shouldStop`, the worker copies are under-counted, and `resident` lacks the run's own weights;
  - the 1 GiB hard limit on the GPU ignores a memory-constrained device and the memory budget, and `_segGpuCache` is in no budget and not in the Mem readout; the staging buffer is outside
    the check of single buffers; no row ties the GPU arena budget to what is allocated;
  - `segPickTile()` sizes a contract-2 tile as E×E, so a thin image (2000×104 at tile 512) is refused when 512×512 does not fit, although its real tiles of 512×104 would;
  - `WGSL_SEG_INORM` takes every value relative to the channel's first pixel: measure it with an outlier there;
  - no test of the kit reads the committed `c2-tattn` files.
- *P4:* the names `model.selfTest` and `model.selftest` differ in one letter's case; the kit's `_level_channels()` does not validate a `tattn`, the frame count of `make_selftest()` does not come from the
  description, and `describe_model()` cannot set frames; the passes over earlier frames compute the branch of q as well, which only the current frame needs.
- *Mac run:* whether the compensated sums survive that shader compiler ("To run elsewhere").
- *Next documentation pass, test infrastructure:* the kit's README on the environment for `fixtures --contract2`; "webSMLM ships no model" in the documentation; `test-segmodel-headless.mjs` has no time limit;
  two rows of `test-segmodel-c2.mjs` accept only Chrome's and Firefox's wording of a missing function, so the test fails in WebKit;
  `p1-ablation-a1.md` assumes that the dataset of 2.0.0 is reused; no command in the repository runs a model that is really above one binding on the GPU.

**Recommendations of the reviewer:**

- *Before P3 trains:* decide the last-tile rule. Choose `canonical_tile` and the widths together: every single GPU buffer must fit one binding of 128 MiB, so a tensor at level 0 and 512×512 holds at most 128 channels
  (a concat counts whole), and a key/value buffer with slots counts T times; above that the model runs on the CPU only. Treat the halo as a parameter to tune: `receptive_halo()` adds up every op, so a
  deep network at tile 512 can get a halo of about 150 px and a core of about 200 px. Contract 2 has no exactness to protect there; `tile_seam` is the measure.
- *P3's parity gate* should include a GPU run at a full canonical tile. The GPU self-test at load is at most 256 px and cannot see rounding that grows with the pixels per channel or the tokens per window.
- *Before any release with this code:* the two contract-2 tests on a Mac, on a slow integrated GPU, and under Firefox and WebKit (done here for the CPU test, see "To run elsewhere"; the GPU test needs an engine with WebGPU).
- *P4 will meet* `segForwardCpu()` and `segForwardTiled()`, which cut one image (the GPU path throws for a clip over more than one tile), and the feature cache, which needs a way to fill the key/value slots without running
  the frame passes again.
- *Merging the main branch* (51 commits) is the next risk to the contract-1 guarantee: run G0 and `tests/io/test-segmodel-format.mjs` straight after it.

## To run elsewhere

**The work PC** (training environment, Cellpose 4.2.1.1, the big GPU). `python` starts the kit's own training environment where a command goes through `segmodel.py`.

```sh
# the kit's whole test suite, with the parts that could not run here: the smoke test (it trains), the tests that need the
# pinned inSiliScope module or a downloaded dataset, and the comparison with Cellpose
python tools/segmodel/segmodel.py test

# only the comparison with Cellpose, which fails on this PC at its version guard (4.0.4 is installed, 4.2.1.1 is pinned);
# with the python of the kit's training venv, from tools/segmodel
python -m unittest tests.test_flows.AgainstCellpose -v

# trains a 200-step flow model and runs it in the page
node tests/cpu/test-segmodel-flow-e2e.mjs

# regenerate the contract-2 fixtures into a scratch folder and compare c2-tattn (tensors, not bytes: see "Fixture bytes")
python tools/segmodel/segmodel.py fixtures --contract2 --out temp/c2-check
cd tools/segmodel
python -B -c "import sys, numpy as np; from segmodel.export.reader import read_segmodel as r; a, b = r(sys.argv[1]), r(sys.argv[2]); print(a[0]['producer'], '|', b[0]['producer']); print({k: float(np.abs(a[2][k] - b[2][k]).max()) for k in a[2] if not np.array_equal(a[2][k], b[2][k])} or 'all tensors equal')" ../../tests/fixtures/segmodel/c2-tattn.safetensors ../../temp/c2-check/c2-tattn.safetensors
```

- Expected from the comparison: "all tensors equal", or `selftest.output` alone with about 6e-8.
- **G1d of P1**, the ablation of the flow model against 2.0.0: not measured yet; its commands are in `docs/superpowers/notes/p1-ablation-a1.md`. So is everything else that trains or generates
  datasets.
- **The synthetic datasets will be generated again.** Merging release v0.13.10 changed the kit's fingerprint of the camera chain (`sliced_sha256`) from `3441dc7c…` to `c2bfe021…`
  through a comment inside `applySimCameraNoise`. The kit then treats the existing datasets as another dataset. The code, and so the pixels, are identical. (Controller's handover, not
  measured again.) G1d's note still assumes that the dataset of 2.0.0 is reused.

**Firefox and WebKit, done on this PC** for the CPU test of contract 2 and for G0, one test at a time. Counts are ok / failed rows and the `SKIP` lines printed. No engine has WebGPU here, so every GPU row is skipped, not passed.

| Command | Firefox 155.0 | WebKit 26.5 |
|---|---|---|
| `node tests/cpu/test-segmodel-c2.mjs` | 219 / 0, 5 `SKIP` lines | 217 / 2, 5 `SKIP` lines: **the test fails**, on the wording of an error (below) |
| `node tests/cpu/test-segmodel-regression.mjs` (G0) | 30 / 0, 1 `SKIP` line | 30 / 0, 1 `SKIP` line |

- **G0 holds in both**: the hashes of the maps and labels are those of the oracle, which was recorded in Chrome.
- **The two rows that fail in WebKit** are "a worker source without …: the ping fails naming the missing one" and "such a pool does not start, and the log names the helper". They look for "segAct is not defined"; WebKit says
  "Can't find variable: segAct". The page does what the rows want, the ping fails and names the helper; only the expected text is Chrome's and Firefox's. Neither row belongs to the final fixes, so the test was left as it is.
- **One row failed once in WebKit and is not explained:** "G2d: the workers are given exactly those tiles", for a 513 px image at two of the three memory budgets, in the first of four runs. It passed in the three others; the third of the four ended later with
  "Target crashed", with about 2.5 GB of commit memory left, and gave no result. A scratch script that compares every pixel of every tile given to the workers found no difference in 72 runs, on this page and on the page before the fixes.
- **Not the pinned browsers.** The Playwright of `tools/` (1.62.1) asks for its revisions firefox-1538 and webkit-2336, which are not installed here: as written, the commands stop with "Executable doesn't exist". The runs above used the installed firefox-1543 and
  webkit-2359 through a small preload file that is not in the repository. To repeat them with the pinned ones: `npx playwright install firefox webkit` in `tools/` (a download), then set `WEBSMLM_BROWSER=firefox` or `webkit` in front of the command.

**A Mac (Apple GPU, Metal)**, once:

```sh
node tests/gpu/test-segmodel-c2-gpu.mjs
```

The compensated sums in `WGSL_SEG_ATTN`, `WGSL_SEG_TATTN` and `WGSL_SEG_INORM` hold only if the shader compiler does not reorder them. The rows that would show it: "attn, one window of 16,384
tokens", "tattn, 24,576 tokens a query" and "instance_norm's sums on the two flat 512x512 fields". The last one is a measurement: it passes within the gate of 1e-4 and prints a `WARNING` line above 5e-6 (here 1.19e-7 on
the NVIDIA GPU and 9.54e-7 on SwiftShader).

**A PC with a slow integrated GPU**: the same command, for the driver's watchdog (Windows resets a GPU that is busy for about 2 s with one job). Watch the first two of these rows and the adapter in the first line of
the output.

**The main branch was merged again after these gates were recorded** (release v0.14.3, 51 commits past v0.13.10; build
`v0.14.4-dev · 2026-12-30b`, changelog row "0.14.4 (unreleased)"). Main had changed the segmentation workers (they give their
memory back; the workers' copies are counted per worker), so `segWorkerCopyBytes()` now counts per worker the larger of the
model asked for and the one the worker holds. On the merged tree, Chrome: 38 suites pass, among them the regression
oracle 39 rows, `test-segmodel-c2` 226, `test-segmodel-c2-gpu` 96 (NVIDIA), and main's `test-worker-jobs`,
`test-button-states`, `test-cell-column`, `test-resident-bytes` and `test-fit-parity`. Not repeated after the merge: the
SwiftShader, Firefox and WebKit runs, the heavy row and the kit's tests.

## Open decisions for the owner

| Decision taken | To reverse it |
|---|---|
| The last tile of an axis may be narrower than the canonical tile (spec §4.5). **Decide before P3 trains or publishes a model** ("From the final review", 1) | end `segCanonicalPlan()`'s plan with a tile at N − E when N ≥ E; `segTilePlan()` stays as it is for contract 1. The G2d rows of `test-segmodel-c2.mjs` hold the present rule |
| RP4a: the larger of used heap and resident estimate | in `segCpuHardBudget()`, subtract both the used heap and `resident` |
| RP6a: at most 32 frames on the GPU | give the mask in `WGSL_SEG_TATTN` more `u32` words and raise `SEG_GPU_MAX_FRAMES` |
| RP8a: a several-frame model on one image runs with the current frame alone. Kept, with one logged line at Load model and in `analyze()` | throw in `segmentWithModelCore()` when `model.frames.count > 1` |
| RP9a: a stale self-test is dropped, not stopped. The reviewer recommends removing the drop: let the self-test finish and add the model ("From the final review", 2) | to remove the drop, delete the checks of `stale()` in `loadSegModel()`; to stop the self-test instead, interrupt the wait for it and restart its worker: the steps are in the last row |
| RP10a: the `radius` of a `tattn` counts into the halo | remove the `tattn` branch in `receptive_halo()` (`export/cases.py`) |
| RP11: the self-test fits one canonical tile | remove the check in `segCheckTensorShapes()` and `check_selftest_size()` in the kit |
| No limit on the work of a global `attn` window or of a clip in one submit (decide before P3) | refuse a token count in `segGpuAttnProblem()`, or give each pass of a clip its own submit in `segGpuEncodeTile()` |
| A dropped self-test leaves its worker busy until it ends | in `loadSegModel()`, end the wait first, then restart the worker (steps below); the restart alone saves nothing, because the stale branch runs only when the self-test has finished |

**Stopping a stale self-test (RP9a).** `loadSegModel()` waits in `await workerTest(…)` until the worker is done, and only then looks at the epoch. Three steps, in this order:
1. Race that wait against the epoch: check `stale()` every 50 ms or so (`newEpoch()` only counts, it tells nobody), and let the first stale check end the wait once, with null. Clear the timer when the self-test
   ends first.
2. In the stale branch that follows, call `terminate()` on `pool[0]` and reject its open requests in `_segChannel.pending`. A terminated worker never answers, so a run that waits for it would hang. Not before step 1 has
   ended the wait: the rejection would end the load as "failed" instead of "not added".
3. Put a new worker in its place in the pool, started with `startWorkers()` and wired as in `getSegWorkerPool()`.

Without a worker pool nothing has to change: `segLocalSelfTest()` already stops at the next op. Tried on a scratch copy of the page, with a self-test of about 10 s and a newer action 0.3 s after its start: the load
ends after about 60 ms instead of 9.6 s, the next model loads and runs in all workers with the same bits as on the main thread, and no request stays open (three runs of three). Restarting the worker in the stale branch without step 1
took 9.5 s. The scratch script is not in the repository.
