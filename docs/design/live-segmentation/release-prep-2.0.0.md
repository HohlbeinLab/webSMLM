# Release preparation for the model 2.0.0 ("R_v2")

This document covers the model file `rod-bf-unet16-2.0.0.safetensors` of run `20261130-2159-d2-r15-s1234` ("R_v2")
**as it stands on 2026-12-01** (repository at `e7212c7`). It is the text to publish. `release-prep.md` stays as the
record of 1.0.0; its file, `rod-bf-unet16-1.0.0.safetensors`, is unchanged (sha256 `26e6dff16d7f71ce2d331f7dbcd76cc82ebdd95a3e1169d923d97748e872905d`, recomputed today).

Owner ruling, 2026-12-01: 2.0.0 is the model for the release; prepare it without pushing, and wait for the simulated
live experiment first. Nothing here pushes, tags, uploads, publishes or records a licence (section 5).

Every number below was read from the file named for it by `release-prep-2.0.0-gen.py` (kept outside git, in
`.superpowers/sdd/live-segmentation-phase2/`) on 2026-12-01; none was typed in. After a re-export, change the run path in
that script and rerun it: the numbers and hashes follow.

Contents: 0. decide before you publish, 1. 1.0.0 and 2.0.0 side by side, 2. release notes (paste-ready), 3. hash
table, 4. the owner's checklist, 5. what this document does not do.

## 0. Decide before you publish

Three points came up while preparing this. None stops the file from working; each changes what the notes must say, and
two of them change the file. **If you want any of 1 to 3 changed, do it in one re-export before anything is published**,
because a new export changes every hash in section 3. If not, publish as is: the notes below already state them.

| # | The point | What the files show | Options |
|---|---|---|---|
| 1 | The file still calls itself "candidate" | The header `name` is "Rod bacteria BF candidate" (1.0.0: "Rod bacteria BF U-Net"). The name comes from `[model] name` in the run's `config.toml`. | (a) publish under that name. (b) rename: a new export of the run under the new name gives a new file, `model_sha256`, `data_sha256`, file hash and parity cases; the check must run again. Not tried here. |
| 2 | The default Seed dynamics (`h_min` 0.5) is the top value of the range that was tuned over | The tuning grid for `h_min` is 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5. For foreground threshold 0.5 the validation score (mAP on the 4 frames of the real validation field) rises along it: 0.1: 0.2269, 0.15: 0.3293, 0.2: 0.3711, 0.3: 0.4298, 0.4: 0.4697, 0.5: 0.5595. It was still rising at the edge. The real test frames show more splits than merges (7.71 splits against 2.36 merges per 100 cells). | (a) publish with the limitation (the user can raise **Seed dynamics (distance)** in the app; blank = the file's own value). (b) widen the grid (for example to 1.0), tune again on the same validation frames only, export: new hashes. The basis is small (4 frames of one field); **never tune on the test frames**. Larger is not automatically better: on one synthetic validation scene 22 cells were found for 53 true ones at 0.8 (14 merges), against 54 at 0.5. |
| 3 | The out-of-range warning is weaker for a wrong pixel size than in 1.0.0 | Class N3 (synthetic scenes with the pixel size declared 8 times too large or too small): flagged 2 of 8 for 2.0.0, 6 of 8 for 1.0.0. N1 and N2 are unchanged (3 of 3 and 0 of 8 flagged). The bank has 100 windows (85 synthetic and 15 real) against 400 for 1.0.0, and the threshold is 1.068 against 1.031. The 100 was set for every arm of the experiment so that the arm with half real windows could take 50 of the 60 real windows available (board, 2026-11-27); the files do not say that this causes the N3 change. | (a) publish with it stated (it is, in "Limitations"). (b) tune again with a larger bank (`[ood] n_reference`) in the same re-export; the effect on N3 is untested. |

Also known, no decision needed: the weights of 2.0.0 are the checkpoint of step 8,000 of 30,000, the best of
30 validation scores (section 1), not the last one.

Also known, no decision needed: the real-frame numbers are for the 158 nm presentation of the DeepBacs test frames. The frames as given (79 nm per pixel, enlarged by a factor of two) are segmented much worse (F1 at 0.5 0.425 against 0.822); the notes say so.

Also known, no decision needed: against the provisional gate 1 targets of the design document (F1 at 0.5 at least 0.90,
merges plus splits at most 3 per 100, median absolute width error at most 1 px, mAP at least the tuned watershed's + 0.10
and the tuned Omnipose's - 0.05), 2.0.0 meets four on the synthetic test and misses one: merges plus splits are
3.24 per 100 (1.0.0: 2.10, which met all five). The targets are provisional.

Not decisions, but blockers (checklist, section 4 (c)): the app that can open the file is only on this branch and needs
a real merge first; the owner wants the simulated live experiment to finish before anything is pushed; gate 4 (blind
human annotation) has not been done.

## 1. 1.0.0 and 2.0.0 side by side

**Same:** the network. The two files have the identical graph (31 operations) and the identical weight shapes
(1,962,354 weights and biases), the same input description (1 channel, percentile normalisation 1 to 99, clip -1 to 2,
reflection padding to a multiple of 16, 65 to 160 nm per pixel), the same output maps, the same 16-bit storage.

**Different:** what the network learned from, how its checkpoint and defaults were picked, and the out-of-range bank.
From the two runs' `config.toml` files (every setting that differs, apart from run name, device and an out-of-memory
safety switch):

| Setting | 1.0.0 (`20261127-0410-f-wgap0-s3`) | 2.0.0 (`20261130-2159-d2-r15-s1234`) | Meaning |
|---|---|---|---|
| `augment.real_scale` | (not set) | [0.9, 1.1] | random scale applied to real frames |
| `data.real_presentation` | (not set) | "px158" | real frames are resampled to 158 nm per pixel |
| `data.test_sets` | ["synth-test", "cas12a-targeting", "cas12a-scrambled"] | ["synth-test", "deepbacs-ecoli-bf-test", "cas12a-targeting", "cas12a-scrambled"] | adds the 15 real DeepBacs test frames to the test sets |
| `data.train_sets` | (not set) | ["deepbacs-ecoli-bf-train"] | real training source (1.0.0: none) |
| `model.name` | "Rod bacteria BF U-Net" | "Rod bacteria BF candidate" | name written into the file |
| `model.version` | "1.0.0" | "2.0.0" | version written into the file |
| `ood.n_reference` | 400 | 100 | windows in the out-of-range reference bank |
| `run.seed` | 1236 | 1234 | training seed |
| `train.eval_subset` | 64 | 4 | how many validation items pick the checkpoint (1.0.0: 64 synthetic scenes; 2.0.0: the 4 frames of the real validation field) |
| `train.real_ratio` | (not set) | 0.15 | share of training crops cut from real frames |
| `train.validation_set` | (not set) | "deepbacs-ecoli-bf-train" | which data picks the checkpoint (1.0.0: synthetic validation scenes; 2.0.0: the real field pos4) |

Plus the tuned post-processing defaults in the header: foreground threshold 0.5 and 0.5, seed dynamics `h_min`
0.4 and 0.5 (1.0.0 and 2.0.0). The 2.0.0 training scenes are the same 6,000 synthetic scenes (same
`config_sha256` `02a172689ae7ed5a84d9ab4c92c79292983534390ae23ee620ba03b3235ebd90` in both headers) plus 15 real frames of DeepBacs E. coli brightfield (fields pos0, pos1,
pos8; human instance masks; CC BY 4.0), mixed into 15 percent of the training crops.

**Which checkpoint.** The kit exports the checkpoint with the best validation score (`tune` loads `checkpoints/best.pt`).
For 1.0.0 that is its last step (30,000, validation mAP 0.7942 on 64 synthetic scenes). For 2.0.0 it is step
8,000 of 30,000, the best of 30 scores (mAP 0.3709 on the 4 real validation frames); the 22,000 steps
after it scored 0.338 to 0.365, the last 0.343. The curve is noisy and the validation set tiny. The test frames took
no part in the choice, so the test numbers are not affected by it.

**Size.** 1.0.0 is 4,198,632 bytes, 2.0.0 is 4,047,232 bytes. The weights are the same size. The difference of
151,400 bytes is the out-of-range reference bank (204,800 bytes for 400 x 256 sixteen-bit values against 51,200
bytes for 100 x 256) minus the larger header of 2.0.0 (17,168 against 14,968 bytes: more credits and test ids).

**Not an exact retrain.** The synthetic-only arm of the 2.0.0 experiment (real share 0, training seed 1236 and
`w_gap` 0 as for 1.0.0) scored 0.7565 mAP on the synthetic test, against 0.7831 for 1.0.0. The two runs
differ in more than the real frames (table above: the data that picks the checkpoint, the validation subset, the bank).
The files do not record which of these accounts for the gap.

**How 2.0.0 was chosen** (`temp/segmodel-d2/experiments/d2/`, `selection.json`, `veto.json`). The rule was written down
before any run (board, 2026-11-27 14:57): four shares of real crops (0, 0.15, 0.30, 0.50) times three training seeds
(1234 to 1236), twelve runs. A share qualified when the paired difference of the validation mAP (the real validation
field, against the synthetic-only run of the same seed) had a one-sided 95 percent lower bound (t, 2 degrees of
freedom over the 3 seeds) above +0.020 and no seed was negative: lower bounds 0.155 for 0.15, 0.080 for 0.30,
0.153 for 0.50, so all three qualified. The smallest qualifying share, 0.15, was taken, then its median seed (1234).
Two checks came after the choice and both passed: a synthetic-test veto (the mean paired change of the synthetic test mAP
at least 0 and no seed below -0.010; changes +0.0357, +0.0360, -0.0079, mean +0.0213) and, in the same record, a foreground check on the
15 DeepBacs test frames (overlap 0.787, 0.851, 0.859 for the three seeds). The bound measures training-seed noise only: every seed is
scored on the same 4 validation frames.

## 2. Release notes text

Paste everything between the two rulings into the GitHub release page, after replacing `<NAME>`, `<VERSION>` and
`<HASH>`: `<NAME>` is the header's name (today "Rod bacteria BF candidate"; section 0 item 1), `<VERSION>` and `<HASH>` come from
checklist (c) item 1.

---

````markdown
# <NAME> 2.0.0: a learned segmentation model for webSMLM

`rod-bf-unet16-2.0.0.safetensors` (4,047,232 bytes) is a learned cell-segmentation model for **rod-shaped bacteria in
brightfield images**, in webSMLM's model format ("contract 1"). Load it in webSMLM and it proposes an outline for each
cell it finds. It is trained on synthetic scenes plus 15 real brightfield frames of *E. coli* (DeepBacs, CC BY 4.0),
and checked on held-out synthetic scenes, on 15 further real frames with human outlines, and, for agreement only, on
two real Cas12a fields. Read "Limitations" before relying on it.

2.0.0 is the version to use. Version 1.0.0 was trained on synthetic scenes only; on the 15 real test frames it marks, on
average, 95.9 percent of a frame as cell and puts more than half of the frame into cells in 15 of the 15
frames (the human outlines cover 5.0 percent; foreground overlap 0.050). 2.0.0 marks 5.2 percent
(overlap 0.787).

Requires webSMLM <VERSION> or newer (webSMLM.html sha256 <HASH>).

## What the file is

One file holding a small U-Net-style network (31 operations: 2D convolutions, max pooling, upsampling and
concatenation; 1,962,354 convolution weights and biases), its settings, and a reference for the out-of-range
warning. It is the same network as 1.0.0; what differs is what it learned from. webSMLM checks the whole file when it
loads it and runs the network with its own interpreter, on the GPU (WebGPU) when it works and on the CPU otherwise.
**It never executes code from the file.** Everything stays in your browser: nothing is uploaded.

| From the file's header | Value |
|---|---|
| Name, id, version | <NAME>, `rod-bf-unet16`, 2.0.0 |
| Format | `webSMLM-segmodel/1`, contract 1, task "instance-segmentation" |
| Created | 2026-12-01 04:00:51 UTC |
| Input | 1 channel, brightfield |
| Trained pixel size | 65 to 160 nm per pixel |
| Input normalisation | percentile: (value - 1st percentile) / (99th percentile - 1st percentile), clipped to -1 ... 2, not inverted; padded by reflection to a multiple of 16 |
| Outputs | foreground probability and distance map (both sigmoid) |
| Post-processing | `distance-watershed`: foreground threshold 0.5, seed dynamics (h_min) 0.5, minimum cell area 0.1 µm² |
| Out-of-range warning | distance of the image's bottleneck features (256-px windows, 5 nearest of 100 reference windows, 85 synthetic and 15 real) above 1.068 |
| Weights | 16-bit floats (biases 32-bit) |
| Licence of the file | MIT (SPDX `MIT`; https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE) |

## Trained on synthetic scenes and 15 real frames

Most of the training is synthetic: 6,000 scenes of 512 px, rod-shaped cells drawn as capsules (geometry after SyMBac,
own code), rendered through inSiliScope's brightfield optics at pixel sizes from 65 to 160 nm, then given random
illumination and webSMLM's camera-noise model, from recorded seeds. In 15 percent of the training crops the scene is
replaced by a crop of one of 15 real DeepBacs *E. coli* brightfield frames (fields pos0, pos1 and pos8, with their
human cell outlines), resampled to 158 nm per pixel and scaled at random by 0.9 to 1.1. One further real field (pos4,
4 frames) and synthetic validation scenes picked the checkpoint; the same 4 frames set the post-processing defaults, and
the out-of-range reference partly consists of 15 real windows. The test frames (fields pos2, pos5 and pos7, 15 frames)
and the two Cas12a fields were not used for training or tuning; the file's header lists them as test-only. The share of
real crops (0.15) was chosen among four on validation scores only, by a rule written before the runs; two pass or fail
checks on held-out data (synthetic test scenes, and the foreground on the real test frames) came after that choice and
were passed.

## How to use it in webSMLM

1. Download the file. Optionally check it (see "Check your download").
2. Open webSMLM, set **Pixel size (nm)** at the top of the sidebar to your image's pixel size, and load your
   brightfield image with **Load data**.
3. Open the section **(Caution!) Single-particle tracking**, tick **Apply segmentation**, and press **Load model**.
   Choose the `.safetensors` file. (Choosing it with **Load data** does the same.) The model is added to
   **Segmentation method** and selected. What is segmented is automatic: a loaded source image once; otherwise a
   one-frame image once; otherwise, for a movie, the frame you are looking at, live.
4. Optional: **Foreground threshold** and **Seed dynamics (distance)** (blank or 0 = the model's own 0.5 and
   0.5; a change re-runs only the cell splitting), **Invert intensity** (flips the image the network sees; only
   for images whose contrast is the opposite of the training images), and **Min./Max. cell area (px)** (only the
   cells inside the limits are drawn and tracked).
5. Inside 65 to 160 nm per pixel the network sees the image at its own resolution. Outside that range webSMLM
   resamples the image to the nearer bound and says so in the log; beyond a factor of 4 it refuses.
6. If the log shows `!!! Segmentation model: this image looks unlike ... training images`, that is advice to check
   the result, the image type and **Pixel size (nm)**. It is not a probability that the masks are wrong or right (see
   Limitations).

Headless: `analyze({segmentationModel, segmentationSource})`, or the command-line tool's `--segmentationModel` and
`--segmentationSource`.

## Measured results

All numbers are from one PC (Windows 11, Intel Core Ultra 9 285, NVIDIA RTX 4500 Ada and the integrated Intel
Xe-LPG, Chrome 158) on 2026-11-30 and 2026-12-01. "Gates" are the pass or fail checks of the design document
`docs/design/live-segmentation.md` (section 13.13). 1.0.0 is shown beside 2.0.0 where it was measured the same way.

**Real brightfield, 15 held-out *E. coli* frames with human outlines (DeepBacs fields pos2, pos5, pos7; 1,142
cells), presented at 158 nm per pixel (every second pixel of the 1024 x 1024 frames as given).** These are the dataset's own human outlines, from the same lab and protocol as the training frames, so
expect lower numbers on images from elsewhere.

| | 2.0.0 (kit evaluation) | 2.0.0 (webSMLM, checked separately) | 1.0.0 (webSMLM, same frames) |
|---|---|---|---|
| mAP (IoU 0.50 to 0.95) | 0.5000 | 0.5000 | 0.3187 |
| F1 at IoU 0.5 | 0.8217 | 0.8217 | 0.6516 |
| Precision / recall at 0.5 | 0.7788 / 0.8695 | | |
| Merges / splits per 100 cells | 2.36 / 7.71 | 2.36 / 7.71 | 7.27 / 7.71 |
| Foreground overlap (IoU) | 0.7873 | 0.787 | 0.050 |
| Predicted foreground (human outlines: 5.0 percent) | | 5.2 percent | 95.9 percent |
| Frames with over half the frame predicted as cell | 0 of 15 | 0 of 15 | 15 of 15 |

The kit evaluation (the run's own scoring, written into the file's header) and webSMLM's own run agree to within
0.001 on mAP, F1 and foreground overlap for 2.0.0. The webSMLM columns come from running each file in the real app
on the frames and scoring its masks against the dataset's outlines (files in `temp/segmodel-d2/claude-e-realframe-check/`).
1.0.0's header has no real-frame set; its column is that second check only. On these frames 1.0.0 marks nearly the
whole frame as cell, which is why its other numbers are low.

**The same frames as given are segmented much worse.** At 1024 x 1024 and 79 nm per pixel (the dataset's own files, an
enlargement of the 158 nm frames by a factor of two) 2.0.0 reaches F1 at 0.5 0.425 against 0.822 and mAP 0.179
against 0.500, finds 2,509 cells where the human masks have 1,142, and its foreground overlap is 0.093
against 0.787; the out-of-range warning flags 5 of the 15 (scores 0.97 to 1.11, threshold 1.068). The
model was trained and evaluated on the 158 nm version: an enlarged image has no detail at its nominal pixel size.

**Synthetic test scenes (300 scenes, 99,127 cells; never used for training or tuning).**

| Model | mAP (IoU 0.50 to 0.95) | F1 at IoU 0.5 | Precision / recall | Merges / splits per 100 | Median absolute width error |
|---|---|---|---|---|---|
| 2.0.0 | 0.7091 | 0.9189 | 0.9584 / 0.8825 | 2.47 / 0.77 | 0.220 px |
| 1.0.0 | 0.7831 | 0.9507 | 0.9718 / 0.9305 | 1.49 / 0.62 | 0.101 px |

The synthetic scores of 2.0.0 are lower than those of 1.0.0. The chosen seed (1234) is the lowest of the three seeds of
the 2.0.0 recipe (synthetic test mAP 0.7091, 0.7655, 0.7486 for seeds 1234, 1235, 1236); the checkpoint and the defaults were
picked on real frames instead of synthetic scenes; the files do not say how much each of these matters. Against the provisional targets of the design document (section 13.13), 2.0.0 meets four of the five on these scenes; merges plus splits are 3.24 per 100 against a target of at most 3 (1.0.0: 2.10, all five met). The comparison
with webSMLM's watershed and with Omnipose (see the 1.0.0 notes) was not repeated for 2.0.0.

**Real brightfield, two Cas12a fields: agreement with the lab's Fiji regions, not accuracy.** The Fiji regions are
themselves a watershed drawing, so a score here means "agrees with that drawing", not "is correct". Plain masks, no
widening.

| Field (cells in the Fiji regions) | 2.0.0 mAP / F1 at 0.5 | 1.0.0 mAP / F1 at 0.5 |
|---|---|---|
| Cas12a targeting (175) | 0.2499 / 0.632 | 0.2597 / 0.676 |
| Cas12a scrambled control (328) | 0.3145 / 0.690 | 0.3813 / 0.822 |

**Gates 2 and 3, the same answers in the app as in training.** On this file webSMLM's CPU path, the integrated GPU and
the discrete GPU reproduce the PyTorch reference in all 18 test rows (6 cases on 3 paths): maps within the
stated tolerance and labels identical (`check-both.json`).

**Gate 6, the out-of-range warning** (advice to look at the result; thresholds 1.068 for 2.0.0, 1.031 for 1.0.0).

| Image class | Images | Flagged, 2.0.0 | Flagged, 1.0.0 |
|---|---|---|---|
| Synthetic test scenes | 300 | 0 of 300 | 0 of 300 |
| Mean projections of three localisation movies from the EPFL challenge (N1) | 3 | 3 of 3 | 3 of 3 |
| Simulated eukaryotic cells in brightfield (N2) | 8 | 0 of 8 | 0 of 8 |
| Synthetic scenes, pixel size declared 8 times too large or too small (N3) | 8 | 2 of 8 | 6 of 8 |
| Real DeepBacs test frames (report only) | 15 | 0 of 15 (scores 0.28 to 0.31) | not scored |
| Real Cas12a fields (report only) | 2 | 1 of 2 (targeting 0.77, scrambled 1.13) | 1 of 2 (targeting 0.87, scrambled 1.24) |

**Gate 7, latency** (time from a source image to the first paint of the mask; single cold runs, this PC, 119 nm per
pixel; 2.0.0 and 1.0.0 are the same speed, as the network is the same):

| Where it runs | 244 x 242, 2.0.0 | 2048 x 2048, 2.0.0 | 244 x 242, 1.0.0 | 2048 x 2048, 1.0.0 |
|---|---|---|---|---|
| Discrete GPU (RTX 4500 Ada) | 20 ms | 856 ms | 21 ms | 948 ms |
| Integrated GPU (Intel Xe-LPG) | 46 ms | 3,619 ms | 46 ms | 3,609 ms |
| CPU, 4 workers | 849 ms | 32,961 ms | 838 ms | 32,845 ms |
| CPU, 1 worker | 879 ms | 113,894 ms | 884 ms | 113,744 ms |
| CPU, main thread | 787 ms | 111,632 ms | 839 ms | 110,994 ms |

Every latency target of the design document is met by this file. The CPU rows with one worker and with the main
thread were measured after the faster CPU convolution of 2026-11-27, so they are not comparable with the older 1.0.0
notes. Other computers will differ.

**Gate 4, accuracy against Omnipose on blind human annotations: NOT measured.** It needs annotators; the tooling and
the written protocol exist, no annotation has been made. Until it is, the real-frame numbers above (one dataset) are
the only measured statement of accuracy on real images.

## Limitations

- **Rod-shaped bacteria in brightfield only.** Phase contrast, fluorescence, other shapes and eukaryotic cells are
  outside what it was trained for. The real training data is one dataset of *E. coli* (15 frames from three fields);
  other species, microscopes and contrast settings are untested.
- **No blind human test on other data (gate 4 pending).** The held-out real frames come from the same lab and protocol
  as the training frames.
- **Cells are cut apart more often than they are merged on real frames** (7.71 splits against 2.36 merges per 100
  cells on the test frames). The default **Seed dynamics (distance)** (0.5) is the top of the range that was tuned
  over; if your cells are cut in two, raise it in small steps: a large value merges touching cells (on one synthetic validation scene 0.5 found 54 cells for 53 true ones, 0.8 found 22 with 14 merges).
- **The out-of-range warning is advice, and weak in places.** It flagged 0 of 8 simulated eukaryotic scenes, 2
  of 8 scenes with a wrongly declared pixel size (1.0.0: 6), and none of the 15 real test frames, but did flag
  one of the two Cas12a fields. A flipped image is not noticed either: on one real frame with **Invert intensity** on
  the score was 0.97 against the threshold 1.07 (as is: 0.31). A missing warning is not evidence that the image is
  suitable, and a warning is not evidence that the masks are wrong.
- **One provisional synthetic-test target is missed:** merges plus splits are 3.24 per 100 against a target of at most 3.
- **Enlarged images are over-segmented.** On the DeepBacs frames as given (a two-fold enlargement, 79 nm per pixel) the model finds 2,509 cells for 1,142 human ones; give it images at their native sampling (for these frames, every second pixel). The out-of-range warning flagged only 5 of those 15 frames.
- **Pixel size matters.** Between 65 and 160 nm per pixel the image is used as it is; outside that range it is
  resampled, up to a factor of 4. A wrong **Pixel size (nm)** gives wrongly scaled cells.
- **The checkpoint and the defaults rest on 4 frames of one field.** The validation field is small, and the weights are
  the checkpoint of step 8,000 of 30,000, picked from a noisy score curve.

## Licence and data

The file is MIT-licensed (its header says so). Its training data are synthetic scenes produced by webSMLM's own
generator with inSiliScope's brightfield optics (code BSD-3-Clause), and 15 real frames from the DeepBacs *E. coli*
brightfield segmentation dataset, licensed CC BY 4.0. The credit that licence asks for, with the link and the note
that the data were changed, is inside the file's header and repeated here:

> Spahn et al., DeepBacs for multi-task bacterial image analysis using open-source deep learning approaches, Commun.
> Biol. 5:688 (2022); dataset: Spahn and Heilemann, DeepBacs - Escherichia coli bright field segmentation dataset
> (v1, 2021), Zenodo, doi 10.5281/zenodo.5550935. Licence: CC-BY-4.0
> (https://creativecommons.org/licenses/by/4.0/legalcode). Used as training data: the images were resampled and the
> model weights are derived from them.

The two Cas12a fields and the Omnipose weights were used for testing and comparison only; Omnipose (non-commercial
licence) is not part of this file or of webSMLM.

## Check your download

SHA-256 of `rod-bf-unet16-2.0.0.safetensors`:
`62c90a571a35c2699b370f2d61846cfba375fbf0b1dbc51ebc905abd5900b3f4`

```
certutil -hashfile rod-bf-unet16-2.0.0.safetensors SHA256     (Windows)
sha256sum rod-bf-unet16-2.0.0.safetensors                     (Git Bash, Linux)
shasum -a 256 rod-bf-unet16-2.0.0.safetensors                 (macOS)
```

The two values must be identical (ignore case and spaces). webSMLM also checks the checksums stored inside the file
when it loads it, and refuses a damaged file with a message.
````

---

Nothing in the notes is a new measurement: the model facts come from the file's header, the results from the run's own
files, the experiment folder and the separate check named above.

## 3. Hash table

All values were recomputed with `sha256` on 2026-12-01. Paths are relative to `temp/segmodel-d2/` unless they start
with `temp/` (git ignores `temp/`; the files exist on the owner's PC only).

| Artefact | Path | Size (bytes) | sha256 | Attach to the release? |
|---|---|---|---|---|
| **Model file for the release** | `runs/20261130-2159-d2-r15-s1234/export/rod-bf-unet16-2.0.0.safetensors` | 4,047,232 | `62c90a571a35c2699b370f2d61846cfba375fbf0b1dbc51ebc905abd5900b3f4` | **Yes** |
| Parity cases (the kit's test inputs and reference outputs for the browser check) | `runs/20261130-2159-d2-r15-s1234/export/parity-cases.safetensors` | 45,957,356 | `7d9b086a3f484507636513eb06e76366be473ebe9cd3ce293fdee20f98a16953` | Optional. 46 MB; for developers who rerun the parity check. Users do not need it |
| Resolved run configuration | `runs/20261130-2159-d2-r15-s1234/config.toml` | 2,425 | `fff9c781d19ca7ea7c366b81687bad669980c34fd6441920a54dcac135654c5c` | Optional (2 KB; the exact recipe) |
| Tuned post-processing and reference bank record | `runs/20261130-2159-d2-r15-s1234/tune.json` | 24,703 | `9ef660858989a093bca5eb59f77f07e8eebea064ca17505f2b1b014d215d6c66` | No (kit record; keep with the run) |
| OOD reference bank | `runs/20261130-2159-d2-r15-s1234/ood.npz` | 53,986 | `c5ad8839652714db3cf85f7416625baa58a3ea4bd2566643e029ae5efab917ef` | No (its content is inside the model file) |
| OOD evaluation | `runs/20261130-2159-d2-r15-s1234/eval/ood.json` | 121,136 | `02893e395d562839dd4c27a086c1af079983435bdf8b68706ee1044ba68c73f3` | No |
| Parity check, both adapters | `experiments/d2/check-both.json` | 26,948 | `7c7519fb69a54454e46d6744b774ce3929e4e864b7f32e69535602a0cdbe80a9` | No |
| Deployed weights before export | `runs/20261130-2159-d2-r15-s1234/deployed.pt` | 16,726,125 | `0f9c78bec14bc3cbbd1bfdadf32e8cd24fdf9f6c0e017f42b456b07da30932eb` | No |
| Selection record (which arm and seed, with the paired tests) | `experiments/d2/selection.json` | 18,239 | `b87cfee22373158b731547ca97ddd14fe61007e912eb12d8e6e56c0079dc8900` | No (evidence; keep) |
| Veto record (synthetic test and DeepBacs foreground) | `experiments/d2/veto.json` | 20,340 | `08baaf6bf03e9d8e3ffc4ef77194bbb5e746c9cb4c355f91a4ec44b8003a058e` | No (evidence; keep) |
| Archive: the 1.0.0 file (stays as it is) | `temp/segmodel/runs/20261127-0410-f-wgap0-s3/export/rod-bf-unet16-1.0.0.safetensors` | 4,198,632 | `26e6dff16d7f71ce2d331f7dbcd76cc82ebdd95a3e1169d923d97748e872905d` | No. Recomputed today; must stay equal to the 1.0.0 record |

Embedded in the model file's header (recomputed from the file: equal to the values written there): `model_sha256`
`0f44bc3b51b128b8ae19646c0c9434ad44e124db9dba5a0df44ced3045e87826`, `data_sha256` `3b152ce92e2a3cb6b4ddf75256d283b9bd97b3955f603dd32f13f4dc58022bdf`. The header's `training_data.sha256` is `f54b27721270d637bc6b6eb023bcff62a369c0959c51a583a1c2cb27ecf33c88`; the synthetic source's
`config_sha256` is `02a172689ae7ed5a84d9ab4c92c79292983534390ae23ee620ba03b3235ebd90` (same as 1.0.0's), the DeepBacs source's `1403909638cf83aea1747113b038217e734d1621671a72a96fd2a5e5e38354d5`.

The `webSMLM.html` hash exists only once the release commit does: `git show <tag-or-commit>:webSMLM.html | sha256sum`
(Git Bash; use `git show`, not `sha256sum webSMLM.html` on a Windows checkout, because the working copy may have CRLF line
endings and hash differently from the committed file that GitHub serves).

## 4. The owner's checklist

Each item says what it unblocks. None of them was done by this work.

**(a) Licence records.** `temp/segmodel/data/licences_accepted.json` already holds records for
`deepbacs-ecoli-bf-train` and `deepbacs-ecoli-bf-test` (CC-BY-4.0, accepted 2026-11-27T15:18:55+01:00, archive sha256
`f812a2f814c3875c78fcc1609a2e9b34c916c7a9911abbf8117f423536ef1c17`) and for the inSiliScope module. It holds none for the Cas12a fields or the EPFL movies (used for
testing only, as in the 1.0.0 document; the table of `release-prep.md` section 3 (a) still applies to them). The
evidence for the DeepBacs licence and the split is in `docs/design/live-segmentation/deepbacs-data.md`. CC BY 4.0
asks for credit, the licence link and a note of changes: the notes above carry all three. Whether weights derived
from CC BY data may carry the file's MIT licence is the owner's call. Unblocks: a written record for every source
behind the reported numbers.

**(b) Uploading the release asset.** The file is a GitHub release asset only (spec decision A7): not committed, not
embedded. It exists on the owner's PC at
`temp/segmodel-d2/runs/20261130-2159-d2-r15-s1234/export/rod-bf-unet16-2.0.0.safetensors`. Attach **this file only**
(plus, optionally, `parity-cases.safetensors`, 46 MB, for developers; users do not need it). The 1.0.0 file stays as an
archive on this PC and is not attached: on real frames it marks nearly the whole frame as cell (section 2). The tag name
is the owner's choice (`<TAG>`). A GitHub release archives the version on Zenodo with its own DOI (CHANGELOG.md); by the
project's cadence a release is normally cut for minor versions. Unblocks: users can download and verify the model.

Web path (button labels may differ slightly): the repository page `HohlbeinLab/webSMLM` -> **Releases** -> **Draft a
new release** -> choose or create the tag `<TAG>` and its target -> enter the title -> paste the notes of section 2 ->
drag `rod-bf-unet16-2.0.0.safetensors` into **Attach binaries by dropping them here** -> **Save draft**, read the
page, then **Publish release**.

Command line (owner runs this; not run):

```sh
# owner runs this; not run
# --target must already exist on GitHub. The branch feat/live-segmentation exists only on this PC, so a
# commit of it can be a target only after the owner has pushed it (nothing here pushes).
gh release create <TAG> --repo HohlbeinLab/webSMLM --draft --title "<TITLE>" --notes-file <notes.md> \
  --target <COMMIT-OR-BRANCH> \
  temp/segmodel-d2/runs/20261130-2159-d2-r15-s1234/export/rod-bf-unet16-2.0.0.safetensors

# owner runs this; not run  (adding the optional developer asset to an existing release)
gh release upload <TAG> --repo HohlbeinLab/webSMLM \
  temp/segmodel-d2/runs/20261130-2159-d2-r15-s1234/export/parity-cases.safetensors
```

Asset names: `rod-bf-unet16-2.0.0.safetensors` (keep the name) and, optionally, `parity-cases.safetensors`. Check after the
upload: download the asset back into an empty folder, run `certutil -hashfile <file> SHA256` or `sha256sum <file>`, and
compare with `62c90a571a35c2699b370f2d61846cfba375fbf0b1dbc51ebc905abd5900b3f4` (parity cases: `7d9b086a3f484507636513eb06e76366be473ebe9cd3ce293fdee20f98a16953`). Then open webSMLM and load the downloaded copy once with **Load model**.

**(c) What must be true first.**

1. **The app that can load the file is released with it or before it, and that needs a real merge.** The file loads only
   in a webSMLM build with the learned-segmentation runtime, which is on `feat/live-segmentation` ("0.13.5
   (unreleased)" in CHANGELOG.md). That branch is not a descendant of `webSMLM_local`: they separated on
   2026-11-01 (`d85d7c23d`); `webSMLM_local` has 21 commits this branch lacks, this branch has 181
   that `webSMLM_local` lacks, and 10 files changed on both sides (`CHANGELOG.md`, `CLAUDE.md`, `docs/DOCUMENTATION.md`, `docs/REFACTOR_PLAN.md`, `tests/README.md`, `tests/dashboard-server.mjs`, `tests/lib/launch.mjs`, `tests/run-suite.mjs`, `tools/package.json`, `webSMLM.html`). A fast-forward is not possible; a merge needs its
   conflicts resolved and the full test suite run afterwards. The notes' "Requires webSMLM <VERSION> or newer
   (webSMLM.html sha256 <HASH>)" line is filled from that release: the version is the one in the `.pill` of `<h1>` in
   `webSMLM.html` at the release commit (also the CHANGELOG.md row and `CITATION.cff`), the hash is the `git show`
   value of section 3. Unblocks: a model users can actually open.
2. **The simulated live experiment finishes first** (owner's ruling, 2026-12-01).
3. **Gate 4 (blind human annotation) is pending.** Two annotators on the exported handout, the owner's confirmation of
   the protocol (`docs/design/live-segmentation/gate4-annotation-protocol.md`), then `python -m segmodel.gate4 score`.
   Unblocks: the only measured statement of accuracy on images from outside the training dataset.
4. **The three decisions of section 0** (or the choice to publish as they are).
5. **The strict documentation build has not been run** (Sphinx is not installed on this PC); only the page generator
   `python docs/readthedocs/build_docs.py` was run.
6. **A clean-clone run of the kit on a second machine (G8)** has not been done (1.0.0 document, item 7).

**(d) A backup.** The branch `feat/live-segmentation` exists only on this PC (no upstream is set), and so do the model
files and the run folders under `temp/`, which git ignores. Backing them up is the owner's call. A push of this branch
alone is safe and does not touch `webSMLM_local` or `main`.

**(e) A pull request** into `webSMLM_local` is opened only when the owner says so, after the merge of (c) 1.

## 5. What this document does not do

- It creates no tag, no release and no GitHub page; nothing was uploaded, pushed, merged or published.
- It records no licence: `download --accept-licences` was not run and `licences_accepted.json` is unchanged.
- It gives no hash of a file that does not exist yet: the `webSMLM.html` hash is "at the release commit".
- It states no gate-4 result. It does not repeat the watershed and Omnipose comparison, or the construction of the gate-6
  simulated classes, for 2.0.0; the 1.0.0 document holds them.
- It changes no model, no number and no target. If the file is exported again (section 0), rerun the generator.
