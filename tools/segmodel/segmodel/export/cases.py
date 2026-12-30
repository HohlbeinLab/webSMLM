"""`segmodel.py fixtures` (spec §14): the seeded-init browser test fixtures A and B with their cases files,
and with --bench a seeded-init file of the v1 topology for the latency bench."""
import hashlib
import datetime
import json
import math
import re
import shutil
import sys
from pathlib import Path

import numpy as np
import torch

from ..bridge import Bridge
from .. import config, paths as path_rules
from ..eval import results
from ..eval.pipeline import desc_for
from ..log import SegmodelError, skip
from ..registry import load as load_registry
from ..synth.manifest import synth_text
from ..train.data import arrays, split_records, synth_directory, refuse_frozen_run
from ..eval.pipeline import finish, forward_maps
from ..train.model import SegUNet, head_outputs, randomise_bn
from ..train.norm import percentile_linear
from .fold import fold_bn, quantise
from .ood import ood_reference
from .graph import to_torch
from .reader import read_segmodel
from .selftest import checker_scene, make_selftest, rod_scene
from .writer import dumps, write_safetensors, write_segmodel

BUDGET_BYTES = 307_200   # three fixtures (A, B, the flow-tracking one): 286,452 bytes
_FG, _DIST = head_outputs(2)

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
    # Four heads and postprocess flow-tracking (design v3 §5.3); the cases keep the flow maps too.
    {"id": "tiny-flow-d2", "name": "Tiny Flow", "version": "1.0.0",
     "levels": 2, "base": 4, "convs": 2, "upsample": "bilinear", "outputs": list(head_outputs(4)), "dtype": "F16",
     "pixel_size_nm": {"min": 65.0, "max": 160.0},
     "normalisation": {"kind": "percentile", "lo": 1.0, "hi": 99.0, "clip": [-1.0, 2.0], "invert": False},
     "h_min": 0.2, "min_area_um2": 0.05,
     "postprocess": "flow-tracking", "flow_params": {"iters": 200, "min_sink_count": 10, "sink_dist_min": 0.1},
     "ood_feature": "bott.conv1", "window_px": 64, "k": 5, "ref_dtype": np.float16,
     "selftest_seed": 14, "first_seed": 20261211, "ref_seeds": range(400, 408), "ref_pxnm": 100.0,
     "cases": [("native", 33, 29, 100.0, 7), ("up", 20, 18, 250.0, 8), ("ood", 24, 20, 100.0, None)]},
]

BENCH = {"id": "rod-bf-unet16-seeded", "name": "Seeded v1 topology (latency bench)", "version": "0.0.0",
         "levels": 4, "outputs": [_FG, _DIST], "pixel_size_nm": {"min": 65.0, "max": 160.0},
         "normalisation": {"kind": "percentile", "lo": 1.0, "hi": 99.0, "clip": [-1.0, 2.0], "invert": False},
         "h_min": 0.2, "min_area_um2": 0.1, "ood_feature": "bott.conv1", "window_px": 256, "k": 5}


def describe(spec, ops, fg_threshold, ood_threshold, n_ref, trained=False, contract=1, canonical_tile=512, halo=None,
             frames=None):
    """The model description (§3.4 key order; the writer appends `tensors`)."""
    desc = {
        "schema": "webSMLM-segmodel/1",
        "id": spec["id"], "name": spec["name"], "version": spec["version"],
        "created": "2026-11-12T00:00:00Z",
        "task": "instance-segmentation",
        "description": ("trained 300 steps on synthetic scenes; test fixture, no accuracy" if trained else
                        f"Seeded-init test fixture ({spec['id']}); not trained, no accuracy."),
        "licence": {"spdx": "MIT", "url": "https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE"},
        "citation": [{"text": "webSMLM test fixture (trained on synthetic scenes)" if trained else
                      "webSMLM test fixture (seeded initialisation)", "doi": None}],
        "training_data": {"sha256": hashlib.sha256(b"seeded-init fixture").hexdigest(),
                          "sources": [{"name": "none", "kind": "synthetic", "licence": "MIT", "n_images": 0}],
                          "split_rule": "none: seeded-init test fixture", "test_only": []},
        "input": {"channels": 1, "modality": ["brightfield"], "pixel_size_nm": dict(spec["pixel_size_nm"]),
                  "normalisation": dict(spec["normalisation"]), "pad": {"multiple": 2 ** spec["levels"], "mode": "reflect"}},
        "graph": {"ops": ops, "outputs": [dict(q) for q in spec["outputs"]]},
        "postprocess": {"id": spec.get("postprocess", "distance-watershed"),
                        "params": {"fg_threshold": fg_threshold, "h_min": spec["h_min"], "min_area_um2": spec["min_area_um2"],
                                   **spec.get("flow_params", {})}},
        "ood": {"feature": spec["ood_feature"], "window_px": spec["window_px"], "k": spec["k"], "metric": "rms-standardised",
                "threshold": ood_threshold, "margin": 1.1, "n_reference": n_ref, "n_calibration": 0},
        "metrics": {"evaluated": "2026-11-12", "sets": []},
        "parity": {"atol": 1e-4, "rtol": 1e-3},
    }
    return as_contract(desc, contract, canonical_tile, halo, frames)


_OPS = ("conv2d", "maxpool2d", "upsample2d", "concat", "instance_norm", "add", "mul", "attn", "tattn")


def _level_channels(ops):
    """op id -> (level, output channels), following each op's `in` links from `input` (level 0, 1 channel): maxpool2d
    goes one level down, upsample2d one up, every other op keeps its first input's level. An op outside contracts 1 and 2
    raises ValueError, so no graph walk can skip it."""
    info = {"input": (0, 1)}
    for op in ops:
        kind = op["op"]
        if kind not in _OPS:
            raise ValueError(f"op {op.get('id')!r}: {kind!r} is not a contract 1 or 2 op")
        level, ch = info[op["in"][0]]
        if kind == "conv2d":
            ch = op["cout"]
        elif kind == "maxpool2d":
            level += 1
        elif kind == "upsample2d":
            level -= 1
        elif kind == "concat":
            ch = sum(info[s][1] for s in op["in"])
        elif kind == "attn":
            c = (ch - 1) // 3           # the input holds q, k, v (C each) and a gate logit
            if c < 1 or ch != 3 * c + 1 or c % op["heads"]:
                raise ValueError(f"op {op['id']!r}: attn input has {ch} channels, need 3C+1 with C divisible by "
                                 f"heads={op['heads']}")
            ch = c
        info[op["id"]] = (level, ch)    # instance_norm, add, mul and tattn keep in[0]'s channels (tattn: C of q)
    return info


def graph_depth(ops):
    """Deepest pooling level D of the graph; the network stride is 2**D."""
    return max(level for level, _ in _level_channels(ops).values())


def receptive_halo(ops):
    """Conservative one-sided halo in full-resolution px (RP10): how far an output pixel can depend on an input pixel,
    rounded up to a multiple of 2**graph_depth(ops). Following the dependence backwards from one output pixel, as an
    interval of level-l pixel blocks: a conv at level l widens it by (k//2)·2^l per side; a max-pool reads exactly the
    blocks of its output, so it adds nothing; an upsample to level l rounds the interval out to the coarser grid, up to
    2^l per side for nearest, and reads one more coarse pixel for bilinear, up to 2^(l+1) per side (also when the op
    records no mode); a tattn at level l reads tokens up to radius·2^l away. Every op is summed, so a skip path is never
    undercounted (the longest path is the bound). attn and instance_norm are not spatial stencils here: their windows and
    statistics belong to the tile. Test: perturbation oracles in tests/test_export.py."""
    info = _level_channels(ops)
    total = 0
    for op in ops:
        level = info[op["id"]][0]
        if op["op"] == "conv2d":
            total += (op["k"] // 2) << level
        elif op["op"] == "upsample2d":
            total += (1 if op.get("mode") == "nearest" else 2) << level
        elif op["op"] == "tattn":
            total += op["radius"] << level
    stride = 1 << max(level for level, _ in info.values())
    return -(-total // stride) * stride


def as_contract(desc, contract, canonical_tile, halo, frames=None):
    """Contract 1: `desc` unchanged. Contract 2 (spec 4.1): schema /2, `input.frames` ({count, interval_s}; default one
    frame, no interval), the graph's own stride as `pad.multiple`, and `tiling` right after `graph` (halo defaults to
    receptive_halo()). Frames or tiling the runtime would refuse (spec 4.1: an interval exactly when count > 1; tile and halo
    multiples of 2^D, canonical_tile >= 2*halo + 2^D) raise ValueError."""
    if contract not in (1, 2):
        raise ValueError(f"contract must be 1 or 2, not {contract!r}")
    if contract == 1:
        return desc
    frames = frames or {"count": 1, "interval_s": None}
    if frames["count"] < 1 or (frames["interval_s"] is not None) != (frames["count"] > 1):
        raise ValueError(f"input.frames {frames} needs a count >= 1 and an interval_s exactly when the count is above 1")
    ops, out = desc["graph"]["ops"], {}
    halo = halo or receptive_halo(ops)
    stride = 2 ** graph_depth(ops)
    if canonical_tile % stride or halo % stride or canonical_tile < 2 * halo + stride:
        raise ValueError(f"tiling: canonical_tile {canonical_tile} and halo {halo} must be multiples of 2^D = {stride} "
                         f"with canonical_tile >= 2*halo + 2^D = {2 * halo + stride}")
    for key, value in desc.items():
        if key == "schema":
            value = "webSMLM-segmodel/2"
        elif key == "input":
            value = {**value, "pad": {**value["pad"], "multiple": 2 ** graph_depth(ops)},
                     "frames": dict(frames)}
        out[key] = value
        if key == "graph":
            out["tiling"] = {"canonical_tile": canonical_tile, "halo": halo}
    return out


def _rejection(fin, thr):
    if not fin["native"]["score"] < thr < fin["ood"]["score"]:
        return f"OOD scores native {fin['native']['score']:.4g} and ood {fin['ood']['score']:.4g} do not straddle {thr:.4g}"
    for name, r in fin.items():
        if not 2 <= r["n_cells"] <= 10000:
            return f"case {name} has {r['n_cells']} cells"
        if not (np.std(r["fg"]) > 0 and np.std(r["dist"]) > 0):
            return f"case {name} has a constant map"
    return None


def make_fixture(spec, out_dir, producer, b, trained=False, training_records=None):
    imgs = {c[0]: rod_scene(c[1], c[2], c[4]) if c[4] is not None else checker_scene(c[1], c[2]) for c in spec["cases"]}
    native = spec["cases"][0]
    for attempt in range(10):
        seed = spec["first_seed"] + attempt
        torch.manual_seed(seed)
        model = SegUNet(spec["levels"], spec["base"], spec["convs"], spec["upsample"], True, 1, len(spec["outputs"]))
        if trained:
            _train_fixture_model(model, spec, training_records, seed)
        else:
            randomise_bn(model, torch.Generator().manual_seed(seed))
        model.eval()
        folded = fold_bn(model)
        desc = describe(spec, model.to_graph(), fg_threshold=0.5, ood_threshold=1.0, n_ref=8, trained=trained)
        if trained:
            digest = hashlib.sha256()
            for scene in training_records:
                digest.update(np.ascontiguousarray(scene["image"]).tobytes())
                digest.update(np.ascontiguousarray(scene["labels"]).tobytes())
            desc["training_data"] = {"sha256": digest.hexdigest(), "sources": [{"name": "synth-fixture",
                "kind": "synthetic", "licence": "MIT", "n_images": len(training_records)}],
                "split_rule": "fixed generator seeds; synthetic training scenes only", "test_only": []}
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
        ct.update({f"{name}.{k}": r[k] for k in ("flow_y", "flow_x") if k in r})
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


def make_fixtures(out_dir, bench, repo, trained=False, work_dir=None):
    producer = f"tools/segmodel 0.1.0; torch {torch.__version__}"
    work = _fixture_work(repo, config.load([]), work_dir)
    training_records = _fixture_scenes(repo, work_dir=work.root) if trained else None
    with Bridge() as b:
        if out_dir:
            out_dir = Path(out_dir)
            out_dir.mkdir(parents=True, exist_ok=True)
            paths = [p for spec in FIXTURES for p in make_fixture(spec, out_dir, producer, b, trained, training_records)]
            total = 0
            for p in paths:
                total += p.stat().st_size
                print(f"{p}  {p.stat().st_size:,} bytes")
            print(f"total {total:,} bytes")
            if total > BUDGET_BYTES:
                sys.exit(f"segmodel fixtures: the fixtures are {total} bytes, over the {BUDGET_BYTES // 1024} KB budget — "
                         "shrink the cases, do not raise the budget.")
        if bench:
            p = make_bench(work.root / "bench", producer, b)
            print(f"{p}  {p.stat().st_size:,} bytes")


def _fixture_work(repo, cfg, work_dir=None):
    configured = cfg["run"]["work_dir"]
    root = Path(work_dir) if work_dir is not None else Path(repo) / configured if configured else Path(repo) / "temp" / "segmodel"
    return path_rules.Work(root)


def _fixture_scenes(repo, work_dir=None):
    """Local pinned renderer only; fixture generation never fetches data or accepts licences."""
    from ..train.data import pixel_size_nm
    cfg = config.load([], ["synth.size_px=64", "synth.margin_px=16", "run.device=cpu"])
    work = _fixture_work(repo, cfg, work_dir)
    source = load_registry()["insiliscope-viewer-module"]
    module = work.root / source.dest
    if not module.is_file():
        raise SegmodelError("fixtures", f"trained fixtures need the pinned renderer at {module}", "run the authorised download step first")
    if not shutil.which("node"):
        raise SegmodelError("fixtures", "trained fixtures need Node.js 20+", "install Node, then run the authorised download step")
    try:
        from ..synth.generate import generate_scene
    except ModuleNotFoundError as exc:
        if exc.name not in ("segmodel.synth", "segmodel.synth.generate"):
            raise
        raise SegmodelError("fixtures", "synthetic generator is not available yet", "wait for the synth interface") from None
    from ..bridge import IscBridge
    records = []
    with Bridge() as wb, IscBridge(module, source.sha256) as ib:
        for i in range(8):
            scene = generate_scene(cfg["synth"]["seed"], i, "train", cfg, wb, ib)
            scene["meta"]["pixel_size_nm"] = pixel_size_nm(scene["meta"])
            records.append(scene)
    return records


def _train_fixture_model(model, spec, records, seed):
    """The same crop/loss/optimiser path as train, exactly 300 CPU updates."""
    from ..train import loop
    from ..train.data import SynthCrops, make_loader
    previous = torch.get_num_threads()
    loader = None
    try:
        torch.set_num_threads(1)
        torch.manual_seed(seed)
        cfg = config.load([], ["run.device=cpu", f"run.seed={seed}", "train.steps=300", "train.batch=4",
                              "train.crop_px=64", "train.num_workers=2", "train.warmup=30"])
        norm = spec["normalisation"]
        cfg["input"].update(norm_lo_pct=norm["lo"], norm_hi_pct=norm["hi"], clip=norm["clip"], invert=norm["invert"])
        train = cfg["train"]
        dataset = SynthCrops(records, cfg)
        loader = make_loader(dataset, train["batch"], 0, train["steps"] * train["batch"], train["num_workers"], 0, "cpu")
        model.cpu().train()
        optimiser = torch.optim.AdamW(model.parameters(), lr=train["lr"], weight_decay=train["weight_decay"])
        scaler = torch.amp.GradScaler("cuda", enabled=False)
        schedule = loop.Schedule(cfg)
        for step, batch in enumerate(loader, 1):
            for group in optimiser.param_groups:
                group["lr"] = schedule.lr(step)
            loop.train_step(model, optimiser, scaler, batch, torch.device("cpu"), None, cfg)
    finally:
        try:
            if loader is not None:
                loop.close_loader(loader)
        finally:
            torch.set_num_threads(previous)
    model.eval()


def training_data_sha256(manifest):
    """Sorted train/val lines, followed by the synth line, each terminated by LF (spec 13.12)."""
    lines = []
    try:
        for scene in manifest["scenes"]:
            if scene["split"] not in ("train", "val"):
                continue
            hashes = scene["sha256"]
            for name in ("image", "labels"):
                if not re.fullmatch(r"[0-9a-f]{64}", hashes[name]):
                    raise ValueError(f"invalid {name} sha256")
            lines.append(f"{scene['split']} {scene['index']} {hashes['image']} {hashes['labels']}")
        digest = manifest["synth_hash"]
        if not re.fullmatch(r"[0-9a-f]{64}", digest) or not lines:
            raise ValueError("missing synth hash or train/val scenes")
    except (KeyError, TypeError, ValueError) as exc:
        raise SegmodelError("export", f"cannot hash the training manifest: {exc}", "run synth to create its complete manifest") from None
    return hashlib.sha256(("\n".join(sorted(lines) + [f"synth {digest}"]) + "\n").encode("utf-8")).hexdigest()


def mac_per_px(ops, contract=1, frames=1):
    """Multiply-accumulates per full-resolution pixel (a level-l op counts 1/4^l). conv: cin·cout·k²; attn: 2·C·T_w with
    T_w = window² tokens (1024 for the whole-tile window 0); tattn: 2·C·frames·(2·radius+1)²; instance_norm, add and mul
    cost 0. Contract 1 raises ValueError above 1e6 (its runtime cap); contract 2 has no cap. An unknown op raises
    ValueError for every contract."""
    info, total = _level_channels(ops), 0.
    for op in ops:
        level, ch = info[op["id"]]
        if op["op"] == "conv2d":
            total += op["cin"] * op["cout"] * op["k"] ** 2 / 4 ** level
        elif op["op"] == "attn":
            total += 2 * ch * (op["window"] ** 2 if op["window"] else 1024) / 4 ** level
        elif op["op"] == "tattn":
            total += 2 * ch * frames * (2 * op["radius"] + 1) ** 2 / 4 ** level
    if contract == 1 and total > 1e6:
        raise ValueError(f"graph MAC per pixel {total:g} exceeds 1000000")
    return total


def _metric_summary(obj):
    pooled, thresholds = obj["pooled"], obj["thresholds"]
    summary = {"name": obj["set"], "kind": obj["kind"], "labels": obj["labels"],
               "n_images": len(obj["images"]), "n_cells": sum(row["n_gt"] for row in obj["images"]),
               **{key: pooled[key] for key in ("mAP", "F1_50", "precision_50", "recall_50")},
               "ood_flag_rate": obj["ood"]["flag_rate"]}
    for threshold, name in ((.5, "AP50"), (.75, "AP75")):
        index = next((i for i, value in enumerate(thresholds) if abs(value - threshold) < 1e-8), None)
        if index is not None:
            summary[name] = pooled["ap"][index]
    summary.update({key: obj["split_merge"].get(key) for key in ("merges_per_100", "splits_per_100")})
    summary.update(hd95_px_median=obj["boundary"].get("hd95_px_median"),
                   width_err_px_median=obj["width"].get("err_px_median"),
                   width_abs_err_px_median=obj["width"].get("abs_err_px_median"))
    summary.update(foreground_iou=obj.get("foreground_iou"),
                   over_half_foreground=obj.get("foreground_fraction", {}).get("over_half_rate"))
    return summary


def _header_strings(value, location="model"):
    if isinstance(value, str):
        if any(ord(c) < 32 or ord(c) == 127 for c in value):
            raise SegmodelError("export", f"control character in {location}", "use plain header strings")
    elif isinstance(value, dict):
        for name, child in value.items():
            _header_strings(child, location + "." + name)
    elif isinstance(value, list):
        for child in value:
            _header_strings(child, location)


def describe_model(cfg, graph, tuned, manifest, evaluation, created=None, contract=1, canonical_tile=512, halo=None):
    """Full header of a contract-1 or contract-2 file (see as_contract); accuracy/agreement values come exclusively
    from saved eval results."""
    for obj in evaluation:
        results.validate(obj)
    by_set = {obj["set"]: obj for obj in evaluation}
    missing = [name for name in cfg["data"]["test_sets"] if name not in by_set]
    if missing:
        raise SegmodelError("export", "eval results missing: " + ", ".join(missing), "run eval before export")
    m = cfg["model"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", m["id"]):
        raise SegmodelError("export", "model.id must use 1–40 lowercase letters, digits and hyphens", "choose a contract-1 id")
    if not 1 <= len(m["name"]) <= 60 or "!!!" in m["name"]:
        raise SegmodelError("export", "model.name must be 1–60 plain characters without !!!", "choose a display name")
    if not re.fullmatch(r"\d+\.\d+\.\d+", m["version"]):
        raise SegmodelError("export", "model.version must be major.minor.patch", "use a numeric semantic version")
    try:
        mac_per_px(graph, contract)
    except ValueError as exc:
        raise SegmodelError("export", str(exc), "use a smaller topology and only the contract's ops") from None
    base = desc_for(cfg, graph)
    feature = next((op for op in graph if op["id"] == tuned["ood"]["feature"]), None)
    if feature is None or feature.get("cout", 0) > 512:
        raise SegmodelError("export", "ood.feature must name a feature with at most 512 channels", "choose a supported feature op")
    if contract == 2 and feature["op"] != "conv2d":
        raise SegmodelError("export", f"ood.feature {feature['id']!r} is a {feature['op']} op, but contract 2 needs a conv2d",
                            "name a conv2d op as ood.feature")
    if tuned["ood"]["threshold"] <= 0 or cfg["ood"]["window_px"] % (2 ** (m["levels"] if contract == 1 else graph_depth(graph))):
        raise SegmodelError("export", "OOD needs a positive threshold and a window divisible by the graph stride", "rerun tune with valid OOD settings")
    moment = created or datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    quantisation = dict(tuned["quantisation"])
    for obj in evaluation:
        quantisation.update(obj.get("quantisation", {}))
    desc = {
        "schema": "webSMLM-segmodel/1", "id": m["id"], "name": m["name"], "version": m["version"],
        "created": moment, "task": "instance-segmentation",
        "description": f"Rod-shaped bacteria in brightfield; trained on synthetic scenes at {m['pixel_size_min_nm']:g}–{m['pixel_size_max_nm']:g} nm/px.",
        "licence": {"spdx": "MIT", "url": "https://github.com/HohlbeinLab/webSMLM/blob/main/LICENSE"},
        "citation": [
            {"text": "webSMLM: a browser-based single-molecule localization microscopy tool", "doi": "10.5281/zenodo.21445041"},
            {"text": "Ronneberger, Fischer, Brox. U-Net. MICCAI 2015", "doi": "10.1007/978-3-319-24574-4_28"},
            {"text": "Naylor et al. Segmentation of nuclei using deep regression of the distance map", "doi": "10.1109/TMI.2018.2865709"},
            {"text": "Hardo, Noka, Bakshi. Synthetic micrographs of bacteria (SyMBac)", "doi": "10.1186/s12915-022-01453-6"},
            {"text": "inSiliScope brightfield optics; BCM3D 2.0 distance targets; SC-MAPS kNN OOD reference", "doi": None}],
        "training_data": {"sha256": training_data_sha256(manifest), "sources": [{"name": "synth", "kind": "synthetic",
            "licence": "MIT", "n_images": sum(s["split"] == "train" and s.get("kind") != "real" for s in manifest["scenes"]),
            "config_sha256": hashlib.sha256(synth_text(cfg).encode("utf-8")).hexdigest()}],
            "split_rule": "synthetic: dataset seed and scene-index range; real sets: test only",
            "test_only": [name for name in cfg["data"]["test_sets"] if name != "synth-test"]},
        **base,
        "postprocess": {"id": base["postprocess"]["id"], "params": {**base["postprocess"]["params"],
                        "fg_threshold": tuned["post"]["fg_threshold"], "h_min": tuned["post"]["h_min"]}},
        "ood": {**{key: tuned["ood"][key] for key in ("feature", "window_px", "k", "threshold", "margin", "n_reference", "n_calibration")},
                "metric": "rms-standardised"},
        "metrics": {"evaluated": moment[:10], "post_params": {"fg_threshold": tuned["post"]["fg_threshold"],
                    "h_min": tuned["post"]["h_min"]}, "sets": [_metric_summary(by_set[name]) for name in cfg["data"]["test_sets"]],
                    "quantisation": quantisation},
        "parity": {"atol": cfg["export"]["parity_atol"], "rtol": cfg["export"]["parity_rtol"]},
    }
    if manifest.get("real_sources"):
        desc["training_data"]["sources"].extend(manifest["real_sources"])
        desc["citation"].extend(manifest["real_citations"])
        desc["training_data"]["split_rule"] = "Synthetic seed/index splits; real field-disjoint D1 training/validation; no test frame fits any parameter."
        desc["training_data"]["test_only"] = sorted(set(cfg["data"]["test_sets"] + ["synth-test", "cas12a-targeting",
            "cas12a-scrambled", "deepbacs-ecoli-bf-test"] + manifest["real_test_only"]))
        desc["description"] = ("Rod-shaped bacteria in brightfield; " +
            ("synthetic and licensed real training, with field-held-out real validation."
             if any(s["n_images"] for s in manifest["real_sources"]) else
             "synthetic gradient training with field-held-out real validation."))
    _header_strings(desc)
    return as_contract(desc, contract, canonical_tile, halo)


def make_parity_cases(out, desc, weights, ood, inputs, bridge, model_sha256=""):
    """Write CPU-f32 expectations for raw (name,image,declared_pxnm) inputs."""
    metadata, tensors = [], {}
    for name, image, pxnm in inputs:
        path_rules.safe_component(name)
        image = np.asarray(image, np.float32)
        h, w = image.shape
        fm = forward_maps(desc, weights, image, w, h, pxnm, bridge)
        result = finish(desc, fm, ood, pxnm, bridge)
        metadata.append({"name": name, "w": w, "h": h, "pxnm": float(pxnm), "pT": float(fm["pT"]),
            "f": float(fm["f"]), "W2": fm["W2"], "H2": fm["H2"], "resampled": fm["f"] != 1,
            "n_cells": result["n_cells"], "ood_score": result["score"], "ood_flagged": result["score"] > desc["ood"]["threshold"],
            "fg_threshold": desc["postprocess"]["params"]["fg_threshold"], "h_min": desc["postprocess"]["params"]["h_min"],
            "min_area_px": result["min_area_px"], "n_windows": len(fm["windows"]), "C": fm["C"]})
        tensors.update({f"{name}.input": image, f"{name}.fg": result["fg"], f"{name}.dist": result["dist"],
                        f"{name}.labels": result["labels"], f"{name}.windows": np.stack(fm["windows"])})
        tensors.update({f"{name}.{k}": result[k] for k in ("flow_y", "flow_x") if k in result})
        norm = desc["input"]["normalisation"]
        tensors[f"{name}.pct"] = percentile_linear(image, [norm["lo"], norm["hi"]])
        if fm["norm_resampled"] is not None:
            tensors[f"{name}.norm_resampled"] = fm["norm_resampled"]
    return write_safetensors(path_rules.check_len(Path(out)), {"format": "webSMLM-segmodel-cases", "contract": "1",
        "model_sha256": model_sha256, "cases": dumps(metadata)}, tensors)


def export_model(ctx, manifest, evaluation, inputs):
    """Write a deployed model plus parity expectations; evaluation is already complete."""
    refuse_frozen_run(ctx, "export")
    from ..train.inputs import provenance_manifest
    manifest = provenance_manifest(ctx, manifest)
    path_rules.refuse_baseline(ctx.run_dir, root=ctx.work.root)
    try:
        deployed = torch.load(ctx.run_dir / "deployed.pt", weights_only=False, map_location="cpu")
        tuned = json.loads((ctx.run_dir / "tune.json").read_text(encoding="utf-8"))
        with np.load(ctx.run_dir / "ood.npz") as archive:
            ood = {name: archive[name].copy() for name in ("mean", "std", "ref")}
    except (OSError, KeyError, ValueError) as exc:
        raise SegmodelError("export", f"cannot read deployed tune outputs: {exc}", "run tune first") from None
    if tuned["quantisation"]["dtype"] != ctx.cfg["export"]["dtype"]:
        raise SegmodelError("export", "configured export.dtype differs from the deployed tune outputs",
                            "run tune with the intended dtype before export")
    desc = describe_model(ctx.cfg, deployed["graph"], tuned, manifest, evaluation)
    out = path_rules.check_len(ctx.run_dir / "export")
    out.mkdir(parents=True, exist_ok=True)
    weights = to_torch(deployed["weights"])
    with Bridge() as bridge:
        sin, sout = make_selftest(desc, weights, ctx.cfg["export"]["selftest_px"], ctx.cfg["run"]["seed"], bridge)
        tensors = {**deployed["stored"], "ood.mean": ood["mean"], "ood.std": ood["std"], "ood.reference": ood["ref"],
                   "selftest.input": sin, "selftest.output": sout}
        if any(not np.isfinite(value).all() for value in tensors.values()) or np.any(ood["std"] <= 0):
            raise SegmodelError("export", "deployed tensors contain nonfinite values or nonpositive OOD std", "rerun tune")
        path_rules.check_len(out / f"{desc['id']}-{desc['version']}.safetensors")
        path = write_segmodel(out, desc, tensors, "tools/segmodel 0.1.0")
        model_sha = read_segmodel(path)[0]["model_sha256"]
        make_parity_cases(out / "parity-cases.safetensors", desc, weights, ood, inputs, bridge, model_sha)


def _parity_inputs(ctx, directory):
    records = split_records(directory, "test")
    if len(records) < 2:
        raise SegmodelError("export", "parity needs two synth-test scenes", "generate at least two test scenes")
    inputs = [(f"synth-{i}", arrays(record)["image"], record["meta"]["pixel_size_nm"]) for i, record in enumerate(records[:2])]
    if "cas12a-targeting" in ctx.cfg["data"]["test_sets"]:
        from ..prepare import load_set
        scene = load_set(ctx.work, "cas12a-targeting")[0]
        inputs.append(("cas12a", scene[0], 119.))
    else:
        skip("export", "Cas12a parity case: cas12a-targeting is not in [data] test_sets")
    from ..bridge import IscBridge
    from ..cli import sha256_file
    from ..synth.generate import generate_scene
    module = ctx.work.vendor / "insiliscope_module.js"
    with Bridge() as wb, IscBridge(module, sha256_file(module)) as ib:
        for i, (name, pxnm) in enumerate((("declared-up", 250.), ("declared-down", 40.)), 2):
            scene = generate_scene(ctx.cfg["synth"]["test_seed"], i, "test", ctx.cfg, wb, ib, override={"pixel_nm": pxnm})
            inputs.append((name, scene["image"], pxnm))
        size = ctx.cfg["synth"]["size_px"]
        scene = generate_scene(ctx.cfg["synth"]["test_seed"], 4, "test", ctx.cfg, wb, ib,
                               override={"size_px": 3 * size, "size_py": 2 * size})
        inputs.append(("large", scene["image"], scene["meta"].get("pixel_size_nm", scene["meta"].get("pixel_nm"))))
    return inputs


def cmd_export(ctx):
    refuse_frozen_run(ctx, "export")
    method = f"model:{ctx.cfg['model']['id']}-{ctx.cfg['model']['version']}"
    evaluation = [results.read(ctx.run_dir / "eval" / path_rules.slug(method) / name / "metrics.json")
                  for name in ctx.cfg["data"]["test_sets"]]
    directory = synth_directory(ctx, "export")
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    return export_model(ctx, manifest, evaluation, _parity_inputs(ctx, directory))
