# Segmentation v3, P1: flow targets, gradient-flow tracking, flow heads — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Cellpose-style flow targets, a `flow-tracking` post-processing that decodes foreground + distance + two flow maps into instance labels, and four-output heads in the training kit, all on the unchanged contract-1 runtime and v2 architecture.

**Architecture:** Flow targets are computed on the device from the augmented label image (`train/flows.py`). The app gains one pure function `segPostFlowTracking()` (sliced into the kit through the bridge like `segPostDistanceWatershed`), a new accepted postprocess id, and two more output maps carried through the existing cache/worker path. The kit's `0 = foreground, 1 = distance` channel hard-codes become named outputs.

**Tech Stack:** `webSMLM.html` (single file, vanilla JS, no build), Node + Playwright tests (`tests/`), the Python training kit (`tools/segmodel/`, PyTorch in `%LOCALAPPDATA%\webSMLM\segmodel\venv-train`).

**Spec:** [`docs/superpowers/specs/2026-12-11-segmodel-v3-design.md`](../specs/2026-12-11-segmodel-v3-design.md) §5, §9 (gates G0, G1a–G1d). The spec is binding; where this plan quotes an algorithm, the plan text is the more detailed form of the spec's.

## Global Constraints

- **Local only. Never run `git commit`, `git push`, `git stash`, `git checkout`, `git reset`, `git add`** (maintainer's instruction U8). Every "commit" step of the usual workflow is replaced by "leave the files in the working tree". The controller records a baseline before each task and builds the review diff itself.
- `webSMLM.html` stays a single file with no build system, no npm dependency in the app, no framework. New third-party code is inlined with its licence in the head banner (Cellpose is BSD-3-Clause; its notice goes in the banner next to the BSD-3 notice for `hWatershedLabels`).
- **Contract 1 is untouched**: `rod-bf-unet16-2.0.0` and `1.0.0` must give identical maps and labels after every task (gate G0). Do not alter any contract-1 numerics, refusal text or tile plan.
- Functions the kit slices out of `webSMLM.html` by name (`APP_FUNCTIONS` in `tools/segmodel/node/websmlm-bridge.mjs`) stay **pure** (no module state, no DOM), keep the constants they read on lines of their own, and are never ported to Python.
- Standing rule: every actionable control calls one plain top-level function. This plan adds no control.
- Comment style (CLAUDE.md): say what the code does now and briefly why; no history or "used to" stories.
- Axis convention: y = row index (down), x = column; a flow points **toward the cell's centre** (the sink). Network flow target = **5 × unit flow** (`SEG_FLOW_SCALE = 5`).
- Output order of the four-head model: `foreground` (sigmoid), `distance` (sigmoid), `flow_y` (act none), `flow_x` (act none).
- Run kit tests with `"%LOCALAPPDATA%\webSMLM\segmodel\venv-train\Scripts\python.exe" tools\segmodel\segmodel.py test` (all) or `... -m unittest tools.segmodel.tests.test_X` from the repo root if `segmodel.py test` does not accept a filter; confirm the exact form in `tools/segmodel/README.md` first. App tests: `node tests/<group>/test-X.mjs` (see `tests/README.md`).
- Syntax check after every edit of `webSMLM.html`: the snippet in CLAUDE.md "Validating changes" (extract the longest `<script>` into a temp file, `new Function(...)`).
- Missing optional data/tools are reported as a skip naming the dataset and remediation, never as a pass.
- Local source papers (raw material, read with the Read tool's `pages` option): `docs/design/live-segmentation/research/v3_papers/` — `s41592-020-01018-x.pdf` (Cellpose, Nature Methods 2021), `Journal of Microscopy - 2008 - LI - ...gradient flow tracking.pdf`, `s41598-025-10220-w.pdf` (U-Tunnel-Net), `2503.10686v2.pdf` (MaskAttn-UNet). The folder is git-ignored working material.

## Review Focus

1. **No foreground pixel at all** (threshold above every probability, blank image): `segPostFlowTracking` returns an all-zero `Int32Array`, not NaN or an exception.
2. **Zero or NaN flow maps** (an untrained or diverged head): no NaN reaches the labels; pixels with zero flow stay put and are removed by `min_sink_count`/`sink_dist_min`.
3. **Instances touching the image border, one-pixel instances, and instances whose centre pixel is not the geometric centre** (a crescent): flow targets are finite, unit-norm or zero, never NaN.
4. **Dense scenes (≥ 400 cells) and large images (2048 × 2048):** the post-processing finishes within the budget in Task 4 and the batched flow targets match the per-mask reference.
5. **Non-consecutive, very large or negative-free label ids and `labels == 0` everywhere** in the target code.

---

### Task 1: Regression oracle for contract-1 models (gate G0)

**Files:**
- Create: `tests/cpu/test-segmodel-regression.mjs`
- Create: `tests/fixtures/segmodel/regression-oracle.json` (written by the test's `--record` mode)
- Read first: `tests/cpu/test-segmodel-cpu.mjs` (how it loads the page, builds a model, calls `segmentWithModelCore`), `tests/lib/` helpers, `models/segmentation/rod-bf-unet16-2.0.0.safetensors`

**Interfaces:**
- Consumes: the page's `parseSegModel`, `segmentWithModelCore` (as the existing segmodel tests call them), the bundled `models/segmentation/rod-bf-unet16-2.0.0.safetensors`. For v1.0.0: if a v1.0.0 file is not in the repo, the oracle covers 2.0.0 and the tiny fixtures under `tests/fixtures/segmodel/` only, and says so.
- Produces: `tests/fixtures/segmodel/regression-oracle.json` = `{ "model": "<file>", "cases": [{"name", "w", "h", "seed", "mapSha256": {"foreground", "distance"}, "labelsSha256", "nCells"}] }`, and the test `node tests/cpu/test-segmodel-regression.mjs [--record]` that fails on any hash change. All later tasks must keep it green.

- [ ] **Step 1: Write the test**

Three deterministic synthetic inputs generated **in JS** (no Python, no files): a seeded `mulberry32` noise field plus Gaussian blobs and rods, sizes 256×256 (one tile), 640×512 (one tile on CPU), 1100×900 (multi-tile). Run `segmentWithModelCore` for the 2.0.0 file on the **CPU main thread** (workers off, GPU off); hash `Float32Array` maps (`foreground`, `distance`, taken from the core's result or the same internal plane accessor the existing tests use) and the labels with SHA-256 (`crypto.createHash('sha256')`). Compare against `regression-oracle.json`. Also run the same input through the **CPU worker pool** and require identical hashes (workers are bit-identical, CLAUDE.md). If WebGPU is available, run the GPU path and require max |Δ| ≤ 1e-4 against the CPU maps and gate-2c label agreement (`|n_gpu − n_cpu| ≤ max(1, ⌊1 %·n⌋)`); skip with a message when no adapter exists.

- [ ] **Step 2: Record the oracle from the unmodified code**

Run: `node tests/cpu/test-segmodel-regression.mjs --record`. This must run **before any other task changes `webSMLM.html`**; verify with `git diff --stat webSMLM.html` (must show no change).

- [ ] **Step 3: Run the test normally and confirm PASS; run it twice for stability**

Run: `node tests/cpu/test-segmodel-regression.mjs` (twice). Expected: PASS both times, identical output.

- [ ] **Step 4: Add the test to the suite and note it in docs**

Add it to the segmentation list in `docs/SEGMENTATION_DEV.md` §Tests and (only if the other segmodel CPU tests are in it) to `tests/run-suite.mjs`. Do not commit.

---

### Task 2: Flow-target reference, verified against Cellpose (gate G1a)

**Files:**
- Create: `tools/segmodel/segmodel/train/flows.py`
- Create: `tools/segmodel/tests/test_flows.py`
- Create: `docs/superpowers/notes/cellpose-flows-verification.md` (what was read, the pinned release, differences found)
- Modify: `tools/segmodel/requirements/` only if an optional test requirement file exists there for extras (otherwise leave; Cellpose is a test-time extra, never a kit dependency)

**Interfaces:**
- Produces (used by Tasks 3, 5, 7):
  - `FLOW_TARGET_SCALE = 5.0`
  - `masks_to_flows_ref(labels: np.ndarray) -> np.ndarray` — `labels` `[H, W]` any int dtype, 0 = background; returns `[2, H, W]` float32, channel 0 = dy, channel 1 = dx, **unit length inside cells (0 at a cell's exact centre if the gradient vanishes), 0 outside**. Never NaN.
  - `mask_centre(ys: np.ndarray, xs: np.ndarray) -> tuple[int, int]` — the instance pixel nearest (squared distance) to the median coordinates, first in raster order on ties.
  - `diffusion_iterations(ys, xs) -> int` — the instance's own iteration count.

- [ ] **Step 1: Read the raw material first (papers, then source)**

Read the Cellpose paper's Methods in `docs/design/live-segmentation/research/v3_papers/s41592-020-01018-x.pdf` (flow field construction, the dynamics, the loss) and Li et al. 2008 (gradient flow tracking, sinks). Then pin the Cellpose source: in a throwaway directory (not the repo, not the kit venv) `pip download cellpose==<a current release> --no-deps` and unzip the wheel, or install it into a scratch venv. Read `dynamics.py` (`masks_to_flows`, `masks_to_flows_cpu`/`_gpu`, `_extend_centers`, `follow_flows`/`steps2D_interp`, `get_masks`/`compute_masks`) and `train.py`/`core.py` (the loss and the `× 5` scale). Write down in `docs/superpowers/notes/cellpose-flows-verification.md`: the release number and licence; the exact centre rule; the diffusion update (Jacobi or in-place; what outside-mask neighbours contribute); the iteration count formula; whether the result is passed through `log(1+T)` before the gradient; how the gradient is taken and normalised; the flow loss and its weight relative to the cell-probability term; the dynamics' step count, interpolation and the sink histogram rules. **Where this differs from the plan's code below, the Cellpose source wins: correct `flows.py`, the notes file, and report each difference to the controller** (the spec §5.1 and §5.3 are written from memory of Cellpose 1.x).

- [ ] **Step 2: Write the failing tests (`tools/segmodel/tests/test_flows.py`, `unittest`)**

```python
import unittest
import numpy as np

from segmodel.train import flows


def disc(h, w, cy, cx, r, label=1, into=None):
    lab = np.zeros((h, w), np.int32) if into is None else into
    yy, xx = np.mgrid[:h, :w]
    lab[(yy - cy) ** 2 + (xx - cx) ** 2 <= r * r] = label
    return lab


class FlowReference(unittest.TestCase):
    def test_disc_flows_point_to_centre_and_have_unit_norm(self):
        lab = disc(41, 41, 20, 20, 12)
        f = flows.masks_to_flows_ref(lab)
        self.assertEqual(f.shape, (2, 41, 41))
        self.assertEqual(f.dtype, np.float32)
        yy, xx = np.mgrid[:41, :41]
        inside = lab > 0
        r = np.hypot(yy - 20, xx - 20)
        sel = inside & (r >= 3)
        norm = np.hypot(f[0], f[1])
        self.assertTrue(np.all(np.abs(norm[sel] - 1) < 1e-3))
        toward = -((yy - 20) * f[0] + (xx - 20) * f[1]) / np.maximum(r, 1e-9)
        self.assertGreater(toward[sel].mean(), 0.97)
        self.assertTrue(np.all(f[:, ~inside] == 0))
        self.assertTrue(np.isfinite(f).all())

    def test_touching_discs_flow_apart_at_contact(self):
        lab = disc(30, 60, 15, 18, 10, 1)
        lab = disc(30, 60, 15, 40, 10, 2, into=lab)
        f = flows.masks_to_flows_ref(lab)
        # in cell 1 near the contact the flow points left (-x), in cell 2 right (+x)
        self.assertLess(f[1, 15, 27], 0)
        self.assertGreater(f[1, 15, 30], 0)

    def test_degenerate_instances_are_finite(self):
        lab = np.zeros((9, 9), np.int32)
        lab[4, 4] = 7                      # one pixel
        lab[0, :3] = 900001                # on the border, huge non-consecutive id
        f = flows.masks_to_flows_ref(lab)
        self.assertTrue(np.isfinite(f).all())
        self.assertEqual(float(np.abs(f[:, 4, 4]).sum()), 0.0)
        self.assertTrue(np.abs(f).max() <= 1.0 + 1e-6)

    def test_empty_labels(self):
        f = flows.masks_to_flows_ref(np.zeros((5, 5), np.int32))
        self.assertEqual(f.shape, (2, 5, 5))
        self.assertEqual(float(np.abs(f).sum()), 0.0)

    def test_centre_is_instance_pixel_nearest_median(self):
        ys = np.array([0, 0, 0, 1, 2, 2, 2]); xs = np.array([0, 1, 2, 0, 0, 1, 2])  # a "C" shape
        cy, cx = flows.mask_centre(ys, xs)
        self.assertIn((cy, cx), set(zip(ys.tolist(), xs.tolist())))


@unittest.skipUnless(__import__("importlib").util.find_spec("cellpose"),
                     "cellpose not installed: pip install cellpose==<pinned release> in a scratch venv (notes file)")
class AgainstCellpose(unittest.TestCase):
    def test_matches_cellpose_masks_to_flows(self):
        from cellpose import dynamics
        rng = np.random.default_rng(3)
        worst = 0.0
        for _ in range(100):
            lab = np.zeros((64, 64), np.int32)
            for k in range(1, 6):
                lab = disc(64, 64, int(rng.integers(8, 56)), int(rng.integers(8, 56)), int(rng.integers(3, 9)), k, into=lab)
            ref = dynamics.masks_to_flows(lab)[0] if hasattr(dynamics, "masks_to_flows") else None
            self.assertIsNotNone(ref)
            ours = flows.masks_to_flows_ref(lab)
            worst = max(worst, float(np.abs(np.asarray(ref)[:2] - ours).max()))
        self.assertLess(worst, 1e-4)
```

(If the pinned Cellpose returns flows in another axis order or sign, convert in the test and record the convention in the notes file; do **not** change this plan's convention.)

- [ ] **Step 3: Run to confirm failure**

Run the kit's test runner for `test_flows`. Expected: import error / FAIL (`flows` missing).

- [ ] **Step 4: Implement `flows.py`**

Start from this reference (per-instance, float64), then reconcile with the pinned source (Step 1) and keep the tests green:

```python
"""Cellpose-style flow targets (Stringer et al. 2021, BSD-3-Clause). Per-instance heat diffusion from the
instance's centre; the flow is the normalised gradient of the diffused field, pointing at the centre."""
import numpy as np

FLOW_TARGET_SCALE = 5.0


def mask_centre(ys, xs):
    ymed, xmed = np.median(ys), np.median(xs)
    i = int(np.argmin((ys - ymed) ** 2 + (xs - xmed) ** 2))   # first in raster order on ties
    return int(ys[i]), int(xs[i])


def diffusion_iterations(ys, xs):
    return int(2 * (np.ptp(ys) + np.ptp(xs)))


def _instance_flow(ys, xs):
    y0, x0 = ys.min() - 1, xs.min() - 1                       # one-pixel pad so neighbours exist
    h, w = ys.max() - y0 + 2, xs.max() - x0 + 2
    y, x = ys - y0, xs - x0
    cy, cx = mask_centre(y, x)
    T = np.zeros((h, w), np.float64)
    for _ in range(max(diffusion_iterations(ys, xs), 1)):
        T[cy, cx] += 1.0
        acc = np.zeros(len(y))
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                acc += T[y + dy, x + dx]
        T[y, x] = acc / 9.0                                    # Jacobi: the right side used the old T
    dy_ = T[y + 1, x] - T[y - 1, x]
    dx_ = T[y, x + 1] - T[y, x - 1]
    n = np.sqrt(dy_ ** 2 + dx_ ** 2) + 1e-20
    return dy_ / n, dx_ / n


def masks_to_flows_ref(labels):
    labels = np.asarray(labels)
    out = np.zeros((2,) + labels.shape, np.float32)
    for lab in np.unique(labels):
        if lab == 0:
            continue
        ys, xs = np.nonzero(labels == lab)
        fy, fx = _instance_flow(ys, xs)
        out[0, ys, xs] = fy
        out[1, ys, xs] = fx
    return out
```

(Note: `T[y, x] = acc / 9.0` assigns after the right-hand side is complete, so it is a Jacobi step; Cellpose's numba loop must be checked for this in Step 1. If Cellpose applies `log(1 + T)` before the gradient, add it. A centre whose gradient is exactly zero yields (0, 0): the `1e-20` keeps it finite.)

- [ ] **Step 5: Run the tests; expected PASS (the Cellpose class skips unless installed)**

Install Cellpose into a **scratch venv** (`uv venv` in the scratchpad, `uv pip install cellpose==<pin> numba scipy opencv-python-headless torch`), then run `test_flows` with that interpreter plus `PYTHONPATH=tools/segmodel` so `AgainstCellpose` runs and PASSES (max abs difference ≤ 1e-4 on 100 masks). If Cellpose cannot be installed, say so in the report and the notes file; the class then stays skipped and **gate G1a is reported as not run**, with the install command.

- [ ] **Step 6: Leave the files in the working tree (no commit).**

---

### Task 3: Batched on-device flow targets

**Files:**
- Modify: `tools/segmodel/segmodel/train/flows.py` (add `flows_batch`)
- Modify: `tools/segmodel/tests/test_flows.py`

**Interfaces:**
- Consumes: `masks_to_flows_ref`, `mask_centre`, `diffusion_iterations` (Task 2).
- Produces: `flows_batch(labels: torch.Tensor) -> torch.Tensor` — `labels` `[B, H, W]` integer tensor on any device (0 = background, ids need not be consecutive or unique across the batch); returns `[B, 2, H, W]` float32 unit flows (same convention and zeros as the reference). Used by `train_step` (Task 5).

- [ ] **Step 1: Write the failing test**

```python
import torch

class Batched(unittest.TestCase):
    def test_batched_equals_reference_on_random_scenes(self):
        rng = np.random.default_rng(11)
        labs = []
        for _ in range(4):
            lab = np.zeros((72, 80), np.int32)
            for k in range(1, 9):
                lab = disc(72, 80, int(rng.integers(0, 72)), int(rng.integers(0, 80)), int(rng.integers(1, 10)), k * 37, into=lab)
            labs.append(lab)
        batch = torch.from_numpy(np.stack(labs)).long()
        got = flows.flows_batch(batch).cpu().numpy()
        for b, lab in enumerate(labs):
            ref = flows.masks_to_flows_ref(lab)
            inside = lab > 0
            dot = (got[b, 0] * ref[0] + got[b, 1] * ref[1])
            ang = np.degrees(np.arccos(np.clip(dot[inside], -1, 1)))
            both = (np.hypot(*ref)[inside] > 0.5)
            self.assertLess(ang[both].mean(), 0.5)
            self.assertLess(ang[both].max(), 5.0)
            self.assertTrue(np.all(got[b][:, ~inside] == 0))
            self.assertTrue(np.isfinite(got[b]).all())

    def test_cuda_equals_cpu_when_available(self):
        if not torch.cuda.is_available():
            self.skipTest("no CUDA device")
        lab = torch.from_numpy(disc(64, 64, 30, 30, 15)).long()[None]
        a = flows.flows_batch(lab).numpy()
        b = flows.flows_batch(lab.cuda()).cpu().numpy()
        self.assertLess(np.abs(a - b).max(), 1e-4)

    def test_empty_batch_and_single_pixel(self):
        z = torch.zeros(2, 8, 8, dtype=torch.long)
        self.assertEqual(float(flows.flows_batch(z).abs().sum()), 0.0)
        z[0, 3, 3] = 5
        self.assertTrue(torch.isfinite(flows.flows_batch(z)).all())

    def test_speed_budget(self):
        import time
        if not torch.cuda.is_available():
            self.skipTest("no CUDA device")
        rng = np.random.default_rng(1)
        labs = []
        for _ in range(32):
            lab = np.zeros((256, 256), np.int32)
            for k in range(1, 120):
                lab = disc(256, 256, int(rng.integers(0, 256)), int(rng.integers(0, 256)), int(rng.integers(3, 8)), k, into=lab)
            labs.append(lab)
        batch = torch.from_numpy(np.stack(labs)).long().cuda()
        flows.flows_batch(batch); torch.cuda.synchronize()
        t = time.perf_counter(); flows.flows_batch(batch); torch.cuda.synchronize()
        self.assertLess(time.perf_counter() - t, 0.25, "flow targets must not dominate a training step (v1 runs ~12 steps/s)")
```

- [ ] **Step 2: Run to confirm failure** (no `flows_batch`).

- [ ] **Step 3: Implement `flows_batch`**

**Task 2 found that the sketch below (written from memory of Cellpose 1.x) is wrong in four places. `masks_to_flows_ref` in `tools/segmodel/segmodel/train/flows.py` (verified against Cellpose 4.2.1.1, see `docs/superpowers/notes/cellpose-flows-verification.md`) is the specification.** Required behaviour: the centre is the rounded (half to even) mean of the instance's coordinates in its bounding-box frame, falling back to the nearest instance pixel; **one iteration count per sample image = 2·max over its instances of (h + w + 2)** (no per-instance freezing); the diffusion array is one array per image and each instance pixel takes the sum of its same-instance 3×3 neighbours divided by 9 (Jacobi); **the gradient is read from the whole-image array** (at a contact the touching instance's heat is read); no `log(1+T)`; normalise by length + 1e-60; exactly 0 where the gradient vanishes by symmetry (sum opposite neighbours in pairs, as `flows.py` does). Vectorised over all instances of all samples at once; one Python loop over the diffusion iterations (the largest count in the batch, each sample using its own image count). Sketch of the vectorisation (replace its rules by the ones above):

**Superseded by the Task 7 ruling (own-heat gradient):** the rule above that "the gradient is read from the whole-image array (at a contact the touching instance's heat is read)" no longer holds. `masks_to_flows_ref` and `flows_batch` read only the instance's own heat, a neighbour in another instance or the background counting 0, because gate G1b measured the whole-image gradient to be wrong on dense colonies (oracle round trip F1@IoU 0.9 0.8476, against 0.9946 with the own-heat gradient). Everything else in the paragraph stands. See spec §5.1 and `docs/superpowers/notes/cellpose-flows-verification.md`, "Deliberate difference: own-heat gradient".

```python
import torch

def flows_batch(labels):
    B, H, W = labels.shape
    dev = labels.device
    lab = labels.long()
    fg = lab > 0
    out = torch.zeros(B, 2, H, W, dtype=torch.float32, device=dev)
    if not bool(fg.any()):
        return out
    # global instance index per pixel: unique over (sample, id)
    bidx = torch.arange(B, device=dev).view(B, 1, 1).expand(B, H, W)
    key = torch.where(fg, bidx * (int(lab.max()) + 1) + lab, torch.zeros_like(lab))
    ids, inv = torch.unique(key[fg], return_inverse=True)           # inv: instance index per fg pixel (0..N-1)
    N = ids.numel()
    yy = torch.arange(H, device=dev).view(1, H, 1).expand(B, H, W)[fg].double()
    xx = torch.arange(W, device=dev).view(1, 1, W).expand(B, H, W)[fg].double()
    flat = torch.arange(B * H * W, device=dev).view(B, H, W)[fg]
    # per-instance median (np.median: mean of the two middle values for even counts), extents, iterations
    def seg_median(v):
        order = torch.argsort(inv * (v.max() + 2) + v, stable=True)
        vs, ins = v[order], inv[order]
        cnt = torch.bincount(ins, minlength=N)
        start = torch.cumsum(cnt, 0) - cnt
        lo = vs[start + (cnt - 1) // 2]; hi = vs[start + cnt // 2]
        return (lo + hi) / 2
    ymed, xmed = seg_median(yy), seg_median(xx)
    d2 = (yy - ymed[inv]) ** 2 + (xx - xmed[inv]) ** 2
    dmin = torch.full((N,), float("inf"), dtype=torch.float64, device=dev).scatter_reduce(0, inv, d2, "amin")
    cand = torch.where(d2 == dmin[inv], flat, torch.full_like(flat, B * H * W))
    centre_flat = torch.full((N,), B * H * W, dtype=torch.long, device=dev).scatter_reduce(0, inv, cand, "amin")
    ptp = lambda v: (torch.full((N,), -1e18, dtype=torch.float64, device=dev).scatter_reduce(0, inv, v, "amax")
                     - torch.full((N,), 1e18, dtype=torch.float64, device=dev).scatter_reduce(0, inv, v, "amin"))
    n_iter = (2 * (ptp(yy) + ptp(xx))).long().clamp_min(1)
    # diffusion on a padded [B, H+2, W+2] field, Jacobi, restricted to the same instance, frozen per instance
    inst = torch.zeros(B, H + 2, W + 2, dtype=torch.long, device=dev)
    inst[:, 1:-1, 1:-1][fg] = inv + 1                                # 0 = background / padding
    T = torch.zeros(B, H + 2, W + 2, dtype=torch.float32, device=dev)
    centre_pad = ((centre_flat // (H * W)) * (H + 2) * (W + 2)
                  + (((centre_flat % (H * W)) // W) + 1) * (W + 2) + (centre_flat % W) + 1)
    same = []
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            nb = torch.roll(inst, shifts=(-dy, -dx), dims=(1, 2))   # nb[p] = inst[p + (dy, dx)]
            same.append(((nb == inst) & (inst > 0)).float())
    inst_flat = inst.view(-1)
    iter_of_pixel = torch.zeros(inst.shape, dtype=torch.long, device=dev).view(-1)
    iter_of_pixel[inst_flat > 0] = n_iter[inst_flat[inst_flat > 0] - 1]
    for t in range(int(n_iter.max())):
        active_inst = (n_iter > t)
        Tf = T.view(-1)
        Tf[centre_pad[active_inst]] += 1.0
        acc = torch.zeros_like(T)
        k = 0
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                acc += same[k] * torch.roll(T, shifts=(-dy, -dx), dims=(1, 2)); k += 1
        upd = (inst > 0) & (iter_of_pixel.view_as(inst) > t)
        T = torch.where(upd, acc / 9.0, T)
    gy = torch.roll(T, shifts=-1, dims=1) - torch.roll(T, shifts=1, dims=1)
    gx = torch.roll(T, shifts=-1, dims=2) - torch.roll(T, shifts=1, dims=2)
    n = torch.sqrt(gy * gy + gx * gx) + 1e-20
    out[:, 0] = (gy / n)[:, 1:-1, 1:-1] * fg
    out[:, 1] = (gx / n)[:, 1:-1, 1:-1] * fg
    return out
```

(This is a starting point, not guaranteed correct: the implementer must make the three tests pass and reconcile with the reference, including an instance's neighbours that belong to the *same* instance but lie across the padded border. `torch.roll` wraps, which is harmless only because the padded frame is zero.)

- [ ] **Step 4: Run the tests; expected PASS (GPU tests run on the RTX 4500 Ada here).**
- [ ] **Step 5: Leave the files in the working tree (no commit).**

---

### Task 4: `segPostFlowTracking` (pure function, bridge, worker)

**Files:**
- Modify: `webSMLM.html` (MODULE: segmodel, beside `segPostDistanceWatershed`; add the licence line for the ported Cellpose logic to the head banner next to the Interactive-H-Watershed notice)
- Modify: `tools/segmodel/node/websmlm-bridge.mjs` (`APP_FUNCTIONS` and the constants list: add `segPostFlowTracking`, `SEG_FLOW_SCALE`)
- Modify: `webSMLM.html` `segWorkerSource()` list (so the post worker has the function and constant) — read `webSMLM.html:12542-12700` first
- Create: `tests/cpu/test-segmodel-flow-tracking.mjs`

**Interfaces:**
- Produces: `segPostFlowTracking(fg, dist, flowY, flowX, w, h, o)` where `fg`, `dist`, `flowY`, `flowX` are `Float32Array(w*h)` (flows in network units, i.e. 5 × unit), `o = {fgThreshold, hMin, minAreaPx, iters, minSinkCount, sinkDistMin}`; returns `Int32Array(w*h)` labels 1..N numbered by first pixel in raster order. Constant `SEG_FLOW_SCALE=5` on its own line. Pure; no module state.
- Consumes: nothing from earlier tasks except that Task 1's test must stay green.

- [ ] **Step 1: Write the failing test (`tests/cpu/test-segmodel-flow-tracking.mjs`)**

Load the function the way `tests/cpu/test-watershed.mjs` / the kit bridge slice functions out of the page (read how they do it; do not duplicate the page in the test). Analytic fixtures built in the test:

```js
// analytic flows: for each disc (cy,cx,r,id) the flow toward the centre, scaled by SEG_FLOW_SCALE
function scene(w, h, discs){
  const fg=new Float32Array(w*h), dist=new Float32Array(w*h), fy=new Float32Array(w*h), fx=new Float32Array(w*h);
  const truth=new Int32Array(w*h);
  for(const [cy,cx,r,id] of discs) for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const d=Math.hypot(y-cy,x-cx); if(d<=r && !truth[y*w+x]){
      const i=y*w+x; truth[i]=id; fg[i]=1; dist[i]=1-d/r;
      const n=d||1; fy[i]=-5*(y-cy)/n; fx[i]=-5*(x-cx)/n; }
  }
  return {fg,dist,fy,fx,truth};
}
```

Tests (each asserts): (a) two touching discs (radius 10, centres 18 px apart) → exactly 2 labels and every truth pixel's label agrees with its disc (IoU ≥ 0.98 per disc); (b) one disc whose flow field is split into two sinks by a wrong network (two half-discs flowing to two centres) with `dist` having a single ridge → **merged** into one label because dynamics ≤ `hMin`; (c) a sink in a region whose `dist` peak < `sinkDistMin` is dropped and its pixels are labelled by the edge rule or 0; (d) `fg` all below threshold → all zeros, no exception; (e) all-zero and all-NaN flow maps → returns an `Int32Array`, no NaN anywhere, and with NaN flows every label is 0 (NaN guard: `!(Math.abs(fy)+Math.abs(fx) > 1e-3)` freezes the pixel); (f) determinism: same call twice gives byte-identical arrays; (g) a `minAreaPx` larger than a disc removes it and the rest are renumbered consecutively; (h) performance: a 2048×2048 scene with ~600 discs (radius 6–9, seeded placement, overlaps resolved by "first wins") completes in ≤ 12 s on the main thread (print the time).

- [ ] **Step 2: Run to confirm failure** (`segPostFlowTracking is not defined`).

- [ ] **Step 3: Implement**

**Ruling after Task 2 (spec §5.3 step 3 now follows Cellpose 4.2.1.1): the code below must be changed in four places — (1) end points are TRUNCATED (`Math.trunc` of the clamped position), not rounded; (2) a sink needs `H > o.minSinkCount` (strictly greater), not `>=`; (3) regions grow over pixels with `H > 2`, not `H >= 2`; (4) where two sink regions compete for a pixel during growth the one whose seed has more end points wins (ties to the lower sink index), instead of the first non-zero neighbour in fixed order. Keep everything else (the `|f| < 1e-3` freeze, the distance guard, the synchronous edge passes, the area filter). Update the Task 4 tests accordingly (e.g. a sink with exactly `minSinkCount` end points is not a sink).**

```js
const SEG_FLOW_SCALE=5;
// Post-processing 'flow-tracking': gradient-flow tracking (Li et al. 2008; Cellpose follow_flows/get_masks) of the
// foreground pixels to their sinks, the distance map guarding the sinks. fg/dist in [0,1]; flowY/flowX in
// network units (SEG_FLOW_SCALE x unit flow, pointing at the cell centre). Doubles, fixed raster order, no
// randomness: the labels are the same on every machine.
function segPostFlowTracking(fg, dist, flowY, flowX, w, h, o){
  const n=w*h, lab=new Int32Array(n), mask=new Uint8Array(n);
  let nm=0; for(let i=0;i<n;i++) if(fg[i]>=o.fgThreshold){ mask[i]=1; nm++; }
  if(!nm) return lab;
  const fy=new Float64Array(n), fx=new Float64Array(n), inv=1/SEG_FLOW_SCALE;
  for(let i=0;i<n;i++) if(mask[i]){ const a=flowY[i]*inv, b=flowX[i]*inv; if(a===a && b===b){ fy[i]=a; fx[i]=b; } }
  // 1. track every mask pixel along the bilinearly interpolated flow
  const H=new Int32Array(n), end=new Int32Array(n).fill(-1);
  for(let i=0;i<n;i++){ if(!mask[i]) continue;
    let py=(i/w)|0, px=i-py*w;
    for(let k=0;k<o.iters;k++){
      const y0=Math.floor(py), x0=Math.floor(px), y1=Math.min(y0+1,h-1), x1=Math.min(x0+1,w-1), wy=py-y0, wx=px-x0;
      const a=y0*w+x0, b=y0*w+x1, c=y1*w+x0, d=y1*w+x1;
      const vy=(1-wy)*((1-wx)*fy[a]+wx*fy[b])+wy*((1-wx)*fy[c]+wx*fy[d]);
      const vx=(1-wy)*((1-wx)*fx[a]+wx*fx[b])+wy*((1-wx)*fx[c]+wx*fx[d]);
      if(!(Math.abs(vy)+Math.abs(vx)>1e-3)) break;
      py=Math.min(h-1,Math.max(0,py+vy)); px=Math.min(w-1,Math.max(0,px+vx));
    }
    const e=Math.round(py)*w+Math.round(px); end[i]=e; H[e]++;
  }
  // 2. sinks: pixels with H >= minSinkCount that are maximal in their 5x5 (ties to the first in raster order)
  const reg=new Int32Array(n); let S=0;
  for(let i=0;i<n;i++){ const hi=H[i]; if(hi<o.minSinkCount) continue;
    const y=(i/w)|0, x=i-y*w; let ok=true;
    for(let dy=-2;dy<=2&&ok;dy++){ const yy=y+dy; if(yy<0||yy>=h) continue;
      for(let dx=-2;dx<=2;dx++){ const xx=x+dx; if(xx<0||xx>=w) continue; const q=yy*w+xx; if(q===i) continue;
        if(H[q]>hi || (H[q]===hi && q<i)){ ok=false; break; } } }
    if(ok) reg[i]=++S; }
  if(!S) return lab;
  // 3. grow each sink five rounds over pixels with H >= 2 (3x3, synchronous, first non-zero neighbour in fixed order)
  for(let r=0;r<5;r++){ const nxt=reg.slice();
    for(let i=0;i<n;i++){ if(reg[i]||H[i]<2) continue;
      const y=(i/w)|0, x=i-y*w; let g=0;
      for(let dy=-1;dy<=1&&!g;dy++){ const yy=y+dy; if(yy<0||yy>=h) continue;
        for(let dx=-1;dx<=1;dx++){ const xx=x+dx; if(xx<0||xx>=w) continue; const v=reg[yy*w+xx]; if(v){ g=v; break; } } }
      if(g) nxt[i]=g; }
    reg.set(nxt); }
  for(let i=0;i<n;i++) if(mask[i]) lab[i]=reg[end[i]];
  // 4a. peak distance per sink; drop sinks below sinkDistMin
  const peak=new Float64Array(S+1);
  for(let i=0;i<n;i++){ const l=lab[i]; if(l&&dist[i]>peak[l]) peak[l]=dist[i]; }
  const alive=new Uint8Array(S+1); for(let l=1;l<=S;l++) alive[l]=peak[l]>=o.sinkDistMin?1:0;
  for(let i=0;i<n;i++) if(lab[i]&&!alive[lab[i]]) lab[i]=0;
  // 4b. merge adjacent labels whose seed dynamics (min peak - saddle) is <= hMin, lowest dynamics first
  const sad=new Map(); const key=(a,b)=>a<b?a*(S+1)+b:b*(S+1)+a;
  const contact=(p,q)=>{ const a=lab[p], b=lab[q]; if(!a||!b||a===b) return;
    const v=Math.min(dist[p],dist[q]), k=key(a,b); const c=sad.get(k); if(c===undefined||v>c) sad.set(k,v); };
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){ const p=y*w+x; if(x+1<w) contact(p,p+1); if(y+1<h) contact(p,p+w); }
  const parent=new Int32Array(S+1); for(let l=0;l<=S;l++) parent[l]=l;
  const find=l=>{ while(parent[l]!==l){ parent[l]=parent[parent[l]]; l=parent[l]; } return l; };
  for(;;){ let best=Infinity, bk=-1;
    for(const [k,s] of sad){ const a=Math.floor(k/(S+1)), b=k%(S+1); const dyn=Math.min(peak[a],peak[b])-s;
      if(dyn<=o.hMin && (dyn<best || (dyn===best && k<bk))){ best=dyn; bk=k; } }
    if(bk<0) break;
    const a=Math.floor(bk/(S+1)), b=bk%(S+1);               // a < b: b is absorbed into a
    parent[b]=a; peak[a]=Math.max(peak[a],peak[b]); sad.delete(bk);
    for(const [k,s] of [...sad]){ const x=Math.floor(k/(S+1)), z=k%(S+1);
      if(x===b||z===b){ sad.delete(k); const other=x===b?z:x; if(other===a) continue;
        const nk=key(a,other), c=sad.get(nk); if(c===undefined||s>c) sad.set(nk,s); } }
  }
  for(let i=0;i<n;i++) if(lab[i]) lab[i]=find(lab[i]);
  // 5. leftover mask pixels take a labelled neighbour within 2 px (two synchronous passes: up, left, right, down)
  for(let pass=0;pass<2;pass++){ const nxt=lab.slice();
    for(let i=0;i<n;i++){ if(lab[i]||!mask[i]) continue; const y=(i/w)|0, x=i-y*w;
      const v=(y>0&&lab[i-w])||(x>0&&lab[i-1])||(x+1<w&&lab[i+1])||(y+1<h&&lab[i+w]); if(v) nxt[i]=v; }
    lab.set(nxt); }
  // 6. area filter, then consecutive ids by first pixel in raster order
  const area=new Int32Array(S+1); for(let i=0;i<n;i++) if(lab[i]) area[lab[i]]++;
  const remap=new Int32Array(S+1); let next=0;
  for(let i=0;i<n;i++){ const l=lab[i]; if(!l) continue; if(area[l]<o.minAreaPx){ lab[i]=0; continue; }
    if(!remap[l]) remap[l]=++next; lab[i]=remap[l]; }
  return lab;
}
```

Reconcile with the Cellpose notes from Task 2 (histogram/seed details) and keep every test green. Register the function and `SEG_FLOW_SCALE` in `APP_FUNCTIONS`/the bridge constant list and in `segWorkerSource()` (and in `SEG_WORKER_PRELUDE`/worker `postRun` kinds only in Task 6). Add the Cellpose BSD-3 notice to the banner.

- [ ] **Step 4: Run the new test and Task 1's regression test; both PASS. Run the syntax check.**
- [ ] **Step 5: Run `python tools/segmodel/segmodel.py test` for the bridge tests (`test_bridge.py`) to confirm slicing still works.**
- [ ] **Step 6: Leave the files in the working tree (no commit).**

---

### Task 5: Named outputs, four heads, flow loss and flow targets in the training step

**Files:**
- Modify: `tools/segmodel/segmodel/train/model.py` (`n_out`, output names), `train/losses.py` (`seg_loss`), `train/loop.py` (`train_step`, `model_for`, train log keys), `config.py` + `config/default.toml` (`[train] w_flow`, `[model] heads`), `eval/pipeline.py` (`desc_for`, `finish`), `eval/tune.py` (`fold_check`), `export/cases.py` (output names/count), `report/html.py:218` (plot keys), `train/inputs.py` (`SOURCE_FILES` gains `flows.py`)
- Modify tests: `test_model.py`, `test_targets.py`, `test_train.py`, `test_config.py`, `test_export.py`, `test_tune.py`, `test_eval.py` as needed
- Read first: the spec §10.2 list of hard-coded channel indices and `train/loop.py:100-260`

**Interfaces:**
- Consumes: `flows_batch` (Task 3), `FLOW_TARGET_SCALE` (Task 2).
- Produces:
  - `OUTPUT_NAMES = {2: ("foreground", "distance"), 4: ("foreground", "distance", "flow_y", "flow_x")}` in `train/model.py`; `SegUNet(n_out=4)` heads in that order; `to_graph()` output descriptors use these names with acts `("sigmoid", "sigmoid", "none", "none")`.
  - `seg_loss(z, fg, dist, gap, cfg, flows=None)`: with `flows` ( `[B,2,H,W]`, unit) the total adds `cfg["w_flow"] * 0.5 * mse(z[:,2:4], FLOW_TARGET_SCALE*flows)` over **all pixels** (target 0 outside cells), returned as a fourth value `lflow` only when `flows is not None` (the existing 3-tuple return stays for `flows=None`, so contract-1 callers and tests keep passing).
  - `[model] heads = "fg-dist"` (default, current behaviour, n_out 2) or `"fg-dist-flow"` (n_out 4); `[train] w_flow = 1.0` (confirm against the Cellpose loss weighting recorded in Task 2's notes and set the default accordingly).

- [ ] **Step 1: Write failing tests**

`test_model.py`: with `heads="fg-dist-flow"` the head conv has cout 4, `to_graph()` outputs are the four named outputs with the acts above, the folded graph equals `forward()` on random input for all four channels, parameter count equals 1,962,354 + (16·2 + 2) (head grows by two channels) — compute and assert the exact number. The default config still yields exactly 1,962,354 parameters. `test_targets.py`: `seg_loss(..., flows=None)` returns three values unchanged; with `flows` of zeros and `z[:,2:4]` zeros the flow term is exactly 0; with `z[:,2:4] = FLOW_TARGET_SCALE * flows` the flow term is 0 and the total equals the 3-term total. `test_train.py`: a 2-step run on tiny synthetic data with `heads="fg-dist-flow"` finishes, `train_log` has `flow` key, loss is finite; with the default heads no `flow` key exists. `test_config.py`: `default.toml` and `SCHEMA` agree for the new keys. `test_export.py`/`test_eval.py`: a four-head model exports (contract 1, `postprocess.id` is still `distance-watershed` until Task 6 teaches the kit to write `flow-tracking`), and `desc_for` returns names from the model, not constants.

- [ ] **Step 2: Run them; expected FAIL.**
- [ ] **Step 3: Implement.** Also fix the two stale mocks in `tools/segmodel/tests/test_eval.py` (lines ~105 and ~258): commit d6a1f6a added a `frame` parameter to `bridge.camera` and the mock `Web.camera` methods lack it (2 errors that existed before this work, found by Task 2); add the parameter so the full suite is green. Add `flows.py` to `SOURCE_FILES` in `train/inputs.py`. Replace every literal `0/1` channel index and `range(2)` listed in spec §10.2 with the output list of the model (names → indices), keep the two-head behaviour byte-identical (the existing default dataset/eval/export hashes must not change: run the full kit test suite and compare). In `train_step`, after `fg` and `gap` are derived from `labels` (`loop.py:152`), compute `flows = flows_batch(labels)` only when the model has flow heads.
- [ ] **Step 4: Run the whole kit suite (`segmodel.py test`); all pass, including the pinned hashes (`test_synth.py` must not change).**
- [ ] **Step 5: Leave the files in the working tree (no commit).**

---

### Task 6: App support for `postprocess.id = "flow-tracking"`

**Files:**
- Modify: `webSMLM.html` — `segCheckPostprocess` (~22843: accept the id and its six params with the spec ranges, refuse unknown params, require outputs `foreground`, `distance`, `flow_y`, `flow_x`), `segmentWithModelCore` (~23506-23560: fetch four planes by name, call `segPostFlowTracking` directly or through `postRunner`), the post worker (`segPostRun`/`segPostPump`/worker `onmessage`, ~12542-12700: a second message kind carrying the extra maps; same one-job/newest-per-tag rules), `segModelMapCache` (store `flowY`, `flowX`; thresholds still not part of the key), the placeholders under **Foreground threshold** / **Seed dynamics (distance)** (read from `pp.fg_threshold`/`pp.h_min`, unchanged), log line wording ("cell splitting" for both ids), `analyze()` path
- Modify: `tools/segmodel/segmodel/export/` writer/cases so the kit can write a contract-1 file with `postprocess.id = "flow-tracking"` and the six params (`[postprocess]` config keys); `eval/pipeline.py:finish` calls `segPostFlowTracking` through the bridge when the model's id is `flow-tracking`
- Create: `tests/cpu/test-segmodel-flow-model.mjs`; fixture files `tests/fixtures/segmodel/tiny-flow-d2-1.0.0.safetensors` (+ `.cases.safetensors`) produced by `python tools/segmodel/segmodel.py fixtures` extended with a four-head tiny model

**Interfaces:**
- Consumes: `segPostFlowTracking` and `SEG_FLOW_SCALE` (Task 4); the four-head kit model and writer options (Task 5).
- Produces: a model file whose header says `postprocess: {id:"flow-tracking", params:{fg_threshold, h_min, min_area_um2, iters, min_sink_count, sink_dist_min}}` loads, passes the load-time self-test and segments; `segModelFgThreshold`/`segModelHMin` override `fg_threshold`/`h_min` exactly as for `distance-watershed`; `result.segmentation`/log text unchanged in shape.

- [ ] **Step 1: Write the failing tests (`test-segmodel-flow-model.mjs`)**: the tiny four-head fixture loads (no refusal); a header with an unknown postprocess id still refuses with the existing R10 text; a flow-tracking header with a missing `flow_x` output refuses with an R10 text naming it; with the fixture, `segmentWithModelCore` returns labels for a synthetic image; editing Foreground threshold re-runs only post-processing (spy on the forward counter the existing tests use, as `test-segmodel-cpu.mjs`/`test-segmodel-ui.mjs` §N do); the post worker's labels equal the main-thread labels bit for bit; Task 1's oracle test still passes.
- [ ] **Step 2: Run to confirm failure.**
- [ ] **Step 3: Implement** the app changes and the kit writer/fixture generator. Keep `distance-watershed` code paths literally unchanged. Run the syntax check.
- [ ] **Step 4: Run** `test-segmodel-flow-model.mjs`, `test-segmodel-regression.mjs` (Task 1), `test-segmodel-cpu.mjs`, `test-segmodel-format.mjs`, `test-segmodel-ui.mjs`, the kit suite. All PASS.
- [ ] **Step 5: Leave the files in the working tree (no commit).**

---

### Task 7: Dense stress set and the oracle round trip (gate G1b)

**Files:**
- Modify: `tools/segmodel/segmodel/config.py` (`[synth.stress]` schema), `config/default.toml`, `synth/geometry.py` (`COLONY_N`, `AREA_FRACTION`, `P_SCATTERED` read from the config with defaults equal to the constants), `synth/generate.py` (noise multipliers `shot_scale`, `read_scale` defaulting to 1.0 at `generate.py:57-61`'s use sites), `synth/manifest.py` only if the stress keys must enter the dataset hash (they must when non-default; **default values must leave every existing hash unchanged**)
- Create: `tools/segmodel/tests/test_flow_roundtrip.py`
- Read first: `docs/design/live-segmentation.md` §13.9, `synth/generate.py:78-84,135-163` (`generate_scene(..., override={...})`), `node/websmlm-bridge.mjs` and `segmodel/bridge.py` (how Python calls an app function)

**Interfaces:**
- Consumes: `masks_to_flows_ref`/`flows_batch` (Tasks 2–3), `segPostFlowTracking` through the bridge (Task 4), `normalised_edt` for GT distance.
- Produces: `[synth.stress]` keys `colony_n = [20, 200]`, `area_fraction = [0.02, 0.35]`, `p_scattered = <current constant>`, `shot_scale = 1.0`, `read_scale = 1.0`, and a `stress_scene(seed)` helper (or `generate_scene` overrides) that yields confluent monolayers (`confluent_p = 1`, `confluent_cover = [0.5, 1.0]`, colony 200–400, low camera fill) used as the dense test set.

- [ ] **Step 1: Write failing tests.** (a) `test_synth.py::` hashes at `GENERATOR_VERSION 2.0.0` unchanged with the new config keys at their defaults (run the existing pinned-hash tests untouched). (b) `test_config.py` agreement for `[synth.stress]`. (c) `test_flow_roundtrip.py`: for 12 dense stress scenes (seeded, 512 px), GT labels → `flows_batch` ×5 → bridge `segPostFlowTracking(fg=GT mask, dist=GT normalised_edt, flows)` with the default params → labels; compute F1@IoU 0.9 with the kit's `eval/metrics.py` (`image_metrics`); assert `≥ 0.98` **and** `≥` the same metric for `segPostDistanceWatershed(GT fg, GT dist)`; print both and the per-scene worst cases. The test also asserts the dense set really is dense (median cell count ≥ 200).
- [ ] **Step 2: Run to confirm failure; Step 3: implement the keys and plumbing; Step 4: run the roundtrip.**
- [ ] **Step 5: If F1@0.9 < 0.98, do not weaken the test: report the per-scene failures and the parameter sweep you tried** (`iters`, `min_sink_count`, `sink_dist_min`, `h_min`) so the controller can rule. Leave the files in the working tree (no commit).

---

### Task 8: End-to-end smoke, determinism (G1c), documentation, build letter

**Files:**
- Create: `tests/cpu/test-segmodel-flow-e2e.mjs`
- Modify: `CLAUDE.md` (segmodel paragraph: the `flow-tracking` id, the four heads, `SEG_FLOW_SCALE`, new pure functions in `APP_FUNCTIONS`, the regression oracle), `docs/SEGMENTATION_DEV.md` (code map + tests list), `docs/DOCUMENTATION.md` (post-processing ids, output names; run `node tools/sync_hints.mjs`), `docs/design/live-segmentation.md` §3.10/§6 (one paragraph: `flow-tracking` as the second post-processing id), `CHANGELOG.md` (unreleased entry), the version/build line (bump the build letter in the `.pill`, the `log()` version line near `applyTheme()` and refresh the MODULE INDEX from `grep -n "MODULE:"`; CLAUDE.md "Branch & release workflow")
- Read first: `tools/segmodel/README.md` for the short-run command (`all` with a tiny config / the "short run" section)

**Interfaces:**
- Consumes: everything above.
- Produces: a documented, tested P1; a short-run model file in the scratchpad (not committed, not shipped) and a results note `docs/superpowers/notes/p1-ablation-a1.md` with the exact command for the full A1 run.

- [ ] **Step 1: Write the e2e test**: (a) train a four-head v2-architecture model for ~200 steps on a tiny synthetic set with the kit (CPU or the RTX 4500 Ada), export a contract-1 file with `flow-tracking`, load it in the page, segment a synthetic image; assert load succeeds, labels are produced, and no NaN appears. (b) determinism: post-processing through the worker pool equals the main thread bit for bit across 3 runs and 3 image sizes. (c) `node tests/cpu/test-segmodel-regression.mjs` (Task 1) passes.
- [ ] **Step 2: Run it; fix what breaks inside this task's scope; report anything that needs an earlier task's code.**
- [ ] **Step 3: Documentation, build letter, MODULE INDEX; run `node tools/sync_hints.mjs --check`, the syntax check, and the whole segmodel test list in `docs/SEGMENTATION_DEV.md` §Tests.**
- [ ] **Step 4: Write `docs/superpowers/notes/p1-ablation-a1.md`** with: the full-training command for the A1 ablation (four-head v2 architecture, default recipe, `--set model.heads=fg-dist-flow`), the evaluation commands for the 15 held-out DeepBacs frames and the stress set against 2.0.0 with `eval`/`gate4` paired intervals, and an empty results table. **Do not run the full training in this task.** State plainly in the report that G1d is not yet measured.
- [ ] **Step 5: Leave the files in the working tree (no commit).**

---

## Self-review (run before dispatch)

- **Spec coverage:** §5.1 → Tasks 2–3, 5; §5.2 → Task 5; §5.3 → Tasks 4, 6; §5.4/G1a → Task 2; G1b → Task 7; G1c → Task 8; G1d → Task 8 notes (not run); G0 → Task 1. The spec's "stress keys in P3 §7.2" move into Task 7 because G1b needs them; the spec is updated to say so.
- **Placeholders:** the batched `flows_batch` and `segPostFlowTracking` code are working starting points, flagged as such; every test names its pass criterion.
- **Type consistency:** `masks_to_flows_ref`, `flows_batch`, `FLOW_TARGET_SCALE`, `segPostFlowTracking`, `SEG_FLOW_SCALE`, `OUTPUT_NAMES` are used with the same names throughout.
