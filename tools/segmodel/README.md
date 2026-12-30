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
command lists them. `fixtures` takes `--out`, `--bench`, `--trained`, `--contract2` and `--work-dir`; `test` takes nothing.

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
| `fixtures --out DIR [--trained] [--bench] [--work-dir DIR]` | Developer: the small model files the browser tests use (`tests/fixtures/segmodel/`). `fixtures --contract2 --out DIR` alone writes the random-weight contract-2 models (`c2-*.safetensors`, no Node needed): six of the static ops (250 KB budget) and the three-frame `c2-tattn` with `c2-tattn.cases.json`, its expected output per availability mask (90 KB). | the given folder |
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
`[train] loader_cap`, `[train] async_validation`, `[tune] workers`, `[synth] node_workers`, `[check] headless`,
`[check] gpu`) may change at any time. `train.channels_last`, `train.cudnn_benchmark` and `train.compile` are not on
that list: they can move a number, so a run that has trained cannot change them (`--resume` refuses a different
value). On a finished run,
`all --run <id> --set check.gpu=on` (add `--no-baseline` for a run made with it; without it `all` also runs
the baseline step) only stores the setting and does not run `check`: `check` stays up to date. To check again,
run `check --run <id> --set check.headless=false --set check.gpu=on` (or `all --run <id> --force check`, again
with `--no-baseline` for a run made with it).

### Smaller runs

The short run (24 images of 128 pixels, 50 training steps, CPU only) proves that the chain works. It does
not make a useful model:

```sh
python tools/segmodel/segmodel.py all --config config/smoke.toml --from download --offline --no-baseline
```

It needs `setup` to have run (every command except `setup`, and an `all` that starts at `setup`, uses the
training environment) and the inSiliScope module to be downloaded already
(`download --only insiliscope-viewer-module --accept-licences`).

One experiment from `config/ablations/` (nine settings files, one change each), for example flips and
rotations only:

```sh
python tools/segmodel/segmodel.py all --config tools/segmodel/config/ablations/p3-flips.toml --set run.name=p3-flips --from train --to eval --no-baseline
```

This needs `setup` and the earlier steps (download, prepare, synth) to have run for the same data. All nine
experiments have been run on the reference workstation (2026-11-26 to 2026-11-27: 15,000 steps and one seed each, then six finalist
runs, two configurations of three seeds each, at 30,000 steps). No recipe arm reached the pre-registered gain of
0.02 mAP over the default; the shipped model is the `p1-wgap0` finalist of seed 1236 (run
`20261127-0410-f-wgap0-s3`). The results are in §13.10 of `docs/design/live-segmentation.md`. `report --compare RUN1 RUN2 ...` puts the runs side by side.

### Flow heads and `flow-tracking`

`[model] heads = "fg-dist-flow"` gives the network two more outputs, `flow_y` and `flow_x` (1,962,388 parameters instead of 1,962,354 with
the default `"fg-dist"`); the outputs are found by name (`OUTPUT_NAMES` in `train/model.py`). They are trained on Cellpose's flows, computed on
the device after augmentation from the label image (`train/flows.py`: a port of `masks_to_flows_gpu` of Cellpose 4.2.1.1, BSD-3-Clause, with
one deliberate difference: the gradient reads only the cell's own heat, because the whole-image gradient of 4.2.1.1 points about a third of a dense
colony's contact pixels into the neighbouring cell; `docs/superpowers/notes/cellpose-flows-verification.md`). The loss is
`w_flow` × (flow MSE / 2) added to the existing terms (`[train] w_flow`, default 1.0, used only with the flow heads).

`[postprocess]` chooses what the exported file asks webSMLM to do with the maps: `id = "distance-watershed"` (default) or `"flow-tracking"`
(it needs the flow heads: the configuration check refuses the combination otherwise), and for `flow-tracking` `iters` (1 to 2000, default
200), `min_sink_count` (1 to 10000, default 10) and `sink_dist_min` (0 to 1, default 0.1), written into the file. The foreground threshold and the
seed dynamics still come from `tune`, the minimum area from `[tune] min_area_um2`. `train` reads `[postprocess]`, because the best checkpoint
is chosen by the validation mAP after post-processing: set it before training (a change after `train` has finished is refused). `eval`,
`tune`, `export` and `check` run the chosen post-processing through the bridge (`segPostFlowTracking`).

A flow training step is about 2.8 times slower (0.0916 to 0.2528 s per step at batch 32, crop 256, bf16 on the RTX 4500 Ada), so the default
30,000 steps take about 2.1 hours. A four-head short run, the one `tests/cpu/test-segmodel-flow-e2e.mjs` makes (200 steps; about 90 seconds
on a CUDA card, where `run.device=auto` picks it; a model that segments badly and is not kept):

```sh
python tools/segmodel/segmodel.py all --config config/smoke.toml --from download --offline --no-baseline --to export   --set run.device=auto --set train.steps=200 --set model.heads=fg-dist-flow --set postprocess.id=flow-tracking   --set model.id=p1-flow-smoke --set model.version=0.0.0
```

The full comparison of a fully trained flow model against 2.0.0 (ablation A1, gate G1d; the 200-step model above checks plumbing only) is planned in `docs/superpowers/notes/p1-ablation-a1.md`; it has not
been run.

### The dense stress set

`[synth.stress]` holds the generator's packing and noise levers, with the former constants as defaults, so at the defaults every scene and
every dataset hash is unchanged: `colony_n` (cells of an ordinary colony, an integer range), `area_fraction` (the scattered packing's area
fraction), `p_scattered` (the share of scenes with scattered packing) and `shot_scale` / `read_scale` (shot noise and read noise multipliers at
the same mean ADU). A key away from its default enters the synthetic dataset's hash. The stress set of gate G1b is defined in
`segmodel/synth/generate.py` (`STRESS_SEED`, `STRESS_OVERRIDE`, `stress_cfg()`): every scene a confluent monolayer covering half to all of a
512 px field at 65 nm per pixel (232 to 407 cells in the 12 scenes the test uses), low camera fill, its own seed. It is not a pipeline step:
`tests/test_flow_roundtrip.py` uses its labels only, and no command renders and scores it yet.

### Making a run faster on one PC

The defaults train exactly as before. The settings below change only how fast a run goes; set them with `--set`
(or in an overlay file), most effective first. The numbers are measurements from the reference workstation on 2026-11-26 (Windows 11,
24 cores, RTX 4500 Ada 24 GB, 63 GB RAM, batch 32, crop 256, bf16), not promises. One training alone ran at
9.36 steps per second.

1. `train.async_validation=true`. Blocking validation costs about a third of a 30,000-step run (64 scenes through
   one Node bridge, about 60 seconds per 1,000 steps). With this switch the validation of each checkpoint runs in
   a worker thread while training goes on, and gives the same value as the blocking one: a 2,100-step run with
   two validations went from 5.95 to 9.25 steps per second (1.56 times). Ctrl+C then also waits for the
   validation in flight.
2. `train.channels_last=true` and `train.cudnn_benchmark=true`. Alone 13.1 and 9.8 steps per second, both together
   13.7 (14.3 with 6 loader workers). A paired test (seeds 1234 to 1236, 5,000 steps, the baseline against both
   switches) gave a mean difference of +0.0006 mAP at step 5,000 with the loss identical, well inside what two
   runs of one seed already differ by (0.0005 to 0.003, GPU non-determinism; different seeds differ by up to 0.07).
3. `train.num_workers=6` (4 to 6). 4 loader workers match 8 at 10.4 GB of RAM per run instead of 18.0 GB; 2 workers
   are loader-bound (6.8 steps per second). The default (-1) is the smaller of `train.loader_cap` (8) and the
   cores minus one; an explicit number is capped by `train.loader_cap` too.
4. `tune.workers=4` (4 to 8). `tune` on the default run's model took 45.6 minutes with 4 workers under load against
   109.7 minutes serial, and writes the same `tune.json` for any count. Each worker needs about 0.9 GB of working
   memory and 2.9 GB of commit charge, so memory limits the count before the cores do.
5. One training at a time. Two concurrent trainings gave 7.85 steps per second in total and three 7.68, less than
   one alone.
6. Keep other CPU-heavy work (`synth`, `tune`, `eval`, a browser) away from the trainer. With such work running
   beside it the stream reached about 10 to 11.5 steps per second instead of 14.3, and a 15,000-step arm took
   about 28.5 minutes; background jobs cost it about 18 percent while they run.

The set passed for the Phase 3 arms was
`--set train.cudnn_benchmark=true --set train.channels_last=true --set train.num_workers=6 --set train.async_validation=true --set tune.workers=4`
on the command line (`config/default.toml` is unchanged). Every arm of a comparison must use the same switches, and
the default run made without them (B3 in the Phase 2 notes) is a baseline run, not an arm.
`train.compile=true` does not work on the reference workstation: the training environment has no Triton, and the run stops with a
message that names the missing backend.

The report's "Training throughput" section (and `report --compare`, as `throughput_*` columns) shows what a run
achieved: wall steps per second, compute step time, loader wait, validation share, peak graphics memory, loader
workers and how many other runs overlapped it. "n/a" means the log lacks an input, for example in a run made before
these entries existed. A run resumed after a hard stop can show a slightly too high rate.

### Gate 4: blind human annotation

Gate 4 compares the model with people on real brightfield fields. It is not a pipeline step (not in the table
above, not part of `all`, no marker): it runs from `tools/segmodel` with the Python of the training environment
(`%LOCALAPPDATA%\webSMLM\segmodel\venv-train\Scripts\python.exe`, the one `setup` makes).

```sh
cd tools/segmodel
python -m segmodel.gate4 export --out ../../temp/segmodel/gate4
python -m segmodel.gate4 score --key ../../temp/segmodel/gate4/key/key.json \
    --annotator A=<A's folder of label TIFFs> --annotator B=<B's folder> \
    --run ../../temp/segmodel/runs/<run id> --out ../../temp/segmodel/gate4/report
```

- **`export`** writes two folders into a new `--out` (never reused: a folder that already holds files is refused).
  It exports the two Cas12a fields of `temp/segmodel/data/prepared` (run `prepare` first). `--set NAME` (repeatable)
  replaces them with other prepared sets, `--image FILE` (repeatable, a raw 2D TIFF, all with one `--pixel-nm N`) adds
  the lab's own fields, `--seed` sets the blind order, `--protocol FILE` another protocol.
  - `handout/`: `F01.tif` and `F01.png` (the raw image, and the same stretched to 8 bit), `F02.tif`, `F02.png`, ...
    in a seeded shuffled order, `PROTOCOL.md` (a copy of `segmodel/gate4/assets/gate4-annotation-protocol.md`,
    rules version v1) and `rois_to_labels.ijm` (Fiji macro: ROI Manager to label image, ends with the number of cells it drew; never run in
    Fiji so far).
  - `key/key.json`: per blind id the set, image id, source sha256, pixel size and size, plus the seed and the
    protocol version. **The key names which image is which: keep it away from the annotators and give each of
    them a copy of the `handout/` folder only.**
- **Annotators** (one or two, working alone) return a folder with one label TIFF per field, named like the field
  (`F01.tif`, ...): 16-bit, 0 = background, one whole number per cell, the field's size.
- **`score`** reads the key, one or two `--annotator NAME=DIR` folders and the methods: `--run RUN_DIR` supplies
  `model`, `omnipose_tuned`, `watershed_tuned` and `fiji` (the Fiji regions of the prepared sets), `--pred NAME=DIR`
  (repeatable) adds or replaces a method with any folder of `<image id>.npy` or `.tif` masks. `--boot` (2000 draws),
  `--grid` (4 x 4 blocks per field), `--seed` and `--prepared` have defaults. It refuses a label image of the wrong
  size or type, or with fewer than 20 cells, and warns about a cell in several pieces or below 30 px.
  It prints the counts, the bootstrap time and the two report paths, and writes `--out/gate4_report.md` and
  `gate4_report.json`: the fields, the headline per method and annotator and their mean (mAP over IoU 0.50 to 0.95,
  F1 at IoU 0.5, merges + splits per 100 reference cells, each with its 95 % paired block-bootstrap interval), the
  ceiling (annotator A scored against B, with two annotators), the paired differences (`model` minus each other
  method, with a one-line reading taken only from whether the interval is above zero, contains zero or is below
  zero), the cells per field, the warnings and the limits (the interval measures cell sampling inside these fields,
  not field to field; no pass or fail is stated, the margin is yours; the protocol version). The JSON keys are
  `format`, `version`, `protocol_version`, `seed`, `boot`, `grid`, `n_blocks`, `reference_method`, `fields`,
  `annotators`, `methods`, `ceiling`, `differences`, `warnings` and `limits`.

Its tests are `tests/test_gate4_export.py`, `test_gate4_score.py` and `test_gate4_protocol.py`; they use synthetic
stand-in fields and annotators and never read `temp/`.

## How long it takes on the reference workstation

RTX 4500 Ada (24 GB), 24 processor threads. Only measured numbers are given. "B3" is the default run (30,000
steps, blocking validation, none of the speed switches); the finalists used the switches and async validation of
"Making a run faster on one PC", with other work running beside the trainer. The figure that depends on the
graphics card (`train`) was taken with nothing else on it; the short run's row says what else was running.

| Step | Time |
|---|---|
| Unit tests (`segmodel.py test`, short run included) | about 7.5 minutes: 561 tests in 448 s on a quiet PC, nothing skipped (the short run inside it took 55 s) |
| Short run, all steps (`tests.test_smoke`, CPU only, headless) | 63 seconds of step time, 64 s wall (the limit is 10 minutes): download 0 s, prepare 0 s, synth 4 s, train 24 s, tune 4 s, eval 14 s, export 4 s, check 11 s, report 0 s. Measured with a training run on the same PC, so it is an upper bound; the same chain took 55 s inside the last whole-kit run on a quiet PC. |
| `synth`, 128 px images | 8.7 images per second (8 processes) |
| `synth`, 512 px images (the default) | 0.94 images per second with 8 processes: the default 6,600 images took 117 minutes. 1.9 to 2.1 with 14 processes alone; 0.6 to 0.9 beside a training run, which loses about 18 percent of its speed while the synthesis runs. |
| `train` | 9.5 steps per second at batch 32 and crop 256, using 2.6 GB of graphics memory (9.36 again on 2026-11-26; 13.7 with `channels_last` and `cudnn_benchmark`, see "Making a run faster on one PC"). Time for 30,000 steps: 83 minutes for the default run B3; 41 to 50 minutes for a finalist with the switches and async validation (12.2 to 12.7 steps per second, `tune` and `eval` running beside it); a 15,000-step arm took 23 to 34 minutes. |
| `tune` on the default run's model | 109.7 minutes serial (B3); 45.6 minutes with `tune.workers=4` beside a training run; about 10 minutes with 12 workers alone, about 11 times faster than serial (2026-11-26) |
| `eval`, `downstream`, `export`, `check`, `report` on B3 | 14 minutes, 40 seconds, 1.8 minutes, 4.5 minutes and 35 seconds |
| `baseline` (Omnipose and watershed, once, on the shipped model's run) | about 59 minutes on the PC with nothing else running: the watershed grid about 28 minutes, the Omnipose job (4,214 image-settings) about 26 minutes, scoring the rest |
| `all` from `train` to `report` on B3, earlier steps done | 3 h 33 min: train 83 min, tune 110 min, eval 14 min, downstream 40 s, export 1.8 min, check 4.5 min, report 35 s |
| `check` (short-run model, no browser window) | about 13 seconds |
| `fixtures --trained` | about 25 seconds |

## Troubleshooting

- **`Python 3.12 not found`** (from `setup`): install Python 3.12 from python.org with "py launcher" ticked,
  or run `uv python install 3.12`, then run again. You may start the kit with any Python 3.11 or newer.
  On the reference workstation `py -3.12` does not work, but the `python3.12` that uv installs is found.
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

- **Licence records.** On the reference workstation, only the inSiliScope module has an acceptance record
  (`temp/segmodel/data/licences_accepted.json`). The two Cas12a fields (CC-BY-4.0), the three EPFL movies (terms
  not verified) and the Omnipose weights (NonCommercial, comparison only) are in use without a record: the kit
  needs none for files that are already on disk. If you want the records, run
  `python tools/segmodel/segmodel.py download --accept-licences` (it also records sources already on disk).
- **Condenser asymmetry.** The pinned inSiliScope module puts a phase cell's image up to 0.15 px off its
  outline along +y. It is small and accepted; the fix belongs upstream and changes every dataset.
- **Aberration indices.** The generator reads "Zernike j = 5 to 11" as Noll indices and sets the module's OSA
  options 3, 5, 7, 8, 6, 9, 12. Please confirm that is the set you meant.
- **The generator is slower than first planned** (0.94 images per second at 512 px with 8 processes, 117 minutes for the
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
  with the Fiji watershed masks, not accuracy. The gate 4 tooling (above) waits for annotators. The final targets
  for downstream tracking (gate 5) and for the out-of-range flags (gate 6) are yours to set.
- **Disk.** Images are stored as 32-bit floats (about 17 GB per default dataset).
- **Phase 3 results and decisions.** The first full run, its arms and finalists and the gates are in §13.10 of `docs/design/live-segmentation.md`; the decisions it left open: whether
  `p1-wgap0` (`w_gap = 0`) becomes the kit default, the `p3-flips` tie, the generator choice, the gate 6 misses on
  N2 and N3, the gate 7 CPU miss (2048 x 2048 with 4 workers, 251 s against 180 s), and uploading the model file as
  a release asset.

## For developers

The kit's unit tests (including the end-to-end short run):

```sh
python tools/segmodel/segmodel.py test
```

`WEBSMLM_SEGMODEL_SKIP_SMOKE=1` leaves the short run out (a reviewer sets it). The whole run took 448 s on a quiet
PC (561 tests, the short run 55 s of it).

The small model files for the browser tests, regenerated (the same bytes every time, under 300 KB in total;
three models trained for 300 steps on synthetic images, the third with four heads and flow-tracking, plus their
reference cases):

```sh
python tools/segmodel/segmodel.py fixtures --trained --out tests/fixtures/segmodel
python tools/segmodel/segmodel.py fixtures --bench       # the latency-bench model, temp/segmodel/bench/
```

`fixtures --trained` needs Node and the downloaded inSiliScope module. The command stops with a message when
the fixtures exceed their 300 KB budget: shrink the cases, do not raise the budget.

The browser tests and the bench that use these files live in `tests/` (see `tests/README.md`):

```sh
node tests/io/test-segmodel-format.mjs
node tests/cpu/test-segmodel-cpu.mjs
node tests/cpu/test-segmodel-ui.mjs
node tests/cpu/test-segmodel-headless.mjs
node tests/cpu/test-segmodel-parity.mjs [--adapter default|high|both] [--no-gpu]
node tests/cpu/test-segmodel-regression.mjs    # contract-1 outputs pinned by SHA-256 (the bundled 2.0.0 and the fixtures)
node tests/cpu/test-segmodel-flow-tracking.mjs
node tests/cpu/test-segmodel-flow-model.mjs
node tests/cpu/test-segmodel-flow-e2e.mjs      # trains a 200-step four-head model with this kit; prints SKIP and the command without the environment
node tests/gpu/test-segmodel-gpu.mjs          # needs WebGPU; prints SKIP without it
node tests/livestream/test-segmodel-livestream.mjs
node tests/gpu/bench-segmodel.mjs [--full] [--model FILE]
```

`test-segmodel-parity.mjs` also checks any model file against its cases file:
`--model <file.safetensors> --cases <cases.safetensors> [--json <path>]`. On a laptop with two graphics
cards Chrome picks the integrated one; the parity test's `--adapter high` and the bench use the discrete one
(`launchPage({highPerfGpu: true})`, or `WEBSMLM_HIGH_PERF_GPU=1`).
