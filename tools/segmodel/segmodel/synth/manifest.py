"""The synthetic dataset's identity and manifest (spec 13.9.2).

synth hash = sha256 of config_text() (the resolved [synth] text, which leaves out execution-only keys such as
node_workers, the [synth.stress] keys away from their defaults, plus [model]'s pixel-size range, which every scene's
pixel size is drawn from: spec 13.9.2's list leaves it out), GENERATOR_VERSION, the inSiliScope module's sha256 and
the sha256 of the sliced camera functions (websmlm-bridge ping's sliced_sha256), never the whole webSMLM.html. The dataset lives in <work>/data/synth/<hash>/.

manifest.json has exactly the keys KEYS; each scenes entry is {index, split, seeds{geometry, optics, illumination,
camera, scale}, rejections, sha256{image, labels, dist, meta}} (sha256 of the files as written). The scene folders are
the record of what is complete: entry() rebuilds a scene's line from its folder, so a manifest lost to Ctrl+C between
two writes is completed on the next run.
"""
import functools
import hashlib
import json
from pathlib import Path

from segmodel import config, paths

GENERATOR_VERSION = "2.0.0"
KEYS = ("synth_hash", "generator_version", "kit_commit", "seed", "test_seed", "insiliscope", "websmlm", "node",
        "numpy", "config_text", "generation", "scenes")
SPLITS = ("train", "val", "test")
FILES = ("image", "labels", "dist", "meta")


PIXEL_KEYS = ("pixel_size_min_nm", "pixel_size_max_nm")   # [model] keys the generator reads (geometry step 0)


@functools.cache
def _stress_defaults():
    return config.load([])["synth.stress"]


def synth_text(cfg):
    """The resolved [synth] text plus the [synth.stress] keys whose values differ from default.toml's (so a dataset made
    before those keys existed keeps its hash)."""
    d = _stress_defaults()
    stress = "".join(f"{k} = {json.dumps(v)}\n" for k, v in sorted(cfg["synth.stress"].items()) if v != d[k])
    return config.section_text(cfg, "synth") + (f"[synth.stress]\n{stress}" if stress else "")


def config_text(cfg):
    """The configuration the hash covers: synth_text() and [model]'s pixel-size range."""
    return synth_text(cfg) + "[model]\n" + "".join(f"{k} = {json.dumps(cfg['model'][k])}\n" for k in PIXEL_KEYS)


def synth_hash(cfg, module_sha256, sliced_sha256):
    text = "\n".join([config_text(cfg), f"generator {GENERATOR_VERSION}", f"module {module_sha256}",
                      f"sliced {sliced_sha256}"])
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def jobs(cfg):
    """Every (split, dataset seed, index) of the [synth] config: train [0, n_train) and val [n_train, n_train + n_val)
    of seed, test [0, n_test) of test_seed."""
    s = cfg["synth"]
    return ([("train", s["seed"], i) for i in range(s["n_train"])]
            + [("val", s["seed"], i) for i in range(s["n_train"], s["n_train"] + s["n_val"])]
            + [("test", s["test_seed"], i) for i in range(s["n_test"])])


def file_sha256(p):
    """sha256 of a file's bytes (the vendor module: equal to datasets.toml's pin, which the isc bridge checks)."""
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def entry(scene_dir, split, index):
    """A scenes line from a complete scene folder."""
    meta = json.loads((Path(scene_dir) / "meta.json").read_text(encoding="utf-8"))
    return {"index": index, "split": split, "seeds": meta["seeds"], "rejections": meta["rejections"],
            "sha256": {k: file_sha256(Path(scene_dir) / f"{k}.{'json' if k == 'meta' else 'tif'}") for k in FILES}}


def read(path):
    """The manifest at path, None if there is none."""
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def write(path, m):
    """Atomic write; scenes sorted by split (train, val, test) then index."""
    if set(m) != set(KEYS):
        raise ValueError(f"manifest keys {sorted(m)} differ from {sorted(KEYS)}")
    m = {k: m[k] for k in KEYS}
    m["scenes"] = sorted(m["scenes"], key=lambda e: (SPLITS.index(e["split"]), e["index"]))
    return paths.atomic_write(path, json.dumps(m, indent=1) + "\n")


def scenes(path):
    """The scenes entries of the manifest at path (a dataset folder or its manifest.json)."""
    p = Path(path)
    yield from read(p / "manifest.json" if p.is_dir() else p)["scenes"]
