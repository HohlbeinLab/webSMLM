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
`webSMLM.html` (about 29,000 lines). It loads a raw movie, detects/localizes emitters and renders a
super-resolution image, **entirely client-side** (no upload, no server, no network calls at runtime).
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
    (native spinners hidden), reading each field's own min/max/step and dispatching real events.
  - `pxnm` and `frametime` are pinned at the top of the sidebar (per-dataset acquisition properties);
    `gain`/`camoffset`/**Get estimate** sit at the top of **Localisation**.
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
  - **BigTIFF** (magic 43, UTIF can't read it) always takes `loadMultiIfdStreaming()`, which reads
    both formats (8-byte offsets/counts, 20-byte entries); frame strips must be contiguous (checked
    on the first and last frame). Test: `tests/io/test-bigtiff.mjs`.
  - **Rotate movie** (`rotateMovie`, 0/90/180/270° clockwise, in "Memory, rotation, GPU & streaming"):
    `makeRotatedStack()` wraps the loaded stack like the crop wrapper (getFrames() only, no cache,
    90/270 swap w/h). `rotateNewStack()` applies the setting to every new load/simulation
    (`unrotatedStack`/`rotatedStack`); `applyMovieRotation()` re-wraps the current movie, drops a crop
    and clears all results (`clearAnalysisOutputs()`, then `presentStack()`, both shared with
    `loadMovieFiles()`). `analyze()` rotates before its crop. Live-streamed chunks aren't rotated.
    Test: `tests/io/test-rotate-movie.mjs`.
  - Multi-file selection (`loadTiffFilesAuto()`): first file has 1 frame → `loadTiffSequence()`
    (file per frame, natural-sorted); more → `makeConcatStack()` (one recording split by size). Files
    are filtered by magic bytes, not extension. The same path serves the file input, calibration and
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
    (`parseCsvLocs()`), `.hdf5`/`.h5` (Picasso) and `.smlm` (`parseSmlmLocs()`: ZIP + `manifest.json` + binary tables, rows stored
    one after another, little-endian; streamed through `DecompressionStream`, pako fallback; frames
    1-based). Both go through `makeLocColumnMapper()` (`LOC_COLUMNS`: header aliases incl. ShareLoc's
    `sigma_nm_` renaming, unit conversion as `v*mul/div` so a CSV value gives exactly `v/px`). A new loc
    field or format alias is one `LOC_COLUMNS` entry. Picasso `.hdf5` (`parsePicassoLocs()`): `readHdf5Table()`
    is a minimal HDF5 reader (superblock v0/v1, symbol-table groups, v1 object headers, contiguous
    compound table, `/metadata` JSON string); structure is read through 64 KiB pages fetched on demand
    (the parse throws `{hdf5Page}`, the page is read and the parse retried), the table in 32 MB slices.
    Positions stay in camera px (`lastResult.coordsInPx`: `rescaleLoadedCsv()` only records the new
    Pixel size); `Pixelsize` from `/metadata` or a `.yaml` picked with the file (`parsePicassoYaml()`)
    sets Pixel size. Test: `tests/io/test-picasso-hdf5.mjs` (h5py fixtures, Picasso's sample files). Test: `tests/io/test-loc-formats.mjs` (CSV parity
    with the previous parser, synthetic `.smlm`, the real ShareLoc file when present).
  - `makeCroppedStack()` (raw-panel crop) replaces `stack` with a sliced wrapper (original kept in
    `originalStack`), so nothing downstream needs offsets; crop bounds ride on the stack for logged
    commands (`cropCmdFields()`). A crop or uncrop does not start the segmentation over: Apply segmentation stays ticked and
    the segmentation runs again on the new stack (**spt**: `segCropCarry()`, `segRestoreAfterCrop()`, `segAfterCrop()`);
    headless, `analyze({crop*})` cuts a `segmentationSource`/`segmentationFile` of the uncropped size with the crop.
  - **Play** (`rawPlayBtn`, left of the raw crop tool; `toggleMoviePlayback()`/`playMovie()`/`stopMovie()`):
    a rAF loop shows the frame due at **Frame time (s)** (frames skipped when `showFrame()` is slower), stops at
    the last frame or on scrubbing. Its enabled state mirrors `rawCropBtn`'s (a MutationObserver). Every panel
    claim (`setRawPlot(true)`, PSF preview, segmentation view) bumps `_rawPanelClaim` and stops playback;
    `showFrame()` drops a frame whose read finished after a claim, so it never draws over the plot.
  - **FTM** (temporal median; controls in Localisation): scrub preview per frame
    (`ftmFrame()`/`ftmFrameParallel()`); Localize via `makeFtmStack()` (serial) or `runCore()`'s
    barrier-phased worker loop (FTM phase over the whole pool, then detect/fit, never both on the pool
    at once). Context windows clamp against the whole stack's ends. Output is floored at `camoffset`
    and stays in raw ADU space.

- **simulation** ("(Caution!) Simulation") — "Simulate movie" and "Calib. 3D stack": synthetic movies with a known answer.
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
  wavelet (default), DoG (both threshold `mean + k·σ`), or uniform box filter (plain intensity
  threshold + σ_PSF-sized dilation, Huang et al. 2011). Each filter has its own threshold field
  (`detection_<method>_thr`); they mean different things, don't unify them.

- **fit** — phasor (closed form), least-squares Gaussian, and Poisson-MLE spherical (default)/
  elliptical/rotated elliptical. All convert pixels to photons first (`(raw − camoffset)·gain`).
  - The three MLE fitters share `mleNewtonFit(n, th, mstep, clampFn, …, modelFn, fixed)` (as Picasso
    0.11's `_estimator_terms`); LSQ `gaussianFit()` is separate. Separable fast path for the
    spherical/axis-aligned models; the rotated model is point-sampled (as Picasso).
  - Convergence: x,y within `eps` (`PARAMS.mleEps`) **and** Newton decrement `λ² = g·d <
    MLE_CONV_DECREMENT_TOL` (0.05), from the raw pre-clamp step. The constant is duplicated as a
    literal in the four GPU fit kernels and `WORKER_PRELUDE`.
  - `fixed`: indices pinned by zeroing their Fisher row/column and gradient (reduced-system CRLB);
    used for the anchored background and the pinned angle, identically on the GPU.
  - Rejection: not converged; amplitude at its floor; σ pinned at `MLE_MIN_SIGMA`/`MLE_MAX_SIGMA`
    (0.5/6 px); position beyond `FIT_MAX_DRIFT_SIGMA_MULT` (2) × the *seed* σ_PSF (not the window
    radius). These constants are also in `WORKER_PRELUDE`.
  - **Shape test** (`shapeTest`/`shapeTestThr`, on at −1, MLE methods only; Smith et al. 2010): the
    fitters return `llr`, the mean per-pixel log-likelihood ratio over the window, in the *Stirling form*
    `x·ln(μ/x) − μ + x` (x = 0 → −μ) — the exact Poisson likelihood of SI eq. 7 is never above −1, so
    it cannot carry a fixed threshold. A correct model scores ≈ −0.5 independent of photons, background
    and window. sCMOS read noise is allowed for by adding `rnVar` (= `pcfoRnstd`², none when F² > 1) to
    data and model. `mleLlrTerm()` is the reference formula; the CPU fitters inline it (stringified into
    workers), the four GPU kernels repeat it (uniform `rn`, an extra result buffer: spherical's
    `resultsC` is a vec2f, the elliptical kernels have a 4th/`resultsD` output, so they need ≥ 7
    storage buffers, `gpuStorage7`), **change all together**. `runCore()`'s `acceptShape()` drops fits at
    every site a loc is made (worker unpack ×2, serial loop, GPU result loop) and `showFrame()`'s live
    preview does the same; the worker message carries `llr` as its 16th float (stride 16/17).
    `result.shapeTest` and a log line count the dropped fits. The statistic needs photon units: a probe of
    ~8 frames before the Run (`probeShapeCalibration()`/`shapeMiscalibrated()`) skips the test with a
    warning when the median `llr` is below −3 (`SHAPE_MISCAL_MEDIAN`; Gain/Camera offset at their defaults
    on raw counts gives tens below), and `showFrame()` decides per frame, reusing the Run's decision
    (`_shapeCalCache`) on sparse frames; the **Shape test checkbox is then unticked**
    (`untickShapeTestUncalibrated()`, from the `run()` wrapper and the preview; `runCore()` stays DOM-free
    and only reports `shapeTest.skipped = {reason:'probe', median, n}`). Before that, `shapeCameraSet()`:
    while Gain is 1 and Camera offset 0 (the defaults) the rows are greyed out (`syncShapeTestRows()`,
    `.row.dimmed`) and `runCore()`/`showFrame()` do not apply the test (`skipped = {reason:'defaults'}`). Not applied to phasor/LS or smFRET
    extraction. Test: `tests/gpu/test-shape-test.mjs`. The `psf_fitting` branch's `psfmle` fitter would
    need the same `llr`/`rnVar` and an `acceptShape()` call when it comes back.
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
    FRC).

  - **Excess noise F²** (`cameraExcessNoise`): `runCore()` hands every fitter `gain/F²` (fitting in
    F²-photon units, where EMCCD data is Poisson again) and `applyExcessNoise()` scales
    photons/bg/bgstd back by F²; positions are untouched, the CRLB widens by exactly F. Applied at
    every dispatch site that fits real data — worker, serial loop, live preview, GPU result loop
    (`makeGpuFitAccumulator()`; its seeds are packed with the already-divided gain). **A new fit
    dispatch path must do the same.** PCFO measures gain·F² on EMCCD data and warns instead of
    dividing.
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
    The GPU kernels (`WGSL_RENDER_*`) must produce the same image as the CPU path; precision mode's
    float atomics use a CAS loop on purpose (fixed point biased pixels).
  - Memory: `estimateRenderBytes()` (whole image), `estimateReconBytes()` (the smaller of that and
    the viewport's, used by `runCore()`'s reserve and the Mem readout), `checkRenderSize()` throws
    before allocating (per-side `CANVAS_MAX_DIM` 16384; budget from `effectiveMemBudgetBytes()` —
    `memBudgetGB`, else 0.8 × the browser's reported heap limit, else Infinity). `renderSuperRes()`
    passes locs + `stackResidentBytes` as `reserveBytes` (a parameter, never the `stack` global,
    which `analyze()` shadows). `LOC_ROW_BYTES` (200) is the shared per-loc estimate.
  - **Viewport reconstruction** (interactive panel only, `allowViewport`): when `srRenderPlan()`
    says the image exceeds `CANVAS_MAX_DIM` or the budget, `srFull` becomes a plain object
    `{width, height, _viewport, overview, ovK, patch, norm, …}` — every srFull-px coordinate, the
    view, crop and measure tools work unchanged. `srRenderRegion()` evaluates the full render only
    at every k-th pixel of a rectangle, straight from the locs (bins, the `blurInto()` kernel with
    its mirrored edges via `srMirrorWeight()`, or splats): equal to the dense render's pixels up to
    float rounding, cost O(locs + samples) at any magnification. `overview` = whole image at stride
    `ovK` (≤ `SR_OVERVIEW_MAX` 4096/side); the display max comes from its samples. `patch` = the
    view ± ¼ at ≥ 1 sample per device px, requested `SR_PATCH_DELAY_MS` (150) after the last
    `drawView()` (`scheduleSrPatch()`/`requestSrPatch()`, one at a time), so pan/zoom only ever
    redraw bitmaps. With **Use GPU acceleration** (and no `normLocs`, 'fixed'/'precision' mode)
    `renderSuperResViewport()` keeps the locs resident on the GPU in chunks of ≤ `maxStorageBufferBindingSize/16`
    (`gpuViewportInit()`, `vp.gpu`) and `gpuViewportRegion()` runs `WGSL_RENDER_SAMPLE` (one thread per loc,
    64-bit fixed-point integer atomic adds, no compare-and-swap: that does not compile in Safari 27's Metal back end) into a
    sample-grid accumulator (≤ ~16.7M samples), a combine pass to f32, then the whole-image colour map,
    max-reduction and histogram kernels (the whole-image 'precision' kernel, `WGSL_RENDER_PRECISION`, likewise accumulates
    64-bit fixed point in four buffers, `GPU_PREC_SC`/`GPU_PREC_SCZ`, then the same combine pass; **never use `atomicCompareExchangeWeak`**, Safari 27 cannot compile it): the buffers are independent of the image size, so they fit the default
    128 MiB buffer limit. `srRenderPlan()` also picks the viewport for an image whose accumulator exceeds one storage
    buffer (`W·H·4 > maxStorageBufferBindingSize`), where the whole-image GPU path would fall back to the CPU. A GPU
    failure (or an empty overview) drops to the CPU sampler on `vp.local` (main thread). Otherwise the render worker keeps the packed locs
    (`vpInit`/`vpRegion` messages, `_rwVp`); no worker → main thread. Draw through `srDrawImage()`;
    export and line profile render their own region (`srViewportRegion()`). Tests:
    `tests/cpu/test-viewport-render.mjs` (sampler vs dense render in every mode, display max, a
    30000-px-wide panel with its zoomed patch) and `tests/gpu/test-viewport-gpu.mjs` (GPU sampler vs CPU sampler,
    resident chunks, the GPU-served panel).
  - **Point cloud display** (`renderAs` `'pointCloud'`; default `'bitmap'` = the bitmap alone): a display
    layer over the bitmap, which is still rendered and stays `srFull` (Save image, line profile, crop,
    tilt/rotate view, GT view, `analyze()` use it untouched); `srFull._pc` holds the state, attached by
    `rerenderNow()` via `pcAttach()`. Index (`_pcIndex`, one
    at a time, `pcBuildIndex()`): `pcPackLocs()` (in-domain locs, edge-frame camera px, rank =
    `pcRank()` hash of x/y/frame) then a counting sort by cell, cell = `pcCellSize()` (power of two ≥ 1
    camera px, ≤ `PC_GRID_MAX_CELLS`), on the GPU (`pcGpuBuild()`: `WGSL_PC_GRID_COUNT` → `WGSL_PC_SCAN`/
    `_ADD` → `WGSL_PC_GRID_SCATTER`, chunks of ≤ `maxStorageBufferBindingSize/16`, cellStart read back) or
    the CPU (`pcSortCpu()`, transferred to the render worker: `pcInit`/`pcRegion`/`pcFree`, `_rwPc`). It is
    reused while the locs array, w/h and colour field are the same and extended when the array grew
    (`pcExtendIndex()`: only the new locs are packed and sent; see the live paragraph below); anything that moves
    or reorders positions in place calls `pcForgetIndex()` (`driftCore()`, `rescaleLoadedCsv()`,
    `clearAnalysisOutputs()`, `run()` after `runCore()`'s in-place sort by frame).
    A frame (`pcFramePlan()` → `pcRenderRegion()` CPU / `pcGpuFrame()`: `WGSL_PC_SPLAT` + `WGSL_PC_COMBINE`
    + the colour-map kernel) is the panel's backing store in device px, origin/pitch in srFull px, values =
    density per srFull px; at pitch 1 on whole pixels it equals the bitmap ('fixed' without blurInto()'s
    mirrored edges; 'dither' draws the 'precision' splat). Colours use the bitmap's whole-image norm
    (`srImageNorm()`: `_srNorm` from every whole-image path, else `vp.norm`). Cap `pcMaxPoints` (millions): rank <
    cap/V·2³² drawn, weighted V/drawn (the GPU counts drawn in `acc[2N]`). With a GPU index
    `pcRequestFrame()` draws on every `drawView()` (one frame in flight); a CPU index draws
    `SR_PATCH_DELAY_MS` after the view settles; `srDrawImage()` shows the last frame scaled meanwhile,
    and viewport patches are skipped while a point cloud is attached. A failed GPU frame moves the index
    to the main-thread CPU; a failed CPU frame drops `_pc`. Memory: `estimatePointCloudBytes()` (36 B/loc)
    inside `estimateReconBytes()`.
  - **Live point cloud** (a Run's previews and live streaming's cadence, `rerender(…, pcLive)`, with Render as =
    Point cloud): `rerenderPcLive()` renders **no bitmap**; `srFull` is a placeholder `{width, height,
    _viewport, _pcOnly, norm}` (`srDrawImage()` draws only the frame; `srViewportRegion()` serves Save image and
    the line profile from the point cloud), so pan/zoom work as after the Run. The index grows: new locs go to
    an unsorted tail (`G.tail`/`g.tail` with each loc's cell; the GPU writes only the new locs after the tail,
    `pcGpuExtend()`; the render worker gets `pcAppend`), drawn by brute force with a cell-rect test
    (`pcTailCount()`, the splat kernel's `rect`), so V, the cap subset and the frame equal a single index's;
    folded (`pcFoldCpu()`: grid run, then tail, per cell = `pcSortCpu()` order; GPU: `pcGpuSort()` over the
    chunks + tail + new) when the tail would pass `pcTailCap()` (max(65536, ½ grid)), and by every non-live
    render. Display max: `pcLiveNorm()`, the bitmap's percentile over every k-th px (≤ `PC_NORM_SAMPLES`,
    exact up to ~1 Mpx) accumulated from the new locs only (`srSampleAccumulate()`); the final render
    replaces it with the bitmap's. Refused (memory) or a failed live CPU frame → `_pcLiveOff`, bitmap previews
    for that loc set. Bitmap mode is unchanged. Tests: `tests/cpu/test-point-cloud.mjs` (= bitmap at pitch 1,
    zoomed block sums, cap, grid query vs brute force, grown index = single index, panel, a live Run),
    `tests/gpu/test-point-cloud-gpu.mjs` (GPU = CPU, chunks, grown GPU index, GPU panel, a live Run); both use
    `tests/lib/point-cloud-run.mjs`.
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
  - SVG export: `SvgRecordingContext` duck-types the Canvas2D subset the vector plots use. `arc()`
    only fills (stroke circles as polygons); no `closePath()` (close with `lineTo`); `save()`/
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
  with its own `RENDER_WORKER_PRELUDE`. Both self-test on startup and fall back to single-threaded.
  Two more pools serve the simulator (both capped at 2 on a memory-constrained device: each worker holds kernel planes): the PSF pool (`psfWorkerSource()`/`getPsfWorkerPool()`: kernel
  planes, and `widthFit` for `psfUsableZRange()`) and the simulation pool (`simWorkerSource()`/
  `SIM_WORKER_PRELUDE`/`getSimWorkerPool()`: `simInit`/`simBatch` for movies, `calibInit`/`calibBatch`
  for bead stacks). The segmentation-model workers are a family of their own (`segWorkerSource()`/
  `SEG_WORKER_PRELUDE`/`getSegWorkerPool()`, never the detect/fit pool): `max(1, min(4, hardwareConcurrency − 1))`
  workers, 1 on a memory-constrained device, each holding one model (`segInit`) and a reusable tile arena,
  `segTile` → the whole tile's maps and feature map (the main thread cuts the cores). The render worker and
  this family share `makeSeqChannel()` (a seq-keyed promise map, one persistent `onmessage`, per-worker
  errors). `segForwardTiled()` cuts at most `maxLive` (8) tiles ahead of the finished ones. A worker reuses its
  arena for any tile no larger than it and frees it after every run (`{segFree}` from `segForwardCpu()` and the
  load's worker self-test, `segWorkerSelfTest()`); it keeps only the weights of the model it last ran, counted
  while that model is selected. One more worker of the family, outside the pool, runs the post-processing
  (`segPostRun(kind, p, tag)`, `getSegPostWorker()`): `segPost` = the model's distance-watershed (+ the label
  areas), `segWs` = the one-shot Watershed (`hWatershedLabels()`); both stringified into `segWorkerSource()` with
  `SEG_DW_SCALE`, so the labels are those of the main-thread functions bit for bit, and the startup self-test runs
  the chain. One job at a time; of the jobs waiting, only the newest per tag survives (older ones resolve null =
  superseded, `segmentWithModelCore()` then returns `{cancelled:true}`); the running job finishes and its caller
  drops a stale result by its own `seq`/`segJob` check. The maps are copied to the worker (the cache keeps its
  own), the labels return transferred. No pool, `_segMaxWorkers` 0 or a failed job = the same functions on the
  main thread; `analyze()` passes no `postRunner` and stays on the main thread.

- **gpu** — WebGPU engine (experimental; probed once, disabled for the session on failure or device
  loss). `runStage()` picks CPU/GPU per stage and times both for the A/B table (`logStageTable()`).
  Fit batching: `makeGpuFitAccumulator()` (in `runCore()`) and `makeGpuFitSlotPool()` (lazy
  persistent slots); pipelines are cached as promises with explicit layouts. `initGpuEngine()` requests the device with
  **no `requiredLimits`**, so `engine.limits` are WebGPU's spec defaults (128 MiB per storage binding,
  256 MiB per buffer, 256 invocations/workgroup, 8 storage buffers/stage), not the adapter's maxima:
  every stage is sized against those and against the app's own smaller caps (`gpuBatchMb`, the `1<<22`
  viewport chunk, PCFO's 128 MiB), so asking for more would only enlarge the render chunk and the
  whole-image render cap — allocations the viewport path exists to avoid — while making behaviour and
  the benchmarks device-dependent. Kernel sizes come from those granted limits;
  `tuneGpuWorkgroup()` measures the best workgroup size once per session.
  The free-angle rotated kernel needs `maxStorageBuffersPerShaderStage ≥ 7`. `WGSL_FRC_BIN`
  dispatches 2D (loc count can exceed 65,535 workgroups in one dimension). PCFO's tile FFTs
  (`pcfoTilePointsGpu()`, stage `pcfo`: mirror fill with the tile mean removed, batched row FFTs,
  per-tile transpose, masked power sum; up to eight frames per submission (bounded by the frame buffer's storage limit too), twiddles from a CPU table) match the CPU to ~1e-7; its jackknife is the exact
  O(n log n) `pcfoJackknife()`. `initGpuEngine()` measures the browser's readback round trip once (`engine.readbackMs`: ~5 ms Chrome, ~100 ms Firefox) and `pcfoGpuEligible()` takes the GPU only when its readbacks (one per 8 frames) cost less than the CPU's ~25 ns per FFT sample; unmeasured keeps the GPU. Test: `tests/gpu/test-pcfo.mjs`. The simulator's two GPU stages
  (frames, PSF planes) are described under **Simulation**. WGSL strings can't share
  functions (e.g. `erfApprox()` is duplicated); no backticks or `${` in comments inside them.
  The segmentation network has its own kernels (`wgslSegConv(K,COB,CIB,TX,TY,wgMem)`, `WGSL_SEG_POOL`, `WGSL_SEG_UP`;
  `segForwardGpu()`, stage `STAGE_META.segModel`): sized to the WebGPU **default** limits (128 MiB per storage
  binding, 8 storage buffers, 16 KiB workgroup memory; the device is requested without `requiredLimits`), a
  persistent `_segGpuCache` (weights, arena, staging) per model, and `segGpuEligibility()` (load-time GPU
  self-test, reasons `self-test`/`limits`/`unsupported`). See **segmodel**.

- **export** — **Save localisations** (`saveLocalisations()`: one dialog, the chosen extension picks the
  writer; `exportCSV()`/`exportSmlm()`/`exportPicasso()` skip the choice, all through `exportLocs(format)`).
  `.smlm` (`buildSmlmBlob()`: ZIP via `zipEntryWriter()`/`zipBlob()`, pako raw deflate, CRC-32, no ZIP64;
  columns from `smlmTableColumns()`, the CSV's set in nm with `LOC_PX_EDGE`, names `LOC_COLUMNS` reads
  back) and Picasso `.hdf5` (`buildPicassoBlob()`: `hdf5LocsHead()` writes a minimal h5py-style file,
  superblock v0 + v1 object headers + symbol-table group, `/locs` compound of 4-byte columns, `/metadata`
  a fixed-length JSON string; `picassoTableColumns()`: Picasso's names, px, frames from 0, no pixel-edge
  shift, a column missing for some locs is left out because Picasso drops rows with NaN). A new loc field
  goes in `buildCsvText()` and `smlmTableColumns()` (and `LOC_COLUMNS` to read it back). Test:
  `tests/io/test-save-loc-formats.mjs` (h5py, and Picasso when `PICASSO_PYTHON`/python3 has it).
  ThunderSTORM-compatible CSV (`buildCsvText()` returns ~5000-row `parts`, never one
  string). Every save (`saveBlob()`, `savePlotEither()`, `pickLocSaveTarget()`/`writeLocSave()`) uses the File System Access
  picker where it exists, else `downloadBlob()` (Firefox/Safari: CSV unless a format button was used; a plot downloads both
  PNG and SVG); one hint, `logNoPickerHint()`. Test: `tests/io/test-browser-fallbacks.mjs`. Optional columns appear only when a loc carries the field (`sigma_x/y`, `angle`, `x2/y2/
  pairAngle`, `sx0th…`, `sx_AA/sy_AA`, `cell_id/cell_area`, `track_id/D_coeff`, `llr`). `analyze()` returns
  `csvParts` always and `csvText` only below `CSV_TEXT_MAX_CHARS`; `config.exportCsvRows` streams
  chunks via `onRecord('csv', …)` (the CLI always sets it). **The worker message protocol (16
  floats/loc, 17 with the candidate audit) must be widened at all 3 sites together** — the worker's `out.push(...)` and both
  `wk.onmessage` unpack loops (plain pool and FTM barrier) — or a new per-loc field is silently lost
  on the worker path only.

- **3D calibration** — astigmatic σx/σy-vs-z bead curves plus the phasor magnitude-ratio model, JSON
  save/load; `calibrationCore()`/`runCalibration()` split, Stop discards everything (a partial
  z-range would bias the fit). "Fix bead x,y" (`locateBeadsForCalib()`) freezes positions from one
  composite.

- **drift** — AIM (point-based, 2D + z) or cross correlation (image-based, raw movie, no Localize
  needed), `driftMethod`; `driftCore()` restores raw coordinates (`x0/y0/z0`) before every estimate
  and applies corrections in place. Both support Stop (partial curve previewed, never applied).
  - AIM round 2 is **leave-one-out** (`subFrom`/`addTo`; deliberately differs from Picasso's
    `aim.py`), with `bestShift()`'s `best ≤ 0 → no shift` guard; segments are relative to `frame0`
    (the first frame present). The reference histogram is a dense grid (Map fallback, bit-identical).
  - `samplePct` ("Sampling (AIM & NeNA) %") is one shared control; AIM and NeNA each use their own
    seeded stream (`subsampleArray()`), floored at `AIM_SAMPLE_FLOOR`. FRC never subsamples (its
    resolution depends on density itself).
  - `correlationDrift2D()`: segment 0 is the fixed reference (no zero-mean re-referencing — smFRET
    relies on frame-0 anchoring); odd segment lengths are rounded up to even (`segFramesUsed`) because
    a period-2 ALEX alternation otherwise biases the correlation.
  - **COMET** (`driftMethod 'comet'`, `cometDrift()`; Reinkensmeier et al., bioRxiv 2026, written from the paper, not
    ported from gpufit/comet): windows of `driftCometSeg` frames merged until `driftCometMinLocs` locs, one x/y(/z when every loc has z) vector per
    window from minimising `−Σ exp(−d²/(4σ²))/σ` over all cross-window pairs within `driftCometRadius` (the TOTAL drift,
    not AIM's per-segment `driftRoi`: below the real range the result is poor; a `!!!` log fires above 60 % of it) (`cometGrid()` spatial hash,
    `cometPairs()` counted then filled; above `driftCometMaxPairs` a deterministic share of the locs is kept), by
    `cometLbfgs()` with σ stepped /1.5 from radius/3 to `driftCometSigma`, the pair radius shrinking with σ (`COMET_RADIUS_PER_SIGMA`, pairs rebuilt on the shifted coordinates when it drops ≥ 15 %, thinning keeps `COMET_MIN_KEEP` locs per window) and a moving average over `driftCometSmooth` windows after each stage (empty/0 = `modeUncertaintyNm()`; `blankAtDefault` PARAMS flag shows the field blank with an "auto" placeholder; a σ far below the
    localization precision fits noise), `cometSplineToFrames()` interpolation, zero-mean referenced, same return shape as
    `aimDrift2D()` plus `fdz`. Main thread with `tick()` yields; Stop discards (`cometStopped`). With **Use GPU
    acceleration** and ≥ `COMET_GPU_MIN_PAIRS` pairs the cost and gradient run on the GPU (`cometGpuSetup()`, `WGSL_COMET_COST`:
    one thread per loc in cell order over a static cell grid, no pair list, no atomics; `WGSL_COMET_WINDOWS` sums each window's run of
    threads), 6–17× the CPU at 3–290 M pairs and equal to it to the sub-nm; the pair cap is ×2 there (default `driftCometMaxPairs` 20 M); the pair count is estimated from a budget of candidate checks (`cometEstimatePairs()`, `COMET_ESTIMATE_BUDGET`; a full count of millions of dense locs took minutes) and counted exactly only for the CPU's pair list; any GPU error continues
    on the CPU. Progress: grid/pair search 0–12 %, then per length scale. Test: `tests/gpu/test-comet-drift.mjs`.
  - **DME** (`driftMethod 'dme'`, `dmeDrift()`; Cnossen et al. 2021 plus a learned temporal prior, ported from
    github.com/qnano/drift-estimation, `dme/dme_prior.py`): 2D, kernel width = `modeUncertaintyNm()`. `driftDmeMode 'bins'` (default):
    spline knots every `driftDmeFpb` frames (0 = `dmeRuleFpb()`, ~20 k locs/bin), AIM and zero starts through the coarsest kernel
    (`aimDrift2D()` on the localizations; the higher score wins), kernel 4→2→1×, `cometLbfgs()` per level. `'learned'`:
    `dmeSegmentMeasurements()` (Newton step + 2×2 curvature per segment, trust region 1.5 kernel widths, non-negative-definite
    curvature = no measurement) → `dmeSmootherForwardGpu2()`/`dmeSmootherForwardCpu()` (Conv1d network, 32 channels, 20 blocks in
    two dilation cycles sharing weights (`manifest.blockMap`), int8 weights in the generated `DME smoother weights` block:
    regenerate with `tools/dme/export_smoother_weights.py`, never edit) in 5 passes. `dmeLearned()`
    mirrors the release's `dme_prior_estimate()` (github.com/qnano/drift-estimation, `dme/dme_prior.py`; 2D only, no RCC start): a spatial
    cross-fit on `dmeCheckerboard()` halves (balanced: a split aligned with an outer split of the same grid would empty a half)
    picks among a drift value per frame without prior (`dmeBins()` at fpb 1, only with ≥ `DME_MIN_LOCS_PER_SEG` locs/frame), bins
    at the rule fpb and a tenth of it, and the learned prior from those bins on each `DME_LEARNED_LFRAMES` length (1–192 frames)
    with ≥ 30 locs/segment and ≥ 24 segments. The AIM + zero multi-start runs once per half (its first fit); each later fit on a
    half starts from the previous one (`dmeBins()`'s `d0`), and the all-data fit from the mean of the halves' fits at the chosen
    fpb. Score kernels `WGSL_DME_PASS1/PASS2/FRAMES` (static grid, cell 4σ, rebuilt when a
    frame moved > σ/2, so exact; 16 B/loc per buffer). GPU grid build `WGSL_DME_GRID_COUNT/SCATTER/SORT` + `WGSL_DME_SCAN(_ADD)`
    (atomic count, multi-level exclusive scan, scatter, per-cell insertion sort by frame-order position = deterministic), bounds
    from per-frame min/max in O(F); localization sets live on the GPU once per run (`dmeGpuData()`, `ctx.gpuData` keyed by
    the X array, destroyed at the end of `dmeDrift()`); `dmeBuildGrid()` is only the CPU path; `dmeEvaluator()` falls back to its CPU loop on any GPU error. CPU-only runs
    keep at most `DME_CPU_MAX_LOCS` localizations (deterministic `mix32` share). Stop → `DmeStopped`, `d.dmeStopped`, nothing applied.
    Learned mode returns its cross-fit table as `d.dmeChoice` ({best, candidates}).
    Test: `tests/gpu/test-dme-drift.mjs` (GPU half skipped without an adapter; ~9 min on a laptop CPU). Bench:
    `tests/gpu/bench-dme-drift.mjs` (1 M locs: ~6 s bins, ~21–23 s learned; one score evaluation 16 ms on an RTX 4060; the CPU
    AIM start is ~half of a bins run — see docs/DOCUMENTATION.md, DME).
  - `drawDriftCurve()`'s green/magenta/blue palette is the app's reference pairing for two-curve plots.

- **locprecision** — NeNA (Endesfelder fit, `nenaPrecision()`) and FRC (`prepareFrc()`,
  `fft1d()` radix-4 port of indutny/fft.js, cached per N, power-of-two only, N 256–2048).
  Experimental. FRC pixel size: NeNA σ/2, else the mode of per-loc precision, else px/mag. `lastNena`
  feeds spt's "from NeNA" and resets on every load/crop.

- **sSMLM** ("(Caution!) Pairing for sSMLM or FRET") — pairs 0th/1st-order grating images (Martens et
  al., Nano Lett. 2022; port of HohlbeinLab/sSMLMAnalyzer). Roles by **direction**, not brightness:
  `sSmlmAngleCenter` is a signed bearing; a 0th-order candidate has an outgoing match on that bearing
  and none on the opposite one. Position = the 0th order's own; distance in `dist` (colour-by-
  distance). 2-point pairs only.
  - **Preview pairs** scans wide (0 to max(6000 nm, Distance max), angle 0±90°) and auto-fits:
    distance first (background PDF of random points in the locs' bounding box — rectangle, Philip
    2007 TRITA-MAT-07-MA-10 §4, often mis-cited as 1991; or disk, Solomon 1978 — plus a Gaussian,
    LM), then angle within that window (half-max width × 2). Distance min/max are capped at 10 µm
    (larger separations are channel matching's job).
  - The Angles view is a polar plot (0° right, CCW); distance markers and the angle diameters are
    draggable (the far end of a tolerance line folds to the near side, mod 180°).
  - `sSmlmPairContext` ('sSmlm'/'smfret') decides what a marker drag does: sSMLM rescales colours
    (`syncSSmlmZRangeFromDist()`), smFRET re-pairs and re-marks the SOI composite
    (`refreshSmfretPairingLive()`).

- **smFRET** ("(Caution!) Time traces and FRET", experimental) — sites of interest (SOI) from an
  averaged composite (`smfretSOICore()`, also `analyze()`'s `smfretLocateSOI`), per-site DD/DA/AA
  traces (`getSmfretTimeTraces()`), optional pairing and E(S).
  - **Analyse FRET** unticked disables only Pair DD + DA. **ALEX** (`alexEnabled`/`alexFirstFrame`)
    fixes frame parity; AA is read at the acceptor position once paired, else at the site.
  - Pairing methods: **Via distances and angles** (`getSmfretPairingFromDonor()`, sSMLM Preview +
    Pair on the donor-excitation composite, reading that section's Distance/Angle fields — the note
    `smfretDistAngleNote` under Pairing method links there, `openSSmlmSection()`; **Position donor**
    picks which of the two bearings points D→A) and **Via channel matching** (`alignSmfretChannels()`: x-gap split, displacement search,
    affine ICP; its matches are the pairing; shows a green/magenta alignment overlay). Paired sites are
    marked (never hidden) dark orange, AA-sourced matches gold. `smfretEnrichPairedWithAA()` adds
    AA widths (`sxAA/syAA`).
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
  - GPU batching (`smfretExtractTracesGpu()`, ≥ 500 candidates, not for LS/aperture) checks for
    device loss around every dispatch and logs the accepted count.
  - **Apply drift correction**: runs the configured drift method (AIM: a silent Localize pass,
    channels estimated separately under ALEX and merged per segment by point count; AIM output
    re-anchored to frame 0). Extraction reads `(x − fdx[f], y − fdy[f])`.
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

- **segmodel** (learned cell-segmentation models, contract 1; design `docs/design/live-segmentation.md`,
  user view `docs/DOCUMENTATION.md` §2 "Segmentation model file (contract 1)") — a model is one
  checksummed safetensors file (`parseSegModel()`: refusals R0–R14 and R13c with exact `!!! Load model: …` texts in
  `segRefusal()`; the parameter-count check R13 runs before the weights are decoded, R13c (the compiled
  `macPerPx` above `SEG_MAX_MAC_PER_PX`, 1 M multiply-accumulates per input pixel, which bounds the self-test's
  CPU time) and R13m before the self-test allocates its arena; the memory checks R13m/R13w need `cpuArenaBudget`/`availBytes`/`copies` from
  the caller, whose defaults make them unreachable, so `loadSegModel()` and `analyze()` always pass them)
  that holds a graph of `conv2d`/`maxpool2d`/`upsample2d`/
  `concat`, its weights, a post-processing id (`distance-watershed`) and an out-of-range reference; the app
  runs it with its own interpreter and kernels and never executes code from the file. Everything in the
  module is DOM-free. `loadFiles()` routes a sniffed model file to `loadSegModel()` before
  `loadMovieFiles()` (which clears the outputs first). `segCompileGraph()` makes one buffer plan used by CPU
  and GPU; `segTileHalo()` computes the exact halo (level-aware, backward from the outputs and the OOD
  feature) so tiled = untiled bit for bit; `segmentWithModelCore()` is the one entry point (sizes and
  refusals, percentile normalisation, resampling into the trained pixel-size range, tiled network via
  `segNetwork()` → `runStage('segModel', …)` GPU or `segForwardCpu()` on the segmentation workers or the
  main thread, OOD score, post-processing). `segModels` (≤ `SEG_MAX_MODELS` = 4, least recently selected
  evicted) is the registry; **Remember loaded models** (`segRememberModels`, localStorage preference, not PARAMS) keeps
  each Load model file in IndexedDB `webSMLM-segmodels` (stores `meta`/`files`, ≤ 4; `saveSegModelFile()`), listed after a
  reload as `saved:<key>` options (`segSavedModels`, names only at startup) and loaded on choice through `loadSegModel()`
  (`loadSavedSegModel()`); off → `forgetSegModels()`. The bundled model's folder is `SEG_MODELS_URL` (tooltips, refusals); `segModelMapCache` holds the maps of the last run so a threshold,
  seed-dynamics or in-range Pixel size edit re-runs only `segPostDistanceWatershed()`; `segJob` guards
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
    `segSizePlan`, `segMinAreaPx`, `segPostDistanceWatershed`, `segOodWindows`, `segOodScore`; constant
    `SEG_DW_SCALE`) must stay pure (no module state, no DOM), keep the constants they read on lines of their
    own, and are never ported to Python: the kit calls this exact code, so renaming or splitting one breaks
    `python tools/segmodel/segmodel.py test`.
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

- **spt** ("(Caution!) Single-particle tracking") — trackpy-inspired linking (`linkTracks()`:
  per-frame bipartite components via union-find, Hungarian assignment, greedy above
  `HUNGARIAN_MAX`=120), D per track `= MSD/(4·frametime) − locError²/frametime` from 1-step
  displacements (as the authors' sptPALM-Python pipeline), MSD cached so frametime/locError rescale
  without re-linking; ensemble MSD-vs-lag plot.
  - Tracks overlay: line width = `view.zoom` (one srFull pixel, never `mag·view.zoom`), clamped;
    the % sample draws once per track id over the full list (stable subsets).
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
     no limit) is one rule, `segAreaPasses()`, behind two things: the per-cell tracking gate in
     `linkTracksPerCell()` (headless `analyze()` too) and every cell overlay (committed Segmented image, SR
     overlay, live raw-panel mask), so what is shown is what Track tracks. The area histogram keeps all cells
     (the limits are chosen on it); Track rejects Min. > Max. The counts read "N cells tracked of M found"
     (`segCountText()`). A limits change (`changeSegArea()`) repaints and recounts from the label areas held
     (`segmentedImageData`; the live mask's `areas`, which `segmentWithModelCore()` returns), never re-segments;
     the cached cell sets and the SR overlay canvas are keyed on the limits (`segAreaGate()`), the cells' hues on
     all cells, so a cell keeps its colour. A new mask sets Max. to its largest cell before the first paint (also when the other method's mask was there).
  - Interactive watershed is a 2D port of Fiji Interactive-H-Watershed (`hWatershedLabels()`;
    BSD-3-Clause notice in the HTML head banner). `Load source image` accepts one separate
     2D image for segmentation while localization keeps its movie or CSV; the button is
     enabled only while Apply segmentation is checked. That image takes priority over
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
    a streaming session; live starting clears a committed Watershed/model mask (a loaded mask stays). A new mask from
    another kind (a source image, an imported mask, the other method) sets Max. cell area to its largest cell. **Crop**: `applyCropToRaw()`/`uncropRaw()` keep Apply ticked and the method;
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
    Data projection with its frame count, the frame shown live, a named source image; "Apply segmentation is off — it would
    segment …" while unticked; the crop's region appended), with no static text (`_segInfoReady` keeps the startup call, which runs
    above the liveStreaming module, from reading `liveStreamState` early). `syncSegSourceInfo()` (from `syncSegRows()`,
    `syncSegModelInfo()` and `presentStack()`) and `syncSegModelInfo()` log them through `segLogStatus()`, once per change of
    text: `Segmenting: …` (not "nothing loaded yet", not the Apply-off wording, not the live wording, which live mode's own start
    line says), `Model: …` (`segModelLine()`; a fresh load has its own "loaded" line, so none follows it, and choosing a model
    again after another method says it again), `Last run: …` (`segLastRunText()`, also when Min./Max. cell area changes the
    count) and, in live mode, `Live: …` (`segLiveStatus()`) at most once per `SEG_STATUS_LIVE_LOG_MS` (10 s) and only between
    runs, never per mask. `segModelInfoText()` (the model line and line 2, with "computing…") and `segSourceText()` stay readable
    for the terminal, the tests and the simulated live experiment. A model's lines call its post-processing "cell splitting"
    (the distance-watershed that cuts touching cells apart from the model's two maps), never "watershed", which is the Watershed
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

- **pipeline** — Localize, drift and calibration are each a DOM-free `*Core(config, stack, hooks)`
  plus a thin interactive wrapper; `analyze()` calls the cores directly. New analysis logic belongs
  in a core when it should work headlessly. See `docs/DOCUMENTATION.md` §8.
  - `runCore()`'s `checkLocsMemory()` warns, then **stops** the Run (keeping partial locs) at a
    calculated reserve: budget − the following render − in-flight worker frame batches − the stack
    cache. It works through a shadowed `shouldStop`, so every existing stop check applies (also
    headlessly).
  - Never `delete` a property from hot, large loc arrays (V8 dictionary mode ~doubles memory); set
    `undefined`.
  - Raw preview during GPU-fit runs keeps a small ring of recent frames and shows the newest one
    whose fits are back.
  - `_sessionEpoch`: every long action captures `myEpoch = newEpoch()` and checks
    `staleEpoch(myEpoch)` before later writes (especially after an await); button re-enabling is not
    epoch-guarded.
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
    `loadMovieFiles()`, which clears the outputs first; a selection that mixes a model with other files is
    refused, several models load the first.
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
  - Hotkeys (`wireHotkeys()`, matched by `e.code`): Alt+1..0 action buttons, Alt+Shift+1..0 module
    sections in sidebar order (`HOTKEY_SECTIONS`: Localisation, Rendering, Drift, Memory, PCFO, 3D
    calibration, Simulation, sSMLM, smFRET, SPT — reorder it with any section move), Alt+T terminal,
    Alt+P/F/S pixel size, frame time, panel layout (any Shift state).
  - `makeNavigator()` handles pan/zoom; click tools check `wasDrag()` so a pan doesn't plant points.
  - Mem readout (`updateMemReadout()`, polled): webSMLM's estimate (movie cache, locs, render, PSF kernel,
    loaded segmentation models, live segmentation cache), plus real heap/device RAM where
    the browser exposes them (not Safari). `maybeShowMemWarning()`: one pop-up per page load on
    constrained devices.
  - Open issue: a zoomed crop view sometimes reverts, cause unknown; `refitCanvases()` logs a temporary
    diagnostic naming the trigger when it discards a non-fit view. Remove once explained.

- **liveStreaming** (`window.webSMLM.liveStream`, experimental) — chunks from a Micro-Manager bridge
  (`tools/webSMLM-livestream-bridge.mjs` via `#liveStreamChunkInput`, or an opt-in outbound
  WebSocket) are each localized by `runCore()` and appended; the first chunk arms a session, the
  top-level Stop ends it. No FTM. New table filters and crops are refused while streaming. With Render as =
  Point cloud the render cadence updates only the point cloud (`rerender(true,false,true)`, see render); the
  idle and the final render make the bitmap.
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
- **table** — "View data/filtering": column-oriented (`tableColumnInfo()`, `tableColumnValue()`,
  `tableRowFromLoc()` only for the ≤ `TABLE_CAP` shown rows; `topKSorted()` instead of full sorts), so
  10M+ locs stay workable. Filters are `(L, i) => bool`; `parseFilter(str, cols, valueOf)` is shared
  with the track table. The SR crop tool pushes an x/y clause into the same `_tableFilters`.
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

**Sidebar**: top level = Structure type, Frames to simulate (no maximum; `checkSimMovieSize()` refuses over the
memory budget — half of it on a memory-constrained device, `SIM_MOVIE_CONSTRAINED_SHARE` — and warns from 1 GB, naming the TIFF size), Emitter density preset, Physics detail preset,
then a 2×3 `.btnrow` (`simToolsRow`: Preview PSF, Calib. 3D stack, Load/Save ground truth, View ground truth,
Compare to GT — disabled, never hidden, when unavailable: `updatePsfModelUI()`, `setViewGtBtn()` →
`syncGtFileBtns()`); sub-groups Sample (incl.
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

**Structures.** Filaments + ring: one sine drives y and z (a z error looks like a y error), and 1-D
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
  (hence FTM's barrier phases).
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
- **The two image panels are capped to the visible viewer** (`canvas#raw,#sr` `max-height:var(--panel-max-h)`, set by
  `updatePanelMaxHeight()` = `innerHeight` − the canvas's top in the document − the title row below it, at least 320 px;
  called at startup, on window resize, from `applyLayout()` and after the fonts load). The canvases keep `width:100%` and
  `aspect-ratio:var(--frame-ar)`, so a frame that fits keeps its natural panel and a tall or cropped one gets a panel-wide,
  capped box in which the existing fit (`fitRawZoom()`/`fitZoom()`, centred, black bars) places the whole image; the backing
  store is `clientWidth/Height × dpr` (`setupPlot()`), so there is no multi-megapixel strip. Both canvases get the same cap, so
  the panels stay equal; `min-height` (plots 320, the smFRET trace 480) still wins, the stacked layout for very wide frames and
  the ≤ 860 px rules are unchanged. The cap depends on what sits above and below the canvas, never on its own height, so the
  ResizeObserver refit it triggers cannot loop. Zoom, pan, crop corners and the overlays use the client size already, so they
  map correctly with bars; test: `tests/cpu/test-seg-panel-fit.mjs`.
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
- Set up (Diagnostics button, `setup:mm`, `plugin:release`): `tests/harness/test-mm-setup.mjs` (no network, nothing installed: doubles for fetch,
  processes, Micro-Manager and `gh`; every security promise has a test that fails when the code is broken; the real dashboard page in Chromium).
- Segmentation models: `tests/io/test-segmodel-format.mjs` (sniff, every refusal R0–R14 and R13c, `macPerPx`),
  `tests/cpu/test-segmodel-cpu.mjs` (interpreter, halo, tiling, the core, the worker pool),
  `tests/cpu/test-segmodel-conv-exact.mjs` (the CPU conv and upsample against their oracles bit for bit at the
  model's shapes and tile sizes, and the conv scratch inside the arena; `--model <abs>` reads the shapes from a
  file's header; about 110 s),
  `tests/cpu/test-segmodel-ui.mjs`, `tests/cpu/test-segmodel-headless.mjs` (`analyze()` and the CLI),
  `tests/cpu/test-segmodel-live.mjs` (the live source: cache units, live labels = one-shot labels bit for bit on CPU and
  GPU, scheduling, marker rule, retry, refusals, new-data clears, no detect/fit pool; GPU rows SKIP without WebGPU),
  `tests/cpu/test-seg-area-gate.mjs` (Min./Max. cell area: display = tracking, repaint, counts, caches),
  `tests/cpu/test-seg-post-worker.mjs` (the post-processing worker: labels bit for bit, latest wins, no-worker fallback,
  the longest main-thread task on a 2048² mask, "computing…", the GPU name),
  `tests/cpu/test-seg-model-invert.mjs` (Invert intensity: off = before bit for bit, the XOR, keys, command, settings),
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
  `tools/segmodel/tests/` are `test_baselines`, `test_bridge`, `test_check`, `test_cli`, `test_config`,
  `test_deepbacs_split`, `test_dist_targets`, `test_download`, `test_downstream`, `test_env`, `test_eval`, `test_export`,
  `test_gate4_export`, `test_gate4_protocol`, `test_gate4_score`, `test_metrics`, `test_model`, `test_norm`,
  `test_overlays`, `test_paths`, `test_prepare`, `test_registry`, `test_report`, `test_results`, `test_seeds`,
  `test_smoke`, `test_synth`, `test_targets`, `test_throughput`, `test_train`, `test_tune` and
  `test_tune_parallel`). That run includes `test_smoke`, the end-to-end `all --config config/smoke.toml --from
  download --offline --no-baseline`; `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` skips it (set it for a review run). The kit's
  bridge also runs inSiliScope's viewer module (`node/isc-bridge.mjs`; `download` fetches the module into
  `temp/segmodel/vendor/`, it is never committed, and `bridge.contract_check` pins its ABI and one scene's hash).
  `tests/fixtures/segmodel/` holds trained fixtures, generated with
  `python tools/segmodel/segmodel.py fixtures --trained --out tests/fixtures/segmodel` (two runs give the same
  bytes; it needs Node and that module; no browser test pins a file hash, the UI test pins the citation line).
  Log texts in these tests are read unwrapped from `logHistory`, never from the
  80-column `#logText` (`readLogLines()` in `tests/lib/segmodel-fixture.mjs`); `launchPage({highPerfGpu:true})`
  or `WEBSMLM_HIGH_PERF_GPU=1` picks the discrete GPU on a machine with two.
- `tests/{gpu,cpu,io,livestream,harness,validation}/*.mjs` (Node + Playwright, installed via `tools/`; see `tests/README.md`): correctness
  tests (`test-*.mjs`, e.g. foundation, gpu-correctness, frame-cache-integrity, frc-gpu, smFRET) and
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

(requirements in the plugin's README: MM 2.0, JDK 11+, Maven 3.6+; without `mvn`, use `javac`/`jar`
with the jars `pom.xml` lists). Confirm the jar contains the change (`jar tf`/`javap`). `target/` is
gitignored; distribute jars via a GitHub Release asset (`npm --prefix tools run plugin:release`, see Branch & release workflow).

## Branch & release workflow

- **`main`** is live (GitHub Pages `hohlbeinlab.github.io/webSMLM/webSMLM.html`, archived on
  Zenodo). **`webSMLM_local`** is the dev branch — work there.
- Push to `main`, merge or release **only when the user explicitly asks.** Release = commit on
  `webSMLM_local` → push → `git checkout main && git merge --ff-only webSMLM_local` → push main.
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
  (parameter sweeps in a visible browser), `sync_hints.mjs`, `sync_cellfield.mjs`, the livestream
  bridge, and `segmodel/` (the learned-segmentation training kit: every spec §13.1 command, from `setup` to
  `report`, and `all` for the whole chain; its `README.md` is the guide; `timelapse` makes the growing-cell movie of the
  simulated live experiment and is not a pipeline step).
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
  sub-group's divider too), `hint-pcfo`, `hint-calibration`, `hint-detectfit` (incl. gain/offset),
  `hint-render`, `hint-drift` (incl. NeNA/FRC), `hint-validation`, `hint-sSMLM`, `hint-smfret`,
  `hint-spt`. A popup's paragraph order follows its sidebar's field order.
- **Quick guide** (`helpBtn`) is thin, hand-authored UI copy: intro, the 5-step Guided workflow,
  Acknowledgements, Licence & author. `README.md`'s Guided workflow is a copy; update both together.
