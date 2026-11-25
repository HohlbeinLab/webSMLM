"""Independent NumPy f32 graph executor with fixed (ci, ky, kx) convolution accumulation."""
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


def forward(ops, outputs, weights, x, feature=None):
    """Match graph.run_graph's maps/feature return contract using only NumPy arithmetic."""
    tensors = {"input": np.asarray(x, np.float32)}
    for op in ops:
        sources = [tensors[name] for name in op["in"]]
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
        else:
            raise SegmodelError("tune", f"proxy cannot execute op {kind}", "use contract-1 graph operations")
        tensors[op["id"]] = np.asarray(y, np.float32)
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
