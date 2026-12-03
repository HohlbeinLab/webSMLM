"""Atomic result JSON shared by evaluation, baselines, export and reports (spec 13.13)."""
import json
from pathlib import Path

from .. import paths
from ..log import SegmodelError

REQUIRED = ("method", "set", "kind", "labels", "thresholds", "pooled", "per_image_mean", "split_merge",
            "boundary", "width", "foreground_iou", "count_error", "ood", "images")


def _required(obj, keys, where):
    if not isinstance(obj, dict):
        raise SegmodelError("eval", f"result {where} must be an object", "write the spec 13.13 result schema")
    missing = [key for key in keys if key not in obj]
    if missing:
        raise SegmodelError("eval", f"result {where} is missing " + ", ".join(missing), "run eval to create complete results")


def _number(value, where, nullable=False):
    if nullable and value is None:
        return
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SegmodelError("eval", f"result {where} must be numeric", "run eval to create valid results")


def validate(obj):
    """Validate the result and the nested values consumed by export; return the object unchanged."""
    if not isinstance(obj, dict):
        raise SegmodelError("eval", "result must be an object", "write the spec 13.13 result schema")
    missing = [key for key in REQUIRED if key not in obj]
    if missing:
        raise SegmodelError("eval", "result is missing " + ", ".join(missing), "write the spec 13.13 result schema")
    for key in ("method", "set", "kind", "labels"):
        if not isinstance(obj[key], str):
            raise SegmodelError("eval", f"result {key} must be a string", "run eval to create valid results")
    if obj["kind"] not in ("accuracy", "agreement"):
        raise SegmodelError("eval", f"unknown result kind {obj['kind']}", "use accuracy or agreement")
    if obj["set"].startswith("cas12a-") and obj["kind"] != "agreement":
        raise SegmodelError("eval", "Cas12a results must be agreement with Fiji watershed", "keep them out of accuracy tables")
    if not isinstance(obj["thresholds"], list) or not obj["thresholds"]:
        raise SegmodelError("eval", "result thresholds must be a nonempty list", "run eval to create valid results")
    for value in obj["thresholds"]:
        _number(value, "thresholds")
        if not .5 <= value <= 1:
            raise SegmodelError("eval", "result thresholds must lie in [0.5,1]", "run eval to create valid results")
    tables = {
        "pooled": ("tp", "fp", "fn", "ap", "mAP", "F1_50", "precision_50", "recall_50"),
        "per_image_mean": ("ap", "mAP", "F1_50"),
        "split_merge": ("merges", "merged_gt", "splits", "split_fragments", "merges_per_100", "splits_per_100"),
        "boundary": ("hd95_px_median", "hd95_px_mean", "hd95_nm_median", "n_pairs"),
        "width": ("err_px_median", "abs_err_px_median", "err_nm_median", "n_pairs"),
        "ood": ("flag_rate", "scores"),
    }
    for name, keys in tables.items():
        _required(obj[name], keys, name)
    length = len(obj["thresholds"])
    for name, keys in (("pooled", ("tp", "fp", "fn", "ap")), ("per_image_mean", ("ap",))):
        for key in keys:
            value = obj[name][key]
            if not isinstance(value, list) or len(value) != length:
                raise SegmodelError("eval", f"result {name}.{key} must match the thresholds list", "run eval to create valid results")
            for item in value:
                _number(item, name + "." + key)
    for name, key in (("pooled", "mAP"), ("pooled", "F1_50"), ("pooled", "precision_50"),
                      ("pooled", "recall_50"), ("ood", "flag_rate")):
        value = obj[name][key]
        if value is not None and (isinstance(value, bool) or not isinstance(value, (int, float))):
            raise SegmodelError("eval", f"result {name}.{key} must be a number or null", "run eval to create valid results")
    if not isinstance(obj["ood"]["scores"], list) or not isinstance(obj["images"], list):
        raise SegmodelError("eval", "result ood.scores and images must be lists", "run eval to create valid results")
    for value in obj["ood"]["scores"]:
        _number(value, "ood.scores")
    for key in ("foreground_iou", "count_error"):
        _number(obj[key], key, nullable=True)
    for index, image in enumerate(obj["images"]):
        name = f"images[{index}]"
        _required(image, ("id", "n_gt", "n_pred", "ap", "mAP", "F1_50"), name)
        if not isinstance(image["id"], str) or any(isinstance(image[key], bool) or not isinstance(image[key], int)
                                                   or image[key] < 0 for key in ("n_gt", "n_pred")):
            raise SegmodelError("eval", f"result {name} needs a string id and nonnegative integer counts", "run eval to create valid results")
        if not isinstance(image["ap"], list) or len(image["ap"]) != length:
            raise SegmodelError("eval", f"result {name}.ap must match thresholds", "run eval to create valid results")
        for item in image["ap"]:
            _number(item, name + ".ap")
        for key in ("mAP", "F1_50"):
            _number(image[key], name + "." + key)
    try:
        json.dumps(obj, allow_nan=False)
    except (ValueError, TypeError):
        raise SegmodelError("eval", "results require finite JSON values", "represent undefined metrics as null") from None
    return obj


def write(path, obj):
    return paths.atomic_write(path, json.dumps(validate(obj), indent=2, allow_nan=False) + "\n")


def read(path):
    try:
        obj = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise SegmodelError("eval", f"cannot read result {path}: {exc}", "run eval to create valid result files") from None
    return validate(obj)
