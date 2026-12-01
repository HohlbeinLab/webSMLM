# Release preparation for the shipped model (R_v1)

> **Superseded for release by [`release-prep-2.0.0.md`](release-prep-2.0.0.md)** (owner ruling 2026-12-01: 2.0.0 is the model for the
> release). This document stays as the record of the 1.0.0 file, which is unchanged (sha256
> `26e6dff16d7f71ce2d331f7dbcd76cc82ebdd95a3e1169d923d97748e872905d`) and is no longer the file to publish. Its item (c) 4 mentions a
> separate "familiar-or-not" branch as a version 2.0.0: that proposal was never built and has nothing to do with the model 2.0.0.

This document covers the model file `rod-bf-unet16-1.0.0.safetensors` of run `20261127-0410-f-wgap0-s3`
("R_v1") **as it stands on 2026-11-27**. If a different model file is promoted for release, every
number, name and hash below must be re-checked against that file before anything is published.

It is a set of texts and checks for the owner. It does not tag, push, upload, publish or record a licence
(see "What this document does not do").

Contents: 1. release notes (paste-ready), 2. hash table, 3. the owner's checklist, 4. what this document
does not do.

## 1. Release notes text

Paste everything between the two rulings into the GitHub release page, after replacing `<VERSION>` and
`<HASH>` in the "Requires" line (where they come from: checklist (c) item 1). The model facts in the first
table were read from the file's own header; the results come from the Phase 3 checkpoint of
`docs/design/live-segmentation/progress-ledger.md` and the files of the run.

---

````markdown
# Rod bacteria BF U-Net 1.0.0: a learned segmentation model for webSMLM

`rod-bf-unet16-1.0.0.safetensors` (4,198,632 bytes) is a learned cell-segmentation model for
**rod-shaped bacteria in brightfield images**, in webSMLM's model format ("contract 1"). Load it in webSMLM
and it proposes an outline for each cell it finds in a brightfield image. It is trained on synthetic
scenes only, and it is checked here on synthetic scenes and, for agreement only, on two real fields. Read
"Limitations" below before relying on it.

Requires webSMLM <VERSION> or newer (webSMLM.html sha256 <HASH>).

## What the file is

One file holding a small U-Net-style network (31 operations: 2D convolutions, max pooling, upsampling and
concatenation; 1,962,354 convolution weights and biases), its settings, and a reference for the
out-of-range warning. webSMLM checks the whole file when it loads it and runs the network with its own
interpreter, on the GPU (WebGPU) when it works and on the CPU otherwise. **It never executes code from the
file.** Everything stays in your browser: nothing is uploaded.

| From the file's header | Value |
|---|---|
| Name, id, version | Rod bacteria BF U-Net, `rod-bf-unet16`, 1.0.0 |
| Format | `webSMLM-segmodel/1`, contract 1, task "instance-segmentation" |
| Created | 2026-11-27 05:10:39 UTC |
| Input | 1 channel, brightfield |
| Trained pixel size | 65 to 160 nm per pixel |
| Input normalisation | percentile: (value - 1st percentile) / (99th percentile - 1st percentile), clipped to -1 ... 2, not inverted; padded by reflection to a multiple of 16 |
| Outputs | foreground probability and distance map (both sigmoid) |
| Post-processing | `distance-watershed`: foreground threshold 0.5, seed dynamics (h_min) 0.4, minimum cell area 0.1 µm² |
| Out-of-range warning | distance of the image's bottleneck features (256-px windows, 5 nearest of 400 reference windows) above 1.0306 |
| Weights | 16-bit floats (biases 32-bit) |
| Licence of the file | MIT (SPDX `MIT`; https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE) |

## Trained on synthetic scenes only

Every training scene is synthetic: rod-shaped cells drawn as capsules (geometry after SyMBac, own code),
rendered through inSiliScope's brightfield optics at pixel sizes drawn from 65 to 160 nm, then given
random illumination and webSMLM's camera-noise model (6,000 training scenes of 512 px, 300 for
validation, 300 for testing, all from recorded seeds). No real image was used for training, or for tuning
the post-processing, the out-of-range reference or the checkpoint. The two real fields below are test
sets (the file's header lists them as test-only). Development did look at them, though: nine one-seed
15,000-step experiments (generator, recipe and appearance variants) were compared in tables that list the
real-field agreement beside the synthetic scores, and the generator settings stayed at their defaults after
that comparison. This model was chosen among the six 30,000-step finalists (three seeds of each of two
recipes) by validation score on synthetic scenes.

## How to use it in webSMLM

1. Download the file. Optionally check it (see "Check your download").
2. Open webSMLM, set **Pixel size (nm)** at the top of the sidebar to your image's pixel size, and load
   your brightfield image with **Load data**.
3. Open the section **(Caution!) Single-particle tracking**, tick **Apply segmentation**, and press
   **Load model**. Choose the `.safetensors` file. (Choosing it with **Load data** does the same.)
   The model is added to **Segmentation method** and selected, and the mask appears. **Load source
   image** segments a separate brightfield image while a localisation movie or table stays loaded.
4. Optional: **Foreground threshold** and **Seed dynamics (distance)** (blank or 0 = the model's own 0.5
   and 0.4). A change re-runs only the post-processing.
5. Inside 65 to 160 nm per pixel the network sees the image at its own resolution. Outside that range
   webSMLM resamples the image to the nearer bound and says so in the log; beyond a factor of 4 it
   refuses.
6. If the log shows `!!! Segmentation model: this image looks unlike ... training images`, that is advice
   to check the result, the image type and **Pixel size (nm)**. It is not a probability that the masks
   are wrong or right (see Limitations).

Headless: `analyze({segmentationModel, segmentationSource})`, or the command-line tool's
`--segmentationModel` and `--segmentationSource`.

## Measured results

All numbers are from one PC (Windows 11, Intel Core Ultra 9 285, NVIDIA RTX 4500 Ada and the integrated
Intel Xe-LPG, Chrome 158) on 2026-11-26 and 2026-11-27. "Gates" are the pass/fail checks of the design
document `docs/design/live-segmentation.md` (section 13.13); the targets are provisional and none was
relaxed.

**Gate 1, synthetic test scenes (300 scenes, 99,127 cells; never used for training or tuning).**

| Method | mAP (IoU 0.50 to 0.95) | F1 at IoU 0.5 | merges + splits per 100 cells | median absolute width error |
|---|---|---|---|---|
| This model | 0.7831 | 0.9507 | 2.10 (1.49 + 0.62) | 0.101 px |
| Watershed (webSMLM's own H-watershed on the raw image), settings tuned on synthetic validation scenes | 0.0398 | 0.2036 | 15.2 | |
| Omnipose, tuned on synthetic validation scenes (published `bact_phase_omni` weights: a phase-contrast model run on brightfield) | 0.1367 | 0.3301 | 5.44 | |

Provisional targets: F1 at 0.5 at least 0.90, merges + splits at most 3 per 100, width error at most
1 px, mAP at least the tuned watershed's + 0.10 and at least the tuned Omnipose's - 0.05: all five met.
These scenes come from the same generator as the training scenes, so they show how well the model learned
its own synthetic world, not how it does on your images. The two comparators score far lower because
neither was built for this input; the gap is not evidence about real images.

**Real brightfield, two Cas12a fields: agreement with the lab's Fiji regions, not accuracy.** The Fiji
regions are themselves a watershed drawing, so a high or low score here means "agrees with that drawing",
not "is correct". Cell counts are those of the Fiji regions after a 50 to 500 px area gate; the field is
119 nm per pixel. "Matched" widens the model's masks by 1 px to the Fiji drawing convention (the Fiji
regions draw cells wider than the model's training cells). Every other number is as drawn (plain, not
widened): the F1 column is the model's F1 at IoU 0.5, and the watershed and Omnipose columns are plain
mAP.

| Field (cells in the Fiji regions) | This model, mAP plain / matched | F1 at 0.5 (plain) | Watershed default / tuned (mAP) | Omnipose default / tuned (mAP) |
|---|---|---|---|---|
| Cas12a targeting (175) | 0.2597 / 0.3645 | 0.676 | 0.2137 / 0.6768 | 0.000 / 0.000 |
| Cas12a scrambled control (328) | 0.3813 / 0.4591 | 0.822 | 0.5189 / 0.2598 | 0.000 / 0.000 |

Against the Fiji drawing the tuned watershed agrees more than the model on the targeting field (0.68
against 0.26 mAP) and less on the scrambled field (0.26 against 0.38); the untuned watershed is the other
way round (0.21 against 0.26 on targeting, 0.52 against 0.38 on scrambled). Because the reference is
itself a watershed drawing, neither direction is evidence of accuracy. Omnipose finds 175 cells in the
targeting field, as many as the Fiji regions, but their median best IoU with the Fiji cells is 0.23 (the
model's: 0.69), so it scores 0.

**Gates 2 and 3, the same answers in the app as in training.** On this file webSMLM's CPU path, the
integrated GPU and the discrete GPU reproduce the PyTorch reference in all 18 test rows (6 cases on
3 paths): maps within the stated tolerance and labels identical. The app's loader also runs two other
contract-1 test files with no code change.

**Gate 6, the out-of-range warning.** The warning is advice to look at the result.

| Image class | Images | Flagged as unlike the training images | Provisional target |
|---|---|---|---|
| Synthetic test scenes | 300 | 0 | at most 1 percent |
| Mean projections of three single-molecule localisation movies from the EPFL challenge (N1) | 3 | 3 | all |
| Simulated eukaryotic cells in brightfield (N2; inSiliScope's cell world, 8 scenes) | 8 | **0** | all (**missed**) |
| Synthetic scenes with the pixel size declared 8 times too large or 8 times too small (N3) | 8 | 6 | all (**missed**) |
| Real Cas12a fields (report only) | 2 | 1 (the scrambled control; score 1.24 against 1.03; the targeting field scored 0.87) | none |

**Gate 7, latency** (time from a source image to the first paint of the mask; 244 x 242 rows are medians of
5 runs, 2048 x 2048 rows single cold runs):

| Where it runs | 244 x 242 px | 2048 x 2048 px | Target (small / large) |
|---|---|---|---|
| Discrete GPU (RTX 4500 Ada) | 18 ms | 863 ms | 60 ms / 2,000 ms: met |
| Integrated GPU (Intel Xe-LPG) | 41 ms | 3,492 ms | 150 ms / 8,000 ms: met |
| CPU, 4 workers | 845 ms | 32,316 ms | 4,000 ms / 180,000 ms: met |
| CPU, 1 worker | 3,264 ms | 922,119 ms | 4,000 ms at 244 x 242 (met by this figure), none at 2048 x 2048; measured before the faster CPU convolution of 2026-11-27, not re-measured |
| CPU, main thread | 2,454 ms | 877,925 ms | none; measured before the faster CPU convolution, not re-measured |

Post-processing of a 4-megapixel image took 471 to 888 ms (target 2,000 ms). The faster CPU convolution
gives bit-identical output. CPU rows measured before and after the CPU change of 2026-11-27 are not
comparable with one another. Other computers will differ.

**Gate 4, accuracy against Omnipose on blind human annotations: NOT measured.** It needs annotators; the
tooling and the written protocol exist, no annotation has been made. Until it is, there is no measured
statement of this model's accuracy on real images.

## Limitations

- **Rod-shaped bacteria in brightfield only.** Phase contrast, fluorescence, other shapes and
  eukaryotic cells are outside what it was trained for.
- **The out-of-range warning did not catch the simulated eukaryotic brightfield scenes** (0 of 8
  flagged; no real eukaryotic image was tested) and flagged one of the two real in-domain fields. A
  missing warning is not evidence that the image is suitable, and a warning is not evidence that the masks
  are wrong.
- **Pixel size matters.** Between 65 and 160 nm per pixel the image is used as it is; outside that range it
  is resampled, up to a factor of 4. A wrong **Pixel size (nm)** gives wrongly scaled cells.
- **No measured accuracy on real images** (gate 4 pending). The real-field numbers above are agreement with
  a Fiji watershed drawing.
- **Gate 6 targets for N2 and N3 are missed** (above), and these targets are provisional.

## Licence and data

The file is MIT-licensed (its header says so). It was trained on synthetic data produced by webSMLM's own
generator with inSiliScope's brightfield optics (code BSD-3-Clause); no real image, no public test set and
no Omnipose weight is in the file. The two Cas12a fields and the Omnipose weights were used for testing
and comparison only; Omnipose (non-commercial licence) is an offline comparator and is not part of this
file or of webSMLM.

## Check your download

SHA-256 of `rod-bf-unet16-1.0.0.safetensors`:
`26e6dff16d7f71ce2d331f7dbcd76cc82ebdd95a3e1169d923d97748e872905d`

```
certutil -hashfile rod-bf-unet16-1.0.0.safetensors SHA256     (Windows)
sha256sum rod-bf-unet16-1.0.0.safetensors                     (Git Bash, Linux)
shasum -a 256 rod-bf-unet16-1.0.0.safetensors                 (macOS)
```

The two values must be identical (ignore case and spaces). webSMLM also checks the checksums stored inside
the file when it loads it, and refuses a damaged file with a message.
````

---

Nothing in the notes is a new measurement: the model facts come from the file's header and the results
from the run's own files and the ledger's Phase 3 checkpoint.

## 2. Hash table

All values were recomputed with `sha256sum` on 2026-11-27 and **match** the recorded values. Paths are
relative to `temp/segmodel/` (git ignores it; the files exist on the owner's PC only).

| Artefact | Path | Size (bytes) | sha256 | Recorded in | Attach to the release? |
|---|---|---|---|---|---|
| **Shipped model file** | `runs/20261127-0410-f-wgap0-s3/export/rod-bf-unet16-1.0.0.safetensors` | 4,198,632 | `26e6dff16d7f71ce2d331f7dbcd76cc82ebdd95a3e1169d923d97748e872905d` | Phase 3 checkpoint | **Yes** |
| Parity cases (the kit's test inputs and reference outputs for the browser check) | `runs/20261127-0410-f-wgap0-s3/export/parity-cases.safetensors` | 45,957,356 | `d5aa329d479b6a4172dd5fc969317ebc2e00a349c8a27269aed1a30612c4a8f1` | Phase 3 checkpoint | Optional. 46 MB; for developers who rerun the parity check. Users do not need it |
| OOD evaluation | `runs/20261127-0410-f-wgap0-s3/eval/ood.json` | 59,070 | `938df5ad23c252f77436f8f518ce5171f3aa51420512069a9e5ce23f34255a5d` | the six audited artefacts of the B2 design | No (kit record; keep with the run) |
| Tuned post-processing | `runs/20261127-0410-f-wgap0-s3/tune.json` | 10,707 | `3bfab13b2f44ff66336b32c0f9d2bcca9deef83bbfc509f32e83303ce25c5026` | same six | No |
| OOD reference bank | `runs/20261127-0410-f-wgap0-s3/ood.npz` | 207,586 | `fd1828dc21a97556ec4de66a4d50f581dcd73bbb3aa228b368447ceaff9f9b97` | same six | No (its content is inside the model file) |
| Deployed weights before export | `runs/20261127-0410-f-wgap0-s3/deployed.pt` | 16,679,789 | `3e2a349a85c037e26cd3295b9ea0b3a54de99742196b8282a72dd32cd3b68d06` | same six | No |
| Resolved run configuration | `runs/20261127-0410-f-wgap0-s3/config.toml` | 2,239 | `74be733f07edb6f4e9c753671b87ecbb7fda4fa36713b95f766346ab0edba8b7` | same six | Optional (2 KB; the exact recipe, useful for reproduction) |
| inSiliScope module (generator only) | `vendor/insiliscope_module.js` | 3,351,627 | `2187b88e841cf9eb9e9f5536d7ea6a844e315ca032372dba4e60ffbec255c2a5` | Phase 3 checkpoint; `datasets.toml` | No. It embeds FPbase data (CC BY-SA 4.0); the kit fetches it with this hash check |
| Embedded `model_sha256` (of the header's model description text) | inside the model file | n/a | `76a8376f6424483233ed795176eb4650205650b41be01b1352f205375e457013` | the file's header | n/a. Recomputed from the file: equal |
| Embedded `data_sha256` (of the tensor bytes) | inside the model file | n/a | `d3bdfb20b59e8ba063245db96b8a9cdff519b96055750543a625d832dccbcdd4` | the file's header | n/a. Recomputed from the file: equal |
| Synthetic dataset (the kit's "synth hash", not a file hash) | `data/synth/c891c42a731c85564dcc7433bfa8698f921c353a060e184479b5caf73f56541a/` | about 17 GB | `c891c42a731c85564dcc7433bfa8698f921c353a060e184479b5caf73f56541a` | Phase 3 checkpoint; the dataset's `manifest.json` | No. Reproducible from the recorded seeds; the manifest records the same hash |
| Sliced camera functions of `webSMLM.html` (kit hash of a text slice, not a file hash) | n/a | n/a | `3441dc7cfd3eca24509a282b7bbe970d91a58148d30b284339724a92a4b8ecd8` | Phase 3 checkpoint; the dataset's `manifest.json` | No. Equal in the ledger and the manifest; not recomputed here (it needs the kit's Node bridge) |
| **`webSMLM.html` at the release** | `webSMLM.html` | at release commit | at release commit | n/a (the file changes until the release commit exists) | Not an asset: it is the app itself; put its hash in the release notes |

The rest of R_v1's recorded state is not made of files, so nothing here was recomputed with `sha256sum`
(each value that appears in two records is equal in both):

| Value | Recorded in |
|---|---|
| inSiliScope commit `a3088e84d7ad170df08068bcde8d890aa11b299e` (C ABI 20, world 2026-10-05); the module above is that commit's `web/insiliscope_module.js` | the ledger's Phase 3 checkpoint; the dataset's `manifest.json`; the URL in `datasets.toml` |
| Kit commit that drew the dataset `c7cd6ae0da931bd02aa9e3abb3545393bd2d7455`; generator version 2.0.0; data seed 20261110; test seed 20261111; `webSMLM.html` build 2026-11-24c | the ledger; the dataset's `manifest.json` |
| Training seed 1236, 30,000 steps (recipe overlay `p1-wgap0`) | the run's `config.toml`; the ledger |
| The header's `training_data.sha256` `6571930d1a86d9ecdd949085ce1368378abed12b59e7eae441e174d59d67cc3c` and the synthetic source's `config_sha256` `02a172689ae7ed5a84d9ab4c92c79292983534390ae23ee620ba03b3235ebd90` (hashes the kit computes over the scene manifests and the resolved settings) | the model file's header only |

How to compute the `webSMLM.html` hash once the release commit or tag exists. Run it in Git Bash
(PowerShell re-encodes piped text and has no `sha256sum`):

```
git show <tag-or-commit>:webSMLM.html | sha256sum
```

Use `git show`, not `sha256sum webSMLM.html` on a Windows checkout: with `core.autocrlf=true` the working
copy has CRLF line endings and hashes differently from the committed (LF) file, which is what GitHub
serves. The hash recorded in the Phase 3 checkpoint for the dataset's build (`507615e0c4fb511e918937c69fca08cac667443710db91f391e14b6055ec9a70`,
build 2026-11-24c) is the **CRLF form** of the committed file of commit `31ff21c` (its LF form is
`8caad4c2dd534d4ea6362082bf69e1ba3d7221b1537a786c1beea3a59156be64`). That is not a mismatch, but a release
hash must be the LF one from `git show`. The app file has changed since build 2026-11-24c, so neither
value will equal the release hash.

How a user checks a download: Windows `certutil -hashfile <file> SHA256` (or PowerShell
`Get-FileHash <file> -Algorithm SHA256`); Git Bash, Linux `sha256sum <file>`; macOS `shasum -a 256 <file>`.
Compare with the table, ignoring case and spaces.

## 3. The owner's checklist

Each item says what it unblocks. None of them was done by this work.

**(a) Licence records.** When this document was prepared, `temp/segmodel/data/licences_accepted.json` held
one record for the sources of R_v1: the inSiliScope viewer module (BSD-3-Clause; embeds FPbase data
CC BY-SA 4.0). That file is live and other work can add to it, and the table below reflects
`tools/segmodel/datasets.toml` as committed at `04d927c` (the last commit that changed it): re-read both
after any later edit. The sources of that committed `datasets.toml` that had no record:

| Source | Licence as `datasets.toml` states it | Allowed use | Used for in R_v1 |
|---|---|---|---|
| `omnipose-bact-phase` | LicenseRef-Omnipose-NonCommercial | baseline (comparison only) | the Omnipose comparator rows; never in the model file |
| `cas12a-targeting` | CC-BY-4.0 (`licence_verified = true`) | test | the real-field agreement numbers |
| `cas12a-scrambled` | CC-BY-4.0 (`licence_verified = true`) | test | the real-field agreement numbers |
| `epfl-as-ld` | LicenseRef-EPFL-SMLM-2016 (terms on the challenge page; not verified: `licence_verified = false`) | ood-negative | gate 6 class N1 |
| `epfl-as-hd` | LicenseRef-EPFL-SMLM-2016 (terms on the challenge page; not verified: `licence_verified = false`) | ood-negative | gate 6 class N1 |
| `epfl-dh` | LicenseRef-EPFL-SMLM-2016 (terms on the challenge page; not verified: `licence_verified = false`) | ood-negative | gate 6 class N1 |

What `python tools/segmodel/segmodel.py download --accept-licences` does (kit README, `download.py`,
`registry.py`): it prints each selected source that has no matching record yet (a missing or changed
record), with its licence, allowed use, citation and size, and the flag answers yes for all of them at
once. Without the flag the command asks for a typed `yes` once per
source it is about to fetch and that is not on disk yet (a source already on disk is not asked about and
gets no record), and with no terminal it stops. With the flag it records every selected source whose record
is missing or changed, also those already on disk, then fetches what is missing and checks every hash.
It writes `temp/segmodel/data/licences_accepted.json` (name, licence, registered sha256, time; an empty
sha256 for `epfl-dh`, which has none registered). `download --offline` only verifies and records nothing.
The record is the owner's statement that the licence was read for the use named in the table and for no
other. **It is the owner's choice, not ours**; the EPFL terms are marked "not verified" and are worth
reading on the challenge page first. Unblocks: a written record for the sources behind the reported test
numbers, and a no-terminal `all` run (which stops without the flag). The model file itself contains none
of these sources.

**(b) Uploading the release asset.** The file is a GitHub release asset only (spec decision A7): not
committed, not embedded. It must first exist on the owner's PC at
`temp/segmodel/runs/20261127-0410-f-wgap0-s3/export/rod-bf-unet16-1.0.0.safetensors`. The tag name is the
owner's choice (a placeholder `<TAG>` below). Decide first whether the release should also carry the app
version: CHANGELOG.md says a GitHub release archives the version on Zenodo with its own DOI, and that by
the project's cadence a release is normally cut for minor versions (0.x.0) while patch versions (0.x.y)
usually ship without a new DOI.
Unblocks: users can download and verify the model.

Web path (button labels may differ slightly): the repository page `HohlbeinLab/webSMLM` -> **Releases**
-> **Draft a new release** -> choose or create the tag `<TAG>` and its target -> enter the title ->
paste the notes of section 1 -> drag `rod-bf-unet16-1.0.0.safetensors` into **Attach binaries by dropping
them here** (optionally also `parity-cases.safetensors`) -> **Save draft**, read the page, then
**Publish release**.

Command line (owner runs this; not run):

```sh
# owner runs this; not run
# --target must already exist on GitHub. The branch feat/live-segmentation exists only on this PC, so a
# commit of it can be a target only after the owner has pushed it (nothing here pushes).
gh release create <TAG> --repo HohlbeinLab/webSMLM --draft --title "<TITLE>" --notes-file <notes.md> \
  --target <COMMIT-OR-BRANCH> \
  temp/segmodel/runs/20261127-0410-f-wgap0-s3/export/rod-bf-unet16-1.0.0.safetensors

# owner runs this; not run  (adding the optional developer asset to an existing release)
gh release upload <TAG> --repo HohlbeinLab/webSMLM \
  temp/segmodel/runs/20261127-0410-f-wgap0-s3/export/parity-cases.safetensors
```

Asset names: `rod-bf-unet16-1.0.0.safetensors` (keep the name) and, optionally,
`parity-cases.safetensors`. Check after the upload: download the asset back from the release page into an
empty folder (for a draft, from the draft's page in the web UI), run `certutil -hashfile <file> SHA256`
or `sha256sum <file>`, and compare with `26e6dff16d7f71ce2d331f7dbcd76cc82ebdd95a3e1169d923d97748e872905d`
(parity cases: `d5aa329d479b6a4172dd5fc969317ebc2e00a349c8a27269aed1a30612c4a8f1`). Then open
webSMLM and load the downloaded copy once with **Load model**.

**(c) What must be true first** (progress ledger, Phase 3 open items):

1. **The app that can load the file is released with it or before it.** The file loads only in a webSMLM
   build that contains the learned-segmentation runtime, which is on `feat/live-segmentation` and is
   "0.13.5 (unreleased)" in CHANGELOG.md. Unblocks: a model users can actually open. Needs the pull request
   of item (e) and the project's release workflow. The notes' "Requires webSMLM <VERSION> or newer
   (webSMLM.html sha256 <HASH>)" line is filled from that release: the version is the one in the `.pill` of
   `<h1>` in `webSMLM.html` at the release commit (also the CHANGELOG.md row and `CITATION.cff`), and the hash
   is the `git show <tag-or-commit>:webSMLM.html | sha256sum` value of section 2.
2. **Gate 4 (blind human annotation) is pending.** Two annotators on the exported handout, the owner's
   confirmation of the protocol rules (spec 16.3 Q1: `docs/design/live-segmentation/gate4-annotation-protocol.md`,
   version v1), then `python -m segmodel.gate4 score`, then the owner sets the margin. Unblocks: the only
   measured statement of accuracy on real images; without it the notes say "not measured".
3. **Fiji-user confirmation of gate-4 protocol step 5 and the macro.** `rois_to_labels.ijm` was never run in
   Fiji (no Fiji on this PC); the menu paths and the closing message of step 5 are unconfirmed. Unblocks:
   annotators can finish a field with a check.
4. **The owner's ruling on the gate-6 misses (N2 simulated eukaryotic brightfield 0 of 8, N3 wrong scale 6 of 8)**
   and on the final gate 5 and 6 targets; whether a real out-of-range reference is acquired (Q4). A design
   for a separate familiar-or-not branch exists as a proposal, not built; it would be a new file
   (version 2.0.0) and R_v1 would stay as it is. Unblocks: either shipping with the limitations stated in
   the notes, or a different file.
5. **Whether `p1-wgap0` becomes the kit default.** R_v1 was trained with the recipe overlay
   `tools/segmodel/config/ablations/p1-wgap0.toml` (`[train] w_gap = 0.0`) and training seed 1236; the kit
   default is `w_gap = 10`. A plain `all` run from the defaults therefore produces a different model (the
   default 30,000-step run scored 0.7599 on the synthetic test scenes against R_v1's 0.7831). Unblocks: the
   statement "one command reproduces this release".
6. **The generator decision** (the B4 table of the Phase 3 checkpoint: default, confluent-only or
   spec-only generator; the kit's generator defaults stay on until the owner decides) and the `p3-flips`
   tie. Unblocks: a settled recipe to name in the notes.
7. **A clean-clone run on a second Windows machine (G8).** `all` was timed here from an existing setup
   (3 h 33 min, train to report); a clean clone elsewhere has not been run. Unblocks: the claim that the
   kit works "from nothing".

Not on this list, and not release blockers: the other owner decisions in the ledger's Phase 3 open items,
namely the condenser-source asymmetry (spec 16.3 Q3), the Noll to OSA mapping (Q5), the R6 control-character
set (Q6) and the 60 k rule's margin. The file and the numbers above do not depend on a ruling on them (a
ruling that changed the generator would mean new data and a different file). The ledger's "Open items" list
is the complete one.

**(d) A backup.** The branch `feat/live-segmentation` exists only on this PC: no remote-tracking branch
and no upstream are set (checked locally). A backup of it, and of the model file and the run folder under
`temp/segmodel/` (which git ignores), is the owner's call. Nothing here pushes.

**(e) A pull request** into `webSMLM_local` is opened only when the owner says so.

## 4. What this document does not do

- It creates no tag, no release and no GitHub page; nothing was uploaded, pushed, merged or published.
- It records no licence: `download --accept-licences` was not run and `licences_accepted.json` is
  unchanged.
- It gives no hash of a file that does not exist yet: the `webSMLM.html` row is "at release commit", and
  the earlier hashes quoted for it are historical.
- It states no result of gate 4, and none of the gate-4 macro in Fiji or of the kit on a second machine:
  neither was run.
- It changes no model, no number and no target. If another model file is promoted, it must be redone
  from that file's header and results.
