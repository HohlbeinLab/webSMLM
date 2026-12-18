"""Reference pipeline (spec §5, §6, §11): torch for the network only; percentiles, normalisation, sizes,
resampling, padding, OOD windows/score and post-processing are webSMLM's own JS through the bridge."""
import math

import numpy as np
import torch
import torch.nn.functional as F

from ..export.graph import run_graph
from ..train.model import head_outputs


def desc_for(cfg, graph):
    """Minimal inference description for training validation; export adds provenance. The outputs are named from
    the graph's head (OUTPUT_NAMES); the post-processing is [postprocess] id, flow-tracking with its three own params."""
    m, inp, ood, pp = cfg["model"], cfg["input"], cfg["ood"], cfg["postprocess"]
    params = {"fg_threshold": .5, "h_min": .2, "min_area_um2": cfg["tune"]["min_area_um2"]}
    if pp["id"] == "flow-tracking":
        params.update({k: pp[k] for k in ("iters", "min_sink_count", "sink_dist_min")})
    return {
        "input": {"channels": 1, "modality": m["modalities"],
                  "pixel_size_nm": {"min": m["pixel_size_min_nm"], "max": m["pixel_size_max_nm"]},
                  "normalisation": {"kind": "percentile", "lo": inp["norm_lo_pct"], "hi": inp["norm_hi_pct"],
                                    "clip": inp["clip"], "invert": inp["invert"]},
                  "pad": {"multiple": 2 ** m["levels"], "mode": "reflect"}},
        "graph": {"ops": graph, "outputs": head_outputs(next(op["cout"] for op in graph if op["id"] == "head"))},
        "postprocess": {"id": pp["id"], "params": params},
        "ood": dict(ood),
    }



def network_input(desc, img, w, h, pxnm, bridge):
    """The runtime's normalised/resampled/padded network input, also used by the proxy gate."""
    norm, P = desc["input"]["normalisation"], desc["input"]["pad"]["multiple"]
    raw = np.asarray(img, np.float32).ravel()
    lo, hi = bridge.call("segPercentile", raw, [norm["lo"], norm["hi"]])
    xn = bridge.call("segNormalise", raw, float(lo), float(hi), norm)
    plan = bridge.call("segSizePlan", desc["input"]["pixel_size_nm"], w, h, float(pxnm))
    W2, H2, f = plan["W2"], plan["H2"], plan["f"]
    x = xn if f == 1 else bridge.call("segResample", xn, w, h, W2, H2)
    Wp, Hp = -(-W2 // P) * P, -(-H2 // P) * P
    xp = bridge.call("segPadReflect", x, W2, H2, Wp, Hp).reshape(1, 1, Hp, Wp)
    return xp, plan, xn, Wp, Hp


def forward_maps(desc, weights, img, w, h, pxnm, bridge, executor=None):
    xp, plan, xn, Wp, Hp = network_input(desc, img, w, h, pxnm, bridge)
    W2, H2, f = plan["W2"], plan["H2"], plan["f"]
    g, feature = desc["graph"], desc["ood"]["feature"]
    device = next(iter(weights.values()))[0].device
    outs, feat = (executor or run_graph)(g["ops"], g["outputs"], weights, torch.from_numpy(xp).to(device), feature)
    feat = feat.detach().cpu()
    maps = []
    for m in outs:
        m = np.ascontiguousarray(m[:H2, :W2].detach().cpu().numpy(), np.float32)
        if f != 1:
            m = bridge.call("segResample", m.ravel(), W2, H2, w, h).reshape(h, w)
        maps.append(m)
    C, FH, FW = feat.shape
    lv = int(round(math.log2(Wp // FW)))
    windows = bridge.call("segOodWindows", np.ascontiguousarray(feat.numpy(), np.float32).ravel(),
                          C, FW, FH, lv, W2, H2, desc["ood"]["window_px"])
    nres = None
    if f != 1:
        nres = F.interpolate(torch.from_numpy(np.asarray(xn, np.float32).reshape(1, 1, h, w)), size=(H2, W2),
                             mode="bilinear", align_corners=False, antialias=True)[0, 0].numpy()
    return {"f": f, "pT": plan["pT"], "W2": W2, "H2": H2, "maps": maps, "C": C,
            "windows": [np.asarray(v, np.float64) for v in windows], "norm_resampled": nres}


def finish(desc, fm, ood, pxnm, bridge, fg_threshold=None):
    """ood: {"mean","std" f32 [C], "ref" f32 [n,C]} as the runtime decodes them. -> score, labels, ..., the maps
    (flow_y and flow_x too when the model has them)."""
    pp, maps = desc["postprocess"]["params"], dict(zip((q["name"] for q in desc["graph"]["outputs"]), fm["maps"]))
    fg, dist = maps["foreground"], maps["distance"]
    h, w = fg.shape
    sc = bridge.call("segOodScore", fm["windows"], ood["mean"], ood["std"], ood["ref"].astype(np.float32).ravel(),
                     int(ood["ref"].shape[0]), int(desc["ood"]["k"]))
    min_area = int(bridge.call("segMinAreaPx", float(pp["min_area_um2"]), float(pxnm)))
    o = {"fgThreshold": fg_threshold or pp["fg_threshold"], "hMin": pp["h_min"], "minAreaPx": min_area}
    if desc["postprocess"]["id"] == "flow-tracking":
        labels = bridge.call("segPostFlowTracking", fg.ravel(), dist.ravel(), maps["flow_y"].ravel(), maps["flow_x"].ravel(),
                             w, h, {**o, "iters": pp["iters"], "minSinkCount": pp["min_sink_count"], "sinkDistMin": pp["sink_dist_min"]})
    else:
        labels = bridge.call("segPostDistanceWatershed", fg.ravel(), dist.ravel(), w, h, o)
    flows = {k: maps[k] for k in ("flow_y", "flow_x") if k in maps}
    return {"score": float(sc["score"]), "labels": labels.reshape(h, w).astype(np.int32),
            "n_cells": int(labels.max()) if labels.size else 0, "min_area_px": min_area, "fg": fg, "dist": dist, **flows}
