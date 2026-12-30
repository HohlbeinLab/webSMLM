"""Seeded synthetic images and the self-test pair (spec §3.6 selftest.*, §13.12 step 2)."""
import numpy as np
import torch

from ..log import SegmodelError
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


def check_selftest_size(desc, h, w):
    """The runtime refuses a contract-2 self-test image larger than the canonical tile, because every device must run it as
    the same single tile; so does the kit. A contract-1 description has no `tiling`, and no such limit."""
    tile = desc.get("tiling", {}).get("canonical_tile")
    if tile is not None and max(h, w) > tile:
        raise SegmodelError("export", f"the self-test image is {h}x{w} px, larger than the canonical tile of {tile} px",
                            "use a smaller self-test image or a larger canonical tile")


def make_selftest(desc, weights, size, seed, bridge, frames=1):
    """-> (input [frames,1,size,size] f32, output [1,n_out,size,size] f32). Frame tau (oldest first, the last is the
    current one) is rod_scene(seed+tau), normalised alone with webSMLM's own JS (spec R10); frames=1 is the single-image
    pair. The output is the current frame's, with every frame of the clip available."""
    check_selftest_size(desc, size, size)
    norm = desc["input"]["normalisation"]
    frame = []
    for tau in range(frames):
        img = rod_scene(size, size, seed + tau).ravel()
        lo, hi = bridge.call("segPercentile", img, [norm["lo"], norm["hi"]])
        frame.append(bridge.call("segNormalise", img, float(lo), float(hi), norm).reshape(1, size, size))
    x = np.stack(frame)
    g = desc["graph"]
    outs, _ = run_graph(g["ops"], g["outputs"], weights, torch.from_numpy(x), desc["ood"]["feature"])
    return x.astype(np.float32), torch.stack(outs)[None].numpy().astype(np.float32)
