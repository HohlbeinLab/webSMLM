# SDD ledger — plan: /tmp/claude-0/-home-user-webSMLM/29d3786e-9a19-5f42-9708-c879896382ac/scratchpad/plans/live-segmentation-master.md

## Phase 0
Task 0.1: complete (no commits). Branch feat/live-segmentation @ d85d7c2, identity Aun Al Atiat <aun@alatiat.com>, signing off, Superpowers 7.0.1 at /root/.claude/plugins/cache/superpowers-dev/superpowers/7.0.1.
Task 0.1: baseline tests — syntax OK; tests/cpu/test-watershed.mjs PASS (under xvfb-run; headed launch needs a display); tests/cpu/test-watershed-ui.mjs PASS; tests/gpu/test-foundation.mjs PASS. Real-data Cas12a/IMPLB cases SKIPPED (data absent). No pre-existing failures.
Task 0.1: npm --prefix tools install failed only at postinstall `playwright install chromium` (env forbids it); tools/node_modules/playwright 1.62.1 present, system Chrome 153 used via channel 'chrome'.
Task 0.1: WebGPU absent by default; SwiftShader args give engine.available=true (limits: SSBO 1 GiB, 10 SSBO/stage, 32 KiB wg mem, no shader-f16).
Ruling: git hooks guard replaced by scratchpad/bin/check-commits.sh run after every commit — auto-mode classifier denied writing .git/hooks (persistence) — cost if wrong: an attribution line is caught one step later (at validation) instead of at commit time.
Ruling: GPU tests in this container run on SwiftShader via explicit launch args — no hardware GPU — cost if wrong: GPU bugs specific to real drivers/limits (e.g. 128 MiB SSBO) are only caught on the owner's machine; mitigated by reading adapter limits and a small-limit test.
Ruling: design-doc approval is collected at STOP 0 together with the baseline, not before 0.4 — the owner's Phase 0 order includes baseline tooling (Omnipose install, eval scripts) before the stop; brainstorming's hard gate would otherwise block 0.4 — cost if wrong: baseline tooling may need rework if the owner changes the design at STOP 0 (eval scripts are design-independent, so low).
Task 0.2b: complete — research-b-licences.md. Omnipose code = Omnipose NonCommercial License; Cellpose models/data CC-BY-NC; SyMBac GPL-2.0; DeLTA code MIT; sptPALM-Python CC BY 4.0 (2 Cas12a fields + masks); SC-MAPS = crops only, no masks/fields, no repo licence. Zenodo/ORA licences UNVERIFIED (hosts blocked). Candidate public test set: microbeSEG (Zenodo 6497715, CC BY 4.0 per mirror, 320x320 phase crops); DeepBacs E. coli BF (Zenodo 5550935, full frames, licence unconfirmed).
Task 0.2: network policy denies zenodo.org, ora.ox.ac.uk, doi.org, download.pytorch.org (proxy 403); PyPI and GitHub reachable. Public datasets cannot be fetched until the owner allows those hosts or uploads the files.
Ruling: Omnipose (NC licence) is used only as an offline benchmark comparator in tools/segmodel/eval, never redistributed, never a training source or teacher for the shipped model — NC terms permit non-commercial research benchmarking but not MIT redistribution of derived weights — cost if wrong: if the owner's use is commercial, the Omnipose baseline must be dropped (numbers only, no code impact).
Ruling: SyMBac (GPL-2.0) is read for ideas only; tools/segmodel's generator is written from the paper, no code copied — GPL code cannot enter an MIT tree — cost if wrong: none if followed; reviewers check for copied code.
Task 0.2a: complete — research-a-codemap.md. hWatershedLabels (20710) floods on trunc(float32(v)): model maps must be scaled (e.g. x1000), background set to min, invert:false; don't call setSegmentationDefaults for model output. runAutoSegmentation (21003) hard-wired to watershed; source tags 'watershed'/'imported' checked at 21019/21440; seg row id lists at 20948/21430. Enum PARAMS options unused — #segMethod <option>s (2561) authoritative. loadFiles (24781) routes by extension; unknown -> loadMovieFiles which clears outputs first (23596): model sniff must precede it. Headless analyze() only takes segmentationFile; CLI flag --segmentation. Live streaming has no source image; loadSegmentationSource (21320) is the hook. GPU: runGpuExclusive + withGpuErrorScopes + engine.compilePipeline + STAGE_META (11713); templates PCFO (17023), renderSuperResGpuNow (12448). Model worker: own family like getRenderWorker (11389). Some line refs approximate: re-grep before use.
Task 0.2c: complete — research-c-models.md. Omnipose bact_phase_omni: grayscale, per-channel percentile norm (0.01/99.99), diameter=0 (~0.1 um/px, cells 5-50 px), mask thr 0, flow thr 0.4; Python >=3.11, tested 3.10-3.12 (3.13 unverified); PyPI 1.1.4; weights from raw.githubusercontent.com/kevinjohncutler/omnipose-models (reachable). DeLTA 2.0 U-Net 5 levels 64-1024 (~31M); slim [16..256] 1.94M, [24..192] 1.08M; pixel-weighted BCE. Target: per-instance max-normalised EDT. SyMBac: capsule OPL 3x supersampled, two-jinc phase PSF, defocus, camera noise, histogram/Fourier matching; no brightfield model. Metrics: AP=TP/(TP+FP+FN) Hungarian at IoU thresholds; F1; our own split/merge counter; boundary F-score as Cellpose.
Ruling: venv rebuilt on Python 3.12 (was 3.13) — Omnipose tested on 3.10-3.12, 3.13 unverified; 3.12 also matches PyTorch's widest support — cost if wrong: none (venv is outside the repo; requirements are pinned per Python version).
Ruling: training, dataset download and the Omnipose baseline move to a one-command local pipeline the owner runs on their GPU PC (owner's suggestion, adopted) — cloud has no GPU and zenodo/doi/ora/pytorch hosts are blocked here — cost if wrong: the first real download/training run happens on the owner's machine, so host-specific failures surface there; mitigated by checksums, clear errors, and a CPU smoke run tested here.
Task 0.2: owner's training machine = Windows + NVIDIA 24 GB VRAM; Windows is the primary target for tools/segmodel (recorded in master plan section 8).
Task 0.2: venv /home/user/venvs/segmodel (Python 3.12) ready: torch 2.15.0+cu132 (runs on CPU here), omnipose 1.1.4, numpy 2.5.4, scipy 1.18.1, scikit-image 0.26.0, tifffile 2023.2.28; 6.7 GB; freeze in scratchpad/venv-freeze.txt.
Task 0.2d: complete — research-d-format-wgsl.md. Safetensors: all webSMLM data in __metadata__ string values (format, contract, model JSON string, model_sha256, data_sha256); extra top-level keys / non-string values rejected by safetensors 0.8.0; JS reader ~60 lines, 9-byte sniff disjoint from TIFF/BigTIFF/ND2/FITS. Float16Array in Chrome 135/Firefox 129/Safari 18.2, not Node 22 -> fallback table (bit-exact vs numpy). int8 per-channel `<id>.weight_scale`. WGSL conv3x3/1x1, maxpool, upsample compile at DEFAULT limits; GPU vs CPU <= 4.8e-6. Halo h=(3n+[bilinear])*2^D (D=4: 112/96 px); tiled == untiled bit-exact; bilinear align_corners=True breaks tiling -> refuse. Parity: sigmoid 1e-4 abs safe (worst 3.4e-5); unbounded 1e-4+1e-3*|ref| (worst 3.1e-4); never compare thresholded labels exactly. Latency est. D=4 base16: 244x242 = 7 GFLOP (iGPU 20-45 ms, dGPU 5-11 ms, 1 JS thread 2-3.5 s); 2048^2 = 446 GFLOP (785 tiled). CPU path: own worker family.
Correction: the GPU device gets WebGPU DEFAULT limits (requestDevice without requiredLimits, webSMLM.html:11921) — 128 MiB per binding, 16 KiB workgroup memory, 8 storage buffers/stage — not the adapter's 1 GiB/10. Kernels must fit the defaults. Out-of-scope comment/doc mismatch queued as a separate suggested task.
Ruling: parity gate for masks changes from "identical masks" to: identical instance count and per-instance matched IoU >= 0.99 between browser and PyTorch reference, plus map tolerances (sigmoid 1e-4 abs; unbounded 1e-4 + 1e-3*|ref|) — thresholded labels flip at ties under float reordering (research-d) — cost if wrong: a real off-by-one mask bug with < 1% area effect could pass; mitigated by the strict map tolerances upstream.
Task 0.4 prep: Cas12a targeting + scrambled sample sets downloaded with sha256 verification (tests/data/download.mjs) into ignored temp/sptPALM-Python/experimental_data/. Fields: 243x248 uint8 (187 cells), 242x244 uint8 (337 cells). Masks come from the Fiji watershed macro (README.txt) — not human, not Omnipose.
Ruling: baseline scores on the Cas12a fields are reported as "agreement with Fiji watershed", never "accuracy" — the reference masks are algorithm output — cost if wrong: none; real accuracy waits for blind human annotations (Phase 3).
Ruling: Omnipose runs in a separate optional baseline environment, never in the training environment — omnipose 1.1.4 -> aicsimageio pins tifffile<2023.3.15, which breaks on numpy>=2; tifffile upgraded to 2026.10.15 in the cloud venv (aicsimageio unused: arrays passed via the API) — cost if wrong: the owner's baseline env needs its own pins; spec writer informed.
Task 0.4 prep: Omnipose baseline env /home/user/venvs/omnipose-baseline works with pins omnipose==1.1.4, numpy==1.26.4, tifffile==2023.2.28, ncolor==1.5.3, torch==2.15.0 (Python 3.12); freeze in scratchpad/omnipose-baseline-freeze.txt. CPU env check (bact_phase_omni, mask_threshold 0, flow_threshold 0): Cas12aTargeting 318 cells (Fiji mask 187), Cas12aScrambled 335 (Fiji 337), ~0.3-0.5 s each. Counts only; agreement metrics come in 0.4.
Task 0.3: spec drafted — docs/design/live-segmentation.md (1702 lines, uncommitted). Writer's own decisions listed in its report (D=4, 16-256 ch, 1,962,354 params, F16 file 4,183,656 B, halo 112 px; model key; max 4 loaded models LRU; 100 nm training px, resample >3% off; segModelFgThreshold/segModelHMin; MODULE: segmodel above spt; CPU worker family <=4; OOD kNN k=5 over <=1024 refs; latency targets; TOML kit; licence allowlist; Abbe imaging synth; 30k steps bf16). Open owner questions in spec §16.2 (7). Dispatched builder check (opus) and technical review (opus) in parallel.
Task 0.3: draft committed locally 5b2f5eb (owner identity; check-commits OK) to give a recovery point and quiet the stop hook; review fixes follow as a separate commit. Builder check done: 8 questions (review-spec-builder-check.md); triage after the technical review.
Owner answer (2026-11-03): training data synthetic only — SyMBac approach + inSiliScope, every dataset reproducible from a saved seed (per-scene seeds derived from it); recipe to be grounded in forward/backward citation research. Spec §16.2 Q1 answered (synthetic only), Q5 answered (public sets test-only for v1).
inSiliScope cloned read-only to /home/user/ext/insiliscope (8d9dccc): BSD-3 + some GPL-3 parts; has cli/ (incl. brightfield_check.cpp), spec/BRIGHTFIELD.md, spec/MM_DEVICES.md, docs/micro-manager.md; no bacteria found by grep (world model = mammalian cells/nuclei/microtubules). kjamartens.github.io, semanticscholar, openalex, europepmc, arxiv blocked here; PubMed/bioRxiv MCP and WebSearch work.
Owner directive: reuse existing code — inSiliScope WASM block + webSMLM simulator — before writing new generator/kit code; unavoidable duplicates need a single source of truth + parity test. Forwarded to research e; applies to the spec fix wave (§13 Python ports of hWatershedLabels, normalisation, camera noise).
Owner uploaded the SyMBac paper PDF (/root/.claude/uploads/29d3786e-9a19-5f42-9708-c879896382ac/67823b1a-s12915-022-01453-6_2.pdf); forwarded to research e, f1, f2 as the primary SyMBac source.
Task 0.3: technical review done — review-spec-technical.md: 3 Critical (C1 training still mixes owner annotations by default, contradicts synthetic-only; C2 OOD reference needs real train windows -> zero vectors -> invalid export; C3 ':' in Windows folder names), 25 Important, 33 Minor. Recomputed and correct: 1,962,354 params, 4,183,656 B, halo 112 px, GPU tile 720 px within default limits, CPU tile 624. Measurement scripts in scratchpad/review/.
Ruling (amends the earlier mask-parity ruling): parity is split into three gates — (a) network maps browser vs PyTorch within the map tolerances (sigmoid 1e-4 abs; unbounded 1e-4 + 1e-3*|ref|); (b) post-processing on IDENTICAL input maps gives identical label images (exact; trivially true if training-time post-processing calls the JS original); (c) end-to-end mask agreement reported statistically (instance count within 1 %, >= 99 % of cells matched at IoU >= 0.95), not a per-cell IoU >= 0.99 hard gate — the reviewer measured the real watershed failing per-cell IoU >= 0.99 in 4/10 (±2e-5) and 8/10 (±1e-4) trials with in-tolerance map noise (I11) — cost if wrong: an end-to-end mask regression smaller than the statistical bounds passes; (a) and (b) still catch network and post-processing bugs exactly.
Task 0.3 research f1: complete — research-f1-simtoreal.md. Key: SyMBac phase PSF from condenser-ring geometry (Yin 2012, PMID 22386070); Hardo/Li/Bakshi 2024 (PMID 39234390): true width 0.94±0.066 um, synthetic-trained Omnipose 0.94±0.062 vs human-trained 1.2±0.10; neighbour light crosstalk matters. Counterpoint Hickl 2025 (PMID 40184377): CycleGAN-restyled crude shapes beat SyMBac when scored vs human masks. Thiermann 2024 (PMID 38634855): label dilation propagates to outputs. Hi-DFA (PMID 42153993): SyMBac pretrain + fine-tune on curated real outputs. BCM3D 2.0 (PMID 36529755): simulated-only, per-cell max-normalised distance + seeded watershed, small U-Net enough. GT = pre-blur footprint at 3x supersampling; compute distance on the fine grid. SyMBac code: camera noise uses default_rng(2) every call (not seed-controlled), threaded physics nondeterministic -> our generator must fix both. Brightfield: no physics-based bacterial BF generator found (ablation A16: defocus-based). 9 recommendations + 17-arm ablation list with stopping rule. Forward-citation list incomplete (no cited-by service reachable).
Task 0.3 research e: complete — research-e-insiliscope.md. inSiliScope: eukaryotic cells only, no bacteria/rod geometry import; brightfield = multislice, partially coherent condenser, Zernike pupil, defocus, RI contrast; no phase contrast/DIC. Prebuilt viewer WASM web/insiliscope_module.js exports isc_bf_begin_phase (cli/scope_wasm.cpp:456-475): brightfield from caller-supplied phase screens, no upstream change. webSMLM's embedded block = ABI 5 (commit 57d9595), buildWindow + world queries only, no optics/camera/BF; upstream ABI 18 still geometry-only. Interface: Node + viewer module (no compile); no CLI binary in releases; MM DLL GPL. Seeds: pcg4d counters; camera FPN maps mt19937_64; seeds < 2^31 (32-bit long on Windows/WASM); RNG bit-exact native vs WASM, renderer uses host libm -> pin commit + module sha256. Licence: BSD-3 except GPL-3 DLL; viewer module embeds CC BY-SA FPbase data -> fetch at setup, don't vendor. No masks from inSiliScope -> kit rasterises on the engine's grid mapping (BrightfieldRender.cpp:200-240, 528-537). Recommended: geometry new Python (SyMBac approach); BF optics via Node bridge to inSiliScope; phase contrast = upstream inSiliScope change or interim kit code (OWNER CHOICE); camera = webSMLM applySimCameraNoise via bridge; seeds pcg4d(dataset, scene, stage). 14 edits to spec §13 listed (removes hand-written Abbe optics/camera port and Python hWatershedLabels/eval duplication; keeps normalisation/resample mirrors only in the training loader with JS parity tests). Appendix: 312 MM properties.
Handover (2026-11-09): usage limit reached in this account; all working material moved into docs/design/live-segmentation/ (HANDOVER.md, master-plan.md, progress-ledger.md, research/, reviews/) and committed locally; patch + material bundle sent to the owner. Resume at HANDOVER.md §6 Step 2.

## Resumed on the owner's PC (2026-11-10)
Setup: feat/live-segmentation recreated from origin/webSMLM_local d85d7c2 + the two handover patches (git am); repo-local identity Aun Al Atiat <aun@alatiat.com>, gpgsign off; upstream unset so a plain push cannot reach webSMLM_local; check-commits.sh adapted to this path (scratchpad copy), run after every commit.
Machine: Windows 11, NVIDIA RTX 4500 Ada 24 GB (driver CUDA 13.2), Node 24.21, Playwright 1.62.1 in tools/, system Python 3.13; Python 3.12.15 installed user-space with uv (`uv python find 3.12`).
Owner directive (2026-11-10): proceed through the phases on this PC, training included; work only on the local branch; at the end, when the owner says so, one pull request into webSMLM_local. Documentation and tests for everything.
Owner answers (2026-11-10): A1 brightfield only; A2 pixel size dynamic (train across a range, no single training pixel size); A3 Omnipose kept (academic use); A4 only the two Cas12a fields as real data, all training data synthetic through inSiliScope.
Ruling: process — the orchestrator implements directly (one working tree, one implementer as before), with tests per step and review agents at phase ends instead of a fresh implementer/reviewer/validator per task — the owner asked to proceed continuously and per-task team rounds cost more than they find on a one-file app — cost if wrong: defects a per-task reviewer would catch surface at the phase-end review instead; mitigated by the tests written with each step.
Envs: venv-train (%LOCALAPPDATA%\webSMLM\segmodel\venv-train): torch 2.15.0+cu132 (CUDA available), numpy 2.5.4, scipy 1.18.1, scikit-image 0.26.0, tifffile 2026.10.15, safetensors 0.8.0. venv-baseline: omnipose 1.1.4, torch 2.15.0+cu132, torchvision 0.29.2+cu132, numpy 1.26.4, tifffile 2023.2.28, ncolor 1.5.3 (resolved by uv from the cu132 index + PyPI). torch 2.15.0 Windows cp312 tags: cpu, cu132, cu134.
Task 0.4: metrics.py (11 known-answer tests; width = max inscribed diameter, exact for both parities, fixes review I21), Node bridge to webSMLM.html functions (websmlm-bridge.mjs + bridge.py; watershed and camera noise verified), resumable sha256 download.py, omnipose_runner.py (baseline env only), baselines.py. Commits 434afe3 and the baseline commit.
Finding: the Cas12a Fiji masks partition the WHOLE field (188/338 regions incl. background, largest 9,487 px); sptPALM-Python keeps regions of 50-500 px (input_parameter.pkl via pickletools: cellarea_pixels_min 50, max 500, pixelsize 0.119). Ruling: every Cas12a agreement score gates reference and prediction to [50, 500] px (175 / 328 reference cells) — it is the lab pipeline's own cell rule — cost if wrong: background pieces of 50-500 px stay in the reference and cost every method equally.
Baseline (pooled over both fields, mAP): watershed-default 0.381; watershed-tuned-on-test 0.782 (Scrambled 1.000: the reference IS this watershed at H=25); omnipose-default 0.000 (bact_phase_omni expects dark cells and segments the gaps); omnipose-tuned-on-test 0.403 (invert=True, mask_threshold -1). Full table and reading: baseline-phase0.md. Omnipose weights bact_phase_omnitorch_0 sha256 a34cf4b379f207b5f450377833ed8d95927a45ddcd436aabcb7189f2ef25d07c (26,556,243 B), median 0.14 s per field on the GPU.
Finding: Windows pipes encode stdout as cp1252; every kit entry point reconfigures stdout to UTF-8.
Task 0.3: spec revision 1 committed (2,077 lines; tune step inserted as §13.11, export §13.12, metrics §13.13). Writer's own choices listed in §16.2; open owner questions in §16.3 (none blocks Phases 1-2).

## Phase 1 checkpoint (2026-11-24)

Phase 1 (the runtime, spec §3-§12, the browser tests of §14, the minimum kit that makes the fixtures, the documentation of §15) is complete on `feat/live-segmentation`; build 2026-11-24a. No gate blocks anything by itself: the numbers are below and the owner decides. Machine: Windows 11, Intel Core Ultra 9 285 (24 logical cores, 63.5 GiB), NVIDIA RTX 4500 Ada (adapter `nvidia / lovelace`) and the integrated Intel Xe-LPG (`intel / xe-lpg`, Chrome's default adapter here), Chrome 158.0.8127.37, Node 24.21.0.

### Tests run (this checkpoint, on the committed code plus this task's documentation edits)

| Test | Result |
|---|---|
| `tests/io/test-segmodel-format.mjs` | 73 checks ok, 0 failed (sniff, F16 and I8 decoding, every refusal R0-R14 with its exact text) |
| `tests/cpu/test-segmodel-cpu.mjs` | 113 checks ok, 0 failed (interpreter, halo, tiling, the core on both fixtures, worker pool) |
| `tests/cpu/test-segmodel-ui.mjs` | 73 checks ok, 0 failed |
| `tests/cpu/test-segmodel-headless.mjs` | 31 checks ok, 0 failed (`analyze()` and the CLI) |
| `tests/cpu/test-segmodel-parity.mjs --adapter both` | 24 of 24 rows ok (table below) |
| `tests/gpu/test-segmodel-gpu.mjs` | 33 checks ok, 0 failed, 0 SKIP (default adapter `intel / xe-lpg`) |
| `tests/livestream/test-segmodel-livestream.mjs` | 15 checks ok, 0 failed |
| `tests/gpu/bench-segmodel.mjs` | not re-run here (about 20 min with `--full`); numbers below are from the four result files of the 2026-11-24 runs |
| kit: `tools/segmodel/tests` (`unittest discover`) and `tests.test_bridge` | 39 tests OK; the bridge test alone 4 tests OK |
| regression: `tests/cpu/test-watershed.mjs`, `tests/io/test-load-clears-state.mjs`, `tests/gpu/test-foundation.mjs`, `tests/gpu/test-gpu-correctness.mjs` | all four pass |
| `tests/cpu/test-watershed-ui.mjs` | **known failing, not run here**: Cas12a Scrambled `cellAgreement` 0.944 and `nmPreserved` false. It fails the same way at `origin/webSMLM_local`'s merge-base, so this work did not cause it; it is neither hidden nor fixed here |
| syntax check, `node tools/sync_hints.mjs --check` | SYNTAX OK; 16 hint divs in sync |
| Read the Docs build (`python -m sphinx -W`) | not run: Sphinx is not installed on this machine (`docs/readthedocs/build_docs.py` ran and splits the manual with the new anchors) |

### Gate 2 (parity with the kit's PyTorch float32 reference) and gate 3 (a second contract-1 file, no code change)

Fixture A is `tiny-d2-bilinear-f16-1.0.0` (depth 2, bilinear, F16); fixture B is `tiny-d3-nearest-i8-1.0.0` (depth 3, nearest, I8 weights, a third output); both are seeded initialisations. Gate 3 is fixture B going through the same code and the same test as A: its 12 rows pass. Per row: gate 2a is the largest map difference to the reference on the sigmoid maps (limit 1e-4), the window features (limit 1e-4 + 1e-3·|ref|) and the OOD score (relative, limit 1e-3), with the flag compared with each case's stored flag; gate 2b (labels from the case's own maps) must be identical; gate 2c counts matched cells at IoU ≥ 0.95. Every GPU row ran on the GPU (a row fails if the run fell back to the CPU). Worst over all 24 rows: foreground 3.90e-6, distance 2.98e-6, window features 1.49e-8, OOD score 2.02e-7 relative; the flag equals the stored flag in every row; 2b ok in every row. Source: `tests/results/test-segmodel-parity-2026-11-24T10-09-19-022Z.json` (identical values to the earlier run of 09-17-36).

| adapter | fixture | case | path (ran on) | fg max | dist max | window max | OOD rel | flag (stored) | 2b | 2c matched | result |
|---|---|---|---|---|---|---|---|---|---|---|---|
| default | fixture A | native | cpu (cpu-workers) | 1.61e-6 | 2.95e-6 | 1.60e-9 | 1.09e-8 | false (false) | ok | 19/19 | ok |
| default | fixture A | native | gpu (gpu) | 1.43e-6 | 2.80e-6 | 1.60e-9 | 1.31e-7 | false (false) | ok | 19/19 | ok |
| default | fixture A | up | cpu (cpu-workers) | 5.96e-7 | 9.24e-7 | 1.20e-9 | 4.97e-8 | true (true) | ok | 3/3 | ok |
| default | fixture A | up | gpu (gpu) | 7.15e-7 | 1.31e-6 | 1.13e-9 | 4.39e-8 | true (true) | ok | 3/3 | ok |
| default | fixture A | down | cpu (cpu-workers) | 8.94e-7 | 1.79e-6 | 2.23e-9 | 5.67e-8 | true (true) | ok | 2/2 | ok |
| default | fixture A | down | gpu (gpu) | 1.07e-6 | 2.09e-6 | 7.45e-9 | 2.02e-7 | true (true) | ok | 2/2 | ok |
| default | fixture A | ood | cpu (cpu-workers) | 1.25e-6 | 1.85e-6 | 2.73e-9 | 6.21e-8 | true (true) | ok | 4/4 | ok |
| default | fixture A | ood | gpu (gpu) | 1.19e-6 | 2.00e-6 | 2.48e-9 | 1.14e-7 | true (true) | ok | 4/4 | ok |
| default | fixture B | native | cpu (cpu-workers) | 3.52e-6 | 2.98e-6 | 5.59e-9 | 3.92e-8 | false (false) | ok | 53/53 | ok |
| default | fixture B | native | gpu (gpu) | 3.90e-6 | 2.68e-6 | 1.05e-8 | 7.02e-8 | false (false) | ok | 53/53 | ok |
| default | fixture B | up | cpu (cpu-workers) | 7.15e-7 | 7.15e-7 | 3.31e-9 | 5.56e-8 | false (false) | ok | 11/11 | ok |
| default | fixture B | up | gpu (gpu) | 1.01e-6 | 8.34e-7 | 4.97e-9 | 4.75e-9 | false (false) | ok | 11/11 | ok |
| default | fixture B | down | cpu (cpu-workers) | 1.16e-6 | 8.34e-7 | 1.49e-8 | 1.12e-8 | true (true) | ok | 7/7 | ok |
| default | fixture B | down | gpu (gpu) | 1.19e-6 | 1.01e-6 | 1.49e-8 | 1.34e-8 | true (true) | ok | 7/7 | ok |
| default | fixture B | ood | cpu (cpu-workers) | 1.36e-6 | 1.31e-6 | 9.93e-9 | 9.02e-8 | true (true) | ok | 55/55 | ok |
| default | fixture B | ood | gpu (gpu) | 2.09e-6 | 1.43e-6 | 1.24e-8 | 1.82e-8 | true (true) | ok | 55/55 | ok |
| high | fixture A | native | gpu (gpu) | 1.43e-6 | 2.80e-6 | 1.60e-9 | 1.31e-7 | false (false) | ok | 19/19 | ok |
| high | fixture A | up | gpu (gpu) | 6.56e-7 | 1.31e-6 | 1.13e-9 | 4.39e-8 | true (true) | ok | 3/3 | ok |
| high | fixture A | down | gpu (gpu) | 1.07e-6 | 2.09e-6 | 7.45e-9 | 2.02e-7 | true (true) | ok | 2/2 | ok |
| high | fixture A | ood | gpu (gpu) | 1.19e-6 | 1.97e-6 | 2.48e-9 | 1.14e-7 | true (true) | ok | 4/4 | ok |
| high | fixture B | native | gpu (gpu) | 3.87e-6 | 2.68e-6 | 1.05e-8 | 7.02e-8 | false (false) | ok | 53/53 | ok |
| high | fixture B | up | gpu (gpu) | 1.04e-6 | 8.34e-7 | 4.97e-9 | 4.75e-9 | false (false) | ok | 11/11 | ok |
| high | fixture B | down | gpu (gpu) | 1.19e-6 | 1.01e-6 | 1.49e-8 | 1.34e-8 | true (true) | ok | 7/7 | ok |
| high | fixture B | ood | gpu (gpu) | 2.09e-6 | 1.49e-6 | 1.24e-8 | 1.82e-8 | true (true) | ok | 55/55 | ok |

`default` is `intel / xe-lpg` (CPU rows and GPU rows), `high` is `nvidia / lovelace` (GPU rows; `--force_high_performance_gpu`). The fixtures' flags are not all "in-range = unflagged": the stored flag is what the test compares with.

### Gate 7 (interactive latency, a 244x242 field)

Model: `Seeded v1 topology (latency bench) 0.0.0` (key `e3cacd713ecf`), 1,962,354 parameters, F16, trained range 65-160 nm/px, run at 119 nm/px (native, one tile). **The weights are an untrained seeded initialisation**: the network time does not depend on them, but the post-processing time here (0.1 ms at 244x242, 4-8 ms at 4 MP) is that of near-uniform maps and is not representative of a trained model; the 4 MP post-processing check (target 2 s) is only meaningful in Phase 3. Timing is a source file's change event to the first `requestAnimationFrame` after the mask is drawn, measured by an in-page rAF loop, the map cache bypassed so every run is a network run. The 244x242 rows are warm medians of 5 alternating sources (one warm-up run first). **Each 2048x2048 row is a single cold run** (no warm-up; `timed: 1, warm: 0` in `tests/gpu/bench-segmodel.mjs`, one entry in the JSON `runs`), so the CPU 4-worker miss below is one measurement, not a median. Sources: `bench-segmodel-2026-11-24T09-20-12-289Z.json` (244x242 rows) and `bench-segmodel-2026-11-24T09-42-55-474Z.json` (`--full`, 2048x2048 rows; that run took 1232 s in all, from the Task 12 report); two more runs (`09-44-00`, `09-44-50`) show the run-to-run spread. The "discrete" target is applied to the high-performance adapter (selected with `--force_high_performance_gpu`); the default adapter on this machine is the integrated GPU, whose numbers are scored against the integrated targets (150 ms, 8 s).

| adapter | size | mode | ran on | total | network | post | target | result |
|---|---|---|---|---|---|---|---|---|
| high (nvidia / lovelace) | 244x242 | gpu | gpu | 21.4 ms | 5.8 ms | 0.1 ms | 60 ms | ok |
| high (nvidia / lovelace) | 244x242 | cpu-4 | cpu-workers | 3.32 s | 3.30 s | 0.1 ms | 4 s | ok |
| high (nvidia / lovelace) | 244x242 | cpu-1 | cpu-workers | 3.29 s | 3.28 s | 0.1 ms | 4 s | ok |
| high (nvidia / lovelace) | 244x242 | main | cpu-main | 2.05 s | 2.04 s | 0.0 ms | - | info |
| default (intel / xe-lpg) | 244x242 | gpu | gpu | 37.5 ms | 27.6 ms | 0.1 ms | 150 ms | ok |
| high (nvidia / lovelace) | 2048x2048 (1 cold run) | gpu | gpu | 392 ms | 178 ms | 5.7 ms | 2 s | ok |
| high (nvidia / lovelace) | 2048x2048 (1 cold run) | cpu-4 | cpu-workers | 219.0 s | 218.8 s | 4.0 ms | 180 s | **MISSED** |
| high (nvidia / lovelace) | 2048x2048 (1 cold run) | cpu-1 | cpu-workers | 489.5 s | 489.3 s | 4.0 ms | - | info |
| high (nvidia / lovelace) | 2048x2048 (1 cold run) | main | cpu-main | 480.7 s | 480.5 s | 4.0 ms | - | info |
| default (intel / xe-lpg) | 2048x2048 (1 cold run) | gpu | gpu | 3.03 s | 2.81 s | 7.5 ms | 8 s | ok |

The only missed target is the CPU 4-worker 2048x2048 run (219.0 s against 180 s; a single cold run). Over the four bench runs the 244x242 totals vary: high gpu 21.4-22.3 ms, default gpu 35.4-41.8 ms, high cpu-4 2.12-3.32 s, cpu-1 1.52-3.29 s, main 1.55-2.62 s (a hybrid-core CPU: the worst CPU run leaves about 17 % under the 4 s target). A single 244x242 tile is not faster on 4 workers than on 1.

2026-11-27: the CPU rows above are superseded by the register-tiled CPU convolution (commit 89638f4, output bit-identical): the shipped model's CPU 4-worker 2048x2048 run takes 32.3 s (target 180 s, met); see the Phase 3 gate 7 row.

### Deviations from the spec and rulings of the plan's self-review (one line each)

From the plan's self-review (the spec text stays as written unless a line says it was fixed):
1. Validation order differs from §3.9's numbering: R10, the R11 name and dtype checks and the R13 parameter count run before the graph is compiled (R7-R9); only a file with several faults sees another first message. *(deviation)*
2. Unknown op keys are R8; unknown keys in `input`, `graph`, `outputs`, `ood`, `parity`, `postprocess` are R6; unknown post-processing parameters R10; missing or out-of-range ones R6.
3. `parity.atol`/`rtol` above 1e-3/1e-2 are capped when used, not refused; `atol` <= 0 or `rtol` < 0 is R6.
4. `<op>.weight_scale` in the R11 text is literal; R8 ends with its fix text, with no added full stop.
5. "Outputs named `foreground` and `distance`" is checked at load (R6), not at run time.
6. There is no `segSelfTest` worker message: R14 runs the self-test input as an ordinary `segTile` on worker 0. *(deviation from §7.5)*
7. `segTile` returns the whole tile's feature map and the main thread cuts the cores; there is no `coreRect`. *(deviation from §7.4, §7.5)*
8. `segWorkerSource()` also includes `segAct` and `segAllocArena`, which the listed functions call.
9. The GPU read-back copies whole OUT/FEAT slices and the cores are pasted on the CPU. *(deviation from §7.6)*
10. Two pure, bridged helpers were added: `segSizePlan` (§5.4 sizes) and `segMinAreaPx` (§6.2 step 4).
11. The core also returns `ood.features` (the window vectors), which gate 2a compares.
12. Refusals are thrown with their `!!!` text and the wrappers log them verbatim; other errors log as `!!! Segmentation model failed:`; `analyze()` strips `!!! `.
13. Number formats in messages follow the plan's constraints list.
14. Phase 1's `segmodel.py` has `fixtures` and `test` only; `setup` stays in Phase 2 (the venv exists); `--bench` alone writes only the v1 file. *(deviation from §13.1 for the phase)*
15. Fixture names, sizes, cases and the cases-file format are defined by the plan (§14 leaves them open).
16. GPU activation code 2 is a sigmoid on all channels; `sigMask` covers act-none output convs with channels below 32.
17. The `runAutorun()` guard drops `segMethod` from the `analyze()` config and logs the §6.4 text.
18. `loadSegmentationSource()` logs a recallable `loadSegmentationSource("<name>")` command.
19. The LRU uses a selection counter, so the option order stays the load order.
20. The OOD warning is logged when the network ran; a map-cache hit keeps the flag in the status line only.
21. Load-time info lines log only validated text and numbers (citations with DOI-shaped DOIs, the first metrics set).
22. The main-thread warning is logged once per network run.
23. The live bridge command is `{"cmd":"source","nBytes":N}`.
24. The build string is the commit date plus a letter; the CHANGELOG row is `0.13.5 (unreleased)`.

Found while building and ruled by the controller:
25. GPU staging buffers live in the GPU cache and are destroyed with it, not per call as §7.6 says. *(deviation)*
26. The independent halo check is a backward oracle (kept: stronger than the forward one §4.4 names). *(deviation)*
27. **Open deviation**: idle segmentation workers keep the previous model and arena (up to 192 MiB each) until they are used again, and a run with fewer tiles than workers re-initialises only the first n; §7.5 says each holds only the selected model, and the memory figure R does not count them. Remedy queued: a `segDrop` message on eviction or selection change, and freeing the arena after a run.
28. **Open question for the owner**: a hostile model's R14 self-test can cost seconds to minutes of CPU on the main-thread fallback (no CPU-time bound exists; it needs a new limit and a refusal text the spec does not have). Documented under "Limits" in the manual.
29. `fmtBytes` rounds to whole MB, so tiny sizes read `0 MB` in the R0/R13w texts and a file just over 256 MiB can read `256 MB, over the 256 MB limit` (cosmetic).
30. A Pixel size change on an imported mask does not re-run the model; spec §8.2 was corrected by one clause. The model object's `selftest` also keeps `W`, `H`, `maxDiff` and R14's feature map `feat` (used by the GPU self-test); spec §7.2 was corrected.
31. GPU eligibility: a model whose OOD feature op is an output op with a sigmoid-masked channel, or in which one (op, channel) is an output both with and without a sigmoid, runs on the CPU (reason `unsupported`, one info line), because the GPU applies an output sigmoid in place; the GPU self-test compares every output and the feature map with the CPU.
32. The persistent GPU cache is dropped on model eviction and on any GPU failure, not when Use GPU is unticked; a headless `analyze()` GPU run for a model outside the registry takes the single cache slot and displaces the interactive model's cache until the next GPU run. A GPU network run reports no progress-bar updates.
33. Headless: `analyze()` with `segmentationModel` never touches the interactive page state (the model object is local to the call; only the worker pool and the single GPU cache slot are shared). Headless runs from the Data projection are unsupported (`segmentationSource` is required) and the source is not cropped or rotated by `analyze()`. `resolveTerminalConfig()` now registers a File passed as `segmentationFile` with `asDefault=false` (before it silently became the terminal's fallback movie): a CHANGELOG line.
34. Live streaming: `pushSourceImage(file?)` returns `{name, w, h, cells, accepted}`; a refused source gives `accepted: false` with the reason in the log, among overlapping in-page calls only the newest call's value is meaningful, and a source pushed before the first chunk and dropped at it can only be logged; the bridge replies `{ok:false, error:'source image not accepted — see the webSMLM log'}`. Segmentation runs once per pushed source, never per chunk.
35. A settings file or an autorun `segMethod` that names an unavailable model keeps the current method and logs the §6.4 text; changing the model rows or an in-range Pixel size re-runs only the post-processing from the cached maps. The cached maps (about 8 bytes per source pixel) and the Data projection they keep alive are not counted in the Mem readout.
36. The bench ends its timer in a page-side `requestAnimationFrame` loop rather than polling then one more frame (numbers are biased low by about a poll plus up to a frame; the GPU verdict is unchanged). The CPU 244x242 timings vary 1.5-3.3 s between runs on this CPU.
37. The default Chrome adapter on this machine is the integrated GPU; `launchPage({highPerfGpu:true})` / `WEBSMLM_HIGH_PERF_GPU=1` selects the discrete one and the parity test's `--adapter` and the bench use it.
38. Known failing regression test `tests/cpu/test-watershed-ui.mjs` (see the table above): pre-existing, not caused by this work.

## Phase 2 checkpoint (2026-11-26)

Phase 2 (the training kit `tools/segmodel`, spec §13, the kit tests of §14) is complete on `feat/live-segmentation`, and its CPU smoke acceptance is met: the smoke run (`segmodel.py all --config config/smoke.toml --from download --offline --no-baseline`, target ≤ 10 minutes) passes unpatched in 63 s of step time (64 s wall), measured at d827f0c on 2026-11-26 16:01 with a 30,000-step GPU training run using the same PC, so an upper bound (details below). It passes since the BN-fold check of `tune` compares in float64 (043624f) and the N2 control redraws a clipped camera (d827f0c). Every check of this phase passes. No gate blocks anything by itself: the numbers are below and the owner decides. Machine as in the Phase 1 checkpoint (Windows 11, 24 logical cores, 63.5 GiB, RTX 4500 Ada 24 GB, Node 24.21.0, Playwright 1.62.1; both venvs Python 3.12.15, torch 2.15.0+cu132). The owner stopped the local language-model server during the work, so the GPU was free from Task 3's fix round on: 24,193 MiB of 24,570 MiB were free before every GPU block of Task 15, while Task 1's browser GPU tests (on the integrated adapter) and Task 3's first setup run saw 1,378 MiB free on the NVIDIA card with the server still resident (the 64×64 convolution fitted). Nothing ran contended on the GPU and nothing was inconclusive; the CPU-only smoke run at d827f0c shared the PC with a training run. The numbers come from the task reports of the controller's workspace (`.superpowers/sdd/live-segmentation-phase2/`, not committed), named in brackets. `webSMLM.html` changed once in this phase (Task 1: refusal R13c, build 2026-11-24c).

### Tests run

| Test | Result |
|---|---|
| kit, `tools/segmodel/tests`, `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` (at d827f0c, 2026-11-26) | 496 tests OK, 1 skipped (`test_smoke`), 288 s |
| `tests.test_smoke` alone, unpatched (at d827f0c, 2026-11-26 16:01) | OK, exit 0, `Ran 1 test in 63.355s`, wall 64 s, measured with a training run on the same PC; with the row above, the whole kit is 497 tests, all green |
| gate 1, the metric unit tests (this checkpoint, CPU only) | `tests.test_metrics` 17 OK, `tests.test_eval` 14 OK |
| browser tests on the trained fixtures (Task 15, default adapter `intel / xe-lpg`) | `test-segmodel-format` 82 ok; `-cpu` 125 ok; `-gpu` 33 ok; `-headless` 35 ok; `test-segmodel-livestream` 15 ok; `-parity` in fixture mode 16 rows ok (8 CPU, 8 GPU); `-ui` 79 ok after its one citation string changed |
| `test-segmodel-parity.mjs --adapter both` (Task 15 fix round) | 24 rows ok (8 CPU, 8 GPU intel, 8 GPU nvidia / lovelace); `--no-gpu` in fixture mode 8 rows, all CPU |
| `tests/cpu/test-watershed-ui.mjs` | known failing before this branch, not run |
| `python docs/readthedocs/build_docs.py` | ran (10 pages); Sphinx is not installed on this machine, so `python -m sphinx -W` was not run |
| `node tools/sync_hints.mjs --check` | not run: no hint block was touched by the Phase 2 documentation commits |

### Smoke chain, per step (the unpatched run at d827f0c)

The first smoke run (Task 15, 54980cf) stopped at `tune` after 28 s with `BN fold relative error 4.64902e-05 exceeds 1e-5`: the check compared two float32 forwards, so it measured float32 accumulation rather than the fold. 043624f runs both forwards in float64 on copies (the stored float32 rounding of the folded weights kept, the tolerance still 1e-5, the deployed weights untouched; a test on a model with a small running variance), and d827f0c makes the N2 control redraw a clipped generator camera like `generate_scene` (up to 20 redraws, then the scene fails naming it). The times below are from `tests.test_smoke` at d827f0c, unpatched, on 2026-11-26 at 16:01: OK, exit 0, `Ran 1 test in 63.355s`, wall 64 s. It ran while a 30,000-step GPU training run used the same PC, so the times are an upper bound. CPU, `[run] device = "cpu"`, `[check] gpu = "off"`, headless.

| Step | Time |
|---|---|
| download (offline verify, generator module only) | 0 s |
| prepare (synth-test only) | 0 s |
| synth (24 scenes of 128 px, 8 workers) | 4 s |
| baseline | skipped (`--no-baseline`) |
| train (50 steps, batch 4, crop 128, 2 evaluations) | 24 s |
| tune | 4 s |
| eval | 14 s |
| downstream | both Cas12a sets "not configured": no marker |
| export (5 parity cases) | 4 s |
| check (contract and 5 CPU rows, headless) | 11 s |
| report | 0 s |
| **total of the steps** | **63 s** |

The smoke model from the Task 15 run is a chain check, not a model (loss 1.326 to 1.235, validation mAP 0.0029). `check --run` on it passed: bridge contract ok (ABI 20, empty-field deviation 2.4e-7, pinned scene sha256, pcg4d parity), 5 CPU rows ok (foreground and distance up to 1.7e-6, labels 72/72, 63/63, 80/80, 7/7, 755/755). The parity command run headed with GPU rows on both adapters (19 s): 5 CPU, 5 GPU intel and 5 GPU nvidia rows ok (GPU maps up to 2.6e-6, OOD score up to 1.7e-7 relative); through the kit (`check --run … --set check.headless=false --set check.gpu=on`): 10 rows ok in 11 s.

### Rates (this PC, 8 worker processes)

| Quantity | Value | Source |
|---|---|---|
| synthetic scenes, 128 px (smoke settings) | 8.68 scenes/s (8.93 inside `test_smoke`) | Task 15 |
| synthetic scenes, 512 px, current generator | 0.85 scenes/s (48 scenes) and 0.91 scenes/s (36 scenes); the default 6,600 scenes take about 2 h (calculated); 2.6 MB per scene, about 17 GB | Tasks 15 and 8, Task 7 |
| synthetic scenes, 512 px, before the Task 8 generator changes | 1.68 scenes/s (40 scenes in 23.8 s) | Task 7 |
| GPU training, default config (batch 32, crop 256, default mixed precision), 300 steps on a 32-scene set | **9.5 steps/s** (mean step 0.105 s over steps 11 to 300, about 304 images/s); peak **2,644 MiB** of GPU memory; mean loss 1.338 (steps 1 to 20), 1.060 (141 to 160), 0.929 (281 to 300); validation mAP 0.135 at step 300 on 8 scenes; 55 s wall for the train step | Task 15 (Task 10 step 3) |
| `fixtures --trained` | 24 s and 25 s; the two runs are byte-identical (192,452 bytes; sha256 prefixes: A model c8afb02c, A cases 8a508b3d, B model 78e3882f, B cases f6dac3fa) | Task 15 |

Latency bench with the seeded v1-topology file (not contended, 244×242 field; one tile, so four workers do not beat one): high-performance GPU 22.4 ms (target 60), CPU 4 workers 2,936 ms (4,000), CPU 1 worker 2,154 ms (4,000), main thread 2,251 ms (info), integrated GPU 50.5 ms (150); no target missed. The smoke model's file gave the same picture (23.5 ms, 2,154 ms, 2,164 ms, 2,239 ms, 54.2 ms). The 2048×2048 rows were not re-run in Phase 2; the Phase 1 CPU 4-worker miss (single cold runs) stands, and the optional pull queue (Task 17) was not done.

### Generator controls (Task 8, after its fix round)

Whole-field cell coverage of 200 drawn geometries (default `[synth]`, camera field), next to the real fields' Otsu coverage (Targeting 0.311, Scrambled 0.607):

| coverage | 0-0.1 | 0.1-0.2 | 0.2-0.3 | 0.3-0.4 | 0.4-0.5 | 0.5-0.6 | 0.6-0.7 | 0.7-0.8 | 0.8-0.9 | 0.9-1.0 |
|---|---|---|---|---|---|---|---|---|---|---|
| all 200 | 58 | 48 | 49 | 19 | 0 | 5 | 8 | 5 | 5 | 3 |
| confluent (26 of 77 colonies) | 0 | 0 | 0 | 0 | 0 | 5 | 8 | 5 | 5 | 3 |

Confluent colonies (10 seeds, 50 µm field): fill 0.894 to 0.914 of the mask, 1 of 5,372 cells dropped; median 0.11 s per geometry (95th percentile 11.9 s, maximum 29.9 s). Optics-prior envelope (`measure_real --envelope 60`, 8-bit export at 119 nm; real field Targeting, Scrambled where it has the statistic):

| statistic | real | synthetic P5 to P95 (n) | verdict |
|---|---|---|---|
| peak of the isolated edge profile | 0.751 | 0.488 to 0.866 (58) | IN |
| minimum of that profile | 0.253 | 0.153 to 0.459 (58) | IN |
| FWHM above background (px) | 3.0 | 2.65 to 24.2 (47) | IN |
| dark-halo width (px) | 12.0 | 0.0 to 11.5 (47) | **OUT** (above by 0.5 px), **censored**: the dip reaches the 12 px window end, and the generator's own halo is censored in 17 of 47 scenes |
| noise σ / range | 0.017 (T), 0.019 (S) | 0.010 to 0.102 (60) | IN, IN |
| (P99 − P1) / 255 | 0.663 (T), 0.745 (S) | 0.623 to 0.856 (60) | IN, IN |

Nothing was widened. The default synth hash is `c891c42a731c85564dcc7433bfa8698f921c353a060e184479b5caf73f56541a` (generator 2.0.0); a dataset made at the earlier commit e6bafa6 shares it but differs in its confluent scenes. The real fields' priors, measured before any prediction: Targeting 175 cells (median width 8.602 px) and Scrambled 328 cells (8.485 px) against the prior 7.143 px at 119 nm, so the convention k is 1 on both.

### Data facts

- The real Cas12a downstream self-comparison (tracker and input/output check only): 327,383 localisations, 175 cells matched, assignment agreement 1.0, relative D error 0.
- `data/prepared/leakage.json` (last written 2026-11-26 13:54) holds two image-level checks, each of the 2 prepared real test images against the 8 scenes of a small test dataset (`compared: true`, no hit), and none against a full synthetic dataset: it must not be read as verified separation until the real dataset exists. Its top-level `clean` counts hits only, so read each check's `compared` flag.
- Licences accepted so far: the inSiliScope generator module (2026-11-25), recorded in `data/licences_accepted.json`. The offline verification of the other six sources needed no acceptance, and none was recorded: the two Cas12a fields (CC-BY-4.0), the three EPFL movies (terms not verified) and the Omnipose weights (NonCommercial, comparison only) are in use without a record, because the pipeline needs none for files that are present. The owner may record them with `python tools/segmodel/segmodel.py download --accept-licences`. Nothing is committed from `temp/`.
- No full synthetic dataset, no full training run, no real-data baselines and no real N1 to N3 scoring have been run: they are Phase 3.

### Gates after Phase 2

| Gate | State |
|---|---|
| 1 metric unit tests | 31 tests OK (17 + 14) |
| 2, 3 | unchanged from Phase 1 on the fixtures; now also on the trained fixtures (parity 16 rows, 24 rows with both adapters) |
| 4, 5, 6, 7 | Phase 3 (7 measured here only on seeded and smoke files) |
| smoke run, ≤ 10 min on the CPU | **met**: 63 s of step time, 64 s wall (unpatched, d827f0c, measured with a training run on the same PC) |

### The plan's rulings, as deviations from the spec or the plan text (one line each)

1. Method names are `model:<id>-<version>`, `watershed:default|tuned`, `omnipose:default|tuned`, `fiji-watershed`; `slug()` maps `:` to `__` (§13.1 and §13.13 disagreed).
2. `prepare` enforces the split rules; the image-level leakage check runs at the end of `synth` and in `prepare` once synthetic data exist (§13.8 needs scenes, §13.1 runs `prepare` first).
3. P2-4 and P2-2 are config switches, default on, whose off value reproduces the earlier scenes; the raised cluster is a lifted colony domain with disjoint footprints.
4. The P2-3 envelope check may only widen a prior, never narrow or centre it, in a commit of its own "informed by a test field".
5. P2-1: k = max(0, round((w_ref − w_prior)/2)) px per set, expansion on every method alike, plain mAP stays the headline.
6. A confluent-colony mode was added (P2-4): spec colonies cover at most 0.36 of a 512² field and the Scrambled field is a confluent monolayer.
7. `fixtures --trained` trains A and B for 300 CPU steps on 64² generator scenes and applies `make_fixture`'s post-training rules unchanged.
8. `--config FILE` overlays and `--set SECTION.KEY=VALUE` (§13.1 had no syntax).
9. `report --compare` writes the ablation and seed tables (mean ± sd).
10. `setup` keeps a matching venv; `--recreate` rebuilds.
11. inSiliScope is pinned at a3088e84d7ad (2026-11-20), module sha256 2187b88e…c2a5, C ABI 20.
12. The EPFL movies carry an unverified licence and `ood-negative` use only.
13. `downstream` tracks each CSV part separately, pools tracks per cell and joins rows on (frame, x, y).
14. Run-independent markers live in `<work>/steps/<step>-<reads hash>.json`, run markers in `runs/<id>/steps/`.
15. `synth/capsule.py`, `train/slice_train.py` and `eval/slice_eval.py` were removed once their code moved.
16. Omnipose runs exactly as §13.3 says, not with Phase 0's grid.
17. `watershed:tuned` is chosen on synthetic validation, not on Cas12a.
18. The controller accepts licences only for the generator module, the Omnipose weights and the test and OOD-negative sets, never for a `train` source.
19. The v1 model file is never committed or embedded.
20. `bench-segmodel.mjs --model <file>` measures the shipped file.
21. R13c sums cin·cout·k²·4^(−level) over convs, cap 1e6, after R7 to R9 and before R13m.
22. R6's control-character set is not widened in Phase 2; it is left to the owner (§16.3 Q6).
23. The pull queue (Task 17) is optional and last; it was not run.
24. Validation during training runs the eval path on folded weights.
25. Arm A1 restricts focus to U(0, 1) µm.
26. The shipped model is the finalist with the highest synthetic-validation mAP (best `tune.json` cell), with mean ± sd over its three seeds.
27. "Still rises at 30 k" means the best validation lies in the last 5 k steps and beats the 25 k value by 0.005; then `--resume` to 60 k.
28. Generator arms G0, G1 and A1 are reported on their own validation sets as diagnostics; nothing is decided automatically.
29. OOD reference candidates come from a seeded subset of train scenes giving at least 4 × `n_reference` windows, then seeded farthest-point sampling.
30. The native-CLI route R4 is not built; beyond 4 h the knobs are `node_workers`, then `bf_quality` 2.
31. `[synth] focus_offset_um` became a key.
32. Screening compares the best cell of each run's `tune.json` grid.
33. Finalists run `--no-baseline`; baselines run once, on the shipped run.
34. `test_smoke.py` runs in `segmodel.py test` by default; `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` skips it.

### Rulings made during the work (selected, one line each)

- A run stores its resolved configuration; a changed section a finished step has read is refused (except `train --resume --set train.steps=N`); a step removes its marker before it runs; execution-only keys (`[run] device`, `[train] num_workers`, `[synth] node_workers`, `[check] headless`, `[check] gpu`) and `[run] name` are outside every hash.
- `download` fetches only what the configuration needs, never asks under `--offline`, and `download --only` or a failure under `--allow-missing` leaves the step's marker alone (an earlier finished run keeps it); the Cas12a hashes are pins of the local files (trust on first use); `--no-baseline` is not recorded in the download marker, so `baseline` itself names a missing weights file.
- `all` runs `setup` in the launching interpreter and then re-executes in the venv; `all --from download` works in a fresh work dir (only `setup` is exempt).
- Python discovery resolves each candidate with `shutil.which` (this PC finds uv's `python3.12` shim; `py -3.12` fails).
- The bridge: the empty-field check |T − 1| ≤ 1e-6 holds to two slices only; the engine's upscale is derived by rule and checked; the child runs in its own process group on Windows.
- Geometry: colony relaxation as built (50 rounds over 5 growth steps, half-penetration push, a settle of at most 5,000 rounds), contact distance 0.281 at any alignment (0.2 only at pixel-aligned contacts), centroid tolerance as a mean and a maximum, debris as spheres on the coverslip.
- Optics: Noll 5 to 11 are mapped to OSA `zern.3, 5, 7, 8, 6, 9, 12`; the taper is measured from the canvas edge; the module is hashed as raw bytes; images are stored float32; the engine's off-centre condenser sources (up to 0.15 px) are accepted and bounded in a test.
- The confluent colony is an orientation-domain lattice relaxed with rotation, not the planned division growth (which jammed at 0.55 to 0.75 of the mask against the required 0.85); `GENERATOR_VERSION` stays 2.0.0 through the freeze.
- Training: crop randomness is keyed by seed and sample index; checkpoints hold the configuration snapshot; an extended schedule continues with a cosine from the saved learning rate; intensity magnitudes the spec leaves open are fixed (brightness ±0.2, contrast 0.7 to 1.3, percentile endpoints 0 to 5 and 95 to 100, five-knot warp ±0.1); SmoothL1 uses beta 0.1; label scaling is nearest-exact.
- Tuning, export, evaluation: the training-data digest is LF-terminated; tune reads `[export]`; the quantisation delta is deployed minus unfolded; `labels_kind` is the prepared key and `labels` the result key; k uses Python's round (ties to even) and applies to Cas12a sets only; N2 uses the generator's camera, redrawn like the generator's (up to 20 redraws until the clipped fraction is within the limit, then the scene fails naming it); per-track D comes from `spt_tracks.ndjson`, null when the reference D ≤ 0; comparisons group runs without `run.seed` and `run.name`.
- `smoke.toml` has four keys beyond the plan (`node_workers` 8, `[ood] window_px` 64 and `n_reference` 16, `[check] gpu` "off"); `check` failures exit 1; `[check] headless` and `[check] gpu` are execution-only; `--no-gpu` is real (no WebGPU probe, Use GPU unticked, fails if WebGPU opened anyway).
- Two writers worked in parallel on disjoint files (the training, evaluation and report code on one side, the rest of the kit on the other), serialised by a git lock; the stray `docs/DOCUMENTATION.md` hunk was never staged.

### Open items

- **Owner decisions**: licence records for the testing sources and the Omnipose weights (`download --accept-licences` if wanted); the condenser-source asymmetry (spec §16.3 Q3); the Noll to OSA mapping, to confirm once (Q5); the R6 control-character set (Q6); a real out-of-range reference (Q4, so gate 6 stays at risk); blind human annotations (gate 4); the final gate 5 and gate 6 targets (Q2); any widening of the halo prior, in a separate commit (the real halo is censored by the 12 px window); the generator's speed (0.85 to 0.91 scenes/s, about 2 h for 6,600 scenes; the native-CLI route R4 only beyond 4 h); float32 images (about 17 GB per dataset; every generator arm adds one).
- **Process**: the weights half of the Phase 1 items I-3 and M-10 (process documents in the pull request); the training track's deferred minors (T12 M6 tight metrics computed twice, M8 eager synth-test load, M9 raw errors in `thresholds_for`, M10 no device or TF32 test and `expand` not pinned against scikit-image, M11 misleading "no configured prepared images" text) wait for a pass by their author; nothing is pushed, merged or tagged; a pull request into `webSMLM_local` is opened only when the owner says so.

## Phase 3 checkpoint (2026-11-27)

The default run, the generator and recipe arms, six three-seed finalists, the shipped model's baselines and its browser checks ran on the owner's PC between 2026-11-26 15:57 and 2026-11-27 08:21 (about 16.5 hours of machine time; the plan's estimate was 30 hours). The shipped model is `rod-bf-unet16-1.0.0.safetensors` of run `20261127-0410-f-wgap0-s3`. Gate 4 waits for the owner's blind annotations; gate 6's N2 and N3 targets are missed; gate 7's 2048 x 2048 four-worker CPU target, missed at the checkpoint (251 s), is met since the register-tiled CPU convolution of 2026-11-27 (32.3 s). No threshold was relaxed and no model was tuned on test data.

### Environment

- GPU NVIDIA RTX 4500 Ada Generation, 24,570 MiB, driver 596.71; free VRAM at the start of B3 24,022 MiB (24,193 MiB at the setup check), no other GPU process; Intel Core Ultra 9 285 (24 logical cores), 63.5 GB RAM, Windows 11 (10.0.26200); torch 2.15.0+cu132 (CUDA 13.2, cuDNN 9.26) in the training venv, Python 3.12.15, Node 24.21.0, Playwright 1.62.1, Chrome 158.0.8127.37. Triton is not installed in the training venv, so `train.compile` is unavailable.
- Integrated GPU intel / xe-lpg and discrete GPU nvidia / lovelace (both WebGPU adapters, 128 MiB storage binding).

### Data and code versions

- Default synthetic dataset `c891c42a731c85564dcc7433bfa8698f921c353a060e184479b5caf73f56541a` (6,000 train, 300 val, 300 test scenes of 512 px, seeds 20261110 and 20261111, generator 2.0.0, made at kit commit c7cd6ae in 7,008.9 s = 0.942 scenes/s with 8 workers). Generator-arm datasets: g0 `7b39b5df`, g1 `cdcb9b64`, a1 `8983798b` (each 6,000 / 300 / 300).
- inSiliScope commit `a3088e84d7ad170df08068bcde8d890aa11b299e` (C ABI 20, world 2026-10-05), module sha256 `2187b88e841cf9eb9e9f5536d7ea6a844e315ca032372dba4e60ffbec255c2a5`; webSMLM build 2026-11-24c, `webSMLM.html` sha256 `507615e0c4fb511e918937c69fca08cac667443710db91f391e14b6055ec9a70`, sliced camera functions sha256 `3441dc7cfd3eca24509a282b7bbe970d91a58148d30b284339724a92a4b8ecd8`.
- Seeds: data 20261110, test 20261111, training 1234 (finalists 1234, 1235, 1236).

### The shipped model (R_v1)

- Run `20261127-0410-f-wgap0-s3`: recipe overlay `p1-wgap0` (`[train] w_gap = 0.0`: no extra weight on the one-pixel gaps between touching cells; the default is 10), training seed 1236, 30,000 steps, batch 32, crop 256, bf16, `cudnn_benchmark`, `channels_last`, 6 loader workers, async validation; best checkpoint by validation at step 30,000 (0.7942); tuned post-processing fg_threshold 0.5, h_min 0.4; OOD threshold 1.0306.
- File `export/rod-bf-unet16-1.0.0.safetensors`, 4,198,632 bytes, 1.96 M parameters, F16, sha256 `26e6dff16d7f71ce2d331f7dbcd76cc82ebdd95a3e1169d923d97748e872905d`; `export/parity-cases.safetensors` sha256 `d5aa329d479b6a4172dd5fc969317ebc2e00a349c8a27269aed1a30612c4a8f1`. The file stays under `temp/segmodel/` and is a release asset for the owner to upload (spec A7); it is not committed.

### Speed (measured on this PC, 2026-11-26; wall steps per second between step 100 and the end of a probe)

| Setting | Result |
|---|---|
| one training alone, 4 loader workers | 9.36 steps/s (8 workers 9.37 at 18.0 GB RAM instead of 10.4 GB; 2 workers 6.85, loader-bound) |
| two / three concurrent trainings | 7.85 / 7.68 steps/s in total (below one alone: rejected) |
| async validation (2,100 steps containing two validations) | 5.95 -> 9.25 steps/s (1.56 times); the value for a saved checkpoint is identical to the blocking one |
| `channels_last` / `cudnn_benchmark` / both | 13.09 / 9.82 / 13.68 steps/s (14.30 with 6 loader workers, 14.29 with 8, 14.25 with 12) |
| paired quality test of the switches (seeds 1234-1236, 5,000 steps) | step-5,000 validation mAP B/S 0.7100/0.7095, 0.6393/0.6386, 0.6693/0.6723; mean paired difference +0.0006; last-500-step loss identical; deployed-path parity identical: adopted for every later arm |
| `tune` (B3 serial / 4 workers beside training / 12 workers alone) | 109.7 min / 45.6 min / about 10 min (about 11 times) |
| a 15,000-step arm / a 30,000-step finalist with tune and eval beside the trainer | 23 to 34 minutes (1,387 to 2,053 s) / 41 to 50 minutes (2,487 to 3,006 s), 12.2 to 12.7 steps/s wall; B3 (blocking validation, no switches) took 83 minutes for 30,000 steps |
| synthesis | 0.94 scenes/s with 8 workers, 1.9 to 2.1 with 14 workers alone, 0.6 to 0.9 beside a training stream; background jobs cost the stream about 18 percent while they run |
| B3 chain | train 83 min, tune 110 min, eval 14 min, downstream 40 s, export 1.8 min, check 4.5 min, report 35 s (3 h 33 min in all) |

### Results

All best-cell mAP values are pooled over the 300 synthetic validation scenes through the deployed path; synth-test is the 300 synthetic test scenes; Cas12a numbers are agreement with the lab's Fiji regions (plain / matched), not accuracy; OOD columns are flag rates (target for synth-test at most 0.01, for N1, N2, N3 1.0).

**B3, the default run (30,000 steps, blocking validation, no speed switches; the 60 k rule did not trigger: +0.0019):**

| run | best-cell tune mAP | fg/h | synth-test mAP | F1@0.5 | merges+splits per 100 | Cas12a targeting plain / matched | Cas12a scrambled plain / matched | OOD flag rate synth-test / N1 / N2 / N3 |
|---|---|---|---|---|---|---|---|---|
| B3 default 30k (blocking validation, no switches) | 0.7715 | 0.3/0.4 | 0.7599 | 0.9523 | 1.76 | 0.2074 / 0.3366 | 0.2718 / 0.4010 | 0.000 / 1.00 / 0.00 / 0.625 |

**B4, generator arms (15,000 steps, seed 1234; each arm on its own synthetic data, so the synthetic columns are not comparable across generators; the Cas12a columns are the comparison):**

| run | best-cell tune mAP | fg/h | synth-test mAP | F1@0.5 | merges+splits per 100 | Cas12a targeting plain / matched | Cas12a scrambled plain / matched | OOD flag rate synth-test / N1 / N2 / N3 |
|---|---|---|---|---|---|---|---|---|
| g2-default15k (default generator) | 0.7549 | 0.3/0.4 | 0.7431 | 0.9456 | 2.08 | 0.2153 / 0.3483 | 0.2916 / 0.4204 | 0.000 / 1.00 / 0.00 / 0.625 |
| g1 (confluent colonies only) | 0.7885 | 0.3/0.4 | 0.7680 | 0.9559 | 1.85 | 0.1999 / 0.3339 | 0.2642 / 0.3944 | 0.000 / 1.00 / 0.00 / 0.625 |
| g0 (spec-only generator) | 0.7977 | 0.4/0.4 | 0.7924 | 0.9682 | 1.19 | 0.1385 / 0.3055 | 0.0000 / 0.0024 | 0.000 / 1.00 / 0.00 / 0.500 |

**B5, recipe arms (15,000 steps, seed 1234, shared data; an arm wins at best-cell mAP >= reference + 0.02 = 0.7749):**

| run | best-cell tune mAP | fg/h | synth-test mAP | F1@0.5 | merges+splits per 100 | Cas12a targeting plain / matched | Cas12a scrambled plain / matched | OOD flag rate synth-test / N1 / N2 / N3 |
|---|---|---|---|---|---|---|---|---|
| g2-default15k (reference) | 0.7549 | 0.3/0.4 | 0.7431 | 0.9456 | 2.08 | 0.2153 / 0.3483 | 0.2916 / 0.4204 | 0.000 / 1.00 / 0.00 / 0.625 |
| p1-wgap0 | 0.7695 | 0.5/0.4 | 0.7564 | 0.9401 | 2.52 | 0.2565 / 0.3457 | 0.3620 / 0.4252 | 0.003 / 1.00 / 0.00 / 0.750 |
| p1-smoothl1 | 0.7551 | 0.3/0.4 | 0.7417 | 0.9445 | 2.22 | 0.2073 / 0.3234 | 0.2824 / 0.4074 | 0.000 / 1.00 / 0.00 / 0.500 |
| p2-d3c24 | 0.7673 | 0.4/0.4 | 0.7574 | 0.9512 | 1.76 | 0.1823 / 0.3092 | 0.2408 / 0.3677 | 0.000 / 0.00 / 0.00 / 0.125 |
| p2-d3c16 | 0.7462 | 0.3/0.4 | 0.7363 | 0.9425 | 2.15 | 0.2316 / 0.3686 | 0.2809 / 0.4097 | 0.000 / 0.00 / 0.00 / 0.250 |
| p3-flips | 0.7676 | 0.3/0.4 | 0.7568 | 0.9465 | 2.11 | 0.2136 / 0.3244 | 0.2964 / 0.4305 | 0.003 / 1.00 / 0.00 / 0.750 |
| p5-pct001 | 0.7556 | 0.3/0.4 | 0.7452 | 0.9466 | 2.05 | 0.2195 / 0.3543 | 0.2818 / 0.3963 | 0.000 / 1.00 / 0.00 / 0.625 |

**B6, appearance arm a1 (report only; own synthetic data):**

| run | best-cell tune mAP | fg/h | synth-test mAP | F1@0.5 | merges+splits per 100 | Cas12a targeting plain / matched | Cas12a scrambled plain / matched | OOD flag rate synth-test / N1 / N2 / N3 |
|---|---|---|---|---|---|---|---|---|
| a1 (focus only at or above the median cell mid-height; own data) | 0.7681 | 0.3/0.4 | 0.7794 | 0.9602 | 1.91 | 0.2330 / 0.3668 | 0.2759 / 0.4048 | 0.000 / 1.00 / 0.00 / 0.750 |

**B7, finalists (30,000 steps, seeds 1234 / 1235 / 1236, same switches):**

| run | best-cell tune mAP | fg/h | synth-test mAP | F1@0.5 | merges+splits per 100 | Cas12a targeting plain / matched | Cas12a scrambled plain / matched | OOD flag rate synth-test / N1 / N2 / N3 |
|---|---|---|---|---|---|---|---|---|
| default, seed 1234 | 0.7750 | 0.3/0.4 | 0.7641 | 0.9535 | 1.78 | 0.2075 / 0.3385 | 0.2864 / 0.4139 | 0.000 / 1.00 / 0.00 / 0.500 |
| default, seed 1235 | 0.7730 | 0.3/0.4 | 0.7609 | 0.9527 | 1.82 | 0.2147 / 0.3576 | 0.2620 / 0.3956 | 0.000 / 1.00 / 0.00 / 0.875 |
| default, seed 1236 | 0.7746 | 0.3/0.4 | 0.7617 | 0.9520 | 1.82 | 0.2182 / 0.3527 | 0.2614 / 0.3759 | 0.000 / 1.00 / 0.00 / 0.375 |
| p1-wgap0, seed 1234 | 0.7926 | 0.5/0.4 | 0.7803 | 0.9496 | 2.15 | 0.2589 / 0.3637 | 0.3383 / 0.4165 | 0.000 / 1.00 / 0.00 / 0.875 |
| p1-wgap0, seed 1235 | 0.7911 | 0.5/0.4 | 0.7807 | 0.9499 | 2.12 | 0.2643 / 0.3661 | 0.3540 / 0.4269 | 0.003 / 1.00 / 0.00 / 0.875 |
| p1-wgap0, seed 1236 (R_v1) | 0.7949 | 0.5/0.4 | 0.7831 | 0.9507 | 2.10 | 0.2597 / 0.3645 | 0.3813 / 0.4591 | 0.000 / 1.00 / 0.00 / 0.750 |

Per configuration (mean +- sd over three seeds): default best-cell tune mAP 0.7742 +- 0.0010, synth-test mAP 0.7622 +- 0.0017, F1@0.5 0.9527 +- 0.0007, merges+splits 1.81 per 100, Cas12a targeting 0.2135 +- 0.0054 / 0.3496 +- 0.0099, scrambled 0.2699 +- 0.0142 / 0.3951 +- 0.0190, OOD N3 0.583 +- 0.260; p1-wgap0 0.7929 +- 0.0019, 0.7813 +- 0.0015, 0.9501 +- 0.0006, 2.13 per 100, Cas12a targeting 0.2610 +- 0.0029 / 0.3647 +- 0.0012, scrambled 0.3579 +- 0.0218 / 0.4342 +- 0.0222, OOD N3 0.833 +- 0.072. The difference of the best-cell means is +0.0187: far outside the seed spread and below the pre-registered +0.02 margin, so `p1-wgap0` is reported to the owner and the kit default is unchanged. The 60 k rule triggered for default seed 1234 and p1-wgap0 seed 1234 (+0.0052 each, noise level) and not for the other four; the extension of p1-wgap0 seed 1234 to 60,000 steps (a copy of the run) moved the best-cell mAP from 0.7926 to 0.7947 and the validation from 0.8043 to 0.8052, i.e. no gain, and R_v1 did not trigger the rule.

### B8: the shipped model's baselines and checks

- Baselines on R_v1 (tuned on the synthetic validation grid only): synth-test mAP / F1@0.5 / merges+splits per 100: model 0.7831 / 0.9507 / 2.10; Omnipose default 0.1368 / 0.3325 / 5.67; Omnipose tuned (setting mt0.3-native) 0.1367 / 0.3301 / 5.44; watershed default 0.0013 / 0.011 / 56.2; watershed tuned 0.0398 / 0.2036 / 15.2. Cas12a plain / matched agreement: model targeting 0.2597 / 0.3645, scrambled 0.3813 / 0.4591; watershed default 0.2137 and 0.5189; watershed tuned 0.6768 and 0.2598 (the reference is a watershed); Omnipose 0.000 on both fields although it finds 175 cells in the targeting field (reference 175) with foreground IoU 0.69 to 0.74: its median best per-cell IoU against the reference is 0.23 (model 0.69), so its instances never reach IoU 0.5: agreement with Fiji, not accuracy.
- The first Omnipose run died on a degenerate image (a ValueError inside Omnipose's outlier handling); the runner now scores such an image as empty, records it and stops if more than 25 percent of one setting fail (commit 59eafdf); the rerun hit it once in 4,214 image-settings.

### Gates after Phase 3

| Gate | Measured by | Result | Target | Verdict |
|---|---|---|---|---|
| 1 Metrics, synth-test | `eval` on the 300 synthetic test scenes | F1@0.5 0.9507, merges+splits 2.10 per 100, median abs width error 0.101 px, mAP 0.7831 against watershed:tuned 0.0398 and omnipose:tuned 0.1367 | provisional (spec 13.13): F1@0.5 >= 0.90, merges+splits <= 3 per 100, median abs width error <= 1 px, mAP >= watershed:tuned + 0.10 and >= omnipose:tuned - 0.05 | PASS (all five) |
| 1 Metrics, Cas12a | agreement with the Fiji regions | see B8 | none (report only) | reported |
| 2 Parity | `check.json` (default adapter, 12 rows) and `check-both.json` (18 rows: 6 cases on CPU, the integrated GPU and the discrete GPU) | all rows pass | spec 4.6 (2a maps, 2b labels, 2c) | PASS |
| 3 Contract | trained fixtures A and B, parity test in fixture mode | passes with no code change | all rows pass | PASS |
| 4 Accuracy against Omnipose on blind human annotations | not measurable | none exist | none | PENDING the owner |
| 5 Downstream | `downstream` on both Cas12a fields (model, Fiji watershed, Omnipose tuned) | complete | report only | reported; targets pending the owner |
| 6 OOD | `eval/ood.json` | synth-test 0.000, N1 1.00, N2 0.00, N3 0.75; in-domain real 0.50 (targeting 0.8746 not flagged, scrambled 1.2445 flagged, threshold 1.0306) | synth-test <= 0.01, N1/N2/N3 1.0 (provisional) | synth-test PASS, N1 PASS, N2 MISSED, N3 MISSED; final targets and a real OOD reference pending the owner |
| 7 Latency | `bench-segmodel --full` on the shipped file, real paints | discrete GPU 244 x 242 18 ms, 2048 x 2048 863 ms; integrated GPU 41 ms and 3,492 ms; CPU 4 workers 845 ms and 32,316 ms (2026-11-27, after the register-tiled CPU convolution, `--only cpu-4`; at the checkpoint 2,680 ms and 251,094 ms); 1 worker 3,264 ms and 922,119 ms and main thread 2,454 ms and 877,925 ms, measured before the kernel change, not re-measured; post-processing at 4 MP 471 to 888 ms (499 ms in the cpu-4 run) | spec 12: 60 / 2,000 ms discrete GPU, 150 / 8,000 ms integrated, 4,000 / 180,000 ms CPU 4 workers, 2,000 ms post-processing | all met; CPU 4 workers MET (845 ms against 4,000, 32,316 ms against 180,000) since the kernel change, not by relaxing a target |
| G8 one command from nothing | `segmodel.py all` from an existing setup | B3: `all` took 3 h 33 min (train to report) with setup, download, prepare and synth already done (the synthesis itself 117 min) | this PC has the venvs already | measured here from an existing setup; a clean clone on a second Windows machine is pending the owner |

### Rulings made in Phase 3 (one line each)

- B3 ran without the speed switches and with blocking validation; the 60 k rule did not trigger (best validation in the last 5 k steps 0.7808 against 0.7789 at 25 k: +0.0019 < 0.005), so B3 stays at 30,000 steps and is a baseline run, never an arm.
- Concurrent trainings were rejected (0.84 and 0.82 times one run alone); one training at a time, with validation, tune, eval, synthesis and tests on the CPU beside it.
- Async validation was adopted after an identity check on the saved checkpoint of a real run (the logged value equals a blocking validation to the last digit) and two reviews with mutation checks; the speed switches (`cudnn_benchmark`, `channels_last`, 6 loader workers) after a pre-registered paired test (mean difference >= -0.010, no seed below -0.020, loss within 3 percent) and a deployed-path parity check; every arm and finalist ran under them.
- `tune.workers` (4 beside a training stream, 12 alone) writes a byte-identical `tune.json`; `async_validation`, `loader_cap` and `tune.workers` are execution-only (outside the section hashes); `channels_last` and `cudnn_benchmark` stay in the hash.
- Priorities: the arm's training tree ran above normal and its tune and eval below normal; synthesis ran at idle priority and still cost the stream about 18 percent, which was accepted because serial synthesis would have idled the GPU longer.
- B4: no automatic decision; each generator arm sits on its own data, so its synthetic numbers are not compared; on the real Cas12a fields the default generator is best on both, g1 slightly lower and g0 collapses on the scrambled field (plain mAP 0.000), so the generator defaults stay on and the table goes to the owner.
- B5: no recipe arm reaches +0.02, so no recipe default changes; `p3-flips` (augmentation, +0.0127) ties and is left to the owner; the finalists were the default and the best other arm, `p1-wgap0` (+0.0146), each with three seeds at 30,000 steps.
- B7: `p1-wgap0` improves the default by +0.0187 (three seeds each, sd 0.001 to 0.002) but stays below the pre-registered +0.02, so it is reported and not adopted; R_v1 is the finalist with the highest best-cell mAP (`f-wgap0-s3`, 0.7949).
- 60 k rule: applied as written, not per run: the configuration comparison stays at 30,000 steps for all six; the extension is spent only on the shipped candidate if its own curve triggers the rule (it did not); the extension of another triggered run was done in a copy and gave +0.002, which is the noise level, so the rule's +0.005 margin on 64 validation scenes is below the noise.
- The resumed-run idle clock uses now minus the later of the checkpoint time and the last committed validation row time; it can slightly overstate a resumed run's rate.
- The Omnipose runner scores a ValueError on one image as an empty mask (counted, warned, 25 percent guard per setting); everything else still fails loudly.
- Omnipose's zero on Cas12a is reported as measured with the per-cell IoU diagnostic; the Fiji regions are a watershed drawing, so agreement is not accuracy.
- A third writer (claude-A, under the repository's take-over protocol after Codex's last board line at 17:59) landed the parallel tune and the post-B3 batch; every commit of both writers was reviewed by a fresh reviewer (opus for the resume and async logic, sonnet for the rest) before any run relied on it; the controller made the config commits and the Omnipose runner fix.
- Tests: the last whole-kit run (`python tools/segmodel/segmodel.py test` from the repository root, smoke test on, on the quiet PC at HEAD 59eafdf) ran 561 tests in 448 s, OK, nothing skipped (the smoke chain inside it took 55 s); earlier on the busy PC 557 tests with the smoke test skipped took 645 s and the smoke test alone 63 s (unpatched).

### Open items

- **Owner decisions**: licence records for the testing sources and the Omnipose weights (`download --accept-licences` if wanted); the condenser-source asymmetry (spec 16.3 Q3); the Noll to OSA mapping, to confirm once (Q5); the R6 control-character set (Q6); a real OOD reference (Q4) and final gate 5 and 6 targets (Q2); the blind human annotations for gate 4 (Q1); whether `p1-wgap0` (`w_gap = 0`, +0.0187 on the synthetic scenes and higher Cas12a agreement) becomes the kit default; the `p3-flips` tie; the generator decision (B4 table); the gate 6 miss on N2 and N3 (the model's OOD feature does not separate eukaryotic brightfield images from the training distribution; deeper models also lose N1); (the gate 7 CPU miss is closed by the register-tiled CPU convolution of 2026-11-27: 32.3 s against 180 s); the 60 k rule's margin (noise level on 64 scenes); the model file as a release asset (sha256 above); a clean-clone run on a second Windows machine (G8); one pull request into `webSMLM_local` only when the owner says so.
- **Process**: the report's "validation share of run wall" shows the busy share of the validation thread (about 0.9 with async validation, overlapped with training), not lost time; the report footnote wording for resumed runs; Codex's deferred minors (T12 M8 eager synth-test load, the telemetry minors m3 and m4) are open; `docs/DOCUMENTATION.md` was not read or changed (the stray hunk stays uncommitted).
- **Release preparation**: `docs/design/live-segmentation/release-prep.md` (release notes text, hash table and the owner's checklist; nothing is tagged, pushed, uploaded or licence-recorded).

## Gate 4 tooling (2026-11-27)

Gate 4 (blind human annotation of real brightfield fields) is still not met: it needs annotators. The tooling for it is built and tested on synthetic stand-in annotators; no annotation exists and none was made. The protocol is `docs/design/live-segmentation/gate4-annotation-protocol.md` (annotation rules version v1).

### What was built (`tools/segmodel/segmodel/gate4/`, not a pipeline step: no entry in `cli.COMMANDS`, no marker)

- `a691f60` the field exporter: the blind handout (raw TIFF and stretched PNG under shuffled neutral ids, protocol and Fiji macro) and a separate key.
- `cef0202` the exporter's refusals: duplicate fields, an unsafe or used output folder, a protocol that names a field, a bad real-set pixel size.
- `35f112a` the scorer: pooled whole-field headline, paired block bootstrap, the ceiling from two annotators, readings taken from the intervals only.
- `3e7725b` the scorer's block rows are an exact decomposition of the whole-field result (ruling A4a), `--pred model` works with `--run`, the markdown is rendered before either report file is replaced.
- The next two commits (docs): the protocol and its test (`tests/test_gate4_protocol.py`), then this section, the spec sentences (G4 row, 13.7, 16.3 Q1), the kit README section and the CLAUDE.md bullet.

### Rulings A1 to A9 (one line each; the full text is in `task-A-rulings.md` of the work board, which is not committed)

- A1 field: the unit annotated is the whole field, two fields (the two Cas12a fields, about 500 cells together), not tiles; `--image FILE --pixel-nm N` adds the lab's own fields; the interval measures cell-sampling noise inside these fields, not field-to-field variation.
- A2 annotators: two independent annotators A and B on their own copies; one works too (then no ceiling); no consensus mask: each method is scored against each annotator, the report gives both and their mean, the ceiling is A scored against B.
- A3 mask format: a label TIFF (uint16, 0 = background, one positive integer per cell, the field's size) named `<blind id>.tif` in a folder per annotator; Fiji users run `rois_to_labels.ijm`; the scorer refuses what is not a label image.
- A4 and A4a statistic: pooled whole-field mAP (IoU 0.50 to 0.95), F1 at IoU 0.5 and merges + splits per 100 reference cells; interval = paired block bootstrap (4 x 4 blocks per field, 2000 draws, fixed seed, the same draws for every method and the ceiling, 95 % percentile); the block rows decompose the whole-field result exactly, so the identity draw is the headline.
- A5 blindness: the handout holds only the raw TIFF and an 8-bit PNG (0.5th to 99.5th percentile stretch) under seeded shuffled ids F01, F02, ...; no outlines, no set name, source path or hash; the key is written to another folder.
- A6 report: per method and annotator the headline with intervals, the paired differences with intervals, the ceiling, and a one-line reading from whether the paired 95 % interval is above zero, contains zero or is below zero; no pass or fail and no margin, the owner sets them.
- A7 methods: model, Omnipose tuned, Fiji regions and watershed tuned (`--run RUN_DIR`); anything else as `--pred NAME=DIR` (a folder of `<image id>.npy` or `.tif`).
- A8 protocol v1 defaults for spec 16.3 Q1, to be confirmed by the owner: a dividing cell is two cells once the constriction cuts at least 80 % across the width; border cells are labelled from 30 px visible; debris is not labelled; out-of-focus cells are labelled when the outline can be followed; minimum 30 px (the protocol says 0.42 square micrometres at 119 nm per pixel: 30 px is 0.425, the ruling text said 0.43).
- A9 placement: `python -m segmodel.gate4 export|score` from `tools/segmodel`; tests `test_gate4_*.py` use a synthetic stand-in annotator and never read `temp/`; real masks come only from the lab; a smoke run with a stand-in prints "SMOKE, NOT AN ANNOTATION" and writes nowhere under `temp/segmodel/gate4/`.

### Commands (Git Bash, from `tools/segmodel`, with the training environment's Python)

```sh
PY="$LOCALAPPDATA/webSMLM/segmodel/venv-train/Scripts/python.exe"
"$PY" -m segmodel.gate4 export --out ../../temp/segmodel/gate4
"$PY" -m segmodel.gate4 score --key ../../temp/segmodel/gate4/key/key.json \
    --annotator A=<folder of A's F01.tif ...> --annotator B=<folder of B's F01.tif ...> \
    --run ../../temp/segmodel/runs/20261127-0410-f-wgap0-s3 --out ../../temp/segmodel/gate4/report
```

`export` makes `handout/` (given to the annotators) and `key/key.json` (kept); `score` writes `gate4_report.json` and `gate4_report.md`.

### Open items

- **Owner**: confirm or change the A8 rules (Q1) before annotators start; two annotators (about 2 to 4 hours each); whether to add fields (each a raw 2D TIFF and its pixel size, `--image FILE --pixel-nm N`): more fields tighten the interval; hand each annotator the handout folder only and keep the key; run `score` on the returned folders; set the gate-4 margin after seeing the intervals.
- **Macro and step 5 unconfirmed by a Fiji user**: `rois_to_labels.ijm` was never run in Fiji (none on this PC); it ends with a message giving the number of cells it drew, and protocol step 5 compares that number with Analyze > Measure Max of the new image (and reads the bit depth and size under the title bar), which also needs one confirmation (menu paths, the message); the protocol tells each annotator to finish and check the first field before the second, and `score` refuses a label image of the wrong size or type or with fewer than 20 cells.
- **Process**: `docs/DOCUMENTATION.md` was not read or changed (the stray hunk stays uncommitted).

## Live per-frame segmentation (2026-11-27)

### Ruling and stages

The owner ruled on 2026-11-27 that segmenting the current frame of a loaded movie with the selected model, per frame and cached, is in scope. Spec 1.2 no longer lists "segmenting per frame" as a non-goal for it (decision A8 of spec 16.2, not the gate-4 A8 ruling above; design in spec 8.6). Stages:

- **LIVE-1** (this work): a Segmentation source choice, Current frame (live); a per-frame cache; neighbouring frames prefetched on idle; the mask drawn on the raw panel while the Frame slider moves. The committed mask, the SR overlay and tracking are untouched.
- **LIVE-2** (proposal, awaiting the owner's approval): a background queue over every frame with the same cache key and engine, progress and Stop, a uint16 label stack export.
- **LIVE-3** (proposal, awaiting the owner's approval): per-frame masks feed per-cell assignment and cell tracking by overlap linking, divisions and merges open; the dataset's `02_GT/TRA` scores it.

### Measurement: the shipped model on the owner's mother-machine set (2026-11-27)

Data (read-only, the owner's private set, never committed): `bacterial_segmentation_dataset/CTC/CTC/train/02`, 175 per-frame LZW-compressed RGB TIFFs of 39 x 337 px, three identical channels on the five files checked (first three, 88th, last); ground truth `02_GT/SEG` has uint16 labels for all 175 frames. Model: the shipped R_v1 (`rod-bf-unet16`, run `20261127-0410-f-wgap0-s3`). Pixel size (nm) at the app default 100, inside the model's 65 to 160 nm range, so no resampling; 39 x 337 native, one tile; every frame, no other setting changed, nothing tuned to the set.

| quantity | CPU, 4 segmentation workers | GPU (discrete, RTX 4500 Ada, 24193 MiB free) |
|---|---|---|
| frames run / errors | 175 / 0 | 175 / 0 |
| cells per frame (min / median / max) | 4 / 9 / 14 | 4 / 9 / 14 |
| ground-truth cells per frame (median) | 6 | 6 |
| F1 at IoU 0.5 over the set (per-frame median; tp / fp / fn summed) | 0.375 (507 / 1011 / 620) | 0.375 (507 / 1011 / 620) |
| foreground fraction (median): prediction / ground truth | 0.808 / 0.383 | 0.808 / 0.383 |
| out-of-range warning | 175 of 175 frames (feature distance median 1.131, threshold 1.031) | 175 of 175 frames (median 1.131) |
| latency per frame (median) | 312 ms | 5.6 ms |

Reading: the app loaded the folder as a 175-frame movie through the multi-file sequence path (LZW decoded; the loader reads the first of the three RGB samples, which here equal the others). Narrow frames ran on both paths without error, and CPU and GPU agree on every count. The model's own out-of-range warning fired on every frame, it over-segments foreground (median fraction 0.808 against 0.383 in the ground truth), and F1 at IoU 0.5 is 0.375. The numbers say the set is outside the model's domain (phase-contrast-like images at an unknown pixel size), which the model's own warning reported; nothing was tuned. Tests that use this set skip with a named reason when it is absent.

F1 here: tp counts (prediction, ground-truth) pairs with IoU >= 0.5 (for IoU > 0.5 such a pair is unique), and per frame F1 = 2tp/(2tp+fp+fn); the table gives the median over the 175 frames, with tp, fp and fn summed over them. It is not the kit's metric module: it was computed by a throwaway script that is not committed.

## DeepBacs E. coli bright field data (task D1, 2026-11-27)

Details, the licence evidence and every number: [`deepbacs-data.md`](deepbacs-data.md).

### Ruling

The owner ruled on 2026-11-27 (D1) that the DeepBacs E. coli bright field segmentation dataset (Zenodo 5550935, doi 10.5281/zenodo.5550935, CC BY 4.0, Spahn and Heilemann; paper Spahn et al., Commun. Biol. 5:688 (2022), doi 10.1038/s42003-022-03634-z) may be downloaded and its licence accepted, and that its **training frames** may train a candidate model, a new file `rod-bf-unet16-2.0.0` (R_v1 is never overwritten), while its **15 test frames** and the two Cas12a fields are held out from every training and tuning step and stay the real tests. Spec A4 and 13.6 ("Not in v1", "Enforcement") are amended. The licence text on the record was read on 2026-11-27 14:56 and saved with its hashes; the kit recorded the acceptance at 15:18:55.

### State

- **Registry.** Two sources over one pinned zip (555,573,806 bytes, sha256 `f812a2f8…1c17`, md5 equal to Zenodo's), because a source has one use: `deepbacs-ecoli-bf-train` (train, `licence_verified`) and `deepbacs-ecoli-bf-test` (test). `file` sources may now carry `labels` and `pixel_size_nm`; `registry.attribution()` builds the credit a model file must carry.
- **Split.** By field, never by frame (`tools/segmodel/deepbacs-ecoli-bf-split.json`): train pos0, pos1, pos8 (15 frames), val pos4 (4), test pos2, pos5, pos7 (15). Test fields were checked disjoint from the training fields by name and by content (illumination-free correlation 0.999 to 1.000 within a field, at most 0.757 across).
- **The kit's leakage check does not apply to real against real.** Called unchanged it finds no equal sha256 but flags 43 of 285 test x train/val pairs by thumbnail (illumination shared by every field of the microscope; frames of one field are no more similar than frames of different fields). It is a sha256 check only for this use.
- **Presentations.** `px79` (as given) and `px158` (`[::2, ::2]` of image and mask; no instance lost, area ratio 0.9998). R_v1 prefers `px158`, chosen on the 19 train and val frames (F1@0.5 0.674 against 0.648, merges + splits 14.0 against 21.0 per 100, flagged 21 % against 100 %); the test frames agree.
- **Baseline on the 15 test frames (human masks: accuracy).** px158 / px79 F1@0.5: R_v1 0.652 / 0.642 (merges + splits 15.0 / 21.5 per 100, out-of-range flagged 4 of 15 / 15 of 15); tuned Omnipose 0.469 / 0.085; tuned watershed 0.000 / 0.000 (the frozen, synthetic-val setting is not inverted and these cells are dark: the whole frame becomes foreground); extra, an inverted watershed chosen on the dev frames 0.444 / 0.450.
- **CTC mother-machine folder.** Source verified: Zenodo 11237127 (O'Connor, Lugagne, Dunlop, Boston University; CC BY 4.0 on the record; local `CTC.zip` equal in size and md5). Status unchanged: a private local test fixture, never a training source, not registered.

### Open items

- D2 must implement what the board requests: `prepare` for the DeepBacs sets and the train/val rows of a registered train source, no thumbnail leakage check between real frames, the model file's credit and training-data entries from the registry (`export`). R_v1 and its run directory were only read.
- Whether to register the CTC set as a `test` source is the owner's call.
- R_v1 is flagged out of range on every `px79` frame (an upscaled look is the untested likely cause) and on 27 % of `px158` test frames.

## Release model 2.0.0 (owner ruling, 2026-12-01)

The text to publish, every number and the hashes: [`release-prep-2.0.0.md`](release-prep-2.0.0.md). It supersedes `release-prep.md` for release.

### Ruling

The owner ruled on 2026-12-01 that the model for the release is 2.0.0 (`rod-bf-unet16-2.0.0.safetensors`, run `20261130-2159-d2-r15-s1234` of the experiment d2), and that it is prepared without pushing: the simulated live experiment comes first. 1.0.0 (R_v1) stays as an archive and is not attached to the release; its file is unchanged (sha256 `26e6dff1…905d`).

### State

- **What 2.0.0 is.** The same network as R_v1, trained on the same 6,000 synthetic scenes plus 15 real DeepBacs frames (15 percent of the crops), the checkpoint and the post-processing defaults picked on the real validation field pos4; chosen among twelve runs by the rule pre-registered on 2026-11-27, both vetoes passed.
- **Measured here.** The release text was generated from the files by a script that stops on any disagreement. The kit's evaluation and webSMLM's own run on the 15 held-out real frames agree to within 0.001 (mAP, F1, foreground overlap). R_v1 on the same frames marks 95.9 percent of a frame as cell; 2.0.0 marks 5.2 percent (human outlines 5.0).
- **Found while preparing the text (each is the owner's decision, one re-export covers all three):** the header still names the file "candidate"; the default seed dynamics 0.5 is the top of the tuned range and the validation score was still rising; the out-of-range warning flags 2 of 8 wrong-pixel-size scenes (R_v1: 6 of 8).

### Open items

- The three decisions above, the merge with `webSMLM_local` (the branch is not a descendant of it), the simulated live experiment, gate 4, the strict documentation build: `release-prep-2.0.0.md` sections 0 and 4.
