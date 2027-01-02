# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

It describes the **current** state of the codebase and standing conventions, not how it got there.
Shipped-feature history (bug reports, rejected approaches, before/after numbers) lives in
[`CHANGELOG.md`](CHANGELOG.md) and the commit history; forward-looking ideas live in
[`docs/REFACTOR_PLAN.md`](docs/REFACTOR_PLAN.md). When you change something, update the relevant
paragraph here to the new current behaviour; don't append a "reported… fixed…" story.

## What this is

webSMLM is a **single-file** browser tool for single-molecule localization microscopy (SMLM): the
whole application — HTML, CSS, JavaScript and the two bundled decoders (pako, UTIF) — lives in
`webSMLM.html`. It loads a raw movie, detects/localizes emitters and renders a
super-resolution image **entirely client-side**. No network access is needed for analysis.
The optional model download, live connection and assistant service each require an explicit
user action. Any new outbound request needs a click and warning about what is sent and where.
`index.html` only redirects to `webSMLM.html` for the bare Pages URL.

`webSMLM.html` has **no build system, no package.json, no dependency install**. Running the app =
opening the file in a browser. Don't introduce a bundler, framework or npm dependency into the app;
new third-party code is inlined with its licence honoured in the head banner. `tools/` (Node +
Playwright CLI and test tooling, with its own `package.json`, and the Python training kit
`tools/segmodel/`) is the one exception and stays outside the app.

## CellField (microtubule cell field) = generated insiliscope block

The `'microtubules'` structure's world model (cells, nuclei, cytoplasm, packing, microtubules, dye
lattice) is **not** webSMLM code: it is the [insiliscope](https://github.com/kjamartens/insiliscope)
C++ core compiled to WASM, embedded in `webSMLM.html` (MODULE: simulation) as a generated block between
`// ==== BEGIN insiliscope CellField block ====` / `// ==== END ... ====` (module text + a thin wrapper
defining `const CellField`). **Never hand-edit the block.** To change the model, change insiliscope; its
CI ("webSMLM block" workflow) builds and publishes `cellfield_block.js`; bring it in with
`node tools/sync_cellfield.mjs <cellfield_block.js>` in a commit of its own (build-letter bump as usual).
`node tools/sync_cellfield.mjs --check [<block.js>]` verifies the embedded block's checksum (and that it
equals the given file). Full step-by-step (getting the CI artifact, ABI/call-site check, smoke test, commit
conventions) is in [`docs/CELLFIELD_SYNC.md`](docs/CELLFIELD_SYNC.md). The former `cell_field_sim/` prototype, its viewer and `DEMOCAM_PORT.md` live in
insiliscope now (`web/`, `web/prototype/`, `spec/`); there is no copy to keep in sync here.

## Editing model

All work happens inside `webSMLM.html`, organized by `MODULE:` banners. The top-of-file **MODULE
INDEX** lists each banner's line number; refresh it (from `grep -n "MODULE:"`) with every build-letter
bump. The code carries "why" comments at non-obvious decisions; the module notes below are a map and a
home for cross-cutting facts, not a substitute for reading the code.

**Comment style**: a comment says what the code does now and, briefly, why — units, conventions,
pitfalls; a rejected alternative only when it guards against an easy regression (one line). No
"reported/requested" stories, quoted user messages, "used to / tried first / reverted" histories or
before/after measurements (those go in the commit message and `CHANGELOG.md`); a verification note is
one line naming its test. Explain a piece of reasoning once, where the code it governs lives, and
point to it from elsewhere. Fix a comment the code has outgrown rather than appending to it.

**Standing rule — every actionable control calls one plain top-level function** (`run()`,
`correctDrift()`, `plotSmfretTraces()`, …), never real logic inlined in an anonymous listener. The log
terminal `eval()`s in the file's top-level scope, so every such function is callable from it; that is
what makes GUI and command-line use interchangeable.

### Modules

- **params** — `PARAMS` is the single source of truth for every analysis/render/export setting
  (`id → {label, min, max, step, default, int}`), read via `paramValue(id)`. It drives the controls
  (`syncParamControls()` writes min/max/step/value at startup), Save/Load settings and the headless
  `analyze(config)`; a new entry is available everywhere with no extra wiring. `id:null` entries have
  no control and resolve via `paramOverrides`. Types: `number` (default), `bool`, `enum`, and `text`
  (a raw string, e.g. `simulation_psfZernikeCustom`); every type-switch (`paramValue()`,
  `syncParamControls()`, `loadSettingsJson()`, `runAutorun()`) handles all four. Excluded: display/layout (CSS) and per-dataset working
  state (`calFirst`/`calLast`/`zmin`/`zmax`).
  - `addNumberSteppers()` wraps every `input.num` in `.numstep` with always-visible −/+ buttons
    (native spinners hidden), reading each field's own min/max/step and dispatching real events. `data-step` = a coarser
    step for the buttons and arrow keys (multiples of it); the Watershed's follow the source's intensity range
    (`setSegmentationDefaults()`).
  - `pxnm` and `frametime` are pinned at the top of the sidebar (per-dataset acquisition properties);
    `gain`/`camoffset`/**Get estimate** sit at the top of **Localisation**; **Get estimate** and PCFO's
    **Estimate** are one function (`estimateGainOffset()`: fresh estimate, fills both fields, plots).
  - No control label ends in "?". A disabled `select.sel` needs its explicit
    `{opacity:.45;cursor:not-allowed}` rule (its `color:var(--fg)` defeats native dimming).
  - Memory defaults: `memBudgetGB` (Total memory budget) is an opt-in ceiling (default Infinity),
    `memgb` (Budget raw movies) decides cache-vs-stream at load, `chunkmb` (Stream heap) sizes
    streamed chunks. On a memory-constrained device (`isMemoryConstrainedDevice()`: the *smaller*
    viewport side ≤ 860 px, so phones qualify in landscape) `MOBILE_MEM_DEFAULTS` substitutes 0.5 GB /
    0 / 250 MB (local override, never mutating `PARAMS`). `isMobileViewport()` (width only) is for
    layout.
  - `useGpu` defaults to **true** (each GPU stage falls back to CPU when unsupported or slower).

- **in/out** — TIFF/ND2/FITS loading. `loadTiffFile()` dispatch: FITS (magic "SIMPLE") → ND2 (magic
  `0x0ABECEDA`) → TIFF (require `t256`/`t257`: UTIF returns one empty IFD for non-TIFF bytes) →
  whole-file (`file.arrayBuffer()`) or streamed (`loadMultiIfdStreaming()`), split at
  `effSliceMin = min(~1.5 GB, readBudget())` (so `memgb=0` streams everything).
  - Uncompressed frames are decoded by one function on every path, `makeFrameDecoder()`; other pages by
    `decodeTiffPage()` + `ifdToFloat()`. Both, and FITS, fill NaN/infinite pixels with the frame's median (`fillMissingPixels()`):
    one NaN makes the detection threshold NaN. **Never call `UTIF.decodeImage()` directly**: it returns zeros or wrong values for what it
    can't decode, which `checkTiffFormat()` refuses. `tiffFramePages()` leaves out previews and refuses pages of another size.
    The bundled UTIF carries two local corrections (LZW stays at 12 bits, deflate code 32946): keep them when updating it.
    Test: `tests/io/test-odd-movie-files.mjs` (writes its own files).
  - **BigTIFF** (magic 43, UTIF can't read it) always takes `loadMultiIfdStreaming()`, which reads
    both formats (8-byte offsets/counts, 20-byte entries). Every page's layout is compared with the first's; a frame is a
    number (one block) or `{so,sb}` (strips apart or out of order). Test: `tests/io/test-bigtiff.mjs`.
  - **Rotate movie** (`rotateMovie`, 0/90/180/270° clockwise, in "Memory, rotation, GPU & streaming"):
    `makeRotatedStack()` wraps the loaded stack like the crop wrapper (getFrames() only, no cache,
    90/270 swap w/h). `rotateNewStack()` applies the setting to every new load/simulation
    (`unrotatedStack`/`rotatedStack`); `applyMovieRotation()` re-wraps the current movie, drops a crop
    and clears all results (`clearAnalysisOutputs()`, then `presentStack()`, both shared with
    `loadMovieFiles()`). `analyze()` rotates before its crop. Live-streamed chunks aren't rotated.
    Test: `tests/io/test-rotate-movie.mjs`.
  - Multi-file selection (`loadMovieFilesAuto()`; all TIFF, all ND2 or all FITS, a mix is refused): TIFFs with 1 frame
    each → `loadTiffSequence()` (natural-sorted; much larger files are looked into first); otherwise → `makeConcatStack()` (one recording split over files). Files
    are filtered by magic bytes (`movieFileKind()`), not extension; test `tests/io/test-multi-file-formats.mjs`. The same path serves the file input, calibration and
    headless `files`/`calibrationFiles`.
  - **Segmentation model files** are safetensors: `stSniff()` (u64 header length + a JSON header starting
    with `{`; disjoint from the TIFF/BigTIFF/ND2/FITS/JSON/CSV magics), `parseSafetensors()` and
    `isSegModelFile()` (`'segmodel'` | `'safetensors'` | null from the header bytes only, capped at 16 MiB)
    sit after `isBigTiffFile()`. The sniff never runs inside `loadTiffFile()`; `loadFiles()` runs it
    first (see **pipeline**), so a model is never decoded as a movie. Their parsing is **segmodel**'s.
  - Hints (logged, never applied): `tiffScaleHint()` (ImageJ pixel size only when `unit=` is
    micrometers, resolved value must be 1–100000 nm; `finterval=`), `mmMetadataHint()`
    (Micro-Manager tag 51123 JSON, `ifd.t51123.join('')`; frame interval from a 25-frame sample).
  - **ND2** (experimental, reverse-engineered, nothing ported from GPL readers): 16-byte chunk
    headers, `!`-terminated names, 4096-byte padding; `parseNd2LvField()` never uses a container's
    `byteLen` as a bound. **FITS** (experimental, camera-movie subset): row 1 is at the bottom, so
    output row `y` reads source row `h−1−y`.
  - Stacks may carry `residentBytes` (the decoded cache, for the memory guards and Mem readout;
    a getter on the streaming fallback). Simulated stacks set it (all frames cached); `makeConcatStack()` sums its parts'. `loadTiffSequence()`/
    `loadNd2File()`/`loadFitsFile()` decode per call and cache nothing, so they leave it unset (0). `framesTransferable` is set only on decode-per-call stacks:
    only those frames may be *transferred* to workers (a cached stack returns the same array every
    call; transferring it would detach the cache). Guarded by `tests/gpu/test-frame-cache-integrity.mjs`.
  - **Localization files** (Load data, headless `file`): `parseLocTableFile()` dispatches `.csv`
    (`parseCsvFile()`, in pieces: Chrome returns an empty string above ~0.5 GB; `parseCsvLocs()` for a string, same `csvLocReader()`), `.hdf5`/`.h5` (Picasso) and `.smlm` (`parseSmlmLocs()`: ZIP + `manifest.json` + binary tables, rows stored
    one after another, little-endian; streamed through `DecompressionStream`, pako fallback; frames
    1-based). Both go through `makeLocColumnMapper()` (`LOC_COLUMNS`: header aliases incl. ShareLoc's
    `sigma_nm_` renaming, unit conversion as `v*mul/div` so a CSV value gives exactly `v/px`). `LOC_COLUMNS` is the one
    list of localization columns, for reading, the CSV, the `.smlm`, the Picasso names and the table: a new loc field
    or format alias is one entry there (plus its place in `TABLE_COLUMN_ORDER`/`SMLM_COLUMN_ORDER`). Picasso `.hdf5` (`parsePicassoLocs()`): `readHdf5Table()`
    is a minimal HDF5 reader (superblock v0/v1, symbol-table groups, v1 object headers, contiguous
    compound table, `/metadata` JSON string, root attribute); structure is read through 64 KiB pages fetched on demand
    (the parse throws `{hdf5Page}`, the page is read and the parse retried), the table in 32 MB slices.
    **Units**: with the root attribute `picasso_format` (Picasso ≥ 1.0; major > 1 is refused) every length is in nm
    and divided by the file's `Pixelsize`, without it x/y/sx/sy/lpx/lpy are camera px; webSMLM writes the latter,
    which both open. Positions stay in camera px (`lastResult.coordsInPx`: `rescaleLoadedCsv()` only records the new
    Pixel size); `Pixelsize` from `/metadata` or a `.yaml` picked with the file (`parsePicassoYaml()`)
    sets Pixel size.
  - **Segmentation in the `.hdf5`** (only with a committed mask; a file without one stays byte-identical): `/segmentation` (int32), `/segmentation_source`
    (float32, NaN kept) and the metadata key `webSMLM` (`HDF5_SEG_LAYOUT`; keys in `docs/DOCUMENTATION.md` §6). Written from `segForFile()`, read by
    `hdf5Segmentation()` → `segRestoreFromFile()`. A mask or source image from a file carries `ofData` and goes with its localizations
    (`segLoadCarry()` leaves it out). `readHdf5Table(file, table, arrayNames)` is copied unchanged into other tools: keep it self-contained. `f32SamePixel()` keeps a
    float32 position in its mask pixel. `segmentedImageLabels` records `method` and `sourceImg` when the mask is made. Test and sample file for other tools:
    `tests/io/test-hdf5-segmentation.mjs`, `tests/fixtures/hdf5/tracks-mask-source.hdf5`.
  - **`channel_id`** (multicolour): only loaded files set it so far (columns `channel_id`/`channel`, or the table's
    index in a multi-table `.smlm`), numbers as in the file, −1 = none. Localizations of different channels are never
    merged (`clusterEventSteps()`, hence FRC linking) nor linked (`linkTracks()`); pairing carries it through. Test:
    `tests/cpu/test-channel-column.mjs`. Reader tests: `tests/io/test-picasso-hdf5.mjs`,
    `tests/io/test-loc-formats.mjs`, `tests/io/test-odd-loc-files.mjs`.
  - A result from a localization file carries `fromCsv` and `pixelEdge` (false for Picasso: its nm count from the first pixel's
    centre), which `rescaleLoadedCsv()` reads; a terminal `analyze()` passes them on as `result.locSource`. `dropMovie()` is
    what every load without frames uses to let go of the movie, its crop and rotation wrappers and the raw image.
  - `makeCroppedStack()` (raw-panel crop) replaces `stack` with a sliced wrapper (original kept in
    `originalStack`), so nothing downstream needs offsets; crop bounds ride on the stack for logged
    commands (`cropCmdFields()`). A crop or uncrop does not start the segmentation over: the segmentation stays on and
    the segmentation runs again on the new stack (**spt**: `segCropCarry()`, `segRestoreAfterCrop()`, `segAfterCrop()`);
    headless, `analyze({crop*})` cuts a `segmentationSource`/`segmentationFile` of the uncropped size with the crop.
  - **Play** (`rawPlayBtn`, left of the raw crop tool; `toggleMoviePlayback()`/`playMovie()`/`stopMovie()`):
    a rAF loop shows the frame due at **Frame time (s)** (frames skipped when `showFrame()` is slower), stops at
    the last frame or on scrubbing. It is usable whenever `rawCropBtn` is (same `BUTTON_RULES` entry). Every panel
    claim (`setRawPlot(true)`, PSF preview, segmentation view) bumps `_rawPanelClaim` and stops playback;
    `showFrame()` drops a frame whose read finished after a claim, so it never draws over the plot.
  - **FTM** (temporal median; controls in Localisation): scrub preview per frame
    (`ftmFrame()`/`ftmFrameParallel()`); Localize via `makeFtmStack()` (serial) or `runCore()`'s
    barrier-phased worker loop (FTM phase over the whole pool, then detect/fit, never both on the pool
    at once). Context windows clamp against the whole stack's ends. Output is floored at `camoffset`
    and stays in raw ADU space (`ftmValue()`); a NaN pixel sorts as +Infinity and gives `camoffset`. `ftmSeriesGlobal()`
    updates one sorted window in place per step. Test: `tests/cpu/test-ftm-median.mjs` (= brute force, workers = main thread).

- **simulation** ("(Advanced) Simulation 2D-3D SMLM") — "Simulate movie" and "Calib. 3D stack": synthetic movies with a known answer.
  Big enough for its own section: see **Simulation** below.

- **validation** — "Compare to GT" (`computeTruthScore()` → `scoreTruthCore()`, DOM-free, also
  `analyze({scoreVsTruth})`); config via `truthScoreConfig(cfg, det, run)` (frame size, the Run's
  detection border and frame range — `firstIdx`/`lastIdx`/`stopped` — so a restricted or stopped
  Run isn't scored as missing what it never looked at). Settings in `validationBox`
  ("Ground-truth comparison").
  - Matching is per frame, **lateral only** by default (`matchFrame()`/`gridNN()`), one-to-one
    within `validation_matchRadius`: matching on z would pair towards the flattering z and bias the
    axial error being measured, and it lets 2D and 3D share one path. Truth per frame is derived
    from `groundTruthEvents` with the simulator's own overlap rule (`groundTruthByFrame()`, carries
    `moleculeId`). Positions are compared before drift correction (`L.x0/L.y0`) against the drifted
    truth.
  - Three classes: *counted* (≥ `validation_minPhotons` that frame, outside `validation_border`),
    *don't care* (the rest, and every `haze` emitter: matched = neither TP nor FP, unmatched = not
    FN), and the counted hits/misses. **Match against all truth first, classify afterwards**
    (filtering first turns a real detection of a dim emitter into an FP). `minPhotons=0, border=0,
    crowdRadius=0` must reproduce the unclassified numbers exactly.
  - Headline numbers are **median and percentiles** (the axial error is heavy-tailed: the worst 1%
    of pairs can carry most of the sum of squares); gross axial failures are counted separately.
    Per molecule (`perMol`): recall, detections per molecule, averaged-position error. `effZ` = the
    widest contiguous z span with recall ≥ `EFF_Z_RECALL` (0.5, constant on purpose); the z bins
    count misses too (`zMiss`). It is a detection criterion, not the PSF's `zUsableNm`.
  - `validation_preset` (`webSMLM` | `challenge2016` | custom) writes `validation_matchMode`
    (`lateral` | `cylinder3D`), `validation_photonMode` (`absolute` | `quantile`),
    `validation_borderMode` (`dontcare` | `exclude`) and tolerances. `matchFrameCylinder()` is a
    separate matcher (full candidate list, ranked by 3D distance) — leave `matchFrame()` alone so
    the default numbers can't drift. `lateral` stays the default because the axial gate flatters
    the axial error.
  - Beyond position (per counted matched pair, `pr` arrays in `scoreTruthCore()`): Jaccard per z
    bin (FPs binned by FITTED z — they have no true one), `radiusSweep` (re-matches the stored
    per-frame `sweep` sets at 10–500 nm; the configured radius must reproduce tp/fp/fn exactly),
    `photometry` (fitted/true photons) and `crlbBins`/`precVsCrlb` (robust measured σ vs the median reported CRLB and
    the theoretical CRLB, per true-photon bin). The theoretical one is `makeTruthCrlbModel()`: Fisher information of the
    simulator's own image model (true PSF plane at the true z, true photons, true local background, camera noise),
    fed by `groundTruthEvents._theory` (PSF settings, background field/fade, camera; saved with the ground truth) via
    `truthCrlbModelFor()`, which rebuilds the kernel from the cache. These are measurements, not targets: never tune them towards 1. A
    Localisation gain/offset that differs from the simulated camera's is logged as a warning, since
    it shifts photometry and every CRLB figure.
  - `clearSimGroundTruth()` (from `clearAnalysisOutputs()`, CSV load, `resetAfterCropChange()`)
    drops the truth whenever the stack it describes is replaced, cropped or rotated.

- **detect** — `detectSpots()` dispatches one of three band-pass filters (`#detFilter`): à trous
  wavelet (default), DoG (both threshold `background + k·σ_noise`), or uniform box filter (plain intensity
  threshold, maxima over a σ_PSF-sized window, Huang et al. 2011). Each filter has its own threshold field
  (`detection_<method>_thr`); they mean different things, don't unify them.
  - **Noise estimate** (`detection_noise`, wavelet/DoG): `mean` (default, `noiseThreshold()`: mean + k·SD) or `median`
    (`medianThreshold()`: median + k·(median − 15.87 % quantile) from one histogram, JavaScript only; the kernel then searches
    above that plain value). The threshold travels as one value `thr`/`k`: a number or `{median:k}`. Take it from
    `detThr(config)`, the live settings from `detParams()`, logged fields from `detCmdFields()`; never read the threshold
    fields by hand.
  - It runs in WebAssembly with SIMD (`wasmDetect()`, one instance per page/worker, `detectKernels()`), else the
    JavaScript functions (`waveletBP()`/`bandpass()`/`uniformBP()` + `localMaxima()`): no SIMD, no memory, or a frame
    smaller than the filter. **Both give the same bits** (f32 samples, f64 arithmetic in the same order; no relaxed
    SIMD, no f32 sums), so a change to a filter goes into both. Source `tools/detect-wasm/detect.ts` (AssemblyScript);
    `node tools/detect-wasm/build.mjs` compiles it (compiler through `npx`, pinned) and writes the generated
    `detection WebAssembly block`: **never hand-edit the block**, `--check` verifies it. Keep the module under 4 KB
    (older Chrome refuses to compile more synchronously on the main thread). A flat frame has no spots; of equal neighbouring maxima (saturation) only the first in
    reading order counts (`isLocalMax()`). Test:
    `tests/cpu/test-detect-wasm.mjs`.

- **fit** — phasor (closed form), least-squares Gaussian, and Poisson-MLE spherical (default)/
  elliptical/rotated elliptical. All convert pixels to photons first (`(raw − camoffset)·gain`).
  - All CPU fitters read the window once through `fitWindow()` into `_fit` (one scratch object, no allocation per
    fit; re-declared in `WORKER_PRELUDE`, its contents valid until the next fit). The four MLE fitters share the
    Newton loop `mleFit(n, th, cx, cy, sigma0, eps, rnVar, fisher, fixed)` and differ in `fisher`:
    `mleFisherSeparable()` (pixel-integrated; the Fisher matrix from products of 1D sums, n = 5 spherical is folded
    from n = 6 elliptical) or `mleFisherRotated()` (point-sampled, as Picasso; moment sums, n = 6 fixed angle, 7
    free). LSQ `gaussianFit()` is separate, with a separable normal matrix. Test: `tests/cpu/test-fitters.mjs`
    (optimum of the own model, CRLB = numerical Fisher, phasor = direct sums, dark background). GPU = CPU for all nine
    kernels: `tests/gpu/test-fit-parity.mjs`; `runGpuFitBatch()` raises `eps` to what 32-bit positions resolve.
  - Convergence: x,y within `eps` (`PARAMS.mleEps`) **and** Newton decrement `λ² = g·d <
    MLE_CONV_DECREMENT_TOL` (0.05), from the raw pre-clamp step. The fit constants are defined once
    and interpolated into the GPU kernels and `WORKER_PRELUDE`.
  - `fixed`: indices pinned by zeroing their Fisher row/column and gradient (reduced-system CRLB);
    used for the anchored background and the pinned angle, identically on the GPU.
  - Background at its bound: `mleFit()` holds a background at 0 that wants to go lower and solves the other parameters
    without it (GPU: `wgslNewtonStep(n)`, the one Newton-step block of the four kernels); counting the forbidden step in λ²
    rejects half of the good spots on a dark background (FTM, crowding).
  - Rejection: not converged; amplitude at its floor; σ pinned at `MLE_MIN_SIGMA`/`MLE_MAX_SIGMA`
    (0.5/6 px); position beyond `FIT_MAX_DRIFT_SIGMA_MULT` (2) × the *seed* σ_PSF (not the window
    radius). `mleFitAccepted()` is the one rule for the four CPU MLE fitters and the four GPU wrappers (smFRET's
    fixed-background and pinned-angle kernels included); the kernels clamp σ to the same bounds. Test: `tests/gpu/test-run-guards.mjs`.
  - **Shape test** (`shapeTest`/`shapeTestThr`, on at −1, MLE methods only; Smith et al. 2010): the
    fitters return `llr`, the mean per-pixel log-likelihood ratio over the window in the *Stirling form*
    `x·ln(μ/x) − μ + x` (x = 0 → −μ); the exact Poisson likelihood is never above −1, so it cannot carry
    a fixed threshold. A correct model scores ≈ −0.5 whatever the photons, background and window. Read
    noise: `rnVar` (= `pcfoRnstd`², none when F² > 1) is added to data and model. `mleLlrTerm()` is the
    reference formula; the CPU fitters inline it and the four GPU kernels repeat it (an extra result
    output; the elliptical kernels need ≥ 7 storage buffers, `gpuStorage7`): **change all together**.
    `runCore()`'s `acceptShape()` drops fits wherever a loc is made, `showFrame()`'s preview does the same.
    It needs photon units: with Gain 1 and Camera offset 0 it is not applied (`shapeCameraSet()`, rows
    greyed out by `syncShapeTestRows()`), and a probe of ~8 frames before the Run
    (`probeShapeCalibration()`; with FTM each frame is corrected alone by `ftmFrame()`, never through the
    chunked FTM stack) skips it when the median `llr` is below `SHAPE_MISCAL_MEDIAN` (−3) and unticks the
    checkbox (`untickShapeTestUncalibrated()`; `runCore()` only reports `shapeTest.skipped`). Not applied
    to phasor/LS or smFRET. Test: `tests/gpu/test-shape-test.mjs`. The `psf_fitting` branch's `psfmle`
    fitter needs `llr`/`rnVar` and an `acceptShape()` call when it comes back.
  - `gaussianMLEellipticangled()`: fixed angle (from `sSmlmAngleCenter` when **3D localisation** is
    unticked) or free (7 params; seed split 1.05/0.95·σ0); optional `fixedBg` (seeded from second
    moments, `momentEllipseSeed()`) and `pinnedAngle`.
  - Aperture photometry: `apertureGeometry(win)` — signal disk `d ≤ r`, background annulus
    `r < d ≤ r+2.5`, 56th percentile (Martens et al. 2018 SI §S11; the SI's "ROI radius" is r+2).
    Used by `phasorFit()` (via `phasorApertureIntensity()`) and smFRET's `apertureIntensity()`.
  - Phasor has a GPU path with no accept/reject gate, so CPU/GPU counts match exactly; its overall
    Run speed-up is small (detection dominates) — report whole-Run numbers, not the fit stage alone.
  - `winr2d`/`winr3d` are the visible fields; hidden `winr` mirrors the active one
    (`applyWinrDefault()`, non-clobbering; dispatches `change` only on a real change).
  - The **Use GPU acceleration** checkbox sits in "Memory, rotation, GPU & streaming" (shared by fit, render,
    PCFO, COMET/DME, simulation).

  - **Excess noise F²** (`cameraExcessNoise`): `runCore()` hands every fitter `gain/F²` (fitting in
    F²-photon units, where EMCCD data is Poisson again) and `applyExcessNoise()` scales
    photons/bg/bgstd back by F²; positions are untouched, the CRLB widens by exactly F. `fitCandidate()`
    applies it, the one "which fitter" function of every CPU path (worker, serial loop, live preview, shape-test probe, GPU
    fallback; `addFitZ()` is the one z step), and the GPU result loop does (`makeGpuFitAccumulator()`; its seeds are packed
    with the already-divided gain). **A new fit dispatch path uses these two functions.** PCFO's slope gives gain (photons/ADU) ÷ F²;
    `pcfoCore()` multiplies the F² setting back in (`fit.gain` stays the raw slope).
    `pcfoRegress()` leaves out tiles by their distance from the line, **never by their noise variance alone**: in a dim field the
    few bright tiles carry the slope. A tile's noise is scaled by the counted `pcfoNoiseFraction()`, not the area 1 − πk²/4 (4 % off).
  - PSF-model fitting (`psfmle`) and `detection_mergeRadius` live on the `psf_fitting` branch.

- **render** — accumulates locs into `srFull` (dense, O(W·H)); `view` is zoom/pan (zoom = CSS px
  per srFull px).
  - **Pixel convention** (`LOC_PX_EDGE` = 0.5): a loc's x/y puts camera pixel i's centre at x = i (the
    fitters, Picasso, ground truth); the panels, masks and ThunderSTORM-style files use the pixel-edge
    frame (pixel i spans [i, i+1)). The half pixel is added only at that boundary: `packSrLocs()`/
    `packSrLocs3d()`/the GPU upload via `srLocShift(mag, renderMode)` ('fixed'/'dither' bin with round(),
    'precision' integrates [k, k+1), hence the mode argument), the tracks overlay, the SR crop, the table's
    x/y, `segIndexForLoc()`, CSV/ground-truth/track-data export (+) and CSV/.smlm import (−; Picasso none).
    Analysis never sees it. CSV exports are marked `"id [webSMLM]"` (ThunderSTORM keeps reading it as `id`).
    A Picasso `hdf2ts` CSV (unquoted header, ids from 0) is read without the shift and with frames from 0.
    Test: `tests/cpu/test-pixel-convention.mjs`. Locs reach the renderer packed (`packSrLocs()`: Float64 x/y/colour/lpx/lpy,
  transferred to the render worker, no structured clone of loc objects); `srAccumulate()` is the
  one accumulator (whole image or a window), `srColorize()` the one colour map.
  - `renderMode`: `'fixed'` (default: bin + one blur `rblur`), `'precision'` (each loc splats its
    CRLB-sized Gaussian, integrated per pixel via `mleGInt()`, separable, σ capped at
    `MAX_SPLAT_SIGMA_PX`; live streaming starts in this mode), `'dither'` (stochastic, CPU only).
    The GPU kernels (`WGSL_RENDER_*`) must produce the same image as the CPU path.
  - Memory: `estimateRenderBytes()` (whole image), `estimateReconBytes()` (the smaller of that and
    the viewport's, used by `runCore()`'s reserve and the Mem readout), `checkRenderSize()` throws
    before allocating (per-side `CANVAS_MAX_DIM` 16384; budget from `effectiveMemBudgetBytes()` —
    `memBudgetGB`, else 0.8 × the browser's reported heap limit, else Infinity). `renderSuperRes()`
    passes locs + `stackResidentBytes` as `reserveBytes` (a parameter, never the `stack` global,
    which `analyze()` shadows). `LOC_ROW_BYTES` (200) is the shared per-loc estimate.
  - **Viewport reconstruction** (interactive panel only, `allowViewport`): when `srRenderPlan()` says the
    image exceeds `CANVAS_MAX_DIM`, the budget or one GPU storage buffer, `srFull` becomes a plain object
    `{width, height, _viewport, overview, ovK, patch, norm, …}`; every srFull-px coordinate, the view, crop
    and measure tools work unchanged. `srRenderRegion()` evaluates the full render at every k-th pixel of a
    rectangle straight from the locs (equal to the dense render up to float rounding, cost O(locs +
    samples)). `overview` = whole image at stride `ovK` (≤ `SR_OVERVIEW_MAX` 4096/side), which also gives the
    display max; `patch` = the view ± ¼ at screen resolution, `SR_PATCH_DELAY_MS` (150) after the last
    `drawView()`, so pan/zoom only redraw bitmaps. On the GPU (`gpuViewportInit()`/`gpuViewportRegion()`,
    `WGSL_RENDER_SAMPLE`) the locs stay resident in chunks and buffers don't depend on the image size; a GPU
    failure or empty overview drops to the CPU sampler. Otherwise the render worker keeps the packed locs
    (`_rwVp`), else the main thread. GPU accumulation is 64-bit fixed point with integer atomics; **never use
    `atomicCompareExchangeWeak`**, Safari 27 cannot compile it. Draw through `srDrawImage()`; export and line
    profile render their own region (`srViewportRegion()`). Tests: `tests/cpu/test-viewport-render.mjs`,
    `tests/gpu/test-viewport-gpu.mjs`.
  - **Point cloud display** (`renderAs` `'pointCloud'`; default `'bitmap'`): a display layer over the bitmap,
    which is still rendered and stays `srFull` for everything else (Save image, crop, `analyze()`, …);
    `srFull._pc` holds the state. Design, frame values and the cap: the comment at the head of the section
    in the code. The spatial index (`_pcIndex`, `pcBuildIndex()`: GPU, render worker or main thread) is
    reused while the locs array, w/h and colour field are the same and extended when the array grew;
    **anything that moves or reorders positions in place calls `pcForgetIndex()`**. At pitch 1 a frame
    equals the bitmap; colours use the bitmap's norm (`srImageNorm()`). A GPU index redraws on every
    `drawView()`, a CPU one `SR_PATCH_DELAY_MS` after the view settles. Memory: `estimatePointCloudBytes()`
    (36 B/loc).
  - **Live point cloud** (Run previews and live streaming with Render as = Point cloud,
    `rerenderPcLive()`): renders **no bitmap**; `srFull` is a placeholder (`_viewport`, `_pcOnly`). New locs
    go to an unsorted tail, folded into the grid when it passes `pcTailCap()` and by every non-live render;
    V, the cap subset and the frame equal a single index's. Display max: `pcLiveNorm()` until the final
    render replaces it. Refused memory or a failed CPU frame → `_pcLiveOff`, bitmap previews. Tests:
    `tests/cpu/test-point-cloud.mjs`, `tests/gpu/test-point-cloud-gpu.mjs`.
  - Magnification has no size cap in the panel; `analyze()` still lowers `cfg.mag` to
    `maxMagForFrame()` since `reconstruction.png` is one canvas. `mag` min is 1.
  - **Tilt/rotate view** (`view3d`, `enterView3D()`/`setView3D()`/`exitView3D()`; results with z): a
    turntable of the field of view frozen on entry. Rotate φ (0–360°) about z through the pivot, then
    Tilt θ (0–180°) about screen x: `x'=X cosφ+Y sinφ`, `y'=(−X sinφ+Y cosφ)cosθ−Z sinθ` (θ=0 top view). It is
    an ordinary viewport reconstruction: `renderSuperResViewport(…, xf)` packs with `packSrLocs3d()`
    (cull to the box, transform, project lpx/lpy/lpz), W=H=the box×z circumscribing sphere, domain
    origin an integer srFull-px offset so 0°/0° equals the normal render exactly. The pivot follows the panel centre: `view3dRepivot()` (from `setView3D()`) moves it to the world point
    under the centre in the plane facing the viewer. Colour is the world
    z (the z range is a slab). `rerender()` delegates to `view3dRequest()` while on; drag previews
    are capped at `VIEW3D_DRAG_MAX_LOCS`. Crop/measure/overlays are off; `view3dForget()` (Run,
    `clearAnalysisOutputs()`, `syncSrProjToggle()` when srFull was replaced) drops the mode.
    Test: `tests/gpu/test-view3d.mjs`.
  - **Show data projection** (`toggleDataProjection()`, `srProjToggleBtn`): swaps `srFull` to the
    Data projection (`computeStackProjection()`, shared with `showStackProjection()`) and back,
    keeping the reconstruction in `srProjSaved` and the field of view (÷/× its magnification).
    `syncSrProjToggle()` (from `syncSaveImg()`) drops the saved state once anything else owns the
    panel, and shows the button only while a reconstruction or this projection does.
  - Simulate movie drives one progress bar over its stages with `setProgRange(lo,hi)` (structure
    0–10%, PSF build 10–40%, frames 40–100%); inside a range `setProg()` maps 0–100 and ignores null.
  - `rerender()` is async and serialized (one render at a time, latest request wins; `_srRenderSeq`
    discards stale results, also when `lastResult` was cleared mid-render). Previews
    (`isPreview`) never set zmin/zmax and don't log timing. On failure the previous image stays.
  - Log axes take their ticks from `logAxisTicks(l0,l1)` (log10 units): labels on decades (plus 2 and 5 under
    two decades), short unlabelled ticks at every other 1–9 × 10ⁿ.
  - `setupPlot(cv, isPlot, ratio)` letterboxes plots (default 4:3; square for the polar plot;
    `null` = whole canvas, the smFRET trace); `canvas#sr,#raw{min-height:320px}` keeps plots usable at extreme frame aspects.
  - Column histograms (`computeHist()`): data of whole numbers get whole-number bin widths with edges at half numbers (any
    other width gives gaps); the log count axis starts at 0.5. Test: `tests/cpu/test-histogram-bins.mjs`.
  - SVG export: `SvgRecordingContext` duck-types the Canvas2D subset the vector plots use. `arc()`
    only fills (stroke circles as polygons); a method it lacks throws only on export, so a plot that uses a new one
    needs it there too (`tests/cpu/test-plot-svg.mjs`); `save()`/
    `translate()`/`rotate()` push a fresh `<g>`.
  - UI theme (`applyTheme()`, dark/light/contrast, localStorage in try/catch) drives CSS variables;
    image overlays and the LUT list are theme-independent. `plotColors()` reads live theme colours;
    `_plotExportMode` switches to a fixed light palette for saved plots.
  - Every raw-panel plot dispatcher calls `hideOtherRawToggleBtns(exceptId)` (null when it has no
    toggle). `redrawRawContrast()` must not redraw while a plot or segmentation owns the panel.
  - Drift correction mutates positions in place, so `driftCore()` calls `destroyGpuAccumCache()`
    (the GPU cache keys on array identity + length).

- **workers** — frame-parallel detect/fit; see the Web Worker gotcha below. `getPool()`: up to
  `min(12, hardwareConcurrency)` workers, 2 on a memory-constrained device (each holds a cloned batch).
  A separate single render worker (`getRenderWorker()`, OffscreenCanvas) runs `renderSuperResPixels()`
  with its own `RENDER_WORKER_PRELUDE`. Every worker family starts through `startWorkers()`
  (startup self-test, worker count, log line and banner; concurrent calls share one start) and falls back to the main thread:
  for the session (null), or until the next action when the worker was only late (undefined, `WORKER_START_MS`).
  Two more pools serve the simulator (both capped at 2 on a memory-constrained device: each worker holds kernel planes): the PSF pool (`psfWorkerSource()`/`getPsfWorkerPool()`: kernel
  planes, and `widthFit` for `psfUsableZRange()`) and the simulation pool (`simWorkerSource()`/
  `SIM_WORKER_PRELUDE`/`getSimWorkerPool()`: `simInit`/`simBatch` for movies, `calibInit`/`calibBatch`
  for bead stacks). The segmentation workers are a family of their own (`getSegWorkerPool()`, never the
  detect/fit pool, 1 worker on a memory-constrained device), plus one post-processing worker
  (`segPostRun()`, labels equal to the main thread's bit for bit); details in `docs/SEGMENTATION_DEV.md`.

- **gpu** — WebGPU engine (probed once, disabled for the session on failure or device
  loss). `runStage()` picks CPU/GPU per stage and times both for the A/B table (`logStageTable()`).
  Fit batching: `makeGpuFitAccumulator()` (in `runCore()`; results are taken in the order the batches were sent, and
  detection waits at its `ready()` while `2 × gpuInflight` batches are on their way) and `makeGpuFitSlotPool()` (lazy
  persistent slots); pipelines are cached as promises with explicit layouts. The device is requested with
  **no `requiredLimits`** on purpose (reason at `initGpuEngine()`): every stage is sized against WebGPU's
  defaults (128 MiB per storage binding, 256 MiB per buffer, 256 invocations/workgroup, 8 storage
  buffers/stage). `tuneGpuWorkgroup()` measures the best workgroup size once per session, except where a
  readback takes longer than `GPU_TUNE_MAX_READBACK_MS` (Firefox, ~100 ms; `engine.readbackMs` is measured
  at start-up). PCFO's tile FFTs
  (`pcfoTilePointsGpu()`) match the CPU to ~1e-7; `pcfoGpuEligible()` takes the GPU only when its readbacks
  cost less than the CPU's FFTs. Test: `tests/gpu/test-pcfo.mjs`. The simulator's two GPU stages (frames,
  PSF planes) are described under **Simulation**. Functions several kernels need are interpolated into the
  WGSL strings (`WGSL_GINT`, `WGSL_IS_FIN`, `wgslGaussJordan(n)`), as are the fit constants; no backticks
  or `${` in comments inside them.
  The segmentation network has its own kernels (`wgslSegConv()`, `WGSL_SEG_POOL`, `WGSL_SEG_UP`; for contract 2
  `WGSL_SEG_ADD`, `WGSL_SEG_MUL`, `WGSL_SEG_INORM`, `WGSL_SEG_ATTN`, `WGSL_SEG_TATTN`, compiled only for a graph that has the op;
  stage `segModel`), sized to the default limits too, with the weights in buffers of at most one binding each; see **segmodel**.

- **export** — **Save data** (`saveLocalisations()` asks for the format in the page, `#saveLocsModal`:
  a browser's save dialog has no type choice everywhere; its buttons call `exportCSV()`/`exportSmlm()`/`exportPicasso()`,
  all through `exportLocs(format)`, which locks the buttons and saves nothing when `_posMoves`, counted by `pcForgetIndex()`, shows
  that positions changed while the table was written).
  `.smlm` (`buildSmlmBlob()`: ZIP via `zipEntryWriter()`/`zipBlob()`, pako raw deflate, CRC-32, no ZIP64;
  columns from `smlmTableColumns()`, the CSV's set in nm with `LOC_PX_EDGE`, names `LOC_COLUMNS` reads
  back) and Picasso `.hdf5` (`buildPicassoBlob()`: `hdf5LocsHead()` writes a minimal h5py-style file,
  superblock v0 + v1 object headers + symbol-table group, `/locs` compound of 4-byte columns (`channel`, `track_id`, `cell_id` int32, −1 = none), `/metadata`
  a fixed-length JSON string; `picassoTableColumns()`: Picasso's names, px, frames from 0, no pixel-edge
  shift, a column missing for some locs is left out because Picasso drops rows with NaN; other programs read tracks from this file, so keep `track_id`,
  `cell_id` and the metadata keys `Pixelsize` and `Frame time (s)`). The columns of all three
  come from `LOC_COLUMNS` (MODULE: pipeline) through `locOutColumns()`, with compiled per-column accessors (a generic
  `L[key]` lookup is several times slower). Test:
  `tests/io/test-save-loc-formats.mjs` (h5py, and Picasso when `PICASSO_PYTHON`/python3 has it).
  ThunderSTORM-compatible CSV (`buildCsvText()`, every column and row, a missing value is `NaN`: ThunderSTORM reads that but skips rows with an empty cell; returns ~5000-row `parts`, never one
  string). Every save (`saveBlob()`, `pickLocSaveTarget()`/`writeLocSave()`) uses the File System Access
  picker where it exists, else `downloadBlob()` (Firefox/Safari); a file type is
  therefore always asked in the page, one click = one file (**Save plot/image**: `saveImageClicked()`, `#saveImgModal`, a row per
  window, `exportPanel(which, 'png'|'svg')`); one hint, `logNoPickerHint()`. Test: `tests/io/test-browser-fallbacks.mjs`.
  Load and save dialogs (`openFileDialog()`, `saveFileDialog()`) start in the folder of `dataFile` (the data loaded last); Load settings, calibration
  and model return to their own last folder (`ownFolder`). A page learns a folder only
  from a file handle, so **a Load button calls `openFileDialog(inputId)`**, never `input.click()`, and a drop keeps its
  handle too (`fileHandles`). Test: `tests/io/test-file-dialogs.mjs`. Optional columns appear only when a loc carries the field (`sigma_x/y`, `angle`, `x2/y2/
  pairAngle`, `sx0th…`, `sx_AA/sy_AA`, `channel_id`, `cell_id/cell_area`, `track_id/D_coeff`, `llr`). `analyze()` returns
  `csvParts` always and `csvText` only below `CSV_TEXT_MAX_CHARS`; `config.exportCsvRows` streams
  chunks via `onRecord('csv', …)` (the CLI always sets it). **A new per-loc field from the
  workers goes into `packFit()`, `unpackFit()` and `FIT_RECORD`** (MODULE: fit; the candidate audit appends one more
  number), or it is silently lost on the worker path only.

- **3D calibration** — astigmatic σx/σy-vs-z bead curves plus the phasor magnitude-ratio model, JSON
  save/load; the widths come from `gaussianMLEelliptic()`, the fit used on the data (`cal3dW.mle`, `sigma_fit` in the file):
  least-squares widths differ on a real PSF and shift z by tens of nm. The rotated fit is point-sampled, so `addFitZ()`
  takes 1/12 px² off its variances. Test: `tests/cpu/test-calibration-z.mjs`; `calibrationCore()`/`runCalibration()` split, Stop discards everything (a partial
  z-range would bias the fit). "Fix bead x,y" (`locateBeadsForCalib()`) freezes positions from one
  composite.

- **drift** — AIM (point-based, 2D + z) or cross correlation (image-based, raw movie, no Localize
  needed), `driftMethod`; `driftCore()` restores raw coordinates (`x0/y0/z0`) before every estimate
  and applies corrections in place. Both support Stop (partial curve previewed, never applied). Afterwards filters and merged
  repeats are applied again and D is computed from the new positions (`sptDAfterMove()`). Test: `tests/cpu/test-drift-known-answer.mjs`.
  - AIM round 2 is **leave-one-out** (`subFrom`/`addTo`), with `bestShift()`'s `best ≤ 0 → no shift` guard; segments are relative to `frame0`
    (the first frame present). The reference histogram is a dense grid (Map fallback, bit-identical).
    The z pass (`aimDriftZ()`) counts in x/y/z voxels with the x/y drift removed: **never a histogram of z alone**,
    which saturates and returns a flat line. Segments below `AIM_SPARSE_FRAC` (25 %) of the median count are pooled
    with their neighbours (`aimPoolSparse()`; the arrays keep their length, smFRET merges them by index). Test:
    `tests/cpu/test-aim-z-drift.mjs`.
  - `samplePct` ("Sampling (AIM & NeNA) %") is one shared control; AIM and NeNA each use their own
    seeded stream (`subsampleArray()`), floored at `AIM_SAMPLE_FLOOR`. FRC never subsamples (its
    resolution depends on density itself).
  - `correlationDrift2D()`: segment 0 is the fixed reference (no zero-mean re-referencing — smFRET
    relies on frame-0 anchoring); odd segment lengths are rounded up to even (`segFramesUsed`) because
    a period-2 ALEX alternation otherwise biases the correlation.
  - **COMET** (`driftMethod 'comet'`, `cometDrift()`; Reinkensmeier et al., bioRxiv 2026, written from the
    paper, not ported from gpufit/comet): one x/y(/z when every loc has z) vector per window of
    `driftCometSeg` frames (merged until `driftCometMinLocs` locs), minimising `−Σ exp(−d²/(4σ²))/σ` over all
    cross-window pairs within `driftCometRadius` with L-BFGS, σ stepped from radius/3 down to
    `driftCometSigma`. The radius is the TOTAL drift, not AIM's per-segment `driftRoi`: below the real range
    the result is poor (a `!!!` log fires above 60 % of it), and a σ far below the localization precision
    fits noise. An empty/0 `driftCometSigma` = `modeUncertaintyNm()`
    (`blankAtDefault` fields show "auto"). Above `driftCometMaxPairs` a deterministic share of the locs is kept. The GPU path (`WGSL_COMET_COST`, no pair list, from
    `COMET_GPU_MIN_PAIRS`) equals the CPU to the sub-nm. Stop discards. Test:
    `tests/gpu/test-comet-drift.mjs`.
  - **DME** (`driftMethod 'dme'`, `dmeDrift()`; Cnossen et al. 2021 plus a learned temporal prior, ported from
    github.com/qnano/drift-estimation, `dme/dme_prior.py`): 2D only, kernel width = `modeUncertaintyNm()`; the
    algorithm is described at its MODULE comment. `driftDmeMode` `'bins'` (default): spline knots every
    `driftDmeFpb` frames, AIM and zero starts, coarse-to-fine kernel. `'learned'` (`dmeLearned()`, mirrors
    `dme_prior_estimate()`): a spatial cross-fit on `dmeCheckerboard()` halves picks among per-frame drift,
    bins and the learned prior (table returned as `d.dmeChoice`). The network's int8 weights are the
    generated `DME smoother weights` block: regenerate with `tools/dme/export_smoother_weights.py`, never
    edit. `dmeEvaluator()` falls back to its CPU loop on any GPU error; CPU-only runs keep at most
    `DME_CPU_MAX_LOCS` locs. Stop → `DmeStopped`, nothing applied. Test: `tests/gpu/test-dme-drift.mjs` (~9 min
    on a laptop CPU); bench: `tests/gpu/bench-dme-drift.mjs`.
  - `drawDriftCurve()`'s green/magenta/blue palette is the app's reference pairing for two-curve plots.

- **locprecision** — NeNA (Endesfelder fit, `nenaPrecision()`) and FRC (`frcResolution()`; `fft1d()` is a radix-4
  port of indutny/fft.js, cached per N, power-of-two only). Experimental. `lastNena` feeds spt's "from NeNA" and
  resets on every load/crop.
  - FRC is **tiled**, so the field size limits neither the sampling pixel nor the memory: `frcTilePass()` cuts the
    field into half-overlapping Hann-windowed tiles (256–1024 px, ≥ 2.5 µm where possible) and adds the ring sums
    (`frcTileSums()`, on the PSF pool: no GPU path). Above `FRC_TILE_BUDGET` a density-weighted sample of the tiles
    is used, all localizations of a tile always. First pixel: NeNA σ/2 (when over 10 × the
    per-loc precision only if the positions support it, `frcWhichPrecision()`: a wrong Gain, not molecule spacing or
    motion), else the mode of per-loc precision, else px/mag; `frcResolution()` then refines it (resolution < 4 px) or coarsens it (resolution > tile/10). Test:
    `tests/cpu/test-frc.mjs` (known answer).
  - `frcSplit` (**FRC halves**): `'blocks'` (default; `frcHalves()`, 500-frame blocks as Nieuwenhuizen et al. 2013,
    shorter below 10,000 frames, one of each neighbouring pair per half) or `'random'` localizations, which counts a
    molecule's repeats in consecutive frames as resolution.
  - `frcLink` (**Link repeats for FRC**, default on): `frcLinkEvents()` merges repeats with `clusterEvents()` before the
    split (3 × median lpx/lpy, or NeNA when that is missing or over 2 × larger, as with Gain 1; 3 dark frames), as Nieuwenhuizen et al. and Picasso do. Blocks alone don't
    help against molecules that stay on: a few of them hold the curve above 1/7. As a function argument it is off.
  - `stagedProgress()` maps all stages and passes onto one progress that never goes back; a new stage needs a weight there.
  - Results with z (`frc3d`, default on, row shown with z): `frcResolution3D()` → `r.z3 = {axial, shell, zRangeNm}` or
    `{err}` from cubes of 128³ voxels (`frcCubeSums()`, ≤ `FRC_CUBE_MAX` cubes, 17 MB per worker): axial = frequencies
    within 20° of z, shell = all directions (FSC). The lateral value stays the 2D one. `zClamped` locs are left out;
    axial is NaN above a third of the z range. The plot then has a log frequency axis.

- **sSMLM** ("(Advanced) Pairing of localisations") — pairs 0th/1st-order grating images (Martens et
  al., Nano Lett. 2022; port of HohlbeinLab/sSMLMAnalyzer). Roles by **direction**, not brightness:
  `sSmlmAngleCenter` is a signed bearing, counter-clockwise as seen (image y points down, so `atan2(-dy,dx)`), like `pairAngle`,
  the polar plot and the rotated fit's `angle`; smFRET's internal `bearing` is `atan2(dy,dx)`; a 0th-order candidate has an outgoing match on that bearing
  and none on the opposite one. Position = the 0th order's own; distance in `dist` (colour-by-
  distance). 2-point pairs only. A pair carries `x0/y0` and `x20/y20`
  (raw positions of both spots), which `driftCore()` starts from and moves together. `pairNeighbourFilter()` (`sSmlmMinNeighbours`, 0 = off; within `sSmlmNeighbourDist`)
  drops stray pairs at the end of `pairCore()`; smFRET's configs leave it out (single sites have no neighbours). Test:
  `tests/cpu/test-ssmlm-stray-pairs.mjs`.
  - **Preview pairs** scans wide (0 to max(6000 nm, Pair distance max), angle 0±90°) and auto-fits:
    distance first (background PDF of random points in the locs' bounding box — rectangle, Philip
    2007 TRITA-MAT-07-MA-10 §4, often mis-cited as 1991; or disk, Solomon 1978 — plus a Gaussian,
    LM), then angle within that window (half-max width × 2). Pair distance min/max are capped at 10 µm
    (larger separations are channel matching's job).
  - The Angles view is a polar plot (0° right, CCW); distance markers and the angle diameters are
    draggable (the far end of a tolerance line folds to the near side, mod 180°).
  - `sSmlmPairContext` ('sSmlm'/'smfret') decides what a marker drag does: sSMLM rescales colours
    (`syncSSmlmZRangeFromDist()`), smFRET re-pairs and re-marks the SOI composite
    (`refreshSmfretPairingLive()`).

- **smFRET** ("(Advanced) Time traces and FRET", experimental) — sites of interest (SOI) from an
  averaged composite (`smfretSOICore()`, also `analyze()`'s `smfretLocateSOI`), per-site DD/DA/AA
  traces (`getSmfretTimeTraces()`), optional pairing and E(S).
  - **Analyse FRET** unticked disables only Pair DD + DA. **ALEX** (`alexEnabled`/`alexFirstFrame`)
    fixes frame parity; AA is read at the acceptor position once paired, else at the site.
  - Pairing methods: **Dist. + angle** (`getSmfretPairingFromDonor()`, sSMLM Preview +
    Pair on the donor-excitation composite, reading that section's Distance/Angle fields — the note
    `smfretDistAngleNote` under Pairing method links there, `openSSmlmSection()`; **Position donor**
    (`applySmfretDonorAngle()`, needs no ALEX) picks which of the two bearings points D→A; every such re-pairing ends in
    `smfretFinishDistAnglePairing()`, since AA widths and PSF estimate belong to the pairs; test
    `tests/cpu/test-smfret-position-donor.mjs`) and **Channels** (`alignSmfretChannels()`: x-gap split, displacement search
    scored by closeness, affine ICP; its one-to-one matches within the tolerance are the pairing; shows a green/magenta alignment overlay). Paired sites are
    marked (never hidden) dark orange, AA-sourced matches gold. `smfretEnrichPairedWithAA()` adds
    AA widths (`sxAA/syAA`).
  - **Sites, pairs and traces belong together**: whatever replaces the pairs calls `smfretPairsReplaced()` (drops traces of other pairs),
    no pairs found → `smfretPairsGone()`, ALEX settings → `alexSettingChanged()` (Localize SOI again). Only Position donor measures
    again by itself. Traces carry their own `alex`, `donorParity`, `gain`, `method` and, from a file, `filePx`: never read those
    from the controls. Tests: `tests/cpu/test-pairing-rules.mjs`, `tests/cpu/test-smfret-trace-rules.mjs`.
  - Extraction per frame: with Analyse FRET ticked the fit is automatic — distAngle pairing → rotated
    elliptical MLE with axes pinned to each site's D→A bearing; otherwise spherical MLE. Unticked →
    sidebar Fit method (spherical, LS, rotated elliptical) or aperture photometry. PSF from pairing
    (`smfretEstimatePsfFromPairing()`, `lastResult.smfretPsfEst`) seeds and gates each channel; it is
    not written into σ_PSF (that would re-run Localize SOI and drop the pairing).
  - **Background from annulus** (`smfretAnchorBg`, default on, CPU and GPU): background held at the
    annulus estimate plus one refinement pass (`apertureBackgroundMinusFit()`) — removes the σ↑/bg↓
    photon spikes of a free-background fit. Rejected fits report 0 (NaN only for an edge gap). Width
    gate 2× σ; aperture cross-check `SMFRET_AP_SANITY_MULT`/`NSIGMA`. Tests:
    `tests/cpu/test-smfret-anchored-bg.mjs`, `test-smfret-bearing-width.mjs`.
  - GPU batching (`smfretExtractTracesGpu()`, ≥ 500 candidates, not for LS/aperture; at most `GPU_SMFRET_KEEP_BYTES` of frames
    wait for a batch) checks for
    device loss around every dispatch and logs the accepted count.
  - **Apply drift correction**: runs the configured drift method (AIM: a silent Localize pass,
    channels estimated separately under ALEX and merged per segment by point count), counted from the mean
    of the composite's frames (`smfretDriftFromSites()`). Extraction reads `(x − fdx[f], y − fdy[f])`.
  - E(S): E = DA/(DD+DA), S = (DD+DA)/(AA+DD+DA); DD and DA each > 0 for fits (0 = rejected),
    only DD+DA > 0 for unfloored aperture photometry (`smfretDexValid()`, `signedIntensities`;
    E/S then shown on −0.5…1.5); AA paired with the adjacent
    frame under ALEX; Min/Max ranges per sample (Min AA default 1). 2D plot is hex-binned (viridis),
    with marginals. It shows in the SR panel; the toggle below it switches to the SOI composite
    (ALEX: DD+DA → AA → E/S).
  - The trace plot (raw panel) has intensity, E/S and width-vs-time plots on one time axis, plus ROI
    thumbnails (async, with staleness guards). It uses the whole panel (`setupPlot(cv,true,null)`):
    `.plot-tall` (min-height 480 px) and, for a tall frame, `aspect-ratio:1` while it's shown
    (`setRawPlot()` removes both); a wide panel (W/H ≥ 1.25) puts the thumbnails in a column right
    of the plots, else in a strip under the E/S plot. The x zoom/pan handlers read the plot range
    from `_smfretTraceGeom`. Intensities are `(raw − camoffset)·gain` on every path (fits and
    aperture), so the axis unit comes from the gain recorded on the traces (`smfretTraceUnit()`:
    photons, or ADU at gain 1; saved as `gain_photons_per_adu`/`intensity_unit`). **Plot traces** (`plotSmfretTraces()`) re-shows
    the in-memory traces; saved trace JSON loads via **Load data**. Save/load round-trips
    sigma arrays and ALEX parity.

- **segmodel** (learned cell segmentation; design `docs/design/live-segmentation.md`, code map
  `docs/SEGMENTATION_DEV.md`, user view `docs/DOCUMENTATION.md` §2) — a model is one checksummed
  safetensors file of contract 1 or 2 (`SEG_CONTRACTS`; `parseSegModel()`, refusals in `segRefusal()`) holding a
  graph of operations, its weights, a post-processing id (`distance-watershed` or `flow-tracking`) and an out-of-range reference; the app runs it with its own
  interpreter and never executes code from the file. DOM-free; `segmentWithModelCore()` is the one
  entry point. `segModels` (≤ 4) is the registry; **Remember loaded models** keeps the files in
  IndexedDB `webSMLM-segmodels`; `SEG_MODELS_URL` points to the bundled model. `SEG_BUNDLED_MODELS` (a new bundled model is one more
  entry) lists the files of `models/segmentation/`; `syncSegMethodOptions()` draws one small Download button per file in
  `#segBundledRow` (under Load model) while the page comes from http(s) (`segBundledAvailable()`; a `file://` page cannot
  fetch, shows no button and keeps the link and the disabled placeholder) and no loaded or remembered model has that
  `fileName`. **Never a Segmentation method entry**: picking a method, a settings file or `selectSegMethod()` must not make a
  request. The click runs `loadBundledSegModel()`, the one function that fetches: it shows a `confirm()` naming the network
  request, the URL and its host and returns null with nothing requested when declined; accepted, it fetches
  `models/segmentation/<file>` relative to the page, then `loadSegModel()` as for Load model (all checks, self-test,
  remembered). That accepted request is the app's only own. Test: `tests/cpu/test-segmodel-ui.mjs` §5.
  - Contract 1: tiled = untiled bit for bit (`segTileHalo()`). Both contracts: `segConv2dCHW()` = `segConv2dCHWNaive()` bit for
    bit: never reorder bias → ci → ky → kx or sum in f32 (`tests/cpu/test-segmodel-conv-exact.mjs`).
  - **Contract 2** (design `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §4, file format in `docs/DOCUMENTATION.md` §2, code
    map in `docs/SEGMENTATION_DEV.md`) adds the ops `instance_norm`, `add`, `mul`, `attn` (attention in a window) and `tattn`
    (attention over the frames of a clip), `input.frames`, an op's `scope` and `tiling`. It has none of contract 1's size limits (R0, R13, R13c,
    256 ops, 4096 channels, level 6); memory (R13m/R13w) and level 16 bound it. It is a branch beside contract 1, whose files must
    keep their exact outputs, refusals and limits (the regression oracle below). Rules:
    - **No silent fall-through where a graph is checked or run.** `segCompileGraph()`, `segForwardTile()`, `segGpuCacheFor()`,
      `segGpuEncodeTile()`, `segTileHalo()` (contract-1 graphs only) and the kit's `run_graph`, `proxy32.forward`, `fold_bn`,
      `mac_per_px` and `receptive_halo` throw on an op they do not know; the kit's `check_modules` refuses an unknown module, so an op without a
      module of its own passes it. The helpers that size, pack or pick kernels skip an unknown op instead
      (`segAttnScratchMax()`, `segConvScratchLen()`, `segWeightSpans()`, `segGpuPipelines()`), so a new op forgotten there raises no error of its own:
      an attention scratch that is too small only gives NaN (a conv allocates its own when `scr.pad` is too short). Work through the whole
      checklist "Adding an op" in `docs/SEGMENTATION_DEV.md`.
    - **The tile belongs to the model.** `instance_norm` and `attn` take statistics over a tile, so every device runs the file's
      `canonical_tile` and `halo` (`segCanonicalPlan()`). Too little memory means fewer workers or a refusal, never a smaller tile.
      The hard limit on the CPU is `segCpuHardBudget()`: budget − max(used heap, resident − worker copies) − worker copies, because Chrome's
      heap figure includes the page's typed arrays but not the workers' memory; without a heap reading, budget − resident. On the GPU it is
      `SEG_GPU_HARD_ARENA_BYTES` (1 GiB); over it the CPU runs the same tiles. `halo` is used as given, so the kit must count every spatial
      stencil in it, the `radius` of a `tattn` included. The self-test must fit one canonical tile (R11).
    - **Frames.** `segTileClip()` is the one rule for a model of T frames on the CPU and the GPU: without a clip the image is the
      current frame and the only one available; an available frame that is not the tile's cin·EW·EH values long throws, an unavailable one is
      never read. `segmentWithModelCore()` takes one image, so Apply segmentation, live and `analyze()` run with the current frame only,
      which `loadSegModel()` and `analyze()` say in one `!!!` line per load or run (`segFramesCaveat()`), never per tile or live frame.
    - **Self-test.** It has no bound on its work, so `loadSegModel()` runs it after the other checks in a segmentation worker, with a log line. A
      newer session epoch drops the result and the model; the worker finishes its job.
    - **GPU limits**, each with its reason in the log and the CPU as fallback: one op's weights over one buffer (`segGpuWeightPlan()` spreads whole ops over
      several), an attention head of more than `SEG_GPU_MAX_HEAD_DIM` (128) channels, a `tattn` over more than `SEG_GPU_MAX_FRAMES` (32, the
      bits of its availability mask).
    - The attention kernels sum with Kahan compensation, since a plain f32 sum over a large flat window misses the 1e-4 tolerance;
      `WGSL_SEG_INORM` does too, and takes every value relative to the channel's first pixel, so that a constant channel gives
      exactly act(β). Never simplify either away.
    - Tests: `tests/cpu/test-segmodel-c2.mjs`, `tests/gpu/test-segmodel-c2-gpu.mjs`; gates in `docs/superpowers/notes/p2-gates.md`.
  - The training kit slices pure functions out of `webSMLM.html` by name (`APP_FUNCTIONS` in
    `tools/segmodel/node/websmlm-bridge.mjs`): keep them pure, never rename, split or port them.
  - **Post-processing ids** (`segCheckPostprocess()`; `segmentWithModelCore()` branches on `postprocess.id`).
    `distance-watershed`: outputs `foreground`, `distance`. `flow-tracking`: a file (of either contract) whose graph also has the outputs
    `flow_y` and `flow_x` (the kit's `[model] heads = "fg-dist-flow"`, `OUTPUT_NAMES` in `train/model.py`), in network units =
    `SEG_FLOW_SCALE` (5) × the unit flow, y down, x right, pointing at the cell centre. `segPostFlowTracking(fg, dist, flowY, flowX, w, h,
    {fgThreshold, hMin, minAreaPx, iters, minSinkCount, sinkDistMin})` is pure, in `APP_FUNCTIONS` (with `SEG_FLOW_SCALE`) and
    stringified into `segWorkerSource()` like `segPostDistanceWatershed()`: every foreground pixel follows the bilinearly interpolated
    flow for `iters` steps (it freezes below 1e-3), end points are histogrammed, sinks are histogram peaks above `min_sink_count`
    (Cellpose 4.2.1.1's rules, BSD-3 notice in the head banner), the distance map guards them (`sink_dist_min`; `h_min` merges sinks as
    the seed dynamics do), edge pixels take a neighbour's label, then the area filter. Doubles, fixed raster order, no randomness:
    identical labels on every machine and thread. File parameters: `fg_threshold`, `h_min`, `min_area_um2`, `iters` (1–2000),
    `min_sink_count` (1–10000), `sink_dist_min` (0–1); the sidebar keeps Foreground threshold and Seed dynamics, the other four are file
    values. Such a core returns `maps:{fg, dist, flowY, flowX}` (`segModelMapCache`; a live entry counts 16 B/px); the post worker takes
    a `segFlow` message (`segPostRun()` sends it for a job that carries `flowY`). Refusals: R10 lists both ids, R10p names the id whose
    parameter is unknown, R10o names a missing output. Tests: `tests/cpu/test-segmodel-flow-tracking.mjs`,
    `tests/cpu/test-segmodel-flow-model.mjs`, and `tests/cpu/test-segmodel-flow-e2e.mjs` (trains a 200-step model with the kit, so it
    joins only `--everything`; plumbing and determinism, never mask quality).
  - **Regression oracle** (`tests/cpu/test-segmodel-regression.mjs`, `tests/fixtures/segmodel/regression-oracle.json`): the SHA-256 of
    the maps and labels of the bundled 2.0.0 and the tiny fixtures on three generated images; a page change that moves a contract-1
    model's output by one bit fails it. `--record` rewrites it, only for a deliberate change of what such a model outputs.
  - **Flow targets** (kit `train/flows.py`: `masks_to_flows_ref`, the batched on-device `flows_batch`, `FLOW_TARGET_SCALE` 5, computed after
    augmentation): a port of Cellpose 4.2.1.1 `masks_to_flows_gpu` (BSD-3, notice in the file) with **one deliberate difference**: the
    gradient reads only the instance's own heat, a neighbour in another instance or the background counts 0 (the paper's per-mask
    definition). Cellpose 4.2.1.1 reads the whole-image heat, which at a contact points a large share of a dense colony's pixels into
    the neighbouring cell (gate G1b fails with it; numbers in `CHANGELOG.md`); never restore it. Tests `tools/segmodel/tests/test_flows.py`
    (every pixel away from contacts matches Cellpose to 1e-4 when `cellpose==4.2.1.1` is installed) and `test_flow_roundtrip.py` (the oracle round
    trip); evidence in `docs/superpowers/notes/cellpose-flows-verification.md`.
  - **Missing pixels are NaN in a segmentation source**: `segMarkBadEdges()` sets an outermost camera row/column that does not
    belong to the image (`segBadEdges()`) to NaN in a copy, on every path (loaded source, Data projection `segSource.img`, live
    frame, `analyze()`); the movie and the projection as recorded (`segSource.raw`, which **Fix bead x,y** detects in) stay. NaN
    is drawn blank, is no cell, and gets the median only for the calculation (`segFillMissing()`): a black or white line there
    makes a false cell. Code that reads a source image must expect NaN. Test: `tests/cpu/test-seg-bad-edge.mjs`.
  - Refusals are logged verbatim with `!!!`, other failures as `!!! Segmentation model failed: <reason>`;
    header text is shown only via `textContent`.
  - **GPU or CPU is never silent**: `segNetwork()` (runStage's `segModel` stage) logs one `!!! … Use GPU acceleration is on,
    but <why> — segmenting on the CPU …` line *before* a CPU run starts. `why` comes from `segGpuEligibility()`
    (`initGpuEngine().reason` for no WebGPU / no adapter / init failure / device loss; the buffer limits; an attention op the kernels
    cannot hold); a failed self-test and a graph shape the GPU cannot run already log their own line and are not said twice. `onPath(text)` ("GPU (adapter)", "CPU — why") feeds the
    busy panel: `segBusyStart()` shows `#segBusy` (fixed, bottom of the window) only for a run still going after
    `SEG_BUSY_DELAY_MS` (700), one-shot and live demand runs, never prefetch or headless. WebGPU offers one adapter, so
    "best GPU" is `powerPreference:'high-performance'` and nothing more. Test: `tests/cpu/test-segmodel-cpu.mjs` §19.
  - The Foreground threshold / Seed dynamics (distance) placeholders are the bare model value (`0.50`): the 68 px field has ~49 px
    of text room and any prefix is cut off. `tests/cpu/test-segmodel-ui.mjs` measures that the text fits.

- **spt** ("(Advanced) Single-particle tracking") — trackpy-inspired linking (`linkTracks()`:
  per-frame bipartite components via union-find, Hungarian assignment, greedy above
  `HUNGARIAN_MAX`=120; a track left without a link costs search range², as in Crocker & Grier and trackpy: without that cost
  a crowded field gets many wrong links; candidates come from a hashed grid one search range wide), D per track `= MSD/(4·frametime) − e·locError²/frametime` (e = mean of 1/frames per step, < 1 with gaps) from 1-step
  displacements (as the authors' sptPALM-Python pipeline), MSD cached so frametime/locError rescale
  without re-linking; ensemble MSD-vs-lag plot. `D_coeff` always belongs to the last Track: `withTrackD()` clears it
  where a loc's track has none. `applySptD()` (`recomputeSptD()` for a changed setting) rescales D and brings table, filters, track table
  and overlay along; Pixel size changed after Track: `followPixelSizeAfterTrack()`. A tracking plot without data draws `drawSptNoData()`, never
  nothing. Tests: `tests/cpu/test-track-again.mjs`, `tests/cpu/test-track-known-answer.mjs`, `tests/cpu/test-track-follows.mjs`.
  - `lastResult.tracking` (`trackingInfo()`) says how the present tracks were linked, never the current settings; it is restored from an `.hdf5` and cleared by
    `clearTrackState()`. `tracksPerCell()` reads it. Track over the whole field while a mask is there logs a `!!!` with `tracksAcrossCells()`.
  - **Colour tracks/graphs by mean D** (`sptTracksColorByD`) and **Colour map (tracking)** (`sptLut`): `sptDColors()` is the one D
    scale (log10 over D plot min/max, ends held) for the tracks overlay, the D histogram's bars (`histData.logX`: x is
    log10, labels the value) and the MSD dots; `refreshTrackColors()` repaints. The reconstruction itself is never coloured by
    D: a second switch for that was confusing. Test: `tests/cpu/test-track-colors.mjs`.
  - Tracks overlay: line width = `view.zoom` (one srFull pixel, never `mag·view.zoom`), clamped;
    the % sample draws once per track id over the full list (stable subsets).
  - **Cell number of every loc** (`cell_id` = the mask's label (> 0), −1 = none as in `track_id`, and `cell_area`; `syncCellIds()`/`markCells()`):
    written when something reads it (table, filters, exports, track data), never by whatever changes the mask or the locs, so
    **a new reader calls `syncCellIds()` first**. A changed mask, limits or positions (`pcForgetIndex()` resets the marks)
    calls `refreshCellIds()`, which applies committed `cell_id` filters again. After a per-cell Track the numbers stay as linked;
    without a mask a file's own stay. The live per-frame mask numbers nothing. One mask per movie: lineage or generation would
    be new columns, not another meaning of `cell_id`. Test: `tests/cpu/test-cell-column.mjs`.
  - **Per-cell tracking** (`linkTracksPerCell()`, `segLabels` passed in, headless-safe). A mask stays in
    its own camera-pixel coordinates (`segIndexForLoc()` floors `x + LOC_PX_EDGE`): never stretch it to
    the CSV bounds or the canvas, never edit its labels to fit the localizations. Min./Max. cell area is
    one rule with **Exclude cells at the border** (`segExcludeBorder`, default on: a cell cut by the image border, `segBorderIds()`,
    has no true length or area; a blank outermost line moves the border inwards, `segImageBounds()`): `segCellPasses()`, for
    tracking and every overlay (what is shown is what Track tracks; test `tests/cpu/test-seg-border-cells.mjs`); a
    limits change repaints and recounts, never re-segments.
  - **Watershed**: a 2D port of Fiji Interactive-H-Watershed (`hWatershedLabels()`; BSD-3-Clause notice
    in the head banner). **Load source image** takes priority over the Data projection (a stack is
    averaged into its projection, `segSourceProjection()`, shown on the left with a `!!! Caution` log
    line, and that average is the source from then on; `analyze()` does the same); an imported
    mask overrides the watershed until a watershed control changes; `clearSegmentationForNewData()`
    drops source and mask on new data, except that a movie or localization-file load first carries a loaded source image, the
    mask made from it or an imported mask (same pixel size) over to the new data (`segLoadCarry()`/`segLoadRestore()`).
  - **Sidebar**: its own section, **(Advanced) Segmentation - Bacteria** (`segBox`, above `sptBox`; the code stays in MODULE: spt):
    the load buttons first, the method menu, **Remember loaded models** (shown only with a loaded or remembered model), then the
    method's own rows indented (padding-left:40px), then what every method has: Invert intensity, Min./Max. cell area, Exclude cells at the border.
    The **Apply segmentation** button (`applySegmentationNow()`, greyed out with nothing to segment, `segApplyPossible()`)
    switches the segmentation on; that state is the hidden checkbox `applySegmentation` (every reader and the tests use it;
    new data clears it, a loaded mask sets it without a run). Once on, a changed setting segments again. **Apply
    segmentation to filter tracks** (`segFilterTracks`, default off, first row of `sptBox`; `segFiltersTracks()`) is what
    Track reads to track per cell: ticking it opens `segBox`, and Track stays greyed out until a mask
    exists. Headless, giving a
    segmentation file or model is what makes `analyze()` track per cell. **Load model…** is the method menu's last entry (`SEG_LOAD_MODEL_OPTION`,
    `pickSegModelFile()`: the menu keeps the previous method; never a `segMethod` value, `segMethodAvailable()` refuses it).
  - **Segmentation method** (`segMethod`: `watershed`, `model:<key>`, or `saved:<key>` for a remembered
    model): anything not `'watershed'` goes to `segmentWithModel()`, never to a silent watershed run.
    What is segmented is one rule (`runAutoSegmentation()`, `segLiveWanted()`): a source image, else
    the Data projection (Watershed) or, for a model, the one frame of one-frame data or, for a movie,
    the frame shown, live while **Live segmentation (movies)** (`segLiveEnabled`, default on) is ticked, else the Data
    projection once. The live mask is a raw-panel display layer, never committed through
    `acceptSegmentation()`. Status goes to the log once per change (`segLogStatus()`); a model's
    post-processing is "cell splitting", never "watershed". `analyze()` has no live mode.
  - **SR panel button** (`srSegOverlayBtn`, `cycleSrSegOverlay()`): reconstruction → segmentation (`srSegOverlayOn`) →
    overlay (`srSourceOverlayOn`: the source image, a loaded one else the Data projection, under the localizations — Show
    image's hold view kept on) → reconstruction; the overlay step only when `srSourceOverlayPossible()`, and wherever it can't
    draw it draws as the segmentation step (`srSegLayerOn()`). Test: `tests/cpu/test-seg-source-rule.mjs`.
  - Details (crop, caches, texts, live scheduling): `docs/SEGMENTATION_DEV.md`.

- **pipeline** — Localize, drift and calibration are each a DOM-free `*Core(config, stack, hooks)`
  plus a thin interactive wrapper; `analyze()` calls the cores directly. New analysis logic belongs
  in a core when it should work headlessly. See `docs/DOCUMENTATION.md` §8.
  - `runCore()`'s `checkLocsMemory()` warns, then **stops** the Run (keeping partial locs) at a
    calculated reserve: budget − the following render − in-flight worker frame batches − the stack
    cache. It works through a shadowed `shouldStop`, so every existing stop check applies (also
    headlessly). Called wherever a Run reports progress and after each GPU fit batch.
  - A worker that fails during a Run ends it with the error (`runPoolBatches()`, `withPool()`), and the next Run starts a
    fresh pool.
  - An error in the frame loop carries what was found (`err.partial`, sorted by frame): `run()` shows it with
    `lastResult.incomplete` and says so (also when it is saved); `analyze()` fails. `run()` checks its refusals (no movie, no
    calibration) before it clears anything, and Pixel size and Magnification are read live, so a change during a Run applies.
    Test: `tests/gpu/test-run-guards.mjs`.
  - Never `delete` a property from hot, large loc arrays (V8 dictionary mode ~doubles memory); set
    `undefined`.
  - Raw preview during GPU-fit runs keeps a small ring of recent frames, each collecting its fits as they arrive,
    and shows the newest one whose fits are back.
  - Reconstruction previews (Run and live streaming) are paced by `previewPacer()`: at least `srPreviewMs` apart, or 3 × the fastest
    of the last three. How long one takes includes waiting behind the Run, so never pace by a single preview. Whatever runs per
    preview on the main thread must not grow with the locs (`zRange()` samples there). Test: `tests/cpu/test-sr-preview.mjs`.
  - `_sessionEpoch`: every long action captures `myEpoch = newEpoch()` and checks
    `staleEpoch(myEpoch)` before later writes (especially after an await).
  - **Buttons**: `BUTTON_RULES` (next to `newEpoch()`; button id → why it can't be used now, `''` when it can) is the only
    place that decides whether an action button is enabled. `syncButtons()` applies it and puts the reason in front of the
    tooltip. **Never set `.disabled` on a ruled button**: change the state the rule reads and call `syncButtons()` (or one of
    the chokepoints that do). A new action button is one entry. A long action holds `const busy=busyStart(label,
    {stop, load})` and calls `busyEnd(busy)` in its `finally` (not epoch-guarded): meanwhile only Stop (with `stop:true`), the
    `BTN_ALWAYS` buttons and those without a rule stay usable; with `load:true` Load data does too. Settings are not
    dimmed. `clearPairingState()`/`clearTrackState()`/`clearSmfretState()` drop those results wherever localizations are replaced. Test:
    `tests/cpu/test-button-states.mjs`.
  - Log: `log()` prose is marked `// ` (or `# ` in CLI style) and wrapped at 80 columns
    (`wrapCommentLine()`); multi-line messages use one `onLog()` with `"\n"` and a 2-space indent.
    `logCmd(config, jsOverride)` logs runnable commands (`jsOverride` for actions whose `analyze()`
    form would do more, e.g. `applyCropToRaw(...)`); `overrideWithFields()` puts the `$('id').value=`
    assignments on one line and the call on the next. Consecutive commands sit on adjacent lines.
  - Log messages, using exact sidebar names ("Load data", "movie", "Calibrate"), one sentence plus a
    remedy: refused `!!! <Button>: <what's missing> — <how to fix it>`; failed
    `!!! <Button> failed: <reason>`; warning (ran, with a caveat) `!!! <caveat and what to do>`; info
    has no marker; headless `throw new Error('analyze(): …')`. `appendLogText()` puts every `!!!` in a
    bold `.logwarn` span (`--danger`, the Stop button's red); `textContent` stays the plain log
    (live streaming's `quietLog` forwards only `!!!` lines). UI text outside the log (table filter
    errors, pop-ups) keeps ⚠.
  - The log terminal (`#logTerminal`, ≥ 2 lines tall) runs statements via direct `eval()`
    (`runTerminalStatement()`), with ↑/↓ history (navigates while a recalled entry is unedited).
    `resolveTerminalConfig()` backfills omitted PARAMS from live values and resolves filename strings
    to registered Files; `applyHeadlessResultToSession()` pushes an `analyze()` result into the page.
  - **Load data** (`loadFiles()`): movie, CSV, or JSON routed by its `format` field
    (`loadJsonFile()`: smFRET traces, settings, calibration; older files by their keys). A segmentation
    model (`isSegModelFile()`, or any `*.safetensors` name) goes to `loadSegModel()` before
    `loadMovieFiles()`; a selection that mixes a model with other files is
    refused, several models load the first. The current data and results are cleared only once the new file has been read,
    so an unreadable file changes nothing.
  - **Drag-and-drop loading** (`DROP_TARGETS`, `dnd*()`, window-level drag listeners, file drags only): each
    Load button in the table is a target while enabled and visible (`dndLiveTargets()`: `elementFromPoint()` at its
    centre); a drop sets the target's hidden input's `files` and fires `change`, so the picker's handler runs. A new
    Load button is one table row (and `openFileDialog()`). Every file drag is cancelled, so a missed drop never replaces the page. Test:
    `tests/io/test-drag-drop.mjs`.
  - `registerTerminalFile(f, {asDefault=true})` sets `_lastTerminalFile`, the terminal's fallback
    `config.file`, only when `asDefault`; model, segmentation-source and mask files register with
    `asDefault:false` so a recalled `analyze({…})` still loads the movie, and `resolveTerminalConfig()` does
    the same for `segmentationFile`, `segmentationModel` and `segmentationSource`.
  - Headless segmentation: `analyze({segmentationModel, segmentationSource})` (both required, not with
    `segmentationFile`; headless never computes a Data projection) runs `segmentWithModelCore()` on a model
    object local to the call (never the registry, the mask or the log of the page), returns
    `result.segmentation` and feeds per-cell tracking; the CLI's `--segmentationModel`/`--segmentationSource`
    upload through two hidden inputs, and `segmentation.tif` (uint16, ≤ 65,535 cells) streams through
    `onRecord` as the binary record kind `segtif` (`onRecordBlob()`).
  - Hotkeys (`wireHotkeys()`, matched by `e.code`): Alt+1..0 action buttons, Alt+Shift+1..0
    module sections in sidebar order (`HOTKEY_SECTIONS`: Localisation, Rendering, Drift, Memory, Gain/offset/3D
    calibration, Simulation, sSMLM, smFRET, Segmentation, SPT — reorder it with any section move), Alt+T terminal,
    Alt+P/F/S pixel size, frame time, panel layout (any Shift state).
  - `makeNavigator()` handles pan/zoom; click tools check `wasDrag()` so a pan doesn't plant points.
  - Mem readout (`updateMemReadout()`, polled): webSMLM's estimate (movie cache, locs, render, PSF kernel,
    loaded segmentation models with the workers' copies, the tile arenas of a segmentation going on, live segmentation cache), plus real heap/device RAM where
    the browser exposes them (not Safari). `maybeShowMemWarning()`: one pop-up per page load on
    constrained devices.
  - Open issue: a zoomed crop view sometimes reverts, cause unknown; `refitCanvases()` logs a temporary
    diagnostic naming the trigger when it discards a non-fit view. Remove once explained.

- **assistant** — `wireAssistant()` connects a tab-local panel. Offline search indexes authored hints, the
  Quick guide, parameter labels and a compressed reference (manual sections 2–8). Regenerate with
  `node tools/sync_assistant_guide.mjs` after reference changes. Use `--check` to verify it.
  `aiFrameSample()` runs on a bounded crop. `aiDriftStudy()` checks AIM on held-out points.
  `aiLiveFrame()` distinguishes the displayed raw frame from the newest retained frame.
  Live detection changes take effect at chunk boundaries. `aiLiveConfigAt()` resolves the historical
  detector for scrub-back. `aiLiveSimulation()` uses scoped parameters, separate ground truth and the
  existing simulator without taking over the acquisition. Live measurements use retained pixels or
  a fixed prefix of the localization table. Model requests require a selected
  endpoint and a user action. Send, Enter and Save & send dispatch the draft once. `aiIntent()` recognizes
  direct user commands before any model request. The device paths in `aiBridge()` are never in AI_OBSERVE.
  Render model Markdown and MathML with DOM nodes. Keep images and local transcript entries out of model
  history. `aiAnalysisContext()` reports registry values, working controls, measured results, diagnostic
  categories and resource estimates. `aiCapture()` captures both panels and raw samples at send time.
  Analysis and image sharing default on with separate opt-outs. No automatic network work per frame.
  `aiParsePlan()` accepts named analysis tools and typed settings after confirmed completion only.
  `aiReadChatStream()` reads SSE and `aiReplyStream()` renders public output from HTTP or the 0.4.2
  WebSocket bridge. Discard private reasoning. Stop cancels the active job and suppresses late replies.
  `aiArchive` stores typed records and PNGs in IndexedDB. Reopen without replaying actions. Export
  as inert standalone HTML with `aiExportChat()`. Only matching model exchanges resume in context.
  Auto-run defaults on with sharing and persists in Model settings. It permits two action rounds
  and a final assessment per question. Check the dataset and
  settings before acting, allow new chunks from the same session and invalidate proposals on Clear.
  OpenAI-compatible endpoints accept HTTP on loopback or HTTPS. Validate edits and reset credentials
  on destination changes. Back discards
  edits and preserves the committed destination. OpenRouter uses browser PKCE with a callback on
  HTTPS or localhost and a one-time authorization code on file URLs. Keep its key
  in memory, restrict it to OpenRouter, and forget it on Disconnect. Model listing during sign-in
  never sends the draft. ChatGPT plan access uses the Micro-Manager
  Streaming 0.4.2 listener at `/synapse/chatgpt` on a remembered loopback address, initially the
  Live streaming host and port. The 0.4.0 bridge accepts text only.
  Keep this socket separate from frame broadcasts, acknowledgements and hardware control.
  Require a matching approval number in Micro-Manager. The plugin owns the temporary
  HTTP callback on 127.0.0.1, token exchange and model requests. Keep tokens in JVM
  memory, registration metadata in Java Preferences and session ownership on one socket.
  Keep actions in the allowlist. Never route replies to the terminal or send file names, raw logs,
  credentials or imported text. Vision requests use up to six PNGs. Auto-run can send bounded pixel,
  localization and time-trace samples. Start Micro-Manager and the streaming plugin separately.
  Synapse uses a standalone loopback socket for instrument requests if there is no stream.
  Never route a model response to `aiScopeIntent()`.
  The Java plugin reads device roles via MMOptics. Synapse owns bounded focus and exposure decisions,
  rechecks the device and verifies measurements before proceeding. Exercise the pure Java fake devices
  with OperatorControlTest and SynapseTest. Exercise the plugin connection with
  ChatGptBridgeTest, ChatGptAuthTest and ChatGptApiTest. Exercise the browser paths with
  `tests/io/test-assistant.mjs`, `tests/io/test-assistant-chatgpt.mjs` and
  `tests/io/test-assistant-openrouter.mjs` using synthetic inputs and simulated providers.
  `tests/io/test-assistant-plugin.mjs` tests the real download and a simulated installation folder.
  Run `tests/io/test-assistant-context.mjs`, `test-assistant-live.mjs` and `test-assistant-tools.mjs`
  for scientific state, concurrent acquisition, isolation and review/automation.

- **liveStreaming** (`window.webSMLM.liveStream`, experimental) — chunks from a Micro-Manager bridge
  (`tools/webSMLM-livestream-bridge.mjs` via `#liveStreamChunkInput`, or an opt-in outbound
  WebSocket) are each localized by `runCore()` and appended; the first chunk arms a session, the
  top-level Stop ends it. No FTM. New table filters and crops are refused while streaming. With Render as =
  Point cloud the render cadence updates only the point cloud (`rerender(true,false,true)`, see render); the
  idle and the final render make the bitmap.
  `liveStream.pushSourceImage(file?)` hands a source image to `loadSegmentationSource()` (segmented
  once per source, never per chunk). With the segmentation on, Live segmentation ticked, a model and no source image, the
  newest streamed frame is segmented live (`segLiveSrc()`: the session's ring of frames; newest wins).
  Details: `docs/SEGMENTATION_DEV.md`.

- **Simulated live experiment** (`tests/livestream/sim-experiment.mjs`, dashboard
  `live:sim-experiment[:watch]`): a seeded movie of growing, dividing rods (the kit's `timelapse`) is
  streamed in by a mock Micro-Manager and segmented live or per pushed source image; `auto` scores
  every frame against the ground truth. The bands in `sim-experiment-bands.json` are never tuned.
  Details: `docs/SEGMENTATION_DEV.md`.

- **Set up** (`tests/lib/mm-setup.mjs`, Diagnostics button, `npm --prefix tools run setup:mm`; installs on
  Windows only) installs the simulated microscope's prerequisites after the user accepts a plan. Rules:
  nothing is written before the answer and the plan is checked again after it; who may serve a download
  is `TRUST` in the code, never the manifest, while address, size and sha256 are pinned in
  `tools/setup-manifest.json`; a sample movie is made on the user's machine, never bundled or downloaded.
  Details: `docs/SEGMENTATION_DEV.md`.

- **table** — "View data/filtering": column-oriented (`tableColumnInfo()`, `tableColumnValue()`,
  `tableRowFromLoc()` only for the ≤ `TABLE_CAP` shown rows; `topKSorted()` instead of full sorts), so
  10M+ locs stay workable. Filters are `(L, i) => bool`; `parseFilter(str, cols, valueOf)` is shared
  with the track table and takes column names in any case. The SR crop tool pushes an x/y clause into the same `_tableFilters`.
  `tempClustering(XY|Z|Memory)` clauses change the base row set (`clusterEvents()`,
  `getBaseLocs()`). Filters are logged as the full cumulative list; `tableFiltersCore()` replays them
  headlessly. `checkTableSize()` uses `TABLE_FILTER_ROW_BYTES` (32). `clearTableState()` empties
  and closes both tables (data, filters, rows, `renderLocs`); every action that discards or
  replaces the locs calls it (load, rotation, crop, simulation, Localize, pairing, tracking, CSV/
  headless load, streaming). Test: `tests/io/test-load-clears-state.mjs`. `commitSrCrop()` awaits the
  filtered render before zooming; the crop rectangle is drawn first, with a `tick()` so it paints.

## Simulation (MODULE: simulation — what "Simulate movie" does)

Demo/validation/teaching data, not a core analysis path, but everything **Compare to GT** relies
on. User walk-through: `docs/DOCUMENTATION.md` §2, "Simulation guide".

**Sidebar**: top level = Structure type, Frames to simulate (no maximum; `checkSimMovieSize()` counts frames and blinks and refuses over the
memory budget — half of it on a memory-constrained device, `SIM_MOVIE_CONSTRAINED_SHARE` — and warns from 1 GB, naming the TIFF size), Emitter density preset, Physics detail preset,
then a 2×3 `.btnrow` (`simToolsRow`: Preview PSF, Calib. 3D stack, Load/Save ground truth, View ground truth,
Compare to GT — disabled, never hidden, when unavailable); sub-groups Sample (incl.
Move view below Focus height, microtubules only) / Fluorophore / Background / Camera / Point spread
function / Ground-truth comparison (headers upper case, accent triangle). Rarely changed settings sit
in their own sub-group below a plain `.simsec` divider line (Sample, Background, Camera, Point spread
function; the last also has a right-aligned "Performance" divider; `advPsfHead`/`advPerfHead` show
with the Zernike model). "more info…" (`.infobtn`) is right-aligned everywhere.
**Aberration preset** sits at the top level (between Frames and Emitter density), shown with the
Zernike model. Labels that
need a fixed break use `<span>…<br>…</span>`. Every `label.row` in `simBox` has a `title` hover tip — keep it that way.
A sidebar label and its PARAMS `label` are the same string; only fields that collide with an
analysis-side label carry a "Simulated" prefix. The PSF phase-mask rows are hidden
(`SHOW_PSF_PHASE_MASK=false`); their PARAMS and code path stay.

**Pipeline** (`runSimulation()` → `generateSynthetic()`), in order:
1. **Structure**: `buildStructure(structFov, structFov, zRange, rng)` dispatches on
   `simulation_structureType` — `microtubules` (default), `nup`, `filaments_ring`, `tiltedPlane`,
   `uniform3D`, `shell` — each returning `[x,y,z]` sites (camera px, nm). It always builds in 3D and
   flattens z to 0 when `simulation_3d` is off (default on, no sidebar control; settings JSON /
   `paramOverrides` only): don't reintroduce a separate 2D path. A new structure is one more case.
2. **Structure FOV**: `structFov` = `round(1.1·simulation_fov)` unless `simulation_structureFov` is
   explicitly overridden (no control), recentred by `(structFov−w)/2`, so drift brings structure in.
   Every out-of-frame consumer is bounds-safe. `dens`'s area is the structure's: density is a
   property of the sample.
3. **Labelling**: `simulation_labelEfficiency` is one seeded keep/drop over the sites, before blinking.
4. **Molecules** (`spawnMolecules()`): Poisson activation at `dens·area/(lifetime·meanBlinks)` —
   **`dens` must keep meaning mean emitters ON per µm² per frame under any kinetics**; ON ⇄ dark →
   bleached (`simulation_blinkBleachProb`, `simulation_offLifetime`), log-normal per-blink brightness
   (`simulation_photCV`). Illumination (`buildSimIllumination()`, **peak 1**, so `phot`/`simbg` are
   beam-centre values) is folded into `bright` once per emitter, which feeds both the frame and the
   truth's rate, so the two cannot disagree.
5. **Out-of-focus emitters** (`simulation_hazeRatio` > 0, Zernike only): a second blinking population
   from `max(zUsableNm,300)` to `simulation_hazeDepth`, through the ordinary kernel-stack splat;
   flagged `haze`, never scored.
6. **Background**: `simbg` stays the field **mean**; `buildSimBackgroundMap()` (cell ellipse + static
   haze, normalised to that mean) and `simBgScale()` (fade to a 30% floor) only reshape it; the
   illumination attenuates it without renormalising. Cell contrast is forced to 1 for
   `microtubules` (its ellipse is not the CellField's cells) and the field is disabled.
7. **Frames**: `simulateFramesParallel()` (sim pool) / `simulateFramesSerial()` / GPU
   (`runStage('simFrames', …)`), all through `splatSimFrame()` + `applySimCameraNoise()`.
8. **Camera** (one `cam` bundle from `readSimCameraModel()` through `simCtx`/`calibCtx`, both init
   messages and the GPU spec): sCMOS = Poisson → read noise (e⁻) → gain → fixed per-pixel offset map;
   EMCCD = QE + CIC → Poisson → `simNoiseGamma(n)` (scale 1) → read noise / EM gain. Both end in
   integer ADU clipped at 2^bits−1 (`simulation_bitDepth`), CPU and GPU alike.
   Simulate movie / Calib. 3D stack write the simulated camera into the Localisation Gain, Camera offset, Excess
   noise F² and Readout noise σ (`simulatedCameraSettings()`/`applySimulatedCameraSettings()`; `simMovie.camera`
   restores them for Show movie).
   **Show movie** (`showSimulatedMovie()`): `simMovie` (stack as generated + ground truth, set by
   Simulate movie, cleared only by the next one or a movie load, so Calib. 3D stack/crop can't lose
   it) is restored like a load (`clearAnalysisOutputs()` → `presentStack()`).
   **Save sim. movie** (`saveSimulatedMovie()`): `simSaved` (set by Simulate movie / Calib. 3D stack,
   cleared by `clearSimGroundTruth()`) → `encodeTiff16()` (MODULE: export: uncompressed 16-bit, ImageJ
   description + resolution, BigTIFF past 4 GB) and `buildGroundTruthCsv()` (per emitter-frame via
   `groundTruthByFrame()`, drift added). Test: `tests/io/test-save-sim-movie.mjs`. **Poisson∘Gamma has variance 2λ — that is the √2 excess noise**, not a fudge;
   scale 1 keeps `simulation_gain` meaning photons/ADU.
9. **Ground truth**: `groundTruthEvents` (per blink: x, y, z, times, photons, `moleculeId`, `haze`),
   `simTrueDrift` (nm), `groundTruthLocs` (non-haze blinks with a fixed 1 nm `lpx/lpy`, so View ground truth
   renders crisp points in every render mode). `runSimulation()` clears `zmin`/`zmax` (else GT depth
   colour inherits a previous dataset's range) and drops the truth when **Rotate movie** is set
   (truth is in unrotated coordinates).

**PSF** (`simulation_psfModel`, `'zernike'` default; `'gaussian'` = fixed σ = 1.3 px, no z):
- Gibson-Lanni pupil + Zernike (`PSF_NZERNIKE`=28, n≤6; a 15-value custom string is zero-padded)
  + optional phase mask (`pupilMaskPhase()`: double helix as the phase of a Gauss-Laguerre
  superposition along l=2p+1, Pavani & Piestun; `laguerreL`+`pupilMaskPhase` are in
  `psfWorkerSource()`'s list).
- **One evaluator: chirp-Z** (`computePsfPupilCartesianForZPlane()`, `computePsfIntensityPlaneFFT()`,
  `psfCzt1d()`), with everything z/row-independent hoisted (`psfCztPlan()`, `psfPupilPlan()`;
  bit-identical to unplanned). A 40-angle polar quadrature aliased beyond ~1.6 µm and
  dimmed every emitter ~17–20% on the 6 µm kernel: **don't reintroduce one** without an angular
  count that grows with the kernel radius. `tests/gpu/test-sim-gpu.mjs` pins the tail to Airy.
- GPU path `gpuPsfPlanes()` (same `useGpu` rule, falls back to the PSF pool): pupils composed on the
  CPU, the transform's defining sum as two dense matrix products (`WGSL_PSF_ROWS`/`WGSL_PSF_COLS`),
  ~1e-6 of peak from the CPU. The kernel cache key includes `useGpu`.
- `buildPsfKernelStack()`/`getOrBuildPsfKernelStack()` (cached) reports `zUsableNm` (single-valued
  width-ratio range; `psfUsableZRange()` fits planes with `gaussianFitElliptical()` on the PSF pool)
  and `psfZCramerRao()` (Fisher [x,y,N,bg,z], N and bg marginalised) — the PSF-agnostic yardstick
  (`zUsableNm` is meaningless for a double helix).
- Engineered presets `saddlePoint`/`extendedRange`/`extendedRangeStrong` stack astigmatism at
  j=5/13/25 (check with `psfIndexToNM`); **not called tetrapods** (no four-lobe shape).
- **3D placement = nearest kernel plane** (±½ z step; 2.9 nm RMS at 10 nm). A two-plane intensity
  blend is not a width interpolation: **don't reintroduce it** without a width-aware one.
- **Splat** (`splatZernikeEmitter()`, `simulation_psfInterp` nearest/linear/cubic(default)/fft): all
  os×os sub-cells of an emitter share one set of interpolation weights, so "interpolate each, then
  SUM" (sum: probability mass) = "sum each block once (`buildSummedKernel()`), interpolate once per
  camera pixel". `simSplatSetup()` computes indices/weights once, shared with the GPU packer; block
  sums are Float32; only planes an emitter uses are prepared (`prepareSimKernelPlanes()`, sparse).
- **Preview PSF** toggles (`previewPsf()`/`closePsfPreview()`): swaps the Frame slider for a z-plane
  slider and stashes the movie's contrast; any real frame draw, raw-panel plot or new stack leaves it.
  While shown it follows the PSF settings (`refreshPsfPreview()`: same z, zoom and contrast mode). Test:
  `tests/cpu/test-psf-preview.mjs`.

**GPU frames**: `WGSL_SIM_FRAMES` fuses splat and noise, one thread per (pixel, frame), gathering the
frame's emitters in list order (no atomics, the CPU's summation order); batches ≤ 64 MB, k+1 packed
before k is read back; `simulateFramesGpu()`/`simulateCalibFramesGpu()` over one `gpuSimFrames()`.
Taken whenever `useGpu` is on (no threshold); not for 'fft' placement or the Gaussian model.

**Randomness and the byte-identity rule.** Emitters/events: `mulberry32(simulation_seed)` (0 =
unseeded); background and haze each draw from their own seed-derived stream after all emitter draws,
so switching them on never moves an in-focus emitter. **Camera noise is counter-based**
(`makeSimNoiseRng()`: pcg4d over noise seed, frame, pixel, counter), so any worker, batch order or GPU
thread gives the same pixel; `simNoiseGauss`/`Poisson`/`Gamma` exist once in JS and are mirrored line
for line in `WGSL_SIM_NOISE_FNS` — change one, change both. New random draws go only in branches the
old defaults never enter (the original single-blink loop is kept beside the new one for that). With
Physics detail = Basic, every newer field at its old value (structure `filaments_ring`,
`simulation_3d=false`, 300 frames, `dens` 0.05, flat illumination, z range 1000) and
`paramOverrides.simulation_structureFov` = `simulation_fov`, a seeded movie is byte-identical to the
counter-noise baseline (build 2026-09-21b). Re-check with a pixel hash after touching any of it.

**Presets write parameters, never replace them** (`wirePreset()`): `simulation_realism` (Physics
detail: Basic/Realistic/Full), `simulation_densityPreset` and `validation_preset` push values into
ordinary controls; an edit that differs flips them to `custom`, so `paramValue()`/settings JSON/
`analyze()` never need to know presets exist.

**Structures.** Filaments (and a ring): one sine drives y and z (a z error looks like a y error), and 1-D
crowding inflates lateral spread ~50% — quote accuracy from `uniform3D`. NPC
(`buildNupAttachmentPoints()`/`displaceByLinker()`/`buildNupLocalPoints()`/`buildNupStructure()`):
Nup96-SNAP (Thevathasan et al. 2019; parametrised as in CIR4MICS, Wanninger et al. 2023): 8 corners
× 4 copies on a half-circle arc (`NUP_CORNER_ARC_ANGLES`) × 2 rings = 64 sites, linker displacement
uniform in volume, pore axis along z with a gentle curvature bowl; only `simulation_nup_count` has a
control (geometry via settings JSON/`paramOverrides`); uses the seeded stream. Microtubules:
`buildMicrotubuleStructure()` → `CellField.buildWindow()` (see **CellField**); Simulate movie runs it,
with `mtStartPosition()`, in a background worker (`buildStructureAsync()` →
`buildMicrotubuleStructureAsync()`, `getCellFieldWorker()`: the block's `workerSource()` + those two
functions; sites return as one transferred Float64Array and are rebuilt in chunks; identical sites,
test `tests/cpu/test-cellfield-worker.mjs`; main-thread fallback), clipped to
±`simulation_zRange` around `simulation_mt_focusZ`, consuming nothing from the movie's `mulberry32`
stream. `simulation_mt_seed` 0 (default) = random per movie (`resolveMtSeed()`, logged). `mtStartPosition()`
gives each seed a fixed start: origin if a 3×3 probe of 2 µm sub-windows hits dyes in ≥5/9, else the
first such of 16 candidates from `mulberry32(seed^const)` within ±500 µm (best otherwise); depends on
the cell-field seed + settings only, ~1 s/try, cached; origin-first keeps already-covered seeds (1249)
unchanged. `simulation_mt_x/_y` (no control) are an OFFSET from it, moved with `moveMtViewStep()` →
`moveMtView()` (+y down, logged); seed below the Sample section's divider.

**Save/Load ground truth** (`saveGroundTruth()`/`loadGroundTruth()`, also via `loadJsonFile()`): JSON format
`webSMLM-groundtruth`, `groundTruthEvents` column-wise + per-frame drift + `_movie` (size, frames, px, set where
the truth is made or loaded); lossless, so a reloaded truth scores identically. Load refuses a rotated/cropped or
differently sized movie.
**Around it**: `toggleGtLocalizations()` swaps `srFull` directly (stashing the previous one and its
title/info, since `lastResult` is null before a Localize) and mirrors `rerender()`'s depth-colour
logic (cached `_zr`, `srFull._zColor`) and keeps the view across the swap (`snapshotSrView()`/
`keepViewAfterSwap()`: a zoomed view keeps its field of view, scaled if the image sizes differ; a fit view
re-fits) but never changes Colour map or Colour by depth (z): with
depth present and depth colour off it logs a `!!!` warning instead. `runCalibrationSimulation()` renders a
bead z-stack (`generateCalibrationStack()`, focus on the centre frame by construction), resets via
`clearAnalysisOutputs()`/`presentStack()`, and writes `calStep`/`calRef`; it is not rotated.
Simulate movie logs every non-default `simulation_*` field with `runSimulation()` so a recalled
command reproduces the movie. There is no headless generator (`analyze()` can only `scoreVsTruth`).

## Browser support

Chrome/Edge, Firefox (release and ESR) and Safari are supported; nothing beyond baseline web APIs is required.
Optional capabilities degrade, never block: no WebGPU → CPU path, no File System Access picker → direct download,
no usable Web Worker → main thread, a `DecompressionStream` that rejects `deflate-raw` → the bundled pako.
**Banner vs Log**: a capability that is merely absent on some browsers (picker, WebGPU) goes to the Log only; a
feature that failed and degraded (workers, GPU device loss) also shows the dismissible `#compatNotice` banner
(`showCapabilityNotice()`). A newer web API must be feature-detected with a fallback. Cross-browser
checks: `node tests/run-suite.mjs --browser=firefox|webkit …` (or `WEBSMLM_BROWSER`; dashboard scripts `browsers:test:firefox|webkit`) (Playwright's Firefox/WebKit; neither has WebGPU here, so GPU
kernels skip) and `tests/harness/test-native-firefox.mjs` (release Firefox/ESR via WebDriver BiDi, Node 22+, see `tests/README.md`).

## Web Worker gotcha (read before touching detect/fit/workers)

Workers are built from the main thread's own functions (`workerSource()` stringifies them), so the
numerics exist once. Consequences:

- A worker has a fresh global scope: module-level state a stringified function reads must be
  re-declared in `WORKER_PRELUDE` (a runtime check lists `missing` names; otherwise the worker throws
  and the app silently runs single-threaded). The render worker has its own `RENDER_WORKER_PRELUDE`.
- Every helper a stringified function calls must be in the `workerSource()` body.
  `fft1d()` needs its radix-4 helpers and per-N cache: include `fftWorkerSource()`, never
  `fft1d.toString()` alone (the sim and PSF pools do).
- One pool, several message types (frame batches, FTM preview, FTM chunk, GPU detect), branched on a
  `d.<flag>`. A worker has one `onmessage`, not a queue: never put two job types on the pool at once
  (hence FTM's barrier phases). **A job on the detect/fit pool runs inside `withPool()`**, which gives it the pool to
  itself and drops the pool when the job fails; the FTM view's preview corrects its frame on the main thread while a
  Run has the pool. Frame batches go through `runPoolBatches()` (Localize, simulator): any error, also a message that
  can't be sent, ends the job instead of leaving it waiting. Test: `tests/gpu/test-worker-jobs.mjs`.
- The worker source is a template literal: no backticks in comments inside it.
- The same holds one layer up for **explicit field lists across a postMessage**: the PSF worker and
  `buildPsfPlanesParallel()` spell the optical parameters out by hand (not `cfg`), so a new PSF
  parameter goes on both ends or pooled kernels silently ignore it (identical z-CRLB across
  mask settings is the tell). Same for
  `simCtx`/`calibCtx` and for the helper lists of `simWorkerSource()`/`psfWorkerSource()` (a missing
  noise, mask or FFT helper kills the pool with a ReferenceError). When a physics result says a
  setting "does nothing", first check the setting reached the model.

## Left/right panel plot pattern

The raw (left) canvas doubles as a plot surface: set `rawFull=null; rawIsPlot=true; rawPlotName=…`,
draw on `$('raw')`, set `_replotRaw`, call `syncSaveImg()`. SR-panel plots (calibration, E/S) use
`srIsPlot`/`_replotSr` and `srTitle` identifies them. Returning to a frame/reconstruction
(`drawRawView`/`drawView`) must clear plot-only overlay state. A change that redraws a panel must
replot a plot rather than blank it (e.g. the Pixel size handler).

A panel with nothing to show is drawn by `drawEmptyPanel()` (plot background and one line of text, `emptyPanelText()`; no text
during a long action), never cleared or left black: call `drawRawView()`/`drawView()` after dropping the content;
`refreshEmptyPanels()` runs on `busyEnd()`, a theme change and a resize. It is screen content only: `rawFull`/`srFull` stay null.
Loaded images keep their black background. Test: `tests/cpu/test-empty-panels.mjs`.

## Live preview (real-time detect/fit on the scrubbed frame)

`showFrame()` re-detects/re-fits the scrubbed frame. **Real-time update** checked: live UI values,
throwaway. Unchecked: replays the last Run's (or Calibration's) `det` bundle. A new detection/fit
setting must be added to the live-preview listener array (search `.forEach(id=>{` near the
settings-JSON code).

## UI conventions and CSS gotchas

- Every module header (`summary`), sidebar control row and button has a short `title` tooltip (one sentence: what it does,
  units, the key trade-off); the section's "more info…" hint carries the detail.
- Sidebar/panel buttons fit on one line; abbreviate rather than wrap. Compact labels read
  `Word/word` (**Save plot/image**, **View data/filtering**).
- An indented sidebar sub-row must be a **direct child** of its `details.sim`
  (`details.sim>*:not(summary)` gives the 14px indent), with `padding-left:40px` for the extra step.
  No right padding is needed: value controls and buttons share one right edge.
- Form controls need `font-family:inherit` (browsers default them to e.g. Arial).
- **Menus and number boxes have one width** (106 px; 132 px on a phone): `select.sel` = `.numstep` (68 px field + 38 px steppers), and the
  sidebar column is 310 px to leave the labels their room. A menu text has 80 px, so a new option needs a short name, with the full one in the
  "more info…" text; the arrow is drawn with gradients (so a rule that changes a menu's colour sets `background-color`). Test:
  `tests/cpu/test-menu-widths.mjs`.
- `select.sel` has an explicit `height:25px` (matches `input.num`); `html{text-size-adjust:100%}`
  stops mobile text autosizing. Below 860 px, inputs are 16px (no iOS zoom) while labels stay 12px.
- Checkboxes are CSS toggle switches on the real input; the knob's `::before` needs its own
  `box-sizing:border-box` (the `*` reset doesn't reach pseudo-elements).
- Slider thumbs are 12px everywhere (`.scrubslider` and the dual contrast ranges); `DUALRANGE_THUMB_PX` (three JS copies) must match.
- Resting borders are colour-matched to their background; value inputs keep a visible
  `var(--line)` border; the canvases have none.
- A `getBoundingClientRect()` value feeding a `position:fixed` offset must add `window.scrollY`
  (`measureHeader()`).
- A real window/panel resize re-fits the views (`refitCanvases(which)`), regardless of `atFit` —
  except that a zoomed reconstruction keeps its view through a canvas size change of at most
  `SR_RESIZE_KEEP_PX` (24) from where it was last fitted (`_srFitSize`: a scrollbar appearing, a
  sub-pixel layout shift);
  its `ResizeObserver` watches the two canvases, not their container, and re-fits only the canvas
  that changed (the taller time-trace panel keeps the reconstruction's zoom); window resize and the
  layout toggle re-fit both.
- **The two image panels are capped to the visible viewer** (`max-height:var(--panel-max-h)`, set by
  `updatePanelMaxHeight()` at startup, on window resize, from `applyLayout()` and after the fonts load; at least
  320 px). A tall frame gets a panel-wide, capped box in which the fit centres the whole image with black bars;
  `min-height` (plots 320, the smFRET trace 480) still wins. The cap depends only on what sits above and below
  the canvas, never on its own height, so the refit it triggers cannot loop. Test:
  `tests/cpu/test-seg-panel-fit.mjs`.
- With the sidebar hidden on desktop, `.main` gets a matching left padding
  (`@media (min-width:861px){ body.side-hidden .main{padding-left:12px} }`).
- Never put a `<noscript>` inside an element whose `.textContent` is written.
- Log box: `#log` is the scrolling box (fixed 236px = 12 lines), `#logText` the text (80ch).
- Leading unary `**` is a SyntaxError: write `-((x-d)**2)`.

## Validating changes

- Syntax check without a browser:
  ```sh
  python3 - <<'PY'
  import re
  src=max(re.findall(r'<script[^>]*>(.*?)</script>', open('webSMLM.html').read(), re.S), key=len)
  open('/tmp/app.js','w').write(src)
  PY
  node -e "new Function(require('fs').readFileSync('/tmp/app.js','utf8')); console.log('SYNTAX OK')"
  # macOS without Node: osascript -l JavaScript -e "var s=$.NSString.stringWithContentsOfFileEncodingError('/tmp/app.js',4,null).js; try{ new Function(s); 'SYNTAX OK'; }catch(e){ 'ERR: '+e }"
  ```
  A syntax check doesn't catch an undefined identifier: after a merge, also click Simulate movie →
  Localize → Compare to GT → View ground truth in a real browser.
- Simulation: `tests/gpu/test-sim-gpu.mjs` (CPU/GPU agreement, noise statistics, PSF tail; the CPU
  half runs without WebGPU), `tests/gpu/bench-simulation.mjs`, a seeded pixel hash for the
  byte-identity rule, and `node tools/sync_cellfield.mjs --check`.
- Set up: `tests/harness/test-mm-setup.mjs` (no network, nothing installed).
- Segmentation: the tests and what each covers are listed in `docs/SEGMENTATION_DEV.md` §Tests
  (`tests/{io,cpu,gpu,livestream}/test-segmodel-*.mjs` and `test-seg-*.mjs`, the bench
  `tests/gpu/bench-segmodel.mjs`, and the kit's `python tools/segmodel/segmodel.py test`). Log texts
  in these tests are read unwrapped from `logHistory`, never from the 80-column `#logText`.
- `tests/{gpu,cpu,io,livestream,harness,validation}/*.mjs` (Node + Playwright, installed via `tools/`; see `tests/README.md`): correctness
  tests (`test-*.mjs`, e.g. foundation, gpu-correctness, frame-cache-integrity, frc, smFRET) and
  benchmarks (`bench-*.mjs`); `node tests/run-suite.mjs [--only=…]` or
  `npm --prefix tools run all`. Run the relevant ones after touching fit/render/GPU/smFRET code.
- Test dashboard: `npm --prefix tools run dashboard`. It runs the same allowlisted
  `tools/package.json` scripts, streams logs, and discovers JSON/HTML output in
  `tests/results/`; it never downloads datasets as part of a normal test run.
  `all` is the bounded automated roster, `all:full` uses larger workloads, and
  `everything[:full]` adds the physical simulation regime matrix plus optional
  independent, fixed-seed simulator, and EPFL Picasso validation. Downloads, setup, and
  live hardware remain explicit. Missing data must be reported as a skip with
  the dataset name and remediation, never as a successful measurement.
- New test/benchmark: place `test-*.mjs` or `bench-*.mjs` in the matching test
  group, reuse `tests/lib/`, write structured output with `writeResults()`, add a
  focused package script, and add it to `tests/run-suite.mjs` only if it belongs
  in aggregate runs. New real data belongs in `tests/lib/datasets.mjs`; include
  complete `source` and `download` metadata only for a verified public download,
  otherwise it remains a CLI-only private fixture. Never hardcode `temp/` paths.
- Numeric additions: validate against synthetic ground truth (extracted functions in JXA are fine
  for small inputs; JXA is ~50–100× slower than V8).
- Interactive/visual checks: Playwright (Chromium bundled; `npx playwright install webkit` for a
  Safari-like check; `WEBSMLM_BROWSER=firefox|webkit` selects that engine in the test suite). Throwaway scripts go in the scratchpad or `tools/` prefixed `_tmp_`, deleted
  afterwards, never committed. For UI timing, measure real paints.

### `tools/micromanager_plugin/webSMLM_Streaming` (Java) — rebuild locally to test, never commit the jar

Editing a `.java` file does not update `target/webSMLM_Streaming.jar`; rebuild before testing:

```sh
mvn package -Dmm.install.dir="C:\path\to\your\Micro-Manager-install"
```

(on macOS `ij.jar` sits in `ImageJ.app/Contents/Java/`: point `mm.install.dir` at a folder with links to it and to `plugins/`, then release with
`--no-build`; requirements in the plugin's README: MM 2.0, JDK 11+, Maven 3.6+; without `mvn`, use `javac`/`jar`
with the jars `pom.xml` lists). Confirm the jar contains the change (`jar tf`/`javap`). `target/` is
gitignored. Place the reviewed JAR in the plugin's `dist/` folder, update the version, size
and SHA-256 in `tools/setup-manifest.json` and run `node tools/sync_mm_plugin.mjs` to embed
the same file in the standalone page. Verify it with `node tools/sync_mm_plugin.mjs --check`.
When publishing a GitHub Release asset, use the same reviewed JAR in `target/` and `--no-build`.

## Branch & release workflow

- **`main`** is live (GitHub Pages `hohlbeinlab.github.io/webSMLM/webSMLM.html`, archived on
  Zenodo). **`webSMLM_local`** is the dev branch — work there.
- Push to `main`, merge or release **only when the user explicitly asks.** Release = commit on
  `webSMLM_local` → push → `git checkout main && git merge --ff-only webSMLM_local` → push main.
- **Copilot review before a release** (`.github/copilot-instructions.md` is its brief; it doesn't read this file): with the
  user's OK, open a draft pull request `webSMLM_local` → `main`; the user requests Copilot under Reviewers (their
  credits). Reproduce every comment before fixing it; it is advice, not a gate, and may skip parts of `webSMLM.html`.
  Pushing the fast-forwarded `main` then marks the pull request as merged.
- Minor bumps (`0.x.0`): GitHub release + new Zenodo DOI. Patch releases (`0.x.y`): version bump +
  push to `main`, no DOI.
- The version lives in the `.pill` in `<h1>`, the version `log()` line near `applyTheme()` (update
  its text on every build bump) and `CITATION.cff`. Dev builds read `vX.Y.Z-dev · build
  YYYY-MM-DDx`; on release clear the marker to `vX.Y.Z · proof-of-concept`.
- **Bump the build letter (`a`→`b`→…, past `z`: `aa`, `ab`…) on every round the user will test**, and
  **commit each bump on `webSMLM_local`** (standing instruction, no need to ask). Same round: refresh
  the MODULE INDEX line numbers.
- A release that has the streaming plugin changed also publishes its jar: with the GitHub release made, run
  `npm --prefix tools run plugin:release -- --tag vX.Y.Z` and commit `tools/setup-manifest.json` (it pins the asset's sha256 for the
  Set up button; the script never creates a release or a tag and asks before it uploads).
- Every release updates `CHANGELOG.md` (newest first; DOI column) and, where relevant,
  `docs/REFACTOR_PLAN.md`. Pages redeploys ~1–2 min after a push
  (`gh api repos/HohlbeinLab/webSMLM/pages/builds/latest`). Read the Docs rebuilds on every push to
  `main` via a GitHub webhook (id `669780136`); check its Builds page or the live site.
- Push `webSMLM_local` to origin regularly (backup); this never requires asking.

## Reference material

- `README.md` — launch, the 5-step guided workflow (kept identical to the in-app Quick guide's),
  data/privacy, scripting, roadmap, citation, licence.
- `docs/DOCUMENTATION.md` — every control/`PARAMS` entry, file formats, the headless API/CLI (§8),
  algorithm references (§9); §1 maps GUI controls to terminal functions.
- `docs/REFACTOR_PLAN.md` — forward-looking roadmap only (think in version numbers, not phases).
- `CHANGELOG.md` — per-release log with settings, numbers and rejected approaches: the place for
  "why did we build/change X".
- `experimental_data/` — sample stacks (large files gitignored) with sources and camera parameters.
- `tools/` — `webSMLM-cli.mjs` (headless, recommended), `browser_sweep.py`/`browser-sweep.sh`
  (parameter sweeps in a visible browser), `sync_hints.mjs`, `sync_cellfield.mjs`, `detect-wasm/`, the livestream
  bridge, and `segmodel/` (the learned-segmentation training kit: every spec §13.1 command, from `setup` to
  `report`, and `all` for the whole chain; its `README.md` is the guide; `timelapse` makes the growing-cell movie of the
  simulated live experiment and is not a pipeline step).
- `docs/SEGMENTATION_DEV.md` — code map of learned segmentation, live segmentation, the simulated live
  experiment and Set up, with the segmentation test list (current; the long form of those `CLAUDE.md` notes).
- `docs/design/` — design memos written while building the simulator (PSF sampling, the Zernike
  implementation brief, a demoCam parity snapshot). Historical; not kept in sync with the code.
  (`docs/CELLFIELD_SYNC.md`, the CellField sync procedure, is current.) The exception is
  `docs/design/live-segmentation.md`, the binding design of the learned-segmentation work (**segmodel**),
  kept in sync while that work is open; its working notes stay local (`docs/design/live-segmentation/` is git-ignored).

## Documentation build

- `docs/DOCUMENTATION.md` is the only authored source of the Read the Docs manual (Sphinx + MyST).
  `docs/readthedocs/build_docs.py` splits it at each `##` heading into pages and builds the index;
  generated files (`docs/readthedocs/content/`, `index.md`, `_build/`) are never edited or
  committed — fix the source or the script. Images live in `docs/images/`. Local strict build:
  ```
  python docs/readthedocs/build_docs.py
  python -m sphinx -W --keep-going -b html docs/readthedocs docs/readthedocs/_build/html
  ```
- **In-app "more info…" popups** (`.hint` divs, `id="hint-<name>"`) are synced from
  `<!-- HINT:<name> --> … <!-- /HINT:<name> -->` markers in `DOCUMENTATION.md` (raw HTML, after each
  §2 PARAMS table). Edit only the marker, then run `node tools/sync_hints.mjs` (`--check` for a
  drift check). The `module: X` pill is fixed markup. The 16 hints: `hint-memory` (incl. live
  streaming), `hint-simulation` (top-level rows + overview) + five sub-group hints (`-type` = Sample
  incl. the NPC model, `-fluorophore`, `-background`, `-camera`, `-psf`; each covers the rows below its
  sub-group's divider too), `hint-calibration` (gain/offset estimate + 3D calibration), `hint-detectfit` (incl. gain/offset),
  `hint-render`, `hint-drift` (incl. NeNA/FRC), `hint-validation`, `hint-sSMLM`, `hint-smfret`,
  `hint-segmentation`, `hint-spt`. A popup's paragraph order follows its sidebar's field order.
- **Quick guide** (`helpBtn`) is thin, hand-authored UI copy: intro, the 5-step Guided workflow,
  Acknowledgements, Licence & author. `README.md`'s Guided workflow is a copy; update both together.
