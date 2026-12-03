"""Python client for the kit's Node bridges (spec §13.9.1): node/websmlm-bridge.mjs runs webSMLM.html's own
functions on numpy arrays, node/isc-bridge.mjs runs inSiliScope's brightfield engine.

    with Bridge() as b:
        labels = b.call("hWatershedLabels", img, w, h, {"hMin": 5, "threshold": 0, "peakFlooding": 100})
    with IscBridge(module_path, module_sha256) as ib:
        t = ib.bf(spec, slices, z_top_um, object_z_um, phase, atten)

One Node process per bridge; requests run one at a time. The protocol is documented in websmlm-bridge.mjs, the
inSiliScope ops in isc-bridge.mjs. contract_check() is the §13.9.1 contract test that `check` runs first.
"""
import collections
import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import threading
from pathlib import Path

import numpy as np

from . import seeds

KIT = Path(__file__).resolve().parents[1]
SCRIPTS = {"websmlm": KIT / "node" / "websmlm-bridge.mjs", "isc": KIT / "node" / "isc-bridge.mjs"}
SCRIPT = SCRIPTS["websmlm"]
NODE_MISSING = ("segmodel: needs Node.js 20+ and the test tools — install Node from nodejs.org, "
                "then run \"npm --prefix tools install\".")

PINNED_ABI = 20   # isc_abi_version() of the module datasets.toml pins
# ADU sha256 of the fixed contract scene (_contract_scene), recorded on the first green run (Windows 11,
# Node 24.21.0, numpy 2.x); a different value means the engine, the camera chain or the framing changed.
PINNED_SCENE_SHA256 = "f8220f3bcf60515f66f5eddc97a3f8bd5d8eeb2f6b68b5e164fd6879b03b66d3"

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
    def __init__(self, html=None, node=None, script="websmlm", args=()):
        node = node or shutil.which("node")
        if not node:
            raise BridgeError(NODE_MISSING)
        self._name = SCRIPTS[script].name
        cmd = [node, str(SCRIPTS[script])] + (["--html", str(html)] if html else []) + [str(a) for a in args]
        # Its own process group on Windows, so a console Ctrl+C reaches only Python (train's interrupt handler)
        # and never kills the child mid-request.
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
        self._p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   creationflags=flags)
        # The child's error output, kept for BridgeError (a start-up failure names its cause there).
        self._err = collections.deque(maxlen=200)
        self._drain = threading.Thread(target=lambda: self._err.extend(self._p.stderr), daemon=True)
        self._drain.start()
        self._id = 0
        self._broken = None   # why the bridge can no longer be used, once a request did not complete
        try:
            self.info = self.request({"op": "ping"})
        except BaseException:
            self.close()
            raise

    def request(self, header):
        """Send one request; returns the unpacked result (numpy arrays where the JS returned typed arrays).
        A request that does not complete (an interrupt, a dead child, a reply to another request) leaves the
        pipes out of step, so the child is stopped and every later request raises BridgeError."""
        if self._broken:
            raise BridgeError(f"{self._name} is unusable: {self._broken}; start a new bridge")
        arrays = []
        header = dict(header)
        if "args" in header:
            header["args"] = _pack(header["args"], arrays)
        self._id += 1
        header["id"] = self._id
        header["arrays"] = [{"dtype": c, "shape": [a.size]} for c, a in arrays]
        h = json.dumps(header).encode("utf-8")
        try:
            reply, got = self._exchange(h, arrays)
            if reply.get("id") != self._id:
                raise BridgeError(f"{self._name} sent the reply {reply.get('id')} to request {self._id}")
        except BaseException as e:
            self._broken = f"request {self._id} ({header.get('op')}) did not complete ({type(e).__name__})"
            if self._p.poll() is None:
                self._p.kill()
            self.close()
            raise
        if not reply.get("ok"):
            raise BridgeError(reply.get("error", "bridge error"))
        return _unpack(reply["result"], got)

    def _exchange(self, h, arrays):
        w = self._p.stdin
        try:
            w.write(struct.pack("<I", len(h)) + h)
            for _, a in arrays:
                b = a.astype(a.dtype.newbyteorder("<"), copy=False).tobytes()
                w.write(struct.pack("<I", len(b)) + b)
            w.flush()
        except OSError:
            self._stopped()
        reply = json.loads(self._read(struct.unpack("<I", self._read(4))[0]).decode("utf-8"))
        got = []
        for spec in reply.get("arrays", []):
            n = struct.unpack("<I", self._read(4))[0]
            got.append(np.frombuffer(self._read(n), dtype=np.dtype(_DT[spec["dtype"]]).newbyteorder("<"))
                       .astype(_DT[spec["dtype"]]))
        return reply, got

    def call(self, fn, *args, out=()):
        """Call an allow-listed webSMLM function. With out=(i,...) also returns those (mutated) args."""
        r = self.request({"op": "call", "fn": fn, "args": list(args), "out": list(out)})
        return (r["ret"], *r["out"]) if out else r["ret"]

    def camera(self, lam, offset, offset_std, prnu, gain, read_noise, seed, cam, frame=0):
        """webSMLM's camera (websmlm-bridge.mjs camera()): lam (expected e-, or photons for an EMCCD; sent as float32)
        times the PRNU map, offset map, then applySimCameraNoise with noise seed `seed` at noise stream `frame` (the
        two maps keep the seed's own, so only the shot and read noise change with `frame`; a time-lapse uses 3 and
        up). prnu is a fraction, gain e-/ADU, cam {type, bitDepth[, qe, emGain, cic]}. Returns the ADU image as
        float32 in lam's shape."""
        lam = np.asarray(lam)
        adu = self.request({"op": "camera", "args": {
            "lam": np.ascontiguousarray(lam, np.float32), "offset": float(offset), "offset_std": float(offset_std),
            "prnu": float(prnu), "gain": float(gain), "read_noise": float(read_noise), "seed": int(seed), "cam": cam,
            "frame": int(frame)}})
        return adu.reshape(lam.shape)

    def _read(self, n):
        buf = self._p.stdout.read(n)
        if buf is None or len(buf) != n:
            self._stopped()
        return buf

    def _stopped(self):
        try:
            self._p.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self._p.kill()
            self._p.wait()
        self._drain.join(timeout=5)
        text = b"".join(self._err).decode("utf-8", "replace").strip()
        raise BridgeError(f"{self._name} stopped unexpectedly (exit code {self._p.returncode}): "
                          f"{text or 'no error output'}")

    def close(self):
        """Ends the child (stdin closed, then waited for) and closes all three pipes; safe to call twice."""
        p = self._p
        if p.stdin and not p.stdin.closed:
            try:
                p.stdin.close()
            except OSError:
                pass
        try:
            p.wait(timeout=10)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
        self._drain.join(timeout=5)
        for f in (p.stdout, p.stderr):
            if f and not f.closed:
                f.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class IscBridge(Bridge):
    """inSiliScope's viewer module at `module`, refused at start-up unless its sha256 is `sha256`."""

    def __init__(self, module, sha256, node=None):
        super().__init__(node=node, script="isc", args=["--module", Path(module), "--sha256", sha256])

    def ping(self):
        """{module_sha256, abi, world_version}."""
        return self.request({"op": "ping"})

    def pcg4d(self, a, b, c, d):
        """isc_pcg4d(a, b, c, d) as four ints."""
        return tuple(int(v) for v in self.request({"op": "pcg4d", "args": {"a": a, "b": b, "c": c, "d": d}}))

    def grid(self, spec, upscale=None):
        """The engine's optics grid for spec (which must give bf-margin-um): {nx, ny, slices, z_top_um,
        object_z_um, sources, upscale, x0, y0}. The camera field covers cells [x0, x0 + w*upscale) x
        [y0, y0 + h*upscale); slices, z_top_um and object_z_um are the Slide query's constants (1, 1.0, 0.5), not a
        scene's. With upscale given, the call refuses unless the engine's grid is the one that upscale makes."""
        return self.request({"op": "grid", "args": {"spec": spec, "upscale": upscale}})

    def bf(self, spec, slices, z_top_um, object_z_um, phase, atten=None):
        """Brightfield transmission T [h, w] float32 of the screens phase (and atten, None = amplitude 1), each
        slices x ny x nx of grid(spec), slice 0 the lowest."""
        r = self.request({"op": "bf", "args": {
            "spec": spec, "slices": int(slices), "z_top_um": float(z_top_um), "object_z_um": float(object_z_um),
            "phase": np.ascontiguousarray(phase, np.float32),
            "atten": None if atten is None else np.ascontiguousarray(atten, np.float32)}})
        return r["t"].reshape(r["h"], r["w"])

    def bf_world(self, spec):
        """T [h, w] float32 of spec's own world (the default CellField)."""
        r = self.request({"op": "bf-world", "args": {"spec": spec}})
        return r["t"].reshape(r["h"], r["w"])


# --- the §13.9.1 contract test ------------------------------------------------------------------------------------

CONTRACT_SPEC = {"modality": "BrightField", "size": 64, "frames": 1, "pixel-nm": 100, "na": 1.4,
                 "bf-condenser-na": 0.4, "bf-wavelength-nm": 550, "bf-n-medium": 1.337, "z": 1.2, "bf-quality": 3,
                 "bf-upscale": 2, "bf-margin-um": 3, "bf-aberrations": 1, "seed": 42}


def _contract_screens(nx, ny, pitch):
    """The fixed scene's screens (phase, atten, slices, z_top, dz): one capsule (tip to tip 2.9 µm, radius
    0.45 µm, Δn 0.04, µ 0.05 /µm) lying on the coverslip at the grid centre, in two slices up to 1.5 diameters,
    so the lower slice holds most of it and a flipped slice order changes the image. Built with arithmetic and
    sqrt only (correctly rounded everywhere), so the hash pins the engine and the camera chain, not a platform's
    exp; atten is exp(-µ·dz·f/2) to first order."""
    r, half, dn, mu, slices = 0.45, 1.0, 0.04, 0.05, 2
    z_top = 3 * r
    dz = z_top / slices
    x = (np.arange(nx) - nx / 2 + 0.5) * pitch
    y = (np.arange(ny) - ny / 2 + 0.5) * pitch
    xs = np.clip(x, -half, half)
    d2 = (x - xs)[None, :] ** 2 + y[:, None] ** 2              # squared distance to the axis segment
    h = np.sqrt(np.maximum(r * r - d2, 0.0))
    inside = d2 < r * r
    k0 = 2 * math.pi / (CONTRACT_SPEC["bf-wavelength-nm"] / 1000)
    phase = np.zeros((slices, ny, nx))
    atten = np.ones((slices, ny, nx))
    for k in range(slices):
        lo, hi = np.maximum(r - h, k * dz), np.minimum(r + h, (k + 1) * dz)
        f = np.where(inside, np.maximum(hi - lo, 0.0), 0.0) / dz
        phase[k] = k0 * dz * f * dn
        atten[k] = 1 - mu * dz * f / 2
    return phase.astype(np.float32), atten.astype(np.float32), slices, z_top, dz


def _contract_scene(ib, wb):
    """The fixed scene's ADU image (uint16 [64, 64]): _contract_screens through the engine, then webSMLM's sCMOS
    chain with a fixed seed."""
    g = ib.grid(CONTRACT_SPEC, upscale=CONTRACT_SPEC["bf-upscale"])
    phase, atten, slices, z_top, dz = _contract_screens(g["nx"], g["ny"], CONTRACT_SPEC["pixel-nm"] / 1000 / g["upscale"])
    t = ib.bf(CONTRACT_SPEC, slices, z_top, dz / 2, phase, atten)
    lam =(t * np.float32(4000)).astype(np.float32).ravel()
    off = np.full(lam.size, 100.0, np.float32)
    _, adu = wb.call("applySimCameraNoise", lam, off, 1.0, 1.5, 7, 0, {"type": "scmos", "bitDepth": 16}, out=(0,))
    return adu.astype(np.uint16).reshape(t.shape)


def _parity_tuples():
    corners = [[0xFFFFFFFF if k >> j & 1 else 0 for j in range(4)] for k in range(16)]
    return corners + seeds.rng(20261125).integers(0, 2**32, size=(48, 4), dtype=np.uint64).tolist()


def contract_check(work, sources):
    """The bridge contract (spec §13.9.1): {abi, empty_T_max_dev, scene_sha256, pcg4d_parity, failed, ok}, `failed`
    naming the items off their pinned values. `sources` is registry.load()'s dict; the module is <work>/<dest> of its
    insiliscope-viewer-module entry. A bridge that cannot start (no Node, a missing or modified module, a renamed
    webSMLM function) raises BridgeError."""
    src = sources["insiliscope-viewer-module"]
    with IscBridge(Path(work.root) / src.dest, src.sha256) as ib, Bridge() as wb:
        abi = ib.ping()["abi"]
        g = ib.grid(CONTRACT_SPEC)
        empty = np.zeros((1, g["ny"], g["nx"]), np.float32)
        t = ib.bf(CONTRACT_SPEC, 1, g["z_top_um"], g["object_z_um"], empty, np.ones_like(empty))
        dev = float(np.abs(t.astype(np.float64) - 1).max())
        scene = hashlib.sha256(_contract_scene(ib, wb).astype("<u2").tobytes()).hexdigest()
        parity = True
        for tup in _parity_tuples():
            _, js = wb.call("pcg4dInto", *tup, np.zeros(4, np.uint32), out=(4,))
            py = seeds.pcg4d(*tup)
            parity = parity and ib.pcg4d(*tup) == py == tuple(int(v) for v in js)
    good = {"abi": abi == PINNED_ABI, "empty_T_max_dev": dev <= 1e-6, "scene_sha256": scene == PINNED_SCENE_SHA256,
            "pcg4d_parity": parity}
    failed = [k for k, ok in good.items() if not ok]
    return {"abi": abi, "empty_T_max_dev": dev, "scene_sha256": scene, "pcg4d_parity": parity, "failed": failed,
            "ok": not failed}
