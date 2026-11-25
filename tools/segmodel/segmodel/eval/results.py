"""Atomic result JSON shared by evaluation, baselines, export and reports (spec 13.13)."""
import json
from pathlib import Path

from .. import paths
from ..log import SegmodelError

REQUIRED = ("method", "set", "kind", "labels", "thresholds", "pooled", "per_image_mean", "split_merge",
            "boundary", "width", "foreground_iou", "count_error", "ood", "images")


def _check(obj):
    missing = [key for key in REQUIRED if key not in obj]
    if missing:
        raise SegmodelError("eval", "result is missing " + ", ".join(missing), "write the spec 13.13 result schema")
    if obj["kind"] not in ("accuracy", "agreement"):
        raise SegmodelError("eval", f"unknown result kind {obj['kind']}", "use accuracy or agreement")
    if obj["set"].startswith("cas12a-") and obj["kind"] != "agreement":
        raise SegmodelError("eval", "Cas12a results must be agreement with Fiji watershed", "keep them out of accuracy tables")
    try:
        return json.dumps(obj, indent=2, allow_nan=False) + "\n"
    except (ValueError, TypeError):
        raise SegmodelError("eval", "results require finite JSON values", "represent undefined metrics as null") from None


def write(path, obj):
    return paths.atomic_write(path, _check(obj))


def read(path):
    try:
        obj = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise SegmodelError("eval", f"cannot read result {path}: {exc}", "run eval to create valid result files") from None
    _check(obj)
    return obj
