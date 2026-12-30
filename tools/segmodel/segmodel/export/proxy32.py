"""Independent NumPy f32 graph executor with fixed (ci, ky, kx) convolution accumulation. It shares no code with
graph.py/ops.py (the torch reference): its gate is proxy32.check against that reference, not bit-exactness."""
import math

import numpy as np

from ..log import SegmodelError
from ..train.norm import percentile_linear


def _conv(x, w, b):
    _, _, h, width = x.shape
    k, cout = w.shape[-1], w.shape[0]
    pad = k // 2
    padded = np.pad(x, ((0, 0), (0, 0), (pad, pad), (pad, pad)))
    out = np.zeros((x.shape[0], cout, h, width), np.float32)
    for ci in range(w.shape[1]):
        for ky in range(k):
            for kx in range(k):
                out += padded[:, ci:ci + 1, ky:ky + h, kx:kx + width] * w[None, :, ci, ky, kx, None, None]
    out += b[None, :, None, None]
    return out


def _up(x, mode):
    if mode == "nearest":
        return x.repeat(2, -2).repeat(2, -1)
    h, w = x.shape[-2:]
    ys = np.maximum((np.arange(h * 2, dtype=np.float32) + .5) / 2 - .5, 0.)
    xs = np.maximum((np.arange(w * 2, dtype=np.float32) + .5) / 2 - .5, 0.)
    y0, x0 = ys.astype(int), xs.astype(int)
    y1, x1 = np.minimum(y0 + 1, h - 1), np.minimum(x0 + 1, w - 1)
    wy, wx = (ys - y0).astype(np.float32)[None, None, :, None], (xs - x0).astype(np.float32)[None, None, None, :]
    top = x[:, :, y0[:, None], x0] * (1 - wx) + x[:, :, y0[:, None], x1] * wx
    bottom = x[:, :, y1[:, None], x0] * (1 - wx) + x[:, :, y1[:, None], x1] * wx
    return top * (1 - wy) + bottom * wy


def _activation(x, name):
    if name == "relu":
        return np.maximum(x, np.float32(0))
    if name == "sigmoid":
        with np.errstate(over="ignore"):
            return np.float32(1) / (np.float32(1) + np.exp(-x))
    return x


def _instance_norm(x, gamma, beta, act):
    """Spec 4.2 in float32: per-channel mean and biased variance over the tile, eps 1e-5."""
    mean = x.mean((2, 3), keepdims=True, dtype=np.float32)
    var = ((x - mean) ** 2).mean((2, 3), keepdims=True, dtype=np.float32)
    y = (x - mean) / np.sqrt(var + np.float32(1e-5)) * gamma[None, :, None, None] + beta[None, :, None, None]
    return _activation(y, act)


def _log_sigmoid(g):
    return np.minimum(g, np.float32(0)) - np.log1p(np.exp(-np.abs(g)))      # no overflow


def _temporal_attention(q, kvg, bias, heads, radius):
    """Spec 4.4 in float32: q [N,C,H,W] of the current frame, kvg one [N,2C+1,H,W] (k, v, gate) per frame, oldest first, None
    for an unavailable frame. Every pixel gathers its (2·radius+1)² tokens per frame; those outside the tile get -inf."""
    n, c, h, w = q.shape
    if c % heads or bias.shape != (heads, len(kvg)) or any(f is not None and f.shape != (n, 2 * c + 1, h, w) for f in kvg):
        raise SegmodelError("tune", f"tattn has q {q.shape}, kvg {[None if f is None else f.shape for f in kvg]}, bias_t "
                            f"{bias.shape} and heads={heads}: need C and 2C+1 channels, C divisible by heads, bias_t [heads, T]",
                            "fix the graph's tattn op")
    d = c // heads
    qq, scale = q.reshape(n, heads, d, h, w), np.float32(1 / math.sqrt(d))
    row, col = np.mgrid[0:h, 0:w]
    logits, values = [], []
    for age, f in enumerate(reversed(kvg)):                                 # age 0 = the current frame
        if f is None:
            continue
        k, v, logm = f[:, :c].reshape(qq.shape), f[:, c:2 * c].reshape(qq.shape), _log_sigmoid(f[:, 2 * c:])
        for dy, dx in np.ndindex(2 * radius + 1, 2 * radius + 1):
            y, x = row + dy - radius, col + dx - radius
            inside = (y >= 0) & (y < h) & (x >= 0) & (x < w)
            y, x = y.clip(0, h - 1), x.clip(0, w - 1)
            logit = np.einsum("nhdyx,nhdyx->nhyx", qq, k[..., y, x]) * scale + logm[..., y, x] + bias[None, :, age, None, None]
            logits.append(np.where(inside, logit, np.float32(-np.inf)))
            values.append(v[..., y, x])
    logit = np.stack(logits)
    e = np.exp(logit - logit.max(0))
    return np.einsum("tnhyx,tnhdyx->nhdyx", e / e.sum(0), np.stack(values)).reshape(q.shape)


def _attention(x, heads, window):
    """Spec 4.3 in float32 with the maximum subtracted before the exponential; window 0 = the whole tile."""
    n, ch, h, w = x.shape
    c = (ch - 1) // 3
    if c < 1 or ch != 3 * c + 1 or c % heads:
        raise SegmodelError("tune", f"attn input has {ch} channels, need 3C+1 with C divisible by heads={heads}",
                            "fix the graph's attn input")
    d = c // heads
    q, k, v, g = x[:, :c], x[:, c:2 * c], x[:, 2 * c:3 * c], x[:, 3 * c]
    logm = _log_sigmoid(g)
    scale = np.float32(1 / math.sqrt(d))
    ww = window or max(h, w)
    out = np.empty((n, c, h, w), np.float32)
    for y0 in range(0, h, ww):
        for x0 in range(0, w, ww):
            ys, xs = slice(y0, y0 + ww), slice(x0, x0 + ww)
            qq, kk, vv = (a[:, :, ys, xs].reshape(n, heads, d, -1) for a in (q, k, v))
            logit = np.matmul(qq.transpose(0, 1, 3, 2), kk) * scale + logm[:, ys, xs].reshape(n, 1, 1, -1)
            e = np.exp(logit - logit.max(-1, keepdims=True))
            a = e / e.sum(-1, keepdims=True)
            out[:, :, ys, xs] = np.matmul(vv, a.transpose(0, 1, 3, 2)).reshape(out[:, :, ys, xs].shape)
    return out


def _op(op, sources, weights):
    """One op, any but tattn, on its input arrays."""
    kind = op["op"]
    if kind == "conv2d":
        w, b = weights[op["id"]]
        y = _activation(_conv(sources[0], np.asarray(w, np.float32), np.asarray(b, np.float32)), op["act"])
    elif kind == "maxpool2d":
        a = sources[0]
        h, w = a.shape[-2] // 2, a.shape[-1] // 2
        y = a[..., :h * 2, :w * 2].reshape(*a.shape[:2], h, 2, w, 2).max((3, 5))
    elif kind == "upsample2d":
        y = _up(sources[0], op["mode"])
    elif kind == "concat":
        y = np.concatenate(sources, axis=1)
    elif kind == "instance_norm":
        gamma, beta = weights[op["id"]]
        y = _instance_norm(sources[0], np.asarray(gamma, np.float32), np.asarray(beta, np.float32), op["act"])
    elif kind == "add":
        if sources[0].shape != sources[1].shape or op["act"] not in ("none", "relu"):
            raise SegmodelError("tune", f"add {op['id']!r} needs inputs of one shape and act none or relu",
                                "fix the graph's add op")
        y = _activation(sources[0] + sources[1], op["act"])
    elif kind == "mul":
        if sources[1].shape[1] not in (1, sources[0].shape[1]) or sources[0].shape[2:] != sources[1].shape[2:]:
            raise SegmodelError("tune", f"mul {op['id']!r}: the second input must have the first's channels or 1",
                                "fix the graph's mul op")
        y = sources[0] * sources[1]
    elif kind == "attn":
        y = _attention(sources[0], op["heads"], op["window"])
    else:
        raise SegmodelError("tune", f"proxy cannot execute op {kind}", "use an op the proxy implements")
    return np.asarray(y, np.float32)


def forward(ops, outputs, weights, x, feature=None, avail=None):
    """Match graph.run_graph's maps/feature return contract, clips ([T,1,H,W], `avail` flags) and op scopes included, using
    only NumPy arithmetic. `clip[id]` holds a frame-scope tensor's instance per frame, None for an unavailable frame."""
    x = np.asarray(x, np.float32)
    avail = [True] * x.shape[0] if avail is None else [bool(a) for a in avail]
    if len(avail) != x.shape[0] or not avail[-1]:
        raise SegmodelError("tune", f"avail needs one flag per frame ({x.shape[0]}) with the current (last) frame available",
                            "fix the avail flags")
    clip = {"input": [x[i:i + 1] if a else None for i, a in enumerate(avail)]}
    tensors = {"input": clip["input"][-1]}                     # the current frame's instance of every tensor
    for op in ops:
        name, kind, scope = op["id"], op["op"], op.get("scope", "clip")
        if scope not in ("frame", "clip") or (kind == "tattn" and scope == "frame"):
            raise SegmodelError("tune", f"{kind} {name!r} cannot have the scope {scope!r}", "use frame or clip, and clip for a tattn")
        if (kind == "tattn" or scope == "frame") and not all(s in clip for s in op["in"]):
            raise SegmodelError("tune", f"{kind} {name!r} reads {op['in']}, which must all be frame-scope", "fix the ops' scopes")
        if kind == "tattn":
            q, kvg = op["in"]
            tensors[name] = _temporal_attention(tensors[q], clip[kvg], np.asarray(weights[name][0], np.float32), op["heads"], op["radius"])
        elif scope == "frame":
            clip[name] = [_op(op, [clip[s][i] for s in op["in"]], weights) if a else None for i, a in enumerate(avail)]
            tensors[name] = clip[name][-1]
        else:
            tensors[name] = _op(op, [tensors[s] for s in op["in"]], weights)
    maps = [_activation(tensors[o["from"]][0, o["channel"]], o["act"]) for o in outputs]
    return maps, tensors[feature][0] if feature else None


def check(actual, expected, atol, rtol):
    """Require p99(error/tolerance)<=1/3 and max(error/tolerance)<=1/2."""
    error = np.concatenate([np.abs(a.astype(np.float64) - b).ravel() for a, b in zip(actual, expected)])
    tolerance = np.concatenate([(atol + rtol * np.abs(b.astype(np.float64))).ravel() for b in expected])
    ratio = error / tolerance
    if not np.isfinite(ratio).all() or percentile_linear(ratio, 99) > 1 / 3 or ratio.max() > .5:
        raise SegmodelError("tune", "proxy f32 gate failed (p99 > tolerance/3 or max > tolerance/2)",
                            "inspect deployed graph arithmetic before export")
    return {"proxy_p99_abs": float(percentile_linear(error, 99)), "proxy_max_abs": float(error.max())}
