"""BN/quantisation/proxy gates and postprocess/OOD tuning on synthetic data only (spec 13.11)."""
import io
import json
import copy

import numpy as np
import torch

from .. import paths
from ..bridge import Bridge
from ..export import proxy32, ood
from ..export.fold import check_modules, fold_bn, quantise
from ..export.graph import to_torch, run_graph
from ..export.selftest import make_selftest
from ..log import SegmodelError
from ..train.data import arrays, split_records, synth_directory
from ..train.loop import load_checkpoint
from . import metrics, pipeline


def fold_check(model, cfg, folded):
    """Check fold algebra in float64, retaining the stored float32 weight rounding."""
    reference = copy.deepcopy(model).double()
    generator = torch.Generator().manual_seed(cfg["run"]["seed"])
    outputs = [{"from": "head", "channel": i, "act": "none"} for i in range(2)]
    weights = {name: tuple(tensor.double() for tensor in pair) for name, pair in to_torch(folded).items()}
    feature = cfg["ood"]["feature"]
    maximum = 0.
    for _ in range(4):
        x = torch.randn(1, 1, 256, 256, generator=generator, dtype=torch.float64)
        with torch.no_grad():
            ref = reference(x)[0]
        got, _ = run_graph(model.to_graph(), outputs, weights, x, feature)
        maximum = max(maximum, float((torch.stack(got) - ref).abs().div(1 + ref.abs()).max()))
    if maximum > 1e-5:
        raise SegmodelError("tune", f"BN fold relative error {maximum:g} exceeds 1e-5", "inspect the folded modules")
    return maximum


def tune_model(ctx, train_records, val_records):
    """Tune a checkpoint on explicit synthetic records; no real set enters this function."""
    cfg = ctx.cfg
    paths.refuse_baseline(ctx.run_dir, root=ctx.work.root)
    checkpoint = ctx.run_dir / "checkpoints" / "best.pt"
    if not checkpoint.is_file():
        raise SegmodelError("tune", f"no best checkpoint at {checkpoint}", "run train first")
    if not train_records or not val_records:
        raise SegmodelError("tune", "synthetic train/val scenes are missing", "run synth first")
    model = load_checkpoint(checkpoint, "cpu")
    check_modules(model)
    folded = fold_bn(model)
    fold_max = fold_check(model, cfg, folded)
    stored, deployed = quantise(folded, cfg["export"]["dtype"])
    weights = to_torch(deployed)
    desc = pipeline.desc_for(cfg, model.to_graph())
    parity = cfg["export"]
    proxy_stats = []
    maps, labels = [], []
    with Bridge() as bridge:
        x, expected = make_selftest(desc, weights, parity["selftest_px"], cfg["run"]["seed"], bridge)
        actual, _ = proxy32.forward(desc["graph"]["ops"], desc["graph"]["outputs"], deployed, x, desc["ood"]["feature"])
        proxy_stats.append(proxy32.check(actual, list(expected[0]), parity["parity_atol"], parity["parity_rtol"]))
        for index, record in enumerate(val_records):
            scene = arrays(record)
            image, pxnm = scene["image"], scene["meta"]["pixel_size_nm"]
            fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0], pxnm, bridge)
            maps.append((fm, pxnm))
            labels.append(scene["labels"])
            if index < 2:
                xp = pipeline.network_input(desc, image, image.shape[1], image.shape[0], pxnm, bridge)[0]
                expected, _ = run_graph(desc["graph"]["ops"], desc["graph"]["outputs"], weights,
                                        torch.from_numpy(xp), desc["ood"]["feature"])
                actual, _ = proxy32.forward(desc["graph"]["ops"], desc["graph"]["outputs"], deployed, xp, desc["ood"]["feature"])
                proxy_stats.append(proxy32.check(actual, [v.numpy() for v in expected],
                                                parity["parity_atol"], parity["parity_rtol"]))
        candidates = []
        order = np.random.default_rng(cfg["run"]["seed"]).permutation(len(train_records))
        for i in order:
            scene = arrays(train_records[i])
            image = scene["image"]
            fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0],
                                       scene["meta"]["pixel_size_nm"], bridge)
            candidates.extend(fm["windows"])
            if len(candidates) >= 4 * cfg["ood"]["n_reference"]:
                break
        if len(candidates) < 4 * cfg["ood"]["n_reference"]:
            raise SegmodelError("tune", "training scenes provide fewer than 4 × n_reference OOD windows",
                                "generate more train scenes or lower [ood] n_reference")
        dtype = np.float16 if cfg["export"]["dtype"] == "F16" else np.float32
        reference = ood.reference(candidates, cfg["ood"]["n_reference"], cfg["run"]["seed"], dtype)
        grid, scores, best, post = [], [], -1., None
        for fg in cfg["tune"]["post_grid_fg"]:
            for h in cfg["tune"]["post_grid_h"]:
                desc["postprocess"]["params"].update(fg_threshold=fg, h_min=h)
                rows = []
                image_scores = []
                for (fm, pxnm), label in zip(maps, labels):
                    result = pipeline.finish(desc, fm, reference, pxnm, bridge)
                    rows.append(metrics.image_metrics(label, result["labels"]))
                    image_scores.append(result["score"])
                value = metrics.summarise(rows)["pooled"]["mAP"]
                grid.append([fg, h, value])
                if not scores:
                    scores = image_scores
                if value > best:
                    best, post = value, {"fg_threshold": fg, "h_min": h}
    quantisation = {"dtype": cfg["export"]["dtype"],
                    "proxy_p99_abs": max(x["proxy_p99_abs"] for x in proxy_stats),
                    "proxy_max_abs": max(x["proxy_max_abs"] for x in proxy_stats),
                    "kept_f32": [name for name, value in stored.items()
                                 if name.endswith(".weight") and cfg["export"]["dtype"] == "F16" and value.dtype == np.float32]}
    tuned = {"post": {**post, "grid": grid}, "ood": {**cfg["ood"], "n_calibration": len(scores),
             "threshold": ood.threshold(scores, cfg["ood"]["margin"]), "calibration_scores": scores},
             "quantisation": quantisation, "fold_max_rel": fold_max}
    buffer = io.BytesIO()
    torch.save({"weights": deployed, "stored": stored, "config": cfg, "graph": model.to_graph()}, buffer)
    paths.atomic_write(ctx.run_dir / "deployed.pt", buffer.getvalue())
    buffer = io.BytesIO()
    np.savez(buffer, **reference)
    paths.atomic_write(ctx.run_dir / "ood.npz", buffer.getvalue())
    paths.atomic_write(ctx.run_dir / "tune.json", json.dumps(tuned, indent=2, allow_nan=False) + "\n")


def cmd_tune(ctx):
    directory = synth_directory(ctx, "tune")
    return tune_model(ctx, split_records(directory, "train"), split_records(directory, "val"))
