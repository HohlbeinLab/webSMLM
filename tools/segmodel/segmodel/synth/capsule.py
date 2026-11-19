"""Seeded synthetic brightfield bacteria scenes for the Task S slice (spec §13.9.3 steps 0-2, toy optics).

    python -m segmodel.synth.capsule --out DIR --split train --n 1500 --seed D [--workers 12] [--dense 0.5]

Geometry and labels follow spec §13.9.3 steps 0-2: scattered packing (no septa or debris), plus place_dense()
for the --dense share of scenes (a cheaper stand-in for the spec's colony packing). The optics are a toy stand-in for inSiliScope's brightfield engine: the capsule thickness map
(in units of the median width 0.85 um) blurred twice, I/B - 1 = sign*(c*G(s1)*t - h*G(s2)*t), which fits
the real Cas12a edge profile (measure_real.py). Every range is drawn around a value measured on the real
fields (the comment beside each draw). Camera noise is webSMLM's own applySimCameraNoise() via the bridge.
One numpy Generator per scene, seeded from (dataset seed D, scene index i): the same (D, i) gives
identical arrays.
"""
import argparse
import json
import sys
import time
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from numpy.random import PCG64, Generator
from scipy import ndimage
from scipy.spatial import cKDTree

from segmodel.eval.metrics import relabel
from segmodel.train.norm import percentile_linear

G = 4                    # lattice sub-samples per camera pixel and axis (spec: g = 2*bf_upscale)
SIZE, MARGIN = 512, 40   # camera px; the margin carries the halo of cells outside the crop
W_MED = 0.85             # um, median cell width: thickness unit of the toy optics
MEAN_AREA = 2.07         # um^2, E[capsule area] under the W/L priors (pi r^2 + W (L - W))


def scene_seed(d, i):
    """Deterministic per-scene seed < 2^31 from dataset seed d and scene index i."""
    return int(np.random.SeedSequence([d, i]).generate_state(1)[0] & 0x7FFFFFFF)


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


def place_capsules(rng, w_um, h_um):
    """Scattered packing: sequential random insertion up to the drawn area fraction, at most 20*n attempts."""
    frac, gap = rng.uniform(0.02, 0.35), rng.uniform(0.0, 0.1)
    n = max(1, round(frac * w_um * h_um / MEAN_AREA))
    caps, area = np.zeros((n * 2, 5)), 0.0           # rows: ax, ay, bx, by, r (um)
    k = 0
    for _ in range(20 * n):
        if area >= frac * w_um * h_um or k == len(caps):
            break
        W = float(np.clip(rng.normal(0.85, 0.08), 0.5, 1.4))
        L = max(float(np.clip(2.5 * np.exp(0.30 * rng.normal()), 1.0, 8.0)), W)
        cx, cy, th = rng.uniform(0, w_um), rng.uniform(0, h_um), rng.uniform(0, np.pi)
        r, half = W / 2, (L - W) / 2
        a = np.array([cx - half * np.cos(th), cy - half * np.sin(th)])
        b = np.array([cx + half * np.cos(th), cy + half * np.sin(th)])
        if k and (seg_dist(a, b, caps[:k, 0:2], caps[:k, 2:4]) < r + caps[:k, 4] + gap).any():
            continue
        caps[k] = (*a, *b, r)
        area += np.pi * r * r + W * (L - W)
        k += 1
    return caps[:k], {"packing": "scattered", "area_fraction_target": frac, "area_fraction": area / (w_um * h_um),
                      "gap_um": gap, "n_cells": k, "attempt_limit": 20 * n}


GROW_STEPS = 16          # growth steps of the dense packing: u = 1/16 ... 1
W0, L0 = 0.85, 0.80      # a dense-packing cell starts at W0 x its drawn width and L0 x its drawn length
FILL_TRIES = 3          # extra insertion attempts (random orientation) for lattice cells that collide at domain walls
ROUNDS = 6              # relax / delete rounds per growth step
TOL_UM = 1e-3            # overlap left after relaxation (um); the target gap carries 2 TOL, so cells never overlap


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


def _row_lattices(rng, w_um, h_um, ang, dom, gap, inside):
    """Candidate cells (cx, cy, W, L, domain angle): per orientation domain, parallel rows of end-to-end rods.

    Rows are spaced by their widest cell + gap; cells in a row follow each other with a drawn end gap and a
    random axial start, so neighbouring rows are offset like the brick pattern of real colonies. Only cells whose
    centre lies in their own domain (label map `dom` on a 1 um grid) and in the colony mask are kept.
    """
    gy, gx = np.mgrid[0:dom.shape[0], 0:dom.shape[1]]
    X, Y = gx.ravel() + 0.5, gy.ravel() + 0.5
    end_max = rng.uniform(0.0, 0.15)
    out = []
    for d in range(len(ang)):
        mine = dom.ravel() == d
        if not mine.any():
            continue
        c, s = np.cos(ang[d]), np.sin(ang[d])
        S, T = X[mine] * c + Y[mine] * s, -X[mine] * s + Y[mine] * c
        m = int(S.max() - S.min() + 3) + 3                       # more cells than fit (L >= 1 um)
        t = T.min() - 1.0
        while t < T.max() + 1.0:
            W = np.clip(np.clip(rng.normal(0.85, 0.08), 0.5, 1.4) * (1 + 0.02 * rng.standard_normal(m)), 0.5, 1.4)
            L = np.minimum(np.maximum(np.clip(2.5 * np.exp(0.30 * rng.standard_normal(m)), 1.0, 8.0), W), 6.0)
            end = rng.uniform(0, end_max, m)
            sc = S.min() - rng.uniform(0, 2.5) + np.cumsum(L + end) - L / 2 - end
            fit = sc < S.max() + 1.0
            wm = W[fit].max()                                    # the row is as wide as its widest cell
            tc = t + wm / 2 + gap + (wm - W) / 2 * rng.uniform(-1, 1, m)
            x, y = sc * c - tc * s, sc * s + tc * c
            ok = fit & (x >= 0) & (x < w_um) & (y >= 0) & (y < h_um)
            iy, ix = y[ok].astype(int), x[ok].astype(int)
            ok[ok] = (dom[iy, ix] == d) & inside[iy, ix]
            out.append(np.c_[x[ok], y[ok], W[ok], L[ok], np.full(ok.sum(), ang[d])])
            t += wm + gap
    return np.concatenate(out) if out else np.zeros((0, 5))


def place_dense(rng, w_um, h_um):
    """Dense monolayers and colonies (not in the spec's scattered step; a cheaper stand-in for its colony packing).

    Orientation domains (Voronoi cells of 40-250 um^2) each hold a row lattice of parallel rods (_row_lattices),
    kept inside a smooth colony mask covering a drawn share of the field (30 % of the scenes: all of it), with
    N(0, 1-5 deg) orientation scatter. The cells go in shrunken (W0 x width, L0 x length) under an exact overlap
    check; those that collide at a domain wall get FILL_TRIES more chances at a random orientation and a
    0.5 um shift. Then they grow to the drawn size in GROW_STEPS steps; after each step a push-apart relaxation
    (centres move along the closest-point normal, no rotation, so cells stay rigid capsules) must remove every
    overlap, else the most conflicted cell of each overlapping pair is deleted (a defect, as at real domain
    walls) and the rest relaxed again. Cells touch (gap 0 to 0.05 um), never overlap, and stay capsules.
    Random sequential insertion alone saturates near 0.5 area fraction, greedy growth near 0.4, translation-only
    compression of a random start near 0.5, which is why the start is a lattice.
    Returns (caps rows ax, ay, bx, by, r in um, meta).
    """
    A = w_um * h_um
    gap = rng.uniform(0.0, 0.05) + 2 * TOL_UM
    share, jit = (1.0 if rng.random() < 0.3 else rng.uniform(0.4, 1.0)), np.deg2rad(rng.uniform(1, 5))
    nd = max(2, round(A / rng.uniform(40, 250)))
    seeds, ang = rng.uniform(0, 1, (nd, 2)) * (w_um, h_um), rng.uniform(0, np.pi, nd)
    ny, nx = int(h_um) + 1, int(w_um) + 1
    dom = cKDTree(seeds).query(np.c_[np.tile(np.arange(nx) + 0.5, ny), np.repeat(np.arange(ny) + 0.5, nx)])[1].reshape(ny, nx)
    fld = ndimage.gaussian_filter(rng.standard_normal((ny, nx)), rng.uniform(4, 10), mode="wrap")
    cand = _row_lattices(rng, w_um, h_um, ang, dom, gap, fld >= percentile_linear(fld, 100 * (1 - share)))
    cand[:, 4] += jit * rng.standard_normal(len(cand))
    n = len(cand)
    ctr, Wt, Lt, th = np.zeros((n, 2)), np.zeros(n), np.zeros(n), np.zeros(n)   # placed cells, target sizes
    caps, l0, k = np.zeros((n, 5)), np.zeros(n), 0

    def put(x, y, W, L, t):
        nonlocal k
        w0 = W * W0
        l_0 = max(L * L0, w0)
        h, c, s = (l_0 - w0) / 2, np.cos(t), np.sin(t)
        g = (x - h * c, y - h * s, x + h * c, y + h * s, w0 / 2)
        if k:
            near = np.flatnonzero(np.hypot(ctr[:k, 0] - x, ctr[:k, 1] - y) < (l0[:k] + l_0) / 2 + gap)
            if len(near) and (seg_dist(np.array(g[0:2]), np.array(g[2:4]), caps[near, 0:2], caps[near, 2:4])
                              < g[4] + caps[near, 4] + gap).any():
                return False
        caps[k], ctr[k], l0[k], Wt[k], Lt[k], th[k] = g, (x, y), l_0, W, L, t
        k += 1
        return True

    left = [j for j in range(n) if not put(*cand[j, :4], cand[j, 4])]
    for _ in range(FILL_TRIES):
        again = []
        for j in left:
            x, y = cand[j, 0] + 0.5 * rng.standard_normal(), cand[j, 1] + 0.5 * rng.standard_normal()
            if not put(x, y, cand[j, 2], cand[j, 3], rng.uniform(0, np.pi)):
                again.append(j)
        left = again
    ctr, Wt, Lt, th = ctr[:k].copy(), Wt[:k], Lt[:k], th[:k]
    d = np.c_[np.cos(th), np.sin(th)]
    wu = lambda u: Wt * (W0 + (1 - W0) * u)
    lu = lambda u: np.maximum(Lt * (L0 + (1 - L0) * u), wu(u))
    for u in np.arange(1, GROW_STEPS + 1) / GROW_STEPS:
        for rnd in range(ROUNDS):
            Wu, Lu = wu(u), lu(u)
            R, hl = Wu / 2, (Lu - Wu) / 2
            pr = cKDTree(ctr).query_pairs(Lu.max() + gap + 0.6, output_type="ndarray")
            pr = pr[np.hypot(*(ctr[pr[:, 0]] - ctr[pr[:, 1]]).T) < (Lu[pr[:, 0]] + Lu[pr[:, 1]]) / 2 + gap + 0.6]
            I, J = pr[:, 0], pr[:, 1]

            def contacts():
                p, q = seg_closest(ctr[I] - hl[I, None] * d[I], ctr[I] + hl[I, None] * d[I],
                                   ctr[J] - hl[J, None] * d[J], ctr[J] + hl[J, None] * d[J])
                v = p - q
                dist = np.hypot(v[:, 0], v[:, 1])
                return v, dist, R[I] + R[J] + gap - dist

            for _ in range(150):
                v, dist, pen = contacts()
                if not len(pen) or pen.max() < TOL_UM:
                    break
                hit = pen > 0
                nrm = np.where(dist[hit, None] > 1e-9, v[hit] / np.maximum(dist[hit, None], 1e-9),
                               d[I[hit]][:, ::-1] * (1, -1))
                push = 0.5 * pen[hit, None] * nrm
                for ax in (0, 1):
                    ctr[:, ax] += np.bincount(I[hit], push[:, ax], len(ctr)) - np.bincount(J[hit], push[:, ax], len(ctr))
            else:                                    # not relaxed: delete the most conflicted cell of each overlapping pair
                pen = contacts()[2]
                bad = np.flatnonzero(pen >= TOL_UM)
                tot = np.bincount(I[bad], pen[bad], len(ctr)) + np.bincount(J[bad], pen[bad], len(ctr))
                drop = np.zeros(len(ctr), bool)
                for q in bad[np.argsort(-pen[bad])]:
                    if not (drop[I[q]] or drop[J[q]]):
                        drop[I[q] if tot[I[q]] >= tot[J[q]] else J[q]] = True
                if rnd == ROUNDS - 1:                # last round: nothing left to verify a relaxation, drop every conflicted cell
                    drop[I[bad]] = drop[J[bad]] = True
                ctr, Wt, Lt, d = ctr[~drop], Wt[~drop], Lt[~drop], d[~drop]
                continue
            break
    Wu, Lu = wu(1.0), lu(1.0)
    hl = (Lu - Wu) / 2
    caps = np.c_[ctr - hl[:, None] * d, ctr + hl[:, None] * d, Wu / 2]
    area = float((np.pi * (Wu / 2) ** 2 + Wu * (Lu - Wu)).sum())
    return caps, {"packing": "dense", "area_fraction": area / A, "gap_um": gap, "n_cells": len(ctr), "n_candidates": n,
                  "n_dropped": k - len(ctr), "colony_share": share, "domains": nd, "jitter_deg": float(np.rad2deg(jit))}


def rasterise(caps, H, W, p_um, g=G):
    """Lattice labels (1..n), per-instance max-normalised EDT and thickness (um) on the (H*g, W*g) lattice.

    A sub-sample belongs to a capsule if its centre lies within r of the segment. Each capsule is computed
    on its own unclipped bounding box, so a cell cut by the canvas edge keeps its whole-cell distance.
    """
    s = p_um / g
    lab = np.zeros((H * g, W * g), np.int32)
    dist = np.zeros((H * g, W * g), np.float32)
    thick = np.zeros((H * g, W * g), np.float32)
    for k, (ax, ay, bx, by, r) in enumerate(caps, 1):
        x0, x1 = int(np.floor((min(ax, bx) - r) / s)) - 1, int(np.ceil((max(ax, bx) + r) / s)) + 1
        y0, y1 = int(np.floor((min(ay, by) - r) / s)) - 1, int(np.ceil((max(ay, by) + r) / s)) + 1
        cx0, cx1, cy0, cy1 = max(x0, 0), min(x1, W * g), max(y0, 0), min(y1, H * g)
        if cx0 >= cx1 or cy0 >= cy1:
            continue
        yy, xx = np.mgrid[y0:y1, x0:x1]
        d = _pt_seg((xx + 0.5) * s, (yy + 0.5) * s, ax, ay, bx, by)
        m = d <= r
        e = ndimage.distance_transform_edt(m)
        e = (e / e.max()).astype(np.float32)
        t = (2 * np.sqrt(np.clip(r * r - d * d, 0, None))).astype(np.float32)
        sl, sub = np.s_[cy0:cy1, cx0:cx1], np.s_[cy0 - y0:cy1 - y0, cx0 - x0:cx1 - x0]
        mm = m[sub]
        lab[sl][mm], dist[sl][mm], thick[sl][mm] = k, e[sub][mm], t[sub][mm]
    return lab, dist, thick


def _blocks(a, g):
    H, W = a.shape[0] // g, a.shape[1] // g
    return a.reshape(H, g, W, g).transpose(0, 2, 1, 3).reshape(H, W, g * g)


def to_camera(lab_f, dist_f, g=G):
    """Camera labels by the >= 50 % rule (ties: higher id) and dist = block mean of the pixel's own label."""
    blk = _blocks(lab_f, g)
    srt, half = np.sort(blk, -1), g * g // 2
    c0, c1 = srt[..., half - 1], srt[..., half]   # a label holding >= half the block covers one of these
    n0, n1 = (blk == c0[..., None]).sum(-1), (blk == c1[..., None]).sum(-1)
    lab = np.where((c1 > 0) & (2 * n1 >= g * g), c1, np.where((c0 > 0) & (2 * n0 >= g * g), c0, 0))
    own = blk == lab[..., None]
    dist = np.where(lab > 0, (_blocks(dist_f, g) * own).mean(-1), 0).astype(np.float32)
    return lab.astype(np.int32), dist


def appearance(rng, thick_um, p_um, optics=None):
    """Toy brightfield transmission relative to background, plus illumination; returns (I, meta).

    optics: values that replace drawn ones after the draw (control arm C4a: {"sign": 1}), so every other
    number in the scene stays the same.
    """
    H, W = thick_um.shape
    t = thick_um / W_MED
    m = {"sign": -1.0 if rng.random() < 0.2 else 1.0,        # real fields: bright cells (sign +1)
         "c": float(np.exp(rng.uniform(np.log(1.2 / 1.5), np.log(1.2 * 1.5)))),   # measured 1.20
         "halo_ratio": 0.0 if rng.random() < 0.1 else rng.uniform(0.63, 1.9),     # measured h/c 1.27
         "sigma1_um": rng.uniform(0.06, 0.18),               # measured 0.117 um (core blur)
         "sigma2_um": rng.uniform(0.33, 0.75),               # measured 0.50 um (halo width)
         "texture_rel": rng.uniform(0.0, 0.06),              # measured background residual 0.03-0.075
         "texture_sigma_px": rng.uniform(0.5, 1.5),          # measured lag-1 corr. 0.26-0.37 -> ~0.6 px
         "illum_a": rng.uniform(0, 0.25), "illum_b": rng.uniform(0, 0.15),       # measured P5-P95 0.94-1.24
         "glare": rng.random() < 0.5}
    m.update(optics or {})
    g1, g2 = (ndimage.gaussian_filter(t, m[k] / p_um, mode="reflect") for k in ("sigma1_um", "sigma2_um"))
    rel = m["sign"] * m["c"] * (g1 - m["halo_ratio"] * g2)
    tex = ndimage.gaussian_filter(rng.standard_normal((H, W)), m["texture_sigma_px"])
    rel += m["texture_rel"] * tex / max(tex.std(), 1e-9)
    # low-pass field ~ a Gaussian of sigma 0.3*size: a 6x6 random grid, cubic-upsampled, max |g| = 1
    lp = ndimage.zoom(rng.standard_normal((6, 6)), (H / 6, W / 6), order=3)[:H, :W]
    lp /= max(np.abs(lp).max(), 1e-9)
    phi = rng.uniform(0, 2 * np.pi)
    Y, X = np.mgrid[0:H, 0:W].astype(np.float64)
    illum = 1 + m["illum_a"] * lp + m["illum_b"] * 2 * (np.cos(phi) * (X / W - 0.5) + np.sin(phi) * (Y / H - 0.5))
    if m["glare"]:                                         # both real fields show one bright spot
        gy, gx, gs = rng.uniform(0, H), rng.uniform(0, W), rng.uniform(0.5, 2.0) / p_um
        m.update(glare_amp=rng.uniform(0.2, 1.0), glare_sigma_um=gs * p_um)
        illum += m["glare_amp"] * np.exp(-((Y - gy) ** 2 + (X - gx) ** 2) / (2 * gs * gs))
    return np.clip(1 + rel, 0.02, None) * illum, m


def camera(rng, bridge, I):
    """Electrons from the relative image, then webSMLM's applySimCameraNoise(); optional 8-bit export."""
    m = {"type": "emccd" if rng.random() < 0.1 else "scmos", "bits": 16 if rng.random() < 0.7 else 12,
         "noise_rel": float(np.exp(rng.uniform(np.log(0.02), np.log(0.045)))),  # measured ~0.03 of B
         "offset": rng.uniform(50, 500), "offset_std": rng.uniform(0, 3), "prnu": rng.uniform(0, 0.01),
         "read_e": rng.uniform(1, 3), "fill": rng.uniform(0.15, 0.6), "seed": int(rng.integers(0, 2 ** 31)),
         "export8": rng.random() < 0.7}
    B_e = 1 / m["noise_rel"] ** 2                          # background electrons
    lam = B_e * I * (1 + m["prnu"] * rng.standard_normal(I.shape))
    off = m["offset"] + m["offset_std"] * rng.standard_normal(I.shape)
    # fill = the share of the ADU range the brightest expected pixel reaches, so nothing clips
    m["gain_e_per_adu"] = float(lam.max() / (m["fill"] * (2 ** m["bits"] - 1 - m["offset"] - 4 * m["offset_std"])))
    cam = {"type": m["type"], "bitDepth": m["bits"]}
    if m["type"] == "emccd":
        m["em_gain"] = rng.uniform(10, 300)
        cam.update(qe=0.9, cic=0.002, emGain=m["em_gain"])
        lam = lam / 0.9
    _, adu = bridge.call("applySimCameraNoise", lam.astype(np.float32).ravel(), off.astype(np.float32).ravel(),
                         m["gain_e_per_adu"], m["read_e"], m["seed"], 0, cam, out=(0,))
    img = adu.reshape(I.shape).astype(np.float32)
    if m["export8"]:                                       # the real files are processed 8-bit exports
        lo, hi = percentile_linear(img, [0.1, 99.9])
        img = np.round(np.clip((img - lo) / max(hi - lo, 1e-9), 0, 1) * 255).astype(np.float32)
    return img, m


def generate(d, i, bridge, size=SIZE, margin=MARGIN, dense_share=0.0):
    """One scene: {image f32, labels i32, dist f32 (size x size), meta}.

    A scene is dense (place_dense) with probability dense_share, decided from its own stream so the scattered
    scenes of a given (d, i) are the same arrays whatever dense_share is below their draw (0 = the old behaviour).
    """
    s = scene_seed(d, i)
    rng = Generator(PCG64(s))
    dense = Generator(PCG64([s, 1])).random() < dense_share
    p_nm = float(np.exp(rng.uniform(np.log(65), np.log(160))))
    p_um, n = p_nm / 1000, size + 2 * margin
    caps, mg = (place_dense if dense else place_capsules)(rng, n * p_um, n * p_um)
    lab_f, dist_f, thick_f = rasterise(caps, n, n, p_um)
    lab, dist = to_camera(lab_f, dist_f)
    I, ma = appearance(rng, _blocks(thick_f, G).mean(-1), p_um)
    c = np.s_[margin:margin + size, margin:margin + size]
    img, mc = camera(rng, bridge, I[c])
    meta ={"dataset_seed": d, "index": i, "scene_seed": s, "pixel_nm": p_nm, "size": size, "margin": margin,
            "geometry": mg, "optics": ma, "camera": mc}
    return {"image": img, "labels": relabel(lab[c])[0], "dist": dist[c], "meta": meta}


_B = None


def _init():
    global _B
    from segmodel.bridge import Bridge
    _B = Bridge()


def _job(args):
    d, i, out, dense_share = args
    sc = generate(d, i, _B, dense_share=dense_share)
    np.savez(out / f"{i:05d}.npz", image=sc["image"], labels=sc["labels"].astype(np.uint16),
             dist=sc["dist"].astype(np.float16), meta=json.dumps(sc["meta"]))
    return sc["meta"]["geometry"]["n_cells"]


def main(argv=None):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--split", required=True)
    ap.add_argument("--n", type=int, required=True)
    ap.add_argument("--seed", type=int, required=True)
    ap.add_argument("--workers", type=int, default=12)
    ap.add_argument("--dense", type=float, default=0.0, help="share of dense (colony/monolayer) scenes")
    a = ap.parse_args(argv)
    out = a.out / a.split
    out.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    with Pool(a.workers, initializer=_init) as pool:
        cells = pool.map(_job, [(a.seed, i, out, a.dense) for i in range(a.n)], chunksize=4)
    dt = time.time() - t0
    info = {"split": a.split, "n": a.n, "seed": a.seed, "workers": a.workers, "dense_share": a.dense, "seconds": dt,
            "scenes_per_s": a.n / dt, "cells_median": float(np.median(cells))}
    (out / "generate.json").write_text(json.dumps(info, indent=1), encoding="utf-8")
    print(json.dumps(info))


if __name__ == "__main__":
    sys.exit(main())
