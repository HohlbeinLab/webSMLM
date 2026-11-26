# tools/segmodel — the training kit for webSMLM's learned segmentation models

`tools/segmodel` is a Python kit that makes and checks the model files webSMLM's
**Segmentation method → Load model** reads (the file format is described in
`docs/DOCUMENTATION.md`, "Segmentation model file (contract 1)"; the binding design, including
the whole kit, is `docs/design/live-segmentation.md` §13). It is not part of the app:
`webSMLM.html` runs without it and never reads this folder.

## What Phase 1 has

Phase 1 is the runtime in `webSMLM.html`; the kit has the minimum that the runtime's tests need:

- `segmodel.py fixtures`: the seeded test fixtures. Fixture A (depth 2, bilinear upsampling, F16
  weights) and fixture B (depth 3, nearest upsampling, I8 weights with a third output) are valid
  model files, each with a cases file holding the kit's reference results (PyTorch float32 forward,
  percentiles, resampling, labels, the out-of-range score) for a few input images and pixel sizes.
  The weights are seeded initialisations, not trained.
- `segmodel.py fixtures --bench`: one seeded-initialisation file of the v1 topology (depth 4,
  16 base channels, 1.96 M parameters) for the latency bench. Latency does not depend on the weights.
- `segmodel.py test`: the kit's unit tests (the U-Net and its graph export, the safetensors writer and
  reader, batch-norm folding and quantisation, the percentile loader mirror, the metrics, the
  baselines, the synthetic capsule generator and the Node bridge).
- A Node bridge (`node/websmlm-bridge.mjs`) that slices webSMLM's own pure functions out of
  `webSMLM.html` by name and runs them on numpy arrays, so the kit calls the exact code the browser
  runs instead of porting it (the watershed, the percentile normalisation, the resampling, the
  out-of-range score, the camera-noise chain). The list of names is `APP_FUNCTIONS` in that file; a
  test fails when a name stops resolving.

The model file itself, the training data generator, training, tuning, export, evaluation and the
report arrive with Phase 2 (`docs/design/live-segmentation.md` §13). Until then `fixtures --trained`
exits with a message, and no model ships with webSMLM.

## Prerequisites

- A training environment: a Python 3.12 virtual environment with torch 2.15.0, numpy, scipy and
  safetensors. `segmodel.py` itself needs only the standard library: it re-runs itself inside that
  environment. The default place is `%LOCALAPPDATA%\webSMLM\segmodel\venv-train` on Windows and
  `~/.local/share/webSMLM/segmodel/venv-train` elsewhere; set `WEBSMLM_SEGMODEL_VENV` to use another.
  `python tools/segmodel/segmodel.py setup` creates or repairs it from `requirements/` (Python 3.12 is found with
  `py -3.12`, `python3.12` or `uv python find 3.12`; the PyTorch build follows `nvidia-smi`, `--torch cpu` forces the
  CPU build, `--recreate` rebuilds the environment) and writes `temp/segmodel/env.json`.
- Node.js 20 or newer on the `PATH` (the bridge).
- The test tools, once: `npm --prefix tools install` (Playwright and Chromium, for the browser
  tests that consume the fixtures; the kit's own bridge needs only Node).

## Commands

Run from the repository root.

```sh
# the four fixture files (two models and their cases files), under 200 KB in total
python tools/segmodel/segmodel.py fixtures --out tests/fixtures/segmodel

# the latency-bench model (written to temp/segmodel/bench/, which git ignores)
python tools/segmodel/segmodel.py fixtures --bench

# the kit's unit tests, including the end-to-end CPU smoke run (tests/test_smoke.py, up to 10 minutes);
# set WEBSMLM_SEGMODEL_SKIP_SMOKE=1 to leave the smoke run out
python tools/segmodel/segmodel.py test
```

Regenerating the fixtures gives the same bytes; the browser tests pin their hashes, so a change to
the generator must regenerate the files and update the tests in the same commit. The command stops
with a message when the fixtures exceed their 200 KB budget: shrink the cases, do not raise the budget.

The browser tests and the bench that use these files live in `tests/` (see `tests/README.md`):

```sh
node tests/io/test-segmodel-format.mjs
node tests/cpu/test-segmodel-cpu.mjs
node tests/cpu/test-segmodel-ui.mjs
node tests/cpu/test-segmodel-headless.mjs
node tests/cpu/test-segmodel-parity.mjs [--adapter default|high|both]
node tests/gpu/test-segmodel-gpu.mjs          # needs WebGPU; prints SKIP without it
node tests/livestream/test-segmodel-livestream.mjs
node tests/gpu/bench-segmodel.mjs [--full]    # needs fixtures --bench first
```

`test-segmodel-parity.mjs` also checks any model file against its cases file:
`--model <file.safetensors> --cases <file.cases.safetensors> [--json <path>]`.

## Troubleshooting

- **`no training environment at …`**: `segmodel.py` could not find the virtual environment. Run
  `python tools/segmodel/segmodel.py setup`, or point `WEBSMLM_SEGMODEL_VENV` at a Python 3.12
  environment with torch 2.15.0, numpy, scipy and safetensors.
- **`needs Node.js 20+ and the test tools`**: install Node.js, then run `npm --prefix tools install`.
- **The bench prints SKIP**: its model file is missing; run `python tools/segmodel/segmodel.py fixtures --bench`.
- **A GPU test prints SKIP**: the browser has no WebGPU adapter; the CPU tests still run.
- **On a laptop with two GPUs** Chrome picks the integrated one. The parity test's `--adapter high`
  and the bench use `--force_high_performance_gpu` to reach the discrete one
  (`launchPage({highPerfGpu: true})`, or `WEBSMLM_HIGH_PERF_GPU=1`).
