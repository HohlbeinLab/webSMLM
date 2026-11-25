"""Intensity before normalisation, then aligned image/label/distance geometry (spec 13.10)."""
import numpy as np
import torch
import torch.nn.functional as F
from scipy import ndimage

from .norm import percentile_linear


def intensity(rng, x, cfg):
    a = cfg.get("augment", cfg)
    x = np.asarray(x, np.float64)
    if a.get("preset", "full") == "flips":
        return x.copy()
    lo, hi = float(x.min()), float(x.max())
    x = (x - lo) / max(hi - lo, 1e-9)
    if rng.random() < a["gamma_p"]:
        x = x ** rng.uniform(*a["gamma"])
    if rng.random() < a["brightness_p"]:
        x += rng.uniform(-.2, .2)
    if rng.random() < a["contrast_p"]:
        x = .5 + (x - .5) * rng.uniform(.7, 1.3)
    if rng.random() < a["pct_jitter_p"]:
        lo, hi = percentile_linear(x, [rng.uniform(0., 5.), rng.uniform(95., 100.)])
        x = (x - lo) / max(hi - lo, 1e-9)
    if rng.random() < a["illum_p"]:
        amplitude, phi = rng.uniform(*a["illum_amp"]), rng.uniform(0., 2 * np.pi)
        yy, xx = np.mgrid[:x.shape[0], :x.shape[1]]
        x *= 1 + amplitude * (np.cos(phi) * (xx / max(1, x.shape[1] - 1) - .5) +
                             np.sin(phi) * (yy / max(1, x.shape[0] - 1) - .5))
    if rng.random() < a["hist_warp_p"]:
        knots = np.array([0., .25, .5, .75, 1.])
        warped = knots.copy()
        warped[1:-1] += rng.uniform(-.1, .1, 3)
        x = np.interp(x, knots, warped)
    if rng.random() < a["blur_p"]:
        x = ndimage.gaussian_filter(x, rng.uniform(*a["blur_sigma_px"]))
    if rng.random() < a["noise_p"]:
        x += rng.normal(0., rng.uniform(*a["noise_sigma"]), x.shape)
    if rng.random() < a["requant_p"]:
        q = 2 ** int(rng.choice(a["requant_bits"])) - 1
        x = np.round(np.clip(x, 0., 1.) * q) / q
    return x


def geometry(rng, x, lab, dist, cfg):
    a = cfg.get("augment", cfg)
    if a["rot90_flip"]:
        k, horizontal, vertical = int(rng.integers(4)), rng.random() < .5, rng.random() < .5

        def transform(arr):
            arr = np.rot90(arr, k)
            if horizontal:
                arr = arr[:, ::-1]
            if vertical:
                arr = arr[::-1]
            return arr.copy()

        x, lab, dist = map(transform, (x, lab, dist))
    if a.get("preset", "full") != "flips" and rng.random() < a["scale_p"]:
        h, w = x.shape
        scale = rng.uniform(*a["scale"])
        size = (max(2, round(h * scale)), max(2, round(w * scale)))

        def resize(arr, mode, antialias=False):
            tensor = torch.from_numpy(np.ascontiguousarray(arr)).float()[None, None]
            opts = {"align_corners": False, "antialias": antialias} if mode == "bilinear" else {}
            tensor = F.interpolate(tensor, size=size, mode=mode, **opts)
            ph, pw = max(0, h - size[0]), max(0, w - size[1])
            if ph or pw:
                tensor = F.pad(tensor, (pw // 2, pw - pw // 2, ph // 2, ph - ph // 2), mode="replicate")
            sy, sx = (tensor.shape[-2] - h) // 2, (tensor.shape[-1] - w) // 2
            return tensor[0, 0, sy:sy + h, sx:sx + w].numpy()

        # Nearest-exact uses the same pixel-centre coordinates as the bilinear maps.
        x, lab, dist = resize(x, "bilinear", True), resize(lab, "nearest-exact").astype(lab.dtype), resize(dist, "bilinear")
    return np.ascontiguousarray(x, np.float32), np.ascontiguousarray(lab), np.ascontiguousarray(dist, np.float32)
