"""D1's pinned DeepBacs archive, field partition and prepared-array contract."""
import hashlib
import io
import json
import zipfile
from pathlib import Path

import numpy as np
import tifffile

from .. import paths, registry
from ..log import SegmodelError
from .targets import instance_targets

SPLIT_FILE = Path(__file__).resolve().parents[2] / "deepbacs-ecoli-bf-split.json"
SPLIT_SHA256 = "1403909638cf83aea1747113b038217e734d1621671a72a96fd2a5e5e38354d5"
TRAIN = "deepbacs-ecoli-bf-train"
TEST = "deepbacs-ecoli-bf-test"


def file_sha(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def text_sha(path):
    return hashlib.sha256(Path(path).read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def array_sha(array, dtype):
    return hashlib.sha256(np.ascontiguousarray(array, dtype=dtype).tobytes()).hexdigest()


def definition():
    if text_sha(SPLIT_FILE) != SPLIT_SHA256:
        raise ValueError("DeepBacs field split differs from D1's pinned definition")
    doc = json.loads(SPLIT_FILE.read_text(encoding="utf-8"))
    if doc["format"] != "webSMLM-deepbacs-split/1" or doc["sources"] != {"train": TRAIN, "test": TEST}:
        raise ValueError("unrecognised DeepBacs split/source contract")
    frames = {f["id"]: f for f in doc["frames"]}
    if len(frames) != len(doc["frames"]):
        raise ValueError("duplicate DeepBacs frame id")
    seen_ids, seen_fields, seen_images = set(), {}, {}
    for role in ("train", "val", "test"):
        for name in doc["split"][role]:
            frame = frames[name]
            if (name in seen_ids or frame["role"] != role or doc["fields"][frame["field"]]["role"] != role
                    or frame["zip_dir"] != ("test" if role == "test" else "train")):
                raise ValueError("DeepBacs frame is in the wrong source partition")
            seen_ids.add(name)
            field = frame["field"]
            if field in seen_fields and seen_fields[field] != role:
                raise ValueError("DeepBacs field crosses partitions")
            seen_fields[field] = role
            for presentation in ("px79", "px158"):
                digest = frame["prepared"][presentation]["image_array_sha256"]
                key = (presentation, digest)
                if key in seen_images and seen_images[key] != role:
                    raise ValueError("duplicate real image across partitions")
                seen_images[key] = role
    if seen_ids != set(frames):
        raise ValueError("unassigned DeepBacs frame")
    return doc


def training_row(row, split, doc=None):
    doc = definition() if doc is None else doc
    name = row.get("id", row.get("image_id"))
    field = row.get("field", row.get("field_id"))
    frames = {f["id"]: f for f in doc["frames"]}
    if (row.get("set") != TRAIN or split not in ("train", "val") or name not in doc["split"][split]
            or frames[name]["field"] != field or frames[name]["zip_dir"] != "train"):
        raise ValueError("a DeepBacs test/foreign frame or field cannot enter training or validation")
    return frames[name]


def presentation_set(name, presentation):
    if presentation not in ("px79", "px158"):
        raise ValueError("DeepBacs presentation must be px79 or px158")
    return name + ("-px158" if presentation == "px158" else "")


def prepare_source(ctx, src):
    from ..prepare import _json, _safe, _write_tiff
    registry.require_use(src, "train" if src.name == TRAIN else "test")
    try:
        doc = definition()
        if src.name not in (TRAIN, TEST) or src.kind != "file" or src.sha256 != doc["zip"]["sha256"]:
            raise ValueError("source does not match the DeepBacs archive pin")
        archive = _safe(ctx.work, ctx.work.root / src.dest)
        if archive.stat().st_size != src.size_bytes or file_sha(archive) != src.sha256:
            raise ValueError("DeepBacs archive size/hash differs from its registered source")
        roles = ("train", "val") if src.name == TRAIN else ("test",)
        frames = {f["id"]: f for f in doc["frames"]}
        with zipfile.ZipFile(archive) as zip_file:
            for role in roles:
                for name in doc["split"][role]:
                    frame = frames[name]
                    raw = {k: zip_file.read(frame[k + "_member"]) for k in ("image", "labels")}
                    if any(hashlib.sha256(raw[k]).hexdigest() != frame[k + "_sha256"] for k in raw):
                        raise ValueError(f"member hash mismatch for {name}")
                    image = tifffile.imread(io.BytesIO(raw["image"]))
                    labels = tifffile.imread(io.BytesIO(raw["labels"]))
                    if image.dtype != np.uint8 or image.ndim != 2 or labels.shape != image.shape:
                        raise ValueError(f"wrong image/mask grid for {name}")
                    for presentation, step, pitch in (("px79", 1, 79.), ("px158", 2, 158.)):
                        img = np.ascontiguousarray(image[::step, ::step])
                        lab = np.ascontiguousarray(labels[::step, ::step], dtype=np.int32)
                        expected = frame["prepared"][presentation]
                        if (array_sha(img, np.uint8) != expected["image_array_sha256"]
                                or array_sha(lab, "<i4") != expected["labels_array_sha256"]):
                            raise ValueError(f"prepared array hash mismatch for {name} {presentation}")
                        set_name = presentation_set(src.name, presentation)
                        out = _safe(ctx.work, ctx.work.prepared / set_name / paths.safe_component(name))
                        meta = {"set": set_name, "source": src.name, "image_id": name, "field": frame["field"],
                                "field_id": frame["field"], "frame": frame["frame"], "presentation": presentation,
                                "source_file": str(archive), "source_sha256": frame["image_sha256"],
                                "labels_sha256": frame["labels_sha256"], "archive_sha256": src.sha256,
                                "pixel_size_nm": pitch, "modality": "brightfield", "organism": "E. coli MG1655",
                                "labels_kind": src.labels, "licence": src.licence, "allowed_use": src.allowed_use,
                                "source_split": frame["zip_dir"], "split": role, "upscale": frame["upscale"],
                                "split_sha256": SPLIT_SHA256}
                        _write_tiff(out / "image.tif", img)
                        _write_tiff(out / "labels.tif", lab)
                        if src.name == TRAIN:
                            _, distance = instance_targets(lab)
                            _write_tiff(out / "dist.tif", distance)
                            meta["distance_array_sha256"] = array_sha(distance, "<f4")
                        _json(out / "meta.json", meta)
        return {role: [{"set": src.name, "id": name, "field": frames[name]["field"]}
                       for name in doc["split"][role]] for role in roles}
    except (OSError, KeyError, TypeError, ValueError, zipfile.BadZipFile) as exc:
        raise SegmodelError("prepare", f"DeepBacs preparation failed: {exc}", "restore the pinned local archive and field definition") from None


def load_record(ctx, src, row, split):
    registry.require_use(src, "train")
    try:
        doc = definition()
        if src.sha256 != doc["zip"]["sha256"]:
            raise ValueError("registered archive pin changed")
        frame = training_row(row, split, doc)
        presentation = ctx.cfg["data"]["real_presentation"]
        folder = ctx.work.prepared / presentation_set(src.name, presentation) / paths.safe_component(frame["id"])
        paths.refuse_baseline(folder, root=ctx.work.root)
        meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
        if (meta["source"] != src.name or meta["image_id"] != frame["id"] or meta["field"] != frame["field"]
                or meta["field_id"] != frame["field"] or meta["source_split"] != "train" or meta["split"] != split
                or meta["archive_sha256"] != src.sha256 or meta["split_sha256"] != SPLIT_SHA256
                or meta["presentation"] != presentation or meta["labels_kind"] != src.labels
                or meta["pixel_size_nm"] != (79. if presentation == "px79" else 158.)
                or meta["allowed_use"] != "train" or meta["licence"] != src.licence):
            raise ValueError("prepared training identity differs from its source/field partition")
        image, labels, distance = (tifffile.imread(folder / (k + ".tif")) for k in ("image", "labels", "dist"))
        expected = frame["prepared"][presentation]
        if (image.dtype != np.uint8 or labels.dtype != np.int32 or distance.dtype != np.float32
                or image.shape != labels.shape or image.shape != distance.shape
                or array_sha(image, np.uint8) != expected["image_array_sha256"]
                or array_sha(labels, "<i4") != expected["labels_array_sha256"]
                or array_sha(distance, "<f4") != meta["distance_array_sha256"]):
            raise ValueError("prepared training pixels/masks/targets changed")
        return {"dir": folder, "meta": meta, "kind": "real"}
    except (OSError, KeyError, TypeError, ValueError) as exc:
        raise SegmodelError("train", f"cannot use DeepBacs training record: {exc}", "run prepare for the verified field split") from None


def test_records(ctx):
    """The complete fixed test partition, in the pre-registered presentation, with array pins checked."""
    src = registry.require_use(registry.load()[TEST], "test")
    try:
        doc = definition()
        if src.sha256 != doc["zip"]["sha256"]:
            raise ValueError("test source archive pin changed")
        presentation = ctx.cfg["data"]["real_presentation"]
        name = presentation_set(TEST, presentation)
        splits = json.loads((ctx.work.prepared / "splits.json").read_text(encoding="utf-8"))
        if splits.get("test." + name) != doc["split"]["test"]:
            raise ValueError("test partition is missing, reordered or filtered")
        frames, output = {f["id"]: f for f in doc["frames"]}, []
        for image_id in doc["split"]["test"]:
            frame = frames[image_id]
            folder = ctx.work.prepared / name / paths.safe_component(image_id)
            paths.refuse_baseline(folder, root=ctx.work.root)
            meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
            image, labels = (tifffile.imread(folder / (k + ".tif")) for k in ("image", "labels"))
            expected = frame["prepared"][presentation]
            if (meta["source"] != TEST or meta["split"] != "test" or meta["source_split"] != "test"
                    or meta["field_id"] != frame["field"] or meta["pixel_size_nm"] != (79. if presentation == "px79" else 158.)
                    or meta["presentation"] != presentation or meta["labels_kind"] != src.labels
                    or image.dtype != np.uint8 or labels.dtype != np.int32 or image.shape != labels.shape
                    or array_sha(image, np.uint8) != expected["image_array_sha256"]
                    or array_sha(labels, "<i4") != expected["labels_array_sha256"]):
                raise ValueError(f"test array/identity changed: {image_id}")
            output.append((image.astype(np.float32), labels, meta))
        return output
    except (OSError, KeyError, TypeError, ValueError) as exc:
        raise SegmodelError("eval", f"cannot use DeepBacs test data: {exc}", "restore the complete pinned test partition") from None
