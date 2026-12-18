"""Immutable input identity for real-data candidates and their exported provenance."""
import copy
import dataclasses
import hashlib
import json
from pathlib import Path

from .. import paths, registry
from ..log import SegmodelError
from . import real_data

SOURCE_FILES = ["webSMLM.html", "tools/segmodel/datasets.toml", "tools/segmodel/segmodel/config.py",
    "tools/segmodel/segmodel/cli.py", "tools/segmodel/segmodel/prepare.py",
    "tools/segmodel/segmodel/bridge.py", "tools/segmodel/node/websmlm-bridge.mjs",
    *["tools/segmodel/segmodel/train/" + name + ".py" for name in
      ("data", "augment", "targets", "instance_targets", "real_data", "inputs", "loop", "model", "norm", "losses",
       "flows")],
    *["tools/segmodel/segmodel/eval/" + name + ".py" for name in ("pipeline", "tune", "evaluate", "selection")],
    "tools/segmodel/segmodel/export/ood.py", "tools/segmodel/segmodel/export/fold.py",
    "tools/segmodel/segmodel/export/cases.py", "tools/segmodel/segmodel/export/graph.py",
    "tools/segmodel/segmodel/export/proxy32.py", "tools/segmodel/segmodel/export/ops.py",
    "tools/segmodel/segmodel/export/selftest.py",
    "tools/segmodel/segmodel/export/writer.py", "tools/segmodel/segmodel/export/reader.py"]


def _json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _sources(ctx):
    sources = registry.load()
    value = {name: dataclasses.asdict(registry.require_use(sources[name], "train"))
             for name in ctx.cfg["data"]["train_sets"]}
    return json.loads(json.dumps(value, allow_nan=False))


def _code(ctx):
    return {name: real_data.text_sha(ctx.repo / name) for name in SOURCE_FILES}


def snapshot(ctx, directory, real, validation):
    """Hash every gradient/validation input, record the pins, and refuse replacing a different snapshot."""
    try:
        manifest = _json(Path(directory) / "manifest.json")
        scenes = [s for s in manifest["scenes"] if s["split"] in ("train", "val")]
        files, records = {}, []
        for scene in scenes:
            for key in ("image", "labels", "dist", "meta"):
                path = Path(directory) / scene["split"] / str(scene["index"]) / (key + (".json" if key == "meta" else ".tif"))
                digest = real_data.file_sha(path)
                if digest != scene["sha256"][key]:
                    raise ValueError(f"synthetic input hash differs: {path}")
                files[str(path)] = digest
        for record in [*real, *[r for r in validation if r.get("kind") == "real"]]:
            meta, folder = record["meta"], Path(record["dir"])
            hashes = {}
            for key in ("image", "labels", "dist", "meta"):
                path = folder / (key + (".json" if key == "meta" else ".tif"))
                hashes[key] = files[str(path)] = real_data.file_sha(path)
            records.append({"source": meta["source"], "image_id": meta["image_id"], "field_id": meta["field_id"],
                            "split": meta["split"], "path": str(folder), "sha256": hashes})
        registered = _sources(ctx)
        identity = {"synth_hash": manifest["synth_hash"], "synthetic": scenes, "real": records,
                    "registered_sources": registered, "field_split_sha256": real_data.SPLIT_SHA256,
                    "presentation": ctx.cfg["data"]["real_presentation"]}
        digest = hashlib.sha256(json.dumps(identity, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
        obj = {"dataset_sha256": digest, "source_sha256": _code(ctx), "input_files": files,
               "registered_sources": registered, "real_records": records, "field_split_sha256": real_data.SPLIT_SHA256}
        target = ctx.run_dir / "training-inputs.json"
        if target.is_file() and _json(target) != obj:
            raise ValueError("training input/source snapshot already exists with different values")
        paths.atomic_write(target, json.dumps(obj, indent=2, allow_nan=False) + "\n")
        return obj
    except (OSError, KeyError, TypeError, ValueError) as exc:
        raise SegmodelError("train", f"cannot freeze candidate inputs: {exc}", "restore the pinned inputs or start a new run") from None


def check(ctx):
    if not ctx.cfg["data"].get("train_sets"):
        return None
    try:
        obj = _json(ctx.run_dir / "training-inputs.json")
        if obj["source_sha256"] != _code(ctx) or obj["registered_sources"] != _sources(ctx):
            raise ValueError("candidate source or training permission changed")
        if obj["field_split_sha256"] != real_data.text_sha(real_data.SPLIT_FILE):
            raise ValueError("candidate field split changed")
        root = ctx.work.root.resolve()
        for name, digest in obj["input_files"].items():
            file = Path(name)
            if not file.resolve().is_relative_to(root) or real_data.file_sha(file) != digest:
                raise ValueError(f"candidate input changed: {name}")
        return obj
    except (OSError, KeyError, TypeError, ValueError) as exc:
        raise SegmodelError("train", f"candidate input audit failed: {exc}", "do not continue this run with changed inputs/code") from None


def provenance_manifest(ctx, manifest):
    obj = check(ctx)
    if obj is None:
        return manifest
    out = copy.deepcopy(manifest)
    used = [r for r in obj["real_records"] if r["split"] == "val" or ctx.cfg["train"]["real_ratio"] > 0]
    for row in used:
        out["scenes"].append({"split": row["split"], "index": row["source"] + "/" + row["image_id"],
                              "sha256": row["sha256"], "source": row["source"], "kind": "real"})
    sources = registry.load()
    out["real_sources"], out["real_citations"] = [], []
    for name in ctx.cfg["data"]["train_sets"]:
        source = registry.require_use(sources[name], "train")
        out["real_sources"].append({"name": name, "kind": "real", "licence": source.licence,
            "n_images": sum(r["source"] == name and r["split"] == "train" for r in used),
            "config_sha256": obj["field_split_sha256"], "labels": source.labels})
        out["real_citations"].append(registry.attribution(source))
    out["real_test_only"] = [real_data.TEST + "/" + name for name in real_data.definition()["split"]["test"]]
    return out
