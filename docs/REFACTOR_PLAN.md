# webSMLM — Roadmap

Forward-looking notes only: things worth remembering and testing later, not a
history. Shipped features — and the implementation detail behind them — live
in [`../CHANGELOG.md`](../CHANGELOG.md); this file doesn't duplicate it.

## Next

- **WebGPU workgroup headroom above the spec default** (build 2026-11-10a) — `initGpuEngine()`
  deliberately takes the default device limits (see MODULE: gpu), which caps `wg1D` at 256
  invocations. On an Intel Xe-LPG adapter the hardware allows 1024, so `tuneGpuWorkgroup()` never
  gets to try 512 or 1024. Measured on that adapter, requesting the adapter's limits changes nothing
  else that matters — the fit batch stays bound by `gpuBatchMb`, viewport chunks by the `1<<22` cap
  and PCFO by its own 128 MiB cap; only the render chunk (8.4M → 67M locs) and the whole-image render
  cap (33.5M → 537M px) grow, both into allocations the viewport path exists to avoid. So the
  question is narrow and answerable: request `maxComputeInvocationsPerWorkgroup` and
  `maxComputeWorkgroupSizeX` **alone**, re-run `bench-*` on more than one vendor, and keep it only if
  a larger workgroup measurably wins. Until that measurement exists, defaults keep every device and
  browser on the same numbers.

- **Ground-truth scoring findings** (v0.12.0-dev, build 2026-09-04e) — measured once **Score vs
  truth** (MODULE: validation) made them measurable, and worth acting on:
  - The default **Filaments + ring** test object overstates lateral error by roughly 50%, and not
    through defocus: at the *same* depth band its lateral RMSE is 22.7 nm against 14.6 nm for a
    uniform 3D volume at identical emitter density. The cause is self-crowding — emitters lie along
    1-D curves, so 15.3% of them sit within 500 nm of another simultaneously-active emitter versus
    ~7% for the scattered structures, and overlapping PSFs go through a single-emitter fitter.
    Accuracy figures quoted from the default object are pessimistic; prefer **Uniform 3D volume**
    (statistics) or **Tilted plane** (diagnostics). Worth revisiting whether the default should
    change, which would alter every existing comparison.
  - **Sub-plane z placement**: blending two PSF *intensities* is not interpolating the PSF's
    *width*, and a mixture of two differently-wide PSFs is broader than the one halfway between
    them. Measured: at a 25 nm kernel z step blending and nearest-plane are indistinguishable
    (axial RMSE 82.4 vs 80.4 nm, uncertainty ~2.7 nm); at 100 nm blending is worse (84.7 vs
    81.8 nm). Currently handled by warning above a 50 nm step. A width-aware interpolation (or a
    spline through the z-stack, which the cubic-spline PSF item below would bring anyway) would
    remove the trade-off rather than manage it.
  - Done since (2026-09-04h): **Phasor 3D vs Gaussian MLE 3D** on one scored stack — axial medians
    23.4 / 23.8 / 24.6 nm (phasor3d / mle3d / gaussmleEll), within 5% of each other; phasor better
    near focus, MLE better at depth, phasor ~55% worse laterally.

- **Simulator realism, after the 2026-09-19 photophysics/background/scoring work** — what it
  showed and what it leaves open:
  - **The detector's sensitivity limit is a measured number, and k = 4 sits at the knee** (build
    2026-10-17e, `tests/validation/bench-detection-sweep.mjs`; 2D movie, log-normal blink brightness
    CV 1.5, sparse, spherical MLE, shape test off, two seeds, backgrounds 10 and 40 photons/px).
    Wavelet, k = 2 → 8: detection reaches 50% at ≈ 165 → 520 photons/frame; recall of blinks of
    300–1000 photons falls 0.83 → 0.33 (bg 10), false positives per 1000 frames 224 → 5. Against ≈ 3500
    true positives per 1000 frames (at k = 4) that is 0.6% false at k = 4 and 1% at k = 3 on a clean background;
    at bg 40 it is 0.7% at k = 4, 1.4% at k = 3.5, 4% at k = 3 and 12% at k = 2.5. Lowering k to 3.5
    buys 4–5 points of recall in the 300–1000 band for up to 2× the false positives (bg 40), so the default
    stays. DoG gives about half the wavelet's false positives for slightly fewer detections at the same k
    (recall 0.67 against 0.70 at k = 4, bg 10).
    The box filter's plain intensity threshold looks better than both on this movie (threshold 16:
    recall 0.83–0.86 with 1–26 false positives) but only because the simulated background is flat;
    its threshold is in raw filtered intensity, so it depends on gain and offset, and a structured
    background would break it — not a reason to change either default.
    Still open: the simulated frames have no structure at the PSF's own scale (hot pixels,
    out-of-focus light, autofluorescence), which is what makes real false positives, so the false-
    positive columns are a floor. Repeat with out-of-focus emitters (Zernike PSF, `simulation_hazeRatio`)
    and on the real datasets before moving a default.
  - **NeNA vs ground truth, first data point**: 2.9 nm (NeNA) vs 3.4 nm per axis (scored), on one
    multi-blink run. One point is not a validation — repeat across photon levels and blink
    lengths, since NeNA's consecutive-frame pairing favours long, full-frame blinks.
  - **A smooth background does not stress the detector** (the band-pass removes it); it costs
    precision instead. What would stress it is background with structure at the PSF's own
    scale — which the out-of-focus emitters provide: 5.8% of localizations on a 'max' run were
    out-of-focus light. A filter that rejects them (σ or photon based) can now be scored.
  - Not modelled, in rough order of how much they would change a conclusion: per-pixel sCMOS gain
    and read-noise maps (demoCam_SMLM_MM has them — see `docs/design/SIMULATION_PARITY_DEMOCAM.md`),
    a separate short-lived triplet state, fixed-dipole emission, field-dependent aberration.
  - `docs/design/SIMULATION_PARITY_DEMOCAM.md`'s demoCam column is stale for every row the 2026-09-19 builds touched.
  - **Structure FOV**: `simulation_structureFov` has no sidebar control, nothing steers `driftpx`'s
    direction to explore a larger structure's margin, and no log line reports how much of it drift
    swept into view.
  - **No headless generator**: `analyze()` can score a session's simulation (`scoreVsTruth`) but
    cannot generate one; a `config.simulate` path would make simulation sweeps scriptable.
  - **Rotate movie vs ground truth**: a simulation made with Rotate movie set drops its truth (it is
    in unrotated coordinates); rotating the truth with the frames would lift that.
  - **Microtubule background**: Cell contrast is off for the cell field; drive it from the real cell
    footprints instead.


- **Double-helix mask: shape, not sign.** The sign of z is recovered decisively since the worker
  dispatch was fixed (build 2026-09-20g). What remains is cosmetic-but-real: this phase-only
  Gauss-Laguerre construction throws a lot of light into satellite rings (8-14 maxima above 40% of
  peak, depending on depth) rather than two clean lobes, which forces a detection-merge step (on the `psf_fitting`
  branch) and costs recall. Worth trying: other modal lines, a wider waist, an
  amplitude-carrying mask, or fitting a published phase map.

- **WebGPU follow-ups** — the shipped path is opt-in and CPU-fallback safe, but a few GPU-specific
  limits remain worth revisiting:
  - Candidate acceptance differs slightly near the CPU f64 / GPU f32 boundary; current tests guard
    exact detection count and bounded accepted-set drift, not bit-identical accepted sets.
  - Detection was tried on WebGPU and removed after measuring slower than the worker-pool CPU path;
    only revisit with a different algorithm, not a straight port.
  - GPU batch sizing (`gpuBatchMb`/`gpuInflight`/`gpuFlushMs`) is settings-JSON/headless tunable for
    benchmarking, but intentionally has no sidebar UI until real users need it.
  - **Profile CPU-side detection to find a real overall-Run speedup** — asked directly why GPU phasor
    is only ~10% faster overall than GPU MLE despite a large (1.5x-35x) isolated fit-stage speedup:
    per **fit**'s own paragraph in CLAUDE.md, CPU-side detection (8 worker threads, identical cost
    regardless of fit method) already dominates a Run's wall time, so fitting was never the bottleneck
    for either method — no amount of smarter GPU auto-tuning/dispatch for phasor's own fit stage can
    move the *overall* number much further (Amdahl's law: the piece being sped up is already small).
    Detection itself was already tried on GPU and found slower (see the bullet above), so the
    remaining lever is profiling/optimizing the CPU band-pass + local-maxima detection path itself
    (`detectSpots()`, MODULE: detect) to find where its own real cost actually goes — not yet started.

- **Cubic-spline PSF fitting** (`picasso/fitting/splinefit.py`) for PSFs that deviate from
  Gaussian — meaningfully bigger scope than the rotated-elliptical MLE fitter (shipped): its own
  3D calibration volume and PSF-model representation, not just another free parameter. Key
  references: Babcock & Zhuang, "Analyzing Single Molecule Localization Microscopy Data Using
  Cubic Splines," *Sci. Rep.* 7, 552 (2017); Li et al., "Real-time 3D single-molecule localization
  using experimental point spread functions," *Nat. Methods* 15, 367–369 (2018).

- **File-size/modularity strategy for `webSMLM.html`.** Splitting the *core* app across multiple
  files was ruled out — `file://` blocks `fetch()`/dynamic `import()` under CORS in Chromium,
  inconsistently across browsers, breaking the "download and it just works" promise. Current
  approach: lean on the `MODULE:` banner convention plus the top-of-file **MODULE INDEX**
  line-number comment. Still on the table if the file keeps growing:
  - **Dev-time-only source split, single-file at ship time** — a `tools/`-tier build script
    concatenates `src/*.js` fragments into the final `webSMLM.html`, solving editability without
    touching the deployed artifact or the `file://` promise. Not implemented; revisit once the
    MODULE-banner approach alone stops being enough.
  - **Split SPT/smFRET out as their own single-file sibling apps** (`webSPT.html`, `webFRET.html`)
    — considered and set aside: they'd share too much of webSMLM's own pipeline (TIFF loading,
    worker pool, table/render/export) to cleanly separate, and some real analyses combine SPT and
    smFRET directly (Fontana, Fijen, Lemay, Mathwig & Hohlbein, *Lab Chip* (2018),
    [10.1039/C8LC01175C](https://doi.org/10.1039/C8LC01175C)). Revisit only if a future module
    needs almost nothing from the shared pipeline.

- **Nikon ND2 loading** — deliberate scope limits, not oversights:
  - **Multi-channel and non-16-bit** files throw a clear unsupported-format error rather than
    attempting to misread them.
  - **Multi-file ND2 concatenation** — TIFF's own `loadTiffFilesAuto()` can combine several
    single-frame files into one stack; ND2 can't yet.
  - The trailing `ND2 FILEMAP SIGNATURE NAME 0001!` index chunk isn't used as a shortcut —
    `readNd2ChunkHeader()` still walks the whole chunk chain linearly. Fine at the sizes tested
    (indexing cost scales with frame count, not file size beyond that), but a genuinely huge ND2
    file could benefit from reading this index instead.

- **FTM (fast temporal median filter)** — remaining gaps:
  - Scrub-preview speed at large frame sizes (measured, 8 workers: ~23 ms at 128×128 up to ~510 ms
    at 1024×1024 per scrubbed frame — fine smaller, laggy for rapid dragging on large ones). A
    finer row-band split, or reusing detect/fit's frame-batch workers differently, are options.
  - The worker-parallel Localize path only reports progress at chunk boundaries (no intra-chunk
    granularity, unlike the serial path) — would need a new worker message type (periodic progress
    pings ahead of the final result); not attempted since the barrier structure (see CLAUDE.md's
    Web Worker gotcha) already makes that a bit delicate.
  - `fitFirstFrame`/`fitLastFrame` (the analysis frame range) stays a *separate* range from FTM's
    own independent Start/End (which frames the filter itself runs over) — no UI for the latter yet.
  - A real (not synthetic) per-candidate MLE fit-time regression was reported on GATTA-PAINT data
    with FTM on (~160→270 µs/candidate) that a synthetic A/B test couldn't reproduce — likely the
    Newton solver needing more iterations on real corrected-background statistics, not yet
    confirmed against real data.

- **Spectrally resolved SMLM (sSMLM)** — remaining, not yet implemented:
  - **Multi-order chaining** (0-1-2-3+, matching `sSMLMAnalyzer`'s `sSMLMA.java` full feature set)
    — true higher orders (2nd, 3rd) are a distinct question from the ±1st-order symmetry already
    confirmed; nothing examined so far demonstrates a genuine 2nd-order signal at a *different*
    distance from the 1st-order band, so this still needs its own dataset/validation, not just the
    algorithm.
  - **FFT-based automatic angle/distance detection**, matching `sSMLMAnalyzer`'s
    `AngleAnalyzer.java` (render localizations to an image, 2D-FFT it, find the dominant periodic
    peak — not a drop-in for webSMLM's own inline FFT, a 1D radix-2 transform for FRC). **Preview
    pairs**' distance/angle histograms cover the same "find my window" need more simply for now.
  - A minimum-neighbour-count spatial consistency filter (reject sparse false pairs with too few
    nearby confirmed pairs) — `sSMLMAnalyzer` has one, webSMLM doesn't.

- **smFRET/ALEX integration** — the sSMLM-style acquisition mode (one movie, a diffraction grating,
  prism/polychroic splitter, or dual-view/image-splitter giving a donor/acceptor pair per emitter)
  now has a complete, real-data-verified v1 pipeline: SOI detection (**Localize SOI**),
  donor/acceptor pairing via either of two methods (**Pair DD + DA**, **Via distances and angles**
  reusing **Pairing (sSMLM & FRET)**'s own distance+bearing-angle matching, or **Via channel
  matching** for a spatially-separated dual-view setup — a from-scratch point-registration/affine-
  transform approach with its own **Alignment overlay** visual QA), role disambiguation
  (**Position donor?**), ALEX-aware DD/DA/AA time traces with a per-site E/S-vs-time subplot and
  inset ROI thumbnails, and a pooled population-level **E(S) histogram** (1D or, with ALEX+AA, a 2D
  E-vs-S density plot) — all under **Get traces & E/S**, whose own **Export traces & E/S**/**Load
  traces & E/S** round-trip both the raw per-frame traces and the pooled E(S) histogram data. See
  **Single-molecule FRET** in `CLAUDE.md` for the full implementation history — this file only
  tracks what's still genuinely open. References: Kapanidis, Lee, Laurence, Doose, Margeat & Weiss,
  "Fluorescence-aided molecule sorting: Analysis of structure and interactions by
  alternating-laser excitation of single molecules," *PNAS* **101**(24), 8936–8941 (2004),
  https://doi.org/10.1073/pnas.0401690101 (introduces ALEX); Hohlbein, Craggs & Cordes,
  "Alternating-laser excitation: single-molecule FRET and beyond," *Chem. Soc. Rev.* **43**(4),
  1156–1171 (2014), https://doi.org/10.1039/c3cs60233h (review).

  **"Link DD/DA/AA"/"Filter SOIs" were built, then dropped entirely** (an independent
  acceptor-channel verification pass and a DD+DA-vs-DD+DA+AA channel-selection setting) — direct
  request, on the reasoning that **Pair DD + DA** already establishes the acceptor position, and
  AA should simply always be sampled there once paired, no separate confirmation step or opt-in
  needed. Not a gap; don't re-add without a fresh, specific reason.

  **Still open**:
  - **AIM drift correction's own reliability degrades over the course of a long acquisition as
    emitters photobleach — raised directly, alongside the ALEX-pooling fix above** (see CLAUDE.md's
    own smFRET paragraph on `smfretComputeDrift()`): AIM estimates each segment's own shift from
    whatever real localizations exist within it, so a segment late in a long movie — after
    substantial photobleaching has thinned out the population — has genuinely less/noisier evidence
    to register against than an early one, making the per-segment shift estimate progressively less
    reliable exactly when cumulative real sample drift is often largest. Not scoped further yet:
    possible directions include a bleaching-aware/adaptive segment length (widening segments later in
    the movie to maintain a comparable localization count per segment) or flagging segments whose own
    localization count falls below some confidence floor rather than silently trusting a
    poorly-supported estimate — needs real bleaching-affected data to characterize before choosing
    an approach, not a change to make blind.
  - **Accurate/corrected FRET.** RAW E (= DA/(DD+DA)) and S (= (DD+DA)/(AA+DD+DA)) are already
    computed and shown — per-sample in the pooled **E(S) histogram**, per-site-per-time in the Time
    trace plot's own E/S-vs-time subplot. (`pooled_E`/`pooled_S` are no longer saved in **Export
    traces & E/S** — dropped as pure duplication, directly recomputable from the exported
    `photonsDD`/`photonsDA`/`photonsAA` arrays.) What's still missing is the FULL correction on top of
    these raw values — leakage/crosstalk, direct excitation, and a γ-factor derived from the
    population structure on the 2D E–S histogram — a distinct, later step, deliberately deferred per
    the references above.
  - **A hybrid MLE-position/aperture-intensity extraction mode, raised directly after confirming a
    real bias-variance trade-off between the two** (see CLAUDE.md's own smFRET paragraph on this):
    `gaussianMLEspheric()`'s own reported photon count has real-world scatter matching its own
    Cramér-Rao bound, which is genuinely, unavoidably worse than naive photon-counting statistics
    because it jointly estimates 5 correlated parameters (x, y, N, bg, sigma) — confirmed directly via
    `tests/gpu/test-mle-vs-aperture-variance.mjs` (CRLB ≈2x the naive floor, matching MLE's own
    empirical std within a few percent). `apertureIntensity()` pays a much smaller version of the same
    tax (no joint position/width fit, only a background percentile), so its own variance is closer to
    the naive floor, at the cost of a real, known systematic undercount bias. Idea (not scoped, "think
    later"): use MLE for sub-pixel POSITION (this correlation penalty doesn't apply nearly as strongly
    there) and evaluate aperture photometry AT that refined position for the photon COUNT — aperture's
    own lower variance without inheriting MLE's N-specific precision penalty. A related, also-deferred
    idea from the same discussion: for a non-converging fit, fall back to aperture photometry instead
    of reporting a flat rejected `0`, recovering partial signal rather than none. Needs real design
    work before implementing: exactly how a "fixed position, aperture-for-intensity" mode would be
    exposed (a new `smfretApertureMode`-adjacent toggle? Always-on once an MLE position exists?), and
    whether it belongs in smFRET specifically or as a general fit-module option.
    **Partly superseded (v0.12.9):** smFRET's "Background from annulus"
    (`smfretAnchorBg`, `gaussianMLEsphericFixedBg()`) anchors bg to the annulus and fits x,y,N,σ —
    it already brings MLE trace noise level with aperture photometry on real data. Remaining follow-ups:
    - (Done, build 2026-09-23b: GPU kernels and the rotated elliptical fitter.) Least-squares still fits
      bg freely.
    - A general Localize option ("Background: fit / from local annulus") — the same σ↑/bg↓ degeneracy
      inflates N there too (~9% of fits at 150 photons, ~50% at 800 photons with a PSF 1.5–2× σ_PSF);
      touches the shared worker/GPU fit paths, so needs its own CPU/GPU parity testing.
    - A soft Gaussian prior on bg (instead of fixing it) would keep the CRLB honest about background
      uncertainty; worth trying if the few-% undercount or optimistic lpx matter in practice.
  - **Headless/NDJSON export for Get traces & E/S.** `config.smfretLocateSOI` covers SOI detection
    headlessly; the time-trace extraction itself (`getSmfretTimeTraces()`) has no headless path yet.
    The existing streaming-NDJSON precedent (`spt_tracks.ndjson` via `makeRecordEmitter()`) is the
    natural shape to reuse — many molecules × many frames is too large for `analyze()`'s own return
    value — one record per molecule with its own DD/DA/AA-vs-frame arrays (or one record per
    molecule-frame — TBD).
  - **A "Donor vs acceptor" control** exposing `pairCore()`'s own existing directional 0th/1st-order
    role classification under smFRET's own donor/acceptor terminology, rather than silently assuming
    the convention `pairCore()` already uses (0th = donor-side) is the physically correct one for
    every setup. Only applies to **Via distances and angles**; **Via channel matching** has its own,
    separate **Position donor?** disambiguation already.
  - **Per-localization ALEX frame-role tagging on a GENERAL, non-smFRET-SOI localization set.**
    Today's DD/DA/AA sorting only ever applies to `smfretSOI` sites via **Get traces & E/S**; an
    ordinary Localize run's own output has no per-loc frame-role tag at all. Also still open: a
    genuine period/pattern control for ALEX cycles longer than a simple 1st-frame + period-2
    alternation, or explicit frame-index lists.
  - **Whether Localize SOI should gain a second averaging mode.** An ordinary Localize over the same
    frame range, then `tempClusteringXY < N` with `tempClusteringMemory <= inf` (table module,
    shipped), collapses every recurrence of the same physical site into one event with a real
    photon-weighted position and an `nMerged` blink count, instead of a heuristic centroid on a
    smoothed average image — usable manually today via the table's own filter box, no smFRET-specific
    code needed. Composite-averaging keeps a real, distinct advantage (it can find sites too faint to
    cross the per-frame detection threshold in any single frame), so this isn't a strict replacement;
    revisit once someone's actually compared the two on real smFRET data.
  - **Embed the SOI composite image(s) in the "Export traces & E/S"/"Load traces & E/S" JSON.**
    Right now the round trip carries fitted positions, raw per-frame intensities, and the pooled
    E(S) histogram data, but no pixel data at all — a loaded-traces-only session (no movie loaded)
    can show the Time trace/E(S) plots but never the SOI composite or real ROI-thumbnail pixel crops
    (`loadSmfretTraces()`, MODULE: smFRET). Raised and considered when building Load traces —
    deliberately NOT done then: a full composite is a w×h float array (over a million values on a
    real 1024×1024 test file), and as plain JSON text that's easily 10+ MB per composite, doubled
    for donor+acceptor — a 100×+ size jump over a traces-only file (~150 KB on the same real test)
    for a feature that's a visual sanity check, not analysis data. If built, do it as an opt-in
    checkbox at export time (default OFF) rather than baking it in unconditionally, and store it
    base64-encoded binary (Float32Array bytes) rather than a raw JSON number array to keep the size
    hit down.
  - **Molecules that aren't perfectly immobilised** (tethered particle motion, or genuinely freely
    diffusing molecules) could reuse **spt**'s own `linkTracks()` instead of a fixed-xy assumption —
    a distinct, later option, not needed for a genuinely immobilised-molecule dataset. Reiterated
    directly ("FRET calculation can and should be available for freely diffusing molecules, but that
    is another can of worms") alongside the FRET?/module-rename round (v0.12.5-dev, see **Single-
    molecule FRET** in `CLAUDE.md`) — still just a "keep in mind for later" note, not scoped further.
  - **Dual-channel PIXEL input for an image-splitter or two-camera setup** — narrower than it used
    to be: **Via channel matching** (`alignSmfretChannels()`) already solves the single-camera
    dual-view/image-splitter PAIRING problem directly on the one already-loaded movie (splitting
    sites of interest by their own x-position gap, then registering the two point sets with a fitted
    affine transform) — no separate frame-region split or synchronised sub-stacks needed for that.
    What's still genuinely open is lower-level: an actual PIXEL-level split of a dual-view frame into
    two independent sub-stacks (so e.g. Localize itself, not just smFRET's own SOI/pairing path,
    could run on either half separately) — structurally like the raw-panel crop tool's
    `makeCroppedStack()`, but producing TWO frame-synchronised sub-stacks from one crop step instead
    of one — and, separately, genuinely new frame-synchronised DUAL-STACK loading for a real
    two-camera setup (no existing precedent to lean on there at all).

- **Single particle tracking (spt)** — deliberately deferred, not forgotten:
  - **Length-resolved D histogram** (the reference pipeline's `D_track_length_matrix`, one
    histogram per track length rather than one pooled/ensemble one — distinct from the ensemble
    MSD-vs-lag plot already shipped) and **colour-reconstruction-by-D** (the render module's
    `colorField` mechanism sSMLM's `dist` already uses could extend to `D_coeff`, but D is
    track-level, not per-loc like z/dist, so this needs its own design, not a drop-in — distinct
    from the already-shipped tracks-overlay colour-by-D, which colours the polylines, not the
    density reconstruction itself).
  - **Real `10^x`-formatted tick labels** for the D histogram's log10(D) x-axis — still literal
    log10 numbers (a deliberate v1 shortcut reusing `computeHist()`/`drawHistogram()` unchanged)
    rather than a genuinely log-scale-aware axis.
  - **Large-subnetwork exact assignment.** `linkTracks()`'s connected components above
    `HUNGARIAN_MAX` (120 points) fall back to greedy nearest-neighbor rather than trackpy's own
    recursive exact-subnetwork solver — real single-molecule (PALM-style, sparse) SPT data isn't
    expected to produce components that large; no reports of it mattering yet.

- **Let a settings JSON override a parameter's `min`/`max`/`step`, not just its value.** Today
  Save/Load Settings only round-trips `{id: value}` pairs — the bounds themselves live solely in
  the hardcoded `PARAMS` registry and can't be changed without editing the file. Letting a loaded
  JSON optionally carry `{id: {value, min, max, step}}` and apply the bounds to both the in-memory
  `PARAMS[id]` entry and the DOM control (reusing `syncParamControls()`'s write path) would let
  someone with unusual data (e.g. a camera gain far outside today's 0.001–1000 range) relax a
  boundary without touching the source. Needs a decision on whether `saveSetBtn` should emit bounds
  by default (a fully self-describing saved file) or only on request (keeping normal saves small).

- **Let Load Settings introduce whole new modules, not just parameter values.** Today a loaded JSON
  can only set values for parameters the registry already knows about. A further step would let a
  loaded file *extend* the registry itself — e.g. ship a new detection filter or fit method's
  parameters (and, harder, its code) bundled with a settings file. Needs real design (where does
  the new module's *code* come from in a single-file, no-build app? a `Function`-constructed
  snippet in the JSON? a second file?) — flagged as a direction, not scoped yet.

- **Regression test suite via `analyze()`**: fixed-seed synthetic stack → assert localization count
  and RMS error within bounds. Nothing automated exists yet (no test files, no CI). A building
  block already exists for the drift half: the synthetic generator emits `simTrueDrift`, a known
  ground-truth drift curve already used to print an interactive RMS score after **Correct drift**
  — but nothing asserts against it automatically, and there's no equivalent known-Z ground truth
  yet for 3D work. Falls out of the v0.10.0 headless pipeline API (`docs/DOCUMENTATION.md` §8) once
  someone picks this up.
- Cross-validate **MLE 3D vs Phasor 3D** on real bead data — only checked against synthetic ground
  truth and mutual self-consistency so far.
- **3D detection beyond astigmatism** — Double Helix, Biplane, etc. could be added later as
  additional methods in the `3D calibration` module, alongside today's astigmatic σ_x/σ_y-vs-z
  approach.
- Cross-validate **NeNA and FRC** against established tools (ThunderSTORM, Picasso, FRCbar) — both
  still ship marked experimental.
- **3D FSC** (Fourier Shell Correlation) — the spherical-shell counterpart to 2D FRC, once the 3D
  voxel-grid memory cost is bounded.
- **Multi-emitter fitting** for dense/overlapping PSFs, as the follow-up to the MLE **shape test**
  (`shapeTest`, v0.13.0; Smith et al. 2010). Single-emitter fitting biases positions where PSFs
  overlap, and a faster single-emitter fit can't fix that — a better initial guess doesn't help when
  there's no good single-emitter optimum to find in the first place (see the rejected phasor-seeding
  idea in the v0.3.0 changelog entry). The shape test only *drops* those fits; this would recover
  them. Investigated 2026-10-01 with a throwaway prototype of a joint two-emitter Poisson MLE
  (shared σ and background, 8 parameters) on the existing `mleNewtonFit()` generic path; not built.
  - **Design.** The shape test is the trigger (a window whose `llr` is below the threshold), a
    sequential likelihood-ratio test the selector, the shape test on the pair model the validator.
    Seed the second emitter at the residual peak of the single fit, or split the window along its
    principal axis for merged pairs; keep the better converged solution. Both maxima of one pair
    give the same solution, so de-duplicate emitters closer than ~1 px within a frame (and against
    kept single fits). Each emitter gets its CRLB from the *joint* Fisher matrix, so the overlap
    shows in the precision. ThunderSTORM's multi-emitter fitting (`MFA_MLEFitter`) does the same:
    add an emitter while the χ² p-value of −2·ΔlogL (degrees of freedom = the extra parameters) is
    below 1e-6, at most 5 per region (`CrowdedFieldEstimatorUI` defaults); for one extra emitter
    (3 parameters) that is 2·ΔlogL ≈ 30.7. The method originates in Huang, Schwartz, Byars & Lidke,
    *Biomed. Opt. Express* 2, 1377 (2011), already cited for the box filter. Use that p-value; the
    prototype's threshold of 25 gave no false splits either.
  - **Measured on synthetic pairs** (σ 1.3 px, 100 nm pixels, background 10 photons; 2·ΔlogL > 25):
    1500 photons each, equal brightness: 89% resolved at 1.5 px, 100% from 2 px (single-fit error
    73 → pair-fit 15 nm at 1.5 px; 147 → 7 nm at 3 px). 500 photons: 56% at 2 px, 99% at 2.5 px.
    Brightness 1:3 at 1500 photons: 90% at 2 px. Single emitters were never split (0% of trials).
    A pair refit costs 0.4–1.6 ms on the CPU (unoptimised generic driver) against 0.05 ms for a
    single fit.
  - **Measured on simulated movies** (300 frames, 128×128 px, Gaussian PSF, 2000 photons; Compare to
    GT, recall *no test → shape test → shape test + rescue*): density 0.1: 66.3% → 59.6% → 68.3%;
    density 0.3: 37.6% → 26.2% → **42.1%** (2717 failing windows, 2046 of 2622 refits became two
    emitters); density 0.6: 20.7% → 9.5% → 25.1%; density 0.3 at 600 photons: 71.4% → 62.4% →
    73.7%. Precision stayed ≥ 99.9% (3 false positives at density 0.3) and the lateral median error
    5–8 nm (12 nm without the test at density 0.6). About a quarter of the failing windows stay
    unresolved: three or more emitters, or pairs too close. Refits cost ~0.65 ms each, ~1.7 s of
    single-thread CPU for the density 0.3 movie.
  - **Risk: an aberrated PSF.** With the astigmatic Zernike PSF fitted by the Gaussian model
    (density 0.1), 2239 of 2424 refits became phantom pairs: precision 99.2% → 68.8%, lateral median
    error 7.8 → 22.9 nm. The shape test misfires there for the same reason, so the rescue needs a
    gate. A bare failing fraction does not separate the cases (54% at density 0.6 with a Gaussian
    PSF, 61% for the aberrated PSF at density 0.1); the fraction of *isolated* candidates (no other
    maximum within the window) that fail the shape test should, but is untested. The proper fix is
    a PSF-matched model: `psfmle` on the `psf_fitting` branch uses the real PSF and would take the
    same two-emitter wrapper (it would also need `llr`/`rnVar` and `acceptShape()`; see CLAUDE.md).
  - **Integration difficulty.** Small: the two-emitter model, seeding, selection and de-duplication
    (~60 lines). Small to medium: the CPU, worker-pool, serial and live-preview paths (refit the
    failing windows after each frame's single fits; no change to the worker message format).
    **The GPU path is the hard part**: the workers only detect and pack the K×K fit window, so a
    pair has no larger region to work on. Either a second phase on the worker pool that re-reads
    the failing frames and refits on the CPU (medium; ~500k refits for a 2.5M-candidate run is
    ~45 s on 8 workers), or a 2-emitter WGSL kernel (`wgslGaussJordan(8)` is parameterised) plus
    packing larger windows for the failing candidates and CPU/GPU parity tests (about the GPU half
    of the shape test again). Three or more emitters is the same loop (11 parameters at three);
    the 3D elliptical/astigmatic case (eleven or more parameters, weaker identifiability, and the
    aberration problem above) is out of scope.
  - **Open decisions.** Two emitters per region, or up to ThunderSTORM's five; the worker-pool
    second phase or the GPU kernel for GPU runs; on by default (as the shape test) only with the
    isolated-fit gate, opt-in without it; whether a rescued emitter is marked (CSV column/flag).
    Recommended first version: 2D spherical Gaussian only, up to two emitters, CPU and worker
    paths, GPU runs through the worker-pool phase, gated.
- **Robust detection threshold.** `mean + k·σ_noise` is computed over the whole filtered frame
  including signal, so at high blink density the threshold rises and dim localizations get
  silently dropped — detection sensitivity is density-dependent. Consider MAD or a low percentile
  of the filtered image instead. Also: threshold statistics currently include border pixels never
  searched for maxima; and plateau handling needs a look — the local-maximum test uses strict `>`,
  so two equal adjacent pixels can both survive as separate localizations from one emitter.

  **Feasibility check (2026-09-13), real GATTA-PAINT data + a line-for-line port of Picasso's own
  `identify_in_image`/net-gradient detector for comparison:** a naive MAD (sort a copy of the frame,
  twice) is 10-33x slower than the current threshold and gets worse with size — not shippable. MAD
  via quickselect (median + MAD-of-deviations, two O(n)-average selections, no full sort) is the only
  realistic version: ~2x the current threshold's cost at 1024×1024 (the current mean+k·σ is
  essentially free, ~O(n), next to the band-pass itself). A single percentile via quickselect is
  cheaper still (~1.2x) but has no size/density-stable default the way `k` does. Picasso's own
  single-parameter net-gradient detector was, surprisingly, the SLOWEST option tested — 6-7x the
  current cost at every size and worsening with frame size — because its local-maxima test is a
  naive box×box window scan with no separable acceleration (numba JIT buys it a constant factor, not
  a change in that O(box²·w·h) scaling); "one parameter" isn't "cheap" here. **Open question, not yet
  tested**: could just lowering `k` in the current formula recover the same dim localizations MAD
  does, without the cost? Likely not robustly — MAD's real benefit is that its noise estimate stays
  roughly constant as density varies *within* one movie (high breakdown point), while a single fixed,
  manually-lowered `k` has no such adaptivity: tuned low enough to help on a dense frame, it would be
  too permissive (more noise false-positives) on a sparser frame from the same movie. Needs a
  synthetic density-sweep check before treating either claim as settled.
- **σ_PSF estimation from the data**, instead of a fixed, user-supplied value.
- **Photon calibration beyond a single scalar gain/offset.** Single-image gain/offset estimation
  from the data itself (PCFO, a photon-transfer-curve variant) shipped in 0.10.2. A scalar still
  reasonably approximates an EMCCD chip, but most current SMLM runs on sCMOS, where gain, offset
  and read noise are all pixel-dependent — still open: **per-pixel** calibration maps, with a noise
  model that uses them.

  **Complexity comparison, Huang/Picasso vs. ACCéNT** — both reduce to the SAME two-step shape: (1)
  per-pixel offset + read-noise from dark data alone, a simple temporal mean/variance pass,
  architecturally identical to FTM's own per-pixel temporal computation (already proven at scale
  here); (2) per-pixel GAIN from a per-pixel linear regression of variance vs. mean across several
  DIFFERENT signal levels — the same `polyfit`-grade math either way, so the math isn't the
  differentiator:
  - **Picasso/Huang** varies signal level via CONTROLLED ILLUMINATION (a bright reference series,
    several movies at different brightness). Simple math, but needs a dimmable/controllable light
    source most setups aren't automated for — and since webSMLM has no camera control, the user
    has to capture that series externally and just load the resulting movie(s); real UI/
    data-management overhead (matching several movies to their own intensity "level") on top of the
    easy dark-only step.
  - **ACCéNT** varies signal level via EXPOSURE TIME instead, exploiting that dark current is
    itself Poisson and scales with exposure time — no light source needed, a genuine ergonomic win.
    But the published protocol uses 5–10 exposure times × up to a few thousand frames each
    (~8,000–20,000 frames total, per Diekmann et al.) — MORE total acquisition than Picasso's own
    single 1,000-frame dark series — and needs precise per-block EXPOSURE-TIME bookkeeping
    webSMLM's TIFF loader doesn't track today (`tiffScaleHint()` reads `finterval=`/pixel size from
    ImageJ-style description text, not a literal "exposure time for this movie" tag): likely the
    same "several separate movie files, matched up by hand" burden as Picasso's bright series, just
    on a different axis. Also genuinely unverified from the literature summary alone (re-check the
    primary source before committing): whether ACCéNT's own per-pixel GAIN output is meaningfully
    higher-resolution than a coarse/near-global estimate in practice — dark current's usable
    dynamic range is small next to real photon flux, so it may not clearly beat Picasso's
    bright-series gain map on FIDELITY, only on acquisition ergonomics.
  - **Neither is obviously the smaller port** — both need new multi-movie/multi-condition data
    plumbing for the gain step specifically; the dark-only offset/noise step is the easy part
    either way, common to both.

  **No shortcut for the GAIN map — a real correction, not just an open question.** An earlier draft
  of this note proposed reusing PCFO's own tile-pooling trick per-tile-position instead of globally,
  as a cheap per-pixel gain estimate. That doesn't work, and the reason is structural: a per-pixel
  gain needs REPEATED measurements of ONE SPECIFIC PIXEL at several genuinely different, deliberately
  varied signal levels, so a slope can be fit for that pixel alone. PCFO's global fit instead gets
  its dynamic range by pooling DIFFERENT PIXELS' single-frame brightness together — valid only for
  estimating a gain SHARED across the whole pool. Borrowing brightness variation from a neighbouring
  tile to estimate "the gain at this one location" bakes in the assumption that gain is locally
  uniform, which is circular — it can't detect the very pixel-to-pixel differences it's meant to
  measure. A single tile's own frame-to-frame fluctuation isn't a substitute either: ordinary SMLM
  background stays roughly constant between frames at any one location, so there's rarely genuine
  signal-LEVEL variation to regress against there in the first place. **Per-pixel offset and
  read-noise variance ARE genuinely free from one ordinary dark movie** (temporal mean/variance per
  pixel, single condition, no varied illumination or exposure needed — same shape as FTM's existing
  per-pixel temporal pass). **Gain is not** — it structurally needs the same multi-condition
  acquisition Picasso/Huang or ACCéNT use (an illumination series or an exposure-time ladder),
  applied globally so every pixel is measured at the SAME set of true signal levels. There's no
  cheaper substitute; v1 should implement one of those two protocols properly, not look for a
  shortcut around the underlying statistics.

  **A cheaper first step than implementing any of the above: just LOAD maps computed elsewhere.**
  ImageJ/Fiji (via ACCéNT's own plugin) or Picasso itself can already produce offset/gain/variance
  maps — webSMLM doesn't have to own the acquisition-and-regression pipeline to benefit from
  per-pixel calibration, only the "load a map, feed it into `mleNewtonFit()`'s existing `var` hook"
  half. This is a MUCH smaller, self-contained v1 (a file loader + the small MLE accumulator change
  from Huang's note above, no new acquisition UI, no multi-condition file plumbing at all) —
  probably worth doing before, or instead of, building any in-app calibration workflow. Likely a
  niche feature either way (most users won't have or want to run a separate calibration pipeline),
  so low urgency, but a good candidate for "small effort, real capability" if anyone asks for
  sCMOS-aware fitting before the bigger acquisition workflow is worth building.

  **Proposed integration** (per discussion, for whichever route actually gets built): stays inside
  the existing **Gain & offset estimation** module (`pcfoBox`), not a new sidebar section — a
  camera-model select, **EMCCD** (today's scalar path, unchanged, stays the default) vs. **sCMOS**
  (per-pixel), reveals sCMOS-specific inputs: at minimum a "Load calibration map" file picker (the
  cheap route above); if the in-app acquisition workflow is ever built too, also a dark-movie loader
  (offset + read-noise variance, one file) and, for gain, a loader for SEVERAL movies at different
  known-varying conditions (a bright series or an exposure-time ladder) — genuinely new file/
  condition-management UI, not a reuse of whatever single stack happens to already be loaded. The
  two existing buttons keep doing their own jobs, not new ones: **Estimate** runs either the current
  pooled-global regression (EMCCD) or the new per-pixel regression across the loaded calibration
  movie(s) (sCMOS); **Transfer estimates** either writes the scalar `gain`/`camoffset` fields as it
  does today, or — sCMOS path — stashes the computed maps into new module-level state the fit
  pipeline reads instead of a scalar.

  References, newest first:
  - Picasso's own implementation
    (https://picassosr.readthedocs.io/en/latest/localize.html#scmos-camera-calibration): dark movie
    (1000+ frames) → offset + read-noise-variance maps; optional bright reference series at several
    illumination levels → gain map. Loaded maps override the scalar `gain`/`camoffset` fields (set
    to the maps' own medians, then disabled) — matches the "Transfer estimates" idea above closely.
  - Diekmann, Deschamps, Li et al., "Photon-free (s)CMOS camera characterization…," *Nat. Commun.*
    **13**, 3362 (2022), https://doi.org/10.1038/s41467-022-30907-2, and its companion tool
    **ACCéNT** (github.com/ries-lab/Accent, GPL-3.0) — see the comparison above.
  - Babcock, "Multiplane and Spectrally-Resolved SMLM with Industrial Grade CMOS cameras,"
    *Sci. Rep.* **8**, 1726 (2018), https://doi.org/10.1038/s41598-018-19981-z — per-pixel noise on
    cheaper industrial (not scientific-grade) sensors; useful background on how much read-noise
    non-uniformity to expect across camera tiers, i.e. how much a map actually buys a given user.
  - Huang et al., *Nat. Methods* **10**, 653–658 (2013), https://doi.org/10.1038/nmeth.2488 — the
    original model, and the reason applying a map is a smaller lift than it looks regardless of how
    it's obtained: read-noise variance enters the Poisson likelihood as an ADDITIVE
    equivalent-photon term on both data and model (`data+var/gain²` vs `model+var/gain²`), not a
    separate noise term. The MLE fitters' shared `mleNewtonFit()` accumulator is already
    per-pixel-`var`-aware (Picasso's own `_estimator_terms(mle, value, data, var)`, see **fit** in
    `CLAUDE.md`) — swapping today's scalar `var` for a per-pixel lookup needs no new solver.
    Phasor/LS have no equivalent hook, so a first pass should scope this to MLE methods only.

  Genuinely unscoped beyond the above: storage format for a computed/loaded map (a JSON sidecar of
  flat `Float32Array`s, like the existing 3D calibration JSON, is the likely choice — ADU² variance
  and a gain ratio don't fit comfortably in a 16-bit-integer TIFF the way a segmentation label mask
  does, though a float-sample TIFF isn't ruled out, not checked against the UTIF-based reader); how
  a map's pixel indices track a cropped/streamed stack (likely needs the same offset bookkeeping
  `makeCroppedStack()` already does for the movie itself); whether Load/Save Settings should
  round-trip a map at all (probably its own file, too large for the flat settings JSON); and whether
  DETECTION should also become noise-map-aware — a separate, likely harder problem tangled up with
  "Robust detection threshold" above, not assumed solved here.
- Optional **fiducial-based drift correction** when beads are present (simpler and more accurate
  than AIM for that specific case).
- **Tilt/rotate view, next steps** (Phase 1, the turntable reconstruction of the frozen field of view, is
  in 0.13.2): an optional **z stretch factor** (the refractive-index mismatch compresses fitted z, so
  a user-set factor would restore true proportions in the view); **Save rotation movie** (a frame
  sequence while Rotate sweeps 0–360° at a fixed tilt, PNGs or a GIF); tilting **View ground truth**
  (the same transform on the truth locs); a **depth cue** (dim or shrink points far from the viewer);
  a **GPU rotation kernel** (the transform costs ~13 ns/loc on the CPU, ~0.4 s at 20M locs, so
  only the live drag preview is subsampled); and an `analyze({view3d:{tilt,rotate,box}})` option so
  the CLI can write tilted reconstructions.
- **Firefox WebGPU is slow here (seen in Firefox 157.0, macOS, Apple GPU, 2026-10-02)**: the PCFO tile
  FFTs (stage `pcfo`) take about 22 s for 200 frames of a 928×900 movie, against 2.5–3 s in Chrome
  and Safari on the same machine, the same file and identical results; the CPU path in Chrome takes
  21 s, so Firefox's GPU path is merely as slow as no GPU. The cost is in the GPU part: reads (2 s)
  and the CPU tile means plus upload (0.8 s) are normal, and a first batch timed pass by pass showed
  roughly 100 ms for every pass, even the trivial power kernel, which points at a fixed per-pass or
  per-submit cost rather than the FFT arithmetic. Batching 5 frames per submission and replacing the
  per-butterfly `sin`/`cos` with a twiddle table changed nothing in Firefox (neutral in Chrome).
  Not investigated further (no Firefox automation here; Playwright's Firefox lacks WebGPU). Other GPU
  stages (fit, render, FRC, simulation) have not been timed in Firefox and may behave the same way.
  To retest on a newer Firefox: run **Get estimate** (200 frames) and read the `PCFO time split` log
  line, which lists the first batch by pass. Ideas if it matters: far fewer, larger batches (needs
  the adapter's real buffer limits via `requiredLimits`, see the GPU render limit note), or a
  Firefox fallback to the CPU path. Meanwhile time-critical measurements use Chrome.
- **COMET drift, next steps** (CPU and WebGPU cost shipped in 0.13.3-dev): a benchmark on real data against
  AIM (synthetic tests, 60k localizations, showed equal accuracy at the best AIM window and stability COMET alone keeps
  below ~3 frames per window); a worker-pool path for browsers without WebGPU or where it is slow (Firefox 157:
  fixed per-pass cost); optional temporal smoothing between length scales (the reference code's `boxcar_width`) and its
  quality-control mode (flagging windows with a poor overlap); a time-ordered window layout for the GPU kernel when
  windows hold fewer than 64 localizations.
- **COMET status**: shipped as an experimental option (0.13.3-dev) beside AIM, which stays the default; its strength is fast
  drift and, untested on real data, z drift where AIM's 1-D z pass returns flat lines. Compare on a real 3D dataset
  before promoting it; it needs tight settings (Max drift, final length scale, window size, smoothing) where AIM
  needs two.
- **Learned segmentation models, next steps** (the runtime and its documentation are in 0.13.7-dev; the binding
  design is `docs/design/live-segmentation.md`, the training kit's guide `tools/segmodel/README.md`):
  - *The model itself.* webSMLM ships no model file. The training kit has every command (`segmodel.py all`, from
    setup to report), and Phase 3 ran it on the owner's PC (2026-11-26 to 2026-11-27): the v1 model
    `rod-bf-unet16-1.0.0` (recipe `p1-wgap0`, seed 1236) with its report, the ablation arms of §13.10 of the
    design and the gates measured on it. The results are in the Phase 3 checkpoint of
    `docs/design/live-segmentation/progress-ledger.md`; the model file stays under `temp/segmodel/` for the owner
    to upload as a release asset, and what is left is the owner decisions listed there and below. The CPU short run
    (`tests.test_smoke`) passes in 63 s against its 10-minute limit (measured with a training run on the same PC),
    and the whole kit's 561 tests pass (448 s on a quiet PC).
  - *Memory and limits.* Idle segmentation workers keep the previous model and a tile arena (up to 192 MiB each)
    that the memory figures do not count: a `segDrop` message on eviction or selection change, and freeing the
    arena after a run, would make them hold only the selected model. The load-time self-test of a hostile model
    is bounded by R13c (1 M multiply-accumulates per pixel, about 19× the v1 topology, one constant,
    `SEG_MAX_MAC_PER_PX`); no model near the cap has been built or timed. The cached maps and the Data
    projection they keep alive are not in the Mem readout.
  - *Other models and post-processing.* Omnipose-style flows: a `flow-euler` post-processing id and a 3-channel
    head, no new ops. Cell-TRACTR: contract 2 with matmul, softmax, layer norm, GELU and attention, plus a
    multi-frame input. DINOSim: contract 2 ViT ops, a patch embedding and a prompt-similarity post-processing.
  - *Phase contrast.* An annular condenser and a phase ring in inSiliScope's brightfield engine, upstream (positive
    contrast for o = exp(+iφ) needs the ring R = γ·exp(−iπ/2)), then a phase-contrast training set and a modality
    mix; microbeSEG then becomes a test set.
  - *Owner data.* A blind labelled test set with an annotation protocol; unlabelled brightfield images for a real
    out-of-range reference and style matching (their feature vectors would ship inside the MIT-licensed model
    file); a defocus series for the kit's `calibrate`. Public test sets (DeepBacs E. coli brightfield, microbeSEG)
    once their licences are verified. Curated self-training on real images (accept/reject only, never redrawn
    boundaries).
  - *Generator speed and optics.* The default 6,600 synthetic scenes took 117 minutes (0.94 scenes/s at 512 px
    with 8 workers). If a full dataset would take more than 4 h, the knobs are `node_workers`, then `bf_quality` 2;
    beyond that, the native inSiliScope command-line route (identical physics, no WASM; research-e's route R4) is
    the fallback and is not built. The pinned engine's condenser sources are not centrosymmetric (a phase cell's
    image sits up to 0.15 px off its outline along +y): a symmetric set belongs upstream and changes the module
    hash and every dataset. The generator's Noll-to-OSA aberration mapping (`zern.3, 5, 7, 8, 6, 9, 12`) awaits the
    owner's confirmation. The real Cas12a halo (12.0 px, cut off by the 12 px profile window) lies above the
    synthetic 5th–95th percentile (0–11.5 px, also cut off in 17 of 47 scenes); a prior may be widened only in a
    commit of its own, informed by a test field.
  - *Owner decisions.* R6 refuses control characters U+0000–U+001F and U+007F only: U+0085, U+2028/2029 and
    bidirectional controls can reach a log line (a visual effect); widen the set or not (design §16.3). The final
    gate 5 and gate 6 targets, and the decisions Phase 3 raised (Open items of its checkpoint). The real out-of-range reference and the blind human annotations are under *Owner
    data*.
  - *Delivery and persistence.* Brightfield images from the Micro-Manager plugin to `pushSourceImage()` (a
    WebSocket protocol addition and Java work); persisting loaded models across reloads (IndexedDB).
  - *GPU.* The virtual-concat arena, int8 weights on the GPU, and `requiredLimits` above the WebGPU defaults
    (larger tiles).
