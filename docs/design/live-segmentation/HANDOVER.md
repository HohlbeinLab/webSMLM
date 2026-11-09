# Live segmentation: handover

Read this first when continuing the live-segmentation work in a new session, account or computer. It
states the goal, the rules, what exists, every decision so far, what is still open, and the exact
next steps. Working material sits next to this file:

| File | What it is |
|---|---|
| `master-plan.md` | The owner's binding requirements (rules, scope, technical spec, gates, team process, phases, decisions §8–§9). |
| `progress-ledger.md` | Chronological log of every step, measurement and **Ruling** (decision + why + cost if wrong). |
| `research/research-a-codemap.md` | Exact insertion points in `webSMLM.html` (segmentation, Load data, PARAMS, GPU engine, workers, live streaming, docs). |
| `research/research-b-licences.md` | Licence table for datasets, code and weights (what may train an MIT model, what is test-only). |
| `research/research-c-models.md` | Omnipose, DeLTA 2.0, distance-map watershed, SyMBac pipeline, metric definitions. |
| `research/research-d-format-wgsl.md` | Model file format (safetensors rules, JS reader, fp16), WGSL kernels (prototyped), tiling halo, parity tolerances, latency estimates. |
| `research/research-e-insiliscope.md` | inSiliScope as a data generator: what it simulates, what is reusable, seeds, licence, all 312 Micro-Manager properties. |
| `research/research-f1-simtoreal.md` | Sim-to-real literature around SyMBac (backward/forward citations), ground-truth definition, generator recommendations, 17-arm ablation list. |
| `research/research-f2-recipes.md` | Training recipes, architectures, augmentation, distance-map details, evaluation hygiene, recommended recipe, ablation grid. |
| `reviews/review-spec-builder-check.md` | Builder-check questions on the spec draft (8, ranked). |
| `reviews/review-spec-technical.md` | Technical review of the spec draft: 3 Critical, 25 Important, 33 Minor findings with fixes. |
| `../live-segmentation.md` | The spec **draft** (1,702 lines). Not yet revised; see "Next steps". |

## 1. The goal

Add a **learned cell-segmentation model** to webSMLM's Single-particle tracking section, selectable in
the **Segmentation method** dropdown next to Watershed, for **brightfield (and possibly phase-contrast)
images of bacteria**, so that per-cell tracking can use it, including during live streaming.

- **One self-describing file per model** (safetensors layout: 8-byte header length, JSON header with
  everything in `__metadata__` as strings, raw tensors). Loaded with a "Load model" button or Load
  data; one dropdown entry per loaded model.
- **Zero dependencies at runtime**: a generic interpreter for a fixed op vocabulary (conv 3x3/1x1 +
  bias, ReLU, sigmoid, maxpool 2x2, upsample x2, concat) written in plain JS (CPU worker) and WGSL
  (GPU), inside `webSMLM.html`. No ONNX, TF.js, WASM runtime or network calls. GGUF was considered and
  rejected (LLM-oriented; safetensors is simpler and PyTorch writes it).
- **v1 = exactly one model**: a compact U-Net (≤ 2 M parameters; draft: depth 4, 16–256 channels,
  1,962,354 parameters, ~4.2 MB fp16) predicting a foreground map and a per-cell max-normalised
  distance map; cells come from webSMLM's **existing** `hWatershedLabels()`. Later models (other
  tasks, organisms, modalities) must be new files, not new code, when they use the same ops and
  post-processing.
- **Segment once per source image** (and during live streaming only when a new source image arrives),
  never per SMLM frame: cells barely move during an sptPALM acquisition.
- **Training happens on the owner's Windows PC** (NVIDIA, 24 GB VRAM) through **one command**,
  `python tools/segmodel/segmodel.py all` (setup → download → prepare → synth → train → eval → export →
  check, plus `baseline`), with an HTML report per run. The cloud builds and tests the kit; it does not
  train.
- **Training data are synthetic** (SyMBac approach + inSiliScope), every dataset **reproducible from a
  saved seed**. Public datasets are test-only for v1.
- **Reuse before writing**: inSiliScope is already embedded as WASM in `webSMLM.html` (CellField
  block) next to webSMLM's own simulator (camera noise chain, Zernike/Gibson-Lanni PSF, seeded RNG).
  Reuse or extend these (or extend inSiliScope upstream) instead of re-implementing them.
- "Deeper, not broader": one model done properly and proven, rather than many models glued together.
  Out of scope for v1: Omnipose flows, Cell-TRACTR, DINOSim, lineage tracking (DeLTA). Each becomes a
  later model with its own ops/post-processing.

## 2. Hard rules (owner's, non-negotiable)

**Git**
- Work only on the branch `feat/live-segmentation` (created from `origin/webSMLM_local` d85d7c2,
  v0.13.5-dev, contains all of `main`).
- Commits are authored and committed as **Aun Al Atiat <aun@alatiat.com>**, with signing off
  (`git config --local user.name "Aun Al Atiat"`, `git config --local user.email aun@alatiat.com`,
  `git config --local commit.gpgsign false`). Check every new commit's author, committer and message.
- **Never push, merge, rebase or tag, and never touch `main` or `webSMLM_local`, until the owner says
  "push".** Then push only `feat/live-segmentation`. The owner merges later themselves.
- Anything needing a merge commit, a rebase or a conflict resolution: stop and ask.

**Attribution**
- Never add AI/assistant attribution anywhere: no co-author trailers, session links, "generated with"
  lines, tags or release notes saying so, and no author/contributor entries (CITATION.cff, README,
  CHANGELOG, Acknowledgements, model file headers, code comments, PR descriptions).

**App**
- `webSMLM.html` stays single-file, zero-dependency, no runtime network calls. Follow `CLAUDE.md` in
  full (standing rule: every control calls one top-level function; comment style; worker gotcha;
  PARAMS; docs and hint sync; build-letter bump; MODULE INDEX; CHANGELOG).
- Python (PyTorch, Omnipose) only under `tools/segmodel/`, in virtual environments outside the repo,
  with pinned requirements.

**Licences**
- The distributed model is trained only on data that allows MIT redistribution (for v1: synthetic only).
- Omnipose (Omnipose NonCommercial License) and Cellpose models/data (CC-BY-NC) are used only as an
  **offline benchmark comparator**, never as training data or teacher.
- SyMBac is GPL-2.0: read for ideas only, write our own code from the paper; copy nothing.
- inSiliScope: BSD-3 except its Micro-Manager DLL (GPL-3); its viewer WASM module embeds CC BY-SA FPbase
  data, so the kit fetches it at setup instead of vendoring it.

## 3. Where we are

The project has four phases, each ending at a stop point where the owner reviews and says "go":

| Phase | Content | State |
|---|---|---|
| 0 | Setup, research, spec, baseline, Phase 1 plan | **in progress** (see below) |
| 1 | Runtime in `webSMLM.html`: reader, CPU interpreter, worker, WGSL, tiling, post-processing, UI, headless/CLI, live streaming, OOD warning, parity and contract tests, docs | not started |
| 2 | Training kit `tools/segmodel/`: one command, setup, download, synthetic generator, training, eval/baseline, export, check, HTML report; tested in the cloud with a CPU smoke run | not started |
| 3 | Validation on the owner's PC: accuracy vs Omnipose and watershed, downstream per-cell D on Cas12a, OOD checks, latency | not started |

Phase 0 tasks:

| Task | State |
|---|---|
| 0.1 Setup | **done**: branch, identity, Superpowers, Python envs, tests baseline (see §6) |
| 0.2 Research a–d | **done** |
| 0.3 Spec | **draft committed** (`5b2f5eb`, `docs/design/live-segmentation.md`); builder check and technical review **done**; extra research e (inSiliScope), f1 (sim-to-real), f2 (recipes) **done**; **revision not started** |
| 0.4 Baseline | prep done (data downloadable, Omnipose runs); metrics module and agreement report **not started** |
| 0.5 Data list for the owner | not started |
| 0.6 Phase 1 plan + plan review | not started |
| STOP 0 | owner approves spec + baseline + Phase 1 plan |

Commits on `feat/live-segmentation` beyond `webSMLM_local`: `5b2f5eb` (spec draft) and the commit that
added this folder. Nothing has been pushed.

## 4. Decisions so far

**By the owner**
- One model now, selectable in the Segmentation method dropdown; more models later as files.
- Training on the owner's Windows PC (NVIDIA 24 GB) via one command; the kit downloads and prepares
  everything itself; the cloud only builds and tests it.
- Training data: synthetic only, SyMBac approach combined with inSiliScope; every dataset
  reproducible from a saved seed, per-scene randomisation derived from it.
- The training recipe must be grounded in the literature (forward and backward citations).
- Reuse existing WASM/simulator code instead of duplicating it.
- Public datasets (DeepBacs, microbeSEG, …) are test-only for v1.

**Rulings made during Phase 0** (full text in `progress-ledger.md`)
- Commit guard: git hooks were refused by the session's safety classifier; a script checks every new
  commit instead (author, committer, no attribution lines in message or added lines).
- GPU tests in a headless Linux container run on SwiftShader (software WebGPU); real-GPU behaviour is
  checked on the owner's machine.
- Design approval is collected at STOP 0 together with the baseline.
- Omnipose: offline comparator only, in its **own** Python environment (its dependencies conflict with
  the training environment).
- SyMBac: ideas only, no code copied.
- Cas12a sample masks come from the lab's Fiji watershed macro, so scores against them are reported as
  **"agreement with Fiji watershed"**, never as accuracy.
- Python 3.12 for both environments.
- Kernels and tiles are sized to WebGPU **default** limits (the app's device does not request higher
  limits; see §5).
- Parity is three gates: (a) network maps browser vs PyTorch within tolerance (sigmoid 1e-4 absolute;
  unbounded 1e-4 + 1e-3·|ref|), (b) post-processing on identical maps gives identical labels, (c)
  end-to-end masks agree statistically (instance count within 1 %, ≥ 99 % of cells matched at
  IoU ≥ 0.95). A per-cell IoU ≥ 0.99 hard gate was measured to be flaky (fails 4–8 of 10 trials with
  in-tolerance noise).

## 5. Key findings (details in the research files)

**webSMLM code** (research-a)
- `hWatershedLabels()` floods on `trunc(float32(v))`: model maps must be scaled (e.g. ×1000),
  background set to the minimum, `invert:false`; do not call `setSegmentationDefaults()` for model
  output.
- `runAutoSegmentation()` is hard-wired to watershed; source tags `'watershed'`/`'imported'` are
  checked in two places; segmentation row id lists exist in two places.
- The `#segMethod` `<option>` list in the HTML is authoritative (PARAMS enum `options` are unused).
- `loadFiles()` routes by extension; unknown files go to `loadMovieFiles()`, which clears all outputs
  first. A model-file sniff must come **before** that.
- Headless `analyze()` only accepts a finished `segmentationFile`; the CLI flag is `--segmentation`.
- Live streaming has no source-image path; `loadSegmentationSource()` is the hook.
- GPU work follows `runGpuExclusive` + `withGpuErrorScopes` + `engine.compilePipeline` + a
  `STAGE_META` entry; templates: PCFO multi-pass FFT and `renderSuperResGpuNow`. The CPU path needs its
  own worker family (like the render worker), not the detect/fit pool.
- The GPU device is requested without `requiredLimits`, so every stage gets WebGPU **defaults**
  (128 MiB per binding, 256 MiB buffer, 16 KiB workgroup memory, 8 storage buffers). A comment and
  CLAUDE.md claim "adapter limits"; a separate suggested task covers that mismatch.

**Format and GPU** (research-d, prototyped and measured)
- Safetensors: extra top-level keys and non-string metadata values are rejected by the Python library,
  so all webSMLM data goes into `__metadata__` strings (`format`, `contract`, `model` JSON,
  `model_sha256`, `data_sha256`). A ~60-line JS reader works; its sniff cannot collide with TIFF,
  BigTIFF, ND2 or FITS.
- `Float16Array` exists in Chrome 135 / Firefox 129 / Safari 18.2 but not Node 22: keep the table-based
  fallback (bit-exact vs numpy).
- WGSL conv/maxpool/upsample kernels compile at default limits and match the CPU to 4.8e-6.
- Halo `h = (3n + [bilinear])·2^D` (112 px for D=4, n=2, bilinear): tiled output equals untiled bit for
  bit; bilinear with `align_corners=True` breaks tiling and is refused.
- Latency estimates (D=4, base 16): 244×242 ≈ 7 GFLOP → integrated GPU 20–45 ms, discrete 5–11 ms, one
  JS thread 2–3.5 s; 2048² ≈ 446 GFLOP (785 with tiling).

**Licences** (research-b)
- Omnipose code: Omnipose NonCommercial License; Cellpose models/data: CC-BY-NC; SyMBac: GPL-2.0;
  DeLTA code: MIT; sptPALM-Python: CC BY 4.0 (two Cas12a fields with Fiji-watershed masks).
- SC-MAPS (the "SC maps" paper, Tiwari et al., medRxiv 2026): single-cell crops only, no masks or full
  fields; no code licence. Not usable as segmentation data. Useful ideas: split by strain/slide/day;
  kNN feature-distance OOD detection.
- Candidate public test sets: microbeSEG (Zenodo 6497715, CC BY 4.0 per a mirror, 320×320 phase crops),
  DeepBacs E. coli brightfield (Zenodo 5550935, licence unconfirmed). Zenodo licences could not be read
  from the cloud session (host blocked).

**Reference models** (research-c)
- Omnipose `bact_phase_omni`: percentile normalisation, `diameter=0` (~0.1 µm/px), mask threshold 0,
  flow threshold 0.4. Weights download from raw.githubusercontent.com on first use.
- DeLTA 2.0 U-Net is ~31 M parameters; slim versions: [16..256] ≈ 1.94 M, [24..192] ≈ 1.08 M.
- Distance target: per-instance max-normalised Euclidean distance transform; seeded watershed.

**inSiliScope** (research-e)
- Simulates eukaryotic cells (nuclei, microtubules, NPCs); **no bacteria** and no geometry import.
  Brightfield = multislice, partially coherent condenser, Zernike pupil, defocus, contrast from
  refractive index. **No phase contrast / DIC**.
- The prebuilt viewer WASM (`web/insiliscope_module.js`) exports `isc_bf_begin_phase`: brightfield from
  caller-supplied phase screens, with no upstream change. Callable from Node (already a kit
  dependency); no compiling on Windows.
- webSMLM's embedded block is old (ABI 5, geometry only, no optics/camera/brightfield); upstream is
  ABI 18, still geometry-only.
- Seeds: `pcg4d` counters (camera fixed-pattern maps use `mt19937_64`); seeds must stay below 2^31
  (32-bit `long` on Windows/WASM); RNG bit-exact native vs WASM; the renderer uses the host maths
  library, so pin the commit and module sha256.
- inSiliScope emits no masks: the kit rasterises masks from its own geometry on the engine's grid.
- Recommended split: geometry (SyMBac approach) = new Python; brightfield optics = inSiliScope via a
  Node bridge; phase contrast = upstream inSiliScope change or interim kit code (**owner choice**);
  illumination and style matching = new Python; camera = webSMLM's `applySimCameraNoise()` via the
  bridge; seeds = `pcg4d(dataset seed, scene, stage)`.

**Sim-to-real literature** (research-f1)
- BCM3D 2.0 (PMID 36529755): simulated-only training, per-cell max-normalised distance + seeded
  watershed, a small U-Net suffices: the closest precedent to our design.
- Hardo, Li, Bakshi 2024 (PMID 39234390): true width 0.94 ± 0.066 µm; synthetic-trained Omnipose
  0.94 ± 0.062 vs human-trained 1.2 ± 0.10. Light from neighbouring cells matters.
- Hickl et al. 2025 (PMID 40184377): CycleGAN-restyled crude shapes beat SyMBac when scored against
  human masks (which favour human-like boundaries).
- Thiermann et al. 2024 (PMID 38634855): labels 5–10 % larger give a model that outputs larger masks.
- Hi-DFA (PMID 42153993): even the SyMBac lab now pre-trains on SyMBac data and fine-tunes on curated
  real outputs (a v2 option).
- Ground truth = the cell's pre-blur footprint on a 3× finer grid; compute the distance map there too.
  Expect an offset against human/watershed masks and evaluate it separately.
- SyMBac's code is not seed-reproducible (camera noise uses a fixed `default_rng(2)` each call;
  threaded physics is non-deterministic); our generator must fix both.
- No physics-based brightfield generator for bacteria exists; inSiliScope's brightfield is therefore
  valuable (ablation A16 covers a defocus-only alternative).

**Training recipes** (research-f2)
- Recipe table across DeLTA, Omnipose, Cellpose, StarDist, MiSiC, DeepBacs, nnU-Net and others;
  model-size evidence (no paper ablates parameter count for bacteria); distance-head losses and seed
  extraction; augmentation list (effect sizes for bacteria unpublished); evaluation and split hygiene;
  a concrete recommended recipe (§6) and a 1-day ablation grid for a 24 GB GPU (§7). Unverified items
  are listed in its §8.

**Environment facts (cloud container)**
- Blocked hosts: zenodo.org, doi.org, ora.ox.ac.uk, download.pytorch.org, kjamartens.github.io,
  semanticscholar, openalex, europepmc, arxiv, nature.com, plos, biorxiv web pages. PyPI, GitHub (git
  clone, raw.githubusercontent.com), PubMed/bioRxiv tools and web search work.
- Headless Chrome has no WebGPU adapter by default. Software WebGPU works with Chrome args
  `--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader
  --use-webgpu-adapter=swiftshader --disable-vulkan-surface`.
- `npm --prefix tools install` fails only at its postinstall browser download; the tests then use the
  system Chrome (`channel:'chrome'`). Tests that launch a headed browser need `xvfb-run -a` on Linux.
- Python environments (3.12): training env with torch 2.15.0, numpy 2.5.4, scipy 1.18.1, scikit-image
  0.26.0, tifffile 2026.10.15; Omnipose baseline env with **omnipose 1.1.4, numpy 1.26.4,
  tifffile 2023.2.28, ncolor 1.5.3, torch 2.15.0** (newer ncolor/tifffile/numpy break omnipose 1.1.4).
- Baseline data: `npm --prefix tools run data:download:cas12a-targeting` and
  `…:cas12a-scrambled` (GitHub-hosted, sha256-verified) into `temp/sptPALM-Python/experimental_data/`:
  243×248 uint8 (187 Fiji cells) and 242×244 uint8 (337 Fiji cells). Omnipose (CPU, ~0.5 s each) finds
  318 and 335 cells. The first discrepancy is what 0.4 investigates.
- Existing tests passed at the start: syntax check, `tests/cpu/test-watershed.mjs`,
  `tests/cpu/test-watershed-ui.mjs`, `tests/gpu/test-foundation.mjs`.

## 5a. Open questions for the owner (answer before or at STOP 0)

Ranked; recommendations in brackets.

1. **Phase contrast in v1?** Brightfield only [recommended: the lab's data is brightfield], or a
   combined brightfield + phase model. If phase: add an annular condenser + phase ring to inSiliScope
   upstream, or write interim kit code?
2. **Model distribution**: GitHub release asset only [recommended], also committed under `models/`, or
   embedded in `webSMLM.html` (+ ~5.6 MB)?
3. **Training pixel size**: 100 nm with automatic resampling, or 119 nm (the lab's camera) [choose the
   pixel size of most of your data].
4. **Loaded models**: session-only [recommended] or persisted across reloads (IndexedDB)?
5. **Omnipose baseline**: confirm your use is non-commercial (academic); otherwise the baseline drops it.
6. **Real images**: do you have unlabelled brightfield images (for the out-of-range reference and style
   matching), and can two people later hand-annotate ~20 images for Phase 3? Which rule decides when a
   dividing cell counts as two?
7. **Old embedded inSiliScope block** (ABI 5 vs upstream 18): sync it as a separate job? (Not needed
   for this project.)
8. **Git hooks guard**: install the local commit-msg/pre-commit hooks (needs your approval), or keep the
   check script?
9. **Cloud network**: if work continues in a cloud session, allow zenodo.org, doi.org, ora.ox.ac.uk,
   download.pytorch.org and kjamartens.github.io in that environment's Network access settings; or run
   these parts on your PC.

## 6. Next steps (in order)

### Step 1: set up the new session or computer
1. Get the branch. If the owner said "push", `git fetch origin feat/live-segmentation && git switch
   feat/live-segmentation`. Otherwise apply the patch bundle:
   `git switch -c feat/live-segmentation origin/webSMLM_local` then `git am patches/*.patch`.
2. Set the identity (see §2) and verify with `git var GIT_AUTHOR_IDENT`.
3. Install Superpowers v7.0.1 (MIT): in Claude Code, `/plugin install superpowers@claude-plugins-official`,
   or from source: `git clone --depth 1 https://github.com/obra/superpowers`, then
   `claude plugin marketplace add <path-to-clone>` and
   `claude plugin install superpowers@superpowers-dev --scope user`. Start a new session so the skills load.
4. Tools: `npm --prefix tools install` (on Windows the Playwright browser download works normally).
5. Python 3.12 environments (outside the repo): a training env, and a separate Omnipose baseline env
   with the pins in §5.
6. Re-run the starting tests (§5) to confirm the baseline.

### Step 2: finish Task 0.3 (spec revision, one fix wave)
Revise `docs/design/live-segmentation.md` once, folding in:
- **Owner decisions**: synthetic-only training (fixes Critical C1); generator = SyMBac approach +
  inSiliScope with the research-e stage split; seeded dataset manifest (`pcg4d(dataset, scene, stage)`,
  seeds < 2^31, generator version, parameters, hashes); training recipe from research-f1/f2; reuse:
  drop the Python port of `hWatershedLabels` and the hand-written optics/camera code in favour of a
  Node bridge to webSMLM's functions and inSiliScope's viewer module; keep normalisation/resampling
  mirrors only in the training loader, pinned by JS parity tests.
- **Technical review** (`reviews/review-spec-technical.md`): all 3 Critical (C1 synthetic-only; C2 OOD
  reference built from synthetic + optional unlabelled real images, never zero vectors; C3 no `:` in
  Windows paths) and all Important findings, e.g. I4 one-command pipeline completeness (baseline env,
  pins, cloud smoke without blocked hosts or headed browser), I5 Windows-safe pins, I9 resampling weights
  in float32, I10 one percentile definition, I11 the three-gate parity ruling, I12/I13 tiling and halo
  corrections, I15 logged model commands must not silently replay as watershed, I19 phase-contrast sign,
  I20 synthetic camera clipping, I21 width-metric off-by-one, I22/I23 gate 5 and 6 definitions; plus
  the Minor ones where cheap.
- **Builder check** (`reviews/review-spec-builder-check.md`): map phases/stops/gates onto the spec;
  define the OOD fallback; gate 5 pass criteria; the dividing-cell rule; Micro-Manager brightfield
  delivery stays out of v1 (only a `pushSourceImage()` API).
- Then send the owner **one** message with the open questions (§5a), update the spec with the answers,
  and commit locally.

### Step 3: Task 0.4 baseline
Implement `tools/segmodel/eval/metrics.py` (numpy/scipy only) with unit tests on synthetic masks with
known answers: AP over IoU 0.5:0.05:0.95 with one-to-one matching, F1@0.5, an explicit split/merge
counter, boundary HD95, width error. Run webSMLM watershed (headless) and Omnipose on the two Cas12a
fields; report agreement with the Fiji masks (not accuracy). An independent validator recomputes.

### Step 4: Tasks 0.5 and 0.6, then STOP 0
- 0.5: the data list for the owner (what to provide, formats, upload).
- 0.6: the Phase 1 plan (Superpowers writing-plans: bite-sized tasks with exact values and acceptance
  per task) plus a fresh plan review.
- STOP 0: local commit, patch files for the owner, fetch upstream and report movement, short report with
  every ruling, wait for "go".

### Steps 5–7: Phases 1–3
Follow `master-plan.md` §7 and §8 and the spec: Phase 1 runtime (tasks 1.1–1.11), Phase 2 training kit
(2.1–2.8, Windows-first, CPU smoke run in the cloud), Phase 3 validation on the owner's PC (gates 4–7),
then wait for "push".

## 7. How the team works (Superpowers, team mode)

- The orchestrator plans, dispatches, keeps the ledger and makes rulings; it never writes code or fixes
  findings itself.
- Per task: a fresh **implementer** (tests first, then code, commits, report file; never spawns agents);
  a fresh **task reviewer** (spec compliance + quality, project lens: CLAUDE.md rules, worker/prelude
  completeness, CPU = GPU, no new dependencies, no attribution); a read-only **validator** (re-runs the
  covering tests and the existing tests of touched modules, a real-browser check for UI work, the
  CLAUDE.md syntax check, and the commit check); **fixes**: rounds 1–3 resume the original implementer,
  rounds 4–5 a fresh implementer on a stronger model; every round is re-reviewed and re-validated; after
  5 rounds, a recorded ruling. Phase end: one whole-branch review on the strongest model and one fix wave.
- Only one implementer at a time (one working tree; `webSMLM.html` is one file). Reviewers, validators
  and read-only research agents run in parallel.
- Superpowers overrides: no worktrees (work in place on `feat/live-segmentation`); when finishing a
  branch always choose "keep the branch as-is" (never merge, push or open a PR); no brainstorming visual
  server; plans go to `docs/design/plans/`.
- Name the model explicitly in every dispatch (cheap tier for transcription, standard for
  integration, most capable for design, final reviews and fix rounds 4–5).

## 8. Kickoff prompt for the next session

Paste this into the new session after Step 1:

```text
Continue the live-segmentation project in webSMLM. Read
docs/design/live-segmentation/HANDOVER.md first, then master-plan.md and
progress-ledger.md in the same folder; they are binding. Work on the local
branch feat/live-segmentation only; commit as Aun Al Atiat <aun@alatiat.com>
with signing off; never push, merge, rebase or tag until I say "push"; never
add any AI attribution anywhere. Use the Superpowers skills in team mode as
described in HANDOVER.md §7. Resume at HANDOVER.md §6 Step 2 (spec revision,
one fix wave), then send me one message with the open questions in §5a, then
continue with Steps 3-4 and stop at STOP 0.
```
