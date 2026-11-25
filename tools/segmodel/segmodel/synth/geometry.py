"""Synthetic scene geometry (spec 13.9.3 steps 0-1): pixel size, capsule cells, packing, septa and debris.

Every length is in um, the field origin is the top-left corner, x runs right and y down. A cell is a capsule:
a segment a-b with radius r = W/2 (tip-to-tip length L = |ab| + W). Geometry follows SyMBac's idea of
capsule cells packed in a field; no SyMBac code is used. A scene's pixel size comes from the `scale` stream and
everything else from the `geometry` stream of `seeds.stage_seed`, so a scene depends on (D, i) and the config only.
"""
import numpy as np
from scipy.spatial import cKDTree

from segmodel import seeds

CAPSULE = np.dtype([("ax", "f8"), ("ay", "f8"), ("bx", "f8"), ("by", "f8"), ("r", "f8"), ("septum_d", "f8")])

P_SCATTERED = 0.6        # share of scenes with scattered packing (the rest are colonies)
P_SEPTUM = 0.2           # share of cells that are dividing and carry a septum
SEPTUM_D = (0.2, 0.8)    # septum depth d
P_DEBRIS = 0.5           # share of scenes with debris
DEBRIS_MEAN = 8          # Poisson mean of the number of debris discs
DEBRIS_R = (0.1, 0.4)    # um
W_CLIP, L_CLIP = (0.5, 1.4), (1.0, 8.0)
AREA_FRACTION = (0.02, 0.35)
GAP_MAX = 0.1            # um, scattered packing: gap ~ U(0, GAP_MAX)
COLONY_N = (20, 200)     # cells per colony, inclusive
COLONY_FOUNDERS = (1, 4)
DIVISION_CV = 0.1        # division length 2 * L_median * N(1, 0.1)
DAUGHTER_JITTER_DEG = 5.0
RELAX_ITERS = 50         # push-apart iterations per generation
SETTLED_OVERLAP_UM = 0.02   # a colony counts as settled when no pair overlaps more than this; else meta settled = False
SETTLE_ITERS = 5000      # extra push-apart rounds after the last generation (stops as soon as nothing overlaps)
GROW_STEPS = 5           # a generation's growth is split in this many steps, each followed by RELAX_ITERS/GROW_STEPS rounds


def capsules(rows):
    """A CAPSULE array from rows (ax, ay, bx, by, r[, septum_d])."""
    rows = [tuple(r) + (0.0,) * (6 - len(r)) for r in rows]
    return np.array(rows, dtype=CAPSULE) if rows else np.zeros(0, CAPSULE)


def z_top_um(caps):
    """zTop = the largest cell diameter in the scene (um); 0 for no cells."""
    return float(2 * caps["r"].max()) if len(caps) else 0.0


def _pt_seg(px, py, ax, ay, bx, by):
    """Distance from points (px, py) to segments a-b (all broadcast)."""
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    t = np.clip(((px - ax) * dx + (py - ay) * dy) / np.where(l2 > 0, l2, 1), 0, 1)
    return np.hypot(px - ax - t * dx, py - ay - t * dy)


def seg_dist(a, b, A, B):
    """Shortest distance between segment a-b (2,) and segments A-B (n, 2); 0 where they cross."""
    d = np.minimum.reduce([_pt_seg(a[0], a[1], A[:, 0], A[:, 1], B[:, 0], B[:, 1]),
                           _pt_seg(b[0], b[1], A[:, 0], A[:, 1], B[:, 0], B[:, 1]),
                           _pt_seg(A[:, 0], A[:, 1], a[0], a[1], b[0], b[1]),
                           _pt_seg(B[:, 0], B[:, 1], a[0], a[1], b[0], b[1])])
    cr = lambda o, p, q: (p[..., 0] - o[..., 0]) * (q[..., 1] - o[..., 1]) - (p[..., 1] - o[..., 1]) * (q[..., 0] - o[..., 0])
    hit = (cr(A, B, a) * cr(A, B, b) < 0) & (cr(a, b, A) * cr(a, b, B) < 0)
    return np.where(hit, 0.0, d)


def seg_closest(P0, P1, Q0, Q1):
    """Closest points of segment pairs P0-P1 / Q0-Q1 (rows of (n, 2)); Ericson, Real-Time Collision Detection 5.1.9."""
    d1, d2, r = P1 - P0, Q1 - Q0, P0 - Q0
    a, e = np.maximum((d1 * d1).sum(1), 1e-12), np.maximum((d2 * d2).sum(1), 1e-12)
    b, c, f = (d1 * d2).sum(1), (d1 * r).sum(1), (d2 * r).sum(1)
    den = a * e - b * b
    s = np.clip(np.where(den > 1e-9 * a * e, (b * f - c * e) / np.maximum(den, 1e-30), 0.0), 0, 1)
    t = (b * s + f) / e
    tc = np.clip(t, 0, 1)
    s = np.where(t != tc, np.clip((b * tc - c) / a, 0, 1), s)
    return P0 + s[:, None] * d1, Q0 + tc[:, None] * d2


def _draw_wl(rng, cfg, n=None):
    """Width and tip-to-tip length priors (W ~ N, L ~ LogNormal, clipped; L >= W)."""
    wm, ws = cfg["synth"]["width_um"]
    lm, ls = cfg["synth"]["length_um"]
    W = np.clip(rng.normal(wm, ws, n), *W_CLIP)
    L = np.maximum(np.clip(lm * np.exp(ls * rng.normal(size=n)), *L_CLIP), W)
    return W, L


def _rows(cx, cy, th, W, L):
    """Capsule rows (n, 5) from centres, axis angles, widths and tip-to-tip lengths."""
    h = (L - W) / 2
    c, s = np.cos(th), np.sin(th)
    return np.c_[cx - h * c, cy - h * s, cx + h * c, cy + h * s, W / 2]


def place_scattered(rng, ex, ey, cfg, frac=None, gap=None):
    """Sequential random insertion up to a drawn area fraction, at most 20 n attempts (n = the target cell count).

    A capsule is rejected when its segment distance to a placed one is below r1 + r2 + gap. `frac` and `gap`
    replace the drawn values after the draw (tests), so the stream is the same either way.
    """
    f, g = rng.uniform(*AREA_FRACTION), rng.uniform(0.0, GAP_MAX)
    f, g = (f if frac is None else frac), (g if gap is None else gap)
    lm = cfg["synth"]["length_um"][0]
    (wm, ws), ls = cfg["synth"]["width_um"], cfg["synth"]["length_um"][1]
    mean_area = wm * lm * np.exp(ls ** 2 / 2) - (wm ** 2 + ws ** 2) * (1 - np.pi / 4)    # E[pi r^2 + W (L - W)], unclipped
    n = max(1, round(f * ex * ey / mean_area))
    rows, area, attempts = np.zeros((n * 2, 5)), 0.0, 0
    k = 0
    while attempts < 20 * n and area < f * ex * ey and k < len(rows):
        attempts += 1
        W, L = (float(v) for v in _draw_wl(rng, cfg))
        cx, cy, th = rng.uniform(0, ex), rng.uniform(0, ey), rng.uniform(0, np.pi)
        row = _rows(cx, cy, th, W, L)[0]
        if k and (seg_dist(row[0:2], row[2:4], rows[:k, 0:2], rows[:k, 2:4]) < row[4] + rows[:k, 4] + g).any():
            continue
        rows[k] = row
        area += np.pi * (W / 2) ** 2 + W * (L - W)
        k += 1
    return capsules(rows[:k]), {"packing": "scattered", "area_fraction_target": f, "area_fraction": area / (ex * ey),
                                "gap_um": g, "n_target": n, "attempts": attempts, "attempt_limit": 20 * n,
                                "settled": True}


def divide(rng, ctr, th, Ld):
    """A cell of division length Ld splits into two daughters placed end to end along its axis (centres at
    +-Ld/4), each axis jittered by U(-5, 5) degrees. Returns ((centre, angle), (centre, angle))."""
    axis = np.array([np.cos(th), np.sin(th)])
    jit = np.deg2rad(rng.uniform(-DAUGHTER_JITTER_DEG, DAUGHTER_JITTER_DEG, 2))
    return (ctr - Ld / 4 * axis, th + jit[0]), (ctr + Ld / 4 * axis, th + jit[1])


def relax(ctr, th, W, L, iters=RELAX_ITERS, tol=1e-3, omega=0.5):
    """Push-apart relaxation: centres move along the closest-point normal until no pair overlaps by more than
    `tol` um or `iters` rounds passed (cells stay rigid capsules, no rotation). Each cell of an overlapping pair moves
    by omega * the penetration (0.5: together they separate by exactly it, so cells end up touching, not apart).
    Returns the largest overlap left."""
    n = len(ctr)
    d = np.c_[np.cos(th), np.sin(th)]
    R, hl = W / 2, (L - W) / 2
    pen_max = 0.0
    for it in range(iters + 1):
        pr = cKDTree(ctr).query_pairs(float(L.max()) + 1e-6, output_type="ndarray")
        if not len(pr):
            return 0.0
        I, J = pr[:, 0], pr[:, 1]
        near = np.hypot(*(ctr[I] - ctr[J]).T) < (L[I] + L[J]) / 2
        I, J = I[near], J[near]
        p, q = seg_closest(ctr[I] - hl[I, None] * d[I], ctr[I] + hl[I, None] * d[I],
                           ctr[J] - hl[J, None] * d[J], ctr[J] + hl[J, None] * d[J])
        v = p - q
        dist = np.hypot(v[:, 0], v[:, 1])
        pen = R[I] + R[J] - dist
        pen_max = max(float(pen.max(initial=0.0)), 0.0)
        if pen_max <= tol or it == iters:
            break
        hit = pen > 0
        cd = ctr[I[hit]] - ctr[J[hit]]                          # crossed or nearly crossed: the closest-point normal is noise
        cd = cd / np.maximum(np.hypot(cd[:, 0], cd[:, 1]), 1e-9)[:, None]
        deep = (dist[hit] < 0.1 * R[I[hit]])[:, None]
        nrm = np.where(deep, cd, v[hit] / np.maximum(dist[hit, None], 1e-9))
        push = omega * pen[hit, None] * nrm
        for ax in (0, 1):
            ctr[:, ax] += np.bincount(I[hit], push[:, ax], n) - np.bincount(J[hit], push[:, ax], n)
    return pen_max


def place_colony(rng, ex, ey, cfg):
    """1-4 founders grow and divide until U(20, 200) cells.

    Each generation every cell first grows to its division length 2 * L_median * N(1, 0.1) (a new draw per cell),
    the colony relaxes (50 push-apart rounds), then cells divide into daughters placed end to end with +-5 degrees
    of jitter. In the last generation only as many cells divide as are missing, so the count is the target exactly.
    """
    lm = cfg["synth"]["length_um"][0]
    n_t = int(rng.integers(COLONY_N[0], COLONY_N[1] + 1))
    nf = min(int(rng.integers(COLONY_FOUNDERS[0], COLONY_FOUNDERS[1] + 1)), n_t)
    ctr = rng.uniform(0.25, 0.75, (nf, 2)) * (ex, ey)
    th = rng.uniform(0, np.pi, nf)
    W, _ = _draw_wl(rng, cfg, nf)
    draw_ld = lambda m: np.clip(2 * lm * (1 + DIVISION_CV * rng.normal(size=m)), 2 * L_CLIP[0], L_CLIP[1])
    Ld = draw_ld(nf)
    L = np.maximum(Ld / 2, W)
    gens, over = 0, 0.0
    while len(ctr) < n_t:
        L0 = L
        for u in np.arange(1, GROW_STEPS + 1) / GROW_STEPS:    # growth to the division length, relaxing after each step
            L = np.maximum(L0 + u * (Ld - L0), W)
            over = relax(ctr, th, W, L, RELAX_ITERS // GROW_STEPS)
        k = min(len(ctr), n_t - len(ctr))
        div = np.zeros(len(ctr), bool)
        div[rng.permutation(len(ctr))[:k]] = True
        keep = np.flatnonzero(~div)
        nc, nt, nw, nl = [ctr[keep]], [th[keep]], [W[keep]], [L[keep]]
        nld = [Ld[keep]]
        for j in np.flatnonzero(div):
            for c, t in divide(rng, ctr[j], th[j], Ld[j]):
                nc.append(c[None]), nt.append(np.array([t])), nw.append(W[j:j + 1])
                nl.append(np.maximum(Ld[j:j + 1] / 2, W[j:j + 1]))
                nld.append(draw_ld(1))
        ctr, th, W, L, Ld = np.concatenate(nc), np.concatenate(nt), np.concatenate(nw), np.concatenate(nl), np.concatenate(nld)
        gens += 1
    over = relax(ctr, th, W, L, SETTLE_ITERS)                    # the colony settles: no overlap beyond tolerance
    return capsules(_rows(ctr[:, 0], ctr[:, 1], th, W, L)), {
        "packing": "colony", "n_target": n_t, "founders": nf, "generations": gens, "max_overlap_um": over,
        "settled": bool(over <= SETTLED_OVERLAP_UM)}


def draw_pixel_size(D, i, cfg):
    """Step 0: p (nm) ~ LogUniform(pixel_size_min_nm, pixel_size_max_nm), the first draw of the `scale` stream."""
    lo, hi = cfg["model"]["pixel_size_min_nm"], cfg["model"]["pixel_size_max_nm"]
    return float(np.exp(seeds.rng(seeds.stage_seed(D, i, "scale")).uniform(np.log(lo), np.log(hi))))


def draw_geometry(D, i, cfg, p_nm=None, a=0):
    """Scene i of dataset D: (p_nm, caps, debris, meta).

    p_nm ~ LogUniform(pixel_size_min_nm, pixel_size_max_nm) from the scale stream. caps is a CAPSULE array
    (septum_d = 0 for an undivided cell); debris is [n, 3] rows (x, y, radius) in um. The canvas is
    (size_py or size_px) x size_px camera pixels plus margin_px on every side; meta is JSON-ready and holds
    `settled` (False: a colony kept an overlap above SETTLED_OVERLAP_UM; the caller redraws or rejects the scene).
    `p_nm` forces the pixel size (a test or override); every other draw is the same as without it. `a` is the
    geometry stream's attempt index (stage_seed's a): a redraw of an unsettled scene keeps its pixel size.
    """
    sy, sx, mg = cfg["synth"].get("size_py", cfg["synth"]["size_px"]), cfg["synth"]["size_px"], cfg["synth"]["margin_px"]
    p_nm = draw_pixel_size(D, i, cfg) if p_nm is None else float(p_nm)
    ny, nx = sy + 2 * mg, sx + 2 * mg
    ex, ey = nx * p_nm / 1000, ny * p_nm / 1000
    rg = seeds.rng(seeds.stage_seed(D, i, "geometry", a))
    if rg.random() < P_SCATTERED:
        caps, meta = place_scattered(rg, ex, ey, cfg)
    else:
        caps, meta = place_colony(rg, ex, ey, cfg)
    sep = rg.random(len(caps)) < P_SEPTUM
    caps["septum_d"] = np.where(sep, rg.uniform(*SEPTUM_D, len(caps)), 0.0)
    debris = np.zeros((0, 3))
    if rg.random() < P_DEBRIS:
        m = int(rg.poisson(DEBRIS_MEAN))
        debris = np.c_[rg.uniform(0, ex, m), rg.uniform(0, ey, m), rg.uniform(*DEBRIS_R, m)]
    meta.update(pixel_nm=p_nm, canvas_px=[ny, nx], extent_um=[ey, ex], n_cells=len(caps), n_septa=int(sep.sum()),
                n_debris=len(debris), z_top_um=z_top_um(caps))
    return p_nm, caps, debris, meta
