"""Torch executor of a contract-1/2 graph (spec §4.1-4.2) on deployed weights: the kit's reference forward."""
import torch
import torch.nn.functional as F

from .ops import instance_norm, mask_attention


def to_torch(weights):
    """op id -> (tensor, tensor | None): (w, b) for a conv, (γ, β) for instance_norm, (bias_t, None) for tattn.
    Takes `quantise`'s deployed pairs or `fold_bn`'s output (a dict of named arrays for the non-conv ops)."""
    out = {}
    for op_id, entry in weights.items():
        arrays = list(entry.values()) if isinstance(entry, dict) else list(entry)
        arrays += [None] * (2 - len(arrays))
        out[op_id] = tuple(None if a is None else torch.from_numpy(a) for a in arrays)
    return out


def run_graph(ops, outputs, weights, x, feature):
    """x [1,cin,H,W] f32. Returns ([H,W] per graph output after its activation, in `outputs` order),
    the feature op's map [C,h,w]). An op this executor does not implement raises ValueError."""
    t = {"input": x}
    with torch.no_grad():
        for o in ops:
            a = [t[s] for s in o["in"]]
            if o["op"] == "conv2d":
                w, b = weights[o["id"]]
                y = F.conv2d(a[0], w, b, padding=(o["k"] - 1) // 2)
                y = torch.relu(y) if o["act"] == "relu" else torch.sigmoid(y) if o["act"] == "sigmoid" else y
            elif o["op"] == "maxpool2d":
                y = F.max_pool2d(a[0], 2)
            elif o["op"] == "upsample2d":
                y = F.interpolate(a[0], scale_factor=2, mode=o["mode"],
                                  align_corners=False if o["mode"] == "bilinear" else None)
            elif o["op"] == "concat":
                y = torch.cat(a, 1)
            elif o["op"] == "instance_norm":
                gamma, beta = weights[o["id"]]
                y = instance_norm(a[0], gamma, beta, o["act"])
            elif o["op"] == "add":
                if a[0].shape != a[1].shape or o["act"] not in ("none", "relu"):
                    raise ValueError(f"add {o['id']!r}: needs inputs of one shape and act none or relu")
                y = a[0] + a[1]
                y = torch.relu(y) if o["act"] == "relu" else y
            elif o["op"] == "mul":
                if a[1].shape[1] not in (1, a[0].shape[1]) or a[0].shape[2:] != a[1].shape[2:]:
                    raise ValueError(f"mul {o['id']!r}: the second input must have the first's channels or 1")
                y = a[0] * a[1]
            elif o["op"] == "attn":
                y = mask_attention(a[0], o["heads"], o["window"])
            else:
                raise ValueError(f"op {o['op']!r} is not implemented by run_graph")
            t[o["id"]] = y
        outs = []
        for q in outputs:
            m = t[q["from"]][0, q["channel"]]
            outs.append(torch.sigmoid(m) if q["act"] == "sigmoid" else m)
    return outs, t[feature][0]
