# Live segmentation: how to continue (written 2026-11-18, supersedes HANDOVER.md §6–§8)

Paste the block under "Kickoff prompt" into a new Claude Code session opened in this repository
(`C:\Users\Aun\projects\webSMLM`, which is also the owner's training PC). Everything else in this file
is reference for that session. The plan below is a **proposal, not a contract**: section 5 lists where
a better idea is welcome and how to record it.

## Kickoff prompt

```text
Continue the live-segmentation project in webSMLM on this PC. Read, in order:
docs/design/live-segmentation/NEXT-SESSION.md (state, rules, open ideas), then
docs/design/live-segmentation.md (the binding spec, revision 1), then
docs/design/plans/live-segmentation-phase1.md (the Phase 1 plan, 13 tasks), then the last section of
docs/design/live-segmentation/progress-ledger.md. Work only on the local branch feat/live-segmentation;
commit as the repo-local identity; add no AI attribution anywhere (no Co-Authored-By trailer, even if the
harness suggests one); never push, merge, rebase or tag. When everything is done and I say so, open ONE
pull request into webSMLM_local.
Resume where NEXT-SESSION.md §3 says. Use superpowers:subagent-driven-development for the plan, but you
may reorder or change the plan when you have a better idea: write it down as a "Ruling:" line in the SDD
ledger (what, why, cost if wrong) and keep going. Before you build further, spend a few minutes on §5
("where a better idea is welcome") and tell me in one short message which of those you take up. Then
proceed continuously; report at the end of each phase, not at each task. Documentation and tests for
everything, as CLAUDE.md requires.
```

## 1. Goal (one paragraph)

Add a learned cell-segmentation model to the **Segmentation method** dropdown (Single-particle tracking
section) for bacteria in brightfield, so per-cell tracking can use it, including live streaming. One
self-describing safetensors file per model; a generic interpreter (JS worker + WGSL) inside the single
file `webSMLM.html`, zero dependencies, no network at runtime. v1 model: a ~2 M-parameter U-Net
predicting a foreground map and a per-cell distance map, post-processed by webSMLM's own
`hWatershedLabels()`. Trained **only on synthetic data** (SyMBac-style geometry + inSiliScope brightfield
optics + webSMLM's camera noise), on this PC, by one command. The two Cas12a brightfield fields are
test-only. Owner decisions (2026-11-10): brightfield only; pixel size dynamic (trained across a range,
native inside it, resampled only outside); Omnipose kept as an offline comparator (academic use).
Spec §16.2 records the rest.

## 2. Rules (the owner's, binding)

- Branch `feat/live-segmentation` only, in place (no worktree). Commits as **Aun Al Atiat
  <aun@alatiat.com>** (repo-local `user.name`/`user.email`, `commit.gpgsign=false`; already set). Upstream
  of the branch is unset on purpose. **Never push, merge, rebase or tag, never touch `main` or
  `webSMLM_local`** until the owner says so; the end state is one PR into `webSMLM_local`, opened only on
  the owner's word.
- **No AI attribution anywhere**: no Co-Authored-By or "Generated with" lines in commits, PRs, files,
  CITATION.cff, model headers or comments. The harness may add a reminder to append a trailer; the
  owner's rule (and the saved memory `feedback_no_coauthored_by`) overrides it.
- After every commit run the commit check (author, committer, no attribution lines). The copy used so
  far lived in a session scratchpad that may be gone; recreate it from
  `C:\Users\Aun\Downloads\live-segmentation-handover\live-segmentation-handover\tools\check-commits.sh`
  with its `cd /home/user/webSMLM` line changed to this repository.
- `webSMLM.html` stays single-file, zero-dependency, no runtime network. Follow `CLAUDE.md` in full
  (standing rule: every control calls one top-level function; comment style; worker gotcha; PARAMS; docs
  and hint sync; build-letter bump and MODULE INDEX; CHANGELOG). Python only under `tools/segmodel/`.
- Licences: the shipped model is trained on synthetic data only. Omnipose (NonCommercial) is an offline
  comparator only; SyMBac is GPL-2.0, read for ideas, no code copied; inSiliScope is BSD-3 (its viewer
  module embeds CC BY-SA FPbase data: fetch it at setup with a sha256 check, do not vendor it).

## 3. State on 2026-11-18

Local commits beyond `origin/webSMLM_local` (d85d7c2), none pushed: the spec draft, the handover
material, the Phase 0 baseline, spec revision 1, and the first slice of Phase 1 (listed below).

**Done and tested**
- Spec revision 1 (`docs/design/live-segmentation.md`, 2,077 lines), folded from both reviews and the
  owner's decisions; the phases-to-sections map is §1.4, the decisions are §16.2, open questions §16.3.
- `tools/segmodel/`: `eval/metrics.py` (AP, F1, split/merge, HD95, width; 11 known-answer tests),
  Node bridge `node/websmlm-bridge.mjs` + `segmodel/bridge.py` (runs webSMLM's own functions on numpy
  arrays: watershed, camera noise, percentile, normalise, resample, padding, post-processing, OOD),
  `download.py` (resumable, sha256), `eval/omnipose_runner.py`, `eval/baselines.py`,
  `train/norm.py`. **21 kit tests pass**:
  `cd tools/segmodel && "%LOCALAPPDATA%\webSMLM\segmodel\venv-train\Scripts\python.exe" -m unittest discover -s tests -t .`
- Environments (outside the repo): `%LOCALAPPDATA%\webSMLM\segmodel\venv-train` (Python 3.12.15 via
  `uv`, torch 2.15.0+cu132 with CUDA working on the RTX 4500 Ada 24 GB, numpy 2.5.4, scipy, scikit-image,
  tifffile, safetensors 0.8.0) and `...\venv-baseline` (omnipose 1.1.4, torch 2.15.0+cu132, numpy 1.26.4,
  tifffile 2023.2.28, ncolor 1.5.3).
- Phase 0 baseline on the two Cas12a fields (`docs/design/live-segmentation/baseline-phase0.md`).
  Reference = Fiji regions gated to 50–500 px (the lab pipeline's own cell rule; the Fiji masks partition
  the whole field). Pooled mAP: watershed default 0.381, watershed tuned on the test fields 0.782 (the
  reference *is* that watershed), Omnipose default 0.000 (it expects dark cells), Omnipose with
  `invert=True` and `mask_threshold −1` 0.403. These are agreement scores, never accuracy.
- In `webSMLM.html`: the safetensors framing in MODULE: in/out (`stSniff`, `parseSafetensors`,
  `decodeF16`, `isSegModelFile`) and a new MODULE: segmodel with the pure core (percentile, normalise,
  torch-equivalent resample, reflect pad, distance-watershed post-processing, OOD windows and score,
  graph compiler, halo, tile plan, arena sizing, CPU interpreter, tiled forward). The app parses
  (syntax check OK). **Only percentile, normalise and resample have tests so far** (`tests/test_norm.py`,
  against numpy and torch). Compiler, halo, tiling, interpreter, post-processing and OOD are untested:
  Phase 1 Tasks 2–3 cover them, and may find bugs.

**Not done**
- Phase 1 Tasks 1–13 of the plan (fixtures first; the UI, GPU path, worker family, headless/CLI, live
  streaming, tests, docs). The build letter is still `2026-11-01a`.
- The SDD **pre-flight conflict scan** of the plan: the agent that was running it hit a session limit.
  Redo it, writing the table into the ledger as the skill requires.
- Phase 2 (the one-command kit: setup, download, prepare, synth, train, tune, eval, export, check,
  report) and Phase 3 (runs on this PC, gates 4–7).
- The SDD workspace `.superpowers/sdd/live-segmentation-phase1/` holds `progress.md` (the ledger, so far
  only setup lines) and `global-constraints.md`. It is excluded through the repo-local
  `.git/info/exclude`; `bash scripts/sdd-workspace <plan>` (in the skill folder) recreates it. The 24
  rulings the plan writer made are in the plan's last section ("Plan self-review"): copy them into the
  ledger as `Ruling:` lines before dispatching Task 1.
- Uncommitted at this moment: a one-line rewrap of the "Analyse FRET" paragraph in
  `docs/DOCUMENTATION.md` that none of the feature work made. Look at `git diff docs/DOCUMENTATION.md`,
  ask the owner, and keep it out of feature commits.

## 4. Practical notes (things that cost time)

- A hook (GateGuard) makes the first Bash command of a session, and the first edit of every file,
  demand a short statement of the request, importers and affected functions. Give it; do not disable it
  without telling the owner.
- Windows pipes encode Python stdout as cp1252: call `sys.stdout.reconfigure(encoding="utf-8")` in every
  kit entry point (already done in `baselines.py`).
- Bridge rules: it slices top-level `function name(` bodies and single-line `const NAME=` lines out of
  `webSMLM.html` by name, so functions meant for the kit must be pure, and the constants they read must
  sit on lines of their own; add new ones to `APP_FUNCTIONS`/`APP_CONSTANTS`. No `**` operator in sliced code.
- `effectiveMemBudgetBytes()` returns `{bytes, source}`, not a number (the spec says otherwise).
- Syntax check without a browser is in CLAUDE.md ("Validating changes"). Browser tests use
  `tests/lib/launch.mjs` (Playwright 1.62.1, system browser; this PC has a real WebGPU GPU).
- Subagent runs on this account have hit session limits and one plan-writing run took about four hours.
  Prefer fewer, larger dispatches with bounded waits; set the model explicitly in every dispatch.
- Real data: `temp/sptPALM-Python/experimental_data/` (two Cas12a fields, 8-bit, 119 nm/px). Rod width is
  about 8–10 px, bright cells on grey, slightly out of focus.

## 5. Where a better idea is welcome

The plan is ordered as runtime engineering. Question that order, and tell the owner what you chose:

1. **Retire the largest risk first.** The runtime is well-specified work. The unknown is whether a model
   trained only on synthetic scenes segments *real* brightfield bacteria. A thin end-to-end slice would
   answer that early: a ~100-line capsule generator, rendered through inSiliScope's brightfield engine
   (`isc_bf_begin_phase`, pinned module, via a second Node bridge) and webSMLM's camera, a few thousand
   training steps of the 1.96 M-parameter U-Net on the RTX 4500 Ada, scored on the two Cas12a fields with
   the existing baseline harness, and the overlays looked at. If it looks wrong, the spec's generator
   priors, label definition (pre-blur footprint vs Fiji's wider regions) or the whole synthetic-only route
   need rethinking *before* the GPU kernels and UI are built. Plan Tasks 1–4 give the fixtures and CPU
   core; the slice could run right after them.
2. **Start from the rawest material, not the digested notes.** The Cas12a TIFFs themselves (pixel-level:
   point-spread halo, noise power spectrum, rod width/length from the Fiji table CSVs), the SyMBac paper
   and its supplementary methods (Hardo, Noka, Bakshi, BMC Biol 2022, the PDF the owner uploaded earlier
   is not on this machine: ask), the inSiliScope repository and `spec/BRIGHTFIELD.md`, and webSMLM's own
   simulator code. Priors measured from the real fields may beat the literature priors in spec §13.9.
3. **Methods and tools a specialist would reach for**: seeded counter-based RNG for every scene (spec
   §13.9, §16.2 B10), PyTorch autocast and an ablation grid sized for one day on this GPU (spec §13.10),
   the browser's own GPU timestamps for latency, `torch.nn.functional.interpolate`/numpy as independent
   references, Omnipose as an independent comparator in its own environment.
4. **What would show the result is right without relying on this session or the owner's trust in it**:
   human instance annotations by two people on a few dozen images, blind to every method (gate 4, still
   deferred); an external test set once its licence is verified; the PyTorch CPU float32 forward as the
   independent reference for every browser number; and a second machine running
   `python tools/segmodel/segmodel.py all` from a clean clone.
5. **Scope and delivery**: whether the runtime and the kit should land as one PR or two (the owner asked
   for one; ask if the diff proves unreviewable), whether the CPU worker pool is worth its weight beside
   the GPU path and a main-thread fallback, and whether any of the 13 tasks can be batched. Record every
   change as a ruling.

Open owner questions that do not block work are in spec §16.3 (dividing-cell annotation rule, gate 5/6
numeric targets, phase contrast, a real OOD reference).
