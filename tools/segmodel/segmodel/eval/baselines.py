"""Offline comparator methods, tuned only on synthetic validation (spec 13.3/13.13)."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

from .. import env, paths
from ..bridge import KIT, Bridge
from ..log import SegmodelError, skip, warn
from ..prepare import load_set
from ..train.norm import percentile_linear
from .metrics import area_gate
from .evaluate import score_set, synthetic_records
from . import results

REPO = KIT.parents[1]
DATA = REPO / "temp" / "sptPALM-Python" / "experimental_data"
SETS = {"cas12a-targeting": "Cas12aTargeting", "cas12a-scrambled": "Cas12aScrambled"}
AREA_GATE = (50, 500)
PIXEL_NM = 119.0
LABELS = "algorithm:fiji-watershed-macro"


def load_sets(data_dir=DATA):
    """Raw Cas12a fields for generator calibration; evaluation uses prepared load_set."""
    import tifffile
    out = {}
    for name, stem in SETS.items():
        image, labels = Path(data_dir) / f"{stem}_procBrightfield.tif", Path(data_dir) / f"{stem}_procBrightfield_segm.tif"
        if not image.is_file() or not labels.is_file():
            raise SegmodelError("download", f"{name} is missing", f'run "python tools/segmodel/segmodel.py download --only {name}"')
        out[name] = (tifffile.imread(image).astype(np.float32), tifffile.imread(labels).astype(np.int32))
    return out


def watershed_settings():
    default = {"name": "default", "h_pct": 5.0, "threshold": "min", "invert": False}
    grid = [{"name": f"h{h}-t{t}-{'inv' if inv else 'pos'}", "h_pct": h, "threshold": t, "invert": inv}
            for h in (2.5, 5., 10., 20.) for t in ("min", "P10", "P30") for inv in (False, True)]
    return [default] + grid


def watershed(bridge, img, setting):
    lo, hi = float(img.min()), float(img.max())
    threshold = lo if setting["threshold"] == "min" else float(percentile_linear(img, float(setting["threshold"][1:])))
    labels = bridge.call("hWatershedLabels", img, img.shape[1], img.shape[0],
                         {"hMin": setting["h_pct"] / 100 * (hi - lo), "threshold": threshold,
                          "peakFlooding": 100, "invert": bool(setting["invert"])})
    return labels.reshape(img.shape)


def omnipose_settings(pixel_nm=PIXEL_NM):
    common = {"invert": False, "flow_threshold": 0., "cluster": True}
    default = {"name": "default", **common, "mask_threshold": 0., "rescale": None}
    return [default] + [{"name": f"mt{mt}-{'native' if scale is None else 'physical'}", **common,
                         "mask_threshold": mt, "rescale": scale}
                        for mt in (-1., 0., .3) for scale in (None, pixel_nm / 65.)]


def _answer(labels):
    return {"labels": labels, "score": 0., "threshold": 1.}


def pick_val(settings, val_records, predict, cfg, method):
    if not val_records:
        raise SegmodelError("baseline", "synthetic val is empty", "run synth before baseline")
    grid = []
    for setting in settings[1:]:
        predictor = lambda image, meta: _answer(predict(setting, image, meta))
        obj = score_set(val_records, predictor, cfg, method + ":" + setting["name"], "synth-val")
        grid.append({"setting": setting, "mAP": obj["pooled"]["mAP"]})
    best = max(grid, key=lambda row: row["mAP"])
    return best["setting"], grid


def run_omnipose(work, sets, baseline_python, gpu, job_dir=None, settings=None):
    """Numpy-only isolated job. Every image may have its own physical pixel size."""
    root = (work.root if isinstance(work, paths.Work) else Path(work)).resolve()
    if job_dir is None:
        raise SegmodelError("baseline", "a run baseline job directory is required", "choose runs/<id>/baseline/omnipose-job")
    jobdir = Path(job_dir).resolve()
    try:
        parts = jobdir.relative_to(root).parts
        if len(parts) < 3 or parts[0] != "runs" or parts[2] != "baseline":
            raise ValueError("outside run baseline")
    except ValueError:
        raise SegmodelError("baseline", "Omnipose job must stay under runs/<id>/baseline/", "choose this run's baseline directory") from None
    model_dir = root / "data" / "baseline-models"
    weights = model_dir / "bact_phase_omnitorch_0"
    if not weights.is_file():
        raise SegmodelError("baseline", f"Omnipose weights missing at {weights}", 'run "python tools/segmodel/segmodel.py download --only omnipose-bact-phase"')
    digest = hashlib.sha256(weights.read_bytes()).hexdigest()
    jobdir.mkdir(parents=True, exist_ok=True)
    images = []
    for key, record in sets.items():
        paths.safe_component(key)
        image, _ = record[:2]
        meta = record[2] if len(record) > 2 else {"pixel_size_nm": PIXEL_NM}
        image_path = jobdir / f"{key}.npy"
        np.save(image_path, np.asarray(image, np.float32), allow_pickle=False)
        images.append({"id": key, "npy": str(image_path), "pixel_size_nm": meta["pixel_size_nm"]})
    settings = omnipose_settings() if settings is None else settings
    job = {"model_dir": str(model_dir), "gpu": bool(gpu), "out_dir": str(jobdir / "masks"),
           "images": images, "settings": settings}
    paths.atomic_write(jobdir / "job.json", json.dumps(job, indent=2) + "\n")
    runner = Path(__file__).with_name("omnipose_runner.py")
    subprocess.run([str(baseline_python), "-I", str(runner), str(jobdir / "job.json")], check=True)
    info = json.loads((jobdir / "masks" / "runner.json").read_text(encoding="utf-8"))
    if info.get("failures"):
        counts = ", ".join(f"{name} {c}" for name, c in info["failure_counts"].items() if c)
        warn("baseline", f"Omnipose crashed (ValueError) on {len(info['failures'])} image-settings ({counts}); "
                         "they are scored as empty predictions (runner.json failures)")
    preds = {setting["name"]: {key: np.load(jobdir / "masks" / setting["name"] / f"{key}.npy", allow_pickle=False)
                               for key in sets} for setting in settings}
    return settings, preds, info, digest


def _score(ctx, name, setting, predict, datasets, extra=None):
    for set_name, records in datasets.items():
        if not records:
            skip("baseline", f"{set_name}: no prepared images")
            continue
        output = paths.check_len(ctx.run_dir / "baseline" / paths.slug(name) / paths.safe_component(set_name))
        obj = score_set(records, lambda image, meta: _answer(predict(setting, image, meta)), ctx.cfg, name, set_name, output)
        obj["params"] = setting
        obj["ood"] = {"flag_rate": None, "scores": []}
        for image in obj["images"]:
            image.pop("ood", None)
        if extra:
            obj.update(extra)
        results.write(output / "metrics.json", obj)


def _use_gpu(cfg):
    if cfg["run"]["device"] == "cpu":
        return False
    free = env.query_gpu()["free_mib"]
    if free is None:
        warn("baseline", "Omnipose CPU fallback: NVIDIA memory reading is unavailable")
        return False
    if free < 4096:
        warn("baseline", f"Omnipose CPU fallback: {free:g} MiB free is below 4 GB")
        return False
    return True


def cmd_baseline(ctx):
    val = synthetic_records(ctx, "val")
    datasets = {name: synthetic_records(ctx) if name == "synth-test" else load_set(ctx.work, name)
                for name in ctx.cfg["data"]["test_sets"]}
    summary = {"tuned_on": "synth-val"}
    with Bridge() as bridge:
        predict = lambda setting, image, meta: watershed(bridge, image, setting)
        settings = watershed_settings()
        best, grid = pick_val(settings, val, predict, ctx.cfg, "watershed")
        summary["watershed"] = {"best": best, "grid": grid}
        _score(ctx, "watershed:default", settings[0], predict, datasets)
        _score(ctx, "watershed:tuned", best, predict, datasets)
    try:
        python = env.ensure_baseline(ctx) if getattr(ctx.args, "setup", False) else env.venv_python(env.venv_dir(baseline=True))
        if not python.is_file():
            raise SegmodelError("baseline", f"baseline environment missing at {python}", "run baseline --setup when authorised")
        records = {"val-" + str(i): record for i, record in enumerate(val)}
        for name, items in datasets.items():
            records.update({name + "-" + str(i): item for i, item in enumerate(items)})
        settings, predictions, runner, digest = run_omnipose(ctx.work, records, python, _use_gpu(ctx.cfg),
                                                            job_dir=ctx.run_dir / "baseline" / "omnipose-job")
        def predict(setting, image, meta):
            key = next(key for key, record in records.items() if record[0] is image and record[2] is meta)
            return predictions[setting["name"]][key]
        best, grid = pick_val(settings, val, predict, ctx.cfg, "omnipose")
        summary["omnipose"] = {"best": best, "grid": grid, "weights_sha256": digest, "runner": runner}
        note = "bact_phase_omni is a phase-contrast model run on brightfield."
        for label, setting in (("default", settings[0]), ("tuned", best)):
            _score(ctx, "omnipose:" + label, setting, predict, datasets, {"note": note, "weights_sha256": digest})
    except (SegmodelError, OSError, subprocess.CalledProcessError) as exc:
        reason = getattr(exc, "what", str(exc)).removeprefix("Omnipose skipped — ")
        todo = getattr(exc, "todo", "check the baseline environment and rerun baseline")
        print(f"segmodel baseline: Omnipose skipped — {reason} — {todo}", file=sys.stderr)
        summary["omnipose"] = {"skipped": reason, "todo": todo}
    paths.atomic_write(ctx.run_dir / "baseline" / "summary.json", json.dumps(summary, indent=2, allow_nan=False) + "\n")
