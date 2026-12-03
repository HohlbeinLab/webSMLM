"""Instance-segmentation metrics (spec docs/design/live-segmentation.md §13.13).

Pure numpy/scipy: no torch import, so the training and the baseline environments can both use it.
Inputs are integer label images on the same grid (0 = background); ids need not be consecutive.
"""
import numpy as np
from scipy import ndimage

from segmodel.train.norm import percentile_linear

THRESHOLDS = tuple(round(0.50 + 0.05 * i, 2) for i in range(10))   # 0.50:0.05:0.95


def area_gate(lab, lo=50, hi=500):
    """Inclusive instance area gate; background never counts as an instance."""
    g, n = relabel(lab)
    areas = np.bincount(g.ravel(), minlength=n + 1)
    keep = (areas >= lo) & (areas <= hi)
    keep[0] = False
    return relabel(np.where(keep[g], g, 0))[0]


def convention_k(ref, px_nm, width_um):
    """Prior-only expansion radius from gated references, before any prediction exists."""
    refs = ref if isinstance(ref, (list, tuple)) and len(ref) and isinstance(ref[0], np.ndarray) else [np.asarray(ref)]
    widths = [width(lab == label) for lab in refs for label in np.unique(lab) if label > 0]
    if not widths:
        return 0
    prior = width_um * 1000 / px_nm
    return max(0, round((float(np.median(widths)) - prior) / 2))


def expand(lab, k):
    """Euclidean nearest-label expansion, including scipy's deterministic tie convention."""
    lab = np.asarray(lab)
    result = lab.copy()
    if k <= 0 or not np.any(lab):
        return result
    distance, nearest = ndimage.distance_transform_edt(lab == 0, return_indices=True)
    fill = (lab == 0) & (distance <= k)
    result[fill] = lab[tuple(nearest[:, fill])]
    return result


def cas12a_diagnostics(ref, pred, tight, thresholds=THRESHOLDS, foreground=None, tight_row=None):
    """C5 uses the scored mask; unlit counts use the supplied ungated foreground."""
    ids = np.unique(ref)
    ids = ids[ids > 0]
    foreground = pred if foreground is None else foreground
    unlit = sum(np.count_nonzero((ref == label) & (foreground > 0)) < .1 * np.count_nonzero(ref == label) for label in ids)
    if tight_row is None:
        tight_row = image_metrics(tight, pred, thresholds)
    return {"c5_tight_mAP": summarise([tight_row], thresholds=thresholds)["pooled"]["mAP"],
            "unlit_ref_share": int(unlit) / len(ids) if len(ids) else None,
            "n_ref": len(ids), "n_unlit": int(unlit)}


def relabel(lab):
    """Consecutive ids 1..n in order of first appearance in raster order; returns (labels int32, n)."""
    lab = np.asarray(lab)
    if lab.ndim != 2:
        raise ValueError("labels must be a 2D image")
    if lab.size and lab.min() < 0:
        raise ValueError("labels must be >= 0")
    flat = lab.ravel().astype(np.int64)
    ids, first = np.unique(flat, return_index=True)
    keep = ids != 0
    ids, first = ids[keep], first[keep]
    order = ids[np.argsort(first, kind="stable")]
    lut = np.zeros(int(flat.max(initial=0)) + 1, dtype=np.int32)
    lut[order] = np.arange(1, len(order) + 1, dtype=np.int32)
    return lut[flat].reshape(lab.shape), len(order)


def overlap_table(g, p):
    """Sparse overlaps of two relabelled images: (gi, pj, inter) arrays plus per-label areas (index 0 = background)."""
    ng, npred = int(g.max(initial=0)), int(p.max(initial=0))
    area_g = np.bincount(g.ravel(), minlength=ng + 1)
    area_p = np.bincount(p.ravel(), minlength=npred + 1)
    both = (g > 0) & (p > 0)
    key = g[both].astype(np.int64) * (npred + 1) + p[both]
    k, inter = np.unique(key, return_counts=True)
    return k // (npred + 1), k % (npred + 1), inter, area_g, area_p


def match(gi, pj, iou, t):
    """One-to-one greedy matching at IoU >= t, by descending IoU (ties: lower G id, then lower P id).

    For t >= 0.5 this equals Hungarian matching: two pairs sharing a cell cannot both exceed 0.5.
    Returns a list of (g, p) pairs.
    """
    sel = iou >= t
    order = np.lexsort((pj[sel], gi[sel], -iou[sel]))
    used_g, used_p, pairs = set(), set(), []
    for a, b in zip(gi[sel][order], pj[sel][order]):
        if a not in used_g and b not in used_p:
            used_g.add(a)
            used_p.add(b)
            pairs.append((int(a), int(b)))
    return pairs


def boundary(mask):
    """Pixels of mask with a 4-neighbour outside the mask or outside the image."""
    m = np.pad(mask, 1, constant_values=False)
    inner = m[1:-1, 1:-1] & m[:-2, 1:-1] & m[2:, 1:-1] & m[1:-1, :-2] & m[1:-1, 2:]
    return mask & ~inner


def _lin_pct(v, q):
    return float(percentile_linear(v, q))


def hd95(a, b):
    """Symmetric 95th-percentile boundary distance (px, pixel centres) between two boolean masks."""
    ys, xs = np.nonzero(a | b)
    y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    ba, bb = boundary(a[y0:y1, x0:x1]), boundary(b[y0:y1, x0:x1])
    d_ab = ndimage.distance_transform_edt(~bb)[ba]      # from a's boundary to b's
    d_ba = ndimage.distance_transform_edt(~ba)[bb]
    return max(_lin_pct(d_ab, 95), _lin_pct(d_ba, 95))


def width(mask):
    """Maximum inscribed diameter in px: max EDT of the 2x nearest-upsampled mask, in fine px.

    Exact for straight axis-aligned rods of either parity (w rows -> w); the plain 2*max(EDT)-1
    reads even widths 1 px low.
    """
    ys, xs = np.nonzero(mask)
    crop = mask[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    fine = np.pad(np.kron(crop, np.ones((2, 2), dtype=bool)), 1, constant_values=False)
    return float(ndimage.distance_transform_edt(fine).max())


def image_metrics(gt, pred, thresholds=THRESHOLDS, px_nm=None):
    """Per-image counts and per-pair measurements, with optional image pitch for nm pooling."""
    gt, pred = np.asarray(gt), np.asarray(pred)
    if gt.shape != pred.shape:
        raise ValueError(f"shape mismatch {gt.shape} vs {pred.shape}")
    g, ng = relabel(gt)
    p, npr = relabel(pred)
    gi, pj, inter, area_g, area_p = overlap_table(g, p)
    iou = inter / (area_g[gi] + area_p[pj] - inter) if len(inter) else np.zeros(0)
    tp = [len(match(gi, pj, iou, t)) for t in thresholds]
    # split/merge: majority-overlap counts, independent of the TP accounting
    cov_g = inter / area_g[gi] if len(inter) else np.zeros(0)     # share of G_i inside P_j
    cov_p = inter / area_p[pj] if len(inter) else np.zeros(0)     # share of P_j inside G_i
    mp = np.bincount(pj[cov_g >= 0.5], minlength=npr + 1)[1:]     # per P: GT cells it swallows
    sg = np.bincount(gi[cov_p >= 0.5], minlength=ng + 1)[1:]      # per G: predictions it contains
    hd, dw = [], []
    for a, b in match(gi, pj, iou, 0.5):
        ma, mb = g == a, p == b
        hd.append(hd95(ma, mb))
        dw.append(width(mb) - width(ma))
    fg_u = np.count_nonzero((g > 0) | (p > 0))
    row = {
        "n_gt": ng, "n_pred": npr, "tp": tp,
        "fp": [npr - x for x in tp], "fn": [ng - x for x in tp],
        "merges": int(np.count_nonzero(mp >= 2)), "merged_gt": int(mp[mp >= 2].sum()),
        "splits": int(np.count_nonzero(sg >= 2)), "split_fragments": int(sg[sg >= 2].sum()),
        "hd95_px": hd, "width_err_px": dw,
        "foreground_iou": 1.0 if fg_u == 0 else np.count_nonzero((g > 0) & (p > 0)) / fg_u,
        "count_error": None if ng == 0 else (npr - ng) / ng,
    }
    if px_nm is not None:
        row["pixel_size_nm"] = float(px_nm)
    return row


def _ap(tp, fp, fn):
    d = tp + fp + fn
    return 1.0 if d == 0 else tp / d


def _f1(tp, fp, fn):
    d = 2 * tp + fp + fn
    return 1.0 if d == 0 else 2 * tp / d


def _median(v):
    return float(np.median(v)) if v else None


def summarise(per_image, px_nm=None, thresholds=THRESHOLDS):
    """Pool image_metrics() results into the headline numbers of one method x set.

    Headline = pooled: TP, FP and FN summed over the images per threshold, then AP = TP/(TP+FP+FN).
    The per-image mean is reported beside it.
    Convert pair measurements with their image pitch before pooling; px_nm applies to rows without pixel_size_nm.
    """
    T = len(thresholds)
    i50 = list(thresholds).index(0.5)
    tp = [sum(m["tp"][i] for m in per_image) for i in range(T)]
    fp = [sum(m["fp"][i] for m in per_image) for i in range(T)]
    fn = [sum(m["fn"][i] for m in per_image) for i in range(T)]
    ap = [_ap(tp[i], fp[i], fn[i]) for i in range(T)]
    img_ap = [[_ap(m["tp"][i], m["fp"][i], m["fn"][i]) for i in range(T)] for m in per_image]
    n_gt = sum(m["n_gt"] for m in per_image)
    hd = [x for m in per_image for x in m["hd95_px"]]
    dw = [x for m in per_image for x in m["width_err_px"]]
    merges = sum(m["merges"] for m in per_image)
    splits = sum(m["splits"] for m in per_image)
    def nm_values(key):
        values = []
        for row in per_image:
            if not row[key]:
                continue
            pitch = row.get("pixel_size_nm", px_nm)
            if pitch is None:
                return []
            values.extend(value * pitch for value in row[key])
        return values
    hd_nm, dw_nm = nm_values("hd95_px"), nm_values("width_err_px")
    counts = [m["count_error"] for m in per_image if m["count_error"] is not None]
    return {
        "thresholds": list(thresholds),
        "pooled": {"tp": tp, "fp": fp, "fn": fn, "ap": ap, "mAP": float(np.mean(ap)),
                   "F1_50": _f1(tp[i50], fp[i50], fn[i50]),
                   "precision_50": None if tp[i50] + fp[i50] == 0 else tp[i50] / (tp[i50] + fp[i50]),
                   "recall_50": None if tp[i50] + fn[i50] == 0 else tp[i50] / (tp[i50] + fn[i50])},
        "per_image_mean": {
            "ap": [float(np.mean([a[i] for a in img_ap])) for i in range(T)] if per_image else [],
            "mAP": float(np.mean([np.mean(a) for a in img_ap])) if per_image else None,
            "F1_50": float(np.mean([_f1(m["tp"][i50], m["fp"][i50], m["fn"][i50]) for m in per_image]))
            if per_image else None},
        "split_merge": {"merges": merges, "merged_gt": sum(m["merged_gt"] for m in per_image),
                        "splits": splits, "split_fragments": sum(m["split_fragments"] for m in per_image),
                        "merges_per_100": None if n_gt == 0 else 100 * merges / n_gt,
                        "splits_per_100": None if n_gt == 0 else 100 * splits / n_gt},
        "boundary": {"hd95_px_median": _median(hd), "hd95_px_mean": float(np.mean(hd)) if hd else None,
                     "hd95_nm_median": _median(hd_nm), "hd95_nm_mean": float(np.mean(hd_nm)) if hd_nm else None,
                     "n_pairs": len(hd)},
        "width": {"err_px_median": _median(dw), "abs_err_px_median": _median([abs(x) for x in dw]),
                  "err_nm_median": _median(dw_nm), "abs_err_nm_median": _median([abs(x) for x in dw_nm]),
                  "n_pairs": len(dw)},
        "foreground_iou": float(np.mean([m["foreground_iou"] for m in per_image])) if per_image else None,
        "count_error": float(np.mean(counts)) if counts else None,
        "n_images": len(per_image), "n_gt": n_gt,
    }
