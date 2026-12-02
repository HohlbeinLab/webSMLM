# Phase 0 baseline: agreement with the Fiji watershed masks on the two Cas12a fields

Task 0.4. Measured 2026-11-10 on the reference workstation (Windows 11, NVIDIA RTX 4500 Ada 24 GB, CUDA 13.2).
Reproduce with:

```
cd tools/segmodel
<venv-train>\Scripts\python.exe -m segmodel.eval.baselines      # --no-omnipose, --cpu
```

Outputs: `temp/segmodel/runs/phase0-baseline/baseline/<method>/<set>/metrics.json` and `summary.md`.

## Reference: what counts as a cell

The lab's Fiji macro (`Macro_CellSegmentation.ijm`) runs an H-watershed with threshold 0 on the 8-bit
`procBrightfield` image, so its mask **partitions the whole field**: every pixel, background included,
belongs to a region (188 regions in Cas12aTargeting, 338 in Cas12aScrambled; the largest is 9,487 px of
empty background). sptPALM-Python keeps as cells only the regions of 50–500 px: `cellarea_pixels_min=50`,
`cellarea_pixels_max=500`, `pixelsize=0.119` µm in `experimental_data/input_parameter.pkl` (read with
`pickletools`, never unpickled). The baseline applies that gate (inclusive) to the reference **and** to
every method's output, as the lab's pipeline does: 175 reference cells in Targeting, 328 in Scrambled.

These are algorithm outputs, so every number below is **agreement with Fiji watershed**, not accuracy.

## Results

| method | set | n ref | mAP | AP50 | F1@0.5 | merges/100 | splits/100 | HD95 px | Δwidth px |
|---|---|---|---|---|---|---|---|---|---|
| watershed-default | cas12a-targeting | 175 | 0.214 | 0.403 | 0.575 | 0.000 | 52.000 | 6.441 | 0.000 |
| watershed-default | cas12a-scrambled | 328 | 0.519 | 0.711 | 0.831 | 0.000 | 27.744 | 0.000 | 0.000 |
| watershed-default | cas12a-both | 503 | 0.381 | 0.574 | 0.729 | 0.000 | 36.183 | 0.000 | 0.000 |
| watershed-tuned-on-test | cas12a-targeting | 175 | 0.518 | 0.728 | 0.842 | 0.000 | 25.143 | 0.000 | 0.000 |
| watershed-tuned-on-test | cas12a-scrambled | 328 | 1.000 | 1.000 | 1.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| watershed-tuned-on-test | cas12a-both | 503 | 0.782 | 0.886 | 0.940 | 0.000 | 8.748 | 0.000 | 0.000 |
| omnipose-default | cas12a-targeting | 175 | 0.000 | 0.000 | 0.000 | 0.571 | 13.714 | — | — |
| omnipose-default | cas12a-scrambled | 328 | 0.000 | 0.000 | 0.000 | 3.963 | 3.963 | — | — |
| omnipose-default | cas12a-both | 503 | 0.000 | 0.000 | 0.000 | 2.783 | 7.356 | — | — |
| omnipose-tuned-on-test | cas12a-targeting | 175 | 0.301 | 0.540 | 0.702 | 4.000 | 13.143 | 2.000 | -1.182 |
| omnipose-tuned-on-test | cas12a-scrambled | 328 | 0.474 | 0.736 | 0.848 | 10.976 | 2.744 | 1.000 | -0.668 |
| omnipose-tuned-on-test | cas12a-both | 503 | 0.403 | 0.656 | 0.792 | 8.549 | 6.362 | 1.000 | -0.780 |

Metric definitions: spec §13.12 (`tools/segmodel/segmodel/eval/metrics.py`); mAP is pooled over the
images and over IoU 0.50:0.05:0.95; HD95 and Δwidth are medians over pairs matched at IoU 0.5.

## How to read it

- **Tuned rows are tuned on the test fields themselves** (there is no validation split): optimistic
  ceilings, never fair scores.
- **watershed-tuned-on-test on Scrambled is exactly 1.000 because the reference *is* this watershed.**
  The best grid point (H = 10 % of the 0–255 range = 25.5, which floods at the integer 25, threshold
  min, peak flooding 100) is the macro's own setting for that field (`tests/cpu/test-watershed.mjs`
  pins H = 25 to zero pixel conflicts). Watershed agreement therefore says nothing about how good
  watershed is; it says the reference is a watershed.
- **watershed-default** (webSMLM's source defaults, H = 5 % of range) over-splits rods: 36 splits per
  100 reference cells.
- **omnipose-default scores 0** because `bact_phase_omni` is a phase-contrast model (dark cells on a
  bright background). On these brightfield fields the cells are bright, and with library defaults it
  segments the dark gaps between cells (65 % of Targeting and 90 % of Scrambled become foreground).
  With `invert=True` (best: `mask_threshold −1`, `cluster False`, `flow_threshold 0.4`, no rescale)
  it reaches mAP 0.403. Its cells are 0.7–1.2 px narrower than the Fiji regions, which are expected to
  be too wide: a full-field watershed partition gives each cell the dark halo up to the midpoint to its
  neighbours.
- Omnipose ran on the GPU at a median 0.14 s per field (`omnipose 1.1.4`, `torch 2.15.0+cu132`).
  Weights `bact_phase_omnitorch_0`: 26,556,243 bytes, sha256
  `a34cf4b379f207b5f450377833ed8d95927a45ddcd436aabcb7189f2ef25d07c` (raw.githubusercontent.com,
  first use; to be pinned in `datasets.toml`).

## Consequences for the plan

1. Gate 4 (accuracy) cannot be measured on these fields; it needs human labels. The model is
   reported here as agreement, beside watershed and Omnipose, never as accuracy.
2. The Fiji regions include part of the inter-cell background, so a model trained on true cell
   footprints (synthetic ground truth) should come out narrower than the reference (negative Δwidth),
   as Omnipose does. That offset is expected and reported separately (research-f1: label definition).
3. The cells in these fields are bright on grey: brightfield slightly out of focus. The synthetic
   generator's defocus prior must cover this appearance.
