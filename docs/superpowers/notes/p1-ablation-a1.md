# P1 ablation A1: the v2 architecture with flow heads against 2.0.0 (gate G1d)

**G1d is NOT yet measured.** Nothing in this note has been run as a full training: P1 delivered the code, the flow targets
(G1a), the oracle round trip (G1b) and the determinism and plumbing checks (G1c, `tests/cpu/test-segmodel-flow-e2e.mjs`, which
trains only a 200-step smoke model). The numbers below are an empty table to fill in after the run.

A1 asks one question (design `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §9, G1d): does the same network trained with
the Cellpose flow heads and segmented by `flow-tracking` do at least as well as 2.0.0 on (a) the 15 held-out DeepBacs frames and (b)
the dense stress set? The rule is "reported; flows kept for P3 unless worse on (a) beyond the interval". The name A1 has nothing to do
with `tools/segmodel/config/ablations/a1-focus-one-side.toml`, an arm of the v1 recipe study.

## What 2.0.0 is, and what A1 changes

2.0.0 (`models/segmentation/rod-bf-unet16-2.0.0.safetensors`, sha256 `62c90a57…b3f4`) is the export of the kit run
`20261130-2159-d2-r15-s1234` in the work directory `temp/segmodel-d2` (seed 1234, 15 % real DeepBacs crops, `px158`, `w_gap = 0`; its stored
`config.toml` is the recipe). The exported file in that run's `export/` folder has the same sha256 as the shipped file.

A1 uses that stored `config.toml` as an overlay and changes only `[model] heads`, `[postprocess] id` and the model's name, id and
version (so the file cannot be mistaken for 2.0.0). Checked with `segmodel.config.load`: the resolved configuration differs from the
2.0.0 run in exactly these keys, and the `[synth]` hash is identical, so the synthetic dataset in `temp/segmodel-d2/data/synth/` is reused.
`train` reads `[postprocess]` (the best checkpoint is picked by validation mAP after post-processing), so the post-processing is chosen before
training; changing it later is refused.

## 1. Training (do not run in P1)

From the repository root, in a shell with `python` on the PATH (the kit starts its own training environment):

```sh
python tools/segmodel/segmodel.py all \
  --config temp/segmodel-d2/runs/20261130-2159-d2-r15-s1234/config.toml \
  --work-dir temp/segmodel-d2 \
  --offline --no-baseline --to check \
  --set run.name=p1-a1-flow \
  --set model.heads=fg-dist-flow --set postprocess.id=flow-tracking \
  --set model.id=rod-bf-unet16-flow --set "model.name=Rod bacteria BF flow A1" --set model.version=0.1.0 \
  --set check.headless=true
```

- It prints the new run id, `<yyyymmdd-hhmm>-p1-a1-flow`; every later command takes it as `--run <id>` with `--work-dir temp/segmodel-d2`.
- Steps run in the kit's order and finished ones are skipped: download (offline verification), prepare, synth (the 2.0.0 dataset, reused), train,
  tune (the grid of foreground threshold and seed dynamics now runs through `flow-tracking`), eval, downstream (against the Fiji masks only,
  because of `--no-baseline`), export, check (the page loads the file and reproduces the kit's maps, flow maps and labels). `report` is not in
  the command: run `python tools/segmodel/segmodel.py report --work-dir temp/segmodel-d2 --run <id>` after it.
- Outputs, all under the git-ignored `temp/`: `temp/segmodel-d2/runs/<id>/` (`checkpoints/`, `train_log.jsonl`, `deployed.pt`, `tune.json`,
  `eval/model__rod-bf-unet16-flow-0.1.0/<set>/{metrics.json,masks/}`, `export/rod-bf-unet16-flow-0.1.0.safetensors`, `check.json`).
  **The model file is never committed and never put in `models/segmentation/`.**
- Nothing before `train` should report out of date: P1 changed `[model]`, `[train]` and `[postprocess]`, not `[synth]` or prepare's inputs. If
  `all` reports `synth` or `prepare` out of date, stop and find out why before going on: re-running `synth` regenerates the whole dataset
  (6,000 scenes).
- **Duration.** The flow targets make a training step about 2.8 times slower (P1 task 5, batch 32 × 256, bf16, RTX 4500 Ada: 0.0916 → 0.2528
  s/step), so 30,000 steps take about 2.1 h instead of about 46 min at those step times, followed by `tune` and `eval` (tens of minutes; the kit
  README measured 45.6 min for `tune` with 4 workers on the default run). Nothing else should run on that GPU meanwhile
  (`tools/segmodel/README.md`, "Making a run faster on one PC").
- `train.cudnn_benchmark`, `train.channels_last`, `train.async_validation` and `train.num_workers` are set the same way as in the 2.0.0 overlay
  (they are inside its stored `config.toml`), so the speed switches do not differ between the two runs.

## 2. Evaluation

### (a) The 15 held-out DeepBacs frames (fields pos2, pos5, pos7), at 158 nm per pixel

`eval` already scores the set `deepbacs-ecoli-bf-test` (it is in `[data] test_sets` of the overlay) and writes the A1 masks to
`temp/segmodel-d2/runs/<id>/eval/model__rod-bf-unet16-flow-0.1.0/deepbacs-ecoli-bf-test/masks/<frame>.npy`; the 2.0.0 masks are in
`temp/segmodel-d2/runs/20261130-2159-d2-r15-s1234/eval/model__rod-bf-unet16-2.0.0/deepbacs-ecoli-bf-test/masks/`.

Side by side (pooled numbers, no interval):

```sh
python tools/segmodel/segmodel.py report --work-dir temp/segmodel-d2 --compare 20261130-2159-d2-r15-s1234 <id>
```

Paired block-bootstrap intervals come from `python -m segmodel.gate4 score` (kit `gate4`: whole-field `eval.metrics` numbers, 95 % paired
intervals over 4 × 4 blocks per field, 2000 draws, and the "model minus the other method" differences). `gate4 export` accepts one image folder
per prepared set, and the 15 frames form one set of 15, so each frame becomes a one-image set in a scratch `prepared/` folder, and the dataset's
human outlines play the annotator. Verified once on 2026-12-17 with the 2.0.0 masks given as both methods: the headline reproduces 2.0.0's
published numbers on these frames (mAP 0.500, F1 at IoU 0.5 0.822, merges + splits 10.1 per 100 cells) and the difference is exactly zero.

```sh
# the scratch folder; <S> is any new folder outside the repository
python - <S> <<'PY'
import json, os, shutil, sys
S = sys.argv[1]
src = r"temp/segmodel-d2/data/prepared/deepbacs-ecoli-bf-test-px158"          # the frames as eval scores them (512 x 512, 158 nm)
frames = sorted(d for d in os.listdir(src) if os.path.isdir(os.path.join(src, d)))
for f in frames:
    shutil.copytree(os.path.join(src, f), os.path.join(S, "prepared", "g1d-" + f, f))
open(os.path.join(S, "sets.txt"), "w").write(" ".join("g1d-" + f for f in frames))
PY
cd tools/segmodel
python -m segmodel.gate4 export --out <S>/export --prepared <S>/prepared $(for s in $(cat <S>/sets.txt); do printf -- '--set %s ' $s; done)
python - <S> <<'PY'                                                            # the human outlines as the annotator, named by blind id
import json, os, shutil, sys
S = sys.argv[1]
key = json.load(open(os.path.join(S, "export", "key", "key.json")))
os.makedirs(os.path.join(S, "gt"), exist_ok=True)
for f in key["fields"]:
    shutil.copyfile(os.path.join(S, "prepared", f["set"], f["image_id"], "labels.tif"), os.path.join(S, "gt", f["blind_id"] + ".tif"))
PY
python -m segmodel.gate4 score --key <S>/export/key/key.json --annotator GT=<S>/gt \
  --pred model=<A1 masks folder above> --pred v2=<2.0.0 masks folder above> --out <S>/report
```

`<S>/report/gate4_report.md` has the headline per method and the paired differences (`model` = A1, minus `v2` = 2.0.0: a positive mAP or F1
difference means A1 is better; the reading column says whether the interval is above, around or below zero). Use the Windows `\` spelling for
paths there (the kit prints them that way); on Windows run these from a shell where `python` is the kit's training environment
(`%LOCALAPPDATA%\webSMLM\segmodel\venv-train\Scripts\python.exe`), as in the kit README's Gate 4 section.

### (b) The dense stress set: NOT wired to a command yet

What exists: the set's definition in `tools/segmodel/segmodel/synth/generate.py` (`STRESS_SEED` 20261217, `STRESS_OVERRIDE` = 512 px at 65 nm,
`stress_cfg(cfg)` = every scene a confluent monolayer covering U(0.5, 1) of the field, low camera fill U(0.03, 0.15), `p_scattered` 0; 232–407
cells per scene in the 12 scenes of the G1b test), and `tools/segmodel/tests/test_flow_roundtrip.py` (G1b), which needs labels only. What does
not exist is a step that renders the scenes with the optics and the camera and scores two models on them. The outline, not yet run:

1. Render scenes 0..N−1 with `generate_scene(STRESS_SEED, i, "stress", stress_cfg(cfg), wb, ib, STRESS_OVERRIDE)` (needs Node and the pinned
   inSiliScope module; `wb`/`ib` are the two bridges, as in `eval.evaluate.render_n3`), N ≥ 12, fixed in advance.
2. Score each model on the records `(image, labels, {**meta, "image_id": …, "pixel_size_nm": 65.0, "labels_kind": "synthetic:true-footprint"})`
   with `eval.evaluate.score_set(records, Predictor(ctx, bridge), cfg, method, "stress", out_dir)` once per run (A1 and the 2.0.0 run each use
   their own `deployed.pt`, `tune.json` and `ood.npz`); `score_set` writes `metrics.json` and `masks/<image id>.npy`.
3. For the paired intervals, write each scene as a one-image prepared set (`image.tif`, `labels.tif`, `meta.json` with `source_sha256` and
   `pixel_size_nm`) and repeat the gate4 recipe of (a) with the two mask folders.

Building that scorer is the first job of the A1 session (or of P3 §7.2, which owns the stress set). The G1d(b) cell stays empty until then.

## 3. Results (to be filled in; nothing here has been measured)

Pooled whole-field numbers with the 95 % paired block-bootstrap interval of the difference (A1 minus 2.0.0). For orientation only, the 2.0.0
column of (a) is the model card's number (`models/segmentation/README.md`), not a new measurement.

| Set | Metric | 2.0.0 | A1 (flow) | A1 − 2.0.0 [95 % interval] | Reading |
|---|---|---|---|---|---|
| (a) 15 held-out DeepBacs frames | mAP (IoU 0.50 to 0.95) | 0.500 | | | |
| (a) | F1 at IoU 0.5 | 0.822 | | | |
| (a) | merges + splits per 100 cells | 10.1 | | | |
| (b) dense stress set | mAP (IoU 0.50 to 0.95) | | | | |
| (b) | F1 at IoU 0.5 | | | | |
| (b) | merges + splits per 100 cells | | | | |
| synth-test (300 scenes, `eval`) | mAP, F1 at IoU 0.5 | 0.7091, 0.9189 | | | |

Decision rule (spec §9, G1d): flows are kept for P3 unless A1 is worse than 2.0.0 on (a) beyond the interval. Whatever the table says, state the
run id, the commit of the kit at the time of the run, and that G1d was measured from it.
