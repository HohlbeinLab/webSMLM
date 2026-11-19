"""SegUNet's default config has 1,962,354 parameters after BN folding (spec §13.10)."""
import unittest

try:
    import torch
    from torch import nn
except ImportError:
    torch = None


@unittest.skipIf(torch is None, "torch not installed")
class TestSegUNet(unittest.TestCase):
    def test_parameter_count_after_bn_folding(self):
        from segmodel.train.model import SegUNet
        m = SegUNet(levels=4, base=16, convs=2, upsample="bilinear", batchnorm=True)
        convs = [x for x in m.modules() if isinstance(x, nn.Conv2d)]
        bns = [x for x in m.modules() if isinstance(x, nn.BatchNorm2d)]
        self.assertEqual(len(bns), len(convs) - 1)      # every conv but the head is followed by a BN
        # folding: w' = w*gamma/sqrt(var+eps) keeps the weight count; every conv gains one bias per output
        folded = sum(c.weight.numel() + c.out_channels for c in convs)
        self.assertEqual(folded, 1_962_354)

    def test_shapes(self):
        from segmodel.train.model import SegUNet
        m = SegUNet().eval()
        with torch.no_grad():
            self.assertEqual(tuple(m(torch.zeros(1, 1, 64, 80)).shape), (1, 2, 64, 80))


if __name__ == "__main__":
    unittest.main()
