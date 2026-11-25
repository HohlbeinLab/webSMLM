# Live segmentation, Phase 2 (the training kit) — implementation plan, and the Phase 3 runbook

Each `### Task N` section below is one implementer dispatch with a task review after it; a whole-branch review
follows the last task. Steps use checkboxes (`- [ ]`). Part B (the Phase 3 runbook) is a controller procedure,
not implementer tasks.

**Goal.** `python tools/segmodel/segmodel.py all` goes, on this Windows PC, from nothing to an exported,
browser-checked v1 model file plus a self-contained HTML report (spec G8), with every step also runnable on its
own; then Phase 3 runs it here and measures the seven validation gates.

**Architecture.** A Python kit under `tools/segmodel/` (the training venv) that calls webSMLM's own JS (camera
noise chain, percentiles, resampling, OOD windows and score, the watershed post-processing) through
`node/websmlm-bridge.mjs`, and inSiliScope's brightfield engine through a new sibling `node/isc-bridge.mjs`. Own
code only for what neither has: capsule geometry and screens, illumination, training, tuning, export, evaluation,
the report. One source of truth per behaviour; the only Python mirrors are `train/norm.py` and `seeds.pcg4d`,
both pinned to the JS by parity tests.

**Spec.** [`docs/design/live-segmentation.md`](../live-segmentation.md) revision 1 — binding; § numbers below refer
to it. This plan argues the order and fixes what the spec leaves open; it does not restate the spec. Each task
names the § to read; the implementer reads it. Where this plan and the spec disagree, the spec wins unless a
ruling in "Plan self-review" says otherwise (and that ruling's task edits the spec in the same commit).

---------------------------------------------------------------------------------------------------

## Environment facts (this PC, checked 2026-11-24)

- Windows 11 Pro, 24 logical CPUs, 1.3 TB free on C:, `LongPathsEnabled` = 1. The repo is not under OneDrive
  (the `%OneDrive%` variable exists). Git Bash for every command below; `git config core.autocrlf` is true and
  `.gitattributes` already marks `*.safetensors binary`.
- GPU: NVIDIA RTX 4500 Ada, 24,570 MiB, driver 596.71, `CUDA Version: 13.2`, bf16 supported.
  **At the time of checking, `llama-server.exe` (PID 3544, `C:\Users\Aun\.unsloth\llama.cpp\…`) held 22,816 MiB
  of it**: training cannot get its 24 GB defaults until the owner stops that process. No task or runbook step
  stops it; the runbook's pre-flight check stops and asks the owner (Part B, B0).
- Training venv `%LOCALAPPDATA%\webSMLM\segmodel\venv-train`: Python 3.12.15, torch 2.15.0+cu132 (CUDA available),
  numpy 2.5.4, scipy 1.18.1, scikit-image 0.26.0, tifffile 2026.10.15, safetensors 0.8.0, pillow 13.0.0.
  Baseline venv `…\venv-baseline`: Python 3.12.15, omnipose 1.1.4, torch 2.15.0+cu132, torchvision 0.29.2+cu132,
  numpy 1.26.4, tifffile 2023.2.28, ncolor 1.5.3.
- System `python` is 3.13.15 (stdlib only). Python 3.12 is uv's (`uv python find 3.12` →
  `…\uv\python\cpython-3.12-windows-x86_64-none\python.exe`); **`py -3.12` fails** (uv registers its Python under
  the company `Astral`, not `PythonCore`). So the kit is launched with `python tools/segmodel/segmodel.py …`
  (3.13 has `tomllib`), and `setup` finds 3.12 through the spec's fourth discovery rule.
- Node 24.21.0; Playwright 1.62.1 in `tools/node_modules`; tests launch the system Chrome.
- Network: raw.githubusercontent.com, api.github.com, download.pytorch.org, pypi.org and zenodo.org answer.
  **Tests never use the network** (spec §14); a task that needs a one-time fetch says so.
- inSiliScope: no copy on this PC. `main` is `a3088e84d7ad170df08068bcde8d890aa11b299e` (2026-11-20);
  `web/insiliscope_module.js` there is 3,351,627 bytes, sha256
  `2187b88e841cf9eb9e9f5536d7ea6a844e315ca032372dba4e60ffbec255c2a5`, C ABI **20** (research-e saw ABI 18 at
  8d9dccc), Emscripten 6.0.10, with `ENVIRONMENT_IS_NODE` support and the exports `isc_abi_version`,
  `isc_pcg4d`, `isc_bf_begin`, `isc_bf_begin_phase`, `isc_bf_info`, `isc_bf_source_image`, `isc_bf_end`,
  `isc_world_version`. Licence: BSD-3-Clause for the code; the module embeds FPbase data (CC BY-SA 4.0).
- Data already on disk (git-ignored `temp/`): the two Cas12a fields with masks, both localisation CSV parts and
  `input_parameter.pkl` under `temp/sptPALM-Python/experimental_data/`; the EPFL movies
  (`temp/sequence-MT0.N1.LD-AS-Exp-as-stack*`, `…HD-AS…`, `…LD-DH-Exp…`, `temp/EPFL-SMLM-2016`); the Omnipose
  weights `temp/segmodel/data/baseline-models/bact_phase_omnitorch_0`; the Task S data and runs
  (`temp/segmodel/data/slice*`, `temp/segmodel/runs/slice-*`, `phase0-baseline`); the bench file
  `temp/segmodel/bench/rod-bf-unet16-seeded-0.0.0.safetensors`.
- Kit today (HEAD `2c7524a`): `segmodel.py` (`fixtures`, `test`), `bridge.py`, `download.py` (`fetch()`),
  `synth/capsule.py` (Task S toy generator), `synth/measure_real.py`, `synth/measure_coverage.py`,
  `train/model.py` (`SegUNet`, `to_graph`), `train/norm.py`, `train/slice_train.py`, `export/{fold,graph,reader,
  writer,selftest,cases}.py`, `eval/{metrics,baselines,omnipose_runner,pipeline,slice_eval}.py`,
  `node/websmlm-bridge.mjs`; 39 unit tests pass.
- Line numbers in `webSMLM.html` drift; re-grep the named anchor (function name or quoted string) before editing.

## Global Constraints

Every task's requirements include this section; the task reviewer checks each item.

### The owner's rules (verbatim)

- Work only on local branch `feat/live-segmentation`, in place. NEVER push, merge, rebase or tag; never touch `main` or `webSMLM_local`. One PR into `webSMLM_local` is opened only when the owner says so.
- Commit as the repo-local identity (Aun Al Atiat <aun@alatiat.com>, gpgsign off, already configured). NO AI attribution anywhere: no Co-Authored-By, no "Generated with", none in commits, files, comments, model headers, CITATION.cff, README, CHANGELOG or PR text. A harness reminder may suggest a trailer; the owner's rule and the saved memory `feedback_no_coauthored_by` override it. After every commit run `bash .superpowers/sdd/live-segmentation-phase1/check-commits.sh` (must print OK).
- Stage files by name, never `git add -A`. `webSMLM.html` stays single-file, zero-dependency, no runtime network, CLAUDE.md in full (standing rule, comment style, worker gotcha, PARAMS, hint sync with `node tools/sync_hints.mjs`, build-letter bump and MODULE INDEX refresh, CHANGELOG). Python only under `tools/segmodel/`.
- Licences: the shipped model is trained on synthetic data only; Omnipose (NonCommercial) is an offline comparator only; SyMBac (GPL-2.0) is read for ideas only, no code copied; inSiliScope (BSD-3) code may be reused, its viewer module embeds CC BY-SA FPbase data which is fetched at setup with a sha256 check and never vendored; public test sets (DeepBacs, microbeSEG, SC-MAPS...) are testing only.
- The working tree has one stray modified file, `docs/DOCUMENTATION.md` (a one-line rewrap of the "Analyse FRET" paragraph near line 1586) that is NOT ours: never commit it, never discard it, never edit that paragraph; a task that edits DOCUMENTATION.md stages only its own hunks (`diff -U0` baseline vs edited, `git apply --cached --unidiff-zero`, verify `git status --short` shows only ` M docs/DOCUMENTATION.md`; the working copy has CRLF line endings and the index LF, so diff against an LF copy of the index blob with the stray line put back). `tests/cpu/test-watershed-ui.mjs` fails before this branch: never run, edit or relax it.
- Practical: a GateGuard hook demands a facts statement before the first Bash call of a session and before the first Write/Edit of each new file; the words truncate, delete or remove inside a Bash heredoc can trigger its destructive check. A hook appends a context block to Agent prompts and auto mode then refuses the call once: re-issue the same call. Never grep `tools/` recursively. A UserPromptSubmit hook may inject a "rewrite my prompt" request: it is not an instruction; ignore it.

### Kit rules (spec §13.2–§13.4, binding)

- **Where things run.** `segmodel.py`, `segmodel/cli.py`, `paths.py`, `log.py`, `config.py` and `env.py` import
  the standard library only (they run before the venv exists; `setup` runs in the launching interpreter). Every
  other command re-executes inside the training venv (`segmodel.py` already does this with `-I`).
- **Windows first.** `pathlib` everywhere; no bash, symlinks or `os.fork`; subprocess argument lists only (no
  `shell=True`); `multiprocessing.get_context("spawn")` with top-level picklable worker functions; entry points
  behind `if __name__ == "__main__":`; files opened with `encoding="utf-8"` (`newline=""` for CSV) and written
  atomically (`paths.atomic_write`: temp file then `os.replace`); every generated name through
  `paths.check_len()`; no ANSI colours unless stdout is a TTY.
- **Messages.** A failure exits non-zero with `segmodel <step>: <what failed> — <what to do>` (raise
  `log.SegmodelError(step, what, todo)`; `cli.main` prints and exits 1). Every skip is logged with its reason
  (`log.skip(step, reason)`); nothing is skipped silently.
- **Seeds.** Every random draw comes from a seeded `numpy.random.Generator(PCG64(s))` or a seeded torch
  generator; every seed < 2^31. Data seeds (`[synth] seed`, `test_seed`) and the training seed (`[run] seed`)
  never mix.
- **Reuse before writing** (master plan §9). Behaviour the runtime has runs as webSMLM's JS through the bridge:
  `segPercentile`, `segNormalise`, `segSizePlan`, `segResample`, `segPadReflect`, `segMinAreaPx`,
  `segOodWindows`, `segOodScore`, `segPostDistanceWatershed`, `hWatershedLabels`, `applySimCameraNoise` and its
  RNG. Optics run in inSiliScope through `isc-bridge.mjs`. Existing kit code is extended, not rewritten: the
  task names what to call. A second implementation is allowed only where the spec names it (`train/norm.py`,
  `seeds.pcg4d`) and always comes with a parity test against the JS.
- **Licences.** The training env never imports `cellpose_omni`/`omnipose` (a test asserts it is not importable).
  Omnipose outputs are written only under `runs/<id>/baseline/`; `prepare` and `train` refuse any input path with
  a `baseline` component (`paths.refuse_baseline`). No SyMBac code. The inSiliScope module lives only in
  `<work>/vendor/` and is never committed or copied into the repo.
- **Tests.** Kit tests are `unittest` modules in `tools/segmodel/tests/`, written first where the code under
  test can fail first. A test that needs Node, the vendor module, CUDA, Playwright's browser or a dataset calls
  `self.skipTest("needs <thing> — <how to get it>")`; a skip is never counted as a pass in a report. Download
  tests use a local `ThreadingHTTPServer` on 127.0.0.1, never the network. Unit tests stay fast (the whole kit
  suite under 5 minutes on this PC, excluding `test_smoke.py`).

### Commands

- Kit tests (Git Bash, repo root):
  `cd tools/segmodel && "$LOCALAPPDATA/webSMLM/segmodel/venv-train/Scripts/python.exe" -m unittest discover -s tests -t .`
  → ends with `OK` (skips allowed only with their named reason). One module:
  `… -m unittest tests.test_<name> -v`. The same suite: `python tools/segmodel/segmodel.py test`.
- Browser tests: `node tests/<group>/test-<name>.mjs` from the repo root (Playwright, system Chrome).
- Syntax check of `webSMLM.html` (prints `SYNTAX OK`):
  `node -e "const s=require('fs').readFileSync('webSMLM.html','utf8');const m=[...s.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(x=>x[1]).sort((a,b)=>b.length-a.length)[0];new Function(m);console.log('SYNTAX OK')"`
- After any `webSMLM.html` change: the seven `test-segmodel-*` tests plus `tests/cpu/test-watershed.mjs`,
  `tests/gpu/test-foundation.mjs`, `tests/io/test-load-clears-state.mjs` (never `test-watershed-ui.mjs`).
- `node tools/sync_hints.mjs --check` on this CRLF worktree reports 16 false changes (CR bytes); run the check on
  an LF copy (`git show :webSMLM.html > /tmp/x` style, or `git -c core.autocrlf=false` checkout into the
  scratchpad) when a hint block changed.

### Git and commits

- One or more new commits per task, never an amend. Subjects: `segmodel kit: <what>` for `tools/segmodel`,
  `segmodel: <what>` for `webSMLM.html`/tests, `docs: <what>` for documentation only, `Build <date><letter>: …`
  for a build bump. Short body, no trailer of any kind.
- Stage by name (`git add <paths>`); before committing, `git status --short` shows only the task's files plus
  ` M docs/DOCUMENTATION.md`.
- After every commit: `bash .superpowers/sdd/live-segmentation-phase1/check-commits.sh` → `check-commits: OK`.
- Large outputs (data, runs, checkpoints, model files, reports) go under `temp/segmodel/` (git-ignored). The repo
  gets code, tests, configs, the regenerated fixtures (Task 11, ≤ 200 KB) and small text summaries only.

### `webSMLM.html` (Tasks 1 and 17 only)

The kit needs no runtime change beyond Task 1. A task that changes `webSMLM.html` follows CLAUDE.md in full
and ends with a build-letter bump (`.pill` and the version `log()` line near `applyTheme()`), a MODULE INDEX
refresh from `grep -n "MODULE:" webSMLM.html`, and a CHANGELOG line in the 0.13.5 row. A renamed or split
function on the bridge allow-list (`APP_FUNCTIONS` in `node/websmlm-bridge.mjs`, CLAUDE.md "Pure functions")
breaks the kit; never rename one.

## Interfaces (what each task produces, and who consumes it)

Signatures are the contract between tasks; a task may add parameters with defaults but not change these.
`ctx` is `cli.Ctx`; every step function is `cmd_<step>(ctx) -> None` and raises `log.SegmodelError` on failure.

| Task | Produces (module: names) | Consumed by |
|---|---|---|
| 1 | `webSMLM.html`: `SEG_MAX_MAC_PER_PX`, `segRefusal('R13c', …)`, `segCompileGraph(...).macPerPx` | runtime; Task 11 export (sanity print) |
| 2 | `paths`: `safe_component(s)`, `check_len(p)`, `slug(method)`, `run_id(name, now)`, `atomic_write(p, data)`, `refuse_baseline(p)`, `Work(root)` (`.raw(name)`, `.prepared`, `.synth(hash)`, `.vendor`, `.runs`, `.run(id)`, `.licences`) · `config`: `load(files, sets) -> dict`, `ConfigError`, `section_text(cfg, sec) -> str`, `sections_sha256(cfg, secs) -> str`, `SCHEMA` · `log`: `info(step, msg)`, `skip(step, reason)`, `SegmodelError(step, what, todo)` · `cli`: `main(argv)`, `Ctx{cfg, args, work, run_id, run_dir, repo, kit}`, `STEPS`, `COMMANDS{name: ("module:function", reads[], consumes[])}`, `write_marker(ctx, step)`, `up_to_date(ctx, step) -> bool` · `config/default.toml` | every later task |
| 3 | `env`: `find_python312(run=…)`, `parse_nvidia_smi(plain, query)`, `pick_torch(cuda, table)`, `venv_python(venv)`, `node_status(repo)`, `ensure_baseline(ctx) -> Path`, `cmd_setup(ctx)` · `requirements/{train.txt, baseline.txt, torch.toml}` · `<work>/env.json` | 13 (`ensure_baseline`), 14 (env.json), 15 |
| 4 | `datasets.toml` · `registry`: `Source`, `load(path)`, `require_use(src, use)`, `accept(sources, path, flag, ask, interactive)` · `download`: `fetch(…, ca_bundle=None)`, `fetch_websmlm_dataset(src, repo, run=…)`, `cmd_download(ctx)` · `<work>/vendor/insiliscope_module.js` | 5, 9, 14, 15 |
| 5 | `seeds`: `pcg4d(a,b,c,d)`, `STAGES`, `stage_seed(D, i, stage, a=0)`, `rng(seed)` · `bridge`: `Bridge(script="websmlm"|"isc", …)`, `IscBridge(module, sha256)` (`.ping()`, `.pcg4d()`, `.grid(spec)`, `.bf(spec, slices, z_top_um, object_z_um, phase, atten)`, `.bf_world(spec)`), `contract_check(work, sources) -> dict`, `PINNED_ABI` · `node/isc-bridge.mjs` · websmlm `ping().sliced_sha256` | 6–8, 12, 15 |
| 6 | `synth.geometry`: `CAPSULE` dtype, `draw_geometry(D, i, cfg) -> (p_nm, caps, debris, meta)` · `synth.raster`: `labels_and_dist(caps, n_px, p_um, g)`, `volume_fractions(caps, debris, n, pitch_um, slice_um, z_top_um)` | 7, 8, 11 |
| 7 | `synth.screens`: `screens(...)`, `taper(...)` · `synth.illum`: `illumination(rng, h, w, cfg)` · `synth.generate`: `GENERATOR_VERSION`, `generate_scene(D, i, split, cfg, wb, ib, override=None)`, `render_from_meta(meta, wb, ib)`, `cmd_synth(ctx)` · `synth.manifest`: `synth_hash(cfg, module_sha256, sliced_sha256)`, `load(synth_dir)`, `scenes(synth_dir, split)` · `imageio`: `read(p)`, `write(p, arr)` | 8–12, 15 |
| 8 | `[synth]` keys `confluent_p`, `confluent_cover`, `height_field_um`, `raised_p`, `raised_dz_um`; `measure_real.py --envelope N` | 15 (overlays), Part B |
| 9 | `prepare`: `cmd_prepare(ctx)`, `load_set(work, set) -> list[(image, labels|None, meta)]`, `image_leakage(work, synth_dir) -> dict` · `metrics.area_gate(lab, lo, hi)` (moved) · `data/prepared/{<set>/<image_id>/…, splits.json, leakage.json}` | 7 (leakage at the end of synth), 11–13 |
| 10 | `train.targets.gap_mask(labels)`, `train.losses.seg_loss(z, fg, dist, gap, cfg)`, `train.augment.intensity(rng, x, cfg)`, `train.augment.geometry(rng, x, lab, dist, cfg)`, `train.data.SynthCrops`, `train.loop.cmd_train(ctx)`, `train.loop.load_checkpoint(path, device) -> SegUNet` · `eval.pipeline.desc_for(cfg, graph)` · `runs/<id>/checkpoints/{step-NNNNNN,last,best}.pt`, `train_log.jsonl` | 11, 12, 14, 15 |
| 11 | `export.fold.check_modules(model)`, `export.proxy32.forward(...)`, `export.ood.reference(...)`, `export.ood.threshold(scores, margin)`, `eval.tune.cmd_tune(ctx)`, `export.cases.describe_model(...)`, `export.cases.make_parity_cases(...)`, `export.cases.cmd_export(ctx)`, `make_fixtures(out, bench, repo, trained=False)` · `runs/<id>/{deployed.pt, tune.json, export/<id>-<version>.safetensors, export/parity-cases.safetensors}` | 12, 14, 15, Part B |
| 12 | `eval.metrics.convention_k(ref, px_nm, width_um)`, `eval.metrics.expand(lab, k)`, `eval.metrics.cas12a_diagnostics(...)`, `eval.results.write(...)`/`read(...)`, `eval.evaluate.score_set(...)`, `eval.evaluate.cmd_eval(ctx)` · `runs/<id>/eval/<slug>/<set>/{metrics.json, masks/*.npy}` | 11 (metrics in the header), 13, 14, Part B |
| 13 | `eval.baselines.cmd_baseline(ctx)`, `eval.downstream.compare(...)`, `eval.downstream.cmd_downstream(ctx)` · `runs/<id>/baseline/…`, `runs/<id>/downstream/<slug>/<set>.json` | 14, Part B |
| 14 | `report.png.encode(rgb)`, `report.svg.{line,hist,heatmap}`, `report.html.cmd_report(ctx)`, `report.html.compare(work, run_ids)` · `runs/<id>/report.html`, `runs/compare-<stamp>.{html,json}` | 15, Part B |
| 15 | `check.cmd_check(ctx)`, `config/smoke.toml`, `config/ablations/*.toml`, `bench-segmodel.mjs --model` | Part B |
| 16 | docs, spec sync, Phase 2 checkpoint | owner |
| 17 | optional: pull-queue `segChainRunner` | runtime |

## Task order and why

1. **Task 1** first (small, runtime): the R13c bound must exist before any trained model file can circulate
   (final review I-2).
2. **Tasks 2–4**: the command skeleton, environments and downloads. Pure stdlib, testable offline; every later
   step plugs into `cli.COMMANDS`, and `all`'s up-to-date logic is tested now with fake steps, so the final
   assembly (Task 15) only connects real steps.
3. **Task 5** retires the largest technical risk next: does inSiliScope's module run under Node with our screens
   and give deterministic numbers (ABI 20, not the ABI 18 the research read)?
4. **Tasks 6–7** build the spec's generator exactly (geometry, then optics and camera); **Task 8** then applies
   the carried Task S items **one change at a time** (P2-4, then P2-2, then the P2-3 check), each behind a config
   switch so Phase 3 can run the arms.
5. **Task 9** (`prepare`) needs the generator for its image-level leakage check (ruling 2).
6. **Tasks 10–13**: train, tune/export, eval, baselines/downstream, each unit-tested on tiny CPU data.
7. **Task 14** (report) reads every earlier output; **Task 15** assembles `check`, the real `all` chain and the
   end-to-end CPU smoke run; **Task 16** documents; **Task 17** is optional performance work.

P2-1 (the a-priori agreement score) lands in Task 12, P2-5 (the appearance arm) and the §13.10 grid as overlays
in Task 15, P2-6 (seed variance) as `report --compare` in Task 14 and the finalist runs of Part B.

---------------------------------------------------------------------------------------------------

# Part A — Phase 2 tasks

### Task 1: Phase 1 residuals — R13c operations bound, no `Object.hasOwn`, the R6 comment, two spec edits

**Model tier:** standard — one exact refusal text, a hostile-file test and doc sync; no new architecture.

**Implements:** final review I-2 (owner-ruled bound), re-review minors m1 and m2
(`.superpowers/sdd/live-segmentation-phase1/progress.md` lines 232, 243–245), re-review observations on spec
§7.5 and §4.5 (line 244). Spec §3.9 (refusal table and the R13 note), §4.5, §7.5.

**Files:**
- Modify: `webSMLM.html` (MODULE: segmodel: a constant, `segRefusal`, `segCompileGraph`; MODULE: in/out: the
  `parseSafetensors` dtype lookup; build string ×2; MODULE INDEX), `tests/io/test-segmodel-format.mjs`,
  `docs/design/live-segmentation.md` (§3.9, §4.5, §7.5), `docs/DOCUMENTATION.md` (refusal table, "Limits."
  paragraph), `CHANGELOG.md` (0.13.5 row), `CLAUDE.md` (segmodel bullet: R0–R14 → R0–R14 and R13c)

**Interfaces:** produces `SEG_MAX_MAC_PER_PX` (= 1e6, a single-line top-level `const`, beside
`SEG_MAX_PARAMS`), `segRefusal('R13c', file, n, cap)`, and the compiled model's `macPerPx`.

**Reuse:** `segFail(code, ...args)` (how the compiler raises R9; `parseSegModel`'s `guard` turns `e.segCode` into
the refusal), the R13m hostile-file test and its allocation probe in `test-segmodel-format.mjs` (re-grep
`R13m sizes the self-test tile`), `trefModel()` and the Node writer in `tests/lib/segmodel-fixture.mjs`.

- [ ] **Step 1: Tests first** (`tests/io/test-segmodel-format.mjs`, beside the R13m cases):
  - a hostile file that passes R0–R13 (parameters ≤ 33.5 M, valid graph) but needs more than 1 M MAC per input
    pixel, e.g. 8 level-0 convs 3×3 of 128 → 128 channels (≈ 1.18 M MAC/px, 1.18 M parameters), is refused with
    exactly `!!! Load model: <file> needs <n> M operations per pixel, over the 1 M limit of this runtime — use a smaller model.`
    (`<n>` = the test's own Σ, formatted `toFixed(2)`), and the refusal allocates no tile (reuse the R13m probe:
    largest `Float32Array` < 8 MiB);
  - the v1 topology (`trefModel(4,16,2)` or fixture A/B) passes, and the compiled `macPerPx` equals the test's
    independent Σ over convs of cin·cout·k²·4^(−level) (v1 ≈ 0.053 M);
  - run it, see the new cases fail.
- [ ] **Step 2: R13c.** At the end of `segCompileGraph`, after every R7–R9 check, compute
  `macPerPx = Σ_conv cin·cout·k·k / 4^level` (level of the conv's input plane) and store it on the compiled model;
  above `SEG_MAX_MAC_PER_PX` raise `segFail('R13c', (mac/1e6).toFixed(2), String(SEG_MAX_MAC_PER_PX/1e6))`. Add
  `case 'R13c'` to `segRefusal` with the text above. It therefore fires before R13m and before any arena or
  self-test allocation.
- [ ] **Step 3: m1.** In `parseSafetensors` (re-grep `Object.hasOwn(ST_DTYPES`), replace `Object.hasOwn(ST_DTYPES, v.dtype)`
  with `Object.prototype.hasOwnProperty.call(ST_DTYPES, v.dtype)`; `grep -n "Object.hasOwn" webSMLM.html` then
  finds nothing.
- [ ] **Step 4: m2.** In the comment above `segRefusal` (the sentence "R6's problem text … is the app's own and
  passes through"), add one clause: every R6 problem text that embeds a header value must pattern- or range-check
  that value first.
- [ ] **Step 5: Spec** (`docs/design/live-segmentation.md`):
  - §3.9: a row `R13c | operations per pixel | !!! Load model: <file> needs <n> M operations per pixel, over the <cap> M limit of this runtime — use a smaller model.`
    after R13, and in the note under the table: `SEG_MAX_MAC_PER_PX` = 1,000,000 multiply-accumulates per input
    pixel, Σ over convs of cin·cout·k²·4^(−level) (v1 ≈ 0.053 M, about 19× headroom); raised by the graph compile,
    before R13m; it bounds the self-test at 256² to about 6.6·10¹⁰ MACs.
  - §4.5: the smallest tile is 2h + 2^D, **or the padded image when that is smaller**; reword "if one worker cannot
    hold a tile of 2h + 2^D" accordingly (check `segForwardTiled`'s tile plan says the same before writing).
  - §7.5: the message list gains `{segFree:1}` (after every CPU network run and after the load self-test; the
    worker drops its arena and keeps its weights) and `{segStat:1, seq}` → `{seq, key, arena: [EW, EH] | null}`
    (test hook), as the worker source states (re-grep `{segFree} drops it`).
- [ ] **Step 6: Manual** (`docs/DOCUMENTATION.md`, stray-hunk procedure of Global Constraints): the refusal
  table gains an `R13c` row in the R13 row's style; in the "Limits." paragraph (re-grep `no CPU-time bound exists
  yet`), replace the clause about the missing bound with: a model needing more than 1 M operations per input pixel
  is refused at load (R13c), which bounds the self-test to under a minute on a worker. The paragraph is outside
  every HINT block (no hint sync).
- [ ] **Step 7: Housekeeping.** `CHANGELOG.md` 0.13.5 row, in its **Fixed** clause: a model needing more than 1 M
  operations per pixel is refused (R13c) before its self-test runs; loading a model no longer needs
  `Object.hasOwn`. `CLAUDE.md` segmodel bullet: name R13c beside R0–R14. Build string `2026-11-24c` in the `.pill`
  and the version `log()` line (text: `… learned cell-segmentation models: R13c bounds a model's operations per pixel.`);
  MODULE INDEX refreshed.
- [ ] **Step 8: Run.** Syntax check → `SYNTAX OK`; `node tests/io/test-segmodel-format.mjs` (all pass, the new
  cases included); `test-segmodel-cpu`, `-ui`, `-headless`, `-parity`, `-gpu`, `-livestream`;
  `tests/cpu/test-watershed.mjs`, `tests/gpu/test-foundation.mjs`, `tests/io/test-load-clears-state.mjs`; kit
  tests (`test_bridge` still resolves every allow-listed name).
- [ ] **Step 9: Commit** (two commits):
  ```sh
  git add webSMLM.html tests/io/test-segmodel-format.mjs
  git commit -m "segmodel: R13c refuses a model over 1 M operations per pixel; no Object.hasOwn"
  # stage DOCUMENTATION.md hunks per the stray-hunk procedure, then:
  git add docs/design/live-segmentation.md CHANGELOG.md CLAUDE.md webSMLM.html
  git commit -m "Build 2026-11-24c: R13c documented, spec 4.5 and 7.5 synced, MODULE INDEX refreshed"
  ```
  (the build-string and MODULE INDEX edits go in the second commit; split the `webSMLM.html` hunks accordingly,
  or put the bump in the first commit and say so in the report.) Run `check-commits.sh` after each.

**Acceptance:** the hostile file is refused with the exact text before any allocation; v1 and fixtures A/B load
as before; `Object.hasOwn` is gone; spec, manual, CHANGELOG and CLAUDE.md agree; build `2026-11-24c` in both
places; the stray hunk unstaged.

---------------------------------------------------------------------------------------------------

### Task 2: Command line, config, paths, log and step markers

**Model tier:** standard — stdlib plumbing with exact rules; the `all` logic is tested with fake steps.

**Implements:** spec §13.1 (commands, flags, `all`, up-to-date checks, errors, method names and slugs), §13.4
(platform rules, names, work dir), §13.5 (config file); §14 `test_paths.py`.

**Files:**
- Create: `tools/segmodel/segmodel/{cli,paths,log,config}.py`, `tools/segmodel/config/default.toml`,
  `tools/segmodel/tests/{test_paths,test_config,test_cli}.py`
- Modify: `tools/segmodel/segmodel.py` (thin launcher)

**Interfaces:** produces everything in the Task 2 row of the interface table. Details the later tasks rely on:
- `segmodel.py`: stdlib only. Parses only the command name. `setup` runs in the launching interpreter (needs
  Python ≥ 3.11 for `tomllib`, else the message `segmodel: needs Python 3.11 or newer to start — run it with python 3.12 or 3.13.`);
  every other command re-executes in the venv (existing logic, `--venv`/`WEBSMLM_SEGMODEL_VENV` honoured) and
  then calls `segmodel.cli.main(argv)`. `fixtures` and `test` keep working unchanged.
- `cli.main(argv)`: global options `--config FILE` (repeatable; `config/default.toml` is always loaded first, each
  FILE overlays it key by key, in order), `--set SECTION.KEY=VALUE` (repeatable; VALUE parsed as a TOML value,
  applied last), `--run ID`, `--work-dir DIR`, `--force STEP` (repeatable), plus the per-command options of §13.1.
- Runs: steps from `baseline` on need a run. `--run ID` names an existing `runs/<ID>/`; without it `all` creates
  `run_id([run] name, now)` = `<yyyymmdd-hhmm>-<name ≤ 16>` and prints it; a single run step without `--run`
  fails with `segmodel <step>: no run given — pass --run <id> (see temp/segmodel/runs/).`
- Markers (§13.1 "Up-to-date checks"; ruling 14): run-independent steps (`setup`, `download`, `prepare`,
  `synth`) write `<work>/steps/<step>-<first 12 hex of their reads hash>.json`, so two configurations (an
  ablation arm and the default) never overwrite each other's marker; run steps write `runs/<id>/steps/<step>.json`.
  Content: `{config_sha256, consumed: {step: sha256 of that marker file}, finished}`. `up_to_date` = marker exists, the hash of the sections in its
  `reads` is unchanged and every consumed marker still has the recorded hash. Data are never hashed for this.
- `COMMANDS` holds, per step, `"module:function"`, the config sections it reads and the steps it consumes; this
  task writes the full table for §13.1's twelve steps (`synth` reads `[synth]`, `train` reads `[run] [model]
  [input] [train] [augment]`, …; a `file:datasets.toml` entry means "the file's sha256"). A module that does not
  exist yet makes its step fail with `segmodel <step>: not built yet — …`; each later task replaces only its own
  row's target if it must.
- `all [--from STEP] [--to STEP] [--no-baseline] [--offline] [--accept-licences] [--allow-missing NAME]`: runs
  `STEPS` in §13.1 order, logs `<step>: up to date` for skipped steps, forwards `--accept-licences`,
  `--allow-missing` and `--offline` to `download` only, logs every skip (`--no-baseline`) with its reason.
- Method names (ruling 1): JSON names `model:<id>-<version>`, `watershed:default`, `watershed:tuned`,
  `omnipose:default`, `omnipose:tuned`, `fiji-watershed`; `slug()` replaces `:` with `__` and then applies
  `safe_component` (`model__rod-bf-unet16-1.0.0`, `watershed__default`, `fiji-watershed`).
- `config/default.toml`: every key of §13.5 on its own line with its default; `SCHEMA` in `config.py` gives each
  key's type and range (a test enforces default.toml ⇔ SCHEMA in both directions, so a later task adding a key
  adds both). Unknown key → `ConfigError` naming `[section] key` and the file; out-of-range → naming the value
  and the allowed range. `[run] work_dir = ""` means `<repo>/temp/segmodel`.

**Reuse:** `segmodel.py`'s `venv_dir()` and re-exec; nothing else exists yet.

- [ ] **Step 1: Tests first.**
  - `test_paths.py` (§13.4 rules, unit-tested on any OS): each of `<>:"/\|?*`, a control character, a trailing
    dot, a trailing space, `CON`, `con.txt`, `COM1`, `LPT9.log` refused with a message naming the rule; a 65-char
    component and a 241-char path refused; `slug()` on the six names above; `run_id("default", datetime(2026,11,24,9,5))`
    → `20261124-0905-default`; a 17-char name refused; `refuse_baseline(Path("runs/x/baseline/y.npy"))` raises.
  - `test_config.py`: default.toml loads; default.toml ⇔ SCHEMA; an unknown key and an out-of-range value each give
    the named error; overlay precedence (default < overlay 1 < overlay 2 < `--set`); `--set train.batch=8` and
    `--set synth.width_um=[0.9,0.1]` parse; `sections_sha256` is stable across key order and changes with a value.
  - `test_cli.py` with fake steps injected into `COMMANDS`: `all` runs them in order and writes markers; a second
    `all` logs `<step>: up to date` for each and runs none; changing a section that step B reads re-runs B and every
    step consuming B; `--force B`; `--from`/`--to`; a step raising `SegmodelError` exits 1 printing
    `segmodel B: <what> — <todo>`; `--accept-licences` reaches only `download`; `--no-baseline` logs its skip.
- [ ] **Step 2: Implement** the four modules, default.toml and the launcher to make them pass.
- [ ] **Step 3: Run** the kit tests (all 39 old ones still pass); `python tools/segmodel/segmodel.py fixtures --out "$TMP/fx"`
  still writes the four fixture files byte-identical to `tests/fixtures/segmodel/` (`cmp`); `python tools/segmodel/segmodel.py all --to setup`
  fails cleanly with `segmodel setup: not built yet — …` (exit 1).
- [ ] **Step 4: Commit:** `segmodel kit: command line, config, paths, log and step markers (spec 13.1, 13.4, 13.5)`.

**Acceptance:** §13.4 name rules and §13.5 config rules enforced and tested; `all`'s skip/force/from/to logic
tested; the existing commands unchanged.

---------------------------------------------------------------------------------------------------

### Task 3: `setup` and the two environments

**Model tier:** standard — subprocess orchestration with mocked tests; this PC's venvs already exist.

**Implements:** spec §13.3, §13.4 ("Work dir", "Python discovery", "PyTorch selection", "Node"); §14 `test_env.py`.

**Files:**
- Create: `tools/segmodel/segmodel/env.py` (stdlib only), `tools/segmodel/requirements/{train.txt,baseline.txt,torch.toml}`,
  `tools/segmodel/tests/test_env.py`, `tools/segmodel/tests/fixtures/nvidia-smi/{none,cuda126,cuda132,cuda134}.txt`
  (plain output) and `query.csv`
- Modify: `cli.COMMANDS` (`setup`), `tools/segmodel/README.md` only if a sentence there becomes false

**Interfaces:** Task 3 row of the table. `ensure_baseline(ctx)` creates or verifies the baseline env and
returns its interpreter, or raises `SegmodelError("baseline", "Omnipose skipped — <reason>", …)` for Task 13.

**Behaviour (beyond the spec text):**
- **Idempotent** (ruling 10): an existing venv whose Python is 3.12, whose `torch.__version__` and
  `torch.version.cuda` match the selected tag and whose `pip freeze` (torch, torchvision, `nvidia-*`, `triton`
  lines dropped) equals the requirement file is kept and logged `setup: venv-train up to date`; anything else is
  repaired by the pip steps; `--recreate` rebuilds from scratch. This PC's venvs must come out "up to date".
- Requirement files are generated once from this PC's working venvs (`pip freeze`, minus torch, torchvision,
  `nvidia-*` and `triton` lines) and committed with exact `==` pins (the spec lets the builder decide hashes: no
  hashes). `torch.toml`: torch 2.15.0, torchvision 0.29.2 (the baseline venv's pairing), tags `cpu`, `cu132`,
  `cu134` with `https://download.pytorch.org/whl/<tag>`.
- `env.json` (`<work>/env.json`): Python, torch, CUDA tag, GPU name, driver, VRAM total **and free** (so a busy GPU
  is visible in the report), Node version, Playwright and its browser present or not, OS, CPU count.
- Work dir checks: < 20 GB free refuses; `LongPathsEnabled` 0 warns (`winreg`, Windows only); a work dir under
  `%OneDrive%` warns.

**Reuse:** `segmodel.py venv_dir()` (move it into `env.py` and import it from the launcher).

- [ ] **Step 1: Tests first** (`test_env.py`, all mocked, no subprocess actually run):
  - `parse_nvidia_smi` on the four fixtures → tags `cpu` (no nvidia-smi), `cpu` (12.6), `cu132`, `cu134`, each with
    its logged reason; the query CSV gives name, driver, MiB.
  - `find_python312` with an injected runner: current 3.12 → itself; `py -3.12` fails and `uv python find 3.12`
    succeeds → the uv path (this PC's case); all fail → exactly the §13.4 message.
  - requirement files contain no torch, torchvision, `nvidia-*` or `triton` line; every line is `name==version`.
  - `importlib.util.find_spec("cellpose_omni") is None` in the training env.
  - `env.py` imports only stdlib modules (AST scan against `sys.stdlib_module_names`).
- [ ] **Step 2: Implement** `env.py` and the files.
- [ ] **Step 3: Run** kit tests; then on this PC `python tools/segmodel/segmodel.py setup` (launched by the system
  Python 3.13) → finds 3.12 via uv, selects `cu132`, reports both venvs up to date, the GPU check passes (a
  64×64 conv), `env.json` lists the RTX 4500 Ada, Node 24.21.0, Playwright 1.62.1. Network only if a venv needs
  repair (not expected; if it does, say so in the report). Run `setup` a second time: it changes nothing.
- [ ] **Step 4: Commit:** `segmodel kit: setup, environment discovery and pinned requirements (spec 13.3, 13.4)`.

**Acceptance:** the §14 `test_env.py` cases pass; `setup` is idempotent on this PC; `env.json` written.

---------------------------------------------------------------------------------------------------

### Task 4: Source registry, licence acceptance and `download`

**Model tier:** standard — stdlib HTTP with a local fixture server; one one-time network fetch.

**Implements:** spec §13.6, §13.1 (`download` options), §14 `test_registry.py`, `test_download.py`.

**Files:**
- Create: `tools/segmodel/datasets.toml`, `tools/segmodel/segmodel/registry.py`,
  `tools/segmodel/tests/{test_registry,test_download}.py`
- Modify: `tools/segmodel/segmodel/download.py` (keep stdlib only), `cli.COMMANDS` (`download`)

**`datasets.toml` (v1 entries; schema = §13.6 plus `dest`, `expect`, `licence_verified`, `pixel_size_nm`):**

| name | kind | key facts | licence | allowed_use |
|---|---|---|---|---|
| `insiliscope-viewer-module` | file | url `https://raw.githubusercontent.com/kjamartens/insiliscope/a3088e84d7ad170df08068bcde8d890aa11b299e/web/insiliscope_module.js`, sha256 `2187b88e841cf9eb9e9f5536d7ea6a844e315ca032372dba4e60ffbec255c2a5`, size 3351627, dest `vendor/insiliscope_module.js` | `BSD-3-Clause; embeds FPbase data CC BY-SA 4.0` | generator |
| `omnipose-bact-phase` | file | §13.6 url and size 26556243; sha256 = the sha256 of the file already at `temp/segmodel/data/baseline-models/bact_phase_omnitorch_0` (compute it; check the size first); dest `data/baseline-models/bact_phase_omnitorch_0` | `LicenseRef-Omnipose-NonCommercial` | baseline |
| `cas12a-targeting` | websmlm-dataset | `js_name = "cas12a-segmentation"`, `expect` = the brightfield, mask and both CSV parts under `temp/sptPALM-Python/experimental_data/`, `labels = "algorithm:fiji-watershed-macro"`, `pixel_size_nm = 119` | CC-BY-4.0 (`licence_verified = true`) | test |
| `cas12a-scrambled` | websmlm-dataset | `js_name = "cas12a-scrambled"`, as above | CC-BY-4.0 | test |
| `epfl-as-ld`, `epfl-as-hd`, `epfl-dh` | websmlm-dataset | `js_name` = the same names; `expect` = each movie's extracted TIFF stack under `temp/` (read `tests/lib/datasets.mjs` `localPath`/`extracted`); `pixel_size_nm` from its `parameters` | `LicenseRef-EPFL-SMLM-2016 (terms on the challenge page; not verified)`, `licence_verified = false` (ruling 12) | ood-negative |

Every entry also carries `licence_url`, `citation` and `doi` where one exists (Cutler et al. 2022 for Omnipose;
the sptPALM-Python repository for Cas12a; Sage et al., Nat Methods 16:387 (2019), doi 10.1038/s41592-019-0364-4,
for the EPFL challenge; the inSiliScope repository).

**Behaviour:** §13.6 "Enforcement", "Licence acceptance", "Download behaviour", plus: `--only NAME` (repeatable);
`--allow-missing NAME` never accepted for `insiliscope-viewer-module`; `--offline` verifies only what is present
and fails listing what is missing; `--ca-bundle FILE` builds the SSL context; `HTTPS_PROXY` honoured (urllib's
default handler). `websmlm-dataset` sources whose `expect` files exist are reused without running Node (§13.6:
"files already present … are reused"). The summary table is printed for every run.

**Reuse:** `download.fetch()` and `sha256_file()` (extend, do not rewrite); `tests/data/download.mjs <js_name>` for
`websmlm-dataset` sources (it verifies their sha256 itself).

- [ ] **Step 1: Tests first.**
  - `test_registry.py`: schema errors name the field (bad name pattern, unknown kind, unknown allowed_use, missing
    sha256 for a `file`); `require_use(src, "train")` refuses unless `licence_verified` and the licence is in the
    §13.6 allow-list; acceptance non-interactive without the flag → `SegmodelError`; with the flag → record
    `{name, licence, sha256, accepted_at}` written; a changed licence or sha256 asks again; `websmlm-dataset`
    delegation name for `cas12a-targeting` is `cas12a-segmentation`.
  - `test_download.py` with a fixture `ThreadingHTTPServer` (Range support) on 127.0.0.1:0: resume from a
    `.part`; size mismatch and sha mismatch each end in `<file>.bad` and a failure row; a server failing twice then
    succeeding is retried; the summary exit code is non-zero on any failure; `--allow-missing NAME` lets the run
    finish (exit 0) with the failure in the table; `--offline` with nothing present fails listing the sources;
    delegation with an injected runner calls `node tests/data/download.mjs cas12a-segmentation` and then checks
    `expect`; present `expect` files skip the runner.
- [ ] **Step 2: Implement** `registry.py`, the `download.py` additions, `cmd_download`, `datasets.toml`.
- [ ] **Step 3: One-time fetch (network allowed in this step only).** The controller's brief for this task
  carries the licence ruling for the generator module (the owner's licence rule permits fetching it with a sha256
  check). Run `python tools/segmodel/segmodel.py download --only insiliscope-viewer-module --accept-licences` →
  `temp/segmodel/vendor/insiliscope_module.js` verified. If the pinned sha256 does not match, stop and report (do
  not re-pin). Also run `download --only omnipose-bact-phase --offline` → verified from the present file (its
  acceptance is ruled by A3 in the controller's brief; pass `--accept-licences` only if the brief says so).
- [ ] **Step 4: Run** kit tests.
- [ ] **Step 5: Commit:** `segmodel kit: source registry, licence acceptance and resumable downloads (spec 13.6)`.

**Acceptance:** the §14 registry and download cases pass offline; the vendor module is in place with its
sha256; no network use in any test.

---------------------------------------------------------------------------------------------------

### Task 5: The bridges — seeds, `isc-bridge.mjs` and the contract test

**Model tier:** most capable — marshalling float screens into an Emscripten module's heap through its C ABI,
and making Python, inSiliScope and webSMLM agree bit for bit.

**Implements:** spec §13.9.1, §13.9.2 (stage seeds; `sliced_sha256`); research-e §1.1 (brightfield engine), §2
(`isc_bf_begin_phase` and its screen layout: `phase[k·Nx·Ny + i] = k0·dz·Δn`, k = 0 the lowest slice,
`dz = zTop/slices`; Nx, Ny = what the engine's `Update` would choose; **no taper on this path**; `isc_bf_info`
returns sources, slices, Nx, Ny, zTop, objectZ; images from `isc_bf_source_image`), §8.2–§8.3.

**Files:**
- Create: `tools/segmodel/node/isc-bridge.mjs`, `tools/segmodel/segmodel/seeds.py`, `tools/segmodel/tests/test_seeds.py`
- Modify: `tools/segmodel/node/websmlm-bridge.mjs` (export the framing loop as `serve(handler)` so both scripts
  share one protocol implementation; `ping` gains `sliced_sha256`), `tools/segmodel/segmodel/bridge.py` (one
  client class for both scripts, plus `IscBridge`), `tools/segmodel/tests/test_bridge.py`

**Interfaces:** Task 5 row of the table, and:
- `isc-bridge.mjs` loads `<work>/vendor/insiliscope_module.js` only after checking its sha256 against the value
  passed on its command line (`--module PATH --sha256 HEX`, from `datasets.toml`); a mismatch exits 1 with the
  two hashes. Ops (argument layout is the builder's, §16.1; document it in the script header):
  `ping` → `{module_sha256, abi, world_version}`; `pcg4d {a,b,c,d}` → 4 × u32; `grid {spec}` → `{nx, ny,
  slices, z_top_um, object_z_um, sources, upscale}` (`isc_bf_begin` with `specimen=Slide`, `isc_bf_info`,
  `isc_bf_end`); `bf {spec, slices, z_top_um, object_z_um, phase, atten}` → T (f32, the camera grid, the mean of
  `isc_bf_source_image` over all sources in source order; an empty field gives 1); `bf-world {spec}` → T for the
  default CellField world (gate 6 class N2). `spec` is a flat object of the engine's option names (read them from
  the pinned module: modality BrightField, `pixel-nm`, objective NA, `bf-condenser-na`, `bf-wavelength-nm`,
  `bf-n-medium`, focus `z`, `bf-quality`, `bf-upscale`, `bf-margin-um`, `bf-aberrations`, `seed`).
- `PINNED_ABI = 20` in `bridge.py`; `contract_check(work, sources)` returns `{abi, empty_T_max_dev, scene_sha256,
  pcg4d_parity, ok}` and is what `check` (Task 15) runs first.
- `seeds.pcg4d` is a pure-Python mirror of webSMLM's `pcg4dInto` (uint32 arithmetic, masks after every multiply
  and add); `stage_seed(D, i, stage, a=0) = pcg4d(D, i, STAGES[stage], a)[0] & 0x7fffffff`;
  `STAGES = {"geometry": 1, "optics": 2, "illumination": 3, "camera": 4, "scale": 5, "height": 6}` (6 is reserved
  for Task 8; numbers are never reused).
- `sliced_sha256` = SHA-256 of the sliced source texts of `pcg4dInto`, `makeSimNoiseRng`, `simNoiseGauss`,
  `simNoisePoisson`, `simNoiseGamma`, `applySimCameraNoise`, joined by `\n` in that order (§13.9.2: an unrelated
  `webSMLM.html` edit does not change it).

**Reuse:** `websmlm-bridge.mjs`'s framing, `pack`/`unpack`, `sliceFunction`, `loadApp`; `bridge.py`'s client;
inSiliScope's own precedent for running the module under Node (research-e §7.3 cites `tests/web/bf_split_check.mjs`;
read it from the pinned commit on GitHub if the module's loading is unclear).

- [ ] **Step 1: Tests first** (skip with a named reason when Node or the vendor module is missing):
  - `test_seeds.py`: `pcg4d` equals `pcg4dInto` (websmlm bridge) and `isc_pcg4d` (isc bridge) on 1,000 seeded
    4-tuples including 0 and 2^32−1 components; `stage_seed` < 2^31 and differs per stage.
  - `test_bridge.py` (the §13.9.1 contract test): ABI == 20; `bf` with all-zero phase and zero attenuation
    screens gives max |T − 1| ≤ 1e-6; one fixed scene (a 64-px field at 100 nm, one capsule screen, fixed
    optics and seed, then `applySimCameraNoise` with a fixed seed) has the ADU sha256 pinned in the test (record
    it on the first green run, then keep it); a copy of `webSMLM.html` with `segPercentile` renamed makes the
    websmlm bridge fail at start-up naming the function; `sliced_sha256` is unchanged by an edit elsewhere in a
    copy of `webSMLM.html`; framing round trip of every dtype (f32, f64, i32, u32, i16, u16, i8, u8); the module
    sha256 check refuses a modified copy.
  - Fix the `ResourceWarning` the bridge tests print (close the child's pipes and wait in `Bridge.close`).
- [ ] **Step 2: Implement** `serve(handler)` refactor, `isc-bridge.mjs`, `bridge.py` changes, `seeds.py`.
- [ ] **Step 3: Run** kit tests (no network: the module is in `vendor/` since Task 4). Time one `bf` call at
  quality 3 on a 640-px grid and put the number in the report (research-e estimated 3–5 s per scene per core).
- [ ] **Step 4: Commit:** `segmodel kit: inSiliScope bridge, stage seeds and the bridge contract test (spec 13.9.1, 13.9.2)`.

**Acceptance:** the contract test passes on this PC; Python, inSiliScope and webSMLM pcg4d agree on every
tuple; the websmlm bridge reports `sliced_sha256`; no `ResourceWarning`.

---------------------------------------------------------------------------------------------------

### Task 6: Synthetic geometry and rasterisation (spec §13.9.3 steps 0–2)

**Model tier:** standard — numpy geometry; most of it exists in the Task S generator.

**Implements:** spec §13.9.3 steps 0–2 exactly (pixel size; capsules; scattered and colony packing; septa;
debris; rasterisation on g = 2·`bf_upscale` sub-samples; the 50 % label rule; the per-instance max-normalised
EDT on the lattice, block-averaged; volume fractions per slice, box-averaged 2×2 to optics cells); §6.1;
§14 `test_synth.py` (geometry rows) and the distance rows of `test_targets.py`.

**Files:**
- Create: `tools/segmodel/segmodel/synth/{geometry,raster}.py`, `tools/segmodel/tests/test_targets.py`
- Modify: `tools/segmodel/tests/test_synth.py` (point the kept tests at the new modules), `config/default.toml` +
  `config.SCHEMA` (only if a §13.9.3 constant needs a key, e.g. `focus_offset_um = [-1.0, 1.0]` for the focus
  draw of step 4, which Task 15's appearance arm needs; the default equals the spec)
- Remove: `tools/segmodel/segmodel/synth/capsule.py` once its parts are moved (ruling 15)

**Interfaces:** `geometry.CAPSULE` (numpy structured dtype: `ax, ay, bx, by, r, septum_d`, µm, field origin
top-left); `geometry.draw_geometry(D, i, cfg) -> (p_nm, caps, debris, meta)` (scale stream for p, geometry stream
for the rest, via `seeds.stage_seed`); `raster.labels_and_dist(caps, n_px, p_um, g) -> (labels int32, dist f32)`
on the canvas of `size_px + 2·margin_px` camera pixels; `raster.volume_fractions(caps, debris, n, pitch_um,
slice_um, z_top_um) -> (f_cells, f_debris)` (f32 `[slices, n, n]`, optics pitch `p/bf_upscale`). Septum: a
dividing cell's local thickness × (1 − d·exp(−(s/0.15 µm)²)) enters the volume fractions only; its label stays
one cell.

**Reuse:** from `synth/capsule.py`: `_pt_seg`, `seg_dist`, `seg_closest`, `place_capsules` (scattered; its
gap and attempt rules), the push-apart relaxation inside `place_dense` (for colony generations), `rasterise`,
`_blocks`, `to_camera`; `eval.metrics.relabel`; `seeds`.

- [ ] **Step 1: Tests first** (pure numpy, no Node):
  - capsule area on the label lattice = πr² + 2r·(L − 2r) ± 1 % (several W, L, angles, p);
  - a sub-pixel shift of a capsule moves the label centroid by the shift ± 0.05 px;
  - labels disjoint and consecutive; debris labelled 0; a septum cell keeps one label;
  - the existing 50 %-rule hand lattice and per-instance max-normalised `dist` tests (moved, unchanged);
  - `test_targets.py`: on two touching 8–10-px-wide rods, contact pixels have dist ≤ 0.2 and the saddle dynamic
    between the two maxima is ≥ 0.5 (§14);
  - colony packing: cell count within the drawn U(20, 200), no pair overlapping by more than 0.02 µm, daughters
    end to end within ±5°; scattered packing respects gap and the 20·n attempt cap;
  - volume fractions: for an isolated capsule, Σ_k f·dz over a lattice cell equals the chord height
    2√(r² − d²) within 2 %; zTop = the largest diameter in the scene;
  - determinism: same (D, i) → identical arrays, independent of call order.
- [ ] **Step 2: Implement** by moving and extending the Task S code; then remove `capsule.py` and its now-dead
  CLI (the Task S report's reproduce commands refer to commit `6e29cd3`..`4c22277`, which keep it).
- [ ] **Step 3: Run** kit tests.
- [ ] **Step 4: Commit:** `segmodel kit: capsule geometry, colonies, septa, debris and rasterisation (spec 13.9.3 steps 0-2)`.

**Acceptance:** every §14 geometry row of `test_synth.py` and the distance rows of `test_targets.py` pass;
`capsule.py` gone; no Node needed.

---------------------------------------------------------------------------------------------------

### Task 7: Optics, illumination, camera, manifest and the `synth` command (spec §13.9.3 steps 3–7)

**Model tier:** most capable — the first end-to-end physics path through two Node bridges in a spawn pool, with
a reproducibility manifest that must hold bit for bit.

**Implements:** spec §13.9.3 steps 3–7 (screens and taper, optics priors, illumination and background level, the
clip-redraw rule, camera with offset and PRNU maps, the processed 8-bit export, writing), §13.9.2 (synth hash,
manifest, `meta.json`, `synth --verify N`), §13.1 (`synth` output layout), §14 `test_synth.py` (physics rows).

**Files:**
- Create: `tools/segmodel/segmodel/synth/{screens,illum,generate,manifest}.py`, `tools/segmodel/segmodel/imageio.py`
- Modify: `tools/segmodel/tests/test_synth.py`, `cli.COMMANDS` (`synth`), `config/default.toml`/`SCHEMA` (only
  keys the spec names in §13.5 `[synth]`; `node_workers = -1` means `cpu_count − 1`)

**Interfaces:** Task 7 row of the table. `generate_scene(D, i, split, cfg, wb, ib, override=None)` returns
`{image f32 [h,w], labels u16|u32, dist f32, meta}`; `override` (a dict of drawn values to force, e.g.
`{"pixel_nm": 65.0}` or `{"size_px": 1536, "size_py": 1024}`) serves the parity cases (Task 11) and gate-6 class
N3 (Task 12) without a second code path. `render_from_meta(meta, wb, ib)` re-renders a scene from its
`meta.json` alone (`--verify` uses it). Output: `<work>/data/synth/<synth-hash>/{manifest.json, <split>/<i>/
{image.tif, labels.tif, dist.tif, meta.json}}` with splits `train` [0, n_train) and `val` [n_train, n_train +
n_val) of `seed`, and `test` [0, n_test) of `test_seed`. `GENERATOR_VERSION = "2.0.0"`.

**Behaviour fixed here (the spec leaves it open):**
- One websmlm and one isc bridge per pool worker (`spawn` initializer); per-scene seeds come only from
  `stage_seed`, so results do not depend on the worker count or order.
- Resumable: each scene is written into a temp folder and renamed when complete; a re-run skips complete scenes
  and appends to the manifest; Ctrl+C leaves no half scene.
- The camera's offset and PRNU maps are composed in `websmlm-bridge.mjs` from the sliced `makeSimNoiseRng` and
  `simNoiseGauss` (frames 1 and 2) per §13.9.1 (add a small script-side helper there; no Python port).
- The engine's Zernike option names and the cosine taper on the outer half of the margin come from the pinned
  module (research-e §1.1, §2); write the names into `meta.json`.
- The generation rate (scenes/s, workers, size) is logged and stored in the manifest (the Phase 2 checkpoint
  reports it; spec §13.9.3 last paragraph). The native-CLI fallback (research-e R4) is not built (ruling 30).
- At the end of `synth`, call `prepare.image_leakage(work, synth_dir)` when Task 9 exists (guard the import; Task 9
  wires it).

**Reuse:** Tasks 5–6; `applySimCameraNoise` through the bridge (as `capsule.camera()` did); `train.norm.percentile_linear`
for the 8-bit export; `tifffile` for TIFF I/O (`imageio.py` is a thin wrapper with atomic writes).

- [ ] **Step 1: Tests first** (skip without Node or the vendor module, with the reason):
  - an isolated cell's contrast centroid lies within 0.1 px of its mask centroid in focus;
  - a pure-phase cell (µ = 0) has low contrast in focus and opposite contrast signs at focus ± 1 µm;
  - sCMOS temporal variance on a flat offset map = (λ + σ_r²)/g² + 1/12 ± 3 %; EMCCD variance ≈ 2λ/g² ± 5 %;
  - ≤ 0.1 % clipped pixels after the fill rule over 20 scenes, with redraws counted in the manifest;
  - the 8-bit export holds integers in 0–255;
  - per-scene arrays identical with 2 and 3 pool workers (6 scenes, hashes compared);
  - `synth --verify 4` passes on a tiny config (`--set synth.n_train=6 --set synth.n_val=2 --set synth.n_test=2 --set synth.size_px=64 --set synth.margin_px=16`);
  - the synth hash changes with any `[synth]` value and not with an edit to an unrelated function of a
    `webSMLM.html` copy.
- [ ] **Step 2: Implement.**
- [ ] **Step 3: Run** kit tests; then a 40-scene run at the default 512² with `node_workers = -1` → record
  scenes/s; inspect a montage of 8 scenes (write a PNG to the scratchpad with pillow; do not commit it) and
  describe it in the report (cells visible, contrast plausible, no wrap-around seams at the field edge).
- [ ] **Step 4: Commit:** `segmodel kit: brightfield optics through inSiliScope, webSMLM camera, manifest and the synth command (spec 13.9)`.

**Acceptance:** every §14 physics row passes on this PC; `--verify` bit-identical; generation rate recorded.

---------------------------------------------------------------------------------------------------

### Task 8: Generator changes carried from Task S — P2-4, then P2-2, then the P2-3 check (one commit each)

**Model tier:** standard — three bounded changes to code Tasks 6–7 wrote, each with its own test and control.

**Why, and the rule.** Task S (ledger `progress.md` lines 54–61; `docs/design/live-segmentation/slice-report.md`)
found the generator, not the route, limiting transfer to the dense Cas12a field. Its carried items are applied
**one change at a time**, each behind a config switch whose "off" value reproduces the previous commit's scenes
bit for bit, so Phase 3 can train the arms (Part B, B4). Defaults after this task are **on** (ruling 3). Each
commit also edits spec §13.5 and §13.9.3 to describe the key (the spec is kept in sync while the work is open).
Controls on the real fields are diagnostics measured in Phase 3, never selectors (ruling 3).

**Files:** `tools/segmodel/segmodel/synth/{geometry,raster,generate}.py`, `tools/segmodel/segmodel/synth/measure_real.py`,
`config/default.toml` + `config.SCHEMA`, `tools/segmodel/tests/test_synth.py`, `docs/design/live-segmentation.md`.

**Reuse:** Task S's `place_dense()` row lattices and push-apart relaxation (git history, `4c22277`), and
`synth/measure_coverage.py` (real-field coverage, Otsu and gated Fiji).

- [ ] **Commit 1 — P2-4, confluent colonies.** Keys `[synth] confluent_p = 0.3` (share of colony scenes that grow
  into a confluent monolayer) and `confluent_cover = [0.5, 1.0]` (share of the field the colony's smooth mask
  covers). A confluent colony keeps dividing and relaxing (§13.9.3 colony rules) until a generation adds no cell
  inside its mask. The spec's 20–200-cell colony cannot exceed about 0.36 of a 512² field even at 160 nm (ruling
  6); Task S's dense packer topped out at 0.77 with 10–15 % of cells deleted at walls.
  - Tests first: over 10 seeded confluent geometries the mean area fraction inside the mask is ≥ 0.85, no pair
    overlaps by more than 0.02 µm, and at most 5 % of placed cells are deleted; `confluent_p = 0` gives arrays
    identical to Task 7's for the same (D, i).
  - Control (written into the task report, not a test): the whole-field coverage histogram of 200 drawn
    geometries next to the real fields' Otsu coverage 0.31 / 0.61 (`measure_coverage.py`).
  - `git commit -m "segmodel kit: confluent colonies in the generator (carried item P2-4)"`
- [ ] **Commit 2 — P2-2, spatially varying focus and a raised second layer.** Keys `height_field_um = [0.0, 1.0]`
  (amplitude range of a smooth random height offset added to every capsule's axis height; low-pass field
  σ = 0.3·field, max |h| = 1), `raised_p = 0.3` (share of colony scenes with one raised cluster) and
  `raised_dz_um = [1.0, 3.0]` (its extra height). The raised cluster is one colony domain lifted by dz, never
  stacked over other cells, so footprints stay disjoint and labels need no occlusion rule; its cells are
  labelled cells (ruling 3). zTop grows to max(h + 2r). All new draws come from stage `height` (6), so other
  values do not shift.
  - Tests first: with both keys off the scenes equal commit 1's; the edge sharpness (max gradient across the
    boundary, normalised) of a cell raised by 2 µm is lower than an in-focus one's at the same focus; the height
    field is smooth (max neighbour difference < 0.05 µm per optics cell) and its range respects the draw.
  - Control (Phase 3): Scrambled `c5_tight_mAP` and `unlit_ref_share` (Task 12 diagnostics).
  - `git commit -m "segmodel kit: spatially varying focus and a raised second layer (carried item P2-2)"`
- [ ] **Commit 3 — P2-3, the optics-prior envelope check.** `measure_real.py`:
  - make the isolated-cell edge-profile fit well conditioned (bound the core and halo amplitudes, or add a small
    ridge term), so it no longer sits on a bound (Task S: c 4.8, h 5.0 on their bounds);
  - `--envelope N`: render N isolated in-focus-to-defocused cells from the generator's own priors at 119 nm, measure
    the same statistics as on the real fields (peak/minimum of the normalised profile, FWHM, halo width, noise
    fraction of P1–P99, P1–P99 span) and print, per statistic, the real value, the synthetic P5–P95 and IN/OUT;
    write `<work>/runs/envelope.json`.
  - Rule (ruling 4): a real statistic outside the envelope may only **widen** the prior in `default.toml` (never
    narrow or centre it on the real value), in a separate commit that says "prior widened, informed by a test
    field"; the run in this task only reports.
  - Tests first: on a profile synthesised with known c and h the fit recovers both within 10 % and on no bound;
    on a "real" field rendered by the generator itself every statistic is IN.
  - `git commit -m "segmodel kit: well-conditioned edge-profile fit and the optics-prior envelope check (carried item P2-3)"`
- [ ] **Run** kit tests after each commit; `synth --verify 4` after commits 1 and 2.

**Acceptance:** three commits; each switch reproduces the previous scenes when off; the envelope table printed in
the report (IN/OUT per statistic); spec §13.5/§13.9.3 describe the new keys.

---------------------------------------------------------------------------------------------------

### Task 9: `prepare` — real test sets, OOD negatives, splits and the leakage check

**Model tier:** standard — file plumbing with exact formats and a deterministic check.

**Implements:** spec §13.8, §13.6 ("Cas12a area gate", `labels_raw.tif`), §11.2.6 class N1 (mean projections
and crops), §13.3 (refuse `baseline/` paths); §14 `test_prepare.py`.

**Files:**
- Create: `tools/segmodel/segmodel/prepare.py`, `tools/segmodel/tests/test_prepare.py`
- Modify: `tools/segmodel/segmodel/eval/metrics.py` (gains `area_gate`, moved from `eval/baselines.py`, which then
  imports it), `tools/segmodel/segmodel/synth/generate.py` (call `image_leakage` at the end of `synth`),
  `cli.COMMANDS` (`prepare`)

**Interfaces:** Task 9 row of the table. `meta.json` per image = §13.8's fields; `image_id = <set>__<sha8>`;
OOD negatives get `labels_kind = "none"`, `split = "ood.<set>"`, and no `labels.tif`.

**Behaviour fixed here:**
- Real test sets from `[data] test_sets` and OOD negatives from `[data] ood_negatives`, located through the
  registry's `expect` paths; a missing set fails naming the `download` command, unless it was skipped with
  `--allow-missing` (then a logged skip).
- N1: the mean projection of each EPFL movie over all frames (read page by page with `tifffile`, so memory stays
  one frame plus the sum), then up to four 256 × 256 crops in a fixed raster order (top-left, top-right,
  bottom-left, bottom-right of the projection), at the movie's `pixel_size_nm`.
- `splits.json`: `train`/`val` = the scene ranges of `seed`; `test.synth` = `test_seed`'s range; `test.<set>` for
  each real set; `ood.<set>` for each OOD negative.
- Leakage (ruling 2): `prepare` fails on a real set in train or val and on `test_seed == seed`; the image checks
  (equal sha256, or 64×64 area-resampled z-scored thumbnails with Pearson r > 0.98 against every synthetic train
  and val scene) run in `image_leakage`, which `synth` calls at its end and `prepare` calls when synthetic data
  for the current synth hash exist; every result goes to `data/prepared/leakage.json`; any hit fails the step that
  found it.

**Reuse:** `baselines.load_sets`/`area_gate` (Cas12a reading and the 50–500 px gate), `imageio`, `registry`.

- [ ] **Step 1: Tests first:** seed-range splits deterministic and disjoint; each leakage hit fails (real set in
  train; equal seeds; equal sha256; a near-duplicate thumbnail made by adding 1 % noise to a synthetic scene);
  real sets never in train or val; `refuse_baseline` on a `baseline` path; the Cas12a gate on a toy partition with
  a labelled background region (gated `labels.tif`, raw `labels_raw.tif` kept); N1 crop count and determinism on
  a tiny synthetic 3-page TIFF.
- [ ] **Step 2: Implement.**
- [ ] **Step 3: Run** kit tests; then `python tools/segmodel/segmodel.py prepare` on this PC (data present) →
  `n_ref` = 175 (targeting) and 328 (scrambled) printed, four or fewer crops per EPFL movie, `leakage.json` clean.
- [ ] **Step 4: Commit:** `segmodel kit: prepare - real test sets, OOD negatives, splits and the leakage check (spec 13.8)`.

**Acceptance:** §14 `test_prepare.py` cases pass; the Cas12a counts match §13.6.

---------------------------------------------------------------------------------------------------

### Task 10: `train`

**Model tier:** most capable — mixed precision, the OOM and spill ladder, resumable RNG and sampler state and
spawn-safe loaders together, where an error is silent until Phase 3.

**Implements:** spec §13.10 (model, data, loss, optimiser, mixed precision, 24 GB defaults and the OOM/spill
fallback with its exact log line, seeds, data loading, evaluation during training, checkpoints), §6.1, §13.5
`[train]`/`[augment]`; §14 `test_targets.py` (gap weights), `test_model.py`.

**Files:**
- Create: `tools/segmodel/segmodel/train/{targets,losses,augment,data,loop}.py`, `tools/segmodel/tests/test_train.py`
- Modify: `tools/segmodel/segmodel/eval/pipeline.py` (`desc_for(cfg, graph)`: the minimal description
  `forward_maps`/`finish` need — input, graph, postprocess, ood placeholders — built from the config; Task 11
  extends it to the full §3.4 description), `tools/segmodel/tests/{test_targets,test_model}.py` (drop the unused
  numpy import in `test_model.py`), `config/default.toml` + `SCHEMA`, `cli.COMMANDS` (`train`)
- Remove: `tools/segmodel/segmodel/train/slice_train.py` once ported (ruling 15)

**Interfaces:** Task 10 row of the table. Checkpoint dict: `{model, optimiser, scheduler, scaler, rng: {python,
numpy, torch, cuda}, step, sampler, effective: {batch, crop_px, lr}, config_sha256, resume_count}`;
`best.pt`/`last.pt` are copies (§13.4). `train_log.jsonl`: one object per logging step `{step, loss, fg, dist,
lr, batch, crop_px, step_s, mem_free_frac}` plus `{step, val_mAP}` at evaluations. `load_checkpoint(path,
device)` returns the `SegUNet` in eval mode (Tasks 11, 12).

**Keys added** (arm support for Task 15; defaults equal the spec): `[train] dist_loss = "bce"` (`"smoothl1"` =
SmoothL1 on the sigmoid, arm P1), `[augment] preset = "full"` (`"flips"` = rot90 and flips only, no intensity
or scale augmentation, arm P3).

**Behaviour fixed here:**
- Validation mAP every `eval_every` steps on the fixed seeded `eval_subset` of synthetic val scenes runs the
  **same** path as `eval`: fold BN (`fold.fold_bn`), `graph.to_torch`, `pipeline.forward_maps` + `finish`
  through the bridge at fg 0.5, hMin 0.2 (§13.10), pooled mAP from `metrics`. `best.pt` by that number.
- Ctrl+C writes `last.pt`, logs `segmodel train: stopped at step <n> — rerun with --resume to continue.` and exits
  130.
- "60 k only if synthetic-val mAP still rises at 30 k" (ruling 27) is decided by the runbook, not the code:
  `train --resume --set train.steps=60000` continues the same run.
- The OOM ladder and the spill rule follow §13.10 word for word, including the quoted log line; the effective
  values go into the checkpoint and `train_log.jsonl`.

**Reuse:** `train/slice_train.py` (`make_batch`, `losses`, `augment`, the sampling ∝ cell count and the 90 %
foreground-crop rule — move and extend), `train/model.py`, `train/norm.py` (normalisation after intensity
augmentation, §13.10 "Data"), `export/fold.py`, `export/graph.py`, `eval/pipeline.py`, `eval/metrics.py`,
`synth.manifest.scenes`, `imageio`.

- [ ] **Step 1: Tests first** (CPU; a 4-scene 64² dataset written by the test from `synth.raster` labels and a
  toy image, so no Node is needed except for the validation test):
  - `gap_mask`: a background pixel with two distinct instance labels in its 5×5 neighbourhood is 1, one label 0;
    weights w = 1 + `w_gap`·gap;
  - loss on a hand case equals the §13.10 formulas (both `dist_loss` variants);
  - two runs with the same seed give identical `train_log.jsonl` and weights; 6 steps equal 3 steps plus
    `--resume` 3 steps (weights identical) — CPU bit-exactness (§13.10 "Seeds");
  - an `OutOfMemoryError` injected once at step 2 halves the batch (lr scaled), logs and records it; at batch 4
    the next one drops crop 256 → 192;
  - the spill rule fires on a mocked sequence (free < 5 %, step time > 3× the median of steps 2–10, after step
    50) with the exact log line;
  - loader worker seeds differ per worker and per resume count;
  - validation through the bridge returns a pooled mAP in [0, 1] (skip without Node);
  - parameter count 1,962,354 (existing test stays).
- [ ] **Step 2: Implement.** Entry point guarded for spawn; `num_workers = -1` → min(8, cpu_count − 1);
  `persistent_workers`; `pin_memory` on CUDA; bf16 autocast when `torch.cuda.is_bf16_supported()`, else fp16 +
  `GradScaler`; AdamW, linear warm-up then cosine to `lr_min`, gradient clip.
- [ ] **Step 3: Run** kit tests; then a short GPU check (GPU allowed in this step): 300 steps of the default
  config on a 40-scene synth set (Task 7's) → steps/s, peak memory, a falling loss. **If another process holds the
  GPU memory** (this PC: `llama-server.exe`), do not stop it: run with `--set train.batch=8`, note the free VRAM,
  and let the controller schedule the full-size check (Part B covers it).
- [ ] **Step 4: Commit:** `segmodel kit: train - seeded, resumable, mixed precision, OOM and spill fallback (spec 13.10)`.

**Acceptance:** every test above passes; the GPU check runs and its numbers are in the report.

---------------------------------------------------------------------------------------------------

### Task 11: `tune` and `export`, with `fixtures --trained`

**Model tier:** most capable — numerical gates (fold, quantise, proxy), the full model description, six parity
cases and regenerated committed fixtures that seven browser tests read.

**Implements:** spec §13.11 (steps 1–6), §13.12 (steps 1–5), §3.4–§3.7 (description fields, tensor names,
checksums), §11.2.5 (OOD reference and threshold), §14 ("Phase 2 regenerates A and B with `fixtures --trained`"),
`test_export.py`/`test_model.py` rows; final-review triage: forward == graph for more topologies, the quantise
F16-overflow `print` leaking into test output, and the head-centring rule for `--trained`.

**Files:**
- Create: `tools/segmodel/segmodel/export/{proxy32,ood}.py`, `tools/segmodel/segmodel/eval/tune.py`
- Modify: `tools/segmodel/segmodel/export/fold.py` (`check_modules`; the F16-overflow message through `log.info`,
  not `print`), `tools/segmodel/segmodel/export/cases.py` (`describe_model`, `make_parity_cases`, `cmd_export`,
  `make_fixtures(..., trained=False)`; `ood_reference` moves to `export/ood.py`), `tools/segmodel/segmodel.py`/
  `cli` (`fixtures --trained`, `tune`, `export`), `tools/segmodel/tests/{test_export,test_model}.py`,
  `tests/fixtures/segmodel/*` (the four files, regenerated), and any browser test line that asserted a
  seeded-init-specific value (say which and why in the report)

**Interfaces:** Task 11 row of the table. `tune.json`: `{post: {fg_threshold, h_min, grid: [[fg, h, mAP], …]},
ood: {feature, window_px, k, n_reference, n_calibration, threshold, margin, calibration_scores}, quantisation:
{dtype, proxy_p99_abs, proxy_max_abs, kept_f32: [names]}, fold_max_rel}` plus `deployed.pt` (the dequantised
weights); the OOD mean/std/reference arrays sit in `runs/<id>/ood.npz`.

**Behaviour fixed here:**
- OOD reference: window features of a seeded subset of synthetic **train** scenes (as many as give ≥ 4 ×
  `n_reference` candidate windows), standardised over all candidates, then seeded farthest-point subsampling to
  `n_reference`; calibration = the image scores of all synthetic val scenes; threshold = `margin` × the largest
  (§11.2.5). Scores come from the bridge's `segOodWindows`/`segOodScore`.
- The model description (`describe_model`) fills every §3.4 field from the config, `tune.json`, the eval results
  (`metrics.sets` from Task 12's JSON; `export` fails naming `eval` if they are missing), the licence (MIT), the
  citations of §15's reference list relevant to the model, and `training_data` per §13.12 step 3. Header strings
  obey §3.5's rules (no control characters, no `!!!`).
- Parity cases (§13.12 step 5): six cases through `pipeline.forward_maps`/`finish` on the CPU in f32, the
  1536×1024 and the declared-pixel-size scenes made with `generate_scene(..., override=…)`.
- `fixtures --trained` (ruling 7): for fixture A and B, train their tiny topology for 300 CPU steps on 64²
  generator scenes (`size_px = 64`, `margin_px = 16`, fixed seeds; needs Node and the vendor module, else it
  refuses naming `download`), then apply **exactly** `make_fixture`'s post-training rules: centred head scaling
  (each output's logits on the native case get mean 0 and standard deviation 3; never the uncentred 3/std), the
  median foreground threshold, the geometric-mean OOD threshold, the same rejection checks and attempt loop, the
  same names and the 200 KB budget. The description says "trained 300 steps on synthetic scenes; test fixture, no
  accuracy".

**Reuse:** `fold.fold_bn`, `fold.quantise`, `graph.to_torch`/`run_graph`, `writer.write_segmodel`,
`reader.read_segmodel`/`verify_written`, `selftest.make_selftest`, `cases.make_fixture`/`ood_reference`/`describe`,
`pipeline.forward_maps`/`finish`, `train.loop` (Task 10) for the 300 steps, `synth.generate`.

- [ ] **Step 1: Tests first:**
  - BN fold ≤ 1e-5·(1 + |ref|) on 4 random 256² inputs (default topology, random BN statistics);
  - `check_modules` refuses ConvTranspose2d, a dilated conv, `align_corners=True`, a stride-2 conv, each naming
    the module; Dropout is removed;
  - F16 overflow keeps that tensor F32 and logs (no `print`); I8 per-channel dequantisation round trip;
  - the proxy (`proxy32.forward`, numpy f32 direct convolution, fixed (ci, ky, kx) order) agrees with torch, and
    the gate refuses a deliberately perturbed weight (p99/max rule of §13.11 step 4);
  - forward == graph (folded module vs `run_graph`, ≤ 1e-5) for D ∈ {2, 3, 4}, c0 ∈ {4, 6}, n ∈ {1, 2},
    upsample ∈ {nearest, bilinear};
  - farthest-point subsampling is seeded and deterministic; the threshold rule;
  - the exported file round-trips through the pure reader **and** `safetensors`, hashes and manifest verified;
    `training_data.sha256` equals a hand computation on a 3-scene manifest.
- [ ] **Step 2: Implement** `tune`, then `export`, then `fixtures --trained`.
- [ ] **Step 3: Regenerate the fixtures** `python tools/segmodel/segmodel.py fixtures --trained --out tests/fixtures/segmodel`
  (twice; the second run must give identical bytes) and run the seven browser tests: `test-segmodel-format`,
  `-cpu`, `-gpu`, `-ui`, `-headless`, `-livestream`, `-parity` (fixture mode). All pass.
- [ ] **Step 4: Run** kit tests.
- [ ] **Step 5: Commit** (two commits): `segmodel kit: tune - BN fold, quantisation, proxy gate, post-processing grid, OOD reference (spec 13.11)`,
  then `segmodel kit: export, parity cases and trained fixtures A and B (spec 13.12, 14)` (with the four fixture files).

**Acceptance:** §14 export/model rows pass; fixtures A/B trained, deterministic, ≤ 200 KB, and every browser
test passes on them.

---------------------------------------------------------------------------------------------------

### Task 12: `eval`, the result files, the a-priori agreement score (P2-1) and the gate-6 classes

**Model tier:** standard — definitions are exact in §13.13 and §11.2.6; mostly orchestration over existing
functions.

**Implements:** spec §13.13 (metrics, Cas12a area gate, result JSON, the `model:` method, TF32 off, the
quantisation delta, OOD scoring), §11.2.6 (gate-6 classes and what is reported), carried item P2-1 (ledger line
61); §14 `test_metrics.py`.

**Files:**
- Create: `tools/segmodel/segmodel/eval/{results,evaluate}.py`, `tools/segmodel/tests/test_eval.py`
- Modify: `tools/segmodel/segmodel/eval/metrics.py` (`convention_k`, `expand`, `cas12a_diagnostics`),
  `tools/segmodel/tests/test_metrics.py`, `cli.COMMANDS` (`eval`), `docs/design/live-segmentation.md` (§13.13: the
  P2-1 row and the diagnostics row)
- Remove: `tools/segmodel/segmodel/eval/slice_eval.py` after porting `tight_reference` (ruling 15)

**P2-1, fixed before any prediction exists (ruling 5):** per real set, `k = max(0, round((w_ref − w_prior) / 2))`
px, with `w_ref` the median `metrics.width` of the gated reference cells and `w_prior = [synth] width_um[0] ·
1000 / p_set`. The convention-matched score applies `skimage.segmentation.expand_labels(P, k)` to **every
method's** prediction (then the area gate) and is reported as `agreement_matched` with `k` beside the plain
numbers; plain stays the headline. Print `k` for both Cas12a fields in the task report (expected 1 at 8.6 px vs
7.1 px).

**Diagnostics (Cas12a only, labelled "diagnostic" in the JSON and the report, never selectors):**
`c5_tight_mAP` (reference cells cut to the Otsu-bright pixels and re-gated, as `slice_eval.tight_reference`) and
`unlit_ref_share` (share of gated reference cells with < 10 % of their area predicted foreground).

**Behaviour:** the `model:<id>-<version>` method on every `[data] test_sets` entry (synth-test = `accuracy`,
Cas12a = `agreement`), torch forward on CUDA with `torch.backends.cuda.matmul.allow_tf32 = False` and
`torch.backends.cudnn.allow_tf32 = False` (`[eval] disable_tf32`), pre/post-processing through the bridge at the
`tune.json` defaults; the unfolded f32 `best.pt` on synth-test for `metrics.quantisation.delta_mAP_synth_test`;
OOD flag rates for every class: in-domain real (score, threshold, flagged per field), synth-test, N1 (prepared
crops), N2 (`IscBridge.bf_world` + the camera, 8 seeded scenes at 65, 100, 130 and 160 nm), N3 (8 synth-test
scenes re-rendered with `override`: 4 at 65 nm declared 520 nm, 4 at 160 nm declared 20 nm). Writes
`runs/<id>/eval/<slug>/<set>/{metrics.json, masks/<image_id>.npy}` and `runs/<id>/eval/ood.json`.

**Reuse:** `metrics.image_metrics`/`summarise`/`area_gate`/`width`, `pipeline.forward_maps`/`finish`,
`train.loop.load_checkpoint`, `prepare.load_set`, `synth.generate.generate_scene`, `IscBridge`.

- [ ] **Step 1: Tests first:** `convention_k` known answers (w_ref 8.6, w_prior 7.14 → 1; w_ref < w_prior → 0);
  `expand` on a toy pair of touching labels never overlaps; the area gate on a mask with a labelled background
  region (§14); `cas12a_diagnostics` on a toy; `test_eval.py`: the result JSON of a 2-image toy set with a fake
  predictor has every §13.13 key, `kind = accuracy` for synthetic labels and `agreement` for
  `algorithm:*` labels, and the agreement sets carry both plain and matched blocks.
- [ ] **Step 2: Implement.**
- [ ] **Step 3: Run** kit tests; then `eval` on a tiny CPU run (Task 10's test machinery or a 50-step run) to
  see every file written.
- [ ] **Step 4: Commit:** `segmodel kit: eval, result files, the a-priori agreement score and the OOD classes (spec 13.13, 11.2.6)`.

**Acceptance:** §13.13 result files for the model on every set; gate-6 classes scored; P2-1 fixed in code and
spec before Phase 3 sees a number.

---------------------------------------------------------------------------------------------------

### Task 13: `baseline` and `downstream`

**Model tier:** standard — the comparators exist from Phase 0; this task re-points their tuning to synthetic val
and adds the gate-5 comparison.

**Implements:** spec §13.3 (the Omnipose call, the baseline env's rules), §13.13 ("Methods", "Gate 5"), §14
`test_downstream.py`.

**Files:**
- Modify: `tools/segmodel/segmodel/eval/{baselines,omnipose_runner}.py`, `tools/segmodel/tests/test_baselines.py`,
  `cli.COMMANDS` (`baseline`, `downstream`)
- Create: `tools/segmodel/segmodel/eval/downstream.py`, `tools/segmodel/tests/test_downstream.py`

**Behaviour:**
- `baseline [--setup]`: `--setup` (and `all`) call `env.ensure_baseline`; a failure logs
  `segmodel baseline: Omnipose skipped — <reason>` and the watershed methods still run.
- `watershed:default` (webSMLM's source defaults) and `watershed:tuned` (the §13.13 grid, chosen by pooled mAP
  on **synthetic val**, ruling 17); `omnipose:default` (mt 0, r None) and `omnipose:tuned` (mt ∈ {−1, 0, 0.3} ×
  r ∈ {None, p/65}, chosen on synthetic val), with the §13.3 call exactly (`flow_threshold=0`, `cluster=True`,
  `omni=True`, `resample=True`), weights from `data/baseline-models` via `CELLPOSE_LOCAL_MODELS_PATH` (ruling 16).
  Scored on every test set with Task 12's `score_set` (plain and matched); outputs only under
  `runs/<id>/baseline/<slug>/<set>/`; the report states that `bact_phase_omni` is a phase-contrast model run on
  brightfield.
- `downstream`: for each Cas12a field and each mask source (`model:…`, `omnipose:tuned` if present, and the
  Fiji mask as the reference), write the mask as uint16 TIFF and run, per localisation CSV part, from the repo
  root: `node tools/webSMLM-cli.mjs --file <csv> --pxnm 119 --sptTrack --segmentation <mask.tif> --segAreaMin 50 --segAreaMax 500 --out <dir>`
  plus the remaining `SPTPALM_PARAMETERS` of `tests/lib/datasets.mjs` as their PARAMS flags (read the CLI
  header for the exact names: frame time 0.01 s, localisation error 35 nm, search range 800 nm, memory 0,
  minimum track length 2). Parts are tracked separately and pooled per cell (ruling 13). From each `result.csv`
  (`cell_id`, `track_id`, `D_coeff`), join rows across mask sources on (frame, x, y) (same input file), match
  cells one-to-one at IoU ≥ 0.5 against the gated Fiji mask, and compute §13.13's `assignment_agreement`,
  `n_cells_matched` and `d_rel_err_median` (cells with ≥ 10 tracks in both). With `--no-baseline` only the model
  and Fiji run; a missing Cas12a set is a logged skip.

**Reuse:** `baselines.watershed`, `watershed_settings`, `run_omnipose`, `load_sets`; `omnipose_runner` (keep it
standalone: stdlib + numpy + `cellpose_omni` only); `env.ensure_baseline`; `evaluate.score_set`; `imageio`.

- [ ] **Step 1: Tests first:** grids per §13.13/§13.3 (sizes 24 and 6 plus the defaults); the tuned pick reads
  only synthetic-val scores (a fake score table where test and val disagree picks the val winner);
  `downstream.compare` on a tiny synthetic CSV and two masks: identical masks → agreement 1 and relative D error 0;
  a mask with one cell removed → the hand-computed agreement; the CLI command line built for a part equals the
  expected argument list (no Node run in the test).
- [ ] **Step 2: Implement.**
- [ ] **Step 3: Run** kit tests; then on this PC a single real `downstream` call for the Cas12a targeting field
  with the Fiji mask as both reference and method (agreement must be 1.0, D error 0) — proves the CLI path.
- [ ] **Step 4: Commit:** `segmodel kit: baselines tuned on synthetic val and the downstream tracking comparison (spec 13.13)`.

**Acceptance:** §14 `test_downstream.py` passes; the self-comparison on the real field gives 1.0 / 0.

---------------------------------------------------------------------------------------------------

### Task 14: `report` (one zero-dependency HTML file per run) and `report --compare`

**Model tier:** standard — stdlib HTML/SVG/PNG writing over the JSON the earlier tasks produce.

**Implements:** spec §13.14 (sections 1–12, the size cap, no external URLs except citation links, the `!!!`
gate-6 line), §14 `test_report.py`; carried item P2-6 and the §13.10 ablation table through `--compare`
(ruling 9).

**Files:**
- Create: `tools/segmodel/segmodel/report/{__init__,html,svg,png}.py`, `tools/segmodel/tests/test_report.py`
- Modify: `cli.COMMANDS` (`report`, with `--compare RUN [RUN …]`)

**Interfaces:** Task 14 row of the table. `png.encode(rgb)` (stdlib `zlib` + `struct`, 8-bit RGB, no filter
heuristics needed); `svg.line(series, x_label, y_label)`, `svg.hist(values, bins, marks)`,
`svg.heatmap(grid, xs, ys)` return SVG text styled for light and dark; `html.cmd_report(ctx)` writes
`runs/<id>/report.html`; `html.compare(work, run_ids)` writes `<work>/runs/compare-<yyyymmdd-hhmm>.{html,json}`
with one row per run (config overlays, train seed, steps, synthetic-val mAP, synth-test mAP/F1@0.5/merges+splits
per 100, Cas12a plain and matched agreement, OOD flag rates) and, for runs sharing a config hash except the seed,
mean ± sd.

**Behaviour:** a section whose inputs are missing shows "not run: <reason>" (never silently omitted). Accuracy
(synth-test) and agreement (Cas12a) sit in separate sections with those words in their titles; diagnostics are
labelled as such; Omnipose rows carry the phase-contrast note; section 8 carries the exact line
`!!! Gate 6 at risk: the OOD reference and threshold come from synthetic scenes only.` Thumbnails ≤ 512 px,
≤ 48 images; the file ≤ 25 MB (fail the step if exceeded, naming the largest section).

**Reuse:** the result JSON (Task 12/13), `train_log.jsonl`, `tune.json`, `env.json`, `manifest.json`,
`splits.json`, `leakage.json`, `check.json`, `reader.read_segmodel` (section 12), `imageio`.

- [ ] **Step 1: Tests first:** on a fake run directory with every input: the report has the 12 section headings
  in order; no `src=`/`href=` to anything but `data:` URIs and an allow-list of citation links (doi.org and the
  cited repositories); size under the cap with 48 thumbnails; a run without `baseline/` shows
  "not run: --no-baseline"; `png.encode` output decodes with pillow to the same pixels; `compare` groups two seeds
  of one config into mean ± sd and keeps a third config separate.
- [ ] **Step 2: Implement.**
- [ ] **Step 3: Run** kit tests; render the fake run's report and open it in Chrome via Playwright for a
  screenshot into the scratchpad (not committed); check it reads in light and dark.
- [ ] **Step 4: Commit:** `segmodel kit: self-contained HTML report and run comparison (spec 13.14)`.

**Acceptance:** §14 `test_report.py` passes; the report is one file with no external fetch.

---------------------------------------------------------------------------------------------------

### Task 15: `check`, the full `all` chain, the CPU smoke run and the ablation overlays

**Model tier:** most capable — every step's interface meets here, end to end, under a time limit.

**Implements:** spec §13.15, §13.1 (`all` with the real steps), §14 `test_smoke.py`, §13.10 ablation grid;
carried item P2-5 (appearance arm); spec §12 note that gate 7 is measured on the shipped topology.

**Files:**
- Create: `tools/segmodel/segmodel/check.py`, `tools/segmodel/config/smoke.toml`,
  `tools/segmodel/config/ablations/{p1-wgap0,p1-smoothl1,p2-d3c24,p2-d3c16,p3-flips,p5-pct001,g0-spec-only,g1-confluent,a1-focus-one-side}.toml`,
  `tools/segmodel/tests/{test_smoke,test_overlays}.py`
- Modify: `cli.COMMANDS` (`check`), `tests/gpu/bench-segmodel.mjs` (`--model <abs>`; default stays `BENCH_MODEL`;
  the hardware line names the file)

**Behaviour:**
- `check [--headless]`: `bridge.contract_check` first (fail → exit 1 naming the failed item), then, from the repo
  root, `node tests/cpu/test-segmodel-parity.mjs --model <abs> --cases <abs> --json <run>/check.json [--headless]`;
  `[check] gpu = "auto"` lets the test decide; `[check] headless` default false. Exit code propagated; Node or the
  test tools missing → the §13.4 messages.
- `config/smoke.toml` (an overlay): `[synth]` 16 train + 4 val + 4 test scenes of 128² (`margin_px` 32,
  `bf_quality` 2 if needed for time), `[train]` 50 steps, batch 4, crop 128, `eval_every` 25, `eval_subset` 4,
  CPU; `[tune]` a 2 × 2 grid; `[data]` `test_sets = ["synth-test"]`, `ood_negatives = []`; `[check] headless = true`.
- Overlays (each changes only the keys its arm names; defaults otherwise): P1 `w_gap = 0.0`; P1
  `dist_loss = "smoothl1"`; P2 `levels = 3, base_channels = 24`; P2 `levels = 3, base_channels = 16`; P3
  `[augment] preset = "flips"`; P5 `norm_lo_pct = 0.01, norm_hi_pct = 99.99`; G0 (spec-only generator)
  `confluent_p = 0.0, height_field_um = [0.0, 0.0], raised_p = 0.0`; G1 (P2-4 only) `height_field_um = [0.0, 0.0],
  raised_p = 0.0`; A1 (P2-5 appearance arm, ruling 25) `focus_offset_um = [0.0, 1.0]`.

**Reuse:** every earlier task; `tests/cpu/test-segmodel-parity.mjs` (Phase 1, already takes `--model --cases
--json --headless`); `bridge.contract_check`.

- [ ] **Step 1: Tests first:**
  - `test_overlays.py`: each overlay loads over `default.toml` without error and differs from the defaults in
    exactly its named keys;
  - `test_smoke.py`: `segmodel.py all --config config/smoke.toml --from download --offline --no-baseline` in a
    temporary work dir finishes on the CPU in ≤ 10 minutes with exit 0 and writes `report.html`, the exported
    file, `check.json` (headless); it skips with the named reason when Node or the vendor module is missing, and
    skips only `check` (logged) when Playwright's browser is missing. It is excluded from the default unit run
    when `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` (the README says so) but runs in `segmodel.py test` by default.
- [ ] **Step 2: Implement** `check.py`, the configs, the bench flag.
- [ ] **Step 3: Run** the smoke test; record its total time and each step's time, and the synth rate (scenes/s at
  128²) for the Phase 2 checkpoint. Run `python tools/segmodel/segmodel.py check --run <smoke run>` headed once
  (CPU and, when WebGPU is available, GPU rows). `node tests/gpu/bench-segmodel.mjs` (no flag) still runs as
  before; `--model <smoke file>` measures that file.
- [ ] **Step 4: Run** the whole kit suite and the seven browser segmodel tests once more (the fixtures are the
  trained ones now).
- [ ] **Step 5: Commit:** `segmodel kit: check, the end-to-end all chain, the CPU smoke run and the ablation overlays (spec 13.15, 13.10)`.

**Acceptance:** the smoke run passes on CPU in ≤ 10 min; `check` passes on the smoke model; overlays load.

---------------------------------------------------------------------------------------------------

### Task 16: Documentation, spec sync and the Phase 2 checkpoint

**Model tier:** cheap — prose from the checklist; no code paths.

**Implements:** spec §15 (the items Phase 1 left for the kit), the spec edits that this plan's rulings require,
the Phase 2 checkpoint (§1.4).

**Files:** `tools/segmodel/README.md` (rewrite as the owner's guide), `docs/DOCUMENTATION.md` (only if a sentence
about the kit is now false; stray-hunk procedure), `CLAUDE.md`, `CHANGELOG.md`, `docs/REFACTOR_PLAN.md`,
`docs/design/README.md`, `docs/design/live-segmentation.md`, `docs/design/live-segmentation/progress-ledger.md`.

- [ ] **Step 1: `tools/segmodel/README.md`** (owner's guide, §15): prerequisites (Windows 11, an NVIDIA GPU with
  current driver or none, Python 3.12 via python.org or `uv python install 3.12`, Node 20+, `npm --prefix tools install`,
  ≥ 100 GB free for a full run); **the one command** `python tools/segmodel/segmodel.py all --accept-licences`
  (and what accepting means, listing each source and licence from `datasets.toml`); every subcommand with its
  output folder; `--config` overlays, `--set`, `--run`, `--from/--to/--force`; expected times on this PC (from
  the smoke run and Task 7/10 measurements; Phase 3 fills the full-run figures); where results land
  (`temp/segmodel/`); troubleshooting: `py -3.12` not found (launch with any Python ≥ 3.11), the GPU busy or
  spilling (another program holding VRAM; the NVIDIA "Sysmem Fallback Policy" line), Node or Playwright missing,
  a licence prompt in a non-interactive run, a sha256 mismatch (`.bad` file). No AI or tool attribution.
- [ ] **Step 2: Spec sync** (`docs/design/live-segmentation.md`, kept in sync while the work is open): method
  names and slugs (ruling 1); leakage timing (ruling 2); setup's reuse rule and `--recreate` (ruling 10);
  `--config` overlays and `--set` (ruling 8); `report --compare` (ruling 9); the pinned inSiliScope commit, sha256
  and ABI 20 (ruling 11); the R4 fallback not built (ruling 30); `fixtures --trained`'s data and centring
  (ruling 7); any key a task added that is not yet in §13.5. Tasks 1, 8 and 12 already edited their own sections.
- [ ] **Step 3: `CLAUDE.md`**: the Reference-material `tools/` line (segmodel now has every §13.1 command); the
  Validating-changes segmodel paragraph lists the new kit tests (`test_paths`, `test_config`, `test_cli`,
  `test_env`, `test_registry`, `test_download`, `test_seeds`, `test_targets`, `test_train`, `test_prepare`,
  `test_eval`, `test_downstream`, `test_report`, `test_overlays`, `test_smoke`) and that the bridge also runs
  inSiliScope's module (`node/isc-bridge.mjs`, fetched into `temp/segmodel/vendor/`, never committed). Current
  state only.
- [ ] **Step 4: Other docs.** `CHANGELOG.md` 0.13.5 row: one sentence that `tools/segmodel` now trains, tunes,
  evaluates, exports and checks a model with one command, with Omnipose as an offline comparator and no model file
  shipped. `docs/REFACTOR_PLAN.md`: confirm every §15 entry is present; add the native inSiliScope CLI route (R4)
  as the fallback if a full synthetic dataset takes more than 4 h, and the open owner items (R6 control-character
  set, real OOD reference, human annotations). `docs/design/README.md`: a row for this plan.
- [ ] **Step 5: Phase 2 checkpoint** — append `## Phase 2 checkpoint (<date>)` to
  `docs/design/live-segmentation/progress-ledger.md`: the kit tests (count, skips with reasons), the smoke run's
  times per step, the synth generation rate at 128² (smoke) and 512² (Task 7), the GPU training rate (Task 10),
  gate 1's metric unit tests, the browser tests on the trained fixtures, the envelope table (Task 8), and this
  plan's rulings as deviations, one line each.
- [ ] **Step 6: Verify and commit.** No `webSMLM.html` change in this task (so no build bump); if one becomes
  necessary, follow the `webSMLM.html` rules. `python docs/readthedocs/build_docs.py` and the Sphinx build when
  Sphinx is installed (else say it was not run).
  `git commit -m "docs: the segmodel training kit - owner's guide, spec sync, Phase 2 checkpoint"`

**Acceptance:** every §15 item for the kit present; spec, README and CLAUDE.md agree with the code; the stray
hunk unstaged.

---------------------------------------------------------------------------------------------------

### Task 17 (optional, only if time allows after Task 16): pull queue for `segChainRunner`

**Model tier:** most capable — a hot-path scheduling change in the runtime with a measured keep-or-drop rule.

**Implements:** final review M-8 and its recommendation (`final-review.md` lines 201–204, 554–557): replace the
static round-robin of `segChainRunner` (re-grep `function segChainRunner`) by a pull queue: one loop per runner
takes the next tile index and cuts the tile on take, keeping the bounded admission (at most 8 live tiles, I-1).

**Files:** `webSMLM.html` (MODULE: segmodel), `tests/cpu/test-segmodel-cpu.mjs`, `CHANGELOG.md`, build string,
MODULE INDEX.

- [ ] **Step 1: Before.** With the GPU free and nothing else heavy running: `node tests/gpu/bench-segmodel.mjs --full`
  on the current HEAD; keep the JSON (`tests/results/`).
- [ ] **Step 2: Tests first:** tiled = untiled bit for bit with forced small tiles on 1, 2 and 4 workers; at most
  8 live tiles (the existing 77-tile case); a stop mid-run settles; a slow worker (test hook delaying one runner)
  no longer delays the others' next tiles.
- [ ] **Step 3: Implement**; run the seven segmodel browser tests and the regression set.
- [ ] **Step 4: After.** Same bench `--full`. **Keep** only if the 2048×2048 CPU 4-worker row improves and no
  other row is slower by more than the Phase 1 spread (244×242, 4 workers: 2.1–3.3 s); otherwise discard the
  working-tree changes (no commit) and report both tables.
- [ ] **Step 5: Commit** (if kept): `segmodel: pull queue for the CPU tile runners`, then the build bump
  (`2026-11-24d` or the next free letter; today's date if it changed), MODULE INDEX, CHANGELOG line with both
  numbers.

**Acceptance:** the measured rule decides; both bench tables in the report either way.

---------------------------------------------------------------------------------------------------

# Part B — the Phase 3 runbook (controller procedure on this PC)

Not implementer tasks: the controller runs these commands itself (long runs in the background, one at a time on
the GPU), reads the outputs, writes rulings to the ledger, and dispatches a fixer only if a step fails for a code
reason. All commands from the repo root in Git Bash. `S` = `python tools/segmodel/segmodel.py`.

## B-rules (binding for Phase 3)

1. **No tuning on test data.** Checkpoints, post-processing defaults, the OOD threshold, ablation winners and the
   shipped seed are chosen on **synthetic val** only. Cas12a fields and synth-test are scored, never selected on.
2. **Agreement is not accuracy.** Cas12a numbers are "agreement with Fiji watershed" (plain, and convention-matched
   with the a-priori k of ruling 5). They appear only in agreement sections and decide nothing.
3. **Every gate is reported with its number**, its target, the hardware or data it was measured on, and PASS,
   MISSED or PENDING. A missed target stays missed; no threshold is relaxed after seeing a number.
4. **Diagnostics are labelled** (`c5_tight_mAP`, `unlit_ref_share`, the envelope table) and never selectors.
5. Numbers in the checkpoint are copied from the JSON files, with the file path beside each table; no figure is
   retyped from memory.
6. Seed variance (P2-6) is reported as mean ± sd over the three finalist seeds; single-seed screening results are
   marked "one seed".
7. A run that fails for a code reason is fixed by a dispatched fixer with a test; the run is then repeated, not
   patched by hand.

## B-licences (from `datasets.toml`)

| Source | Licence | Allowed use | Who accepts | How |
|---|---|---|---|---|
| `insiliscope-viewer-module` | BSD-3-Clause; embeds FPbase data CC BY-SA 4.0 | generator | done in Task 4 (owner's licence rule: fetched with sha256, never committed) | `S download --only insiliscope-viewer-module --accept-licences` |
| `omnipose-bact-phase` | Omnipose NonCommercial | baseline (offline comparator) | controller, under owner decision A3 | `S download --only omnipose-bact-phase --accept-licences` |
| `cas12a-targeting`, `cas12a-scrambled` | CC-BY-4.0 | test | controller (testing use) | `S download --only cas12a-targeting --only cas12a-scrambled --accept-licences` |
| `epfl-as-ld`, `epfl-as-hd`, `epfl-dh` | EPFL SMLM 2016 challenge terms (not verified) | ood-negative | controller (testing use, never shipped or trained on) | `S download --only epfl-as-ld --only epfl-as-hd --only epfl-dh --accept-licences` |

Each acceptance gets a ledger line `Ruling: licence accepted - <name> (<licence>) for <use> only - <why> - cost if
wrong: <…>`. `--accept-licences` is never passed for a source whose `allowed_use` is `train` (v1 has none).

## B-time budget (24 GB GPU, estimates to be replaced by the measured numbers)

| Block | Runs | Estimate |
|---|---|---|
| B1–B2 setup, downloads, prepare | — | < 30 min |
| B3 default run (`all`), incl. synth 6,600 scenes (Task 7's rate decides: 0.5–1.5 h), baseline (~1 h), train 30 k steps (~1 h at the slice's 11.5 steps/s), tune (~30 min), eval, downstream, export, check, report | 1 | 4–5 h |
| B4 generator arms G0, G1 (each a new synth + 15 k steps + tune/eval) | 2 | ~4.5 h |
| B5 recipe screening at 15 k steps (P1 ×2, P2 ×2, P3, P5; the default at 15 k comes from B4) | 6 | ~8 h |
| B6 appearance arm A1 (new synth + 15 k) | 1 | ~2.3 h |
| B7 finalists: 2 configurations × 3 seeds × 30 k | 6 | ~10 h |
| B8 shipped-model completion, parity on both adapters, bench `--full` | — | ~1.5 h |
| **Total** | | **≈ 30 h of machine time over 2–3 days, mostly unattended** |

Disk: one synthetic dataset ≈ 17 GB (6,600 × 2.5 MB); four datasets plus checkpoints < 80 GB.

## B-steps (the controller's checklist)

- [ ] **B0 Pre-flight** (at the start of every session):
  ```sh
  git status --short                                  # only " M docs/DOCUMENTATION.md"
  bash .superpowers/sdd/live-segmentation-phase1/check-commits.sh
  nvidia-smi --query-gpu=memory.total,memory.free --format=csv,noheader
  nvidia-smi --query-compute-apps=pid,process_name --format=csv
  df -h /c                                            # ≥ 100 GB free
  python tools/segmodel/segmodel.py test              # OK
  ```
  **Free VRAM must be ≥ 20,000 MiB.** If not (on 2026-11-24 `llama-server.exe` held 22.8 GB), stop and ask the
  owner to close the program holding it; never stop a process the controller did not start. Record the free VRAM
  in the ledger at the start of every GPU block.
- [ ] **B1 Setup:** `S setup` → `temp/segmodel/env.json` (both venvs up to date, `cu132`, the GPU, Node 24,
  Playwright 1.62.1).
- [ ] **B2 Data:** the four download lines of B-licences (each acceptance ruled), then `S download --offline`
  (everything verified), then `S prepare` (Cas12a n_ref 175 / 328; EPFL crops; `leakage.json` clean).
- [ ] **B3 Default run:** `S all --set run.name=default` (prints the run id `R_def`; seeds: data 20261110, test
  20261111, training 1234). Artifacts under `temp/segmodel/`: `data/synth/<hash>/` (manifest with the generation
  rate), `runs/R_def/{checkpoints/, train_log.jsonl, deployed.pt, tune.json, eval/, baseline/, downstream/,
  export/<id>-<version>.safetensors, export/parity-cases.safetensors, check.json, report.html}`. Read the report
  (Playwright screenshot of each section into the scratchpad) and `check.json` before going on. If
  `synth` would exceed 4 h at the measured rate, rule first (ruling 30: `node_workers`, then `bf_quality = 2`).
  The 60 k rule (ruling 27) is checked here and in B7.
- [ ] **B4 Generator arms (P2-4 and P2-2, one change at a time):**
  ```sh
  S all --config tools/segmodel/config/ablations/g0-spec-only.toml --set run.name=g0 --set train.steps=15000 --from synth --to eval --no-baseline
  S all --config tools/segmodel/config/ablations/g1-confluent.toml --set run.name=g1 --set train.steps=15000 --from synth --to eval --no-baseline
  S all --set run.name=g2-default15k --set train.steps=15000 --from train --to eval --no-baseline
  S report --compare <g0> <g1> <g2>
  ```
  Report per arm: its own synthetic-val mAP (not comparable across generators), Cas12a plain and matched agreement
  and the two diagnostics (Scrambled `c5_tight_mAP`, `unlit_ref_share`). Decision: none automatic (ruling 28); the
  generator defaults stay on and the table goes to the owner.
- [ ] **B5 Recipe screening (§13.10, one factor at a time, 15 k steps, one seed):**
  ```sh
  for arm in p1-wgap0 p1-smoothl1 p2-d3c24 p2-d3c16 p3-flips p5-pct001; do
    S all --config tools/segmodel/config/ablations/$arm.toml --set run.name=$arm --set train.steps=15000 --from train --to eval --no-baseline
  done
  S report --compare <g2-default15k> <the six arm runs>
  ```
  The comparison number is the best cell of each run's `tune.json` grid (pooled mAP on all synthetic val scenes).
  An arm wins if it is ≥ 0.02 above `g2-default15k`; an augmentation arm (P3) that ties is left to the owner.
- [ ] **B6 Appearance arm (P2-5, report only):**
  `S all --config tools/segmodel/config/ablations/a1-focus-one-side.toml --set run.name=a1 --set train.steps=15000 --from synth --to eval --no-baseline`.
- [ ] **B7 Finalists (§13.10 F; P2-6):** the two best configurations from B5 (the default counts as one), each
  with training seeds 1234, 1235 and 1236 at 30 k steps:
  `S all [--config <overlay>] --set run.name=f-<cfg>-s<seed> --set run.seed=<seed> --from train --to report --no-baseline`.
  60 k rule: `S train --run <id> --resume --set train.steps=60000`, then `S all --run <id> --from tune --to report --no-baseline`.
  Then `S report --compare <the six runs>` → mean ± sd per configuration.
- [ ] **B8 The shipped model:** the finalist run with the highest synthetic-val mAP (`R_v1`; ruling 26). Then:
  ```sh
  S all --run <R_v1> --from baseline --to report          # adds Omnipose and watershed rows, re-runs downstream and report
  S check --run <R_v1> --force check                      # headed: CPU and discrete-GPU rows
  node tests/cpu/test-segmodel-parity.mjs --model <abs export file> --cases <abs parity-cases> --adapter both --json temp/segmodel/runs/<R_v1>/check-both.json
  node tests/cpu/test-segmodel-parity.mjs                 # gate 3: trained fixtures A and B, fixture mode
  node tests/gpu/bench-segmodel.mjs --model <abs export file> --full    # gate 7; GPU free; ~20 min
  sha256sum temp/segmodel/runs/<R_v1>/export/*.safetensors
  ```
- [ ] **B9 Gates** — fill this table in the checkpoint from the files named:

  | Gate | Measured by | Source file | Target | Owner needed? |
  |---|---|---|---|---|
  | 1 Metrics | `eval` on synth-test (accuracy: pooled mAP, F1@0.5, merges + splits per 100, HD95, width error) and Cas12a (agreement, plain and matched, diagnostics) for the model, watershed default/tuned, Omnipose default/tuned | `runs/<R_v1>/eval/*/*/metrics.json`, `baseline/*/*/metrics.json` | §13.13 provisional synth-test targets; Cas12a none | no |
  | 2 Parity | the parity test on the six cases, CPU, discrete GPU and integrated GPU | `check.json`, `check-both.json` | §4.6 (2a maps, 2b labels identical, 2c ≥ n_ref − m matched at IoU ≥ 0.95) | no |
  | 3 Contract | trained fixture B (other depth, width, upsampling, dtype, an `aux` output) runs with no code change | parity test fixture mode | all rows pass | no |
  | 4 Accuracy vs Omnipose on blind human annotations | not measurable in v1 | — | — | **PENDING the owner** (annotations and protocol, §16.3 q1) |
  | 5 Downstream | `downstream` on both Cas12a fields | `runs/<R_v1>/downstream/*/*.json` | report only | targets **pending the owner** (§16.3 q2) |
  | 6 OOD | `eval`'s class flag rates and in-domain scores | `runs/<R_v1>/eval/ood.json` | synth-test ≤ 1 %, N1/N2/N3 100 %, Cas12a report only (provisional) | final targets **pending the owner**; a real OOD reference **pending** (§16.3 q4) |
  | 7 Latency | bench on the shipped file, real paints, discrete and integrated GPU, CPU 4/1 workers, main thread, `--full` | `tests/results/bench-segmodel*.json` | §12 | no (the 2048² CPU 4-worker target was missed in Phase 1: re-measure, do not relax) |
  | G8 one command from nothing | this PC already has the venvs, so only "from an existing setup" is measured here | B3 log | — | a clean clone on a second Windows machine **pending the owner** |

- [ ] **B10 Checkpoint and commit:** append `## Phase 3 checkpoint (<date>)` to
  `docs/design/live-segmentation/progress-ledger.md`: environment (GPU, driver, free VRAM per block, torch, Node),
  data versions (synth hash, inSiliScope commit and module sha256, webSMLM build), the B4/B5/B6/B7 comparison
  tables (copied from the `compare-*.json`), the gate table of B9 with numbers, the shipped run id, its config
  overlays, its training seed, the model file name, size and sha256, every licence ruling, and every deviation as
  a `Ruling:` line. Commit only that file:
  `git add docs/design/live-segmentation/progress-ledger.md && git commit -m "docs: live-segmentation Phase 3 checkpoint"`,
  then `check-commits.sh`. The model file, the reports and all data stay under `temp/segmodel/` (spec A7: the
  model is a GitHub release asset that the owner uploads; it is never committed or embedded).

## B-owner items (reported, not decided by the controller)

Gate 4 annotations and protocol; final gate-5 and gate-6 targets; a real OOD reference; a clean-clone run on a
second machine; the generator defaults (B4) and a tied augmentation arm (B5); the R6 control-character set
(ruling 22); the process documents in the PR (final review M-10); uploading the model as a release asset; the
GPU being shared with `llama-server.exe`.

---------------------------------------------------------------------------------------------------

## Plan self-review

Checked against spec §1.4, §13.1–§13.15, §14 (kit rows), §15 and §16, the master plan §5/§8/§9, the Task S
carried items P2-1..P2-6 (ledger line 61) and every final-review line marked PHASE 2: each has a task, a runbook
step or a ruling below. Where the spec and the master plan disagree, the spec won; the master plan's Linux paths
are superseded by this PC. Each ruling's task edits the spec where the spec changes (Tasks 1, 8, 12, 16).

Ruling (plan self-review 1/34): JSON method names `model:<id>-<version>`, `watershed:default|tuned`, `omnipose:default|tuned`, `fiji-watershed`; `slug()` maps `:` to `__` - §13.1's slugs and §13.13's names disagree; one rule yields both - cost if wrong: renamed result folders.
Ruling (plan self-review 2/34): `prepare` enforces the split rules; the image-level leakage checks run at the end of `synth` and in `prepare` once synthetic data exist - §13.8 needs synthetic scenes, but §13.1 runs `prepare` first - cost if wrong: a leak is found one step later, never missed.
Ruling (plan self-review 3/34): P2-4 and P2-2 are config switches, default ON, whose off value reproduces the earlier scenes; the raised cluster is a lifted colony domain with disjoint, labelled footprints - Task S evidence and the Phase 1 carry ruling; disjoint footprints need no occlusion rule - cost if wrong: overlapping out-of-focus cells stay unrepresented; the owner may switch the defaults off after B4.
Ruling (plan self-review 4/34): the P2-3 envelope check may only widen a prior, never narrow or centre it on a real value, and says "informed by a test field" - narrowing onto test fields is tuning on test data - cost if wrong: slightly broad priors.
Ruling (plan self-review 5/34): P2-1 uses k = max(0, round((w_ref − w_prior)/2)) px per set, `expand_labels` on every method alike, plain mAP stays the headline - fixed a priori from the reference width, never tuned on the score - cost if wrong: k = 1 under-corrects against the test-tuned C1b optimum of 3, which is off limits anyway.
Ruling (plan self-review 6/34): a confluent-colony mode is added (P2-4) - §13.9.3's 20–200-cell colonies cover at most about 0.36 of a 512² field, the Scrambled field is a confluent monolayer, and Task S's inversion came from that gap - cost if wrong: slower generation.
Ruling (plan self-review 7/34): `fixtures --trained` trains A and B for 300 CPU steps on 64² generator scenes, then applies `make_fixture`'s post-training rules unchanged (centred head scaling, median foreground threshold, geometric-mean OOD threshold, same checks and names) - §14 "same names and checks"; the final review requires cases.py's centring - cost if wrong: regeneration needs Node and the vendor module.
Ruling (plan self-review 8/34): `--config FILE` (repeatable overlays on `default.toml`) and `--set SECTION.KEY=VALUE` - §13.10 runs arms as overlays and seeds must vary, but §13.1 defines no syntax - cost if wrong: none.
Ruling (plan self-review 9/34): `report --compare RUN …` writes the ablation and seed tables (mean ± sd) - §1.4 promises the ablation table and P2-6 seed variance; §13.1 has no command - cost if wrong: one function.
Ruling (plan self-review 10/34): `setup` keeps a venv whose Python, torch build and frozen pins match; `--recreate` rebuilds - this PC's venvs work and rebuilding downloads GBs - cost if wrong: none (the freeze comparison catches drift).
Ruling (plan self-review 11/34): inSiliScope pinned at a3088e84d7ad (2026-11-20), module sha256 2187b88e…c2a5, C ABI 20 - §16.1 leaves the pin to the builder; research-e's ABI 18 is outdated - cost if wrong: a re-pin, a new contract hash, regenerated data.
Ruling (plan self-review 12/34): the EPFL movies carry an unverified licence and `ood-negative` use only, accepted as testing use - the JS registry has no licence field and nothing derived ships - cost if wrong: gate 6 loses class N1 (N2, N3 remain).
Ruling (plan self-review 13/34): `downstream` tracks each CSV part separately, pools tracks per cell, joins rows on (frame, x, y) - the CLI takes one file and concatenation would link tracks across recordings - cost if wrong: a few cells fall below the 10-track rule.
Ruling (plan self-review 14/34): run-independent markers live in `<work>/steps/<step>-<reads hash>.json`, run markers in `runs/<id>/steps/` - one shared data marker would flip between an arm and the default and force retraining - cost if wrong: a few extra files.
Ruling (plan self-review 15/34): `synth/capsule.py`, `train/slice_train.py` and `eval/slice_eval.py` are removed once their code moves; `measure_real.py` and `measure_coverage.py` stay - one generator, one training loop; history keeps the slice - cost if wrong: the slice report's reproduce lines need its own commits.
Ruling (plan self-review 16/34): Omnipose runs exactly as §13.3 says, not with Phase 0's grid - the spec binds and Phase 0 tuned on test - cost if wrong: Phase 0 and Phase 3 Omnipose rows differ (the report says why).
Ruling (plan self-review 17/34): `watershed:tuned` is chosen on synthetic val (§13.13), not on Cas12a as in Phase 0 - no tuning on test - cost if wrong: none; its agreement sits below Phase 0's test-tuned 0.782, the honest number.
Ruling (plan self-review 18/34): the controller accepts the generator-module licence (owner's licence rule), the Omnipose weights (A3) and the test/OOD-negative sets (testing use), one ledger ruling each, never a `train` source - the brief's limit, with owner decisions covering the two non-test sources - cost if wrong: none while those rules stand.
Ruling (plan self-review 19/34): the v1 model file is never committed or embedded; the repo carries its sha256, size and numbers - spec A7 - cost if wrong: none.
Ruling (plan self-review 20/34): `bench-segmodel.mjs --model <file>` so gate 7 measures the shipped file - a winning P2 arm changes the topology - cost if wrong: one test flag.
Ruling (plan self-review 21/34): R13c sums cin·cout·k²·4^(−level) over convs only, at the end of `segCompileGraph` (after R7–R9, before R13m), cap 1e6, `<n>` with two decimals, cap printed "1" - the owner's ruling via the brief and final review I-2's formula - cost if wrong: a model above about 19× v1 is refused until the constant rises.
Ruling (plan self-review 22/34): the R6 control-character set (U+0085, U+2028/9, bidi) is not widened; it goes to the owner - widening changes which files load and needs a spec ruling; the impact is visual - cost if wrong: a bidi override can reach a log line.
Ruling (plan self-review 23/34): the pull queue (Task 17) is optional, last, and kept only if the 2048² CPU 4-worker row improves and no row regresses beyond the Phase 1 spread - final review M-8 - cost if wrong: the 180 s target stays missed.
Ruling (plan self-review 24/34): validation during training runs the eval path on folded weights - one code path, so validation mAP equals `eval`'s in f32 - cost if wrong: seconds per evaluation.
Ruling (plan self-review 25/34): the P2-5 appearance arm A1 restricts focus to U(0, 1) µm - with physical optics the contrast sign follows from focus and Δn, and the toy halo ranges are gone - cost if wrong: the arm tests less than Task S's C4; it is report-only.
Ruling (plan self-review 26/34): the shipped model is the finalist run with the highest synthetic-val mAP, with mean ± sd over its configuration's three seeds beside it - selection on val is allowed, on test never - cost if wrong: a lucky seed ships, and the sd shows it.
Ruling (plan self-review 27/34): "still rises at 30 k" = the best validation lies in the last 5 k steps and beats the 25 k value by ≥ 0.005; then `--resume` to 60 k - §13.10 gives no rule - cost if wrong: an extra hour, or a slightly early stop.
Ruling (plan self-review 28/34): generator arms (G0, G1, A1) are reported on their own synthetic val and labelled Cas12a diagnostics; nothing is decided automatically - each val set is drawn from its own generator and Cas12a is test data - cost if wrong: the defaults rest on Task S evidence and physics; the owner decides.
Ruling (plan self-review 29/34): OOD reference candidates come from a seeded subset of train scenes giving ≥ 4 × `n_reference` windows, then seeded farthest-point sampling - §11.2.5 leaves the count open; all 6,000 scenes cost a forward each - cost if wrong: a slightly less spread reference.
Ruling (plan self-review 30/34): research-e's native-CLI route (R4) is not built; beyond 4 h of synthesis the knobs are `node_workers`, then `bf_quality = 2`, ruled - the spec makes R4 a fallback only - cost if wrong: a slow data step; REFACTOR_PLAN records R4.
Ruling (plan self-review 31/34): `[synth] focus_offset_um = [-1.0, 1.0]` becomes a key (§13.9.3 step 4 hardcodes it) - arm A1 needs it; the default equals the spec - cost if wrong: none.
Ruling (plan self-review 32/34): screening compares the best cell of each run's `tune.json` grid (all synthetic val), not training's 64-scene subset - §13.10 leaves the subset open; the full set is less noisy at a 0.02 margin - cost if wrong: one `tune` per arm.
Ruling (plan self-review 33/34): finalists run `--no-baseline`; baselines run once, on the shipped run - they depend on the data, not the model - cost if wrong: none.
Ruling (plan self-review 34/34): `test_smoke.py` runs in `segmodel.py test` by default and is skipped with `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` - ten minutes per review run is too slow - cost if wrong: a skipped integration break; Tasks 15 and 16 must run it.

**Spec items found contradictory or unbuildable as written** (each resolved by the ruling named): §13.1 slugs vs
§13.13 method names (1); §13.8's leakage check before any synthetic data exist (2); §13.9.3's colony prior vs the
confluent real field (6); §13.1's per-run markers for shared data steps (14); §13.1's `py -3.12` launch line, which
fails on this PC because uv registers Python 3.12 under `Astral` (launch with any Python ≥ 3.11 instead; Task 16
fixes the README); research-e's ABI 18 against the module's ABI 20 (11); §13.10's undefined 60 k rule (27).
