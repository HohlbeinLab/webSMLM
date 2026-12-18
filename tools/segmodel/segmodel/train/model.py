"""SegUNet (spec §13.10): Conv3x3 -> BN -> ReLU blocks, MaxPool 2, x2 upsampling (bilinear or nearest), concat
[skip, up], 1x1 head with n_out logits named by OUTPUT_NAMES. The default config has 1,962,354 parameters once
every BN is folded into its conv (tests/test_model.py). to_graph() is its contract-1 graph (§3.4 op ids, §4.1)."""
import copy

import torch
from torch import nn

# The head's channels in order (v3 spec §5.2): the two-head layout is a prefix of the four-head one, so a name has
# the same channel in both. flow_y/flow_x are flows_batch's channels 0/1 (rows, columns), FLOW_TARGET_SCALE x unit.
OUTPUT_NAMES = {2: ("foreground", "distance"), 4: ("foreground", "distance", "flow_y", "flow_x")}
OUTPUT_ACTS = {"foreground": "sigmoid", "distance": "sigmoid", "flow_y": "none", "flow_x": "none"}
HEADS = {"fg-dist": 2, "fg-dist-flow": 4}  # [model] heads -> n_out


def head_outputs(n_out):
    """The contract-1 output descriptors of a head with n_out channels."""
    return [{"name": name, "from": "head", "channel": c, "act": OUTPUT_ACTS[name]}
            for c, name in enumerate(OUTPUT_NAMES[n_out])]


def _block(cin, cout, convs, bn):
    layers = []
    for i in range(convs):
        layers += [nn.Conv2d(cin if i == 0 else cout, cout, 3, padding=1, bias=not bn)]
        layers += [nn.BatchNorm2d(cout), nn.ReLU(inplace=True)] if bn else [nn.ReLU(inplace=True)]
    return nn.Sequential(*layers)


class SegUNet(nn.Module):
    def __init__(self, levels=4, base=16, convs=2, upsample="bilinear", batchnorm=True, cin=1, n_out=2):
        super().__init__()
        if upsample not in ("bilinear", "nearest"):
            raise ValueError(f"upsample must be bilinear or nearest, not {upsample!r}")
        ch = [base * 2 ** i for i in range(levels + 1)]
        self.down = nn.ModuleList(_block(cin if i == 0 else ch[i - 1], ch[i], convs, batchnorm) for i in range(levels))
        self.bott = _block(ch[levels - 1], ch[levels], convs, batchnorm)
        self.pool = nn.MaxPool2d(2, 2)
        self.up = nn.Upsample(scale_factor=2, mode=upsample, align_corners=False if upsample == "bilinear" else None)
        self.dec = nn.ModuleList(_block(ch[i] + ch[i + 1], ch[i], convs, batchnorm) for i in reversed(range(levels)))
        self.head = nn.Conv2d(ch[0], n_out, 1)

        # The graph names the modules above (state_dict keys unchanged): op id -> conv, op id -> its BN.
        # Plain dicts, so the modules are not registered twice.
        self.conv, self.bn, ops = {}, {}, []
        self.op_module = {}   # op id -> module of an instance_norm/tattn op (fold_bn reads it); this graph has none

        def conv_op(op_id, src, c, act):
            ops.append({"id": op_id, "op": "conv2d", "in": [src], "cin": c.in_channels, "cout": c.out_channels,
                        "k": c.kernel_size[0], "act": act})
            self.conv[op_id] = c
            return op_id

        def block(prefix, seq, src):
            bns = [m for m in seq if isinstance(m, nn.BatchNorm2d)]
            for i, c in enumerate(m for m in seq if isinstance(m, nn.Conv2d)):
                src = conv_op(f"{prefix}.conv{i}", src, c, "relu")
                if bns:
                    self.bn[src] = bns[i]
            return src

        src, skips = "input", []
        for l, d in enumerate(self.down):
            skips.append(block(f"enc{l}", d, src))
            ops.append({"id": f"enc{l}.pool", "op": "maxpool2d", "in": [skips[-1]]})
            src = f"enc{l}.pool"
        src = block("bott", self.bott, src)
        for l, d in zip(reversed(range(levels)), self.dec):
            up = {"id": f"dec{l}.up", "op": "upsample2d", "in": [src], "mode": upsample}
            if upsample == "bilinear":
                up["align_corners"] = False
            ops += [up, {"id": f"dec{l}.cat", "op": "concat", "in": [skips[l], f"dec{l}.up"]}]
            src = block(f"dec{l}", d, f"dec{l}.cat")
        conv_op("head", src, self.head, "none")
        self._ops = ops

    def to_graph(self):
        """The contract-1 op list (§4.1); test_folded_graph_equals_module_forward pins it to forward()."""
        return copy.deepcopy(self._ops)

    def forward(self, x):
        skips = []
        for d in self.down:
            x = d(x)
            skips.append(x)
            x = self.pool(x)
        x = self.bott(x)
        for d in self.dec:
            x = d(torch.cat([skips.pop(), self.up(x)], 1))
        return self.head(x)


def randomise_bn(model, gen):
    """Seeded non-trivial BN statistics, so folding is exercised by the fixtures."""
    with torch.no_grad():
        for bn in model.bn.values():
            bn.running_mean.normal_(0, 0.1, generator=gen)
            bn.running_var.uniform_(0.5, 1.5, generator=gen)
            bn.weight.uniform_(0.8, 1.2, generator=gen)
            bn.bias.normal_(0, 0.1, generator=gen)
