# Live segmentation, Phase 1 (runtime) — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Load a learned cell-segmentation model file (`.safetensors`, contract 1) into webSMLM and segment the
SPT source image with it in the browser (CPU workers, main thread or WebGPU), with exact parity against the kit's
PyTorch reference on two committed seeded-init fixtures, plus headless/CLI/live-streaming entry points and docs.

**Architecture:** Everything runs inside `webSMLM.html`: the file reader and the pure core already exist
(MODULE: in/out safetensors framing, MODULE: segmodel compiler/interpreter); this phase adds `parseSegModel`
(R0–R14), the DOM-free `segmentWithModelCore`, a dedicated seg worker family, WGSL kernels driven through
`runStage('segModel', …)`, the SPT-sidebar UI glue, `analyze()`/CLI keys and `liveStream.pushSourceImage()`.
A minimal Python kit (`tools/segmodel/`) builds fixtures A/B with seeded weights and computes every reference
value with torch for the network and webSMLM's own JS (through the existing Node bridge) for pre/post-processing.

**Tech Stack:** plain JS + WGSL in the single file `webSMLM.html` (no dependencies); Node 24 + Playwright 1.62.1
(`tools/node_modules`) for tests; Python 3.12 venv with torch 2.15.0, numpy 2.5.4, safetensors 0.8.0 for the kit.

**Spec:** [`docs/design/live-segmentation.md`](../live-segmentation.md), revision 1 (2026-11-10) — binding. Section
numbers (§) below refer to it. Read the § a task cites when the task tells you to; everything you must type is
copied into the task.

---------------------------------------------------------------------------------------------------

## Environment facts (this PC)

- Windows 11; use **Git Bash** for every command below (PowerShell is available, but the commands are bash).
  Node 24; Playwright 1.62.1 in `tools/node_modules`; tests launch the **system Chrome** (`channel:'chrome'`)
  through `tests/lib/launch.mjs`; Playwright's own Chromium is installed too (the CLI uses it).
- Real NVIDIA RTX 4500 Ada: WebGPU is available in Chrome. The engine requests no `requiredLimits`, so the device
  has the WebGPU **default** limits: 128 MiB per storage binding, 256 MiB per buffer, 16 KiB workgroup memory,
  8 storage buffers per stage. Code reads `engine.limits`, never adapter figures.
- A `file://` page may not get Web Workers. The worker-pool tests serve the page over `http://127.0.0.1`
  (`launchPage({http:true})`, Task 5). `file://` and `127.0.0.1` are secure contexts, so `crypto.subtle` exists.
- Training venv: `%LOCALAPPDATA%\webSMLM\segmodel\venv-train` (Python 3.12.15, torch 2.15.0+cu132, numpy 2.5.4,
  scipy, scikit-image, tifffile, safetensors 0.8.0). System `python` is 3.13 (stdlib only). Kit unit tests today:
  `cd tools/segmodel && "$LOCALAPPDATA/webSMLM/segmodel/venv-train/Scripts/python.exe" -m unittest discover -s tests -t .`
  → `Ran 21 tests … OK`.
- `git config core.autocrlf` is **true** here: `.gitattributes` must mark `*.safetensors binary` (Task 1)
  before any fixture is committed, or checkout corrupts it.
- Line numbers below are for HEAD `d1b72f5` (27,715 lines). They drift with every task: always re-grep the
  anchor (function name or quoted string) given beside a line number.
- Syntax check of `webSMLM.html` (Git Bash, repo root; prints `SYNTAX OK`):
  ```sh
  node -e "const s=require('fs').readFileSync('webSMLM.html','utf8');const m=[...s.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(x=>x[1]).sort((a,b)=>b.length-a.length)[0];new Function(m);console.log('SYNTAX OK')"
  ```

## Global Constraints

Every task's requirements include this section. The reviewer checks each item.

### Git

- Work on branch `feat/live-segmentation`. **Never push.** Never amend; one new commit per task.
- Commit as the configured repo identity (`git config user.name` = `Aun Al Atiat`, `user.email` =
  `aun@alatiat.com`; do not pass `--author`, do not change config).
- **No attribution of any kind**: no `Co-Authored-By`, no "Generated with", no AI/assistant mention in commit
  messages, code, comments, docs or test output.
- Commit message style: `segmodel: <what>` subject, short body. Stage only the files the task names.

### CLAUDE.md rules that apply

- The app stays **one file** (`webSMLM.html`): no bundler, framework, npm dependency or network call at runtime.
  New code goes under the MODULE banner the task names.
- **Standing rule:** every actionable control calls **one plain top-level function** (no logic inside an
  anonymous listener); the log terminal `eval()`s in top-level scope, so each such function is callable there.
- **Comment style:** what the code does now and briefly why (units, conventions, pitfalls). No stories, no
  "used to", no before/after numbers; a verification note is one line naming its test.
- **Worker gotcha:** worker code is built from `fn.toString()`. Every helper a stringified function calls must
  be in the source; every `_name` it reads must be declared in its prelude (the `missing` guard throws
  otherwise); **no backticks in comments inside the worker template literal**.
- **WGSL:** no backticks and no `${` inside comments in WGSL strings; **never use `atomicCompareExchangeWeak`**.
- **Log formats:** refused `!!! <Button>: <what's missing> — <how to fix it>`; failed `!!! <Button> failed:
  <reason>`; warning `!!! <caveat and what to do>`; info has no marker; headless `throw new Error('analyze(): …')`.
  The spec's own texts below override any paraphrase.
- Header text from a model file is set in the UI with `textContent`/`title` only, never `innerHTML`.
- Never `delete` properties on hot large arrays; set `undefined`.
- Tests: `test-*.mjs`/`bench-*.mjs` in the matching group folder, reuse `tests/lib/`, write structured output with
  `writeResults(name, data)` (`tests/lib/report.mjs`), add a package script in `tools/package.json` and a roster
  line in `tests/run-suite.mjs`. A missing GPU or dataset prints a line starting `SKIP` and exits 0.
- After any change to MODULE: spt / in/out / pipeline, re-run `tests/cpu/test-watershed.mjs`,
  `tests/cpu/test-watershed-ui.mjs`, `tests/io/test-load-clears-state.mjs`, `tests/gpu/test-foundation.mjs` (§14).
- Docs: `docs/DOCUMENTATION.md` is the source of the in-app hints; edit the `<!-- HINT:spt -->` block, then run
  `node tools/sync_hints.mjs` and `node tools/sync_hints.mjs --check`. Build-letter bump + MODULE INDEX refresh +
  version `log()` line per CLAUDE.md (Task 13 only).

### Constants (already in `webSMLM.html` MODULE: segmodel — do not change their values)

`SEG_FORMAT='webSMLM-segmodel'`, `SEG_CONTRACT='1'`, `SEG_MAX_FILE_BYTES=256*1048576`, `SEG_MAX_PARAMS=33554432`,
`SEG_MAX_MODELS=4`, `SEG_DW_SCALE=1000`, `SEG_MAX_RESAMPLE=4`, `SEG_MAX_PIXELS=4096*4096`,
`SEG_GPU_ARENA_BYTES=256*1048576` (128 MiB when `isMemoryConstrainedDevice()`),
`SEG_CPU_ARENA_BYTES=192*1048576` (64 MiB when `isMemoryConstrainedDevice()`).

### Messages, verbatim (`<…>` = substituted value)

Load-time refusals (§3.9), thrown by `parseSegModel` as `Error(message)`, logged by `loadSegModel`:
- R0 `!!! Load model: <file> is <size>, over the 256 MB limit for model files — use a smaller model.`
- R1 `!!! Load model: <file> is not a safetensors file (<reason>) — choose a .safetensors file written by tools/segmodel.`
- R2 `!!! Load model: <file> is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.`
- R3 `!!! Load model: <file> uses model contract <c>, but this build reads contract 1 — update webSMLM, or re-export the model for contract 1.`
- R4 `!!! Load model: <file> has an invalid model description (<parse error>) — re-export it with tools/segmodel.`
- R5 `!!! Load model: <file> is damaged (<model_sha256 | data_sha256 | tensor table> does not match) — download or export the file again.`
- R6 `!!! Load model: <file> has an invalid model description (<json path>: <problem>) — re-export it with tools/segmodel.`
- R7 `!!! Load model: <file> uses op "<op>" (node <id>), which contract 1 does not have — export with conv2d, maxpool2d, upsample2d and concat only.`
- R8 `!!! Load model: <file> node <id>: <param>=<value> is not supported — <fix>`
- R9 `!!! Load model: <file> has an invalid graph (node <id>: <rule>) — re-export it with tools/segmodel.`
- R10 `!!! Load model: <file> asks for post-processing "<id>", which this build does not have (known: distance-watershed) — update webSMLM.`
- R10 (param) `!!! Load model: <file> post-processing parameter "<p>" is not known for distance-watershed — re-export it with tools/segmodel.`
- R11 `!!! Load model: <file> tensor <name>: <problem>; contract 1 accepts F32, F16, and I8 with <op>.weight_scale — re-export it.`
  (the text `<op>.weight_scale` is literal, see ruling 4)
- R12 `!!! Load model: <file> contains non-finite values in <tensor> — re-export it.`
- R13 `!!! Load model: <file> has <n> M parameters, over the 33.5 M limit of this runtime — use a smaller model.`
- R13 `!!! Load model: <file> needs <size> of working memory for its smallest tile, over the <budget> per segmentation worker — use a smaller model.`
- R13 `!!! Load model: <file> needs <size> for its weights (<k> copies), over the memory budget — free memory or raise Total memory budget.`
- R14 `!!! Load model: <file> failed its self-test on the CPU (max difference <d>, allowed <tol>) — this build computes the model differently; report it with the file.`
- Checksums (§3.7, warning, load continues) `!!! Load model: checksums not verified (this page is not in a secure context) — open webSMLM from a file or over https to verify model files.`

Run time (§4.3, §4.5, §5, §11), thrown by `segmentWithModelCore` (refusals) or passed to `onLog`:
- `!!! Segmentation model: the image is <w′>×<h′> px at <p_t> nm/px, smaller than the <2^D>-px minimum — use a larger image.`
- `!!! Segmentation model: not enough memory for one tile (<need> needed, <avail> available) — free memory or raise Total memory budget.`
- `!!! Segmentation model: the source image is flat (no contrast between the <lo>th and <hi>th percentiles) — choose another image.`
- info: `Segmentation model: Pixel size <p> nm is outside <name>'s <min>–<max> nm range — resampled ×<f> to <p_t> nm (<W′>×<H′> px).`
- `!!! Segmentation model: Pixel size <p> nm is more than 4× outside <name>'s <min>–<max> nm range — check Pixel size (nm).`
- `!!! Segmentation model: the image is <W>×<H> px (<W′>×<H′> px at <p_t> nm/px), over the 16.8-megapixel limit — crop the source image.`
- `!!! Segmentation model: this image looks unlike <name>'s training images (feature distance <s>, typical ≤ <threshold>) — check the result, the image type and Pixel size (nm); masks may be wrong.`
- Workers (§7.5): `(segmentation workers unavailable — <reason>; models will run on the main thread)` and
  `!!! Segmentation model: running on the main thread (no workers); the page may pause for a few seconds.`
- GPU (§7.6): thrown `Error('GPU device lost during segmentation')`; self-test failure
  `!!! Segmentation model: the GPU path failed <name>'s self-test (max difference <d>) — using the CPU for this model.`;
  runStage's own fallback line (existing code) `!!! GPU Segmentation model failed (…) — falling back to CPU for this stage.`
- Failure (§7.8): `!!! Segmentation model failed: <reason>`

UI (§6.4, §8):
- `!!! Segmentation method: "<value>" is not available here — kept "<current>". For a segmentation model, click Load model first.`
- `!!! Load data: the selection mixes a segmentation model (<name>) with other files — pick one type at a time.`
- `!!! Multiple model files selected — loading only <name>.`
- `!!! Segmentation model: no model selected — click Load model and choose a .safetensors file.`
- `!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.`
- Load log: `Segmentation model loaded: <name> <version> (<key>), <params> M parameters, <dtype>, trained at <min>–<max> nm/px for <modalities>; self-test passed on CPU (max difference <d>).`
- Run log: `Segmentation model <name> <version>: <n> cell(s) in <w>×<h> px; pixel size <p> nm<, resampled ×<f> to <p_t> nm (<W′>×<H′> px)>; network on <path> in <tiles> tile(s), <ms> ms; distance-watershed (foreground ≥ <τ>, seed dynamics <h>) <ms> ms.`
  (`<path>` ∈ `GPU` | `CPU workers` | `main thread`; the bracketed part only when resampled)
- Status line 1: `Model: <name> <version> · <min>–<max> nm/px · <params> M parameters · <key>`; line 2:
  `Last run: <n> cells · <GPU|CPU workers|main thread> <ms> ms · watershed <ms> ms`, then `· resampled ×<f>`
  when resampled and `· out of range — see log` when the OOD flag fired. Default text:
  `Model: none loaded — Load model adds one`.
- Commands: `loadSegModel("<name>")`; a network run logs
  `logCmd({file:<movie>, segmentationModel:<model file>, segmentationSource:<file>, segModelFgThreshold, segModelHMin, pxnm}, overrideWithFields({segModelFgThreshold, segModelHMin}, "selectSegMethod('model:<key>')"))`;
  with the Data projection as source the command omits `segmentationSource` and the log adds
  `(segmentation source: the movie's Data projection — headless runs need segmentationSource, an image file)`.

Headless (§9): `analyze(): give segmentationFile or segmentationModel, not both`;
`analyze(): segmentationModel needs segmentationSource (the 2D brightfield image to segment)`;
`analyze(): segmentationModel <name>: <reason>`.

Live (§10): `!!! Load source image failed: image is <w>×<h>, but the live stream is <W>×<H>. Use an image of the same pixel dimensions.`

### Number formats inside messages (ruling 13)

`<size>`, `<budget>`, `<need>`, `<avail>` = `fmtBytes(bytes)` (existing const); `<params>`, `<n> M` =
`(paramCount/1e6).toFixed(2)`; `<d>`, `<tol>` = `x.toExponential(2)`; `<f>` = `String(+f.toFixed(4))`;
`<p>`, `<p_t>`, `<min>`, `<max>` = `String(value)`; `<s>`, `<threshold>` = `x.toFixed(2)`; `<ms>` =
`Math.round(ms)`; `<τ>`, `<h>` = `x.toFixed(2)`; `<modalities>` = `modality.join(', ')`.

### Tolerances and parity gates (§4.6, binding)

| Comparison | Quantity | Target |
|---|---|---|
| CPU naive conv vs CPU row-streaming conv | all values | bit-identical |
| CPU tiled vs untiled; worker vs main thread | maps, feature map at core pixels, window features | bit-identical |
| GPU tiled vs untiled | maps, feature map at core pixels, window features | bit-identical |
| GPU vs CPU (same file) | sigmoid outputs | max \|Δ\| ≤ 1e-4 and p99 ≤ 2e-5 |
| GPU vs CPU | non-sigmoid outputs, window features | \|Δ\| ≤ 1e-4 + 1e-3·\|cpu\| |
| Load-time self-test | `selftest.output` | sigmoid: ≤ `parity.atol`; others ≤ atol + rtol·\|ref\| |
| JS percentile vs `np.percentile(x.astype(np.float64))` | values | identical |
| JS `segResample` vs torch `interpolate(size=…, mode='bilinear', align_corners=False, antialias=True)` | values | ≤ 1e-6 abs |

| Gate | Quantity | Target |
|---|---|---|
| 2a | sigmoid outputs | max \|Δ\| ≤ 1e-4, p99 ≤ 2e-5 |
| 2a | non-sigmoid outputs, window features | \|Δ\| ≤ 1e-4 + 1e-3·\|ref\| |
| 2a | OOD score | relative ≤ 1e-3; the flag may differ only when the score is within 1 % of the threshold |
| 2b | labels from the reference's own float32 maps | identical |
| 2c | labels end to end | \|n_browser − n_ref\| ≤ m, and at least n_ref − m reference cells matched one-to-one at IoU ≥ 0.95, with m = max(1, ⌊0.01·n_ref⌋) |

p99 = the value at index `Math.floor(0.99*(n-1))` of the ascending-sorted absolute differences.

### PARAMS rows (§6.4; after `segOpacity`)

| id | type | DOM id | PARAMS label | Sidebar label | min | max | step | default |
|---|---|---|---|---|---|---|---|---|
| `segModelFgThreshold` | number | `segModelFgThreshold` | Model foreground threshold | Foreground threshold | 0 | 1 | 0.05 | 0, `blankAtDefault` |
| `segModelHMin` | number | `segModelHMin` | Model seed dynamics (distance) | Seed dynamics (distance) | 0 | 1 | 0.01 | 0, `blankAtDefault` |

0 or blank = the selected model's `postprocess.params` value; placeholders `model: <value.toFixed(2)>`.
`segMethod` gains `options:['watershed','model']` (documentation only; model options carry `model:<key>`).
No other new PARAMS. Loading or selecting a model never changes a PARAMS default (anti-goal 8).

### Files and names

- Fixtures (committed, total ≤ 200 KB = 204,800 bytes), `tests/fixtures/segmodel/`:
  `tiny-d2-bilinear-f16-1.0.0.safetensors`, `tiny-d2-bilinear-f16-1.0.0.cases.safetensors` (fixture **A**),
  `tiny-d3-nearest-i8-1.0.0.safetensors`, `tiny-d3-nearest-i8-1.0.0.cases.safetensors` (fixture **B**).
- Latency-bench model (not committed): `temp/segmodel/bench/rod-bf-unet16-seeded-0.0.0.safetensors`.
- Tests and package scripts (§14): `tests/io/test-segmodel-format.mjs` (`io:test:segmodel-format`),
  `tests/cpu/test-segmodel-cpu.mjs` (`cpu:test:segmodel-cpu`), `tests/gpu/test-segmodel-gpu.mjs`
  (`gpu:test:segmodel-gpu`), `tests/cpu/test-segmodel-ui.mjs` (`cpu:test:segmodel-ui`),
  `tests/cpu/test-segmodel-headless.mjs` (`cpu:test:segmodel-headless`),
  `tests/livestream/test-segmodel-livestream.mjs` (`livestream:test:segmodel`),
  `tests/cpu/test-segmodel-parity.mjs` (`cpu:test:segmodel-parity`), `tests/gpu/bench-segmodel.mjs`
  (`gpu:bench:segmodel`). Shared helpers: `tests/lib/segmodel-fixture.mjs`.
- Test hooks (kept out of PARAMS and the UI): `parseSegModel` options `maxFileBytes`, `maxParams`;
  `segmentWithModelCore` options `limitsOverride`, `arenaBytes`, `wg2D`, `cpuOnly`, `memBudgetGB`; globals
  `_segForwardCount` (network runs), `_segMaxWorkers` (Infinity; 0 = main thread), `_segBypassMapCache` (false),
  `_segGpuTileHook` (null; called `(tileIndex, engine)` before each GPU tile).

## Review Focus

Inputs the spec implies but no §14 row pins; each line names the test that now pins it.

1. **Re-loading the same model file** must re-select the existing entry (same key), not add a duplicate or evict
   anything — Task 6, `test-segmodel-ui.mjs` step "reload same file".
2. **Switching the method while a model run is in flight** must commit only the newest choice (the `segJob`
   guard) — Task 7, step "switch during run".
3. **A 32-bit integer source above 2^24, or a NaN pixel** must log the rounding line, resp. refuse with a
   message, never silently produce garbage — Task 4, `test-segmodel-cpu.mjs` step "source conversion".
4. **A tight Total memory budget** must first reduce workers, then refuse with the §4.5 message, not crash —
   Task 4 step "not enough memory" (main thread) and Task 5 step "worker count under budget".
5. **A page without `crypto.subtle`** (plain `http://` origin) must still load the model with the checksum
   warning — Task 2, `test-segmodel-format.mjs` step "no crypto.subtle".

## Task order and why

| # | Task | Model tier | Depends on |
|---|---|---|---|
| 1 | Minimum kit + fixtures A/B + cases | most capable — cross-language numerics and exact byte layout | — |
| 2 | `parseSegModel` (R0–R14) + format test | standard — long but fully specified validator | 1 |
| 3 | CPU interpreter checks on the existing core | standard — tests with an independent halo computation | 1, 2 |
| 4 | `segmentWithModelCore` on the main thread | most capable — whole pipeline, refusals, numerics | 2, 3 |
| 5 | Seg worker family + launch helpers | standard — follows the sim/render worker pattern | 4 |
| 6 | UI: Load model, method list, a model run | standard — many small DOM edits, all spelled out | 4, 5 |
| 7 | UI: thresholds, map cache, commands, guards | most capable — re-run triggers and races | 6 |
| 8 | GPU kernels + `segForwardGpu` | most capable — WGSL, buffers, overlap | 4 |
| 9 | GPU integration (runStage, eligibility, self-test, device loss) | most capable — async failure paths | 6, 8 |
| 10 | Headless `analyze()` + CLI + `segmentation.tif` | standard | 4, 6 |
| 11 | Live streaming `pushSourceImage` | standard | 6, 7 |
| 12 | Parity test (fixture mode) + latency bench | standard | 9, 10 |
| 13 | Docs, build housekeeping, checkpoint | cheap — prose from a checklist | all |

Changes from the suggested order: the UI (6, 7) comes before the GPU (8, 9) because the UI needs only the CPU core
and workers, while the GPU warm-up hooks into `loadSegModel` (Task 6); the UI and the GPU are each split in two
(load/select vs run controls; kernels vs integration) so every task stays one reviewable commit.

## File map

| File | Tasks | Responsibility |
|---|---|---|
| `webSMLM.html` MODULE: segmodel | 1, 2, 4, 5 | pure helpers, `parseSegModel`, core, CPU network, registry |
| `webSMLM.html` MODULE: workers | 5 | `SEG_WORKER_PRELUDE`, `segWorkerSource`, pool, dispatch |
| `webSMLM.html` MODULE: gpu | 8, 9 | WGSL, `segForwardGpu`, cache, eligibility, `STAGE_META.segModel` |
| `webSMLM.html` markup, PARAMS, MODULE: spt | 6, 7 | §8 UI glue |
| `webSMLM.html` MODULE: pipeline / headless / liveStreaming | 6, 10, 11 | Load data, terminal, `analyze()`, `pushSourceImage` |
| `tools/segmodel/**` | 1 | minimum kit |
| `tools/webSMLM-cli.mjs` | 10 | `--segmentationModel`, `--segmentationSource`, `segmentation.tif` |
| `tools/webSMLM-livestream-bridge.mjs` | 11 | `source` command |
| `tests/lib/launch.mjs` | 5 | `args`, `http`, `WEBSMLM_TEST_WEBGPU=swiftshader` |
| `tests/lib/segmodel-fixture.mjs` | 2, 3, 4 | fixture paths, Node writer/reader, comparators, page helpers |
| `tests/**/test-segmodel-*.mjs`, `bench-segmodel.mjs` | 2–12 | §14 tests |
| `tools/package.json`, `tests/run-suite.mjs` | 2–12 | scripts and roster |
| docs (`DOCUMENTATION.md`, `CLAUDE.md`, `CHANGELOG.md`, `REFACTOR_PLAN.md`, `docs/design/README.md`, `tools/segmodel/README.md`, ledger) | 13 | §15 |

---------------------------------------------------------------------------------------------------

### Task 1: Minimum kit, fixtures A/B and their cases

**Model tier:** most capable — torch numerics, exact safetensors layout and hash parity with the JS reader.

**Files:**
- Create: `.gitattributes` (one line `*.safetensors binary`)
- Create: `tools/segmodel/segmodel.py`
- Create: `tools/segmodel/segmodel/train/model.py`
- Create: `tools/segmodel/segmodel/export/__init__.py` (empty), `fold.py`, `graph.py`, `writer.py`, `reader.py`, `selftest.py`, `cases.py`
- Create: `tools/segmodel/segmodel/eval/pipeline.py`
- Create: `tools/segmodel/tests/test_model.py`, `tools/segmodel/tests/test_export.py`
- Modify: `webSMLM.html` MODULE: segmodel — add `segSizePlan`, `segMinAreaPx` right after `segPadReflect` (~line 20180)
- Modify: `tools/segmodel/node/websmlm-bridge.mjs` — `APP_FUNCTIONS` gains `'segSizePlan', 'segMinAreaPx'`
- Generate and commit: the four `tests/fixtures/segmodel/*.safetensors` files

**Interfaces:**
- Consumes: the bridge (`segmodel.bridge.Bridge().call(name, *args)`), `segmodel.train.norm.percentile_linear`,
  JS `segPercentile`, `segNormalise`, `segResample`, `segPadReflect`, `segOodWindows`, `segOodScore`,
  `segPostDistanceWatershed` (all on the bridge already).
- Produces (JS, pure, bridged): `segSizePlan(range, w, h, pxnm) → {pT, f, W2, H2}`;
  `segMinAreaPx(minAreaUm2, pxnm) → integer`.
- Produces (files): the fixtures and the **cases file format** below, used by Tasks 2–12.

**Cases file format** (`*.cases.safetensors`, a plain safetensors file, same framing as a model):
`__metadata__` = `{"format":"webSMLM-segmodel-cases","contract":"1","model_sha256":<the model's model_sha256>,"cases":<JSON text>}`
where `cases` is an array of `{name, w, h, pxnm, pT, f, W2, H2, resampled, n_cells, ood_score, ood_flagged,
fg_threshold, h_min, min_area_px, n_windows, C}`. Tensors per case `<name>`: `<name>.input` F32 [h,w] (raw,
integer-valued, 0–4095), `<name>.fg` F32 [h,w], `<name>.dist` F32 [h,w] (native grid, after resampling back),
`<name>.labels` I32 [h,w], `<name>.windows` F64 [n_windows, C], `<name>.pct` F64 [2] (`percentile_linear(raw,
[lo, hi])` of the model's normalisation), and for resampled cases `<name>.norm_resampled` F32 [H2,W2] (torch
`interpolate(size=(H2,W2), mode='bilinear', align_corners=False, antialias=True)` of the normalised image).

**Fixture specification (exact):**

| | A `tiny-d2-bilinear-f16` | B `tiny-d3-nearest-i8` |
|---|---|---|
| name, version | `Tiny A`, `1.0.0` | `Tiny B with a long display name`, `1.0.0` |
| SegUNet levels / base / convs / upsample | 2 / 4 / 2 / bilinear | 3 / 6 / 1 / nearest |
| batchnorm | true (randomised BN statistics) | true |
| head outputs | `foreground` ch 0 sigmoid, `distance` ch 1 sigmoid | + `aux` ch 2 act `none` (head cout 3) |
| weight dtype | F16 | I8 + `<op>.weight_scale` F32 |
| `input.pixel_size_nm` | `{"min":65.0,"max":160.0}` | `{"min":80.0,"max":200.0,"nominal":120.0}` |
| `input.normalisation` | `{"kind":"percentile","lo":1.0,"hi":99.0,"clip":[-1.0,2.0],"invert":false}` | `{"kind":"percentile","lo":0.5,"hi":99.5,"clip":null,"invert":true}` |
| postprocess `h_min`, `min_area_um2` | 0.2, 0.05 | 0.1, 0.02 |
| postprocess `fg_threshold` | median of case `native`'s fg, `round(…,4)`, clipped to [0.05, 0.95] | same rule |
| `ood.feature`, `window_px`, `k` | `bott.conv1`, 64, 5 | `bott.conv0`, 64, 3 |
| `ood.reference` dtype | F16 | F32 |
| `selftest` size, seed | 32×32, 11 | 32×32, 12 |
| first torch seed | 20261112 | 20261113 |
| reference images | 8 × `rod_scene(64, 64, seed)`, seeds 100–107, at 100 nm | seeds 200–207, at 120 nm |
| cases (name: w×h @ pxnm, image) | `native` 33×29 @100 `rod_scene(seed 1)`; `up` 20×18 @250 (seed 2); `down` 28×24 @40 (seed 3); `ood` 24×20 @100 `checker_scene` | `native` 33×29 @120 (seed 4); `up` 20×18 @250 (seed 5); `down` 28×24 @40 (seed 6); `ood` 24×20 @120 `checker_scene` |

Expected sizes: A `up` → f 1.5625, 31×28; A `down` → f 0.6154, 17×15; B `up` → f 1.25, 25×23; B `down` → f 0.5,
14×12. Common description fields: `"schema":"webSMLM-segmodel/1"`, `"created":"2026-11-12T00:00:00Z"`,
`"task":"instance-segmentation"`, `"description":"Seeded-init test fixture (<id>); not trained, no accuracy."`,
`"licence":{"spdx":"MIT","url":"https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE"}`,
`"citation":[{"text":"webSMLM test fixture (seeded initialisation)","doi":null}]`,
`"training_data":{"sha256":sha256(b"seeded-init fixture"),"sources":[{"name":"none","kind":"synthetic","licence":"MIT","n_images":0}],"split_rule":"none: seeded-init test fixture","test_only":[]}`,
`"input.channels":1`, `"input.modality":["brightfield"]`, `"input.pad":{"multiple":2**levels,"mode":"reflect"}`,
`"ood":{…,"metric":"rms-standardised","margin":1.1,"n_reference":<windows>,"n_calibration":0,"threshold":<see step 3>}`,
`"metrics":{"evaluated":"2026-11-12","sets":[]}`, `"parity":{"atol":1e-4,"rtol":1e-3}`.

- [ ] **Step 1: Write the failing kit tests**

`tools/segmodel/tests/test_model.py`:
```python
"""SegUNet topology, parameter count and BN folding (spec §3.4, §13.10, §13.11)."""
import unittest

import numpy as np
import torch

from segmodel.export.fold import fold_bn
from segmodel.export.graph import run_graph, to_torch
from segmodel.train.model import SegUNet, randomise_bn

V1_IDS = ["enc0.conv0", "enc0.conv1", "enc0.pool", "enc1.conv0", "enc1.conv1", "enc1.pool",
          "enc2.conv0", "enc2.conv1", "enc2.pool", "enc3.conv0", "enc3.conv1", "enc3.pool",
          "bott.conv0", "bott.conv1", "dec3.up", "dec3.cat", "dec3.conv0", "dec3.conv1",
          "dec2.up", "dec2.cat", "dec2.conv0", "dec2.conv1", "dec1.up", "dec1.cat", "dec1.conv0",
          "dec1.conv1", "dec0.up", "dec0.cat", "dec0.conv0", "dec0.conv1", "head"]


class TestSegUNet(unittest.TestCase):
    def test_v1_parameter_count_after_folding(self):
        folded = fold_bn(SegUNet().eval())
        self.assertEqual(sum(w.size + b.size for w, b in folded.values()), 1_962_354)

    def test_v1_graph_matches_spec_example(self):
        ops = SegUNet().to_graph()
        self.assertEqual([o["id"] for o in ops], V1_IDS)
        by = {o["id"]: o for o in ops}
        self.assertEqual(by["head"], {"id": "head", "op": "conv2d", "in": ["dec0.conv1"], "cin": 16, "cout": 2, "k": 1, "act": "none"})
        self.assertEqual(by["dec3.cat"]["in"], ["enc3.conv1", "dec3.up"])
        self.assertEqual(by["dec3.conv0"]["cin"], 384)
        self.assertEqual(by["dec0.up"], {"id": "dec0.up", "op": "upsample2d", "in": ["dec1.conv1"], "mode": "bilinear", "align_corners": False})
        self.assertNotIn("align_corners", SegUNet(upsample="nearest").to_graph()[14])

    def test_folded_graph_equals_module_forward(self):
        torch.manual_seed(0)
        m = SegUNet(levels=2, base=4)
        randomise_bn(m, torch.Generator().manual_seed(1))
        m.eval()
        x = torch.randn(1, 1, 64, 48)
        with torch.no_grad():
            ref = m(x)[0]
        g = m.to_graph()
        outs = [{"name": f"o{c}", "from": "head", "channel": c, "act": "none"} for c in range(2)]
        got, _ = run_graph(g, outs, to_torch(fold_bn(m)), x, "bott.conv1")
        for c in range(2):
            err = (got[c] - ref[c]).abs() / (1 + ref[c].abs())
            self.assertLessEqual(float(err.max()), 1e-5)
```

`tools/segmodel/tests/test_export.py`:
```python
"""Two-pass writer, pure-Python reader, quantisation (spec §3.1-§3.7, §13.11 step 3)."""
import hashlib
import tempfile
import unittest
from pathlib import Path

import numpy as np

from segmodel.export.fold import quantise
from segmodel.export.reader import read_segmodel
from segmodel.export.writer import write_segmodel


def tiny_model():
    return {"schema": "webSMLM-segmodel/1", "id": "t", "name": "T", "version": "1.0.0"}


class TestWriterReader(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp())
        rng = np.random.default_rng(3)
        self.t = {"a.weight": rng.normal(size=(2, 1, 3, 3)).astype(np.float16),
                  "a.bias": rng.normal(size=2).astype(np.float32),
                  "b.weight": rng.integers(-127, 128, size=(3, 2, 1, 1)).astype(np.int8),
                  "b.weight_scale": rng.uniform(0.01, 0.1, 3).astype(np.float32),
                  "b.bias": np.zeros(3, np.float32)}
        self.p = write_segmodel(self.d, tiny_model(), self.t, "test")

    def test_name_alignment_and_round_trip(self):
        self.assertEqual(self.p.name, "t-1.0.0.safetensors")
        b = self.p.read_bytes()
        n = int.from_bytes(b[:8], "little")
        self.assertEqual((8 + n) % 8, 0)
        meta, model, got = read_segmodel(self.p)
        for k, a in self.t.items():
            self.assertEqual(got[k].dtype, a.dtype)
            np.testing.assert_array_equal(got[k], a)
            off = model["tensors"][k]["data_offsets"][0]
            self.assertEqual((8 + n + off) % a.dtype.itemsize, 0, k)
        self.assertEqual(meta["model_sha256"], hashlib.sha256(meta["model"].encode("utf-8")).hexdigest())

    def test_tampered_data_is_refused(self):
        b = bytearray(self.p.read_bytes()); b[-1] ^= 1; self.p.write_bytes(bytes(b))
        with self.assertRaisesRegex(ValueError, "data_sha256 does not match"):
            read_segmodel(self.p)

    def test_quantise_f16_overflow_keeps_f32_and_i8_dequantises(self):
        w = np.ones((2, 1, 3, 3), np.float32); w[0, 0, 0, 0] = 7e4
        stored, deployed = quantise({"c": (w, np.zeros(2, np.float32))}, "F16")
        self.assertEqual(stored["c.weight"].dtype, np.float32)
        rng = np.random.default_rng(5)
        w = rng.normal(size=(4, 3, 3, 3)).astype(np.float32)
        stored, deployed = quantise({"c": (w, np.zeros(4, np.float32))}, "I8")
        q, s = stored["c.weight"], stored["c.weight_scale"]
        self.assertEqual(q.dtype, np.int8)
        np.testing.assert_array_equal(deployed["c"][0], q.astype(np.float32) * s[:, None, None, None])
        self.assertTrue(np.all(np.abs(deployed["c"][0] - w) <= s[:, None, None, None] / 2 + 1e-7))
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd tools/segmodel && "$LOCALAPPDATA/webSMLM/segmodel/venv-train/Scripts/python.exe" -m unittest discover -s tests -t .`
Expected: errors `ModuleNotFoundError: No module named 'segmodel.export'` / `'segmodel.train.model'`.

- [ ] **Step 3: Add the two pure JS helpers and bridge them**

In `webSMLM.html`, MODULE: segmodel, directly after `segPadReflect`:
```js
// The sizes of §5.4: the pixel size the network sees (pT, clamped into the trained range), the size
// factor f = p/pT and the resampled extent W2×H2 (unchanged when f = 1). Pure (sliced by the kit's bridge).
function segSizePlan(range, w, h, pxnm){
  const pT=Math.min(Math.max(pxnm, range.min), range.max), f=pxnm/pT;
  return f===1 ? {pT, f, W2:w, H2:h} : {pT, f, W2:Math.floor(w*f+0.5), H2:Math.floor(h*f+0.5)};
}
// §6.2 step 4: instances smaller than this many native pixels are removed (s·s, not **, so the kit and
// the browser round identically).
function segMinAreaPx(minAreaUm2, pxnm){ const s=pxnm/1000; return Math.ceil(minAreaUm2/(s*s)); }
```
In `tools/segmodel/node/websmlm-bridge.mjs`: `APP_FUNCTIONS` third row becomes
`'segSelect', 'segPercentile', 'segNormalise', 'segResampleTaps', 'segResample', 'segPadReflect', 'segSizePlan', 'segMinAreaPx',`.

- [ ] **Step 4: Write the kit modules**

`tools/segmodel/segmodel/train/model.py`:
```python
"""SegUNet (spec §13.10): the reference U-Net T-ref and its contract-1 graph (§3.4 op ids, §4.1)."""
import copy

import torch
import torch.nn.functional as F
from torch import nn


def _key(op_id):
    return op_id.replace(".", "_")          # ModuleDict keys cannot contain "."


class SegUNet(nn.Module):
    """Conv3x3 (+BN) +ReLU blocks, MaxPool2d(2), x2 upsampling, concat [skip, up], 1x1 head. forward()
    walks the same op list to_graph() returns, so the two cannot disagree."""

    def __init__(self, levels=4, base=16, convs=2, upsample="bilinear", batchnorm=True, cin=1, n_out=2):
        super().__init__()
        if upsample not in ("bilinear", "nearest"):
            raise ValueError(f"upsample must be bilinear or nearest, not {upsample!r}")
        self.conv, self.bn, ops = nn.ModuleDict(), nn.ModuleDict(), []

        def conv(op_id, src, c_in, c_out, k=3, act="relu"):
            ops.append({"id": op_id, "op": "conv2d", "in": [src], "cin": c_in, "cout": c_out, "k": k, "act": act})
            self.conv[_key(op_id)] = nn.Conv2d(c_in, c_out, k, padding=(k - 1) // 2)
            if batchnorm and act == "relu":
                self.bn[_key(op_id)] = nn.BatchNorm2d(c_out)
            return op_id

        def block(prefix, src, c_in, c_out):
            for i in range(convs):
                src = conv(f"{prefix}.conv{i}", src, c_in if i == 0 else c_out, c_out)
            return src

        c = [base * 2 ** l for l in range(levels + 1)]
        src, c_in, skips = "input", cin, []
        for l in range(levels):
            src = block(f"enc{l}", src, c_in, c[l])
            skips.append(src)
            ops.append({"id": f"enc{l}.pool", "op": "maxpool2d", "in": [src]})
            src, c_in = f"enc{l}.pool", c[l]
        src = block("bott", src, c[levels - 1], c[levels])
        self.feature = src
        for l in reversed(range(levels)):
            up = {"id": f"dec{l}.up", "op": "upsample2d", "in": [src], "mode": upsample}
            if upsample == "bilinear":
                up["align_corners"] = False
            ops.append(up)
            ops.append({"id": f"dec{l}.cat", "op": "concat", "in": [skips[l], f"dec{l}.up"]})
            src = block(f"dec{l}", f"dec{l}.cat", c[l] + c[l + 1], c[l])
        conv("head", src, c[0], n_out, k=1, act="none")
        self._ops = ops

    def to_graph(self):
        return copy.deepcopy(self._ops)

    def forward(self, x):
        t = {"input": x}
        for o in self._ops:
            a = [t[s] for s in o["in"]]
            if o["op"] == "conv2d":
                k = _key(o["id"])
                y = self.conv[k](a[0])
                if k in self.bn:
                    y = self.bn[k](y)
                y = torch.relu(y) if o["act"] == "relu" else y
            elif o["op"] == "maxpool2d":
                y = F.max_pool2d(a[0], 2)
            elif o["op"] == "upsample2d":
                y = F.interpolate(a[0], scale_factor=2, mode=o["mode"],
                                  align_corners=False if o["mode"] == "bilinear" else None)
            else:
                y = torch.cat(a, 1)
            t[o["id"]] = y
        return t["head"]


def randomise_bn(model, gen):
    """Seeded non-trivial BN statistics, so folding is exercised by the fixtures."""
    with torch.no_grad():
        for bn in model.bn.values():
            bn.running_mean.normal_(0, 0.1, generator=gen)
            bn.running_var.uniform_(0.5, 1.5, generator=gen)
            bn.weight.uniform_(0.8, 1.2, generator=gen)
            bn.bias.normal_(0, 0.1, generator=gen)
```

`tools/segmodel/segmodel/export/fold.py`:
```python
"""BatchNorm folding and the weight cast of spec §13.11 steps 1 and 3."""
import numpy as np
import torch


def fold_bn(model):
    """op id -> (w [cout,cin,k,k] f32, b [cout] f32): w' = w·γ/sqrt(var+ε), b' = (b-mean)·γ/sqrt(var+ε)+β,
    computed in float64 from the eval-mode statistics."""
    out = {}
    for o in model.to_graph():
        if o["op"] != "conv2d":
            continue
        k = o["id"].replace(".", "_")
        conv = model.conv[k]
        w, b = conv.weight.detach().double(), conv.bias.detach().double()
        if k in model.bn:
            bn = model.bn[k]
            s = bn.weight.detach().double() / torch.sqrt(bn.running_var.double() + bn.eps)
            w = w * s[:, None, None, None]
            b = (b - bn.running_mean.double()) * s + bn.bias.detach().double()
        out[o["id"]] = (w.float().numpy(), b.float().numpy())
    return out


def quantise(folded, dtype):
    """-> (stored: tensor name -> array in its file dtype, deployed: op id -> (w f32, b f32)).
    F16: a tensor with any |w| > 65504 stays F32 (printed). I8: symmetric per output channel,
    s = max|w|/127 (1 for an all-zero channel), q = round(w/s) clipped to ±127; deployed = f32(q)*s in f32,
    which equals the runtime's Math.fround(q*s[co]). Biases are always F32."""
    stored, deployed = {}, {}
    for op_id, (w, b) in folded.items():
        b = b.astype(np.float32)
        stored[f"{op_id}.bias"] = b
        if dtype == "F16" and np.abs(w).max() <= 65504:
            stored[f"{op_id}.weight"] = w.astype(np.float16)
            wd = stored[f"{op_id}.weight"].astype(np.float32)
        elif dtype == "I8":
            s = (np.abs(w).reshape(w.shape[0], -1).max(1) / 127).astype(np.float32)
            s[s == 0] = 1
            q = np.clip(np.round(w / s[:, None, None, None]), -127, 127).astype(np.int8)
            stored[f"{op_id}.weight"], stored[f"{op_id}.weight_scale"] = q, s
            wd = (q.astype(np.float32) * s[:, None, None, None]).astype(np.float32)
        else:
            if dtype == "F16":
                print(f"segmodel export: {op_id}.weight exceeds the F16 range — kept as F32")
            stored[f"{op_id}.weight"] = w.astype(np.float32)
            wd = stored[f"{op_id}.weight"]
        deployed[op_id] = (wd, b)
    return stored, deployed
```

`tools/segmodel/segmodel/export/graph.py`:
```python
"""Torch executor of a contract-1 graph (spec §4.1) on deployed weights: the kit's reference forward."""
import torch
import torch.nn.functional as F


def to_torch(deployed):
    return {k: (torch.from_numpy(w), torch.from_numpy(b)) for k, (w, b) in deployed.items()}


def run_graph(ops, outputs, weights, x, feature):
    """x [1,cin,H,W] f32. Returns ([H,W] per graph output after its activation, in `outputs` order),
    the feature op's map [C,h,w])."""
    t = {"input": x}
    with torch.no_grad():
        for o in ops:
            a = [t[s] for s in o["in"]]
            if o["op"] == "conv2d":
                w, b = weights[o["id"]]
                y = F.conv2d(a[0], w, b, padding=(o["k"] - 1) // 2)
                y = torch.relu(y) if o["act"] == "relu" else torch.sigmoid(y) if o["act"] == "sigmoid" else y
            elif o["op"] == "maxpool2d":
                y = F.max_pool2d(a[0], 2)
            elif o["op"] == "upsample2d":
                y = F.interpolate(a[0], scale_factor=2, mode=o["mode"],
                                  align_corners=False if o["mode"] == "bilinear" else None)
            elif o["op"] == "concat":
                y = torch.cat(a, 1)
            else:
                raise ValueError(f"op {o['op']!r} is not in contract 1")
            t[o["id"]] = y
        outs = []
        for q in outputs:
            m = t[q["from"]][0, q["channel"]]
            outs.append(torch.sigmoid(m) if q["act"] == "sigmoid" else m)
    return outs, t[feature][0]
```

`tools/segmodel/segmodel/export/writer.py`:
```python
"""Two-pass safetensors writer (spec §3.1-§3.7): pass 1 lays tensors out (F64/F32/I32 before F16 before
I8, then by name, so every tensor is naturally aligned); pass 2 hashes and frames them."""
import hashlib
import json
import os
from pathlib import Path

import numpy as np

_ST = {("f", 8): "F64", ("f", 4): "F32", ("i", 4): "I32", ("f", 2): "F16", ("i", 1): "I8"}


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def layout(tensors):
    names = sorted(tensors, key=lambda n: (-np.asarray(tensors[n]).dtype.itemsize, n))
    entries, parts, pos = {}, [], 0
    for n in names:
        a = np.ascontiguousarray(tensors[n])
        dt = _ST[(a.dtype.kind, a.dtype.itemsize)]
        b = a.astype(a.dtype.newbyteorder("<"), copy=False).tobytes()
        entries[n] = {"dtype": dt, "shape": list(a.shape), "data_offsets": [pos, pos + len(b)]}
        parts.append(b)
        pos += len(b)
    return entries, b"".join(parts)


def frame(metadata, entries, data):
    h = dumps({"__metadata__": metadata, **entries}).encode("utf-8")
    h += b" " * (-(8 + len(h)) % 8)                      # (8+N) % 8 == 0
    return len(h).to_bytes(8, "little") + h + data


def write_atomic(path, blob):
    tmp = Path(str(path) + ".tmp")
    tmp.write_bytes(blob)
    os.replace(tmp, path)


def write_safetensors(path, metadata, tensors):
    entries, data = layout(tensors)
    write_atomic(path, frame(metadata, entries, data))
    return Path(path)


def write_segmodel(out_dir, model, tensors, producer):
    """Writes <id>-<version>.safetensors; model["tensors"] is set to the exact header entries."""
    entries, data = layout(tensors)
    model = {**model, "tensors": entries}
    text = dumps(model)
    meta = {"format": "webSMLM-segmodel", "contract": "1", "model": text,
            "model_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "data_sha256": hashlib.sha256(data).hexdigest(), "producer": producer}
    path = Path(out_dir) / f"{model['id']}-{model['version']}.safetensors"
    write_atomic(path, frame(meta, entries, data))
    from .reader import verify_written
    verify_written(path, tensors)
    return path
```

`tools/segmodel/segmodel/export/reader.py`:
```python
"""Pure-Python reader that checks what the runtime checks (spec §3.7), plus a cross-check with safetensors."""
import hashlib
import json
from pathlib import Path

import numpy as np

_NP = {"F64": "<f8", "F32": "<f4", "I32": "<i4", "F16": "<f2", "I8": "i1"}


def read_safetensors(src):
    b = bytes(src) if isinstance(src, (bytes, bytearray)) else Path(src).read_bytes()
    n = int.from_bytes(b[:8], "little")
    header = json.loads(b[8:8 + n].decode("utf-8"))
    meta = header.pop("__metadata__", {})
    base = 8 + n
    tensors = {k: np.frombuffer(b[base + v["data_offsets"][0]:base + v["data_offsets"][1]],
                                dtype=_NP[v["dtype"]]).reshape(v["shape"]).copy() for k, v in header.items()}
    return meta, header, tensors, b[base:]


def read_segmodel(path):
    meta, header, tensors, data = read_safetensors(path)
    name = Path(path).name
    if meta.get("format") != "webSMLM-segmodel":
        raise ValueError(f"{name}: not a webSMLM segmentation model")
    if meta.get("contract") != "1":
        raise ValueError(f"{name}: model contract {meta.get('contract')}, expected 1")
    if hashlib.sha256(meta["model"].encode("utf-8")).hexdigest() != meta.get("model_sha256"):
        raise ValueError(f"{name}: model_sha256 does not match")
    model = json.loads(meta["model"])
    if model.get("tensors") != header:
        raise ValueError(f"{name}: tensor table does not match")
    if hashlib.sha256(data).hexdigest() != meta.get("data_sha256"):
        raise ValueError(f"{name}: data_sha256 does not match")
    return meta, model, tensors


def verify_written(path, tensors):
    from safetensors.numpy import load_file
    _, _, got = read_segmodel(path)
    lib = load_file(str(path))
    for k, a in tensors.items():
        a = np.asarray(a)
        if got[k].dtype != a.dtype or not np.array_equal(got[k], a) or not np.array_equal(lib[k], a):
            raise ValueError(f"{Path(path).name}: tensor {k} did not read back unchanged")
```

`tools/segmodel/segmodel/export/selftest.py`:
```python
"""Seeded synthetic images and the self-test pair (spec §3.6 selftest.*, §13.12 step 2)."""
import numpy as np
import torch

from .graph import run_graph


def rod_scene(w, h, seed):
    """Integer-valued float32 brightfield-like scene: dark capsules (600) on 1000, noise sd 20, clipped 0-4095."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float64)
    img = np.full((h, w), 1000.0)
    for _ in range(max(2, w * h // 150)):
        cx, cy, a = rng.uniform(0, w), rng.uniform(0, h), rng.uniform(0, np.pi)
        half, r = rng.uniform(6, 12) / 2 - 2.0, 2.0
        dx, dy = np.cos(a) * half, np.sin(a) * half
        px, py, sx, sy = xx - (cx - dx), yy - (cy - dy), 2 * dx, 2 * dy
        t = np.clip((px * sx + py * sy) / max(sx * sx + sy * sy, 1e-12), 0, 1)
        img[np.hypot(px - t * sx, py - t * sy) <= r] = 600.0
    img += rng.normal(0, 20, img.shape)
    return np.clip(np.round(img), 0, 4095).astype(np.float32)


def checker_scene(w, h):
    yy, xx = np.mgrid[0:h, 0:w]
    return np.where(((xx // 2) + (yy // 2)) % 2 == 0, 0.0, 4095.0).astype(np.float32)


def make_selftest(desc, weights, size, seed, bridge):
    """-> (input [1,1,size,size] f32 normalised with webSMLM's own JS, output [1,n_out,size,size] f32)."""
    norm = desc["input"]["normalisation"]
    img = rod_scene(size, size, seed).ravel()
    lo, hi = bridge.call("segPercentile", img, [norm["lo"], norm["hi"]])
    x = bridge.call("segNormalise", img, float(lo), float(hi), norm).reshape(1, 1, size, size)
    g = desc["graph"]
    outs, _ = run_graph(g["ops"], g["outputs"], weights, torch.from_numpy(x), desc["ood"]["feature"])
    return x.astype(np.float32), torch.stack(outs)[None].numpy().astype(np.float32)
```

`tools/segmodel/segmodel/eval/pipeline.py`:
```python
"""Reference pipeline (spec §5, §6, §11): torch for the network only; percentiles, normalisation, sizes,
resampling, padding, OOD windows/score and post-processing are webSMLM's own JS through the bridge."""
import math

import numpy as np
import torch
import torch.nn.functional as F

from ..export.graph import run_graph


def forward_maps(desc, weights, img, w, h, pxnm, bridge):
    norm, P = desc["input"]["normalisation"], desc["input"]["pad"]["multiple"]
    raw = np.asarray(img, np.float32).ravel()
    lo, hi = bridge.call("segPercentile", raw, [norm["lo"], norm["hi"]])
    xn = bridge.call("segNormalise", raw, float(lo), float(hi), norm)
    plan = bridge.call("segSizePlan", desc["input"]["pixel_size_nm"], w, h, float(pxnm))
    W2, H2, f = plan["W2"], plan["H2"], plan["f"]
    x = xn if f == 1 else bridge.call("segResample", xn, w, h, W2, H2)
    Wp, Hp = -(-W2 // P) * P, -(-H2 // P) * P
    xp = bridge.call("segPadReflect", x, W2, H2, Wp, Hp).reshape(1, 1, Hp, Wp)
    g, feature = desc["graph"], desc["ood"]["feature"]
    outs, feat = run_graph(g["ops"], g["outputs"], weights, torch.from_numpy(xp), feature)
    maps = []
    for m in outs:
        m = np.ascontiguousarray(m[:H2, :W2].numpy(), np.float32)
        if f != 1:
            m = bridge.call("segResample", m.ravel(), W2, H2, w, h).reshape(h, w)
        maps.append(m)
    C, FH, FW = feat.shape
    lv = int(round(math.log2(Wp // FW)))
    windows = bridge.call("segOodWindows", np.ascontiguousarray(feat.numpy(), np.float32).ravel(),
                          C, FW, FH, lv, W2, H2, desc["ood"]["window_px"])
    nres = None
    if f != 1:
        nres = F.interpolate(torch.from_numpy(np.asarray(xn, np.float32).reshape(1, 1, h, w)), size=(H2, W2),
                             mode="bilinear", align_corners=False, antialias=True)[0, 0].numpy()
    return {"f": f, "pT": plan["pT"], "W2": W2, "H2": H2, "maps": maps, "C": C,
            "windows": [np.asarray(v, np.float64) for v in windows], "norm_resampled": nres}


def finish(desc, fm, ood, pxnm, bridge, fg_threshold=None):
    """ood: {"mean","std" f32 [C], "ref" f32 [n,C]} as the runtime decodes them. -> score, labels, ..."""
    pp, names = desc["postprocess"]["params"], [q["name"] for q in desc["graph"]["outputs"]]
    fg, dist = fm["maps"][names.index("foreground")], fm["maps"][names.index("distance")]
    h, w = fg.shape
    sc = bridge.call("segOodScore", fm["windows"], ood["mean"], ood["std"], ood["ref"].ravel(),
                     int(ood["ref"].shape[0]), int(desc["ood"]["k"]))
    min_area = int(bridge.call("segMinAreaPx", float(pp["min_area_um2"]), float(pxnm)))
    labels = bridge.call("segPostDistanceWatershed", fg.ravel(), dist.ravel(), w, h,
                         {"fgThreshold": fg_threshold or pp["fg_threshold"], "hMin": pp["h_min"], "minAreaPx": min_area})
    return {"score": float(sc["score"]), "labels": labels.reshape(h, w).astype(np.int32),
            "n_cells": int(labels.max()) if labels.size else 0, "min_area_px": min_area, "fg": fg, "dist": dist}
```

`tools/segmodel/segmodel/export/cases.py` — implement `make_fixtures(out_dir, bench, repo)` with this exact
algorithm (write the code; keep every value from the fixture table):

1. Open one `Bridge()`; `producer = f"tools/segmodel 0.1.0; torch {torch.__version__}"`.
2. For each fixture spec (A, B), for `attempt in range(10)`:
   1. `torch.manual_seed(first_seed + attempt)`; `model = SegUNet(levels, base, convs, upsample, True, 1, n_out)`;
      `randomise_bn(model, torch.Generator().manual_seed(first_seed + attempt))`; `model.eval()`;
      `folded = fold_bn(model)`; `desc = describe(spec, model.to_graph(), fg_threshold=0.5, ood_threshold=1.0, n_ref=8)`.
   2. **Head scaling:** run `forward_maps` on the `native` case with `desc` whose outputs all have `act` `"none"`
      and the unquantised `to_torch(folded)`; for every output `q` multiply `folded["head"][0][q.channel]` and
      `folded["head"][1][q.channel]` by `3 / std(map_q)` (numpy float64 std over the native map).
   3. `stored, deployed = quantise(folded, dtype)`; `W = to_torch(deployed)`.
   4. **OOD reference:** for each of the 8 reference images, `forward_maps(desc, W, img, 64, 64, ref_pxnm, b)`;
      stack every window vector → `G` (float64, `n×C`). `mean = G.mean(0)`, `std = G.std(0)`,
      `floor = 1e-3 * median(std)` (or `1e-3` when the median is 0), `std = max(std, floor)`;
      `ref = clip((G - mean)/std, -1e3, 1e3)` cast to the fixture's `ood.reference` dtype. The values used for
      every score are the **decoded** ones: `mean32 = mean.astype(f32)`, `std32 = std.astype(f32)`,
      `ref32 = ref_stored.astype(f32)`. `desc["ood"]["n_reference"] = n`.
   5. **Cases:** `fm[c] = forward_maps(desc, W, img_c, w_c, h_c, pxnm_c, b)` for the four cases;
      `fg_threshold = clip(round(float(np.median(fm["native"].fg)), 4), 0.05, 0.95)`; set it in `desc`;
      `fin[c] = finish(desc, fm[c], {"mean":mean32,"std":std32,"ref":ref32}, pxnm_c, b)`.
   6. `thr = sqrt(fin["native"].score * fin["ood"].score)`; accept the attempt only if
      `fin["native"].score < thr < fin["ood"].score`, every case has `2 <= n_cells <= 10000`, and every case's
      fg and dist have `std > 0`. Otherwise print `segmodel fixtures: <id> attempt <a> rejected — <reason>` and
      continue. After 10 rejected attempts: `sys.exit(f"segmodel fixtures: {id} found no seed with valid cases in 10 tries — report it.")`.
   7. `desc["ood"]["threshold"] = thr`; `sin, sout = make_selftest(desc, W, 32, selftest_seed, b)`.
   8. Tensors: every `stored` entry, `ood.mean` = mean32, `ood.std` = std32, `ood.reference` = ref_stored,
      `selftest.input` = sin, `selftest.output` = sout. `path = write_segmodel(out_dir, desc, tensors, producer)`.
   9. Cases file next to it (`<id>-1.0.0.cases.safetensors`) with `write_safetensors`, per the cases format:
      `pct = percentile_linear(raw, [lo, hi])` (float64), `windows = np.stack(fm[c].windows)`,
      `ood_flagged = score > thr`, `pT`, `f`, `W2`, `H2`, `resampled = f != 1`, `min_area_px`, `n_windows`, `C`.
3. Print each written path with its size; then the **budget check**: if the four files total more than 204,800
   bytes, `sys.exit(f"segmodel fixtures: the fixtures are {n} bytes, over the 200 KB budget — shrink the cases, do not raise the budget.")`.
4. `--bench`: `SegUNet()` (v1 defaults, `torch.manual_seed(1)`, BN at defaults, not randomised), `quantise(…,"F16")`,
   description per §3.4 with `id "rod-bf-unet16-seeded"`, `name "Seeded v1 topology (latency bench)"`,
   `version "0.0.0"`, pixel 65–160, normalisation 1/99, clip [-1,2], pad 16, postprocess
   `{fg_threshold:0.5, h_min:0.2, min_area_um2:0.1}`, ood `bott.conv1`, window 256, k 5, reference from 8 ×
   `rod_scene(64,64,300+i)` at 100 nm (same recipe as step 4), `threshold 1000000.0`, selftest 64×64 seed 13;
   no case checks. Write to `<repo>/temp/segmodel/bench/` (create it) and print the path.

`describe(spec, ops, fg_threshold, ood_threshold, n_ref)` returns the full description dict with the common
fields above (key order as in §3.4: schema, id, name, version, created, task, description, licence, citation,
training_data, input, graph, postprocess, ood, metrics, parity; the writer appends `tensors`).

`tools/segmodel/segmodel.py` (entry point; stdlib only until it re-executes itself inside the venv):
```python
#!/usr/bin/env python3
"""tools/segmodel entry point (spec §13.1). Phase 1 has `fixtures` and `test`; the other commands arrive
with Phase 2. Stdlib only until it re-executes itself inside the training venv (run with python -I there,
so it puts its own folder on sys.path)."""
import argparse
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]


def venv_dir():
    if os.environ.get("WEBSMLM_SEGMODEL_VENV"):
        return Path(os.environ["WEBSMLM_SEGMODEL_VENV"])
    if os.name == "nt":
        return Path(os.environ["LOCALAPPDATA"]) / "webSMLM" / "segmodel" / "venv-train"
    return Path.home() / ".local" / "share" / "webSMLM" / "segmodel" / "venv-train"


def main(argv):
    p = argparse.ArgumentParser(prog="segmodel")
    sub = p.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fixtures", help="write the browser test fixtures (spec §14)")
    f.add_argument("--out", type=Path)
    f.add_argument("--bench", action="store_true")
    f.add_argument("--trained", action="store_true")
    sub.add_parser("test", help="run the kit's unit tests")
    a = p.parse_args(argv)
    v = venv_dir()
    if Path(sys.prefix).resolve() != v.resolve():
        py = v / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if not py.exists():
            sys.exit(f"segmodel {a.cmd}: no training environment at {v} — set WEBSMLM_SEGMODEL_VENV to a Python 3.12 "
                     "venv with torch 2.15.0, numpy, scipy and safetensors (the setup command arrives in Phase 2).")
        sys.exit(subprocess.call([str(py), "-I", str(Path(__file__).resolve()), *argv]))
    sys.path.insert(0, str(HERE))
    for s in (sys.stdout, sys.stderr):
        s.reconfigure(encoding="utf-8")
    if a.cmd == "test":
        import unittest
        suite = unittest.defaultTestLoader.discover(str(HERE / "tests"), top_level_dir=str(HERE))
        sys.exit(0 if unittest.TextTestRunner(verbosity=1).run(suite).wasSuccessful() else 1)
    if a.trained:
        sys.exit("segmodel fixtures: --trained needs the training pipeline (Phase 2) — run without it.")
    if not a.out and not a.bench:
        sys.exit("segmodel fixtures: give --out DIR and/or --bench — see spec §14.")
    from segmodel.export import cases
    cases.make_fixtures(a.out, a.bench, REPO)


if __name__ == "__main__":
    main(sys.argv[1:])
```

- [ ] **Step 5: Run the kit tests**

Run: `cd tools/segmodel && "$LOCALAPPDATA/webSMLM/segmodel/venv-train/Scripts/python.exe" -m unittest discover -s tests -t .`
Expected: `Ran 27 tests … OK` (21 existing + 6 new). Also `python tools/segmodel/segmodel.py test` (system
Python re-executes into the venv) → same result.

- [ ] **Step 6: Generate the fixtures and the bench file**

```sh
printf '*.safetensors binary\n' > .gitattributes
python tools/segmodel/segmodel.py fixtures --out tests/fixtures/segmodel
python tools/segmodel/segmodel.py fixtures --bench
git check-attr binary tests/fixtures/segmodel/tiny-d2-bilinear-f16-1.0.0.safetensors
```
Expected: four paths with sizes whose total is ≤ 204,800 bytes; the bench path
`…/temp/segmodel/bench/rod-bf-unet16-seeded-0.0.0.safetensors`; `…: binary: set`. Then the syntax check prints
`SYNTAX OK`.

- [ ] **Step 7: Commit**

```sh
git add .gitattributes tools/segmodel webSMLM.html tests/fixtures/segmodel
git commit -m "segmodel: Phase 1 minimum kit and the seeded fixtures A/B" -m "SegUNet and its contract-1 graph, BN folding and the F16/I8 cast, the two-pass writer and verifying reader, a torch graph executor, and the reference pipeline that runs webSMLM's own pre- and post-processing through the bridge (now also segSizePlan and segMinAreaPx). segmodel.py fixtures writes fixtures A (D2 bilinear F16) and B (D3 nearest I8, aux output) with their cases files; --bench writes a seeded v1-topology file into temp/."
```

**Acceptance:** the kit tests pass; the four fixtures exist, total ≤ 200 KB, and are marked binary; every case
has 2–10,000 cells; `native` scores below and `ood` above the stored threshold; the bench file exists (not staged).

---------------------------------------------------------------------------------------------------

### Task 2: `parseSegModel` (R0–R14) and the format test

**Model tier:** standard — a long validator, but every rule and message is given below.

**Files:**
- Modify: `webSMLM.html` MODULE: segmodel — add after `segFail` (~line 20244): `segRefusal`, `segSha256Hex`,
  `segValidateModel`, `segRunAsync`, `segSelfTestDiff`, `parseSegModel`
- Create: `tests/lib/segmodel-fixture.mjs`
- Create: `tests/io/test-segmodel-format.mjs`
- Modify: `tools/package.json` (`"io:test:segmodel-format": "node ../tests/io/test-segmodel-format.mjs"`),
  `tests/run-suite.mjs` (roster line `T('io', 'segmodel-format', 'test-segmodel-format.mjs'),` after the
  `resident-bytes` line)

**Interfaces:**
- Consumes: `parseSafetensors`, `stTypedView`, `decodeF16`, `segCompileGraph` (throws `segFail` errors with
  `.segCode`, `.segArgs`), `segForwardTile`, `segArenaBytes`, `fmtBytes`, `tick`.
- Produces:
  - `segRefusal(code, file, ...args) → string` (codes `R0`…`R14`, `R10p`, `R13m`, `R13w`).
  - `async parseSegModel(buf, name, {onLog=()=>{}, maxFileBytes=SEG_MAX_FILE_BYTES, maxParams=SEG_MAX_PARAMS, cpuArenaBudget=Infinity, availBytes=Infinity, copies=1, runSelfTest=null}={}) → model`;
    throws `Error(<R message>)`. `runSelfTest(model, input, W, H) → Promise<Float32Array n_out×H×W>`; null = this thread.
  - **Model object:** `{key, fileName, desc, name, version, compiled /* segCompileGraph result without wts */,
    wts: Float32Array, ood:{mean, std, ref, nRef, k, threshold, windowPx}, selftest:{input, output, W, H, maxDiff},
    paramCount, bytes /* wts.byteLength */, dtypes /* e.g. 'F16', 'I8', 'F16+F32' */, verified /* bool */,
    gpuOk:null, gpuSelfTest:null, lastUsed:0, lastRun:''}`.
  - `segSelfTestDiff(c, out, ref, parity) → {pass, maxDiff, d, tol}`; `async segRunAsync(gen, shouldStop=()=>false)`
    → the generator's return value, or `null` once `shouldStop()` is true (yields with `await tick()` per op).
  - `tests/lib/segmodel-fixture.mjs` exports `FIXTURE_DIR`, `FIXTURES`, `BENCH_MODEL`, `b64(buf)`,
    `readSegModel(buf)`, `writeSegModel(m, opts)`.

- [ ] **Step 1: Write `tests/lib/segmodel-fixture.mjs` (Node side)**

```js
// Segmentation-model fixtures for the browser tests: paths, and a Node reader/writer that builds the
// R0-R14 refusal variants (spec §14) with node:crypto SHA-256.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { repoRoot } from './launch.mjs';

export const FIXTURE_DIR = join(repoRoot, 'tests', 'fixtures', 'segmodel');
export const FIXTURES = {
  A: { model: join(FIXTURE_DIR, 'tiny-d2-bilinear-f16-1.0.0.safetensors'), cases: join(FIXTURE_DIR, 'tiny-d2-bilinear-f16-1.0.0.cases.safetensors') },
  B: { model: join(FIXTURE_DIR, 'tiny-d3-nearest-i8-1.0.0.safetensors'), cases: join(FIXTURE_DIR, 'tiny-d3-nearest-i8-1.0.0.cases.safetensors') },
};
export const BENCH_MODEL = join(repoRoot, 'temp', 'segmodel', 'bench', 'rod-bf-unet16-seeded-0.0.0.safetensors');
export const b64 = buf => Buffer.from(buf).toString('base64');
const sha = b => createHash('sha256').update(b).digest('hex');
const SIZE = { F64: 8, I64: 8, F32: 4, I32: 4, F16: 2, BF16: 2, I8: 1, U8: 1 };

// -> {metadata, model, modelText, tensors:[{name, dtype, shape, bytes(Buffer)}] in file order}
export function readSegModel(buf) {
  buf = Buffer.from(buf);
  const n = Number(buf.readBigUInt64LE(0)), header = JSON.parse(buf.subarray(8, 8 + n).toString('utf8'));
  const metadata = header.__metadata__ || {}; delete header.__metadata__;
  const tensors = Object.entries(header).map(([name, v]) => ({ name, dtype: v.dtype, shape: v.shape,
    bytes: Buffer.from(buf.subarray(8 + n + v.data_offsets[0], 8 + n + v.data_offsets[1])) }))
    .sort((a, b) => header[a.name].data_offsets[0] - header[b.name].data_offsets[0]);
  const modelText = metadata.model;
  return { metadata, model: JSON.parse(modelText), modelText, tensors };
}

// rehash: sync model.tensors with the new layout and recompute both hashes. rehash=false keeps the old
// hashes. The stored model text is opts.modelText when given (written as is; hashed when rehash), else
// JSON.stringify of the (possibly edited) model. order 'width' (writer order: wider dtypes first, then
// name) or 'given'. mutateHeader(header) runs last.
export function writeSegModel({ metadata, model, tensors }, { rehash = true, order = 'width', mutateHeader = null, modelText } = {}) {
  const list = order === 'given' ? tensors : [...tensors].sort((a, b) => (SIZE[b.dtype] - SIZE[a.dtype]) || (a.name < b.name ? -1 : 1));
  const entries = {}; let pos = 0;
  for (const t of list) { entries[t.name] = { dtype: t.dtype, shape: t.shape, data_offsets: [pos, pos + t.bytes.length] }; pos += t.bytes.length; }
  const data = Buffer.concat(list.map(t => t.bytes));
  const meta = { ...metadata };
  if (rehash) {
    const m = { ...model, tensors: JSON.parse(JSON.stringify(entries)) };
    meta.model = modelText ?? JSON.stringify(m);
    meta.model_sha256 = sha(Buffer.from(meta.model, 'utf8'));
    meta.data_sha256 = sha(data);
  } else meta.model = modelText ?? JSON.stringify(model);
  const header = { __metadata__: meta, ...entries };
  if (mutateHeader) mutateHeader(header);
  let h = Buffer.from(JSON.stringify(header), 'utf8');
  h = Buffer.concat([h, Buffer.alloc((8 - ((8 + h.length) % 8)) % 8, 0x20)]);
  const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(h.length));
  return Buffer.concat([n, h, data]);
}
```

- [ ] **Step 2: Write the failing format test** `tests/io/test-segmodel-format.mjs`

Structure: `launchPage({headless:true})`; a page helper `parse(buf, name, opts)` that sends `b64(buf)` and runs
`parseSegModel` in the page, returning `{ok:true, key, D:m.compiled.D, maxDiff:m.selftest.maxDiff, wts:Array.from(m.wts)}`
or `{ok:false, msg:e.message}`; collect every result into `results` and finish with
`writeResults('test-segmodel-format', {results})`, `console.log('Segmentation model format checks passed.')`.
Name every variant file `v.safetensors`. Assertions (all must exist):

1. **Sniff false** (`await page.evaluate(...)`, `stSniff(new Uint8Array(bytes), 4096)` for each 9-byte head):
   TIFF LE `49 49 2A 00 08 00 00 00 00`; TIFF BE `4D 4D 00 2A 00 00 00 08 00`; BigTIFF `49 49 2B 00 08 00 00 00 10`;
   ND2 `DA CE BE 0A 00 00 00 00 00`; FITS `"SIMPLE  ="`; JSON `{"a": 1} ` (first 9 bytes); CSV `id,frame,x`
   (first 9 bytes) → all `false`; fixture A's first 9 bytes with its real size → `true`.
2. **Fixtures parse:** A → `ok`, `key` matches `/^[0-9a-f]{12}$/`, `D===2`; B → `ok`, `D===3`; both
   `maxDiff <= 1e-4`.
3. **Every refusal**, built from A with `readSegModel` + `writeSegModel` unless B is named. `startsWith(x)` means
   `msg.startsWith(x)`; `=` means exact equality.

| Variant | Build | Expected `msg` |
|---|---|---|
| R0 | A unchanged, opts `{maxFileBytes:1000}` | starts `!!! Load model: v.safetensors is ` and ends `, over the 256 MB limit for model files — use a smaller model.` |
| R1a | 4096 bytes: TIFF LE head + zeros | = `!!! Load model: v.safetensors is not a safetensors file (bad header length or no "{") — choose a .safetensors file written by tools/segmodel.` |
| R1b | A without its last byte | starts `!!! Load model: v.safetensors is not a safetensors file (the data buffer is` |
| R2 | `metadata.format='other'` | = `!!! Load model: v.safetensors is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.` |
| R3 | `metadata.contract='2'` | = `!!! Load model: v.safetensors uses model contract 2, but this build reads contract 1 — update webSMLM, or re-export the model for contract 1.` |
| R4 | opts `{modelText:'{not json'}` (rehash) | starts `!!! Load model: v.safetensors has an invalid model description (`, contains `JSON`, ends `) — re-export it with tools/segmodel.` |
| R5a | `model.name='Changed'`, opts `{rehash:false}` | = `!!! Load model: v.safetensors is damaged (model_sha256 does not match) — download or export the file again.` |
| R5b | last tensor's last byte `^=1`, opts `{rehash:false, modelText:base.modelText}` (the original text, from `readSegModel`) | = `… is damaged (data_sha256 does not match) — …` (full text as R5a with `data_sha256`) |
| R5c | rehash, `mutateHeader` swaps `data_offsets` of `enc0.conv1.weight` and `dec0.conv1.weight` | = `… is damaged (tensor table does not match) — …` |
| R6a | `model.name='a!!!b'` | = `!!! Load model: v.safetensors has an invalid model description (name: contains "!!!") — re-export it with tools/segmodel.` |
| R6b | `model.description='bell\u0007'` | = `… (description: contains a control character) — …` |
| R6c | `model.input.pixel_size_nm.min=5` | = `… (input.pixel_size_nm.min: must be a number from 10 to 1000) — …` |
| R6d | `model.input.extra=1` | = `… (input.extra: is not a contract-1 key) — …` |
| R7 | `model.graph.ops[0].op='conv_transpose2d'` | = `!!! Load model: v.safetensors uses op "conv_transpose2d" (node enc0.conv0), which contract 1 does not have — export with conv2d, maxpool2d, upsample2d and concat only.` |
| R8 | op `dec1.up`: `align_corners=true` | = `!!! Load model: v.safetensors node dec1.up: align_corners=true is not supported — export with nn.Upsample(mode='bilinear', align_corners=False)` |
| R9 | `model.graph.outputs[0].from='dec0.conv1'` | = `!!! Load model: v.safetensors has an invalid graph (node dec0.conv1: output "foreground" must come from a conv2d that no other op reads) — re-export it with tools/segmodel.` |
| R10a | `model.postprocess.id='flow-euler'` | = `!!! Load model: v.safetensors asks for post-processing "flow-euler", which this build does not have (known: distance-watershed) — update webSMLM.` |
| R10b | `model.postprocess.params.extra=1` | = `!!! Load model: v.safetensors post-processing parameter "extra" is not known for distance-watershed — re-export it with tools/segmodel.` |
| R11a | `head.bias` → dtype `BF16`, shape [2], 4 zero bytes | = `!!! Load model: v.safetensors tensor head.bias: dtype BF16 is not allowed; contract 1 accepts F32, F16, and I8 with <op>.weight_scale — re-export it.` |
| R11b | add `head.weight_zero_point` F32 [2] | starts `!!! Load model: v.safetensors tensor head.weight_zero_point: is not a contract-1 tensor name;` |
| R11c | B without `enc0.conv0.weight_scale` | starts `!!! Load model: v.safetensors tensor enc0.conv0.weight: I8 needs enc0.conv0.weight_scale;` |
| R11d | A plus `enc0.conv0.weight_scale` F32 [4] | starts `!!! Load model: v.safetensors tensor enc0.conv0.weight_scale: is only allowed with an I8 weight;` |
| R12 | `head.bias` bytes = F32 `[NaN, 0]` | = `!!! Load model: v.safetensors contains non-finite values in head.bias — re-export it.` |
| R13a | A, opts `{maxParams:100}` | = `!!! Load model: v.safetensors has 0.01 M parameters, over the 33.5 M limit of this runtime — use a smaller model.` |
| R13b | A, opts `{cpuArenaBudget:1024}` | starts `!!! Load model: v.safetensors needs ` and ends `of working memory for its smallest tile, over the 0 MB per segmentation worker — use a smaller model.` |
| R13c | A, opts `{availBytes:1000, copies:3}` | starts `!!! Load model: v.safetensors needs ` and ends `for its weights (3 copies), over the memory budget — free memory or raise Total memory budget.` |
| R14 | `selftest.output` first float += 1 (rehash) | matches `/^!!! Load model: v\.safetensors failed its self-test on the CPU \(max difference [0-9.e+-]+, allowed 1\.00e-4\) — this build computes the model differently; report it with the file\.$/` |

4. **Misaligned tensor read:** B rewritten with `order:'given'` and `enc0.conv0.weight` (I8, 54 bytes) first,
   the rest in writer order → `ok`, and `wts` equals B's `wts` element for element.
5. **F16 table = Float16Array path:** in the page, for all 65,536 codes, `decodeF16(u16)[i]` vs `f16ToF32(i)`:
   equal by `Object.is`, or both NaN; mismatches = 0. If `typeof Float16Array!=='function'`, print
   `SKIP F16 table check: this browser has no Float16Array` and skip only this item.
6. **I8 decode:** parse B, and for `enc0.conv0`: `parseSafetensors` the raw buffer, `q = stTypedView(t, Int8Array)`,
   `s = stTypedView(scale, Float32Array)`; for every i, `m.wts[op.wOff+i] === Math.fround(q[i]*s[Math.floor(i/9)])`.
7. **No crypto.subtle (Review Focus 5):** in one evaluate: `Object.defineProperty(crypto,'subtle',{value:undefined,configurable:true})`,
   parse A with `onLog` collecting lines → `ok`, `verified===false`, lines include exactly
   `!!! Load model: checksums not verified (this page is not in a secure context) — open webSMLM from a file or over https to verify model files.`;
   then `delete crypto.subtle`.

- [ ] **Step 3: Run it to see it fail**

Run: `node tests/io/test-segmodel-format.mjs` → fails with `parseSegModel is not defined` (page evaluate error).

- [ ] **Step 4: Implement in `webSMLM.html` (MODULE: segmodel, after `segFail`)**

`segRefusal` — one switch returning the Global Constraints texts:
```js
// The refusal texts of §3.9 in one place. R10p: unknown post-processing parameter; R13m/R13w: the working
// memory and weights checks of R13.
function segRefusal(code, file, ...a){
  const m='!!! Load model: '+file;
  switch(code){
    case 'R0':  return `${m} is ${a[0]}, over the 256 MB limit for model files — use a smaller model.`;
    case 'R1':  return `${m} is not a safetensors file (${a[0]}) — choose a .safetensors file written by tools/segmodel.`;
    case 'R2':  return `${m} is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.`;
    case 'R3':  return `${m} uses model contract ${a[0]}, but this build reads contract 1 — update webSMLM, or re-export the model for contract 1.`;
    case 'R4':  return `${m} has an invalid model description (${a[0]}) — re-export it with tools/segmodel.`;
    case 'R5':  return `${m} is damaged (${a[0]} does not match) — download or export the file again.`;
    case 'R6':  return `${m} has an invalid model description (${a[0]}: ${a[1]}) — re-export it with tools/segmodel.`;
    case 'R7':  return `${m} uses op "${a[0]}" (node ${a[1]}), which contract 1 does not have — export with conv2d, maxpool2d, upsample2d and concat only.`;
    case 'R8':  return `${m} node ${a[0]}: ${a[1]}=${a[2]} is not supported — ${a[3]}`;
    case 'R9':  return `${m} has an invalid graph (node ${a[0]}: ${a[1]}) — re-export it with tools/segmodel.`;
    case 'R10': return `${m} asks for post-processing "${a[0]}", which this build does not have (known: distance-watershed) — update webSMLM.`;
    case 'R10p':return `${m} post-processing parameter "${a[0]}" is not known for distance-watershed — re-export it with tools/segmodel.`;
    case 'R11': return `${m} tensor ${a[0]}: ${a[1]}; contract 1 accepts F32, F16, and I8 with <op>.weight_scale — re-export it.`;
    case 'R12': return `${m} contains non-finite values in ${a[0]} — re-export it.`;
    case 'R13': return `${m} has ${a[0]} M parameters, over the 33.5 M limit of this runtime — use a smaller model.`;
    case 'R13m':return `${m} needs ${a[0]} of working memory for its smallest tile, over the ${a[1]} per segmentation worker — use a smaller model.`;
    case 'R13w':return `${m} needs ${a[0]} for its weights (${a[1]} copies), over the memory budget — free memory or raise Total memory budget.`;
    case 'R14': return `${m} failed its self-test on the CPU (max difference ${a[0]}, allowed ${a[1]}) — this build computes the model differently; report it with the file.`;
  }
  return `${m}: ${a.join(' ')}`;
}
async function segSha256Hex(bytes){
  const h=new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(h, b=>b.toString(16).padStart(2,'0')).join('');
}
```

`segValidateModel(desc)` — R6 schema (§3.5). Throw with `segFail('R6', path, problem)`. Path syntax: dotted keys,
`[i]` for array items (`graph.outputs[1].name`, `citation[0].text`). Order:
1. **Header strings:** walk every string value in `desc` (recursively, keys in object order): if
   `/[\u0000-\u001f\u007f]/` matches → problem `contains a control character`; for the five paths `id`, `name`,
   `description`, `licence.spdx`, `citation[i].text`: if it contains `!!!` → problem `contains "!!!"`.
2. **Fields** in this order (a missing required key → problem `is missing`):

| Path | Rule | Problem text |
|---|---|---|
| `schema` | `=== 'webSMLM-segmodel/'+SEG_CONTRACT` | `must be "webSMLM-segmodel/1"` |
| `id` | `/^[a-z0-9][a-z0-9-]{0,39}$/` | `must match ^[a-z0-9][a-z0-9-]{0,39}$` |
| `name` | string, length 1–60 | `must be a string of 1–60 characters` |
| `version` | `/^\d+\.\d+\.\d+$/` | `must be a version like 1.0.0` |
| `created` | `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/` | `must be an ISO-8601 UTC time like 2026-12-01T10:00:00Z` |
| `task` | `=== 'instance-segmentation'` | `must be "instance-segmentation"` |
| `description` (optional) | string ≤ 500 | `must be a string of at most 500 characters` |
| `licence` | object; `licence.spdx` non-empty string; `licence.url` absent or string | `must be an object` / `must be a non-empty string` / `must be a string` |
| `citation` (optional) | array; item object; `.text` string; `.doi` absent, null or string | `must be a list` / `must be a string` |
| `training_data` | object; `.sha256` `/^[0-9a-f]{64}$/`; `.sources` array of objects with `name` string, `kind` ∈ {synthetic, real}, `licence` string, `n_images` integer ≥ 0, `labels` absent or string, `config_sha256` absent or hex64; `.split_rule` string; `.test_only` array of strings | `must be 64 lowercase hex characters` / `must be synthetic or real` / `must be an integer ≥ 0` / `must be a string` / `must be a list of strings` |
| `input` | object; keys ⊆ {channels, modality, pixel_size_nm, normalisation, pad} | `input.<k>: is not a contract-1 key` |
| `input.channels` | `=== 1` | `must be 1` |
| `input.modality` | non-empty array, distinct values from {brightfield, phase-contrast, fluorescence, dic} | `must be a non-empty list from brightfield, phase-contrast, fluorescence, dic` |
| `input.pixel_size_nm` | keys ⊆ {min, max, nominal}; `min`, `max` finite numbers in [10, 1000]; `min < max`; `nominal` absent or in [min, max] | `must be a number from 10 to 1000` / path `input.pixel_size_nm`: `min must be below max` / `must lie between min and max` |
| `input.normalisation` | keys ⊆ {kind, lo, hi, clip, invert}; `kind==='percentile'`; `lo` number 0–50; `hi` number 50–100; `lo < hi`; `clip` null or `[a,b]` numbers with `a < b`; `invert` boolean | `must be "percentile"` / `must be a number from 0 to 50` / `must be a number from 50 to 100` / `lo must be below hi` / `must be null or [a, b] with a < b` / `must be true or false` |
| `input.pad` | keys ⊆ {multiple, mode}; `multiple` positive integer; `mode==='reflect'` | `must be a positive integer` / `must be "reflect"` |
| `graph` | object; keys ⊆ {ops, outputs} | `graph.<k>: is not a contract-1 key` |
| `graph.ops` | array of 1–256 objects; each `.id` string `/^[a-z][a-z0-9_.]{0,63}$/`, not `input`, not starting `selftest.` or `ood.`, unique (op keys and params are R7/R8 in the compiler) | `must be a list of 1–256 ops` / `must match ^[a-z][a-z0-9_.]{0,63}$ and not be input, selftest.* or ood.*` / `"<id>" is used twice` |
| `graph.outputs` | array of 1–8 objects; keys ⊆ {name, from, channel, act}; `name` `/^[a-z_]{1,32}$/` unique; `from` string; `channel` integer ≥ 0; `act` ∈ {none, sigmoid} | `must be a list of 1–8 outputs` / `is not a contract-1 key` / `must match ^[a-z_]{1,32}$` / `"<name>" is used twice` / `must be an integer ≥ 0` / `must be none or sigmoid` |
| `ood` | keys ⊆ {feature, window_px, k, metric, threshold, margin, n_reference, n_calibration}; `feature` string; `window_px` integer 64–1024; `k` integer 1–32; `metric==='rms-standardised'`; `threshold` number > 0; `margin` number 1–2; `n_reference` integer 8–1024; `n_calibration` integer ≥ 0 | `is not a contract-1 key` / `must be an integer from 64 to 1024` / `must be an integer from 1 to 32` / `must be "rms-standardised"` / `must be a number > 0` / `must be a number from 1 to 2` / `must be an integer from 8 to 1024` / `must be an integer ≥ 0` |
| `metrics` | object | `must be an object` |
| `parity` | keys ⊆ {atol, rtol}; `atol` number > 0; `rtol` number ≥ 0 (values above 1e-3 / 1e-2 are capped when used, not refused) | `is not a contract-1 key` / `must be a number > 0` / `must be a number ≥ 0` |
| `tensors` | object | `must be an object` |

`postprocess` is checked in `parseSegModel` (step R10 below), not here.

`segRunAsync`, `segSelfTestDiff`:
```js
// Drives a segForwardTile() generator on this thread, yielding to the event loop after every op.
async function segRunAsync(gen, shouldStop=()=>false){
  for(;;){ const r=gen.next(); if(r.done) return r.value; if(shouldStop()) return null; await tick(); }
}
// Self-test comparison (§4.6): sigmoid outputs within atol, others within atol + rtol·|ref|; atol and
// rtol capped at 1e-3 and 1e-2. Reports the worst violation (or the largest difference when none).
function segSelfTestDiff(c, out, ref, parity){
  const atol=Math.min(parity.atol,1e-3), rtol=Math.min(parity.rtol,1e-2), n=ref.length/c.outputs.length;
  let maxDiff=0, worst=null;
  c.outputs.forEach((q,k)=>{ for(let i=k*n;i<(k+1)*n;i++){
    const d=Math.abs(out[i]-ref[i]), tol=q.act==='sigmoid' ? atol : atol+rtol*Math.abs(ref[i]);
    if(!(d<=maxDiff)) maxDiff=d;
    if(!(d<=tol) && (!worst || !(d-tol<=worst.d-worst.tol))) worst={d,tol};
  } });
  return {pass:!worst, maxDiff, d:worst?worst.d:maxDiff, tol:worst?worst.tol:atol};
}
```

`parseSegModel(buf, name, opts)` — the validation order (ruling 1). Each failing step throws
`new Error(segRefusal(code, name, …))`:
1. **R0** `buf.byteLength > maxFileBytes` → `R0(fmtBytes(buf.byteLength))`.
2. **R1** `st = parseSafetensors(buf)`; on throw → `R1(e.message)`.
3. **R2** `st.metadata.format !== SEG_FORMAT`.
4. **R3** `st.metadata.contract !== SEG_CONTRACT` → `R3(st.metadata.contract ?? '(none)')`.
5. **R4** `desc = JSON.parse(st.metadata.model)` (missing model → parse of `undefined` → R4 with the error
   text); a non-object or array → `R4('not a JSON object')`.
6. **R5** If `globalThis.crypto && crypto.subtle`: `model_sha256` (must equal `await segSha256Hex(new TextEncoder().encode(st.metadata.model))`
   and match `/^[0-9a-f]{64}$/`) → `R5('model_sha256')`; then the tensor table: same key sets of `desc.tensors`
   and `st.header` minus `__metadata__`, and `JSON.stringify(desc.tensors[k]) === JSON.stringify(st.header[k])`
   for each → else `R5('tensor table')`; then `data_sha256` over `new Uint8Array(buf, st.dataOffset)` →
   `R5('data_sha256')`. `verified=true`. Without `crypto.subtle`: still run the tensor-table check, call
   `onLog` with the checksum warning, `verified=false`.
7. **R6** `segValidateModel(desc)` (catch `segFail` → `R6(path, problem)`).
8. **R10** `pp=desc.postprocess`: not an object → `R6('postprocess','is missing')`; keys ⊆ {id, params} else
   `R6('postprocess.<k>','is not a contract-1 key')`; `pp.id !== 'distance-watershed'` → `R10(pp.id)`;
   `pp.params` object else `R6('postprocess.params','must be an object')`; any key outside
   {fg_threshold, h_min, min_area_um2} → `R10p(key)`; then `fg_threshold` number 0.05–0.95, `h_min` number 0–1,
   `min_area_um2` number 0–10, each missing → `R6('postprocess.params.<p>','is missing')`, out of range →
   `R6('postprocess.params.<p>','must be a number from <lo> to <hi>')`; finally the graph outputs must include
   names `foreground` and `distance` → else `R6('graph.outputs','distance-watershed needs outputs named foreground and distance')`.
9. **R11, before decoding** (tensor names from `st.tensors`; op ids from `desc.graph.ops`): a name is allowed when
   it is `<opId>.weight`, `<opId>.bias` or `<opId>.weight_scale` for **any** op id in `desc.graph.ops`, or one of
   `selftest.input`, `selftest.output`, `ood.mean`, `ood.std`, `ood.reference`; otherwise
   `R11(name,'is not a contract-1 tensor name')`. Then in header order: dtype ∉ {F32, F16, I8} →
   `R11(name, 'dtype <dt> is not allowed')`; `.bias` dtype I8 → `R11(name,'must be F32 or F16')`;
   `<id>.weight` I8 without `<id>.weight_scale` → `R11('<id>.weight','I8 needs <id>.weight_scale')`;
   `<id>.weight_scale` with a non-I8 weight → `R11(name,'is only allowed with an I8 weight')`;
   `.weight_scale` dtype I8 → `R11(name,'must be F32 or F16')`; `.weight_scale` shape ≠ `[weight.shape[0]]` →
   `R11(name, 'shape [<s>] should be [<cout>]')`; `selftest.*`, `ood.mean`, `ood.std` dtype ≠ F32 →
   `R11(name,'must be F32')`; `ood.reference` dtype I8 → `R11(name,'must be F16 or F32')`; any of the five
   fixed tensors missing → `R11(name,'missing')`.
10. **R13 parameters** (before decoding): `n = Σ numel` of every `*.weight` and `*.bias` tensor; `n > maxParams`
    → `R13((n/1e6).toFixed(2))`.
11. **Decode** every tensor to `{data: Float32Array, shape}`: F32 `stTypedView(t, Float32Array)`; F16
    `decodeF16(stTypedView(t, Uint16Array))`; I8 weight: `q=stTypedView(t, Int8Array)`, per element
    `Math.fround(q[i]*s[Math.floor(i/(numel/cout))])` with the decoded scale.
12. **Compile:** `c = segCompileGraph(desc, decoded)`; catch an error with `.segCode` and rethrow
    `segRefusal(e.segCode, name, ...e.segArgs)`.
13. **R11 after compile:** every `<id>.weight|.bias|.weight_scale` whose op is not a conv2d →
    `R11(name, 'belongs to a <op> op, which has no weights')`; `ood.mean`/`ood.std` shape `[c.featCh]`, else
    `R11(name, 'shape [<s>] should be [<C>]')`; `ood.reference` shape `[desc.ood.n_reference, c.featCh]`;
    every `ood.std` value > 0 else `R11('ood.std','values must be > 0')`; `selftest.input` shape `[1, c.cin, h, w]`
    with h, w multiples of `2^D` in 32–256, else `R11('selftest.input', 'shape [<s>] should be [1, <cin>, h, w] with h and w multiples of <P> from 32 to 256')`;
    `selftest.output` shape `[1, c.outputs.length, h, w]`.
14. **R12** first tensor (header order) with a non-finite decoded value → `R12(name)`.
15. **R13 working memory:** `E0 = 2*c.halo + (1<<c.D)`; `need = segArenaBytes(c, E0, E0, true)`;
    `need > cpuArenaBudget` → `R13m(fmtBytes(need), fmtBytes(cpuArenaBudget))`.
16. **R13 weights:** `c.wts.byteLength*copies > availBytes` → `R13w(fmtBytes(c.wts.byteLength*copies), copies)`.
17. Build the model object (Interfaces above). `key = model_sha256.slice(0,6) + data_sha256.slice(0,6)` from
    the metadata strings; `compiled` = `c` without `wts` (`const {wts, ...compiled} = c`); `ood.ref` = decoded
    reference, `nRef = desc.ood.n_reference`, `k`, `threshold`, `windowPx = desc.ood.window_px`; `selftest.W/H`
    from the input shape; `dtypes` = sorted unique dtypes of the `.weight` tensors joined by `+`.
18. **R14:** `out = runSelfTest ? await runSelfTest(model, input, W, H) : (await segRunAsync(segForwardTile(compiled, wts, input, W, H))).out`;
    `r = segSelfTestDiff(compiled, out, expected, desc.parity)`; `!r.pass` →
    `R14(r.d.toExponential(2), r.tol.toExponential(2))`; else `model.selftest.maxDiff = r.maxDiff`; return model.

`parseSegModel` touches no DOM and no module state (it may call `tick`).

- [ ] **Step 5: Run and pass**

`node tests/io/test-segmodel-format.mjs` → ends with `Segmentation model format checks passed.`, exit 0.
Syntax check → `SYNTAX OK`.

- [ ] **Step 6: Commit**

```sh
git add webSMLM.html tests/lib/segmodel-fixture.mjs tests/io/test-segmodel-format.mjs tools/package.json tests/run-suite.mjs
git commit -m "segmodel: parseSegModel with the R0-R14 refusals, and the format test" -m "Validates a contract-1 file in the spec's order: framing, format, contract, description, hashes and tensor table (crypto.subtle; a warning without it), schema, post-processing, tensor names and dtypes, graph, finiteness, size and memory caps, and the CPU self-test. tests/lib/segmodel-fixture.mjs writes the refusal variants."
```

**Acceptance:** every variant gives its exact text; both fixtures parse with self-test ≤ 1e-4; no new code reads
the DOM inside `parseSegModel`.

---------------------------------------------------------------------------------------------------

### Task 3: CPU interpreter checks

**Model tier:** standard — test code; the halo cross-check is an independent backward computation given below.

**Files:**
- Create: `tests/cpu/test-segmodel-cpu.mjs`
- Modify: `tests/lib/segmodel-fixture.mjs` — add `readCases(buf)`, `TREF_SRC`, `BACK_HALO_SRC`
- Modify: `tools/package.json` (`"cpu:test:segmodel-cpu": "node ../tests/cpu/test-segmodel-cpu.mjs"`),
  `tests/run-suite.mjs` (`T('cpu', 'segmodel-cpu', 'test-segmodel-cpu.mjs'),` after the `watershed-ui` line)
- Modify only if a check fails because of a real bug: `webSMLM.html` MODULE: segmodel (fix it; never edit an
  expected value from the spec)

**Interfaces:**
- Consumes: `segConv2dCHWNaive`, `segConv2dCHW`, `segMaxPool2`, `segUpsample2`, `segCompileGraph`, `segTileHalo`,
  `segArenaBytes`, `segPickTile`, `segForwardTile`, `segRunSync`, `segForwardTiled`, `segOodWindows`,
  `segPercentile`, `segNormalise`, `segResample`, `segPostDistanceWatershed`, `segMinAreaPx`, `parseSegModel`.
- Produces: `readCases(buf) → {meta:[case…], t:(name)=>typed array}`; `TREF_SRC` (string; evaluated in the page
  it defines `window.trefModel(D, c0, n, mode, {nOut=2, featCout}={}) → {desc, tensors}` with zero weights and
  §3.4 op ids); `BACK_HALO_SRC` (defines `window.backHalo(c)`).

- [ ] **Step 1: Add the helpers**

`readCases` (Node): parse the u64 length and header like `readSegModel`; `meta = JSON.parse(metadata.cases)`;
`t(name)` returns a fresh aligned typed array of the tensor (F32 → Float32Array, F64 → Float64Array, I32 →
Int32Array) copied from the bytes.

`TREF_SRC` builds the T-ref graph of the spec's Terms table: per encoder level `l` (0..D−1) `n` convs
`enc<l>.conv<i>` (k 3, relu; cin = 1 for the first, else c_l = c0·2^l) then `enc<l>.pool`; `bott.conv<i>` (n convs,
cout c0·2^D); per decoder level l = D−1..0: `dec<l>.up` (mode; bilinear adds `align_corners:false`),
`dec<l>.cat` with `in:[enc<l>.conv<n−1>, dec<l>.up]`, `n` convs `dec<l>.conv<i>` (cin c_l + c_{l+1} for the
first); `head` k 1, cout `nOut`, act none. `desc = {input:{channels:1, pad:{multiple:2**D}}, graph:{ops, outputs:[{name:'foreground',from:'head',channel:0,act:'sigmoid'},{name:'distance',from:'head',channel:1,act:'sigmoid'}]}, ood:{feature:'bott.conv'+(n-1), window_px:16*2**D}}`;
`tensors[id+'.weight'] = {data:new Float32Array(cout*cin*k*k), shape:[cout,cin,k,k]}` and `.bias` likewise.
`featCout` overrides the bottleneck's cout (for rule 11).

`BACK_HALO_SRC` (independent of the code under test; spec §4.4.1 backward rules):
```js
window.backInterval = function backInterval(c, j, a, b){
  if(j<0) return [a,b];
  const o=c.ops[j];
  if(o.op==='conv2d'){ const r=(o.k-1)>>1; return backInterval(c,o.ins[0],a-r,b+r); }
  if(o.op==='maxpool2d') return backInterval(c,o.ins[0],2*a,2*b+1);
  if(o.op==='upsample2d') return o.bilinear ? backInterval(c,o.ins[0],Math.floor((a-1)/2),Math.floor((b+1)/2))
                                           : backInterval(c,o.ins[0],Math.floor(a/2),Math.floor(b/2));
  let lo=Infinity, hi=-Infinity;
  for(const k of o.ins){ const [l,h]=backInterval(c,k,a,b); lo=Math.min(lo,l); hi=Math.max(hi,h); }
  return [lo,hi];
};
window.backHalo = function(c){
  const P=1<<c.D, X=64*P; let need=0;
  for(const j of [...c.outputs.map(q=>q.op), c.featOp]){
    const l=c.ops[j].level, per=P>>l;
    for(let r=0;r<per;r++){
      need=Math.max(need, X-backInterval(c,j,(X>>l)+r,(X>>l)+r)[0]);
      need=Math.max(need, backInterval(c,j,(X>>l)-1-r,(X>>l)-1-r)[1]-(X-1));
    }
  }
  return Math.ceil(need/P)*P;
};
```

- [ ] **Step 2: Write the test** `tests/cpu/test-segmodel-cpu.mjs` (`launchPage({headless:true})`; inject
`TREF_SRC` and `BACK_HALO_SRC` with `page.evaluate(src => (0,eval)(src), …)`). Assertions:

1. **Naive = row-streaming:** for cin ∈ {1,3,5}, cout ∈ {1,4,6}, k ∈ {1,3}, act ∈ {none, relu, sigmoid},
   W×H ∈ {7×5, 16×16}, seeded `mulberry32(…)` inputs/weights in [−1,1]: every element of
   `segConv2dCHWNaive` equals `segConv2dCHW` (`Object.is`).
2. **Upsample docstring known answers** (`segUpsample2(…, bilinear=true, …)`): 2×2 `[1,2,3,4]` →
   `[1,1.25,1.75,2, 1.5,1.75,2.25,2.5, 2.5,2.75,3.25,3.5, 3,3.25,3.75,4]`; 3×3 `[1,2,0,3,4,0,0,0,0]` →
   `[1,1.25,1.75,1.5,0.5,0, 1.5,1.75,2.25,1.875,0.625,0, 2.5,2.75,3.25,2.625,0.875,0, 2.25,2.4375,2.8125,2.25,0.75,0, 0.75,0.8125,0.9375,0.75,0.25,0, 0,0,0,0,0,0]`;
   nearest 2×2 → `[1,1,2,2, 1,1,2,2, 3,3,4,4, 3,3,4,4]`.
3. **Maxpool:** 4×4 input `0..15` → `[5,7,13,15]`.
4. **Halo vs formula:** for D ∈ {3,4,5}, n ∈ {1,2,3}, mode ∈ {bilinear, nearest}, `c = segCompileGraph(trefModel(D,1,n,mode).desc, …tensors)`:
   `c.halo === (3*n + (mode==='bilinear'?1:0))*2**D` (v1 D=4, n=2: 112; nearest 96; D=3 n=2: 56/48).
5. **Halo vs backward computation:** for D ∈ {2,…,5}, n ∈ {1,2,3}, both modes: `backHalo(c) === c.halo`; and
   D=2, n=3, bilinear: `c.halo === 36`.
6. **v1 feature op:** `c4 = trefModel(4,16,2,'bilinear')` compiled: `segTileHalo({...c4, outputs:[]}) === 64` and
   `c4.halo === 112`.
7. **R9 rules 8–11** (catch, assert `e.segCode==='R9'`): rule 8 `outputs[0].from='dec0.conv1'`; rule 9 head
   `act:'relu'` with output act sigmoid; rule 10 `outputs[1].channel=2` on a cout-2 head; rule 11
   `trefModel(1,4,1,'nearest',{featCout:513})`.
8. **Buffer plan (v1):** `c4.scratchSlots===2`; exactly one buffer of kind `feat`, one of kind `out`, 4 of kind
   `concat`; `segArenaBytes(c4,608,608,false)===504*608*608`;
   `segArenaBytes(c4,E,E,true)-segArenaBytes(c4,E,E,false)===32*E*E+8*(E+2)*(E+2)` for E=608;
   `segPickTile(c4,4096,4096,192*1048576,true)===608`;
   `segPickTile(c4,4096,4096,256*1048576,false,128*1048576)===720`.
9. **Tiled = untiled (main thread):** parse fixture A (and B) in the page; padded random input 100×84 (A) /
   104×88 (B) with values in [−1,2] (seeded); `segForwardTiled` with E = max(Wp,Hp) vs E = `2*c.halo+2**D`,
   runner `(t,w,h)=>segRunSync(segForwardTile(c, m.wts, t, w, h))`: maps and feat equal element for element
   (`Object.is`), and `segOodWindows(feat, …, window_px)` equal; the small-E run has more than 1 tile.
10. **Fixture self-tests:** both models report `selftest.maxDiff <= 1e-4`.
11. **Percentiles and resample** (each case of both fixtures, `readCases`): `segPercentile(input,[lo,hi])` equals
    `<case>.pct` exactly; for resampled cases `segResample(segNormalise(input,lo,hi,norm), w, h, W2, H2)` is within
    `1e-6` of `<case>.norm_resampled`.
12. **Gate 2b:** `segPostDistanceWatershed(<case>.fg, <case>.dist, w, h, {fgThreshold: fg_threshold, hMin: h_min, minAreaPx: segMinAreaPx(min_area_um2, pxnm)})`
    equals `<case>.labels` element for element, for every case of A and B (the same loop; no fixture-specific code).

End: `writeResults('test-segmodel-cpu', {…})`, `console.log('Segmentation model CPU checks passed.')`.

- [ ] **Step 3: Run**

`node tests/cpu/test-segmodel-cpu.mjs` → `Segmentation model CPU checks passed.` If a check fails, find the cause
in `webSMLM.html` (start with `segTileHalo` against `backHalo`); fix the code, not the expected value.

- [ ] **Step 4: Commit**

```sh
git add tests/cpu/test-segmodel-cpu.mjs tests/lib/segmodel-fixture.mjs tools/package.json tests/run-suite.mjs
git commit -m "segmodel: CPU interpreter checks against the spec and the fixtures"
```
(add `webSMLM.html` and say what was fixed only if a fix was needed.)

**Acceptance:** all 12 checks pass; fixture B runs through the same loops as A.

---------------------------------------------------------------------------------------------------

### Task 4: `segmentWithModelCore` on the main thread

**Model tier:** most capable — the whole §5/§6/§11 pipeline, refusal order and cancellation.

**Files:**
- Modify: `webSMLM.html` MODULE: segmodel — `segForwardTiled` (two edits), new `SEG_PATH_NAMES`,
  `_segForwardCount`, `segModels`, `segModelsResidentBytes`, `segCpuArenaBudget`, `segChainRunner`,
  `segSourceFloat32`, `segForwardCpu`, `segmentWithModelCore`; fix the `SEG_GPU_ARENA_BYTES` comment to say
  `(segGpuArenaBudget, MODULE: gpu)`.
- Modify: `tests/lib/segmodel-fixture.mjs` — add `gate2a`, `gate2c`, `p99`
- Modify: `tests/cpu/test-segmodel-cpu.mjs` — add the core section

**Interfaces:**
- Consumes: Task 1 `segSizePlan`, `segMinAreaPx`; Task 2 model object, `segRunAsync`; existing pure functions.
- Produces:
  - `async segmentWithModelCore(model, img, w, h, {pxnm, useGpu=false, fgThreshold=0, hMin=0, shouldStop=()=>false, onLog=()=>{}, onProgress=()=>{}, stageTimings=null, maps=null, limitsOverride, arenaBytes, wg2D, cpuOnly=false, memBudgetGB}={})`
    → `{cancelled:true}` | `{labels:Int32Array(w*h), nCells, maps:{fg, dist}, ood:{score, threshold, flagged, windows, features}, info:{f, pT, W2, H2, resampled, path, tiles, msNetwork, msPost}}`;
    throws `Error(<message>)` on a refusal. `path` ∈ `'gpu' | 'cpu-workers' | 'cpu-main'`.
  - `async segForwardCpu(model, input, Wp, Hp, opts) → {maps, feat, tiles, path} | {cancelled:true}`.
  - `segChainRunner(runners, shouldStop) → runTile`; `segCpuArenaBudget(nWorkers=1, memBudgetGB=paramValue('memBudgetGB'))`;
    `const segModels=new Map()`; `segModelsResidentBytes()`; `let _segForwardCount=0`;
    `const SEG_PATH_NAMES={gpu:'GPU','cpu-workers':'CPU workers','cpu-main':'main thread'}`.
  - `segForwardTiled` now returns `{maps, feat, tiles}` and skips a tile whose runner resolved to `null`.
  - Test helpers `gate2a(a, ref, {sigmoid}) → {pass, max, p99}`, `gate2c(a, ref) → {pass, nA, nRef, matched, m}`.

- [ ] **Step 1: Add the comparators and the failing core tests**

```js
export const p99 = d => { const s = Float64Array.from(d).sort(); return s.length ? s[Math.floor(0.99 * (s.length - 1))] : 0; };
// Gate 2a: sigmoid maps max ≤ 1e-4 and p99 ≤ 2e-5; other values |Δ| ≤ 1e-4 + 1e-3·|ref|.
export function gate2a(a, ref, { sigmoid }) {
  const d = Array.from(ref, (r, i) => Math.abs(a[i] - r));
  const max = d.reduce((m, v) => (v > m || Number.isNaN(v) ? v : m), 0);
  const pass = sigmoid ? max <= 1e-4 && p99(d) <= 2e-5 : d.every((v, i) => v <= 1e-4 + 1e-3 * Math.abs(ref[i]));
  return { pass, max, p99: p99(d) };
}
// Gate 2c: |nA − nRef| ≤ m and ≥ nRef − m reference cells matched one-to-one at IoU ≥ 0.95 (IoU > 0.5 is
// one-to-one by construction), m = max(1, ⌊0.01·nRef⌋).
export function gate2c(a, ref) {
  const area = new Map(), areaR = new Map(), inter = new Map();
  for (let i = 0; i < ref.length; i++) {
    const x = a[i], y = ref[i];
    if (x) area.set(x, (area.get(x) || 0) + 1);
    if (y) areaR.set(y, (areaR.get(y) || 0) + 1);
    if (x && y) inter.set(x + ',' + y, (inter.get(x + ',' + y) || 0) + 1);
  }
  let matched = 0;
  for (const [k, n] of inter) { const [x, y] = k.split(',').map(Number); if (n / (area.get(x) + areaR.get(y) - n) >= 0.95) matched++; }
  const nA = area.size, nRef = areaR.size, m = Math.max(1, Math.floor(0.01 * nRef));
  return { pass: Math.abs(nA - nRef) <= m && matched >= nRef - m, nA, nRef, matched, m };
}
```
Add to `test-segmodel-cpu.mjs` (section "core"), for fixtures A and B (parsed with `parseSegModel`) and every case:
`r = await segmentWithModelCore(m, input, w, h, {pxnm, useGpu:false})` →
- `gate2a(r.maps.fg, case.fg, {sigmoid:true}).pass` and same for `dist`; window features: for each window `i`,
  `gate2a(r.ood.features[i], case.windows row i, {sigmoid:false}).pass`; OOD score relative
  `|r.ood.score − ood_score| ≤ 1e-3·ood_score`; `r.ood.flagged === ood_flagged` unless the score is within 1 % of
  the threshold;
- `gate2c(r.labels, case.labels).pass`;
- `r.info.f`, `pT`, `W2`, `H2`, `resampled` equal the case metadata; `r.info.path` is `'cpu-main'` (or
  `'cpu-workers'` once Task 5 lands and the page gets workers — accept both so this test stays valid);
- **counter:** `_segForwardCount` grew by 1 per call; a second call with
  `maps:{fg:r.maps.fg, dist:r.maps.dist, ood:r.ood, info:r.info}` leaves it unchanged and gives identical labels;
- **refusals (exact `e.message`)**, fixture A: all-7s 40×40 at 100 nm →
  `!!! Segmentation model: the source image is flat (no contrast between the 1th and 99th percentiles) — choose another image.`;
  rod image 40×40 at 700 nm → `!!! Segmentation model: Pixel size 700 nm is more than 4× outside Tiny A's 65–160 nm range — check Pixel size (nm).`;
  2048×2048 random at 640 nm → `!!! Segmentation model: the image is 2048×2048 px (8192×8192 px at 160 nm/px), over the 16.8-megapixel limit — crop the source image.`;
  12×12 at 16.25 nm → `!!! Segmentation model: the image is 3×3 px at 65 nm/px, smaller than the 4-px minimum — use a larger image.`;
- **resample info line:** the `up` case's `onLog` lines include
  `Segmentation model: Pixel size 250 nm is outside Tiny A's 65–160 nm range — resampled ×1.5625 to 160 nm (31×28 px).`;
- **not enough memory** (Review Focus 4): native case with `memBudgetGB:1e-6` → message starts
  `!!! Segmentation model: not enough memory for one tile (` and ends `available) — free memory or raise Total memory budget.`;
- **source conversion** (Review Focus 3): an `Int32Array` copy of the native case with pixel 0 set to `2**25` →
  `onLog` includes `Segmentation model: the source image has integer values above 2^24 — converted to float32 with rounding.`;
  a Float32Array with one NaN → `!!! Segmentation model: the source image contains a non-finite pixel — choose another image.`;
- **minimum size runs:** a 4×4 random integer image at 100 nm (A) returns `labels.length === 16` without throwing;
- **cancel:** `shouldStop:()=>true` → `{cancelled:true}`;
- **run log line** for the native case of A matches
  `/^Segmentation model Tiny A 1\.0\.0: \d+ cell\(s\) in 33×29 px; pixel size 100 nm; network on (main thread|CPU workers) in 1 tile\(s\), \d+ ms; distance-watershed \(foreground ≥ \d\.\d\d, seed dynamics 0\.20\) \d+ ms\.$/`.

Run `node tests/cpu/test-segmodel-cpu.mjs` → fails (`segmentWithModelCore is not defined`).

- [ ] **Step 2: Edit `segForwardTiled`**

In its `.then(r=>{` callback add `if(!r) return;` as the first statement, and change the final
`return {maps, feat};` to `return {maps, feat, tiles:tx.length*ty.length};`. Update its comment: "runTile …
returns a tile's {out, feat}, or null for a tile skipped after a stop".

- [ ] **Step 3: Implement the helpers and the core**

```js
const SEG_PATH_NAMES={gpu:'GPU', 'cpu-workers':'CPU workers', 'cpu-main':'main thread'};
let _segForwardCount=0;                        // test hook: network runs (a map-cache hit adds none)
// Loaded models, key -> model (§7.2): session-only, at most SEG_MAX_MODELS (Load model evicts the least
// recently selected); survives data loads, rotation and cropping.
const segModels=new Map();
function segModelsResidentBytes(){ let s=0; for(const m of segModels.values()) s+=m.bytes; return s; }
// Per-worker CPU arena budget (§4.5): min(cap, (B − R)/workers).
function segCpuArenaBudget(nWorkers=1, memBudgetGB=paramValue('memBudgetGB')){
  const cap=isMemoryConstrainedDevice() ? 64*1048576 : SEG_CPU_ARENA_BYTES;
  const R=(stack&&stack.residentBytes||0)+segModelsResidentBytes();
  return Math.min(cap, (effectiveMemBudgetBytes(memBudgetGB).bytes-R)/Math.max(1,nWorkers));   // {bytes, source}
}
// Tile runners that each take one tile at a time (a worker, or this thread); tiles are dealt round-robin.
// Once shouldStop() is true no further tile starts, and a skipped tile resolves to null.
function segChainRunner(runners, shouldStop){
  const tails=runners.map(()=>Promise.resolve()); let next=0;
  return (tile, EW, EH)=>{
    const k=next++%runners.length;
    const p=tails[k].then(()=>shouldStop() ? null : runners[k](tile, EW, EH));
    tails[k]=p.catch(()=>{});
    return p;
  };
}
// The source plane as float32 (§5.1): exact for integers below 2^24, logged when wider ones round;
// a non-finite pixel is refused.
function segSourceFloat32(img, onLog){
  const out=img instanceof Float32Array ? img : Float32Array.from(img);
  for(let i=0;i<out.length;i++) if(!Number.isFinite(out[i])) throw new Error('!!! Segmentation model: the source image contains a non-finite pixel — choose another image.');
  if((img instanceof Int32Array || img instanceof Uint32Array) && img.some(v=>Math.abs(v)>=16777216))
    onLog('Segmentation model: the source image has integer values above 2^24 — converted to float32 with rounding.');
  return out;
}
```
`segForwardCpu(model, input, Wp, Hp, {shouldStop, onLog, onProgress, arenaBytes, memBudgetGB})` (this task:
main thread only; Task 5 adds workers in front of it):
- `budget = arenaBytes ?? segCpuArenaBudget(1, memBudgetGB)`; `E = segPickTile(c, Wp, Hp, budget, true)`; if
  null → throw `!!! Segmentation model: not enough memory for one tile (${fmtBytes(segArenaBytes(c,m,m,true))} needed, ${fmtBytes(Math.max(0,budget))} available) — free memory or raise Total memory budget.`
  with `m = 2*c.halo+(1<<c.D)`.
- `onLog('!!! Segmentation model: running on the main thread (no workers); the page may pause for a few seconds.')`.
- One runner that reuses one arena (`nTiles = segTilePlan(Wp,E,c.halo).length*segTilePlan(Hp,E,c.halo).length`, `done=0`):
  `let ar=null; async (t,EW,EH)=>{ if(!ar||ar.EW!==EW||ar.EH!==EH) ar=segAllocArena(c,EW,EH); const r=await segRunAsync(segForwardTile(c, model.wts, t, EW, EH, ar), shouldStop); onProgress(100*(++done)/nTiles); return r; }`
  wrapped in `segChainRunner([...], shouldStop)`; `r = await segForwardTiled(c, input, Wp, Hp, E, run, shouldStop)`;
  return `r.cancelled ? r : {...r, path:'cpu-main'}`.

`segmentWithModelCore` — in this order (refusals before any O(pixels) work):
1. `d=model.desc`, `c=model.compiled`, `P=1<<c.D`, `rng=d.input.pixel_size_nm`, `pp=d.postprocess.params`,
   `fgT = fgThreshold || pp.fg_threshold`, `hM = hMin || pp.h_min`.
2. If `maps` is given: `fg=maps.fg, dist=maps.dist, ood=maps.ood, info={...maps.info}`; go to step 9.
3. `{pT,f,W2,H2} = segSizePlan(rng, w, h, pxnm)`; refuse `f > SEG_MAX_RESAMPLE || f < 1/SEG_MAX_RESAMPLE` (4×
   message), then `w*h > SEG_MAX_PIXELS || W2*H2 > SEG_MAX_PIXELS` (16.8-megapixel message), then
   `W2 < P || H2 < P` (minimum message with `<w′>×<h′>` = `W2×H2`).
4. `src = segSourceFloat32(img, onLog)`; `[lo,hi] = segPercentile(src, [norm.lo, norm.hi])`; refuse when
   `hi-lo <= 1e-6*Math.max(1,Math.abs(hi))` (flat message with `<lo>`/`<hi>` = `norm.lo`/`norm.hi`).
5. `x = segNormalise(src, lo, hi, norm)`; if `f !== 1`: `onLog(<resample info line>)`, `x = segResample(x, w, h, W2, H2)`.
6. `Wp = Math.ceil(W2/P)*P`, `Hp = …`, `input = segPadReflect(x, W2, H2, Wp, Hp)`;
   `t0 = performance.now()`; `net = await segForwardCpu(model, input, Wp, Hp, opts)` (Task 9 replaces this call
   with `segNetwork`); `if(net.cancelled || shouldStop()) return {cancelled:true}`; `_segForwardCount++`.
7. Crop each output plane to W2×H2 (row copies from `net.maps`); pick `foreground` and `distance` by name; if
   `f !== 1` resample both back with `segResample(plane, W2, H2, w, h)`. `msNetwork = performance.now()-t0`.
8. `features = segOodWindows(net.feat, c.featCh, Wp>>c.featLevel, Hp>>c.featLevel, c.featLevel, W2, H2, d.ood.window_px)`;
   `sc = segOodScore(features, model.ood.mean, model.ood.std, model.ood.ref, model.ood.nRef, model.ood.k)`;
   `ood = {score:sc.score, threshold:model.ood.threshold, flagged:sc.score>model.ood.threshold, windows:sc.windows, features}`;
   when flagged, `onLog(<OOD warning>)`; `info = {f, pT, W2, H2, resampled:f!==1, path:net.path, tiles:net.tiles, msNetwork, msPost:0}`.
9. `t1`; `labels = segPostDistanceWatershed(fg, dist, w, h, {fgThreshold:fgT, hMin:hM, minAreaPx:segMinAreaPx(pp.min_area_um2, pxnm)})`;
   `info.msPost`; `nCells` = max label.
10. If the network ran (no `maps`): `onLog(<run log line>)` with `SEG_PATH_NAMES[info.path]`.
11. Return the result object.

- [ ] **Step 4: Run and pass**

`node tests/cpu/test-segmodel-cpu.mjs` → `Segmentation model CPU checks passed.`; syntax check → `SYNTAX OK`.

- [ ] **Step 5: Commit**

```sh
git add webSMLM.html tests/lib/segmodel-fixture.mjs tests/cpu/test-segmodel-cpu.mjs
git commit -m "segmodel: segmentWithModelCore on the main thread" -m "Sizes and refusals first, percentiles and normalisation, resampling into the trained pixel-size range and back, tiled network on this thread, OOD windows and score, distance-watershed. segForwardTiled reports its tile count and skips tiles cancelled before they start."
```

**Acceptance:** gates 2a/2b/2c hold on every case of A and B on the CPU; every refusal text is exact.

---------------------------------------------------------------------------------------------------

### Task 5: Seg worker family and launch helpers

**Model tier:** standard — mirrors `getSimWorkerPool()` / `wireRenderWorker()`.

**Files:**
- Modify: `webSMLM.html` MODULE: workers, after `fftWorkerSource()` (~line 11498): `SEG_WORKER_PRELUDE`,
  `segWorkerSource`, `_segWorkerPending`, `_segWorkerSeq`, `wireSegWorker`, `dispatchSegWorker`, `_segPool`,
  `_segMaxWorkers`, `getSegWorkerPool`, `segWorkerRunners`
- Modify: `webSMLM.html` MODULE: segmodel — `segForwardCpu` uses workers; `segModelsResidentBytes` unchanged here
- Modify: `tests/lib/launch.mjs` — `launchPage({headless=false, args=[], http=false}={})`, the swiftshader env
- Modify: `tests/cpu/test-segmodel-cpu.mjs` — worker section

**Interfaces:**
- Produces: `segWorkerSource() → string`; `async getSegWorkerPool() → Worker[] | null`;
  `wireSegWorker(worker)`; `dispatchSegWorker(worker, payload, transfer=[]) → Promise<reply>`;
  `segWorkerRunners(workers, model) → [(tile, EW, EH) => Promise<{out, feat}>]`; `let _segMaxWorkers=Infinity`;
  worker messages `{ping:1}`→`{pong:1}`; `{segInit:1, key, compiled, wts}`; `{segTile:1, seq, key, tile, EW, EH}`
  → `{seq, out, feat}` (transferred) or `{seq, err}`; a wrong key → `{seq, err:'model not loaded'}`.
- `launchPage` returns `{browser, page, url}`; `http:true` serves `webSMLM.html` from `http://127.0.0.1:<port>/`.

- [ ] **Step 1: launch.mjs**

```js
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
const SWIFTSHADER = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader', '--disable-vulkan-surface'];
// http: serves webSMLM.html from 127.0.0.1 (a file:// page may get no Web Workers); 127.0.0.1 is a
// secure context, so crypto.subtle stays available.
async function serveApp() {
  const server = createServer((req, res) => {
    if (req.url.split('?')[0] !== '/webSMLM.html') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync(join(repoRoot, 'webSMLM.html')));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server;
}
export async function launchPage({ headless = false, args = [], http = false } = {}) {
  const all = [...(process.env.WEBSMLM_TEST_WEBGPU === 'swiftshader' ? SWIFTSHADER : []), ...args];
  // existing launch code, passing { headless, channel:'chrome', args: all } (and { headless, args: all } in the fallback)
  const server = http ? await serveApp() : null;
  const url = server ? `http://127.0.0.1:${server.address().port}/webSMLM.html` : htmlUrl;
  // existing newPage + listeners; page.goto(url); waitForFunction as before
  if (server) { const close = browser.close.bind(browser); browser.close = async () => { await close(); server.close(); }; }
  return { browser, page, url };
}
```
Keep the existing comments; add one line for `args`/`http`/`WEBSMLM_TEST_WEBGPU`.

- [ ] **Step 2: Add the worker tests (failing)** to `test-segmodel-cpu.mjs`, in a second page
`launchPage({headless:true, http:true})`:
1. `(await getSegWorkerPool())` is non-null with length `Math.max(1, Math.min(4, navigator.hardwareConcurrency-1))`
   (read `hardwareConcurrency` in the page).
2. **Worker = main thread:** fixture A, padded random 100×84 input, E = `2*c.halo+2**D`:
   `segForwardTiled(c, input, Wp, Hp, E, segChainRunner(segWorkerRunners(pool, m), ()=>false))` vs the main-thread
   runner → maps, feat and window features identical (`Object.is`).
3. Core on A's native case: `info.path === 'cpu-workers'`; with `_segMaxWorkers=0` → `'cpu-main'`; labels and maps
   of both runs identical.
4. Then run fixture B's native case through the core (workers re-initialise to B): labels equal the B main-thread run.
5. **Worker count under budget** (Review Focus 4; assert `stack===null` and `segModels.size===0` first, so
   R = 0): fixture A's `native` case pads to 36×32; `E = segPickTile(c,36,32,Infinity,true)`,
   `need = segArenaBytes(c,E,E,true)`. With `memBudgetGB = need*1.5/2**30` the budget fits one worker's tile but
   not two (`(1.5·need)/2 < need`): the core succeeds with `info.path === 'cpu-workers'`. With
   `memBudgetGB = 1e-6` it throws a message starting `!!! Segmentation model: not enough memory for one tile (`.

Run → fails (`getSegWorkerPool is not defined`).

- [ ] **Step 3: Implement the worker family**

```js
// Segmentation-model workers (MODULE: segmodel): their own family, never the detect/fit pool. Each
// holds only the selected model.
const SEG_WORKER_PRELUDE="let _segNet=null;";
function segWorkerSource(){
  const body=[segAct.toString(), segConv2dCHW.toString(), segMaxPool2.toString(), segUpsample2.toString(),
    segAllocArena.toString(), segForwardTile.toString(), segRunSync.toString(),
    `onmessage=function(e){
      const d=e.data;
      if(d.ping){
        // Numeric self-test: a 3x3 delta convolution returns its input; PyTorch's two nn.Upsample bilinear docstring examples.
        try{
          const W=5, H=4, src=new Float32Array(W*H).map(function(_,i){ return i*0.5-3; }), wts=new Float32Array(10), dst=new Float32Array(W*H);
          wts[4]=1;
          segConv2dCHW(src,0,1,W,H,wts,0,9,1,3,'none',dst,0,null);
          for(let i=0;i<W*H;i++) if(dst[i]!==src[i]) throw new Error('conv self-test failed');
          const up=function(a,w,h){ const o=new Float32Array(4*w*h); segUpsample2(Float32Array.from(a),0,1,w,h,true,o,0); return Array.from(o).join(); };
          if(up([1,2,3,4],2,2)!=='1,1.25,1.75,2,1.5,1.75,2.25,2.5,2.5,2.75,3.25,3.5,3,3.25,3.75,4') throw new Error('bilinear 2x2 self-test failed');
          if(up([1,2,0,3,4,0,0,0,0],3,3)!=='1,1.25,1.75,1.5,0.5,0,1.5,1.75,2.25,1.875,0.625,0,2.5,2.75,3.25,2.625,0.875,0,2.25,2.4375,2.8125,2.25,0.75,0,0.75,0.8125,0.9375,0.75,0.25,0,0,0,0,0,0,0') throw new Error('bilinear 3x3 self-test failed');
          postMessage({pong:1});
        }catch(err){ postMessage({pong:0,err:String(err&&err.message||err)}); }
        return;
      }
      if(d.segInit){ _segNet={key:d.key, c:d.compiled, wts:d.wts, arena:null}; return; }
      if(d.segTile){
        if(!_segNet || _segNet.key!==d.key){ postMessage({seq:d.seq, err:'model not loaded'}); return; }
        try{
          if(!_segNet.arena || _segNet.arena.EW!==d.EW || _segNet.arena.EH!==d.EH) _segNet.arena=segAllocArena(_segNet.c,d.EW,d.EH);
          const r=segRunSync(segForwardTile(_segNet.c,_segNet.wts,d.tile,d.EW,d.EH,_segNet.arena));
          postMessage({seq:d.seq, out:r.out, feat:r.feat},[r.out.buffer, r.feat.buffer]);
        }catch(err){ postMessage({seq:d.seq, err:String(err&&err.message||err)}); }
      }
    };`
  ].join('\n');
  const declared=new Set(SEG_WORKER_PRELUDE.match(/_[A-Za-z]\w*/g)||[]);
  const missing=[...new Set(body.match(/\b_[A-Za-z]\w*/g)||[])].filter(x=>!declared.has(x));
  if(missing.length) throw new Error('segmentation worker prelude is missing: '+missing.join(', '));
  return SEG_WORKER_PRELUDE+'\n'+body;
}
```
`wireSegWorker`/`dispatchSegWorker`: copies of `wireRenderWorker`/`dispatchRenderWorker` with their own
`_segWorkerPending` map and `_segWorkerSeq` counter (onerror text `'segmentation worker error'`).
`getSegWorkerPool()`: as `getSimWorkerPool()` (probe with `{ping:1}`, 3 s timeout, terminate the probe); on failure
log `(segmentation workers unavailable — ${reason}; models will run on the main thread)` and cache `null`; pool
size `isMemoryConstrainedDevice() ? 1 : Math.max(1, Math.min(4, (navigator.hardwareConcurrency||2)-1))`; each worker
`wireSegWorker(wk); wk._segKey=null`. `let _segPool=undefined; let _segMaxWorkers=Infinity;` (test hook comment).
`segWorkerRunners(workers, model)`:
```js
// One tile runner per worker: (re)initialises the worker with this model when it holds another one;
// a 'model not loaded' reply (the worker lost it) re-initialises once. The tile is copied before transfer
// so a retry still has it.
function segWorkerRunners(workers, model){
  return workers.map(wk=>async (tile, EW, EH)=>{
    for(let attempt=0;;attempt++){
      if(wk._segKey!==model.key){ wk.postMessage({segInit:1, key:model.key, compiled:model.compiled, wts:model.wts}); wk._segKey=model.key; }
      const t=tile.slice();
      try{ const r=await dispatchSegWorker(wk, {segTile:1, key:model.key, tile:t, EW, EH}, [t.buffer]); return {out:r.out, feat:r.feat}; }
      catch(err){ if(attempt===0 && err.message==='model not loaded'){ wk._segKey=null; continue; } throw err; }
    }
  });
}
```
`segForwardCpu` (replace its body's runner choice): `pool = _segMaxWorkers>0 ? await getSegWorkerPool() : null`.
With a pool: `maxN = Math.min(pool.length, _segMaxWorkers)`; `capE = segPickTile(c, Wp, Hp, arenaBytes ?? (isMemoryConstrainedDevice()?64*1048576:SEG_CPU_ARENA_BYTES), true)`;
pick the largest `n ≤ maxN` whose `segPickTile(c, Wp, Hp, arenaBytes ?? segCpuArenaBudget(n, memBudgetGB), true) === capE`
("fewer workers first"); else `n = 1` with whatever E fits its budget ("then E"); none fits → the §4.5 refusal
(as before); `n = Math.min(n, number of tiles of E)`; runner `segChainRunner(segWorkerRunners(pool.slice(0,n), model), shouldStop)`;
`path:'cpu-workers'`. Without a pool: the main-thread path of Task 4 (which logs the main-thread warning).

- [ ] **Step 3b: Run** `node tests/cpu/test-segmodel-cpu.mjs` → passes; syntax `SYNTAX OK`.
- [ ] **Step 4: Commit**

```sh
git add webSMLM.html tests/lib/launch.mjs tests/cpu/test-segmodel-cpu.mjs
git commit -m "segmodel: segmentation worker family; launchPage serves over http on request" -m "Up to four workers (one on a memory-constrained device), each holding only the selected model, tiles dealt round-robin; fewer workers before smaller tiles when the memory budget is short. launchPage gains args, http and WEBSMLM_TEST_WEBGPU=swiftshader."
```

**Acceptance:** worker and main-thread results are bit-identical; the ping self-test is in the worker source; the
`missing` guard passes.

---------------------------------------------------------------------------------------------------

### Task 6: UI — Load model, the method list and a model run

**Model tier:** standard — many small, fully specified DOM edits.

**Files:**
- Modify: `webSMLM.html` markup (`details#sptBox` ~line 2558; hidden inputs ~line 1802–1819), MODULE: params
  (`registerTerminalFile` ~line 3576), MODULE: spt (beside `runAutoSegmentation` ~line 21561 and the listeners
  ~line 21985), MODULE: pipeline (`resolveTerminalFileValue` ~25278, `runTerminalStatement` ~25322, `loadFiles`
  ~25339, `updateMemReadout` ~25439)
- Create: `tests/cpu/test-segmodel-ui.mjs`
- Modify: `tools/package.json` (`"cpu:test:segmodel-ui": "node ../tests/cpu/test-segmodel-ui.mjs"`),
  `tests/run-suite.mjs` (`T('cpu', 'segmodel-ui', 'test-segmodel-ui.mjs'),`)

**Interfaces:**
- Consumes: `parseSegModel`, `segmentWithModelCore`, `getSegWorkerPool`, `segWorkerRunners`, `segModels`.
- Produces (top-level): `async loadSegModel(file) → model | null`; `segSelectedModel() → model | null`;
  `syncSegMethodOptions()`; `syncSegRows()`; `syncSegModelInfo()`; `selectSegMethod(value)`; `changeSegMethod()`;
  `async segmentWithModel(resetAreaMax=false)`; constants `SEG_ROWS_COMMON`, `SEG_ROWS_WATERSHED`,
  `SEG_ROWS_MODEL`; `registerTerminalFile(f, {asDefault=true}={})`;
  `resolveTerminalFileValue(v, label, asDefault=true)`; model field `lastRun` (status line 2 text).

- [ ] **Step 1: Write the failing UI test** `tests/cpu/test-segmodel-ui.mjs` (`launchPage({headless:true})`).
Movie: a 2-frame 33×29 TIFF of fixture A's `native` input (`encodeMultiFrameTiff16`, values from `readCases`).
Assertions:
1. **Initial list:** `[...$('segMethod').options].map(o=>[o.value,o.textContent,o.disabled])` =
   `[['watershed','Watershed',false],['model','Model — load a file',true]]`; `$('segModelBtn').disabled===true`.
2. **Enabled only with Apply:** tick Apply (`change`) → `segModelBtn.disabled===false`; untick → `true`.
3. **Load data routes a model:** load the movie with `#file`; remember `stack`; set `lastResult` to a sentinel
   object; `loadFiles([fixtureA File])` (built in the page from base64) → `stack` and `lastResult` unchanged,
   Apply still unticked; options now `[['watershed','Watershed',false],['model:<key>','Tiny A 1.0.0',false]]`;
   the option title equals `Tiny A 1.0.0 — brightfield, 65–160 nm/px (<key>)`; `$('segMethod').value==='model:<key>'`;
   the log contains `loadSegModel("tiny-d2-bilinear-f16-1.0.0.safetensors")` and a line matching
   `/^Segmentation model loaded: Tiny A 1\.0\.0 \([0-9a-f]{12}\), 0\.01 M parameters, F16, trained at 65–160 nm\/px for brightfield; self-test passed on CPU \(max difference [0-9.e+-]+\)\.$/m`
   (strip the `// ` log markers before matching).
4. **Load data refusals (exact log text):** model + movie selected together →
   `!!! Load data: the selection mixes a segmentation model (tiny-d2-bilinear-f16-1.0.0.safetensors) with other files — pick one type at a time.`;
   two model files → `!!! Multiple model files selected — loading only <first name>.`; a TIFF renamed
   `x.safetensors` → the R1 text with reason `bad header length or no "{"` and `stack` unchanged; a valid
   safetensors file whose `format` is `other` (Node writer) → the R2 text.
5. **Truncated name:** loading fixture B shows option text `Tiny B with a long display …` (27 characters + `…`).
6. **Reload same file** (Review Focus 1): load A again → `segModels.size` unchanged, A selected, log contains
   `is already loaded — selected it.`
7. **Row visibility:** Apply ticked + watershed → `segHMinRow`, `segThresholdRow`, `segPeakFloodingRow`,
   `segInvertRow` shown, `segModelInfo`, `segModelFgRow`, `segModelHMinRow` hidden; model selected → the reverse
   (`segLoadRow`, `segAreaMinRow`, `segAreaMaxRow` shown in both); Apply unticked → all ten hidden.
8. **Status line 1:** with A selected, `$('segModelInfo').textContent.split('\n')[0]` =
   `Model: Tiny A 1.0.0 · 65–160 nm/px · 0.01 M parameters · <key>`.
9. **A model run:** with the movie loaded, A selected, tick Apply → wait for `segmentedImageLabels?.source==='model'`;
   log has a run line (`network on (CPU workers|main thread) in 1 tile\(s\)`) and `Segmented image:`; status line 2
   matches `/^Last run: \d+ cells · (CPU workers|main thread) \d+ ms · watershed \d+ ms$/`.
10. **Refusals instead of watershed:** `selectSegMethod('model:ffffffffffff')` logs
    `!!! Segmentation model: no model selected — click Load model and choose a .safetensors file.` and keeps the
    selection; `$('segMethod').value=''; await runAutoSegmentation();` logs the same line and
    `segmentedImageLabels` is null (the mask is cleared, not a watershed mask).
11. **No image:** `clearSegmentationForNewData(); stack=null;` select A, tick Apply →
    `!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.`
12. **`clearSegmentationForNewData` keeps models:** `segModels.size` unchanged and options still list them.
13. **Terminal shadow:** `await runTerminalStatement('loadSegModel("tiny-d2-bilinear-f16-1.0.0.safetensors")')`
    re-selects A (log contains `is already loaded`).
14. **Recalled analyze still loads the movie:** after the model loads, `resolveTerminalConfig({}).file.name` is the
    movie's name.
15. **LRU at 5 models:** A and B are loaded and A was selected after B (items 6 and 13). Load two variants of A
    (Node writer, `model.name='M2'`, `'M3'`, rehash) → 4 models; `selectSegMethod('model:'+keyA)`; load a third
    variant `'M4'` → `segModels.size===4` and B's key is gone (the least recently selected); the log contains
    `unloaded — at most 4 models stay loaded; Load model adds it again.`; A is still selectable.
16. **Defaults untouched (anti-goal 8):** `PARAMS.segMethod.default==='watershed'`.

Run → fails (`segModelBtn` missing).

- [ ] **Step 2: Markup**

Replace the two lines of `details#sptBox` from `Apply segmentation` through the closing `</div>` of the first
`.btnrow`, and add the new rows, exactly as §8.1:
```html
        <label class="row" title="Generate a cell mask from the loaded image or movie projection (watershed or a learned model), then track each cell separately">Apply segmentation <input type="checkbox" id="applySegmentation"></label>
        <label class="row" title="Choose how to segment the source image: Watershed, or a learned model added with Load model">Segmentation method <select id="segMethod" class="sel"><option value="watershed">Watershed</option><option value="model" disabled title="Load a model file with Load model to add it here">Model — load a file</option></select></label>
        <div class="btnrow" style="margin-top:2px">
          <button id="segSourceBtn" disabled title="Load a separate single image to segment; it takes priority over the loaded data">Load source image</button>
          <button id="segModelBtn" disabled title="Load a learned segmentation model (.safetensors from tools/segmodel); it is added to Segmentation method and selected">Load model</button>
          <button id="segLoadBtn" disabled style="grid-column:2" title="Load an integer-labelled segmentation image (0 = background, 1/2/3/… = cell number) — same file types as Load data">Load segm. image</button>
        </div>
```
After `#segSourceInfo` add
`<div id="segModelInfo" role="status" title="The selected model and its last run" style="display:none;white-space:pre-line;font-size:11px;color:var(--muted);margin:-4px 0 6px">Model: none loaded — Load model adds one</div>`.
After `segInvertRow` (direct children of `details.sim`):
```html
        <label class="row" id="segModelFgRow" style="display:none;padding-left:40px" title="Pixels whose foreground probability reaches this value belong to cells (0–1); blank = the model's own value">Foreground threshold <input type="number" id="segModelFgThreshold" min="0" max="1" step="0.05" class="num"></label>
        <label class="row" id="segModelHMinRow" style="display:none;padding-left:40px" title="Seed dynamics on the model's distance map (0–1); larger values merge touching cells, smaller values split them; blank = the model's own value">Seed dynamics (distance) <input type="number" id="segModelHMin" min="0" max="1" step="0.01" class="num"></label>
```
Hidden input beside `#segSourceFile`: `<input type="file" id="segModelFile" accept=".safetensors" hidden>`;
`#file`'s `accept` gains `,.safetensors`.

- [ ] **Step 3: Terminal registration**

`registerTerminalFile(f,{asDefault=true}={}){ if(f && f.name){ _terminalFileRegistry.set(f.name, f); if(asDefault) _lastTerminalFile=f; } }`
(update its comment: model, segmentation-source and mask files register with `asDefault:false`, so a recalled
`analyze({...})` still loads the movie). `resolveTerminalFileValue(v, label, asDefault=true)` passes
`{asDefault}`. `runTerminalStatement` gains two shadows (and its comment lists them):
```js
  const loadSegModel = f => window.loadSegModel(resolveTerminalFileValue(f,'loadSegModel()',false));
  const loadSegmentationSource = f => window.loadSegmentationSource(resolveTerminalFileValue(f,'loadSegmentationSource()',false));
```
`#segFile` change handler: `registerTerminalFile(f,{asDefault:false})`. `loadSegmentationSource(file)` gains, at
its top, `registerTerminalFile(file,{asDefault:false}); logCmd({file:file.name}, \`loadSegmentationSource("${file.name}")\`);`.

- [ ] **Step 4: MODULE: spt glue** (beside `runAutoSegmentation`)

```js
const SEG_ROWS_COMMON=['segLoadRow','segAreaMinRow','segAreaMaxRow'];
const SEG_ROWS_WATERSHED=['segHMinRow','segThresholdRow','segPeakFloodingRow','segInvertRow'];
const SEG_ROWS_MODEL=['segModelInfo','segModelFgRow','segModelHMinRow'];
let _segUseClock=0;                            // LRU order of model selection
function segSelectedModel(){ const v=$('segMethod').value; return v.startsWith('model:') ? segModels.get(v.slice(6))||null : null; }
```
- `syncSegMethodOptions()`: clear `#segMethod`; add `watershed`/`Watershed`; if `segModels.size===0` add the
  disabled placeholder (`value 'model'`, text `Model — load a file`, title
  `Load a model file with Load model to add it here`); then per model (Map order) value `model:<key>`, text
  `t.length>28 ? t.slice(0,27)+'…' : t` with `t=\`${name} ${version}\``, title
  `` `${t} — ${modality.join(', ')}, ${min}–${max} nm/px (${key})` `` — set with `textContent`/`title` only; keep
  the previous value when it is still an enabled option, else `watershed`.
- `syncSegRows()`: `on` = Apply ticked, `ws` = value `watershed`, `m = segSelectedModel()`; show
  `SEG_ROWS_COMMON` when `on`; `SEG_ROWS_WATERSHED` when `on && ws`; `segModelInfo` when `on && !ws`;
  `segModelFgRow`/`segModelHMinRow` when `on && m`; placeholders of `#segModelFgThreshold`/`#segModelHMin` =
  `model: ${pp.fg_threshold.toFixed(2)}` / `model: ${pp.h_min.toFixed(2)}` from `m.desc.postprocess.params`
  (empty when no model).
- `syncSegModelInfo()`: no selected model → `segModels.size ? 'Model: none selected — choose one in Segmentation method' : 'Model: none loaded — Load model adds one'`;
  else line 1 per Global Constraints, plus `'\n'+m.lastRun` when set.
- `selectSegMethod(value)`: if `value!=='watershed'` and `!segModels.has(String(value).replace(/^model:/,''))`
  → log the "no model selected" refusal and return; else `syncSegMethodOptions(); $('segMethod').value=value; changeSegMethod();`.
- `changeSegMethod()`: `const m=segSelectedModel(); if(m) m.lastUsed=++_segUseClock; syncSegRows(); syncSegModelInfo(); if($('applySegmentation').checked) runAutoSegmentation();`.
- `segEvictModels()`: while `segModels.size>SEG_MAX_MODELS`, delete the model with the smallest `lastUsed` and
  log `` `Segmentation model ${m.name} ${m.version} (${m.key}) unloaded — at most ${SEG_MAX_MODELS} models stay loaded; Load model adds it again.` ``.
- `loadSegModel(file)`:
  1. `if(!file) return null; registerTerminalFile(file,{asDefault:false}); logCmd({file:file.name}, \`loadSegModel("${file.name}")\`);`
  2. `file.size > SEG_MAX_FILE_BYTES` → `log(segRefusal('R0', file.name, fmtBytes(file.size)))`, return null.
  3. `pool = await getSegWorkerPool()`; `model = await parseSegModel(await file.arrayBuffer(), file.name, {onLog:log, cpuArenaBudget:segCpuArenaBudget(1), availBytes:effectiveMemBudgetBytes(paramValue('memBudgetGB')).bytes-(stack&&stack.residentBytes||0)-segModelsResidentBytes(), copies:1+(pool?pool.length:0), runSelfTest: pool ? (m,input,W,H)=>segWorkerRunners([pool[0]], m)[0](input, W, H).then(r=>r.out) : null})`;
     any error → `log(err.message.startsWith('!!!') ? err.message : \`!!! Load model failed: ${err.message}\`)`, return null.
  4. Same key already loaded → log `` `Segmentation model ${prev.name} ${prev.version} (${prev.key}) is already loaded — selected it.` ``,
     `selectSegMethod('model:'+prev.key)`, return `prev`.
  5. `model.fileName=file.name; segModels.set(model.key, model); model.lastUsed=++_segUseClock; segEvictModels();`
  6. Log the load line (Global Constraints). Then, only if present: citations
     `` `Segmentation model ${name} ${version} cites: ${…join('; ')}.` `` (each `text`, plus ` (doi:<doi>)` only
     when the doi matches `/^10\.\d{4,9}\/\S+$/`); the first metrics set, numbers only:
     `` `Segmentation model ${name} ${version}: first metrics set mAP ${+s.mAP}, F1@0.5 ${+s.F1_50}.` ``; the
     nominal pixel size `` `Segmentation model ${name} ${version}: nominal pixel size ${+nominal} nm.` ``.
  7. `selectSegMethod('model:'+model.key)`; return model. (It never clears the movie, localisations or outputs,
     and never ticks Apply.)
- `runAutoSegmentation`: first line of its body becomes
  `if(paramValue('segMethod')!=='watershed') return segmentWithModel(resetAreaMax);` (the watershed body is unchanged).
- `segmentWithModel(resetAreaMax=false)`:
```js
async function segmentWithModel(resetAreaMax=false){
  const st=stack, job=++segJob, model=segSelectedModel();
  if(!model){ segPending=false; clearSegmentationResult(true); log('!!! Segmentation model: no model selected — click Load model and choose a .safetensors file.'); return; }
  if(!st && !segSourceImage){ segPending=false; clearSegmentationResult(true); log('!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.'); return; }
  segPending=true;
  let committed=false;
  const shouldStop=()=>job!==segJob || stack!==st || !$('applySegmentation').checked;
  try{
    const source=segSourceImage
      ? {key:segSourceImage,img:segSourceImage.img,w:segSourceImage.w,h:segSourceImage.h}
      : await ensureSegSource(st);
    await tick();
    if(!source || shouldStop() || source.key!==currentWatershedSourceKey(st)) return;
    const r=await segmentWithModelCore(model, source.img, source.w, source.h, {pxnm:paramValue('pxnm'), useGpu:paramValue('useGpu'), shouldStop, onLog:log});
    if(r.cancelled || shouldStop() || source.key!==currentWatershedSourceKey(st)) return;
    acceptSegmentation(r.labels, source.w, source.h, 'model', resetAreaMax || !segmentedImageLabels || segmentedImageLabels.source==='imported');
    committed=true;
    model.lastRun=`Last run: ${r.nCells} cells · ${SEG_PATH_NAMES[r.info.path]} ${Math.round(r.info.msNetwork)} ms · watershed ${Math.round(r.info.msPost)} ms`
      +(r.info.resampled?` · resampled ×${+r.info.f.toFixed(4)}`:'')+(r.ood.flagged?' · out of range — see log':'');
    syncSegModelInfo();
  }catch(err){ if(job===segJob) log(err.message.startsWith('!!!') ? err.message : `!!! Segmentation model failed: ${err.message}`); }
  finally{ if(job===segJob){ segPending=false; if(!committed) clearSegmentationResult(true); } }
}
```
- Listeners: Apply's handler sets `$('segModelBtn').disabled=!on;` and replaces its `for` loop with
  `syncSegRows();`; `clearSegmentationForNewData` sets `$('segModelBtn').disabled=true;` and replaces its loop with
  `syncSegRows();` (after unticking Apply); remove `'segMethod'` from the re-run loop array and add
  `$('segMethod').addEventListener('change', changeSegMethod);`; add
  `$('segModelBtn').addEventListener('click', ()=>$('segModelFile').click());` and
  `$('segModelFile').addEventListener('change', async e=>{ const f=e.target.files[0]; if(!f) return; e.target.value=''; await loadSegModel(f); });`.
- `segModelsResidentBytes()` (Task 4 version) adds `+ (sel && _segPool ? sel.bytes*_segPool.length : 0)` with
  `sel = segSelectedModel()`.
- `updateMemReadout()`: `segBytes = segModelsResidentBytes()` joins `estBytes`; the title gains
  `` (segBytes?` + ~${fmtBytes(segBytes)} (segmentation models)`:'') `` after the PSF-kernel term.

- [ ] **Step 5: Load data routing** — in `loadFiles`, after `fs=fs.filter(f=>!isYaml(f));`, before `const csvFiles=`:
```js
  // Segmentation models (sniffed under any name) and any *.safetensors name: never passed to
  // loadMovieFiles(), which clears the outputs first.
  const segKinds=await Promise.all(fs.map(f=>isCsv(f) ? null : isSegModelFile(f)));
  const modelFiles=fs.filter((f,i)=>segKinds[i] || /\.safetensors$/i.test(f.name));
  if(modelFiles.length){
    if(modelFiles.length!==fs.length || yamlFiles.length){ log(`!!! Load data: the selection mixes a segmentation model (${modelFiles[0].name}) with other files — pick one type at a time.`); return; }
    if(modelFiles.length>1) log(`!!! Multiple model files selected — loading only ${modelFiles[0].name}.`);
    await loadSegModel(modelFiles[0]);
    return;
  }
```

- [ ] **Step 6: Run**

`node tests/cpu/test-segmodel-ui.mjs` → ends `Segmentation model UI checks passed.`; then
`node tests/cpu/test-watershed.mjs`, `node tests/cpu/test-watershed-ui.mjs`, `node tests/io/test-load-clears-state.mjs`,
`node tests/gpu/test-foundation.mjs` → all exit 0; syntax `SYNTAX OK`.

- [ ] **Step 7: Commit**

```sh
git add webSMLM.html tests/cpu/test-segmodel-ui.mjs tools/package.json tests/run-suite.mjs
git commit -m "segmodel: Load model, the Segmentation method list and a model run" -m "Load model and Load data add a model (session-only, at most four, least recently selected evicted) and select it; Segmentation method dispatches every non-watershed value to the model path, so an unknown or empty value is refused instead of running watershed. Model, source and mask files register with asDefault:false."
```

**Acceptance:** all 16 UI checks pass; the four regression tests pass; watershed behaviour is unchanged.

---------------------------------------------------------------------------------------------------

### Task 7: UI — thresholds, map cache, commands, guards, re-run triggers

**Model tier:** most capable — re-run triggers and the `segJob` race need care.

**Files:**
- Modify: `webSMLM.html` PARAMS (after `segOpacity` ~line 3034; `segMethod` ~3029), MODULE: spt
  (`segmentWithModel`, listeners, `clearSegmentationForNewData`, `loadSegmentationSource`, `segEvictModels`),
  MODULE: pipeline (`loadSettingsJson` ~24620, `runAutorun` ~27497, the `pxnm` listener ~25572)
- Modify: `tests/cpu/test-segmodel-ui.mjs` (part 2)

**Interfaces:**
- Produces: PARAMS `segModelFgThreshold`, `segModelHMin`; `let segModelMapCache=null` =
  `{key, sourceRef, f, w, h, fg, dist, ood, info}`; `let _segBypassMapCache=false`;
  `segMethodAvailable(value) → bool`.

- [ ] **Step 1: Add the failing checks** (part 2 of `test-segmodel-ui.mjs`; source images are fixture A cases
loaded with `#segSourceFile` after `clearSegmentationForNewData(); stack=null;`, model A selected, Apply ticked):
1. **No network on threshold or in-range pixel size:** after a run, note `_segForwardCount`; set
   `#segModelFgThreshold` to `0.6` (`change`) → a new mask commits, counter unchanged; set `#pxnm` to `110`
   (`change`) → new mask, counter unchanged.
2. **Placeholders:** `$('segModelFgThreshold').placeholder === 'model: '+fg.toFixed(2)` with the fixture's
   `fg_threshold`; `$('segModelHMin').placeholder === 'model: 0.20'`.
3. **Commands** (run this item first, or set both fields to `''` before it): with the fields blank, a network
   run's log contains
   `$('segModelFgThreshold').value=0; $('segModelHMin').value=0;\nselectSegMethod('model:<key>')`; after
   `logCmdStyle='cli'; renderLogText();` the log contains `--segmentationModel tiny-d2-bilinear-f16-1.0.0.safetensors`
   (restore `'js'`). With the movie's Data projection as source the log contains
   `(segmentation source: the movie's Data projection — headless runs need segmentationSource, an image file)`.
4. **Settings guard:** `loadSettingsJson(new File([JSON.stringify({format:'webSMLM-settings', values:{segMethod:'model:ffffffffffff'}})], 's.json'))`
   → log contains `!!! Segmentation method: "model:ffffffffffff" is not available here — kept "watershed". For a segmentation model, click Load model first.`
   (with watershed selected beforehand) and `$('segMethod').value==='watershed'`.
5. **Pixel size:** at 100 nm no `is outside` line; at 250 nm (source `up` case) the log has
   `Segmentation model: Pixel size 250 nm is outside Tiny A's 65–160 nm range — resampled ×1.5625 to 160 nm (31×28 px).`
   and status line 2 ends `· resampled ×1.5625`; at 700 nm the log has the 4× refusal and `segmentedImageLabels`
   is null.
6. **OOD lines:** source `ood` case at 100 nm → log has
   `!!! Segmentation model: this image looks unlike Tiny A's training images (feature distance ` and status line 2
   ends `· out of range — see log`; source `native` → no such line for that run.
7. **Imported mask then a control change regenerates:** load a mask with `#segFile` → `source==='imported'`; change
   `#segModelHMin` → `source==='model'`.
8. **Show image / opacity unchanged:** with a model mask, `showSegmentationSourceWhileHeld()` → `rawTitle`
   `Source image`; `restoreSegmentationAfterHold()` → `Segmented image`; `#segOpacity`=0 (`input`) →
   `segOpacityValue` reads `0%`.
9. **Switch during run** (Review Focus 2): `_segBypassMapCache=true`; start `segmentWithModel()` without awaiting,
   immediately `selectSegMethod('watershed')`; after both settle, `segmentedImageLabels.source==='watershed'`.
10. **ALEX:** with a model mask, toggling `#alexEnabled` re-runs (a new `Segmented image:` line), as for watershed.

Run → fails.

- [ ] **Step 2: PARAMS** — after `segOpacity`:
```js
  // Learned-model post-processing (MODULE: segmodel): 0 or blank = the selected model's own value.
  segModelFgThreshold: { type:'number', id:'segModelFgThreshold', label:'Model foreground threshold', min:0, max:1, step:0.05, default:0, blankAtDefault:true },
  segModelHMin: { type:'number', id:'segModelHMin', label:'Model seed dynamics (distance)', min:0, max:1, step:0.01, default:0, blankAtDefault:true },
```
and `segMethod` becomes `{ type:'enum', id:'segMethod', label:'Segmentation method', options:['watershed','model'], default:'watershed' },`.
`syncSegRows()` runs after `syncParamControls()` at startup (call it once at the end of the spt listener block)
so its `model: …` placeholders win.

- [ ] **Step 3: Map cache and commands** — in MODULE: spt near `segJob`:
`let segModelMapCache=null, _segBypassMapCache=false;   // test hook: _segBypassMapCache forces the network`.
In `segmentWithModel`, after the source guard:
```js
    const pxnm=paramValue('pxnm'), f=segSizePlan(model.desc.input.pixel_size_nm, source.w, source.h, pxnm).f;
    const c0=segModelMapCache, cache=!_segBypassMapCache && c0 && c0.key===model.key && c0.sourceRef===source.img && c0.f===f ? c0 : null;
    const fgV=paramValue('segModelFgThreshold'), hV=paramValue('segModelHMin');
    if(!cache){
      logCmd({file:_lastTerminalFile?_lastTerminalFile.name:undefined, segmentationModel:model.fileName,
              segmentationSource:segSourceImage?segSourceImage.name:undefined, segModelFgThreshold:fgV, segModelHMin:hV, pxnm},
             overrideWithFields({segModelFgThreshold:fgV, segModelHMin:hV}, `selectSegMethod('model:${model.key}')`));
      if(!segSourceImage) log("(segmentation source: the movie's Data projection — headless runs need segmentationSource, an image file)");
    }
```
pass `fgThreshold:fgV, hMin:hV, maps:cache` to the core, and after `acceptSegmentation`:
`segModelMapCache={key:model.key, sourceRef:source.img, f:r.info.f, w:source.w, h:source.h, fg:r.maps.fg, dist:r.maps.dist, ood:r.ood, info:r.info};`.
Drop the cache (`segModelMapCache=null`) in `clearSegmentationForNewData`, at the top of `loadSegmentationSource`,
and in `segEvictModels` when the evicted key matches.

- [ ] **Step 4: Triggers and guards**
- Add `'segModelFgThreshold','segModelHMin'` to the re-run loop array (`['segHMin','segThreshold',…]`).
- ALEX listener condition: `(!segmentedImageLabels || segmentedImageLabels.source==='watershed' || segmentedImageLabels.source==='model')`.
- `pxnm` listener, last statement: `if($('applySegmentation').checked && $('segMethod').value.startsWith('model:')) runAutoSegmentation();`
- `function segMethodAvailable(v){ return [...$('segMethod').options].some(o=>!o.disabled && o.value===String(v)); }`
- `loadSettingsJson` loop, first statement for each key:
  `if(id==='segMethod' && !segMethodAvailable(v[id])){ log(\`!!! Segmentation method: "${v[id]}" is not available here — kept "${$('segMethod').value}". For a segmentation model, click Load model first.\`); continue; }`
- `runAutorun` query loop, before `const spec=PARAMS[key]`: the same check on `val`, logging the same text and
  `continue` (the key is then not passed to `analyze()`).

- [ ] **Step 5: Run** `node tests/cpu/test-segmodel-ui.mjs` (all parts) → `Segmentation model UI checks passed.`;
re-run the four regression tests → exit 0; syntax `SYNTAX OK`.

- [ ] **Step 6: Commit**

```sh
git add webSMLM.html tests/cpu/test-segmodel-ui.mjs
git commit -m "segmodel: model thresholds, map cache, logged commands and the segMethod guard" -m "Foreground threshold and Seed dynamics (distance) re-run only the post-processing while the model, source and size factor are unchanged; a network run logs a recallable selectSegMethod command; a settings file or autorun naming an unavailable method keeps the current one."
```

**Acceptance:** all UI checks (parts 1 and 2) pass; regression tests pass.

---------------------------------------------------------------------------------------------------

### Task 8: GPU kernels and `segForwardGpu`

**Model tier:** most capable — WGSL, buffer plan on the GPU, readback overlap.

**Files:**
- Modify: `webSMLM.html` MODULE: gpu, at its end (before the `MODULE: export` banner): `wgslSegConv`,
  `WGSL_SEG_POOL`, `WGSL_SEG_UP`, `segGpuLayouts`, `segGpuPipelines`, `segGpuArenaBudget`, `segGpuLimits`,
  `segGpuPlan`, `_segGpuCache`, `destroySegGpuCache`, `segGpuCacheFor`, `_segGpuTileHook`, `segForwardGpu`,
  `segForwardGpuNow`
- Create: `tests/gpu/test-segmodel-gpu.mjs`
- Modify: `tools/package.json` (`"gpu:test:segmodel-gpu": "node ../tests/gpu/test-segmodel-gpu.mjs"`),
  `tests/run-suite.mjs` (`T('gpu', 'segmodel-gpu', 'test-segmodel-gpu.mjs'),`)

**Interfaces:**
- Consumes: engine helpers `getGpuEngine()`, `engine.limits`, `engine.wg2D`, `engine.wg1D`,
  `engine.compilePipeline(key, code, entry, constants, layout)`, `engine.mkBuf(size, usage, label)`,
  `engine.write(buf, off, data)`, `engine.bindGroup(desc)`, `engine.submit(cmds)`, `runGpuExclusive(fn)`,
  `withGpuErrorScopes(device, label, fn)`, `gpuDispatch2D(engine, threads) → {gx, gy, strideX}`, `fmtBytes`;
  `segForwardTiled`, `segPickTile`, the compiled plan (`c.bufs`, `c.loc`, `c.ops`, `c.outputs`, `c.featOp`).
- Produces: `segForwardGpu(engine, model, input, Wp, Hp, {shouldStop, limitsOverride, arenaBytes, wg2D}={})`
  → `Promise<{maps, feat, tiles} | {cancelled:true}>` (throws `Error('GPU device lost during segmentation')`);
  `segGpuPlan(engine, model, Wp, Hp, {limitsOverride, arenaBytes}) → E | null`; `segGpuArenaBudget()`;
  `destroySegGpuCache()`; `let _segGpuTileHook=null`.

- [ ] **Step 1: Write the failing GPU test** (`launchPage()` headed; `checkGpu(page)`; no WebGPU →
`console.log('SKIP: no WebGPU (' + reason + ')')`, exit 0). For fixtures A and B (parsed in the page) and two
padded inputs each — 64×48 and 512×512, values uniform in [−1, 2] from a seeded `mulberry32`:
1. **GPU vs CPU:** CPU = `segForwardTiled(c, x, Wp, Hp, Math.max(Wp,Hp), (t,w,h)=>segRunSync(segForwardTile(c,m.wts,t,w,h)))`;
   GPU = `segForwardGpu(engine, m, x, Wp, Hp)`. Per output plane: sigmoid outputs pass `gate2a(…,{sigmoid:true})`;
   B's `aux` (act none) and the feature map pass `gate2a(…,{sigmoid:false})` against the CPU; `segOodWindows` of both
   feature maps pass `gate2a(…,{sigmoid:false})` per window.
2. **GPU tiled = untiled:** A, 512×512: `segForwardGpu(…, {limitsOverride:{maxStorageBufferBindingSize:4*1048576, maxBufferSize:8*1048576}, arenaBytes:16*1048576})`
   → `tiles >= 4`; maps, feat and window features identical (`Object.is`) to the untiled GPU run.
3. **wg2D [8,8]:** `segForwardGpu(…, {wg2D:[8,8]})` passes the same CPU tolerances as item 1.
4. **Cancel:** `let stop=false; _segGpuTileHook=k=>{ if(k===1) stop=true; }` with the small-limit options and
   `shouldStop:()=>stop` → `{cancelled:true}`; reset the hook.
5. **Kernel budget:** `wgslSegConv(3,8,8,16,16)` compiles (pipeline promise resolves) — workgroup memory 12,672 B.

End: `writeResults('test-segmodel-gpu', {...})`, `console.log('Segmentation model GPU checks passed.')`.
Run → fails (`segForwardGpu is not defined`).

- [ ] **Step 2: WGSL**

`wgslSegConv(K, COB, CIB, TX, TY)`: copy research-d §2.3 (`docs/design/live-segmentation/research/research-d-format-wgsl.md`,
the function `wgslSegConv` and its WGSL body, lines 438–492) **verbatim** with exactly these changes:
- the signature has no defaults: `function wgslSegConv(K, COB, CIB, TX, TY)`;
- the epilogue's activation lines become (act 2 = sigmoid on every channel; the mask carries per-output
  sigmoids for act-none output convs, channels < 32 only):
  ```wgsl
    if(p.act==1u){ y=max(y,0.0); }
    else if(p.act==2u || (o<32u && ((p.sigMask>>o)&1u)==1u)){ y=1.0/(1.0+exp(-y)); }
  ```
- before returning the string, check workgroup memory (the caller passes the limit as a 6th argument
  `wgMem`): `const bytes=4*((TX+2*R)*(TY+2*R)*CIB+COB*CIB*K*K); if(bytes>wgMem) throw new Error(\`seg conv kernel needs ${bytes} B of workgroup memory, over this GPU's ${wgMem}\`);`
  (signature therefore `wgslSegConv(K, COB, CIB, TX, TY, wgMem=16384)`).

`WGSL_SEG_POOL` and `WGSL_SEG_UP`: copy research-d §2.4 (lines 547–594) verbatim as two `const` template strings.
Tile-local coordinates (§4.4): every dispatch passes `ox=oy=0`, and `iw, ih` = the tile's own extent at that level.

- [ ] **Step 3: Pipelines, plan and cache**
```js
function segGpuArenaBudget(){ return isMemoryConstrainedDevice() ? 128*1048576 : SEG_GPU_ARENA_BYTES; }
// engine.limits, lowered by a test-only override (never raised).
function segGpuLimits(engine, override){ const L={...engine.limits}; for(const k in override||{}) L[k]=Math.min(L[k], override[k]); return L; }
function segGpuPlan(engine, model, Wp, Hp, {limitsOverride, arenaBytes}={}){
  const L=segGpuLimits(engine, limitsOverride);
  return segPickTile(model.compiled, Wp, Hp, arenaBytes ?? segGpuArenaBudget(), false, Math.min(L.maxStorageBufferBindingSize, L.maxBufferSize));
}
```
`segGpuLayouts(engine)` (cached on `engine._segLayouts`): conv layout = uniform + 2 `read-only-storage` + 1
`storage`; elementwise layout = uniform + 1 `read-only-storage` + 1 `storage`; each with its pipeline layout.
`segGpuPipelines(engine, TX, TY)` → `{k3:…, k3c1:…, k1:…, pool:…, up:…}` (awaited promises) with keys
`seg-conv-k3-co8-ci8-${TX}x${TY}`, `seg-conv-k3-co8-ci1-${TX}x${TY}`, `seg-conv-k1-co8-ci8-${TX}x${TY}`,
`seg-pool`, `seg-up`; convs via `engine.compilePipeline(key, wgslSegConv(K,8,CIB,TX,TY,engine.limits.maxComputeWorkgroupStorageSize), 'main', undefined, convPL)`,
pool/up with constants `{WG:engine.wg1D}` and the elementwise layout. Variant per conv: `k===1` → k1; `k===3 && cin<8` → k3c1; else k3.

`_segGpuCache = {device, key, E, weightBuf, bufs:[GPUBuffer per c.bufs entry, sized max(ch·(E>>lv)²)·4], uniformBuf (256 B × number of non-concat ops), bindGroups:[per non-concat op], staging:[two MAP_READ buffers]}`;
`segGpuCacheFor(engine, model, E)` rebuilds it when `key`, `E` or `device` differ (destroying the old one);
arena buffers use `STORAGE|COPY_SRC|COPY_DST`; weights `STORAGE|COPY_DST`, written once. Uniform binding entries
use `{buffer:uniformBuf, offset:slot*256, size:64}`. Staging size = the summed byte size of the readback slices
(below) at E×E. `destroySegGpuCache()` destroys every buffer and sets the cache to null.

- [ ] **Step 4: `segForwardGpu`**
```js
function segForwardGpu(engine, model, input, Wp, Hp, opts={}){
  return runGpuExclusive(()=>withGpuErrorScopes(engine.device, 'GPU segmentation', ()=>segForwardGpuNow(engine, model, input, Wp, Hp, opts)));
}
```
`segForwardGpuNow` — `E = segGpuPlan(…)` (null → throw `Error('no GPU tile fits the limits')`); `[TX,TY] = opts.wg2D || engine.wg2D`;
pipelines; cache; then `return segForwardTiled(c, input, Wp, Hp, E, runTile, shouldStop)` with this overlapping
runner (submit tile k+1 while tile k is read back; a staging slot is reused only after its readback):
```js
  let next=0, submitTail=Promise.resolve();
  const slotBusy=[Promise.resolve(), Promise.resolve()];
  const runTile=(tile, EW, EH)=>{
    const k=next++, s=k&1, wait=slotBusy[s];
    const submitted=submitTail.then(async ()=>{
      await wait;
      if(_segGpuTileHook) _segGpuTileHook(k, engine);
      if(!engine.available) throw new Error('GPU device lost during segmentation');
      if(shouldStop()) return null;
      segGpuEncodeTile(engine, cache, pipes, c, tile, EW, EH, TX, TY, s);   // writes IN + uniforms, one pass, copies to staging[s], submits
      return s;
    });
    submitTail=submitted.catch(()=>{});
    const done=submitted.then(sl=>sl===null ? null : segGpuReadTile(cache, c, EW, EH, sl));   // mapAsync, slice out {out, feat}, unmap
    slotBusy[s]=done.catch(()=>{});
    return done;
  };
```
`segGpuEncodeTile`: `engine.write(cache.bufs[0], 0, tile)`; for every non-concat op `i` (op order, uniform slot
`u` counting from 0): `src = at(o.ins[0])`, `dst = at(i)` with
`at(j) = j<0 ? {buf:0, off:0} : {buf:c.loc[j].buf, off:c.loc[j].ch*(EW>>lv_j)*(EH>>lv_j)}` (element offsets, as
`segForwardTile`); sizes `w=EW>>lv, h=EH>>lv` of the op's input level and output level. Uniforms (64 B, written
with `engine.write(cache.uniformBuf, u*256, data)`):
- conv: u32 `[W,H,cin,cout,inOff,outOff,wOff,bOff,act,sigMask]` then i32 `[ox=0,oy=0,iw=W,ih=H]`, u32 `[0,0]`;
  `act` 0 none / 1 relu / 2 sigmoid; `sigMask` = OR of `1<<q.channel` over outputs `q` with `q.op===i` and
  `q.act==='sigmoid'` (`>>>0`); dispatch `(ceil(W/TX), ceil(H/TY), ceil(cout/8))`.
- pool: u32 `[W,H,C,inOff,outOff,strideX,0,0]` with W,H the **output** size; dispatch from `gpuDispatch2D(engine, C*W*H)`.
- up: u32 `[W,H,C,inOff,outOff,strideX,bilinear?1:0,0]` then i32 `[0,0,w_in,h_in]` (input = level l+1 tile
  extent); dispatch from `gpuDispatch2D`.
All dispatches in one compute pass; then `copyBufferToBuffer` of (a) every distinct output op's slice
`[loc.ch·P0, (loc.ch+ch)·P0)` and (b) the feature op's slice `[loc.ch·Pl, (loc.ch+featCh)·Pl)` into
`staging[s]` (consecutive); `engine.submit([enc.finish()])`. `segGpuReadTile` maps `staging[s]`, builds
`out` (`n_out×EW×EH`, graph-output order: plane `q.channel` of `q.op`'s slice) and `feat`
(`featCh×(EW>>l)×(EH>>l)`), copies them out, unmaps, and returns `{out, feat}`. (Readback copies whole
slices; `segForwardTiled` keeps only the core pixels — ruling 9.)

- [ ] **Step 5: Run** `node tests/gpu/test-segmodel-gpu.mjs` → `Segmentation model GPU checks passed.`; syntax `SYNTAX OK`.
- [ ] **Step 6: Commit**

```sh
git add webSMLM.html tests/gpu/test-segmodel-gpu.mjs tools/package.json tests/run-suite.mjs
git commit -m "segmodel: WebGPU kernels and segForwardGpu" -m "Direct-convolution, max-pool and upsample kernels sized to the WebGPU default limits, the compiled buffer plan as GPU buffers (zero-copy concat), one compute pass per tile with the readback of a tile overlapping the next submit."
```

**Acceptance:** GPU matches the CPU within §4.6; tiled equals untiled bit for bit; no `atomicCompareExchangeWeak`;
no backticks or `${` inside WGSL comments.

---------------------------------------------------------------------------------------------------

### Task 9: GPU integration — runStage, eligibility, self-test at load, device loss

**Model tier:** most capable — asynchronous self-test, fallback and device-loss paths.

**Files:**
- Modify: `webSMLM.html` MODULE: gpu (`STAGE_META` ~line 11794; new `segGpuSelfTest`, `segGpuEligibility`),
  MODULE: segmodel (`segNetwork`; `segmentWithModelCore` calls it), MODULE: spt (`loadSegModel` starts the
  self-test; `segEvictModels` destroys the GPU cache)
- Modify: `tests/gpu/test-segmodel-gpu.mjs` (part 2)

**Interfaces:**
- Produces: `STAGE_META.segModel = {label:'Segmentation model', lane:'worker'}`;
  `async segGpuSelfTest(model, engine, onLog=log)` (sets `model.gpuOk`);
  `async segGpuEligibility(model, E, engine, onLog) → true | {eligible:false, reason:'self-test'|'limits'|'unsupported'}`;
  `async segNetwork(model, input, Wp, Hp, opts) → {maps, feat, tiles, path} | {cancelled:true}`.

- [ ] **Step 1: Failing checks** (append to the GPU test; same skip rule):
1. Core on fixture A and B cases with `useGpu:true` → `info.path === 'gpu'`, `model.gpuOk === true`, and maps pass
   gate 2a against the `cpuOnly:true` core run of the same case.
2. Forced self-test failure: `m.gpuOk=false` → `info.path !== 'gpu'` and `stageTimings.segModel.reasons` includes
   `'self-test'` (pass `stageTimings:{}`).
3. Limits: `limitsOverride:{maxStorageBufferBindingSize:1024}` → path not `gpu`, reasons include `'limits'`.
4. Load-time warm-up: in the page, `loadSegModel(fileA)` with `useGpu` checked → within 10 s the log contains
   `Segmentation model: GPU self-test passed for Tiny A (max difference `.
5. **Last, in a new page** (the engine stays disabled): `_segGpuTileHook=(k,e)=>{ if(k===0) e.available=false; }`;
   core with `useGpu:true` on A's `native` case → labels and maps identical to a `cpuOnly:true` run; the log
   (`onLog`) contains `!!! GPU Segmentation model failed (GPU device lost during segmentation) — falling back to CPU for this stage.`

- [ ] **Step 2: Implement**
- `STAGE_META` gains `segModel:  {label:'Segmentation model', lane:'worker'},`.
- `segGpuSelfTest(model, engine, onLog)`: `r = await segForwardGpu(engine, model, model.selftest.input, W, H)`;
  `d = segSelfTestDiff(model.compiled, r.maps, model.selftest.output, model.desc.parity)`; pass →
  `gpuOk=true`, `onLog(\`Segmentation model: GPU self-test passed for ${name} (max difference ${d.maxDiff.toExponential(2)}).\`)`;
  fail → `gpuOk=false`, `onLog(\`!!! Segmentation model: the GPU path failed ${name}'s self-test (max difference ${d.d.toExponential(2)}) — using the CPU for this model.\`)`;
  an exception → `gpuOk=false` and the same line with `(${err.message})` in place of `(max difference …)`.
  (`r.maps` is `n_out×H×W` because the self-test input is a single padded tile.)
- `segGpuEligibility(model, E, engine, onLog)`: engine missing or `!engine.available` → `{eligible:false, reason:'unsupported'}`;
  while `model.gpuOk===null`: `model.gpuSelfTest ??= segGpuSelfTest(model, engine, onLog); await model.gpuSelfTest;`;
  `gpuOk===false` → `'self-test'`; `!E || model.wts.byteLength > engine.limits.maxStorageBufferBindingSize` →
  `'limits'`; else `true`.
- `segNetwork(model, input, Wp, Hp, o)`: `if(o.cpuOnly) return segForwardCpu(…)`; else
  ```js
  const engine=o.useGpu ? await getGpuEngine() : null; let E=null;
  return runStage('segModel', {useGpu:!!o.useGpu, stageTimings:o.stageTimings, onLog:o.onLog},
    ()=>segForwardCpu(model, input, Wp, Hp, o),
    async ()=>{ const r=await segForwardGpu(engine, model, input, Wp, Hp, o); return r.cancelled ? r : {...r, path:'gpu'}; },
    async ctx=>{ E=engine&&engine.available ? segGpuPlan(engine, model, Wp, Hp, o) : null; return segGpuEligibility(model, E, engine, ctx.onLog); });
  ```
  `segmentWithModelCore` step 6 calls `segNetwork` instead of `segForwardCpu`.
- `loadSegModel`, after the load line: `if(paramValue('useGpu')) getGpuEngine().then(e=>{ if(e && e.available && model.gpuOk===null && !model.gpuSelfTest) model.gpuSelfTest=segGpuSelfTest(model, e, log); });`
- `segEvictModels`: `if(_segGpuCache && _segGpuCache.key===evicted.key) destroySegGpuCache();`

- [ ] **Step 3: Run** the GPU test → passes; `node tests/cpu/test-segmodel-ui.mjs` and
`node tests/cpu/test-segmodel-cpu.mjs` still pass; `node tests/gpu/test-foundation.mjs` exit 0; syntax `SYNTAX OK`.
- [ ] **Step 4: Commit**

```sh
git add webSMLM.html tests/gpu/test-segmodel-gpu.mjs
git commit -m "segmodel: GPU path through runStage, with a load-time self-test" -m "The network forward is the segModel stage: eligible when the model passed its GPU self-test (warmed up at load) and a tile fits the limits; a device lost between tiles falls back to the CPU for that call."
```

**Acceptance:** the GPU path is chosen on this PC; self-test, limits and device-loss fallbacks behave as listed.

---------------------------------------------------------------------------------------------------

### Task 10: Headless `analyze()`, the CLI and `segmentation.tif`

**Model tier:** standard.

**Files:**
- Modify: `webSMLM.html` — hidden inputs beside `#segmentationFileInput` (~line 1816); `resolveTerminalConfig`
  (~25290); `analyze()` (~27134: checks at the top, the segmentation block before `let spt=null;`, `segCtx`, the
  return object); new `onRecordBlob` (MODULE: headless API, used by the existing `exportLocFormats` loop too)
- Modify: `tools/webSMLM-cli.mjs`
- Create: `tests/cpu/test-segmodel-headless.mjs`
- Modify: `tools/package.json` (`"cpu:test:segmodel-headless": "node ../tests/cpu/test-segmodel-headless.mjs"`),
  `tests/run-suite.mjs` (`T('cpu', 'segmodel-headless', 'test-segmodel-headless.mjs'),`)

**Interfaces:**
- Produces: `analyze()` keys `segmentationModel` (File/Blob), `segmentationSource` (File/Blob);
  `result.segmentation = {method:'model', model:{name, version, key, file}, w, h, nCells, labels:Int32Array, ood:{score, threshold, flagged}, resample:null|{fromNm, toNm, f}, path, msNetwork, msPost}`;
  record kind `segtif` (base64 chunks of a uint16 TIFF); `async onRecordBlob(onRecord, kind, blob)`;
  CLI flags `--segmentationModel <file.safetensors>`, `--segmentationSource <image.tif>`; output `segmentation.tif`.

- [ ] **Step 1: Failing test** `tests/cpu/test-segmodel-headless.mjs` (`launchPage({headless:true})`; movie =
2-frame 33×29 TIFF of A's `native` input; source = the same image, 1 frame; untick `#useGpu` in the page):
1. **Interactive = headless:** interactive run (Load movie via `#file`, Apply, Load model via `#segModelFile`, Load
   source via `#segSourceFile`, wait for `segmentedImageLabels.source==='model'`); headless
   `analyze({file, segmentationModel, segmentationSource, pxnm:100, sptTrack:true, useGpu:false})` with Files
   placed through `#analyzeFileInput`, `#segmentationModelInput`, `#segmentationSourceInput` → `Array.from(labels)`
   equal; `result.segmentation.method==='model'`, `model.key` equals the interactive key, `resample===null`.
2. **Throws (exact `e.message`):** with `segmentationFile` and `segmentationModel` →
   `analyze(): give segmentationFile or segmentationModel, not both`; model without source →
   `analyze(): segmentationModel needs segmentationSource (the 2D brightfield image to segment)`; an R2 variant named
   `x.safetensors` → `analyze(): segmentationModel x.safetensors: Load model: x.safetensors is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.`
3. **CLI:** write the movie and source TIFFs to a temp folder (`os.tmpdir()`), run
   `node tools/webSMLM-cli.mjs --file <movie> --segmentationModel <A> --segmentationSource <src> --pxnm 100 --useGpu false --out <dir>`
   (exit 0); `<dir>/segmentation.tif` decoded in the page with `loadTiffFile` equals `result.segmentation.labels`
   from item 1; `<dir>/summary.json` has `segmentation.nCells` and no `labels`.
4. **CLI conflict:** `--segmentation <mask> --segmentationModel <A>` → exit code 1, stderr contains `not both`.

- [ ] **Step 2: Implement**
- Hidden inputs: `<input type="file" id="segmentationModelInput" hidden>` and
  `<input type="file" id="segmentationSourceInput" hidden>` with a one-line comment (same conduit as
  `#segmentationFileInput`, for the CLI's `--segmentationModel`/`--segmentationSource`).
- `resolveTerminalConfig`: file keys `['file','calibrationFile','segmentationFile','segmentationModel','segmentationSource']`,
  resolved with `resolveTerminalFileValue(out[k], \`config.${k}\`, !['segmentationFile','segmentationModel','segmentationSource'].includes(k))`.
- `analyze()` right after the existing `config.file` requirement:
  ```js
  if(cfg.segmentationFile && cfg.segmentationModel) throw new Error('analyze(): give segmentationFile or segmentationModel, not both');
  if(cfg.segmentationModel && !cfg.segmentationSource) throw new Error('analyze(): segmentationModel needs segmentationSource (the 2D brightfield image to segment)');
  ```
- Segmentation block before `let spt=null;` (comment: the headless equivalent of Load model + Load source image +
  Apply; runs whenever a model is given, with or without `sptTrack`; never touches the interactive globals):
  name `mName = cfg.segmentationModel.name || 'model.safetensors'`; `fail = e => new Error(\`analyze(): segmentationModel ${mName}: ${String(e&&e.message||e).replace(/^!!! /,'')}\`)`;
  R0 check on `.size` (`segRefusal('R0', …)`), `parseSegModel(await cfg.segmentationModel.arrayBuffer(), mName, {onLog, cpuArenaBudget:segCpuArenaBudget(1, cfg.memBudgetGB), availBytes:effectiveMemBudgetBytes(cfg.memBudgetGB).bytes-(stack&&stack.residentBytes||0)-segModelsResidentBytes()})`
  (errors → `throw fail(e)`); `src = await loadTiffFile(cfg.segmentationSource, onLog)`; `src.n>1` →
  `throw new Error(\`analyze(): segmentationSource has ${src.n} frames — give a single 2D image\`)`; size mismatch
  with `r.w×r.h` → the existing warning text
  `` `!!! Segmentation image size (${src.w}×${src.h}) doesn't match the loaded movie (${r.w}×${r.h}) — pixel correspondence will be off.` ``;
  `res = await segmentWithModelCore(model, img, src.w, src.h, {pxnm:cfg.pxnm, useGpu:cfg.useGpu, fgThreshold:cfg.segModelFgThreshold, hMin:cfg.segModelHMin, onLog, stageTimings:stageCtx.stageTimings, memBudgetGB:cfg.memBudgetGB})`
  (errors → `throw fail(e)`); build `segmentation` (Interfaces; `file = cfg.segmentationModel.name || null`);
  `segLabels = {arr:res.labels, w:src.w, h:src.h}`; when `cfg.onRecord`: more than 65,535 cells →
  `onLog(\`!!! segmentation.tif: ${res.nCells} cells do not fit a 16-bit TIFF (at most 65,535) — not written.\`)`,
  else `await onRecordBlob(cfg.onRecord, 'segtif', new Blob(encodeTiff16([res.labels], src.w, src.h, {pxNm:cfg.pxnm}).parts))`.
- spt block: after the `if(cfg.segmentationFile){…}` add `else if(segLabels) segCtx={labels:segLabels, areaMin:cfg.segAreaMin, areaMax:cfg.segAreaMax};`.
- Return object gains `segmentation`.
- `onRecordBlob` (replace the inline loop in `exportLocFormats` with a call to it):
  ```js
  // Streams a Blob through onRecord as base64 chunks of 3 MiB (a multiple of 3 bytes: each chunk is complete base64).
  async function onRecordBlob(onRecord, kind, blob){
    for(let o=0;o<blob.size;o+=3<<20){
      const u8=new Uint8Array(await blob.slice(o,o+(3<<20)).arrayBuffer()); let bin='';
      for(let i=0;i<u8.length;i+=8192) bin+=String.fromCharCode.apply(null,u8.subarray(i,i+8192));
      onRecord(kind,[btoa(bin)]);
    }
  }
  ```
- CLI: `SPECIAL` gains `'segmentationModel', 'segmentationSource'`; resolve both paths; before launching:
  `if (segPath && segModelPath) { console.error('error: give --segmentation (a mask) or --segmentationModel (a model), not both'); process.exit(1); }`;
  upload with `page.setInputFiles('#segmentationModelInput', …)` / `('#segmentationSourceInput', …)`; inside the
  evaluate set `config.segmentationModel`/`config.segmentationSource` from those inputs; return
  `segmentation: r.segmentation ? { ...r.segmentation, labels: undefined } : null`; `RECORD_FILENAMES.segtif = 'segmentation.tif'`;
  `BINARY_KINDS` gains `'segtif'`; `summary.json` gains `segmentation: result.segmentation`; add a usage example
  line to the header comment.

- [ ] **Step 3: Run** the headless test → `Segmentation model headless checks passed.`;
`node tests/io/test-save-loc-formats.mjs` exit 0 (the `onRecordBlob` refactor); syntax `SYNTAX OK`.
- [ ] **Step 4: Commit**

```sh
git add webSMLM.html tools/webSMLM-cli.mjs tests/cpu/test-segmodel-headless.mjs tools/package.json tests/run-suite.mjs
git commit -m "segmodel: segmentationModel and segmentationSource in analyze() and the CLI" -m "A model mask feeds sptCore() like segmentationFile; with --out the CLI writes segmentation.tif (uint16, record kind segtif) and the summary without the labels."
```

**Acceptance:** headless labels equal the interactive run; the three throws are exact; the CLI writes
`segmentation.tif`.

---------------------------------------------------------------------------------------------------

### Task 11: Live streaming `pushSourceImage`

**Model tier:** standard.

**Files:**
- Modify: `webSMLM.html` — hidden `#liveStreamSourceInput` beside `#liveStreamChunkInput` (~line 1819);
  `loadSegmentationSource` (size check); MODULE: liveStreaming (`liveStreamPushSourceImage`,
  `liveStreamCheckSegSource`, the first-chunk call in `liveStreamPushChunkFile` after `liveStreamState.w=r.w;
  liveStreamState.h=r.h;`, the export at `window.webSMLM.liveStream`)
- Modify: `tools/webSMLM-livestream-bridge.mjs` (command `{"cmd":"source","nBytes":N}`)
- Create: `tests/livestream/test-segmodel-livestream.mjs`
- Modify: `tools/package.json` (`"livestream:test:segmodel": "node ../tests/livestream/test-segmodel-livestream.mjs"`),
  `tests/run-suite.mjs` (`T('livestream', 'segmodel', 'test-segmodel-livestream.mjs'),`)

**Interfaces:**
- Produces: `async liveStreamPushSourceImage(file?) → {name, w, h, cells}`;
  `window.webSMLM.liveStream.pushSourceImage`; `liveStreamCheckSegSource()`.

- [ ] **Step 1: Failing test** (`launchPage({headless:true})`; fixture A loaded, A selected, Apply ticked,
`_segBypassMapCache=true`; chunks = 1-frame 33×29 synthetic TIFFs; sources = A's `native`/`ood` inputs as TIFFs):
1. Push chunk 1 (`#liveStreamChunkInput` + `pushChunk()`), then `pushSourceImage()` via `#liveStreamSourceInput`
   → `_segForwardCount` +1 and `segmentedImageLabels.source==='model'`; push two more chunks → counter unchanged.
2. Two sources back to back: `await Promise.all([push(src1 'a.tif'), push(src2 'b.tif')])` (each a
   `pushSourceImage(File)` call) → `segSourceImage.name==='b.tif'` and the mask equals a core run on `b.tif`.
3. Mismatch during a session: a 24×20 source → log contains
   `!!! Load source image failed: image is 24×20, but the live stream is 33×29. Use an image of the same pixel dimensions.`
   and the previous source stays.
4. New page: `pushSourceImage(24×20 File)` **before** any chunk is accepted (`segSourceImage` set); the first chunk
   (33×29) logs the same failure text and `segSourceImage===null`, `segmentedImageLabels===null`.
5. A Blob without a name: `pushSourceImage(new Blob([bytes]))` → `segSourceImage.name==='live-source.tif'`.

- [ ] **Step 2: Implement**
- `<input type="file" id="liveStreamSourceInput" hidden>` with a one-line comment (conduit for
  `window.webSMLM.liveStream.pushSourceImage()`).
- `loadSegmentationSource` size check becomes:
  ```js
    const live=!!(liveStreamState && liveStreamState.active);
    const refW=live ? liveStreamState.w : sourceStack&&sourceStack.w, refH=live ? liveStreamState.h : sourceStack&&sourceStack.h;
    if(refW && (image.w!==refW || image.h!==refH))
      throw new Error(`image is ${image.w}×${image.h}, but the ${live?'live stream':'loaded movie'} is ${refW}×${refH}. Use an image of the same pixel dimensions.`);
  ```
  (a session with `w===0` — no chunk yet — skips the check; the first chunk does it).
- ```js
  // window.webSMLM.liveStream.pushSourceImage(file?): the brightfield frame to segment during a session
  // (segmentation runs once per source, never per chunk; the newest source wins). Without an argument it
  // reads #liveStreamSourceInput, filled by a bridge with setInputFiles(); a Blob without a name is named
  // live-source.tif.
  async function liveStreamPushSourceImage(file){
    let f=file || $('liveStreamSourceInput').files[0];
    if(!f) throw new Error('webSMLM.liveStream.pushSourceImage(): no file — pass a File or Blob, or call setInputFiles() on #liveStreamSourceInput first.');
    if(!f.name) f=new File([f], 'live-source.tif');
    await loadSegmentationSource(f);
    return {name:f.name, w:segSourceImage?segSourceImage.w:null, h:segSourceImage?segSourceImage.h:null, cells:segmentedImageData?segmentedImageData.length:null};
  }
  // A source pushed before the first chunk is checked against the streamed frame size once it is known.
  function liveStreamCheckSegSource(){
    const s=segSourceImage, W=liveStreamState.w, H=liveStreamState.h;
    if(!s || (s.w===W && s.h===H)) return;
    segJob++; segPending=false; segSourceImage=null; segModelMapCache=null;
    $('segSourceInfo').textContent='Source: loaded image/movie (when available)';
    clearSegmentationResult(false);
    log(`!!! Load source image failed: image is ${s.w}×${s.h}, but the live stream is ${W}×${H}. Use an image of the same pixel dimensions.`);
  }
  ```
  Call `liveStreamCheckSegSource();` right after the first-chunk `liveStreamState.w=r.w; liveStreamState.h=r.h;`.
  Export: `window.webSMLM.liveStream = { pushChunk: liveStreamPushChunk, pushSourceImage: liveStreamPushSourceImage, end: endLiveStreamingSession, isActive: … }`.
- Bridge: a `source` command mirrors `push`: header `{"cmd":"source","nBytes":N}` + N bytes →
  `page.setInputFiles('#liveStreamSourceInput', {name:'source.tif', mimeType:'image/tiff', buffer})` →
  `page.evaluate(()=>window.webSMLM.liveStream.pushSourceImage())` → `reply({ok:true, ...result})` (errors as
  `push`); document it in the file's header comment.

- [ ] **Step 3: Run** the live test → `Segmentation model live-stream checks passed.`;
`node tests/cpu/test-watershed-ui.mjs` exit 0; syntax `SYNTAX OK`.
- [ ] **Step 4: Commit**

```sh
git add webSMLM.html tools/webSMLM-livestream-bridge.mjs tests/livestream/test-segmodel-livestream.mjs tools/package.json tests/run-suite.mjs
git commit -m "segmodel: liveStream.pushSourceImage() for a source image during a session" -m "Segments once per pushed source, never per chunk; while a session is armed the source is checked against the streamed frame size, at the first chunk when it was pushed earlier. The bridge gains a source command."
```

**Acceptance:** chunks never segment; the newest source commits; both size-check paths give the exact text.

---------------------------------------------------------------------------------------------------

### Task 12: Parity test (fixture mode) and the latency bench

**Model tier:** standard.

**Files:**
- Create: `tests/cpu/test-segmodel-parity.mjs`, `tests/gpu/bench-segmodel.mjs`
- Modify: `tools/package.json` (`"cpu:test:segmodel-parity": "node ../tests/cpu/test-segmodel-parity.mjs"`,
  `"gpu:bench:segmodel": "node ../tests/gpu/bench-segmodel.mjs"`), `tests/run-suite.mjs`
  (`T('cpu', 'segmodel-parity', 'test-segmodel-parity.mjs'),` and `B('gpu', 'segmodel', 'bench-segmodel.mjs', full ? ['--full'] : []),`)

**Interfaces:**
- Consumes: `FIXTURES`, `BENCH_MODEL`, `readCases`, `gate2a`, `gate2c`; the page's real Load model path.
- Produces: the `check` contract of §13.15:
  `node tests/cpu/test-segmodel-parity.mjs --model <abs> --cases <abs> --json <path> [--headless]`; without
  `--model` it runs on fixtures A and B.

- [ ] **Step 1: Parity test.** Parse args; `launchPage({headless: args.has('--headless')})`. For each
(model, cases) pair: load the model with `page.setInputFiles('#segModelFile', modelPath)` and wait for
`segModels.size` to grow; key = the selected `model:` value. Paths: `['cpu']` plus `'gpu'` when
`checkGpu(page).available`. For every case and path run `segmentWithModelCore(m, input, w, h, {pxnm, useGpu:path==='gpu', cpuOnly:path==='cpu'})`
and record per case: 2a fg/dist (`gate2a` sigmoid), 2a window features (per window, non-sigmoid), 2a OOD score
relative error ≤ 1e-3 with the flag rule, 2b (`segPostDistanceWatershed` on the case maps = case labels), 2c
(`gate2c`). Print one table row per case/path; write the table with `writeResults('test-segmodel-parity', table)`
and also to `--json` when given; exit 1 if any gate fails, else print `Segmentation model parity checks passed.`

- [ ] **Step 2: Bench.** If `BENCH_MODEL` is missing: `console.log('SKIP: ' + BENCH_MODEL + ' not found — run "python tools/segmodel/segmodel.py fixtures --bench" first.')`, exit 0.
Else `launchPage({http:true})` (headed), load the model, `$('pxnm').value='119'` (`change`), tick Apply,
`_segBypassMapCache=true`; two 244×242 source TIFFs from `makeSyntheticFrame(244, 242, seed, 40)` (seeds 1, 2).
In the page, install once: a capturing `change` listener on `#segSourceFile` that stores
`window._benchT0=performance.now()`. Per mode — `gpu` (`#useGpu` checked), `cpu-4` (unchecked,
`_segMaxWorkers=4`), `cpu-1` (`_segMaxWorkers=1`), `main` (`_segMaxWorkers=0`): one warm-up run, then 5 timed
runs alternating the sources: `setInputFiles('#segSourceFile', src)` → wait until `segmentedImageLabels` changes
and `!segPending` → in the page `await new Promise(r=>requestAnimationFrame(r))` → `t = performance.now()-_benchT0`;
read `segModelMapCache.info.msNetwork`/`msPost`. Report medians of 5 (total, network, post), the path actually
used, adapter info (`(await getGpuEngine()).adapter.info` vendor/architecture/description) and the §12 targets
(244×242: discrete GPU ≤ 60 ms, CPU 4 workers ≤ 4 s, CPU 1 worker ≤ 4 s) with a `missed` flag (report only,
exit 0). `--full` adds one 2048×2048 run per mode (targets: discrete GPU ≤ 2 s, CPU 4 workers ≤ 3 min, CPU 1
worker informational; post-processing on 4 MP ≤ 2 s). `writeResults('bench-segmodel', {...})`.

- [ ] **Step 3: Run**

`node tests/cpu/test-segmodel-parity.mjs` → per-case table, `Segmentation model parity checks passed.`, exit 0.
`node tests/gpu/bench-segmodel.mjs` → medians per mode and the hardware line, exit 0.
`node tests/run-suite.mjs --only=test-segmodel-format,test-segmodel-cpu,test-segmodel-gpu,test-segmodel-ui,test-segmodel-headless,test-segmodel-livestream,test-segmodel-parity`
→ all pass (GPU ones may report skip only on a machine without WebGPU).

- [ ] **Step 4: Commit**

```sh
git add tests/cpu/test-segmodel-parity.mjs tests/gpu/bench-segmodel.mjs tools/package.json tests/run-suite.mjs
git commit -m "segmodel: parity test (gates 2a-2c, fixture mode) and the latency bench"
```

**Acceptance:** gates 2a–2c pass for A and B on CPU and GPU (gates 2 and 3 of Phase 1); the bench reports §12
numbers for this PC with the seeded v1 file (gate 7).

---------------------------------------------------------------------------------------------------

### Task 13: Documentation, build housekeeping, Phase 1 checkpoint

**Model tier:** cheap — prose from the checklist below; no code paths.

**Files:**
- Modify: `docs/DOCUMENTATION.md`, `CLAUDE.md`, `CHANGELOG.md`, `docs/REFACTOR_PLAN.md`, `docs/design/README.md`,
  `webSMLM.html` (hint block via the sync tool, build string ×2, MODULE INDEX),
  `docs/design/live-segmentation/progress-ledger.md`
- Create: `tools/segmodel/README.md`

- [ ] **Step 1: `docs/DOCUMENTATION.md`** (§15):
  - §2 spt prose (`### Single-particle tracking (\`spt\`)`): Segmentation method (Watershed or a loaded model),
    Load model (a `.safetensors` from `tools/segmodel`; session-only; at most 4; loading selects it), the two model
    rows (0/blank = the model's value), pixel-size handling (native inside the model's range; resampled to the
    nearer bound outside with an info line; refused beyond 4×), the OOD warning (warn-only), the status line.
  - §1 controls → terminal table: Load model → `loadSegModel(file)`; Segmentation method → `selectSegMethod(value)`.
  - §3 spt-params table (`### Single-particle tracking (\`spt\`) {#spt-params}`): `segMethod` values
    (`watershed`, `model:<key>`) and the two PARAMS rows of Global Constraints.
  - §8 headless: `segmentationModel`, `segmentationSource`, `result.segmentation`, the three throws; CLI flags
    `--segmentationModel`/`--segmentationSource` and `segmentation.tif`; live streaming `pushSourceImage(file?)`
    and the bridge `source` command.
  - §9 references: U-Net (Ronneberger, Fischer, Brox, MICCAI 2015, doi 10.1007/978-3-319-24574-4_28); Naylor et al.
    IEEE TMI 38:448 (2019), doi 10.1109/TMI.2018.2865709; SyMBac (Hardo, Noka, Bakshi, BMC Biol 20:263, 2022,
    doi 10.1186/s12915-022-01453-6); BCM3D 2.0; inSiliScope (brightfield optics of the training data); Omnipose
    (Cutler et al., Nat Methods 19:1438, 2022, doi 10.1038/s41592-022-01639-4) as comparator; SC-MAPS (kNN OOD idea).
  - New subsection "Segmentation model file (contract 1)" summarising §3–§4: byte layout, `__metadata__` keys,
    the description fields, tensor names and dtypes, checksums and the model key, the R0–R14 refusal list (one
    line each), the op vocabulary and graph rules, tiling with an exact halo.
  - The `<!-- HINT:spt -->` block: a new paragraph after the method paragraph, in sidebar order (method → Load
    model → model rows → OOD warning). Then `node tools/sync_hints.mjs` and `node tools/sync_hints.mjs --check`
    (prints no drift).
- [ ] **Step 2: `CLAUDE.md`** — describe the current state only:
  - a new `segmodel` module bullet (file contract and `parseSegModel` R0–R14; `stSniff`/`isSegModelFile` routing
    in Load data before `loadMovieFiles()`; the seg worker family holding only the selected model; GPU kernels
    sized to the WebGPU default limits; `segModelMapCache`; `segJob` guard; the functions the kit's bridge slices
    by name — `segPercentile`, `segNormalise`, `segResample`, `segPadReflect`, `segSizePlan`, `segMinAreaPx`,
    `segOodWindows`, `segOodScore`, `segPostDistanceWatershed` — must stay pure; never hand-port them to Python);
  - spt: the method dispatch (`runAutoSegmentation` → `segmentWithModel` for every non-watershed value) and the
    `'model'` source tag; in/out: the safetensors sniff; pipeline: `registerTerminalFile(f, {asDefault})`;
    workers: the seg worker family; gpu: the seg kernels and `STAGE_META.segModel`;
  - Validating changes: the seven new tests and the bench, and the kit's tests
    (`python tools/segmodel/segmodel.py test`); fixtures regenerate with `segmodel.py fixtures --out tests/fixtures/segmodel`.
- [ ] **Step 3: other docs**
  - `CHANGELOG.md`: a top row `| **0.13.5** (unreleased) | — | — | **Learned segmentation models (runtime).** … |`
    summarising the feature in the table's style.
  - `docs/REFACTOR_PLAN.md`: the later models and features of §15 (Omnipose-style flows: `flow-euler`
    post-processing + 3-channel head; Cell-TRACTR: contract 2 with matmul/softmax/layer norm/GELU/attention and
    multi-frame input; DINOSim: contract 2 ViT ops + patch embedding + prompt-similarity post-processing; phase
    contrast: annular condenser and phase ring upstream in inSiliScope, ring R = γ·exp(−iπ/2) for positive
    contrast, then a phase-contrast set and modality mix, microbeSEG as a test set; owner data: blind labelled test
    set with protocol, unlabelled images for a real OOD reference and style matching, defocus series for
    `calibrate`; DeepBacs and microbeSEG once licences are verified; curated self-training; Micro-Manager
    brightfield delivery; IndexedDB persistence of models; the virtual-concat arena, int8 on the GPU,
    `requiredLimits` above the defaults).
  - `docs/design/README.md`: check the `live-segmentation.md` row says it is the binding design kept in sync while
    the work is open; add a row for `plans/live-segmentation-phase1.md` (this plan).
  - `tools/segmodel/README.md`: owner's guide for Phase 1 — prerequisites (the venv, Node 20+,
    `npm --prefix tools install`), `python tools/segmodel/segmodel.py fixtures --out tests/fixtures/segmodel`,
    `fixtures --bench`, `segmodel.py test`, what Phase 2 adds; troubleshooting for a missing venv
    (`WEBSMLM_SEGMODEL_VENV`).
- [ ] **Step 4: Build housekeeping** in `webSMLM.html`:
  - Build string: `build <YYYY-MM-DD of the commit>a` (next letter if the pill already shows that date) in the
    `.pill` (`v0.13.5-dev · build …`) and in the version `log()` line near `applyTheme()`, whose text becomes
    `` log(`webSMLM v0.13.5-dev · build <same> — learned cell-segmentation models in the SPT section (Load model).`); ``.
  - MODULE INDEX: re-grep `grep -n "MODULE:" webSMLM.html`, rewrite every banner line number, and add the row
    `    segmodel        <line>  learned cell-segmentation models: file contract, graph, CPU/GPU inference` before `spt`.
- [ ] **Step 5: Checkpoint** — append a section `## Phase 1 checkpoint (<date>)` to
  `docs/design/live-segmentation/progress-ledger.md`: tests run (each `test-segmodel-*` result and the four
  regression tests), gate 2 and gate 3 per fixture and path (from the parity JSON), gate 7 medians and hardware
  (from the bench JSON), and the rulings of this plan's self-review as deviations, one line each.
- [ ] **Step 6: Verify** — syntax `SYNTAX OK`; `node tools/sync_hints.mjs --check` clean;
  `python docs/readthedocs/build_docs.py && python -m sphinx -W --keep-going -b html docs/readthedocs docs/readthedocs/_build/html`
  (if Sphinx is installed; otherwise state that it was not run); the bridge test still passes
  (`cd tools/segmodel && "$LOCALAPPDATA/webSMLM/segmodel/venv-train/Scripts/python.exe" -m unittest tests.test_bridge`).
- [ ] **Step 7: Commit**

```sh
git add docs/DOCUMENTATION.md CLAUDE.md CHANGELOG.md docs/REFACTOR_PLAN.md docs/design/README.md tools/segmodel/README.md webSMLM.html docs/design/live-segmentation/progress-ledger.md
git commit -m "Build <date>a: learned segmentation models, Phase 1 runtime" -m "Documentation of Load model, the model file contract, the headless and CLI keys and live pushSourceImage; MODULE INDEX gains segmodel; Phase 1 checkpoint in the ledger."
```

**Acceptance:** hints in sync; every §15 item present; build string bumped in both places; MODULE INDEX matches
`grep -n "MODULE:"`.

---------------------------------------------------------------------------------------------------

## Plan self-review (rulings; each resolves a spec ambiguity)

1. Validation order: R10, the R11 name/dtype checks and the R13 parameter count run before decoding and the graph
   compile (R7–R9); only a file with several faults sees a different first message.
2. Unknown op keys are R8 (compiler); unknown keys in input/graph/outputs/ood/parity/postprocess are R6; unknown
   post-processing parameters R10; missing or out-of-range post-processing parameters R6.
3. `parity.atol`/`rtol` above 1e-3/1e-2 are capped when used, not refused; atol ≤ 0 or rtol < 0 is R6.
4. `<op>.weight_scale` in the R11 text is literal; R8 ends with the fix text, no added period.
5. "Outputs named foreground and distance" is checked at load (R6), not at run time.
6. No `segSelfTest` worker message: R14 runs the self-test input as an ordinary `segTile` on worker 0.
7. `segTile` returns the whole tile feature map; the existing `segForwardTiled` cuts cores on the main thread (no `coreRect`).
8. `segWorkerSource` also includes `segAct` and `segAllocArena`, which the listed functions call.
9. GPU readback copies whole OUT/FEAT slices; cores are pasted on the CPU.
10. Two pure, bridged helpers added: `segSizePlan` (§5.4 sizes) and `segMinAreaPx` (§6.2 step 4).
11. The core also returns `ood.features` (window vectors) for gate 2a.
12. Refusals are thrown with their `!!!` text; wrappers log them verbatim, other errors as `!!! Segmentation model failed:`; `analyze()` strips `!!! `.
13. Number formats in messages as listed under Global Constraints.
14. Phase 1 `segmodel.py` has `fixtures` and `test`; `setup` stays Phase 2 (the venv exists); `--bench` alone writes only the v1 file.
15. Fixture names, sizes, cases and the cases-file format are defined here (§14 leaves them open).
16. GPU act code 2 = sigmoid on all channels; `sigMask` covers act-none output convs, channels < 32.
17. The runAutorun guard drops `segMethod` from the `analyze()` config and logs the §6.4 text.
18. `loadSegmentationSource` logs a recallable `loadSegmentationSource("<name>")` command.
19. LRU uses a selection counter, so the option order stays the load order.
20. The OOD warning is logged when the network ran; a map-cache hit keeps the flag in the status line only.
21. Load-time info lines log only validated text and numbers (citations with DOI-shaped dois, first metrics set numbers).
22. The main-thread warning is logged once per network run.
23. Live bridge command `{"cmd":"source","nBytes":N}`.
24. Build string = commit date + letter; CHANGELOG row `0.13.5 (unreleased)`.
