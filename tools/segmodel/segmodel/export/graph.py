"""Torch executor of a contract-1/2 graph (spec §4.1-4.2) on deployed weights: the kit's reference forward."""
import torch
import torch.nn.functional as F

from .ops import instance_norm, mask_attention, temporal_mask_attention


def to_torch(weights):
    """op id -> (tensor, tensor | None): (w, b) for a conv, (γ, β) for instance_norm, (bias_t, None) for tattn.
    Takes `quantise`'s deployed pairs or `fold_bn`'s output (a dict of named arrays for the non-conv ops)."""
    out = {}
    for op_id, entry in weights.items():
        arrays = list(entry.values()) if isinstance(entry, dict) else list(entry)
        arrays += [None] * (2 - len(arrays))
        out[op_id] = tuple(None if a is None else torch.from_numpy(a) for a in arrays)
    return out


def _apply(o, a, weights):
    """The result of one op, any but tattn, on its input tensors `a`."""
    if o["op"] == "conv2d":
        w, b = weights[o["id"]]
        y = F.conv2d(a[0], w, b, padding=(o["k"] - 1) // 2)
        return torch.relu(y) if o["act"] == "relu" else torch.sigmoid(y) if o["act"] == "sigmoid" else y
    if o["op"] == "maxpool2d":
        return F.max_pool2d(a[0], 2)
    if o["op"] == "upsample2d":
        return F.interpolate(a[0], scale_factor=2, mode=o["mode"], align_corners=False if o["mode"] == "bilinear" else None)
    if o["op"] == "concat":
        return torch.cat(a, 1)
    if o["op"] == "instance_norm":
        gamma, beta = weights[o["id"]]
        return instance_norm(a[0], gamma, beta, o["act"])
    if o["op"] == "add":
        if a[0].shape != a[1].shape or o["act"] not in ("none", "relu"):
            raise ValueError(f"add {o['id']!r}: needs inputs of one shape and act none or relu")
        y = a[0] + a[1]
        return torch.relu(y) if o["act"] == "relu" else y
    if o["op"] == "mul":
        if a[1].shape[1] not in (1, a[0].shape[1]) or a[0].shape[2:] != a[1].shape[2:]:
            raise ValueError(f"mul {o['id']!r}: the second input must have the first's channels or 1")
        return a[0] * a[1]
    if o["op"] == "attn":
        return mask_attention(a[0], o["heads"], o["window"])
    raise ValueError(f"op {o['op']!r} is not implemented by run_graph")


def _tattn(o, per_frame, weights):
    """tattn on the per-frame instances of its two inputs. An unavailable frame's slot holds NaN, so a read would show."""
    q, kvg = (per_frame[s] for s in o["in"])
    slots = [torch.full_like(kvg[-1], float("nan")) if f is None else f for f in kvg]
    return temporal_mask_attention(q[-1], torch.stack(slots), weights[o["id"]][0], [f is not None for f in kvg],
                                   o["heads"], o["radius"])


def run_graph(ops, outputs, weights, x, feature, avail=None):
    """x [T,cin,H,W] f32: the T frames of a clip, oldest first, the last the current one (T = 1: a single image). Returns
    ([H,W] per graph output after its activation, in `outputs` order), the feature op's map [C,h,w]), both of the current
    frame. `avail` (default: all) flags the available frames; an unavailable one is never read, and the current one must be
    available. Scope (spec 4.5): a "frame" op runs on every available frame and reads only `input` and other frame-scope
    ops; the others ("clip", the default) run once and read the current frame's instance of a frame-scope tensor; tattn
    alone reads all the instances. Breaking these rules, or an op this executor does not implement, raises ValueError."""
    avail = [True] * len(x) if avail is None else [bool(a) for a in avail]
    if len(avail) != len(x) or not avail[-1]:
        raise ValueError(f"avail needs one flag per frame ({len(x)}) with the current (last) frame available")
    per_frame, once = {"input": [f[None] if a else None for f, a in zip(x, avail)]}, {}    # None = an unavailable frame

    def current(name):
        return per_frame[name][-1] if name in per_frame else once[name]

    with torch.no_grad():
        for o in ops:
            scope, clip_inputs = o.get("scope", "clip"), [s for s in o["in"] if s not in per_frame]
            if scope not in ("frame", "clip"):
                raise ValueError(f"op {o['id']!r}: scope {scope!r} is not frame or clip")
            if clip_inputs and (scope == "frame" or o["op"] == "tattn"):
                raise ValueError(f"{o['op']} {o['id']!r} reads {clip_inputs[0]!r}, which is not a frame-scope tensor")
            if o["op"] == "tattn":
                if scope == "frame":
                    raise ValueError(f"tattn {o['id']!r} gives the current frame only: its scope must be clip")
                once[o["id"]] = _tattn(o, per_frame, weights)
            elif scope == "frame":
                per_frame[o["id"]] = [_apply(o, [per_frame[s][tau] for s in o["in"]], weights) if a else None
                                      for tau, a in enumerate(avail)]
            else:
                once[o["id"]] = _apply(o, [current(s) for s in o["in"]], weights)
        outs = []
        for q in outputs:
            m = current(q["from"])[0, q["channel"]]
            outs.append(torch.sigmoid(m) if q["act"] == "sigmoid" else m)
    return outs, current(feature)[0]
