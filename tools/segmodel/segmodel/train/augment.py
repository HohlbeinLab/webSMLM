"""Intensity before normalisation, then aligned image/label/distance geometry (spec 13.10)."""
import numpy as np
import torch
import torch.nn.functional as F
from scipy import ndimage

from .norm import percentile_linear
from .norm import normalise_image
from .targets import gap_mask, instance_targets


def real_crop(rng, image, labels, pitch, cfg, crop_px=None, dist=None):
    """Random physical-scale crop, mild photometry and aligned geometry, using only this draw's RNG."""
    image, labels = np.asarray(image), np.asarray(labels)
    crop = crop_px or cfg["train"]["crop_px"]
    low, high = cfg["model"]["pixel_size_min_nm"], cfg["model"]["pixel_size_max_nm"]
    if (image.ndim != 2 or labels.shape != image.shape or not np.isfinite(image).all()
            or not np.isfinite(pitch) or not low <= pitch <= high):
        raise ValueError("real image/mask need one finite 2D grid and a native pitch inside the trained range")
    scale = cfg["augment"].get("real_scale", [.9, 1.1])
    n_min = max(2, int(np.ceil(crop / scale[1])), int(np.ceil(crop * low / pitch)))
    n_max = min(*image.shape, int(np.floor(crop / scale[0])), int(np.floor(crop * high / pitch)))
    if n_min > n_max:
        raise ValueError("real field cannot supply a crop within the physical scale bounds")
    n = int(rng.integers(n_min, n_max + 1))
    effective_pitch = pitch * n / crop
    y, x = int(rng.integers(image.shape[0] - n + 1)), int(rng.integers(image.shape[1] - n + 1))
    box = np.s_[y:y + n, x:x + n]
    if dist is None:
        _, dist = instance_targets(labels)
    elif (np.shape(dist) != labels.shape or not np.isfinite(dist).all()
          or np.any(dist < 0) or np.any(dist > 1)):
        raise ValueError("real distance targets must share the finite [0,1] image grid")
    img, lab, target = image[box], labels[box], np.asarray(dist)[box]
    if n != crop:
        def resized(arr, mode, dtype=torch.float32):
            tensor = torch.as_tensor(np.ascontiguousarray(arr), dtype=dtype)[None, None]
            opts = {"align_corners": False, "antialias": True} if mode == "bilinear" else {}
            return F.interpolate(tensor, size=(crop, crop), mode=mode, **opts)[0, 0].numpy()
        # Keep a narrow existing background separator even when downsampling would miss its centre.
        gap = torch.as_tensor(gap_mask(lab).astype(np.float32))[None, None]
        gap = (F.adaptive_max_pool2d(gap, (crop, crop)) if n > crop else
               F.interpolate(gap, size=(crop, crop), mode="nearest-exact"))[0, 0].numpy() > 0
        img = resized(img, "bilinear")
        lab = resized(lab, "nearest-exact", torch.float64).astype(np.int64)
        lab[gap] = 0
        target = resized(target, "bilinear")
        target[lab == 0] = 0
    inp = cfg["input"]
    img = normalise_image(img, {"lo": inp["norm_lo_pct"], "hi": inp["norm_hi_pct"],
                                "clip": inp["clip"], "invert": inp["invert"]})
    img = .5 + (img - .5) * rng.uniform(.9, 1.1) + rng.uniform(-.05, .05)
    if rng.random() < .3:
        img = ndimage.gaussian_filter(img, rng.uniform(0., .5))
    if rng.random() < .3:
        img = img + rng.normal(0., rng.uniform(0., .01), img.shape)
    if inp["clip"] is not None:
        img = np.clip(img, *inp["clip"])
    k, horizontal, vertical = int(rng.integers(4)), rng.random() < .5, rng.random() < .5
    def transform(arr):
        arr = np.rot90(arr, k)
        if horizontal:
            arr = arr[:, ::-1]
        if vertical:
            arr = arr[::-1]
        return np.ascontiguousarray(arr)
    img, lab, target = map(transform, (img, lab, target))
    return img.astype(np.float32), lab, target.astype(np.float32), effective_pitch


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
