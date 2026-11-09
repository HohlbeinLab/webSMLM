# Live segmentation in webSMLM — master project prompt (team mode, Superpowers)

Global Constraints, Spec pointers and Phase/Task list for the whole project.
Phase plans (docs/design/plans/) refine one phase each; this file is the
binding source for rules.

## 1. Hard rules
### Git
- Work only on the local branch feat/live-segmentation, in place in
  /home/user/webSMLM (created from origin/webSMLM_local d85d7c2, v0.13.5-dev,
  containing all of main; no upstream). No worktrees, no other branches.
- Commits are local only, authored and committed as Aun Al Atiat
  <aun@alatiat.com> (repo-local config, commit.gpgsign=false), never as Claude.
- Never push, merge, rebase or tag, and never touch main or webSMLM_local,
  until the owner says "push".
- Anything that needs a merge commit, a rebase or a conflict resolution: stop
  and ask the owner.
### Attribution
- Never add Claude or AI attribution anywhere: no Co-Authored-By,
  Claude-Session or "Generated with" lines; no tags or release notes saying
  so; no author or contributor entries (CITATION.cff, README, CHANGELOG,
  Acknowledgements, model file headers, code comments, PR descriptions).
- After every commit run:
  /tmp/claude-0/-home-user-webSMLM/29d3786e-9a19-5f42-9708-c879896382ac/scratchpad/bin/check-commits.sh
  (must print "check-commits: OK").
### App
- webSMLM.html stays single-file, zero-dependency, with no network calls at
  runtime. Follow /home/user/webSMLM/CLAUDE.md in full: standing rule, comment
  style, worker gotcha, PARAMS, docs and hint sync, build-letter bump, MODULE
  INDEX, CHANGELOG.
- Python/PyTorch/Omnipose only under tools/segmodel/, in the venv
  /home/user/venvs/segmodel (outside the repo), with pinned requirements.

## 2. Environment facts (established in Task 0.1)
- Run Python with the venv: /home/user/venvs/segmodel/bin/python -I ...
- Browser tests: system Chrome via tests/lib/launch.mjs (channel 'chrome').
  No X display: tests that launch headed need `xvfb-run -a node <test>`.
- WebGPU: none by default in headless Chrome here. Software WebGPU works with
  launch args ['--enable-unsafe-webgpu','--enable-features=Vulkan',
  '--use-vulkan=swiftshader','--use-webgpu-adapter=swiftshader',
  '--disable-vulkan-surface'] — adapter limits: maxStorageBufferBindingSize
  1 GiB, maxStorageBuffersPerShaderStage 10, maxComputeWorkgroupStorageSize
  32 KiB, no shader-f16. Good for GPU correctness, not for latency. Code must
  read real adapter limits (real GPUs often have 128 MiB).
- tools/node_modules has playwright 1.62.1 whose own Chromium is missing; do
  not run `playwright install`. System Chrome 153 is used instead.
- Real-data cases (Cas12a brightfield/masks/CSV under temp/sptPALM-Python/)
  are not present; those test cases are skipped, not failed.

## 3. Goal and scope
Add a learned cell-segmentation option to the "Segmentation method" dropdown
(Single-particle tracking section) for brightfield/phase images of bacteria.
Each model is one self-describing file, selectable in that dropdown. Build
exactly one model now. Design the format and runtime so later models (other
tasks, modalities, organisms) are new files, not new code, whenever they use
the same ops and post-processing. Deeper, not broader.
- Input: one 2D brightfield/phase image from "Load source image" (the lab's
  sptPALM-Python pipeline segments brightfield at 119 nm/px).
- Segment once per source image; during live streaming only when a new source
  image arrives (epoch-guarded). Never per SMLM frame.
- Out of scope: Omnipose flows, Cell-TRACTR, DINOSim, lineage tracking. Note
  in docs/REFACTOR_PLAN.md what each would need as a later model.

## 4. Technical spec (binding until docs/design/live-segmentation.md exists)
### Model file (one file per model)
- Safetensors layout: 8-byte length + JSON header + raw little-endian
  tensors (fp16 or int8 per channel, decoded to f32 at load). Recognised by
  its header ("format": "webSMLM-segmodel", contract version), not by
  extension.
- Header: name, version, task; input (channels, modality, training pixel size
  and valid range, normalisation); layer graph from a fixed op vocabulary
  (conv 3x3/1x1 + bias, ReLU, sigmoid, maxpool, upsample, concat; BatchNorm
  folded at export); output heads; post-processing id + default parameters;
  test metrics, training-data hash, OOD reference statistics; licence and
  citation.
- Unknown contract version, op or post-processing id: refuse with a !!!
  message naming it.
### Runtime and UI
- Generic interpreter of the op vocabulary: WGSL kernels via runStage, plus a
  JS reference path (also in workers); tiled inference with a receptive-field
  halo, within the adapter's storage-buffer limit; CPU fallback; no ONNX,
  TF.js, WASM or third-party code.
- segMethod lists "Watershed" plus one entry per loaded model, named from its
  header; before any model is loaded, a disabled "Model — load a file" entry.
- "Load model" button beside Load source image (enabled with Apply
  segmentation); Load data also accepts the file. The model stays in memory;
  clearSegmentationForNewData() leaves it loaded.
- One top-level segmentWithModel(); PARAMS for post-processing settings;
  headless analyze({segmentationModel}) and the CLI.
- v1 post-processing "distance-watershed": foreground + distance maps into the
  existing hWatershedLabels().
- Out-of-range warning (!!!): pixel size outside the header's range, or
  pooled bottleneck features far (kNN distance) from the training reference,
  as in SC-MAPS.
### The v1 model
- Compact U-Net (<= 2 M parameters) for brightfield bacteria at ~70-130 nm/px,
  predicting foreground + distance map.
### Training kit (tools/segmodel/)
- SyMBac-style synthetic generator (spherocylinder cells with the strain's
  measured length/width, brightfield image model calibrated on the owner's
  microscope via a defocus series, camera noise, matched to real images'
  histogram and power spectrum); training on synthetic + annotations;
  augmentation (pixel size 0.7-1.4x, defocus, uneven illumination, noise);
  exporter; README for training on the owner's GPU.
### Data and licences
- Owner's data: raw brightfield stacks (+ NA, condenser, defocus, gain,
  offset, pixel size), paired sptPALM movies/localisations, ~20 images
  annotated by two people.
- The distributed model is trained only on data allowing MIT redistribution.
  DeepBacs, Omnipose test sets and SC-MAPS (CC-BY-NC; Cellpose masks) are
  testing only.
- Split by slide/day/strain, never by cell or tile.

## 5. Validation gates
1. Metrics: AP@0.5:0.95, F1@0.5, splits/merges, boundary HD95, width error.
2. Parity: browser = PyTorch reference (<= 1e-4 on maps, identical masks),
   CPU and GPU.
3. Contract: a second, different file with the same ops runs unchanged.
4. Accuracy vs Omnipose on blind annotations and public test sets.
5. Downstream: molecule-to-cell assignment and per-cell D on Cas12a vs
   sptPALM-Python with Omnipose masks.
6. OOD warning fires on SMLM projections/off-scale; silent on held-out
   brightfield.
7. Latency: real paints, named hardware, CPU and GPU.
Tests follow tests/README.md (test-*.mjs, writeResults(), package script,
run-suite only if it belongs there).

## 6. Team and loop (Superpowers SDD, plus a Validator seat)
- Implementer (fresh, TDD, commits, writes report file, never dispatches
  subagents); Task reviewer (spec + quality; project lens: CLAUDE.md rules,
  worker/prelude completeness, CPU=GPU, no new dependencies, no
  attribution); Validator (read-only; re-runs covering tests and existing
  tests of touched modules; Playwright for UI; syntax check;
  check-commits.sh); Fixer = implementer resumed for rounds 1-3, fresh
  one-tier-up for 4-5; cap 5 then breaker; phase-end opus whole-branch
  review + one fix wave.
- One implementer at a time. Reviewer and validator of a task in parallel.
  Read-only research agents in parallel.
- Rulings: "Ruling: <decision> — <why> — <cost if wrong>".

## 7. Phases
Phase 0 (setup, spec, baseline): 0.1 setup; 0.2 research (a code map, b
licences, c reference models, d safetensors + WGSL conv design); 0.3 spec
docs/design/live-segmentation.md + opus review; 0.4 baseline metrics +
watershed vs Omnipose; 0.5 data list; 0.6 Phase 1 plan. STOP 0.
Phase 1 (runtime, UI, parity): reader/exporter stub, CPU interpreter, worker
+ tiling, WGSL, post-processing, UI, headless/CLI, live streaming, OOD,
contract test, docs. STOP 1.
Phase 2 (training kit). STOP 2. Phase 3 (validation report). STOP 3.

## 8. Owner decision (2026-11-03): training runs on the owner's GPU PC, not in the cloud
- Deliver a complete local pipeline in tools/segmodel/ that the owner runs
  after pulling the branch, with ONE command for everything and one
  subcommand per step:
  `python tools/segmodel/segmodel.py all` = setup -> download -> prepare ->
  synth -> train -> eval -> export -> check (and `baseline`).
  - setup: create the venv, install pinned requirements; pick the PyTorch
    build for the detected GPU (nvidia-smi / CUDA version) or CPU.
  - download: every public dataset with URL + sha256 + size + licence; shows
    each licence and requires --accept-licences (or an interactive yes) once;
    resumable; verifies checksums; never silently skips.
  - prepare: one common on-disk format, split by slide/day/strain, leakage
    check; owner's own data picked up from a documented folder if present.
  - synth: SyMBac-style generator (own code, written from the paper).
  - train: seeded, config file (JSON/TOML), resumable checkpoints, logs.
  - eval/baseline: Phase 0 metrics; watershed vs Omnipose vs our model.
  - export: the webSMLM-segmodel file; check: runs the browser parity test
    (Node + Playwright from tools/) on the exported file.
  - report: a zero-dependency HTML report per run (dataset samples, splits,
    training curves, metrics, predictions) so the owner can see the data.
- Works on Linux and Windows (pure Python entry point; no bash required).
- The cloud builds and tests all of it: unit tests, an end-to-end CPU smoke
  run on tiny synthetic data, and download logic tested against local
  fixture servers. Real dataset downloads first run on the owner's PC
  (zenodo.org etc. are blocked here).
- Phase 2 = this pipeline. Phase 3 = validation reports produced by running
  it on the owner's PC, plus the browser-side gates.
- Owner's training PC: Windows, NVIDIA GPU with 24 GB VRAM. Hence: Windows is
  the primary target of tools/segmodel (pathlib everywhere, no bash, `py -3.12`
  launcher fallback, venv Scripts\python.exe, spawn-safe DataLoader workers
  behind `if __name__ == "__main__"`, no symlinks, long-path-safe names);
  setup installs the CUDA PyTorch build from download.pytorch.org matching the
  driver (nvidia-smi), CPU build otherwise; mixed precision on CUDA; default
  batch/tile sizes sized for 24 GB with automatic fallback on OOM; the check
  step needs Node.js (from tools/) and says so clearly if it is missing.
  Linux stays supported (CI-style tests here run on Linux).
- CORRECTION to section 2: webSMLM requests its GPU device with DEFAULT
  limits (128 MiB per storage binding, 256 MiB buffer, 16 KiB workgroup
  memory, 8 storage buffers/stage). The 1 GiB/10 figures are adapter limits
  our kernels never get. Design every kernel and tile to the defaults.

## 9. Owner decision (2026-11-03): synthetic training data, SyMBac approach + inSiliScope, seeded
- v1 trains on synthetic data only. Generator = the SyMBac approach (cell
  geometry/growth, physics placement, optics, camera, style matching; own
  code, no GPL copy) combined with inSiliScope (kjamartens/insiliscope;
  webSMLM already embeds its CellField core) for optics/camera/brightfield
  where it applies.
- Every dataset is reproducible from a saved seed: the seed, generator
  version and all parameters are stored with the data (manifest + hashes);
  within one seed, scenes are randomised deterministically (per-scene seeds
  derived from the dataset seed).
- Training recipe (architecture sizes, augmentations, crop/batch, losses,
  schedules, sim-to-real) must be grounded in the literature: SyMBac, its
  references and the works citing it, plus the wider bacterial/cell
  segmentation literature (forward and backward citations).
- Public datasets (DeepBacs, microbeSEG, ...) are test-only for v1.
- Owner directive (2026-11-03): reuse before writing. inSiliScope is already
  embedded as WASM in webSMLM.html (CellField block) alongside webSMLM's own
  simulator (camera noise chain, Zernike/Gibson-Lanni PSF, seeded RNGs). The
  generator and the kit must reuse/extend these (or extend inSiliScope
  upstream and sync the block) instead of re-implementing them; where a
  second implementation is unavoidable (e.g. Python training-time
  post-processing), keep one source of truth and pin it with a parity test.
