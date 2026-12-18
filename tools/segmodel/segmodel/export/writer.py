"""Two-pass safetensors writer (spec §3.1-§3.7): pass 1 lays tensors out (F64/F32/I32 before F16 before
I8, then by name, so every tensor is naturally aligned); pass 2 hashes and frames them."""
import hashlib
import json
import os
from pathlib import Path

import numpy as np

MAX_HEADER = 100_000_000   # bytes, the runtime's ST_MAX_HEADER (it reads the padded length)
_ST = {("f", 8): "F64", ("f", 4): "F32", ("i", 4): "I32", ("f", 2): "F16", ("i", 1): "I8"}


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def layout(tensors):
    names = sorted(tensors, key=lambda n: (-np.asarray(tensors[n]).dtype.itemsize, n))
    entries, parts, pos = {}, [], 0
    for n in names:
        a = np.ascontiguousarray(tensors[n])
        dt = _ST[(a.dtype.kind, a.dtype.itemsize)]
        b = a.astype(a.dtype.newbyteorder("<"), copy=False).tobytes()
        entries[n] = {"dtype": dt, "shape": list(a.shape), "data_offsets": [pos, pos + len(b)]}
        parts.append(b)
        pos += len(b)
    return entries, b"".join(parts)


def frame(metadata, entries, data):
    h = dumps({"__metadata__": metadata, **entries}).encode("utf-8")
    h += b" " * (-(8 + len(h)) % 8)                      # (8+N) % 8 == 0
    if len(h) > MAX_HEADER:
        raise ValueError(f"safetensors header is {len(h):,} bytes, over the runtime's {MAX_HEADER:,} limit")
    return len(h).to_bytes(8, "little") + h + data


def write_atomic(path, blob):
    tmp = Path(str(path) + ".tmp")
    tmp.write_bytes(blob)
    os.replace(tmp, path)


def write_safetensors(path, metadata, tensors):
    entries, data = layout(tensors)
    write_atomic(path, frame(metadata, entries, data))
    return Path(path)


def write_segmodel(out_dir, model, tensors, producer):
    """Writes <id>-<version>.safetensors; model["tensors"] is set to the exact header entries. meta.contract is the
    number after the schema's last slash ("webSMLM-segmodel/2" -> "2"); any other schema is refused."""
    contract = model["schema"].rsplit("/", 1)[-1]
    if model["schema"] != "webSMLM-segmodel/" + contract or contract not in ("1", "2"):
        raise ValueError(f"model schema {model['schema']!r} is not webSMLM-segmodel/1 or /2")
    entries, data = layout(tensors)
    model = {**model, "tensors": entries}
    text = dumps(model)
    meta = {"format": "webSMLM-segmodel", "contract": contract, "model": text,
            "model_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "data_sha256": hashlib.sha256(data).hexdigest(), "producer": producer}
    path = Path(out_dir) / f"{model['id']}-{model['version']}.safetensors"
    write_atomic(path, frame(meta, entries, data))
    from .reader import verify_written
    verify_written(path, tensors)
    return path
