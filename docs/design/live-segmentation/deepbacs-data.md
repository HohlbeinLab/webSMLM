# DeepBacs E. coli bright field data: licence record, split, presentations and the baseline (task D1, 2026-11-27)

Plain English, for the owner and for the task that trains on it (D2). Scope: the owner approved downloading the dataset
and accepting its CC BY 4.0 licence, and ruled that its **training frames** may train a candidate model
(`rod-bf-unet16-2.0.0`; the shipped R_v1 is never overwritten) while its **15 test frames** and the two Cas12a fields are
held out from every training and tuning step and stay the real tests (spec A4 and 13.6 are amended).

## 1. Licence record

| item | value |
|---|---|
| dataset | DeepBacs – Escherichia coli bright field segmentation dataset, v1 (the latest), Spahn and Heilemann, Goethe-University Frankfurt |
| record | https://zenodo.org/records/5550935, doi 10.5281/zenodo.5550935; published 2021-10-05, last modified 2024-07-17; access `open` |
| licence on the record | `cc-by-4.0`, "Creative Commons Attribution 4.0 International"; the page says "The Creative Commons Attribution license allows re-distribution and re-use of a licensed work on the condition that the creator is appropriately credited." Link: https://creativecommons.org/licenses/by/4.0/legalcode |
| read on | 2026-11-27 14:56 (+01:00): the record page and its API JSON were fetched and read in full. Raw copies, with the exact text and their hashes, are kept at `temp/segmodel/data/licence-evidence/deepbacs-ecoli-bf/` (`LICENCE-EVIDENCE.txt`, `record.html`, `record_api.json`; not committed) |
| file | `DeepBacs_Data_Segmentation_E.coli_Brightfield_dataset.zip`, 555,573,806 bytes; Zenodo md5 `f1b0058c939c3d57f45e11a5c816d52f` (equals the download); sha256 `f812a2f814c3875c78fcc1609a2e9b34c916c7a9911abbf8117f423536ef1c17` |
| paper | Spahn et al., DeepBacs for multi-task bacterial image analysis using open-source deep learning approaches, Commun. Biol. 5:688 (2022), doi 10.1038/s42003-022-03634-z (PubMed 35810255) |
| acceptance | recorded by the kit's own `download --only deepbacs-ecoli-bf-train --only deepbacs-ecoli-bf-test --accept-licences` at 2026-11-27T15:18:55+01:00 in `temp/segmodel/data/licences_accepted.json` (one record per name, same sha256) |

What CC BY 4.0 asks of us: credit the creators, name the licence and link it, link the source, and say that the material
was changed. `registry.attribution(source)` builds that text from `datasets.toml` for the model file's `citation` list
(creators, title, doi, the licence and its link, and, for training data, "the images were resampled and the model weights are
derived from them"). The model file's own `licence` field is the maintainers' choice; CC BY 4.0 asks for attribution only.

## 2. What is in the zip

- 34 labelled frames, all 1024 x 1024, 8-bit, 79 nm/px, E. coli MG1655 under bright field (Nikon Ti-E, 100x 1.49 NA, one frame a
  minute). Masks: `masks_RoiMap` holds instance ids (uint8, 1..n, 36 to 135 cells per frame, 2,676 cells in all; ids are
  contiguous and no instance is empty), `masks_binary` is the same foreground.
- 19 frames in `train/` come from fields pos0, pos1, pos4, pos8; 15 frames in `test/` come from pos2, pos5, pos7 (frames 1, 20,
  40, 60, 80 of each). A **field** is one stage position of an 80-frame time lapse (`live-cell_data/` holds the 10 series of
  both the raw 512 x 512 frames at 158 nm/px and the 2x scaled ones; the record's text says 9 regions, the zip has 10 files).
- Frame numbers in the file names start at 1; the series index is that minus 1.
- **Upscale provenance differs by field.** Test frames and pos1 are exact 2x nearest-neighbour blocks (every aligned 2 x 2
  block constant, so `image[::2, ::2]` recovers the 158 nm/px image exactly). pos0, pos4 and pos8 are not: only 36 % of
  their pixels equal the nearest-neighbour value and the mean difference is 2.0 to 2.6 grey levels, so they were
  interpolated although the record says "no interpolation". The masks were drawn on the 79 nm/px grid.
- Field identity checked from content: each labelled frame correlates 0.993 to 0.998 (zero-mean, contrast-robust) with
  its own position's series at frame number − 1 and at most 0.965 with any other series.

## 3. The split (by field, never by frame)

Frames of one field are minutes apart in one growing colony, so they are near-duplicates. The unit of the split is the field.
The definition is `tools/segmodel/deepbacs-ecoli-bf-split.json` (sha256 `1403909638cf83aea1747113b038217e734d1621671a72a96fd2a5e5e38354d5`,
34,814 bytes, both with CRLF read as LF as the kit does for `datasets.toml`, so a Windows checkout does not change them): every frame with its field, zip members and their sha256, cell count, upscale kind, and the array hashes of
both presentations.

| role | fields | frames | cells | rule |
|---|---|---|---|---|
| train | pos0, pos1, pos8 | 15 | 1,265 | the dataset's training fields minus the validation field |
| val | pos4 | 4 (frames 1, 25, 64, 80) | 269 | the training field, not the only exact-2x field, whose frames span the widest range of the series (79 of 79 frames) |
| test | pos2, pos5, pos7 | 15 | 1,142 | the dataset's own test fields |

The only exact-2x training field (pos1, the same provenance as the test frames) stays in training. `folds` in the file
holds the four leave-one-training-field-out splits for any tuning that wants more than four validation frames. The unit
test `tests/test_deepbacs_split.py` pins: no field in two roles, test fields disjoint from training fields, folds partition
the 19 frames, and (with the zip present) every member hash and array hash.

**Leakage check (the kit's `prepare.image_leakage`, called unchanged on a scratch work dir).** Result: **not clean, and it
cannot be made to certify this**. No byte-identical image (equal sha256: none). But its 64 x 64 thumbnail test (r > 0.98)
flags 43 of the 285 test x train/val pairs at 79 nm/px and 38 at 158 nm/px (max r 0.987, median 0.975): the thumbnail is
dominated by the illumination pattern every field of this microscope shares. Two frames of one field give median r 0.984
(max 0.998), so the test does not separate fields from fields. Its positive control (a test frame copied into the train
list) is caught by sha256. So for real-against-real frames the kit check is a sha256 check only; a thumbnail verdict from
it is meaningless here.

**Independent evidence that the 15 test frames share no field with the training frames.** (a) the field names differ
and each test frame's content is its own position's series (above); (b) an illumination-free correlation (high-pass, over
every shift, against all 80 frames of each series): a test frame against its own series 0.999 to 1.000, against any
training field's frames at most 0.757 (an unlabelled series reaches 0.77, so that level is a fixed pattern shared by all
fields, not overlap). Throwaway scripts (not committed) produced these numbers.

## 4. Presentations

| name | image | labels | pixel size |
|---|---|---|---|
| `px79` | as given (uint8, 1024 x 1024) | as given | 79 nm/px |
| `px158` | `image[::2, ::2]` (uint8, 512 x 512) | `labels[::2, ::2]` | 158 nm/px |

Both are inside the model's 65 to 160 nm/px range, so the app resamples neither. The decimation takes the sample at the same
positions for image and mask (they stay registered). Tested on the masks: every-second-pixel sampling loses no instance
of the 2,676 and keeps the total area (ratio 0.9998); a 2 x 2 majority vote loses none either but changes area by +5.1 % or
−5.4 % depending on the tie rule, which biases width. The cost: a decimated mask re-enlarged to 79 nm/px matches the original
at instance IoU 0.90.

**Which one R_v1 prefers: px158.** Chosen on the 19 train and val frames only (R_v1 never saw real data, so they are an
independent set for it; no test frame is used for the choice), and the test frames agree:

| R_v1, CPU | frames | px79 F1@0.5 / merges+splits per 100 / flagged | px158 F1@0.5 / merges+splits per 100 / flagged |
|---|---|---|---|
| train + val | 19 | 0.648 / 21.0 / 100 % | **0.674 / 14.0 / 21 %** |
| val (pos4) | 4 | 0.617 / 22.7 / 100 % | 0.661 / 14.1 / 0 % |
| test | 15 | 0.642 / 21.5 / 100 % | 0.652 / 15.0 / 27 % |

Scored on the 79 nm/px reference after enlarging the px158 prediction, R_v1 gives F1 0.669 (train + val) and 0.652 (test),
mAP 0.322 and 0.324, against 0.648 / 0.322 and 0.642 / 0.321 at px79: the same or better, so the preference is not an
artefact of the finer grid. Why px79 is flagged on every frame is not tested; the likely cause is that a 2x upscaled
frame carries no detail at 79 nm/px and looks unlike any native image of that pixel size. For training D2 should use `px158`
as the primary presentation (the raw sampling, no interpolation provenance difference between fields) and add `px79` only if
its validation score says so.

## 5. Baseline on the 15 test frames (before any training on this data)

Human masks, so these are accuracy. F1@0.5 and mAP (IoU 0.50 to 0.95) pooled over the 1,142 cells; merges and splits are
per 100 reference cells; "flagged" is the out-of-range warning (feature distance above R_v1's threshold 1.031). The
watershed and Omnipose settings are the ones the R_v1 run froze on synthetic validation scenes (`baseline/summary.json`);
nothing was tuned on a DeepBacs frame.

| method | px | F1@0.5 | mAP | merges + splits per 100 (m / s) | flagged |
|---|---|---|---|---|---|
| R_v1 (`rod-bf-unet16` 1.0.0) | 79 | 0.642 | 0.321 | 21.5 (0.8 / 20.7) | 15 of 15 (scores 1.08 to 1.28) |
| R_v1 | **158** | **0.652** | 0.319 | **15.0** (7.3 / 7.7) | 4 of 15 (0.95 to 1.05) |
| tuned watershed (`h20.0-tmin-pos`) | 79 / 158 | 0.000 | 0.000 | 16.7 (16.7 / 0) | n/a |
| tuned Omnipose (`mt0.3-native`, weights sha256 `a34cf4b3…`) | 79 | 0.085 | 0.015 | 21.2 (0 / 21.2) | n/a |
| tuned Omnipose | 158 | 0.469 | 0.184 | 24.5 (0 / 24.5) | n/a |
| *extra:* watershed, best of the kit's 25 settings on the 19 train + val frames (`h20.0-tmin-inv`) | 79 / 158 | 0.450 / 0.444 | 0.097 / 0.094 | 38.3 (2.0 / 36.3) | n/a |

How to read it:
- R_v1 at px158: precision 0.595, recall 0.72; the median absolute width error is 57 nm (75 nm at px79).
- The frozen watershed scores zero for a reason: cells here are darker than the background (for example 123 against 158
  grey levels in pos2 frame 1), the frozen setting is not inverted with the threshold at the image minimum, so the whole
  frame becomes foreground (fraction 1.0 in the frames checked) and the "cells" are the basins of the bright background. All
  13 non-inverted settings of the kit's grid, its default included, score mAP 0.000 on the 19 dev frames. The extra row (an inverted setting chosen on those dev frames)
  is the fair classical figure and is not the baseline row.
- Omnipose at its frozen native-scale setting (chosen on synthetic scenes, not re-tuned for this data) scores 0.085 at
  79 nm/px and 0.469 at 158 nm/px, so these numbers are not the best Omnipose can do here. It is a phase-contrast model run
  on bright field and an offline comparator only (non-commercial licence).
- Every number is one deterministic CPU run (torch 4 threads, Omnipose 1.1.4 on CPU, 65 s for 30 images); the free VRAM at
  the time was 24,193 MiB and no GPU was used. Results: `temp/segmodel-d1/d1-baseline/results.json`.

## 6. The CTC mother-machine folder

`C:\Users\Aun\projects\bacterial_segmentation_dataset\CTC`: **source found and verified**. It is the Zenodo record
https://zenodo.org/records/11237127 (doi 10.5281/zenodo.11237127), "Cell Tracking Dataset (E. coli growing in the Mother
Machine)", Owen O'Connor, Jean-Baptiste Lugagne, Mary Dunlop (Boston University), published 2024-05-21. The record's
description is word for word the folder's README (58 train, 15 val, 29 test videos, Cell Tracking Challenge format), the record's
`CTC.zip` has 315,362,069 bytes and md5 `a80f80c929d61a918c7d266be8ef1103`, and the local `CTC.zip` has the same size and md5
(sha256 `280f4cacda12094b6eafaae772ce7ea25f8ad6093d2ec2b3d381504dbea70ed3`). The record lists the licence **CC BY 4.0**
(read 2026-11-27 15:00 +01:00; evidence in `temp/segmodel/data/licence-evidence/ctc-mother-machine/`). The record
does not say which imaging modality the frames are; the Cell-TRACTR model-checkpoint record (Zenodo 14509424) points to it
as the data that model was trained on. The folder's own README states no licence; the licence above comes from the record.

Status: **private local test fixture only, never a training source.** It is not registered in `datasets.toml` and no
acceptance is recorded: registering it as a `test` source, and with which labels, is the owner's decision. The LZW-compressed
TIFFs need the `imagecodecs` package, which the kit's Python lacks; nothing was installed.

## 7. Interface for D2 (what `prepare` and the training step read)

Registry (`datasets.toml`, `registry.py`): `deepbacs-ecoli-bf-train` (allowed use `train`, `licence_verified`, CC-BY-4.0) and
`deepbacs-ecoli-bf-test` (allowed use `test`), both `kind = "file"`, the same url, sha256 and
`dest = data/raw/deepbacs-ecoli-bf/DeepBacs_Data_Segmentation_E.coli_Brightfield_dataset.zip` (under the work dir),
`labels = "human:manual-instance-masks"` (accuracy), `pixel_size_nm = 79`. `file` sources may now carry `labels` and
`pixel_size_nm`. `registry.require_use(src, "train")` passes only for the train entry; `registry.attribution(src)` returns the
`{text, doi}` credit.

Prepared layout (what `prepare` must write; the same layout `load_set` already reads):

```
<work>/data/prepared/<set>/<frame id>/image.tif    uint8; px79 1024x1024, px158 512x512
                                     labels.tif    int32 instance ids 1..n, 0 background
                                     meta.json     set, source, image_id, field, frame, presentation, source_file,
                                                   source_sha256, labels_sha256, pixel_size_nm (79.0 or 158.0), modality
                                                   "brightfield", organism, labels_kind "human:manual-instance-masks",
                                                   licence "CC-BY-4.0", allowed_use ("train" or "test"), split
                                                   ("train", "val" or "test"), upscale ("nn2x" or "smooth2x")
sets: deepbacs-ecoli-bf-test, deepbacs-ecoli-bf-test-px158      (15 frames: pos2, pos5, pos7)
      deepbacs-ecoli-bf-train, deepbacs-ecoli-bf-train-px158    (19 frames: train + val)
splits.json:  "test.<set>": [frame ids]    train and val rows for real frames:
              {"set": "<registered source name>", "id": "<frame id>", "field": "posN"}
```

Frame ids are `pos<field>-f<frame, three digits>` (the file name's frame number). The acceptance test is in the split file:
for each frame and presentation, `image_array_sha256` is the sha256 of the uint8 image bytes (C order) and
`labels_array_sha256` of the labels as little-endian int32 (C order). A reference tree built exactly this way, and read back
by the kit's own `prepare.load_set`, is at `temp/segmodel-d1/data/prepared/` (throwaway, not committed).

Needed from the D2 side (requests are posted on the board): `prepare` builds the sets above from the zip and the split
file and allows train/val rows only for a registered `train` source, never for a `test`, `ood-negative` or `baseline`
one, and never a row whose field is a test field; it must **not** run `image_leakage` thumbnails between real train and
real test frames (false hits, section 3), use sha256 plus the split file's fields instead; the model-file
writer (`export`) takes the credit from `registry.attribution()`, lists `deepbacs-ecoli-bf-train` in `training_data.sources`
(kind real, licence, frame count, the split file's sha256) and the test frames and Cas12a fields in `test_only`.

## 8. Not done here

No training, no GPU, no push, merge, tag or release. R_v1 and its run directory were read only. No Codex-owned file was
edited. The CTC folder is not registered. The reference tree and the thumbnail and overlap numbers come from throwaway
scripts that are not committed.
