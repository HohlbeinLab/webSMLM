# Live segmentation: learned cell-segmentation models in webSMLM

Status: **binding design** for the live-segmentation work (Phases 1–3). It replaces §4 of the
master plan. A change to anything marked binding needs the owner's approval. Sections 16.1 and
16.2 list what is left to the builder and what the owner still has to decide.

Line numbers `webSMLM.html:N` refer to build 2026-11-01a (`d85d7c2`, 27,157 lines). Re-grep
before use.

**Terms.**

| Symbol | Meaning |
|---|---|
| D | Number of 2×2 max-pool steps. The network works at resolutions 0..D, and "4-level" in the master plan means D = 4. |
| c0 | Base channel count; level l has c_l = c0·2^l channels. |
| n | Number of 3×3 convolutions per block. |
| T-ref | The reference U-Net: per encoder level, n conv3×3+ReLU then maxpool; a bottleneck of n conv3×3+ReLU; per decoder level, upsample×2, concat[skip, up], n conv3×3+ReLU; a 1×1 head. |
| E | Tile extent in pixels (a multiple of 2^D). |
| h | Tile halo in pixels. |
| P_l | Pixels of a level-l plane of a tile. |
| "model" | One file. |
| "the runtime" | The code inside `webSMLM.html`. |
| "the kit" | `tools/segmodel/`. |

MUST, MUST NOT and SHOULD are used in their usual sense.

---------------------------------------------------------------------------------------------------

## 1. Intent

The single-particle tracking (SPT) section segments a brightfield/phase image of bacteria so
`linkTracksPerCell()` can track each cell separately. Today the only automatic method is the
H-watershed on raw intensity (`hWatershedLabels()`, `webSMLM.html:20710`). On raw brightfield it
splits and merges touching rods, and every source needs hand tuning. This work adds learned
models to the **Segmentation method** dropdown.
- A model predicts a foreground map and a per-cell distance map.
- The existing watershed turns those maps into instances.
- Each model is one self-describing file, so a later model with the same ops and post-processing
  is a new file, not new code.
- A local, one-command kit trains, evaluates and exports models on the owner's Windows GPU PC.

### 1.1 Goals

| # | Goal | Measured by |
|---|---|---|
| G1 | Load a model file and segment the SPT source image in the browser, offline, CPU or GPU. | §14 UI and parity tests |
| G2 | Browser output equals the PyTorch reference. Maps: sigmoid ≤ 1e-4 abs. Masks: same instance count and every instance matched with IoU ≥ 0.99. | gate 2, §4.6 |
| G3 | A second, different contract-1 file (other depth, width, upsampling, dtype) runs with no code change. | gate 3, fixture B |
| G4 | Better than the tuned watershed and competitive with Omnipose on blind human annotations of the owner's brightfield. | gate 4, §13.12 |
| G5 | The per-cell D and molecule-to-cell assignment downstream agree with sptPALM-Python on Cas12a. | gate 5 |
| G6 | Never silent outside the model's domain: a `!!!` warning on off-scale or out-of-distribution images; no warning on in-domain held-out brightfield at the designed rate. | gate 6, §11 |
| G7 | Interactive latency on a 244×242 field: tens of milliseconds on a GPU; seconds on the CPU fallback. | gate 7, §12 |
| G8 | One command on Windows (`python tools/segmodel/segmodel.py all`) goes from nothing to an exported, browser-checked model plus an HTML report. | §13 |

### 1.2 Non-goals

- Training or fine-tuning in the browser.
- Segmenting SMLM frames, or segmenting per frame.
- Cell tracking or lineage over time.
- 3D segmentation.
- Multi-channel inputs.
- Interactive mask editing.
- Omnipose flow reconstruction, Cell-TRACTR and DINOSim. Each is recorded in
  `docs/REFACTOR_PLAN.md` with what it would need as a later model (§15).
- Organisms other than rod-shaped bacteria, and fluorescence inputs. The format allows them;
  v1 does not build them.

### 1.3 Anti-goals (MUST NOT happen)

1. A model runs on an off-scale or out-of-distribution image without a visible `!!!` warning
   (log and status line; `onLog` headless).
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

---------------------------------------------------------------------------------------------------

## 2. Approaches considered

| Approach | Accuracy on touching rods | Runtime code | Licence | Latency (244×242) | Generality | Verdict |
|---|---|---|---|---|---|---|
| **A. Compact U-Net (≤ 2 M params) → foreground + per-instance normalised distance → existing H-watershed** | Good. Distance minima at septa separate touching rods; the approach is standard (Naylor 2019, StarDist-style targets). | Small: 4 op kernels plus the existing watershed. | Own code, MIT. | GPU 5–45 ms, CPU 2–3.5 s (estimates, research-d Part 3). | Any conv/pool/upsample/concat network with the same post-processing. | **Chosen by the owner.** |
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
4. Tensor dtype ∈ {F32, F16, BF16, I8}. Other safetensors dtypes are refused in contract 1.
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
  "name": "Rod bacteria BF/phase U-Net",
  "version": "1.0.0",
  "created": "2026-12-01T10:00:00Z",
  "task": "instance-segmentation",
  "description": "Rod-shaped bacteria (E. coli) on pads or in agarose; brightfield and positive phase contrast; 65-160 nm/px.",
  "licence": {"spdx": "MIT", "url": "https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE"},
  "citation": [
    {"text": "webSMLM: a browser-based single-molecule localization microscopy tool", "doi": "10.5281/zenodo.21445041"},
    {"text": "Ronneberger, Fischer, Brox. U-Net. MICCAI 2015", "doi": "10.1007/978-3-319-24574-4_28"},
    {"text": "Naylor et al. Segmentation of nuclei ... distance map regression. IEEE TMI 38:448 (2019)", "doi": "10.1109/TMI.2018.2865709"}
  ],
  "training_data": {
    "sha256": "9f1c…",
    "sources": [
      {"name": "synth", "kind": "synthetic", "licence": "MIT", "n_images": 6000, "config_sha256": "51ab…"},
      {"name": "owner", "kind": "real", "licence": "MIT", "n_images": 13, "labels": "human:A"}
    ],
    "split_rule": "group(dataset,strain,day,slide)",
    "test_only": ["deepbacs-ecoli-bf", "microbeseg", "cas12a-targeting", "cas12a-scrambled"]
  },
  "input": {
    "channels": 1,
    "modality": ["brightfield", "phase-contrast"],
    "pixel_size_nm": {"train": 100.0, "min": 65.0, "max": 160.0, "resample_tol": 0.03},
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
          "threshold": 2.31, "retention": 0.95, "n_reference": 400, "n_calibration": 160},
  "metrics": {
    "evaluated": "2026-12-01",
    "post_params": {"fg_threshold": 0.5, "h_min": 0.2},
    "sets": [
      {"name": "owner-test", "kind": "accuracy", "labels": "human:A", "n_images": 4, "n_cells": 812,
       "mAP": 0.712, "AP50": 0.931, "AP75": 0.784, "F1_50": 0.951, "precision_50": 0.958, "recall_50": 0.944,
       "merges_per_100": 0.6, "splits_per_100": 0.9, "hd95_px_median": 1.41, "width_err_px_median": 0.12,
       "width_abs_err_px_median": 0.50, "ood_flag_rate": 0.0},
      {"name": "cas12a-targeting", "kind": "agreement", "labels": "algorithm:fiji-watershed-macro",
       "n_images": 1, "n_cells": 337, "mAP": 0.55, "AP50": 0.83, "F1_50": 0.90, "ood_flag_rate": 0.0}
    ],
    "quantisation": {"dtype": "F16", "selftest_max_abs": 2.1e-5, "delta_mAP_owner_test": 0.000}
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
(informational sections).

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
| `training_data` R | `{sha256: hex64, sources: [{name, kind ∈ synthetic\|real, licence, n_images ≥ 0, labels?, config_sha256?}], split_rule, test_only: [string]}` | Provenance. `sha256` is defined in §13.11. |
| `input.channels` R | integer, = 1 | Grayscale only. |
| `input.modality` R | non-empty subset of {brightfield, phase-contrast, fluorescence, dic} | Informational; logged. |
| `input.pixel_size_nm.train` R | number, 10–1000 | Pixel size the network sees (§5.4). |
| `input.pixel_size_nm.min`, `.max` R | numbers, min < train < max | Trusted range; outside it a `!!!` warning (§11). |
| `input.pixel_size_nm.resample_tol` R | number, 0–0.2 | No resampling when \|p/train − 1\| ≤ tol. |
| `input.normalisation` R | `{kind:"percentile", lo: 0–50, hi: 50–100 (lo < hi), clip: [a,b] with a < b, or null, invert: bool}` | §5.2. |
| `input.pad` R | `{multiple: 2^D, mode: "reflect"}` | `multiple` MUST equal 2^D of the graph. |
| `graph.ops` R | array, 1–256 nodes | §4.1. |
| `graph.outputs` R | array, 1–8 of `{name: ^[a-z_]{1,32}$, from: op id, channel: integer, act: none\|sigmoid}` | Names unique; `from` at level 0. |
| `postprocess` R | `{id: "distance-watershed", params: {fg_threshold: 0.05–0.95, h_min: 0–1, min_area_um2: 0–10}}` | §6. All three params required; no others. |
| `ood` R | `{feature: op id, window_px: multiple of 2^D in 64–1024, k: 1–32, metric: "rms-standardised", threshold > 0, retention: 0.5–0.999, n_reference: 8–1024, n_calibration ≥ 0}` | §11. |
| `metrics` R | object | Informational; logged on load (first set's mAP/F1). |
| `parity` R | `{atol: 0 < x ≤ 1e-3, rtol: 0 ≤ x ≤ 1e-2}` | Self-test tolerance; the runtime caps both at the given maxima. |
| `tensors` R | object | Exact copy of the header's tensor entries (§3.7). |

### 3.6 Tensor naming and dtypes

| Name | dtype | Shape | Rule |
|---|---|---|---|
| `<op>.weight` | F32, F16, BF16 or I8 | [cout, cin, k, k] | Required for every conv2d. PyTorch layout, used as is. |
| `<op>.weight_scale` | F32 or F16 | [cout] | Required iff the weight is I8; forbidden otherwise. w = q·s[co], q ∈ [−127, 127]. A `weight_zero_point` is refused. |
| `<op>.bias` | F32, F16 or BF16 | [cout] | Required (the exporter writes F32). |
| `selftest.input` | F32 | [1, cin, h, w], h and w multiples of 2^D, 32–256 | Network input (already normalised and padded). |
| `selftest.output` | F32 | [1, n_outputs, h, w] | PyTorch CPU f32 eval of the deployed weights, after output activations, channels in `graph.outputs` order. |
| `ood.mean`, `ood.std` | F32 | [C] (C = cout of `ood.feature`) | Standardisation; std ≤ 1e-12 → treated as 1. |
| `ood.reference` | F16 or F32 | [n_reference, C] | Standardised reference vectors. |

Any other tensor name is refused. Op ids match `^[a-z][a-z0-9_.]{0,63}$`, are unique, are not
`input`, and do not start with `selftest.` or `ood.`. All tensors are decoded once at load:
- F16 via `Float16Array` when it exists, else the 65,536-entry table, bit-exact against numpy
  (research-d §1.5).
- BF16 by `u16 << 16`.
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
| R6 | schema (§3.5) | `!!! Load model: <file> has an invalid model description (<json path>: <problem>) — re-export it with tools/segmodel.` |
| R7 | op vocabulary | `!!! Load model: <file> uses op "<op>" (node <id>), which contract 1 does not have — export with conv2d, maxpool2d, upsample2d and concat only.` |
| R8 | op parameters | `!!! Load model: <file> node <id>: <param>=<value> is not supported — <fix>`. For example: `upsample2d with align_corners=true is not supported — export with nn.Upsample(mode='bilinear', align_corners=False)`. |
| R9 | graph rules (§4.1) | `!!! Load model: <file> has an invalid graph (node <id>: <rule>) — re-export it with tools/segmodel.` |
| R10 | post-processing id and params | `!!! Load model: <file> asks for post-processing "<id>", which this build does not have (known: distance-watershed) — update webSMLM.` For unknown params: `… post-processing parameter "<p>" is not known for distance-watershed — re-export it with tools/segmodel.` |
| R11 | tensors (names, dtypes, shapes) | `!!! Load model: <file> tensor <name>: <problem>; contract 1 accepts F32, F16, BF16, and I8 with <op>.weight_scale — re-export it.` |
| R12 | finite weights | `!!! Load model: <file> contains non-finite values in <tensor> — re-export it.` |
| R13 | size caps | `!!! Load model: <file> has <n> M parameters, over the 33.5 M limit of this runtime — use a smaller model.` |
| R14 | CPU self-test | `!!! Load model: <file> failed its self-test on the CPU (max difference <d>, allowed <tol>) — this build computes the model differently; report it with the file.` |

R13: `SEG_MAX_PARAMS` = 33,554,432 (128 MiB as f32). On success the runtime logs, then runs the
GPU self-test asynchronously (§7.6).

### 3.10 Versioning policy

| Change | Needs |
|---|---|
| New op, new value of an op parameter, a new dtype, new layout semantics, a new required field, or a changed meaning of any field | Contract bump (`"2"`). Contract-1 readers refuse the file (R3). |
| New post-processing algorithm, or changed semantics of an existing one | A new post-processing id, e.g. `distance-watershed-2`. Old readers refuse it (R10). |
| New informational key (outside the refused-unknown sections) | Nothing. Old readers ignore it. |
| Retraining, new weights, new defaults or new metrics | A model `version` bump (semver: major for a changed graph, minor for retraining, patch for header-only changes). No code change. |

A build that knows contract 2 still loads contract-1 files.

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
5. Maximum level D ≤ 6. Every output and `ood.feature` op exists; outputs are at level 0.
6. Every op is reachable from `input` and contributes to an output or the OOD feature.
7. `input.pad.multiple == 2^D`.

The activation `sigmoid` on a conv applies to all its output channels. `outputs[*].act` applies
per channel after the graph, and the GPU fuses it into the producing conv through a channel
bitmask.

### 4.2 Tensor layout

Tensors are CHW float32 with batch size 1. On the GPU, a concat is zero-copy: each member writes
at its channel offset in one buffer per concat (research-d §2.2, §2.5).

### 4.3 Padding, levels, crop

The normalised (and possibly resampled) image W′×H′ is padded on the right and bottom only, to
Wp = ⌈W′/2^D⌉·2^D and Hp likewise. Padding is mode reflect (numpy `np.pad(..., mode='reflect')`:
no edge repeat, so pixel W′ copies pixel W′−2). It requires W′, H′ ≥ 2^D; smaller images are
refused:

`!!! Segmentation model: the image is <w′>×<h′> px at the model's pixel size, smaller than the <2^D>-px minimum — use a larger image.`

The network runs on Wp×Hp, and its outputs are cropped to [0, W′)×[0, H′).

### 4.4 Tiling with an exact halo

1. **Halo.** `segTileHalo(compiled, outIds)` propagates dependency intervals backwards
   (research-d §2.7; `segInputInterval` rules):
   - conv k: ±(k−1)/2;
   - maxpool: [2a, 2b+1];
   - nearest: [⌊a/2⌋, ⌊b/2⌋];
   - bilinear: [⌊(a−1)/2⌋, ⌊(b+1)/2⌋];
   - concat: hull of its inputs.

   It takes `need` over all 2^D phases across a core edge, over every output op and the OOD
   feature op, and rounds up to a multiple of 2^D. The result is cross-checked by test against
   h = (3n + [bilinear])·2^D: 112 px for v1 (D = 4, n = 2, bilinear), 96 px for nearest, 56/48 px
   for D = 3.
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
   - arena(E) ≤ the arena budget;
   - every single buffer ≤ min(`maxStorageBufferBindingSize`, `maxBufferSize`) (GPU only);
   - E ≤ max(Wp, Hp).

   GPU work is ineligible if E < 2h + 2^D (stage reason `limits`). The arena is computed from the
   compiled buffer plan (§7.3), never from a formula.

Tiled output is **bit-identical** to untiled output on the same path (verified on WebGPU,
research-d §2.7). Tests assert exact equality.

### 4.5 Budgets for the arena

| Path | Arena budget | v1 E (D = 4, c0 = 16) |
|---|---|---|
| GPU | `SEG_GPU_ARENA_BYTES` = 256 MiB (128 MiB if `isMemoryConstrainedDevice()`); largest buffer ≤ 128 MiB at default limits | 720 |
| CPU, per worker | `SEG_CPU_ARENA_BYTES` = 192 MiB (64 MiB constrained) | 624 |

A 244×242 field (256×256 padded) is one tile on both paths.

### 4.6 Numerics and tolerance targets (binding)

| Comparison | Quantity | Target |
|---|---|---|
| CPU naive conv vs CPU row-streaming conv | all values | bit-identical |
| CPU tiled vs untiled; worker vs main thread | maps, features | bit-identical |
| GPU tiled vs untiled | maps, features | bit-identical |
| GPU vs CPU (same file) | sigmoid outputs | max \|Δ\| ≤ 1e-4 and p99 ≤ 2e-5 |
| GPU vs CPU | non-sigmoid outputs, OOD features | \|Δ\| ≤ 1e-4 + 1e-3·\|cpu\| |
| Browser (CPU or GPU) vs PyTorch CPU f32 (deployed weights) | sigmoid outputs | max \|Δ\| ≤ 1e-4, p99 ≤ 2e-5 |
| same | non-sigmoid outputs, OOD features | \|Δ\| ≤ 1e-4 + 1e-3·\|ref\| |
| same | OOD score | relative ≤ 1e-3; the flag may differ only when the score is within 1% of the threshold |
| JS normalisation and resampling vs the kit's numpy reference | values | bit-identical (same f64 operation order, §5) |
| JS `hWatershedLabels` vs kit port, same float32 input | labels | identical |
| Browser end-to-end vs kit end-to-end | labels | identical instance count, and every instance matched one-to-one with IoU ≥ 0.99 |
| Load-time self-test | `selftest.output` | sigmoid: ≤ `parity.atol`; others ≤ atol + rtol·\|ref\| |

These follow research-d §2.9: the worst sigmoid difference observed was 3.4e-5, and 3.1e-4
absolute at \|d\| ≈ 65 for unbounded outputs. Thresholded labels are never compared
pixel-exactly. Quantisation loss is a model metric (`metrics.quantisation`), not a runtime
tolerance.

---------------------------------------------------------------------------------------------------

## 5. Input pipeline (runtime and kit identical)

Order: source → grayscale f32 → percentile normalisation (native grid) → invert → clip → resample
to the training pixel size → reflect pad → network → crop → resample the output maps back to the
native grid → OOD → post-processing on the native grid.

1. **Source and dtype.** The source is one 2D frame, the same as the watershed uses:
   - `segSourceImage`, else the cached Data projection (`ensureSegSource()`, `webSMLM.html:20908`);
   - headless: `segmentationSource`.

   8-bit, 16-bit, 32-bit integer and float frames from `loadTiffFile()` are converted to
   `Float32Array` once. That is exact for integers below 2^24; wider integers are rounded, and
   the conversion is logged. Non-finite pixels are refused, as `loadSegmentationSource()` already
   does. Contract 1 takes `channels = 1`; RGB sources arrive as whatever single plane
   `loadTiffFile()` delivers.
2. **Percentiles.** Computed over all W×H native pixels, as f64:
   - sort a `Float64Array` copy;
   - pos = (q/100)·(n−1); i = ⌊pos⌋; t = pos − i;
   - v = (t < 0.5) ? a + (b−a)·t : b − (b−a)·(1−t), with a = s[i] and b = s[min(i+1, n−1)].

   This is numpy's `percentile(method='linear')` including its `_lerp` branch. The kit implements
   the same function (`percentile_linear()`) and tests it against `np.percentile` to 1 ulp.

   If hi − lo ≤ 1e-6·max(1, |hi|), the image is refused:
   `!!! Segmentation model: the source image is flat (no contrast between the <lo>th and <hi>th percentiles) — choose another image.`
3. **Normalise.** x′ = fround((x − lo)/(hi − lo)), computed in f64, then:
   - if `invert`: x′ = fround(1 − x′);
   - if `clip`: x′ = min(max(x′, a), b).
4. **Pixel size.** p = the **Pixel size (nm)** field (`pxnm`; headless `cfg.pxnm`), and
   f = p / train.
   - |f − 1| ≤ `resample_tol`: no resampling.
   - f outside [1/4, 4] (`SEG_MAX_RESAMPLE` = 4): refused with
     `!!! Segmentation model: Pixel size <p> nm is <f>× the model's <train> nm — beyond the 4× this runtime resamples; check Pixel size (nm).`
   - Otherwise, resample to W′ = ⌊W·f + 0.5⌋, H′ = ⌊H·f + 0.5⌋.
   - p outside [min, max] additionally raises the warning of §11.1.
   - W′·H′ > `SEG_MAX_PIXELS` = 4096² is refused:
     `!!! Segmentation model: the image would be <W′>×<H′> px at <train> nm/px, over the 16.8-megapixel limit — crop the source image.`
5. **Resampling** `segResample(src, W, H, W2, H2)`. Separable, x pass then y pass, each
   accumulated in f64 and stored f32. This is the triangle-filter antialiased bilinear of
   `torch.nn.functional.interpolate(mode='bilinear', align_corners=False, antialias=True)`. Per
   axis, n_in → n_out:
   - scale = n_in/n_out; support = max(scale, 1); inv = 1/max(scale, 1);
   - for output i: c = (i+0.5)·scale; j0 = max(trunc(c − support + 0.5), 0);
     j1 = min(trunc(c + support + 0.5), n_in);
   - w_j = max(0, 1 − |(j − c + 0.5)·inv|) for j ∈ [j0, j1), normalised by Σw;
   - taps are summed in increasing j.

   The same function maps the output planes back to W×H. The kit's numpy version follows the
   same tap order (no BLAS) and is tested bit-identical to JS, and within 1e-5 of
   `torch.nn.functional.interpolate(..., antialias=True)`.
6. **Pad** (§4.3), then run the network. Crop and resample back.

---------------------------------------------------------------------------------------------------

## 6. Outputs and post-processing `distance-watershed`

### 6.1 Heads (what a contract-1 distance-watershed model predicts)

| Output name | Activation | Training target |
|---|---|---|
| `foreground` | sigmoid | 1 inside any cell, 0 elsewhere. |
| `distance` | sigmoid | t = EDT_k(i) / max_{j∈k} EDT_k(j) for pixel i of instance k, where EDT_k is the Euclidean distance (pixel centres) to the nearest pixel not in k. Other instances count as "not in k", so a septum between touching cells has t ≈ 0. Background: t = 0. |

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

The kit's `postprocess.py` holds a line-by-line port of `hWatershedLabels()` (BSD-3-Clause
notice copied from the head banner) and this algorithm. Identical float32 input gives identical
labels, which a test enforces (§14).

### 6.3 Area gates

`min_area_um2` is post-processing: fragments vanish from the preview and the histogram. The
existing `segAreaMin`/`segAreaMax` stay tracking-only gates (inclusive), unchanged.
`acceptSegmentation(..., resetAreaMax)` resets **Max. cell area** to the largest cell on a new
source, or when replacing an imported mask, exactly as for watershed.

### 6.4 New PARAMS (after `segOpacity`, `webSMLM.html:3034`)

| id | type | DOM id | PARAMS label | Sidebar label | min | max | step | default |
|---|---|---|---|---|---|---|---|---|
| `segModelFgThreshold` | number | `segModelFgThreshold` | Model foreground threshold | Foreground threshold | 0 | 1 | 0.05 | 0, `blankAtDefault` |
| `segModelHMin` | number | `segModelHMin` | Model seed dynamics (distance) | Seed dynamics (distance) | 0 | 1 | 0.01 | 0, `blankAtDefault` |

- 0 or blank means the selected model's `postprocess.params` value. The placeholder shows it
  (`model: 0.50`), and an hMin of 0.001 means "almost no merging".
- `segMethod` gets `options:['watershed','model']` as documentation; model entries carry the
  value `model:<key>`.
- No other new PARAMS: the model itself is a file, never a PARAMS value.
- `loadSettingsJson()` and `runAutorun()` gain a generic enum guard: a value that matches no
  enabled `<option>` is not applied. Instead they log
  `!!! <label>: "<value>" is not available here — kept "<current>". For a segmentation model, click Load model first.`

---------------------------------------------------------------------------------------------------

## 7. Runtime architecture in `webSMLM.html`

### 7.1 Placement

| Piece | Where |
|---|---|
| `stSniff`, `parseSafetensors`, `decodeF16`, `decodeBF16`, `f16ToF32`, `_f16Table`, `isSegModelFile` | MODULE: in/out, after `isBigTiffFile()` (`webSMLM.html:6706`) |
| New banner **`MODULE: segmodel`** — contract constants, `parseSegModel`, `segValidateModel`, `segCompileGraph`, `segTileHalo`, `segTilePlan`, CPU ops (`segConv2dCHW`, `segConv2dCHWNaive`, `segMaxPool2`, `segUpsample2`, `segGapWindows`), `segForwardTile`, `segForwardCpu`, `segNormalise`, `segPercentile`, `segResample`, `segOodScore`, `segPostDistanceWatershed`, `segmentWithModelCore`, the `segModels` registry | Directly above the `MODULE: spt` banner (`webSMLM.html:19977`); a new MODULE INDEX row |
| `SEG_WORKER_PRELUDE`, `segWorkerSource()`, `getSegWorkerPool()`, `wireSegWorker()`, `dispatchSegWorker()` | MODULE: workers, after `fftWorkerSource()` (`webSMLM.html:11415`) |
| `WGSL_SEG_POOL`, `WGSL_SEG_UP`, `WGSL_SEG_GAP`, `wgslSegConv(K,COB,CIB,TX,TY)`, `segForwardGpu`, `segGpuEligibility`, `_segGpuCache`, `destroySegGpuCache()`, `STAGE_META.segModel` | MODULE: gpu, at its end (before `MODULE: export`, `webSMLM.html:14033`); `STAGE_META` at `webSMLM.html:11714` |
| UI glue: `loadSegModel`, `segmentWithModel`, `changeSegMethod`, `syncSegMethodOptions`, `syncSegRows`, `selectSegMethod` | MODULE: spt, beside `runAutoSegmentation()` (`webSMLM.html:21003`) |
| Load data routing | MODULE: pipeline, `loadFiles()` (`webSMLM.html:24781`) |
| Headless keys | MODULE: headless API, `analyze()` segmentation block (`webSMLM.html:26764`) |
| `liveStreamPushSourceImage` | MODULE: liveStreaming; exported at `webSMLM.html:26919` |

All of these are plain top-level functions, and the cores are DOM-free (they take `onLog`).

### 7.2 Registry and model object

`segModels` is a `Map` keyed by model key, with insertion order kept for LRU, capped at
`SEG_MAX_MODELS` = 4. Loading a fifth model evicts the least recently selected one (logged); its
worker copies are dropped (`segDrop`) and so is its GPU cache. A model object holds:

| Field | Content |
|---|---|
| `key`, `fileName` | |
| `desc` | The parsed model JSON. |
| `name`, `version` | |
| `compiled` | ops with resolved cin, cout, level, wOff, bOff and buffer slots; D, halo, outputs, feature op. |
| `wts` | One `Float32Array` with all weights and biases. |
| `ood` | `{mean, std, ref (Float32Array n×C), k, threshold, windowPx}` |
| `selftest` | `{input, output}` |
| `paramCount`, `bytes` | |
| `gpuOk` | `null` (untested), `true` or `false`. |
| `lastUsed` | |

Re-loading a file with the same key re-selects the existing entry. The registry survives
`clearSegmentationForNewData()`, data loads, rotation and cropping; models are lost only on page
reload. The Mem readout adds `segModelsResidentBytes()`, the weights × (1 + number of seg
workers).

### 7.3 Graph compiler and buffer plan (shared by CPU and GPU)

`segCompileGraph(desc, tensors)` validates (§4.1), assigns weight offsets, computes levels and the
halo, and builds the buffer plan:
1. `IN` holds the input tile; `OUT` holds every op referenced by `outputs` (dedicated, never
   reused).
2. Each concat gets its own buffer K, of size Σ cin_i · P_level. Each member writes at its
   channel prefix offset.
3. Every other op output gets a scratch slot by linear scan in op order:
   - the output is allocated *before* the op's inputs are released, so src ≠ dst always;
   - the lowest free slot is reused;
   - a slot's capacity is the maximum over its tensors (channels × P_level).

   For T-ref this yields two slots of c0·P0 floats (research-d §2.5).
4. `arena(EW, EH)` returns the per-buffer sizes in bytes and their sum.

The CPU and the GPU use the same plan, so memory estimates and tests agree.

### 7.4 CPU reference interpreter

`segConv2dCHWNaive` is the oracle: per output pixel, start from the bias, then accumulate
ci → ky → kx in f64 and store `Math.fround`.

`segConv2dCHW` is production. It pads one input channel at a time into an (H+2)×(W+2) f64
scratch, then updates 4 output channels per pass, row-streaming. The per-pixel term order is the
same as the oracle, so the two are bit-identical (research-d §2.10: measured 0.55 GFLOP/s naive,
about 2 GFLOP/s blocked).

`segMaxPool2`, `segUpsample2` (§4.1 formulas, local coordinates), the output-activation pass and
`segGapWindows` (§11.2) complete the op set. `segForwardTile(compiled, wts, tile, EW, EH, coreRect)`
runs all ops on one tile and returns `{out: Float32Array n_out×EW×EH, feat: Float64Array}`. It
reads no module state; this is the worker gotcha in CLAUDE.md.

### 7.5 Model worker family (`MODULE: workers`)

- **Own family, not the detect/fit pool.** A worker has one `onmessage`, so it never shares the
  pool used by Localize or live streaming.
- **`SEG_WORKER_PRELUDE`** = `"let _segNets=new Map();"`.
- **`segWorkerSource()`** joins the `.toString()` of `segConv2dCHW`, `segMaxPool2`,
  `segUpsample2`, `segGapWindows` and `segForwardTile` with a dispatcher. It ends with the same
  `_name` guard as `simWorkerSource()` (`webSMLM.html:11616–11619`). No backticks in comments
  inside the template literal.
- **Messages.**
  - `{ping:1}` → `{pong:1}`, after the worker has run a 3×3 delta conv and the two PyTorch
    bilinear docstring examples.
  - `{segInit:1, key, compiled, wts}` clones the weights once per worker and model.
  - `{segDrop:1, key}`.
  - `{segTile:1, seq, key, tile, EW, EH, coreRect}`, with `tile` transferred →
    `{seq, out, feat}`, both transferred, or `{seq, err}`.
  - One persistent `onmessage` per worker with a seq-keyed promise map, as `wireRenderWorker()`
    and `dispatchRenderWorker()` do (`webSMLM.html:11366`, `11381`).
- **Pool.** `getSegWorkerPool()` probes like `getSimWorkerPool()` (`webSMLM.html:11623`): ping,
  3 s timeout. It starts min(4, hardwareConcurrency − 1) workers, or 1 on
  `isMemoryConstrainedDevice()` (`webSMLM.html:3495`). On failure (`null`) it logs
  `(segmentation workers unavailable — <reason>; models will run on the main thread)`.
- **Scheduling.** Tile-parallel round-robin. The main-thread fallback calls `segForwardTile`
  directly, with `await tick()` (`webSMLM.html:3699`) between ops, and logs
  `!!! Segmentation model: running on the main thread (no workers); the page may pause for a few seconds.`

### 7.6 GPU path (`MODULE: gpu`)

**Engine helpers reused (none duplicated).**

| Helper | Line |
|---|---|
| `getGpuEngine()` | 11699 |
| `engine.limits` | 11930. The device has the WebGPU *default* limits (no `requiredLimits` at 11921), so code reads `engine.limits` and never adapter figures. |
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
| `WGSL_SEG_GAP` | — | Per-tile, per-window, per-channel sums over core pixels at the feature level; no atomics. |

- TX×TY = `engine.wg2D` (16×16, or 8×8 in compatibility mode).
- The generator checks workgroup memory, 4·[(TX+2)(TY+2)·CIB + COB·CIB·K²] ≤
  `maxComputeWorkgroupStorageSize`: 12,672 B at 16×16×8×8.
- Explicit layouts:
  - conv: uniform + 2 read-only + 1 storage;
  - elementwise and GAP: uniform + 1 read-only + 1 storage.

  That stays within the default 8 storage buffers per stage.
- No `atomicCompareExchangeWeak`; no backticks or `${` in comments in WGSL strings.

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
   - write IN and the uniforms; one encoder; one compute pass with every dispatch (27 for v1);
     the GAP dispatch goes directly after the feature op;
   - copy OUT and FEAT into staging slot t&1; submit; read back tile t−1 while t runs
     (research-d §2.5 overlap).
4. Paste the cores, sum the window features in f64, and destroy per-call staging in `finally`.

**Warm-up and GPU self-test at load.** When `useGpu` is on and the engine is available, a
non-blocking job compiles the six pipelines, uploads the weights and runs `selftest.input`.
- A mismatch sets `gpuOk=false` (the CPU is used for that model) and logs
  `!!! Segmentation model: the GPU path failed <name>'s self-test (max difference <d>) — using the CPU for this model.`
- `segGpuEligibility(ctx)` returns `{eligible:false, reason:'self-test'|'limits'|'unsupported'}` or true.

**Stage.** `STAGE_META.segModel = {label:'Segmentation model', lane:'worker'}`. Only the network
forward goes through `runStage('segModel', {useGpu, stageTimings, onLog}, cpuFn, gpuFn, segGpuEligibility)`;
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
// | {labels: Int32Array(w*h), nCells, maps:{fg, dist}, ood:{score, threshold, flagged, windows,
//    pixelSizeOutOfRange}, info:{f, W2, H2, path:'gpu'|'cpu-workers'|'cpu-main', tiles, msNetwork, msPost}}
// throws Error(<reason>) on a refusal or failure (§5, §7.8)
```

A value of 0 for `fgThreshold` or `hMin` means the model default.

### 7.8 Cancellation, guards, failures

- **Guard.** `segJob` (`webSMLM.html:20870`), as every existing segmentation action:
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
<div id="segSourceInfo" …>(unchanged)</div>
<div id="segModelInfo" role="status" title="The selected model and its last run" style="display:none;font-size:11px;color:var(--muted);margin:-4px 0 6px">Model: none loaded — Load model adds one</div>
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
    `<name> <version> — <modality list>, <train> nm/px (<key>)`.
  - Loading a model selects it. When an evicted model was selected, the selection returns to
    Watershed.
- **Load model** (`segModelBtn`) is enabled with Apply segmentation, like the other two buttons,
  and opens `#segModelFile`. Its change handler calls `registerTerminalFile(f)` and then
  `loadSegModel(f)`.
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
  `if (paramValue('segMethod').startsWith('model')) return segmentWithModel(resetAreaMax);`.
  The watershed body is unchanged. `segmentWithModel()`:
  - resolves the model from `model:<key>`. The placeholder, `''` or an unknown key is refused:
    `!!! Segmentation model: no model selected — click Load model and choose a .safetensors file.`
  - resolves the source exactly as the watershed does. With no source:
    `!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.`
  - reuses `segModelMapCache` (`{key, sourceRef, pxnm, w, h, fg, dist, ood, info}`) when the
    model, the source identity and `pxnm` are unchanged, so threshold and seed-dynamics edits
    re-run only post-processing;
  - commits with `acceptSegmentation(labels, w, h, 'model', resetAreaMax || !segmentedImageLabels || segmentedImageLabels.source==='imported')`;
  - logs §8.4 and `logCmd`.
- **Re-run triggers.**
  - `segMethod` change → `changeSegMethod()`, which calls `syncSegRows()` and then
    `runAutoSegmentation()` if Apply is ticked.
  - `segModelFgThreshold`/`segModelHMin` change → `runAutoSegmentation()`.
  - The ALEX listeners (`webSMLM.html:21438–21441`) re-run when the mask is null or its source is
    `'watershed'` or `'model'`.
  - `pxnm` change re-runs if Apply is ticked and a model is selected.
- **Caches.** `segModelMapCache` is dropped by `clearSegmentationForNewData()`,
  `loadSegmentationSource()`, model eviction and a `pxnm` change.
- **Imported masks.** Load segm. image overrides any method (source `'imported'`). Changing the
  method or any active method's control regenerates, exactly as for watershed today.
- **Show image, opacity, area histogram, SR overlay.** Unchanged: they read
  `segmentedImageLabels`, whatever made it.

### 8.3 Row visibility (`syncSegRows()`, replacing the two inline loops at `webSMLM.html:20948` and `21430`)

| Rows | Shown when |
|---|---|
| `segLoadRow`, `segAreaMinRow`, `segAreaMaxRow` | Apply ticked |
| `segHMinRow`, `segThresholdRow`, `segPeakFloodingRow`, `segInvertRow` | Apply ticked and method = watershed |
| `segModelInfo`, `segModelFgRow`, `segModelHMinRow` | Apply ticked and method is a model or the placeholder (the two inputs only for a real model) |

The lists live in three constants: `SEG_ROWS_COMMON`, `SEG_ROWS_WATERSHED` and `SEG_ROWS_MODEL`.
`syncSegRows()` also writes the placeholders `model: <fg_threshold>` and `model: <h_min>`.

### 8.4 Status line and log

- **`segModelInfo`.** Line 1: `Model: <name> <version> · <train> nm/px (<min>–<max>) · <params> M parameters · <key>`.
  After a run, line 2: `Last run: <n> cells · <GPU|CPU workers|main thread> <ms> ms · watershed <ms> ms`,
  with `· out of range — see log` appended when §11 fired.
- **Log on load.** `Segmentation model loaded: <name> <version> (<key>), <params> M parameters, <dtype>, trained at <train> nm/px for <modalities>; self-test passed on CPU (max difference <d>).`
  The GPU self-test result follows as its own line when done.
- **Log per network run.** `Segmentation model <name> <version>: <n> cell(s) in <w>×<h> px; pixel size <p> nm<, resampled to <train> nm (<W′>×<H′> px)>; network on <path> in <tiles> tile(s), <ms> ms; distance-watershed (foreground ≥ <τ>, seed dynamics <h>) <ms> ms.`
  The existing `Segmented image: …` line follows from `acceptSegmentation()`.

### 8.5 Top-level functions (standing rule: one per action)

| Function | Signature | Called by |
|---|---|---|
| `loadSegModel(file)` | async (File) → model or null | Load model, Load data, terminal (a shadow is added to `runTerminalStatement()`, `webSMLM.html:24765–24770`). Logs `loadSegModel("<name>")`. |
| `selectSegMethod(value)` | (`'watershed'` or `'model:<key>'`) | Terminal. Sets the select and calls `changeSegMethod()`. |
| `changeSegMethod()` | () | `segMethod` change |
| `runAutoSegmentation(resetAreaMax=false)` | existing | Apply, controls, source load, ALEX, pxnm |
| `segmentWithModel(resetAreaMax=false)` | async | `runAutoSegmentation()`, terminal |
| `segmentWithModelCore(...)` | §7.7 | `segmentWithModel()`, `analyze()` |
| `parseSegModel(buf, name)` | async → model; throws | `loadSegModel()`, `analyze()` |
| `syncSegMethodOptions()`, `syncSegRows()` | () | load, eviction, Apply, method change, `clearSegmentationForNewData()` |
| `liveStreamPushSourceImage(file?)` | async | Live bridge (§10) |

Logged commands:
- A network run logs
  `logCmd({segmentationModel:<file>, segmentationSource:<file or null>, segMethod, segModelFgThreshold, segModelHMin, pxnm}, overrideWithFields({segMethod, segModelFgThreshold, segModelHMin}, 'runAutoSegmentation()'))`.
  The JS style prints the `$('id').value=…` assignments on one line and the call on the next; the
  CLI style renders the `--segmentationModel …` form (§9).
- `loadSegmentationSource()` gains `registerTerminalFile(file)` and a terminal shadow, so a
  recalled source load resolves.

---------------------------------------------------------------------------------------------------

## 9. Headless and CLI

**`analyze(config)`.** New keys sit beside `segmentationFile` (`webSMLM.html:26764`) and are
resolved by `resolveTerminalConfig()` (file keys at `webSMLM.html:24739`).

| Key | Type | Meaning |
|---|---|---|
| `segmentationModel` | File, Blob, or a registered filename in the terminal | The model file. |
| `segmentationSource` | File or Blob | The 2D image to segment (frame 0 of TIFF/ND2/FITS; more than one frame throws). **Required** with `segmentationModel`, because headless never computes a Data projection. |
| `segModelFgThreshold`, `segModelHMin`, `pxnm`, `useGpu` | PARAMS | As in §5–6. |

Rules:
- `analyze()` throws in these cases:
  - `segmentationFile` and `segmentationModel` together:
    `analyze(): give segmentationFile or segmentationModel, not both`;
  - a model without a source:
    `analyze(): segmentationModel needs segmentationSource (the 2D brightfield/phase image to segment)`;
  - a model refusal: `analyze(): segmentationModel <name>: <reason>`.
- Segmentation runs whenever `segmentationModel` is given, even without `sptTrack`. A source
  whose size differs from the analysed movie gives the existing `!!!` size warning.
- `result.segmentation` =
  `{method:'model', model:{name, version, key, file}, w, h, nCells, labels:Int32Array, ood:{score, threshold, flagged, pixelSizeOutOfRange}, resample:{fromNm, toNm}, path, msNetwork, msPost}`.
  `labels` feeds `segCtx` for `sptCore()` exactly as `segmentationFile` does.
- OOD warnings go to `onLog` with the §11 texts. `analyze()` stays DOM-free: it never touches
  `segmentedImageLabels`.

**CLI (`tools/webSMLM-cli.mjs`).**
- New flags `--segmentationModel <file.safetensors>` and `--segmentationSource <image.tif>`, added
  to `SPECIAL` (line 182) and uploaded via new hidden inputs `#segmentationModelInput` and
  `#segmentationSourceInput` beside `#segmentationFileInput` (`webSMLM.html:1816`).
- `--segmentation` together with `--segmentationModel` exits with an error before launching.
- With `--out <dir>`, the CLI writes `segmentation.tif`: uint16 labels via `encodeTiff16()`
  (`webSMLM.html:14201`), refused above 65,535 cells. The summary (without `labels`) goes into the
  result JSON.
- `--segModelFgThreshold` and `--segModelHMin` pass through generically.

---------------------------------------------------------------------------------------------------

## 10. Live streaming

- Segmentation runs once per source image, never per chunk: `liveStreamPushChunkFile()`
  (`webSMLM.html:22663`) never calls `runAutoSegmentation()`.
- New API: `window.webSMLM.liveStream.pushSourceImage(file?)` → `liveStreamPushSourceImage(file?)`.
  - It takes a File/Blob argument, or else reads `#liveStreamSourceInput.files[0]`; that is a new
    hidden input beside `#liveStreamChunkInput` (`webSMLM.html:1819`), following the
    chunk-bridge pattern.
  - It calls `loadSegmentationSource(file)`.
- `loadSegmentationSource()` additionally refuses a size different from the streamed frames
  (`liveStreamState.w/h`) while a session is active:
  `!!! Load source image failed: image is <w>×<h>, but the live stream is <W>×<H>. Use an image of the same pixel dimensions.`
- If Apply segmentation is ticked, the new source segments once.
- `segJob` supersedes an older, slower run: only the newest source's mask commits.
- A mask that changes mid-session invalidates `cell_id` as `acceptSegmentation()` already does.
  Per-cell tracking uses it at the next **Track**.
- The bridge (`tools/webSMLM-livestream-bridge.mjs`) gains a way to push a source image; its CLI
  surface is left to the builder.

---------------------------------------------------------------------------------------------------

## 11. Out-of-range (OOD) warning

Warn-only and always visible. It never blocks, changes or hides a result. The checks run on
every network run: interactive, headless and streaming.

### 11.1 Pixel size

If p lies outside [`min`, `max`]:

`!!! Segmentation model: Pixel size <p> nm is outside the <min>–<max> nm range <name> was trained for — set Pixel size (nm) to the source image's calibration; masks may be wrong.`

The 4× refusal is in §5.

### 11.2 Feature distance (SC-MAPS-style kNN on pooled bottleneck features)

1. **Feature.** F = the output of `ood.feature` (v1: `bott.conv1`, 256 channels at level D,
   post-ReLU) for the resampled image.
2. **Windows.** Windows of `window_px` (v1: 256) network-input pixels are tiled from the origin,
   so v1 windows are 16×16 feature pixels.
   - A window is kept if at least 50% of its area lies inside the unpadded image W′×H′.
   - If none is kept, the whole image is one window.
   - For each window: g_c = the mean of F_c over the feature pixels whose block centre lies inside
     W′×H′.
3. **Distance.** z_c = (g_c − mean_c)/std_c. d(z, r) = sqrt(mean_c (z_c − r_c)²) over the
   reference vectors r. The window score is the mean of its k smallest distances (v1: k = 5).
4. **Image score.** The median of the window scores. The image is flagged iff score > `threshold`:

   `!!! Segmentation model: this image looks unlike <name>'s training images (feature distance <s>, typical ≤ <threshold>) — check the result, the image type and Pixel size (nm); masks may be wrong.`

   `result.ood.windows` carries the per-window scores.
5. **Reference and threshold** (kit, export step).
   - Reference vectors: windows of real train-split images, plus at most 25% synthetic
     train-split windows. Subsample to `n_reference` ≤ 1024 by seeded farthest-point sampling.
     Standardise with the mean and std over all candidate windows.
   - Calibration: windows of real val-split images plus synthetic val windows (`n_calibration`).
   - `threshold` = the 95th percentile (`retention` 0.95, linear) of the calibration image scores,
     computed exactly as §11.2.1–4. By construction, about 5% of in-domain images warn.
   - Size limits: C ≤ 512 and n_reference ≤ 1024, so ≤ 1 MiB in F16.
6. **Gate 6** (§13.12, Phase 3).
   - Flag rate on held-out real test brightfield ≤ 10% of images.
   - The `ood-negatives` set must be 100% flagged. It holds at least 12 images: averaged SMLM
     movie projections (from `tests/lib/datasets.mjs` entries), fluorescence images, and
     brightfield declared at 3× the wrong pixel size.

---------------------------------------------------------------------------------------------------

## 12. Budgets

| Item | Budget (v1 model) |
|---|---|
| Parameters | ≤ 2.0 M (v1: 1,962,354); runtime cap 33.5 M |
| File | ≤ 6 MB (v1 F16: 4,183,656 tensor bytes plus a header of about 12 KB); runtime cap 256 MiB |
| Main-thread memory | weights 7.5 MiB f32; maps 8·w·h B; labels 4·w·h B |
| Worker memory | 7.5 MiB per worker, plus the arena ≤ 192 MiB (64 MiB constrained) while running |
| GPU memory | weights 7.5 MiB; arena ≤ 256 MiB; any buffer ≤ min(`maxStorageBufferBindingSize`, `maxBufferSize`) (128 MiB default) |

Latency targets are measured by `tests/gpu/bench-segmodel.mjs` with real paints: from the control
change to the first `requestAnimationFrame` after the mask is drawn, warm, the median of 5. The
hardware is named in the result.

| Image | Discrete GPU | Integrated GPU | CPU, 4 workers | CPU, 1 worker |
|---|---|---|---|---|
| 244×242 (one tile) | ≤ 60 ms | ≤ 150 ms | ≤ 4 s (single tile on one worker) | ≤ 4 s |
| 2048×2048 | ≤ 2 s | ≤ 8 s | ≤ 3 min | informational |
| First call in a session | +≤ 1.5 s (pipeline compiles; pre-warmed at load) | same | — | — |

Post-processing (`hWatershedLabels`) on 4 MP takes ≤ 2 s. The estimates behind these figures are
in research-d Part 3: 7 GFLOP at 244×242 and 785 GFLOP effective at 2048² tiled. A target missed
on the owner's hardware is reported at STOP 1 with the numbers, not silently relaxed.

---------------------------------------------------------------------------------------------------

## 13. Training kit `tools/segmodel/`

### 13.1 One command, one subcommand per step

`python tools/segmodel/segmodel.py <command> [--config FILE] [--run ID] [options]`. On Windows
use `py -3.12 tools\segmodel\segmodel.py …`; after setup, any Python ≥ 3.10 can launch it. Every
command except `setup` re-executes itself inside the training venv (subprocess, exit code
propagated).

| Command | Input | Output |
|---|---|---|
| `setup` | system Python 3.12 | training venv, `env.json` (Python, torch, CUDA, GPU, VRAM, Node status) |
| `download [--accept-licences] [--pin] [--only NAME]` | `datasets.toml` | `data/raw/<name>/…` (verified), `data/licences_accepted.json`, `data/registry.lock.json` |
| `prepare` | `data/raw`, `data/owner` | `data/prepared/<set>/<image_id>/`, `data/prepared/splits.json`, `cell_stats.json`, leakage report |
| `calibrate` | `data/owner/defocus/` | `runs/<id>/optics_calibration.json` (skipped with a logged line when there is no series) |
| `synth` | config `[synth]`, calibration, `cell_stats.json` | `data/synth/<synth-hash>/<i>/{image.tif,labels.tif,meta.json}` (shared by runs with the same config) |
| `train [--resume]` | prepared and synth data | `runs/<id>/checkpoints/{step-NNNNNN.pt,last.pt,best.pt}`, `train_log.jsonl` |
| `eval [--checkpoint best]` | best checkpoint, test sets | `runs/<id>/eval/<method>/<set>/{metrics.json, masks/*.npy}` |
| `baseline [--setup]` | prepared test and val sets | baseline env; `runs/<id>/baseline/<method>/<set>/…` (same schema as eval) |
| `export` | best checkpoint, eval | `runs/<id>/export/<id>-<version>.safetensors`, `parity-cases.safetensors` |
| `check [--headless]` | exported file and cases | `runs/<id>/check.json` (from the Node parity test) |
| `report` | everything in the run | `runs/<id>/report.html` |
| `all [--from STEP] [--to STEP] [--no-baseline] [--offline]` | — | setup → download → prepare → baseline → calibrate → synth → train → eval → export → check → report (`--offline`: download uses only data already present and logs that it did) |
| `fixtures --out DIR` | — | the committed browser test fixtures (§14) |
| `test` | — | the kit's unit tests (`unittest` discovery over `tools/segmodel/tests`) |

- **Up-to-date checks.** Each step writes `runs/<id>/steps/<step>.json` with a hash of its inputs
  and config section. `all` skips steps that are up to date and logs `<step>: up to date`;
  `--force STEP` re-runs one.
- **Errors.** A failure exits non-zero with `segmodel <step>: <what failed> — <what to do>`.
- **No silent skips.** Every skip is logged with its reason: no defocus series, `--no-baseline`,
  Node missing (in which case `check` *fails*).

### 13.2 Package layout

```
tools/segmodel/
  segmodel.py                 # entry point; stdlib only until the venv exists; inserts its own dir into sys.path (runs under python -I)
  README.md                   # owner's guide: prerequisites, the one command, data folder, troubleshooting
  datasets.toml               # public dataset and baseline-model registry (§13.6)
  config/default.toml         # every key with its default (§13.5)
  config/smoke.toml           # tiny CPU end-to-end run (§14)
  requirements/train.txt      # exact pins for the training env (torch installed separately)
  requirements/torch.toml     # torch version and CUDA tag → index URL table
  requirements/baseline.txt   # exact pins for the Omnipose baseline env
  segmodel/
    __init__.py  cli.py  paths.py  log.py  config.py
    env.py                    # venv creation, Python discovery, nvidia-smi parsing, torch selection
    registry.py               # datasets.toml schema, licence acceptance, lock file
    download.py               # resumable HTTP(S), checksums, safe extraction
    prepare.py  splits.py  imageio.py   # common format, group splits, leakage, cell stats; tifffile I/O
    synth/  geometry.py  raster.py  optics.py  camera.py  style.py  calibrate.py  generate.py
    train/  model.py  targets.py  losses.py  augment.py  data.py  loop.py
    export/ fold.py  graph.py  writer.py  reader.py  ood.py  proxy32.py  selftest.py  cases.py
    eval/   metrics.py        # pure numpy/scipy metric definitions (§13.12); no torch import
            postprocess.py    # h_watershed_labels() port + distance_watershed() + percentile_linear() + resample()
            pipeline.py       # the full runtime pipeline in Python (§5) on a torch model
            evaluate.py       # method × set runner, writes results JSON
            results.py        # results JSON schema (read/write/validate)
            baselines.py      # watershed-default / watershed-tuned
            omnipose_runner.py  # standalone: stdlib + numpy + cellpose_omni only; runs in the baseline env
    report/ html.py  svg.py  png.py   # zero-dependency HTML: inline SVG charts, stdlib PNG encoder
    check.py                  # runs the Node parity test
  tests/                      # unittest; fixtures/ (tiny TIFFs, label cases, nvidia-smi outputs), fixture HTTP server
```

`eval/metrics.py` is implemented first (Task 0.4) against the definitions in §13.12. It imports
only numpy and scipy, so the training env can use it.

### 13.3 Environments

| Env | Default location | Contents |
|---|---|---|
| Training | `%LOCALAPPDATA%\webSMLM\segmodel\venv-train` (Windows), `~/.local/share/webSMLM/segmodel/venv-train` (Linux); override `--venv` or `WEBSMLM_SEGMODEL_VENV` (cloud: `/home/user/venvs/segmodel`) | Python 3.12; `torch==2.15.0` (CUDA or CPU build, §13.4); `numpy==2.5.4`, `scipy==1.18.1`, `scikit-image==0.26.0`, `tifffile==2026.10.15`, `safetensors==0.8.0`; `imagecodecs` pinned if a registered dataset needs it. No Omnipose, no aicsimageio. |
| Baseline | `…/venv-baseline` (override `WEBSMLM_SEGMODEL_BASELINE_VENV`) | Python 3.12; `omnipose==1.1.4`, `numpy==1.26.4`, `tifffile==2023.2.28`, `ncolor==1.5.3`, `torch==2.15.0` (same CUDA/CPU choice). ncolor ≥ 2.0 breaks omnipose 1.1.4 (no `unique_nonzero`); numpy ≥ 2 breaks that tifffile. Both were verified on Python 3.12, CPU. |

Rules for the baseline env:
- It never imports the `segmodel` package.
- Images go in and masks come out as `.npy` files listed in a `job.json`; there is no TIFF or
  aicsimageio I/O there.
- Call: `from cellpose_omni import models; m = models.CellposeModel(gpu=use_gpu, model_type='bact_phase_omni'); out = m.eval(img, channels=None, rescale=rescale, mask_threshold=mt, flow_threshold=0, omni=True, cluster=False)`;
  the masks are `out[0]`.
- Weights are pre-downloaded by `download` (registry entry `omnipose-bact-phase`, allowed use
  `baseline`). `CELLPOSE_LOCAL_MODELS_PATH` points at `data/baseline-models/`, so the runner never
  fetches.
- `baseline --setup` creates the env; `baseline` without it fails with the remedy when the env
  is missing.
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
  - Path components ≤ 64 characters and whole paths ≤ 240 characters (`paths.check_len()` refuses
    longer, naming the path). Run id `<yyyymmdd-hhmm>-<name ≤ 16>`.
  - No ANSI colours unless stdout is a TTY. Ctrl+C during `train` writes `last.pt` before exiting.
- **Work dir.** Default `<repo>/temp/segmodel/` (git-ignored); override `--work-dir`. Setup
  refuses with less than 20 GB free.
- **Python discovery.** The current interpreter if it is 3.12; else `py -3.12` (Windows) or
  `python3.12`. Otherwise:
  `segmodel setup: Python 3.12 not found — install it from python.org (Windows: tick "py launcher"), then rerun.`
- **PyTorch selection.**
  - Run `nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader` and parse
    `CUDA Version: X.Y` from plain `nvidia-smi`.
  - Choose the highest CUDA tag in `requirements/torch.toml` whose CUDA version is ≤ X.Y, and
    install `torch==2.15.0` from `https://download.pytorch.org/whl/<tag>`.
  - Without nvidia-smi, use `…/whl/cpu`. `--torch cpu|<tag>` overrides.
  - Verify with `torch.cuda.is_available()` and a 64×64 conv on the device. On failure:
    `segmodel setup: the CUDA build of torch cannot use the GPU (<error>) — update the NVIDIA driver, or rerun with --torch cpu.`
  - The tag list for 2.15.0 is filled at implementation time; this environment cannot reach
    download.pytorch.org.
- **Node.** Setup reports Node ≥ 20 and `tools/node_modules/playwright` as present or missing.
  `check` fails without them:
  `segmodel check: needs Node.js 20+ and the test tools — install Node from nodejs.org, then run "npm --prefix tools install".`

### 13.5 Config file (`config/default.toml`; TOML, read with stdlib `tomllib`)

```toml
[run]      name = "default"; seed = 1234; work_dir = ""          # "" = <repo>/temp/segmodel
[model]    id = "rod-bf-unet16"; name = "Rod bacteria BF/phase U-Net"; version = "1.0.0"
           levels = 4; base_channels = 16; convs_per_level = 2; upsample = "bilinear"; batchnorm = true
           pixel_size_nm = 100.0; pixel_size_min_nm = 65.0; pixel_size_max_nm = 160.0; resample_tol = 0.03
           modalities = ["brightfield", "phase-contrast"]
[input]    norm_lo_pct = 1.0; norm_hi_pct = 99.0; clip = [-1.0, 2.0]; invert = false
[data]     train_sets = ["owner"]; synthetic_fraction = 0.7                  # share of crops from synth when real train data exist
           test_sets = ["owner", "deepbacs-ecoli-bf", "microbeseg", "cas12a-targeting", "cas12a-scrambled", "synth", "ood-negatives"]
           owner_split = { test = 0.2, val = 0.1, min_groups = 3 }
[synth]    n_images = 6000; size_px = 512; margin_px = 64; s_geom = 4; s_opt = 2; workers = 0   # 0 = cpu_count-1
           modality_mix = { brightfield = 0.7, phase = 0.3 }; val_fraction = 0.05; test_fraction = 0.05
[train]    steps = 30000; batch = 32; crop_px = 256; lr = 1.0e-3; lr_min = 1.0e-5; warmup = 1000
           weight_decay = 1.0e-4; grad_clip = 1.0; amp = "auto"            # bf16 if supported, else fp16+GradScaler; CPU: off
           eval_every = 1000; keep_last = 3; num_workers = 0; w_gap = 10.0; dist_weight = 1.0; dist_bg_weight = 0.1
           oom_fallback = true
[augment]  scale = [0.7, 1.4]; rot90_flip = true; rotate_p = 0.5; blur_p = 0.3; blur_sigma_px = [0.0, 1.5]
           illum_p = 0.5; illum_amp = [0.0, 0.3]; gamma_p = 0.3; gamma = [0.7, 1.4]
           noise_p = 0.3; noise_frac = [0.0, 0.05]; requant8_p = 0.2
[export]   dtype = "F16"; post_grid_fg = [0.3, 0.4, 0.5, 0.6, 0.7]; post_grid_h = [0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5]
           min_area_um2 = 0.1; selftest_px = 64; parity_atol = 1e-4; parity_rtol = 1e-3
[ood]      feature = "bott.conv1"; window_px = 256; k = 5; n_reference = 400; retention = 0.95; max_synth_share = 0.25
[eval]     thresholds = "0.50:0.05:0.95"; disable_tf32 = true
[check]    headless = false; gpu = "auto"                                    # auto = test GPU if WebGPU is available
```

In the file, each key sits on its own line; the block above is condensed. Unknown keys are an
error naming the key, and every value is range-checked.

### 13.6 Dataset registry and licences (`datasets.toml`)

```toml
[[dataset]]
name = "deepbacs-ecoli-bf"                 # ^[a-z0-9-]{1,32}$
title = "DeepBacs E. coli brightfield segmentation"
url = "https://zenodo.org/records/5550935/files/<file>.zip"
sha256 = ""                                # "" = unknown: download refuses unless --pin (trust on first use, written to registry.lock.json)
size_bytes = 0
licence = "UNVERIFIED"                     # SPDX id or LicenseRef-…; "UNVERIFIED" never allows train
licence_url = "https://zenodo.org/records/5550935"
licence_verified = false
allowed_use = "test"                       # train | test | baseline
labels = "human"                           # human | human:<annotator> | algorithm:<name>
modality = "brightfield"; organism = "E. coli"; pixel_size_nm = 0   # 0 = read from the files
citation = "Spahn et al., DeepBacs, Commun. Biol. 5:688 (2022)"; doi = "10.1038/s42003-022-03634-z"
format = "zip"; layout = { images = "…/images/*.tif", labels = "…/masks/*.tif" }
```

- **v1 entries.**
  - `cas12a-targeting` and `cas12a-scrambled`: the GitHub raw URLs at the `SPTPALM_REVISION` in
    `tests/lib/datasets.mjs`. Licence CC-BY-4.0, test, `labels = "algorithm:fiji-watershed-macro"`,
    119 nm/px. These are the 8-bit `procBrightfield` fields of 243×248 px (187 cells) and 242×244
    px (337 cells). Files already verified under `temp/sptPALM-Python/experimental_data/` are
    reused.
  - `deepbacs-ecoli-bf` (Zenodo 5550935) and `microbeseg` (Zenodo 6497715, phase contrast): test
    until their licences are verified.
  - `omnipose-bact-phase`: `raw.githubusercontent.com/kevinjohncutler/omnipose-models/main/bact_phase_omnitorch_0`,
    26,556,243 bytes, `LicenseRef-Omnipose-NonCommercial`, baseline.
- **sha256 values.** GitHub-hosted sha256 values are filled in during implementation. Zenodo ones
  are filled with `--pin` on the owner's PC; this environment cannot reach Zenodo.
- **Enforcement.** `allowed_use = "train"` requires `licence_verified = true` and a licence in
  {MIT, BSD-2-Clause, BSD-3-Clause, Apache-2.0, CC0-1.0, CC-BY-4.0}. Anything with
  `labels = "algorithm:*"` is scored as **agreement**, never accuracy. `prepare` refuses to put a
  test or baseline dataset into a train or val split.
- **Licence acceptance.**
  - `download` prints, per dataset: name, licence, URL, allowed use, citation and size.
  - It requires `--accept-licences` or a typed `yes`, once per dataset and licence.
  - Acceptance is recorded in `data/licences_accepted.json` as `{name, licence, sha256, accepted_at}`.
  - A changed licence or sha256 asks again; a non-interactive run without the flag fails.
- **Download behaviour.**
  - HTTP Range resume into `<file>.part`, 3 retries with backoff; honours `HTTPS_PROXY` and
    `--ca-bundle`.
  - Size and sha256 are verified before renaming. A mismatch moves the file to `<file>.bad` and
    fails.
  - Zip extraction refuses absolute paths, `..` and over-long names.
  - Every dataset ends in a summary table: downloaded, verified, failed with reason. Any failure
    exits non-zero; `all` continues past a failed dataset only with `--allow-missing NAME`.

### 13.7 Owner's data folder (`<work>/data/owner/`)

```
owner/dataset.toml   # licence = "MIT"; allowed_use = "train"; labels = "human"
                     # [microscope] modality, objective_na, condenser_na, immersion_n, medium_n, wavelength_nm,
                     #              pixel_size_nm, camera = "scmos"|"emccd", gain_e_per_adu, offset_adu, read_noise_e, bit_depth
owner/manifest.csv   # image,strain,day,slide,field,frame,pixel_size_nm,modality,defocus_um,labels_A,labels_B,split,notes
owner/defocus.csv    # file,z_step_nm,focus_index,pixel_size_nm,labels   (optional; labels = in-focus instance mask)
owner/<any subfolders with the TIFFs named in the CSVs>
owner/raw_unlabelled/  # optional extra brightfield images for style matching (§13.9); never scored
```

- Paths in the CSVs are relative to `owner/`. `day` is YYYY-MM-DD. Empty cells use defaults:
  frame 0; pixel size and modality from `dataset.toml`; automatic split.
- `labels_A` and `labels_B` are instance label TIFFs (0 = background).
- Training uses annotator A. Test images are scored against A and B, and the B-vs-A score is
  reported as the human-agreement ceiling.
- Without `dataset.toml` the folder is ignored, with a logged line. A licence outside the train
  allowlist makes the owner's images test-only.

### 13.8 `prepare`

- **Common format.** Per image: `prepared/<set>/<image_id>/image.tif` (float32, original values),
  `labels_A.tif`/`labels_B.tif` (uint16, or uint32 above 65,535), and `meta.json`.
  - `meta.json` = `{set, image_id, source_file, source_sha256, pixel_size_nm, modality, organism, strain, day, slide, field, labels_kind, annotator, licence, allowed_use, split}`.
  - `image_id` = `<set>__<first 8 hex of source_sha256>`.
- **Splits** (`splits.json` = `{groups:{group_key:[ids]}, train:[ids], val:[ids], test:{set:[ids]}}`):
  - The group key is `(set, strain, day, slide)`; whole groups go to one split, never cells or
    tiles.
  - Owner automatic split: seeded group shuffle, then test until ≥ 20% of images (≥ 1 group), val
    ≥ 10% (≥ 1 group), the rest train.
  - With fewer than `min_groups` groups the split is refused:
    `segmodel prepare: only <n> slide/day groups — fill the split column in owner/manifest.csv.`
  - Test-only sets go wholly to `test.<set>`.
- **Leakage check** (fails on any hit):
  - the same group in two splits;
  - an identical `source_sha256` in two splits;
  - near-duplicates: 64×64 area-resampled, z-scored thumbnails with Pearson r > 0.98 across
    splits;
  - a synth hash collision with a real image.
- **Cell statistics.** `cell_stats.json` per strain, from human labels on the train split:
  - width = 2·max(EDT) − 1;
  - length = max Feret diameter;
  - both in µm, as median, IQR and log-normal fit.

### 13.9 Synthetic generator (own code from the papers; SyMBac ideas only, no SyMBac code)

Per image:
1. **Geometry.** A canvas of size_px + 2·margin camera pixels at the model pixel size p_t (100 nm).
   Cells are capsules: a segment (two end points) plus radius r = W/2. Defaults:
   - W ~ N(0.85, 0.08) µm clipped [0.5, 1.4];
   - L (tip to tip) ~ LogNormal(median 2.5 µm, σ_log 0.30) clipped [1.0, 8.0];
   - both replaced by `cell_stats.json` fits when present.

   Packing:
   - **Scattered** (p 0.6): sequential random insertion at area fraction ~ U(0.02, 0.35). A
     capsule is rejected if its segment distance to any placed capsule is < r1 + r2 + gap, with
     gap ~ U(0, 0.1) µm. At most 20·n attempts.
   - **Colony** (p 0.4): 1–4 founders. Cells grow and divide at 2·L_median·N(1, 0.1); daughters
     are placed end to end with ±5° jitter; 50 push-apart relaxation iterations per generation,
     until U(20, 200) cells.

   Dividing cells (p 0.2) get a septum: thickness × (1 − d·exp(−(s/0.15 µm)²)) along the axis
   coordinate s from mid-cell, with d ~ U(0.2, 0.8); still one cell. Debris (p 0.5 of images):
   Poisson(8) discs of radius U(0.1, 0.4) µm, absorption U(0.2, 1.0) µm⁻¹, Δn U(0, 0.1); labelled
   background.
2. **Rasterisation.**
   - Labels on the s_geom = 4× grid: a sub-pixel belongs to a capsule if its centre is within r of
     the segment.
   - A camera pixel takes the label covering ≥ 50% of its 16 sub-pixels, else background.
   - Thickness t = 2·sqrt(r² − d²) (d = distance to the segment) on the 4× grid, times
     (1 + 0.05·Gaussian-filtered noise) as texture, box-averaged to the s_opt = 2× optics grid.
3. **Object.** o = exp(−κ·t)·exp(i·(2π/λ)·Δn·t), with per-cell Δn ~ U(0.02, 0.06) and
   κ ~ U(0, 0.05) µm⁻¹.
4. **Imaging.** Abbe partially coherent imaging (Goodman; Born & Wolf) on the optics grid.
   - I = (1/N_s) Σ_s |F⁻¹[ O(f − f_s) · P(f) · R(f) · H_z(f) ]|².
   - Objective pupil: P = 1 for |f| ≤ min(NA_o, n_m)/λ.
   - Defocus: H_z = exp(i·2π·z·sqrt((n_m/λ)² − |f|²)). The sign is a model convention; z is drawn
     symmetric around 0.
   - Source points f_s are snapped to grid frequencies, so one forward FFT of o serves all of
     them.
   - **Brightfield.** R ≡ 1. Source: N_s = 21 points on a Fermat spiral filling the disk
     |f| ≤ NA_c/λ.
   - **Phase contrast** (positive). Source: N_s = 24 equally spaced points on the annulus centre
     radius ρ_c·NA_o/λ. Phase ring R = γ·exp(iπ/2) for | |f| − ρ_c·NA_o/λ | ≤ w·NA_o/(2λ),
     R = 1 elsewhere.
   - Divide by the empty-field image. Block-mean 2×2 to camera pixels. Crop the margin.

   Parameter priors:
   - λ ~ U(0.50, 0.65) µm; NA_o ~ U(1.25, 1.49); n_m ~ U(1.33, 1.34).
   - BF: NA_c ~ U(0.15, 0.55), z ~ U(−1.0, 1.0) µm.
   - PC: ρ_c ~ U(0.70, 0.85), w ~ U(0.06, 0.12), γ ~ U(0.10, 0.30), z ~ N(0, 0.3) clipped ±0.8 µm.
   - `optics_calibration.json` replaces the priors with ±10% around the fitted values, and z with
     the series' range.
5. **Illumination.** × (1 + a·g + b·ramp): g is a low-pass random field (Gaussian σ = 0.3·size,
   max |g| = 1), a ~ U(0, 0.25); the ramp is linear in a random direction, b ~ U(0, 0.15).
6. **Camera.** The same model as webSMLM's `applySimCameraNoise()` (`webSMLM.html:4834`).
   Expected photoelectrons λ = I·B, with background B ~ LogU(500, 20000) e⁻/px.
   - sCMOS (p 0.9): ADU = ⌊offset_map + (Poisson(λ) + σ_r·N(0,1))/g + 0.5⌋, clipped to
     [0, 2^bits − 1], with g ~ U(0.25, 2.0) e⁻/ADU and σ_r ~ U(1, 3) e⁻.
   - EMCCD (p 0.1): n = Poisson(QE·λ + CIC), Gamma(n, 1), + (σ_r/EM)·N; QE 0.9, EM ~ U(10, 300),
     CIC 0.002.
   - offset_map ~ N(offset, offset_std) per pixel, offset ~ U(50, 500), std ~ U(0, 3); bits ∈
     {16: 0.7, 12: 0.3}.
   - Then with p 0.3 a "processed 8-bit" export: a linear stretch of [P0.1, P99.9] to 0–255,
     rounded (as the owner's `procBrightfield` files).
7. **Style matching** (p 0.5, only when real train-split or `raw_unlabelled` images exist; never
   val or test). Pick a random real image R:
   - radial power-spectrum matching: Fourier amplitude × sqrt(P_R(k)/P_S(k)), radially smoothed,
     gain clipped to [0.5, 2];
   - then histogram matching to R.
   - Labels are unchanged.

Every drawn value is written to `meta.json`. Each image is seeded by (run seed, image index), so
images are reproducible in any order and with any number of processes. `calibrate` fits
(NA_c, z0, Δn, λ, extra Gaussian blur σ) by Nelder–Mead (`scipy.optimize.minimize`, bounded).
The objective is the normalised MSE between the defocus-series frames and renders of capsules fit
to the in-focus labels (centroid, orientation and length from moments, width from EDT), over all
z.

### 13.10 `train`

- **Model.** `SegUNet(levels, base, convs, upsample, batchnorm)`:
  - Conv2d(k3, padding 1) → BatchNorm2d → ReLU blocks; MaxPool2d(2);
    `nn.Upsample(scale_factor=2, mode='bilinear', align_corners=False)`; `torch.cat([skip, up], 1)`;
    a 1×1 head with 2 logits.
  - `to_graph()` emits §4.1 nodes with the op ids of §3.4. The default config gives 1,962,354
    parameters after BN folding.
- **Data.**
  - Synthetic and real images are normalised as whole images (§5.2–5.3), after resampling real
    images to p_t (§5.5; labels by nearest: source = ⌊(i+0.5)·scale⌋).
  - Augmentation happens before normalisation for intensity terms (`[augment]`) and after it for
    geometry. The scale aug resamples image and labels; targets (§6.1, gap weights) are computed
    after augmentation.
  - Crops are `crop_px` square.
  - Batch mix: a real train crop with probability 1 − `synthetic_fraction` when real train data
    exist.
- **Loss.** L = L_fg + `dist_weight`·L_dist.
  - L_fg = Σ w·BCEwithLogits(z_fg, y) / Σ w, with w = 1 + `w_gap`·[background pixel with ≥ 2
    distinct instance labels in its 5×5 neighbourhood].
  - L_dist = Σ v·BCEwithLogits(z_d, t) / Σ v, with v = 1 on foreground and gap pixels,
    `dist_bg_weight` elsewhere.
- **Optimiser.** AdamW (lr 1e-3, wd 1e-4); 1,000-step linear warm-up, then cosine to 1e-5;
  gradient clip 1.0.
- **Mixed precision.** On CUDA: bf16 autocast if `torch.cuda.is_bf16_supported()`, else fp16 with
  GradScaler. Master weights stay f32.
- **Defaults for 24 GB.** batch 32, crop 256. On `torch.cuda.OutOfMemoryError`:
  - halve the batch, down to 4, scaling lr linearly;
  - then crop 256 → 192 → 128;
  - log the effective values and record them in the run.
- **Seeds.** Python, numpy and torch, plus per-worker seed = seed + 1000·epoch + worker_id.
  Bit-exact reproducibility is promised on CPU only.
- **Data loading.** `num_workers = 0` means min(8, cpu_count − 1). Pre-generated synth on disk;
  `persistent_workers`; `pin_memory` on CUDA.
- **Evaluation during training.** Every `eval_every` steps: val pooled mAP (§13.12) through the
  full §5 pipeline at the default post params. `best.pt` is chosen by real-val mAP, or by synth
  val when there is no real val.
- **Checkpoints.** Every `eval_every` steps: model, optimiser, scheduler, scaler, every RNG state,
  step and sampler state. `--resume` continues from `last.pt`. `train_log.jsonl` holds one JSON
  object per logging step.

### 13.11 `export`

1. Load `best.pt` in eval mode. Fold every BN into its conv:
   - w′ = w·γ/sqrt(var + ε);
   - b′ = (b − mean)·γ/sqrt(var + ε) + β.

   Verify folded against unfolded on 4 random 256² inputs to ≤ 1e-5·(1 + |ref|).
2. Refuse any module outside: Conv2d (k ∈ {1,3}, stride 1, dilation 1, groups 1, zeros padding
   (k−1)/2, bias), folded BatchNorm2d, ReLU, MaxPool2d(2,2), Upsample(×2, nearest or bilinear with
   align_corners=False), Identity, and Dropout (removed).
3. Cast the weights to `dtype`: F16 by default, or I8 symmetric per output channel with
   s = max|w|/127. Biases stay F32. Build the **deployed** model from the dequantised weights;
   steps 4–9 use only it.
4. Proxy check (`proxy32.py`, numpy direct convolution in f32 with a fixed (ci, ky, kx) order)
   against torch on the self-test input and 2 real images. Refuse if the difference exceeds
   tolerance/3 (research-d §2.9).
5. Self-test: a seeded synthetic 64² image, normalised; torch CPU f32 output after output
   activations.
6. Post-processing defaults: a grid over `post_grid_fg` × `post_grid_h` maximising real-val
   pooled mAP (synth val if there is no real val). Then metrics on every test set at those
   defaults (§13.12), and OOD reference and threshold (§11.2).
7. `training_data.sha256` = SHA-256 of the sorted lines `<source_sha256> <labels_sha256>` of all
   train and val images, plus a line `synth <synth config sha256>`.
8. Write the file with the two-pass writer. Re-read it with the kit's pure-Python reader *and*
   `safetensors`, and verify both hashes and the manifest.
9. `parity-cases.safetensors` holds five cases:
   - two synth test images (512²);
   - one real test image at its native pixel size;
   - one image at 119 nm/px (forces resampling);
   - one 1024×1536 image (forces GPU tiling at the default limits).

   Per case: raw `F32` input, `pxnm` (in the case metadata), expected `fg`/`dist` (native grid),
   `labels` (I32), `features` and `ood_score`. All are produced by `eval/pipeline.py` on CPU.

### 13.12 `eval` and `baseline`: exact metric definitions (`eval/metrics.py`)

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
| Width error | width(X) = 2·max(EDT(X padded by 1 px of background)) − 1 px (a straight rod w pixels across gives w). Δw = width(P_j) − width(G_i) per pair matched at 0.5. Reported: median Δw, median \|Δw\|, in px and nm. |
| Foreground IoU | \|G>0 ∩ P>0\| / \|G>0 ∪ P>0\| (1 if both empty). |
| Count error | (n_P − n_G)/n_G; `null` when n_G = 0. |
| Kind | `accuracy` iff the labels are human; `agreement` otherwise. The Cas12a masks come from the lab's Fiji watershed macro, so scores against them are "agreement with Fiji watershed" and never appear in accuracy tables. |

- **Result JSON** (`results.py`, one file per method × set): `{method, set, kind, labels,
  thresholds, pooled:{tp[],fp[],fn[],ap[],mAP,F1_50,precision_50,recall_50},
  per_image_mean:{ap[],mAP,F1_50}, split_merge:{…}, boundary:{hd95_px_median, hd95_px_mean,
  hd95_nm_median, n_pairs}, width:{err_px_median, abs_err_px_median, err_nm_median, n_pairs},
  foreground_iou, count_error, ood:{flag_rate, scores[]}, images:[{id, n_gt, n_pred, ap[], mAP,
  F1_50, …}]}`.
- **Methods.**
  - `model:<id>-<version>`: the §5 pipeline in Python, CUDA with TF32 disabled.
  - `watershed-default`: `h_watershed_labels` on the raw image with webSMLM's source defaults
    (H = 5% of range, threshold = min, flooding 100, invert off).
  - `watershed-tuned`: a grid on val per set — H ∈ {2.5, 5, 10, 20}% of range; threshold ∈ {min,
    P10, P30}; invert ∈ {off, on}.
  - `omnipose`: the §13.3 call, with `mask_threshold` ∈ {−1, 0, 0.3} and rescale ∈ {None, p/65}
    tuned on val.
- **Human ceiling.** Annotator B vs A on owner test images.
- **Gate 5 (Phase 3, `eval --downstream`).** webSMLM CLI headless `sptTrack` on the Cas12a CSVs
  with each method's masks. Molecule-to-cell assignment agreement = the fraction of localizations
  with the same cell (via matched cells) or the same background status. Per-cell D: the median of
  |D_a − D_b|/D_b over matched cells against sptPALM-Python with the owner's Omnipose masks.

**Provisional ship targets** for v1 on owner-test vs annotator A (the owner may revise them at
STOP 3):
- F1@0.5 ≥ 0.90;
- merges + splits ≤ 3 per 100 cells;
- median |Δw| ≤ 1 px;
- mAP ≥ watershed-tuned + 0.10, and ≥ Omnipose − 0.05;
- gate 6 as in §11.2.6.

### 13.13 `report`

`runs/<id>/report.html` is one self-contained file ≤ 25 MB with no external URLs except citation
links. It has inline SVG charts from `report/svg.py` and base64 PNG thumbnails from the stdlib
`report/png.py` (≤ 512 px, ≤ 48 images). Sections:
1. Run config and environment (GPU, VRAM, torch, CUDA, Node).
2. Data sources with licence, allowed use, counts and pixel sizes.
3. The split table with groups and the leakage-check result.
4. Sample grids: real images, synthetic images per modality, label overlays.
5. Training curves (loss terms, lr, val mAP).
6. Metrics tables per set for model, watershed-default, watershed-tuned and Omnipose, with the
   accuracy and agreement sections separate.
7. Per-image predictions with TP (green), FP (magenta) and FN (red) outlines.
8. OOD score histograms with the threshold and the negatives.
9. The post-processing grid heat map.
10. Check (parity) results.
11. The exported file's header summary.

### 13.14 `check`

Runs `node tests/cpu/test-segmodel-parity.mjs --model <abs> --cases <abs> --json <run>/check.json [--headless]`
from the repository root. The test loads the file through the real **Load model** path. For every
case it compares, on the CPU and, when WebGPU is available, the GPU:
- maps against the §4.6 tolerances;
- features and OOD score;
- labels: identical count and matched IoU ≥ 0.99.

Any failure makes `check` exit non-zero, with the per-case table in `check.json` and the report.

---------------------------------------------------------------------------------------------------

## 14. Test plan

Browser tests use `tests/lib/launch.mjs`. It gains `launchPage({headless, args})` and the
environment variable `WEBSMLM_TEST_WEBGPU=swiftshader`, which adds `--enable-unsafe-webgpu
--enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader
--disable-vulkan-surface`. In the container, run them as
`WEBSMLM_TEST_WEBGPU=swiftshader xvfb-run -a node <test>`. GPU tests print a skip, with the
reason, when `checkGpu()` reports no WebGPU. They read results with `writeResults()` and add
package scripts named as below.

The committed fixtures live in `tests/fixtures/segmodel/` (≤ 200 KB in total) and are made by
`segmodel.py fixtures`:
- **A** `tiny-d2-bilinear-f16`: D = 2, c0 = 4, n = 2, bilinear, F16, two sigmoid outputs, C = 16
  OOD, 32² self-test.
- **B** `tiny-d3-nearest-i8`: D = 3, c0 = 6, n = 1, nearest, I8 with scales, plus a third
  `aux` output with act `none`, and different post-processing defaults. This is gate 3.

Both are trained for 300 CPU steps on 64² synth, so the masks are meaningful. Each has a
`*.cases.safetensors` file: inputs at 100 nm/px and at a resampled pixel size, maps, labels,
features, OOD scores (one case below the threshold, one above), and numpy percentile and resample
values.

| File | Asserts | Tolerance | run-suite |
|---|---|---|---|
| `tests/io/test-segmodel-format.mjs` (`io:test:segmodel-format`) | Sniff false on TIFF LE/BE, BigTIFF, ND2, FITS, JSON and CSV bytes. Fixtures A/B parse. Every R0–R14 refusal: a variant written by `tests/lib/segmodel-fixture.mjs` (Node writer with `node:crypto` SHA-256) yields the exact message prefix. Manifest swap of two same-shape tensors detected. Misaligned tensor read. F16 table equals the `Float16Array` path. BF16 and I8 decode. | exact | yes |
| `tests/cpu/test-segmodel-cpu.mjs` (`cpu:test:segmodel-cpu`) | Naive = row-streaming conv. Upsample docstring known answers. Maxpool. `segTileHalo` = formula for D = 2..5, n = 1..3, both modes. Buffer plan for T-ref gives 2 scratch slots. Tiled = untiled with forced small tiles. Worker = main thread. Fixture A/B self-tests. Percentile and resample = numpy values. `segPostDistanceWatershed` = Python labels from the same maps. Fixture B runs with no code path specific to it. | bit-exact; self-test ≤ 1e-4 | yes |
| `tests/gpu/test-segmodel-gpu.mjs` (`gpu:test:segmodel-gpu`) | GPU vs CPU maps and features on fixtures A/B and a 512² input. GPU tiled = untiled. Small-limit run: `limitsOverride {maxStorageBufferBindingSize: 4 MiB, maxBufferSize: 8 MiB}`, `arenaBytes 16 MiB` → ≥ 4 tiles, identical to untiled. `wg2D [8,8]` variant. Device loss simulated between tiles (test hook sets `engine.available=false`) → CPU fallback equals CPU. `shouldStop` mid-run → `{cancelled:true}`. | §4.6 | yes (skips without WebGPU) |
| `tests/cpu/test-segmodel-ui.mjs` (`cpu:test:segmodel-ui`) | segMethod lists Watershed plus the disabled placeholder, then a named entry after load, with the placeholder gone. Load model is enabled only with Apply. Load data routes a model with the movie and `lastResult` intact. Row visibility per method. `clearSegmentationForNewData` keeps models. Imported mask then a control change regenerates. A threshold change does not re-run the network (forward counter). The `loadSegModel("name")` terminal shadow. `logCmd` lines. A settings JSON with an unknown model key → the §6.4 message and Watershed kept. Pixel-size warning and 4× refusal. OOD line for the above-threshold case and none for the below one. Show image/opacity unchanged. LRU eviction at 5 models. | exact strings | yes |
| `tests/cpu/test-segmodel-headless.mjs` (`cpu:test:segmodel-headless`) | `analyze({segmentationModel, segmentationSource, sptTrack})` labels = the interactive run. The three throws of §9. A CLI run with `--segmentationModel --segmentationSource --out` writes `segmentation.tif` equal to `result.segmentation.labels`. | exact | yes |
| `tests/livestream/test-segmodel-livestream.mjs` (`livestream:test:segmodel`) | During a session, `pushSourceImage` segments exactly once and chunks never segment. Two sources pushed back to back → only the second commits. A size mismatch is refused. | exact | yes |
| `tests/cpu/test-segmodel-parity.mjs` (`cpu:test:segmodel-parity`) | §13.14. Without arguments it runs on fixtures A/B. | §4.6 | yes (fixture mode) |
| `tests/gpu/bench-segmodel.mjs` (`gpu:bench:segmodel`) | §12 latencies, real paints, CPU workers/main/GPU, adapter info. `--full` adds 2048². | report | yes (bounded) |
| `tools/segmodel/tests/test_registry.py` | Schema; licence acceptance (refused without the flag non-interactively; record written; re-ask on change); a train allowlist violation is refused. | — | kit |
| `…/test_download.py` | Fixture HTTP server (`ThreadingHTTPServer` with Range): resume, size and sha mismatch → `.bad`, `--pin` writes the lock, zip traversal refused, failure summary non-zero. | — | kit |
| `…/test_env.py` | `nvidia-smi` outputs (none, CUDA 12.6, 13.0) → the torch tag; Python discovery on Windows (mocked `py`). | — | kit |
| `…/test_prepare.py` | Group split determinism; leakage hits (same group, same hash, near-duplicate); test-only sets never in train. | — | kit |
| `…/test_synth.py` | Capsule area = πr² + 2r·(L−2r) ±1%; sub-pixel shift moves the centroid; labels disjoint; BF pure-phase object: low contrast in focus, contrast sign flips between ±z; PC: cell below background with a brighter halo; sCMOS variance = λ/g² + σ_r²/g² (±3%); EMCCD variance ≈ 2λ; 8-bit export; histogram matching CDF. | as stated | kit |
| `…/test_targets.py`, `test_model.py`, `test_export.py` | EDT target max 1 per instance and septum < 0.2; gap weights; param count 1,962,354; BN fold ≤ 1e-5; exporter refusals (ConvTranspose2d, align_corners=True); hashes; reader round trip; I8 and F16 dequantisation. | — | kit |
| `…/test_metrics.py` | Hand cases: identical → mAP 1; both empty → 1; a missed cell; a 2→1 merge counts 1 merge / 2 merged_gt; a 1→2 split; a rod shifted 1 px gives HD95 = 1; a 9-px rod width = 9; pooled vs per-image. | exact | kit |
| `…/test_postprocess.py` | `h_watershed_labels` = labels computed by webSMLM's `hWatershedLabels` (JSON fixtures exported by a Node script); `percentile_linear` = `np.percentile` ±1 ulp; resample = torch AA ≤ 1e-5. | exact | kit |
| `…/test_report.py`, `test_smoke.py` | Report self-contained (no external `src`/`href` except citations) and ≤ size cap. `segmodel.py all --config config/smoke.toml --offline` (synth 16×128², 50 steps, eval, export, check if Node is present) finishes on CPU in ≤ 10 min. | — | kit |

The kit's tests run with `python tools/segmodel/segmodel.py test` (in the cloud:
`/home/user/venvs/segmodel/bin/python -I tools/segmodel/segmodel.py test`). The existing
`test-watershed.mjs`, `test-watershed-ui.mjs`, `test-foundation.mjs` and `test-load-clears-state.mjs`
are re-run after every change that touches their modules.

---------------------------------------------------------------------------------------------------

## 15. Documentation to update

- **`docs/DOCUMENTATION.md`**:
  - §2 spt prose (lines 2099–2153): methods, Load model, the model rows, OOD warnings.
  - §1 controls → terminal table: Load model → `loadSegModel(file)`.
  - §3 spt-params table (lines 3660–3666): `segMethod` values and the two new rows.
  - §8 headless: `segmentationModel` and `segmentationSource`; CLI flags.
  - §9 references: U-Net, Naylor 2019, SyMBac (Hardo et al., BMC Biol 2022), Omnipose (Cutler et
    al., Nat Methods 2022) as comparator, SC-MAPS (kNN OOD idea), Abbe imaging and Zernike phase
    contrast.
  - A new subsection "Segmentation model file (contract 1)" summarising §3–4.
  - The `<!-- HINT:spt -->` block (3678–3692): a paragraph after the method paragraph, in sidebar
    order (method → Load model → model rows → OOD warning). Then run `node tools/sync_hints.mjs`
    and `--check`.
- **`CLAUDE.md`**:
  - a new `segmodel` module bullet (file contract, sniff, worker family, GPU kernels and
    defaults-only limits, map cache, `segJob`);
  - spt: the method dispatch and the `'model'` source tag;
  - in/out: the safetensors sniff;
  - pipeline: Load data routing before `loadMovieFiles()`;
  - workers: the seg worker family;
  - gpu: the seg kernels;
  - validating changes: the new tests and the kit's tests.
- **`CHANGELOG.md`**: a 0.13.5 row (or the next) describing the feature.
- **`docs/REFACTOR_PLAN.md`**: later models and what each needs:
  - Omnipose-style flows: a `flow-euler` post-processing id and a 3-channel head; no new ops.
  - Cell-TRACTR: contract 2 with matmul, softmax, layer norm, GELU and attention, plus a
    multi-frame input.
  - DINOSim: contract 2 ViT ops, a patch embedding and a prompt-similarity post-processing.
  - Also: the virtual-concat arena (v2), int8 on the GPU, and `requiredLimits` above the
    defaults.
- **`docs/design/README.md`**: a row for this document.
- **`tools/segmodel/README.md`**: the owner's guide.
- **Build housekeeping**: a build-letter bump, a MODULE INDEX refresh (new `segmodel` row) and the
  version log line, per CLAUDE.md.

---------------------------------------------------------------------------------------------------

## 16. Left to the builder, and open questions

### 16.1 Left to the builder (within this spec)

- **CPU conv.** Loop blocking beyond the 4-output-channel row streaming, as long as it stays
  bit-identical to the naive oracle.
- **WGSL.** Register blocking and tuning (COB, CIB, pixels per invocation); the GAP kernel's
  internal decomposition.
- **Post-processing threading.** Whether post-processing on very large images moves into a
  worker; the main thread is acceptable in v1.
- **Small surfaces.** The exact live-bridge CLI for pushing a source image; report styling;
  vectorisation or torch-on-GPU acceleration of the synthetic optics.
- **Pins.** The CUDA tag table for torch 2.15.0, the `imagecodecs` pin, and whether requirement
  files carry hashes.
- **Text.** Wording of log lines not quoted in this document, following CLAUDE.md conventions.
- **Test hooks.** Their exact names (`limitsOverride`, the device-loss hook, the forward counter),
  kept out of PARAMS and the UI.

### 16.2 Open questions for the owner (ranked; each changes what gets built)

1. **Licence of your own images and annotations.** May they train a model distributed under MIT
   (allowed use `train`)? If not, v1 trains on synthetic data only, and your annotations become
   test-only.
2. **Distribution of the v1 model file.** Is it a GitHub release asset only (the spec's default:
   the app has no built-in model), also committed under `models/`, or embedded in `webSMLM.html`
   (about +5.6 MB as base64, always available offline)?
3. **Modality scope.** One combined brightfield + phase-contrast model (the default; synthetic mix
   70/30), or brightfield only? Brightfield only would make the phase-contrast test set
   (microbeSEG) a secondary check.
4. **Training pixel size.** 100 nm (the default; your 119 nm data are resampled ×1.19 at runtime),
   or 119 nm (no resampling for your data; the 65–90 nm public sets are downsampled)?
5. **Public data for training.** Once the DeepBacs and microbeSEG licences are verified on Zenodo,
   may they also be used for training (they are test-only in the spec's default)?
6. **Persistence.** Should loaded models persist across page reloads (IndexedDB, with the same
   checks on reload), or stay session-only (the default)?
7. **Omnipose baseline.** Is your use of the Omnipose baseline non-commercial? If not, the
   `baseline` step drops Omnipose and keeps only watershed baselines.
