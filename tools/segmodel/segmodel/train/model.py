"""SegUNet (spec §13.10): Conv3x3 -> BN -> ReLU blocks, MaxPool 2, bilinear x2 upsampling, concat skip,
1x1 head with 2 logits (channel 0 = foreground, 1 = distance). The default config has 1,962,354
parameters once every BN is folded into its conv (tests/test_model.py)."""
import torch
from torch import nn


def _block(cin, cout, convs, bn):
    layers = []
    for i in range(convs):
        layers += [nn.Conv2d(cin if i == 0 else cout, cout, 3, padding=1, bias=not bn)]
        layers += [nn.BatchNorm2d(cout), nn.ReLU(inplace=True)] if bn else [nn.ReLU(inplace=True)]
    return nn.Sequential(*layers)


class SegUNet(nn.Module):
    def __init__(self, levels=4, base=16, convs=2, upsample="bilinear", batchnorm=True, in_ch=1, out_ch=2):
        super().__init__()
        ch = [base * 2 ** i for i in range(levels + 1)]
        self.down = nn.ModuleList(_block(in_ch if i == 0 else ch[i - 1], ch[i], convs, batchnorm) for i in range(levels))
        self.bott = _block(ch[levels - 1], ch[levels], convs, batchnorm)
        self.pool = nn.MaxPool2d(2, 2)
        self.up = nn.Upsample(scale_factor=2, mode=upsample, align_corners=False if upsample == "bilinear" else None)
        self.dec = nn.ModuleList(_block(ch[i] + ch[i + 1], ch[i], convs, batchnorm) for i in reversed(range(levels)))
        self.head = nn.Conv2d(ch[0], out_ch, 1)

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
