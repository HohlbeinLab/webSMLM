"""Pure-Python reader that checks what the runtime checks (spec §3.7), plus a cross-check with safetensors."""
import hashlib
import json
from pathlib import Path

import numpy as np

_NP = {"F64": "<f8", "F32": "<f4", "I32": "<i4", "F16": "<f2", "I8": "i1"}


def read_safetensors(src):
    b = bytes(src) if isinstance(src, (bytes, bytearray)) else Path(src).read_bytes()
    n = int.from_bytes(b[:8], "little")
    header = json.loads(b[8:8 + n].decode("utf-8"))
    meta = header.pop("__metadata__", {})
    base = 8 + n
    tensors = {k: np.frombuffer(b[base + v["data_offsets"][0]:base + v["data_offsets"][1]],
                                dtype=_NP[v["dtype"]]).reshape(v["shape"]).copy() for k, v in header.items()}
    return meta, header, tensors, b[base:]


def read_segmodel(path):
    meta, header, tensors, data = read_safetensors(path)
    name = Path(path).name
    if meta.get("format") != "webSMLM-segmodel":
        raise ValueError(f"{name}: not a webSMLM segmentation model")
    if meta.get("contract") not in ("1", "2"):
        raise ValueError(f"{name}: model contract {meta.get('contract')}, expected 1 or 2")
    if hashlib.sha256(meta["model"].encode("utf-8")).hexdigest() != meta.get("model_sha256"):
        raise ValueError(f"{name}: model_sha256 does not match")
    model = json.loads(meta["model"])
    if model.get("schema") != "webSMLM-segmodel/" + meta["contract"]:
        raise ValueError(f"{name}: schema {model.get('schema')!r} does not match contract {meta['contract']}")
    if model.get("tensors") != header:
        raise ValueError(f"{name}: tensor table does not match")
    if hashlib.sha256(data).hexdigest() != meta.get("data_sha256"):
        raise ValueError(f"{name}: data_sha256 does not match")
    return meta, model, tensors


def verify_written(path, tensors):
    from safetensors.numpy import load_file
    _, _, got = read_segmodel(path)
    lib = load_file(str(path))
    for k, a in tensors.items():
        a = np.asarray(a)
        if got[k].dtype != a.dtype or not np.array_equal(got[k], a) or not np.array_equal(lib[k], a):
            raise ValueError(f"{Path(path).name}: tensor {k} did not read back unchanged")
