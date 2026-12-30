# P2 gates: contract 2 runtime and export

Evidence for the gates of `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §9 that belong to sub-project P2, measured on
2026-12-30 on build `v0.13.11-dev · 2026-12-30a`. "Task n report" is `task-n-report.md` in
`.superpowers/sdd/2026-12-18-segmodel-v3-p2-contract2/` (local working notes, not in the repository). A number without a source was measured for
this note.

**All P2 gates pass.** Conditions: Windows 10, installed Chrome through Playwright, one test at a time. GPU rows ran, none was skipped: on
`nvidia / ampere`, and the contract-2 GPU test also on the software adapter `google / swiftshader`. Firefox and WebKit were not run.

## Gates

Commands run from the repository root. Counts are ok / failed / skipped rows.

| Gate | Command | Result | Counts |
|---|---|---|---|
| G0: contract-1 outputs unchanged | `node tests/cpu/test-segmodel-regression.mjs` (no `--record`) | pass: hashes identical on the main thread and in the workers; GPU maps at most 2.92e-6 from the CPU's (limit 1e-4), labels within gate 2c | 39 / 0 / 0, GPU on nvidia |
| G2a: CPU against PyTorch | `node tests/cpu/test-segmodel-c2.mjs` | pass: fixtures at most 2.68e-7, p99 1.49e-7 (six static) and 2.98e-7, p99 1.19e-7 (`c2-tattn`, three availability cases); limits 1e-4 and 2e-5 | 208 / 0 / 0 for the whole file (209 with the heavy G2e row) |
| G2b: GPU against CPU | `node tests/gpu/test-segmodel-c2-gpu.mjs` | pass: every op, fixture and clip within §4.6; the largest difference in any row is 4.77e-6 on an output map and 8.58e-6 on a feature map; weights in 3 to 12 buffers = in one bit for bit, without a CPU fall-back | 95 / 0 / 0 on nvidia / ampere |
| G2b on the software adapter | `WEBSMLM_TEST_WEBGPU=swiftshader node tests/gpu/test-segmodel-c2-gpu.mjs` | pass: at most 5.19e-6 on an output map and 1.14e-5 on a feature map | 95 / 0 / 0 on google / swiftshader |
| G2c: an unknown op throws | the two contract-2 tests above | pass: loader (R7), `segTileHalo`, `segForwardTile`, `segGpuCacheFor`, `segGpuEncodeTile` each name the op; so does an op whose GPU pipeline is absent | rows "G2c: …" and "refused R7" |
| G2d: the same tiles everywhere | `node tests/cpu/test-segmodel-c2.mjs` | pass: CPU, workers, GPU plan and a GPU run take exactly `segTilePlan(N, tile, halo)` at 100, 512, 513 and 1100 px and three memory budgets; an image of one tile = the single-tile forward bit for bit; `tile_seam` reported below | rows "G2d: …" |
| G2e: no size caps | `WEBSMLM_C2_BIG=1 node tests/cpu/test-segmodel-c2.mjs` | pass, see below | 209 / 0 / 0, 56.5 s |
| Contract-1 suites | `node tests/cpu/test-segmodel-cpu.mjs` | pass | 129 / 0 / 0 |
| | `node tests/io/test-segmodel-format.mjs` | pass | 85 / 0 / 0 |
| | `node tests/cpu/test-segmodel-parity.mjs` | pass | 22 of 22 table rows ok, 11 of them GPU (nvidia) |
| | `node tests/cpu/test-segmodel-headless.mjs` | pass | 36 / 0 / 0 |
| | `node tests/cpu/test-segmodel-conv-exact.mjs` | pass: bit-exact | 8 / 0 / 0 |
| | `node tests/gpu/test-segmodel-gpu.mjs` | pass | 33 / 0 / 0 on nvidia |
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
  self-test took 20.8 s (difference 5.96e-8), one 32 px tile 19.0 s in the workers (4.46e-8 from the closed form of the output). The row was added to the test, off by
  default.
- 300 ops load and run (2.96e-8 from the expected map); 20,000 ops compile in 61 ms. The same 300 ops as contract 1 are refused (R6).
- An oversized activation is refused with the memory message: "the canonical tile of 512 px needs … of working memory; the hard limit here is …" (R13m), at load and at the
  run, before any tile runs.
- A contract-2 file reported as 300 MiB loads; the same size as contract 1 is refused (R0).

**Runs that gave no result.** The first run of G0 ended with `DataCloneError … out of memory` and the first headless run with one failed row and a crashed page, both
while the PC had about 2 GB of commit memory left; run again, on the same files, both passed. The kit's `test_tune_parallel` had one error in the first
pass (Node: `VirtualAlloc failed`) and passed 4 of 4 with 9 GB free; the table counts the repeat. One SwiftShader run was cut off when the browser was closed from outside; it was repeated in full.

## Rulings made during execution

They are current behaviour. The plan's table "P2 rulings" holds them too.

| # | Ruling | Replaces | Why | Pinned by |
|---|---|---|---|---|
| RP4a | The CPU hard budget is `effectiveMemBudgetBytes()` − max(used heap, resident − worker copies) − worker copies. The used heap is the page's, when the browser reports it. Without a heap reading: budget − resident, and a set budget applies then too. | RP4's CPU sentence ("minus the used JS heap and resident bytes") | A 200 MB typed array on the main thread raises Chrome's `usedJSHeapSize` by 200 MB (Task 5 report), so the literal formula counts a cached movie twice. Worker memory is not in the page's figure. | `test-segmodel-c2.mjs`: "worker copies: budget - max(…)", "segForwardCpu refuses that example", "segFreeHeapBytes and segCpuHardBudget without performance.memory" |
| RP6a | A model with a `tattn` over more than 32 frames is not eligible for the GPU (reason `unsupported`, one logged line); the CPU runs it. | nothing, the plan was silent | The availability mask is one `u32`, and WGSL takes shifts modulo 32: frame 33 would silently read a wrong bit. | `test-segmodel-c2-gpu.mjs`: "tattn, 32 frames", "tattn with 33 frames"; `test-segmodel-c2.mjs`: "a tattn over 33 frames still falls back" |
| RP8a | A model of T > 1 frames run on one image through `segmentWithModelCore` (Apply segmentation, live, `analyze()`) runs the clip forward with only the current frame available, on the CPU and on the GPU (`segTileClip()`). | nothing, RP8 keeps the core single-image | It must neither crash nor compute something else without saying so; it is the single-frame equivalence of Review Focus 5. | `test-segmodel-c2.mjs`: "segmentWithModelCore on one image = the [0,0,1] case", "all past frames unavailable = the same model for one frame"; `test-segmodel-c2-gpu.mjs`: "segmentWithModelCore with c2-tattn on one image" |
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
  budget then rests on the app's own resident estimate. Source: the controller's ledger (`progress.md` in the same folder), not measured again; the cause is not verified.
- **No work limit.** A global `attn` window costs tokens² and goes out as one GPU dispatch: 16,384 tokens took up to 0.2 s on the NVIDIA GPU (64 channels, one head; Task 8 report) and 9.1 s on
  SwiftShader (the test's small graph). A clip is one submit: a `tattn` with 24,576 tokens per query took 14 ms on the NVIDIA GPU and 8.1 s on SwiftShader.
- **Fixture bytes.** The `producer` string of a fixture holds the torch version: the six static ones say 2.15.0+cu132, `c2-tattn` 2.13.0+cu126 (made on this PC in a scratch folder, only
  its two files were copied in; Task 9 report). Another torch build therefore changes the bytes. Regenerated here with 2.13.0, all tensors of the seven files are equal to the committed ones
  except `selftest.output` of `c2-attn-global` (6e-8), and `c2-tattn` with its cases file is byte-identical.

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

**A Mac (Apple GPU, Metal)**, once:

```sh
node tests/gpu/test-segmodel-c2-gpu.mjs
```

The compensated sums in `WGSL_SEG_ATTN`, `WGSL_SEG_TATTN` and `WGSL_SEG_INORM` hold only if the shader compiler does not reorder them. The rows that would show it: "attn, one window of 16,384
tokens", "tattn, 24,576 tokens a query" and "instance_norm's sums are compensated".

**A PC with a slow integrated GPU**: the same command, for the driver's watchdog (Windows resets a GPU that is busy for about 2 s with one job). Watch the first two of these rows and the adapter in the first line of
the output.

**To do later: merge the main branch again.** It is at release v0.14.3, 51 commits past the merged v0.13.10. That is a separate step. The dev label `v0.13.11-dev` and the
changelog row "0.13.11 (unreleased)" get their new number then.

## Open decisions for the owner

| Decision taken | To reverse it |
|---|---|
| RP4a: the larger of used heap and resident estimate | in `segCpuHardBudget()`, subtract both the used heap and `resident` |
| RP6a: at most 32 frames on the GPU | give the mask in `WGSL_SEG_TATTN` more `u32` words and raise `SEG_GPU_MAX_FRAMES` |
| RP8a: a several-frame model on one image runs with the current frame alone | throw in `segmentWithModelCore()` when `model.frames.count > 1` |
| RP9a: a stale self-test is dropped, not stopped | interrupt the wait for it and restart its worker: the steps are in the last row |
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
