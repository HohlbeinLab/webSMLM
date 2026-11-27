"""Local test-set preparation, deterministic splits and leakage checks (spec 13.8)."""
import hashlib
import io
import json
from pathlib import Path

import numpy as np
import tifffile
from scipy.ndimage import map_coordinates

from . import paths, registry
from .download import allowed_missing
from .eval.metrics import area_gate
from .log import SegmodelError, info, skip


def _json(path, value):
    paths.atomic_write(path, json.dumps(value, indent=2, allow_nan=False) + "\n")


def _read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SegmodelError("prepare", f"cannot read {path}: {exc}", "run prepare or synth to create its data") from None


def _sha(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _safe(work, path):
    return paths.refuse_baseline(paths.check_len(path), root=work.root)


def _write_tiff(path, array):
    # imageio arrives with synth. Keep this adapter local until that interface is committed.
    buffer = io.BytesIO()
    tifffile.imwrite(buffer, np.asarray(array), photometric="minisblack")
    paths.atomic_write(path, buffer.getvalue())


def _labels(array):
    array = np.asarray(array)
    if (array.ndim != 2 or not np.issubdtype(array.dtype, np.number) or not np.isfinite(array).all()
            or array.min(initial=0) < 0 or array.max(initial=0) > 2 ** 32 - 1 or not np.equal(array, np.floor(array)).all()):
        raise SegmodelError("prepare", "labels must be a non-negative 2D integer partition", "check the source mask")
    return array.astype(np.uint16 if array.max(initial=0) <= 65535 else np.uint32)


def make_splits(cfg, real, negative):
    synth = cfg["synth"]
    entries = lambda seed, indices: [{"set": "synth", "seed": seed, "index": i} for i in indices]
    n = synth["n_train"]
    result = {"train": entries(synth["seed"], range(n)),
              "val": entries(synth["seed"], range(n, n + synth["n_val"])),
              "test.synth": entries(synth["test_seed"], range(synth["n_test"]))}
    result.update({"test." + name: ids for name, ids in real.items()})
    result.update({"ood." + name: ids for name, ids in negative.items()})
    return result


def mean_projection(path):
    """Accumulate one TIFF page at a time; never materialise the movie."""
    total, count = None, 0
    with tifffile.TiffFile(path) as movie:
        for page in movie.pages:
            frame = page.asarray()
            if frame.ndim != 2 or (total is not None and frame.shape != total.shape):
                raise SegmodelError("prepare", f"{path} is not a same-shape 2D-page movie", "check the registered N1 movie")
            if total is None:
                total = np.zeros(frame.shape, dtype=np.float64)
            total += frame
            count += 1
    if not count:
        raise SegmodelError("prepare", f"{path} has no movie frames", "run download to restore the movie")
    return (total / count).astype(np.float32)


def projection_crops(image):
    if min(image.shape) < 256:
        return [image]
    return [image[:256, :256], image[:256, -256:], image[-256:, :256], image[-256:, -256:]]


def _prepare_source(ctx, src, negative=False):
    registry.require_use(src, "ood-negative" if negative else "test")
    files = src.expect_paths(ctx.repo)
    missing = [p for p in files if not p.is_file()]
    if not files or missing:
        raise SegmodelError("prepare", f"{src.name} is missing local source files: {missing or src.name}", "run download for this source")
    for path in files:
        _safe(ctx.work, path)
    images = [p for p in files if p.suffix.lower() in (".tif", ".tiff") and not any(tag in p.stem.lower() for tag in ("segm", "mask"))]
    masks = [p for p in files if p.suffix.lower() in (".tif", ".tiff") and p not in images]
    if not images or (not negative and len(masks) != len(images)):
        raise SegmodelError("prepare", f"{src.name} has no unambiguous TIFF image/mask pairs", "check the registry expect paths")
    ids = []
    for index, image_path in enumerate(images):
        digest = _sha(image_path)
        image_id = src.name + "__" + digest[:8]
        if negative:
            projection = mean_projection(image_path)
            crops = projection_crops(projection)
            h, w = projection.shape
            coords = [(0, 0), (0, w - 256), (h - 256, 0), (h - 256, w - 256)]
            images_with_crop = [(crop, None if min(projection.shape) < 256 else
                                {"index": i, "y0": coords[i][0], "x0": coords[i][1], "h": 256, "w": 256})
                                for i, crop in enumerate(crops)]
            lab = None
        else:
            image = tifffile.imread(image_path).astype(np.float32)
            lab = _labels(tifffile.imread(masks[index]))
            if image.ndim != 2 or image.shape != lab.shape:
                raise SegmodelError("prepare", f"{src.name} image and mask shapes differ", "check the source TIFFs")
            images_with_crop = [(image, None)]
        for image, crop in images_with_crop:
            item_id = image_id + f"-c{crop['index']}" if crop is not None else image_id
            out = _safe(ctx.work, ctx.work.prepared / src.name / item_id)
            meta = {"set": src.name, "image_id": item_id, "source_file": str(image_path), "source_sha256": digest,
                    "pixel_size_nm": src.pixel_size_nm, "modality": "fluorescence" if negative else "brightfield",
                    "organism": None, "labels_kind": "none" if negative else src.labels, "licence": src.licence,
                    "allowed_use": src.allowed_use, "split": ("ood." if negative else "test.") + src.name}
            if crop is not None:
                meta["crop"] = crop
            _write_tiff(out / "image.tif", image)
            if lab is not None:
                raw = lab
                if src.name.startswith("cas12a-"):
                    _write_tiff(out / "labels_raw.tif", raw)
                    lab = _labels(area_gate(raw, 50, 500))
                _write_tiff(out / "labels.tif", lab)
                info("prepare", f"{src.name}: n_ref = {len(np.unique(lab[lab > 0]))}")
            _json(out / "meta.json", meta)
            ids.append(item_id)
    return ids


def load_set(work, set):
    """Prepared records selected by splits.json; stale versions are ignored and absent sets return []."""
    name = paths.safe_component(set)
    folder = _safe(work, work.prepared / name)
    splits = _read_json(work.prepared / "splits.json")
    ids = splits.get("test." + name, splits.get("ood." + name, []))
    result = []
    for image_id in ids:
        item = _safe(work, folder / paths.safe_component(image_id))
        meta = _read_json(item / "meta.json")
        image = tifffile.imread(item / "image.tif").astype(np.float32)
        lab = None if meta["labels_kind"] == "none" else tifffile.imread(item / "labels.tif")
        result.append((image, lab, meta))
    return result


def load_training_set(ctx, name, split):
    """Only verified registered training sources, and only their pre-registered train/val frames."""
    sources = registry.load()
    if name not in sources:
        raise SegmodelError("train", f"{name} is not registered", "register and verify its training licence first")
    src = registry.require_use(sources[name], "train")
    splits = _read_json(ctx.work.prepared / "splits.json")
    hits = _split_hits(splits)
    if hits:
        raise SegmodelError("train", "real split leakage: " + "; ".join(h["reason"] for h in hits), "restore field-disjoint splits")
    if split not in ("train", "val"):
        raise SegmodelError("train", "real training loader accepts train or val only", "keep test frames out of fitting")
    from .train import real_data
    if name != real_data.TRAIN:
        raise SegmodelError("train", f"no approved real-training adapter for {name}", "use the registered DeepBacs training source")
    rows = [row for row in splits.get(split, []) if isinstance(row, dict) and row.get("set") == name]
    return [real_data.load_record(ctx, src, row, split) for row in rows]


def thumbnail(image):
    """Exact area integration of piecewise constant pixels, then zero mean and unit norm."""
    image = np.asarray(image, dtype=np.float64)
    if image.ndim != 2 or not image.size or not np.isfinite(image).all():
        raise SegmodelError("prepare", "leakage image must be finite and 2D", "check the source scene")
    h, w = image.shape
    integral = np.pad(image.cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    yy, xx = np.meshgrid(np.linspace(0, h, 65), np.linspace(0, w, 65), indexing="ij")
    bounds = map_coordinates(integral, [yy, xx], order=1, mode="nearest", prefilter=False)
    thumb = (np.diff(np.diff(bounds, axis=0), axis=1) * 4096 / (h * w)).ravel()
    thumb -= thumb.mean()
    norm = np.linalg.norm(thumb)
    return thumb / norm if norm else np.zeros_like(thumb)


def _split_hits(splits):
    hits = []
    sources, fields = None, {}
    for split in ("train", "val"):
        for row in splits.get(split, []):
            if not isinstance(row, dict) or row.get("set") != "synth":
                try:
                    if sources is None:
                        sources = registry.load()
                    src = sources.get(row.get("set")) if isinstance(row, dict) else None
                    if src is None:
                        raise ValueError("source is not registered")
                    registry.require_use(src, "train")
                    field = row.get("field_id", row.get("field"))
                    if not isinstance(field, str) or not field:
                        raise ValueError("missing field_id")
                    key = (src.name, field)
                    if key in fields and fields[key] != split:
                        hits.append({"reason": "real field in both train and val", "entry": row})
                    fields[key] = split
                    if src.name == "deepbacs-ecoli-bf-train":
                        from .train.real_data import training_row
                        training_row(row, split)
                except (registry.ConfigError, ValueError, TypeError) as exc:
                    hits.append({"reason": f"real set in {split}: {exc}", "entry": row})
    seeds = {row["seed"] for split in ("train", "val") for row in splits.get(split, []) if isinstance(row, dict) and "seed" in row}
    if seeds & {row["seed"] for row in splits.get("test.synth", [])}:
        hits.append({"reason": "test_seed equals seed"})
    return hits


def _leakage_report(work, check=None, reset=False, extra_hits=()):
    target = work.prepared / "leakage.json"
    report = {"clean": True, "checks": [], "hits": list(extra_hits)} if reset or not target.exists() else _read_json(target)
    if check is not None:
        report["checks"] = [c for c in report["checks"] if c["synth_dir"] != check["synth_dir"]] + [check]
        report["checks"].sort(key=lambda c: c["synth_dir"])
        report["hits"] = list(extra_hits) + [hit for c in report["checks"] for hit in c["hits"]]
    report["clean"] = not report["hits"]
    _json(target, report)
    if not report["clean"]:
        raise SegmodelError("prepare", "leakage: " + "; ".join(sorted({h["reason"] for h in report["hits"]})), "use disjoint real test and synthetic train/val data")
    return report


def image_leakage(work, synth_dir):
    directory = _safe(work, Path(synth_dir))
    if not (directory / "manifest.json").is_file():
        skip("prepare", f"no synthetic manifest at {directory}")
        return None
    splits_path = work.prepared / "splits.json"
    splits = _read_json(splits_path) if splits_path.is_file() else {}
    hits = _split_hits(splits)
    real = []
    for split in sorted(splits):
        # OOD negatives are intentionally excluded from thumbnail comparison; split placement is checked above.
        if split.startswith("test.") and split != "test.synth":
            for image, _, meta in load_set(work, split[5:]):
                path = work.prepared / meta["set"] / meta["image_id"] / "image.tif"
                real.append((meta["image_id"], {_sha(path), meta["source_sha256"]}, thumbnail(image)))
    manifest = _read_json(directory / "manifest.json")
    count = 0
    for scene in manifest["scenes"]:
        if scene["split"] not in ("train", "val"):
            continue
        path = directory / scene["split"] / str(scene["index"]) / "image.tif"
        try:
            digest, thumb = _sha(path), thumbnail(tifffile.imread(path))
        except (OSError, ValueError) as exc:
            raise SegmodelError("prepare", f"cannot read synthetic image {path}: {exc}", "run synth to restore the scene") from None
        count += 1
        for name, hashes, ref in real:
            match_sha = digest in hashes or scene.get("sha256", {}).get("image") in hashes
            r = float(np.clip(thumb @ ref, -1, 1))
            if match_sha or r > .98:
                hits.append({"reason": "equal sha256" if match_sha else "near-duplicate thumbnail", "image_id": name,
                             "scene": f"{scene['split']}/{scene['index']}", "r": r})
    if not real:
        skip("prepare", f"leakage at {directory}: not compared; no prepared real test images")
    check = {"synth_dir": str(directory), "n_real": len(real), "n_synthetic": count, "compared": bool(real), "hits": hits}
    return _leakage_report(work, check)


def cmd_prepare(ctx):
    _safe(ctx.work, ctx.work.prepared)
    splits = make_splits(ctx.cfg, {}, {})
    _leakage_report(ctx.work, reset=True, extra_hits=_split_hits(splits))
    sources, missing = registry.load(), allowed_missing(ctx.work)
    real, negative, training = {}, {}, {"train": [], "val": []}
    from .train import real_data
    for name in ctx.cfg["data"].get("train_sets", []):
        if name not in sources:
            raise SegmodelError("prepare", f"{name} is not registered", "register and verify its training licence")
        src = registry.require_use(sources[name], "train")
        if name != real_data.TRAIN:
            raise SegmodelError("prepare", f"no approved training adapter for {name}", "use the DeepBacs training source")
        prepared = real_data.prepare_source(ctx, src)
        for split in training:
            training[split].extend(prepared[split])
    for names, dest, is_negative in ((ctx.cfg["data"]["test_sets"], real, False),
                                      (ctx.cfg["data"]["ood_negatives"], negative, True)):
        for name in names:
            if name == "synth-test":
                continue
            if name not in sources:
                raise SegmodelError("prepare", f"{name} is not registered", "add its source to datasets.toml before download")
            if name in missing and not all(p.is_file() for p in sources[name].expect_paths(ctx.repo)):
                skip("prepare", f"{name}: allowed missing by download: {missing[name]}")
                dest[name] = []
                continue
            if name == real_data.TEST:
                prepared = real_data.prepare_source(ctx, sources[name])
                for presentation in ("px79", "px158"):
                    dest[real_data.presentation_set(name, presentation)] = [r["id"] for r in prepared["test"]]
                continue
            dest[name] = _prepare_source(ctx, sources[name], is_negative)
    combined = make_splits(ctx.cfg, real, negative)
    for split in training:
        combined[split].extend(training[split])
    _json(ctx.work.prepared / "splits.json", combined)
    _leakage_report(ctx.work, reset=True, extra_hits=_split_hits(combined))
    for manifest in sorted((ctx.work.root / "data" / "synth").glob("*/manifest.json")):
        image_leakage(ctx.work, manifest.parent)
