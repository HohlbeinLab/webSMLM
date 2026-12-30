# Segmentation v3 — P2: contract 2 runtime and export — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A webSMLM build that loads, validates, self-tests and runs contract-2 segmentation model files (five new ops `instance_norm`, `add`, `mul`, `attn`, `tattn`; no size caps; canonical tiles; GPU weights over several buffers), plus the training kit's writer, reader and reference executors for them.

**Architecture:** Contract 2 is a new branch next to contract 1; every contract-1 code path stays byte-for-byte (gate G0). The kit holds the independent PyTorch/NumPy oracles of every new op and writes small random-weight contract-2 fixture files with `selftest.input/output`; the app's CPU kernels (f64 accumulation, fixed order) and WGSL kernels are checked against those fixtures and against each other. Part A is static (`count = 1`); Part B adds frame scope and `tattn`.

**Tech Stack:** `webSMLM.html` (single file, plain JS, WGSL), Node + Playwright tests under `tests/`, Python 3 + PyTorch kit under `tools/segmodel/`.

**Spec:** `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §4 (contract 2), §6 (P2), §9 (gates G0, G2a–G2e), §11 (risks). Read §2 rulings R1–R10 first. Reference: `docs/SEGMENTATION_DEV.md`, `docs/design/live-segmentation.md` (contract 1).

## Global Constraints

- **Contract 1 is untouched.** `node tests/cpu/test-segmodel-regression.mjs` (G0) passes after every task with no `--record`; `test-segmodel-conv-exact.mjs` stays bit-exact. A build accepts contract `'1'` and `'2'`.
- No silent fall-through: every function that walks ops (`segTileHalo`, `segForwardTile`, `segGpuEncodeTile`, `segGpuCacheFor`, `segCompileGraph`, the kit's `run_graph`, `proxy32.forward`, `mac_per_px`, `fold_bn`, `check_modules`) handles each op explicitly and **throws on an op it does not implement**.
- Numerics (spec §4.6): CPU oracle vs PyTorch eval, sigmoid outputs max |Δ| ≤ 1e-4 and p99 ≤ 2e-5, others |Δ| ≤ 1e-4 + 1e-3·|ref|; GPU vs CPU the same; worker vs main thread (CPU) **bit-identical**.
- CPU oracles: f64 accumulation, fixed raster order, max-subtracted softmax. `attn` feed-forward blocks use ReLU, never GELU (R5).
- Kept limits: outputs ≤ 8, sigmoid channel < 32 (R2), `SEG_MAX_MODELS` 4, `SEG_MAX_PIXELS`, `SEG_MAX_RESAMPLE`, the auxiliary `ood.*`/`selftest.*` element caps, header ≤ `ST_MAX_HEADER` (100 MB), R1/R2/R4/R5/R12 sanity, R13m/R13w memory-fit.
- Repo rules (`CLAUDE.md`): no build system, no dependency; WGSL/worker-source strings contain no backticks and no `${` in comments; a helper called from a worker is added to `segWorkerSource()`; comments say what the code does now (no history stories); every actionable control calls one top-level function; **after any Edit of `webSMLM.html` run `node tools/sync_hints.mjs`** and check `git diff --stat` shows only the intended lines (the Edit tool can change line endings of the hint blocks).
- Git: work on branch `Aun_local`; one commit per task with the message style `P2 task N: …`; **never** a Co-Authored-By trailer; implementers **do not push** (the controller does); no `git stash/reset/checkout` of shared files.
- Kit python: `$PY` = `C:\Users\Aun\AppData\Local\webSMLM\segmodel\venv-train\Scripts\python.exe`, run from `tools/segmodel`.

## P2 rulings (controller; override with a ledger entry)

| # | Ruling |
|---|---|
| RP1 | The caps R0, R13, R13c, ops ≤ 256, cin/cout ≤ 4096, level ≤ 6 are removed **for contract-2 files only**. Contract-1 files keep them exactly (G0, the format-test rows, "every contract-1 path byte-for-byte"). R0 is therefore decided after the contract is read: a contract-1 file over 256 MiB is refused; a contract-2 file is bounded by memory only. |
| RP2 | Format sanity replaces the removed caps for contract 2: level ≤ 16 (so `1<<D` is safe), tensor ranges inside the file, header ≤ 100 MB. The buffer plan, `lastUse` scan and halo bookkeeping used for contract 2 are O(ops), and `Math.max(...spread)` over op-sized arrays becomes a loop (no stack overflow at 100 k ops). |
| RP3 | `selftest.input` for `frames.count = T > 1` is `[T, 1, H, W]`, oldest frame first, the last is the current frame, each frame normalised alone (R10). Same bytes as `[1, T, H, W]`. |
| RP4 | A contract-2 model uses `tiling.canonical_tile` E and `tiling.halo` h on every device (CPU, GPU, workers). The target arena budgets (192/256 MiB) stay; E's arena may grow to a **hard budget** (CPU: `effectiveMemBudgetBytes()` minus the used JS heap and resident bytes when the browser reports them, else unlimited; GPU: `SEG_GPU_HARD_ARENA_BYTES` = 1 GiB with every single buffer ≤ min(binding, maxBufferSize)). Beyond the hard budget the run is **refused**, never shrunk. |
| RP5 | GPU weights are split into chunks, one buffer per chunk, never straddling an op: a chunk holds whole ops' weights up to min(`maxStorageBufferBindingSize`, `maxBufferSize`). A single op whose weights exceed that limit makes the model GPU-ineligible (reason `limits`, logged, CPU run). `segGpuLimits()`/`limitsOverride` is what eligibility reads. |
| RP6 | `attn` on the GPU supports head dimension C/heads ≤ 128 (private accumulator); larger is GPU-ineligible (reason `unsupported`, logged), the CPU runs it. |
| RP7 | `tattn` T key/value/gate instances live in **one** buffer with T slots (storage-buffer count stays ≤ 8 per stage). A tensor read by `tattn` is a dedicated buffer: it may not be a concat member, an output or the feature tap (refusal R9 text). |
| RP8 | P2 keeps `segmentWithModelCore` single-image. Frame plumbing (several frames in, per-frame normalisation, the feature cache) is P4. P2 delivers the kernels, the clip forward and the T-frame self-test. |
| RP9 | Contract-2 self-test (R14) has no MAC bound. `parseSegModel(buf, {deferSelfTest:true})` returns `model.selfTest = {pending:true}` and `loadSegModel` runs it in worker 0 (`segWorkerSelfTest`) with a progress `log()` line, cancelled by the load's epoch; headless `analyze()` runs it synchronously on the main thread. Contract 1 is unchanged. |
| RP10 | The kit's `halo` is a conservative receptive-field bound (`receptive_halo(ops)`, Task 1), not the minimal halo; a larger halo is always correct, only slower. |
| RP4a | *Added during execution (Task 5); replaces RP4's CPU sentence.* The CPU hard budget is `effectiveMemBudgetBytes()` − max(used heap, resident − worker copies) − worker copies. Without a heap reading it is budget − resident, and a set budget applies then too; without a budget as well it is unlimited. Chrome's used heap includes the page's typed arrays, so RP4's formula counts a cached movie twice; worker memory is not in that figure. |
| RP6a | *Added during execution (Task 11).* A model with a `tattn` over more than 32 frames is GPU-ineligible (reason `unsupported`, one logged line), the CPU runs it: the availability mask is one `u32`. |
| RP8a | *Added during execution (Task 10).* A model with `frames.count` = T > 1 run on one image through `segmentWithModelCore` (Apply segmentation, live, `analyze()`) runs the clip forward with only the current frame available, on the CPU and on the GPU (`segTileClip()`), with one logged line: Load model and `analyze()` say how many frames the model reads and that it runs with the current one only (`segFramesCaveat()`). |
| RP9a | *Added during execution (Task 5); how to read RP9 and spec §4.7.* "Cancelled by the load's epoch" means that the stale self-test result is dropped and the model is not added; the worker finishes its job. |
| RP10a | *Added during execution (Task 9).* `receptive_halo()` includes `radius·2^l` for a `tattn` at level l: the radius is a spatial stencil, and the app uses `tiling.halo` as given. Spec §4.1 says so. |
| RP11 | *Added during execution (Tasks 7 and 9).* For contract 2 the self-test image fits one canonical tile (each frame: H, W ≤ `tiling.canonical_tile`). The app refuses a larger one (R11, naming both sizes) and the kit does not build one. Spec §4.1 says so. |

## Review Focus

Inputs the spec implies and no task's happy path exercises; each has a test in the owning task:

1. **Odd and partial shapes:** an image smaller than the halo or one canonical tile; level grids whose size is odd at depth; attention windows that do not divide the level's width (partial last window). (T2, T6, T8)
2. **Constant or single-pixel channel into `instance_norm`:** σ² = 0 must give β, not NaN. (T2, T6, T7)
3. **Weights straddling a GPU buffer limit:** chunk boundaries fall between ops; a model with weights over one binding runs on the GPU with no CPU fall-back; one op alone over the limit falls back with a logged reason. (T7)
4. **Unknown or unsupported op:** halo, CPU forward, GPU encoder, loader each throw naming the op; a missing worker helper shows as a failing ping, not as a silent main-thread run. (T4, T6)
5. **Availability:** all past frames unavailable reproduces the `T = 1` path exactly; an unavailable slot is never read. (T9, T10, T11)

---

## Where the code is (at HEAD 7478d34; **Grep for current lines**, they drift)

App `webSMLM.html`: caps `SEG_*` 22525–22536 (`SEG_MAX_FILE_BYTES`, `SEG_MAX_PARAMS`, `SEG_MAX_MAC_PER_PX`, arena constants); `segRefusal` 22820; `segValidateModel` 22857 (`only()` key lists, `input` closed list 22908); `parseSegModel` 23048 (order R0 R1 R2 R3 R4 R5 → validate → postprocess → tensor table → R13 → decode → `segCompileGraph` 23114 → shapes → R12 → R13c → R13m/R13w → model object → R14); `known` op table 23118; shape/level inference 23141–59; buffer plan 23197–216 (`lastUse`, `busy` loop, concat `loc`); `segTileHalo` 23228; `segTilePlan` 23261; `segConvScratchNeed/Len` 23271/23275; `segArenaBytes` 23281; `segPickTile` 23288; `segConv2dCHWNaive` 23300; `segConv2dCHW` 23320; `segMaxPool2` 23406; `segUpsample2` 23416; `segForwardTile` 23445 (generator, yields once per op); `segForwardTiled` 23472; `segCpuArenaCap` 23517; `segPickWorkers` 23558; `segForwardCpu` 23572; `segmentWithModelCore` 23637; R14 `segSelfTestDiff` 23035, `segWorkerSelfTest` 25054, `segGpuSelfTest` 15671. GPU: `wgslSegConv` 15404, `WGSL_SEG_POOL` 15461, `WGSL_SEG_UP` 15475, `segGpuLimits` 15508, `segGpuArenaBudget` 15506, `segGpuPlan` 15511, `segGpuPipelines` 15531, `segGpuEncodeTile` 15572 (upsample fall-through at 15589), `segGpuEligibility` 15688 (drops to CPU on `wts.byteLength > binding` at 15697, reading `engine.limits` directly, so `limitsOverride` does not reach it), single weights buffer `mkBuf(model.wts.byteLength)` 15554. Workers: `segWorkerSource` 12564 (list of stringified helpers; the `missing` check sees only `_name` module state, **not** missing functions), ping 12572.
Kit `tools/segmodel/segmodel`: `export/writer.py:48 write_segmodel` (contract `"1"` hard-coded :53), `export/reader.py:22 read_segmodel` (accepts only "1" :27), `export/graph.py:10 run_graph` (raises on unknown), `export/proxy32.py:45 forward`, `export/fold.py` (`check_modules` :8, `fold_bn` :38 skips non-conv silently, `quantise` :57), `export/cases.py` (`describe` :74, `describe_model` :366, `mac_per_px` :319 with the cap at :330, `config_sha256` :405 ignores `[synth.stress]`, `make_fixture` :115 hard-wired to `SegUNet`, `BUDGET_BYTES` :32), `export/selftest.py:29 make_selftest`, `train/model.py:45` (hand-built op list parallel to `forward`), `train/inputs.py:12 SOURCE_FILES`. The kit has **no** halo computation, tile planner, tiled forward or per-op reader validation. Tests: `tests/test_export.py`, `test_model.py`, `test_tune.py`, `test_eval.py`. App tests: `tests/io/test-segmodel-format.mjs`, `tests/cpu/test-segmodel-cpu.mjs`, `test-segmodel-conv-exact.mjs`, `test-segmodel-parity.mjs`, `test-segmodel-regression.mjs`, `tests/gpu/test-segmodel-gpu.mjs`, `tests/lib/segmodel-fixture.mjs` (JS writer `writeSegModel` with `mutateHeader`, `FIXTURES`).

## File structure

- Create `tools/segmodel/segmodel/export/ops.py` — functional + `nn.Module` reference ops (`instance_norm`, `mask_attention`, `temporal_mask_attention`), the oracle every other implementation is checked against.
- Create `tools/segmodel/segmodel/export/c2fixtures.py` — random-weight contract-2 fixture graphs, `selftest.*` from `run_graph`.
- Modify kit: `writer.py`, `reader.py`, `graph.py`, `proxy32.py`, `fold.py`, `cases.py`, `selftest.py`, `cli.py`, `train/inputs.py`.
- Modify `webSMLM.html` (MODULE: segmodel, MODULE: gpu), `tests/lib/segmodel-fixture.mjs`, `tests/run-suite.mjs`, `tools/package.json`.
- Create `tests/cpu/test-segmodel-c2.mjs` (CPU: contract 2 loading, ops, tiles, workers), `tests/gpu/test-segmodel-c2-gpu.mjs` (GPU), `tests/fixtures/segmodel/c2-*.safetensors`.
- Docs: `CLAUDE.md`, `docs/SEGMENTATION_DEV.md`, `docs/DOCUMENTATION.md`, `docs/design/live-segmentation.md` §3.10, `CHANGELOG.md`.

---

# Part A — static contract 2 (`input.frames.count = 1`)

### Task 1: Kit — the contract-2 file format

**Files:**
- Modify: `tools/segmodel/segmodel/export/writer.py`, `reader.py`, `cases.py`, `fold.py`, `export/selftest.py`, `train/inputs.py`
- Test: `tools/segmodel/tests/test_export.py`, `tools/segmodel/tests/test_tune.py`

**Interfaces:**
- Produces: `write_segmodel(out_dir, model, tensors, producer)` derives `meta.contract` from `model["schema"]` (`"webSMLM-segmodel/1"` → `"1"`, `"/2"` → `"2"`) and raises `ValueError` for any other schema; `read_segmodel(path)` accepts contracts `"1"` and `"2"` and raises `ValueError` unless `desc["schema"] == "webSMLM-segmodel/" + meta["contract"]`; in `cases.py`: `graph_depth(ops) -> int` (max level D), `receptive_halo(ops) -> int` (RP10: `Σ over convs of (k//2)·2^level`, rounded up to a multiple of `2^graph_depth(ops)`), `describe_model(..., contract=1, canonical_tile=512, halo=None)` and `describe(..., contract=1, …)`: for contract 2 they emit schema `/2`, `input.frames = {"count": 1, "interval_s": None}`, `tiling = {"canonical_tile", "halo": halo or receptive_halo(ops)}` and `pad.multiple = 2**graph_depth(ops)`; `mac_per_px(ops, contract=1)` raises `ValueError` only for contract 1 over 1e6 and for any unknown op (all contracts); `make_selftest(..., frames=1)`.

- [ ] **Step 1: Write the failing tests** (append to `tests/test_export.py`; `tiny_model()` is the existing minimal model dict at :27, the write/read helpers at :31-40; reuse them, build tensors inline as those tests do):

```python
class TestContract2Format(unittest.TestCase):
    def _model(self, schema):
        m = tiny_model()
        m["schema"] = schema
        return m

    def test_contract_follows_the_schema_string(self):
        for schema, contract in (("webSMLM-segmodel/1", "1"), ("webSMLM-segmodel/2", "2")):
            with tempfile.TemporaryDirectory() as d:
                path = write_segmodel(d, self._model(schema), tiny_tensors(), "test")
                self.assertEqual(read_segmodel(path)["meta"]["contract"], contract)

    def test_unknown_schema_is_refused_by_the_writer(self):
        with tempfile.TemporaryDirectory() as d, self.assertRaises(ValueError):
            write_segmodel(d, self._model("webSMLM-segmodel/3"), tiny_tensors(), "test")

    def test_reader_refuses_a_schema_contract_mismatch(self):
        # frame a file whose safetensors metadata says contract 1 but whose model JSON says schema /2:
        # use the writer's own framing helper (writer.py frame(), :30) with a hand-made metadata dict
        with tempfile.TemporaryDirectory() as d:
            path = write_mismatched(d)            # helper defined next to the test, built on writer.frame
            with self.assertRaisesRegex(ValueError, "contract"):
                read_segmodel(path)

    def test_mac_cap_is_contract_one_only_and_unknown_ops_raise(self):
        big = [{"id": "a", "op": "conv2d", "ins": ["input"], "cin": 1, "cout": 5000, "k": 3, "level": 0}]
        with self.assertRaises(ValueError):
            mac_per_px(big, 1)
        self.assertGreater(mac_per_px(big, 2), 1e6)
        with self.assertRaises(ValueError):
            mac_per_px([{"id": "x", "op": "bogus", "ins": ["input"], "level": 0}], 2)

    def test_receptive_halo_of_a_two_level_graph(self):
        conv = lambda i, lv, cin=1: {"id": i, "op": "conv2d", "ins": ["input"], "cin": cin, "cout": 1, "k": 3, "level": lv}
        ops = [conv("a", 0), conv("b", 0), {"id": "p", "op": "maxpool2d", "ins": ["b"], "level": 1},
               conv("c", 1), conv("d", 1), {"id": "u", "op": "upsample2d", "ins": ["d"], "level": 0}, conv("e", 0)]
        self.assertEqual(graph_depth(ops), 1)
        self.assertEqual(receptive_halo(ops), 8)   # 1+1 (level 0) + 2·(1+1) (level 1) + 1 = 7, rounded up to a multiple of 2

    def test_contract_one_header_is_unchanged(self):
        # describe(...) with the default contract equals the header of the committed fixture A, key for key
        ...
```

For the last test read `tests/fixtures/segmodel/<fixture A>.safetensors` with `read_segmodel`, rebuild the header with `describe(...)` using the same arguments the fixture was made with (see `make_fixture`, cases.py:115) and compare dicts. If a key cannot be reproduced without training, compare every key except those that need weights and say which in the test docstring.

- [ ] **Step 2: Run, expect FAIL** — `cd tools/segmodel; & $PY -m unittest tests.test_export.TestContract2Format -v` → fails (contract-1-only reader/writer, `mac_per_px` signature).
- [ ] **Step 3: Implement.**
  - `writer.py`: `contract = model["schema"].rsplit("/", 1)[-1]`, `ValueError` unless in `("1", "2")`; in `frame()` raise `ValueError` for a header over `100_000_000` bytes.
  - `reader.py`: accept `"1"`/`"2"`, check the schema suffix.
  - `cases.py`: `graph_depth`, `receptive_halo`, contract threading as in **Interfaces**; `mac_per_px` per-op costs — conv `cin·cout·k²/4^level`; `attn` `2·C·T_w/4^level` with `T_w = window²` (1024 when window is 0); `tattn` `2·C·T·(2r+1)²/4^level`; `instance_norm`, `add`, `mul` 0; unknown op → `ValueError`. Change `config_sha256` to `synth.manifest.config_text(cfg)` (only non-default `[synth.stress]` keys enter it, so existing hashes stay valid; test: default config hashes as before, a non-default stress key changes the hash).
  - `fold.py`: `fold_bn` passes every non-conv op's parameters through unchanged; `quantise` touches convs only, leaves `instance_norm` γ/β and `bias_t` F32; `check_modules` accepts `nn.InstanceNorm2d(affine=True, track_running_stats=False, eps=1e-5)` (anything else still falls to the "unsupported module" raise).
  - `selftest.py`: `make_selftest(desc, weights, size, seed, bridge, frames=1)` builds `frames` scenes (seed `seed+τ`), normalises each alone with the bridge, stacks `[T,1,H,W]`; `frames=1` returns the existing `(1,1,H,W)` exactly.
  - `train/inputs.py` `SOURCE_FILES`: add `export/graph.py`, `export/proxy32.py`, `export/selftest.py`, `export/writer.py`, `export/reader.py` (and `export/ops.py` in Task 2, where it is created).
- [ ] **Step 4: Run** `& $PY -m unittest tests.test_export tests.test_tune tests.test_config -v` → PASS. Then `node tests/cpu/test-segmodel-parity.mjs`; `git status --short tests/fixtures` must be empty.
- [ ] **Step 5: Commit** — `git add tools/segmodel; git commit -m "P2 task 1: kit reads and writes contract 2; MAC cap is contract-1 only; unknown ops raise"`.

---

### Task 2: Kit — reference ops and executors for instance_norm, add, mul, attn

**Files:**
- Create: `tools/segmodel/segmodel/export/ops.py`, `tools/segmodel/tests/test_ops.py`
- Modify: `tools/segmodel/segmodel/export/graph.py`, `proxy32.py`, `fold.py` (`check_modules` accepts the module class), `train/inputs.py` (`SOURCE_FILES` += `export/ops.py`)

**Interfaces:**
- Produces (`export/ops.py`, torch): `instance_norm(x, gamma, beta, act="none", eps=1e-5)`; `mask_attention(x, heads, window)` with `x [N, 3C+1, H, W] → [N, C, H, W]`; class `MaskAttention(heads, window)` (no parameters, for P3); `run_graph(ops, outputs, weights, x, feature)` handles the four new ops (`weights[id] = (gamma, beta)` for `instance_norm`, none for the others); `proxy32.forward` handles them with an **independent NumPy float32 implementation** (it must not call `ops.py`).
- Semantics (spec §4.2–4.3): `instance_norm`: per channel over the whole tile, biased variance, `y = γ(x−μ)/√(σ²+1e-5)+β`, then act. `add`: elementwise, act ∈ {none, relu}. `mul`: elementwise, the second input has the first's channels or 1. `mask_attention`: heads split the channels of q, k, v (d = C/heads); `logit_ij = q_i·k_j/√d + log σ(g_j)`; softmax over j in the window; `out_i = Σ_j a_ij v_j`; `window` 0 = whole tile, else w×w non-overlapping windows from the tile origin (the last ones partial).

- [ ] **Step 1: Write the failing tests** (`tests/test_ops.py`; naive pure-Python oracles independent of `ops.py`):

```python
import math
import numpy as np
import torch
import unittest

from segmodel.export import ops


def naive_instance_norm(x, gamma, beta, relu):
    c, h, w = x.shape
    y = np.empty(x.shape, np.float64)
    for ch in range(c):
        v = x[ch].astype(np.float64).ravel()
        m = v.sum() / v.size
        var = ((v - m) ** 2).sum() / v.size
        t = gamma[ch] * (v - m) / math.sqrt(var + 1e-5) + beta[ch]
        y[ch] = (np.maximum(t, 0) if relu else t).reshape(h, w)
    return y


def naive_attention(x, heads, window):
    c = (x.shape[0] - 1) // 3
    d = c // heads
    h, w = x.shape[1:]
    ww = window or max(h, w)
    out = np.zeros((c, h, w))
    logsig = lambda g: -math.log1p(math.exp(-g)) if g >= 0 else g - math.log1p(math.exp(g))
    for y0 in range(0, h, ww):
        for x0 in range(0, w, ww):
            toks = [(y, xx) for y in range(y0, min(y0 + ww, h)) for xx in range(x0, min(x0 + ww, w))]
            for hh in range(heads):
                sl = slice(hh * d, (hh + 1) * d)
                for (qy, qx) in toks:
                    logit = [float(np.dot(x[sl, qy, qx], x[c + hh * d:c + (hh + 1) * d, ky, kx])) / math.sqrt(d)
                             + logsig(float(x[3 * c, ky, kx])) for (ky, kx) in toks]
                    m = max(logit)
                    e = [math.exp(l - m) for l in logit]
                    s = sum(e)
                    for (a, (ky, kx)) in zip(e, toks):
                        out[sl, qy, qx] += a / s * x[2 * c + hh * d:2 * c + (hh + 1) * d, ky, kx]
    return out


class TestOps(unittest.TestCase):
    def test_instance_norm_matches_naive_on_odd_sizes_and_a_constant_channel(self):
        rng = np.random.default_rng(1)
        x = rng.normal(size=(3, 5, 7)).astype(np.float32)
        x[1] = 2.5                                   # constant channel: sigma^2 = 0 must give beta
        g, b = rng.normal(size=3).astype(np.float32), rng.normal(size=3).astype(np.float32)
        got = ops.instance_norm(torch.from_numpy(x)[None], torch.from_numpy(g), torch.from_numpy(b), "relu")[0].numpy()
        np.testing.assert_allclose(got, naive_instance_norm(x, g, b, True), atol=1e-5)
        self.assertTrue(np.all(np.isfinite(got)))
        np.testing.assert_allclose(got[1], max(b[1], 0), atol=1e-6)

    def test_attention_matches_naive_for_global_partial_and_aligned_windows(self):
        rng = np.random.default_rng(2)
        x = rng.normal(size=(3 * 8 + 1, 6, 9)).astype(np.float32) * 2.0
        for heads, window in ((1, 0), (2, 4), (4, 2), (2, 8)):
            got = ops.mask_attention(torch.from_numpy(x)[None], heads, window)[0].numpy()
            np.testing.assert_allclose(got, naive_attention(x, heads, window), atol=2e-5, err_msg=f"{heads},{window}")

    def test_a_strongly_negative_gate_removes_its_key(self):
        rng = np.random.default_rng(3)
        x = rng.normal(size=(7, 3, 3)).astype(np.float32)
        x[6, 1, 1] = -60.0                           # g << 0 : log sigma(g) ~ -60, key (1,1) is suppressed
        full = ops.mask_attention(torch.from_numpy(x)[None], 1, 0)[0].numpy()
        x2 = x.copy()
        x2[4:6, 1, 1] = 99.0                         # v of the suppressed key changes: no effect on the other queries
        other = ops.mask_attention(torch.from_numpy(x2)[None], 1, 0)[0].numpy()
        keep = np.ones((3, 3), bool); keep[1, 1] = False
        np.testing.assert_allclose(full[:, keep], other[:, keep], atol=1e-6)
```

Add executor tests: build a 7-op graph (conv → instance_norm → conv to 3C+1 → attn → conv → add with a skip, a `mul` with a 1-channel gate) with random weights; assert `run_graph` equals the hand-composed torch forward, `proxy32.forward` equals `run_graph` within `1e-4 + 1e-3·|ref|`, both raise on `{"op": "bogus"}`, `check_modules` accepts `nn.InstanceNorm2d(affine=True, track_running_stats=False)` and `ops.MaskAttention`, and refuses `track_running_stats=True`.

- [ ] **Step 2: Run, expect FAIL** — `& $PY -m unittest tests.test_ops -v` → `ModuleNotFoundError: segmodel.export.ops`.
- [ ] **Step 3: Implement.** `ops.py`:

```python
import math
import torch
import torch.nn.functional as F


def instance_norm(x, gamma, beta, act="none", eps=1e-5):
    y = F.instance_norm(x, None, None, gamma, beta, use_input_stats=True, eps=eps)
    return {"none": y, "relu": F.relu(y), "sigmoid": torch.sigmoid(y)}[act]


def mask_attention(x, heads, window):
    n, ch, h, w = x.shape
    c = (ch - 1) // 3
    d = c // heads
    q, k, v, g = x[:, :c], x[:, c:2 * c], x[:, 2 * c:3 * c], x[:, 3 * c]
    logm = F.logsigmoid(g)                                        # the additive mask M (<= 0)
    ww = window if window > 0 else max(h, w)
    out = torch.empty(n, c, h, w, dtype=x.dtype, device=x.device)
    for y0 in range(0, h, ww):
        for x0 in range(0, w, ww):
            ys, xs = slice(y0, min(y0 + ww, h)), slice(x0, min(x0 + ww, w))
            qq = q[:, :, ys, xs].reshape(n, heads, d, -1)
            kk = k[:, :, ys, xs].reshape(n, heads, d, -1)
            vv = v[:, :, ys, xs].reshape(n, heads, d, -1)
            logit = torch.einsum("nhdi,nhdj->nhij", qq, kk) / math.sqrt(d) + logm[:, ys, xs].reshape(n, 1, 1, -1)
            a = torch.softmax(logit, dim=-1)
            out[:, :, ys, xs] = torch.einsum("nhij,nhdj->nhdi", a, vv).reshape(
                n, c, ys.stop - ys.start, xs.stop - xs.start)
    return out
```

  Extend `run_graph` (`graph.py`) with one explicit branch per new op, keeping the `ValueError` for unknown ops. `proxy32.forward`: write the NumPy versions without calling `ops.py` (float32 arrays; instance-norm mean and variance in float32, softmax with the max subtracted); its gate is the tolerance check `proxy32.check` (p99 ≤ tol/3, max ≤ tol/2 with `tol` from spec §4.6), not bit-exactness. `check_modules`: whitelist `segmodel.export.ops.MaskAttention` (refuse any attribute other than `heads`/`window`).
- [ ] **Step 4: Run** `& $PY -m unittest tests.test_ops tests.test_export tests.test_tune tests.test_model -v` → PASS.
- [ ] **Step 5: Commit** — `P2 task 2: kit reference ops and executors for instance_norm, add, mul, attn`.

---

### Task 3: Kit — contract-2 fixture generator

**Files:**
- Create: `tools/segmodel/segmodel/export/c2fixtures.py`, `tools/segmodel/tests/test_c2fixtures.py`
- Modify: `tools/segmodel/segmodel/cli.py` (`fixtures --contract2`), `tests/lib/segmodel-fixture.mjs` (`C2_FIXTURES`)
- Produces (files, committed): `tests/fixtures/segmodel/c2-conv.safetensors` (conv/pool/upsample/concat only, 3 levels, `tiling.canonical_tile` 64 so a 100 px image is tiled, halo from `receptive_halo`; every fixture's `canonical_tile` is the smallest multiple of 64 that is ≥ `2·halo + 2^D`, the spec's own rule), `c2-norm.safetensors` (conv → instance_norm → conv, relu and sigmoid act), `c2-addmul.safetensors` (add with act relu, mul with a 1-channel gate), `c2-attn.safetensors` (heads 2, window 4), `c2-attn-global.safetensors` (heads 1, window 0), `c2-mix.safetensors` (every static op, two levels, an `add` producer feeding a concat).

**Interfaces:**
- Produces: `make_c2_fixtures(out_dir, seed=20261218) -> dict[name, path]`; every file is contract 2, `input.frames.count = 1`, weights from `numpy.random.default_rng(seed + i)` (deterministic), `selftest.input` `[1,1,H,W]` with H, W ∈ {32, 40, 48} (multiples of 2^D, odd at depth), `selftest.output` from `run_graph`, outputs named `foreground` and `distance` (sigmoid, level 0) so the app's by-name output selection works. JS `C2_FIXTURES = {name: {model: path}}` mirrors `FIXTURES`. Total size of the six files ≤ `C2_BUDGET_BYTES = 250_000`.
- Weights are scaled so activations stay O(1): conv `normal(0, 0.3/√(cin·k²))`, γ `1 ± 0.2`, β `±0.1`, the 1×1 conv before each `attn` `normal(0, 0.5)`.

- [ ] **Step 1: Write the failing test** — generating twice into two temp dirs gives byte-identical files; each file reads back with `read_segmodel`; its `selftest.output` equals a fresh `run_graph`; the total size is within budget; `c2-mix` contains `instance_norm`, `add`, `mul`, `attn` and `concat`; `c2-conv` has only the four old ops.
- [ ] **Step 2: Run, expect FAIL** (module missing).
- [ ] **Step 3: Implement** the generator by composing op dicts directly (not through `SegUNet`): `conv2d`, `instance_norm`, `maxpool2d`, `upsample2d`, `concat`, `add`, `mul`, `attn`, a 1×1 conv producing 3C+1 channels before each `attn`. Header via `describe(..., contract=2)`. `cli.py`: `fixtures --contract2 --out DIR`. Commit the generated files.
- [ ] **Step 4: Run** `& $PY -m unittest tests.test_c2fixtures -v` → PASS; `& $PY segmodel.py fixtures --contract2 --out ../../tests/fixtures/segmodel`; `git status --short tests/fixtures` shows only the six new files.
- [ ] **Step 5: Commit** — `P2 task 3: contract-2 fixtures (static ops) generated by the kit`.

---

### Task 4: App — contract-2 loader and validator, caps, explicit op dispatch (old ops only)

**Files:**
- Modify: `webSMLM.html` (MODULE: segmodel: constants 22525–22536, `segRefusal`, `segValidateModel`, `parseSegModel`, `segCompileGraph`, `segTileHalo`, `segForwardTile`, GPU `segGpuEncodeTile`/`segGpuCacheFor`), `tests/lib/segmodel-fixture.mjs`
- Test: `tests/io/test-segmodel-format.mjs` (edit the R3 rows; add contract-2 twins of the R0/R13/R13c rows), create `tests/cpu/test-segmodel-c2.mjs`, register it in `tests/run-suite.mjs` and `tools/package.json`

**Interfaces:**
- Produces: `parseSegModel(buf, opts)` returns `model.contract` (`'1'|'2'`), `model.frames` (`{count:1, interval:null}`), `model.tiling` (`{canonicalTile, halo}` for contract 2, else `null`); contract-2 `c.halo = tiling.halo`. `segRefusal` texts name both contracts (R3: "This build reads contract 1 and 2 models; this file is contract N."; R7 for contract 2 lists the ops this build has). New accepted header keys (contract 2 only): `input.frames`, top-level `tiling`, `ops[*].scope`. Contract 1 still refuses them as unknown keys (R6), pinned by a test.
- Consumes: JS writer `writeSegModel(model, tensors, {mutateHeader})` and `FIXTURES.A` from `tests/lib/segmodel-fixture.mjs`; `C2_FIXTURES` (Task 3).

- [ ] **Step 1: Write the failing tests.** In `tests/cpu/test-segmodel-c2.mjs` (harness style of `test-segmodel-cpu.mjs`: `launchPage`, `page.evaluate`):
  1. `contract2FromContract1`: take fixture A's bytes, `mutateHeader` to schema `/2`, `meta.contract '2'`, add `input.frames {count:1, interval_s:null}` and `tiling {canonical_tile: 64, halo: <A's contract-1 halo from segTileHalo, rounded up to a multiple of 2^D>}`, parse with the page's `parseSegModel`; assert it loads and `segForwardTile` output equals the contract-1 load's **bit for bit**. Also load `C2_FIXTURES['c2-conv']` and compare its forward to `selftest.output` ≤ 1e-4.
  2. Refusals (each asserts the exact `segRefusal` id and that the text contains the offending value): contract `'3'` (R3, text names 1 and 2); schema/contract mismatch; `tiling` missing; `canonical_tile` not a multiple of 2^D; `canonical_tile < 2·halo + 2^D`; unknown key in `input.frames`; `frames.count = 2` (R7-style: "this build runs one frame per model, not 2"); contract 1 with `input.frames` (R6); a contract-2 op `bogus` (R7 naming it).
  3. Caps (RP1/RP2): a contract-2 file with 300 `conv2d` ops (a chain of 1×1 convs, one channel, `act none`, weight 1, then the sigmoid output heads) loads and its `foreground` output equals `sigmoid(input)` within 1e-6 (build it with the JS writer in two passes if `selftest.output` has to come from the page's own forward) — the same graph as contract 1 is refused with the existing ops-count text; `parseSegModel(bytes2, {maxParams: 100})` loads, contract 1 with `maxParams:100` is refused (R13); a contract-2 conv with cout 5000 loads (contract 1: refused); level 8 loads for contract 2, level 17 is refused (R9 "level … at most 16"); a 20,000-op chain compiles in < 2 s (`performance.now()`); a contract-2 buffer over `maxFileBytes` (pass `{maxFileBytes: 1000}`) is not refused for size, a contract-1 one is (R0).
  4. **G2c, unknown op throws:** compile fixture A, set `c.ops[3].op = 'bogus'`, assert `segTileHalo(c)` (contract 1 branch), `segForwardTile` (drive the generator to the end) and, when WebGPU exists, `segGpuEncodeTile` each throw an `Error` whose message contains `bogus` (the GPU row prints a SKIP line with the remediation when there is no adapter).
  Update `test-segmodel-format.mjs`: the R3 rows (:74-75, :117-118) expect the new text; R0/R13/R13c keep passing for contract 1.
- [ ] **Step 2: Run, expect FAIL** — `node tests/cpu/test-segmodel-c2.mjs` (parse refuses contract 2 with R3).
- [ ] **Step 3: Implement.**
  - Constants: keep `SEG_CONTRACT='1'` and add `const SEG_CONTRACTS=['1','2'];`. In `parseSegModel` read `meta.contract` **before** the R0 size check (framing R1 and header JSON R4 first), then `if(contract==='1' && byteLength>maxFileBytes) → R0`. Thread `contract` into `segValidateModel(desc, contract)` and `segCompileGraph(desc, contract)`; every cap reads `const c1 = contract==='1'`. `loadSegModel` (:25156) and `analyze()` (:31718) check `file.size` before reading the file: for a file over the contract-1 cap they first read `8 + headerLen` bytes with `file.slice` to learn the contract.
  - `segValidateModel`: per-contract key lists; contract 2 validates `input.frames` (`count` integer — **this task requires 1**; `interval_s` null) and `tiling` (`canonical_tile`, `halo` integers ≥ 1; the multiple-of-2^D and `≥ 2·halo + 2^D` checks run at the tail of `segCompileGraph`, where D is known); `scope ∈ {frame, clip}` accepted (ignored while count = 1).
  - `segCompileGraph`: the four old ops only; contract 2 skips the ops ≤ 256, cin/cout ≤ 4096, level ≤ 6 checks and adds level ≤ 16; `Math.max(...x)` at 23160/23207 becomes a loop; the `busy` scan becomes linear for contract 2 (the contract-1 loop and result stay unchanged).
  - `segTileHalo`: contract 2 returns `tiling.halo` and never walks ops; the contract-1 walk's `else` becomes `else if(o.op==='concat'){…} else throw new Error('segTileHalo: unknown op '+o.op)`.
  - `segForwardTile`: `else if(o.op==='upsample2d') … else throw new Error('segForwardTile: unknown op '+o.op)` (the concat `continue` stays above). GPU `segGpuEncodeTile`/`segGpuCacheFor`: the same explicit branches and a final `throw`.
- [ ] **Step 4: Run** `node tests/cpu/test-segmodel-c2.mjs`, `node tests/io/test-segmodel-format.mjs`, `node tests/cpu/test-segmodel-cpu.mjs`, `node tests/cpu/test-segmodel-conv-exact.mjs`, `node tests/cpu/test-segmodel-regression.mjs` (G0, no `--record`), `node tools/sync_hints.mjs --check`, the syntax check from `CLAUDE.md` → all PASS.
- [ ] **Step 5: Commit** — `P2 task 4: contract-2 loader and validator, caps are contract-1 only, unknown ops throw`.

---

### Task 5: App — canonical tile, target and hard budgets, worker self-test

**Files:** Modify `webSMLM.html` (`segPickTile`, `segPickWorkers`, `segForwardCpu`, `segCpuArenaCap`, `segGpuPlan`, `segGpuArenaBudget`, `parseSegModel` R13m/R13w/R14, `loadSegModel`, `segWorkerSelfTest`, the model load in `analyze()`); test `tests/cpu/test-segmodel-c2.mjs`, `tests/cpu/test-segmodel-cpu.mjs` (the 192/256 MiB pins stay).

**Interfaces:**
- Produces: `segFreeHeapBytes()` → bytes or `Infinity` when `performance.memory` is absent; `segCpuHardBudget(resident)` → bytes (RP4); `SEG_GPU_HARD_ARENA_BYTES = 1<<30`; `segCanonicalPlan(c, N)` = `segTilePlan(N, c.tiling.canonicalTile, c.tiling.halo)`; `segForwardCpu(model, …)` and `segGpuPlan` use it for contract 2 (E never shrinks; the worker count adapts). `loadSegModel` logs a progress line `Checking model …` while `segWorkerSelfTest` runs (R14) and honours `staleEpoch`.
- Refusal text: contract-2 R13m reads "…the canonical tile of E px needs X MiB of working memory; the hard limit here is Y MiB" (exact wording by the implementer, naming both numbers).

- [ ] **Step 1: Write the failing tests** (`test-segmodel-c2.mjs`):
  - **G2d plan identity:** for image sizes 100, 512, 513, 1100 px and CPU target budgets 16, 64, 192 MiB: the tile plan the CPU path uses, the one the GPU plan uses and the one a worker is given are deep-equal to `segTilePlan(N, E, h)`.
  - An image ≤ one canonical tile: forward equals the single-tile forward bit for bit; with `c2-conv` (conv-only, E = 64) a 100 px image tiled with the halo equals the single-tile forward of the whole padded image **bit for bit** (the old tiled = untiled guarantee holds for contract-2 conv-only graphs).
  - Memory: with `memBudgetGB = 0.001` and a canonical arena above the hard budget the run is refused with the R13m text naming both numbers, no tile is run, and the plan is unchanged (assert `segForwardCpu` throws, never returns a smaller plan).
  - R14: a contract-2 load with `deferSelfTest` returns `selfTest.pending`; `loadSegModel` resolves with the self-test passed and logs a `Checking model` line; bumping the epoch mid-test discards the model (no registry entry).
  - Pool use: after a contract-2 run the worker pool's `tilesRun` counter (add one if absent, a plain integer on the pool object) is > 0.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** per RP4/RP9. Contract 1 keeps the target-budget path; contract 2 branches at the top of `segForwardCpu`, `segGpuPlan`, `segPickWorkers`.
- [ ] **Step 4: Run** the Task 4 command list plus `node tests/cpu/test-segmodel-headless.mjs`.
- [ ] **Step 5: Commit** — `P2 task 5: canonical tile, target and hard budgets, self-test in the worker`.

---

### Task 6: App — CPU instance_norm, add, mul, attn; compile rules; worker

**Files:** Modify `webSMLM.html` (`known` table, shape/level inference, per-op tensor schema 22992–23020 and 23188–23196, buffer plan, new kernels beside `segUpsample2`, `segForwardTile`, `segArenaBytes`, `segWorkerSource`, ping); test `tests/cpu/test-segmodel-c2.mjs`.

**Interfaces:**
- Produces: `segInstanceNorm(src, so, C, W, H, wts, gOff, bOff, act, dst, dOff)`, `segAdd(a, ao, b, bo, C, W, H, act, dst, dOff)`, `segMul(a, ao, aC, b, bo, bC, W, H, dst, dOff)`, `segAttn(src, so, C, heads, window, W, H, dst, dOff, scr)` and `segAttnScratchLen(C, heads, window, W, H)` (Float64 words); all read and write Float32Arrays through (buffer, offset-in-floats) pairs like the conv kernels; compiled `instance_norm` ops get `gOff/bOff` like convs get `wOff/bOff`.
- Compile rules (contract 2): `instance_norm`: 1 input, `act ∈ {none,relu,sigmoid}`, tensors `<id>.weight`, `<id>.bias` shape `[C]`, F32 or F16 (I8 refused with R11 naming the op), channels unchanged; `add`: 2 inputs, equal channels and level, `act ∈ {none,relu}`; `mul`: 2 inputs, equal level, the second has the first's channels or 1; `attn`: 1 input with `3C+1` channels, `heads ≥ 1`, `C % heads == 0`, `window` 0 or a power of two ≥ 1, output C channels; concat producers may be any op except `input` and `concat`; `add`/`mul`/`attn` carry no tensors (a tensor named for them is R11); the outputs and the OOD feature tap stay `conv2d` at level 0.

- [ ] **Step 1: Write the failing tests.**
  1. **App vs the kit's PyTorch (G2a):** for each of `C2_FIXTURES`, parse (R14 passes), run `segForwardTile` over the self-test image as one tile and assert max |Δ| to `selftest.output` ≤ 1e-4 (sigmoid outputs).
  2. **Naive micro-oracles in the test** (independent loops, the Task 2 oracles ported to JS) on random inputs at W×H ∈ {5×7, 1×1, 6×9, 33×17}: a constant channel into `segInstanceNorm` gives β; partial windows (window 4 on 6×9, window 2 on 5×7), heads 1/2/4, large logits (|q·k| ≈ 80, the max-subtracted softmax must not overflow); kernel vs naive within 1e-6.
  3. **Workers = main thread, bit for bit:** every fixture through the worker pool and the main thread, three image sizes (one smaller than the halo), results `Object.is`-equal per element; `pool.tilesRun` increased; the ping runs a tiny `instance_norm → attn` graph so a helper missing from `segWorkerSource()` fails the ping with its name.
  4. Refusals: `add` of two different channel counts, `mul` second input with 2 channels against 3, `attn` with `3C` channels, `heads` not dividing C, `window` 3, an I8 γ, a `weight` tensor on an `add` → each with its refusal id and the op name in the text.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Reference kernels (keep exactly this order; f64 accumulators, f32 stores):

```js
function segInstanceNorm(src,so,C,W,H,wts,gOff,bOff,act,dst,dOff){
  const n=W*H;
  for(let c=0;c<C;c++){
    const b=so+c*n; let m=0; for(let i=0;i<n;i++) m+=src[b+i]; m/=n;
    let v=0; for(let i=0;i<n;i++){ const d=src[b+i]-m; v+=d*d; } v/=n;
    const s=wts[gOff+c]/Math.sqrt(v+1e-5), t=wts[bOff+c], o=dOff+c*n;
    for(let i=0;i<n;i++) dst[o+i]=segAct((src[b+i]-m)*s+t, act);
  }
}
function segAttn(src,so,C,heads,window,W,H,dst,dOff,scr){        // scr: Float64Array, one logit row per query
  const n=W*H, d=C/heads, inv=1/Math.sqrt(d), ww=window>0?window:Math.max(W,H);
  const qo=so, ko=so+C*n, vo=so+2*C*n, go=so+3*C*n;
  for(let y0=0;y0<H;y0+=ww) for(let x0=0;x0<W;x0+=ww){
    const y1=Math.min(y0+ww,H), x1=Math.min(x0+ww,W), L=(y1-y0)*(x1-x0);
    for(let h=0;h<heads;h++) for(let qy=y0;qy<y1;qy++) for(let qx=x0;qx<x1;qx++){
      let mx=-Infinity, j=0;
      for(let ky=y0;ky<y1;ky++) for(let kx=x0;kx<x1;kx++,j++){
        let dot=0; for(let e=0;e<d;e++) dot+=src[qo+(h*d+e)*n+qy*W+qx]*src[ko+(h*d+e)*n+ky*W+kx];
        const g=src[go+ky*W+kx], lg=g>=0?-Math.log1p(Math.exp(-g)):g-Math.log1p(Math.exp(g));
        const l=dot*inv+lg; scr[j]=l; if(l>mx) mx=l;
      }
      let s=0; for(let i=0;i<L;i++){ scr[i]=Math.exp(scr[i]-mx); s+=scr[i]; }
      for(let e=0;e<d;e++){ let acc=0, jj=0;
        for(let ky=y0;ky<y1;ky++) for(let kx=x0;kx<x1;kx++,jj++) acc+=scr[jj]*src[vo+(h*d+e)*n+ky*W+kx];
        dst[dOff+(h*d+e)*n+qy*W+qx]=acc/s;
      }
    }
  }
}
```

  `segAdd`/`segMul` are single loops (f64 add/mul of the two f32 values, `segAct` for add, store f32; `mul` reads `b[(bC===1?0:c)*n+i]`). `segForwardTile`: one explicit `else if` per op writing to the op's destination `(buf, ch offset)`; the `attn` scratch is allocated in the arena (`segArenaBytes` adds `8·(window>0?window²:W·H)` bytes, the maximum over attn ops, at the tile size). Register every new helper and `segAct` in `segWorkerSource()` (`.toString()` in the `body` array) and extend the ping.
- [ ] **Step 4: Run** the Task 4 command list.
- [ ] **Step 5: Commit** — `P2 task 6: CPU kernels and compile rules for instance_norm, add, mul, attn; workers`.

---

### Task 7: App GPU — weight chunking, honest eligibility, add, mul, instance_norm

**Files:** Modify `webSMLM.html` (MODULE: gpu: `segGpuLimits`, `segGpuPlan`, `segGpuPipelines`, `segGpuEncodeTile`, `segGpuCacheFor`, `segGpuEligibility`, new WGSL strings); test `tests/gpu/test-segmodel-c2-gpu.mjs` (register in `run-suite.mjs` and `tools/package.json`; GPU rows SKIP with the existing remediation line when there is no adapter, never a plain pass).

**Interfaces:**
- Produces: `segGpuWeightPlan(model, limits)` → `{chunks:[{byteOffset, byteLength}], opChunk:[chunkIndex|-1], opLocalOff:[{wOff,bOff}|null]}` (chunk limit `min(limits.maxStorageBufferBindingSize, limits.maxBufferSize)`, chunks hold whole ops, local offsets in floats inside the chunk) or `null` when one op alone exceeds the limit; **generic over every compiled op that carries weight offsets** (`wOff/bOff` for conv, `gOff/bOff` for instance_norm, and `btOff` for `tattn` in Task 11), so Task 11 adds no new planning code; `segGpuEligibility` reads `segGpuLimits()` (so `limitsOverride` applies) and returns reason `limits` only for that `null`; WGSL `WGSL_SEG_ADD`, `WGSL_SEG_MUL`, `WGSL_SEG_INORM` (each `override WG`, params uniform); the encoder binds `[src, chunkBuf, dst]` for conv/instance_norm and `[srcA, srcB, dst]` for add/mul (≤ 8 storage bindings).
- `WGSL_SEG_INORM`: one workgroup per channel; threads stride over the `W·H` pixels, a workgroup-memory tree reduction for the sum (mean), a second for `Σ(x−μ)²` (two-pass, f32), then `γ(x−μ)/√(σ²+1e-5)+β` with the fused act. No backticks or `${` in WGSL comments.

- [ ] **Step 1: Write the failing tests** (`tests/gpu/test-segmodel-c2-gpu.mjs`, pattern of `tests/gpu/test-segmodel-gpu.mjs`):
  1. Each static fixture (`c2-norm`, `c2-addmul`, `c2-mix`): GPU forward vs CPU forward within the §4.6 tolerances, including a 33×47 image padded as the core would.
  2. **Chunking:** with `limitsOverride = {maxStorageBufferBindingSize: 4096, maxBufferSize: 1<<20}` on a fixture whose weights exceed 4096 bytes: `segGpuWeightPlan` returns ≥ 3 chunks, no op's weights cross a chunk, every chunk ≤ 4096; eligibility is `ok` (not `limits`); output equals the unchunked GPU run **bit for bit** and the CPU within tolerance; the log has no "Use GPU acceleration is on, but" line.
  3. An op alone over the limit (override 256 bytes with a 3×3 16→16 conv = 9216 bytes): reason `limits`, one logged `!!!` line naming the op size and the limit, the CPU path runs and returns the CPU result.
  4. `instance_norm` parity on constant, single-pixel (1×1) and 7×5 inputs against the CPU kernel (σ² = 0 gives β).
  5. G2c for the GPU: the encoder throws on an unknown op and on a known op whose pipeline is absent.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Replace the single `mkBuf(model.wts.byteLength)` by one buffer per chunk (one `queue.writeBuffer` each); conv bind groups choose `chunkBuf[opChunk[i]]`; the conv kernel's `wOff/bOff` uniform fields carry the chunk-local offsets. GPU hard budget (RP4): the arena plan accepts E's arena up to `SEG_GPU_HARD_ARENA_BYTES` when every single buffer ≤ min(binding, maxBufferSize), otherwise reason `limits`.
- [ ] **Step 4: Run** `node tests/gpu/test-segmodel-c2-gpu.mjs`, `node tests/gpu/test-segmodel-gpu.mjs`, `node tests/cpu/test-segmodel-regression.mjs` (GPU rows: maps within 1e-4, unchanged).
- [ ] **Step 5: Commit** — `P2 task 7: GPU weight chunking, limits-aware eligibility, add/mul/instance_norm kernels`.

---

### Task 8: App GPU — `attn`

**Files:** Modify `webSMLM.html` (`WGSL_SEG_ATTN`, pipeline, encoder, eligibility `unsupported` rule); test `tests/gpu/test-segmodel-c2-gpu.mjs`.

**Interfaces:** `WGSL_SEG_ATTN` with `override D: u32` (head dim) and `override WG`; one thread per (query pixel, head), looping over the window's tokens with an **online softmax** (running max `m`, running sum `s`, accumulator `acc: array<f32, 128>` in private memory), logit `dot·inv_sqrt_d + logsigmoid(g)` with the stable two-branch `logsigmoid`; params uniform `{C, heads, window, W, H, srcOff, dstOff}` (offsets in floats). RP6: head dim > 128 → eligibility `unsupported` with a logged reason.

- [ ] **Step 1: Write the failing tests:** `c2-attn` and `c2-attn-global` GPU vs CPU within §4.6; synthetic inputs with |logit| ≈ 80 (no NaN/Inf); partial windows (window 4 on 6×9); a global window over 33×17 tokens; a head dim of 128 (runs on the GPU) and 130 (reason `unsupported`, the CPU result is returned, one `!!!` line).
- [ ] **Step 2:** run, expect FAIL. **Step 3:** implement. **Step 4:** run the Task 7 list.
- [ ] **Step 5: Commit** — `P2 task 8: GPU mask attention (online softmax)`.

---

# Part B — frame scope and temporal attention

### Task 9: Kit — `tattn` reference, clip executor, T-frame self-test and fixture

**Files:** Modify `tools/segmodel/segmodel/export/ops.py`, `graph.py`, `proxy32.py`, `fold.py`, `c2fixtures.py`, `tests/lib/segmodel-fixture.mjs`; tests `tests/test_ops.py`, `tests/test_c2fixtures.py`. Register `c2-tattn` (and its cases file) in a **separate** `C2_TEMPORAL` export of `tests/lib/segmodel-fixture.mjs`, never in `C2_FIXTURES`: Tasks 6–8 loop over `C2_FIXTURES` and a `tattn` model cannot run before Task 10.

**Interfaces:**
- Produces: `temporal_mask_attention(q, kvg, bias_t, avail, heads, radius)` with `q [N, C, H, W]` (the current frame), `kvg [T, N, 2C+1, H, W]` (k, v, g per frame; index T−1 is the current frame), `bias_t [heads, T]`, `avail [T]` bool (`avail[T-1]` must be True) → `[N, C, H, W]`; the logit of token (τ, dy, dx) is `q·k/√d + log σ(g) + bias_t[h, T−1−τ]`; tokens outside the tile or from an unavailable frame are −∞; class `TemporalMaskAttention(heads, radius, frames)` with parameter `bias_t` (zeros); `run_graph(ops, outputs, weights, x, feature, avail=None)` where `x` is `[1,1,H,W]` for `count = 1` and `[T,1,H,W]` for a clip: ops with `scope == "frame"` run once per available frame and keep `id → [per-frame tensor]`; clip-scope ops read the current frame's instance of a frame-scope input; `tattn` reads the per-frame lists of its two inputs; `weights["<tattn id>"] = (bias_t, None)`.
- Fixture `c2-tattn.safetensors` (`frames.count = 3`, `interval_s {min:0.5, max:60}`): a frame-scope encoder (conv, instance_norm, conv → a `q` source with C channels and a `kvg` source with 2C+1), `tattn` heads 2 radius 1, a clip-scope decoder and the outputs; `selftest.input [3,1,H,W]` (RP3). The generator also writes `c2-tattn.cases.json`: for `avail = [1,1,1]`, `[0,1,1]`, `[0,0,1]` the kit's `run_graph` output of the self-test input (base64 float32), so the app is checked against the kit for the masked cases as well.

- [ ] **Step 1: Write the failing tests:** (a) `temporal_mask_attention` equals a naive Python loop over (τ, dy, dx) for odd sizes and radius 0/1/2; (b) **single-frame equivalence:** `avail = [False, False, True]` equals the same function over the current frame alone (`kvg[T-1:]`, `bias_t[:, :1]`... the `T−1−τ = 0` entry); (c) **dependence set:** perturbing the k/v/g of slot τ changes the output iff `avail[τ]` (always for τ = T−1); (d) `run_graph` clip equals a hand-composed torch forward of the same graph; (e) `proxy32.forward` matches within §4.6; (f) the fixture and the cases file regenerate byte-identically and `selftest.output` equals `run_graph`; (g) `mac_per_px` counts `tattn`.
- [ ] **Step 2–4:** red, implement (`fold.quantise` leaves `bias_t` F32; `check_modules` accepts `TemporalMaskAttention`), green (`& $PY -m unittest tests.test_ops tests.test_c2fixtures tests.test_export tests.test_tune -v`).
- [ ] **Step 5: Commit** — `P2 task 9: kit temporal attention reference, clip executor, T-frame fixture`.

---

### Task 10: App CPU — frame scope, `tattn`, clip forward, T-frame self-test

**Files:** Modify `webSMLM.html` (`segValidateModel` frames rule, `segCompileGraph` scope rules + `tattn` + buffer plan T slots, `segForwardTile` clip form, `segArenaBytes`, self-test shape check 23024–27, `segWorkerSource`, ping); test `tests/cpu/test-segmodel-c2.mjs`.

**Interfaces:**
- Produces: `frames.count = T ≥ 1` accepted (`interval_s` `{min,max}` required iff T > 1, 0 < min ≤ max); `segTAttn(q, qo, kvg, slotStride, kvo, avail, C, heads, radius, W, H, T, wts, btOff, dst, dOff, scr)` (slot τ of `kvg` starts at `kvo + τ·slotStride`); `segForwardTile(c, wts, tile, EW, EH, arena, clip)` where `clip = {frames:[Float32Array × T], avail:[bool × T]}` for `c.frames.count > 1` (for `count = 1` the existing signature and behaviour are untouched); compiled graph fields `c.frameOps` (indices of frame-scope ops, graph order), `c.tSlotted` (buffer ids that hold T slots).
- Rules (spec §4.5): a frame-scope op reads only `input` or other frame-scope ops; a clip-scope op reading a frame-scope op reads the current frame's instance; `tattn.in[0]` is a frame-scope op with C channels, `in[1]` a frame-scope op with 2C+1, both at one level; outputs and the feature tap are clip-scope; RP7 (a tensor read by `tattn` is a dedicated buffer; being a concat member, an output or the feature tap is an R9 refusal naming the op); `<id>.bias_t` shape `[heads, T]`, F32 only; `radius ≥ 0`, `heads ≥ 1`, `C % heads == 0`.
- Clip forward: for τ = 0 … T−2 with `avail[τ]`: run every frame-scope op on `frames[τ]`, storing results of slotted buffers in slot τ; then the current pass runs all ops in graph order on `frames[T−1]` (frame-scope ops write slot T−1). `tattn` skips unavailable slots (−∞). `avail[T−1]` false throws an `Error`.

- [ ] **Step 1: Write the failing tests:** (a) `c2-tattn` parses (the self-test over `[3,1,H,W]` passes) and the clip forward equals `selftest.output` ≤ 1e-4; (b) the three cases of `c2-tattn.cases.json` (`avail` `[1,1,1]`, `[0,1,1]`, `[0,0,1]`) each match the kit output ≤ 1e-4, and `[0,0,1]` equals the model's output when frames 0 and 1 are NaN-filled (never read); (c) **dependence set:** perturbing frame τ's image changes the output iff `avail[τ]`; (d) workers = main thread bit for bit; (e) refusals for each rule above with the op name in the text; (f) `frames.count = 2` without `interval_s`, count 0, `min > max` each refused (R6 text naming the field), and **update the Task 4 row that expected `frames.count = 2` to be refused**: count > 1 with a valid `interval_s` now loads; (g) a 3-frame run allocates T slots only for the tensors `tattn` reads (assert `c.tSlotted.length` and `segArenaBytes` growth).
- [ ] **Step 2–4:** red, implement, green (Task 4 list plus `node tests/cpu/test-segmodel-c2.mjs`).
- [ ] **Step 5: Commit** — `P2 task 10: frame scope, temporal attention and clip forward on the CPU`.

---

### Task 11: App GPU — `tattn`, T-slot buffers, clip encoder

**Files:** Modify `webSMLM.html` (`WGSL_SEG_TATTN`, pipeline, encoder clip form, plan: slotted buffers); test `tests/gpu/test-segmodel-c2-gpu.mjs`.

**Interfaces:** `WGSL_SEG_TATTN`: one thread per (query pixel, head), online softmax over `(τ, dy, dx)` with `|dy|,|dx| ≤ radius`, availability as a `u32` bit mask in the params uniform, `bias_t` read from the weights chunk, the T slots of `kvg` in one storage buffer (RP7), bindings `[q, kvg, weights, dst]`; the encoder records the frame subgraph for each available past frame and then the current pass in one command buffer; head dim ≤ 128 as `attn`.

- [ ] **Step 1: Write the failing tests:** `c2-tattn` GPU clip vs CPU clip within §4.6 for `avail` = `[1,1,1]`, `[0,1,1]`, `[0,0,1]` (the last equals the `T = 1`-style masked result bit for bit on the GPU path run twice); radius 0, 1, 3 at odd sizes (tile edges mask tokens); unavailable slot buffers NaN-filled → output finite and equal.
- [ ] **Step 2–4:** red, implement, green (Task 7 list).
- [ ] **Step 5: Commit** — `P2 task 11: GPU temporal attention and clip encoder`.

---

### Task 12: Close-out — gates, docs, build

**Files:** Modify `CLAUDE.md` (segmodel module paragraph: contract 2, ops, the RP rulings that are current behaviour), `docs/SEGMENTATION_DEV.md` (code map and §Tests list), `docs/DOCUMENTATION.md` ("Segmentation model file (contract 2)": header, ops table, tensors, numerics, refusals; `node tools/sync_hints.mjs` if a hint block changes), `docs/design/live-segmentation.md` §3.10 versioning table, `CHANGELOG.md`, `webSMLM.html` (build letter `2026-12-18a`, the version `log()` line, MODULE INDEX refreshed from `grep -n "MODULE:"`); create `docs/superpowers/notes/p2-gates.md`.

- [ ] **Step 1: Run every gate and record the evidence** in `docs/superpowers/notes/p2-gates.md` as a table (command, result, counts): G0 `node tests/cpu/test-segmodel-regression.mjs`; G2a `node tests/cpu/test-segmodel-c2.mjs` (fixtures vs PyTorch, micro-oracles); G2b `node tests/gpu/test-segmodel-c2-gpu.mjs` (state whether the GPU rows ran or were skipped, never a plain pass if skipped); G2c (unknown-op rows); G2d (tile plan identity; `tile_seam` measured on `c2-mix`: canonical tile against one larger tile through `segTilePlan`, mean absolute map difference **reported**); G2e (cap rows, plus the optional heavy run `WEBSMLM_C2_BIG=1 node tests/cpu/test-segmodel-c2.mjs`: a 3×3 conv 1940→1940 channels = 33.87 M parameters, above the old cap of 33,554,432, built with the JS writer between two 1×1 convs, loaded, self-tested and run for one tile; report the wall time; skipped by default with the command printed); the contract-1 suites (`test-segmodel-cpu/format/parity/headless/conv-exact`, `tests/gpu/test-segmodel-gpu.mjs`); kit `& $PY -m unittest discover -s tests`.
- [ ] **Step 2: Docs and build** as listed; `node tools/sync_hints.mjs --check`; the syntax check; `node tools/sync_cellfield.mjs --check`.
- [ ] **Step 3: Commit** — `Build 2026-12-18a: segmentation contract 2 (instance_norm, add, mul, attn, tattn), no size caps, canonical tiles, chunked GPU weights`.

---

## Self-review (against the spec)

- §4.1 header → T1 (kit), T4 (app: `frames`, `tiling`, `scope`, schema/contract); `metrics.tile_seam` informational: measured in T12/G2d; the kit field stays optional until P3 exports a real model.
- §4.2 ops → T6 (`instance_norm`, `add`, `mul`, `attn`), T10 (`tattn`); GPU T7, T8, T11; kit T2, T9.
- §4.3–4.4 numerics → fixtures (T3, T9) + naive oracles; §4.5 graph rules → T4, T6, T10; no silent fall-through → T4 (all walkers), T6, T7; canonical tile → T5; §4.6 tolerances → every parity test; §4.7 caps → T4 (RP1/RP2), R14 in the worker → T5.
- R3 target/hard budgets → T5; R4 GPU weight chunking → T7; R5 ReLU → no runtime op (nothing to build); R7 (interval warning) is P4: no frame time exists in P2; R8 canonical tile → T5; R9, R10 → P3/P4.
- Gates G2a → T3/T6/T10; G2b → T7/T8/T11; G2c → T4/T7; G2d → T5/T12; G2e → T4/T12.
- Placeholder scan: `segTAttn`, `segAdd/segMul`, the WGSL kernels and the NumPy proxy forms are specified by exact semantics, signatures, binding layouts and tests, with the CPU oracles listed for `segInstanceNorm` and `segAttn`; the implementer writes the rest against the kit's naive oracles (T2, T9).
- Type consistency: `segAdd/segMul/segInstanceNorm/segAttn/segTAttn` signatures are used identically in T6, T7 (GPU mirrors the argument meaning), T10; `segGpuWeightPlan`'s result shape is used in T7, T8, T11; `model.frames`/`model.tiling` are produced in T4 and consumed in T5, T10; `receptive_halo` is produced in T1 and used by T3.
