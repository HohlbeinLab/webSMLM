"""Rasterisation of capsule scenes (spec 13.9.3 step 2, 6.1): labels, distance targets and volume fractions.

Coordinates are those of `geometry` (um, origin top-left, pixel j spans [j, j+1) * pitch). Sizes are (ny, nx)
pixel counts; a plain int means square. The sub-sample lattice has g samples per camera pixel and axis
(g = 2 * bf_upscale); a sub-sample belongs to a capsule when its centre lies within r of the segment.
"""
import numpy as np

from segmodel.eval.metrics import relabel
from segmodel.synth.geometry import _pt_seg, capsules
from segmodel.train.instance_targets import normalised_edt

SEPTUM_SIGMA_UM = 0.15   # septum profile exp(-(s / 0.15 um)^2)


def _shape(n):
    return (int(n), int(n)) if np.ndim(n) == 0 else (int(n[0]), int(n[1]))


def rasterise_lattice(caps, n_px, p_um, g):
    """Lattice labels (1..n by capsule row, 0 = background, int32) and the per-instance max-normalised
    Euclidean distance (float32, 0 on background) on the (ny*g, nx*g) sub-sample lattice.

    The distance is the shared `normalised_edt` (the EDT to the nearest sample not in the instance, other
    instances count as not in it) of the capsule's own unclipped box. The box keeps one sample of margin, so its
    edge is background and the helper's edge padding never applies; a cell cut by the canvas edge keeps its
    whole-cell normalisation. Where two capsules overlap the lower row id keeps the sample.
    """
    ny, nx = _shape(n_px)
    s = p_um / g
    lab = np.zeros((ny * g, nx * g), np.int32)
    dist = np.zeros((ny * g, nx * g), np.float32)
    for k, c in enumerate(caps, 1):
        ax, ay, bx, by, r = float(c["ax"]), float(c["ay"]), float(c["bx"]), float(c["by"]), float(c["r"])
        x0, x1 = int(np.floor((min(ax, bx) - r) / s)) - 1, int(np.ceil((max(ax, bx) + r) / s)) + 1
        y0, y1 = int(np.floor((min(ay, by) - r) / s)) - 1, int(np.ceil((max(ay, by) + r) / s)) + 1
        cx0, cx1, cy0, cy1 = max(x0, 0), min(x1, nx * g), max(y0, 0), min(y1, ny * g)
        if cx0 >= cx1 or cy0 >= cy1:
            continue
        yy, xx = np.mgrid[y0:y1, x0:x1]
        m = _pt_seg((xx + 0.5) * s, (yy + 0.5) * s, ax, ay, bx, by) <= r
        if not m.any():
            continue
        e = normalised_edt(m)
        sub = np.s_[cy0 - y0:cy1 - y0, cx0 - x0:cx1 - x0]
        win = np.s_[cy0:cy1, cx0:cx1]
        put = m[sub] & (lab[win] == 0)
        lab[win][put] = k
        dist[win][put] = e[sub][put]
    return lab, dist


def _blocks(a, g):
    h, w = a.shape[0] // g, a.shape[1] // g
    return a.reshape(h, g, w, g).transpose(0, 2, 1, 3).reshape(h, w, g * g)


def to_camera(lab_f, dist_f, g):
    """Camera labels by the >= 50 % rule (ties: higher id) and dist = block mean of the pixel's own label."""
    blk = _blocks(lab_f, g)
    srt, half = np.sort(blk, -1), g * g // 2
    c0, c1 = srt[..., half - 1], srt[..., half]   # a label holding >= half the block covers one of these
    n0, n1 = (blk == c0[..., None]).sum(-1), (blk == c1[..., None]).sum(-1)
    lab = np.where((c1 > 0) & (2 * n1 >= g * g), c1, np.where((c0 > 0) & (2 * n0 >= g * g), c0, 0))
    own = blk == lab[..., None]
    dist = np.where(lab > 0, (_blocks(dist_f, g) * own).mean(-1), 0).astype(np.float32)
    return lab.astype(np.int32), dist


def labels_and_dist(caps, n_px, p_um, g):
    """(labels int32, dist float32) on the (ny, nx) camera canvas: the 50 % rule, ids consecutive in raster order
    of first appearance (a cell that never covers half a pixel gets no id), dist per instance max-normalised."""
    lab_f, dist_f = rasterise_lattice(caps, n_px, p_um, g)
    lab, dist = to_camera(lab_f, dist_f, g)
    return relabel(lab)[0], dist


def _add_slab(out, cap, s, dz, z0=0.0):
    """Add one body's volume fractions to out[slice, optics cell]: axis at height r + z0, height span r + z0 +- h(d),
    h = sqrt(r^2 - d^2) times the septum factor; overlap with each slice / dz, box-averaged 2x2."""
    ax, ay, bx, by, r, sd = (float(cap[k]) for k in ("ax", "ay", "bx", "by", "r", "septum_d"))
    ny, nx = out.shape[1] * 2, out.shape[2] * 2
    x0, x1 = int(np.floor((min(ax, bx) - r) / s)) - 1, int(np.ceil((max(ax, bx) + r) / s)) + 1
    y0, y1 = int(np.floor((min(ay, by) - r) / s)) - 1, int(np.ceil((max(ay, by) + r) / s)) + 1
    x0, x1 = max(x0 - x0 % 2, 0), min(x1 + x1 % 2, nx)               # even bounds: whole optics cells
    y0, y1 = max(y0 - y0 % 2, 0), min(y1 + y1 % 2, ny)
    if x0 >= x1 or y0 >= y1:
        return
    yy, xx = np.mgrid[y0:y1, x0:x1]
    px, py = (xx + 0.5) * s, (yy + 0.5) * s
    d = _pt_seg(px, py, ax, ay, bx, by)
    h = np.sqrt(np.clip(r * r - d * d, 0, None))
    if sd:
        dx, dy = bx - ax, by - ay
        ln = np.hypot(dx, dy)
        u = ((px - (ax + bx) / 2) * dx + (py - (ay + by) / 2) * dy) / ln if ln > 0 else np.zeros_like(px)
        h = h * (1 - sd * np.exp(-((u / SEPTUM_SIGMA_UM) ** 2)))
    lo, hi = r + z0 - h, r + z0 + h
    if not (h > 0).any():
        return
    for k in range(max(int(np.floor(lo[h > 0].min() / dz)), 0), min(int(np.ceil((2 * r + z0) / dz)), out.shape[0])):
        ov = np.clip(np.minimum(hi, (k + 1) * dz) - np.maximum(lo, k * dz), 0, None) / dz
        blk = ov.reshape((y1 - y0) // 2, 2, (x1 - x0) // 2, 2).mean((1, 3))
        out[k, y0 // 2:y1 // 2, x0 // 2:x1 // 2] += blk


def volume_fractions(caps, debris, n, pitch_um, slice_um, z_top_um, z_off=None):
    """(f_cells, f_debris) float32 [slices, ny, nx] on the optics grid of pitch `pitch_um` (= p / bf_upscale).

    Slices of `slice_um` run from 0 to z_top_um. A cell lies with its axis at height r + z_off (z_off = 0 when None)
    and spans that +- h(d) at lateral distance d from the axis, h(d) = sqrt(r^2 - d^2) (a dividing cell's h is scaled
    by 1 - d_sep * exp(-(s / 0.15 um)^2), s the axis coordinate from mid-cell). A debris disc (x, y, radius) is a
    sphere resting on the coverslip, the same chord rule. Per slice f = overlap / dz per sub-sample (lattice
    pitch/2), averaged 2x2 to optics cells; cells are capped at 1 where capsules overlap.
    """
    ny, nx = _shape(n)
    n_sl = max(int(np.ceil(z_top_um / slice_um - 1e-9)), 1)
    f_c = np.zeros((n_sl, ny, nx), np.float32)
    f_d = np.zeros((n_sl, ny, nx), np.float32)
    s = pitch_um / 2
    for k, c in enumerate(caps):
        _add_slab(f_c, c, s, slice_um, 0.0 if z_off is None else float(z_off[k]))
    for x, y, rho in np.asarray(debris, float).reshape(-1, 3):
        _add_slab(f_d, capsules([(x, y, x, y, rho)])[0], s, slice_um)
    np.minimum(f_c, 1.0, out=f_c)
    np.minimum(f_d, 1.0, out=f_d)
    return f_c, f_d
