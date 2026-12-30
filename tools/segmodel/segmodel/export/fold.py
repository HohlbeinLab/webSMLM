"""BatchNorm folding and the weight cast of spec §13.11 steps 1 and 3."""
import numpy as np
import torch
from torch import nn
from .. import log
from . import ops


def check_modules(model):
    """Refuse modules the contract-1/2 graph cannot express; replace Dropout with Identity."""
    containers = (nn.Sequential, nn.ModuleList, nn.ModuleDict)
    for name, module in list(model.named_modules()):
        if not name or isinstance(module, containers):
            continue
        allowed = isinstance(module, (nn.Identity, nn.ReLU))
        if isinstance(module, nn.Conv2d):
            k = module.kernel_size[0]
            allowed = (module.kernel_size == (k, k) and k in (1, 3) and module.stride == (1, 1)
                       and module.dilation == (1, 1) and module.groups == 1 and module.padding_mode == "zeros"
                       and module.padding == ((k - 1) // 2,) * 2)
        elif isinstance(module, nn.BatchNorm2d):
            allowed = module.affine and module.track_running_stats
        elif isinstance(module, nn.InstanceNorm2d):      # the runtime's instance_norm: per-tile statistics, eps 1e-5
            allowed = module.affine and not module.track_running_stats and module.eps == 1e-5
        elif isinstance(module, ops.MaskAttention):      # the runtime's attn: exactly this class, only heads and window
            allowed = (type(module) is ops.MaskAttention and not module._parameters and not module._buffers
                       and set(vars(module)) - set(vars(nn.Module())) == {"heads", "window"})
        elif isinstance(module, ops.TemporalMaskAttention):      # tattn: exactly this class with its bias_t, one row per head
            allowed = (type(module) is ops.TemporalMaskAttention and set(module._parameters) == {"bias_t"} and not module._buffers
                       and module.bias_t.ndim == 2 and module.bias_t.shape[0] == module.heads
                       and set(vars(module)) - set(vars(nn.Module())) == {"heads", "radius"})
        elif isinstance(module, nn.MaxPool2d):
            allowed = (module.kernel_size in (2, (2, 2)) and module.stride in (2, (2, 2))
                       and module.padding in (0, (0, 0)) and module.dilation in (1, (1, 1)) and not module.ceil_mode)
        elif isinstance(module, nn.Upsample):
            allowed = (module.size is None and module.scale_factor in (2, 2., (2., 2.))
                       and module.mode in ("nearest", "bilinear")
                       and (module.mode == "nearest" or module.align_corners is False))
        elif isinstance(module, (nn.Dropout, nn.Dropout2d, nn.Dropout3d)):
            parent, _, child = name.rpartition(".")
            model.get_submodule(parent)._modules[child] = nn.Identity()
            allowed = True
        if not allowed:
            raise log.SegmodelError("tune", f"unsupported module {name}: {module}",
                                    "use only the contract-1 layers of spec 13.11")


# Tensors of the non-conv ops (spec 4.2), as attributes of the module `model.op_module[op id]`; the other ops carry none.
OP_TENSORS = {"instance_norm": ("weight", "bias"), "tattn": ("bias_t",)}
NO_TENSORS = ("maxpool2d", "upsample2d", "concat", "add", "mul", "attn")


def fold_bn(model):
    """op id -> (w [cout,cin,k,k] f32, b [cout] f32): w' = w·γ/sqrt(var+ε), b' = (b-mean)·γ/sqrt(var+ε)+β,
    computed in float64 from the eval-mode statistics. A conv followed by BN has no bias of its own (b = 0).
    An instance_norm or tattn op passes its tensors through unchanged as {name: f32 array} (nothing to fold); an op
    that is neither of those nor in NO_TENSORS raises ValueError."""
    out = {}
    for o in model.to_graph():
        if o["op"] in OP_TENSORS:
            module = model.op_module[o["id"]]
            out[o["id"]] = {n: getattr(module, n).detach().cpu().numpy().astype(np.float32) for n in OP_TENSORS[o["op"]]}
            continue
        if o["op"] != "conv2d":
            if o["op"] not in NO_TENSORS:
                raise ValueError(f"fold_bn: op {o['id']!r} has the unknown type {o['op']!r}")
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
    Only convs are cast: a dict entry from fold_bn (instance_norm γ/β, tattn bias_t) is stored as `<id>.<name>` in F32
    whatever `dtype` is, and deployed as its (first, second) tensors, the second None when there is only one.
    F16: a tensor with any |w| > 65504 stays F32 (printed). I8: symmetric per output channel,
    s = max|w|/127 (1 for an all-zero channel), q = round(w/s) clipped to ±127; deployed = f32(q)*s in f32,
    which equals the runtime's Math.fround(q*s[co]). Biases are always F32."""
    stored, deployed = {}, {}
    for op_id, entry in folded.items():
        if isinstance(entry, dict):
            arrays = [a.astype(np.float32) for a in entry.values()]
            stored.update({f"{op_id}.{name}": a for name, a in zip(entry, arrays)})
            deployed[op_id] = (arrays[0], arrays[1] if len(arrays) > 1 else None)
            continue
        w, b = entry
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
                log.info("export", f"{op_id}.weight exceeds the F16 range — kept as F32")
            stored[f"{op_id}.weight"] = w.astype(np.float32)
            wd = stored[f"{op_id}.weight"]
        deployed[op_id] = (wd, b)
    return stored, deployed
