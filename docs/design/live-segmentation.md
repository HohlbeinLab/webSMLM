# Live segmentation: learned cell-segmentation models in webSMLM

Status: **binding design, revision 1 (2026-11-10)** for the live-segmentation work (Phases 1–3). It
supersedes the draft (`5b2f5eb`) and replaces §4 of the project brief. Revision 1 folds in the
decisions of 2026-11-03 and 2026-11-10, the rulings taken during the work, the technical review and the builder check (§16.2); the
ruling of 2026-11-27 (live per-frame segmentation: §1.2, §8.6, A8) is added to it. A
change to anything marked binding needs the maintainers' approval. Section 16.1 lists what is left to
the builder; 16.2 records the decisions; 16.3 lists what is still open.

Citations such as `research-d §2.5` refer to research notes written while building this design; the notes are not part of the
repository, and each section stands without them.

Line numbers `webSMLM.html:N` refer to build 2026-11-01a (`d85d7c2`, 27,157 lines). Re-grep
before use.

**Terms.**

| Symbol | Meaning |
|---|---|
| D | Number of 2×2 max-pool steps. The network works at resolutions 0..D, and "4-level" in the project brief means D = 4. |
| c0 | Base channel count; level l has c_l = c0·2^l channels. |
| n | Number of 3×3 convolutions per block. |
| T-ref | The reference U-Net: per encoder level, n conv3×3+ReLU then maxpool; a bottleneck of n conv3×3+ReLU; per decoder level, upsample×2, concat[skip, up], n conv3×3+ReLU; a 1×1 head. |
| E | Tile extent in pixels (a multiple of 2^D). |
| h | Tile halo in pixels. |
| P_l | Pixels of a level-l plane of a tile. |
| p | Pixel size of the source image in nm (the **Pixel size (nm)** field). |
| p_t | Pixel size the network sees: p clamped to the model's trained range (§5.4). |
| "model" | One file. |
| "the runtime" | The code inside `webSMLM.html`. |
| "the kit" | `tools/segmodel/`. |
| "the bridge" | The kit's Node processes, driven by `tools/segmodel/segmodel/bridge.py`: `node/websmlm-bridge.mjs` runs allow-listed functions sliced from `webSMLM.html` by name, and `node/isc-bridge.mjs` runs inSiliScope's viewer module (§13.9.1). |

MUST, MUST NOT and SHOULD are used in their usual sense.

---------------------------------------------------------------------------------------------------

## 1. Intent

The single-particle tracking (SPT) section segments a brightfield image of bacteria so
`linkTracksPerCell()` can track each cell separately. Today the only automatic method is the
H-watershed on raw intensity (`hWatershedLabels()`, `webSMLM.html:20710`). On raw brightfield it
splits and merges touching rods, and every source needs hand tuning. This work adds learned
models to the **Segmentation method** dropdown.
- A model predicts a foreground map and a per-cell distance map.
- The existing watershed turns those maps into instances.
- Each model is one self-describing file, so a later model with the same ops and post-processing
  is a new file, not new code.
- A local, one-command kit trains, evaluates and exports models on a Windows GPU workstation.
  v1 trains on synthetic data only; real images are test data.

### 1.1 Goals

| # | Goal | Measured by |
|---|---|---|
| G1 | Load a model file and segment the SPT source image in the browser, offline, CPU or GPU. | §14 UI and parity tests |
| G2 | Browser output equals the PyTorch reference in three parity gates: (a) maps within tolerance (sigmoid ≤ 1e-4 abs, p99 ≤ 2e-5); (b) identical labels from identical maps; (c) end-to-end masks with the instance count within 1 % and ≥ 99 % of cells matched one-to-one at IoU ≥ 0.95. | gate 2, §4.6 |
| G3 | A second, different contract-1 file (other depth, width, upsampling, dtype) runs with no code change. | gate 3, fixture B |
| G4 | Better than the tuned watershed and competitive with Omnipose on blind human annotations of real brightfield. **Deferred** until annotations exist; v1 reports accuracy on synthetic test scenes (true geometry) and agreement with Fiji watershed on Cas12a. Tooling: `segmodel.gate4` (export of the blind handout, scorer with block-bootstrap intervals), protocol tools/segmodel/segmodel/gate4/assets/gate4-annotation-protocol.md. | gate 4, §13.13 |
| G5 | Per-cell D and molecule-to-cell assignment from webSMLM's tracker on Cas12a, with model masks against the same tracker on Fiji-watershed and Omnipose masks (only the mask varies). Report-only in v1. | gate 5, §13.13 |
| G6 | Never silent outside the model's domain: a `!!!` warning on out-of-distribution images, and an image outside the trained pixel-size range is resampled into it; no warning on in-domain brightfield. | gate 6, §11 |
| G7 | Interactive latency on a 244×242 field: ≤ 60 ms on a discrete GPU, ≤ 150 ms on an integrated GPU, ≤ 4 s on the CPU fallback. | gate 7, §12 |
| G8 | One command on Windows (`python tools/segmodel/segmodel.py all`) goes from nothing to an exported, browser-checked model plus an HTML report. | §13 |

### 1.2 Non-goals

- Training or fine-tuning in the browser.
- Segmenting SMLM frames.
- Cell tracking or lineage over time.
- 3D segmentation.
- Multi-channel inputs.
- Interactive mask editing.
- Omnipose flow reconstruction, Cell-TRACTR and DINOSim. Each is recorded in
  `docs/REFACTOR_PLAN.md` with what it would need as a later model (§15).
- Phase contrast, DIC and fluorescence inputs, and organisms other than rod-shaped bacteria. The
  format allows them; v1 does not build them (phase contrast: §15).
- Ruling of 2026-11-27: segmenting the current frame of a loaded brightfield movie with the
  selected model, per frame and cached (stage LIVE-1, §8.6), is in scope. Segmenting SMLM frames
  remains a non-goal. A mask per frame that feeds per-cell assignment and cell tracking, and
  segmenting all frames in the background, stay outside until the maintainers approve them (proposals
  LIVE-3 and LIVE-2). The other non-goals above are
  unchanged.

### 1.3 Anti-goals (MUST NOT happen)

1. A model runs on an out-of-distribution image without a visible `!!!` warning (log and status
   line; `onLog` headless), or on an image whose pixel size lies outside the trained range
   without first resampling it into that range.
2. Any network call at runtime: no fetch of models, weights, fonts or telemetry. Models come only
   from user-chosen files.
3. Shipped weights derived from non-commercial or unknown-licence data or models. That includes
   pre-training on them, fine-tuning from them, distillation, and pseudo-labels from Omnipose or
   Cellpose.
4. A format in which a model using contract-1 ops and post-processing needs a code change.
5. GPL or NC code in the repository. SyMBac and Omnipose are read for ideas only. Omnipose runs
   only as an offline comparator in its own environment.
6. A model file that can execute code or steer the runtime beyond the declared vocabulary. Header
   text is never evaluated, and unknown semantics are refused, not ignored (§3.10).
7. Changing watershed behaviour, `hWatershedLabels()`, its PARAMS or its defaults.
8. A model load or model selection that mutates `PARAMS` defaults.

### 1.4 Phases and checkpoints

The phases run continuously, with a checkpoint report at each
phase end (tests run, gates measured, numbers, deviations) instead of a hard stop. Phase 0 (this
spec and the Task 0.4 metrics module, `eval/metrics.py`) precedes them.

| Phase | Spec sections | Delivers | Gates measured |
|---|---|---|---|
| 1 Runtime | §3–§12; browser tests of §14; the minimum kit that makes the fixtures (§14) | the runtime in `webSMLM.html`; docs (§15); fixtures A/B with seeded-init weights | 2 and 3 on the fixtures; 7 on the reference workstation with a seeded-init v1-topology file |
| 2 Kit | §13; kit tests of §14 | `tools/segmodel/`; the CPU smoke run; fixtures A/B regenerated as trained models | 1 (metric unit tests) |
| 3 Runs on the reference workstation | §13 runs, §11.2.6, §12 | the v1 model file, its report, the ablation table (§13.10) | 2 on the v1 file, 4 (deferred), 5 (report), 6, 7 |

All three phases run on one reference workstation (Windows 11, NVIDIA RTX 4500 Ada 24 GB, driver CUDA 13.2,
Node 24). The kit's unit tests and the CPU smoke run (§14) also run on any other machine,
including CI-style Linux. No gate blocks a merge by itself: the checkpoint report states every
gate, and the maintainers decide. The runtime has no built-in model (§16.2, A7), so it does not wait
for a v1 model.

---------------------------------------------------------------------------------------------------

## 2. Approaches considered

| Approach | Accuracy on touching rods | Runtime code | Licence | Latency (244×242) | Generality | Verdict |
|---|---|---|---|---|---|---|
| **A. Compact U-Net (≤ 2 M params) → foreground + per-instance normalised distance → existing H-watershed** | Good. Distance minima at septa separate touching rods; the approach is standard (Naylor 2019, StarDist-style targets, BCM3D 2.0). | Small: 4 op kernels plus the existing watershed. | Own code, MIT. | GPU 5–45 ms, CPU 2–3.5 s (estimates, research-d Part 3). | Any conv/pool/upsample/concat network with the same post-processing. | **Chosen.** |
| B. Omnipose flow port (bact_phase_omni) | Best published on bacteria. | Large: Euler integration, clustering, flow QC. | Omnipose NonCommercial code; weights and data CC-BY-NC. Cannot ship. | Seconds (Euler integration). | Flow models only. | Rejected. Kept as the offline comparator. |
| C. DINOSim (foundation features + prompt similarity) | Weak on dense touching rods without instance post-processing. | ViT ops (attention, layer norm, GELU, matmul): a new contract. | DINOv2 weights licence must be checked. | 100 ms–s on GPU, 30–60 s on CPU. | Broad semantics, poor instances. | Rejected for v1; REFACTOR_PLAN entry. |
| D. Cell-TRACTR (transformer detection + tracking) | Targets tracking, which is out of scope. | Transformer ops and a decoder. | Unverified. | Heavy. | Tracking. | Rejected; REFACTOR_PLAN entry. |
| E. Full DeLTA U-Net (5 levels, 31 M params) | Similar to A. | Same as A, plus 2×2 'same' convs (not in the vocabulary). | DeLTA code MIT; data and weights licence unverified. | ~15× A. | Same as A. | Rejected. A's slim width keeps the CPU fallback usable. |
| F. ONNX Runtime Web / TF.js | Same as A. | A third-party runtime (WASM/JS, MBs), breaking the zero-dependency rule. | Apache/MIT, but bundling is out. | Similar. | Very general. | Rejected by the single-file, no-dependency rule. |

---------------------------------------------------------------------------------------------------

## 3. Model file contract v1

### 3.1 Byte layout

```
offset 0        u64 little-endian N   (high 32 bits MUST be 0; 2 ≤ N ≤ 100,000,000)
offset 8        N bytes: UTF-8 JSON header, first byte '{', trailing 0x20 padding so (8+N) % 8 == 0
offset 8+N      data buffer: the tensors, little-endian, C order, contiguous, no gaps, no overlaps
EOF             == 8 + N + (sum of tensor byte sizes)
```

The header is one JSON object:
- `"__metadata__"` maps string → string (§3.3).
- Every other key is a tensor entry `{"dtype": S, "shape": [..], "data_offsets": [begin, end]}`.
  Offsets are relative to byte 8+N; `end` is exclusive.

The file MUST be written by the kit's two-pass writer, `export/writer.py`, as in research-d
§1.2. The writer orders tensors by dtype width (F32 before F16 before I8), then by name, so every
tensor is naturally aligned. File extension: `.safetensors`. File name: `<model.id>-<model.version>.safetensors`.

### 3.2 Safetensors rules the runtime enforces

The runtime follows safetensors (huggingface/safetensors README "Format" and `tensor.rs`) with
these strictures:
1. The sniff (§3.8) must pass, and the header must start with `{`.
2. The header decodes with `TextDecoder('utf-8',{fatal:true})` and `JSON.parse`. The result must
   be an object, not an array.
3. Every `__metadata__` value is a string, and no key other than `__metadata__` is a non-tensor.
4. Tensor dtype ∈ {F32, F16, I8}. Other safetensors dtypes (BF16 included) are refused in
   contract 1.
5. `end − begin == numel × size`. Sorted by `begin`, the tensors tile [0, total) exactly, and
   `8+N+total == file size`.
6. A misaligned tensor is copied before a typed-array view is made. A writer never produces one;
   the reader tolerates it.
7. Duplicate JSON keys cannot be detected by `JSON.parse`. The manifest and hash checks (§3.7)
   make a duplicate harmless.
8. The maximum file size is 256 MiB (`SEG_MAX_FILE_BYTES`). `file.size` is checked before reading.

### 3.3 `__metadata__` keys

| Key | Value | Rule |
|---|---|---|
| `format` | `"webSMLM-segmodel"` | Exact match. A safetensors file without it is not a model (§3.9, R2). |
| `contract` | `"1"` | Decimal integer string. The runtime reads contract 1 only. |
| `model` | JSON text of the model description (§3.4) | Strict JSON, written with `json.dumps(m, ensure_ascii=False, separators=(",",":"), allow_nan=False)`. |
| `model_sha256` | 64 lowercase hex | SHA-256 of the UTF-8 bytes of the `model` string as stored. |
| `data_sha256` | 64 lowercase hex | SHA-256 of bytes [8+N, EOF). |
| `producer` | free text, optional | For example `"tools/segmodel 0.1.0; torch 2.15.0"`. Logged only. |

Unknown `__metadata__` keys are ignored, because they are outside the model's semantics.

### 3.4 Complete example `model` JSON

This is the v1 topology: D = 4, c0 = 16, n = 2, bilinear upsampling, 1,962,354 parameters. Its
tensor bytes total 4,183,656. Metric values are illustrative; `sha256` values are shortened here
to `…` but are 64 hex characters in a real file.

```json
{
  "schema": "webSMLM-segmodel/1",
  "id": "rod-bf-unet16",
  "name": "Rod bacteria BF U-Net",
  "version": "1.0.0",
  "created": "2026-12-01T10:00:00Z",
  "task": "instance-segmentation",
  "description": "Rod-shaped bacteria (E. coli) on pads or in agarose; brightfield; trained on synthetic scenes at 65-160 nm/px.",
  "licence": {"spdx": "MIT", "url": "https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE"},
  "citation": [
    {"text": "webSMLM: a browser-based single-molecule localization microscopy tool", "doi": "10.5281/zenodo.21445041"},
    {"text": "Ronneberger, Fischer, Brox. U-Net. MICCAI 2015", "doi": "10.1007/978-3-319-24574-4_28"},
    {"text": "Naylor et al. Segmentation of nuclei ... distance map regression. IEEE TMI 38:448 (2019)", "doi": "10.1109/TMI.2018.2865709"},
    {"text": "Hardo, Noka, Bakshi. Synthetic micrographs of bacteria (SyMBac). BMC Biol 20:263 (2022)", "doi": "10.1186/s12915-022-01453-6"}
  ],
  "training_data": {
    "sha256": "9f1c…",
    "sources": [
      {"name": "synth", "kind": "synthetic", "licence": "MIT", "n_images": 6000, "config_sha256": "51ab…"}
    ],
    "split_rule": "synthetic: dataset seed and scene-index range; real sets: test only",
    "test_only": ["cas12a-targeting", "cas12a-scrambled"]
  },
  "input": {
    "channels": 1,
    "modality": ["brightfield"],
    "pixel_size_nm": {"min": 65.0, "max": 160.0},
    "normalisation": {"kind": "percentile", "lo": 1.0, "hi": 99.0, "clip": [-1.0, 2.0], "invert": false},
    "pad": {"multiple": 16, "mode": "reflect"}
  },
  "graph": {
    "ops": [
      {"id": "enc0.conv0", "op": "conv2d", "in": ["input"], "cin": 1, "cout": 16, "k": 3, "act": "relu"},
      {"id": "enc0.conv1", "op": "conv2d", "in": ["enc0.conv0"], "cin": 16, "cout": 16, "k": 3, "act": "relu"},
      {"id": "enc0.pool", "op": "maxpool2d", "in": ["enc0.conv1"]},
      {"id": "enc1.conv0", "op": "conv2d", "in": ["enc0.pool"], "cin": 16, "cout": 32, "k": 3, "act": "relu"},
      {"id": "enc1.conv1", "op": "conv2d", "in": ["enc1.conv0"], "cin": 32, "cout": 32, "k": 3, "act": "relu"},
      {"id": "enc1.pool", "op": "maxpool2d", "in": ["enc1.conv1"]},
      {"id": "enc2.conv0", "op": "conv2d", "in": ["enc1.pool"], "cin": 32, "cout": 64, "k": 3, "act": "relu"},
      {"id": "enc2.conv1", "op": "conv2d", "in": ["enc2.conv0"], "cin": 64, "cout": 64, "k": 3, "act": "relu"},
      {"id": "enc2.pool", "op": "maxpool2d", "in": ["enc2.conv1"]},
      {"id": "enc3.conv0", "op": "conv2d", "in": ["enc2.pool"], "cin": 64, "cout": 128, "k": 3, "act": "relu"},
      {"id": "enc3.conv1", "op": "conv2d", "in": ["enc3.conv0"], "cin": 128, "cout": 128, "k": 3, "act": "relu"},
      {"id": "enc3.pool", "op": "maxpool2d", "in": ["enc3.conv1"]},
      {"id": "bott.conv0", "op": "conv2d", "in": ["enc3.pool"], "cin": 128, "cout": 256, "k": 3, "act": "relu"},
      {"id": "bott.conv1", "op": "conv2d", "in": ["bott.conv0"], "cin": 256, "cout": 256, "k": 3, "act": "relu"},
      {"id": "dec3.up", "op": "upsample2d", "in": ["bott.conv1"], "mode": "bilinear", "align_corners": false},
      {"id": "dec3.cat", "op": "concat", "in": ["enc3.conv1", "dec3.up"]},
      {"id": "dec3.conv0", "op": "conv2d", "in": ["dec3.cat"], "cin": 384, "cout": 128, "k": 3, "act": "relu"},
      {"id": "dec3.conv1", "op": "conv2d", "in": ["dec3.conv0"], "cin": 128, "cout": 128, "k": 3, "act": "relu"},
      {"id": "dec2.up", "op": "upsample2d", "in": ["dec3.conv1"], "mode": "bilinear", "align_corners": false},
      {"id": "dec2.cat", "op": "concat", "in": ["enc2.conv1", "dec2.up"]},
      {"id": "dec2.conv0", "op": "conv2d", "in": ["dec2.cat"], "cin": 192, "cout": 64, "k": 3, "act": "relu"},
      {"id": "dec2.conv1", "op": "conv2d", "in": ["dec2.conv0"], "cin": 64, "cout": 64, "k": 3, "act": "relu"},
      {"id": "dec1.up", "op": "upsample2d", "in": ["dec2.conv1"], "mode": "bilinear", "align_corners": false},
      {"id": "dec1.cat", "op": "concat", "in": ["enc1.conv1", "dec1.up"]},
      {"id": "dec1.conv0", "op": "conv2d", "in": ["dec1.cat"], "cin": 96, "cout": 32, "k": 3, "act": "relu"},
      {"id": "dec1.conv1", "op": "conv2d", "in": ["dec1.conv0"], "cin": 32, "cout": 32, "k": 3, "act": "relu"},
      {"id": "dec0.up", "op": "upsample2d", "in": ["dec1.conv1"], "mode": "bilinear", "align_corners": false},
      {"id": "dec0.cat", "op": "concat", "in": ["enc0.conv1", "dec0.up"]},
      {"id": "dec0.conv0", "op": "conv2d", "in": ["dec0.cat"], "cin": 48, "cout": 16, "k": 3, "act": "relu"},
      {"id": "dec0.conv1", "op": "conv2d", "in": ["dec0.conv0"], "cin": 16, "cout": 16, "k": 3, "act": "relu"},
      {"id": "head", "op": "conv2d", "in": ["dec0.conv1"], "cin": 16, "cout": 2, "k": 1, "act": "none"}
    ],
    "outputs": [
      {"name": "foreground", "from": "head", "channel": 0, "act": "sigmoid"},
      {"name": "distance", "from": "head", "channel": 1, "act": "sigmoid"}
    ]
  },
  "postprocess": {"id": "distance-watershed", "params": {"fg_threshold": 0.5, "h_min": 0.2, "min_area_um2": 0.1}},
  "ood": {"feature": "bott.conv1", "window_px": 256, "k": 5, "metric": "rms-standardised",
          "threshold": 2.31, "margin": 1.1, "n_reference": 400, "n_calibration": 300},
  "metrics": {
    "evaluated": "2026-12-01",
    "post_params": {"fg_threshold": 0.5, "h_min": 0.2},
    "sets": [
      {"name": "synth-test", "kind": "accuracy", "labels": "synthetic:true-footprint", "n_images": 300, "n_cells": 21840,
       "mAP": 0.812, "AP50": 0.962, "AP75": 0.871, "F1_50": 0.975, "precision_50": 0.978, "recall_50": 0.972,
       "merges_per_100": 0.6, "splits_per_100": 0.9, "hd95_px_median": 1.0, "width_err_px_median": 0.05,
       "width_abs_err_px_median": 0.21, "ood_flag_rate": 0.0},
      {"name": "cas12a-targeting", "kind": "agreement", "labels": "algorithm:fiji-watershed-macro;area:50-500px",
       "n_images": 1, "n_cells": 175, "mAP": 0.55, "AP50": 0.83, "F1_50": 0.90, "ood_flag_rate": 0.0},
      {"name": "cas12a-scrambled", "kind": "agreement", "labels": "algorithm:fiji-watershed-macro;area:50-500px",
       "n_images": 1, "n_cells": 328, "mAP": 0.58, "AP50": 0.85, "F1_50": 0.91, "ood_flag_rate": 0.0}
    ],
    "quantisation": {"dtype": "F16", "selftest_max_abs": 2.1e-5, "proxy_max_abs": 3.0e-5, "proxy_p99_abs": 6.0e-6,
                     "delta_mAP_synth_test": 0.000}
  },
  "parity": {"atol": 1e-4, "rtol": 1e-3},
  "tensors": {
    "bott.conv0.bias": {"dtype": "F32", "shape": [256], "data_offsets": [0, 1024]},
    "bott.conv1.bias": {"dtype": "F32", "shape": [256], "data_offsets": [1024, 2048]},
    "dec0.conv0.bias": {"dtype": "F32", "shape": [16], "data_offsets": [2048, 2112]},
    "dec0.conv1.bias": {"dtype": "F32", "shape": [16], "data_offsets": [2112, 2176]},
    "dec1.conv0.bias": {"dtype": "F32", "shape": [32], "data_offsets": [2176, 2304]},
    "dec1.conv1.bias": {"dtype": "F32", "shape": [32], "data_offsets": [2304, 2432]},
    "dec2.conv0.bias": {"dtype": "F32", "shape": [64], "data_offsets": [2432, 2688]},
    "dec2.conv1.bias": {"dtype": "F32", "shape": [64], "data_offsets": [2688, 2944]},
    "dec3.conv0.bias": {"dtype": "F32", "shape": [128], "data_offsets": [2944, 3456]},
    "dec3.conv1.bias": {"dtype": "F32", "shape": [128], "data_offsets": [3456, 3968]},
    "enc0.conv0.bias": {"dtype": "F32", "shape": [16], "data_offsets": [3968, 4032]},
    "enc0.conv1.bias": {"dtype": "F32", "shape": [16], "data_offsets": [4032, 4096]},
    "enc1.conv0.bias": {"dtype": "F32", "shape": [32], "data_offsets": [4096, 4224]},
    "enc1.conv1.bias": {"dtype": "F32", "shape": [32], "data_offsets": [4224, 4352]},
    "enc2.conv0.bias": {"dtype": "F32", "shape": [64], "data_offsets": [4352, 4608]},
    "enc2.conv1.bias": {"dtype": "F32", "shape": [64], "data_offsets": [4608, 4864]},
    "enc3.conv0.bias": {"dtype": "F32", "shape": [128], "data_offsets": [4864, 5376]},
    "enc3.conv1.bias": {"dtype": "F32", "shape": [128], "data_offsets": [5376, 5888]},
    "head.bias": {"dtype": "F32", "shape": [2], "data_offsets": [5888, 5896]},
    "ood.mean": {"dtype": "F32", "shape": [256], "data_offsets": [5896, 6920]},
    "ood.std": {"dtype": "F32", "shape": [256], "data_offsets": [6920, 7944]},
    "selftest.input": {"dtype": "F32", "shape": [1, 1, 64, 64], "data_offsets": [7944, 24328]},
    "selftest.output": {"dtype": "F32", "shape": [1, 2, 64, 64], "data_offsets": [24328, 57096]},
    "bott.conv0.weight": {"dtype": "F16", "shape": [256, 128, 3, 3], "data_offsets": [57096, 646920]},
    "bott.conv1.weight": {"dtype": "F16", "shape": [256, 256, 3, 3], "data_offsets": [646920, 1826568]},
    "dec0.conv0.weight": {"dtype": "F16", "shape": [16, 48, 3, 3], "data_offsets": [1826568, 1840392]},
    "dec0.conv1.weight": {"dtype": "F16", "shape": [16, 16, 3, 3], "data_offsets": [1840392, 1845000]},
    "dec1.conv0.weight": {"dtype": "F16", "shape": [32, 96, 3, 3], "data_offsets": [1845000, 1900296]},
    "dec1.conv1.weight": {"dtype": "F16", "shape": [32, 32, 3, 3], "data_offsets": [1900296, 1918728]},
    "dec2.conv0.weight": {"dtype": "F16", "shape": [64, 192, 3, 3], "data_offsets": [1918728, 2139912]},
    "dec2.conv1.weight": {"dtype": "F16", "shape": [64, 64, 3, 3], "data_offsets": [2139912, 2213640]},
    "dec3.conv0.weight": {"dtype": "F16", "shape": [128, 384, 3, 3], "data_offsets": [2213640, 3098376]},
    "dec3.conv1.weight": {"dtype": "F16", "shape": [128, 128, 3, 3], "data_offsets": [3098376, 3393288]},
    "enc0.conv0.weight": {"dtype": "F16", "shape": [16, 1, 3, 3], "data_offsets": [3393288, 3393576]},
    "enc0.conv1.weight": {"dtype": "F16", "shape": [16, 16, 3, 3], "data_offsets": [3393576, 3398184]},
    "enc1.conv0.weight": {"dtype": "F16", "shape": [32, 16, 3, 3], "data_offsets": [3398184, 3407400]},
    "enc1.conv1.weight": {"dtype": "F16", "shape": [32, 32, 3, 3], "data_offsets": [3407400, 3425832]},
    "enc2.conv0.weight": {"dtype": "F16", "shape": [64, 32, 3, 3], "data_offsets": [3425832, 3462696]},
    "enc2.conv1.weight": {"dtype": "F16", "shape": [64, 64, 3, 3], "data_offsets": [3462696, 3536424]},
    "enc3.conv0.weight": {"dtype": "F16", "shape": [128, 64, 3, 3], "data_offsets": [3536424, 3683880]},
    "enc3.conv1.weight": {"dtype": "F16", "shape": [128, 128, 3, 3], "data_offsets": [3683880, 3978792]},
    "head.weight": {"dtype": "F16", "shape": [2, 16, 1, 1], "data_offsets": [3978792, 3978856]},
    "ood.reference": {"dtype": "F16", "shape": [400, 256], "data_offsets": [3978856, 4183656]}
  }
}
```

### 3.5 Field schema (contract 1)

Section column: **R** = required, **O** = optional. Unknown keys: **refused** inside `input`,
`graph`, `ops[*]`, `outputs[*]`, `postprocess`, `ood` and `parity`; **ignored** elsewhere
(informational sections). Every string in the header is free of control characters
(U+0000–U+001F, U+007F), and `id`, `name`, `description`, `licence.spdx` and `citation[*].text`
do not contain `!!!`, so header text cannot fake a log line or a warning. The runtime sets header
text in the UI with `textContent` only.

| Path | Type / range | Meaning |
|---|---|---|
| `schema` R | `"webSMLM-segmodel/1"` | Must equal `"webSMLM-segmodel/" + contract`. |
| `id` R | `^[a-z0-9][a-z0-9-]{0,39}$` | Model family id. |
| `name` R | string, 1–60 chars | Display name in segMethod. |
| `version` R | semver `^\d+\.\d+\.\d+$` | Model version (§3.10). |
| `created` R | ISO-8601 UTC | Export time. |
| `task` R | `"instance-segmentation"` | The only task in contract 1. |
| `description` O | string ≤ 500 | Shown in the option's title. |
| `licence` R | `{spdx: string, url?: string}` | Licence of the weights. No author or holder fields. |
| `citation` O | array of `{text, doi?: string|null}` | Logged on load; listed in the docs. |
| `training_data` R | `{sha256: hex64, sources: [{name, kind ∈ synthetic\|real, licence, n_images ≥ 0, labels?, config_sha256?}], split_rule, test_only: [string]}` | Provenance. `sha256` is defined in §13.12. |
| `input.channels` R | integer, = 1 | Grayscale only. |
| `input.modality` R | non-empty subset of {brightfield, phase-contrast, fluorescence, dic} | Informational; logged. v1: `["brightfield"]`. |
| `input.pixel_size_nm.min`, `.max` R | numbers, 10–1000, min < max | The pixel-size range the network was trained across. Inside it the image is used at native resolution; outside it, it is resampled to the nearer bound (§5.4). |
| `input.pixel_size_nm.nominal` O | number, min ≤ nominal ≤ max | Informational; logged. |
| `input.normalisation` R | `{kind:"percentile", lo: 0–50, hi: 50–100 (lo < hi), clip: [a,b] with a < b, or null, invert: bool}` | §5.2. |
| `input.pad` R | `{multiple: 2^D, mode: "reflect"}` | `multiple` MUST equal 2^D of the graph. |
| `graph.ops` R | array, 1–256 nodes | §4.1. |
| `graph.outputs` R | array, 1–8 of `{name: ^[a-z_]{1,32}$, from: op id, channel: integer ≥ 0, act: none\|sigmoid}` | Names unique; R9 rules 8–10 (§4.1). |
| `postprocess` R | `{id: "distance-watershed", params: {fg_threshold: 0.05–0.95, h_min: 0–1, min_area_um2: 0–10}}` | §6. All three params required; no others. |
| `ood` R | `{feature: op id, window_px: multiple of 2^D in 64–1024, k: 1–32, metric: "rms-standardised", threshold > 0, margin: 1–2, n_reference: 8–1024, n_calibration ≥ 0}` | §11. |
| `metrics` R | object | Informational; logged on load (first set's mAP/F1). |
| `parity` R | `{atol: 0 < x ≤ 1e-3, rtol: 0 ≤ x ≤ 1e-2}` | Self-test tolerance; the runtime caps both at the given maxima. |
| `tensors` R | object | Exact copy of the header's tensor entries (§3.7). |

### 3.6 Tensor naming and dtypes

| Name | dtype | Shape | Rule |
|---|---|---|---|
| `<op>.weight` | F32, F16 or I8 | [cout, cin, k, k] | Required for every conv2d. PyTorch layout, used as is. |
| `<op>.weight_scale` | F32 or F16 | [cout] | Required iff the weight is I8; forbidden otherwise. w = q·s[co], q ∈ [−127, 127]. A `weight_zero_point` is refused. |
| `<op>.bias` | F32 or F16 | [cout] | Required (the exporter writes F32). |
| `selftest.input` | F32 | [1, cin, h, w], h and w multiples of 2^D, 32–256 | Network input (already normalised and padded). |
| `selftest.output` | F32 | [1, n_outputs, h, w] | PyTorch CPU f32 eval of the deployed weights, after output activations, channels in `graph.outputs` order. |
| `ood.mean`, `ood.std` | F32 | [C] (C = cout of `ood.feature`, ≤ 512) | Standardisation. Every `std` value MUST be > 0 (the kit floors it, §11.2.5). |
| `ood.reference` | F16 or F32 | [n_reference, C] | Standardised reference vectors. |

Any other tensor name is refused. Op ids match `^[a-z][a-z0-9_.]{0,63}$`, are unique, are not
`input`, and do not start with `selftest.` or `ood.`. All tensors are decoded once at load:
- F16 via `Float16Array` when it exists, else the 65,536-entry table, bit-exact against numpy
  (research-d §1.5).
- I8 dequantised with its scale.

The result is one packed `Float32Array`. Every decoded value MUST be finite.

### 3.7 Checksums and manifest

The runtime checks:
1. `model_sha256 == SHA-256(TextEncoder().encode(meta.model))`.
2. `JSON.stringify(model.tensors[k]) === JSON.stringify(header[k])` for every tensor, with
   identical key sets.
3. `data_sha256 == SHA-256(data buffer)`.

Together these cover the description, the tensor table and the bytes. Hashing uses
`crypto.subtle.digest('SHA-256', …)`. If `crypto.subtle` is missing (a non-secure `http://`
origin), loading continues with the warning:

`!!! Load model: checksums not verified (this page is not in a secure context) — open webSMLM from a file or over https to verify model files.`

The model **key** is `model_sha256.slice(0,6) + data_sha256.slice(0,6)` (12 hex characters). It
is the identity in the UI, logs, caches and the `segMethod` value `model:<key>`.

### 3.8 Sniff and routing

`stSniff(head9, fileSize)` (research-d §1.4, tested) returns true iff all of:
- the u64 high word is 0;
- 2 ≤ N ≤ 1e8;
- 8 + N ≤ fileSize;
- byte 8 is `{`.

It is disjoint from the TIFF, BigTIFF, ND2, FITS, JSON and CSV magic bytes (verified,
research-d §1.3).

`isSegModelFile(file)` returns one of:
- `'segmodel'`: the sniff passes and the header JSON has `__metadata__.format === 'webSMLM-segmodel'`;
- `'safetensors'`: the sniff passes but `format` is missing or different;
- `null`.

It reads the header bytes only, capped at 16 MiB; a larger header returns `'segmodel'` and lets
the full parse decide. The sniff never runs inside `loadTiffFile()`, so a model can never be
decoded as a movie.

### 3.9 Load-time validation order and refusals

`parseSegModel(buf, name)` stops at the first failing step and throws an Error carrying exactly
the message text. `loadSegModel()` logs it.

| # | Check | Message (logged as given) |
|---|---|---|
| R0 | size ≤ 256 MiB | `!!! Load model: <file> is <size>, over the 256 MB limit for model files — use a smaller model.` |
| R1 | sniff and structure (§3.2) | `!!! Load model: <file> is not a safetensors file (<reason>) — choose a .safetensors file written by tools/segmodel.` |
| R2 | `format` | `!!! Load model: <file> is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.` |
| R3 | `contract` | `!!! Load model: <file> uses model contract <c>, but this build reads contract 1 — update webSMLM, or re-export the model for contract 1.` |
| R4 | `model` JSON parses | `!!! Load model: <file> has an invalid model description (<parse error>) — re-export it with tools/segmodel.` |
| R5 | hashes and manifest (§3.7) | `!!! Load model: <file> is damaged (<model_sha256 \| data_sha256 \| tensor table> does not match) — download or export the file again.` |
| R6 | schema (§3.5), including the header-string rules | `!!! Load model: <file> has an invalid model description (<json path>: <problem>) — re-export it with tools/segmodel.` |
| R7 | op vocabulary | `!!! Load model: <file> uses op "<op>" (node <id>), which contract 1 does not have — export with conv2d, maxpool2d, upsample2d and concat only.` |
| R8 | op parameters | `!!! Load model: <file> node <id>: <param>=<value> is not supported — <fix>`. For example: `upsample2d with align_corners=true is not supported — export with nn.Upsample(mode='bilinear', align_corners=False)`. |
| R9 | graph rules (§4.1) | `!!! Load model: <file> has an invalid graph (node <id>: <rule>) — re-export it with tools/segmodel.` |
| R10 | post-processing id and params | `!!! Load model: <file> asks for post-processing "<id>", which this build does not have (known: distance-watershed, flow-tracking) — update webSMLM.` For unknown params: `… post-processing parameter "<p>" is not known for <id> — re-export it with tools/segmodel.` For a `flow-tracking` file without an output it reads (R10o): `… has no output named "<name>", which post-processing flow-tracking needs — re-export it with tools/segmodel.` |
| R11 | tensors (names, dtypes, shapes) | `!!! Load model: <file> tensor <name>: <problem>; contract 1 accepts F32, F16, and I8 with <op>.weight_scale — re-export it.` |
| R12 | finite weights | `!!! Load model: <file> contains non-finite values in <tensor> — re-export it.` |
| R13 | size and memory caps | `!!! Load model: <file> has <n> M parameters, over the 33.5 M limit of this runtime — use a smaller model.` / `!!! Load model: <file> needs <size> of working memory for its smallest tile, over the <budget> per segmentation worker — use a smaller model.` / `!!! Load model: <file> needs <size> for its weights (<k> copies), over the memory budget — free memory or raise Total memory budget.` |
| R13c | operations per pixel | `!!! Load model: <file> needs <n> M operations per pixel, over the <cap> M limit of this runtime — use a smaller model.` |
| R14 | CPU self-test | `!!! Load model: <file> failed its self-test on the CPU (max difference <d>, allowed <tol>) — this build computes the model differently; report it with the file.` |

R13c: `SEG_MAX_MAC_PER_PX` = 1,000,000 multiply-accumulates per input pixel, the sum over convs of
cin·cout·k²·4^(−level) (v1 ≈ 0.053 M, about 19× headroom); `<n>` is that sum in millions with two
decimals and `<cap>` is 1. `segCompileGraph` computes it (`macPerPx`) and `parseSegModel` raises R13c
after the graph compile and the finiteness check (R12), before R13's working-memory check (R13m) and weights
check (R13w) and before R14, so no arena is sized and no tile is allocated. The table lists R13c after R13, but R13's
parameter-count message fires before any weights are decoded, and its two memory messages after R13c. It bounds the
self-test at 256² to about 6.6·10¹⁰ MACs.

R13: `SEG_MAX_PARAMS` = 33,554,432 (128 MiB as f32). The working-memory check is arena(2h + 2^D)
on the CPU (§4.5); a hostile header with a huge `cout` at a low parameter count fails here. The
weights check counts the main-thread copy plus one per seg worker (§7.2) against
`effectiveMemBudgetBytes(memBudgetGB)` (`webSMLM.html:9081`) less `stack.residentBytes` and the
models already loaded. R14 runs in a seg worker when the pool exists (it costs 0.44 GFLOP,
0.2–0.8 s), else on the main thread. On success the runtime logs, then runs the GPU self-test
asynchronously (§7.6).

### 3.10 Versioning policy

| Change | Needs |
|---|---|
| New op, new value of an op parameter, a new dtype, new layout semantics, a new required field, or a changed meaning of any field | Contract bump (`"2"`). Contract-1 readers refuse the file (R3). |
| New post-processing algorithm, or changed semantics of an existing one | A new post-processing id, e.g. `distance-watershed-2`. Old readers refuse it (R10). |
| New informational key (outside the refused-unknown sections) | Nothing. Old readers ignore it. |
| Retraining, new weights, new defaults or new metrics | A model `version` bump (semver: major for a changed graph, minor for retraining, patch for header-only changes). No code change. |

The contracts:

| Contract | `schema` | Read by | What it is |
|---|---|---|---|
| `"1"` | `webSMLM-segmodel/1` | every build with learned segmentation | This document, §3–4: `conv2d`, `maxpool2d`, `upsample2d`, `concat`; one frame; the size limits R0, R13, R13c, 256 ops, 4096 channels, level 6; tiled = untiled bit for bit, with a halo the runtime computes and a tile that follows the memory. |
| `"2"` | `webSMLM-segmodel/2` | builds from 2026-12-30a on | Contract 1 plus the ops `instance_norm`, `add`, `mul`, `attn`, `tattn`; the required fields `input.frames` and `tiling` and an op's optional `scope`; no size limits but memory and level 16; a canonical tile and halo from the file, the same on every device. Design: `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §4; the file for users: `docs/DOCUMENTATION.md` §2, "Segmentation model file (contract 2)". |

A build that knows contract 2 loads contract-1 files with contract 1's rules and limits, unchanged. A build that knows only
contract 1 refuses a contract-2 file with R3.

`flow-tracking` (§6.5) is the second post-processing id and uses exactly this rule: the file stays contract 1 (its graph is the same ops,
with two more `none`-activation outputs), a reader that only knows `distance-watershed` refuses it with R10, this build loads it.

---------------------------------------------------------------------------------------------------

## 4. Graph and op semantics

### 4.1 Node list and graph rules

The `ops` array is in topological order: every name in `in` is `"input"` or an id listed earlier.
Allowed keys per op (any other key: R8):

| op | Keys | Semantics |
|---|---|---|
| `conv2d` | `id, op, in[1], cin, cout, k ∈ {1,3}, act ∈ {none, relu, sigmoid}` | Stride 1, dilation 1, groups 1, zero padding (k−1)/2 (PyTorch `Conv2d(padding=(k-1)//2, padding_mode='zeros')`). out[co] = act(bias[co] + Σ_ci Σ_ky Σ_kx w[co][ci][ky][kx]·x[ci][y+ky−r][x+kx−r]), with x = 0 outside the tensor. `cin`/`cout` MUST match the weight and the input's channel count. |
| `maxpool2d` | `id, op, in[1]` | Kernel 2, stride 2, no padding (PyTorch `MaxPool2d(2)`). out[c][y][x] = max of x[c][2y..2y+1][2x..2x+1]. Level + 1. |
| `upsample2d` | `id, op, in[1], mode ∈ {nearest, bilinear}, align_corners: false` (bilinear: required and false; nearest: absent or false) | ×2. nearest: src = dst >> 1. bilinear, per axis: s = max((d+0.5)·0.5−0.5, 0); i0 = min(⌊s⌋, n−1); λ1 = clamp(s−i0, 0, 1); i1 = i0 + (i0 < n−1); out = (1−λ1)·x[i0] + λ1·x[i1]; separable, x first (PyTorch `nn.Upsample(scale_factor=2, mode=…, align_corners=False)`). Level − 1. |
| `concat` | `id, op, in[≥2]` | Channel concatenation in the order of `in` (PyTorch `torch.cat([...], dim=1)`); inputs at the same level. |

Graph rules (R9):
1. Exactly one input named `input`, with `input.channels` channels, at level 0.
2. Every tensor is consumed by at most one concat.
3. Concat inputs are produced by conv2d, maxpool2d or upsample2d (not `input`, not another concat).
4. No op reads from, and writes into, the same concat buffer. That is: an op whose input is a
   member of concat C may not itself be a member of C.
5. Maximum level D ≤ 6, and every op's level lies in [0, D] (an upsample of a level-0 tensor is
   refused). Every output and `ood.feature` op exists; outputs are at level 0.
6. Every op is reachable from `input` and contributes to an output or the OOD feature.
7. `input.pad.multiple == 2^D`.
8. Every `outputs[*].from` is a conv2d that no other op consumes (so it is never a concat member).
9. An output with act `sigmoid` requires its producer's `act` to be `none`.
10. `outputs[*].channel < min(cout, 32)`.
11. The `ood.feature` op has cout ≤ 512.

The activation `sigmoid` on a conv applies to all its output channels. `outputs[*].act` applies
per channel: the CPU in a pass after the graph, the GPU fused into the producing conv through a
32-bit channel mask. Rules 8–10 make the two the same function: no consumer sees the fused value,
no output needs two activations, and no mask shift wraps.

### 4.2 Tensor layout

Tensors are CHW float32 with batch size 1. On the GPU, a concat is zero-copy: each member writes
at its channel offset in one buffer per concat (research-d §2.2, §2.5).

### 4.3 Padding, levels, crop

The normalised (and possibly resampled) image W′×H′ is padded on the right and bottom only, to
Wp = ⌈W′/2^D⌉·2^D and Hp likewise. Padding is mode reflect (numpy `np.pad(..., mode='reflect')`:
no edge repeat, so pixel W′ copies pixel W′−2). It requires W′, H′ ≥ 2^D; smaller images are
refused:

`!!! Segmentation model: the image is <w′>×<h′> px at <p_t> nm/px, smaller than the <2^D>-px minimum — use a larger image.`

The network runs on Wp×Hp, and its outputs are cropped to [0, W′)×[0, H′).

### 4.4 Tiling with an exact halo

1. **Halo.** `segTileHalo(compiled, opIds)` propagates dependency intervals backwards to the
   input (research-d §2.7; `segInputInterval` rules):
   - conv k: ±(k−1)/2;
   - maxpool: [2a, 2b+1];
   - nearest: [⌊a/2⌋, ⌊b/2⌋];
   - bilinear: [⌊(a−1)/2⌋, ⌊(b+1)/2⌋];
   - concat: hull of its inputs.

   It runs over every output op and the OOD feature op, with **level-aware** probes. An op at
   level l is probed at level-l pixels u, each covering input pixels [u·2^l, (u+1)·2^l). For a
   core [x0, x1) with x0 and x1 on the 2^D grid:
   need = max over r ∈ [0, 2^(D−l)) of ( x0 − lo(x0/2^l + r), hi(x1/2^l − 1 − r) − (x1 − 1) ),
   where [lo, hi] is the input interval of that probe pixel. The halo h is the largest need,
   rounded up to a multiple of 2^D. For v1 the outputs give 112 px and the feature op
   (`bott.conv1`, level 4) 64 px after rounding, so h = 112.

   Tests check h two independent ways: against h = (3n + [bilinear])·2^D for D ≥ 3 only (112 px
   for v1, 96 px for nearest, 56/48 px for D = 3; the formula does not hold at D = 2, n = 3,
   bilinear, where the graph gives 36 and the formula 40), and against a forward computation that
   propagates each pixel's [min, max] input dependency through the compiled graph on a 1-D line.
2. **Tile plan per axis.**
   - Cores [b, e) have b and e on the 2^D grid. The extended range is
     [max(0, b−h), min(Np, e+h)).
   - The first core spans E−h, interior cores E−2h, and the last core whatever remains.
   - If Np ≤ E, there is one tile and no halo.
   - Tiles are clipped to the padded image. Every tile edge is therefore either the true image
     edge or a halo edge, and all ops use tile-local coordinates (origins on the 2^D grid keep
     every level's parity). Values that a halo edge corrupts stay inside the halo and are
     discarded.
3. **Tile size E** is the largest multiple of 2^D such that:
   - arena(E) ≤ the arena budget (§4.5);
   - every single buffer ≤ min(`maxStorageBufferBindingSize`, `maxBufferSize`) (GPU only);
   - E ≤ max(Wp, Hp).

   GPU work is ineligible if E < 2h + 2^D (stage reason `limits`). The arena is computed from the
   compiled buffer plan (§7.3), never from a formula.

Tiled output is **bit-identical** to untiled output on the same path (verified on WebGPU,
research-d §2.7), for the output maps and for the feature map at core pixels. Tests assert exact
equality.

### 4.5 Budgets for the arena

| Path | Arena budget | v1 E (D = 4, c0 = 16) |
|---|---|---|
| GPU | `SEG_GPU_ARENA_BYTES` = 256 MiB (128 MiB if `isMemoryConstrainedDevice()`); largest buffer ≤ 128 MiB, as the WebGPU default limits require | 720: arena 249.2 MiB, largest buffer (the level-0 concat) 94.9 MiB |
| CPU, per worker | min(`SEG_CPU_ARENA_BYTES`, (B − R)/workers), with `SEG_CPU_ARENA_BYTES` = 192 MiB (64 MiB constrained), B = `effectiveMemBudgetBytes(memBudgetGB)`, R = `stack.residentBytes` + the loaded models' weights + the live cache's bytes (§8.6) | 608: arena 191.8 MiB including the conv scratch |

The CPU arena includes the conv scratch (§7.4): one f64 buffer of max((E+2)² + 4·E², the largest
conv's need) values (`segConvScratchLen`), where a conv's need is its packed weights
(⌈cout/2⌉·2·cin·k²) plus, for a 3×3 conv, its row band (3·cin·(W+2) at its level). It holds the conv's
packed weights and row band, so the conv allocates nothing outside the arena and the budget below
counts all of it. For T-ref, arena(E) = 504·E² B of buffers plus 32·E² + 8·(E+2)² B of scratch on the
CPU from E = 352 on (so 608 at the cap is unchanged); below 352 the scratch is bott.conv1's need,
8·(589,824 + 768·(E/16 + 2)) B. When the CPU budget is short, the runtime first reduces the number of seg
workers, then E; if one worker cannot hold the smallest tile, 2h + 2^D or the padded image when that is smaller
(`segPickTile`), the run is refused:

`!!! Segmentation model: not enough memory for one tile (<need> needed, <avail> available) — free memory or raise Total memory budget.`

A 244×242 field (256×256 padded) is one tile on both paths.

### 4.6 Numerics and tolerance targets (binding)

| Comparison | Quantity | Target |
|---|---|---|
| CPU naive conv vs CPU register-tiled conv | all values | bit-identical |
| CPU bilinear/nearest upsample vs its per-pixel formula | all values | bit-identical |
| CPU tiled vs untiled; worker vs main thread | maps, feature map at core pixels, window features | bit-identical |
| GPU tiled vs untiled | maps, feature map at core pixels, window features | bit-identical |
| GPU vs CPU (same file) | sigmoid outputs | max \|Δ\| ≤ 1e-4 and p99 ≤ 2e-5 |
| GPU vs CPU | non-sigmoid outputs, window features | \|Δ\| ≤ 1e-4 + 1e-3·\|cpu\| |
| Load-time self-test | `selftest.output` | sigmoid: ≤ `parity.atol`; others ≤ atol + rtol·\|ref\| |
| JS percentile vs `np.percentile(x.astype(np.float64))` | values | identical |
| JS `segResample` vs `torch.nn.functional.interpolate(size=…, mode='bilinear', align_corners=False, antialias=True)` | values | ≤ 1e-6 abs |
| Kit loader mirrors (percentile, normalise) vs the JS via the bridge | values | bit-identical |

**Parity, gate 2.** The browser (CPU or GPU) is compared with the kit reference: the PyTorch CPU
f32 forward of the deployed weights, with webSMLM's own JS pre- and post-processing run through
the bridge.

| Gate | Quantity | Target |
|---|---|---|
| 2a | sigmoid outputs | max \|Δ\| ≤ 1e-4, p99 ≤ 2e-5 |
| 2a | non-sigmoid outputs, window features | \|Δ\| ≤ 1e-4 + 1e-3·\|ref\| |
| 2a | OOD score | relative ≤ 1e-3; the flag may differ only when the score is within 1 % of the threshold |
| 2b | labels from the reference's own float32 maps | identical |
| 2c | labels end to end | \|n_browser − n_ref\| ≤ m, and at least n_ref − m reference cells matched one-to-one at IoU ≥ 0.95, with m = max(1, ⌊0.01·n_ref⌋) |

The map tolerances follow research-d §2.9: the worst sigmoid difference observed was 3.4e-5, and
3.1e-4 absolute at \|d\| ≈ 65 for unbounded outputs. Gate 2b is exact by construction, because
the kit runs the same JS post-processing; it fails only when the browser's build differs from the
one the kit sliced. Gate 2c is statistical because labels flip at ties: the technical review
measured the real watershed failing a per-cell IoU ≥ 0.99 gate in 4 of 10 trials at ±2e-5 map
noise (a ruling taken during the work). m allows one cell for small counts, where 1 % rounds to zero. Quantisation
loss is a model metric (`metrics.quantisation`), not a runtime tolerance.

---------------------------------------------------------------------------------------------------

## 5. Input pipeline (runtime; the kit calls the same JS through the bridge)

Order: source → grayscale f32 → percentile normalisation (native grid) → invert → clip → resample
into the trained pixel-size range if p lies outside it → reflect pad → network → crop → resample
the output maps back (only if resampled) → OOD → post-processing on the native grid.

1. **Source and dtype.** The source is one 2D frame, the same as the watershed uses:
   - `segSourceImage`, else the cached Data projection (`ensureSegSource()`, `webSMLM.html:20908`);
   - headless: `segmentationSource`.

   8-bit, 16-bit, 32-bit integer and float frames from `loadTiffFile()` are converted to
   `Float32Array` once. That is exact for integers below 2^24; wider integers are rounded, and
   the conversion is logged. Infinite pixels are refused. NaN means no data (an outermost camera line that
   does not belong to the image, `segMarkBadEdges()`): it gets the median before step 2, and both output maps are 0 there. Contract 1 takes `channels = 1`; RGB sources arrive as whatever single plane
   `loadTiffFile()` delivers.
2. **Percentiles** (`segPercentile`). Computed over all W×H native pixels. The order statistics
   s[i] and s[i+1] come from quickselect on a `Float32Array` copy (the values a full sort gives);
   then, in f64:
   - pos = (q/100)·(n−1); i = ⌊pos⌋; t = pos − i;
   - v = (t < 0.5) ? a + (b−a)·t : b − (b−a)·(1−t), with a = s[i] and b = s[min(i+1, n−1)].

   This is numpy's `percentile(method='linear')` including its `_lerp` branch, on float64 input.
   The kit's loader mirror `percentile_linear()` works on a float64 copy and is tested equal to
   `np.percentile(x.astype(np.float64))` and to the JS; direct `np.percentile`/`np.quantile` on
   images is forbidden in the kit (numpy computes them in float32 for float32 input; a lint test
   enforces the rule).

   If hi − lo ≤ 1e-6·max(1, |hi|), the image is refused:
   `!!! Segmentation model: the source image is flat (no contrast between the <lo>th and <hi>th percentiles) — choose another image.`
3. **Normalise** (`segNormalise`). x′ = fround((x − lo)/(hi − lo)), computed in f64, then:
   - if `invert`: x′ = fround(1 − x′);
   - if `clip`: x′ = min(max(x′, a), b).
4. **Pixel size.** p = the **Pixel size (nm)** field (`pxnm`; headless `cfg.pxnm`). The network
   sees p_t = min(max(p, `min`), `max`), and the size factor is f = p/p_t.
   - `min` ≤ p ≤ `max`: f = 1. The image is used at native resolution; nothing is logged.
   - Otherwise the image is resampled to the nearer bound: W′ = ⌊W·f + 0.5⌋, H′ = ⌊H·f + 0.5⌋.
     p < `min` gives f < 1 (the image shrinks); p > `max` gives f > 1 (it grows). An info line,
     not a warning (§11.1):
     `Segmentation model: Pixel size <p> nm is outside <name>'s <min>–<max> nm range — resampled ×<f> to <p_t> nm (<W′>×<H′> px).`
   - f outside [1/4, 4] (`SEG_MAX_RESAMPLE` = 4) is refused:
     `!!! Segmentation model: Pixel size <p> nm is more than 4× outside <name>'s <min>–<max> nm range — check Pixel size (nm).`
   - W·H or W′·H′ above `SEG_MAX_PIXELS` = 4096² is refused:
     `!!! Segmentation model: the image is <W>×<H> px (<W′>×<H′> px at <p_t> nm/px), over the 16.8-megapixel limit — crop the source image.`
5. **Resampling** `segResample(src, W, H, W2, H2)`. Separable, x pass then y pass. This is the
   triangle-filter antialiased bilinear of `torch.nn.functional.interpolate(size=…,
   mode='bilinear', align_corners=False, antialias=True)`, with its index and weight arithmetic in
   float32 as torch's float kernel does it (`Math.fround` after every operation). Per axis,
   n_in → n_out:
   - scale = n_in/n_out; support = scale ≥ 1 ? scale : 1; invscale = scale ≥ 1 ? 1/scale : 1;
   - for output i: center = scale·(i + 0.5); xmin = max(trunc(center − support + 0.5), 0);
     xsize = min(trunc(center + support + 0.5), n_in) − xmin;
   - w_j = max(0, 1 − |(j + xmin − center + 0.5)·invscale|) for j ∈ [0, xsize); total = Σ w_j in
     order; w_j = w_j/total;
   - taps are accumulated in f64 in increasing j, and the result is stored f32.

   The same function maps the output planes back to W×H. With f32 weights it matches torch to
   about 1.2e-7 (technical review, I9); with f64 weights the difference was up to 8.2e-5. The kit
   always calls torch with `size=`, never `scale_factor=` (which picks another output grid).
6. **Pad** (§4.3), then run the network. Crop, and resample back when f ≠ 1.

---------------------------------------------------------------------------------------------------

## 6. Outputs and post-processing `distance-watershed`

### 6.1 Heads (what a contract-1 distance-watershed model predicts)

| Output name | Activation | Training target |
|---|---|---|
| `foreground` | sigmoid | 1 inside any cell, 0 elsewhere. A camera pixel belongs to a cell when the cell covers ≥ 50 % of its sub-pixel lattice (§13.9.3). |
| `distance` | sigmoid | t = per-instance max-normalised Euclidean distance to the nearest point not in the instance; other instances count as "not in k". The kit computes it on the generator's sub-pixel lattice from the true cell footprint and block-averages it to camera pixels (SyMBac's ground truth, research-f1 §4). Contact pixels between touching 8–10-px-wide rods have t ≤ 0.2 when the contact lies on a pixel edge; at any sub-pixel alignment the worst case is 0.281 (an 8 px rod, side by side). Background: t = 0. |

The post-processing requires outputs named exactly `foreground` and `distance`; others are
computed and ignored.

### 6.2 Algorithm (exact; `segPostDistanceWatershed(fg, dist, w, h, {fgThreshold, hMin, minAreaPx})`)

Constant S = 1000 (`SEG_DW_SCALE`). `hWatershedLabels()` floods on `trunc(float32(v))`, so the
[0, 1] distance must be scaled.

1. E[i] = fg[i] ≥ fgThreshold ? fround(S·dist[i]) : −1.
2. If no pixel has fg ≥ fgThreshold: return all zeros (0 cells).
3. L = `hWatershedLabels(E, w, h, {hMin: S·hMin, threshold: 0, peakFlooding: 100, invert: false})`.
   - Background (−1) is the global minimum, so it never seeds.
   - threshold 0 keeps exactly the foreground pixels.
   - peakFlooding 100 floods each cell down to the foreground edge.
   - A seed whose height above its saddle is ≤ S·hMin merges into its neighbour.
   - `setSegmentationDefaults()` is never called for model output.
4. Instances with area < minAreaPx = ⌈min_area_um2 / (p/1000)²⌉ (p = native nm/px) are set to 0.
5. Relabel consecutively 1..N in order of each instance's first pixel in raster order. Return an
   `Int32Array`.

The kit has no Python port of this function or of `hWatershedLabels()`: it runs both from
`webSMLM.html` through the bridge (§13.9.1), so identical float32 maps give identical labels
(gate 2b).

### 6.3 Area gates

`min_area_um2` is post-processing: fragments vanish from the preview and the histogram. The
existing `segAreaMin`/`segAreaMax` stay tracking-only gates (inclusive), unchanged.
**Max. cell area** follows the largest cell of every new mask until the user enters a value, which
then stays (`segAreaMaxIsAuto()`), exactly as for watershed.

### 6.4 New PARAMS (after `segOpacity`, `webSMLM.html:3034`)

| id | type | DOM id | PARAMS label | Sidebar label | min | max | step | default |
|---|---|---|---|---|---|---|---|---|
| `segModelFgThreshold` | number | `segModelFgThreshold` | Model foreground threshold | Foreground threshold | 0 | 1 | 0.05 | 0, `blankAtDefault` |
| `segModelHMin` | number | `segModelHMin` | Model seed dynamics (distance) | Seed dynamics (distance) | 0 | 1 | 0.01 | 0, `blankAtDefault` |

- 0 or blank means the selected model's `postprocess.params` value. The placeholder shows it
  (`model: 0.50`), and an hMin of 0.001 means "almost no merging".
- `segMethod` gets `options:['watershed','model']` as documentation; model entries carry the
  value `model:<key>`.
- No other new PARAMS: the model itself is a file, never a PARAMS value. `min_area_um2` stays a
  model-file value: the sidebar already has **Min. cell area**, and a second minimum-area control
  beside it would read as a duplicate.
- `loadSettingsJson()` and `runAutorun()` gain a guard for `segMethod` only: a value that matches
  no enabled `<option>` is not applied. Instead they log
  `!!! Segmentation method: "<value>" is not available here — kept "<current>". For a segmentation model, click Load model first.`

### 6.5 Post-processing `flow-tracking` (the second id)

A contract-1 file whose `postprocess.id` is `flow-tracking` has the outputs `foreground` and `distance` (sigmoid) and `flow_y`,
`flow_x` (activation `none`: Cellpose's flows, 5× the unit vector pointing at the cell centre, y down), and the parameters
`fg_threshold`, `h_min`, `min_area_um2`, `iters` (1–2000), `min_sink_count` (1–10000), `sink_dist_min` (0–1). The sidebar keeps its two
rows (Foreground threshold = `fg_threshold`, Seed dynamics = `h_min`). `segPostFlowTracking(fg, dist, flowY, flowX, w, h, {fgThreshold,
hMin, minAreaPx, iters, minSinkCount, sinkDistMin})` is pure, doubles in a fixed order, sliced into the kit by name like
`segPostDistanceWatershed()`: foreground pixels follow the interpolated flow for `iters` steps, the histogram of their end points gives
the sinks (Cellpose 4.2.1.1's rules), the distance map drops weak sinks and merges sinks whose seed dynamics are at most `h_min`, edge
pixels take a neighbour's label, small labels go. The algorithm in steps is in `docs/SEGMENTATION_DEV.md`; the design and gates
(G1a–G1d) of the kit side (the flow targets of `train/flows.py`, the `fg-dist-flow` heads) are in
`docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §5.

---------------------------------------------------------------------------------------------------

## 7. Runtime architecture in `webSMLM.html`

### 7.1 Placement

| Piece | Where |
|---|---|
| `stSniff`, `parseSafetensors`, `decodeF16`, `f16ToF32`, `_f16Table`, `isSegModelFile` | MODULE: in/out, after `isBigTiffFile()` (`webSMLM.html:6706`) |
| New banner **`MODULE: segmodel`** — contract constants, `parseSegModel`, `segValidateModel`, `segCompileGraph`, `segTileHalo`, `segTilePlan`, CPU ops (`segConv2dCHW`, `segConv2dCHWNaive`, `segMaxPool2`, `segUpsample2`), `segForwardTile`, `segRunSync`, `segForwardCpu`, `segNormalise`, `segPercentile`, `segResample`, `segOodWindows`, `segOodScore`, `segPostDistanceWatershed`, `segmentWithModelCore`, the `segModels` registry | Directly above the `MODULE: spt` banner (`webSMLM.html:19977`); a new MODULE INDEX row |
| `SEG_WORKER_PRELUDE`, `segWorkerSource()`, `getSegWorkerPool()`, `wireSegWorker()`, `dispatchSegWorker()` | MODULE: workers, after `fftWorkerSource()` (`webSMLM.html:11415`) |
| `WGSL_SEG_POOL`, `WGSL_SEG_UP`, `wgslSegConv(K,COB,CIB,TX,TY)`, `segForwardGpu`, `segGpuEligibility`, `_segGpuCache`, `destroySegGpuCache()`, `STAGE_META.segModel` | MODULE: gpu, at its end (before `MODULE: export`, `webSMLM.html:14033`); `STAGE_META` at `webSMLM.html:11714` |
| UI glue: `loadSegModel`, `segmentWithModel`, `changeSegMethod`, `syncSegMethodOptions`, `syncSegRows`, `selectSegMethod` | MODULE: spt, beside `runAutoSegmentation()` (`webSMLM.html:21003`) |
| Load data routing | MODULE: pipeline, `loadFiles()` (`webSMLM.html:24781`) |
| Headless keys | MODULE: headless API, `analyze()` segmentation block (`webSMLM.html:26764`) |
| `liveStreamPushSourceImage` | MODULE: liveStreaming; exported at `webSMLM.html:26919` |

All of these are plain top-level functions, and the cores are DOM-free (they take `onLog`).
`segPercentile`, `segNormalise`, `segResample`, `segOodWindows`, `segOodScore` and
`segPostDistanceWatershed` are also pure (no module state, no DOM), because the bridge slices
them by name (§13.9.1).

### 7.2 Registry and model object

`segModels` is a `Map` keyed by model key, with insertion order kept for LRU, capped at
`SEG_MAX_MODELS` = 4 on the main thread. Loading a fifth model evicts the least recently selected
one (logged), and its GPU cache with it. The seg workers hold **only the selected model**: a
selection change re-initialises them (§7.5). Models are session-only: they are lost on page
reload (no IndexedDB). A model object holds:

| Field | Content |
|---|---|
| `key`, `fileName` | |
| `desc` | The parsed model JSON. |
| `name`, `version` | |
| `compiled` | ops with resolved cin, cout, level, wOff, bOff and buffer slots; D, halo, outputs, feature op. |
| `wts` | One `Float32Array` with all weights and biases. |
| `ood` | `{mean, std, ref (Float32Array n×C), k, threshold, windowPx}` |
| `selftest` | `{input, output, W, H, maxDiff, feat}`: the file's test input and expected output with their size, R14's largest difference, and R14's feature map (what the GPU self-test compares with, so no second CPU forward is needed). |
| `paramCount`, `bytes` | |
| `gpuOk` | `null` (untested), `true` or `false`. |
| `gpuSelfTest` | The pending GPU self-test promise (§7.6). |
| `lastUsed` | |

Re-loading a file with the same key re-selects the existing entry. The registry survives
`clearSegmentationForNewData()`, data loads, rotation and cropping. The Mem readout adds
`segModelsResidentBytes()`: every loaded model's weights once, plus the selected model's weights
once per seg worker.

### 7.3 Graph compiler and buffer plan (shared by CPU and GPU)

`segCompileGraph(desc, tensors)` validates (§4.1), assigns weight offsets, computes levels and the
halo, and builds the buffer plan:
1. `IN` holds the input tile; `OUT` holds every op referenced by `outputs`, and `FEAT` the
   `ood.feature` op's output. Both are dedicated, never reused.
2. Each concat gets its own buffer K, of size Σ cin_i · P_level. Each member writes at its
   channel prefix offset.
3. Every other op output gets a scratch slot by linear scan in op order:
   - the output is allocated *before* the op's inputs are released, so src ≠ dst always;
   - the lowest free slot is reused;
   - a slot's capacity is the maximum over its tensors (channels × P_level).

   For T-ref this yields two slots of c0·P0 floats (research-d §2.5).
4. `arena(EW, EH, path)` returns the per-buffer sizes in bytes and their sum; on the CPU it adds
   the conv scratch (§4.5).

The CPU and the GPU use the same plan, so memory estimates and tests agree. For v1, FEAT is
256 × (E/16)² floats: 2.0 MB at E = 720.

### 7.4 CPU reference interpreter

`segConv2dCHWNaive` is the oracle: per output pixel, start from the bias, then accumulate
ci → ky → kx in f64 and store `Math.fround`.

`segConv2dCHW` is production, register-tiled: output channels in pairs, each row in runs of 4
pixels, the 2×4 sums held in f64 locals while ci → ky → kx run inside, so no accumulator planes
go through memory. The weights are packed per pair as f64 [pair][ci][tap][channel]; a 3×3 conv
reads its input through a row band (per output row, the three input rows of every channel in f64
with a zero column on each side, 3·cin·(W+2) values), so the inner loop has no edge cases. Both
come from the arena's conv scratch, which §4.5 sizes for every conv of the model; only a direct
call without an arena allocates them. The per-pixel term order is the same as the oracle, so the two are bit-identical
(`tests/cpu/test-segmodel-conv-exact.mjs`: every conv shape of the model at its CPU tile sizes).
On the reference workstation this is 4.8 s per 608×608 tile of the v1 topology in a Chrome worker.

`segMaxPool2`, `segUpsample2` (§4.1 formulas, local coordinates) and the output-activation pass
complete the op set. `segForwardTile(compiled, wts, tile, EW, EH, coreRect)` is a generator
function (`function*`) that runs all ops on one tile, yields after each op, and returns
`{out: Float32Array n_out×EW×EH, feat: Float32Array}`, where `feat` is FEAT's core region at
level D. `segRunSync(gen)` drives it to completion in workers; the main-thread fallback drives
it with `await tick()` (`segRunAsync()`) between ops. It reads no module state; this is the
worker gotcha in CLAUDE.md.

### 7.5 Model worker family (`MODULE: workers`)

- **Own family, not the detect/fit pool.** A worker has one `onmessage`, so it never shares the
  pool used by Localize or live streaming.
- **`SEG_WORKER_PRELUDE`** = `"let _segNet=null;"` (one model per worker).
- **`segWorkerSource()`** joins the `.toString()` of `segAct`, `segConvScratchNeed`,
  `segConvScratchLen`, `segConv2dCHW` with its row helpers `segConvRow3` and `segConvRow1`,
  `segMaxPool2`, `segUpsample2`, `segAllocArena`, `segForwardTile` and `segRunSync` with a
  dispatcher. It ends with the same `_name` guard as `simWorkerSource()` (the `missing` check at
  the end of each function). No backticks in comments inside the template literal.
- **Messages.**
  - `{ping:1}` → `{pong:1}`, after the worker has run a 3×3 delta conv and the two PyTorch
    bilinear docstring examples.
  - `{segInit:1, key, compiled, wts}` replaces the worker's model (weights cloned once).
  - `{segTile:1, seq, key, tile, EW, EH, coreRect}`, with `tile` transferred →
    `{seq, out, feat}`, both transferred, or `{seq, err}`. A key other than the held one returns
    `{seq, err:'model not loaded'}`, and the main thread re-initialises that worker.
  - The load-time self-test (R14) has no message of its own: `segWorkerSelfTest()` sends the model's self-test
    input to worker 0 as one `segTile`, compares the maps with `selftest.output` (keeping the feature map in
    `selftest.feat`), then sends `{segFree:1}`.
  - `{segFree:1}` (no reply): the worker drops its tile arena and keeps its weights. Sent to every
    pool worker after each CPU network run and to the worker that ran the load self-test, so an idle
    worker holds no arena.
  - `{segStat:1, seq}` → `{seq, key, arena: [EW, EH] | null}` (the held model's key and the arena's
    tile size; a test hook).
  - One persistent `onmessage` per worker with a seq-keyed promise map, as `wireRenderWorker()`
    and `dispatchRenderWorker()` do (`webSMLM.html:11366`, `11381`).
- **Pool.** `getSegWorkerPool()` probes like `getSimWorkerPool()` (`webSMLM.html:11623`): ping,
  3 s timeout. It starts max(1, min(4, hardwareConcurrency − 1)) workers, or 1 on
  `isMemoryConstrainedDevice()` (`webSMLM.html:3495`), and fewer when §4.5's budget requires. On
  failure (`null`) it logs
  `(segmentation workers unavailable — <reason>; models will run on the main thread)`.
- **Scheduling.** Tile-parallel round-robin. The main-thread fallback logs
  `!!! Segmentation model: running on the main thread (no workers); the page may pause for a few seconds.`

### 7.6 GPU path (`MODULE: gpu`)

**Engine helpers reused (none duplicated).**

| Helper | Line |
|---|---|
| `getGpuEngine()` | 11699 |
| `engine.limits` | 11930. The device has the WebGPU *default* limits (no `requiredLimits` at 11921): 128 MiB per storage binding, 256 MiB per buffer, 16 KiB workgroup memory, 8 storage buffers per stage. Code reads `engine.limits` and never adapter figures. |
| `engine.wg2D` | 11952 |
| `engine.wg1D` | 11951 |
| `runStage()` | 11758 |
| `runGpuExclusive()` | 12428 |
| `withGpuErrorScopes()` | 12434 |
| `engine.compilePipeline` → `gpuCompilePipeline` | 12069; caches by key, so the key encodes every template parameter |
| `buildGpuPipeline` | 12085 |
| `engine.mkBuf`, `write`, `bindGroup`, `submit`, `passTimestamps` | 11976, 11982, 11986, 11990, 12024 |
| `gpuDispatch2D()` | 13758 |
| `fmtBytes` | 3721 |
| device-loss flag | 12062 |

**Kernels.** These are the tested designs in research-d §2.3–2.4, using tile-local coordinates
(§4.4):

| Kernel | Variant / key | Notes |
|---|---|---|
| `wgslSegConv(K, COB, CIB, TX, TY)` | `seg-conv-k3-co8-ci8-<TX>x<TY>` | General case. |
| | `seg-conv-k3-co8-ci1-…` | cin < 8. |
| | `seg-conv-k1-co8-ci8-…` | 1×1 convs. |
| `WGSL_SEG_POOL` | — | Elementwise. |
| `WGSL_SEG_UP` | — | Nearest and bilinear by uniform. |

- TX×TY = `engine.wg2D` (16×16, or 8×8 in compatibility mode).
- The generator checks workgroup memory, 4·[(TX+2)(TY+2)·CIB + COB·CIB·K²] ≤
  `maxComputeWorkgroupStorageSize`: 12,672 B at 16×16×8×8.
- Explicit layouts:
  - conv: uniform + 2 read-only + 1 storage;
  - elementwise: uniform + 1 read-only + 1 storage.

  That stays within the default 8 storage buffers per stage.
- No `atomicCompareExchangeWeak`; no backticks or `${` in comments in WGSL strings.
- There is no reduction kernel: OOD windows are reduced on the CPU (§11.2.2), so the window
  features are identical for every tiling on both paths.

**Per call** (`segForwardGpu(engine, model, input, Wp, Hp, opts)`, wrapped as
`runGpuExclusive(()=>withGpuErrorScopes(engine.device,'GPU segmentation',…))`):
1. Plan tiles (§4.4) against `min(engine.limits, opts.limitsOverride)`. The override is a
   test-only, lower-only argument.
2. Get or build `_segGpuCache` = `{device, key, EW, EH, weightBuf, arena buffers, bind groups, uniform ring}`.
   - Weights are uploaded once per model.
   - A model whose weights exceed `maxStorageBufferBindingSize` is GPU-ineligible
     (reason `limits`).
   - One 256-B-aligned uniform slot per dispatch.
   - The cache is rebuilt on a key or size change, or when `cache.device !== engine.device`.
3. For each tile:
   - check `engine.available`; on device loss throw
     `Error('GPU device lost during segmentation')`, and `runStage` falls back to the CPU for
     this call;
   - check `shouldStop()`; when it is true, return `{cancelled:true}` (never throw);
   - write IN and the uniforms; one encoder; one compute pass with every dispatch (27 for v1:
     19 convs, 4 pools, 4 upsamples; concats are zero-copy);
   - copy the core regions of OUT and FEAT into staging slot t&1; submit; read back tile t−1
     while t runs (research-d §2.5 overlap).
4. Paste the cores of the output maps and of FEAT into full-size planes, and destroy per-call
   staging in `finally`.

**Warm-up and GPU self-test at load.** When `useGpu` is on and the engine is available, a
non-blocking job (`model.gpuSelfTest`) compiles the five pipelines, uploads the weights and runs
`selftest.input`.
- A mismatch sets `gpuOk=false` (the CPU is used for that model) and logs
  `!!! Segmentation model: the GPU path failed <name>'s self-test (max difference <d>) — using the CPU for this model.`
- The eligibility argument of `runStage` is a closure,
  `async () => segGpuEligibility(model, plan, engine)`, because `runStage` passes only its `ctx`.
  It awaits `model.gpuSelfTest` while `gpuOk` is `null`, then returns
  `{eligible:false, reason:'self-test'|'limits'|'unsupported'}` or true.

**Stage.** `STAGE_META.segModel = {label:'Segmentation model', lane:'worker'}`. Only the network
forward goes through `runStage('segModel', {useGpu, stageTimings, onLog}, cpuFn, gpuFn, eligibility)`;
post-processing is timed separately. A throwing GPU function logs runStage's standard
`!!! GPU Segmentation model failed (…) — falling back to CPU for this stage.`

### 7.7 Core entry point

```js
async function segmentWithModelCore(model, img, w, h, {
  pxnm, useGpu, fgThreshold = 0, hMin = 0,
  shouldStop = () => false, onLog = () => {}, onProgress = () => {}, stageTimings = null,
  maps = null,                                  // cached {fg, dist, ood, info}: skips the network
  limitsOverride, arenaBytes, wg2D, cpuOnly     // tests only
} = {})
// → {cancelled:true}
// | {labels: Int32Array(w*h), nCells, maps:{fg, dist}, ood:{score, threshold, flagged, windows},
//    info:{f, pT, W2, H2, resampled, path:'gpu'|'cpu-workers'|'cpu-main', tiles, msNetwork, msPost}}
// throws Error(<reason>) on a refusal or failure (§4.5, §5, §7.8)
```

A value of 0 for `fgThreshold` or `hMin` means the model default.

### 7.8 Cancellation, guards, failures

- **Guard.** `segJob` (`webSMLM.html:20887`), as every existing segmentation action:
  - `segmentWithModel()` captures `job=++segJob` and `st=stack`;
  - its `shouldStop` is `() => job!==segJob || stack!==st || !$('applySegmentation').checked`;
  - it re-checks after every await and before `acceptSegmentation()`;
  - `clearSegmentationForNewData()` increments `segJob` on every load, rotation, crop and
    simulation, so a stale result is never committed.
- **Cancelled tiles.** Workers finish in-flight tiles; their results are dropped, and no new
  tiles are dispatched.
- **Failure reporting.** Any failure logs `!!! Segmentation model failed: <reason>`, keeps the
  previous mask cleared (as the watershed path does in its `finally`) and leaves the model
  loaded.

---------------------------------------------------------------------------------------------------

## 8. UI

### 8.1 Markup (`details#sptBox`, `webSMLM.html:2558–2584`)

```html
<label class="row" title="Choose how to segment the source image: Watershed, or a learned model added with Load model">Segmentation method
  <select id="segMethod" class="sel"><option value="watershed">Watershed</option><option value="model" disabled title="Load a model file with Load model to add it here">Model — load a file</option></select></label>
<div class="btnrow" style="margin-top:2px">
  <button id="segSourceBtn" disabled title="Load a separate single image to segment; it takes priority over the loaded data">Load source image</button>
  <button id="segModelBtn" disabled title="Load a learned segmentation model (.safetensors from tools/segmodel); it is added to Segmentation method and selected">Load model</button>
  <button id="segLoadBtn" disabled style="grid-column:2" title="(unchanged)">Load segm. image</button>
</div>
<!-- build 2026-12-02a: #segSourceInfo and #segModelInfo are gone from the panel; their lines are logged once per change (§8.4) -->
<!-- after segInvertRow, direct children of details.sim -->
<label class="row" id="segModelFgRow" style="display:none;padding-left:40px" title="Pixels whose foreground probability reaches this value belong to cells (0–1); blank = the model's own value">Foreground threshold <input type="number" id="segModelFgThreshold" min="0" max="1" step="0.05" class="num"></label>
<label class="row" id="segModelHMinRow" style="display:none;padding-left:40px" title="Seed dynamics on the model's distance map (0–1); larger values merge touching cells, smaller values split them; blank = the model's own value">Seed dynamics (distance) <input type="number" id="segModelHMin" min="0" max="1" step="0.01" class="num"></label>
```

Other markup changes:
- Hidden input `<input type="file" id="segModelFile" accept=".safetensors" hidden>` beside
  `#segSourceFile` (`webSMLM.html:1804`).
- `#file` accept (`webSMLM.html:1802`) gains `.safetensors`.
- The Apply segmentation title becomes "Generate a cell mask from the loaded image or movie
  projection (watershed or a learned model), then track each cell separately".

### 8.2 Behaviour

- **segMethod options.** `syncSegMethodOptions()` rebuilds the list from `segModels`:
  - "Watershed" first.
  - While no model is loaded, the disabled placeholder "Model — load a file".
  - Once a model is loaded, the placeholder is removed and there is one option per model:
    value `model:<key>`, text `<name> <version>` truncated to 28 characters with "…", and title
    `<name> <version> — <modality list>, <min>–<max> nm/px (<key>)`.
  - Loading a model selects it. When an evicted model was selected, the selection returns to
    Watershed.
- **Load model** (`segModelBtn`) is enabled with Apply segmentation, like the other two buttons,
  and opens `#segModelFile`. Its change handler calls `registerTerminalFile(f, {asDefault:false})`
  and then `loadSegModel(f)`.
- **Terminal files.** `registerTerminalFile(f, {asDefault=true}={})` (`webSMLM.html:3576`) sets
  `_lastTerminalFile` only when `asDefault` is true, because `resolveTerminalConfig()` uses that
  file as `config.file` whenever a statement omits `file` (`webSMLM.html:24735–24737`). Model,
  segmentation-source and mask files (the Load segm. image handler, `webSMLM.html:21451`)
  register with `asDefault:false`, so a recalled `analyze({...})` still loads the movie.
- **Load data.** `loadFiles()` runs `isSegModelFile()` on every file that is not CSV, JSON or
  YAML, *before* `loadMovieFiles()`. That function clears outputs first
  (`webSMLM.html:23595`), so the check must come before it.
  - Any `'segmodel'` or `'safetensors'` file mixed with others is refused:
    `!!! Load data: the selection mixes a segmentation model (<name>) with other files — pick one type at a time.`
  - `'safetensors'` alone gives R2.
  - Several models: load the first and log `!!! Multiple model files selected — loading only <name>.`
  - A name ending in `.safetensors` that fails the sniff gives R1; it is never passed to
    `loadMovieFiles()`.
  - Loading a model never clears the movie, localizations or outputs, and never ticks Apply
    segmentation.
- **Running.** `runAutoSegmentation()` branches at its top:
  `if (paramValue('segMethod') !== 'watershed') return segmentWithModel(resetAreaMax);`. The
  watershed body is unchanged. Dispatching on "not watershed" sends `''` (what a select returns
  for a value it does not have, e.g. a recalled command on a page without that model) and
  unknown keys to the refusal instead of a silent watershed run. `segmentWithModel()`:
  - resolves the model from `model:<key>`. The placeholder, `''` or an unknown key is refused:
    `!!! Segmentation model: no model selected — click Load model and choose a .safetensors file.`
  - resolves the source exactly as the watershed does. With no source:
    `!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.`
  - reuses `segModelMapCache` (`{key, sourceRef, f, w, h, fg, dist, ood, info}`) when the
    model, the source identity and the size factor f (§5.4) are unchanged, so threshold,
    seed-dynamics and in-range Pixel size edits re-run only post-processing;
  - commits with `acceptSegmentation(labels, w, h, 'model')`;
  - logs §8.4 and the commands of §8.5.
- **Re-run triggers.**
  - `segMethod` change → `changeSegMethod()`, which calls `syncSegRows()` and then
    `runAutoSegmentation()` if Apply is ticked. `segMethod` is removed from the existing
    re-run loop (`webSMLM.html:21436–21437`), which would otherwise run it twice.
  - `segModelFgThreshold`/`segModelHMin` change → `runAutoSegmentation()`.
  - The ALEX listeners (`webSMLM.html:21438–21441`) re-run when the mask is null or its source is
    `'watershed'` or `'model'`.
  - `pxnm` change re-runs if Apply is ticked and a model is selected and the mask is not an
    imported one (post-processing only, unless f changes).
- **Caches.** `segModelMapCache` is dropped by `clearSegmentationForNewData()`,
  `loadSegmentationSource()` and model eviction.
- **Imported masks.** Load segm. image overrides any method (source `'imported'`). Changing the
  method or any active method's control regenerates, exactly as for watershed today.
- **Show image, opacity, area histogram, SR overlay.** Unchanged: they read
  `segmentedImageLabels`, whatever made it.

### 8.3 Row visibility (`syncSegRows()`, replacing the two inline loops at `webSMLM.html:20948` and `21430`)

| Rows | Shown when |
|---|---|
| `segLoadRow`, `segAreaMinRow`, `segAreaMaxRow` | Apply ticked |
| `segHMinRow`, `segThresholdRow`, `segPeakFloodingRow`, `segInvertRow` | Apply ticked and method = watershed |
| `segModelFgRow`, `segModelHMinRow` | Apply ticked, method is a model and a model is loaded |

The lists live in three constants: `SEG_ROWS_COMMON`, `SEG_ROWS_WATERSHED` and `SEG_ROWS_MODEL`.
`syncSegRows()` also writes the placeholders `model: <fg_threshold>` and `model: <h_min>`.

### 8.4 Status lines and log

- **Status lines (log lines since build 2026-12-02a).** The two panel elements are gone; `syncSegSourceInfo()`/`syncSegModelInfo()` log the same texts once per change (CLAUDE.md, spt **Texts**), the live frame line at most once per 10 s, and `segModelInfoText()`/`segSourceText()` return them. Their content: line 1: `Model: <name> <version> · <min>–<max> nm/px · <params> M parameters · <key>`.
  After a run, line 2: `Last run: <n> cells · <GPU|CPU workers|main thread> <ms> ms · watershed <ms> ms`,
  with `· resampled ×<f>` appended when §5.4 resampled, and `· out of range — see log` when §11.2
  fired.
- **Log on load.** `Segmentation model loaded: <name> <version> (<key>), <params> M parameters, <dtype>, trained at <min>–<max> nm/px for <modalities>; self-test passed on CPU (max difference <d>).`
  The GPU self-test result follows as its own line when done.
- **Log per network run.** `Segmentation model <name> <version>: <n> cell(s) in <w>×<h> px; pixel size <p> nm<, resampled ×<f> to <p_t> nm (<W′>×<H′> px)>; network on <path> in <tiles> tile(s), <ms> ms; distance-watershed (foreground ≥ <τ>, seed dynamics <h>) <ms> ms.`
  The existing `Segmented image: …` line follows from `acceptSegmentation()`.

### 8.5 Top-level functions (standing rule: one per action)

| Function | Signature | Called by |
|---|---|---|
| `loadSegModel(file)` | async (File) → model or null | Load model, Load data, terminal (a shadow is added to `runTerminalStatement()`, `webSMLM.html:24765–24770`). Logs `loadSegModel("<name>")`. |
| `selectSegMethod(value)` | (`'watershed'` or `'model:<key>'`) | Terminal and logged commands. Sets the select and calls `changeSegMethod()`; an unknown key gives the "no model selected" refusal. |
| `changeSegMethod()` | () | `segMethod` change |
| `runAutoSegmentation(resetAreaMax=false)` | existing | Apply, controls, source load, ALEX, pxnm |
| `segmentWithModel(resetAreaMax=false)` | async | `runAutoSegmentation()`, terminal |
| `segmentWithModelCore(...)` | §7.7 | `segmentWithModel()`, `analyze()` |
| `parseSegModel(buf, name)` | async → model; throws | `loadSegModel()`, `analyze()` |
| `syncSegMethodOptions()`, `syncSegRows()` | () | load, eviction, Apply, method change, `clearSegmentationForNewData()` |
| `liveStreamPushSourceImage(file?)` | async | Live bridge (§10) |

The functions of the live source (`selectSegSource()`, `changeSegSource()`, `segLiveStart()` and the
rest) are in §8.6.

Logged commands:
- Loading a model logs `loadSegModel("<name>")`.
- A network run logs
  `logCmd({file:<movie>, segmentationModel:<model file>, segmentationSource:<file>, segModelFgThreshold, segModelHMin, pxnm}, overrideWithFields({segModelFgThreshold, segModelHMin}, "selectSegMethod('model:<key>')"))`.
  The JS style prints the `$('id').value=…` assignments on one line and the call on the next; the
  CLI style renders the `--segmentationModel …` form (§9). `file` is the loaded movie, because
  `analyze()` and the CLI require it (`webSMLM.html:26581`, `tools/webSMLM-cli.mjs:199–202`).
  When the source is the Data projection (no file), the command omits `segmentationSource` and
  the log adds
  `(segmentation source: the movie's Data projection — headless runs need segmentationSource, an image file)`.
- `loadSegmentationSource()` gains `registerTerminalFile(file, {asDefault:false})` and a terminal
  shadow, so a recalled source load resolves.

### 8.6 Live per-frame segmentation (Segmentation source: Current frame (live))

While the **Frame** slider moves over a loaded brightfield movie, the selected model segments the
frame shown and the mask is drawn over it in the raw panel; no source image is needed. Each frame
runs the network once through `segmentWithModelCore()` (§7.7) and its maps are cached. The
network, its numerics and the OOD test are unchanged; §4.5's R and §12's memory table gain the
live cache's bytes. A frame's labels are bit-identical to those of the one-shot path (§8.2) for the
same frame loaded as a source image, on the same engine (CPU labels equal CPU labels, GPU labels
equal GPU labels). The live mask is a display layer and never becomes the committed mask. Not part
of it: a mask per frame that feeds per-cell assignment and tracking, and segmenting every frame in
the background (§1.2).

**Control.**
- `segSourceMode` (PARAMS, `id: 'segSource'`, label "Segmentation source") is an enum declared and
  wired as `segMethod` is, default `'projection'`. `'projection'` ("Data projection / image") is
  §8.2 as before; `'frame'` ("Current frame (live)") is this section. A settings file without the
  key behaves as before.
- Markup: a `label.row` with `<select id="segSource" class="sel">` and a `title`, directly under
  Segmentation method, a direct child of `details#sptBox`, listed in `SEG_ROWS_COMMON` (§8.3), so
  it shows with Apply segmentation. The select takes the width of its widest option
  (`#segSource{flex:0 1 auto;min-width:127px}`); from 861 px the label stays on one line
  (`#segSourceRow{white-space:nowrap}`), below it the row may wrap, as the other rows do.
- Live mode is on iff Apply segmentation is ticked, `segSourceMode` is `'frame'`, a model is the
  selected method, a movie is loaded and no live-streaming session is active (§10).
- The frame is the one shown: `+$('scrub').value` (0 for a one-frame movie).

| Function | Signature | Called by |
|---|---|---|
| `selectSegSource(value)` | (`'projection'` or `'frame'`) | Terminal and logged commands. Sets the select and calls `changeSegSource()`; an unknown value is refused with a `!!!` line and the selection stays. |
| `changeSegSource()` | () | `segSource` change: `syncSegRows()`, ends live mode when the source is not `'frame'`, then `runAutoSegmentation()` when Apply is ticked (else the status). |
| `changeApplySegmentation()` | () | Apply segmentation change: the buttons, `syncSegRows()`, then a run when ticked; unticked, `segLiveStop()` and the end of any run in flight. |
| `runAutoSegmentation(resetAreaMax=false)` | existing | Gains a first line, `if (paramValue('segSourceMode') === 'frame') return segLiveStart();`, before the method branch of §8.2. |
| `segLiveStart()` | () | `runAutoSegmentation()`: validates, logs, requests the current frame. |
| `segLiveRequest(frame, retry=false)` | (index) | The end of `showFrame()` for every frame it drew; `segLiveStart()`; the retry of `segLiveResume()`. Returns at once when live mode is off. |
| `segLivePrefetch(frame, seq, retry=false)` | (index) | The idle callback `segLiveSchedulePrefetch()` sets up, after `segLiveRequest()` or a finished run. |
| `segLiveStop()` | () | Apply unticked, the source changed or set back, a refusal, a live-streaming session arming, `segLiveReset()`; the terminal. |
| `segLiveReset()` | () | `clearSegmentationForNewData()`. |
| `segLiveInfo()` | () → read-only state | The terminal and the tests: `{live, frame, cachedFrames, bytes, budget, seq, rev, pending, busy, shown:{frame, cells, stale, srcFrame}}`. |
| `segSourceBackToProjection(reason)` | (text) | `loadSegmentationSource()`, `loadSegmentedImage()` and a live-streaming session arming while live mode is on; see below. |
| `segLiveKey(model, frame, pxnm, rev)` and the cache functions | pure, DOM-free (MODULE: segmodel) | the functions above; a test can drive them with `page.evaluate`. |
| `segLiveCacheBudgetBytes(memBudgetGB, residentBytes)` | takes its inputs as arguments, but reads the viewport size (`isMemoryConstrainedDevice()`) and, through `effectiveMemBudgetBytes()`, the browser's heap limit (MODULE: segmodel) | `segLiveBudget()`. |

**Refusals.** `segLiveStart()` logs one `!!!` line, ends live mode when it was on, starts no live
run and leaves the rest of the state unchanged:

| Case | Text |
|---|---|
| Watershed is selected | `!!! Segmentation source: Current frame (live) needs a segmentation model — choose one in Segmentation method, or set Segmentation source to Data projection.` |
| No model is selected | `!!! Segmentation model: no model selected — click Load model and choose a .safetensors file.` (the text of §8.2) |
| No movie is loaded | `!!! Segmentation source: Current frame (live) needs a loaded movie — load one, or set Segmentation source to Data projection.` |
| A live-streaming session is active | `!!! Segmentation source: Current frame (live) is not available while live streaming is running — stop the stream first.` |

**Source and mask loads.** `loadSegmentationSource()` and Load segm. image, once the file has
passed their checks and while the source is `'frame'`, call `segSourceBackToProjection()`: the
select is set to `projection` without a change event and without a one-shot run (the load
segments what it loaded, so a run on the Data projection would be thrown away), live mode ends,
`#segSourceInfo` returns to its source text, and one info line is logged:
`Segmentation source: set to Data projection (a source image or mask was loaded).`
A refused file leaves the source as it was. The newest source wins, as in §10. A live-streaming
session arming while live mode is on does the same with another reason, logging
`Segmentation source: set to Data projection (live segmentation is not available while live streaming is running).`
Live mode stays off after the session. When live mode is off at arming, only `segLiveStop()` runs:
the select is left as it is (it can still read Current frame (live)) and nothing is logged; starting
live mode while the session runs gives the refusal above. Frame mode ignores `segSourceImage` and
the Data projection and drops neither. `#segSourceInfo` reads
`Source: current frame (live) — each frame is segmented as you move the Frame slider` while live
mode is on.

**Display layer, not the committed mask.**
- State `segLive` (MODULE: spt): `on` and the model's key, the sequence number `seq`, the revision
  `rev`, the cache, `pendingKey` (the frame whose network run is pending), the slider frame and its
  last direction, the chain of runs in flight and the shown mask `{frame, srcFrame, labels, w, h,
  nCells, canvas, stale, ood, …}`.
- The mask is drawn only on the raw panel, from `drawRawOverlays()`, with alpha `segOpacity`/100,
  a transparent background and the colour recipe of `buildSegOverlayCanvas()`
  (`shuffledLabelColors()`, shared through `labelOverlayCanvas()`). Zoom, pan and the PNG export
  keep it aligned. The opacity slider repaints it.
- **Display-marker rule.** The mask is drawn only over the frame `showFrame()` drew:
  `drawRaw(…, frameIdx)` records that frame in `rawShownFrame`, and `drawSegLiveOverlay()` paints
  only when it equals the shown mask's frame. Every other draw leaves the marker null (the Run's
  and the calibration's preview frames, streamed frames), and a plot, the committed Segmented
  image, the source hold and the PSF preview clear it, so none of them shows a live mask; a
  Contrast redraw keeps it, and `showFrame()` brings the mask back.
- It never goes through `acceptSegmentation()`, which clears tracks and cell ids and redraws the SR
  overlay. It does not set `segmentedImageLabels`, `rawSegView`, the "Segmented image" title, the
  SR overlay or the per-cell tracking state. A committed mask made while Segmentation source was
  Data projection / image stays and keeps feeding the SR overlay and tracking.
- `segLiveStart()` never takes the raw panel from a plot, the committed Segmented image, a PSF
  preview or a frame drawn by the Run's or the calibration's preview. It redraws the slider frame
  through `showFrame()` only when the panel already shows a frame `showFrame()` drew; otherwise it
  requests the frame and the mask appears when `showFrame()` next draws one (the slider moves).
- Cells are numbered per frame by the watershed, so colours differ between frames.

**Cache.**
- Key: a string of `model.key`, the frame index, `pxnm` (the value the network sees),
  `JSON.stringify(model.desc.input.normalisation)` and `segLive.rev`. Thresholds are not in it,
  because they act only in post-processing; a Use GPU change keeps the cache, because the GPU and
  CPU maps agree within §4.6 and the path is not keyed.
- Entry: `{frame, modelKey, w, h, fg, dist, ood:{score, threshold, flagged, windows}, info, bytes}`.
  `fg` and `dist` are the core's native-grid Float32 maps, lossless: a lossy store would change
  which pixels pass the threshold, and the labels must equal the one-shot path's. The OOD features
  and the labels are not stored. Labels are recomputed from the maps through the core's `maps` path
  at the current thresholds, the only place `segPostDistanceWatershed()` runs for a live frame, so
  a threshold or seed-dynamics edit never runs the network. An entry costs 8·w·h bytes plus 1 KiB
  (`SEG_LIVE_ENTRY_OVERHEAD`, an estimate for the OOD result, `info` and the key): about 473 kB at
  244×242 (472,384 B of maps plus 1 KiB).
- LRU by bytes: `get()` refreshes recency; `put()` evicts the least recently used entries until the
  sum fits the budget; an entry larger than the budget is not stored (the frame is still shown). A
  prefetch never evicts: it stores only while it fits.
- Budget, `segLiveCacheBudgetBytes(memBudgetGB, residentBytes)` (its inputs arrive as arguments;
  it reads the viewport size and the browser's heap limit through `isMemoryConstrainedDevice()` and
  `effectiveMemBudgetBytes()`):
  `min(SEG_LIVE_CACHE_MAX_BYTES, 0.25 · max(0, effectiveMemBudgetBytes(memBudgetGB).bytes − residentBytes))`, with
  `segLiveBudget()` passing `paramValue('memBudgetGB')` and the stack's resident bytes plus
  `segModelsResidentBytes()`. `SEG_LIVE_CACHE_MAX_BYTES` is 512 MiB, 64 MiB when
  `isMemoryConstrainedDevice()`. The cache's bytes are added to the `residentBytes` handed to
  `segmentWithModelCore()` (live and one-shot) and to the Mem readout (title line "live
  segmentation cache"), so the arena budget (§4.5) and the readout see them. A test hook
  (`_segLiveBudgetOverride`) may override the budget (§16.1).
- Dropped: `clearSegmentationForNewData()` (every load, rotation, crop and simulation) increments
  `rev` together with `segJob`, ends live mode and clears the cache and the shown mask;
  `segEvictModels()` drops the entries of the evicted model. Frames appended by live streaming
  never alter earlier ones, and live mode is refused while streaming.
- After new data Apply segmentation is unticked, as for every segmentation mode, and
  `#segSourceInfo` returns to its source text. The Segmentation source choice and the loaded
  models stay (the row is hidden while Apply is unticked), and ticking Apply segmentation again
  starts live mode on the new movie.

**Scheduling.** Constants, each on its own line: `SEG_LIVE_DEBOUNCE_MS` = 80, `SEG_LIVE_PREFETCH`
= 4 (frames on each side), `SEG_LIVE_STALE_MAX_FRAMES` = 10. One network run at a time.
- Hit: the mask is shown at once (post-processing through the `maps` path at the current
  thresholds), then prefetch is scheduled.
- Miss: the nearest cached entry of the same key family (same model, `pxnm`, normalisation and
  `rev`) within `SEG_LIVE_STALE_MAX_FRAMES` frames is shown as a stale mask and marked as such in
  the status line; any job in flight is cancelled; after `SEG_LIVE_DEBOUNCE_MS` without a further
  request the frame is computed by the core (`maps: null`), stored and shown, and prefetch is
  scheduled. The engine is the core's own: the GPU when Use GPU is on and eligible, else the
  segmentation workers (the main thread without any), never the detect/fit pool.
- Prefetch: the nearest uncached frames inside the movie, preferring the direction of the last
  slider movement (offsets ±1 … ±`SEG_LIVE_PREFETCH`), each started from `requestIdleCallback`
  (timeout 500 ms; `setTimeout` of 50 ms where it does not exist) with its own `shouldStop`. It
  stops when the next entry would evict, when live mode ends and at once when any new request
  arrives. It computes the maps only: `segmentWithModelCore(…, {postProcess:false})` returns
  `{maps, ood, info}` right after the OOD score, with no watershed, no labels and no run line
  (the default, which every other caller takes, is unchanged), so post-processing runs only for
  the frame shown.
- Guards: every request takes `seq = ++segLive.seq` once, and its computes (the demand run and the
  prefetch chain) carry that value, so a newer request cancels them; each compute also captures
  `job = segJob`, `st = stack` and `myEpoch = _sessionEpoch` (§7.8) when it starts. `shouldStop` is
  true when `seq` has moved on, any of the others has changed or live mode is off; results are
  re-checked after every await before they touch the cache or the display, and a
  `{cancelled:true}` result is dropped. `segLiveStop()` increments `segLive.seq`, clears the
  overlay and the shown mask and redraws the raw panel; the cache stays.
- Retry after an interrupted computation: a run that ends without a result while its request is
  still current and live mode is on was stopped by another action (a new `segJob` or session epoch:
  a Localize, a drift run, a source load). A demand run is requested again after
  `SEG_LIVE_DEBOUNCE_MS`; a prefetch run goes on with the chain. Once only: a second stop in a row,
  with no request in between, ends it (the status line loses `· computing…`; the next request tries
  again).
- Re-entry: a threshold change goes through `runAutoSegmentation()` and hits the cache; a `pxnm` or
  model change makes new keys (the old entries age out of the LRU), and the Pixel size handler
  re-runs live mode also over an imported mask, because `pxnm` is in the key; an opacity change
  repaints the overlay. Starting live mode clears the progress bar of a pending one-shot run and
  bumps `segJob`, so that run never commits; live mode shows no bar of its own.
- The UI is never blocked by waits (all are awaits); the synchronous work for a displayed frame is
  the post-processing of its maps and painting the overlay (see the ceiling below).

**Status line and log.**
- Line 2 of `segModelInfo` (§8.4), written by `syncSegModelInfo()`:
  `Live: frame <i+1>/<n> · <k> cells · <GPU|CPU workers|main thread> <ms> ms · watershed <ms> ms · cached <c> frames (<MB> MB)`,
  with `· computing…` while a miss is pending, `· showing frame <j+1>'s mask` for a stale mask and
  `· out of range — see log` when the shown frame's `ood.flagged`. `<i+1>` is the slider's frame
  and `<c>` counts every cached frame, of all models and keys.
- Once per start the log gets the runnable commands `selectSegMethod('model:<key>')` and
  `selectSegSource('frame')` (`logCmd` with `jsOverride`) and
  `Segmentation: live — the current frame is segmented with <name> <version> as you move the Frame slider (cache up to <n> MB; prefetching neighbouring frames).`
- There is no per-frame info line (the core's `onLog` is wrapped by `segLiveLog()` to pass only
  `!!!` lines) and no progress bar. Every distinct `!!!` line is logged once per live key, so a
  warning such as the core's "running on the main thread (no workers)" does not repeat per frame.
- Out of range (anti-goal 1 stands): the status line flags every flagged frame; the log gets the
  core's `!!!` line of §11.2 once per live key (model key, `pxnm`, normalisation, `rev`; again when
  the key changes), followed once by
  `(later frames out of range are flagged in the status line only)`.
- A failure logs `!!! Segmentation model failed: <reason>` (the core's own refusal text when it is
  one) once per distinct message per live key; live mode stays on and the next frame tries again.

**Headless.** `analyze()` never reads `segSourceMode` (its segmentation block is explicit, §9). The
key is interactive only, and there is no refusal for it.

**Known ceiling.** Post-processing runs on the main thread for every displayed frame (a demand
run's own and each cache hit's; prefetch skips it). It was measured through the core's `maps` path,
as the live path runs it: the median of 3 runs on one thread, on the maps of a real network run on
the GPU, repeated periodically to the larger sizes. With R_v1 it takes 1.6 ms on a 39×337
mother-machine frame and 7.7 ms at 244×242, 173 ms at 1024×1024 and 903 ms at 2048×2048; with
fixture A, 21 ms at 244×242, 334 ms at 1024×1024 and 2.6 s at 2048×2048 (above the ≤ 2 s that §12
states for 4 MP). So at typical frame sizes it does not block the page, and from about 1 MP
each displayed frame blocks it for 0.2 to 2.6 s. A segmentation worker for it is the upgrade path
(§16.1); it is not built.

---------------------------------------------------------------------------------------------------

## 9. Headless and CLI

**`analyze(config)`.** New keys sit beside `segmentationFile` (`webSMLM.html:26764`) and are
resolved by `resolveTerminalConfig()` (file keys at `webSMLM.html:24739`; the two new keys
register with `asDefault:false`).

| Key | Type | Meaning |
|---|---|---|
| `segmentationModel` | File, Blob, or a registered filename in the terminal | The model file. |
| `segmentationSource` | File or Blob | The 2D image to segment (frame 0 of TIFF/ND2/FITS; more than one frame throws). **Required** with `segmentationModel`, because headless never computes a Data projection. |
| `segModelFgThreshold`, `segModelHMin`, `pxnm`, `useGpu` | PARAMS | As in §5–6. |

Rules:
- `analyze()` still requires `file`.
- `analyze()` throws in these cases:
  - `segmentationFile` and `segmentationModel` together:
    `analyze(): give segmentationFile or segmentationModel, not both`;
  - a model without a source:
    `analyze(): segmentationModel needs segmentationSource (the 2D brightfield image to segment)`;
  - a model refusal: `analyze(): segmentationModel <name>: <reason>`.
- Segmentation runs whenever `segmentationModel` is given, even without `sptTrack`. A source
  whose size differs from the analysed movie gives the existing `!!!` size warning.
- `result.segmentation` =
  `{method:'model', model:{name, version, key, file}, w, h, nCells, labels:Int32Array, ood:{score, threshold, flagged}, resample: null | {fromNm, toNm, f}, path, msNetwork, msPost}`.
  `labels` feeds `segCtx` for `sptCore()` exactly as `segmentationFile` does.
- OOD warnings and the resampling line go to `onLog` with the §5.4 and §11 texts. `analyze()`
  stays DOM-free: it never touches `segmentedImageLabels`.

**CLI (`tools/webSMLM-cli.mjs`).**
- New flags `--segmentationModel <file.safetensors>` and `--segmentationSource <image.tif>`, added
  to `SPECIAL` (line 182) and uploaded via new hidden inputs `#segmentationModelInput` and
  `#segmentationSourceInput` beside `#segmentationFileInput` (`webSMLM.html:1816`).
- `--segmentation` together with `--segmentationModel` exits with an error before launching.
- With `--out <dir>`, the CLI writes `segmentation.tif`: `analyze()` encodes uint16 labels with
  `encodeTiff16()` (`webSMLM.html:14201`; refused above 65,535 cells) and streams the bytes through
  `onRecord` as a new binary record kind `segtif` (added to `BINARY_KINDS` and
  `RECORD_FILENAMES`, cli:249–259). The summary (without `labels`) goes into the result JSON.
- `--segModelFgThreshold` and `--segModelHMin` pass through generically.

---------------------------------------------------------------------------------------------------

## 10. Live streaming

- Segmentation runs once per source image, never per chunk: `liveStreamPushChunkFile()`
  (`webSMLM.html:22663`) never calls `runAutoSegmentation()`.
- New API: `window.webSMLM.liveStream.pushSourceImage(file?)` → `liveStreamPushSourceImage(file?)`.
  - It takes a File/Blob argument, or else reads `#liveStreamSourceInput.files[0]`; that is a new
    hidden input beside `#liveStreamChunkInput` (`webSMLM.html:1819`), following the
    chunk-bridge pattern. A Blob without a `name` is named `live-source.tif`.
  - It calls `loadSegmentationSource(file)`. The newest source wins: a push replaces a Load source
    image and vice versa.
- **Size check.** While a session is armed, `loadSegmentationSource()` checks the source against
  the streamed frame size `liveStreamState.w/h`, not against `stack`. Those are 0 until the first
  chunk has been localized (`webSMLM.html:22725`), so a source pushed before the stream starts is
  checked when the first chunk arrives; on a mismatch the source and its mask are dropped. Both
  cases log:
  `!!! Load source image failed: image is <w>×<h>, but the live stream is <W>×<H>. Use an image of the same pixel dimensions.`
- If Apply segmentation is ticked, the new source segments once.
- `segJob` supersedes an older, slower run: only the newest source's mask commits.
- A mask that changes mid-session invalidates `cell_id` as `acceptSegmentation()` already does.
  Per-cell tracking uses it at the next **Track**.
- The bridge (`tools/webSMLM-livestream-bridge.mjs`) gains a way to push a source image; its CLI
  surface is left to the builder.
- Out of v1: delivering brightfield images from the Micro-Manager plugin (a WebSocket protocol
  addition plus Java work). v1 offers only the `pushSourceImage()` API (§15).

---------------------------------------------------------------------------------------------------

## 11. Out-of-range (OOD) warning

Warn-only and always visible. It never blocks, changes or hides a result. The checks run on
every network run: interactive, headless and streaming.

### 11.1 Pixel size

There is no pixel-size warning. Inside [`min`, `max`] the network sees the image at native
resolution, which is what it was trained on: every synthetic scene is rendered at a pixel size
drawn across that range (§13.9.3). Outside the range the image is resampled to the nearer bound
and an info line says so (§5.4); beyond 4× the run is refused.

This satisfies anti-goal 1: the network never sees an image off its trained scale, provided
**Pixel size (nm)** is right. A wrong Pixel size cannot be seen in the value itself. Inside the
range it changes nothing the network sees (only `min_area_um2` in pixels). Outside it, a gross
error makes cells too wide or too narrow, and the feature distance (§11.2) is there to catch
that (gate 6 class N3).

### 11.2 Feature distance (SC-MAPS-style kNN on pooled bottleneck features)

1. **Feature.** F = the output of `ood.feature` (v1: `bott.conv1`, 256 channels at level D,
   post-ReLU) for the network-input image W′×H′. Both paths paste the tiles' FEAT core regions
   into one full map (§7.4, §7.6).
2. **Windows** (`segOodWindows`). Windows of `window_px` (v1: 256) network-input pixels are tiled
   from the origin, so v1 windows are 16×16 feature pixels.
   - A window is kept if at least 50 % of its area lies inside the unpadded image W′×H′.
   - If none is kept, the whole image is one window.
   - For each window: g_c = the mean of F_c over the feature pixels whose block centre lies inside
     W′×H′. Sums run in f64, on the CPU, windows and pixels in raster order, so the result is
     identical for every tiling.
3. **Distance** (`segOodScore`). z_c = (g_c − mean_c)/std_c. d(z, r) = sqrt(mean_c (z_c − r_c)²)
   over the reference vectors r. The window score is the mean of its k smallest distances
   (v1: k = 5).
4. **Image score.** The median of the window scores. The image is flagged iff score > `threshold`:

   `!!! Segmentation model: this image looks unlike <name>'s training images (feature distance <s>, typical ≤ <threshold>) — check the result, the image type and Pixel size (nm); masks may be wrong.`

   `result.ood.windows` carries the per-window scores.
5. **Reference and threshold** (kit, `tune` step, §13.11). v1 has no real image other than the
   test-only Cas12a fields (§16.2, A4), so both come from synthetic scenes only:
   - Reference vectors: windows of synthetic train scenes, subsampled to `n_reference` ≤ 1024 by
     seeded farthest-point sampling, standardised with the mean and std over all candidate
     windows. The std is floored at 1e-3 × its median over channels; standardised vectors are
     clipped to ±1e3 before the F16 cast.
   - Calibration: the image scores of the synthetic val scenes (`n_calibration`), computed exactly
     as in steps 1–4.
   - `threshold` = `margin` × the largest calibration score (v1: margin 1.1). No in-domain
     synthetic image warns by design; silence is wanted on in-domain brightfield.
   - **Risk.** A synthetic-only reference may place real in-domain brightfield beyond every
     synthetic window (the sim-to-real gap), so the warning may fire on real data. The report
     says so in a `!!!` line, and gate 6 measures it on the two Cas12a fields. A reference with
     real unlabelled images is a later option (§15).
   - Size limits: C ≤ 512 and n_reference ≤ 1024, so ≤ 1 MiB in F16.
6. **Gate 6** (§13.13, Phase 3). Flags are counted from the feature distance alone.

   | Class | Source | Reported | Provisional target |
   |---|---|---|---|
   | In-domain real | `cas12a-targeting`, `cas12a-scrambled` (2 fields) | score, threshold, flagged | report only |
   | In-domain synthetic | `synth-test` | flag rate | ≤ 1 % |
   | N1 SMLM projections | mean projections of the `epfl-as-ld`, `epfl-as-hd` and `epfl-dh` movies (`tests/lib/datasets.mjs`, fetched by its downloader), each used whole when it is smaller than 256 px on either axis (the three cached movies are 64×64 at 100 nm, so n = 3 images; ids `<set>__<source_sha8>`), otherwise up to four 256-px crops (ids `<set>__<source_sha8>-c<k>`, source digest kept) | flag rate | 100 % |
   | N2 eukaryotic brightfield | inSiliScope's own CellField world rendered in brightfield through the bridge (`bf-world`): 8 seeded scenes, two at each of 65, 100, 130 and 160 nm, followed by the generator's camera and illumination; the camera is redrawn as the generator redraws it (up to 20 redraws until the clipped fraction is within the limit, then the scene fails naming it) | flag rate | 100 % |
   | N3 mis-declared scale | 8 synth-test scenes: 4 rendered at 65 nm and declared as 520 nm (resampled ×3.25, cells about twice as wide as the widest training cell), 4 rendered at 160 nm and declared as 20 nm (×0.31, cells about half as wide as the narrowest) | flag rate | 100 % |

   The targets are provisional; the maintainers set the final ones (§16.3).

---------------------------------------------------------------------------------------------------

## 12. Budgets

| Item | Budget (v1 model) |
|---|---|
| Parameters | ≤ 2.0 M (v1: 1,962,354); runtime cap 33.5 M |
| File | ≤ 6 MB (v1 F16: 4,183,656 tensor bytes plus a header of about 14 KB); runtime cap 256 MiB |
| Main-thread memory | weights 7.5 MiB f32 per loaded model (≤ 4); maps 8·w·h B; labels 4·w·h B |
| Live cache (§8.6) | at most min(512 MiB, 0.25 of the free budget); 64 MiB cap on a constrained device. The free budget is the memory budget less the stack's resident bytes and the loaded models' weights. Per cached frame 8·w·h B plus 1 KiB; counted in the Mem readout and in R of §4.5 |
| Worker memory | 7.5 MiB per worker for the selected model only, plus the arena ≤ 192 MiB including scratch (64 MiB constrained), within the memory budget (§4.5) |
| GPU memory | weights 7.5 MiB; arena ≤ 256 MiB (v1 249.2 MiB at E = 720); any buffer ≤ min(`maxStorageBufferBindingSize`, `maxBufferSize`) (128 MiB at the default limits) |

Latency targets are measured by `tests/gpu/bench-segmodel.mjs` with real paints. The trigger is a
source load: the bench alternates two different source images, and a test hook bypasses
`segModelMapCache`, so every run goes through the network. It times from the source input's
change event to the first `requestAnimationFrame` after the mask is drawn, warm, the median of 5,
and reports network and post-processing separately. The hardware is named in the result. The
244×242 fields at 119 nm/px lie inside v1's range, so they run at native size
(7.0 GFLOP); in Phase 1 the bench uses a seeded-init file with the v1 topology (latency does not
depend on the weights).

| Image | Discrete GPU | Integrated GPU | CPU, 4 workers | CPU, 1 worker |
|---|---|---|---|---|
| 244×242 (one tile) | ≤ 60 ms | ≤ 150 ms | ≤ 4 s (single tile on one worker) | ≤ 4 s |
| 2048×2048 | ≤ 2 s | ≤ 8 s | ≤ 3 min | informational |
| First call in a session | +≤ 1.5 s after the GPU engine exists (pipeline compiles; pre-warmed at load) | same | — | — |

Engine start-up and workgroup tuning (up to 1.5 s, research-d Part 3) are reported separately.
Post-processing (`hWatershedLabels`) on 4 MP takes ≤ 2 s. The estimates behind these figures are
in research-d Part 3: 7 GFLOP at 244×242 and 785 GFLOP effective at 2048² tiled. The reference workstation
has a discrete GPU; the integrated-GPU column is measured where one is available and otherwise
reported as not measured. A missed target is reported in the checkpoint report with the
numbers, not silently relaxed.

---------------------------------------------------------------------------------------------------

## 13. Training kit `tools/segmodel/`

### 13.1 One command, one subcommand per step

`python tools/segmodel/segmodel.py <command> [--config FILE]… [--set SECTION.KEY=VALUE]… [--run ID] [--work-dir DIR] [--force STEP]… [options]`.
Any Python ≥ 3.11 (`tomllib`) can launch it. Every command except `setup` re-executes itself inside
the training venv (subprocess, exit code propagated); `all` is the one other exception. When its range
includes `setup`, the launcher runs the `setup` part in the launching interpreter (on a clean machine the
venv does not exist yet, and `setup` must not run inside a venv it may rebuild) and then re-executes
`all --from download …` in the venv. `setup --recreate` refuses to run inside the venv it manages: start
it with another Python.

| Command | Input | Output |
|---|---|---|
| `setup [--torch TAG] [--recreate]` | Python 3.12 | training venv, `env.json` (Python, torch, CUDA, GPU, VRAM, Node, Playwright status) |
| `download [--accept-licences] [--only NAME] [--allow-missing NAME] [--offline] [--ca-bundle FILE] [--no-baseline]` | `datasets.toml` | `data/raw/<name>/…` (verified), `vendor/insiliscope_module.js`, `data/licences_accepted.json` |
| `prepare` | `data/raw` | `data/prepared/<set>/<image_id>/`, `data/prepared/splits.json`, leakage report |
| `synth [--verify N]` | config `[synth]` | `data/synth/<synth-hash>/{manifest.json, <split>/<i>/{image.tif, labels.tif, dist.tif, meta.json}}` (shared by runs with the same synth hash) |
| `baseline [--setup]` | baseline env, prepared test sets, synthetic val | `runs/<id>/baseline/<method-slug>/<set>/…` (same schema as eval) |
| `train [--resume]` | synthetic train and val | `runs/<id>/checkpoints/{step-NNNNNN.pt,last.pt,best.pt}`, `train_log.jsonl` |
| `tune` | `best.pt`, synthetic train and val | `runs/<id>/deployed.pt`, `runs/<id>/tune.json` (post-processing defaults, OOD reference and threshold) |
| `eval` | `deployed.pt`, `tune.json`, test sets, OOD negatives | `runs/<id>/eval/<method-slug>/<set>/{metrics.json, masks/*.npy}` |
| `downstream [--no-baseline]` | Cas12a CSVs; model, Omnipose and Fiji masks | `runs/<id>/downstream/<method-slug>/<set>.json` (gate 5), `downstream/summary.json` |
| `export` | `deployed.pt`, `tune.json`, eval results | `runs/<id>/export/<id>-<version>.safetensors`, `parity-cases.safetensors` |
| `check [--headless]` | exported file and cases | `runs/<id>/check.json` (from the Node parity test) |
| `report [--compare RUN …]` | everything in the run | `runs/<id>/report.html`; with `--compare` (finished runs, no `--run`): `runs/compare-<yyyymmdd-hhmm>.{json,html}` |
| `all [--from STEP] [--to STEP] [--no-baseline] [--offline] [--accept-licences] [--allow-missing NAME] [--ca-bundle FILE]` | — | setup → download → prepare → synth → baseline → train → tune → eval → downstream → export → check → report |
| `fixtures --out DIR [--trained] [--bench] [--work-dir DIR]` | — | the browser test fixtures (§14) |
| `test` | — | the kit's unit tests (`unittest` discovery over `tools/segmodel/tests`) |

- **`all`.** It forwards `--accept-licences`, `--allow-missing`, `--offline`, `--ca-bundle` and
  `--no-baseline` to `download` (`--no-baseline` also to `downstream`); on a first run
  without `--accept-licences` it shows each licence and asks once (a non-interactive run fails,
  §13.6). It runs `baseline --setup` itself. If the baseline env cannot be installed it logs
  `segmodel baseline: Omnipose skipped — <reason>` and continues; the watershed baselines need no
  baseline env and still run. `--no-baseline` skips the step, and `downstream` then compares the
  model with the Fiji masks only. `--offline` makes `download` verify only what is present.
- **`all --from STEP`.** Every earlier step must have a marker for this configuration (a run step
  also needs `--run ID`); `setup` is exempt (its product is the venv the process runs in), and so is
  `baseline` under `--no-baseline`.
  Without `--run`, `all` starts a new run when its range reaches a run step (`baseline` onwards), prints
  `new run <id> (later commands on it take --run <id>)` and stores the resolved configuration in
  `runs/<id>/config.toml`.
- **Configuration.** `--config FILE` (repeatable, in order; a name that is not a path from the
  current folder is looked up in the kit, `--config config/smoke.toml`) overlays `config/default.toml`
  key by key, and `--set SECTION.KEY=VALUE` (repeatable, applied last, VALUE a TOML value) sets one
  key. The ablation arms of §13.10 are overlays. Every command with `--run ID` reads the run's stored
  `config.toml` and refuses an overlay or `--set` that changes a section a finished step of the run has
  read; the one exception is `train --resume --set train.steps=N`, which extends training. Keys outside
  every hash (the execution-only keys) are listed in §13.5.
- **Up-to-date checks.** Each step writes a marker with the SHA-256 of the config sections it
  reads, the markers of the steps it consumed and its finish time; data are never hashed for this.
  `setup`, `download`, `prepare` and `synth` do not depend on a run: their markers are
  `<work>/steps/<step>-<hash of what they read>.json`, so an ablation arm and the default share them;
  the other steps write `runs/<id>/steps/<step>.json`. A step removes its marker before it runs, so
  an interrupted re-run is never marked up to date. A target that returns False (`synth --verify`,
  `download --only`, `download` after an `--allow-missing` failure, `downstream` with everything
  skipped) leaves the marker alone. A logged skip writes `runs/<id>/steps/<step>.json` with
  `{"skipped": "<reason>"}` unless the step already has a finished marker. `all` skips steps that are up to date and logs `<step>: up to date`;
  `all --force STEP` re-runs one.
- **Errors.** A failure exits non-zero with `segmodel <step>: <what failed> — <what to do>`.
- **No silent skips.** Every skip is logged with its reason: `--no-baseline`, a failed baseline
  env, a source skipped with `--allow-missing`. Node is required by `synth`, `baseline`, `train`
  (validation), `tune`, `eval`, `downstream`, `export` and `check`, which fail without it.
- **Method names and paths.** In JSON a method is named `model:<id>-<version>` (for example
  `model:rod-bf-unet16-1.0.0`), `watershed:default`, `watershed:tuned`, `omnipose:default`,
  `omnipose:tuned` or `fiji-watershed`. Directories use `paths.slug()`, which maps `:` to `__`:
  `model__rod-bf-unet16-1.0.0`, `watershed__default`, `watershed__tuned`, `omnipose__default`,
  `omnipose__tuned`, `fiji-watershed`.

### 13.2 Package layout

```
tools/segmodel/
  segmodel.py                 # entry point; stdlib only until the venv exists; inserts its own dir into sys.path (runs under python -I)
  README.md                   # guide: prerequisites, the one command, troubleshooting
  datasets.toml               # source registry (§13.6)
  config/default.toml         # every key with its default (§13.5)
  config/smoke.toml           # tiny CPU end-to-end run (§14)
  config/ablations/*.toml     # the ablation arms of §13.10 (overlays)
  requirements/train.txt      # exact pins for the training env; no torch, torchvision, nvidia-* or triton lines
  requirements/baseline.txt   # exact pins for the Omnipose baseline env; the same rule
  requirements/torch.toml     # torch version, CUDA tag → index URL table (§13.4)
  node/websmlm-bridge.mjs     # allow-listed functions sliced from webSMLM.html by name (§13.9.1)
  node/isc-bridge.mjs         # inSiliScope's viewer module: grid, bf, bf-world (§13.9.1)
  segmodel/
    __init__.py  cli.py  paths.py  log.py  config.py
    env.py                    # venv creation, Python discovery, nvidia-smi parsing, torch selection
    registry.py  download.py  # datasets.toml schema, licence acceptance; single-file downloads, delegation
    prepare.py  imageio.py    # common format, splits, leakage, the Cas12a area gate; tifffile I/O
    bridge.py                 # client of both Node bridges (one process each per worker)
    seeds.py                  # pcg4d mirror, stage seeds
    synth/  geometry.py  raster.py  screens.py  illum.py  generate.py  manifest.py
            measure_real.py  measure_coverage.py   # real-field statistics, the optics-prior envelope check, the coverage histogram
    train/  model.py  targets.py  losses.py  augment.py  norm.py  data.py  loop.py  telemetry.py
    export/ fold.py  graph.py  writer.py  reader.py  ood.py  proxy32.py  selftest.py  cases.py
    eval/   metrics.py        # pure numpy/scipy metric definitions (§13.13); no torch import
            pipeline.py       # the torch forward only; pre- and post-processing through the bridge
            evaluate.py  results.py  tune.py  baselines.py  downstream.py
            omnipose_runner.py  # standalone: stdlib + numpy + cellpose_omni only; runs in the baseline env
    report/ html.py  svg.py  png.py  throughput.py   # zero-dependency HTML: inline SVG charts, stdlib PNG encoder; the throughput numbers
    check.py                  # runs the Node parity test
  tests/                      # unittest; fixtures/ (tiny TIFFs, label cases, nvidia-smi outputs), fixture HTTP server
```

`train/norm.py` holds the only Python mirrors of runtime code: `percentile_linear()` and the
normalisation, needed because the loader normalises after intensity augmentation. They are
pinned to the JS by parity tests through the bridge. Everything else that the runtime also does
(resampling, post-processing, OOD windows and scores, the camera) runs as the JS original through
the bridge. `eval/metrics.py` follows the definitions in §13.13 and imports only numpy and scipy,
so the training env can use it.

### 13.3 Environments

| Env | Default location | Contents |
|---|---|---|
| Training | `%LOCALAPPDATA%\webSMLM\segmodel\venv-train` (Windows), `~/.local/share/webSMLM/segmodel/venv-train` (Linux); override `--venv` or `WEBSMLM_SEGMODEL_VENV` | Python 3.12; `torch==2.15.0` (CUDA or CPU build, §13.4); `numpy==2.5.4`, `scipy==1.18.1`, `scikit-image==0.26.0`, `tifffile==2026.10.15`, `safetensors==0.8.0`. No Omnipose, `cellpose_omni` or aicsimageio (a kit test asserts `cellpose_omni` is not importable). |
| Baseline | `…/venv-baseline` (override `WEBSMLM_SEGMODEL_BASELINE_VENV`) | Python 3.12; `torch==2.15.0` and the matching `torchvision` from the same index; `omnipose==1.1.4`, `numpy==1.26.4`, `tifffile==2023.2.28`, `ncolor==1.5.3`. ncolor ≥ 2.0 breaks omnipose 1.1.4 (no `unique_nonzero`); numpy ≥ 2 breaks that tifffile. Verified on Python 3.12, CPU. |

Rules for the baseline env:
- It never imports the `segmodel` package.
- Images go in and masks come out as `.npy` files listed in a `job.json`; there is no TIFF or
  aicsimageio I/O there.
- Call, with Omnipose's recommended settings (research-c §1.3):
  `from cellpose_omni import models; m = models.CellposeModel(gpu=use_gpu, model_type='bact_phase_omni'); out = m.eval(img, channels=None, rescale=r, mask_threshold=mt, flow_threshold=0, omni=True, cluster=True, resample=True)`;
  the masks are `out[0]`. `omnipose__default` uses mt = 0 and r = None; `omnipose__tuned` picks
  mt ∈ {−1, 0, 0.3} and r ∈ {None, p/65} on synthetic val. Both are reported. `bact_phase_omni`
  is a phase-contrast model run on brightfield, which the report states.
- Weights are pre-downloaded by `download` (source `omnipose-bact-phase`, allowed use
  `baseline`). `CELLPOSE_LOCAL_MODELS_PATH` points at `data/baseline-models/`, so the runner never
  fetches.
- `baseline --setup` creates or repairs the env (`setup` only reports on it); `all` implies it. When the
  weights file is missing the skip line names `download --only omnipose-bact-phase`. Every Omnipose
  result carries the note that `bact_phase_omni` is a phase-contrast model run on brightfield.
- Omnipose is NC-licensed. Its outputs are written only under `runs/<id>/baseline/`, and `prepare`
  and `train` refuse any path under a `baseline/` directory.

### 13.4 Windows-first rules and setup

- **Platform rules.**
  - `pathlib` everywhere; no bash, symlinks or `os.fork`.
  - Subprocess argument lists only (no `shell=True`).
  - `multiprocessing` start method `spawn` on all platforms. Worker functions are top-level and
    picklable; the entry point is behind `if __name__ == "__main__":`.
  - Files are opened with `encoding="utf-8"` (`newline=""` for CSV) and written atomically (temp
    file, then `os.replace`). `best.pt` and `last.pt` are copies.
  - `paths.safe_component()`, called by `paths.check_len()` for every generated name, run id
    and slug, refuses `<>:"/\|?*`, control characters, a trailing dot or space, and the reserved
    names CON, PRN, AUX, NUL, COM1–9 and LPT1–9 (case-insensitive, with or without an
    extension). Path components are ≤ 64 characters and whole paths ≤ 240 characters. Run id
    `<yyyymmdd-hhmm>-<name ≤ 16>`. The rules are unit-tested on Linux too.
  - The venv interpreter is `Scripts\python.exe` on Windows and `bin/python` elsewhere.
  - No ANSI colours unless stdout is a TTY. Ctrl+C during `train` writes `last.pt` before exiting.
- **Work dir.** Default `<repo>/temp/segmodel/` (git-ignored); override `--work-dir`. Setup
  refuses with less than 20 GB free, warns when `LongPathsEnabled` is 0 in the registry (pip's
  torch install writes long paths), and warns when the work dir lies in a OneDrive folder.
- **Python discovery.** In order: the current interpreter if it is 3.12; `py -3.12`;
  `python3.12`; `uv python find 3.12`. Each launcher is resolved with `shutil.which` and started by the
  resolved path (Windows cannot start a bare `python3.12`, but can start its `.exe` shim); one that
  cannot start, or does not report 3.12, counts as absent. On the reference workstation `py -3.12` fails and `python3.12`
  is uv's shim in `~/.local/bin`. Otherwise:
  `segmodel setup: Python 3.12 not found — install it from python.org (Windows: tick "py launcher") or run "uv python install 3.12", then rerun.`
- **PyTorch selection.**
  - Parse `CUDA Version: X.Y` from plain `nvidia-smi`, and the GPU name, driver and memory from
    `nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader`.
  - `requirements/torch.toml` lists, for torch 2.15.0 (Windows and Linux cp312 wheels): `cpu`,
    `cu132` (CUDA 13.2) and `cu134` (CUDA 13.4), each with
    `https://download.pytorch.org/whl/<tag>`. Setup picks the highest tag whose CUDA version is
    ≤ X.Y (the reference workstation: driver CUDA 13.2 → `cu132`); none, or no nvidia-smi, gives `cpu` with a logged
    reason. `--torch cpu|<tag>` overrides.
  - It installs `torch==2.15.0` (plus the matching `torchvision` for the baseline env) in one pip
    call from that index, then the requirement file from PyPI, and then checks that
    `torch.__version__` and `torch.version.cuda` are unchanged:
    `segmodel setup: installing <file> replaced the <tag> build of torch — report the requirement that pulls torch.`
  - It verifies `torch.cuda.is_available()` and a 64×64 conv on the device. On failure:
    `segmodel setup: the CUDA build of torch cannot use the GPU (<error>) — update the NVIDIA driver, or rerun with --torch cpu.`
- **Reuse and `--recreate`.** `setup` keeps a venv whose Python is 3.12, whose torch and CUDA build are
  the selected tag and whose `pip freeze`, without `torch`, `torchvision`, `torchaudio`, `triton` and
  `nvidia-*`, equals the requirement file (`setup: venv-train up to date`), and repairs one that
  differs; a venv of another Python is refused with `--recreate` advice, and `--recreate` rebuilds it from
  scratch. The baseline venv is only reported on by `setup`.
- **Node.** Setup reports Node ≥ 20 and `tools/node_modules/playwright` (with its browser) as
  present or missing. Steps that need the bridge fail without Node:
  `segmodel <step>: needs Node.js 20+ — install it from nodejs.org, then rerun.` `check` also
  needs the test tools:
  `segmodel check: needs the test tools — run "npm --prefix tools install".`

### 13.5 Config file (`config/default.toml`; TOML, read with stdlib `tomllib`)

```toml
[run]      name = "default"; seed = 1234; work_dir = ""; device = "auto"   # training seed only; "" = <repo>/temp/segmodel; device: auto (CUDA when available) | cpu | cuda, for train and eval
[model]    id = "rod-bf-unet16"; name = "Rod bacteria BF U-Net"; version = "1.0.0"
           levels = 4; base_channels = 16; convs_per_level = 2; upsample = "bilinear"; batchnorm = true
           pixel_size_min_nm = 65.0; pixel_size_max_nm = 160.0; modalities = ["brightfield"]
[input]    norm_lo_pct = 1.0; norm_hi_pct = 99.0; clip = [-1.0, 2.0]; invert = false
[data]     test_sets = ["synth-test", "cas12a-targeting", "cas12a-scrambled"]
           ood_negatives = ["epfl-as-ld", "epfl-as-hd", "epfl-dh"]
[synth]    seed = 20261110; test_seed = 20261111; n_train = 6000; n_val = 300; n_test = 300
           size_px = 512; margin_px = 64; bf_quality = 3; bf_upscale = 2; slice_um = 0.25
           node_workers = -1                                              # -1 = cpu_count - 1
           width_um = [0.85, 0.08]; length_um = [2.5, 0.30]               # normal (mean, sd); log-normal (median, sigma_log)
           fill = [0.15, 0.6]; max_clip_frac = 0.001; prnu_pct = [0.0, 1.0]; zernike_sigma_waves = 0.03
           focus_offset_um = [-1.0, 1.0]                                  # focus = the median cell's mid-height + U(low, high) µm
           confluent_p = 0.3; confluent_cover = [0.5, 1.0]                # share of colony scenes that are confluent; share of the field their mask covers
           height_field_um = [0.0, 1.0]; raised_p = 0.3; raised_dz_um = [1.0, 3.0]   # focus varying over the field; raised cluster
[train]    steps = 30000; batch = 32; crop_px = 256; lr = 1.0e-3; lr_min = 1.0e-5; warmup = 1000
           weight_decay = 1.0e-4; grad_clip = 1.0; amp = "auto"            # bf16 if supported, else fp16+GradScaler; CPU: off
           eval_every = 1000; eval_subset = 64; keep_last = 3; num_workers = -1   # -1 = min(loader_cap, cpu_count - 1)
           w_gap = 10.0; dist_loss = "bce"; dist_weight = 1.0; dist_bg_weight = 0.1   # dist_loss: "bce" | "smoothl1" (beta 0.1, on the sigmoid)
           fg_crop_share = 0.9; oom_fallback = true
           async_validation = false; cudnn_benchmark = false; channels_last = false; compile = false; loader_cap = 8   # speed switches (§13.10), all default-neutral
[augment]  preset = "full"; scale = [0.85, 1.18]; scale_p = 0.5; rot90_flip = true   # preset: "full" | "flips" (flips and rot90 only)
           gamma_p = 0.5; gamma = [0.67, 1.5]; brightness_p = 0.3; contrast_p = 0.3; pct_jitter_p = 0.5
           illum_p = 0.5; illum_amp = [0.0, 0.3]; hist_warp_p = 0.3; blur_p = 0.3; blur_sigma_px = [0.0, 1.0]
           noise_p = 0.5; noise_sigma = [0.0, 0.02]; requant_p = 0.3; requant_bits = [8, 10, 12]
[tune]     post_grid_fg = [0.3, 0.4, 0.5, 0.6, 0.7]; post_grid_h = [0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5]
           min_area_um2 = 0.1; workers = 1                                # processes for the val scenes (§13.11); 1 = this process
[export]   dtype = "F16"; selftest_px = 64; parity_atol = 1e-4; parity_rtol = 1e-3
[ood]      feature = "bott.conv1"; window_px = 256; k = 5; n_reference = 400; margin = 1.1
[eval]     thresholds = "0.50:0.05:0.95"; disable_tf32 = true
[check]    headless = false; gpu = "auto"                                  # gpu: auto = test the GPU if WebGPU is available | on = also fail when no GPU row ran | off = CPU rows only
```

In the file, each key sits on its own line; the block above is condensed. Unknown keys are an
error naming the key, and every value is range-checked. Eight keys describe how a step executes, not what
it computes, and are outside every section hash: `[run] device`, `[train] num_workers`, `[train] loader_cap`,
`[train] async_validation`, `[tune] workers`, `[synth] node_workers`, `[check] headless` and `[check] gpu`;
`[run] name` and `[run] work_dir` name a run and a place and are outside the hashes too. Changing one therefore
neither re-runs a step nor splits seed groups in `report --compare`. `[train] cudnn_benchmark`,
`channels_last` and `compile` stay inside the hash on purpose: each can move a number.

### 13.6 Source registry and licences (`datasets.toml`)

```toml
[[source]]
name = "omnipose-bact-phase"               # ^[a-z0-9-]{1,32}$
kind = "file"                              # file: the kit downloads it | websmlm-dataset: tests/data/download.mjs does
url = "https://raw.githubusercontent.com/kevinjohncutler/omnipose-models/main/bact_phase_omnitorch_0"
sha256 = "<64 hex>"; size_bytes = 26556243
licence = "LicenseRef-Omnipose-NonCommercial"; licence_url = "https://github.com/kevinjohncutler/omnipose"
allowed_use = "baseline"                   # train | test | baseline | generator | ood-negative
citation = "Cutler et al., Omnipose, Nat. Methods 19:1438 (2022)"; doi = "10.1038/s41592-022-01639-4"
```

- **v1 sources.**
  - `insiliscope-viewer-module` (`file`): `web/insiliscope_module.js` from
    `raw.githubusercontent.com/kjamartens/insiliscope/a3088e84d7ad170df08068bcde8d890aa11b299e/`
    (2026-11-20; 3,351,627 bytes, sha256 `2187b88e841cf9eb9e9f5536d7ea6a844e315ca032372dba4e60ffbec255c2a5`,
    C ABI 20); licence
    "BSD-3-Clause; embeds FPbase data CC BY-SA 4.0"; allowed use `generator`; saved to
    `<work>/vendor/`. It is fetched, never committed (research-e §5).
  - `omnipose-bact-phase` (`file`, above).
  - `cas12a-targeting` and `cas12a-scrambled` (`websmlm-dataset`): fetched by
    `node tests/data/download.mjs <js_name>`, which verifies their sha256. The JS registry calls the
    targeting set `cas12a-segmentation`, so each entry carries `js_name`. Licence CC-BY-4.0
    (sptPALM-Python), allowed use `test`, `labels = "algorithm:fiji-watershed-macro"`, 119 nm/px.
    These are the 8-bit `procBrightfield` fields of 243×248 px and 242×244 px, their Fiji masks,
    and the localisation CSVs for gate 5. Files already present under
    `temp/sptPALM-Python/experimental_data/` are reused. `input_parameter.pkl` is never unpickled
    (its values were read with `pickletools`).
  - **Cas12a area gate.** The Fiji masks partition the whole field: every pixel has a label, and
    background regions are labelled too (188 and 338 regions; the largest has 9,487 px).
    sptPALM-Python keeps as cells only regions of 50–500 px (`cellarea_pixels_min` = 50,
    `cellarea_pixels_max` = 500 at 0.119 µm/px in its `input_parameter.pkl`). So the reference for
    every Cas12a score is **the Fiji regions with area in [50, 500] px**: n_ref = 175 (targeting) and
    328 (scrambled). `prepare` writes that gated mask as `labels.tif` (other regions set to 0) and
    keeps the raw mask as `labels_raw.tif`. The same gate removes every method's instances outside
    [50, 500] px before scoring (§13.13), and gate 5 tracks with **Min./Max. cell area** = 50/500 px
    for every mask.
  - `epfl-as-ld`, `epfl-as-hd`, `epfl-dh` (`websmlm-dataset`): allowed use `ood-negative` only
    (gate 6 class N1); never trained on, never shipped. Their `licence_verified` is false.
- **Not in v1; DeepBacs registered after it (ruling D1, 2026-11-27).** The shipped model R_v1 uses real
  data only as the two Cas12a test fields (A4), and microbeSEG is phase contrast (A1), a later candidate
  once its Zenodo licence is verified (§15). The DeepBacs E. coli bright field segmentation dataset
  (Zenodo 5550935, CC BY 4.0, licence record in `tools/segmodel/datasets.toml`) is two sources over
  one pinned zip, because a source has one use: `deepbacs-ecoli-bf-train` (allowed use `train`: the
  dataset's training fields pos0, pos1, pos4, pos8, for a candidate model such as
  `rod-bf-unet16-2.0.0`, never R_v1, which is never overwritten) and `deepbacs-ecoli-bf-test` (allowed
  use `test`: its 15 test frames, fields pos2, pos5, pos7). Those 15 frames and the two Cas12a fields are
  held out from every training and tuning step and stay the real tests. The Omnipose test sets and SC-MAPS
  (named in the project brief): licence unverified, and SC-MAPS has no masks (research-b). Every entry but
  one carries a sha256 (`epfl-dh`: existence only, logged); the two Cas12a pins and the DeepBacs zip are
  hashes of the local copies taken once (the zip's md5 is also Zenodo's, and its URL is the record's
  file link); there is no `--pin` path.
- **Enforcement.** `allowed_use = "train"` requires `licence_verified = true` and a licence in
  {MIT, BSD-2-Clause, BSD-3-Clause, Apache-2.0, CC0-1.0, CC-BY-4.0}; R_v1 has no train source and
  the only one registered is `deepbacs-ecoli-bf-train`. A source has one use, so the test frames of the
  same zip are a second entry (`deepbacs-ecoli-bf-test`) that can never be a train source. Anything
  with `labels = "algorithm:*"` is scored as **agreement**, never accuracy; `human:*` and
  `synthetic:*` labels as accuracy. `prepare` refuses any real set in a train or val split unless
  its source's allowed use is `train`, and refuses a `test`, `ood-negative` or `baseline` source
  there whatever its licence. Real train and val frames are split by field, never by frame.
- **What `download` fetches.** The generator module always; the Omnipose weights unless
  `--no-baseline`; and each source named in `[data] test_sets` and `ood_negatives` (checked against its
  allowed use, `test` or `ood-negative`); `synth-test` is made by `synth`. `--only NAME` (repeatable)
  replaces the selection. A source outside the selection is neither fetched nor verified. `--no-baseline`
  belongs to the download invocation: the marker does not record it, so a later `all` without it does not
  verify the weights, and `baseline` names the missing file itself.
- **Licence acceptance.**
  - `download` prints, per source: name, licence, URL, allowed use, citation and size.
  - It requires `--accept-licences` or a typed `yes`, once per source and licence.
  - Acceptance is recorded in `data/licences_accepted.json` as `{name, licence, sha256, accepted_at}`.
  - A changed licence or sha256 asks again; a non-interactive run without the flag fails, after printing
    every pending licence.
  - Acceptance governs fetching only: it is asked for a source that has to be fetched, `--offline` never
    asks, and `--accept-licences` also records sources already on disk. For a `websmlm-dataset` source the
    record's sha256 is the sha256 of the sorted `<sha256>  <path>` lines of its registered checksums
    (empty for `epfl-dh`, which the prompt says).
- **Download behaviour.**
  - `file` sources: HTTP Range resume into `<file>.part`, 3 retries with backoff; honours
    `HTTPS_PROXY` and `--ca-bundle`. Size and sha256 are verified before renaming; a mismatch moves
    the file to `<file>.bad` and fails. The kit downloads no archives in v1.
  - `websmlm-dataset` sources: files already present are reused without Node and checked against their
    registered size and sha256; otherwise the kit runs the JS downloader and checks the expected files
    again. `--ca-bundle` is not handed to Node (set `NODE_EXTRA_CA_CERTS` for it).
  - Every source ends in a summary table: downloaded, verified, failed with reason. Any failure
    exits non-zero; `all` continues past a failed source only with `--allow-missing NAME`
    (never for `insiliscope-viewer-module`, which `synth` needs). `--offline` verifies what is present
    and lists what is missing, with no network, Node or acceptance. A `--only` run, and a run in which an
    allowed source failed, leave the step's marker alone (a finished earlier run keeps it; without one the step
    stays out of date and the next `all` tries again);
    `data/download_summary.json` records every source's status, and `prepare` skips a set only when its
    source is allowed missing and its files are absent.

### 13.7 Own data (later)

v1 has no own data (A4): no labelled images, no unlabelled real images, no defocus series.
These are therefore cut from v1, together with the code that would only serve them:
- the own-data folder and its labelled path (annotators A and B, splits by
  strain/day/slide, cell statistics from human labels);
- `calibrate` (fitting the optics to a defocus series);
- style matching (it needs non-test real images).

They return together when own data exist (§15): a blind labelled test set for gate 4, with a
written protocol (annotators see no model or Omnipose output; images in random order; rules for
dividing cells, edge cells, debris and minimum size, §16.3); unlabelled images for a real OOD
reference and style matching; and a defocus series for `calibrate`. v1 keeps no hook for them.
The gate-4 tooling now exists (`python -m segmodel.gate4 export|score`) and waits for annotators and for the
confirmation of the rules (§16.3 Q1); the own-data folder with its splits, cell statistics from
human labels, `calibrate` and style matching stay cut.

### 13.8 `prepare`

- **Common format** (real test sets). Per image: `prepared/<set>/<image_id>/image.tif`
  (float32, original values), `labels.tif` (uint16, or uint32 above 65,535) and `meta.json` =
  `{set, image_id, source_file, source_sha256, pixel_size_nm, modality, organism, labels_kind, licence, allowed_use, split}`.
  `image_id` = `<set>__<first 8 hex of source_sha256>`. `organism` is null where the registry gives none;
  `labels_kind` starts with `human:`, `synthetic:` or `algorithm:` (§13.13). A field of at least 256 px on
  both axes is cut into up to four 256-px crops with ids `…-c<k>` (k-th crop, row-major); `meta.source_sha256` stays
  the digest of the original and `meta.crop` = `{index, y0, x0, h, w}`.
- **Splits** (`splits.json`). Synthetic train and val are scene-index ranges of the `[synth]
  seed` dataset (train [0, n_train), val [n_train, n_train + n_val)); synthetic test is its own
  dataset from `test_seed`. Splits never shuffle files. Real sets go wholly to `test.<set>`.
- **Leakage check** (fails on any hit; the report is `data/prepared/leakage.json`). `prepare` checks
  the split rules (a real set in train or val; `test_seed` equal to `seed`) and, for every synthetic
  dataset already in `data/synth/`, the image level: a real test image whose sha256, or whose 64×64
  area-resampled, z-scored thumbnail (Pearson r > 0.98), matches a synthetic train or val scene. `synth`
  runs the same image-level check against the prepared real sets when it finishes, so whichever of the two
  runs second does the comparison. With no prepared real set the check logs a named skip and records
  `compared: false` on that check; the file's top-level `clean` only says that no hit was found, so read the
  checks' `compared` flags before treating a dataset as checked. The OOD negatives are checked for split
  placement only.

### 13.9 Synthetic generator (geometry after SyMBac, own code; brightfield optics from inSiliScope; camera from webSMLM)

SyMBac (Hardo et al., BMC Biol 2022) is read for ideas only; no SyMBac code is copied.

#### 13.9.1 The Node bridges (research-e §7.3, route R1)

Two Node scripts share one protocol and one Python client, `segmodel/bridge.py` (class `Bridge`;
one single-threaded process per script per Python worker):
- **Protocol** (stdin → stdout, one request at a time, both directions framed alike): u32 LE n,
  n bytes of UTF-8 JSON header, then for every `header.arrays[k]` a u32 LE byte length and the raw
  little-endian bytes; a typed array inside the arguments or the result is written as
  `{"$a": k}`. Replies are `{ok, result}` or `{ok:false, error}`. A reply with another id, or an exception
  in mid-request, stops the child and every later request raises `BridgeError` (with the child's stderr);
  on Windows the child starts in its own process group, so Ctrl+C reaches only Python.
- **`node/websmlm-bridge.mjs`** (exists). Requests are `{op:"ping"}`, which returns the
  `webSMLM.html` sha256, its build string and the loaded function names, and
  `{op:"call", fn, args, out}`. It slices allow-listed top-level functions out of `webSMLM.html`
  by name: from a column-0 `function NAME(` line to the first column-0 `}` at which the slice
  parses. The allow-list (`APP_FUNCTIONS`) is the contract: `hWatershedLabels`; the camera chain
  (`pcg4dInto`, `makeSimNoiseRng`, `simNoiseGauss`, `simNoisePoisson`, `simNoiseGamma`,
  `applySimCameraNoise`); and the runtime's segmentation functions (`segSelect`, `segPercentile`,
  `segNormalise`, `segResampleTaps`, `segResample`, `segPadReflect`, `segSizePlan`, `segMinAreaPx`,
  `segPostDistanceWatershed`, `segOodWindows`, `segOodScore`), with the constant `SEG_DW_SCALE`. A name
  that stops resolving fails at start-up. The slices are cut from the file with CRLF read as LF, so a CRLF
  and an LF checkout give the same slices. The camera step's offset and PRNU maps are composed in
  the script from the sliced `makeSimNoiseRng` and `simNoiseGauss`.
- **`node/isc-bridge.mjs`**. It loads `<work>/vendor/insiliscope_module.js` after
  checking its sha256 against `datasets.toml`. Ops: `ping` (module sha256, `isc_abi_version()`);
  `pcg4d`; `grid` (`isc_bf_begin` with `specimen=Slide` and `isc_bf_info` → Nx, Ny and the slice
  rule; it requires `bf-margin-um`, checks the engine's grid against FastSize(w·up + 2·margin cells) on both
  axes and returns the camera field's origin `x0`, `y0`); `bf` (`isc_bf_begin_phase`, then `isc_bf_source_image` for every source, averaged in
  source order → T, float32, empty field = 1); `bf-world` (`isc_bf_begin` on the default
  CellField world, for gate 6 class N2).
- Only `isc_bf_source_image` is used for images (transmission only, no camera, no QE curve), so no
  FPbase data enters any number.
- **Contract test** (kit `test` and `check`; `bridge.contract_check`): the ABI equals the pinned one
  (20); empty screens give |T − 1| ≤ 1e-6 (one or two slices: float32 round-off grows with the slice count,
  so a check at three or more slices allows about slices × 5e-7, and an empty field cannot reveal a
  slice-order error at all); one fixed asymmetric 64-px scene's ADU sha256 equals `PINNED_SCENE_SHA256` in
  `bridge.py` (recorded on Windows 11 with Node 24.21.0; another platform may need its own pin); pcg4d
  parity Python = `isc_pcg4d` = `pcg4dInto`; a renamed allow-listed function in `webSMLM.html` fails at
  start-up, with the child's stderr in the error.

#### 13.9.2 Seeds and manifest

- `[synth] seed` D ∈ [0, 2^31 − 1] is separate from `[run] seed`, so a new training seed never
  regenerates data. Synth-test has its own `test_seed`.
- Per scene i and stage: s = `pcg4d(D, i, STAGE, a)[0] & 0x7fffffff`, with STAGE = {geometry: 1,
  optics: 2, illumination: 3, camera: 4, scale: 5, height: 6, confluent: 7} (a number is never reused)
  and a = 0 except for the camera's rejection redraws (step 5) and the geometry, `confluent` and `height`
  streams' redraws of a colony that did not settle (all three take the geometry attempt index). The
  `confluent` stream draws only when `confluent_p` > 0, and the `height` stream only when a height key is on, so
  with them off every other value is the one a scene had before the keys existed. Values are drawn with
  `numpy.random.Generator(PCG64(s))`; the camera seed is webSMLM's noise seed. Every seed stays
  below 2^31 (inSiliScope casts seeds to a 32-bit `long` on Windows and WASM).
- synth hash = SHA-256 of the resolved `[synth]` text (without `node_workers`, which only sets speed), `[model]`'s
  `pixel_size_min_nm` and `pixel_size_max_nm` (every scene's pixel size is drawn from that range), the generator version, the module sha256 and
  the sha256 of the sliced camera functions (not of the whole `webSMLM.html`, so an unrelated app
  edit does not regenerate data; `websmlm-bridge.mjs`'s `ping` returns that slice hash).
- `manifest.json`: generator version, kit commit, `seed`, `test_seed`, synth hash; inSiliScope
  `{commit, version, abi, world_version, module_sha256}`; webSMLM `{html_sha256, build,
  sliced_sha256}`; Node and numpy versions; the resolved config text; per scene `{index, split,
  seeds, rejections, sha256 of image, labels, dist and meta}`.
- `meta.json` per scene holds every drawn value (pixel size, capsules, debris, optics, the grid
  from `isc_bf_info`, illumination, camera), so a scene re-renders from it alone.
- `synth --verify N` regenerates N scenes spread over the index range and compares them. Drawn
  values must match exactly; images, labels and dist bit for bit on the platform that wrote the
  manifest. On another platform a mismatch is reported with its maximum difference, not failed (each
  scene's `meta.json` records the platform that wrote it, `written_on`).
- **Storage and resuming.** `image.tif` is float32 (ADU, or the integers 0–255 of the 8-bit export),
  `labels.tif` uint16 (uint32 above 65,535 cells), `dist.tif` float32: about 2.6 MB per 512 px scene
  (1.05 MB, 0.52 MB and 1.05 MB, plus about 11 kB of `meta.json`), so about 17 GB for the default 6,600
  scenes. Setup's free-space floor is 20 GB, and every ablation arm that changes a `[synth]` key (G0, G1,
  A1) is a further dataset. A scene is written to `<split>/.tmp-<i>-<pid>/` and renamed when complete, and
  the scene folders are the record (a missing manifest line is rebuilt from the files), so an interrupted
  `synth` loses nothing and a rerun continues. `synth` ends with the image-level leakage check of §13.8
  and stores its rate (`generation`: scenes per second, workers) in the manifest.

#### 13.9.3 Per scene

0. **Pixel size.** p ~ LogUniform(`pixel_size_min_nm`, `pixel_size_max_nm`) (65–160 nm), from the
   scale stream. Every size below is in µm, so cells span 5–22 px across the range.
1. **Geometry.** A canvas of size_px + 2·margin_px camera pixels at p. Cells are capsules: a
   segment (two end points) plus radius r = W/2.
   - W ~ N(0.85, 0.08) µm clipped [0.5, 1.4]; L (tip to tip) ~ LogNormal(median 2.5 µm,
     σ_log 0.30) clipped [1.0, 8.0].
   - **Scattered** packing (p 0.6): sequential random insertion at area fraction ~ U(0.02, 0.35).
     A capsule is rejected if its segment distance to any placed capsule is < r1 + r2 + gap, with
     gap ~ U(0, 0.1) µm. At most 20·n attempts, where n is the target count from the expected cell area (2.067 µm²).
   - **Colony** packing (p 0.4): 1–4 founders in the inner half of the canvas. Cells grow and divide at
     2·L_median·N(1, 0.1), clipped to [2, 8] µm; daughters (the parent's width, half its division length)
     are placed end to end with ±5° jitter; in the last generation only the missing number of cells
     divide (the others keep their division length, so lengths are bimodal), so the count is exactly the drawn
     U(20, 200). Relaxation: 50 push-apart rounds per
     generation, split over 5 growth steps (each cell of an overlapping pair moves by half the
     penetration; a crossed pair is pushed along the line between the centres), then a final settle of at
     most 5000 rounds that stops at 1e-3 µm. A colony whose largest overlap stays above 0.02 µm is
     flagged `settled = false` in the scene's geometry meta and the scene is redrawn with the geometry
     stream's next attempt index (at most 3 redraws, then it fails naming the scene). Over 500 seeds the
     worst remaining overlap is 0.001 µm and on average 98 % of cells lie within 0.02 µm of a neighbour
     (worst colony 86 %); the literal 50 rounds after full growth leave overlaps up to 0.9 µm.
   - **Confluent colony** (a colony scene is confluent with p `confluent_p` = 0.3, drawn from the
     `confluent` stream): a smooth mask (Gaussian-filtered noise, σ = 0.15·field, thresholded so its largest blob
     covers a share U(`confluent_cover` = [0.5, 1.0]) of the canvas) is filled with orientation domains
     (about one per 500 µm²), each a lattice of rows of rods with its own widths and brick-offset rows
     (lengths U(0.5, 1) × the division length, ±5° axis jitter). Rods start at 0.8 of their length and grow in 9
     steps under push-apart relaxation that also turns them, centres held inside the mask dilated by 1 µm; a pair
     that still overlaps by more than 0.02 µm loses the cell in most such overlaps. A colony that drops more than
     5 % of its cells counts as unsettled and is redrawn like any colony. Measured over ten colonies at a 50 µm
     field: 0.89–0.91 of the mask covered by cells, 0–0.2 % of cells dropped (`TestConfluent` in `tests/test_synth.py` asserts at least 0.85 and at most 5 % dropped). (The spec's
     20–200-cell division colony cannot cover more than about 0.36 of a 512² field at 160 nm, and
     division-and-push with rigid rods jammed at 0.55–0.75 of the mask, so the confluent colony is seeded as a
     lattice instead.)
   - **Height** (stage `height`, drawn only when `height_field_um` has a positive upper bound or `raised_p` > 0):
     every cell's axis sits at r + z, with z = A + h(x, y) at its centre, h a smooth random field (Gaussian
     σ = 0.3·field, max |h| = A) and A ~ U(`height_field_um`), so z ∈ [0, 2A]; focus varies over the field
     against the cells. A colony scene (p `raised_p` = 0.3) also gets one raised cluster: the share U(0.1, 0.4)
     of its cells nearest a random cell are lifted a further U(`raised_dz_um` = [1, 3]) µm. Only heights change,
     so footprints stay disjoint and labels need no occlusion rule. With both keys off no number is drawn and
     the scene is the one without them.
   - Dividing cells (p 0.2, assigned per cell after packing) get a septum: thickness × (1 −
     d·exp(−(s/0.15 µm)²)) along the axis coordinate s from mid-cell, with d ~ U(0.2, 0.8); still one
     cell. The septum shapes the optics' volume fractions only; labels and the distance target ignore it.
   - Debris (p 0.5 of scenes): Poisson(8) discs of radius U(0.1, 0.4) µm (the footprint); in the
     volume fractions each is a sphere resting on the coverslip, cut at zTop, so it reaches up to 0.8 µm;
     labelled background.
2. **Rasterisation** on a lattice of g = 2·up sub-samples per camera pixel (up = `bf_upscale`
   = 2, so g = 4; the optics pitch p/up ≤ 80 nm stays below λ/(4·n_m) for every prior draw).
   - **Labels:** a sub-sample belongs to a capsule if its centre lies within r of the segment. A
     camera pixel takes the label covering ≥ 50 % of its g² sub-samples, else background. This
     one rule is used by the generator and the evaluator alike.
   - **Distance target:** the per-instance max-normalised EDT on the sub-sample lattice,
     block-averaged to camera pixels → `dist.tif` (§6.1).
   - **Volume fractions:** a capsule lies with its axis at height r + z (z = step 1's height offset, 0 without
     the height keys); at lateral distance d from the axis it spans heights r + z ± √(r² − d²). Slices of
     `slice_um` run from 0 to zTop = max(z + 2r), the largest cell diameter in the scene when z = 0. Per slice, the
     fraction f = overlap/dz per sub-sample, box-averaged 2×2 to optics cells.
3. **Screens** (inSiliScope's contract, research-e §2 and §6). phase_k = k0·dz·f·Δn and
   atten_k = exp(−µ·dz·f/2), with:
   - cells: Δn ~ U(0.02, 0.06) × (1 + 0.05·Gaussian-filtered noise) as texture; µ (intensity
     absorption) ~ U(0, 0.1) µm⁻¹;
   - debris: Δn ~ U(0, 0.1), µ ~ U(0.2, 1.0) µm⁻¹.

   Nx×Ny come from `isc-bridge.mjs`'s `grid` op; objectZ = dz/2, and the slice count and z_top from the
   kit's own rule, never from `grid`. The canvas fills grid cells [0, cy)×[0, cx), the FFT padding lies on
   the high side (phase 0, amplitude 1) and the camera field starts at cell margin_px·up, which the kit
   checks against the grid op's `x0`/`y0` and records in `meta.json` (`grid`). The kit applies the engine's
   cosine taper to the outer half of the margin, measured from the canvas edge, because the phase-screen
   path does not. Δn and µ are drawn per cell (debris: per scene); the texture is Gaussian-filtered white
   noise of σ = 0.2 µm, scaled to unit standard deviation.
4. **Optics** (`isc-bridge.mjs`, op `bf`). The engine spec sets modality BrightField, `pixel-nm` = p, objective
   NA, condenser NA, wavelength, medium index, focus, `bf-quality` = 3 (24 Fibonacci source points),
   `bf-upscale` = 2, the margin, and Zernike aberrations (option names from the pinned module).
   Priors, drawn broad on purpose (domain randomisation, §13.10):
   - λ ~ U(500, 650) nm; NA_o ~ U(1.25, 1.49); NA_c ~ U(0.15, 0.55); n_m ~ U(1.33, 1.34);
   - focus Z (focal-plane height above the coverslip) = the median cell's mid-height (r + z) + U(`focus_offset_um`) = U(−1.0, 1.0) µm;
   - Zernike j = 5–11 each ~ N(0, `zernike_sigma_waves` = 0.03) waves. These are Noll indices
     (astigmatism ×2, coma ×2, trefoil ×2, primary spherical; defocus is the focus draw). The pinned
     module's options are `zern.0`…`zern.27` in OSA/ANSI order and in waves, so Noll 5–11 map to
     `zern.3, 5, 7, 8, 6, 9, 12` (preset `None`, `bf-aberrations=1`; `meta.json` holds both). The mapping is confirmed once (§16.3).
   - The engine's condenser source points (a Fibonacci spiral, 24 at `bf_quality` 3) are not
     centrosymmetric, so a phase cell's in-focus image lies up to 0.15 px off its footprint along +y (0.10,
     0.07 and 0.15 px at NA_c 0.15, 0.3 and 0.55; at most 0.04 px for an absorbing cell or coherent light).
     The kit accepts this and bounds it in a test; the fix is upstream (§16.3).
   - **Envelope check** (`python -m segmodel.synth.measure_real --envelope N`, writes
     `<work>/envelope/envelope.json`): N scenes drawn from these priors at 119 nm with the 8-bit export are measured like
     the real Cas12a fields (peak and minimum of the normalised isolated-edge profile, its FWHM and dark-halo width,
     noise σ and P1–P99 span as fractions of the range) and the table prints, per statistic, the real value, the
     scenes' P5–P95 and IN/OUT. It only reports: a real value outside the envelope may widen a prior (never narrow it
     or centre it on the real value), in a commit of its own.
5. **Illumination.** Expected signal λ_e = T·(1 + a·g + b·ramp)·B: g is a low-pass random field
   (Gaussian σ = 0.3·size, max |g| = 1), a ~ U(0, 0.25); the ramp is linear in a random
   direction, b ~ U(0, 0.15). The background level fills a fraction of the camera's range:
   u ~ U(0.15, 0.6) and B = u·(2^bits − 1 − offset)·g_cam. A scene with more than 0.1 % clipped
   pixels (`max_clip_frac`) is redrawn from the camera stage with a = 1, 2, … (at most 20, then the scene
   fails naming it; u and every other camera value come from the camera stream, so a redraw can lower the
   level); redraws are counted in the manifest. (Drawing B in electrons independently of the camera clipped 16 % of
   scenes and saturated the background in 14 %, technical review I20.)
6. **Camera** (`websmlm-bridge.mjs`: webSMLM's `applySimCameraNoise()`, `webSMLM.html:4834`). With
   the camera seed s: the offset map is offset + offset_std·`simNoiseGauss` from webSMLM's counter
   stream (noise seed s, frame 1); the PRNU map is 1 + prnu·`simNoiseGauss` (frame 2), multiplied
   into λ_e before the call; frame 0 is the image noise.
   - sCMOS (p 0.9): ADU = ⌊offset_map + (Poisson(λ_e) + σ_r·N(0,1))/g_cam + 0.5⌋, clipped to
     [0, 2^bits − 1], with g_cam ~ U(0.25, 2.0) e⁻/ADU and σ_r ~ U(1, 3) e⁻.
   - EMCCD (p 0.1): n = Poisson(QE·λ_e + CIC); ADU = ⌊offset_map + (Gamma(n, 1) + (σ_r/EM)·N(0,1))/g_cam + 0.5⌋,
     clipped as above, with QE 0.9, EM ~ U(10, 300), CIC 0.002. As in webSMLM the Gamma register
     has scale 1, so g_cam is the effective e⁻ per ADU after the register.
   - offset ~ U(50, 500), offset_std ~ U(0, 3); bits ∈ {16: 0.7, 12: 0.3}; PRNU ~ U(0, 1) %
     (inSiliScope notes that PRNU dominates a brightfield fixed pattern).
   - Then, with p 0.3, a "processed 8-bit" export: a linear stretch of [P0.1, P99.9] to 0–255,
     rounded (as the `procBrightfield` files), with `percentile_linear()`.
7. **Write** `image.tif`, `labels.tif`, `dist.tif` and `meta.json`, and the manifest line.

Generation cost, measured on the reference workstation with 8 workers: 8.7 scenes/s at 128 px (the smoke settings) and
0.85–0.91 scenes/s at 512 px, which puts the default 6,600 scenes at about 2 h (calculated from that
rate). `node_workers`, then `bf_quality` = 2 are the knobs. research-e's route R4 (the native
inSiliScope CLI, identical physics) is the fallback if a full dataset would take more than 4 h; it is not
built.

### 13.10 `train`

- **Model.** `SegUNet(levels, base, convs, upsample, batchnorm)`:
  - Conv2d(k3, padding 1) → BatchNorm2d → ReLU blocks; MaxPool2d(2);
    `nn.Upsample(scale_factor=2, mode='bilinear', align_corners=False)`; `torch.cat([skip, up], 1)`;
    a 1×1 head with 2 logits.
  - `to_graph()` emits §4.1 nodes with the op ids of §3.4. The default config gives 1,962,354
    parameters after BN folding.
- **Data.** Synthetic only. Scenes are pre-generated on disk and sampled with probability
  proportional to their cell count; a crop without a cell is redrawn until `fg_crop_share` (90 %)
  of crops contain one. Per crop: intensity augmentation, then normalisation (`train/norm.py`,
  pinned to the JS), then geometry: rot90 and flips, and with p 0.5 a residual scale U(0.85, 1.18)
  (image via `F.interpolate(size=…, mode='bilinear', align_corners=False, antialias=True)`,
  labels by nearest-exact (pixel-centre aligned like the bilinear image), `dist` bilinear). Gap weights are
  computed after augmentation. Where this spec gives a probability but no magnitude the kit uses:
  brightness U(−0.2, 0.2) and contrast U(0.7, 1.3) (both affine, so the percentile normalisation that
  follows cancels them), percentile endpoints jittered to U(0, 5) and U(95, 100) %, and a histogram warp
  that is a monotone five-knot map with interior knots displaced by U(−0.1, 0.1) of the range.
  `[augment] preset = "flips"` keeps only flips and rot90 (arm P3).
- **Loss.** L = L_fg + `dist_weight`·L_dist.
  - L_fg = Σ w·BCEwithLogits(z_fg, y) / Σ w, with w = 1 + `w_gap`·[background pixel with ≥ 2
    distinct instance labels in its 5×5 neighbourhood].
  - L_dist = Σ v·BCEwithLogits(z_d, t) / Σ v, with v = 1 on foreground and gap pixels,
    `dist_bg_weight` elsewhere. With `dist_loss = "smoothl1"` (arm P1) the distance term is SmoothL1 with
    beta 0.1 between the sigmoid output and t, with the same weights (beta 1 on differences within [0, 1]
    would be half the squared error).
- **Optimiser.** AdamW (lr 1e-3, wd 1e-4); 1,000-step linear warm-up, then cosine to 1e-5;
  gradient clip 1.0.
- **Mixed precision.** On CUDA: bf16 autocast if `torch.cuda.is_bf16_supported()` (the RTX 4500
  Ada supports it), else fp16 with GradScaler. Master weights stay f32.
- **Defaults for 24 GB.** batch 32, crop 256. On `torch.cuda.OutOfMemoryError`:
  - halve the batch, down to 4, scaling lr linearly;
  - then crop 256 → 192 → 128;
  - log the effective values and record them in the run.

  Windows drivers can spill to system memory instead of raising OOM. After 50 steps, if
  `torch.cuda.mem_get_info()` reports < 5 % free and the step time exceeds 3× the median of steps
  2–10, the same fallback applies with the log line
  `segmodel train: GPU memory is spilling to system memory (step time ×<k>) — lower [train] batch, or set "CUDA - Sysmem Fallback Policy" to "Prefer No Sysmem Fallback" in the NVIDIA Control Panel.`
- **Seeds.** `[run] seed` for Python, numpy and torch; each loader worker is seeded from
  (seed, worker_id, resume count). Bit-exact reproducibility is promised on CPU only.
- **Data loading.** `num_workers = -1` means min(`loader_cap`, cpu_count − 1), and an explicit `num_workers` is
  capped by `loader_cap` too (default 8); `persistent_workers`; `pin_memory` on CUDA.
- **Speed switches** (`[train]`; every default leaves the step exactly as it was). `cudnn_benchmark` turns on
  cuDNN's algorithm search; `channels_last` puts the model and every input batch in the channels-last memory
  layout; `compile` runs the training forward through `torch.compile`, which needs a Triton backend and a C
  compiler: when either is missing the run stops with a `SegmodelError` that names the backend and the remedy
  (`[train] compile=false`), never a silent fall-back to eager. The training environment on the reference workstation
  has no Triton (`requirements/train.txt` carries no triton line), so `compile` is unavailable there.
  `async_validation` is described under **Evaluation during training**, `loader_cap` under **Data loading**.
- **Measured speed** (2026-11-26; Windows 11, 24 cores, RTX 4500 Ada 24 GB, 63 GB RAM, batch 32, crop 256, bf16;
  measurements, not promises). One training alone: 9.36 steps/s. Blocking validation costs about a third of a
  30,000-step run (64 scenes through one Node bridge, about 60 s per 1,000 steps); `async_validation` took a
  2,100-step run with two validations from 5.95 to 9.25 steps/s (1.56×). Alone, `channels_last` gave 13.1 and
  `cudnn_benchmark` 9.8 steps/s, both together 13.7 (14.3 with 6 loader workers). 4 loader workers matched 8 at
  10.4 GB instead of 18.0 GB RAM per run; 2 workers were loader-bound (6.8 steps/s). Two concurrent trainings gave
  7.85 steps/s in total and three 7.68, below one alone, so trainings run one at a time. A paired quality test
  (seeds 1234–1236, 5,000 steps, the baseline against both switches) gave a mean paired difference of +0.0006 mAP
  at step 5,000 with the loss identical; same-seed pairs differ by 0.0005–0.003 mAP at step 5,000 (GPU
  non-determinism) and different seeds by up to 0.07. With other CPU work beside the trainer (synthesis, tune,
  eval) the stream reaches about 10–11.5 steps/s instead of 14.3 and a 15k-step arm takes about 28.5 minutes:
  background jobs cost it about 18 percent while they run.
- **Evaluation during training.** Every `eval_every` steps: pooled mAP (§13.13) on a fixed seeded
  subset of `eval_subset` = 64 synthetic val scenes, through the bridge's pre- and
  post-processing at fg 0.5 and h 0.2, on the BN-folded training weights: the eval path, so the
  validation mAP equals `eval`'s in float32. `best.pt` is chosen by that synthetic-val mAP (A4), and only a value
  strictly greater than the best so far replaces it, so a tie keeps the earlier step. By default the trainer
  waits for the validation. With `async_validation` the validation of each checkpoint runs in one worker thread on
  a CPU copy of the weights while training continues; at most one is in flight (the next checkpoint boundary
  waits for it), and the value for a checkpoint equals the blocking value, because the worker uses the process's
  torch thread count (CPU forward maps are not bit-identical across thread counts: 1 and 6 threads differ from
  24). The validation row of step N may therefore follow step rows N + 1…; its `step` names the checkpoint it
  scored.
- **Checkpoints.** Every `eval_every` steps: model, optimiser, scheduler, scaler, every RNG state,
  step and sampler state, and the run's resolved configuration with its hash. `--resume` continues from
  `last.pt`. `train_log.jsonl` holds one JSON object per logging step (rows beyond the restored checkpoint
  are dropped on resume). A checkpoint also carries `train_started_t`, `saved_t`, `idle_s` and, with
  `async_validation`, `validation_pending_step` (the checkpointed step whose validation is not yet committed).
- **Training log keys.** Keys are only ever added to `train_log.jsonl`; the earlier keys and their order are
  unchanged. A step row also has `wait_s` (seconds the step waited for the loader). A validation row also has `t`
  (wall clock), `val_s` (the validation's own seconds), `val_block_s` (seconds the trainer thread was blocked by
  it: `val_s` when blocking, the wait for the worker when async), `ckpt_s` (checkpoint writing since the previous
  validation row), `peak_vram_mb` (peak reserved device memory since the previous row; null on CPU),
  `other_vram_mb` (device memory in use beyond this process's allocator pool: other programs and the CUDA
  context; null on CPU), `loader_workers`, `train_started_t` and `idle_s` (seconds the run spent stopped
  between earlier stops and their resumes). A resume adds now − max(`saved_t`, the last committed validation
  row's `t`) to `idle_s`, so after a hard kill (work after the last durable timestamp is redone) the estimate can
  slightly overstate the rate; a checkpoint written before these keys leaves `idle_s` unknown, and the throughput
  numbers that need it show n/a (§13.14).
- **Resume and interrupts.** A fresh `train` refuses a run that already has checkpoints, naming
  `--resume` and a new `--set run.name=…`. `--resume` accepts only a configuration whose hash equals the
  checkpoint's apart from `train.steps` and the execution-only keys (§13.5); a larger `train.steps`
  continues with a cosine from the saved learning rate to `lr_min` over the remaining steps (no jump).
  Crop randomness is keyed by (seed, committed sample index), so on CPU a resumed run is bit-identical to an
  uninterrupted one whatever the worker prefetch. Ctrl+C, also during validation or loader start-up,
  finishes the current update, writes `last.pt` and exits 130; a validation cut short at a checkpoint
  boundary is repeated on resume, so an interrupted final step still ends with a `best.pt`. After an
  out-of-memory error or a non-finite loss the update is rolled back (model, optimiser, scaler, BatchNorm
  buffers, every RNG) and, for memory, retried with the fallback values. Every scene is checked before
  step 0, so bad data fails before the first checkpoint. The device is `[run] device`. With `async_validation`,
  Ctrl+C also waits for the validation in flight and commits it before `last.pt` is written. A pending
  validation is repeated on resume from its own `step-NNNNNN.pt` (kept out of `keep_last` pruning while it is
  pending); the best value is taken from the committed validation rows of the log (the earliest step wins a tie),
  and `best.pt` is repaired from that step's checkpoint when its own `best_val_mAP` is lower. A blocking and an
  async run resume into each other (`async_validation` is execution-only).

**Recipe evidence** (research-f1 §6, research-f2 §1–§6; PMIDs as cited there). "To tune" names
the ablation arm below that decides it.

| Choice | Ours | Evidence (source: value there) | Status |
|---|---|---|---|
| Training data | 100 % synthetic, physics-based | SyMBac (36447211): 100 % synthetic, 5,000 images per 2D model, reaches or beats human-trained models; BCM3D 2.0 (36529755): simulation-only training | supported |
| Output and post-processing | foreground + per-instance max-normalised distance; seeded watershed | BCM3D 2.0: distance normalised to the cell maximum + seeded watershed; Scherr 2020 (33290432) distance maps; Naylor 2019; MM3 (38634855) recommends centre-based targets + watershed | supported |
| Ground truth | true footprint at ≥ 50 % coverage of a 4× lattice; distance on the lattice, block-averaged | SyMBac: masks from the render before the PSF at ~3×; research-f1 §4 | supported |
| Touching masks | allowed, no forced gap | SyMBac (Omnipose variant); MM3 | supported |
| Architecture | U-Net D 4, c0 16, 1.96 M parameters, receptive field 200 px | DeLTA 2.0 (35041653) slim [16..256] ≈ 1.94 M; BCM3D 2.0: depth 2 / 32 features, "increasing depth or initial features didn't produce superior results" | to tune: P2 |
| Pixel size | scenes rendered across LogU(65, 160) nm; residual scale U(0.85, 1.18), p 0.5 | Cellpose 3 (39939718): undersampling halves AP; SyMBac Table 2: mixed sizes generalise; research-f2 §6 | supported (range chosen, A2) |
| Normalisation | percentile 1/99, clip [−1, 2] | Omnipose (36253643) moved to 0.01/99.99 after 1/99 clipped sparse fields | to tune: P5 |
| Loss | BCE fg with gap weight 10 + BCE distance | U-Net w0 = 10 (UNVERIFIED, research-f2 §8); Caicedo 2019 (31313519) ×10 boundary class; StarDist distance BCE | to tune: P1 |
| Augmentation | flips, rot90; gamma, brightness, contrast, percentile jitter, illumination, histogram warp, blur, noise, requantisation; no elastic | Omnipose: intensity, noise, gamma, clipping, magnification, bit depth; SyMBac: rotations and flips only (warps corrupt the image-object relation); Caicedo: elastic no gain. Effect sizes for bacteria unpublished | to tune: P3 |
| Domain randomisation | broad priors (§13.9.3) | SyMBac: ±5 % around one fitted point; Hickl 2025 (40184377): a SyMBac model over-segments elsewhere; no paper measures breadth | to tune: P3 (A0 arm) |
| Crop and batch | 256 × 32 | Cellpose/Omnipose 224; StarDist, Scherr, MiSiC 256 | supported |
| Optimiser and schedule | AdamW 1e-3, wd 1e-4, 1 k warm-up, cosine to 1e-5, clip 1.0 | Cellpose 3: AdamW peak 1e-3–5e-3 with warm-up; StarDist 3e-4; Scherr ~8e-4 (UNVERIFIED) | supported |
| Length | 30 k steps (0.96 M crops); 60 k only if synthetic-val mAP still rises at 30 k | Cellpose from scratch ≈ 34 k steps at batch 8 (calculated); DeLTA 2.0 180 k at batch 1–2 | supported |
| Sampling | scenes ∝ cell count; ≥ 90 % crops with cells | SyMBac: performance scales with cell count, not image count; StarDist `foreground_only` 0.9 | supported |
| Checkpoint and thresholds | synthetic val (mAP; fg × hMin grid) | SyMBac: threshold by Jaccard on independent synthetic data | supported |
| Inference | exact-halo tiling, no test-time augmentation | research-d §2.7 | supported |

**Ablation grid** (Phase 3; research-f2 §7 protocol, shortened to fit a day on the 24 GB GPU).
Each arm is a config overlay in `config/ablations/`, run with `all --from train --to eval`. One
factor at a time from the default, every arm of one comparison with the same speed switches (`channels_last` and
`cudnn_benchmark` are in the hash and can move a number; a run trained without them is a baseline run, not an
arm); screening at 15 k steps with one seed; an arm wins if its synthetic-val mAP is ≥ 0.02 higher (the best cell of the run's `tune.json` grid over all synthetic val
scenes, read with `report --compare`). Cas12a agreement is recorded for every arm but decides
nothing (it is test data, A4); an augmentation arm that ties on synthetic val is left to the
maintainers.

| Arm | Factor | Variants beyond the default |
|---|---|---|
| P1 | loss | `w_gap` 0; distance SmoothL1 on the sigmoid |
| P2 | architecture | D 3, c0 24 (1.10 M); D 3, c0 16 (0.49 M) |
| P3 | augmentation | flips and rot90 only (SyMBac style) |
| P5 | normalisation | 0.01/99.99 |
| G0 | generator | the spec-only generator: `confluent_p` 0, no height field, no raised cluster |
| G1 | generator | the confluent change alone: `confluent_p` at its default, no height field, no raised cluster |
| A1 | appearance | focus offset U(0, 1) µm (only at or above the median cell's mid-height) |
| F | finalists | the best two configurations × 3 seeds × 30 k steps |

That is 7 screening runs (about 15 min each by research-f2's estimate) and 6 finalist runs
(about 30 min), on one synthetic dataset; G0, G1 and A1 add three more runs, each on its own synthetic
dataset. research-f1's 17 generator arms and research-f2's P4,
P6 and P7 are not run in v1: A2 settles pixel-size handling, and the others need real labelled
data to be decisive.

G0, G1 and A1 change the generator: each is reported on its own synthetic val set and labelled a Cas12a
diagnostic, and nothing is decided from them automatically (each val set comes from its own generator and
Cas12a is test data); the generator defaults rest on the physics and a project decision. The shipped model is
the finalist run with the highest synthetic-val mAP (its best `tune.json` cell), with mean ± sd over its
configuration's three seeds beside it. "Still rises at 30 k" means that the best validation lies in the last
5 k steps and beats the 25 k value by ≥ 0.005; training then continues with
`train --resume --set train.steps=60000`.

Phase 3 ran the grid on the reference workstation (a 15 k-step arm took 23 to 34 minutes, a 30 k-step finalist 41 to 50 minutes
with the speed switches). Its results, and the shipped model (the `p1-wgap0` finalist of seed 1236), are in §13.10 and in the run's report.

### 13.11 `tune` (validation data only)

1. Load `best.pt` in eval mode. Fold every BN into its conv:
   - w′ = w·γ/sqrt(var + ε);
   - b′ = (b − mean)·γ/sqrt(var + ε) + β.

   Verify folded against unfolded on 4 random 256² inputs to ≤ 1e-5·(1 + |ref|). The check runs both forwards
   (the unfolded reference and the folded weights) in float64, on copies of the model and of the stored float32
   folded weights, so it verifies the fold and not float32 accumulation: the folded weights keep their stored
   float32 rounding, the tolerance stays 1e-5, and the deployed model is not modified.
2. Refuse any module outside: Conv2d (k ∈ {1,3}, stride 1, dilation 1, groups 1, zeros padding
   (k−1)/2, bias), folded BatchNorm2d, ReLU, MaxPool2d(2,2), Upsample(×2, nearest or bilinear with
   align_corners=False), Identity, and Dropout (removed).
3. Cast the weights to `dtype`: F16 by default (a tensor with any |w| > 65,504 after folding is
   kept F32, logged), or I8 symmetric per output channel with s = max|w|/127. Biases stay F32.
   The dequantised weights form the **deployed** model, saved as `deployed.pt`; every later step
   uses only it.
4. Proxy check (`proxy32.py`, numpy direct convolution in f32 with a fixed (ci, ky, kx) order)
   against torch on the self-test input and 2 synthetic val scenes. Refuse unless p99 ≤
   tolerance/3 and max ≤ tolerance/2; record both in `metrics.quantisation` (`proxy_p99_abs`,
   `proxy_max_abs`).
5. Post-processing defaults: the grid `post_grid_fg` × `post_grid_h` maximising pooled mAP on all
   synthetic val scenes.
6. OOD reference and threshold (§11.2.5): window features from the deployed model's FEAT through
   `segOodWindows` and scores from `segOodScore`, both called through `websmlm-bridge.mjs`.

All of it goes into `tune.json`; `tune` also writes `deployed.pt` (stored and dequantised weights, config,
graph) and `ood.npz`. It reads `[tune]`, `[ood]`, `[eval]` and `[export]` (the quantisation and parity
settings), so changing `export.dtype` makes it and everything after it out of date. The OOD reference is
drawn from a seeded subset of train scenes that gives at least 4 × `n_reference` candidate windows (`tune`
refuses fewer), by seeded farthest-point sampling in the standardised space, and is stored F16 for F16
weights and F32 otherwise. `post.grid` holds the rows `[fg, h, mAP]` that §13.10's screening reads.

`[tune] workers` (default 1, execution-only) spreads the val scenes over processes. With 1, every forward map and
grid cell is made in this process. With N > 1 (at most one per scene), N spawned processes each start their own
Node bridge and own the val scenes whose index is r mod N; each makes its scenes' forward maps once and then, for
every grid cell, their metric rows and OOD scores, which the main process merges in scene order, so `tune.json`
is byte-identical for any N (`tools/segmodel/tests/test_tune_parallel.py` compares 3 workers with the serial run). A worker uses
the parent's torch thread count, because forward maps are not bit-identical across thread counts (1 and 6
threads differ from 24). The self-test, the proxy checks and the OOD reference stay on the main process, which
the workers' forward maps overlap. A worker needed about 0.9 GB working set and about 2.9 GB commit (measured
2026-11-26), so memory limits N before the cores do. A worker that fails or exits is named in a `SegmodelError`,
and no worker outlives `tune`. Measured 2026-11-26 under load: 45.6 min with 4 workers against 109.7 min serial.

### 13.12 `export`

`export` never scores anything; its metrics come from `eval`.
1. Load `deployed.pt`, `tune.json` and the eval results.
2. Self-test: a seeded synthetic 64² image, normalised; torch CPU f32 output after output
   activations.
3. `training_data.sha256` = SHA-256 of the sorted lines `<split> <index> <image sha256> <labels sha256>`
   of every synthetic train and val scene in the manifest, plus a line `synth <synth hash>`, each line
   LF-terminated.
4. Write the file with the two-pass writer. Re-read it with the kit's pure-Python reader *and*
   `safetensors`, and verify both hashes and the manifest.
5. `parity-cases.safetensors` holds six cases:
   - two synth-test scenes (512²);
   - the Cas12a targeting field at 119 nm/px (inside the range: native resolution);
   - one synth-test scene declared at 250 nm/px (resampled ×1.5625 up);
   - one declared at 40 nm/px (resampled ×0.615 down);
   - one 1536×1024 scene rendered with `size_px` overridden (forces GPU tiling at the default
     limits).

   Per case: raw `F32` input, `pxnm` (in the case metadata), expected `fg`/`dist` (native grid),
   `labels` (I32), window features and `ood_score`. The expected values come from the torch CPU f32
   forward (`eval/pipeline.py`) with pre- and post-processing through the bridge.

`export` computes the graph's `macPerPx` in Python with the runtime's formula and refuses a model above
1e6 (R13c), so the kit never writes a file the runtime refuses. It refuses a `tune` whose dtype differs from
`[export] dtype` (naming `tune`), and validates every saved result JSON (`eval.results.validate`) before it
reads a metric. The Cas12a case is made only when `cas12a-targeting` is in `[data] test_sets`, so the smoke run
has five cases (its large case is 3×2 `size_px`, 384×256 there, 1536×1024 by default). The files land in
`runs/<id>/export/`. `metrics.quantisation.delta_mAP_synth_test` is the deployed model's synth-test mAP minus
the unfolded float32 `best.pt`'s, so the sign shows a quantisation loss directly.

### 13.13 `eval`, `baseline` and `downstream`: exact definitions (`eval/metrics.py`)

Inputs: GT labels G and predicted labels P (integer, 0 = background) on the same native grid, and
the pixel size p (nm). Both are relabelled to consecutive ids. Edge-touching cells are included.

| Metric | Definition |
|---|---|
| Overlap table | Over overlapping pairs only (sparse): inter_ij = \|G_i ∩ P_j\|; IoU_ij = inter/(\|G_i\| + \|P_j\| − inter). |
| Matching at t | Thresholds t ∈ {0.50, 0.55, …, 0.95} (10 values; t < 0.5 is not supported). Candidates: pairs with IoU ≥ t. One-to-one greedy by descending IoU (ties: lower G id, then lower P id). For t ≥ 0.5 this equals Hungarian matching, because pairs with IoU > 0.5 are disjoint. |
| TP, FP, FN | TP = matched pairs; FP = n_P − TP; FN = n_G − TP. |
| AP_t | TP/(TP+FP+FN) (Cellpose "AP", StarDist "accuracy"). 1 if both images are empty. |
| mAP | Mean of AP_t over the 10 thresholds. **Headline = pooled**: TP, FP and FN summed over the set's images per t. The per-image mean is also reported. |
| F1@0.5 | 2TP/(2TP+FP+FN) at t = 0.5, pooled, plus precision TP/(TP+FP) and recall TP/(TP+FN). |
| Merge | A prediction P_j for which ≥ 2 GT cells satisfy inter_ij/\|G_i\| ≥ 0.5. Reported: `merges` (count of such P_j), `merged_gt` (GT cells involved), `merges_per_100` = 100·merges/n_G. |
| Split | A GT cell G_i for which ≥ 2 predictions satisfy inter_ij/\|P_j\| ≥ 0.5. Reported: `splits`, `split_fragments`, `splits_per_100` = 100·splits/n_G. Independent of the TP accounting. |
| Boundary HD95 | For each pair matched at t = 0.5: B(X) = pixels of X with a 4-neighbour outside X or outside the image. d_G→P(q) = the Euclidean distance (pixel centres) from q ∈ B(G) to the nearest pixel of B(P), via `distance_transform_edt(~B(P))`; likewise d_P→G. HD95 = max(P95(d_G→P), P95(d_P→G)) (linear percentile). Reported: median and mean over pairs, in px and nm. |
| Width error | width(X) = the maximum inscribed diameter in px: the maximum of `distance_transform_edt` over X's bounding box upsampled 2× by nearest neighbour and padded by one background pixel, read in fine pixels. Exact for straight axis-aligned rods of either parity (w rows give w; the plain 2·max(EDT) − 1 reads even widths 1 px low); within 0.25 px for rods rotated 30°; a capsule's caps do not bias it. Δw = width(P_j) − width(G_i) per pair matched at 0.5. Reported: median Δw, median \|Δw\|, in px and nm. |
| Foreground IoU | \|G>0 ∩ P>0\| / \|G>0 ∪ P>0\| (1 if both empty). |
| Count error | (n_P − n_G)/n_G; `null` when n_G = 0. |
| Kind | `accuracy` iff the labels are human or synthetic true geometry (`labels_kind` starting `human:` or `synthetic:`; an unknown kind is scored as agreement); `agreement` otherwise. The Cas12a masks come from the lab's Fiji watershed macro, so scores against them are "agreement with Fiji watershed" and never appear in accuracy tables. |
| Cas12a area gate | Before any Cas12a score, G is the Fiji mask restricted to regions of 50–500 px (n_G = 175 targeting, 328 scrambled; §13.6), and every method's P is restricted the same way (instances outside [50, 500] px set to 0). Without the gate, the Fiji mask's labelled background regions (up to 9,487 px) would count as missed cells for every method. |
| Convention k (P2-1) | Cas12a only. The Fiji masks draw cells wider than the generator's width prior, so the predictions are also scored in the reference's drawing convention: k = max(0, round((w_ref − w_prior)/2)) px, with w_ref the median width (the Width error definition above) of the gated reference instances and w_prior = `[synth] width_um[0]` × 1000 / pixel size (nm); `round` is Python's (ties to even). k is fixed a priori from the reference width and the config prior before any prediction exists and is never tuned on a score. Every method's raw prediction is expanded by k px (each unlabelled pixel within Euclidean distance k takes its nearest instance) and then area-gated; the result is the `agreement_matched` block, which records k. The plain block (no expansion) stays the headline. On the two pinned fields k = 1 (median widths 8.602 and 8.485 px against the prior 7.143 px at 119 nm). |
| Cas12a diagnostics | Reported beside the Cas12a scores, labelled diagnostics, and never used to select a checkpoint, a method or a default: `c5_tight_mAP` (mAP of the prediction against the tighter, Otsu-bright reference of Task S's C5 control) and `unlit_ref_share` (the share of gated reference cells with less than 10 % of their pixels predicted as foreground, counted on the ungated raw prediction, before the convention expansion and the area gate; `n_unlit` of `n_ref`). |

- **Thresholds.** The list is `[eval] thresholds` (`start:step:stop`, default `0.50:0.05:0.95`) under one rule,
  `config.thresholds_ok` (public; the configuration check and `eval.thresholds_for` both call it): all three
  numbers finite, start exactly 0.50, start ≤ stop ≤ 1, step > 0 and at most `MAX_THRESHOLDS` = 100 values. A
  value that breaks the rule, an overflowing count included, is a configuration error.
- **Mixed pixel sizes.** HD95 and the width error are converted to nm per image with that image's pixel
  size before pooling (a synthetic set spans 65–160 nm), and the nm means and medians pool those values.
- **Result JSON** (`results.py`, one file per method × set): `{method, set, kind, labels,
  thresholds, pooled:{tp[],fp[],fn[],ap[],mAP,F1_50,precision_50,recall_50},
  per_image_mean:{ap[],mAP,F1_50}, split_merge:{…}, boundary:{hd95_px_median, hd95_px_mean,
  hd95_nm_median, n_pairs}, width:{err_px_median, abs_err_px_median, err_nm_median, n_pairs},
  foreground_iou, count_error, ood:{flag_rate, scores[]}, images:[{id, n_gt, n_pred, ap[], mAP,
  F1_50, …}]}`.
- **Methods** (`eval` writes the model; `baseline` the others). Everything tuned is tuned on
  synthetic val; nothing is tuned on a test set.
  - `model:<id>-<version>`: the deployed model at the `tune` defaults; torch forward on CUDA with
    TF32 disabled; pre- and post-processing through the bridge. `eval` also scores the unfolded
    f32 `best.pt` (the actual unfolded model with a feature hook, through the same bridge path) on
    synth-test for `metrics.quantisation.delta_mAP_synth_test`.
  - `watershed:default`: `hWatershedLabels` through the bridge on the raw image with webSMLM's
    source defaults (H = 10 % of the range, threshold = minimum, flooding 100, invert off).
  - `watershed:tuned`: a grid on synthetic val: H ∈ {2.5, 5, 10, 20} % of the range; threshold
    ∈ {min, P10, P30}; invert ∈ {off, on}.
  - `omnipose:default` and `omnipose:tuned`: §13.3. `baseline` writes only under `runs/<id>/baseline/`,
    Omnipose's tracking artifacts included.
- **OOD.** `eval` also scores every gate-6 class of §11.2.6 and writes their flag rates to `eval/ood.json`,
  with an explicit reason for a class it could not score (never an invented rate).
- **Gate 5 (`downstream`).** For each Cas12a field and each mask source (the model,
  `omnipose:tuned`, and the Fiji-watershed mask), the webSMLM CLI runs headless `sptTrack` on the
  field's two localisation CSVs with `--segmentation <mask.tif>` and the tracker parameters
  `SPTPALM_PARAMETERS` of `tests/lib/datasets.mjs` (pxnm 119, frame time 0.01 s, localisation
  error 35 nm, search range 800 nm, memory 0, minimum track length 2) and **Min./Max. cell area**
  (`segAreaMin`/`segAreaMax`, px) = 50/500, sptPALM-Python's cell gate. Only the mask varies. The
  Fiji run is the reference. Per method: cells matched one-to-one at IoU ≥ 0.5 against the gated
  Fiji mask; assignment agreement = the fraction of localisations that fall in a matched pair of cells,
  or in background in both; per-cell D = the median per-track `D_coeff` of the cell's tracks (read from
  `spt_tracks.ndjson`, written by the CLI's `--exportTrackData` and joined on `track_id`/`cell_id`:
  `result.csv` cannot be used, because the CLI drops its whole `D_coeff` column when any localisation has no
  finite D), compared as
  the median of |D − D_ref|/D_ref over matched cells with ≥ 10 tracks in both. Result
  `{set, method, reference:"fiji-watershed", n_locs, assignment_agreement, n_cells_matched,
  d_rel_err_median, n_cells_d_compared, n_cells_d_undefined, per_cell:[…]}`. `d_rel_err_median` is null
  when the reference's median D ≤ 0 (the cell counts in `n_cells_d_undefined`). Each CSV part is tracked
  separately, the tracks of a cell are pooled and rows are joined on (frame, x, y); the mask is read in its
  own camera-pixel grid (not stretched to the CSV's bounds), and localisations outside it are background in
  both runs. A skipped set or method (`--no-baseline`, absent masks) is recorded in `downstream/summary.json`,
  and a run that skipped everything writes no marker. Report-only in v1; the maintainers set targets later (§16.3).

**Provisional v1 targets** (they may be revised at the Phase 3 checkpoint):
- on synth-test: F1@0.5 ≥ 0.90; merges + splits ≤ 3 per 100 cells; median |Δw| ≤ 1 px;
  mAP ≥ `watershed:tuned` + 0.10 and ≥ `omnipose:tuned` − 0.05;
- on Cas12a: agreement with Fiji watershed reported for the model, `watershed:tuned` and Omnipose,
  with no target (the Fiji masks are not ground truth);
- gate 4 deferred until blind human annotations exist; gate 5 report-only; gate 6 as in §11.2.6.

### 13.14 `report`

`runs/<id>/report.html` is one self-contained file ≤ 25 MB with no external URLs except citation
links. It has inline SVG charts from `report/svg.py` and base64 PNG thumbnails from the stdlib
`report/png.py` (≤ 512 px, ≤ 48 images). Sections:
1. Run config and environment (GPU, VRAM, torch, CUDA, Node).
2. Data: the synthetic manifest summary (seeds, versions, hashes, rejections) and the real test
   sets with licence, allowed use, counts and pixel sizes.
3. The split table and the leakage-check result.
4. Sample grids: synthetic scenes across the pixel-size range with label overlays; the Cas12a
   fields.
5. Training curves (loss terms, lr, synthetic-val mAP).
6. Training throughput: wall steps/s (the steps up to the last validated step over the wall time from the
   recorded training start to the last validation row, minus `val_block_s`, `ckpt_s` and `idle_s`), compute step
   mean, p50 and p95, the loader wait's share of step time, validation seconds and their share of the wall (as
   percent), peak reserved VRAM, loader workers, and the concurrent runs (other runs whose interval from training
   start to last validation overlaps this run's; peers without timestamps counted separately). Every input the
   log lacks shows n/a.
7. Metrics tables per set for the model, watershed default/tuned and Omnipose default/tuned, with
   accuracy (synth-test) and agreement (Cas12a) in separate sections.
8. Per-image predictions with TP (green), FP (magenta) and FN (red) outlines.
9. OOD score histograms with the threshold and every gate-6 class, under the line
   `!!! Gate 6 at risk: the OOD reference and threshold come from synthetic scenes only.`
10. The post-processing grid heat map.
11. Gate 5 (downstream) tables.
12. Check (parity) results.
13. The exported file's header summary.

Every section is always written; an input that is missing shows "not run" with the reason. The prediction
outlines are the model's only (no Omnipose mask is embedded), a run's synthetic data are found by the same
content hash `eval` uses, and a report above 25 MB fails naming its largest section.

`report --compare RUN …` (several runs, no `--run`) writes `runs/compare-<yyyymmdd-hhmm>.json` and `.html`.
Per run: the resolved differences from the defaults, training seed and steps, `train_log_last_val_mAP`
(training's last validation score, on its 64-scene subset), `tune_best_val_mAP` (the best cell of
`tune.json`'s grid over all synthetic val scenes, the number §13.10's screening decides on), synth-test mAP,
F1@0.5 and merges plus splits per 100, the Cas12a plain and convention-matched agreement, and every OOD
class's flag rate, plus the section 6 numbers as `throughput_*` keys (shares as fractions, null where an input is
missing). Runs are grouped by the hash of their configuration without `run.seed`, `run.name` and
the execution-only keys, so training seeds replicate while another synthetic seed or dataset setting is
another group; each group shows mean ± sd (n) (sample sd, null for one run).

### 13.15 `check`

Runs `node tests/cpu/test-segmodel-parity.mjs --model <abs> --cases <abs> --json <run>/check.json [--headless]`
from the repository root, after the bridge contract test (§13.9.1). The test loads the file
through the real **Load model** path. For every case it compares, on the CPU and, when WebGPU is
available, the GPU (§4.6):
- gate 2a: maps, window features and OOD score;
- gate 2b: the browser's `segPostDistanceWatershed` on the case's own maps equals the case labels;
- gate 2c: the browser's end-to-end labels against the case labels.

Any failure makes `check` exit 1 with `N of M parity rows failed (exit code c)` (the Node exit code is in
the message), with the per-case table in `check.json` and the report. `check.json` is the parity test's table
plus `contract` (the bridge contract's result); `check` removes the old file first, and a failed contract
writes `{pass: false, contract, rows: []}`. `[check] headless` (or `--headless`) runs the browser invisibly.
`[check] gpu` is `auto` (the test decides), `off` (`--no-gpu`: no WebGPU probe or device, Use GPU unticked, CPU
rows only, and the test fails if the page opened WebGPU anyway) or `on` (also fails when no GPU row ran).
Both keys are execution-only (§13.5), so `check --run <id> --set check.headless=false --set check.gpu=on`
(or `all --run <id> --force check`, with `--no-baseline` added for a run made with it) re-checks a finished
run; `all --run <id> --set check.gpu=on` (again with `--no-baseline` for such a run, or `all` also runs the
baseline step) only stores the setting and does not run `check`, because `check` stays up to date.

---------------------------------------------------------------------------------------------------

## 14. Test plan

Browser tests use `tests/lib/launch.mjs`. It gains `launchPage({headless, args})` and the
environment variable `WEBSMLM_TEST_WEBGPU=swiftshader`, which adds `--enable-unsafe-webgpu
--enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader
--disable-vulkan-surface` for a machine without a GPU. On the reference workstation the tests use the real
GPU; on a CI-style Linux machine without a display, run them as
`WEBSMLM_TEST_WEBGPU=swiftshader xvfb-run -a node <test>`. GPU tests print a skip, with the
reason, when `checkGpu()` reports no WebGPU. They write results with `writeResults()` and add
package scripts named as below.

The committed fixtures live in `tests/fixtures/segmodel/` (≤ 300 KB in total) and are made by
`segmodel.py fixtures`:
- **A** `tiny-d2-bilinear-f16`: D = 2, c0 = 4, n = 2, bilinear, F16, two sigmoid outputs, C = 16
  OOD, 32² self-test.
- **B** `tiny-d3-nearest-i8`: D = 3, c0 = 6, n = 1, nearest, I8 with scales, plus a third
  `aux` output with act `none`, and different post-processing defaults. This is gate 3.
- **F** `tiny-flow-d2`: D = 2, c0 = 4, n = 2, bilinear, F16, the four outputs `foreground`, `distance`, `flow_y`, `flow_x`, the
  post-processing `flow-tracking`; its cases hold the flow maps too.

**Phase 1** makes them with seeded-init weights, so the runtime does not wait for the kit. The
minimum kit for that is: `segmodel.py` with `setup` (training env) and `fixtures`; the writer and
reader; `SegUNet`/`to_graph`; `fold.py`, `graph.py` and `selftest.py`; `cases.py`; and the
bridge with its webSMLM functions only. A sanity check keeps the cases meaningful: the head's
weights are scaled so each output's logits on the first case have standard deviation 3 (few
pixels near any threshold); `fg_threshold` is the median of that case's foreground map; every
case must give 2–10,000 cells and non-constant maps; and the OOD threshold is set to the
geometric mean of the two OOD cases' scores, so one lies below it and one above. `fixtures
--bench` writes a seeded-init file with the v1 topology into `temp/` (not committed) for the
latency bench. **Phase 2** regenerated A and B with `fixtures --trained`: eight fixed 64² generator scenes
(it needs Node and the vendor module), batch 4, 300 CPU updates with a 30-step warm-up and two loader workers,
then the same post-training rules (centred head scaling, median foreground threshold, geometric-mean OOD
threshold), names and checks. Two runs give identical bytes (286,452 bytes for the three fixtures); the headers say "trained
300 steps on synthetic scenes", and their provenance hashes the generated array bytes (a fixture's scenes have
no on-disk manifest). The command is `python tools/segmodel/segmodel.py fixtures --trained --out
tests/fixtures/segmodel`; no browser test pins a file hash, and the UI test pins the citation line.

Each fixture has a `*.cases.safetensors` file: inputs inside the pixel-size range (native) and
outside it (resampled), maps, labels, window features, OOD scores, and independent reference
values: percentiles from `np.percentile` on float64 and resamples from
`torch.nn.functional.interpolate(size=…, antialias=True)`.

| File | Asserts | Tolerance | run-suite |
|---|---|---|---|
| `tests/io/test-segmodel-format.mjs` (`io:test:segmodel-format`) | Sniff false on TIFF LE/BE, BigTIFF, ND2, FITS, JSON and CSV bytes. Fixtures A/B parse. Every R0–R14 refusal and R13c: a variant written by `tests/lib/segmodel-fixture.mjs` (Node writer with `node:crypto` SHA-256) yields the exact message prefix; R0 through a test-only size-cap override instead of a 256 MiB Blob. A BF16 tensor is refused (R11). Header strings with a control character or `!!!` are refused (R6). Manifest swap of two same-shape tensors detected. Misaligned tensor read. F16 table equals the `Float16Array` path. I8 decode. | exact | yes |
| `tests/cpu/test-segmodel-conv-exact.mjs` (`cpu:test:segmodel-conv-exact`) | Register-tiled conv = naive for every conv shape of the model (the v1 topology, or a file's header with `--model`) at the CPU tile `segPickWorkers` picks for 4 workers at 2048², at the 256² tile of a 244×242 field and at odd sizes; once without scratch and once with a NaN-filled scratch of the tile's arena size; the 256² tile and odd sizes also into f64 destinations; odd channel counts. Upsample = its per-pixel formula at the model's shapes and odd sizes, both modes. Arena: at the CPU tile the bytes equal the §4.5 formula; a wider model (T-ref D 1, c0 128) gets the larger scratch and its forward pass allocates none (a control with the formula's scratch must allocate). | bit-exact; arena bytes exact | yes |
| `tests/cpu/test-segmodel-cpu.mjs` (`cpu:test:segmodel-cpu`) | Naive = register-tiled conv. Upsample docstring known answers. Maxpool. `segTileHalo` = the formula for D = 3..5, n = 1..3, both modes, and = the forward dependency propagation for D = 2..5; the v1 topology's feature op gives 64 px. R9 rules 8–11 refuse their violations. Buffer plan for T-ref: 2 scratch slots plus FEAT; arena(E) includes the CPU scratch, and v1 gets E = 608 at 192 MiB. Tiled = untiled with forced small tiles (maps, feature map, window features). Worker = main thread. The worker pool exists (page served over http). Fixture A/B self-tests. Percentiles = the numpy float64 values exactly; resample = torch ≤ 1e-6. Gate 2b: `segPostDistanceWatershed` on the cases' maps = the case labels. Fixture B runs with no code path specific to it. | bit-exact; self-test ≤ 1e-4 | yes |
| `tests/gpu/test-segmodel-gpu.mjs` (`gpu:test:segmodel-gpu`) | GPU vs CPU maps and window features on fixtures A/B and a 512² input. GPU tiled = untiled. Small-limit run: `limitsOverride {maxStorageBufferBindingSize: 4 MiB, maxBufferSize: 8 MiB}`, `arenaBytes 16 MiB` → ≥ 4 tiles, identical to untiled. `wg2D [8,8]` variant. `shouldStop` mid-run → `{cancelled:true}`. Last, in its own page (the engine stays disabled after it): device loss simulated between tiles (test hook sets `engine.available=false`) → CPU fallback equals CPU. | §4.6 | yes (skips without WebGPU) |
| `tests/cpu/test-segmodel-ui.mjs` (`cpu:test:segmodel-ui`) | segMethod lists Watershed plus the disabled placeholder, then a named entry after load, with the placeholder gone. Load model is enabled only with Apply. Load data routes a model with the movie and `lastResult` intact. Row visibility per method. `clearSegmentationForNewData` keeps models. Imported mask then a control change regenerates. A threshold change and an in-range Pixel size change do not re-run the network (forward counter). The `loadSegModel("name")` terminal shadow. `logCmd` lines, including the `selectSegMethod(...)` form. A recalled `selectSegMethod('model:<unknown>')`, and a `segMethod` value of `''`, refuse instead of running watershed. After Load model, a recalled `analyze({...})` still loads the movie. A settings JSON with an unknown model key → the §6.4 message and Watershed kept. Pixel size inside the range: no line; outside: the info line and a resampled run; beyond 4×: the refusal. OOD line for the above-threshold case and none for the below one. Show image/opacity unchanged. LRU eviction at 5 models. | exact strings | yes |
| `tests/cpu/test-segmodel-headless.mjs` (`cpu:test:segmodel-headless`) | `analyze({file, segmentationModel, segmentationSource, sptTrack})` labels = the interactive run. The three throws of §9. A CLI run with `--segmentationModel --segmentationSource --out` writes `segmentation.tif` (record kind `segtif`) equal to `result.segmentation.labels`. | exact | yes |
| `tests/livestream/test-segmodel-livestream.mjs` (`livestream:test:segmodel`) | During a session, `pushSourceImage` segments exactly once and chunks never segment. Two sources pushed back to back → only the second commits. A size mismatch is refused; a source pushed before the first chunk is checked at the first chunk. A Blob without a name is accepted as `live-source.tif`. | exact | yes |
| `tests/cpu/test-segmodel-live.mjs` (`cpu:test:segmodel-live`) and `tests/io/test-live-mothermachine.mjs` (`io:test:live-mothermachine`) | The live tests of §8.6. The first, on a synthetic movie from the fixtures: key sensitivity, LRU order and byte budget; a live frame's labels equal the one-shot path's (first, middle and last frame, CPU and, with WebGPU, GPU); a threshold or seed-dynamics edit from the cache runs no network and equals a fresh run; prefetch and on-demand frames agree and prefetch runs no post-processing; scrubbing back to a cached frame runs no network; the four refusals; a source or mask load, and a live-streaming session arming, switch the source back; the mask only over the frame `showFrame()` drew; a stopped run is retried once; the OOD log once per key and the status flag per frame; load, rotate and crop clear the cache; the detect/fit pool is never created. The second runs a private per-frame set (175 frames of 39×337) through the real file input and the same path: fixture A live on the CPU and, with WebGPU, the GPU (equal labels), then R_v1 (the out-of-range line once and the flag on each flagged frame, no main-thread task of 150 ms or more, live and cache-hit labels equal `segmentWithModelCore()`'s). | exact | yes; the second skips with a named reason when the private set or R_v1 is absent |
| `tests/cpu/test-segmodel-parity.mjs` (`cpu:test:segmodel-parity`) | §13.15. Without arguments it runs on fixtures A/B. | §4.6 | yes (fixture mode) |
| `tests/gpu/bench-segmodel.mjs` (`gpu:bench:segmodel`) | §12 latencies: source-load trigger, cache bypassed, network and post-processing timed separately, real paints, CPU workers/main/GPU, adapter info. `--full` adds 2048². | report | yes (bounded) |
| `tools/segmodel/tests/test_registry.py` | Schema; licence acceptance (refused without the flag non-interactively; record written; re-ask on change); a train allowlist violation is refused; `websmlm-dataset` delegation names (`cas12a-segmentation`). | — | kit |
| `…/test_download.py` | Fixture HTTP server (`ThreadingHTTPServer` with Range): resume, size and sha mismatch → `.bad`, failure summary non-zero, `--allow-missing`. | — | kit |
| `…/test_env.py` | `nvidia-smi` outputs (none, CUDA 12.6, 13.2, 13.4) → `cpu`, `cpu`, `cu132`, `cu134`; Python discovery on Windows (mocked `py` and `uv`); requirement files contain no torch, torchvision, `nvidia-*` or `triton` line; `cellpose_omni` is not importable in the training env. | — | kit |
| `…/test_paths.py` | `safe_component` refusals (reserved characters and names, trailing dot or space), `check_len`, `slug`. | exact | kit |
| `…/test_prepare.py` | Seed-range splits are deterministic; leakage hits (real set in train, equal seeds, equal hash, near-duplicate); real sets never in train or val. | — | kit |
| `…/test_bridge.py` (exists for `hWatershedLabels` and the camera chain) | The §13.9.1 contract test for both bridges; framing round trip of every dtype; `segPostDistanceWatershed` and `segResample` called through the bridge equal the browser's on the fixture cases. | exact | kit |
| `…/test_synth.py` | Capsule area = πr² + 2r·(L−2r) ±1 % at generic angles (1.7 % at exactly 45°); over 40 shifts of ±1 px the centroid error has slope ≤ 0.05, mean ≤ 0.05 px and each ≤ 0.15 px (the camera label is a binary 50 % decision); labels disjoint; an isolated cell's contrast centroid lies within 0.1 px of its mask centroid in focus; a pure-phase cell has low contrast in focus and opposite contrast signs at ±z; sCMOS temporal variance on a flat offset map = (λ + σ_r²)/g² + 1/12 (±3 %); EMCCD variance ≈ 2λ/g²; ≤ 0.1 % clipped pixels after the fill rule; 8-bit export; per-scene seeds do not depend on the worker count; `synth --verify 4` passes. | as stated | kit |
| `…/test_targets.py`, `test_model.py`, `test_export.py` | Distance target max 1 per instance; on touching 8–10-px-wide rods, contact pixels have t ≤ 0.2 when the contact lies on a pixel edge (≤ 0.3 at any alignment; worst 0.281) and the saddle dynamic between the two maxima is ≥ 0.5; gap weights; parameter count 1,962,354; BN fold ≤ 1e-5; exporter refusals (ConvTranspose2d, align_corners=True); F16 overflow → F32; proxy gate (p99, max); hashes; reader round trip; I8 and F16 dequantisation. | — | kit |
| `…/test_norm.py` | `percentile_linear` = `np.percentile(x.astype(np.float64))` exactly and = the JS through the bridge; the normalise mirror = the JS bit for bit; a lint test finds no `np.percentile`/`np.quantile` call on images in `segmodel/`. | exact | kit |
| `…/test_metrics.py` (exists) | Hand cases: identical → mAP 1; both empty → 1; a missed cell; a 2→1 merge counts 1 merge / 2 merged_gt; a 1→2 split; a rod shifted 1 px gives HD95 = 1; axis-aligned rods w = 6..10 give width w exactly, a rod rotated 30° within 0.25 px; the Cas12a area gate on a mask with a labelled background region; pooled vs per-image. | exact | kit |
| `…/test_downstream.py` | On a tiny synthetic CSV and mask: identical masks → agreement 1 and relative D error 0; a mask with one cell removed → the known agreement. | exact | kit |
| `…/test_report.py`, `test_smoke.py` | Report self-contained (no external `src`/`href` except citations) and ≤ the size cap. Smoke: `segmodel.py all --config config/smoke.toml --from download --offline --no-baseline` (synth 24 scenes of 128² (16 train, 4 val, 4 test), 50 steps, tune, eval, export, headless check) finishes on CPU in ≤ 10 min (55 s on a quiet PC; 63 s measured with a training run on the same PC). It needs Node and the viewer module (copied from the default work dir into the temporary one, never linked), and it skips with the named reason when either is missing, or skips only `check` when Playwright's browser is missing. `test_smoke` runs by default in `segmodel.py test`; `WEBSMLM_SEGMODEL_SKIP_SMOKE=1` skips it, and a reviewer who runs the suite sets it. `config/smoke.toml` sets, beyond the scene counts and steps above: `[synth] size_px = 128` and `margin_px = 32`; `[train] batch = 4`, `crop_px = 128`, `eval_every = 25` and `eval_subset = 4`; `[run] device = "cpu"`; `[synth] node_workers = 8` (the default −1 starts 23 processes on a 24-thread PC); `[ood] window_px = 64` and `n_reference = 16` (`tune` needs 4 × `n_reference` OOD windows, and a 128 px scene gives one 256 px window but four 64 px ones); a 2×2 `[tune]` grid; `[data] test_sets = ["synth-test"]` and `ood_negatives = []`; `[check] headless = true` and `gpu = "off"`. | — | kit |
| `…/test_config.py`, `test_cli.py`, `test_seeds.py`, `test_check.py`, `test_overlays.py` | Config schema, ranges and hashes (the execution-only keys outside them); step markers, `--from`/`--to`, the stored run configuration and its guard, `all`; pcg4d parity and stage seeds; `check`'s texts, exit codes and `check.json`; every ablation overlay equals the defaults plus exactly its keys. | exact | kit |
| `…/test_train.py`, `test_tune.py`, `test_tune_parallel.py`, `test_throughput.py`, `test_eval.py`, `test_results.py`, `test_baselines.py`, `test_dist_targets.py` | The trainer (same-seed logs and weights, bit-exact CPU resume, the OOM ladder, interrupt and resume, blocking against async validation including a hard stop at each commit window), tune's gates and folds (`workers` > 1 writes the serial bytes), the report's throughput arithmetic, the eval pipeline and its metric blocks, the result schema, the baselines, and the numpy-only distance target. | — | kit |

The kit's tests run with `python tools/segmodel/segmodel.py test` on any machine, including
CI-style Linux (561 tests in 448 s on the reference workstation with the smoke test on and nothing skipped; the smoke chain inside it
takes 55 s, 63 s when measured with a training run on the same PC). The existing `test-watershed.mjs`, `test-watershed-ui.mjs`, `test-foundation.mjs`
and `test-load-clears-state.mjs` are re-run after every change that touches their modules.

---------------------------------------------------------------------------------------------------

## 15. Documentation to update

- **`docs/DOCUMENTATION.md`**:
  - §2 spt prose (lines 2099–2153): methods, Load model, the model rows, pixel-size resampling,
    OOD warnings.
  - §1 controls → terminal table: Load model → `loadSegModel(file)`.
  - §3 spt-params table (lines 3660–3666): `segMethod` values and the two new rows.
  - §8 headless: `segmentationModel` and `segmentationSource`; CLI flags and `segmentation.tif`.
  - §9 references: U-Net, Naylor 2019, SyMBac (Hardo et al., BMC Biol 2022), BCM3D 2.0,
    inSiliScope (brightfield optics of the training data), Omnipose (Cutler et al., Nat Methods
    2022) as comparator, SC-MAPS (kNN OOD idea).
  - A new subsection "Segmentation model file (contract 1)" summarising §3–4.
  - The `<!-- HINT:spt -->` block (3678–3692): a paragraph after the method paragraph, in sidebar
    order (method → Load model → model rows → OOD warning). Then run `node tools/sync_hints.mjs`
    and `--check`.
  - Live per-frame segmentation (§8.6): the `segSourceMode` row of the spt-params table, a
    "Segmentation source" paragraph in the §2 spt prose and in the `hint-spt` block (after the
    method paragraph), and `selectSegSource(value)` with `segLiveInfo()` (read-only) and
    `segLiveStop()` (ends live mode) in the §1 table.
- **`CLAUDE.md`**:
  - a new `segmodel` module bullet (file contract, sniff, worker family, GPU kernels sized to the
    WebGPU default limits, map cache, `segJob`, the functions the kit's bridge slices by name);
  - spt: the method dispatch and the `'model'` source tag;
  - in/out: the safetensors sniff;
  - pipeline: Load data routing before `loadMovieFiles()`; `registerTerminalFile(f, {asDefault})`;
  - workers: the seg worker family;
  - gpu: the seg kernels;
  - validating changes: the new tests and the kit's tests.
- **`CHANGELOG.md`**: a 0.13.5 row (or the next) describing the feature.
- **`docs/REFACTOR_PLAN.md`**: later models and features, and what each needs:
  - Omnipose-style flows: a `flow-euler` post-processing id and a 3-channel head; no new ops.
  - Cell-TRACTR: contract 2 with matmul, softmax, layer norm, GELU and attention, plus a
    multi-frame input.
  - DINOSim: contract 2 ViT ops, a patch embedding and a prompt-similarity post-processing.
  - Phase contrast: an annular condenser and a phase ring in inSiliScope's brightfield engine,
    upstream (research-e §2.1 option B), then a phase-contrast training set and a modality mix.
    Positive phase contrast for o = exp(+iφ) needs the ring R = γ·exp(−iπ/2) (technical review
    I19). microbeSEG then becomes a test set.
  - Own data: a blind labelled test set with an annotation protocol (gate 4); unlabelled
    images for a real OOD reference and style matching; a defocus series for `calibrate`
    (§13.7).
  - Public test sets (DeepBacs E. coli brightfield, microbeSEG) once their licences are verified.
  - Curated self-training on real images (accept/reject only, never redrawn boundaries;
    Hi-DFA, research-f1 A15).
  - Brightfield delivery from the Micro-Manager plugin (WebSocket protocol and Java).
  - Persisting loaded models across reloads (IndexedDB).
  - Also: the virtual-concat arena (v2), int8 on the GPU, and `requiredLimits` above the
    defaults.
- **`docs/design/README.md`**: a row for this document, marked as the binding design kept in
  sync while the work is open.
- **`tools/segmodel/README.md`**: the guide.
- **Build housekeeping**: a build-letter bump, a MODULE INDEX refresh (new `segmodel` row) and the
  version log line, per CLAUDE.md.

---------------------------------------------------------------------------------------------------

## 16. Left to the builder, decisions, and open questions

### 16.1 Left to the builder (within this spec)

- **CPU conv.** Loop blocking beyond the 4-output-channel row streaming, as long as it stays
  bit-identical to the naive oracle.
- **WGSL.** Register blocking and tuning (COB, CIB, pixels per invocation).
- **Post-processing threading.** Whether post-processing on very large images moves into a
  worker; the main thread is acceptable in v1.
- **Small surfaces.** The exact live-bridge CLI for pushing a source image; report styling;
  `isc-bridge.mjs`'s argument layout per op; GPU-side intensity augmentation in the loader.
- **Pins.** The `torchvision` release paired with torch 2.15.0 (checked on the index), the
  pinned inSiliScope commit and the engine's Zernike option names, and whether requirement files
  carry hashes.
- **Text.** Wording of log lines not quoted in this document, following CLAUDE.md conventions.
- **Test hooks.** Their exact names (`limitsOverride`, the device-loss hook, the forward counter,
  the map-cache bypass, the size-cap override), kept out of PARAMS and the UI.

### 16.2 Decisions recorded

**Decision, 2026-11-03.** v1 trains on synthetic data only, made with the SyMBac approach and
inSiliScope, each dataset reproducible from a saved seed; the recipe is grounded in the
literature; existing code is reused before new code is written; public datasets are test-only;
training runs on the reference workstation through one command.

**Decision, 2026-11-10.**

| # | Decision | Where |
|---|---|---|
| A1 | Brightfield only in v1; phase contrast later (upstream inSiliScope annulus and phase ring). microbeSEG is dropped from v1. | §1.2, §13.6, §15 |
| A2 | The pixel size is dynamic: the model is trained on scenes rendered across LogU(65, 160) nm and used at native resolution inside that range; outside it the image is resampled to the nearer bound (info line), and beyond 4× refused. | §3.5, §5.4, §11.1, §13.9.3 |
| A3 | Omnipose stays the offline comparator (academic, non-commercial use confirmed), run with its recommended settings, default and tuned. | §13.3 |
| A4 | Real data are only the two Cas12a fields, test-only ("agreement with Fiji watershed"). All training data are synthetic: own Python geometry, inSiliScope brightfield optics and webSMLM's camera through the Node bridge. Hence no own labels, `calibrate` or style matching; the OOD reference is synthetic; model selection and tuning use synthetic val; gate 4 is deferred. **Amended 2026-11-27 (ruling D1): this holds for the shipped model R_v1 only.** The DeepBacs E. coli bright field *training* frames (CC BY 4.0, Zenodo 5550935; fields pos0, pos1, pos4, pos8, split into train and val by field) may train a candidate model, a new file `rod-bf-unet16-2.0.0`; R_v1 is never overwritten. Its 15 *test* frames (pos2, pos5, pos7) and the two Cas12a fields are held out from every training and tuning step and stay the real tests. | §11.2.5, §13.6, §13.7, §13.10, §13.13 |
| A5 | Training, evaluation and the browser check run on the reference workstation (Windows 11, RTX 4500 Ada 24 GB, driver CUDA 13.2, Node 24, Playwright 1.62.1, Python 3.12 via uv). The kit's unit tests and CPU smoke run work on any machine. | §1.4, §13.4, §14 |
| A6 | Work stays on the local branch `feat/live-segmentation`; a pull request into `webSMLM_local` when the maintainers say so. | — |
| A7 | The v1 model file is a GitHub release asset only (not committed, not embedded); loaded models are session-only; the old embedded CellField block is not synced. | §1.4, §7.2 |

**Decision, 2026-11-27.**

| # | Decision | Where |
|---|---|---|
| A8 | Segmenting the current frame of a loaded movie with the selected model, per frame and cached (stage LIVE-1), is in scope; the v1 non-goal "segmenting per frame" no longer covers it. A mask per frame that feeds per-cell assignment and cell tracking (LIVE-3) and segmenting all frames in the background (LIVE-2) stay outside until the maintainers approve them. A live mask is a raw-panel display layer: it never goes through `acceptSegmentation()` and never replaces or clears the committed mask, the SR overlay or the tracking state. | §1.2, §8.6 |

**Rulings**: parity as three gates (§4.6); one source
of truth in `webSMLM.html`, called through the bridge, with Python mirrors only in the training
loader (§13.2); OOD windows reduced on the CPU from copied-back feature maps, no reduction kernel
(§7.6, §11.2); output-activation graph rules (§4.1); level-aware halo (§4.4); scope cuts: no
BF16, a `segMethod`-only settings guard, workers holding only the selected model, up-to-date
checks by config hash and step marker; kernels and tiles sized to the WebGPU default limits;
segmentation once per source image (§10); a literature-grounded recipe with a short ablation grid
(§13.10); separate data and training seeds with a manifest (§13.9.2).

**Defaults chosen in this revision** (they may be changed):
- OOD threshold = 1.1 × the largest synthetic-val score, so no in-domain synthetic image warns
  (§11.2.5); gate 6 targets are provisional.
- Gate 2c allows m = max(1, ⌊1 % of n⌋) cells, because 1 % of a small count rounds to zero.
- Cas12a agreement is scored against the Fiji regions of 50–500 px, the gate sptPALM-Python
  applies, with the same gate on every method (§13.6, §13.13).
- The kit's bridge is two Node scripts on one framed binary protocol: the existing
  `websmlm-bridge.mjs` and a sibling `isc-bridge.mjs` for inSiliScope (§13.9.1).
- `min_area_um2` gets no PARAMS control (§6.4).
- The distance target is computed on the sub-pixel lattice (§6.1).

**Builder-check questions**:

| # | Question | Answer |
|---|---|---|
| 1 | What own data exist? | None (A4); v1 runs the synthetic-only path. |
| 2 | Phases, checkpoints, release blocking | §1.4. |
| 3 | OOD reference without real data | Synthetic only, gate 6 marked at risk (§11.2.5). |
| 4 | Does gate 6 count the pixel-size warning? | There is none (A2, §11.1); gate 6 counts feature flags only, and class N3 tests mis-declared scale. An in-range error changes nothing the network sees. |
| 5 | Gate 5 reference and pass | Same tracker, only the mask varies; Fiji masks are the reference; report-only (§13.13). |
| 6 | Annotation convention | Deferred with gate 4 (§13.7, §16.3). |
| 7 | Micro-Manager | Out of v1; `pushSourceImage()` only; the size check moves to the first chunk (§10). |
| 8 | Ties in the mask gate | Resolved by the three-gate parity (§4.6). |

### 16.3 Open questions

1. **Dividing cells in future human labels.** From what constriction depth does a dividing cell
   count as two? Are edge cells and debris labelled, and is there a minimum size? (The generator
   keeps a septum up to 80 % depth as one cell.) The annotation protocol v1 proposes: two cells at a
   constriction of at least 80 % of the width, border cells labelled from 30 px visible, debris not
   labelled, minimum 30 px; the maintainers confirm or change these before annotators start.
2. **Gate 5 and gate 6 targets.** Numeric targets for assignment agreement and per-cell D, and the
   final gate-6 rates (the Phase 3 numbers are in §13.10 and in the run's report).
3. **Upstream inSiliScope changes.** Phase contrast (an annular condenser and a phase ring), and a
   centrosymmetric condenser source set (the pinned one puts a phase cell's in-focus image up to 0.15 px off
   its footprint along +y, §13.9.3 step 4; a fix changes the module's sha256 and so every dataset). Who makes
   them, and when?
4. **A real OOD reference.** If unlabelled real brightfield images become available, may their
   feature vectors ship inside the MIT-licensed model file?
5. **Aberration indices.** The generator reads the spec's Zernike j = 5–11 as Noll indices and sets
   OSA/ANSI options `zern.3, 5, 7, 8, 6, 9, 12` (§13.9.3 step 4). Is that the set meant (astigmatism, coma,
   trefoil, primary spherical)?
6. **Header-string control characters (R6).** R6 refuses U+0000–U+001F and U+007F in header strings.
   U+0085, U+2028/2029 and bidirectional controls pass, so a model file can put them in a log line (a visual
   effect only). Widen the set? It changes which files load.
