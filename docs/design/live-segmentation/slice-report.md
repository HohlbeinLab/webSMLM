# Task S: does synthetic-only training transfer to the real Cas12a brightfield fields?

Branch `feat/live-segmentation`. Two rounds: round 1 (scattered scenes only) failed on the dense field and
named its cause; round 2 added dense packing and is the result. All Cas12a scores are **agreement with the
Fiji watershed reference** (a full-field partition, regions gated to 50-500 px), not accuracy.

## Question and call

A 1.96 M-parameter U-Net trained only on toy-synthetic bacteria scenes (no real pixel in training or checkpoint
selection), followed by webSMLM's own `segPostDistanceWatershed` (fg 0.5, hMin 0.2): what pooled mAP does it reach on
the two real fields, against Phase 0's watershed-default 0.381, Omnipose-tuned-on-test 0.403 and
watershed-tuned-on-test 0.782 (the reference itself, a ceiling)?

**Call: ADJUST.** Round-2 pooled mAP is **0.119**, below the 0.40 GO line. The route is not refuted: the model
learns the task (synthetic val 0.857, dense scenes 0.818), the sparse field is segmented rod by rod, the dense
field's inversion is gone, and a half of the miss is a reference-convention effect (below). What is left is a
generator gap (spatially varying focus in the dense field) plus a score that cannot reach 0.40 for a correct
footprint. Specific next change at the end.

## What was built (and not)

- `synth/capsule.py`: seeded scene generator (spec 13.9.3 steps 0-2: log-uniform pixel size 65-160 nm, capsule widths
  N(0.85, 0.08) um and lengths LogNormal(2.5 um, 0.30), the 50 % label rule on a g = 4 lattice, per-instance
  max-normalised EDT), toy brightfield optics (thickness map, two Gaussian blurs for a bright core and a halo, slow
  illumination, texture, glare, ranges drawn around values measured on the real fields), webSMLM's own
  `applySimCameraNoise()` through the bridge, optional processed-8-bit export. One PCG64 stream per scene from
  (dataset seed, index). `place_dense()` (round 2) is the new dense packing.
- `train/model.py` `SegUNet` (1,962,354 parameters after BN folding, tested), `train/slice_train.py`,
  `eval/slice_eval.py`, `synth/measure_real.py`, `synth/measure_coverage.py`. 33 kit tests pass.
- **Not built**: inSiliScope optics (not on this PC), colony packing as the spec describes it, septa, debris, the 10-command
  kit, `to_graph()`. The dense packing is a cheaper stand-in (below). Optics are a toy: a poor score may reflect that.

## Measured on the real fields

Cells = Fiji regions gated to 50-500 px (503 cells over both fields). Fields are 243x248 and 242x244 px at 119 nm.

| quantity | Targeting | Scrambled |
|---|---|---|
| P1 / P99 of the 8-bit image | 26 / 195 | 21 / 211 |
| cell coverage, Fiji gated regions (include spill) | 0.622 | 0.978 |
| cell coverage, global Otsu (bright = cell) | 0.311 | 0.607 |
| cell peak (normalised, median) / gap minimum between cells | 0.74 / 0.21 | 0.77 / 0.29 |
| noise (Immerkaer, fraction of P1-P99) | 0.017 | 0.019 |
| background illumination P5-P95 (relative) | 0.94-1.24 | |
| isolated-cell profile: peak / minimum (normalised) | 0.75 / 0.25 at 4.5 px | |

Fiji cells over both fields: median area 178 px, length 26.1 px (P10-P90 16.0-37.3), inscribed width 8.6 px
(7.1-10.8). Both fields are locally aligned domains of 6-15 parallel rods in a brick pattern with random axial
offsets, separated by walls, with touching cells and small dark voids; Targeting has one dense colony and bare
background, Scrambled is a confluent monolayer with one out-of-focus cluster and a bright glare spot.
Coverage by Otsu (0.31, 0.61) is the better cell-area estimate; the 0.98 is polygon spill.
**Caveat on the optics priors:** the toy edge-profile fit in `measure_real.py` is poorly conditioned (core and halo
amplitudes trade off; re-run today it sits on its upper bound: c 4.8, h 5.0, sigma1 0.21 um, sigma2 0.30 um, rms 0.068), while
the draw ranges in `appearance()` (c 0.8-1.8, h/c 0.63-1.9, sigma1 0.06-0.18 um, sigma2 0.33-0.75 um) came from an earlier fit.
Montages look right, but the profile match was not re-verified.

## Round 1 (scattered packing, area fraction 0.02-0.35), the diagnostic

Data `temp/segmodel/data/slice` (train seed 20261118, val 20261119, 1,500 + 100 scenes, 25.8 scenes/s with 16 workers).
8,000 steps, 21.2 min, 11.5 steps/s, 6.7 GB peak. Synthetic val 0.949, **Cas12a pooled 0.017** (Targeting 0.045, Scrambled 0.000);
dilating the labels by 1 px: 0.065. Overlays: Targeting crisp rods; Scrambled **inverted** (dark gaps between cells
labelled foreground). No training scene exceeded 35 % coverage, so "foreground = the minority class" held in
training and fails in a monolayer. A generator-prior gap, not evidence against the route.

## Round 2 (dense packing added)

**Generator change** (`place_dense`, half of the scenes): orientation domains (Voronoi, 40-250 um^2), each filled with a row
lattice of rods (rows spaced by their widest cell, random axial offsets so rows are brick-offset, orientation scatter 1-5 deg),
kept inside a smooth colony mask covering a drawn share of the field (30 % of dense scenes: all of it). Cells start at 0.85 W x 0.80 L, those that
collide at domain walls get three more tries at a random orientation, then 16 growth steps to the drawn size, each followed by a
push-apart relaxation (rigid capsules, centres only); a pair still overlapping after 150 iterations loses its more conflicted
cell. Cells touch (gap 0-0.05 um) and never overlap (tested). Why not the simpler routes: random sequential insertion saturates
at 0.37-0.49 area fraction even with aligned orientations (measured, 30 draws), greedy growth at 0.41, translation-only relaxation of a
random start at 0.51 (it cannot rotate/slide collectively). Achieved area fraction in the data: dense scenes P5/P50/P95/max
0.31/0.55/0.69/0.77, scattered 0.03/0.18/0.33/0.35: this spans the measured Otsu coverage (0.31, 0.61) but not the 0.85-0.9
the brief mentioned. About 10-15 % of lattice cells are deleted at walls. The scattered path is byte-identical for the same
(D, i) (hashed). Data `temp/segmodel/data/slice2`: train seed 20261121, val 20261120, 1,500 + 100 scenes, 9.5 scenes/s
(158 s, dense scenes are ~3-4x slower than scattered; up to 3,500 cells each); median 542 cells per scene. A montage of eight train scenes was
inspected: dense ones read as real monolayers/colonies, not mush (wider end gaps than real; 20 % of scenes have dark cells
on bright, the unchanged contrast-sign prior).

**Training** (same hyper-parameters as round 1): 8,000 steps, seed 1234, 29.2 min including 16 validation passes, 11.5 steps/s,
6.7 GB. Best checkpoint by synthetic-val mAP (64-scene subset): 0.8365 at step 7,500 (final step 0.8326).

### Results (pooled mAP over both fields, 50-500 px gate unless noted)

| row | Targeting | Scrambled | pooled mAP | AP50 | F1@0.5 |
|---|---|---|---|---|---|
| **model, round 2** | 0.184 | 0.082 | **0.119** | 0.363 | 0.532 |
| model, round 1 | 0.045 | 0.000 | 0.017 | 0.090 | 0.165 |
| watershed default (Phase 0) | 0.214 | 0.519 | 0.381 | 0.574 | 0.729 |
| Omnipose tuned on test (Phase 0) | 0.301 | 0.474 | 0.403 | 0.656 | 0.792 |
| watershed tuned on test (Phase 0, = the reference) | 0.518 | 1.000 | 0.782 | 0.886 | 0.940 |
| synthetic val, all 100 scenes, round 2 | | | 0.857 | 0.967 | 0.983 |
| synthetic val, dense (40) / scattered (60) | | | 0.818 / 0.933 | | |
| synthetic val, round 1 (scattered only) | | | 0.949 | 0.998 | 0.999 |

### Controls (diagnostics, never selectors; the ones tuned on the test fields are optimistic)

| control | Targeting | Scrambled | pooled |
|---|---|---|---|
| C1b `expand_labels` k = 0 / 1 / 2 / 3 / 4 px (pooled) | 0.184 / 0.360 / 0.454 / **0.491** / 0.457 | 0.082 / 0.169 / 0.207 / 0.206 / 0.200 | 0.119 / 0.232 / 0.285 / **0.292** / 0.279 |
| C1b round 1, same k | best 0.268 (k = 3) | <= 0.003 | 0.017 / 0.065 / 0.088 / 0.091 / 0.082 |
| C5 prediction vs Fiji cells cut to Otsu-bright, regated (152 / 283 cells) | 0.159 | 0.114 | 0.131 (C5b, from raw labels: 0.132) |
| C2 fg {0.3, 0.5, 0.7} x hMin {0.1, 0.2, 0.4}, best (tuned on test) | | | 0.158 (fg 0.3, hMin 0.4); default 0.119 |
| C3 synthetic val vs real | | | 0.857 vs 0.119: learns the task, does not transfer under this score |

Per field, predicted vs reference (gated): Targeting 200 vs 175 cells, median area 116.5 vs 193 px, width 6.0 vs 8.6 px;
Scrambled 259 vs 328 cells, 101 vs 170 px, 6.1 vs 8.5 px. Predicted foreground fraction 0.41 / 0.55 against Otsu 0.31 / 0.61.
Scrambled also has 165 sub-gate fragments (< 50 px, median 24 px, 13 % of the labelled area); no object exceeds 500 px.
C4 (appearance ablation) was not run: the brief makes it conditional on a real mAP below 0.4 and the round-2 brief limits this round to the dense-packing
change plus C1b and C5; running it would have been a second change without its control.

### What the overlays show (`temp/segmodel/runs/slice-2/overlay-cas12a-*.png`, zoom `zoom-scrambled-a.png`)

- **Targeting**: the foreground map is crisp and the distance map shows one ridge per rod, touching ones in the dense colony
  included (visually cleaner than the reference partition). Contours hug single rods.
  Isolated and glare-saturated rods are found. The reference regions are polygons that spill into the background, which is
  why the plain score is 0.18 while after a neighbour-bounded 3 px expansion (a partition like Fiji's) it is 0.49 with F1@0.5 0.81.
- **Scrambled**: **no inversion any more**: the foreground is white on the rods and black in the dark gaps, and the distance map shows one
  bright ridge per rod. Defects: the out-of-focus cluster in the upper middle (rods rendered as faint parallel stripes) and the soft-focus left
  zone are unlabelled or only partly lit (the stripe-textured rods there have almost no foreground probability); around contacts and
  dim rods the contours break into small fragments (165 of 424 objects), and Scrambled scores 4.6 merges and 4.9 splits per 100 reference
  cells. Contours are jagged at pixel level (watershed on a 6-px-wide rod). No border artefact is visible at
  this zoom, and Targeting's background stays black (no spurious detections).

### What the controls say

1. The 0.017 to 0.119 jump is dense packing: the inversion was the generator's coverage prior (supported by the overlay, the fg fraction
   0.55, and Scrambled 0.000 to 0.082).
2. **Footprint convention is a main factor**: C1b triples the pooled score (0.119 to 0.292) and Targeting goes 0.18 to 0.49; the model's
   rods (6.0 px) sit between the Otsu-bright core (4.5 px) and Fiji's partition regions (8.6 px). Plain mAP against this reference
   cannot reach 0.40 for a footprint that is correct; even tuned Omnipose only reaches 0.403.
3. **Scrambled has a real disagreement beyond convention**: its widths already match the tight reference (6.1 vs 6.1 px) yet C5 is only 0.114 and C1b stops at
   0.21. That is missed or fragmented rods, with the unfocused cluster the visible cause.
4. Capacity is not the limit (C3: dense synthetic val 0.818). Post-processing is not the main lever (C2 best 0.158, still far from 0.40).

## Recommendation: ADJUST

Evidence against STOP: the sparse field is segmented at F1@0.5 0.81 after a convention-matched footprint, the monolayer inversion is gone, the
model trains in 30 min on one GPU from 1,500 scenes, and no round-2 failure points at the route itself. Evidence against GO: plain pooled
mAP 0.119 < 0.40, and the Scrambled field remains well below the dense-field level of the synthetic val.

Specific next changes, in order, each with its control (do not combine them):
1. **Spatially varying defocus in `appearance()`**: blend the sharp and a more blurred thickness image through a smooth random field (and a second,
   partly out-of-focus layer in some dense scenes). Control: Scrambled C5 and the unlabelled-area share of the unfocused cluster.
2. **Re-verify the optics priors**: fix the conditioning of the edge-profile fit (bound or regularise c and h), then compare rendered and real edge
   profiles directly. Control: profile overlay before/after.
3. **Decide the score before Phase 1**: do not gate on plain mAP against a partition-style reference. Use the plain number plus a convention-matched one
   fixed a priori (an expansion rule chosen from the reference's median width, not tuned on the test fields) or a small human-annotated subset.
Suspects from the round-2 brief, ranked by this slice's evidence: per-image percentile normalisation is unlikely (the two fields' P1-P99 ranges are 169 and 190 ADU and Targeting works with the same rule); the bright-cells appearance prior and missing touching-cell optics remain untested.

## Risks the slice cannot rule out

Toy optics (the score is a lower bound on the route, and the halo model was fitted on one isolated-cell profile); two small fields (503 reference cells, one lab and
strain); agreement with Fiji is not accuracy and Fiji's regions are partitions with spill; one training run per round (no seed variance); the dense generator tops out
near 0.77 coverage with brick-lattice domains, which resembles these fields but may not resemble other samples; C1b, C2 and C5 numbers are tuned on or computed from the test fields and are optimistic.

## Reproduce

Python is the training venv (`$LOCALAPPDATA/webSMLM/segmodel/venv-train/Scripts/python.exe`), from `tools/segmodel`.
Round 2 data: `-m segmodel.synth.capsule --out ../../temp/segmodel/data/slice2 --split val --n 100 --seed 20261120 --workers 16 --dense 0.5`, then
`--split train --n 1500 --seed 20261121 ...`. Train: `-m segmodel.train.slice_train --data ../../temp/segmodel/data/slice2 --run ../../temp/segmodel/runs/slice-2 --steps 8000 --seed 1234`
(RTX 4500 Ada, bf16, TF32 off, 29.2 min, 6.7 GB). Evaluate: `-m segmodel.eval.slice_eval --run ../../temp/segmodel/runs/slice-2 --data ../../temp/segmodel/data/slice2 --prev ../../temp/segmodel/runs/slice-1/eval.json`
(102 s). Coverage: `-m segmodel.synth.measure_coverage`; appearance: `-m segmodel.synth.measure_real`. Round 1 used `--steps 8000 --seed 1234` on `temp/segmodel/data/slice`.
