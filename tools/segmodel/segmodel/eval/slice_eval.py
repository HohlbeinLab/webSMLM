"""Task S: score the slice model on the two real Cas12a fields and on synthetic val, with controls C1b, C2, C3, C5.

    python -m segmodel.eval.slice_eval --run temp/segmodel/runs/slice-1

Inference is the runtime's pipeline (spec §5-§6) on the native grid: percentiles over the whole image
(train/norm.py), reflect pad to a multiple of 16 (webSMLM's segPadReflect), one f32 forward with TF32 off,
crop, sigmoid, then webSMLM's segPostDistanceWatershed (fg 0.5, hMin 0.2, min area 0.1 um^2), all through
the bridge. Cas12a scores use the baseline's 50-500 px gate and are agreement with Fiji, not accuracy.
Synthetic val is true geometry: no 50-500 px gate (cells span 5-22 px across 65-160 nm), but the same
0.1 um^2 minimum area on both sides so sub-cell fragments cut by the crop do not count.
"""
import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage
from skimage.filters import threshold_otsu
from skimage.segmentation import expand_labels

from segmodel.bridge import KIT, Bridge
from segmodel.eval import metrics as M
from segmodel.eval.baselines import AREA_GATE, PIXEL_NM, area_gate, load_sets, score, table
from segmodel.train.norm import normalise_image, percentile_linear

REPO = KIT.parents[1]
NORM = {"lo": 1.0, "hi": 99.0, "invert": False, "clip": [-1.0, 2.0]}
MIN_AREA_UM2 = 0.1
PHASE0 = REPO / "temp" / "segmodel" / "runs" / "phase0-baseline" / "baseline"


def min_area_px(p_nm):
    return math.ceil(MIN_AREA_UM2 / (p_nm / 1000) ** 2)


def predict(model, bridge, img, device):
    """fg and dist maps (sigmoid, native grid) for one image, as the runtime computes them."""
    import torch
    H, W = img.shape
    Hp, Wp = -(-H // 16) * 16, -(-W // 16) * 16
    x = normalise_image(img, NORM)
    x = bridge.call("segPadReflect", x.ravel(), W, H, Wp, Hp).reshape(Hp, Wp)
    with torch.no_grad():
        z = model(torch.from_numpy(x)[None, None].to(device)).float()
    p = torch.sigmoid(z[0, :, :H, :W]).cpu().numpy()
    return p[0].astype(np.float32), p[1].astype(np.float32)


def post(bridge, fg, dist, p_nm, fg_thr=0.5, h_min=0.2):
    H, W = fg.shape
    return bridge.call("segPostDistanceWatershed", fg.ravel(), dist.ravel(), W, H,
                       {"fgThreshold": fg_thr, "hMin": h_min, "minAreaPx": min_area_px(p_nm)}).reshape(H, W)


def load_val(data_dir, n=None):
    files = sorted((Path(data_dir) / "val").glob("*.npz"))[:n]
    out = []
    for f in files:
        z = np.load(f)
        out.append((z["image"], z["labels"].astype(np.int32), json.loads(str(z["meta"]))["pixel_nm"]))
    return out


def synth_score(model, bridge, val, device, fg_thr=0.5, h_min=0.2):
    per = []
    for img, lab, p_nm in val:
        fg, d = predict(model, bridge, img, device)
        a = min_area_px(p_nm)
        per.append(M.image_metrics(area_gate(lab, a, 10 ** 9), post(bridge, fg, d, p_nm, fg_thr, h_min)))
    return M.summarise(per)


def load_model(path, device):
    import torch
    from segmodel.train.model import SegUNet
    ck = torch.load(path, map_location="cpu", weights_only=False)
    m = SegUNet(**ck["config"]).to(device).eval()
    m.load_state_dict(ck["model"])
    return m, ck


def tight_reference(img, fiji, raw=None):
    """C5: the reference regions cut to the bright pixels (global Otsu of the image), gated again afterwards.

    Fiji's regions are watershed polygons that spill into the dark gaps and background around each rod; this keeps
    only the cell pixels, so a prediction is scored on whether it finds the same rods, not the spill.
    `raw` = the ungated Fiji labels (C5b): those also bring in the bright part of every region the gate dropped.
    """
    return area_gate(np.where(img > threshold_otsu(img), fiji if raw is None else raw, 0))


def cell_stats(lab):
    g, n = M.relabel(lab)
    if n == 0:
        return {"n": 0, "area_px_median": None, "width_px_median": None}
    areas = np.bincount(g.ravel())[1:]
    widths = [M.width(g[s] == i + 1) for i, s in enumerate(ndimage.find_objects(g))]
    return {"n": n, "area_px_median": float(np.median(areas)), "width_px_median": float(np.median(widths))}


def _gray(img):
    lo, hi = percentile_linear(img, [1, 99])
    return np.clip((img - lo) / max(hi - lo, 1e-9), 0, 1)


def _edges(lab, k):
    L = np.kron(lab, np.ones((k, k), lab.dtype))
    e = np.zeros(L.shape, bool)
    e[:-1] |= L[:-1] != L[1:]
    e[1:] |= L[:-1] != L[1:]
    e[:, :-1] |= L[:, :-1] != L[:, 1:]
    e[:, 1:] |= L[:, :-1] != L[:, 1:]
    return e & (L > 0)


def overlay(path, img, pred, ref, fg, dist, k=3):
    """2x2 panel at k x: image + predicted contours (green) | image + Fiji contours (magenta) | fg | dist."""
    import imageio.v3 as iio
    up = lambda a: np.kron(a, np.ones((k, k)))
    g = np.repeat(up(_gray(img))[..., None], 3, -1)
    a, b = g.copy(), g.copy()
    a[_edges(pred, k)] = (0, 1, 0)
    b[_edges(ref, k)] = (1, 0, 1)
    gap = np.ones((g.shape[0], 6, 3))
    top = np.concatenate([a, gap, b], 1)
    bot = np.concatenate([np.repeat(up(fg)[..., None], 3, -1), gap, np.repeat(up(dist)[..., None], 3, -1)], 1)
    iio.imwrite(path, (np.concatenate([top, np.ones((6, top.shape[1], 3)), bot], 0) * 255).astype(np.uint8))


def rows_for(method, preds, refs, kind="agreement"):
    out = []
    for setname, sub in [(k, [k]) for k in refs] + [("cas12a-both", list(refs))]:
        out.append({"method": method, "set": setname, "kind": kind,
                    **score({k: preds[k] for k in sub}, {k: refs[k] for k in sub})})
    return out


def main(argv=None):
    import torch
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--run", type=Path, required=True)
    ap.add_argument("--data", type=Path, default=REPO / "temp" / "segmodel" / "data" / "slice2")
    ap.add_argument("--prev", type=Path, help="eval.json of an earlier round; its model-slice rows join the table")
    ap.add_argument("--ckpt", default="best.pt")
    a = ap.parse_args(argv)
    torch.backends.cudnn.allow_tf32 = torch.backends.cuda.matmul.allow_tf32 = False
    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model, ck = load_model(a.run / a.ckpt, dev)
    sets = load_sets()
    refs = {k: area_gate(lab) for k, (_, lab) in sets.items()}
    res = {"checkpoint": {"file": a.ckpt, "step": ck["step"], "val_mAP_subset": ck["val_mAP"]},
           "post": {"fg_threshold": 0.5, "h_min": 0.2, "min_area_um2": MIN_AREA_UM2,
                    "min_area_px_119nm": min_area_px(PIXEL_NM)}, "area_gate_px": list(AREA_GATE)}
    with Bridge() as b:
        maps = {k: predict(model, b, img, dev) for k, (img, _) in sets.items()}
        preds = {k: post(b, fg, d, PIXEL_NM) for k, (fg, d) in maps.items()}
        rows = rows_for("model-slice", preds, refs)
        val = load_val(a.data)
        syn = synth_score(model, b, val, dev)
        rows.append({"method": "model-slice", "set": f"synth-val ({len(val)})", "kind": "accuracy", **syn})
        # C3 split: the same synthetic val by packing (dense monolayers vs scattered cells)
        packs = [json.loads(str(np.load(f)["meta"]))["geometry"]["packing"] for f in sorted((a.data / "val").glob("*.npz"))]
        for pk in ("dense", "scattered"):
            sub = [v for v, q in zip(val, packs) if q == pk]
            if sub:
                rows.append({"method": "model-slice", "set": f"synth-val {pk} ({len(sub)})", "kind": "accuracy",
                             **synth_score(model, b, sub, dev)})
        # C1b (diagnostic, not a selector): neighbour-bounded expansion of the predicted labels by k px, k = 0..4
        for k_px in range(5):
            rows += rows_for(f"model-slice C1b-expand{k_px}", {k: expand_labels(v, k_px) for k, v in preds.items()}, refs,
                             "diagnostic")
        # C5 (diagnostic): the unexpanded prediction against the Fiji cells cut to Otsu-bright pixels
        tight = {k: tight_reference(sets[k][0], refs[k]) for k in refs}
        tight_raw = {k: tight_reference(sets[k][0], None, sets[k][1]) for k in refs}
        rows += rows_for("model-slice C5-tight-ref", preds, tight, "diagnostic")
        rows += rows_for("model-slice C5b-tight-ref-from-raw-labels", preds, tight_raw, "diagnostic")
        # C2: post-processing grid on the test fields (optimistic: tuned on test, never selects anything)
        grid = []
        for fg_t in (0.3, 0.5, 0.7):
            for h in (0.1, 0.2, 0.4):
                p = {k: post(b, fg, d, PIXEL_NM, fg_t, h) for k, (fg, d) in maps.items()}
                s = score(p, refs)["pooled"]
                grid.append({"fg_threshold": fg_t, "h_min": h, "mAP": s["mAP"], "F1_50": s["F1_50"]})
    res["rows"] = rows
    res["C2_grid_optimistic"] = grid
    res["per_field"] = {}
    for k in refs:
        fg_ref = refs[k] > 0
        res["per_field"][k] = {"pred": cell_stats(area_gate(preds[k])), "ref": cell_stats(refs[k]),
                               "ref_tight": cell_stats(tight[k]),
                               "pred_ungated_n": M.relabel(preds[k])[1],
                               "pred_fragments_below_gate": int((np.bincount(preds[k].ravel())[1:] < AREA_GATE[0]).sum()
                                                                - (np.bincount(preds[k].ravel())[1:] == 0).sum()),
                               "fg_fraction_pred": float(np.mean(maps[k][0] >= 0.5)),
                               "fg_fraction_ref_gated": float(np.mean(fg_ref))}
        overlay(a.run / f"overlay-{k}.png", sets[k][0], area_gate(preds[k]), refs[k], *maps[k])
    np.savez(a.run / "real_maps.npz", **{f"{k}_{n}": v for k, (fg, d) in maps.items() for n, v in (("fg", fg), ("dist", d))},
             **{f"{k}_labels": v for k, v in preds.items()})
    phase0 = []
    for m in ("watershed-default", "omnipose-tuned-on-test", "watershed-tuned-on-test"):
        for s in list(refs) + ["cas12a-both"]:
            f = PHASE0 / m / s / "metrics.json"
            if f.exists():
                phase0.append(json.loads(f.read_text(encoding="utf-8")))
    prev = []
    if a.prev:
        prev = [{**r, "method": "model-slice [round 1]"} for r in json.loads(a.prev.read_text(encoding="utf-8"))["rows"]
                if r["method"] == "model-slice"]
    res["phase0_rows"] = [{"method": r["method"], "set": r["set"], "mAP": r["pooled"]["mAP"]} for r in phase0]
    (a.run / "eval.json").write_text(json.dumps(res, indent=1), encoding="utf-8")
    md = [table(rows + prev + phase0), "", "C2 (optimistic, tuned on test): " +
          ", ".join(f"fg {g['fg_threshold']}/h {g['h_min']}: {g['mAP']:.3f}" for g in grid), ""]
    for k, v in res["per_field"].items():
        md.append(f"{k}: pred {v['pred']} | ref {v['ref']} | ref tight (C5) {v['ref_tight']} | ungated pred n {v['pred_ungated_n']} | "
                  f"fg frac pred {v['fg_fraction_pred']:.3f} vs ref {v['fg_fraction_ref_gated']:.3f}")
    (a.run / "eval.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    print("\n".join(md))


if __name__ == "__main__":
    sys.exit(main())
