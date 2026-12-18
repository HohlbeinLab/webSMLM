# Cellpose flow targets: what was read, the pinned release, differences found

Verification notes for P1 task 2 (spec `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §5.1, gate G1a in
§9). Implementation: `tools/segmodel/segmodel/train/flows.py`; tests: `tools/segmodel/tests/test_flows.py`.

## Sources

- Stringer, Wang, Michaelos, Pachitariu, *Cellpose: a generalist algorithm for cellular segmentation*, Nature Methods
  18:100 (2021), Methods: "Auxiliary vector flow representation", "Deep neural network" (output and cost), "Mask
  recovery via gradient flow tracking", "Mask quality threshold"
  (`docs/design/live-segmentation/research/v3_papers/s41592-020-01018-x.pdf`).
- Li et al., *Segmentation of touching cell nuclei using gradient flow tracking*, J. Microsc. 231:47 (2008): tracking
  rule `x' = x + round(v(x)/|v(x)|)`, stop when consecutive vectors turn by more than 90°; sinks closer than 2 px merged.
- **Pinned release: `cellpose==4.2.1.1`** (PyPI, the newest release on 2026-12-11), **BSD-3-Clause**, "Copyright ©
  2020 Howard Hughes Medical Institute" (`dynamics.py` header: © 2025 HHMI, Carsen Stringer, Michael Rariden, Marius
  Pachitariu). sha256 of the files read: `cellpose/dynamics.py` `6d68cfa5db9bbe788963456bf979e0d178aa6269543a2387374de25cf4838989`,
  `cellpose/train.py` `d3abca25c9e47982dc7c5b2f87a316041f9c894ea9062ffaa81afe6c8a0c9c2c`. The notice is reproduced in
  `flows.py`, which is a port of `masks_to_flows_gpu`.
- For history only, `dynamics.py` of 1.0.2 and 3.1.1.3 (wheels downloaded with `pip download --no-deps`). The plan's
  rules (median centre, `2·(ptp_y + ptp_x)` iterations per instance, `log(1+T)`) are 1.0.2's CPU path
  `masks_to_flows_cpu`; 1.0.2's GPU path already used the image maximum `2·max(h + w + 2)`.

## What 4.2.1.1 does (`dynamics.masks_to_flows_gpu`, `train._loss_fn_seg`, `dynamics.compute_masks`)

4.2.1.1 has **no `masks_to_flows` and no CPU/numba path**: `masks_to_flows_gpu(masks, device)` is the one
implementation (any torch device), called by `labels_to_flows` for training and by `flow_error` for the quality check.
It needs consecutive ids (`find_objects` + `masks[slice] == i+1`); `labels_to_flows` renumbers with `fastremap` first.

| Item | 4.2.1.1 |
|---|---|
| Centre | `center_of_mass`: the mean of the instance's coordinates in **bounding-box coordinates**, rounded half-to-even (`int(np.round(yi.sum()/len(yi)))`); if that pixel is in the instance it is the centre, else the instance pixel nearest it (squared distance, first in raster order). The paper says "closest to the median"; the code has used the mean since 3.x and the rounded mean since 4.x. |
| Diffusion | One array for the whole (1-px padded) image. Per iteration: `T[centres] += 1`, then every instance pixel ← (sum of its 3×3 neighbours that belong to the **same** instance) / 9; background and other instances count 0. **Jacobi** (the 9 values are gathered before the assignment). float64 (float32 when the padded image has > 4·10⁷ px, or on MPS). |
| Iteration count | `n_iter = 2 · max over the image's instances of (h + w + 2)`, h, w = bounding-box height and width (`get_centers` `ext`). **One count for every instance of the image**, set by its largest instance. Overridable with `niter`. |
| `log(1 + T)` | **Not applied** (it was in 1.0.2, both paths; gone by 3.x). |
| Gradient | `dy = T[y+1,x] − T[y−1,x]`, `dx = T[y,x+1] − T[y,x−1]` read from the whole-image array, so at a contact the **touching instance's heat** is read (background reads 0); `flows.py` differs here on purpose (below, "Deliberate difference: own-heat gradient"). `mu /= 1e-60 + |mu|`. Output float64 `[2, H, W]`, channel 0 = dy, 1 = dx, pointing at the centre: the same convention as `flows.py`, no conversion. `labels_to_flows` casts to float32. |
| Training target | Flows computed on the full training image **before** augmentation; `random_rotate_and_resize` then rotates the vectors, negates x on a flip and resamples bilinearly (so the trained flows are not exactly unit length). |
| Loss | `MSELoss(mean)(y[:, -3:-1], 5 · flows) / 2 + BCEWithLogitsLoss(mean)(y[:, -1], labels > 0.5)`. The ×5 matches the flow and cell-probability terms (paper); the `/2` is in the code only (paper: `‖y0−5H‖² + ‖y1−5V‖² + BCE`). |
| Dynamics | `compute_masks`: pixels with cell-probability logit > `cellprob_threshold` (0.0); `follow_flows(dP · mask / 5, niter=200)` → `steps_interp`: 200 Euler steps `p ← p + f(p)`, `f` from `torch.grid_sample` (bilinear, `align_corners=False`, zero padding, float32) on coordinates normalised by `L−1`, clamped to the image every step; no convergence test, no freezing. (`align_corners=False` with a `L−1` normalisation samples `p·L/(L−1) − 0.5`, up to half a pixel off near the edges: a quirk, not a rule to copy.) |
| Sinks | `get_masks_torch`: end points **truncated** (`.int()`), shifted by `rpad = 20` and clamped; dense histogram `h`; seeds where `h ≥ maxpool5×5(h) − 1e-6` **and `h > 10`**; each seed grows in its 11×11 window by 5 rounds of 3×3 max-pool restricted to **`h > 2`**; overlaps go to the seed with more end points (seeds sorted by count, `scatter_reduce amax` of the index); a pixel takes the label at its end point; masks above 40 % of the image removed; renumbered. Then the flow-error check (mean squared difference between the mask's recomputed flows and `dP/5`, > 0.4 removed) and `fill_holes_and_remove_small_masks(min_size=15)`. Paper (1.x): 200 iterations, "nearest grid location", agglomerate neighbours with ≥ 3 end points. |

## Differences from the plan's code and from spec §5.1

Measured on the G1a set (100 label images, `tests/test_flows.py`), max |difference| from Cellpose 4.2.1.1 with each
plan rule put back into `flows.py` alone (script kept out of the repo):

| Plan / spec §5.1 | Cellpose 4.2.1.1 (now in `flows.py`) | Effect of the plan's rule alone |
|---|---|---|
| Centre nearest the **median** | nearest the **mean, rounded half-to-even in bounding-box coordinates** | 1.88, 2 328 px |
| Iterations `2·(ptp_y + ptp_x)` per instance | `2·(h + w + 2)` = `2·(ptp_y + ptp_x + 4)`, **image maximum** shared by all instances | formula: 2.0, 26 942 px; per-instance count (frozen): 0.38, 15 215 px |
| Heat per instance (other instances 0 in the gradient) | one image array: the gradient at a contact reads the touching instance's heat. **`flows.py` keeps the plan's rule for the gradient** (the diffusion is 4.2.1.1's): "Deliberate difference" below | 2.0, 2 069 px (the contact pixels G1a now leaves out) |
| Jacobi update | Jacobi (confirmed) | none |
| `log(1+T)` if Cellpose has it | not in 4.2.1.1 (1.0.2 had it) | 0.059, 32 725 px |
| Normalise with `+1e-20` | `+1e-60` | not measured; only a gradient below ~1e-20 would differ |
| Plan code verbatim | | 2.0, 30 749 px |

`diffusion_iterations(ys, xs)` keeps its signature and returns the instance's own Cellpose count `2·(h + w + 2)`;
`masks_to_flows_ref` uses the maximum over the image's instances. Spec §5.1 item 2 ("the instance's own, frozen per
instance") and the plan's "batched = per-mask loop" therefore change: a batched implementation equals the reference
when it runs one count per image (the image's maximum) and reads the gradient from each instance's own heat. Because the
kit computes targets after augmentation on the crop, the count and a cut instance's centre come from the crop, not
from the full image as in Cellpose; that is the spec's choice, not a parity issue.

Loss (§5.1 "½·MSE over all pixels … + the existing terms"): matches Cellpose's `MSE(mean)/2` over both flow channels
and all pixels with the target 5 × the unit flow, zero in the background.

Points for §5.3 (not implemented in this task): Cellpose's seeds need `h > 10` (spec: `≥ min_sink_count`), its
regions grow over `h > 2`, i.e. ≥ 3 (spec: `H ≥ 2`), end points are truncated, not rounded, there is no `|f| < 1e-3`
freeze, and overlaps go to the larger seed, not the first in raster order. The spec's own rules are deterministic and
may stay; these are the places where they are not Cellpose.

## One deliberate numerical choice

At a pixel where the gradient vanishes in exact arithmetic (the centre of an instance symmetric about it, e.g. a
disc), Cellpose normalises the float-rounding residue (~1e-16) to a unit vector in an arbitrary direction: on the G1a
set this happens at 234 instance centres, and only 77 of those keep their direction when the image is mirrored.
`flows.py` sums opposite neighbours in pairs, which keeps the heat exactly symmetric, so such a pixel is exactly 0
(the interface's "0 at a cell's exact centre"). G1a therefore excuses an instance centre where `flows.py` is 0; every
other pixel away from a contact is compared (G1a below). `test_symmetric_instance_centre_is_exactly_zero` pins the 0 (a plain `sum` leaves a 1.1e-16
residue at r = 3).

## Deliberate difference: own-heat gradient

**Approved by the maintainer on 2026-12-18** (spec decision U1, §14 item 4), on condition that it stays exactly documented.
In one table, Cellpose 4.2.1.1 against `flows.py`; only the gradient row is a difference of rule (the last row is a choice of where
the targets are computed, spec §5.1):

| | Cellpose 4.2.1.1 | `flows.py` (webSMLM) |
|---|---|---|
| Heat diffusion (centre, 3×3 same-instance Jacobi average, iteration count, no `log(1+T)`) | as listed above | the same |
| Gradient at pixel p | `T[p+e] − T[p−e]` read from the **whole-image** heat: a neighbour in a touching instance contributes **its** heat | the same difference, but a neighbour in another instance or in the background contributes **0** (`T[nb] · same`) |
| Effect at a contact | 36–37 % of contact pixels of a dense colony flow into the neighbour; G1b F1@0.9 0.8476 | contact pixels flow to their own centre; G1b F1@0.9 0.9946 |
| Away from contacts | equal | equal: max abs difference 2.98e-8 (G1a) |
| Targets computed on | the full image before augmentation | the augmented crop |

To revert: drop the `· same` / `nb_same` masks in `masks_to_flows_ref` and `flows_batch`, and the two tests named below.

Spec §5.1 step 3: the gradient reads only the instance's own heat. A 4-neighbour in another instance or in the
background counts 0 (`T[nb] · same` in `masks_to_flows_ref`, `T[nb_same]` in `flows_batch`). That is the per-mask
definition of the Cellpose paper and of 1.x. 4.2.1.1 reads the whole-image array, so at a contact it reads the touching
instance's heat. Everything else is 4.2.1.1's: the centre, one count per image, the same-instance Jacobi diffusion, no
`log(1+T)` and `1e-60`.

Evidence, gate G1b. The oracle round trip without a network: GT labels → targets → `segPostFlowTracking` → labels, on
12 confluent stress scenes (512 px at 65 nm, 3,902 cells; `tools/segmodel/tests/test_flow_roundtrip.py`).

- **The mechanism.** With 4.2.1.1's gradient, 36–37 % of contact pixels have a unit flow step that lands inside the
  neighbouring cell. In scenes 1, 3 and 7 that is 6,366 of 17,438, 9,459 of 25,531 and 7,237 of 19,905 contact pixels.
  99.9 % of all mislabelled pixels are contact pixels. Heat decays along a narrow rod, so near a pole the neighbour's
  boundary heat is larger than the rod's own interior heat, and the pole's contact pixels flow into the neighbour.
- **The score.** F1@IoU 0.9 is 0.8476 with 4.2.1.1's gradient, and no post-processing parameter repairs it. A sweep of
  iters, min_sink_count, sink_dist_min, h_min and fg_threshold reaches at best 0.8515.
- **With the own-heat gradient** F1@IoU 0.9 is **0.9946**. That is the ceiling (0.9947) set by the 41 GT cells below
  the 0.1 µm² area filter. Every remaining miss is a border sliver. Distance-watershed on the same GT maps scores
  0.9749.
- **At the drawn pixel sizes** (65–160 nm, 319–1,092 cells per scene, cells 5–13 px wide), the 4.2.1.1 gradient scores
  0.3045, the own-heat gradient 0.9929 and distance-watershed 0.9726.

Pinned without Cellpose:
- `test_contact_pixel_reads_only_its_own_heat`: an instance's flows are identical, bit for bit, with and without its
  touching neighbour when the image's count is held fixed, and they match the plain oracle.
- `test_batched_reads_only_own_heat_on_a_dense_colony`: `flows_batch` equals the reference bit for bit, and equals the
  oracle, on rods touching on all sides.

In-memory mutants that revert the rule each fail at least two of those two tests plus `test_batched_equals_reference`:
- reverted in the reference: all 3 fail;
- reverted in `flows_batch`: 2 fail;
- reverted in both: 2 fail.

## G1a

Compared: every pixel whose four gradient neighbours are all in its own instance or in the background (spec §9).

Left out:
- the contact pixels, where the own-heat rule differs on purpose;
- the instance centres where `flows.py` is exactly 0. There are 380 such centres; two of them are also contact pixels,
  already left out above, so the test excludes 378 (the count it asserts). At 234 of those Cellpose turns a rounding residue into a unit
  vector, as above; at the other 144 both give 0.

Result on the 100 masks: **max |difference| = 2.98e-8 over 407,090 compared pixels** (44,669 of them instance pixels).
This is the float32 rounding of `flows.py` against Cellpose's float64. 2,132 contact pixels were not compared; their
difference reaches 2.00, which shows that the rule is the one excluded. Pass (≤ 1e-4).

To run it (a scratch venv, never the kit venv; `PYTHONPATH` makes the kit importable):

```
uv venv <scratch>\venv-cp --python 3.12
uv pip install --python <scratch>\venv-cp\Scripts\python.exe cellpose==4.2.1.1
cd tools\segmodel
set PYTHONPATH=%CD%
<scratch>\venv-cp\Scripts\python.exe -m unittest tests.test_flows -v
```

Without Cellpose the `AgainstCellpose` class skips with this install command; the test also refuses any other Cellpose
release (G1a is pinned to 4.2.1.1).
