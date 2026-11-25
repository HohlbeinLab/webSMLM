"""Appearance priors measured on the two real Cas12a brightfield fields (the generator's ranges are drawn
around these numbers, never guessed).

    python -m segmodel.synth.measure_real

Cells = Fiji regions gated to 50-500 px (as the baseline). Free background = Fiji regions over 500 px,
eroded by 4 px so no cell halo enters, used only when it has >= 2,000 px (Scrambled is confluent and has
none). Levels are given in the units the network sees: n = (x - P1)/(P99 - P1) of the whole field.
The cross-section is sampled perpendicular to each cell's major axis (region moments) at three points
along the axis and averaged over cells. "Edge" cells have free background at 9 px on one side (almost no
Targeting cell has it on both); their profiles are flipped so that side is at +offsets. The Task S toy model
(capsule.py, `git show 612496b:tools/segmodel/segmodel/synth/capsule.py`) rendered is fitted to the median edge profile on offsets >= -2 px (the other side holds the
neighbours), relative to background B: I/B - 1 = c*G(s1)*t - h*G(s2)*t, t = the normalised thickness of
a rod of width w_px.
"""
import json
import sys

import numpy as np
from scipy import ndimage, optimize
from skimage.measure import regionprops

from segmodel.eval.baselines import area_gate, load_sets
from segmodel.eval.metrics import width
from segmodel.train.norm import percentile_linear

PX_UM = 0.119
OFFS = np.arange(-14, 14.5, 0.5)


def profile_model(x, c, s1, h, s2, w_px):
    """1D cross-section of the toy optics: bright core blurred by s1 minus a halo blurred by s2 (px)."""
    fine = np.arange(-40, 40.01, 0.05)
    r = w_px / 2
    t = np.sqrt(np.clip(r * r - fine * fine, 0, None)) / r
    g = lambda s: ndimage.gaussian_filter1d(t, max(s, 1e-3) / 0.05, mode="constant")
    return np.interp(x, fine, c * g(s1) - h * g(s2))


def immerkaer(x):
    """Immerkaer's (1996) noise sigma: mean |Laplacian-difference| of a structured image, white noise assumed."""
    k = np.array([[1, -2, 1], [-2, 4, -2], [1, -2, 1]], float)
    v = ndimage.convolve(x, k)[1:-1, 1:-1]
    return float(np.sqrt(np.pi / 2) * np.abs(v).mean() / 6)


def lag1(r, m):
    """Lag-1 autocorrelation of r along x and y over pixel pairs inside mask m."""
    mx, my = m[:, 1:] & m[:, :-1], m[1:] & m[:-1]
    return (float(np.corrcoef(r[:, 1:][mx], r[:, :-1][mx])[0, 1]),
            float(np.corrcoef(r[1:][my], r[:-1][my])[0, 1]))


def field_measures(img, fiji):
    cells = area_gate(fiji)
    areas = np.bincount(fiji.ravel().astype(np.int64))
    big = np.isin(fiji, np.nonzero(areas > 500)[0])
    bg = ndimage.binary_erosion(big, iterations=4)
    edge_bg = ndimage.binary_erosion(big, iterations=2)
    has_bg = bg.sum() >= 2000
    p1, p99 = percentile_linear(img, [1, 99])
    n = (img - p1) / (p99 - p1)
    m = {"shape": list(img.shape), "P1": float(p1), "P99": float(p99),
         "frac_0": float(np.mean(img == 0)), "frac_255": float(np.mean(img == 255)),
         "cell_area_fraction": float(np.mean(cells > 0)),
         "noise_sigma_n_immerkaer": immerkaer(n)}
    r = img - ndimage.gaussian_filter(img, 1.0)
    m["fine_residual_lag1_xy_all"] = lag1(r, np.ones_like(bg))
    profs, iso, shapes = [], [], []
    for rp in regionprops(cells):
        cy, cx = rp.centroid
        th = rp.orientation
        ax = np.array([np.cos(th), np.sin(th)])     # (dy, dx) along the major axis
        nx = np.array([-ax[1], ax[0]])              # perpendicular
        L = rp.axis_major_length
        p = np.mean([ndimage.map_coordinates(n, [cy + a * ax[0] + OFFS * nx[0], cx + a * ax[1] + OFFS * nx[1]],
                                             order=1, mode="nearest") for a in (-0.2 * L, 0, 0.2 * L)], 0)
        profs.append(p)
        for s in (1, -1):                           # free background on one side: flip it to +offsets
            y, x = int(cy + s * 9 * nx[0]), int(cx + s * 9 * nx[1])
            if has_bg and 0 <= y < img.shape[0] and 0 <= x < img.shape[1] and edge_bg[y, x]:
                iso.append(p if s > 0 else p[::-1])
                break
        shapes.append((rp.area, rp.axis_major_length, rp.axis_minor_length, width(rp.image)))
    pk = [p.max() for p in profs]
    m.update({"cell_peak_n_median": float(np.median(pk)), "cell_peak_n_p10_p90": [float(v) for v in percentile_linear(pk, [10, 90])],
              "gap_min_n_median": float(np.median([p.min() for p in profs])),
              "n_cells": len(profs), "n_isolated": len(iso)})
    if has_bg:
        B = float(np.median(img[bg]))
        w =ndimage.gaussian_filter(bg.astype(float), 20)
        sm = ndimage.gaussian_filter(np.where(bg, img, 0.0), 20) / np.maximum(w, 1e-6)
        m.update({"bg_B_adu": B, "bg_n": float((B - p1) / (p99 - p1)),
                  "bg_noise_rel": float(np.std(img[bg] - ndimage.gaussian_filter(img, 3.0)[bg]) / B),
                  "bg_fine_residual_lag1_xy": lag1(r, bg),
                  "bg_column_pattern_rel": float(np.nanstd(np.nanmean(np.where(bg, r, np.nan), 0)) / B),
                  "illum_p5_p95_rel": [float(v) for v in percentile_linear(sm[w > 0.3] / B, [5, 95])]})
    return m, profs, iso, shapes


def fwhm(x, p, base):
    half = base + (p.max() - base) / 2
    above = x[p >= half]
    return float(above.max() - above.min())


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    out, alliso, allshape = {}, [], []
    for name, (img, fiji) in load_sets().items():
        m, profs, iso, shapes = field_measures(img.astype(np.float64), fiji.astype(np.int32))
        out[name] = m
        if iso:
            B = m["bg_n"]
            iso = np.median(iso, 0)
            out[name]["profile_isolated"] = {"offsets_px": OFFS.tolist(), "n": np.round(iso, 4).tolist(),
                                             "peak_n": float(iso.max()), "min_n": float(iso.min()),
                                             "min_at_px": float(abs(OFFS[np.argmin(iso)])),
                                             "fwhm_px_above_bg": fwhm(OFFS, iso, B)}
            alliso.append((iso, m))
        allp = np.median(profs, 0)
        out[name]["profile_all"] = {"n": np.round(allp, 4).tolist(), "peak_n": float(allp.max()),
                                    "min_n": float(allp.min())}
        allshape += shapes
    a = np.array(allshape)
    out["fiji_cells_both"] = {"n": len(a), "area_px_median": float(np.median(a[:, 0])),
                              "length_px_median": float(np.median(a[:, 1])),
                              "length_px_p10_p90": [float(v) for v in percentile_linear(a[:, 1], [10, 90])],
                              "minor_axis_px_median": float(np.median(a[:, 2])),
                              "inscribed_width_px_median": float(np.median(a[:, 3])),
                              "inscribed_width_px_p10_p90": [float(v) for v in percentile_linear(a[:, 3], [10, 90])]}
    # toy-model fit on the isolated profile (Targeting), relative to its background, rod width fixed at 0.85 um
    iso, m = alliso[0]
    rel = (iso * (m["P99"] - m["P1"]) + m["P1"]) / m["bg_B_adu"] - 1
    w_px = 0.85 / PX_UM
    s = OFFS >= -2
    f = optimize.least_squares(lambda q: profile_model(OFFS[s], *q, w_px) - rel[s], [0.8, 1.5, 0.3, 4.0],
                               bounds=([0, 0.1, 0, 0.5], [5, 8, 5, 20]))
    c, s1, h, s2 = (float(v) for v in f.x)
    out["toy_fit_isolated_targeting"] = {"w_px": w_px, "c": c, "sigma1_px": s1, "h": h, "sigma2_px": s2,
                                         "sigma1_um": s1 * PX_UM, "sigma2_um": s2 * PX_UM,
                                         "rel_peak": float(rel.max()), "rel_min": float(rel.min()),
                                         "rms": float(np.sqrt(np.mean(f.fun ** 2)))}
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    sys.exit(main())
