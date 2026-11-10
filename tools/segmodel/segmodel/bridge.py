"""Python client for node/websmlm-bridge.mjs: call webSMLM.html's own functions on numpy arrays.

    with Bridge() as b:
        labels = b.call("hWatershedLabels", img, w, h, {"hMin": 5, "threshold": 0, "peakFlooding": 100})

One Node process per Bridge; requests run one at a time. The protocol is documented in the .mjs.
"""
import json
import shutil
import struct
import subprocess
from pathlib import Path

import numpy as np

KIT = Path(__file__).resolve().parents[1]
SCRIPT = KIT / "node" / "websmlm-bridge.mjs"
NODE_MISSING = ("segmodel: needs Node.js 20+ and the test tools — install Node from nodejs.org, "
                "then run \"npm --prefix tools install\".")

_DT = {"f32": np.float32, "f64": np.float64, "i32": np.int32, "u32": np.uint32,
       "i16": np.int16, "u16": np.uint16, "i8": np.int8, "u8": np.uint8}
_CODE = {np.dtype(v): k for k, v in _DT.items()}


def _pack(value, arrays):
    if isinstance(value, np.ndarray):
        code = _CODE.get(value.dtype.newbyteorder("=") if value.dtype.byteorder in "<>" else value.dtype)
        if code is None:
            raise TypeError(f"bridge cannot send dtype {value.dtype}")
        arrays.append((code, np.ascontiguousarray(value, dtype=_DT[code]).ravel()))
        return {"$a": len(arrays) - 1}
    if isinstance(value, (list, tuple)):
        return [_pack(v, arrays) for v in value]
    if isinstance(value, dict):
        return {k: _pack(v, arrays) for k, v in value.items()}
    if isinstance(value, np.generic):
        return value.item()
    return value


def _unpack(value, arrays):
    if isinstance(value, list):
        return [_unpack(v, arrays) for v in value]
    if isinstance(value, dict):
        if set(value) == {"$a"}:
            return arrays[value["$a"]]
        return {k: _unpack(v, arrays) for k, v in value.items()}
    return value


class BridgeError(RuntimeError):
    pass


class Bridge:
    def __init__(self, html=None, node=None):
        node = node or shutil.which("node")
        if not node:
            raise BridgeError(NODE_MISSING)
        cmd = [node, str(SCRIPT)] + (["--html", str(html)] if html else [])
        self._p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self._id = 0
        self.info = self.request({"op": "ping"})

    def request(self, header):
        """Send one request; returns the unpacked result (numpy arrays where the JS returned typed arrays)."""
        arrays = []
        header = dict(header)
        if "args" in header:
            header["args"] = _pack(header["args"], arrays)
        self._id += 1
        header["id"] = self._id
        header["arrays"] = [{"dtype": c, "shape": [a.size]} for c, a in arrays]
        h = json.dumps(header).encode("utf-8")
        w = self._p.stdin
        w.write(struct.pack("<I", len(h)) + h)
        for _, a in arrays:
            b = a.astype(a.dtype.newbyteorder("<"), copy=False).tobytes()
            w.write(struct.pack("<I", len(b)) + b)
        w.flush()
        reply = json.loads(self._read(struct.unpack("<I", self._read(4))[0]).decode("utf-8"))
        got = []
        for spec in reply.get("arrays", []):
            n = struct.unpack("<I", self._read(4))[0]
            got.append(np.frombuffer(self._read(n), dtype=np.dtype(_DT[spec["dtype"]]).newbyteorder("<"))
                       .astype(_DT[spec["dtype"]]))
        if not reply.get("ok"):
            raise BridgeError(reply.get("error", "bridge error"))
        return _unpack(reply["result"], got)

    def call(self, fn, *args, out=()):
        """Call an allow-listed webSMLM function. With out=(i,...) also returns those (mutated) args."""
        r = self.request({"op": "call", "fn": fn, "args": list(args), "out": list(out)})
        return (r["ret"], *r["out"]) if out else r["ret"]

    def _read(self, n):
        buf = self._p.stdout.read(n)
        if buf is None or len(buf) != n:
            raise BridgeError("websmlm-bridge stopped unexpectedly (see its error output above)")
        return buf

    def close(self):
        if self._p.poll() is None:
            self._p.stdin.close()
            self._p.wait(timeout=10)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
