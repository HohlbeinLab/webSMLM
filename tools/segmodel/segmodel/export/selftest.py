"""Seeded synthetic images and the self-test pair (spec §3.6 selftest.*, §13.12 step 2)."""
import numpy as np
import torch

from .graph import run_graph


def rod_scene(w, h, seed):
    """Integer-valued float32 brightfield-like scene: dark capsules (600) on 1000, noise sd 20, clipped 0-4095."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float64)
    img = np.full((h, w), 1000.0)
    for _ in range(max(2, w * h // 150)):
        cx, cy, a = rng.uniform(0, w), rng.uniform(0, h), rng.uniform(0, np.pi)
        half, r = rng.uniform(6, 12) / 2 - 2.0, 2.0
        dx, dy = np.cos(a) * half, np.sin(a) * half
        px, py, sx, sy = xx - (cx - dx), yy - (cy - dy), 2 * dx, 2 * dy
        t = np.clip((px * sx + py * sy) / max(sx * sx + sy * sy, 1e-12), 0, 1)
        img[np.hypot(px - t * sx, py - t * sy) <= r] = 600.0
    img += rng.normal(0, 20, img.shape)
    return np.clip(np.round(img), 0, 4095).astype(np.float32)


def checker_scene(w, h):
    yy, xx = np.mgrid[0:h, 0:w]
    return np.where(((xx // 2) + (yy // 2)) % 2 == 0, 0.0, 4095.0).astype(np.float32)


def make_selftest(desc, weights, size, seed, bridge):
    """-> (input [1,1,size,size] f32 normalised with webSMLM's own JS, output [1,n_out,size,size] f32)."""
    norm = desc["input"]["normalisation"]
    img = rod_scene(size, size, seed).ravel()
    lo, hi = bridge.call("segPercentile", img, [norm["lo"], norm["hi"]])
    x = bridge.call("segNormalise", img, float(lo), float(hi), norm).reshape(1, 1, size, size)
    g = desc["graph"]
    outs, _ = run_graph(g["ops"], g["outputs"], weights, torch.from_numpy(x), desc["ood"]["feature"])
    return x.astype(np.float32), torch.stack(outs)[None].numpy().astype(np.float32)
