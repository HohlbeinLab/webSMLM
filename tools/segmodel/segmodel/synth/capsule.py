"""Seeded synthetic brightfield bacteria scenes for the Task S slice (spec §13.9.3 steps 0-2, toy optics).

    python -m segmodel.synth.capsule --out DIR --split train --n 1500 --seed D [--workers 12]

Geometry and labels follow spec §13.9.3 steps 0-2 (scattered packing only: no colony packing, septa or
debris). The optics are a toy stand-in for inSiliScope's brightfield engine: the capsule thickness map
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


def place_capsules(rng, w_um, h_um, packing="scattered"):
    """Scattered packing: sequential random insertion up to the drawn area fraction, at most 20*n attempts.

    packing="aligned" is the slice's control arm C4b, not in the spec: area fraction U(0.35, 0.75) and
    orientations from a smooth nematic field (domains ~8 um, +-10 deg jitter), a cheap stand-in for colony
    packing. The default path draws exactly the same numbers as before the option existed.
    """
    dense = packing == "aligned"
    frac, gap = rng.uniform(0.35, 0.75) if dense else rng.uniform(0.02, 0.35), rng.uniform(0.0, 0.1)
    if dense:                                        # doubled-angle unit vectors on an ~8 um grid
        q = rng.uniform(0, 2 * np.pi, (int(h_um / 8) + 2, int(w_um / 8) + 2))
        field = lambda x, y: 0.5 * np.arctan2(*(ndimage.map_coordinates(v, [[y / 8], [x / 8]], order=1)[0]
                                                for v in (np.sin(q), np.cos(q))))
    n = max(1, round(frac * w_um * h_um / MEAN_AREA))
    caps, area = np.zeros((n * 2, 5)), 0.0           # rows: ax, ay, bx, by, r (um)
    k = 0
    for _ in range(20 * n):
        if area >= frac * w_um * h_um or k == len(caps):
            break
        W = float(np.clip(rng.normal(0.85, 0.08), 0.5, 1.4))
        L = max(float(np.clip(2.5 * np.exp(0.30 * rng.normal()), 1.0, 8.0)), W)
        cx, cy, th = rng.uniform(0, w_um), rng.uniform(0, h_um), rng.uniform(0, np.pi)
        if dense:
            th = float(field(cx, cy)) + np.deg2rad(rng.uniform(-10, 10))
        r, half = W / 2, (L - W) / 2
        a = np.array([cx - half * np.cos(th), cy - half * np.sin(th)])
        b = np.array([cx + half * np.cos(th), cy + half * np.sin(th)])
        if k and (seg_dist(a, b, caps[:k, 0:2], caps[:k, 2:4]) < r + caps[:k, 4] + gap).any():
            continue
        caps[k] = (*a, *b, r)
        area += np.pi * r * r + W * (L - W)
        k += 1
    return caps[:k], {"packing": packing, "area_fraction_target": frac, "area_fraction": area / (w_um * h_um),
                      "gap_um": gap, "n_cells": k, "attempt_limit": 20 * n}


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


def generate(d, i, bridge, size=SIZE, margin=MARGIN):
    """One scene: {image f32, labels i32, dist f32 (size x size), meta}."""
    s = scene_seed(d, i)
    rng = Generator(PCG64(s))
    p_nm = float(np.exp(rng.uniform(np.log(65), np.log(160))))
    p_um, n = p_nm / 1000, size + 2 * margin
    caps, mg = place_capsules(rng, n * p_um, n * p_um)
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
    d, i, out = args
    sc = generate(d, i, _B)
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
    a = ap.parse_args(argv)
    out = a.out / a.split
    out.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    with Pool(a.workers, initializer=_init) as pool:
        cells = pool.map(_job, [(a.seed, i, out) for i in range(a.n)], chunksize=4)
    dt = time.time() - t0
    info = {"split": a.split, "n": a.n, "seed": a.seed, "workers": a.workers, "seconds": dt,
            "scenes_per_s": a.n / dt, "cells_median": float(np.median(cells))}
    (out / "generate.json").write_text(json.dumps(info, indent=1), encoding="utf-8")
    print(json.dumps(info))


if __name__ == "__main__":
    sys.exit(main())
