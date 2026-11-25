"""Illumination and background level (spec 13.9.3 step 5).

Expected signal lam_e = T * (1 + a g + b ramp) * B: g a low-pass random field (Gaussian sigma = 0.3 x the field size
per axis, max |g| = 1), a ~ U(0, 0.25); ramp linear in a random direction (max |ramp| = 1), b ~ U(0, 0.15). B fills a
share u of the camera's range, B = u (2^bits - 1 - offset) g_cam; u is a camera draw (generate.draw_camera), so a
camera redraw after clipping draws a new level too.
"""
import numpy as np
from scipy import ndimage

from segmodel import seeds

A_MAX, B_MAX = 0.25, 0.15
FIELD_SIGMA = 0.3


def draw(D, i):
    """The illumination stream's draws: {a, b, direction_rad, field_seed} (field_seed makes g)."""
    r = seeds.rng(seeds.stage_seed(D, i, "illumination"))
    return {"a": float(r.uniform(0, A_MAX)), "b": float(r.uniform(0, B_MAX)),
            "direction_rad": float(r.uniform(0, 2 * np.pi)), "field_seed": int(r.integers(0, 2 ** 31))}


def field(ill, h, w):
    """1 + a g + b ramp on the h x w camera field (float64)."""
    g = ndimage.gaussian_filter(seeds.rng(ill["field_seed"]).standard_normal((h, w)), (FIELD_SIGMA * h, FIELD_SIGMA * w))
    g /= np.abs(g).max()
    yy, xx = np.mgrid[0:h, 0:w]
    ramp = (xx - (w - 1) / 2) * np.cos(ill["direction_rad"]) + (yy - (h - 1) / 2) * np.sin(ill["direction_rad"])
    ramp /= max(np.abs(ramp).max(), 1e-12)
    return 1 + ill["a"] * g + ill["b"] * ramp


def background_e(cam):
    """B = u (2^bits - 1 - offset) g_cam: electrons whose mean ADU fills the share u of the range above the offset."""
    return cam["fill"] * (2 ** cam["bits"] - 1 - cam["offset"]) * cam["gain_e_per_adu"]
