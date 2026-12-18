"""Synthetic scene geometry (spec 13.9.3 steps 0-1): pixel size, capsule cells, packing, septa and debris.

Every length is in um, the field origin is the top-left corner, x runs right and y down. A cell is a capsule:
a segment a-b with radius r = W/2 (tip-to-tip length L = |ab| + W). Geometry follows SyMBac's idea of
capsule cells packed in a field; no SyMBac code is used. A scene's pixel size comes from the `scale` stream and
everything else from the `geometry` stream of `seeds.stage_seed`, so a scene depends on (D, i) and the config only.
"""
import numpy as np
from scipy import ndimage
from scipy.spatial import cKDTree

from segmodel import seeds

CAPSULE = np.dtype([("ax", "f8"), ("ay", "f8"), ("bx", "f8"), ("by", "f8"), ("r", "f8"), ("septum_d", "f8")])

P_SEPTUM = 0.2           # share of cells that are dividing and carry a septum
SEPTUM_D = (0.2, 0.8)    # septum depth d
P_DEBRIS = 0.5           # share of scenes with debris
DEBRIS_MEAN = 8          # Poisson mean of the number of debris discs
DEBRIS_R = (0.1, 0.4)    # um
W_CLIP, L_CLIP = (0.5, 1.4), (1.0, 8.0)
GAP_MAX = 0.1            # um, scattered packing: gap ~ U(0, GAP_MAX)
# The scattered share, its area fraction and a colony's cell count are [synth.stress] p_scattered, area_fraction and
# colony_n (default 0.6, U(0.02, 0.35), U{20..200}).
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


def z_top_um(caps, z_off=None):
    """zTop = the largest cell diameter in the scene (um), or with the axis-height offsets `z_off` (um, per cell)
    max(z + 2r); 0 for no cells."""
    if not len(caps):
        return 0.0
    return float(2 * caps["r"].max()) if z_off is None else float((2 * caps["r"] + np.asarray(z_off)).max())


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
    f, g = rng.uniform(*cfg["synth.stress"]["area_fraction"]), rng.uniform(0.0, GAP_MAX)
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


def relax(ctr, th, W, L, iters=RELAX_ITERS, tol=1e-3, omega=0.5, wall=None, stall=0, rotate=False):
    """Push-apart relaxation: centres move along the closest-point normal until no pair overlaps by more than
    `tol` um or `iters` rounds passed (cells stay rigid capsules; they only turn with `rotate`). Each cell of an
    overlapping pair moves by omega * the penetration (0.5: together they separate by exactly it, so cells end up
    touching, not apart).
    `wall` (confluent colonies) is called on the centres after every round and keeps them inside the colony's mask;
    `stall` > 0 also stops when the largest overlap has not fallen by 2 % in that many rounds (a jammed colony).
    `rotate` (confluent colonies) lets a push also turn the cell (th is edited in place): position-based dynamics of
    rigid rods of unit mass and moment L^2 / 12, so a pair separates by exactly its penetration as before, but a
    colony can slide and buckle instead of jamming.
    Returns the largest overlap left."""
    n = len(ctr)
    best, since = np.inf, 0
    d = np.c_[np.cos(th), np.sin(th)]
    R, hl = W / 2, (L - W) / 2
    pen_max = 0.0
    for it in range(iters + 1):
        if rotate:       # a pair list with slack, rebuilt when a centre has moved far enough to matter
            d = np.c_[np.cos(th), np.sin(th)]
            if it == 0 or 2 * float(np.hypot(*(ctr - ref).T).max()) > PAIR_SLACK_UM:
                pr = cKDTree(ctr).query_pairs(float(L.max()) + PAIR_SLACK_UM, output_type="ndarray")
                I, J = pr[:, 0], pr[:, 1]
                near = np.hypot(*(ctr[I] - ctr[J]).T) < (L[I] + L[J]) / 2 + PAIR_SLACK_UM
                I, J, ref = I[near], J[near], ctr.copy()
            if not len(I):
                return 0.0
        else:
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
        if stall:
            best, since = (pen_max, 0) if pen_max < 0.98 * best else (best, since + 1)
            if since >= stall:
                break
        hit = pen > 0
        cd = ctr[I[hit]] - ctr[J[hit]]                          # crossed or nearly crossed: the closest-point normal is noise
        cd = cd / np.maximum(np.hypot(cd[:, 0], cd[:, 1]), 1e-9)[:, None]
        deep = (dist[hit] < 0.1 * R[I[hit]])[:, None]
        nrm = np.where(deep, cd, v[hit] / np.maximum(dist[hit, None], 1e-9))
        if rotate:
            rI, rJ = p[hit] - ctr[I[hit]], q[hit] - ctr[J[hit]]
            cI, cJ = rI[:, 0] * nrm[:, 1] - rI[:, 1] * nrm[:, 0], rJ[:, 0] * nrm[:, 1] - rJ[:, 1] * nrm[:, 0]
            iI, iJ = L[I[hit]] ** 2 / 12, L[J[hit]] ** 2 / 12
            push = (2 * omega * pen[hit] / (2 + cI ** 2 / iI + cJ ** 2 / iJ))[:, None] * nrm
            th += (np.bincount(I[hit], np.hypot(*push.T) * cI / iI, n)
                   - np.bincount(J[hit], np.hypot(*push.T) * cJ / iJ, n))
        else:
            push = omega * pen[hit, None] * nrm
        for ax in (0, 1):
            ctr[:, ax] += np.bincount(I[hit], push[:, ax], n) - np.bincount(J[hit], push[:, ax], n)
        if wall is not None:
            wall(ctr)
    return pen_max


def place_colony(rng, ex, ey, cfg):
    """1-4 founders grow and divide until U(colony_n) cells (default 20-200).

    Each generation every cell first grows to its division length 2 * L_median * N(1, 0.1) (a new draw per cell),
    the colony relaxes (50 push-apart rounds), then cells divide into daughters placed end to end with +-5 degrees
    of jitter. In the last generation only as many cells divide as are missing, so the count is the target exactly.
    """
    lm = cfg["synth"]["length_um"][0]
    lo, hi = cfg["synth.stress"]["colony_n"]
    n_t = int(rng.integers(lo, hi + 1))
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


CONFLUENT_GRID = 192         # mask samples along the field's longer side
MASK_SIGMA = 0.15            # the mask's noise is Gaussian-filtered with sigma = this x the field per axis
CONFLUENT_DOMAIN_UM2 = 500.0  # orientation domains of about this area (um^2); smaller ones leave more walls to settle
CONFLUENT_DROP_SHARE = 0.05  # a colony that has to drop more than this share of its cells is not settled
CONFLUENT_ITERS, CONFLUENT_STALL, CONFLUENT_TOL = 5000, 800, 0.01   # settle rounds, stall rounds, stop overlap (um)
GROW_ROUNDS = 25            # push-apart rounds after each of the lattice's 9 growth steps
START_SHARE = 0.8            # the lattice's cells start at this share of their length and grow to it
EDGE_REACH_UM = 1.0          # centres may lie this far past the mask edge, so the edge strip fills
FOUNDER_INSET_UM = 4.0       # domain seeds keep this far inside the mask edge (um)
PAIR_SLACK_UM = 0.6          # relax(rotate=True) keeps a pair list good while centres move less than half of this (um)


def draw_mask(r, ex, ey, cover):
    """A smooth colony mask on an (ny, nx) grid over the ex x ey um field: (bool mask, cell size um).

    Gaussian-filtered noise (sigma MASK_SIGMA x the field) is thresholded at the lowest quantile whose largest connected
    blob covers at least `cover` of the field (a single blob, so cover = 1 is the whole field)."""
    cell = max(ex, ey) / CONFLUENT_GRID
    ny, nx = max(1, round(ey / cell)), max(1, round(ex / cell))
    f = ndimage.gaussian_filter(r.standard_normal((ny, nx)), (MASK_SIGMA * ny, MASK_SIGMA * nx), mode="reflect")
    order = np.sort(f.ravel())

    def blob(q):
        lab, k = ndimage.label(f <= order[max(int(np.ceil(q * f.size)) - 1, 0)])
        return lab == (1 + np.argmax(np.bincount(lab.ravel())[1:])) if k else np.zeros(f.shape, bool)

    lo, hi = cover, 1.0
    for _ in range(14):
        mid = (lo + hi) / 2
        lo, hi = (lo, mid) if blob(mid).mean() >= cover else (mid, hi)
    return blob(hi), cell


def _mask_wall(mask, cell):
    """A function that moves centres outside the mask to the nearest mask sample (centres in um, edited in place)."""
    idx = ndimage.distance_transform_edt(~mask, return_distances=False, return_indices=True)
    ny, nx = mask.shape

    def wall(ctr):
        fx, fy = np.floor(ctr[:, 0] / cell).astype(int), np.floor(ctr[:, 1] / cell).astype(int)
        ix, iy = np.clip(fx, 0, nx - 1), np.clip(fy, 0, ny - 1)
        out = ~mask[iy, ix] | (ix != fx) | (iy != fy)
        if out.any():
            ctr[out, 0] = (idx[1][iy[out], ix[out]] + 0.5) * cell
            ctr[out, 1] = (idx[0][iy[out], ix[out]] + 0.5) * cell
    return wall


def _spread_founders(rng, mask, cell, n):
    """n points inside the mask spread by farthest-point sampling from a random start (centres in um)."""
    inner = ndimage.binary_erosion(mask, iterations=max(1, round(FOUNDER_INSET_UM / cell)))
    iy, ix = np.nonzero(inner if inner.any() else mask)
    if len(iy) > 4000:
        k = rng.choice(len(iy), 4000, replace=False)
        iy, ix = iy[k], ix[k]
    pts = np.c_[ix + rng.random(len(ix)), iy + rng.random(len(iy))] * cell
    chosen = [int(rng.integers(len(pts)))]
    dmin = np.hypot(*(pts - pts[chosen[0]]).T)
    while len(chosen) < min(n, len(pts)):
        chosen.append(int(np.argmax(dmin)))
        dmin = np.minimum(dmin, np.hypot(*(pts - pts[chosen[-1]]).T))
    return pts[chosen].copy()


def _row_layout(rng, cfg, far):
    """The rows of one domain's lattice in the domain's own axes (u along the rows, v across them, origin at its seed):
    (xc, yc, Lc, w) = rod centres' u (nrow, ncol) and v (nrow,), rod lengths (nrow, ncol), row widths (nrow,). The rows
    (a row has its own width, rows touch) cover the square of half-side `far`; each starts a random 0-5 um before -far
    (rows are brick-offset and every row's first rod reaches past the far edge of the field), and a rod's length is
    U(0.5, 1) x its division length."""
    s = cfg["synth"]
    lm = s["length_um"][0]
    nrow = int(np.ceil(2 * far / W_CLIP[0])) + 1
    ncol = int(np.ceil(2 * far / L_CLIP[0])) + 1
    w = np.clip(rng.normal(*s["width_um"], nrow), *W_CLIP)
    yc = -far + np.cumsum(w) - w / 2
    Lc = np.maximum(np.clip(2 * lm * rng.uniform(0.5, 1.0, (nrow, ncol)) * (1 + DIVISION_CV * rng.normal(size=(nrow, ncol))),
                            L_CLIP[0], L_CLIP[1]), w[:, None])
    step = Lc + rng.uniform(0, 0.05, (nrow, ncol))
    xc = -far - rng.uniform(0, 5.0, (nrow, 1)) + np.cumsum(step, 1) - step + Lc / 2
    return xc, yc, Lc, w


def _domain_lattice(rng, cfg, seed_pt, theta, others_tree, k, ex, ey, inside):
    """Cells of one orientation domain: rows of end-to-end rods at angle `theta` through `seed_pt` (_row_layout, with
    +-5 degrees of jitter on each rod's axis). Only rods whose centre lies in the domain (nearest seed is k) and
    `inside(x, y)` are kept. Returns rows (cx, cy, theta, W, L)."""
    far = float(np.hypot(max(seed_pt[0], ex - seed_pt[0]), max(seed_pt[1], ey - seed_pt[1])))
    xc, yc, Lc, w = _row_layout(rng, cfg, far)
    u, v = np.array([np.cos(theta), np.sin(theta)]), np.array([-np.sin(theta), np.cos(theta)])
    cx, cy = seed_pt[0] + u[0] * xc + v[0] * yc[:, None], seed_pt[1] + u[1] * xc + v[1] * yc[:, None]
    jit = np.deg2rad(rng.uniform(-DAUGHTER_JITTER_DEG, DAUGHTER_JITTER_DEG, xc.shape))
    keep = (cx >= 0) & (cx < ex) & (cy >= 0) & (cy < ey)
    keep[keep] = inside(cx[keep], cy[keep])
    if others_tree is not None:
        keep[keep] = others_tree.query(np.c_[cx[keep], cy[keep]])[1] == k
    W = np.broadcast_to(w[:, None], xc.shape)
    return np.c_[cx[keep], cy[keep], theta + jit[keep], W[keep], Lc[keep]]


def _overlaps(ctr, th, W, L):
    """(I, J, penetration) of every pair of cells that overlaps."""
    d = np.c_[np.cos(th), np.sin(th)]
    R, hl = W / 2, (L - W) / 2
    pr = cKDTree(ctr).query_pairs(float(L.max()) + 1e-6, output_type="ndarray")
    I, J = pr[:, 0], pr[:, 1]
    p, q = seg_closest(ctr[I] - hl[I, None] * d[I], ctr[I] + hl[I, None] * d[I],
                       ctr[J] - hl[J, None] * d[J], ctr[J] + hl[J, None] * d[J])
    pen = R[I] + R[J] - np.hypot(*(p - q).T)
    return I, J, pen


def place_confluent(rng, rc, ex, ey, cfg):
    """A confluent monolayer inside a smooth mask: orientation domains of row lattices, grown and relaxed.

    `rc` is the `confluent` stage's stream (cover share, mask); `rng` the geometry stream. The mask (draw_mask) covers
    a share U(confluent_cover) of the field; domain seeds are spread inside it, about one per CONFLUENT_DOMAIN_UM2, each
    seed's rows of rods (_domain_lattice) fill its Voronoi cell. Rods start at START_SHARE of their length and grow to it
    in 9 steps, then the colony settles under relax(rotate=True), which turns and pushes rods apart with the centres held
    inside the mask's reach. A pair that still overlaps by more than SETTLED_OVERLAP_UM loses the cell in most such
    overlaps (no pair then overlaps more than that); the colony is `settled` only if no more than CONFLUENT_DROP_SHARE of
    its cells were dropped. A division-and-push colony of the spec's rules jammed at 0.55-0.75 of the mask because rigid
    rods cannot rearrange, so a lattice is the seed. Returns (capsules, meta) like place_colony.
    """
    cover = float(rc.uniform(*cfg["synth"]["confluent_cover"]))
    mask, cell = draw_mask(rc, ex, ey, cover)
    reach = ndimage.binary_dilation(mask, iterations=max(1, round(EDGE_REACH_UM / cell)))   # where centres may be
    wall = _mask_wall(reach, cell)
    inside = lambda x, y: reach[np.minimum((y / cell).astype(int), reach.shape[0] - 1),
                                np.minimum((x / cell).astype(int), reach.shape[1] - 1)]
    nd = max(1, round(float(reach.sum()) * cell * cell / CONFLUENT_DOMAIN_UM2))
    seeds_pt = _spread_founders(rng, mask, cell, nd)
    tree = cKDTree(seeds_pt) if len(seeds_pt) > 1 else None
    theta = rng.uniform(0, np.pi, len(seeds_pt))
    rows = np.concatenate([_domain_lattice(rng, cfg, seeds_pt[k], theta[k], tree, k, ex, ey, inside)
                           for k in range(len(seeds_pt))])
    ctr, th, W, L0 = rows[:, :2].copy(), rows[:, 2].copy(), rows[:, 3], rows[:, 4]
    n0 = len(ctr)
    for u in np.linspace(START_SHARE, 1.0, 9):
        relax(ctr, th, W, np.maximum(L0 * u, W), GROW_ROUNDS, wall=wall, rotate=True)
    over = relax(ctr, th, W, L0, CONFLUENT_ITERS, tol=CONFLUENT_TOL, wall=wall, stall=CONFLUENT_STALL, rotate=True)
    I, J, pen = _overlaps(ctr, th, W, L0)
    bad = pen > SETTLED_OVERLAP_UM
    I, J = I[bad], J[bad]
    drop = np.zeros(n0, bool)
    while len(I):
        drop[np.argmax(np.bincount(np.r_[I, J], minlength=n0))] = True
        left = ~(drop[I] | drop[J])
        I, J = I[left], J[left]
    keep = ~drop
    ctr, th, W, L = ctr[keep], th[keep], W[keep], L0[keep]
    I, J, pen = _overlaps(ctr, th, W, L)
    over = float(max(pen.max(initial=0.0), 0.0))
    return capsules(_rows(ctr[:, 0], ctr[:, 1], th, W, L)), {
        "packing": "colony", "confluent": True, "domains": len(seeds_pt), "n_placed": n0, "n_deleted": int(drop.sum()),
        "max_overlap_um": over, "settled": bool(over <= SETTLED_OVERLAP_UM and drop.sum() <= CONFLUENT_DROP_SHARE * n0),
        "cover_drawn": cover, "mask_share": float(mask.mean())}


HEIGHT_GRID = 48          # samples per axis of the height field
HEIGHT_SIGMA = 0.3        # its Gaussian sigma, as a share of the field per axis (as the illumination's)
RAISED_SHARE = (0.1, 0.4)  # share of a colony's cells in its raised cluster


def height_field(rng, amp):
    """A smooth random field on a HEIGHT_GRID^2 grid over the canvas, Gaussian-filtered (sigma = HEIGHT_SIGMA x the
    field) and scaled to max |h| = amp um."""
    g = ndimage.gaussian_filter(rng.standard_normal((HEIGHT_GRID, HEIGHT_GRID)), HEIGHT_SIGMA * HEIGHT_GRID, mode="reflect")
    return g / np.abs(g).max() * amp


def sample_field(f, x, y, ex, ey):
    """The field f (over the ex x ey um canvas) at positions x, y (um), bilinear."""
    n = f.shape[0]
    return ndimage.map_coordinates(f, [np.asarray(y) / ey * n - 0.5, np.asarray(x) / ex * n - 0.5], order=1, mode="nearest")


def draw_heights(D, i, a, caps, packing, ex, ey, cfg):
    """Spatially varying focus and a raised cluster (the `height` stage): (z, meta) or None with both switches off.

    z (um, per cell) is added to the cell's axis height r: amp + h(x, y) at the cell's centre, h the smooth field of
    max |h| = amp with amp ~ U(height_field_um), so z lies in [0, 2 amp]; a colony scene with probability raised_p gets
    one raised cluster, the share U(RAISED_SHARE) of its cells nearest a random cell, lifted a further U(raised_dz_um).
    Only heights change, so footprints stay disjoint. Every value is drawn, in a fixed order, whether or not it is used;
    with height_field_um = [0, 0] and raised_p = 0 nothing is drawn and the scene is the one without these keys.
    """
    s = cfg["synth"]
    lo, hi = s["height_field_um"]
    p = s["raised_p"]
    if hi <= 0 and p <= 0:
        return None
    seed = seeds.stage_seed(D, i, "height", a)
    rh = seeds.rng(seed)
    amp = float(rh.uniform(lo, hi))
    f = height_field(rh, amp)
    coin, dz, share, pick = float(rh.random()), float(rh.uniform(*s["raised_dz_um"])), float(rh.uniform(*RAISED_SHARE)), float(rh.random())
    cx, cy = (caps["ax"] + caps["bx"]) / 2, (caps["ay"] + caps["by"]) / 2
    z = amp + sample_field(f, cx, cy, ex, ey) if len(caps) else np.zeros(0)
    n, raised = len(caps), 0
    if packing == "colony" and coin < p and n >= 2:
        raised = min(max(1, round(share * n)), n - 1)
        z[np.argsort(np.hypot(cx - cx[int(pick * n)], cy - cy[int(pick * n)]), kind="stable")[:raised]] += dz
    return z, {"seed": seed, "amplitude_um": amp, "raised_cells": raised, "raised_dz_um": dz if raised else 0.0}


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
    With confluent_p > 0 a colony scene draws from the `confluent` stream (same attempt index) whether it is a
    confluent monolayer (place_confluent); with confluent_p = 0 nothing is drawn from it.
    """
    sy, sx, mg = cfg["synth"].get("size_py", cfg["synth"]["size_px"]), cfg["synth"]["size_px"], cfg["synth"]["margin_px"]
    p_nm = draw_pixel_size(D, i, cfg) if p_nm is None else float(p_nm)
    ny, nx = sy + 2 * mg, sx + 2 * mg
    ex, ey = nx * p_nm / 1000, ny * p_nm / 1000
    rg = seeds.rng(seeds.stage_seed(D, i, "geometry", a))
    if rg.random() < cfg["synth.stress"]["p_scattered"]:
        caps, meta = place_scattered(rg, ex, ey, cfg)
    else:
        p_conf = cfg["synth"].get("confluent_p", 0.0)
        rc = seeds.rng(seeds.stage_seed(D, i, "confluent", a)) if p_conf > 0 else None   # drawn only when switched on
        if rc is not None and rc.random() < p_conf:
            caps, meta = place_confluent(rg, rc, ex, ey, cfg)
        else:
            caps, meta = place_colony(rg, ex, ey, cfg)
            if rc is not None:
                meta["confluent"] = False
    sep = rg.random(len(caps)) < P_SEPTUM
    caps["septum_d"] = np.where(sep, rg.uniform(*SEPTUM_D, len(caps)), 0.0)
    debris = np.zeros((0, 3))
    if rg.random() < P_DEBRIS:
        m = int(rg.poisson(DEBRIS_MEAN))
        debris = np.c_[rg.uniform(0, ex, m), rg.uniform(0, ey, m), rg.uniform(*DEBRIS_R, m)]
    meta.update(pixel_nm=p_nm, canvas_px=[ny, nx], extent_um=[ey, ex], n_cells=len(caps), n_septa=int(sep.sum()),
                n_debris=len(debris), z_top_um=z_top_um(caps))
    return p_nm, caps, debris, meta
