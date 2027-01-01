# Live segmentation: developer notes

The detailed code map for learned cell segmentation (PR #18 and its predecessors), the simulated live
experiment and the Set up installer. `CLAUDE.md` keeps the short version and the rules that must not be
broken; this file holds the rest. The binding design is `docs/design/live-segmentation.md`; the user view
is `docs/DOCUMENTATION.md` §2. Like `CLAUDE.md`, it describes the current code: update a paragraph when
the code changes.

## Model files, interpreter, kernels (MODULE: segmodel)

- **segmodel** (learned cell-segmentation models; design `docs/design/live-segmentation.md`,
  user view `docs/DOCUMENTATION.md` §2 "Segmentation model file (contract 1)" and "(contract 2)"). This entry describes contract 1 and what
  both contracts share; what contract 2 adds or does differently is under "Contract 2" below. A model is one
  checksummed safetensors file (`parseSegModel()`: refusals R0–R14 and R13c with exact `!!! Load model: …` texts in
  `segRefusal()`; the parameter-count check R13 runs before the weights are decoded, R13c (the compiled
  `macPerPx` above `SEG_MAX_MAC_PER_PX`, 1 M multiply-accumulates per input pixel, which bounds the self-test's
  CPU time) and R13m before the self-test allocates its arena; the memory checks R13m/R13w need `cpuArenaBudget`/`availBytes`/`copies` from
  the caller, whose defaults make them unreachable, so `loadSegModel()` and `analyze()` always pass them)
  that holds a graph of `conv2d`/`maxpool2d`/`upsample2d`/
  `concat`, its weights, a post-processing id (`distance-watershed`, or `flow-tracking` for a model with two more outputs) and an out-of-range reference; the app
  runs it with its own interpreter and kernels and never executes code from the file. Everything in the
  module is DOM-free. `loadFiles()` routes a sniffed model file to `loadSegModel()` before
  `loadMovieFiles()`. `segCompileGraph()` makes one buffer plan used by CPU
  and GPU; `segTileHalo()` computes the exact halo (level-aware, backward from the outputs and the OOD
  feature) so tiled = untiled bit for bit; `segmentWithModelCore()` is the one entry point (sizes and
  refusals, percentile normalisation, resampling into the trained pixel-size range, tiled network via
  `segNetwork()` → `runStage('segModel', …)` GPU or `segForwardCpu()` on the segmentation workers or the
  main thread, OOD score, post-processing). `segModels` (≤ `SEG_MAX_MODELS` = 4, least recently selected
  evicted) is the registry; **Remember loaded models** (`segRememberModels`, localStorage preference, not PARAMS) keeps
  each Load model file in IndexedDB `webSMLM-segmodels` (stores `meta`/`files`, ≤ 4; `saveSegModelFile()`), listed after a
  reload as `saved:<key>` options (`segSavedModels`, names only at startup) and loaded on choice through `loadSegModel()`
  (`loadSavedSegModel()`); off → `forgetSegModels()`. The bundled model's folder is `SEG_MODELS_URL` (tooltips, refusals); `segModelMapCache` holds the maps of the last run so a threshold,
  seed-dynamics or in-range Pixel size edit re-runs only the post-processing (`segPostDistanceWatershed()` or
  `segPostFlowTracking()`; the cache keeps `flowY`/`flowX` too for a flow model); `segJob` guards
  every run like the watershed's. `analyze()` keeps its model local to the call.
  - The CPU conv `segConv2dCHW()` is register-tiled (output channel pairs × 4-pixel runs of f64 sums in locals;
    a 3×3 conv reads a zero-bordered f64 row band) and must stay **bit-identical** to the oracle
    `segConv2dCHWNaive()`: every pixel sums bias, then ci → ky → kx in f64, so a change may tile pixels and
    channels but never reorder those loops or sum in f32 (`tests/cpu/test-segmodel-conv-exact.mjs`). Its packed
    weights and band live in the arena's conv scratch, which `segConvScratchLen()` sizes as the larger of spec
    §4.5's (E+2)² + 4·E² and the largest conv's need (`segConvScratchNeed()`), for both `segAllocArena()` and
    `segArenaBytes()`: nothing is allocated outside the arena, and E 608 of the v1 topology is unchanged. Its
    helpers (`segConvRow3`/`segConvRow1`, the two scratch functions) are in `segWorkerSource()`'s list.
  - **Pure functions** that the training kit slices out of `webSMLM.html` by name
    (`tools/segmodel/node/websmlm-bridge.mjs`, `APP_FUNCTIONS`: `hWatershedLabels`, the camera-noise chain,
    `segSelect`, `segPercentile`, `segNormalise`, `segResampleTaps`, `segResample`, `segPadReflect`,
    `segSizePlan`, `segMinAreaPx`, `segPostDistanceWatershed`, `segPostFlowTracking`, `segOodWindows`, `segOodScore`; constants
    `SEG_DW_SCALE`, `SEG_FLOW_SCALE`) must stay pure (no module state, no DOM), keep the constants they read on lines of their
    own, and are never ported to Python: the kit calls this exact code, so renaming or splitting one breaks
    `python tools/segmodel/segmodel.py test`.
  - **Post-processing ids and `flow-tracking`.** `segCheckPostprocess()` accepts `distance-watershed` (outputs `foreground`, `distance`;
    parameters `fg_threshold`, `h_min`, `min_area_um2`) and `flow-tracking` (those three plus `iters` 1–2000, `min_sink_count` 1–10000,
    `sink_dist_min` 0–1, and the outputs `flow_y`, `flow_x`, read by name); an unknown id is R10 (it lists both), an unknown parameter R10p
    (names the id), a missing required output R10o. `segmentWithModelCore()` returns `maps:{fg, dist, flowY, flowX}` for such a model,
    resampled back to the native grid like the others, and the flow channels are not rescaled by the resampling factor. The sidebar's
    Foreground threshold and Seed dynamics are `fg_threshold` and `h_min` for both ids; the other parameters are file values.
    `segPostFlowTracking(fg, dist, flowY, flowX, w, h, o)` in six steps (all doubles, fixed raster order, no randomness):
    (1) the mask is `fg ≥ fgThreshold`, flows divided by `SEG_FLOW_SCALE`, a non-finite flow counts as none; (2) every mask pixel follows
    the bilinearly interpolated flow up to `iters` steps, clamped to the image, frozen once |vy| + |vx| ≤ 1e-3; (3) end points (truncated) are
    counted into a histogram `H`, a sink is a pixel with `H > minSinkCount` that is the maximum of its 5×5 neighbourhood (ties to the first
    in raster order), regions grow five 3×3 rounds over `H > 2` (the seed with more end points wins), and each mask pixel takes the label
    of the region holding its end point (Cellpose 4.2.1.1 `get_masks_torch`); (4) the distance map guards the sinks: a region whose peak
    `dist` is below `sinkDistMin` is dropped, and adjacent labels whose dynamics (min of the two peaks minus the saddle) are at most
    `hMin` merge, lowest first; (5) unlabelled mask pixels take a labelled neighbour's label within two 4-neighbour passes (up, left, right,
    down); (6) labels below `minAreaPx` are removed and the rest numbered 1..N by first pixel in raster order (`Int32Array`). Cost is
    O(pixels × `iters`) plus the merge loop, which is O(contact pairs × merges): about 4 s for 10,000 sinks that all merge. It runs in the post worker
    (`analyze()` runs it on the main thread), so the panel does not freeze, but there is one post worker running one job at a time
    (`_segPostBusy`) with no cancel: a slow flow job delays every later post-processing job, Watershed and distance-watershed included.
    **To fix before a flow model ships (P3):** a priority queue keyed by dynamics, or a post-worker respawn when a job is superseded. Memory is about 41 B/px of transient arrays; there is no size check beyond
    `SEG_MAX_PIXELS`.
  - **Invert intensity** (`segModelInvert`, a PARAMS bool and the first of `SEG_ROWS_MODEL`'s rows, default off) flips the
    network input on top of the model's own `normalisation.invert`: an XOR, `segEffectiveNorm()`, which returns the
    model's own object when off, so the default is the file as it was (gate-2 parity unchanged). The core takes it as
    `invert`; it is in `segLiveFamily()`/`segLiveKey()`/`segLiveCacheNearest()` (the effective normalisation, so a
    mask of the other polarity is never "nearby"), in `segModelMapCache` (`invert`), in the logged commands
    (`overrideWithFields`) and in `analyze({segModelInvert})`/`--segModelInvert`/the settings file (PARAMS). The model
    was trained on one polarity: a flip can help or hurt, and the out-of-range warning may not notice a wrong polarity
    (measured on a real DeepBacs frame: 0.97 inverted against 0.31 as is, threshold 1.07), so the picture is the judge.
  - A model whose OOD feature is a sigmoid output's conv, or one output channel read with and without a
    sigmoid, runs on the CPU (the GPU applies an output sigmoid in place). The persistent `_segGpuCache` is
    dropped on eviction and on a GPU failure, not when Use GPU is unticked.
  - Texts: refusals are thrown with their `!!!` text and logged verbatim, any other failure as
    `!!! Segmentation model failed: <reason>` (`analyze()` strips the marker). Header text is shown with
    `textContent` only. Worker pool, GPU kernels and tests: **workers**, **gpu**, **Validating changes**.
  - **Gate 4 tooling** (`segmodel/gate4/`, `python -m segmodel.gate4 export|score` from `tools/segmodel`; not a pipeline step):
    `export` writes the blind handout (shuffled ids, protocol, macro) and a separate `key/key.json`; `score` reads the annotators'
    label TIFFs against each method's masks: whole-field `eval.metrics` numbers, paired block-bootstrap intervals, the two-annotator
    ceiling, readings from the intervals only. Protocol: `tools/segmodel/segmodel/gate4/assets/gate4-annotation-protocol.md` (v1, copied
    into the handout, names no field); tests `test_gate4_*.py`.
  - **Real-data sources** (`tools/segmodel/datasets.toml`, `segmodel/registry.py`): a source has one use
    (`train|test|baseline|generator|ood-negative`), `train` needs a verified licence from the allow-list.
    The only train source is `deepbacs-ecoli-bf-train` (DeepBacs E. coli bright field, CC BY 4.0; the model
    2.0.0 trains on it, R_v1 (1.0.0) is synthetic-only); the same pinned zip's 15 test frames are the second entry `deepbacs-ecoli-bf-test`
    and are held out from every training and tuning step, like the two Cas12a fields. Frames are split by field
    (`tools/segmodel/deepbacs-ecoli-bf-split.json`), never by frame; the credit a model file carries for a
    source is `registry.attribution()`. The licence record and citation of each source:
    `tools/segmodel/datasets.toml`. Test: `test_registry`, `test_deepbacs_split`.

### Contract 2

Design: `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §4; the rulings RP1–RP11 with their reasons: the table "P2 rulings" in
`docs/superpowers/plans/2026-12-18-segmodel-v3-p2-contract2.md`; gate evidence: `docs/superpowers/notes/p2-gates.md`. `model.contract`,
`model.frames` (`{count, interval}`) and `model.tiling` (`{canonicalTile, halo}`, null for contract 1) come from the header; the compiled
graph carries `tiling` and `frames` too, and code that differs between the contracts tests `c.tiling`.

- **Load.** Of a file above contract 1's 256 MiB limit, `loadSegModel()` first reads the header alone (`segFileContract()`) and refuses the
  file with R0 unless it is contract 2. `parseSegModel()` checks the contract before the file size; R13 (parameters) and R13c apply to contract 1 only. `segValidateModel()` checks
  `input.frames`, `tiling` and `scope`; `segCompileGraph()` checks `tiling` against 2^D, the keys, channels, levels (≤ 16) and scopes of the ops,
  and is linear in the number of ops apart from a heap for the scratch buffers, so a graph of tens of thousands of ops compiles. `segCheckTensorTable()` and
  `segCheckTensorShapes()` hold the tensor rules (R11), among them the self-test that must fit one canonical tile. The texts of R3 and R7
  name what this build reads and runs; R11's names the file's own contract and, for contract 2, what that accepts for the tensor (`segTensorAccepts()`).
- **Kernels (CPU, the oracles).** `segInstanceNorm()`, `segAdd()`, `segMul()`, `segAttn()`, `segTAttn()`: sums in f64, stores in f32, a fixed
  raster order, a softmax with the largest logit subtracted. The attention ops keep one logit per token in `arena.scr.attn`, which
  `segAttnScratchMax()` sizes (`segAttnScratchLen()` cuts a window to the tile, so a file's window alone cannot size it). They cannot pause inside an op:
  without workers a large window blocks the page while it runs.
- **Tiles and memory.** `segCanonicalPlan()` = `segTilePlan(N, canonicalTile, halo)`, on every path. `segPickTile()` returns the canonical tile (the
  image's size when that is smaller: one tile, the same plan) or null. The target budgets (192 MiB per worker, 256 MiB on the GPU) do not
  choose the tile; `segPickWorkers()` uses the CPU's to limit how many workers run at a time. `segCpuHardBudget()` is the hard limit; its callers
  (Load model, the one-shot run, the live run, `analyze()`) pass the worker copies of the weights (`segWorkerCopyBytes()`) separately, and `analyze()`
  counts its own model's, which is not in the registry. Over it `segForwardCpu()` and R13m refuse with the same text (`segTileMemoryText()`). On a page opened as `file://`
  Chrome's heap figure can be stale: when it is too low, the limit rests on webSMLM's own estimate of what it holds; when it is too high (read while a large
  movie was cached), a model can be refused although the memory is free again, and raising Total memory budget is the remedy.
- **Frames.** `segForwardTile(…, clip)` takes `{frames, avail}`, oldest first; `segTileClip()` checks it (the number of frames, that the
  current one is available, and that each available frame has the tile's cin·EW·EH values, else it throws naming the frame and both lengths) and gives the
  default (only the current frame available). `loadSegModel()` and `analyze()` say once, in a `!!!` line, that such a model runs with the current frame only
  (`segFramesCaveat()`). For each earlier available frame the frame-scope ops run (`c.frameOps`), then every op on the current frame. Only the key/value source
  of a `tattn` has a slot per frame (`c.tSlotted`, `bufs[b].slots`, sized by `segBufLen()`); every other reader, the OOD feature included, gets the
  current frame's instance. `segSelfTestClip()` cuts `selftest.input` into frames. A `bias_t` column is an age: 0 = the current frame.
- **Self-test (R14).** `parseSegModel(…, {deferSelfTest:true})` returns `model.selfTest = {pending:true}` for contract 2; `loadSegModel()` then runs
  `segWorkerSelfTest()` in the first worker (`segLocalSelfTest()` on this thread without a pool) and `segJudgeSelfTest()`. When the session epoch
  has moved meanwhile, the result is dropped, the model is not added and a `!!!` line says so; a worker job is not interrupted.
  `analyze()` runs a contract-2 self-test on the main thread.
- **Kit** (`tools/segmodel/segmodel/export/`): `ops.py` holds the PyTorch reference of the ops, `run_graph` (`graph.py`) and the independent NumPy
  `proxy32.forward` run a whole graph with clips, `receptive_halo()` (`cases.py`) is a conservative bound that also counts the `radius` of a `tattn`,
  and `check_selftest_size()` (`selftest.py`) refuses a self-test over one tile. `python tools/segmodel/segmodel.py fixtures --contract2 --out DIR` writes the
  random-weight fixtures `c2-*.safetensors`. Their `producer` string holds the torch version, so another torch build changes the files' bytes even when
  every tensor is equal.

**Adding an op.** Every place that branches on the kind of an op, in the app and in the kit. "Silent" means that nothing there reports a forgotten op.

| App (`webSMLM.html`) | What it needs | When forgotten |
|---|---|---|
| `segCompileGraph()` | the op and its keys in the table `OPS`; the number of inputs; parameter checks (R8); its level and channel rules (R9); its parameters copied into the compiled op; for an op with tensors, both passes over the weights (offsets and shapes, then the copy into `wts`); for an op that reads earlier frames, the scope rules and the slots, as `tattn` | not in `OPS`: refused (R7); a second input without a rule: refused (R8). The rest is silent: the op keeps the level and channel count of its first input, its parameters are not checked or are missing in the kernel, and its tensors are not packed |
| `segCheckTensorTable()` | tensor names other than `weight`, `bias` and `weight_scale`; dtype rules | another name is refused (R11); a wrong dtype is silent |
| `segTensorAccepts()` | the dtypes of its tensors | silent: the R11 text about such a tensor lists the other ops' tensor names |
| `segCheckTensorShapes()` | the op among the kinds that may have a `weight` or `bias` | a valid file is refused as "has no weights" (R11) |
| `segForwardTile()` and a CPU kernel | a branch that calls the kernel | throws |
| `segAttnScratchMax()`, `segConvScratchLen()` | the op's need, if its kernel uses `arena.scr.attn` or `arena.scr.pad`; a scratch of its own goes into `segAllocArena()` and `segArenaBytes()` | silent for `arena.scr.attn`: a write past a `Float64Array` is dropped and a read there gives NaN. `segConv2dCHW()` allocates its own scratch when `scr.pad` is too short |
| `segWorkerSource()` | the kernel and every helper it calls; the op in the graph that the ping runs | the first tile in a worker fails; the ping names the helper only when its graph has the op |
| `segGpuPipelines()` and a WGSL kernel | the pipeline, compiled only for a graph with the op; a new layout in `segGpuLayouts()` when none of the three fits its buffers | silent here; `segGpuEncodeTile()` then throws "no pipeline" |
| `segGpuCacheFor()` | the op in the list of known ops, and its buffers in the bind group | not in the list: throws. The bind group is silent: it gets the input and the output only |
| `segGpuEncodeTile()` | a branch with its uniforms and dispatch | throws |
| `SEG_WEIGHT_OFFSETS` | the name of a new offset field (`segWeightSpans()` finds an op's weights by these names) | silent: the weights count as the previous op's, and the op gets no offset inside its chunk |
| `segGpuAttnProblem()` | a size that the kernel cannot hold | silent: the GPU takes a model it cannot run |

`segTileHalo()` walks contract-1 graphs only, and `macPerPx` counts convs for R13c, a contract-1 limit; an op of contract 2 needs neither.

| Kit (`tools/segmodel/segmodel/`) | What it needs | When forgotten |
|---|---|---|
| `export/ops.py`, `run_graph` (`_apply()` in `export/graph.py`), `proxy32.forward` (`_op()`) | the PyTorch reference, and a branch in each executor; an op that reads earlier frames is handled in `run_graph` and `forward` themselves | both executors throw |
| `export/cases.py`: `_OPS`, `_level_channels()` | the op in `_OPS`; its level and channel rule | not in `_OPS`: `receptive_halo()`, `mac_per_px()` and `graph_depth()` throw. A missing rule is silent: the first input's level and channels |
| `receptive_halo()`, `mac_per_px()` | its reach, if it reads neighbouring pixels; its cost | silent once the op is in `_OPS`: both count it as 0, and a halo that is too small shows as tile seams |
| `export/fold.py`: `check_modules()`, `OP_TENSORS` or `NO_TENSORS`, `quantise()` | the module it allows; the op's tensors, or that it has none | `fold_bn()` throws. `check_modules()` refuses an unknown module, so an op without a module of its own passes it. `quantise()` is silent: the deployed weights it returns hold at most two tensors per op |
| `export/c2fixtures.py` | a method of `Graph`, the tensors in `_weights()`, a fixture | no test covers the op |
| `train/model.py` | the op in the list that the network writes, once a trained network uses it | the exported graph lacks it |

Then the tests (the CPU against naive loops and PyTorch, the GPU against the CPU, the refusals), the table of operations in `docs/DOCUMENTATION.md`, and the
contract: a new op needs a new contract number (`docs/design/live-segmentation.md` §3.10).

### Segmentation workers

  The segmentation-model workers are a family of their own (`segWorkerSource()`/
  `SEG_WORKER_PRELUDE`/`getSegWorkerPool()`, never the detect/fit pool): `max(1, min(4, hardwareConcurrency − 1))`
  workers, 1 on a memory-constrained device, each holding one model (`segInit`) and a reusable tile arena,
  `segTile` → the whole tile's maps and feature map (the main thread cuts the cores). The render worker and
  this family share `makeSeqChannel()` (a seq-keyed promise map, one persistent `onmessage`, per-worker
  errors). `segForwardTiled()` cuts at most `maxLive` (8) tiles ahead of the finished ones. A worker reuses its
  arena for any tile no larger than it and frees it after every run (`{segFree}` from `segForwardCpu()` and the
  load's worker self-test, `segWorkerSelfTest()`); the buffers are detached (`transfer(0)`), since an idle
  worker's garbage collection takes ~10 s to give them back. It keeps only the weights of the model it last ran, and
  `segWorkersRelease()` (another method chosen, a model unloaded, the end of a headless run) makes it drop those too unless
  that model is selected. `segModelsResidentBytes()` counts the workers' copies (`segWorkerCopyBytes()`), the Mem readout also the arenas of a run
  going on (`_segArenasNow`). A `segTile` message carries a `clip` for a model of several frames, with copies of its available frames. `pool.tilesRun` counts the tiles the pool finished in runs, so a test can tell that the workers were used. The `missing` check of `segWorkerSource()` sees only module state (`_name`), not a missing function: the startup ping runs a small two-frame graph with every contract-2 op through `segForwardTile()`, so a helper left out of the list fails there by name. One more worker of the family, outside the pool, runs the post-processing
  (`segPostRun(kind, p, tag)`, `getSegPostWorker()`): `segPost` = the model's distance-watershed (+ the label
  areas), `segFlow` = its flow-tracking (`segPostRun()` sends it for a job whose `p` carries `flowY`),
  `segWs` = the one-shot Watershed (`hWatershedLabels()`); all three stringified into `segWorkerSource()` with
  `SEG_DW_SCALE` and `SEG_FLOW_SCALE`, so the labels are those of the main-thread functions bit for bit, and the startup self-test runs
  the chain. One job at a time; of the jobs waiting, only the newest per tag survives (older ones resolve null =
  superseded, `segmentWithModelCore()` then returns `{cancelled:true}`); the running job finishes and its caller
  drops a stale result by its own `seq`/`segJob` check. The maps are copied to the worker (the cache keeps its
  own), the labels return transferred. No pool, `_segMaxWorkers` 0 or a failed job = the same functions on the
  main thread; `analyze()` passes no `postRunner` and stays on the main thread.

### GPU kernels

  The segmentation network has its own kernels (`wgslSegConv(K,COB,CIB,TX,TY,wgMem)`, `WGSL_SEG_POOL`, `WGSL_SEG_UP`;
  `segForwardGpu()`, stage `STAGE_META.segModel`): sized to the WebGPU **default** limits (128 MiB per storage
  binding, 8 storage buffers, 16 KiB workgroup memory; the device is requested without `requiredLimits`), a
  persistent `_segGpuCache` (weights, arena, staging) per model, and `segGpuEligibility()` (load-time GPU
  self-test, reasons `self-test`/`limits`/`unsupported`). See **segmodel**.

  - **Weights** go into as many buffers as needed: `segGpuWeightPlan()` packs whole ops into chunks of at most one binding and gives each op's
    offsets inside its chunk. One op over the limit (`segGpuWeightProblem()` names it) is reason `limits`, checked before the self-test. Limits are read through
    `segGpuLimits()`, so the tests can lower them (`limitsOverride`).
  - **Contract-2 kernels**: `WGSL_SEG_ADD`, `WGSL_SEG_MUL`, `WGSL_SEG_INORM` (one workgroup per channel, values relative to the channel's first pixel),
    `WGSL_SEG_ATTN` and `WGSL_SEG_TATTN` (one thread per query pixel and head, an online softmax; `WGSL_SEG_SOFTMAX` and `WGSL_SEG_TOKEN` are the text
    both share). `segGpuPipelines()` compiles only what the graph has, an attention kernel once per head dimension. The sums over tokens and over
    pixels are Kahan-compensated (the product q·k of one token and the last reduction over an `instance_norm`'s threads are plain f32), which
    holds only while the driver's shader compiler does not reorder them. No work limit exists: a window over the whole tile costs tokens² in one dispatch.
  - **Clips**: `cache.passes[t]` holds, per frame, its input buffer, its uniform slots, the ops it runs and their bind groups; all passes of a
    tile go into one submit. An unavailable frame is neither uploaded nor dispatched.
  - `segGpuAttnProblem()`: more than `SEG_GPU_MAX_HEAD_DIM` (128) channels per head, or a `tattn` over more than `SEG_GPU_MAX_FRAMES` (32) frames, is
    reason `unsupported`, and no GPU self-test runs. The canonical tile must fit `SEG_GPU_HARD_ARENA_BYTES` and one binding per buffer (`segGpuPlan()`).
  - A deep contract-2 network without residual adds can differ between GPU and CPU by more than the tests' 1e-4, because depth amplifies f32
    rounding. The GPU self-test holds the outputs to the file's `parity` (at most 1e-3 on a sigmoid output) and the feature map to 1e-4 + 1e-3·|value| whatever
    `parity` says; a model that misses either runs on the CPU.

## Segmentation in the SPT section

   - Per-cell tracking (`linkTracksPerCell()`) takes `segLabels` as a parameter (headless-safe).
       Interactive mask rendering and `cellIdForLoc()` both use the mask's original
       camera-pixel coordinates. `segIndexForLoc()` floors `x + LOC_PX_EDGE` (the
       pixel-edge frame, see render) into `[x,x+1)×[y,y+1)` for both CSV bounds and tracking;
       never stretch a mask to the CSV bounding box or
       reconstruction canvas. `parseCsvLocs()` converts nm positions using Pixel size;
       `rescaleLoadedCsv()` updates pixel-valued fields, drift and CSV bounds on a
       later Pixel size change without reloading. `updateCsvSegmentationField()`
        counts out-of-field CSV positions, records the observed CSV bounds, and sizes the reconstruction to include
        both the mask and every CSV point, without adding the CSV-only margin.
        It never edits mask labels to match sparse localization bounds: the raw preview, SR overlay, histogram
       and `linkTracksPerCell()` use the full mask and full cell areas. CSV rows
       remain loaded; `runSptTrack()` blocks when positions fall outside the
       image until the coordinate calibration is corrected. Existing per-cell
       Track results are invalidated and must be rerun; source image, mask and
       opacity are retained. A full-coverage mask warns that background, if
       present in the source image, will also receive cell labels.
       If a CSV's observed positions leave at least two image pixels along
       every edge, the alignment note reports the smallest empty rim; this
       describes missing detections and does not crop or shift the mask.
       `drawSegShow()` preserves these bounds across histogram/image toggles.
      Replacing or regenerating a mask also clears interactive Track state, and
      `runSptTrack()` discards a result if the mask changes while it runs.
      Both bundled Cas12a cases fit at 119 nm/px. Min./Max. cell area (mask pixels, inclusive, blank Max =
     no limit) and Exclude cells at the border (`segExcludeBorder`, `segBorderIds()`) are one rule, `segCellPasses()`, behind two things: the per-cell tracking gate in
     `linkTracksPerCell()` (headless `analyze()` too) and every cell overlay (committed Segmented image, SR
     overlay, live raw-panel mask), so what is shown is what Track tracks. The area histogram dims the cells outside
     them (`segAreaHistGate()`, redrawn by `changeSegArea()`); its axis ends at `segAreaHistTop()`, so a watershed's background does not stretch it; Track rejects Min. > Max. The counts read "N of M segmented cells kept"
     (`segCountText()`). A limits change (`changeSegArea()`) repaints and recounts from the label areas held
     (`segmentedImageData`; the live mask's `areas`, which `segmentWithModelCore()` returns), never re-segments;
     the cached cell sets and the SR overlay canvas are keyed on the limits (`segAreaGate()`), the cells' hues on
     all cells, so a cell keeps its colour. A new mask sets Max. to its largest cell before the first paint unless the user entered a value (`segAreaMaxIsAuto()`).
  - Interactive watershed is a 2D port of Fiji Interactive-H-Watershed (`hWatershedLabels()`;
    BSD-3-Clause notice in the HTML head banner). `Load source image` accepts one separate
     2D image for segmentation while localization keeps its movie or CSV; the button is
     enabled at any time; the Apply segmentation button segments it. That image takes priority over
     the cached Data projection until the dataset changes. The segmentation view blends
      cell colours over the source at `segOpacity`; the same slider sets mask
       opacity in the SMLM reconstruction. Holding `Show image` temporarily shows
      the same grayscale source canvas in both panels, with the localization
      signal still overlaid in the reconstruction. Releasing it restores the blend without resetting opacity or
     raw-panel zoom. Display scaling never changes the watershed input pixels.
    `clearSegmentationForNewData()` drops the source and mask on load/rotate/crop.
    Importing a labelled mask overrides watershed until a watershed control changes;
    headless `segmentationFile` is unchanged. Keep the source in memory so controls do
    not reread the stack. Browser coverage is in `tests/cpu/test-watershed-ui.mjs`,
    source-mask parity in `tests/cpu/test-watershed.mjs`.
  - **Segmentation method** (`segMethod`: `watershed` or `model:<key>`): `runAutoSegmentation()` branches at
    its top and sends every value that is not `'watershed'` (also `''` and an unknown key) to
    `segmentWithModel()`, never to a silent watershed run; the mask a model commits has the source tag
    `'model'` (`acceptSegmentation(…, 'model', …)`, beside `'watershed'` and `'imported'`; the ALEX listeners
    re-run for both generated tags). `syncSegMethodOptions()` rebuilds the list from `segModels`,
    `syncSegRows()` shows the rows (`SEG_ROWS_COMMON`/`SEG_ROWS_WATERSHED`/`SEG_ROWS_MODEL`), `selectSegMethod()`
    and `changeSegMethod()` are the terminal and handler entries, and `loadSegModel()` selects what it
    loads. `loadSettingsJson()` and `runAutorun()` apply a `segMethod` only when it is an enabled option
    (`segMethodAvailable()`), else they keep the current method and log the refusal. The two model rows
    (`segModelFgThreshold`, `segModelHMin`; 0 or blank = the model's own value) and an in-range Pixel size
    change re-run only the post-processing from `segModelMapCache`; a Pixel size change leaves an imported
    mask alone. A new source (`loadSegmentationSource()`) and `clearSegmentationForNewData()` drop the cache.
  - **What is segmented is automatic** (there is no Segmentation source control; `runAutoSegmentation()` and
    `segLiveWanted()` are the whole rule, `segLiveInfo()` reads the state, `segLiveStop()` ends live mode). Watershed: a
    loaded source image, else the Data projection. A model: a loaded source image, else, for one-frame data, the frame
    (the projection of one frame), each segmented once and committed (`segmentWithModel()`: Show segm., the histogram, Track),
    else, for a movie of several frames, the frame shown, live (`segLiveStart()`). Live is wanted while Apply is ticked + a
    model is the method + no `segSourceImage` + (an active live-streaming session, else `stack.n > 1`); a model on a multi-frame
    movie has no average-projection mask any more, so tracking from it needs a source image (or LIVE-3), and Track says so when
    only a live mask exists. A source image or a mask loaded while live is on ends it with one line (`segLiveEndsFor()`), also in
    a streaming session; live starting clears a committed Watershed/model mask (a loaded mask stays). Max. cell area
    follows every new mask's largest cell until the user enters a value (`segAreaMaxIsAuto()`). **Crop**: `applyCropToRaw()`/`uncropRaw()` keep Apply ticked and the method;
    `segCropCarry()` cuts a loaded source image or imported mask of the ORIGINAL movie's size with the same rectangle (the
    full plane rides along as `.full`, so a re-crop cuts from it and an uncrop restores it; any other size is dropped with a
    `!!!` line), `segRestoreAfterCrop()` puts that back synchronously (also the Watershed's settings, so they are not
    recomputed from the region), and `segAfterCrop()` runs the segmentation on the new stack once the panel is redrawn (live
    restarts on the cropped frames, one-frame data gives one committed mask, an imported mask stays and only live restarts);
    the network sees only the cropped size. `setRawPlot()` alone owns the raw crop button's enabled state (disabled while a
    plot or the histogram owns the panel, or without a stack; the PSF preview also disables it), so the button stays usable over the
    Segmented image and during the Show image hold, and a mask never switches the tool off (`drawSegmentedImage()` only drops a
    first corner picked on another image size): a crop can be made and undone with the mouse with a mask shown. A committed
    mask replacing another for an image of the same size keeps the raw panel's zoom and pan (`drawSegmentedImage()`'s
    `keepView`: a threshold, Invert, Watershed or method change; the reconstruction panel's view was never touched); the
    view is fitted only for a new size (new data, crop, uncrop) or when nothing was shown. **Texts**: there is no status text in the
    panel; the status lines are LOG lines. `segSourceText()` says what is segmented right now by the rule (the loaded image, the
    Data projection with its frame count, the frame shown live, a named source image; "Not segmented yet — Apply segmentation
    would segment …" before Apply; the crop's region appended), with no static text (`_segInfoReady` keeps the startup call, which runs
    above the liveStreaming module, from reading `liveStreamState` early). `syncSegSourceInfo()` (from `syncSegRows()`,
    `syncSegModelInfo()` and `presentStack()`) and `syncSegModelInfo()` log them through `segLogStatus()`, once per change of
    text: `Segmenting: …` (not "nothing loaded yet", not the Apply-off wording, not the live wording, which live mode's own start
    line says), `Model: …` (`segModelLine()`; a fresh load has its own "loaded" line, so none follows it, and choosing a model
    again after another method says it again), `Last run: …` (`segLastRunText()`, also when Min./Max. cell area changes the
    count) and, in live mode, `Live: …` (`segLiveStatus()`) at most once per `SEG_STATUS_LIVE_LOG_MS` (10 s) and only between
    runs, never per mask. `segModelInfoText()` (the model line and line 2, with "computing…") and `segSourceText()` stay readable
    for the terminal, the tests and the simulated live experiment. A model's lines call its post-processing "cell splitting"
    (the post-processing that cuts touching cells apart: the distance-watershed on the model's two maps, flow-tracking on its four), never "watershed", which is the Watershed
    method's word; the Segmentation method row's tooltip says so. The removed
    `segSourceMode` key is ignored with one info line in a settings file, an autorun URL and an `analyze()` config
    (`SEG_SOURCE_LEGACY_LINE`); `selectSegSource()` remains as a shim that only says the source is automatic. The right
    panel's overlay (`srSegOverlayBtn`, `drawView()`) blends a committed mask over the reconstruction or, tagged
    `srFull._projection` (`segOverlayOverProjection()`), over the Data projection (before Localize, or Show data projection;
    the cells under the gate only); a live mask is raw-panel only. The live mask is a **display layer**
    on the raw panel, never through `acceptSegmentation()`, drawn only over the frame `showFrame()` drew (it sets
    `rawShownFrame`; any other `drawRaw()` and the paths taking the panel (plots, Segmented image, source hold, PSF
    preview) clear it; a zoom, pan or Contrast redraw keeps it; `segLiveStart()` never takes the panel). Cache (segmodel;
    pure but for the budget): key = model key | `pxnm` | normalisation | `segLive.rev` | frame (thresholds, Use GPU not
    in it); entries: lossless `fg`/`dist`, OOD result, info, no labels; LRU by bytes within `segLiveCacheBudgetBytes()` =
    min(512 MiB, 64 constrained; ¼ of what `effectiveMemBudgetBytes()` leaves after the stack and models), added to
    `residentBytes` and the Mem readout; new data (`clearSegmentationForNewData()`) unticks Apply (and drops the source
    image), ticking Apply starts live mode again; its `segLiveReset()` ends live mode, bumps `rev`, empties the cache;
    `segEvictModels()` drops a model's entries. `segLiveRequest()` (end of `showFrame()`): a hit shows at once, a miss
    shows the nearest stale mask and computes after `SEG_LIVE_DEBOUNCE_MS`; one network run at a time, prefetch
    ±`SEG_LIVE_PREFETCH` from `requestIdleCallback` with `postProcess:false`; a request's runs carry its `seq`, plus
    `segJob`/`stack`/`_sessionEpoch` per run; a run stopped by another action is retried once. `segLiveLog()`: `!!!`
    lines once per live key. Post-processing (0.2–2.6 s from 1 MP) runs on the post-processing worker (**workers**),
    through the core's `postRunner` (`segLivePost()`, tag `live`): the mask on screen stays until the new one arrives, a
    newer request supersedes a waiting one, and `segModelInfoText()` says "computing…" while a job runs (`segLive.posting`,
    counted in `segLiveInfo().pending`/`busy`). The GPU path names its adapter in the `Last run:`/`Live:` log line ("GPU (vendor
    architecture)", `gpuAdapterLabel()`, `info.adapter`). `analyze()` has no live mode.

## Live streaming

  `liveStream.pushSourceImage(file?)` (bridge command `{"cmd":"source","nBytes":N}`) hands a brightfield
  source image to `loadSegmentationSource()`: the newest source wins, segmentation runs once per source and
  never per chunk, the size is checked against the streamed frame size (known after the first chunk), and the
  call returns `{name, w, h, cells, accepted}` (`accepted` false = the source was refused, the log says why).
  **Live segmentation of a session**: with Apply ticked, a model and no source image, the NEWEST streamed frame is segmented as
  the chunks arrive (**spt**'s live machinery; `segLiveWanted()` is true for an active session). `segLiveSrc()` is the one
  frame source: the session's ring of raw frames (frame numbers are the acquisition's; a frame that has left the ring ends a run
  quietly) or the loaded movie. `liveStreamShowRawFrame()` draws the frame with `drawRaw(…, frameIdx)` (so the mask sits on it)
  and requests its mask; in a stream there is no debounce and no prefetch, a newer request supersedes an older one by `seq` (the
  newest wins; the nearest older cached mask shows as stale meanwhile). A session's start and Clear call `segLiveReset()`
  (revision bump, empty cache: frame numbers restart); Stop does not: the stopped session's retained frames and their masks stay the live frame source (`liveStreamKept()`) until Clear, a new session or any new data (`liveStreamEndHold()`: `initScrub()`, a CSV load, a headless result). A pushed source image still ends live mode with its one line and is
  segmented once, never per chunk: that per-time-point route stays. Test: `tests/livestream/test-live-stream-segmentation.mjs`.

## Simulated live experiment

- **Simulated live experiment** (`tests/livestream/sim-experiment.mjs`; dashboard scripts `live:sim-experiment` and
  `live:sim-experiment:watch`, with a seed box and a model dropdown that reach the script as `WEBSMLM_SIM_SEED`/`WEBSMLM_SIM_MODEL`):
  a seeded movie of growing and dividing rods is streamed into the page by a mock Micro-Manager
  (`tests/lib/sim-mock-mm.mjs` on `mini-ws-server.mjs`: the real WebSocket protocol, playback frames/s apart from the movie's biology
  clock, no backpressure) and segmented on two routes, `live` (the app segments the newest streamed frame) and `source` (each frame
  also pushed with `pushSourceImage`; the real protocol cannot carry a source image, so only this harness can). The movie is the
  kit's `python tools/segmodel/segmodel.py timelapse --seed S` (`segmodel/synth/timelapse.py`: our own growth model, no SyMBac code;
  the SAME `render_optics()`/`render_camera()` as the training scenes, a new camera noise stream per frame over one fixed pattern,
  `seeds.STAGES['growth']`; labels, persistent track ids and lineage per frame; same seed and settings = byte-identical files and
  `movie_sha256`; cached by hash under `temp/segmodel/data/timelapse/`). `watch` = visible webSMLM window plus a control window
  (pause, speed, skip, noise, brightness, blur, wrong pixel size), nothing scored; `auto` = a fixed plan of rows on fresh pages,
  every frame scored against the ground truth with the kit's metric definitions (`tests/lib/sim-score.mjs`, kept equal to
  `segmodel.eval.metrics` by a test) plus latency, skipped frames, queue depth, GPU adapter and heap, written as JSON and an HTML
  report in `tests/results/`; accuracy (deterministic) and timing (not) are reported apart, and the informational bands in
  `sim-experiment-bands.json` were fixed before the first run and are never tuned. A source-route mask counts as a frame's own only
  when `segModelMapCache.sourceRef` is that source's pixels (overlapping pushes can otherwise return an older mask); the live route
  waits for the last chunk's ack before it looks for the last mask. `--real deepbacs|mothermachine` and `--movie <folder>` stream real
  frames (the 15 held-out DeepBacs test frames with their masks, written under `temp/sim-real/` as px158 (default: the presentation
  the model file's recorded DeepBacs number is for; the app reproduces it) or px79 (as given, a 2x enlargement the model over-segments);
  a private mother-machine set read in place, timing and counts only; a missing set is a SKIP with the remedy). Seeds
  20261110 and 20261111 made the training/validation and
  test scenes: they are hinted (help text, one warning line, dashboard), never refused. Tests:
  `tests/livestream/test-sim-experiment.mjs`, `tests/harness/test-dashboard-inputs.mjs`, `tools/segmodel/tests/test_timelapse.py`.

## Set up (simulated microscope prerequisites)

- **Set up** (`tests/lib/mm-setup.mjs`, `mm-setup-cli.mjs`, `tools/setup-manifest.json`, `tools/plugin-release.mjs`; Diagnostics button
  and `npm --prefix tools run setup:mm`) makes the simulated microscope's prerequisites after the user accepts a plan: a user-level
  Python 3.12 (python.org installer, pinned, Authenticode must be valid and name the PSF; into `%LOCALAPPDATA%\webSMLM\python312`,
  PATH untouched), the kit environment (`setup --torch cpu`), the inSiliScope module, the sample movie and the plugin jar. **A
  sample movie is never bundled or downloaded: it is made on the user's machine** (the kit's `timelapse`). `planSetup()` lists what
  is missing in words with a `digest`; `applySetup()` asks (`confirm`) BEFORE any write, refuses a stale digest, and records what it
  did in `%LOCALAPPDATA%\webSMLM\setup\installed.json`; the dashboard's Accept posts the digest it showed (`/api/setup-apply`
  re-checks it, the queued CLI checks it again, and `applySetup()` makes the plan once more after the answer and refuses a changed
  one). The address, size and sha256 of what Set up itself downloads (the Python installer, the plugin asset) are pinned in the
  manifest in the repo; who may serve it, who must have signed the installer and which repository the plugin comes from are
  `TRUST` in the code, never the manifest (`secureDownload()`: https, listed hosts at every redirect, size cap, stall watchdog,
  `.part` file, removed on a mismatch; the installer is re-hashed right before it runs; `undoSetup()` runs only the recorded
  installer from the downloads folder whose hash matches). The kit's own downloads (PyPI, the inSiliScope module) are the kit's.
  The dashboard refuses any request whose Host is not its own address and any POST with a foreign Origin (DNS rebinding, CSRF).
  The plugin jar is `checkJar()`ed (a sanity check: Set up does not unpack it) and then handed to `ensureJar()` of
  `sim-microscope-run.mjs`, so there is ONE record and ONE undo
  (`uninstallChain()`, which `undoSetup()` calls; Python is uninstalled with its own installer; the large kit directories are named,
  never deleted). The simulation scripts call `offerSetup()` (a terminal question, or only a pointer to the button without a
  terminal; the entry file `sim-microscope-run.mjs` passes its own functions in because a lazy import of itself from inside its
  top-level await would deadlock). Windows only for the installs. `plugin:release -- --tag vX.Y.Z` publishes the jar to an existing
  release and fills the manifest's `plugin` block, only after a verified round trip. Tests: `tests/harness/test-mm-setup.mjs`.

## Tests

- Set up (Diagnostics button, `setup:mm`, `plugin:release`): `tests/harness/test-mm-setup.mjs` (no network, nothing installed: doubles for fetch,
  processes, Micro-Manager and `gh`; every security promise has a test that fails when the code is broken; the real dashboard page in Chromium).
- Segmentation models: `tests/io/test-segmodel-format.mjs` (sniff, every refusal R0–R14 and R13c, `macPerPx`),
  `tests/cpu/test-segmodel-cpu.mjs` (interpreter, halo, tiling, the core, the worker pool),
  `tests/cpu/test-segmodel-conv-exact.mjs` (the CPU conv and upsample against their oracles bit for bit at the
  model's shapes and tile sizes, and the conv scratch inside the arena; `--model <abs>` reads the shapes from a
  file's header; about 110 s),
  `tests/cpu/test-segmodel-regression.mjs` (the regression oracle for contract-1 models: the bundled 2.0.0 and the tiny fixtures
  on three generated images, SHA-256 of both maps and the labels pinned in `tests/fixtures/segmodel/regression-oracle.json`,
  CPU workers = main thread bit for bit, GPU within 1e-4 and gate 2c, SKIP without WebGPU; `--record` rewrites the oracle,
  only for a deliberate change of what such a model outputs),
  `tests/cpu/test-segmodel-c2.mjs` (contract 2 on the CPU, gates G2a and G2c–G2e: header, op, scope and tensor refusals next to controls that load,
  every `c2-*` fixture against PyTorch, the five ops against naive loops at odd sizes, unknown ops, the canonical tile in the CPU path, the workers
  and the GPU plan, `tile_seam`, budgets and worker copies, the deferred self-test, clips, unavailable frames and frames of a wrong length, the line about a several-frame model, workers = main thread bit for bit;
  GPU rows SKIP without WebGPU; `WEBSMLM_C2_BIG=1` adds a model of 33.88 M parameters, which needs some GB of memory),
  `tests/gpu/test-segmodel-c2-gpu.mjs` (contract 2 on the GPU, gate G2b: GPU = CPU within the tolerance for every op, fixture and clip, weights
  in several buffers = in one bit for bit, large flat windows, what the GPU leaves to the CPU and the line it logs; SKIP without WebGPU,
  `WEBSMLM_TEST_WEBGPU=swiftshader` runs it on the software adapter),
  `tests/cpu/test-segmodel-flow-tracking.mjs` (`segPostFlowTracking()`: analytic discs and hand-built walker scenes that pin each sink rule, the distance guard
  incl. the three-cell merge bookkeeping, the NaN guard, the edge rule, the area filter, determinism, the 2048² time, a real Worker),
  `tests/cpu/test-segmodel-flow-model.mjs` (the four-head fixture `tiny-flow-d2`: load, the R10/R10o/R10p and range refusals with their exact
  texts, gate 2 incl. the flow maps, the map cache, the post worker = the main thread bit for bit, Load model → Apply segmentation →
  threshold edits, live entries),
  `tests/cpu/test-segmodel-flow-e2e.mjs` (gate G1c: the kit trains a 200-step four-head model, the kit's parity check and the page's Load
  model run on it, three image sizes × three repeated runs through the workers = the main thread bit for bit, a parameter sweep and NaN
  flows leave valid repeatable labels, then the regression oracle; it checks plumbing, not mask quality; the model goes to
  `WEBSMLM_FLOW_E2E_DIR` (default `<tmp>/webSMLM-flow-e2e`), is never committed, and only `--everything` runs it in the suite; without the
  training environment it prints SKIP and the command),
  `tests/cpu/test-segmodel-ui.mjs`, `tests/cpu/test-segmodel-headless.mjs` (`analyze()` and the CLI),
  `tests/cpu/test-segmodel-live.mjs` (the live source: cache units, live labels = one-shot labels bit for bit on CPU and
  GPU, scheduling, marker rule, retry, refusals, new-data clears, no detect/fit pool; GPU rows SKIP without WebGPU),
  `tests/cpu/test-cell-column.mjs` (`cell_id` of every localization: table, filters, exports, events, tracks, headless),
  `tests/cpu/test-seg-area-gate.mjs` (Min./Max. cell area: display = tracking, repaint, counts, caches),
  `tests/cpu/test-seg-post-worker.mjs` (the post-processing worker: labels bit for bit, latest wins, no-worker fallback,
  the longest main-thread task on a 2048² mask, "computing…", the GPU name),
  `tests/cpu/test-seg-model-invert.mjs` (Invert intensity: off = before bit for bit, the XOR, keys, command, settings),
  `tests/cpu/test-seg-bad-edge.mjs` (a bad outermost camera row or column is blank in the source and in no cell),
  `tests/cpu/test-seg-border-cells.mjs` (cells cut by the image border: shown, counted, numbered and tracked nowhere),
  `tests/cpu/test-seg-source-rule.mjs` (the automatic source rule case by case, one-frame data end to end through the right
  panel's overlay, the removed key), `tests/cpu/test-seg-crop.mjs` (crop and uncrop with a model, a source image, an imported
  mask, the Watershed, live, and headless), `tests/cpu/test-seg-keep-view.mjs` (zoom and pan kept across parameter changes), `tests/cpu/test-seg-texts.mjs` (the status lines in the log, once per
  change, and the "cell splitting" texts), `tests/cpu/test-seg-crop-ui.mjs` (the real mouse: crop button and corner clicks over a
  mask, a source image and live mode, the confirm dialog, the button's state), `tests/cpu/test-seg-panel-fit.mjs` (tall, wide, square
  frames at two viewports: panels inside the viewport, equal, whole image at fit, pixel mapping read back from the canvas, crop clicks),
  `tests/io/test-live-mothermachine.mjs` (a private mother-machine set through the file input and live mode;
  SKIP with a named reason when it or R_v1 is absent; `WEBSMLM_MOTHER_MACHINE_DIR`, `--model <abs>`/`WEBSMLM_SEGMODEL_FILE`),
  `tests/cpu/test-segmodel-parity.mjs` (gate 2 against the kit's reference results, CPU and GPU rows;
  `--adapter default|high|both`; also the kit's `check` mode with `--model`/`--cases`/`--json`),
  `tests/gpu/test-segmodel-gpu.mjs` (prints SKIP without WebGPU), `tests/livestream/test-segmodel-livestream.mjs`,
  `tests/livestream/test-live-stream-segmentation.mjs` (a streaming session's live mode on the tiny fixture, CPU: the newest frame,
  bit-identical to the core, newest wins, scrub back, Apply off/on, a pushed source image, Stop/Clear/new session, a frame out of the ring),
  the latency bench `tests/gpu/bench-segmodel.mjs` (needs `python tools/segmodel/segmodel.py fixtures --bench`
  first; `--full` adds 2048×2048 runs, much shorter since the register-tiled CPU conv (the cpu-4 row alone at
  2048×2048 measured 32 s); `--only <mode>[,<mode>]` (or `--only=`) runs single rows of gpu, cpu-4, cpu-1, main,
  and without gpu opens no WebGPU device; any other argument exits 2) and the kit's own tests
  (`python tools/segmodel/segmodel.py test`, in the training venv, about five minutes: the files of
  `tools/segmodel/tests/` are `test_baselines`, `test_bridge`, `test_c2fixtures` (the contract-2 fixtures: the same bytes twice,
  within budget, equal to both executors), `test_candidate_guard`, `test_check`, `test_cli`, `test_config`,
  `test_deepbacs_decision`, `test_deepbacs_prepare`, `test_deepbacs_split`, `test_dist_targets`, `test_download`, `test_downstream`, `test_env`, `test_eval`, `test_export`,
  `test_flow_roundtrip` (gate G1b: the oracle round trip on the dense stress set), `test_flows` (the flow targets: Cellpose parity away from
  contacts, own-heat rule, batched = reference, CUDA), `test_gate4_export`, `test_gate4_protocol`, `test_gate4_score`, `test_metrics`, `test_mixed_reference`, `test_model`, `test_norm`,
  `test_ops` (the contract-2 reference ops and the clip executors against naive loops), `test_overlays`, `test_paths`, `test_prepare`,
  `test_prepare_training`, `test_real_training`, `test_registry`, `test_report`, `test_results`, `test_seeds`,
  `test_smoke`, `test_synth`, `test_targets`, `test_throughput`, `test_timelapse`, `test_train`, `test_training_selection`, `test_tune` and
  `test_tune_parallel`). That run includes `test_smoke`, the end-to-end `all --config config/smoke.toml --from
  download --offline --no-baseline`; `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` skips it (set it for a review run). The kit's
  bridge also runs inSiliScope's viewer module (`node/isc-bridge.mjs`; `download` fetches the module into
  `temp/segmodel/vendor/`, it is never committed, and `bridge.contract_check` pins its ABI and one scene's hash).
  `tests/fixtures/segmodel/` holds trained fixtures, generated with
  `python tools/segmodel/segmodel.py fixtures --trained --out tests/fixtures/segmodel` (two runs give the same
  bytes; it needs Node and that module; no browser test pins a file hash, the UI test pins the citation line), and the random-weight
  contract-2 fixtures `c2-*` (see "Contract 2").
  Log texts in these tests are read unwrapped from `logHistory`, never from the
  80-column `#logText` (`readLogLines()` in `tests/lib/segmodel-fixture.mjs`); `launchPage({highPerfGpu:true})`
  or `WEBSMLM_HIGH_PERF_GPU=1` picks the discrete GPU on a machine with two.
