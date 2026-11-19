"""Torch executor of a contract-1 graph (spec §4.1) on deployed weights: the kit's reference forward."""
import torch
import torch.nn.functional as F


def to_torch(deployed):
    return {k: (torch.from_numpy(w), torch.from_numpy(b)) for k, (w, b) in deployed.items()}


def run_graph(ops, outputs, weights, x, feature):
    """x [1,cin,H,W] f32. Returns ([H,W] per graph output after its activation, in `outputs` order),
    the feature op's map [C,h,w])."""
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
            else:
                raise ValueError(f"op {o['op']!r} is not in contract 1")
            t[o["id"]] = y
        outs = []
        for q in outputs:
            m = t[q["from"]][0, q["channel"]]
            outs.append(torch.sigmoid(m) if q["act"] == "sigmoid" else m)
    return outs, t[feature][0]
