"""`segmodel.py fixtures --contract2` (P2 task 3): six tiny random-weight contract-2 models with their own
`selftest.input/output`, the kit-side oracle the app's CPU and GPU kernels are checked against. Graphs are op lists
composed here (not SegUNet); weights come from `default_rng(seed + i)`; `selftest.output` is run_graph's answer."""
import os
from pathlib import Path

import numpy as np
import torch

from ..train.model import head_outputs
from .cases import describe, graph_depth, receptive_halo
from .fold import quantise
from .graph import run_graph, to_torch
from .writer import write_segmodel

C2_BUDGET_BYTES = 250_000   # the six files together
SEED = 20261218
# conv std = CONV_GAIN/sqrt(cin k^2): about He's sqrt(2), so a conv + relu keeps activations O(1). A gain of 0.3 shrinks them
# 0.3x per conv and the sigmoid maps come out constant to ~1e-3, which no kernel bug could move.
CONV_GAIN = 1.4
_SPEC = {"version": "1.0.0", "outputs": head_outputs(2), "pixel_size_nm": {"min": 65.0, "max": 160.0},
         "normalisation": {"kind": "percentile", "lo": 1.0, "hi": 99.0, "clip": [-1.0, 2.0], "invert": False},
         "h_min": 0.2, "min_area_um2": 0.05, "window_px": 64, "k": 3}


class Graph:
    """Op-list builder that tracks channels, so a conv's `cin` and an attn's widths follow from the graph."""

    def __init__(self):
        self.ops, self.ch, self.qkv = [], {"input": 1}, set()

    def _add(self, op_id, kind, src, ch, **kw):
        self.ops.append({"id": op_id, "op": kind, "in": [src] if isinstance(src, str) else list(src), **kw})
        self.ch[op_id] = ch
        return op_id

    def conv(self, op_id, src, cout, k=3, act="relu"):
        return self._add(op_id, "conv2d", src, cout, cin=self.ch[src], cout=cout, k=k, act=act)

    def pool(self, op_id, src):
        return self._add(op_id, "maxpool2d", src, self.ch[src])

    def up(self, op_id, src, mode):
        extra = {"align_corners": False} if mode == "bilinear" else {}
        return self._add(op_id, "upsample2d", src, self.ch[src], mode=mode, **extra)

    def concat(self, op_id, *src):
        return self._add(op_id, "concat", src, sum(self.ch[s] for s in src))

    def norm(self, op_id, src, act):
        return self._add(op_id, "instance_norm", src, self.ch[src], act=act)

    def add(self, op_id, a, b, act):
        return self._add(op_id, "add", [a, b], self.ch[a], act=act)

    def mul(self, op_id, a, gate):
        return self._add(op_id, "mul", [a, gate], self.ch[a])

    def attn(self, op_id, src, heads, window):
        """The 1x1 conv making q, k, v and the gate logit (3C+1 channels), then the attn op (C channels)."""
        c = self.ch[src]
        self.qkv.add(self.conv(f"{op_id}.qkv", src, 3 * c + 1, k=1, act="none"))
        return self._add(op_id, "attn", f"{op_id}.qkv", c, heads=heads, window=window)


def _unet_tail(g, src, skips, up_mode, convs):
    """Decoder: per level (deepest first) upsample, concat the skip, one conv; `convs` = the channels per level."""
    for level, (skip, cout) in reversed(list(enumerate(zip(skips, convs)))):
        up = g.up(f"dec{level}.up", src, up_mode)
        src = g.conv(f"dec{level}", g.concat(f"dec{level}.cat", skip, up), cout)
    return g.conv("head", src, 2, k=1, act="none")


def _conv_graph():
    """Three levels, nearest upsampling, one conv per level and a 1x1 bottleneck: the halo is 24, so one 64 px tile holds
    it (2*24 + 8 = 56). With 3x3 convs there it is 32 and 72 > 64; with two convs per level 56."""
    g = Graph()
    src, skips = "input", []
    for level, cout in enumerate((8, 12, 16)):
        skips.append(g.conv(f"enc{level}", src, cout))
        src = g.pool(f"enc{level}.pool", skips[-1])
    g.conv("bott", src, 16, k=1)
    _unet_tail(g, "bott", skips, "nearest", (8, 8, 12))
    return g, "bott"


def _norm_graph():
    g = Graph()
    e0 = g.conv("enc0", "input", 8, act="none")
    n0 = g.norm("enc0.norm", e0, "relu")
    b = g.conv("bott", g.pool("enc0.pool", n0), 8, act="none")
    nb = g.norm("bott.norm", b, "sigmoid")
    g.conv("bott.out", nb, 8)
    g.conv("dec0", g.concat("dec0.cat", n0, g.up("dec0.up", "bott.out", "bilinear")), 8)
    g.conv("head", "dec0", 2, k=1, act="none")
    return g, "bott.out"


def _addmul_graph():
    g = Graph()
    c1 = g.conv("enc0", "input", 8)
    c2 = g.conv("enc0.res", c1, 8, act="none")                          # signed, so the relu of the add below clips
    a1 = g.add("enc0.add", c1, c2, "relu")
    gate = g.conv("enc0.gate", a1, 1, k=1, act="sigmoid")
    m1 = g.mul("enc0.mul", a1, gate)                                    # a 1-channel gate over 8 channels
    b = g.conv("bott", g.pool("enc0.pool", m1), 8, act="none")          # signed, so the act-none add below carries negatives
    a2 = g.add("dec0.add", m1, g.up("dec0.up", b, "nearest"), "none")
    g.conv("dec0", g.mul("dec0.mul", a2, c1), 8)                        # and a full-width product
    g.conv("head", "dec0", 2, k=1, act="none")
    return g, "bott"


def _attn_graph(heads, window, levels):
    """Attention at the deepest level of a small U-Net; its residual `add` carries the unattended features."""
    g = Graph()
    src, skips = "input", []
    for level in range(levels):
        skips.append(g.conv(f"enc{level}", src, 8))
        src = g.pool(f"enc{level}.pool", skips[-1])
    b = g.conv("bott", src, 8)
    res = g.add("bott.res", b, g.conv("bott.proj", g.attn("bott.attn", b, heads, window), 8, k=1, act="none"), "relu")
    _unet_tail(g, res, skips, "nearest", (8,) * levels)
    return g, "bott"


def _mix_graph():
    """Every static op on two levels: an instance_norm and an add (a gated skip plus the upsampled path) both feed a concat."""
    g = Graph()
    e0 = g.norm("enc0.norm", g.conv("enc0", "input", 8, act="none"), "relu")
    e1 = g.conv("enc1", g.pool("enc0.pool", e0), 8, act="none")         # signed, so dec1.add's relu clips
    b = g.conv("bott", g.pool("enc1.pool", e1), 8)
    res = g.add("bott.res", b, g.conv("bott.proj", g.attn("bott.attn", b, 2, 4), 8, k=1, act="none"), "relu")
    up1 = g.up("dec1.up", res, "bilinear")
    gated = g.mul("enc1.gate.mul", e1, g.conv("enc1.gate", e1, 1, k=1, act="sigmoid"))
    d1 = g.conv("dec1", g.concat("dec1.cat", g.add("dec1.add", gated, up1, "relu"), e1), 8)
    d0 = g.conv("dec0", g.concat("dec0.cat", e0, g.up("dec0.up", d1, "nearest")), 8)
    g.conv("head", d0, 2, k=1, act="none")
    return g, "bott"


# name, graph, weight dtype, selftest (H, W). H, W: multiples of 2^D, 40 where the deepest grid is odd (D = 3).
FIXTURES = [
    ("c2-conv", _conv_graph, "I8", (40, 48)),
    ("c2-norm", _norm_graph, "F16", (32, 40)),
    ("c2-addmul", _addmul_graph, "F16", (32, 32)),
    ("c2-attn", lambda: _attn_graph(2, 4, 2), "F16", (40, 48)),
    ("c2-attn-global", lambda: _attn_graph(1, 0, 1), "F16", (32, 40)),
    ("c2-mix", _mix_graph, "F16", (40, 48)),
]


def _weights(g, rng):
    """op id -> (w, b) / {weight, bias}: conv w ~ N(0, CONV_GAIN/sqrt(cin k^2)) (N(0, 0.5) before an attn), b ~ N(0, 0.1);
    instance_norm gamma 1 +- 0.2, beta +- 0.1."""
    folded = {}
    for o in g.ops:
        if o["op"] == "conv2d":
            std = 0.5 if o["id"] in g.qkv else CONV_GAIN / np.sqrt(o["cin"] * o["k"] ** 2)
            folded[o["id"]] = (rng.normal(0, std, (o["cout"], o["cin"], o["k"], o["k"])).astype(np.float32),
                               rng.normal(0, 0.1, o["cout"]).astype(np.float32))
        elif o["op"] == "instance_norm":
            c = g.ch[o["id"]]
            folded[o["id"]] = {"weight": rng.uniform(0.8, 1.2, c).astype(np.float32),
                               "bias": rng.uniform(-0.1, 0.1, c).astype(np.float32)}
    return folded


def _image(rng, h, w):
    """Smooth float32 image, roughly -1..3: a few Gaussian blobs on a -0.5 floor plus noise (no bridge, no normaliser)."""
    yy, xx = np.mgrid[0:h, 0:w]
    img = rng.normal(0, 0.1, (h, w)) - 0.5
    for _ in range(4):
        cx, cy, s, a = rng.uniform(0, w), rng.uniform(0, h), rng.uniform(3, 7), rng.uniform(0.6, 1.6)
        img += a * np.exp(-((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * s * s))
    return img.astype(np.float32)[None, None]


def make_c2_fixtures(out_dir, seed=SEED):
    """Writes <out_dir>/<name>.safetensors for the six static fixtures -> {name: path}; the same seed gives the same bytes."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    producer = f"tools/segmodel 0.1.0; torch {torch.__version__}"
    paths = {}
    for i, (name, build, dtype, (h, w)) in enumerate(FIXTURES):
        g, feature = build()
        rng = np.random.default_rng(seed + i)
        x = _image(rng, h, w)
        stored, deployed = quantise(_weights(g, rng), dtype)
        spec = {**_SPEC, "id": name, "name": f"Contract-2 {name}", "levels": graph_depth(g.ops), "ood_feature": feature}
        halo, stride = receptive_halo(g.ops), 2 ** graph_depth(g.ops)
        tile = -(-(2 * halo + stride) // 64) * 64                      # the smallest multiple of 64 the spec's rule allows
        desc = describe(spec, g.ops, 0.5, 1.0, 8, contract=2, canonical_tile=tile, halo=halo)
        outs, _ = run_graph(g.ops, desc["graph"]["outputs"], to_torch(deployed), torch.from_numpy(x), feature)
        feat = g.ch[feature]
        tensors = {**stored, "selftest.input": x, "selftest.output": torch.stack(outs)[None].numpy().astype(np.float32),
                   "ood.mean": rng.normal(0, 0.1, feat).astype(np.float32),
                   "ood.std": rng.uniform(0.5, 1.5, feat).astype(np.float32),
                   "ood.reference": rng.normal(0, 1, (8, feat)).astype(np.float16)}
        paths[name] = out_dir / f"{name}.safetensors"
        os.replace(write_segmodel(out_dir, desc, tensors, producer), paths[name])   # the writer names it <id>-<version>
    total = sum(p.stat().st_size for p in paths.values())
    if total > C2_BUDGET_BYTES:
        raise ValueError(f"the contract-2 fixtures are {total:,} bytes, over the {C2_BUDGET_BYTES:,} budget: shrink them")
    return paths
