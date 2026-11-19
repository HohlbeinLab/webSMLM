"""`segmodel.py fixtures` (spec §14): the seeded-init browser test fixtures A and B with their cases files,
and with --bench a seeded-init file of the v1 topology for the latency bench."""
import hashlib
import math
import sys
from pathlib import Path

import numpy as np
import torch

from ..bridge import Bridge
from ..eval.pipeline import finish, forward_maps
from ..train.model import SegUNet, randomise_bn
from ..train.norm import percentile_linear
from .fold import fold_bn, quantise
from .graph import to_torch
from .reader import read_segmodel
from .selftest import checker_scene, make_selftest, rod_scene
from .writer import dumps, write_safetensors, write_segmodel

BUDGET_BYTES = 204_800
_FG = {"name": "foreground", "from": "head", "channel": 0, "act": "sigmoid"}
_DIST = {"name": "distance", "from": "head", "channel": 1, "act": "sigmoid"}

# cases: (name, w, h, pxnm, rod_scene seed; None = checker_scene). The first case is `native`.
FIXTURES = [
    {"id": "tiny-d2-bilinear-f16", "name": "Tiny A", "version": "1.0.0",
     "levels": 2, "base": 4, "convs": 2, "upsample": "bilinear", "outputs": [_FG, _DIST], "dtype": "F16",
     "pixel_size_nm": {"min": 65.0, "max": 160.0},
     "normalisation": {"kind": "percentile", "lo": 1.0, "hi": 99.0, "clip": [-1.0, 2.0], "invert": False},
     "h_min": 0.2, "min_area_um2": 0.05,
     "ood_feature": "bott.conv1", "window_px": 64, "k": 5, "ref_dtype": np.float16,
     "selftest_seed": 11, "first_seed": 20261112, "ref_seeds": range(100, 108), "ref_pxnm": 100.0,
     "cases": [("native", 33, 29, 100.0, 1), ("up", 20, 18, 250.0, 2), ("down", 28, 24, 40.0, 3),
               ("ood", 24, 20, 100.0, None)]},
    {"id": "tiny-d3-nearest-i8", "name": "Tiny B with a long display name", "version": "1.0.0",
     "levels": 3, "base": 6, "convs": 1, "upsample": "nearest", "dtype": "I8",
     "outputs": [_FG, _DIST, {"name": "aux", "from": "head", "channel": 2, "act": "none"}],
     "pixel_size_nm": {"min": 80.0, "max": 200.0, "nominal": 120.0},
     "normalisation": {"kind": "percentile", "lo": 0.5, "hi": 99.5, "clip": None, "invert": True},
     "h_min": 0.1, "min_area_um2": 0.02,
     "ood_feature": "bott.conv0", "window_px": 64, "k": 3, "ref_dtype": np.float32,
     "selftest_seed": 12, "first_seed": 20261113, "ref_seeds": range(200, 208), "ref_pxnm": 120.0,
     "cases": [("native", 33, 29, 120.0, 4), ("up", 20, 18, 250.0, 5), ("down", 28, 24, 40.0, 6),
               ("ood", 24, 20, 120.0, None)]},
]

BENCH = {"id": "rod-bf-unet16-seeded", "name": "Seeded v1 topology (latency bench)", "version": "0.0.0",
         "levels": 4, "outputs": [_FG, _DIST], "pixel_size_nm": {"min": 65.0, "max": 160.0},
         "normalisation": {"kind": "percentile", "lo": 1.0, "hi": 99.0, "clip": [-1.0, 2.0], "invert": False},
         "h_min": 0.2, "min_area_um2": 0.1, "ood_feature": "bott.conv1", "window_px": 256, "k": 5}


def describe(spec, ops, fg_threshold, ood_threshold, n_ref):
    """The model description (§3.4 key order; the writer appends `tensors`)."""
    return {
        "schema": "webSMLM-segmodel/1",
        "id": spec["id"], "name": spec["name"], "version": spec["version"],
        "created": "2026-11-12T00:00:00Z",
        "task": "instance-segmentation",
        "description": f"Seeded-init test fixture ({spec['id']}); not trained, no accuracy.",
        "licence": {"spdx": "MIT", "url": "https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE"},
        "citation": [{"text": "webSMLM test fixture (seeded initialisation)", "doi": None}],
        "training_data": {"sha256": hashlib.sha256(b"seeded-init fixture").hexdigest(),
                          "sources": [{"name": "none", "kind": "synthetic", "licence": "MIT", "n_images": 0}],
                          "split_rule": "none: seeded-init test fixture", "test_only": []},
        "input": {"channels": 1, "modality": ["brightfield"], "pixel_size_nm": dict(spec["pixel_size_nm"]),
                  "normalisation": dict(spec["normalisation"]), "pad": {"multiple": 2 ** spec["levels"], "mode": "reflect"}},
        "graph": {"ops": ops, "outputs": [dict(q) for q in spec["outputs"]]},
        "postprocess": {"id": "distance-watershed",
                        "params": {"fg_threshold": fg_threshold, "h_min": spec["h_min"], "min_area_um2": spec["min_area_um2"]}},
        "ood": {"feature": spec["ood_feature"], "window_px": spec["window_px"], "k": spec["k"], "metric": "rms-standardised",
                "threshold": ood_threshold, "margin": 1.1, "n_reference": n_ref, "n_calibration": 0},
        "metrics": {"evaluated": "2026-11-12", "sets": []},
        "parity": {"atol": 1e-4, "rtol": 1e-3},
    }


def ood_reference(desc, W, imgs, pxnm, dtype, b):
    """Window features of the reference images, standardised (§11.2.5): std floored at 1e-3 × its median over
    channels (1e-3 when that is 0), vectors clipped to ±1e3 before the cast. -> (mean f32, std f32, ref stored)."""
    G = np.stack([v for img in imgs for v in forward_maps(desc, W, img, img.shape[1], img.shape[0], pxnm, b)["windows"]])
    mean, std = G.mean(0), G.std(0)
    med = float(np.median(std))
    std = np.maximum(std, 1e-3 * med if med > 0 else 1e-3)
    return mean.astype(np.float32), std.astype(np.float32), np.clip((G - mean) / std, -1e3, 1e3).astype(dtype)


def _rejection(fin, thr):
    if not fin["native"]["score"] < thr < fin["ood"]["score"]:
        return f"OOD scores native {fin['native']['score']:.4g} and ood {fin['ood']['score']:.4g} do not straddle {thr:.4g}"
    for name, r in fin.items():
        if not 2 <= r["n_cells"] <= 10000:
            return f"case {name} has {r['n_cells']} cells"
        if not (np.std(r["fg"]) > 0 and np.std(r["dist"]) > 0):
            return f"case {name} has a constant map"
    return None


def make_fixture(spec, out_dir, producer, b):
    imgs = {c[0]: rod_scene(c[1], c[2], c[4]) if c[4] is not None else checker_scene(c[1], c[2]) for c in spec["cases"]}
    native = spec["cases"][0]
    for attempt in range(10):
        seed = spec["first_seed"] + attempt
        torch.manual_seed(seed)
        model = SegUNet(spec["levels"], spec["base"], spec["convs"], spec["upsample"], True, 1, len(spec["outputs"]))
        randomise_bn(model, torch.Generator().manual_seed(seed))
        model.eval()
        folded = fold_bn(model)
        desc = describe(spec, model.to_graph(), fg_threshold=0.5, ood_threshold=1.0, n_ref=8)
        # Head scaling (§14): every output's logits on the native case get mean 0 and standard deviation 3, so
        # few pixels sit near any threshold. Centring matters: an untrained net's logits vary by ~1e-2 around
        # a level ~1e-1, and scaling that level by 3/std saturates every sigmoid (0 cells).
        logits = {**desc, "graph": {**desc["graph"], "outputs": [{**q, "act": "none"} for q in desc["graph"]["outputs"]]}}
        fm0 = forward_maps(logits, to_torch(folded), imgs[native[0]], native[1], native[2], native[3], b)
        m64 = [m.astype(np.float64) for m in fm0["maps"]]
        if min(np.std(m) for m in m64) == 0:
            print(f"segmodel fixtures: {spec['id']} attempt {attempt} rejected — constant logits on the native case")
            continue
        for q, m in zip(desc["graph"]["outputs"], m64):
            c, s = q["channel"], 3 / np.std(m)
            folded["head"][0][c] *= s
            folded["head"][1][c] = (folded["head"][1][c] - np.mean(m)) * s
        stored, deployed = quantise(folded, spec["dtype"])
        W = to_torch(deployed)
        mean32, std32, ref_stored = ood_reference(desc, W, [rod_scene(64, 64, s) for s in spec["ref_seeds"]],
                                                  spec["ref_pxnm"], spec["ref_dtype"], b)
        ood = {"mean": mean32, "std": std32, "ref": ref_stored.astype(np.float32)}
        desc["ood"]["n_reference"] = len(ref_stored)
        fm = {c[0]: forward_maps(desc, W, imgs[c[0]], c[1], c[2], c[3], b) for c in spec["cases"]}
        fgi = [q["name"] for q in desc["graph"]["outputs"]].index("foreground")
        fg_thr = float(np.clip(round(float(np.median(fm["native"]["maps"][fgi])), 4), 0.05, 0.95))
        desc["postprocess"]["params"]["fg_threshold"] = fg_thr
        fin = {c[0]: finish(desc, fm[c[0]], ood, c[3], b) for c in spec["cases"]}
        thr = math.sqrt(fin["native"]["score"] * fin["ood"]["score"])
        reason = _rejection(fin, thr)
        if reason is None:
            break
        print(f"segmodel fixtures: {spec['id']} attempt {attempt} rejected — {reason}")
    else:
        sys.exit(f"segmodel fixtures: {spec['id']} found no seed with valid cases in 10 tries — report it.")

    desc["ood"]["threshold"] = thr
    sin, sout = make_selftest(desc, W, 32, spec["selftest_seed"], b)
    tensors = {**stored, "ood.mean": mean32, "ood.std": std32, "ood.reference": ref_stored,
               "selftest.input": sin, "selftest.output": sout}
    path = write_segmodel(out_dir, desc, tensors, producer)

    norm, cases, ct = desc["input"]["normalisation"], [], {}
    for name, w, h, pxnm, _ in spec["cases"]:
        f, r = fm[name], fin[name]
        cases.append({"name": name, "w": w, "h": h, "pxnm": pxnm, "pT": float(f["pT"]), "f": float(f["f"]),
                      "W2": f["W2"], "H2": f["H2"], "resampled": f["f"] != 1, "n_cells": r["n_cells"],
                      "ood_score": r["score"], "ood_flagged": r["score"] > thr, "fg_threshold": fg_thr,
                      "h_min": spec["h_min"], "min_area_px": r["min_area_px"], "n_windows": len(f["windows"]), "C": f["C"]})
        ct[f"{name}.input"] = imgs[name]
        ct[f"{name}.fg"], ct[f"{name}.dist"], ct[f"{name}.labels"] = r["fg"], r["dist"], r["labels"]
        ct[f"{name}.windows"] = np.stack(f["windows"])
        ct[f"{name}.pct"] = percentile_linear(imgs[name], [norm["lo"], norm["hi"]])
        if f["norm_resampled"] is not None:
            ct[f"{name}.norm_resampled"] = f["norm_resampled"]
    meta = {"format": "webSMLM-segmodel-cases", "contract": "1",
            "model_sha256": read_segmodel(path)[0]["model_sha256"], "cases": dumps(cases)}
    cpath = write_safetensors(Path(out_dir) / f"{spec['id']}-{spec['version']}.cases.safetensors", meta, ct)
    return [path, cpath]


def make_bench(out_dir, producer, b):
    """v1 defaults, torch.manual_seed(1), BN statistics at their defaults; no case checks."""
    out_dir.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(1)
    model = SegUNet().eval()
    stored, deployed = quantise(fold_bn(model), "F16")
    W = to_torch(deployed)
    desc = describe(BENCH, model.to_graph(), fg_threshold=0.5, ood_threshold=1000000.0, n_ref=8)
    mean32, std32, ref_stored = ood_reference(desc, W, [rod_scene(64, 64, 300 + i) for i in range(8)], 100.0, np.float16, b)
    desc["ood"]["n_reference"] = len(ref_stored)
    sin, sout = make_selftest(desc, W, 64, 13, b)
    tensors = {**stored, "ood.mean": mean32, "ood.std": std32, "ood.reference": ref_stored,
               "selftest.input": sin, "selftest.output": sout}
    return write_segmodel(out_dir, desc, tensors, producer)


def make_fixtures(out_dir, bench, repo):
    producer = f"tools/segmodel 0.1.0; torch {torch.__version__}"
    with Bridge() as b:
        if out_dir:
            out_dir = Path(out_dir)
            out_dir.mkdir(parents=True, exist_ok=True)
            paths = [p for spec in FIXTURES for p in make_fixture(spec, out_dir, producer, b)]
            total = 0
            for p in paths:
                total += p.stat().st_size
                print(f"{p}  {p.stat().st_size:,} bytes")
            print(f"total {total:,} bytes")
            if total > BUDGET_BYTES:
                sys.exit(f"segmodel fixtures: the fixtures are {total} bytes, over the 200 KB budget — "
                         "shrink the cases, do not raise the budget.")
        if bench:
            p = make_bench(Path(repo) / "temp" / "segmodel" / "bench", producer, b)
            print(f"{p}  {p.stat().st_size:,} bytes")
