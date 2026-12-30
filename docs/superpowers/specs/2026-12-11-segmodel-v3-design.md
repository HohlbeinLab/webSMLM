# Segmentation model v3 — design

Status: written 2026-12-11. The maintainer then said "proceed with all implementations as discussed", which waives the
written-review stop: the plans below are executed. **Work stays local: nothing is committed or pushed** (maintainer's
instruction, 2026-12-11). Branch `webSMLM_local`, working tree only.
Supersedes nothing: contract 1 and the shipped `rod-bf-unet16-2.0.0` stay as they are and keep loading.
Related: [`docs/design/live-segmentation.md`](../../design/live-segmentation.md) (contract 1, binding for v1/v2),
[`docs/SEGMENTATION_DEV.md`](../../SEGMENTATION_DEV.md) (code map).

## 1. Intent

v2 (`rod-bf-unet16-2.0.0`, plain U-Net, foreground + distance heads, `distance-watershed`) fails on noisy, dense
fields with many touching cells, splits dividing cells late (a septum up to 80 % deep still counts as one cell) and
draws edges coarsely. v3 is a new model family that:

1. predicts **Cellpose-style flows** (`flow_y`, `flow_x`) next to foreground and distance, and decodes them by
   **gradient-flow tracking** (Li et al., J. Microsc. 231, 47–58, 2008) with the distance map guarding the sinks;
2. uses a **U-Tunnel-Net** backbone: instance normalisation instead of batch normalisation, pooling moved inside the
   block ("tunnel"), residual encoder, attention gates on the skips;
3. predicts **cell division early** with a **causal temporal mask-attention** module (the additive-mask mechanism of
   MaskAttn-UNet, Cheng et al. 2025, Eq. 1) over the current and previous frames, so a constricting cell is split as
   two before the daughters separate, and a `division` map shows where;
4. is trained and tested on **datasets that look like a live microscopy film**: growing, dividing, pushing cells over
   many frames, with division events, per-frame camera noise and drift, not only independent still scenes.

Success is measured by gates (§9) that do not depend on the implementer's judgement: oracle round trips, parity
against PyTorch and Cellpose, held-out real frames, a dense/noisy stress set, a causality test and a division-timing
score against simulated lineage.

## 2. Decisions

**Taken by the maintainer (2026-12-11).**

| # | Decision |
|---|---|
| U1 | Flows + distance + gradient-flow tracking, as Cellpose implements the flow targets. One deliberate difference (§5.1 step 3: the gradient reads only a cell's own heat; gate G1b 0.8476 → 0.9946), **approved by the maintainer on 2026-12-18**: "if lightly deviating from cellpose gives us better result for each cells gradient its ok but keep that exactly documented and why and how it differs" (§14 item 4). |
| U2 | Instance norm, repositioned pooling (tunnel block), attention gates, residual blocks. |
| U3 | Early division through attention that suppresses temporal segments (noise, future data) before they reach later layers: approach B, shared per-frame encoder + causal temporal attention. |
| U4 | The file contract may be broken (contract 2); the earlier recommendation of a single-frame, contract-1 model is overridden. |
| U5 | No model-size cap; approach B without limits. |
| U6 | Execution through `superpowers:subagent-driven-development`; proceed with all four sub-projects. |
| U7 | The newly generated datasets include division **as in a live microscopy film** (§7.3). |
| U8 | Local only: **no commit, no push**, anywhere in this work. |

**Rulings (mine; each can be overridden, cost if wrong in brackets).**

| # | Ruling |
|---|---|
| R1 | "No cap" removes R0 (file size), R13 (parameters), R13c (MAC per pixel), ops ≤ 256, cin/cout ≤ 4096, level ≤ 6. What remains is memory-fit (R13m/R13w) and format sanity. Safe because every tensor byte range must lie inside the file (R1/R5), so weights cannot exceed the file; activations are bounded by R13m. [A pathological file now fails at load with a memory refusal instead of a size refusal.] |
| R2 | Outputs ≤ 8 and sigmoid channel < 32 stay: the GPU applies sigmoid through a 32-bit mask (`webSMLM.html:15423`) and v3 needs five outputs. [Raising them is one kernel change later.] |
| R3 | `SEG_CPU_ARENA_BYTES` (192 MiB) and `SEG_GPU_ARENA_BYTES` (256 MiB) become the *target* budgets that keep every contract-1 tile plan identical; a model whose smallest tile exceeds the target may grow to a *hard* budget derived from `effectiveMemBudgetBytes()` and free heap before R13m refuses. [Big models run slower tiles instead of refusing.] |
| R4 | GPU weights are split over several storage buffers (each conv bound to the chunk that holds it); today total weights above one binding (128 MiB) drop the whole model to the CPU (`webSMLM.html:15663`). |
| R5 | The attention feed-forward block uses ReLU, not GELU (no `erf` in WGSL; keeps every activation exact on both paths). [A later ablation may add a GELU-tanh variant.] |
| R6 | `SEG_MAX_MODELS` (4, a registry size, not a model-size cap) stays. |
| R7 | A movie whose Frame time lies outside the model's trained `interval_s` range logs a `!!!` warning; it is not refused (millisecond SMLM frames just look like a static scene). |
| R8 | Contract-2 models give up "tiled = untiled bit for bit" (instance norm and attention use tile-wide statistics). Replaced by the canonical-tile rule (§4.5). Contract-1 models keep the old guarantee unchanged. |
| R9 | Early splitting depth `d_split` (septum depth from which a dividing cell is labelled as two) is a training hyper-parameter, default 0.5, swept over {0.3, 0.5, 0.8}. |
| R10 | Normalisation stays per frame (percentile of each frame alone), never per clip, so a cached frame feature never depends on its neighbours. |
| R11 | Without commits, every review package is a working-tree diff against a baseline recorded before the task (§13), and implementers are told never to run `git commit`, `git push`, `git stash`, `git checkout` or `git reset`. |

## 3. Decomposition and order

Four sub-projects, each its own plan and review cycle, built in this order. A later sub-project reads what the earlier
ones measured, so its plan is written when the earlier one is finished.

| | Sub-project | Depends on | Ships |
|---|---|---|---|
| P1 | Flow targets, `flow-tracking` post-processing, flow heads on the **v2 architecture** (contract-1 graph) | none | pure functions + a retrained static model for the ablation |
| P2 | Contract 2 runtime and export: new ops, no caps, GPU weight chunking, canonical tiles | none (run after P1) | loader/CPU/GPU/kit export |
| P3 | U-Tunnel-Net backbone, stress set, film datasets, training recipe, ablation | P1, P2 | static model v3.0 |
| P4 | Temporal causal attention, early-division labels, `division` head, app frame plumbing and display | P1–P3 | temporal model v3.1 |

P1 first because it needs no new runtime, has an oracle that involves no network, and its ablation (v2 architecture
trained with flows against 2.0.0) isolates what the flows alone contribute.

## 4. Contract 2 (shared by P2–P4)

### 4.1 Header

`schema` = `"webSMLM-segmodel/2"`, `meta.contract` = `'2'`. A build accepts `'1'` and `'2'`; every contract-1 code path
is byte-for-byte unchanged (regression oracle, §9 G0). Fields added or changed (unknown-key refusal rules unchanged):

| Path | Contract 2 |
|---|---|
| `input.frames` R | `{count: int ≥ 1, interval_s: {min, max} \| null}`; `interval_s` required iff `count > 1`. `count` = current frame + `count−1` previous consecutive frames. `input.channels` stays 1 (per frame). Normalisation applies per frame (R10). |
| `graph.ops[*].scope` O | `"frame"` or `"clip"` (default `"clip"`). Only meaningful when `count > 1`. |
| `tiling` R | `{canonical_tile: int, halo: int}`, both multiples of 2^D, `canonical_tile ≥ 2·halo + 2^D`. The exporter computes `halo` as a conservative receptive-field bound (`receptive_halo()`): the reach of the convolutions and upsamplings plus `radius·2^l` for a `tattn` at level l, whose radius is a spatial stencil too; the windows of `attn` and the statistics of `instance_norm` belong to the tile and do not count. The runtime uses `halo` as given (ruling RP10a). The self-test image fits one canonical tile, H and W ≤ `canonical_tile`: the runtime refuses a larger one (R11) and the exporter does not build one (`check_selftest_size()`), since tile-wide statistics would make a correct model fail (ruling RP11). |
| `postprocess.id` | `distance-watershed` (unchanged) or `flow-tracking` (§5.3). |
| `metrics.tile_seam` O | Informational: mean absolute map difference, tiled at the canonical tile against one large tile, on validation scenes. |

### 4.2 Ops

Contract 1's four ops are unchanged. Five are added. Every producer, old and new, writes to a destination
(buffer, channel offset), so a concat stays zero-copy.

| op | Keys | Semantics |
|---|---|---|
| `instance_norm` | `id, op, in[1], act ∈ {none, relu, sigmoid}` | Per channel over the whole tile: `y = γ·(x−μ)/√(σ²+1e-5) + β`, σ² biased. Tensors `<id>.weight` [C] (γ), `<id>.bias` [C] (β). Activation fused. Level unchanged. |
| `add` | `id, op, in[2], act ∈ {none, relu}` | Elementwise sum of two tensors of equal shape and level. |
| `mul` | `id, op, in[2]` | Elementwise product; the second input has the first's channel count or 1 (broadcast over channels). Level equal. |
| `attn` | `id, op, in[1], heads, window` | Spatial mask attention (§4.3). Input has 3C+1 channels: q, k, v (C each) and a gate logit g. Output C channels. `window` 0 = whole tile, else w×w non-overlapping token windows (w a power of two, windows aligned to the level grid). |
| `tattn` | `id, op, in[2], heads, radius` | Temporal mask attention (§4.4). `in[0]` = q source (C channels), `in[1]` = key/value source (2C+1: k, v, g), both frame-scope at the same level. Output C channels (current frame only). Tensor `<id>.bias_t` [heads, T] (learned temporal-offset bias). |

An `attn`/`tattn` block in a graph is composed from primitives the runtime already has: a 1×1 conv produces q,k,v,g,
the op attends, a 1×1 conv projects, `add` is the residual, then two 1×1 convs (ReLU between) and a second `add` form
the feed-forward residual. No fused "transformer block" op exists: only the attention core is new, so the conv, add
and activation kernels are shared.

### 4.3 `attn` — the mask mechanism of MaskAttn-UNet (Eq. 1)

For head h, tokens i (query), j (key) in the same window:

`logit_ij = (q_i · k_j) / √(C/heads) + log σ(g_j)`, `a_ij = softmax_j(logit_ij)`, `out_i = Σ_j a_ij · v_j`.

`log σ(g_j) = −softplus(−g_j) ≤ 0` is the additive mask M: a learned, content-dependent soft suppression of key j
(0 = untouched, → −∞ = removed). CPU oracle: f64 accumulation, max-subtracted softmax, raster order.

### 4.4 `tattn` — causal temporal attention

At level l, for each position (y, x) of the current frame t: query = `in[0]` at (y,x) of frame t. Tokens = every
(frame τ, dy, dx) with τ ∈ {t−T+1 … t} **that is available**, |dy|,|dx| ≤ `radius` (positions outside the tile are
masked). Keys, values and gate come from `in[1]` of frame τ.

`logit = (q·k)/√(C/heads) + log σ(g_tok) + bias_t[h, t−τ]`; unavailable tokens are −∞ (the hard mask). The current
frame's own (dy=0, dx=0) token is always available, so the softmax is never empty.

- **Causality is structural at inference** (the runtime only ever supplies frames ≤ t) **and enforced by the mask in
  the kit's training-mode forward**, which processes a clip in parallel and masks every τ > t with −∞. Gate G4a tests
  that the two agree and that perturbing frames > t changes nothing.
- With `count = 1`, or at the start of a movie, or after a frame has left the live ring, missing frames are
  unavailable tokens: a single image reproduces the static path exactly (gate G4b).
- `radius` absorbs drift and growth (±`radius`·2^l px per level l); training adds per-frame translation jitter up to
  that bound.

### 4.5 Graph rules, determinism and tiling

- Contract-1 rules R9 stay, with: (a) concat producers may be any op except `input` and another concat; (b) frame/clip
  scope rule: a `frame`-scope op reads only `input` or other frame-scope ops; a clip-scope op reading a frame-scope op
  reads the **current frame's** instance; `tattn`'s two inputs must be frame-scope and are the only place the T
  instances are read; (c) `attn`/`tattn` input channel counts must be 3C+1 / (C, 2C+1) for `C % heads = 0`.
- **No silent fall-through.** `segTileHalo` (`webSMLM.html:23113`) treats any non-conv/pool/upsample op as a concat and
  `segForwardTile` (`:23324`) runs any other op as an upsample. Both, and the GPU encoder (`:15556`), must throw on an
  op they do not implement; contract 2 adds each new op to each explicitly.
- **Canonical tile** (R8). A contract-2 model is run with tile edge `tiling.canonical_tile` whatever the device,
  halo `tiling.halo`, tiles planned by the existing `segTilePlan()` rules. The plan depends only on image size and the
  header, so CPU, GPU and workers use the same tiles. An image no larger than one tile is exact by construction.
  Instance-norm and attention statistics are taken over the whole tile including its halo. If the canonical tile
  does not fit memory the run is refused (never silently shrunk): a shrunken tile would change the answer.
- OOD feature windows (`segOodWindows`) are unchanged: computed on the feature map's own tiles.

### 4.6 Numerics

| Comparison | Target |
|---|---|
| CPU oracles of the new ops vs PyTorch eval (same weights, f32) | sigmoid outputs: max \|Δ\| ≤ 1e-4, p99 ≤ 2e-5; others \|Δ\| ≤ 1e-4 + 1e-3·\|ref\| |
| GPU vs CPU | same tolerances (instance-norm and softmax reductions are not bit-identical across paths) |
| Worker vs main thread (CPU) | bit-identical (same code, same order) |
| Contract-1 models | unchanged: tiled = untiled, naive conv = tiled conv, all bit-identical |

### 4.7 Caps (R1–R4)

Removed: R0, R13, R13c, ops ≤ 256, cin/cout ≤ 4096, level ≤ 6. Kept: R1–R6 sanity (framing, hashes, finite weights,
header size `ST_MAX_HEADER`, tensor-range-inside-file), R9 structure, R10, R11 element caps on the auxiliary
`ood.*`/`selftest.*` tensors, `SEG_MAX_RESAMPLE`, `SEG_MAX_PIXELS`, R13m/R13w memory-fit, R14 self-test.
The R14 CPU self-test time was bounded by R13c; it now scales with the model. It runs in the segmentation worker
(`segWorkerSelfTest`) with a progress line and is cancelled with the load.

## 5. P1 — flows and gradient-flow tracking

### 5.1 Targets (kit, `train/flows.py`)

A port of Cellpose's `masks_to_flows` (BSD-3, Stringer et al. 2021, Nature Methods 18:100), computed **on the
device, after augmentation, from the label image** (so flips and rotations need no vector sign handling; the current
`SynthCrops.__getitem__` returns `(image, labels, dist)` and `train_step` already derives `fg` and `gap` from labels
on the device, `loop.py:152`). Per instance:

1. centre = the mean of the instance's coordinates in its bounding-box frame, rounded half to even; if that pixel is
   not in the instance, the instance pixel nearest it (first in raster order on ties);
2. heat diffusion on **one array for the whole image** (padded by one pixel): each iteration adds 1 at every centre,
   then every instance pixel takes the sum of its 3×3 neighbours that belong to the **same** instance divided by 9
   (a Jacobi step; background and other instances count 0). **One iteration count per image: 2·max over its instances
   of (h + w + 2)**, h and w the instance's bounding-box height and width;
3. flow = (T[y+1,x] − T[y−1,x], T[y,x+1] − T[y,x−1]) divided by its length + 1e-60, zero outside cells; no
   `log(1+T)`. **The gradient reads only the instance's own heat: a neighbour that belongs to another instance or to
   the background counts 0** (the per-mask definition of the Cellpose paper and of 1.x). Cellpose 4.2.1.1 reads the
   whole-image array instead, so at a contact it reads the touching instance's heat; gate G1b measured that on dense
   bacterial colonies: 36–37 % of contact pixels then point into the neighbour and the oracle round trip scores
   F1@0.9 0.8476 (0.30 at 65–160 nm per pixel), against 0.9946 with the own-heat gradient. This is the one
   deliberate difference from 4.2.1.1.

The network target is 5× the unit flow; loss = ½·MSE (mean over both flow channels and all pixels, target zero in
the background) + the existing foreground and distance terms, weight `w_flow` in `[train]` (default 1.0: Cellpose's
`MSE/2 + BCE`). **Verified by P1 task 2 against `cellpose==4.2.1.1` (BSD-3-Clause)**, gate G1a: max abs difference
2.98e-8 over 100 masks; every difference from the first draft of this section is in
`docs/superpowers/notes/cellpose-flows-verification.md`. The kit computes the targets **after** augmentation on the
crop (Cellpose computes them on the full image before augmenting), so the image's iteration count and a cut
instance's centre come from the crop, by choice. The distance target and the gap weight are unchanged.

### 5.2 Heads

Outputs, in order: `foreground` (sigmoid), `distance` (sigmoid), `flow_y` (none), `flow_x` (none). Axis convention: y
is the row index (down), x the column; the flow points toward the cell's centre (the sink). `SegUNet(n_out=4)`; the
channel-index hard-codes listed in §10.2 are generalised to names.

### 5.3 Post-processing `flow-tracking`

New id, no contract bump when used with a contract-1 graph (policy §3.10). A pure function
`segPostFlowTracking(fg, dist, flowY, flowX, w, h, {fgThreshold, hMin, minAreaPx, iters, minSinkCount, sinkDistMin})`
in `webSMLM.html`, sliced into the kit by name through `APP_FUNCTIONS` like `segPostDistanceWatershed`, run in the
post-processing worker (`segPost`) with the same cache (`segModelMapCache` stores the two extra maps). Parameters in
`postprocess.params`: `fg_threshold` 0.05–0.95, `h_min` 0–1, `min_area_um2` 0–10, `iters` 1–2000 (200),
`min_sink_count` 1–10000 (10), `sink_dist_min` 0–1 (0.1). The sidebar keeps its two rows (Foreground threshold, Seed
dynamics); the other four are file values.

1. Mask `M = fg ≥ fg_threshold`; none → all zeros. Flows are divided by 5 (`SEG_FLOW_SCALE`).
2. **Gradient-flow tracking.** Every mask pixel is moved `iters` times by `p ← p + f(p)`, `f` bilinearly interpolated
   (Li 2008; Cellpose `follow_flows`), clamped to the image, a pixel freezing once `|f_y(p)| + |f_x(p)| ≤ 1e-3`. Doubles, fixed raster
   order, no randomness: identical labels on every machine.
3. **Sinks** (Cellpose 4.2.1.1 `get_masks_torch`). End points are truncated toward zero and counted into a histogram
   `H`. A sink is a pixel with `H > min_sink_count` that is the maximum of its 5×5 neighbourhood (ties to the first
   in raster order). Sink regions grow five rounds of 3×3 over pixels with `H > 2`; where two regions compete, the
   seed with more end points wins (ties to the lower sink index). Each mask pixel takes the label of the region
   containing its end point; none → unlabelled. (Deliberately not Cellpose: the freeze below, the distance guard in 4,
   and the deterministic edge rule in 5; Cellpose's flow-error and 40 %-of-image filters are out of scope.)
4. **Distance guard (the "integration with the distance map").** (a) A sink whose region's peak `dist` is below
   `sink_dist_min` is dropped. (b) For each pair of adjacent labels: saddle = max over contact pixel pairs of
   min(dist_p, dist_q); dynamics = min(peak_A, peak_B) − saddle. Pairs with dynamics ≤ `h_min` merge, lowest first,
   ties to the lower id, repeated until none. This is the seed-dynamics criterion `hWatershedLabels` applies, so
   Seed dynamics keeps its meaning.
5. **Edges.** Unlabelled mask pixels take the label of a labelled neighbour within 2 px (two synchronous 4-neighbour
   passes, neighbours checked up, left, right, down); the rest stay 0.
6. Labels below `minAreaPx` are removed; relabel 1..N by first pixel in raster order; return `Int32Array`.

Cell division changes nothing here: two daughters that the labels (and so the flows) treat as two are two sinks.

### 5.4 P1 deliverables and gates

Pure functions and kit code with tests; the loader, runtime and UI wiring for a **contract-1 file whose postprocess id is
`flow-tracking`** (R10 learns the id; `segmentWithModelCore` fetches the two extra maps by name); a v2-architecture
model retrained with flows for the ablation. Gates G1a–G1d in §9.

## 6. P2 — contract 2 runtime and export

App (`webSMLM.html`): parse/validate contract 2 (`segValidateModel`, `segCompileGraph` `known` table, per-op tensor
schema in R11), buffer plan for the new ops, `segTileHalo` and `segForwardTile` and the GPU encoder explicit per op,
CPU kernels for the five ops (oracles first, then the register-tiled forms where profiling asks for them), WGSL
kernels (instance-norm reduction, add, mul, attention core, temporal attention core) and their pipelines in
`segGpuPipelines`, weights chunked over storage buffers (R4), the target/hard arena budgets (R3), the canonical-tile
planner, the self-test in the worker. Kit: writer/reader (`contract 2`, per-op tensors), `run_graph` and `proxy32`
for the new ops, `check_modules` accepting InstanceNorm/attention modules, `mac_per_px` without the cap,
`selftest` inputs with T frames. Gates G2a–G2e in §9. The workers' stringified source (`segWorkerSource`) lists every
new helper; a missing one throws in the worker and silently drops to the main thread (CLAUDE.md, Web Worker gotcha),
so a test asserts the pool is actually used.

## 7. P3 — U-Tunnel-Net backbone, stress set, film datasets, recipe

### 7.1 Backbone (`train/model.py`, `[model] backbone = "tunnel"`)

- Every normalisation is `InstanceNorm2d(affine=True)`; no folding (the layer is exported as `instance_norm`).
- **Tunnel block**: `conv3×3 → IN → ReLU → maxpool → conv3×3 → IN → ReLU` with the pool *inside* the block; the skip
  is taken from the first conv's output at the finer level.
- **Residual encoder** blocks (a 1×1 conv aligns channels on the shortcut, `add`+ReLU closes the block); decoder
  blocks are plain two-conv U-Net blocks.
- **Attention gate** on every skip (Oktay et al.): `α = σ(conv1×1(ReLU(Wx·skip + Wg·gate)))`, `skip' = skip ⊙ α`
  (`mul` with a one-channel α), then concat with the upsampled decoder tensor.
- Optional spatial `attn` blocks (§4.3) at any level; placement is a config list, not a runtime rule (U5). The first
  recipe puts them at the bottleneck.
- Widths, levels and block counts are `[model]` keys; the runtime fixes none of them.

### 7.2 Stress set and training

- `[synth.stress]` keys (implemented in P1, plan task 7, because gate G1b needs the dense set; colony count range, area fraction, scattered share, noise multipliers) replace the module
  constants `COLONY_N`, `AREA_FRACTION`, `P_SCATTERED` (`geometry.py:16,23,25`) and the noise constants
  (`generate.py:57-61`); **defaults equal the current values so every existing dataset hash is unchanged**
  (`test_synth.py:712-723`); `SCHEMA` and `default.toml` stay in agreement (`test_config.py:43`).
- The stress test set: confluent monolayers (`confluent_p = 1`, cover 0.5–1.0), 200–400 cells per scene, low camera fill
  (low SNR), own seed, never used for tuning.
- Instance-norm statistics depend on extent: training draws the crop side per step from {256, 384, 512, 640}
  (batch-homogeneous) and the export sets `canonical_tile` = 512; `metrics.tile_seam` is measured and reported.
- Ablation (pre-registered, one run each, same data, seed and steps as the v2 recipe unless noted): v2 baseline;
  + flows (P1's model); + instance norm; + tunnel pooling; + residual; + attention gates; + bottleneck `attn`; full
  stack. Selection rule, fixed now: **the shipped model is the full stack unless a component lowers validation mAP
  by more than the paired-bootstrap interval, in which case that component is left out.**

### 7.3 Film datasets (U7)

The training data are generated "as if running live microscopy film", through the existing time-lapse generator
(`synth/timelapse.py`, the one the simulated live experiment streams), made a first-class dataset next to the static one:

- `[synth.film]` keys: `n_train_films`, `n_val_films`, `n_test_films`, `frames` (default 120), `dt_min` (2.0),
  `doubling_min` (60), `founders`, drift and focus-drift on/off, and a film seed; the film dataset has its own manifest
  hash like the static one, reproducible from recorded seeds.
- A film is a growing, dividing, pushing, washing-out colony: division is the adder rule already there; every frame has
  its own camera noise (the generator's `3+t` stream) and optional illumination/focus drift.
- **Splits are by film, never by frame** (a frame split would leak the same cells into train and test), matching the kit's
  split-by-field rule for real data.
- Every film frame carries instance labels with dividing cells split at `d_split` (look-ahead from the lineage, §8.1), the
  persistent track ids, the `division` band, and the septum depth, so the same frames serve as `T = 1` still scenes
  and as `T`-frame clips.
- Static scenes also contain dividing cells (the septum rule extended to `d_split`), so the static and film datasets
  agree on what "two cells" means.
- The film test set (own seeds, never tuned on) is the substrate of gate G4d, and its frames, subsampled, join the
  stress evaluation.

## 8. P4 — temporal causal attention, early division

### 8.1 Labels and targets

- **Early split.** A dividing cell is labelled as two instances from septum depth `d_split` (R9). Static scenes: the
  capsule row (`septum_d`) is replaced by two half-length capsules at ±L/4 (`geometry.divide()`); film: the
  look-ahead from the lineage (`events[t+1].divisions`) gives the daughters' ids, applied in `frame_meta`
  (`timelapse.py:305`). `GENERATOR_VERSION` goes to 3.0.0 and the pinned hashes are re-pinned deliberately.
- **`division` target**: a band of half-width 1.5·`SEPTUM_SIGMA_UM` around the septum plane inside each dividing cell
  whose depth ≥ `d_min_visible` (0.2), else 0. Real frames carry no septum labels: their `division` loss term is
  masked per sample.
- **Real clips (DeepBacs E. coli bright field).** The raw dataset (`temp/segmodel-d2/data/raw/deepbacs-ecoli-bf/…/live-cell_data/`)
  holds 10 unlabelled 80-frame time series (`series_k.tif`, 512 px raw, 1024 px scaled 2×). The human-labelled frames
  (`posK_frame_N`) are single frames of series K at index N, about 15–20 frames apart (checked: `pos0_frame_26` is
  frame 26 of `series_0`). A real sample is therefore the clip of the frames ending at a labelled frame, with the label
  on the last frame only; frames before the series start are unavailable (masked). Fields keep the split of the static
  data (train/val fields vs the held-out `pos2`, `pos5`, `pos7`): **the whole series of a held-out field, labelled or
  not, is never used for training or tuning.** Real clips carry no septum or lineage labels, so their `division` term
  is masked, and the early-split depth is the annotators' own convention. The frame interval is not recorded in the
  local files (to be read from the dataset's Zenodo record when the header's `interval_s` is set).
- Labelled real time-lapse with division timing does not exist locally (labels are sparse), so **division timing is
  validated on simulated films** (gate G4d); the real clips are used for training and for the real-data check G4e.

### 8.2 Model and training

`input.frames.count = T` (first recipe 4). Encoder ops are `frame`-scope with shared weights; `tattn` blocks sit at the
cell-scale levels (first recipe levels 2–4; placement is config); decoder, heads and flow/division outputs are
clip-scope. Training samples a clip of T consecutive film frames, per-frame normalisation (R10), per-frame translation
jitter; the loss is on the last frame; 30 % of samples mask all past frames (static equivalence) and all real crops are
`T = 1`. The training forward processes frames in parallel with the causal mask of §4.4.

### 8.3 App

- **Frames in.** A frame source returns the current and up to T−1 previous frames (`stack.getFrames`; for a live
  stream, the ring, which must hold ≥ T frames: `segLiveSrc`, `webSMLM.html:25140-49`), missing ones as `null`
  (unavailable). `segmentWithModelCore` takes `{past:[img|null,…]}`; each frame is normalised, resampled and padded by
  the existing per-image pipeline.
- **Cache.** `segLiveKey` carries `T_eff` (frames actually available). Per-frame encoder tensors consumed by `tattn`
  are cached per (family, frame) inside the live-cache budget (generalised from "two maps per entry"); an evicted
  frame is recomputed on demand, so **correctness never depends on the cache** (gate G4c).
- **Display.** A label whose `division` probability reaches 0.5 anywhere inside it is flagged `dividing`: the live and
  committed overlays outline such cells in a distinct colour, the log line counts them, `result.segmentation` carries
  the flag. No new sidebar controls.
- Headless: `analyze({segmentationModel, segmentationSource, segmentationPast})`; CLI flag mirrors it.

## 9. Acceptance gates

Every gate has an oracle outside the implementer's code. Numeric thresholds not derivable from a baseline are
written here before any run (the kit's own convention) and changed only by a ledger ruling.

| Gate | Check | Pass |
|---|---|---|
| G0 | **Regression oracle, recorded before any code change**: outputs of `rod-bf-unet16-2.0.0` on three fixed synthetic images (kit seeds) — maps and labels hashed into `tests/fixtures/segmodel/` | After every sub-project: identical hashes (maps, labels) on the CPU main thread and the CPU workers; the GPU is not hash-pinned: its maps within 1e-4 of the CPU maps, its labels within the parity gate 2c; v1.0.0 is not covered (no such file in the repository; Task 1 ruling) |
| G1a | Flow targets vs Cellpose 4.2.1.1's own `masks_to_flows_gpu` on 100 test masks, **at every pixel whose four gradient neighbours are all in the same instance or the background** (contact pixels differ by the §5.1 ruling and are pinned by Cellpose-free tests instead); optional test env, `skip` with the install command when `cellpose` is absent | max abs difference ≤ 1e-4 |
| G1b | **Oracle round trip, no network**: GT labels → targets → `segPostFlowTracking(GT fg, GT dist, GT flows)` → labels, on the dense stress test set | F1@IoU 0.9 ≥ 0.98, and ≥ the same round trip through `segPostDistanceWatershed` with GT maps |
| G1c | Determinism: worker = main thread = repeated runs, bit-identical labels; `iters`/params sweep leaves no NaN | exact |
| G1d | Ablation A1: v2 architecture + flows vs 2.0.0 on (a) the 15 held-out DeepBacs frames and (b) the stress set, paired block-bootstrap intervals (kit `gate4`) | reported; flows kept for P3 unless worse on (a) beyond the interval |
| G2a | Each new op: CPU oracle vs PyTorch, random weights, shapes incl. odd sizes and levels | §4.6 tolerances |
| G2b | GPU vs CPU for each op and a full random contract-2 graph, including weights above one binding | §4.6 tolerances; no CPU fall-back caused by weight size |
| G2c | Unknown op in halo / CPU forward / GPU encoder / loader | throws, never computes |
| G2d | Canonical tile: CPU, GPU and workers plan identical tiles; one-tile images equal the whole-image forward; `tile_seam` measured | exact tile plan; seam reported |
| G2e | Caps: a >33.5 M-parameter synthetic file and one with > 256 ops load, self-test and run; an oversized-activation file is refused with the memory message, not a cap message | as stated |
| G3a | Full stack vs 2.0.0 on the held-out real frames | not worse beyond the paired interval |
| G3b | Full stack vs 2.0.0 on the dense/noisy stress set | better on mAP and F1@0.5, interval excludes 0 |
| G3c | **Sealed set.** The maintainer's own failing (dense, noisy) images are never given to the implementer or the training, never inspected during development and never used to tune, so no bias toward them can enter. At the end the kit ships one command that runs 2.0.0 and v3 on a folder of images and writes counts and overlays; **the maintainer runs it** | the maintainer's reading; no threshold |
| G3d | Parity browser vs kit (gate 2 of the contract-1 design: maps ≤ §4.6, labels end to end) | as §4.6, `m = max(1, ⌊1 %·n⌋)` |
| G3e | Film datasets (§7.3): generator is deterministic from its seeds (two runs, identical hashes); film split is by film; every division event in a film has two instances from the `d_split` frame on | exact |
| G4a | **Causality**: perturb every frame after t (noise, shuffle, zeros) in the training-mode and the runtime forward | output at t bit-identical; runtime = training-mode forward |
| G4b | **Single-frame equivalence**: all past frames unavailable | maps equal the model's own `T=1` path |
| G4c | Cache independence: evict all cached features mid-scrub | identical labels |
| G4d | **Division timing** on held-out simulated films (lineage truth): for each division, frame of the first two-instance output minus the truth frame; false splits per 100 cell-frames | median at least one frame earlier than the static v3 model at a false-split rate not above it; sweep over `d_split` reported |
| G4e | **Real-data check** on the 15 held-out DeepBacs frames (`pos2`, `pos5`, `pos7`) with their real preceding frames from the same series, against the same model with all past frames masked, paired block-bootstrap | not worse beyond the interval on mAP and F1@0.5; merges and splits per 100 cells reported |

## 10. Code map (from the pre-spec survey)

### 10.1 App (`webSMLM.html`)

Contract and caps `22491-22501`, `segRefusal` `22696`, `parseSegModel` `22918`, `segCompileGraph` `22980-23090`, post-processing
check `22843`, `segTileHalo` `23098`, `segForwardTile` `23315`, `segmentWithModelCore` `23506`, post worker `12542-12692`,
map cache `24547`, live cache `23567-23608`, frame source `25140`, GPU kernels `15370-15583`, GPU eligibility `15637`.

### 10.2 Kit (`tools/segmodel/segmodel`)

Hard-coded `0 = foreground, 1 = distance` in `train/losses.py:11,14,16`, `train/model.py:20,30`, `eval/pipeline.py:21-23,72-78`,
`eval/tune.py:34`, `export/cases.py:33-34,49,100,111,147,173,435`, `loop.py:511,535`, `report/html.py:218`; contract `"1"` in
`export/writer.py:53`, `export/reader.py:27`; four-op executors in `export/graph.py:10-35`, `export/proxy32.py:45-66`,
`export/fold.py:8-35`; one-channel self-test input `export/selftest.py:34`; MAC cap `export/cases.py:308-321`; new train
modules must be added to `SOURCE_FILES` (`train/inputs.py:15`). Tests to extend: `test_model`, `test_tune`,
`test_targets`, `test_train`, `test_real_training`, `test_export`, `test_eval`, `test_config`, `test_synth`
(hash re-pin), `test_timelapse` (layout pins). Training budget reference: v1, 30 000 steps ≈ 83 min on the RTX 4500 Ada;
v3 will be slower and P3's plan measures it first.

## 11. Risks

- Instance-norm extent mismatch between training crops and the 512 tile (mitigation §7.2, measured by `tile_seam`).
- Attention memory: `attn` with `window = 0` costs tokens² per tile; the recipe keeps it at the bottleneck (≈ 1024
  tokens at the 512 tile) and windows elsewhere; R3 lets the arena grow rather than refuse.
- GPU self-test time with a large model (R14 no longer bounded): measured on the first real file.
- Sim-to-real gap for division: no real labelled division time-lapse in the registry (open question 1).
- Cellpose constants recalled from memory (§5.1): task 1 of P1 verifies them against pinned source and licence.
- A larger model needs more training steps than v2's best checkpoint (step 8 000 of 30 000): P3 re-plans the schedule.
- Training runs take hours; a session may end before a model is trained. Every code deliverable has its own tests and
  gates, and a trained model is claimed only with its measured gate results.

## 12. Out of scope

Cellpose's style vector (global average pooling, not tile-exact), its flow-error QC filter, GELU, recurrent state,
phase contrast, 3D, multi-class labels, future-frame (non-causal) models, and any change to contract-1 behaviour.

## 13. Documentation, local-only work and process

- **Where the work lives (U8, superseded 2026-12-18).** The maintainer first asked for no commits and no pushes. On
  2026-12-18 they asked for everything to be committed in organised steps and pushed to the branch `Aun_local` (cut from
  `webSMLM_local`), and there only: never `main` or `webSMLM_local`, no merge, no release, no force-push. Implementers
  still never commit: the controller commits after a task's review, one commit per logical unit. A task's baseline is
  recorded before dispatch as the output of `git diff HEAD` plus the list of untracked files (and their hashes); the
  review package is the working-tree diff against that baseline, written to a file under `.superpowers/sdd/<plan>/`
  (git-ignored scratch). The ledger records tasks as complete with the file list.
- Per sub-project docs: `CLAUDE.md` (segmodel module paragraph), `docs/SEGMENTATION_DEV.md`, `docs/DOCUMENTATION.md`
  ("Segmentation model file (contract 2)"), `docs/design/live-segmentation.md` §3.10 versioning table,
  `models/segmentation/README.md` (model card), `CHANGELOG.md`; build-letter bump and module-index refresh per the repo
  rule (the bump is committed with the app change); segmentation tests listed in `docs/SEGMENTATION_DEV.md` §Tests extended.

## 14. Open questions

1. Real labelled time-lapse: the DeepBacs series give real consecutive frames with sparse labels (§8.1); the
   maintainer suggested also checking SyMBac's data for real labelled lineages. P4's plan looks this up; simulated
   films are sufficient if nothing usable exists. Division timing is validated on simulation either way.
2. Resolved: the maintainer's failing images stay sealed (G3c) so that no bias toward them enters.
3. The real frame interval of the DeepBacs time series (for `interval_s`): read it from the dataset's Zenodo record.
4. **Resolved (2026-12-18, approved).** The own-heat flow target (§5.1 step 3) departs from U1's "as Cellpose implements
   the flow targets". The measured reason is gate G1b (0.8476 with Cellpose 4.2.1.1's whole-image gradient, 0.9946 with
   the own-heat gradient, 0.9749 for the distance-watershed on the same maps). The maintainer approved it on condition
   that it stays exactly documented: what differs, why and how (`docs/superpowers/notes/cellpose-flows-verification.md`
   "Deliberate difference", the `flows.py` header, `CLAUDE.md` Flow targets, `docs/DOCUMENTATION.md` "How the training
   kit's flow targets differ from Cellpose"). Reverting touches `flows.py` (the reference and the batched path) and the
   tests that pin it.

## 15. Carried from the P1 final review into P2–P3

Before a flow model ships (P3):
- **Post worker.** The merge loop is O(contact pairs × merges) (about 4 s for 10,000 merging sinks) and there is one
  post worker running one job at a time with no cancel, so a slow flow job delays every later post-processing job,
  Watershed and distance-watershed included. Use a priority queue keyed by dynamics, or terminate and respawn the post
  worker when a job is superseded.
- **Memory.** About 0.6 GB of transient arrays at 4096², and a Stop hook for a long post-processing job.
- **Model card.** `config_sha256` (`export/cases.py`) ignores `[synth.stress]`: fix it before training on non-default
  stress keys (use `config_text()`).
- **Dense stress set.** P1's set forces 65 nm and 512 px and is one confluent scene type; §7.2 asks for a drawn pixel
  size and a chosen fill.
- **Training cost.** Flow targets cost about 400 B/px against batch × crop; the faster path that iterates only the
  images still diffusing (and its frozen-image cliff) belongs here.

Before the A1 run (gate G1d):
- A scorer for the dense stress set in the kit; G1d(b) cannot be measured without it.
