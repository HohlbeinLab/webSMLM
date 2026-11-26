# tools/segmodel — train, check and export a segmentation model for webSMLM

This folder is a Python kit that makes the model files webSMLM reads under
**Segmentation method → Load model**. One command trains a model on synthetic images, tests it,
exports it and writes a report. webSMLM itself does not use this folder and runs without it.

No model file ships with webSMLM. A full run makes one, on your PC. Do not commit it.

The binding design is `docs/design/live-segmentation.md` (§13 is this kit). The file format is described
in `docs/DOCUMENTATION.md`, "Segmentation model file (contract 1)".

## What you need

- Windows 11. The kit's unit tests and the short run (below) also work on Linux.
- An NVIDIA graphics card with a current driver. Without one the kit uses the CPU, which is meant for the
  short run, not for real training.
- Python 3.12, from python.org (tick "py launcher") or with `uv python install 3.12`. You can start the kit
  with any Python 3.11 or newer; `setup` finds a 3.12 for itself.
- Node.js 20 or newer (nodejs.org).
- Once, from the repository root: `npm --prefix tools install` (Playwright and Chromium, for the browser check).
- Free disk space: about 100 GB for a full run. One synthetic dataset is about 17 GB, and every experiment
  that changes a generator setting makes another. `setup` refuses to start with less than 20 GB free.
- The first `setup` downloads about 2.5 GB (PyTorch).

## The one command

Run it from the repository root:

```sh
python tools/segmodel/segmodel.py all --accept-licences
```

It does everything in order and skips what is already done:

1. `setup`: makes the Python environment, checks the graphics card, Node and Playwright.
2. `download`: fetches the files in the table below and checks every one against its hash.
3. `prepare`: sorts the real test images into splits and checks that none leaks into training.
4. `synth`: draws the synthetic images (6,000 for training, 300 for validation, 300 for testing).
5. `baseline`: runs the Omnipose and watershed comparison methods.
6. `train`: trains the network (30,000 steps by default).
7. `tune`: sets the post-processing and the out-of-range reference on validation data.
8. `eval`: scores the model and the comparison methods.
9. `downstream`: tracks molecules per cell on the two Cas12a fields with each mask source.
10. `export`: writes the model file and the test cases for the browser.
11. `check`: opens a browser and checks that webSMLM reproduces the kit's numbers.
12. `report`: writes one HTML page with everything.

The results are in `temp/segmodel/` (git ignores it). The report is
`temp/segmodel/runs/<run id>/report.html` and the model file is
`temp/segmodel/runs/<run id>/export/<model id>-<version>.safetensors`. Load that file in webSMLM with
**Segmentation method → Load model**.

### What accepting the licences means

`download` prints each source with its licence and asks you to accept it. `--accept-licences` answers yes
for all of them. A run without the flag asks one question for each source it has to fetch (type `yes`; a
source that is already on disk is not asked about and gets no record); a run with no terminal stops after
printing the licences and tells you to add the flag.

Accepting writes a record (name, licence, hash, time) to `temp/segmodel/data/licences_accepted.json`. It is
your statement that you have read the licence for the use named in the table, and for no other use. Nothing
downloaded is ever committed. Files are checked before they are used: a wrong hash stops the run
(`epfl-dh` has no registered hash; only its presence is checked).

| Source | Licence | Used for | Size |
|---|---|---|---|
| `insiliscope-viewer-module` (inSiliScope, pinned commit `a3088e84d7ad`) | BSD-3-Clause; embeds FPbase data, CC BY-SA 4.0 | drawing the brightfield optics of the synthetic images (generator only) | 3.4 MB |
| `omnipose-bact-phase` (Omnipose weights) | Omnipose NonCommercial licence | the offline comparison method only; its output stays in `runs/<id>/baseline/`; nothing is trained from it | 26.6 MB |
| `cas12a-targeting`, `cas12a-scrambled` (sptPALM-Python) | CC-BY-4.0 | testing only: two brightfield fields with their Fiji masks and localisation files | 27.2 MB and 14.8 MB |
| `epfl-as-ld`, `epfl-as-hd`, `epfl-dh` (EPFL SMLM challenge 2016) | terms on the challenge page, not verified | testing only: single-molecule movies that the out-of-range warning must flag; never trained on | 166.6 MB, 20.8 MB, size not registered |

The model is trained on synthetic images only. The Cas12a and EPFL files are test data. The Cas12a and EPFL
files are stored where webSMLM's own test downloader keeps them, under `temp/` (for example
`temp/sptPALM-Python/`); the rest is under `temp/segmodel/`.

To leave a source out, start with `--allow-missing NAME` (not allowed for the inSiliScope module, which `synth`
needs) or fetch only some with `download --only NAME`.

`--no-baseline` skips the whole `baseline` step: neither the Omnipose comparison nor the two watershed rows
(`watershed:default` and `watershed:tuned`) are made, and the Omnipose weights are not fetched. `downstream`
then compares the model with the Fiji masks only. The provisional target "mAP at least `watershed:tuned` plus
0.10" needs the watershed rows, so do not use the flag for a run you want to judge. To add the comparison to
a run later, run `python tools/segmodel/segmodel.py all --run <id> --from baseline` (the Omnipose part also
needs the weights: `download --only omnipose-bact-phase`).

## Every command

All commands run as `python tools/segmodel/segmodel.py <command>` from the repository root. Every step
command (all but `fixtures` and `test`) accepts `--config FILE` (repeatable), `--set SECTION.KEY=VALUE`
(repeatable), `--run ID`, `--work-dir DIR` and `--force STEP` (only `all` uses `--force`); `--help` after a
command lists them. `fixtures` takes `--out`, `--bench`, `--trained` and `--work-dir`; `test` takes nothing.

| Command | What it does | Writes (under `temp/segmodel/`) |
|---|---|---|
| `setup [--torch TAG] [--recreate]` | Makes or repairs the training environment. A good one is kept. `--torch cpu` forces the CPU build. `--recreate` rebuilds it (start it with another Python, not from inside that environment). | `env.json`; the environments in `%LOCALAPPDATA%\webSMLM\segmodel\` |
| `download [--accept-licences] [--only NAME] [--allow-missing NAME] [--offline] [--ca-bundle FILE] [--no-baseline]` | Fetches and verifies the sources. `--offline` only verifies what is present and never asks. `--ca-bundle FILE` is for a network that re-signs HTTPS. | `vendor/insiliscope_module.js`, `data/baseline-models/`, `data/licences_accepted.json`, `data/download_summary.json` |
| `prepare` | Real test sets, splits, leakage check. | `data/prepared/<set>/<image id>/`, `data/prepared/splits.json`, `data/prepared/leakage.json` |
| `synth [--verify N]` | Draws the synthetic images. `--verify N` redraws N scenes and compares them with the stored ones. | `data/synth/<hash>/` |
| `baseline [--setup]` | Watershed and Omnipose on the test sets. `--setup` makes the Omnipose environment (`all` does it for you). | `runs/<id>/baseline/` |
| `train [--resume]` | Trains. Ctrl+C saves and stops; `--resume` continues. | `runs/<id>/checkpoints/`, `train_log.jsonl` |
| `tune` | Post-processing defaults and out-of-range reference. | `runs/<id>/deployed.pt`, `tune.json`, `ood.npz` |
| `eval` | Scores the model on every test set. | `runs/<id>/eval/` |
| `downstream [--no-baseline]` | Per-cell tracking on the Cas12a fields. | `runs/<id>/downstream/` |
| `export` | Model file and parity cases. | `runs/<id>/export/` |
| `check [--headless]` | Browser parity test. A Chrome window opens unless `--headless` (or `--set check.headless=true`). | `runs/<id>/check.json` |
| `report [--compare RUN ...]` | The report page. `--compare` writes tables comparing several finished runs (ablations, seeds). | `runs/<id>/report.html`, `runs/compare-<date>.html` and `.json` |
| `all [--from STEP] [--to STEP] ...` | Every step in order. Takes the options of `download` too. | all of the above |
| `fixtures --out DIR [--trained] [--bench] [--work-dir DIR]` | Developer: the small model files the browser tests use (`tests/fixtures/segmodel/`). | the given folder |
| `test` | Developer: the kit's unit tests. | nothing |

### Options that change what runs

- `--config FILE`: a settings file laid over `config/default.toml`, key by key. Give it more than once to
  stack them. A name that is not a path is looked up in the kit, so `--config config/smoke.toml` works.
- `--set SECTION.KEY=VALUE`: one setting, applied last. Example: `--set train.steps=15000`.
- `--run ID` and `--work-dir DIR`: which run, which folder. `all` starts a new run
  (`<yyyymmdd-hhmm>-<name>`, name from `--set run.name=...`) and prints its id. Later commands on it take
  `--run <id>` and use the settings it stored.
- `--from STEP` and `--to STEP` (only `all`): run part of the chain. Every step before `--from` must have run
  already for the same settings. `--force STEP` runs a step again.
- `--offline`: do not use the network. `--allow-missing NAME`: carry on without that source.

A run keeps its settings in `runs/<id>/config.toml`. The kit refuses a changed setting that a finished step
has already used. Settings that only say how to run (`[run] device`, `[train] num_workers`,
`[synth] node_workers`, `[check] headless`, `[check] gpu`) may change at any time. On a finished run,
`all --run <id> --set check.gpu=on` only stores the setting: `check` stays up to date and is not run again.
To check again, run `check --run <id> --set check.headless=false --set check.gpu=on` (or
`all --run <id> --force check`).

### Smaller runs

The short run (24 images of 128 pixels, 50 training steps, CPU only) proves that the chain works. It does
not make a useful model:

```sh
python tools/segmodel/segmodel.py all --config config/smoke.toml --from download --offline --no-baseline
```

It needs `setup` to have run (every command except `setup` uses the training environment) and the inSiliScope
module to be downloaded already (`download --only insiliscope-viewer-module --accept-licences`).

One experiment from `config/ablations/` (nine settings files, one change each), for example flips and
rotations only:

```sh
python tools/segmodel/segmodel.py all --config tools/segmodel/config/ablations/p3-flips.toml --set run.name=p3-flips --from train --to eval --no-baseline
```

This needs `setup` and the earlier steps (download, prepare, synth) to have run for the same data, and has not
yet been run on this PC. `report --compare RUN1 RUN2 ...` then puts the runs side by side.

## How long it takes on this PC

RTX 4500 Ada (24 GB), 24 processor threads. Only measured numbers are given; every other cell is filled
in when the full run is done ("measured in Phase 3"). These figures were taken with nothing else on the
graphics card.

| Step | Time |
|---|---|
| Unit tests (`segmodel.py test` with the short run left out) | about 5 minutes (492 tests in 285 s) |
| Short run, all steps | about 63 seconds of step time. Measured with a temporary change to the `tune` check (see "Open items"), so the unpatched time is to be measured after that is fixed. |
| `synth`, 128 px images | 8.7 images per second (8 processes) |
| `synth`, 512 px images (the default) | 0.85 to 0.91 images per second (8 processes). The default 6,600 images take about 2 hours (calculated). |
| `train` | 9.5 steps per second at batch 32 and crop 256, using 2.6 GB of graphics memory. Time for 30,000 steps: measured in Phase 3. |
| `baseline`, `tune`, `eval`, `downstream`, `report` on a real model | measured in Phase 3 |
| `check` (short-run model, no browser window) | about 13 seconds |
| `fixtures --trained` | about 25 seconds |

## Troubleshooting

- **`Python 3.12 not found`** (from `setup`): install Python 3.12 from python.org with "py launcher" ticked,
  or run `uv python install 3.12`, then run again. You may start the kit with any Python 3.11 or newer.
  On this PC `py -3.12` does not work, but the `python3.12` that uv installs is found.
- **`no training environment at ...`**: run `python tools/segmodel/segmodel.py setup`, or point `--venv DIR` (or
  `WEBSMLM_SEGMODEL_VENV`) at a Python 3.12 environment with torch 2.15.0, numpy, scipy and safetensors.
- **The graphics card is busy or "spilling"**: another program is using its memory (a local language-model
  server is a typical case). Look at `nvidia-smi` and close the other program. Training at the defaults needs
  about 2.6 GB. When memory runs out, the kit halves the batch size (down to 4), then shrinks the crop, and
  says so in the log. Windows can instead move graphics memory into ordinary memory, which is very slow; the
  kit then prints `GPU memory is spilling to system memory (step time ×<k>) — lower [train] batch, or set "CUDA - Sysmem Fallback Policy" to "Prefer No Sysmem Fallback" in the NVIDIA Control Panel.`
  Either follow that advice or start with `--set train.batch=16`. `--set run.device=cpu` forces the CPU (slow).
- **`needs Node.js 20+`**: install Node from nodejs.org and start again. **`check needs the test tools`**:
  run `npm --prefix tools install`.
- **`the licence of ... is not accepted yet, and there is no terminal to ask`**: you started `download` or `all`
  without a terminal. Read the licences it printed, then run again with `--accept-licences`.
- **A hash does not match**: `download` stops, names the file and moves it to `<file>.bad`. Remove the
  `.bad` file and run `download` again. If it fails again, the source has changed or something on the network
  is altering the download; try `--ca-bundle FILE` if your network re-signs HTTPS.
- **`run ... exists already`**: two runs started in the same minute. Wait a minute or give the run a name with
  `--set run.name=<name>`.
- **You pressed Ctrl+C during training**: `last.pt` was saved. Continue with
  `python tools/segmodel/segmodel.py train --run <id> --resume`, then `all --run <id>`.
- **`--from <step> needs <step> to have run`**: do what the message says; it names the command.
- **`setup` warns about long paths or OneDrive**: turn on Windows long paths, or use `--work-dir` outside
  OneDrive.

## Open items

These are known and not fixed.

- **A full run currently stops at the tuning step (`tune`), and the short run does not pass yet.** On a model
  that has trained, a self-check in `tune` fails with `BN fold relative error 4.6e-05 exceeds 1e-5`, although
  the model is fine: the check adds up its numbers with 32-bit precision, and the same check with 64-bit
  precision differs by only 2e-6. The fix is known and pending (do the check in 64-bit, same limit). Afterwards
  run `segmodel.py test` to confirm; it includes the short run, and `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` leaves the
  short run out (reviewers set it).
- **Licence records.** Only the inSiliScope module has an acceptance record
  (`temp/segmodel/data/licences_accepted.json`). The two Cas12a fields (CC-BY-4.0), the three EPFL movies (terms
  not verified) and the Omnipose weights (NonCommercial, comparison only) are in use without a record: the kit
  needs none for files that are already on disk. If you want the records, run
  `python tools/segmodel/segmodel.py download --accept-licences` (it also records sources already on disk).
- **Condenser asymmetry.** The pinned inSiliScope module puts a phase cell's image up to 0.15 px off its
  outline along +y. It is small and accepted; the fix belongs upstream and changes every dataset.
- **Aberration indices.** The generator reads "Zernike j = 5 to 11" as Noll indices and sets the module's OSA
  options 3, 5, 7, 8, 6, 9, 12. Please confirm that is the set you meant.
- **The generator is slower than first planned** (0.85 to 0.91 images per second at 512 px, about 2 hours for the
  default set) after the confluent colonies and height changes. The native inSiliScope route is not built; it is
  only needed if a full dataset would take more than 4 hours. Then set `--set synth.node_workers=N`, then
  `--set synth.bf_quality=2`.
- **The real field is outside the synthetic range in one number.** The Cas12a halo is 12.0 px wide (cut off by
  the 12 px window); the synthetic 5th to 95th percentile is 0 to 11.5 px (also cut off in 17 of 47 scenes).
  Widening a prior from a test field is a separate commit by you, "prior widened, informed by a test field".
- **Header characters.** The model file's text is refused only if it holds characters U+0000 to U+001F or U+007F.
  U+0085, U+2028/2029 and bidirectional controls pass and can appear in a log line. Decide whether to refuse them.
- **The out-of-range reference is synthetic.** Real brightfield may fall outside it, so the warning may fire on real
  images; the report says so. A reference from unlabelled real images needs your decision.
- **No human annotations exist.** Accuracy is measured on synthetic images. On Cas12a, scores are agreement
  with the Fiji watershed masks, not accuracy. The final targets for downstream tracking (gate 5) and for the
  out-of-range flags (gate 6) are yours to set.
- **Disk.** Images are stored as 32-bit floats (about 17 GB per default dataset).

## For developers

The kit's unit tests (including the end-to-end short run):

```sh
python tools/segmodel/segmodel.py test
```

The small model files for the browser tests, regenerated (the same bytes every time, under 200 KB in total;
two models trained for 300 steps on synthetic images, plus their reference cases):

```sh
python tools/segmodel/segmodel.py fixtures --trained --out tests/fixtures/segmodel
python tools/segmodel/segmodel.py fixtures --bench       # the latency-bench model, temp/segmodel/bench/
```

`fixtures --trained` needs Node and the downloaded inSiliScope module. The command stops with a message when
the fixtures exceed their 200 KB budget: shrink the cases, do not raise the budget.

The browser tests and the bench that use these files live in `tests/` (see `tests/README.md`):

```sh
node tests/io/test-segmodel-format.mjs
node tests/cpu/test-segmodel-cpu.mjs
node tests/cpu/test-segmodel-ui.mjs
node tests/cpu/test-segmodel-headless.mjs
node tests/cpu/test-segmodel-parity.mjs [--adapter default|high|both] [--no-gpu]
node tests/gpu/test-segmodel-gpu.mjs          # needs WebGPU; prints SKIP without it
node tests/livestream/test-segmodel-livestream.mjs
node tests/gpu/bench-segmodel.mjs [--full] [--model FILE]
```

`test-segmodel-parity.mjs` also checks any model file against its cases file:
`--model <file.safetensors> --cases <cases.safetensors> [--json <path>]`. On a laptop with two graphics
cards Chrome picks the integrated one; the parity test's `--adapter high` and the bench use the discrete one
(`launchPage({highPerfGpu: true})`, or `WEBSMLM_HIGH_PERF_GPU=1`).

For whoever keeps the branch: the weights half of the Phase 1 review items I-3 and M-10 (process documents in
the pull request) is open; a few small items in the evaluation code (the clip redraw of the eukaryotic test
images, test hygiene) are listed in the Phase 2 checkpoint of `docs/design/live-segmentation/progress-ledger.md`;
nothing is pushed, merged or tagged by the kit's work, and a pull request into `webSMLM_local` is opened only
when the owner says so.
