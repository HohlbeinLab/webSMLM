# Technical review: docs/design/live-segmentation.md (draft 5b2f5eb)

Reviewer seat: technical review (read-only). Date 2026-11-03.
Authorities: master plan (scratchpad/plans/live-segmentation-master.md, including §8 and the
§9 owner decision added on 2026-11-03), ledger rulings (progress.md), CLAUDE.md, the code
(webSMLM.html @ d85d7c2, tools/webSMLM-cli.mjs, tests/lib/launch.mjs), research-a..d.

**Verdict.** The format, op semantics, tiling arithmetic, budgets and most code anchors are
correct and carefully done: parameter count, tensor table, arena sizes and tile extents recompute
exactly. The spec is **not ready to plan from**. Three Critical items must be fixed first:
- C1, C2: since the draft was written, the owner has ruled that v1 trains on synthetic data only
  (master plan §9). The training-data design now contradicts that ruling, and the OOD reference
  set becomes empty, which makes export unbuildable.
- C3: one path rule breaks the kit on Windows.

Several "bit-identical" and "within tolerance" claims are false as written. They are measured
below, and each comes with a concrete fix.

Counts: **Critical 3 · Important 25 · Minor 33.**

Scripts used for the measurements are in
`/tmp/claude-0/-home-user-webSMLM/29d3786e-9a19-5f42-9708-c879896382ac/scratchpad/review/`
(`params.py`, `halo.mjs`, `hws.js` + `flip.js`; the remaining checks were inline venv runs, and
each result is quoted where it is used).

---------------------------------------------------------------------------------------------------

## Critical

### C1. The training-data design contradicts the owner's synthetic-only decision (master plan §9)
- **Where.** The real-data training path appears in five places:
  - §13.5 `[data] train_sets = ["owner"]; synthetic_fraction = 0.7` (spec line 1233);
  - §13.10 "Batch mix: a real train crop with probability 1 − synthetic_fraction" (l. 1439);
  - §13.8, where the owner's automatic split puts ≥ 70% of the images into `train` (l. 1333);
  - §3.4, whose `training_data.sources` example has `"owner", "kind": "real", "n_images": 13`
    (l. 175);
  - §16.2 Q1/Q5, which are still open (l. 1686, 1697).
- **Problem.** Master plan §9 (2026-11-03) says: "v1 trains on synthetic data only … Public
  datasets … are test-only for v1". The ledger records that Q1 and Q5 are answered. Planning from
  this spec would build a trainer that mixes the owner's annotations into training by default.
- **Fix.**
  - Make the v1 defaults synthetic-only: `train_sets = []`, and remove `synthetic_fraction`, or
    keep it behind an explicit, default-off `allow_real_train` flag.
  - Route all owner-annotated images to val/test only, and state whether using real val images to
    select `best.pt` and tune the post-processing grid is allowed. That needs an owner ruling,
    because it shrinks the blind test set.
  - Restate style matching (§13.9.7) as using only `raw_unlabelled` (and, if ruled allowed,
    val-split) images, never labels.
  - Mark Q1/Q5 as answered and update the §3.4 example.

### C2. The OOD reference set is empty under synthetic-only training: export cannot write a valid file
- **Where.** §11.2.5 (l. 1062–1064): "Reference vectors: windows of real train-split images, plus
  at most 25% synthetic train-split windows." §3.5 (l. 319) requires `n_reference: 8–1024`.
- **Problem.**
  - With no real train split (C1), and equally in the cloud smoke run (§14 `test_smoke`:
    synthetic only), the 25% cap admits 0 synthetic windows. So `n_reference` = 0, the schema
    rule R6 refuses the file, and the `export → check` path of `all` cannot complete.
  - Calibrating the threshold mostly on synthetic val windows would also flag the real in-domain
    brightfield (the synthetic-to-real gap), which fails gate 6.
- **Fix.**
  - Build the reference from real *unlabelled* in-domain brightfield (`owner/raw_unlabelled/`
    plus any real images not reserved for test). These train nothing, so they are consistent
    with §9.
  - Apply the 25% synthetic cap only when real windows exist. With none, use synthetic windows
    and log `!!!`-level text in the report that gate 6 is at risk.
  - Calibrate the threshold on real in-domain val images only. If there are fewer than N
    (state N), say so in `metrics` and the report.
  - Give the smoke config an explicit synthetic-only OOD path so it exercises export.

### C3. A Windows-illegal path component in the eval/baseline output directories
- **Where.** §13.1 (l. 1120–1121) uses `runs/<id>/eval/<method>/<set>/…` and
  `runs/<id>/baseline/<method>/<set>/…`, and §13.12 (l. 1527) names a method
  `model:<id>-<version>`.
- **Problem.** `:` is reserved in Windows path components. `Path('…/eval/model:rod-bf-unet16-1.0.0').mkdir()`
  fails with WinError 123, or on a file path creates an NTFS alternate data stream. Windows is the
  primary target (master plan §8), and the cloud CI runs on Linux, so this never fails in tests:
  `eval` breaks on the owner's PC.
- **Fix.**
  - Keep `method` with its colon inside JSON only. Use a slug for paths
    (`model__rod-bf-unet16-1.0.0`).
  - Add `paths.safe_component()`, called by `paths.check_len()`. It refuses `<>:"/\|?*`, control
    characters, a trailing dot or space, and the reserved names CON, PRN, AUX, NUL, COM1–9 and
    LPT1–9, case-insensitively. Apply it to every generated name and to owner manifest paths.
  - Unit-test it on Linux.

---------------------------------------------------------------------------------------------------

## Important

### I1. inSiliScope is not in the generator, although the owner's decision (§9) requires it
- **Where.** §13.9 (l. 1349–1422) defines a single-thin-object Abbe model and never mentions
  inSiliScope.
- **Problem.** §9 says: generator = SyMBac approach "combined with inSiliScope … for
  optics/camera/brightfield where it applies". Facts that bear on it (read in
  `/home/user/ext/insiliscope`):
  - **Licence.** The source is BSD-3 (`LICENSE`); only the Micro-Manager DLL is GPL-3, and so is
    an optional PSFGenerator merge (THIRD_PARTY_NOTICES.md).
  - **Model.** `spec/BRIGHTFIELD.md` is a multislice model with a Fibonacci-disk Köhler source,
    the Zernike-aberrated detection pupil and the camera chain.
  - **Thin-screen error.** It measures the single-screen ("level 1") mode at 0.9–1.2 × the cell
    contrast in rms error. A 2-slice mode at 0.5 µm already brings that to 0.30.
  - **PRNU.** It documents that pixel gain non-uniformity (PRNU, 0.5%) dominates a brightfield
    fixed pattern. The spec's camera has no PRNU term.
- **Fix.**
  - Add an explicit decision: the kit ports, in Python with the BSD-3 notice, inSiliScope's
    brightfield source sampling, slicing and camera chain (including PRNU). The capsule geometry
    becomes an optical-volume input, and the kit is cross-checked against inSiliScope's
    `cli/brightfield_check` on one fixture.
  - Or record an owner ruling that the §13.9 model is "inSiliScope where it applies" and say
    which parts.
  - Exclude GPL-3 parts by name.

### I2. Seeded reproducibility (§9) is under-specified
- **Where.** §13.9 (l. 1417–1418): "Each image is seeded by (run seed, image index)". §13.5
  `[run] seed = 1234` (l. 1227). The output is `data/synth/<synth-hash>/<i>/…`.
- **Problems.**
  1. The synthetic dataset shares the training seed, so changing the training seed regenerates
     the data.
  2. There is no dataset manifest with the generator version and hashes, which §9 requires
     ("seed, generator version and all parameters are stored with the data (manifest + hashes)").
  3. Cross-platform bit-identity is undefined. The FFT, and Poisson draws whose λ differs by 1 ulp,
     can differ between Windows MSVC and Linux numpy builds, so a hash check across machines can
     fail.
- **Fix.**
  - Add a `[synth] seed`, separate from `[run] seed`.
  - Write `data/synth/<hash>/manifest.json` with: dataset seed, generator version, full resolved
    config, per-scene seed derivation, and a per-image sha256 of image and labels.
  - Add `synth --verify N`, which regenerates N scenes and compares them: labels and drawn
    parameters exactly, images bit-exact on the same platform and within a stated tolerance
    across platforms.

### I3. The training recipe is not grounded in the literature (§9)
- **Where.** §13.10 (l. 1424–1463): AdamW 1e-3, 30k steps, batch 32, `w_gap` 10, BCE on the
  distance map, augmentation ranges, 0.7/0.3 brightfield/phase mix.
- **Problem.** §9 requires the recipe (architecture sizes, augmentations, crop/batch, losses,
  schedules, sim-to-real) to be grounded in SyMBac, its references and the works citing it.
  Apart from the U-Net and Naylor citations, nothing in §13.10 carries a citation.
- **Fix.**
  - Add a "recipe evidence" table: each choice, its source (paper + section), and the value used
    there. Mark choices without support as "to tune, with the ablation that decides it".
  - Add a research task for the forward/backward citation search. The ledger notes PubMed,
    bioRxiv and WebSearch work.

### I4. `segmodel.py all` cannot complete on a fresh PC, and the smoke test cannot run in the cloud
- **Where.** §13.1 (l. 1125); §13.3 (l. 1188); §13.6 (l. 1262, 1302); §14 `test_smoke`
  (l. 1619).
- **Problems.**
  - `all` runs `baseline` by default. But `setup` creates only the training venv, and `baseline`
    without `--setup` "fails with the remedy when the env is missing", so `all` fails on a new
    machine.
  - Zenodo entries have `sha256 = ""` and refuse without `--pin`, yet `all`'s option list has no
    `--pin`, `--accept-licences` or `--allow-missing`.
  - The smoke test runs `all … --offline`, which still runs `setup`: a pip install from
    download.pytorch.org, which the cloud proxy blocks (ledger). It also runs `check`, which is
    headed by default (`[check] headless = false`) on a container with no display.
- **Fix.**
  - `all` creates the baseline env itself (`baseline --setup` is implied), or skips baseline with
    a logged reason when its env fails to install.
  - `all` forwards `--accept-licences`, `--pin` and `--allow-missing`. Document the first-run
    dialogue.
  - Define the smoke run as `all --from prepare --no-baseline --offline --venv <existing>`, with
    `check.headless=true`. The cloud runs it under xvfb or headless.

### I5. Requirement pins: Linux-only wheels, missing torchvision, and torch replaced by pip
- **Where.** §13.2 (l. 1145–1147) and §13.3 (l. 1176–1177).
- **Evidence.**
  - The verified baseline freeze (`scratchpad/omnipose-baseline-freeze.txt`) contains
    `nvidia-cufile`, `nvidia-nccl-cu13`, `nvidia-nvshmem-cu13` and `triton==3.9.0`. A PyPI scan
    found **no Windows wheel** for any of them.
  - omnipose 1.1.4 `requires_dist` includes `torchvision`, which the spec never mentions. A
    PyPI-resolved torchvision on Windows pulls a CPU torch over the CUDA build.
  - The cloud training venv is not the env §13.3 describes: `cellpose_omni` is importable there
    (it should not be in the training env, per ruling), and `safetensors` is missing.
- **Fix.**
  - Requirement files contain no torch, torchvision, `nvidia-*` or `triton` lines.
  - `setup` installs `torch==2.15.0 torchvision==<matching>` in one pip call from the selected
    index first, then the rest, with a post-check that `torch.version.cuda` did not change.
  - Generate pins on Windows as well, or use environment markers.
  - Rebuild the cloud venv from `train.txt`, and add a kit test asserting that `cellpose_omni` is
    not importable in the training env.

### I6. `eval` runs before `export`, but `export` chooses the post-processing defaults and re-evaluates
- **Where.** §13.1 `all` order `… train → eval → export …` (l. 1125); §13.11 step 6
  (l. 1483–1485); §13.10 eval "at the default post params" (l. 1458).
- **Problem.**
  - `eval` scores the test sets at untuned parameters.
  - `export` then grids `post_grid_fg × post_grid_h` and computes the test metrics again.
  - So there are two sets of test metrics, and it is undefined which feed the report and
    `metrics`.
- **Fix.** Add a `tune` step (val only) before `eval`. Then `eval` runs once at the tuned
  defaults, and `export` reads eval's results and never re-scores.

### I7. The pure-Python watershed port is too slow for in-training eval and the export grid
- **Where.** §6.2 (l. 615–617) requires a line-by-line port; §13.10 evaluates "every
  `eval_every` steps … through the full §5 pipeline"; §13.11 step 6 runs a 5 × 7 grid.
- **Evidence.** The flood loop alone of a Python heap watershed takes **0.73 s on 512²**
  (measured, venv). The full port adds maxima labelling, merges and tree passes, an estimated
  2–4 s per image. Synthetic val is 5% × 6000 = 300 images of 512². That gives:
  - per eval: ≈ 10–20 min;
  - over 30 evals: ≈ 5–10 h;
  - for the 35-combination grid on synthetic val: ≈ 6–12 h.
- **Fix.**
  - Run in-training eval on a fixed seeded subset (for example 32 synthetic plus all real val),
    and the grid on ≤ 64 images.
  - Add `numba` (Windows wheels exist) to the pins for the port, keeping the pure-Python version
    as the parity oracle.
  - Measure the port's speed in `test_postprocess.py` and record it.

### I8. The export proxy check at tolerance/3 has no margin
- **Where.** §13.11 step 4 (l. 1478–1480): refuse if the `seq32` proxy vs torch difference
  exceeds tolerance/3.
- **Evidence.** tolerance/3 = 3.3e-5. Research-d §2.9 measured `seq32` vs `gemm32` at 2.3e-5
  (D = 4, base 16, bilinear) and 3.4e-5 (nearest), on a He-initialised proxy at 256² only. The
  maximum grows with image size and with trained dynamic range, so export would refuse ordinary
  models.
- **Fix.** Gate the proxy check with p99 ≤ tolerance/3 and max ≤ tolerance/2. Log the measured
  margin into `parity`.

### I9. "Within 1e-5 of torch antialiased bilinear" is false for f64 weights
- **Where.** §5.5 (l. 569–581) and §14 `test_postprocess.py` (l. 1618): "resample = torch AA
  ≤ 1e-5".
- **Evidence.** The spec's algorithm computes the weights in f64.
  - Against `F.interpolate(size=…, mode='bilinear', align_corners=False, antialias=True)`
    (torch 2.15, venv) on [−1, 2] data, the maximum difference is **4.5e-5 at f = 1.19, 4.6e-5 at
    1/1.19 and 8.2e-5 at 3.5**.
  - Computing centre, support and weights in **float32**, as torch's `scalar_t` does, gives
    **1.2e-7**.
  - `scale_factor=` instead of `size=` gives another output grid: 287 vs 288 rows at f = 1.19,
    and a 0.8 maximum difference at f = 1/1.19.
- **Fix.**
  - Either mirror torch: compute `scale`, `center`, `support`, `invscale` and the weights in f32
    (`Math.fround` at each step), then accumulate in f64. Both JS and numpy can do this
    identically.
  - Or keep f64 and set the torch tolerance to 1e-4.
  - In both cases, require `size=` in the kit.

### I10. `np.percentile` on float32 input does not match the f64 definition
- **Where.** §5.2 (l. 547–553): the test is "against `np.percentile` to 1 ulp".
- **Evidence.** numpy 2.5.4 computes in float32 for float32 input (the result dtype is float32).
  The spec's f64 formula differs from `np.percentile(float32)` in **3820/4000** cases, and from
  `np.percentile(float64)` in **0/4000** (measured).
- **Problem.** Images are loaded as float32 throughout the kit. Any helper that calls
  `np.percentile` directly in training, eval, OOD or the cases writer breaks the bit-identity
  claim of §4.6.
- **Fix.**
  - Mandate `percentile_linear()` on a float64 copy everywhere in the kit, and forbid direct
    `np.percentile`/`np.quantile` on images (a lint test).
  - Test against `np.percentile(x.astype(np.float64))` for exact equality.

### I11. The label parity gate (ruling) fails at the edge of the map tolerances
- **Where.** §1.1 G2 (l. 47), §4.6 (l. 522) and §13.14 (l. 1573): identical instance count, and
  every instance matched with IoU ≥ 0.99.
- **Evidence.** The real `hWatershedLabels()` was extracted from webSMLM.html and run through
  §6.2 on a synthetic 512² field of 425 touching rods (`flip.js`). The maps were then perturbed:

  | Map perturbation | Gate fails | Worst IoU | Instance count |
  |---|---|---|---|
  | uniform ±2e-5 (inside the p99 target) | 4/10 | 0.976 (82-px cell) | unchanged |
  | uniform ±1e-4 (inside the max target) | 8/10 | 0.963 | unchanged |
  | Gaussian σ = 5e-6 | 0/20 | — | — |

  One flipped boundary pixel costs a 64–100-px cell more than 1% IoU. Cells of that size are
  common: partial edge cells, and min_area is 8 px.
- **Problem.** Map errors that are fully inside the map tolerances can fail the label gate.
- **Fix (needs a ruling amendment).**
  - Keep "identical instance count".
  - Replace per-instance IoU ≥ 0.99 with |A △ B| ≤ max(2 px, 1% of area) per matched instance,
    plus a global pixel agreement of ≥ 99.9%.
  - Keep the exact JS-vs-port check on the same float32 maps (already in §4.6), which is the
    sharp test.

### I12. "Tiled = untiled bit-identical" for OOD features is impossible with per-tile GAP partial sums
- **Where.** §4.6 rows 2–3 (l. 513–514: "maps, features — bit-identical"); §7.6 `WGSL_SEG_GAP`
  "per-tile, per-window, per-channel sums" (l. 774), then "sum the window features in f64"
  (l. 805).
- **Problem.**
  - v1 windows are 256 px. Tile cores are 608/496 px (GPU) and 512/400 px (CPU), so windows
    straddle cores.
  - Each tile contributes a partial sum: f32 on the GPU, a re-associated f64 on the CPU. Sums in
    a different grouping round differently, so the "exact" tests fail. (In f64 that happens
    rarely; in f32 almost always.)
- **Fix.**
  - Drop `WGSL_SEG_GAP`. Copy the level-D core feature map back per tile (v1:
    256 × (720/16)² × 4 B ≈ 2 MB per tile).
  - Paste it into a full feature map, then reduce windows on the CPU in canonical raster order
    in f64. Features become bit-identical across tilings on both paths, and one kernel disappears.
  - If the per-tile kernel is kept, change the target to a tolerance.

### I13. Halo computation: the feature op needs level-aware coordinates, and the formula test is wrong for one case
- **Where.** §4.4.1 (l. 467–478): "takes `need` over all 2^D phases … over every output op and
  the OOD feature op", citing research-d §2.7's `segTileHalo`. §14 `test-segmodel-cpu`
  (l. 1604): "`segTileHalo` = formula for D = 2..5, n = 1..3, both modes".
- **Evidence (`halo.mjs`, the research-d functions).**
  - **Feature op.** The functions treat the probe coordinate as level-0. Called on `bott.conv1`
    (level 4) they return **240,304 px**. Made level-aware (a level-l coordinate u covers input
    pixels [u·2^l, (u+1)·2^l)), the feature halo is 64 px, below the output halo of 112.
  - **Formula.** It matches 23 of 24 combinations. At **D = 2, n = 3, bilinear** the graph gives
    **36 vs the formula's 40** (research-d itself states the identity only for D ≥ 3).
- **Fix.**
  - Specify the level conversion for non-level-0 ops.
  - Restrict the formula cross-check to D ≥ 3, or compare against an independent brute-force
    receptive-field search.

### I14. Output activations: CPU and GPU semantics differ for valid contract-1 graphs
- **Where.** §4.1 (l. 445–447): "`outputs[*].act` applies per channel after the graph, and the
  GPU fuses it into the producing conv through a channel bitmask". The kernel tests
  `(sigMask>>o)&1u` with `o` up to `cout − 1` (research-d §2.3).
- **Problems.**
  1. If an output op is also consumed by another op, fusing makes the consumer see post-sigmoid
     values, while the CPU's after-graph pass does not.
  2. A conv with `act: relu` plus an output `act: sigmoid` needs relu and then sigmoid, but the
     kernel's `act` takes one code.
  3. `from` may name a non-conv op at level 0 (an upsample or a concat), which cannot be fused.
  4. For channel ≥ 32 the WGSL shift amount wraps (u32 shifts are taken mod 32), so the wrong
     channel gets the sigmoid.
- **Fix.** Add graph rules (R9):
  - `outputs[*].from` is a conv2d not consumed by any other op;
  - an output act of sigmoid requires the producer's act to be none;
  - `channel < min(cout, 32)`.

  Or apply output activations in a separate elementwise pass on both paths.

### I15. An empty `segMethod` value runs Watershed silently, including from recalled commands
- **Where.** §8.2 (l. 901–905): `if (paramValue('segMethod').startsWith('model')) …`, and
  "the placeholder, `''` or an unknown key is refused" inside `segmentWithModel()`. §8.5 logs
  `overrideWithFields({segMethod,…}, 'runAutoSegmentation()')` (l. 964).
- **Evidence.**
  - `overrideWithFields()` (webSMLM.html:3669) emits `$('segMethod').value="model:<key>";`. On a
    select without that option, `.value` becomes `''`.
  - `''.startsWith('model')` is false, so the watershed body runs and logs
    "Segmented image: N cell(s)". The user believes the model ran.
- **Fix.**
  - Dispatch on `v !== 'watershed'`, so that `''` and unknown keys reach the refusal.
  - Log the JS form as `selectSegMethod('model:<key>')`, which refuses with "click Load model",
    preceded by the `loadSegModel("<name>")` line.

### I16. Registering the model or source file hijacks the terminal's default movie
- **Where.** §8.2 (l. 888–889): the Load model handler calls `registerTerminalFile(f)`. §8.5
  (l. 967–968): `loadSegmentationSource()` gains `registerTerminalFile(file)`.
- **Evidence.**
  - `registerTerminalFile()` (webSMLM.html:3576) sets `_lastTerminalFile`.
  - `resolveTerminalConfig()` (24735–24737) uses `_lastTerminalFile` as `config.file` whenever a
    statement omits `file`.
  - So after Load model, any recalled `analyze({...})` loads the `.safetensors` as the movie.
    After Load source image, it analyses the brightfield.
- **Fix.** Give `registerTerminalFile(f, {asDefault:false})` (or a separate registry call) to
  non-movie files: model, source and mask.

### I17. The latency bench measures the cached path, and targets ignore the owner's pixel size
- **Where.** §12 (l. 1087–1095): "from the control change … warm, the median of 5"; §8.2
  `segModelMapCache` (l. 908–910).
- **Problems.**
  - A repeated run with the same model, source and pxnm reuses the cached maps, so "warm × 5"
    times post-processing only.
  - The control that triggers the run is not named.
  - The owner's 119 nm data are resampled to 100 nm: 244×242 becomes 290×288 (padded 304×288),
    **9.3 GFLOP instead of 7.0**. The CPU 4-s target then has ~1.1–1.5× headroom on a laptop
    core, by research-d's 2 GFLOP/s.
  - "First call +≤ 1.5 s" excludes engine start-up plus workgroup tuning, which is up to 1.5 s by
    itself (research-d Part 3).
- **Fix.**
  - Name the trigger (a source load, or alternating two sources).
  - Clear or bypass the cache through a test hook, and time network and post-processing
    separately.
  - Add the 119 nm case to the table.
  - State first-call as ≤ 1.5 s *after* the engine exists.

### I18. Memory is not tied to the app's memory budget (CLAUDE.md memory conventions)
- **Where.** §4.5 (l. 501–504), §7.2 (l. 663–683), §12.
- **Problem.**
  - Fixed budgets: 192 MiB arena × up to 4 workers, plus weights × (1 + workers) per model × up
    to 4 models. At the 33.5 M-parameter cap that is 128 MiB × 5 per model.
  - None of it consults `effectiveMemBudgetBytes()` (webSMLM.html:9081) or `memBudgetGB`, as
    every other large allocation does.
  - The CPU conv's f64 padded scratch and the 4 f64 accumulator planes (≈ 15 MB at E = 624) sit
    outside `arena(E)`.
- **Fix.**
  - CPU E = the largest tile with `nWorkers·(arena(E) + scratch(E)) ≤ min(SEG_CPU_ARENA_BYTES·n,
    budget − resident)`; reduce workers before E.
  - Refuse a model load whose weights × copies exceed the budget.
  - Include scratch in `arena()`.

### I19. The phase-contrast ring sign produces negative, not positive, phase contrast
- **Where.** §13.9.4 (l. 1387–1389): `o = exp(+i·(2π/λ)·Δn·t)`, `R = γ·exp(iπ/2)`, labelled
  "positive". §14 `test_synth` expects "cell below background with a brighter halo".
- **Evidence.** The spec's own formulas (24 annulus sources, ρ_c 0.8, w 0.1, γ 0.2, a 0.9 µm
  disk, numpy) give **cell/background = 5.1**, a bright cell. `R = γ·exp(−iπ/2)` gives **0.10**.
  The relative phase of the direct and scattered light does not depend on the FFT convention.
- **Fix.** Use `R = γ·exp(−iπ/2)` for the stated object sign, or define the convention, and pin
  it with the existing test. Also state whether γ is an amplitude or an intensity transmission.

### I20. The synthetic camera saturates a large share of images
- **Where.** §13.9.6 (l. 1401–1407): `B ~ LogU(500, 20000) e⁻`, `g ~ U(0.25, 2) e⁻/ADU`,
  bit depth {16: 0.7, 12: 0.3}.
- **Evidence.** Monte Carlo with a brightfield peak of 1.3·B:
  - **16.1%** of images clip bright pixels (**52.6% of the 12-bit ones**);
  - in **13.7%** the background itself saturates, giving a flat image that §5.2 refuses or a
    meaningless sample.
  - inSiliScope's BRIGHTFIELD.md makes the same point: 16-bit full scale is ~19k photons at
    0.25 photons/ADU.
- **Fix.** Draw a fill fraction `u ~ U(0.15, 0.6)` of full scale and set `B = u·(2^bits − 1 −
  offset)·g`. Reject (and count) scenes with more than 0.1% clipped pixels.

### I21. The width metric and the cell statistics are 1 px low for even widths
- **Where.** §13.12 "Width error" (l. 1515): `2·max(EDT(X padded)) − 1 (a straight rod w pixels
  across gives w)`. §13.8 cell_stats width (l. 1345) uses the same formula.
- **Evidence.** scipy EDT on straight rods gives w = 6 → 5, 7 → 7, 8 → 7, 9 → 9, 10 → 9. Over a
  mix of widths that is a 0.5 px mean bias, and ±1 px Δw artefacts when GT and prediction differ
  in parity. The gate-1 width error and the synthetic width prior are both biased (≈ 6% at
  8.5 px). The test (l. 1617) checks only a 9-px rod.
- **Fix.**
  - Define width = 2·mean(EDT on the skeleton) − 1 with a parity correction, or
    area / skeleton length for rods.
  - Test w = 6..10, plus a rotated rod.

### I22. Gate 5 (downstream) is under-specified and its data are not defined
- **Where.** §13.12 "Gate 5" (l. 1535–1538) and master plan §5.5.
- **Problems.**
  1. The comparison is against "sptPALM-Python with the owner's Omnipose masks", but the Cas12a
     masks are Fiji watershed output (ledger). No source for Omnipose masks is defined, short of
     the NC baseline outputs, whose use must then be stated.
  2. No environment, pin or command runs sptPALM-Python to get the reference per-cell D.
  3. The owner's "paired sptPALM movies/localisations" (master plan §4, Data) have no place in
     the §13.7 folder layout.
  4. `eval --downstream` is missing from the §13.1 command table.
  5. No test or harness is listed in §14.
- **Fix.**
  - Add `owner/sptpalm/` to the layout.
  - Add a `downstream` subcommand with its env (sptPALM-Python is CC BY 4.0, so it can be pinned
    by commit).
  - Name the mask sources per method.
  - Add a result schema and a kit test on the Cas12a CSVs.

### I23. Gate 6: a designed 5% false-alarm rate where the owner asked for "silent", and an undefined negative set
- **Where.** Master plan §5.6: "silent on held-out brightfield". §11.2.5–6 (l. 1066–1073):
  threshold = the 95th percentile, "about 5% of in-domain images warn", gate "≤ 10%".
  `test_sets` has `"ood-negatives"` (l. 1234), but §13.6 has no registry entry or source for it.
- **Problems.**
  - This is a deviation from an owner requirement, made without a ruling.
  - The negative set cannot be built: "fluorescence images" have no source, and the SMLM
    projections come from the JS dataset tooling, not the kit's `download`.
  - The "3× wrong pixel size" negatives are always flagged by §11.1 (pixel size outside
    65–160), so they do not test the feature detector.
- **Fix.**
  - Ask the owner (for example "threshold = max in-domain val score × 1.1; 0 warnings on held-out
    real brightfield"), or record a ruling for the 5% design.
  - Register `ood-negatives` sources in `datasets.toml` (EPFL/NPC/sSMLM projections with URL and
    sha256, and fluorescence from a named set).
  - Score feature flags and pixel-size flags separately in the gate.

### I24. Phase 1 depends on Phase 2 deliverables
- **Where.** §14 (l. 1589–1599): fixtures A/B are "trained for 300 CPU steps on 64² synth". The
  cases need `eval/pipeline.py`, `postprocess.py`, the writer and the OOD export. Master plan §7:
  Phase 1 = runtime, with only a "reader/exporter stub".
- **Problem.** Every Phase-1 browser test (format, CPU, GPU, UI, headless, parity) needs these
  fixtures. They need the synthetic generator, the trainer and the full Python pipeline, which
  are Phase 2.
- **Fix.** Define the Phase-1 minimum kit explicitly:
  - the writer and reader;
  - `pipeline.py` with the percentile, resample and watershed port;
  - a tiny geometric "rods on noise" generator;
  - a 300-step trainer.

  Alternatively, make the fixtures deterministic seeded-init weights with a sanity check, and
  regenerate them as real trained models in Phase 2.

### I25. The Omnipose comparator runs in a handicapped mode
- **Where.** §13.3 baseline call (l. 1183): `cluster=False`, `channels=None`. It is copied from
  the env check (`scratchpad/omni-check/run.py`).
- **Problem.** Research-c §1.2–1.3 recommends `cluster=True`, the DBSCAN clustering step that
  gives full-quality masks, plus `resample=True`. The G4 comparison ("competitive with Omnipose")
  would be against a weakened Omnipose.
- **Fix.** Run the recommended settings (cluster, resample, mask_threshold tuned) and report both
  default and tuned. Note that bact_phase_omni is a phase-contrast model run on brightfield.

---------------------------------------------------------------------------------------------------

## Minor

| # | Where | Problem and evidence | Fix |
|---|---|---|---|
| M1 | §7.8 l. 837 | Stale anchor: `segJob` is declared at webSMLM.html:**20887**, not 20870. Every other anchor checked was correct (table below). | Correct it. |
| M2 | §12 l. 1082 | "Header of about 12 KB". The computed header for the §3.4 example (full 64-hex hashes, escaped model JSON) is 13,782 B. The file total is 4.20 MB, within the 6 MB budget. | Say "about 14 KB". |
| M3 | §7.6 l. 801 | "27 dispatches for v1", but with the GAP dispatch it is 28. | Fix it, or drop GAP (I12). |
| M4 | §3.4 l. 237–238 | The example gives cas12a-targeting `n_cells: 337`. Targeting has 187 cells; 337 is scrambled (ledger, §13.6). | Fix the example. |
| M5 | §1.1 G7 l. 52 vs §12 | G7 says "tens of milliseconds on a GPU", but the integrated-GPU target is ≤ 150 ms. | Align them. |
| M6 | §3.4 l. 183 | The trusted range is 65–160 nm. The owner asked for ~70–130 nm, and augmentation (0.7–1.4× around 100) covers 70–140. | Narrow it to 70–140, or justify. |
| M7 | §6.4 | `min_area_um2` has no PARAMS control, though the master plan says "PARAMS for post-processing settings". | Add `segModelMinArea`, or record why not. |
| M8 | §3.2 l. 128, §6.4 l. 638–640, §7.2, §13.1 l. 1129 | Scope that can be cut or reduced: BF16 (not requested); the generic enum guard for all enums (its message carries a segmentation hint); LRU bookkeeping with per-worker copies of every model; per-step input hashing for up-to-date checks (it hashes GBs of synthetic data). | Cut BF16; scope the guard to segMethod; workers hold only the selected model; up-to-date by config hash plus a step marker. |
| M9 | §4.1 rules, §3.5 l. 319 | Missing rules: levels stay in [0, D] (no upsample of a level-0 tensor); an output op is not a concat member; `channel < cout`; C ≤ 512 in the schema; CPU refusal when `arena(2h+2^D)` exceeds the CPU budget. The last also defends against hostile headers with huge `cout` at low parameter counts. | Add them to R9/R6. |
| M10 | §7.6 l. 811–814 | `runStage` passes only `ctx` to `gpuEligibility` (webSMLM.html:11764–11768). A top-level `segGpuEligibility(ctx)` cannot see the model or plan. Behaviour while `gpuOk === null` (self-test pending) is undefined. | Use a closure; define null as "wait for the self-test", or CPU. |
| M11 | §7.5 l. 740–742, §7.4 l. 714 | `segForwardTile` is synchronous (shared with workers), but the main-thread fallback should `await tick()` between ops. | Add a generator or op-stepping variant. |
| M12 | §7.5 l. 737 | `min(4, hardwareConcurrency − 1)` is 0 when hardwareConcurrency is 1. On file://, blob workers can fail (tools/webSMLM-cli.mjs:226–229), which makes "worker = main thread" vacuous. | `max(1, …)`; the test asserts that the pool exists. |
| M13 | §8.2 l. 914 | The existing loop at webSMLM.html:21436–21437 already re-runs on `segMethod` change, so adding `changeSegMethod()` runs twice. | Remove `segMethod` from that loop. |
| M14 | §10 | `pushSourceImage(Blob)` has no `.name` (`segSourceInfo` shows "undefined"). `liveStreamState.w/h` is 0 until the first chunk (webSMLM.html:22725). `loadSegmentationSource()` still checks against a stale earlier `stack`. | Default the name; skip the size check while w = 0; specify precedence. |
| M15 | §8.5 l. 962–966, §9 | The logged CLI line is not runnable: the CLI requires `--file` (cli:199–202), `analyze()` requires `config.file` (webSMLM.html:26581), and a Data-projection source logs `segmentationSource:null`. The transport of `segmentation.tif` from page to Node is unspecified. | State that `file` is required; log a note when the source is a projection; send the TIFF bytes as a binary record kind (cli `BINARY_KINDS`). |
| M16 | §5.2 l. 548, §5.4 | A full `Float64Array` sort of the native image, which can be up to 16 × SEG_MAX_PIXELS when f = ¼. | Quickselect (same values); cap the native size too. |
| M17 | §6.1 l. 593, §14 l. 1616 | "A septum … has t ≈ 0", but contact pixels have t = 1/maxEDT. Measured: 0.25 for 8-px-wide and 0.20 for 9–10-px-wide touching rods, so the test "septum < 0.2" fails. | Test t_contact ≤ 1/maxEDT_k and a saddle dynamic ≥ 0.5. |
| M18 | §13.11 step 3 | F16 cast of BN-folded weights: no overflow check (more than 65504 when var ≈ 0). | Check, and fall back to F32 per tensor. |
| M19 | §11.2.3, §3.6 l. 333 | The std floor of 1e-12 is absolute. Near-constant channels amplify CPU/GPU differences (the OOD-score parity is relative 1e-3). Standardised F16 references can overflow, and then R12 refuses the file. | Floor std at 1e-3 × the median std; clip z to ±1e3 before F16. |
| M20 | docs/design/README.md | The README says design notes "are not kept in sync"; the spec calls itself binding. | Add a status line to the README row. |
| M21 | §13.6 l. 1300, §13.4, §13.1 l. 1108 | Zip "over-long names refused" will block legitimate datasets. Not covered: the `LongPathsEnabled` check before the torch install; OneDrive-synced repositories; `Scripts\python.exe` vs `bin/python`. "Any Python ≥ 3.10 can launch it", but `tomllib` needs ≥ 3.11. | Extract to short hashed names plus a map; warn about LongPaths and OneDrive; say ≥ 3.11. |
| M22 | §13.5 l. 1240, §13.10 l. 1454–1456 | `num_workers = 0` means "auto" (the opposite of PyTorch). The per-worker seed uses `epoch` with `persistent_workers` in a step-based loop. | Use `-1` = auto; seed by (seed, worker_id, resume count). |
| M23 | §13.6 vs tests/lib/datasets.mjs:196 | The JS registry calls the targeting set `cas12a-segmentation`, the kit `cas12a-targeting`. The sptPALM files include `input_parameter.pkl`. | Align the names, or map them; never unpickle the file. |
| M24 | Master plan §4 data | Test-only sets named by the owner (the Omnipose test sets, SC-MAPS) are dropped without a word. Research-b: SC-MAPS has no masks; the Omnipose data licence is unverified. | Record the reason in §13.6. |
| M25 | §13.7 | "Blind" annotation (gate 4) is not defined: annotators must not see model or Omnipose output, and image order should be randomised. | Add the protocol. |
| M26 | §3.5, §8.4 | Header strings go into the log and the UI. Log rendering uses text nodes (webSMLM.html:3623–3629), so there is no HTML injection, but "!!!" or newlines in `name` or `citation` can fake warnings or log lines. | Strip control characters and "!!!"; set them via textContent. |
| M27 | §14 l. 1603 | The R0 test needs a Blob over 256 MiB. | Add a test-only size-cap override. |
| M28 | §3.9 R14 | The CPU self-test (0.44 GFLOP, ≈ 0.2–0.8 s) blocks the main thread at load. | Run it in a seg worker when available. |
| M29 | §13.9.6, §14 l. 1615 | The EMCCD conversion to ADU (÷ g) is not stated. The sCMOS variance test must exclude the spatial `offset_std` (or measure temporal variance) and add 1/12 for quantisation. | State both. |
| M30 | §14 l. 1587 | "They read results with `writeResults()`" should say "write". | Wording. |
| M31 | §13.6 l. 1262 | Trust-on-first-use (`sha256 = ""` + `--pin`) departs from "URL + sha256 + size". | List it in §16.2 for the owner. |
| M32 | §13.10 l. 1450 | Windows NVIDIA drivers can spill to system memory instead of raising OOM, so the OOM fallback never fires and training slows by 10×. | Check `torch.cuda.mem_get_info()` and the step time; document the driver setting. |
| M33 | §14 l. 1605 | The device-loss hook leaves the engine disabled for the session (webSMLM.html:12062), so later GPU cases in the same page skip. | Run that case last, or in its own page. |

---------------------------------------------------------------------------------------------------

## Requirements coverage (master plan)

| Requirement | Spec | Status |
|---|---|---|
| §3 scope: model in the Segmentation method dropdown; one file per model; one model built; later models as new files | §1, §3, §8 | Met |
| §3 segment once per source; in streaming only on a new source, epoch-guarded | §8.2, §10 (segJob is the module's epoch) | Met |
| §3 out of scope listed in REFACTOR_PLAN | §15 | Met |
| §4 safetensors layout, fp16/int8 decode to f32, sniff by header | §3.1–3.8 | Met (BF16 extra, M8) |
| §4 header contents (incl. OOD reference, training-data hash, licence, citation) | §3.4–3.5 | Met |
| §4 refuse unknown contract, op or post-processing id | §3.9 R3/R7/R10 | Met |
| §4 generic interpreter; WGSL via runStage; JS path in workers; tiled with halo; CPU fallback; no third-party runtime | §4, §7 | Met; defects in I12–I14, I18 |
| §4 segMethod entries and the disabled placeholder | §8.1–8.2 | Met; I15 |
| §4 Load model button; Load data accepts the file; survives clearSegmentationForNewData | §8 | Met; I16 |
| §4 one top-level segmentWithModel(); PARAMS for post-processing; headless and CLI | §6.4, §8.5, §9 | Partial: min area has no PARAMS entry (M7); CLI fidelity (M15) |
| §4 distance-watershed into hWatershedLabels | §6.2 | Met; algorithm checked against the code and sound |
| §4 OOD: pixel size + kNN on pooled bottleneck features | §11 | Partial: C2, I23 |
| §4 v1: ≤ 2 M parameters, ~70–130 nm/px, foreground + distance | §3.4 | Met (1,962,354); range differs (M6) |
| §4 kit: SyMBac-style generator, defocus-calibrated optics, camera, histogram/spectrum matching | §13.9 | Partial: I19, I20, I1 |
| §4 augmentation 0.7–1.4×, defocus, illumination, noise | §13.5 | Met (defocus only as blur for real images) |
| §4 data/licences; split by slide/day/strain | §13.6–13.8 | Met |
| §5 gate 1 metrics | §13.12 | Partial: I21 |
| §5 gate 2 parity, CPU and GPU | §4.6, §13.14 | Partial: I9–I12 |
| §5 gate 3 second file | fixture B | Met |
| §5 gate 4 vs Omnipose, blind annotations, public sets | §13.12 | Partial: I25, M25 |
| §5 gate 5 downstream | §13.12 | **Missing in substance** (I22) |
| §5 gate 6 OOD | §11.2.6 | **Deviates** (I23, C2) |
| §5 gate 7 latency, real paints, named hardware | §12, bench | Partial: I17 |
| §8 one command, one subcommand per step, report, Windows-first, CUDA selection, OOM fallback, Node check | §13 | Partial: C3, I4, I5, M21, M32 |
| §8 cloud: unit tests, CPU smoke run, fixture-server download tests | §14 | Partial: I4 (smoke not runnable) |
| §8 CORRECTION: kernels and tiles sized to default limits | §4.5, §7.6 | Met (workgroup memory 12,672 B ≤ 16 KiB; 3 storage buffers ≤ 8; largest buffer 94.9 MiB ≤ 128 MiB; arena 247 MiB ≤ 256 MiB) |
| §9 synthetic-only training | §13 | **Contradicted** (C1, C2) |
| §9 SyMBac + inSiliScope | §13.9 | **Missing** (I1) |
| §9 seeded reproducibility with a manifest | §13.9 | Partial (I2) |
| §9 recipe grounded in literature | §13.10 | **Missing** (I3) |
| Rulings: Omnipose comparator only, separate env; SyMBac ideas only; agreement vs accuracy; mask-parity gate | §1.3, §13.3, §13.12 | Met; the mask gate needs an amendment (I11) |

## Scope ("deeper, not broader")

| Item | Verdict |
|---|---|
| Multi-model registry (cap 4, LRU, per-worker copies, segDrop) | Keep a small cap (the master plan wants one entry per loaded model); drop per-worker copies of non-selected models (M8). |
| BF16 dtype | Cut (not requested). |
| Generic enum guard for every enum PARAMS | Scope it to segMethod. |
| Persistence (IndexedDB) | Correctly deferred (Q6). |
| Up-to-date input hashing for every step | Simplify (M8). |
| EMCCD, colony packing, debris and septa in synth | Keep (cheap realism); EMCCD is optional. |
| `segModelInfo` status line, `selectSegMethod`, `liveStreamPushSourceImage`, CLI `segmentation.tif` | Justified (standing rule, anti-goal 1, master plan §3). |
| Report sections 8–11 | Fine. |
| `crypto.subtle` fallback | Fine. |

## Numerical recomputation

| Claim | Recomputed | Result |
|---|---|---|
| Parameters for v1 T-ref (D = 4, c0 = 16, n = 2) | 1,962,354 | ✓ |
| Tensor bytes (F16 weights, F32 biases, 64² self-test, 400×256 F16 reference) | 4,183,656; all 42 table entries and offsets in §3.4 match (`params.py`) | ✓ |
| Header | 13,782 B | ≈ (M2) |
| Halo h = (3n + [bilinear])·2^D | 112/96 (D = 4), 56/48 (D = 3) ✓; feature op 64 when level-aware; mismatch at D = 2, n = 3, bilinear | I13 |
| GPU arena at E = 720 | 247.2 MiB total, largest buffer 94.9 MiB; 736 gives 258.3 MiB > 256 | ✓ E = 720 |
| CPU arena at E = 624 | 185.7 MiB; 640 gives 195.3 MiB > 192 | ✓ E = 624 |
| Tiling overhead at 2048² (GPU, E = 720) | 2720/2048 per axis → ×1.76 | ✓ |
| FLOPs: 256² / 2048² / 64² / 624² | 6.97 / 446 / 0.44 / 41.4 GFLOP | ✓ |
| Latency: 244×242 (dGPU 60 ms, iGPU 150 ms, CPU 4 s); 2048² (2 s, 8 s, 3 min) | Consistent with research-d, ±1.4× at 119 nm (I17); 2048² on 4 CPU workers ≈ 72–158 s by estimate | Plausible |
| Workgroup memory, 16×16×8×8 | 12,672 B; 8×8 gives 5,504 B | ✓ |
| Percentile ≡ numpy | Exact vs float64 input; differs vs float32 input | I10 |
| Antialiased resample ≡ torch within 1e-5 | 4.5–8.2e-5 with f64 weights; 1.2e-7 with f32 weights | I9 |
| Bit-identical JS/numpy normalisation and resampling | Feasible: IEEE f64 element-wise ops, fixed order, no FMA in either | ✓ |

## Code anchors verified (webSMLM.html @ d85d7c2 unless stated)

All of these are correct, except `segJob` (M1):
- **spt and segmentation:** `hWatershedLabels` 20710; `ensureSegSource` 20908;
  `clearSegmentationForNewData` and its row list 20943/20948; `acceptSegmentation` 20952;
  `runAutoSegmentation` 21003; `loadSegmentationSource` 21320; row list 21430; ALEX listeners
  21438–21441; `segOpacity` PARAMS 3034; `sptBox` 2558–2584.
- **Markup and hidden inputs:** `#file` 1802; `#segSourceFile` 1804; `#segmentationFileInput`
  1816; `#liveStreamChunkInput` 1819.
- **Params and log helpers:** `isMemoryConstrainedDevice` 3495; `tick` 3699; `fmtBytes` 3721;
  `registerTerminalFile` 3576; `overrideWithFields` 3669; `logCmd` 3684.
- **in/out and simulation:** `isBigTiffFile` 6706; `applySimCameraNoise` 4834.
- **Workers:** `wireRenderWorker` 11366; `dispatchRenderWorker` 11381; `fftWorkerSource` 11415;
  sim-worker `_name` guard 11616–11619; `getSimWorkerPool` 11623.
- **GPU:** `getGpuEngine` 11699; `STAGE_META` 11714; `runStage` 11758; `requestDevice` without
  `requiredLimits` 11921; limits 11930; `wg1D`/`wg2D` 11951/11952; `mkBuf`, `write`,
  `bindGroup`, `submit`, `passTimestamps` 11976/11982/11986/11990/12024; device loss 12062;
  `gpuCompilePipeline` 12069; `buildGpuPipeline` 12085; `runGpuExclusive` 12428;
  `withGpuErrorScopes` 12434; `gpuDispatch2D` 13758.
- **Banners and export:** `MODULE: export` 14033; `encodeTiff16` 14201; `MODULE: spt` 19977.
- **Pipeline and headless:** `loadMovieFiles` clearing outputs 23595; terminal shadows
  24765–24770; file keys 24739; `loadFiles` 24781; `analyze()` segmentation block 26764;
  `liveStream` export 26919; `liveStreamPushChunkFile` 22663.
- **CLI:** `SPECIAL` cli:182.
- **Docs:** DOCUMENTATION.md 2099–2153, 3660–3666, 3678–3692.

Behavioural claims confirmed:
- `hWatershedLabels` floods on `trunc(f32)`; background at the global minimum never seeds;
  regions merged below the threshold are split again (webSMLM.html:20864–20871), so isolated
  fragments get their own label.
- The device uses the WebGPU default limits.
- `loadMovieFiles()` clears state before decoding.
- `segMethod`'s option list lives only in the HTML.
- The seg code guards with `segJob`, not `_sessionEpoch`.

Wrong behavioural claims are listed above (I15, I16).
