"""Gate 4, export half: the blind handout for the annotators and the private key (ruling A5).

The handout holds, per field, the raw TIFF (written exactly, no metadata of the source) and an 8-bit PNG (a linear
stretch of the 0.5th to 99.5th percentile) under neutral ids F01, F02, ... in a seeded shuffled order, plus the
protocol and the Fiji macro. Which id is which field lives only in `key/key.json`, a sibling folder that is never
given to the annotators."""
import hashlib
import io
import json
import math
import re
from pathlib import Path

import numpy as np
import tifffile
from PIL import Image

from .. import imageio, log, paths
from ..cli import REPO
from ..log import SegmodelError
from ..train.norm import percentile_linear  # the kit's one percentile (a lint test forbids np.percentile elsewhere)

STEP = "gate4 export"
DEFAULT_SETS = ("cas12a-targeting", "cas12a-scrambled")
DEFAULT_SEED = 20261127
PROTOCOL_VERSION = "v1"
PROTOCOL_PATH = REPO / "docs" / "design" / "live-segmentation" / "gate4-annotation-protocol.md"
MACRO_PATH = Path(__file__).with_name("assets") / "rois_to_labels.ijm"
MIN_SIDE = 64  # px, both sides
STRETCH_PERCENTILES = (0.5, 99.5)
EXTRA = "extra"  # the set name of a field given with --image


def _refuse(what, todo):
    raise SegmodelError(STEP, what, todo)


def _read_tiff(path, label):
    try:
        return tifffile.imread(path)
    except Exception as e:  # tifffile raises its own error types, ValueError or OSError, depending on the damage
        _refuse(f"cannot read {label} ({path}) as a TIFF: {e}", "give a standard TIFF holding one 2D image")


def _real_field(prepared_root, name):
    """One field of a prepared set: the set folder must hold exactly one image folder (image.tif, meta.json)."""
    paths.safe_component(name)
    set_dir = Path(prepared_root) / name
    if not set_dir.is_dir():
        _refuse(f"set {name} not found under {prepared_root}",
                "run the prepare step first, or name a set folder of prepared/ with --set")
    folders = sorted(d for d in set_dir.iterdir() if d.is_dir())
    if len(folders) != 1:
        _refuse(f"set {name} has {len(folders)} image folders and exactly one image folder is needed",
                f"leave one image folder in {set_dir}")
    d = folders[0]
    meta_path = d / "meta.json"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        sha, pixel = str(meta["source_sha256"]), float(meta["pixel_size_nm"])
    except (OSError, ValueError, KeyError, TypeError):
        _refuse(f"{meta_path} is missing or lacks source_sha256 or pixel_size_nm", "run the prepare step again")
    if not (math.isfinite(pixel) and pixel > 0):
        _refuse(f"set {name}: pixel_size_nm in {meta_path} is {pixel:g}, not a finite number above 0",
                "run the prepare step again")
    label = f"{name}/{d.name}"
    # The source file name is kept only to check the protocol text against it; meta.json holds the path of the
    # machine that prepared the set, so it is split on both separators.
    return {"set": name, "image_id": d.name, "source_sha256": sha, "pixel_size_nm": pixel, "label": label,
            "where": str(d), "source_name": re.split(r"[\\/]", str(meta.get("source_file") or ""))[-1],
            "array": _read_tiff(d / "image.tif", label)}


def _extra_field(path, pixel_nm):
    path = Path(path)
    return {"set": EXTRA, "image_id": path.stem, "pixel_size_nm": float(pixel_nm), "label": f"{EXTRA}/{path.name}",
            "where": str(path), "source_name": path.name, "array": _read_tiff(path, path.name),
            "source_sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


def _check_distinct(flds):
    """No two fields may be the same image (same hash) or share an image id: the scorer finds each method's masks
    by `<image_id>`, so a duplicate would be scored against another field's prediction. Names compare without case
    because Windows treats `Field.tif` and `field.tif` as one file."""
    seen = {}
    for f in flds:
        for kind, value in (("hash", f["source_sha256"].lower()), ("id", f["image_id"].lower())):
            first = seen.setdefault((kind, value), f)
            if first is f:
                continue
            if kind == "hash":
                _refuse(f"{first['where']} and {f['where']} are the same image (sha256 {value})",
                        "give each field once: it would be annotated twice and counted twice")
            _refuse(f"{first['where']} and {f['where']} share the image id {f['image_id']}",
                    "rename one TIFF: the image id is the file name without its extension")


def _leaked_name(protocol, flds):
    """The longest set name, image id, source file name or source hash (either case) of the fields that the
    protocol bytes contain, else None: the handout must not name where a field came from."""
    needles = set()
    for f in flds:
        sha = f["source_sha256"]
        needles |= {f["image_id"], f["source_name"], Path(f["source_name"]).stem, sha.lower(), sha.upper()}
        if f["set"] != EXTRA:
            needles.add(f["set"])
    return next((n for n in sorted(needles - {""}, key=len, reverse=True) if n.encode("utf-8") in protocol), None)


def _check_out(out):
    """Refuses an output folder that is a file, lies inside a handout (the key would land in the annotators'
    folder), already holds anything but empty handout/ and key/ folders, or whose longest file path is too long
    for the kit's path rule; nothing is written yet."""
    if out.exists() and not out.is_dir():
        _refuse(f"{out} is a file", "choose a new output folder")
    for d in (out, *out.parents):
        if (d / "PROTOCOL.md").is_file() and (d / "rois_to_labels.ijm").is_file():
            _refuse(f"{out} is inside a handout ({d}) and the key must never sit in the folder the annotators hold",
                    "choose a new output folder")
    for name in ("handout", "key"):
        p = out / name
        if p.exists() and (not p.is_dir() or any(p.iterdir())):
            _refuse(f"{p} already has files in it",
                    "choose a new output folder: a lost key or a different shuffle would silently invalidate "
                    "annotations already made")
    other = sorted(p.name for p in out.iterdir() if p.name not in ("handout", "key")) if out.is_dir() else []
    if other:
        _refuse(f"{out} already holds {other[0]}", "choose a new output folder, or an empty one")
    # rois_to_labels.ijm is the longest name written (F###.tif, PROTOCOL.md and key.json are shorter).
    paths.check_len(out / "handout" / "rois_to_labels.ijm")
    paths.check_len(out / "key" / "key.json")


def _stretch(a, label):
    """The handout PNG: 0.5th to 99.5th percentile to 0..255, clipped, rounded to the nearest integer."""
    v = a.astype(np.float64)
    lo, hi = percentile_linear(v, STRETCH_PERCENTILES)
    if not hi > lo:
        _refuse(f"field {label} has no contrast (its 0.5th and 99.5th percentiles are both {lo:g})",
                "the PNG stretch is undefined for it: leave the field out")
    return np.rint(255 * (np.clip(v, lo, hi) - lo) / (hi - lo)).astype(np.uint8)


def _validate(f):
    """Refuses a field that is not a 2D image of at least MIN_SIDE px with finite values and some contrast;
    stores its PNG array."""
    a, label = f["array"], f["label"]
    if a.ndim != 2:
        _refuse(f"field {label} is not a 2D image (its shape is {a.shape})",
                "give one plane per TIFF, without a stack or colour channels")
    if min(a.shape) < MIN_SIDE:
        _refuse(f"field {label} is {a.shape[1]} x {a.shape[0]} px, smaller than {MIN_SIDE} x {MIN_SIDE} px",
                "annotate a larger field")
    if not np.isfinite(a).all():
        _refuse(f"field {label} has values that are not finite (NaN or infinity)", "clean the field or leave it out")
    f["png"] = _stretch(a, label)


def export_fields(out_dir, prepared_root, sets=DEFAULT_SETS, images=(), pixel_nm=None, seed=DEFAULT_SEED,
                  protocol_path=PROTOCOL_PATH):
    """Writes out_dir/handout/ and out_dir/key/key.json; returns the key. Everything is checked before the first
    byte is written, so a refusal leaves nothing behind."""
    out = Path(out_dir).absolute()
    _check_out(out)
    protocol_path = Path(protocol_path)
    if not protocol_path.is_file():
        _refuse(f"protocol file {protocol_path} not found",
                "write it (the handout carries it) or pass another with --protocol FILE")
    if not isinstance(seed, int) or seed < 0:
        _refuse(f"seed {seed!r} is not a non-negative integer", "pass a whole number such as 20261127")
    if images and (pixel_nm is None or not math.isfinite(pixel_nm) or pixel_nm <= 0):
        _refuse("--image needs the pixel size", "give it in nm, above 0, with --pixel-nm")
    flds = [_real_field(prepared_root, s) for s in sets] + [_extra_field(p, pixel_nm) for p in images]
    if not flds:
        _refuse("no fields to export", "name a set with --set or a TIFF with --image")
    _check_distinct(flds)
    for f in flds:
        _validate(f)
    protocol = protocol_path.read_bytes()
    leak = _leaked_name(protocol, flds)
    if leak is not None:
        _refuse(f"the protocol file {protocol_path} contains {leak!r}, which names where a field came from",
                "take it out of the protocol (or rename the TIFF, for an --image file)")

    flds = [flds[i] for i in np.random.default_rng(seed).permutation(len(flds))]
    digits = max(2, len(str(len(flds))))
    for k, f in enumerate(flds, 1):
        f["blind_id"] = f"F{k:0{digits}d}"
    key = {"format": "webSMLM-gate4-key", "version": 1, "protocol_version": PROTOCOL_VERSION, "seed": seed,
           "fields": [{"blind_id": f["blind_id"], "set": f["set"], "image_id": f["image_id"],
                       "source_sha256": f["source_sha256"], "pixel_size_nm": f["pixel_size_nm"],
                       "height": int(f["array"].shape[0]), "width": int(f["array"].shape[1])} for f in flds]}

    # The key goes first: a handout that exists always has its key.
    paths.atomic_write(out / "key" / "key.json", json.dumps(key, indent=2, ensure_ascii=False) + "\n")
    handout = out / "handout"
    for f in flds:
        imageio.write(handout / f"{f['blind_id']}.tif", f["array"])
        png = io.BytesIO()
        Image.fromarray(f["png"]).save(png, format="PNG")
        paths.atomic_write(handout / f"{f['blind_id']}.png", png.getvalue())
    paths.atomic_write(handout / "PROTOCOL.md", protocol)
    paths.atomic_write(handout / "rois_to_labels.ijm", MACRO_PATH.read_bytes())

    log.info(STEP, f"handout folder: {handout}")
    log.info(STEP, f"key folder: {out / 'key'}")
    log.info(STEP, "give the annotators ONLY the handout folder; keep the key folder away from them")
    return key
