"""BatchNorm folding and the weight cast of spec §13.11 steps 1 and 3."""
import numpy as np
import torch


def fold_bn(model):
    """op id -> (w [cout,cin,k,k] f32, b [cout] f32): w' = w·γ/sqrt(var+ε), b' = (b-mean)·γ/sqrt(var+ε)+β,
    computed in float64 from the eval-mode statistics. A conv followed by BN has no bias of its own (b = 0)."""
    out = {}
    for o in model.to_graph():
        if o["op"] != "conv2d":
            continue
        conv = model.conv[o["id"]]
        w = conv.weight.detach().double()
        b = conv.bias.detach().double() if conv.bias is not None else torch.zeros(w.shape[0], dtype=torch.float64)
        if o["id"] in model.bn:
            bn = model.bn[o["id"]]
            s = bn.weight.detach().double() / torch.sqrt(bn.running_var.double() + bn.eps)
            w = w * s[:, None, None, None]
            b = (b - bn.running_mean.double()) * s + bn.bias.detach().double()
        out[o["id"]] = (w.float().numpy(), b.float().numpy())
    return out


def quantise(folded, dtype):
    """-> (stored: tensor name -> array in its file dtype, deployed: op id -> (w f32, b f32)).
    F16: a tensor with any |w| > 65504 stays F32 (printed). I8: symmetric per output channel,
    s = max|w|/127 (1 for an all-zero channel), q = round(w/s) clipped to ±127; deployed = f32(q)*s in f32,
    which equals the runtime's Math.fround(q*s[co]). Biases are always F32."""
    stored, deployed = {}, {}
    for op_id, (w, b) in folded.items():
        b = b.astype(np.float32)
        stored[f"{op_id}.bias"] = b
        if dtype == "F16" and np.abs(w).max() <= 65504:
            stored[f"{op_id}.weight"] = w.astype(np.float16)
            wd = stored[f"{op_id}.weight"].astype(np.float32)
        elif dtype == "I8":
            s = (np.abs(w).reshape(w.shape[0], -1).max(1) / 127).astype(np.float32)
            s[s == 0] = 1
            q = np.clip(np.round(w / s[:, None, None, None]), -127, 127).astype(np.int8)
            stored[f"{op_id}.weight"], stored[f"{op_id}.weight_scale"] = q, s
            wd = (q.astype(np.float32) * s[:, None, None, None]).astype(np.float32)
        else:
            if dtype == "F16":
                print(f"segmodel export: {op_id}.weight exceeds the F16 range — kept as F32")
            stored[f"{op_id}.weight"] = w.astype(np.float32)
            wd = stored[f"{op_id}.weight"]
        deployed[op_id] = (wd, b)
    return stored, deployed
