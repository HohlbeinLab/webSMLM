"""Appearance priors measured on the two real Cas12a brightfield fields (the generator's ranges are drawn
around these numbers, never guessed).

    python -m segmodel.synth.measure_real                 # the measurements below, as JSON
    python -m segmodel.synth.measure_real --envelope N    # + the optics-prior envelope check (see envelope())

Cells = Fiji regions gated to 50-500 px (as the baseline). Free background = Fiji regions over 500 px,
eroded by 4 px so no cell halo enters, used only when it has >= 2,000 px (Scrambled is confluent and has
none). Levels are given in the units the network sees: n = (x - P1)/(P99 - P1) of the whole field.
The cross-section is sampled perpendicular to each cell's major axis (region moments) at three points
along the axis and averaged over cells. "Edge" cells have free background at 9 px on one side (almost no
Targeting cell has it on both); their profiles are flipped so that side is at +offsets.
The toy model of the edge profile (fit_edge_profile) is fitted to the median edge profile on offsets >= -2 px
(the other side holds the neighbours), relative to background B: I/B - 1 = c*G(s1)*t - h*G(s2)*t, t = the
normalised thickness of a rod of width w_px.
"""
import argparse
import json
import sys

import numpy as np
from scipy import ndimage, optimize
from skimage.measure import regionprops

from segmodel import paths
from segmodel.eval.baselines import area_gate, load_sets
from segmodel.eval.metrics import width
from segmodel.train.norm import percentile_linear

PX_UM = 0.119
OFFS = np.arange(-14, 14.5, 0.5)
# fit_edge_profile's bounds (c, s1, h, s2), and the amplitude c or h beyond which a hinge penalty (weight FIT_HINGE per
# unit over) applies: the toy model has a valley where a large core is cancelled by a large halo, and an unconstrained
# fit follows it to its bounds. Amplitudes up to FIT_CAP (the measured profiles need about 1) are not penalised.
FIT_LO, FIT_HI = (0.0, 0.3, 0.0, 0.5), (3.0, 8.0, 3.0, 20.0)
FIT_CAP, FIT_HINGE = 1.5, 1.0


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


def fit_edge_profile(offs, rel, w_px, cap=FIT_CAP, hinge=FIT_HINGE):
    """Least-squares fit of profile_model to rel (I/B - 1 at offsets offs, px) for a rod of width w_px.

    Returns {c, sigma1_px, h, sigma2_px, rms, on_bound, hinge_active}. c and h are bounded to [0, 3] and each carries a
    hinge penalty (hinge * its excess over `cap` as one more residual), so a bright core cannot be cancelled by an
    equally strong halo without paying for it; a profile whose amplitudes are below `cap` is recovered exactly.
    on_bound names the parameters within 1 % of their range of a bound, hinge_active the amplitudes above `cap` (set
    by the penalty as much as by the data): a fit that reports either is not a measurement of those parameters. rms is
    the data's."""
    offs, rel = np.asarray(offs, float), np.asarray(rel, float)

    def resid(q):
        return np.r_[profile_model(offs, q[0], q[1], q[2], q[3], w_px) - rel,
                     hinge * max(q[0] - cap, 0.0), hinge * max(q[2] - cap, 0.0)]

    f = optimize.least_squares(resid, [0.8, 1.5, 0.3, 4.0], bounds=(FIT_LO, FIT_HI))
    q = f.x
    span = np.array(FIT_HI) - np.array(FIT_LO)
    names = ("c", "sigma1_px", "h", "sigma2_px")
    on = [n for n, v, lo, hi, sp in zip(names, q, FIT_LO, FIT_HI, span) if v - lo < 0.01 * sp or hi - v < 0.01 * sp]
    return {"c": float(q[0]), "sigma1_px": float(q[1]), "h": float(q[2]), "sigma2_px": float(q[3]),
            "rms": float(np.sqrt(np.mean(f.fun[:-2] ** 2))), "on_bound": on,
            "hinge_active": [n for n, v in (("c", q[0]), ("h", q[2])) if v > cap]}


# --- the optics-prior envelope check -------------------------------------------------------------------------------
ENVELOPE_PX_NM = 119.0                 # the real fields' pixel size
ENVELOPE_SIZE_PX, ENVELOPE_MARGIN_PX = 256, 32
ENVELOPE_FIRST_INDEX = 900000          # scene indices of the envelope's draws (a dataset past this size reuses them: harmless)
ENVELOPE_MIN_ISOLATED = 3              # isolated cells a field needs for its edge-profile statistics
HALO_DEPTH = 0.02                      # n below background that counts as the dark halo
EDGE_RISE = 0.05                       # n above background a profile peak needs to count as a bright cell
STATS = ("peak_n", "min_n", "fwhm_px", "halo_px", "noise_frac", "span_frac")
STAT_TEXT = {"peak_n": "peak of the isolated edge profile (n)", "min_n": "minimum of it, offsets >= -2 px (n)",
             "fwhm_px": "its FWHM above background (px)", "halo_px": "its dark halo's width (px)",
             "noise_frac": "noise sigma / (P99 - P1) (Immerkaer)", "span_frac": "(P99 - P1) / 255"}


def halo_width(offs, p, bg):
    """(width, censored): the width (px) of the dip below background just outside the profile's FWHM edge on the +
    side, from the first to the last offset past the half-height edge where p < bg - HALO_DEPTH (0 if there is none),
    and whether the dip is still there at the last offset of the window, so the width is only a lower bound."""
    step = float(offs[1] - offs[0])
    half = bg + (p.max() - bg) / 2
    edge = offs[p >= half].max()
    dip = (offs > edge) & (p < bg - HALO_DEPTH)
    if not dip.any():
        return 0.0, False
    return float(offs[dip].max() - offs[dip].min() + step), bool(dip[-1])


def edge_stats(iso, bg_n):
    """peak_n, min_n (offsets >= -2 px: the other side holds neighbours), fwhm_px and halo_px (+ halo_censored, see
    halo_width) of the median isolated edge profile `iso` (n units, on OFFS) over the background level bg_n. The last
    three describe a bright peak and are left out for a profile whose peak does not rise EDGE_RISE above the
    background (a dark cell)."""
    out = {"peak_n": float(iso.max()), "min_n": float(iso[OFFS >= -2].min())}
    if iso.max() - bg_n >= EDGE_RISE:
        halo, censored = halo_width(OFFS, iso, bg_n)
        out.update(fwhm_px=fwhm(OFFS, iso, bg_n), halo_px=halo, halo_censored=censored)
    return out


def field_stats(m, iso):
    """The six statistics of one field from field_measures' result and its isolated profiles (a list of profiles on
    OFFS; edge statistics need ENVELOPE_MIN_ISOLATED of them and a free background, else they are left out)."""
    out = {"noise_frac": float(m["noise_sigma_n_immerkaer"]), "span_frac": float((m["P99"] - m["P1"]) / 255)}
    if len(iso) >= ENVELOPE_MIN_ISOLATED and "bg_n" in m:
        out.update(edge_stats(np.median(iso, 0), m["bg_n"]))
    return out


def fiji_like(labels, min_bg_px=500):
    """The generator's labels as Fiji's regions: every connected background region over min_bg_px becomes a region of
    its own (field_measures reads regions over 500 px as free background)."""
    bg, nb = ndimage.label(labels == 0)
    out = labels.astype(np.int32).copy()
    big = np.nonzero(np.bincount(bg.ravel())[1:] > min_bg_px)[0] + 1
    out[np.isin(bg, big)] = bg[np.isin(bg, big)] + int(labels.max())
    return out


def synthetic_field_stats(scene):
    """field_stats of a generated scene (its 8-bit-exported image and its exact labels)."""
    m, _, iso, _ = field_measures(scene["image"].astype(np.float64), fiji_like(scene["labels"]))
    return field_stats(m, iso)


def classify(real, lo, hi):
    return "IN" if lo <= real <= hi else ("OUT (below)" if real < lo else "OUT (above)")


def envelope_table(real, stats):
    """The envelope per statistic: real is {field: {statistic: value}}, stats the synthetic scenes' dicts. Returns
    {statistic: {description, n, real, p5_p95, median, verdict}} (verdict per real field: IN / OUT (below|above)); the
    halo row also has `censored` (per real field) and `n_censored` (scenes), whose halo is only a lower bound."""
    out = {}
    for k in STATS:
        v = np.array([d[k] for d in stats if k in d], float)
        row = {"description": STAT_TEXT[k], "n": int(len(v)), "real": {f: r[k] for f, r in real.items() if k in r}}
        if len(v):
            lo, hi = (float(x) for x in percentile_linear(v, [5, 95]))
            row.update(p5_p95=[lo, hi], median=float(np.median(v)),
                       verdict={f: classify(r, lo, hi) for f, r in row["real"].items()})
        if k == "halo_px":
            row.update(censored={f: bool(r.get("halo_censored", False)) for f, r in real.items() if k in r},
                       n_censored=sum(bool(d.get("halo_censored", False)) for d in stats if k in d))
        out[k] = row
    return out


def envelope_line(k, row):
    """One printed line of the table: the statistic, the scenes' P5-P95 and each real field's value with its verdict
    (a censored halo is marked, since its value is a lower bound)."""
    rng = "n/a" if "p5_p95" not in row else f"{row['p5_p95'][0]:.3f} to {row['p5_p95'][1]:.3f}"
    cens = row.get("censored", {})
    real_text = ", ".join(f"{f} {v:.3f} {row['verdict'][f]}" + (" (censored: the dip reaches the window end)" if cens.get(f) else "")
                          for f, v in row["real"].items() if "verdict" in row)
    return f"{k:11s} {row['description']:42s} synthetic P5-P95 {rng} (n {row['n']}); real: {real_text or 'n/a'}"


def envelope_scenes(n, cfg, wb, ib, first=ENVELOPE_FIRST_INDEX, size_px=ENVELOPE_SIZE_PX, on_scene=None):
    """n generated scenes from the generator's own priors at 119 nm with the processed 8-bit export (the real fields
    are 8-bit), as field statistics. Scenes are generate_scene's (redraw rules included), so a scattered scene with
    isolated cells, a colony and a confluent monolayer all appear in their prior proportions."""
    from segmodel.synth import generate
    ov = {"pixel_nm": ENVELOPE_PX_NM, "export8": True, "size_px": size_px, "margin_px": ENVELOPE_MARGIN_PX}
    out = []
    for i in range(n):
        out.append(synthetic_field_stats(generate.generate_scene(cfg["synth"]["seed"], first + i, "train", cfg, wb, ib, ov)))
        if on_scene:
            on_scene(i, out[-1])
    return out


def real_field_stats():
    """{field: statistics} of the real Cas12a fields (the isolated-cell statistics only where a field has isolated
    cells: Targeting). Raises SegmodelError (load_sets) naming the missing field."""
    real = {}
    for name, (img, fiji) in load_sets().items():
        m, _, iso, _ = field_measures(img.astype(np.float64), fiji.astype(np.int32))
        real[name] = field_stats(m, iso)
    return real


def envelope(ctx, n, real=None, size_px=ENVELOPE_SIZE_PX):
    """The optics-prior envelope check: n generated scenes against the real fields' statistics. Prints a table (per
    statistic the real value, the scenes' P5-P95 and IN / OUT) and writes <work>/envelope/envelope.json; returns the
    table. It only reports: a real value outside the envelope may widen a prior in default.toml only in a commit of
    its own, informed by a test field; a censored halo (halo_width) is only a lower bound, so an OUT on it needs a
    wider profile window before it counts as evidence. `real` replaces the measured real fields (tests)."""
    from segmodel.bridge import Bridge, IscBridge
    from segmodel.synth import generate
    real = real_field_stats() if real is None else real
    module, src = generate._module(ctx)
    with Bridge() as wb, IscBridge(module, src.sha256) as ib:
        stats = envelope_scenes(n, ctx.cfg, wb, ib, size_px=size_px)
    table = envelope_table(real, stats)
    for k, row in table.items():
        print(envelope_line(k, row))
    path = ctx.work.root / "envelope" / "envelope.json"
    paths.atomic_write(path, json.dumps({"n_scenes": n, "pixel_nm": ENVELOPE_PX_NM, "size_px": size_px,
                                         "dataset_seed": ctx.cfg["synth"]["seed"], "first_index": ENVELOPE_FIRST_INDEX,
                                         "real": real, "statistics": table}, indent=1) + "\n")
    print(f"wrote {path}")
    return table


def _scene_count(text):
    n = int(text)
    if n < 1:
        raise argparse.ArgumentTypeError(f"{text} is not a scene count (at least 1)")
    return n


def main(argv=None):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(prog="python -m segmodel.synth.measure_real", description=__doc__.split("\n")[0])
    ap.add_argument("--envelope", type=_scene_count, metavar="N", help="render N (>= 1) scenes from the generator's "
                    "priors and compare their statistics with the real fields' (writes <work>/envelope/envelope.json)")
    ap.add_argument("--work-dir", help="the work dir (default: the kit's)")
    ap.add_argument("--set", action="append", default=[], metavar="section.key=value", help="a config override")
    a = ap.parse_args(argv)
    if a.envelope is not None:
        from segmodel import cli
        envelope(cli.context(cli._parser().parse_args(
            ["synth", *(["--work-dir", a.work_dir] if a.work_dir else []), *[x for v in a.set for x in ("--set", v)]])),
            a.envelope)
        return 0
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
    fit = fit_edge_profile(OFFS[s], rel[s], w_px)
    out["toy_fit_isolated_targeting"] = {"w_px": w_px, **fit, "sigma1_um": fit["sigma1_px"] * PX_UM,
                                         "sigma2_um": fit["sigma2_px"] * PX_UM,
                                         "rel_peak": float(rel.max()), "rel_min": float(rel.min())}
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    sys.exit(main())
