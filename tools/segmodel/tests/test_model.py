"""SegUNet topology, parameter count and BN folding (spec §3.4, §13.10, §13.11)."""
import unittest
import itertools

import torch
from torch import nn

from segmodel import config
from segmodel.export.fold import fold_bn
from segmodel.export.graph import run_graph, to_torch
from segmodel.train import loop
from segmodel.train.model import OUTPUT_NAMES, SegUNet, head_outputs, randomise_bn

V1_IDS = ["enc0.conv0", "enc0.conv1", "enc0.pool", "enc1.conv0", "enc1.conv1", "enc1.pool",
          "enc2.conv0", "enc2.conv1", "enc2.pool", "enc3.conv0", "enc3.conv1", "enc3.pool",
          "bott.conv0", "bott.conv1", "dec3.up", "dec3.cat", "dec3.conv0", "dec3.conv1",
          "dec2.up", "dec2.cat", "dec2.conv0", "dec2.conv1", "dec1.up", "dec1.cat", "dec1.conv0",
          "dec1.conv1", "dec0.up", "dec0.cat", "dec0.conv0", "dec0.conv1", "head"]


class TestSegUNet(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.previous_threads = torch.get_num_threads()
        torch.set_num_threads(1)

    @classmethod
    def tearDownClass(cls):
        torch.set_num_threads(cls.previous_threads)

    def test_folded_graph_multiple_topologies(self):
        for levels, base, convs, mode in itertools.product((2, 3, 4), (4, 6), (1, 2), ("nearest", "bilinear")):
            with self.subTest(levels=levels, base=base, convs=convs, upsample=mode):
                torch.manual_seed(15)
                model = SegUNet(levels=levels, base=base, convs=convs, upsample=mode).eval()
                randomise_bn(model, torch.Generator().manual_seed(16))
                x = torch.randn(1, 1, 32, 48)
                with torch.no_grad():
                    reference = model(x)[0]
                outputs = [{"from": "head", "channel": c, "act": "none"} for c in range(2)]
                got, _ = run_graph(model.to_graph(), outputs, to_torch(fold_bn(model)), x, f"bott.conv{convs - 1}")
                self.assertLessEqual(float((torch.stack(got) - reference).abs().div(1 + reference.abs()).max()), 1e-5)

    def test_parameter_count_after_bn_folding(self):
        m = SegUNet(levels=4, base=16, convs=2, upsample="bilinear", batchnorm=True)
        convs = [x for x in m.modules() if isinstance(x, nn.Conv2d)]
        bns = [x for x in m.modules() if isinstance(x, nn.BatchNorm2d)]
        self.assertEqual(len(bns), len(convs) - 1)      # every conv but the head is followed by a BN
        # folding: w' = w*gamma/sqrt(var+eps) keeps the weight count; every conv gains one bias per output
        folded = sum(c.weight.numel() + c.out_channels for c in convs)
        self.assertEqual(folded, 1_962_354)

    def test_shapes(self):
        m = SegUNet().eval()
        with torch.no_grad():
            self.assertEqual(tuple(m(torch.zeros(1, 1, 64, 80)).shape), (1, 2, 64, 80))

    def test_v1_parameter_count_after_folding(self):
        folded = fold_bn(SegUNet().eval())
        self.assertEqual(sum(w.size + b.size for w, b in folded.values()), 1_962_354)

    def test_v1_graph_matches_spec_example(self):
        ops = SegUNet().to_graph()
        self.assertEqual([o["id"] for o in ops], V1_IDS)
        by = {o["id"]: o for o in ops}
        self.assertEqual(by["head"], {"id": "head", "op": "conv2d", "in": ["dec0.conv1"], "cin": 16, "cout": 2, "k": 1, "act": "none"})
        self.assertEqual(by["dec3.cat"]["in"], ["enc3.conv1", "dec3.up"])
        self.assertEqual(by["dec3.conv0"]["cin"], 384)
        self.assertEqual(by["dec0.up"], {"id": "dec0.up", "op": "upsample2d", "in": ["dec1.conv1"], "mode": "bilinear", "align_corners": False})
        self.assertNotIn("align_corners", SegUNet(upsample="nearest").to_graph()[14])

    def test_folded_graph_equals_module_forward(self):
        torch.manual_seed(0)
        m = SegUNet(levels=2, base=4)
        randomise_bn(m, torch.Generator().manual_seed(1))
        m.eval()
        x = torch.randn(1, 1, 64, 48)
        with torch.no_grad():
            ref = m(x)[0]
        g = m.to_graph()
        outs = [{"name": f"o{c}", "from": "head", "channel": c, "act": "none"} for c in range(2)]
        got, _ = run_graph(g, outs, to_torch(fold_bn(m)), x, "bott.conv1")
        for c in range(2):
            err = (got[c] - ref[c]).abs() / (1 + ref[c].abs())
            self.assertLessEqual(float(err.max()), 1e-5)

    def test_four_named_heads_grow_only_the_head_and_fold_exactly(self):
        heads = {"fg-dist": 2, "fg-dist-flow": 4}
        for name, n_out in heads.items():
            with self.subTest(heads=name):
                model = loop.model_for(config.load([], [f"model.heads={name}"])).eval()
                self.assertEqual(model.head.out_channels, n_out)
                folded = sum(w.size + b.size for w, b in fold_bn(model).values())
                self.assertEqual(folded, 1_962_354 + (16 * 2 + 2) * (n_out == 4))  # 1,962,388 with four heads
        self.assertEqual(head_outputs(4), [
            {"name": "foreground", "from": "head", "channel": 0, "act": "sigmoid"},
            {"name": "distance", "from": "head", "channel": 1, "act": "sigmoid"},
            {"name": "flow_y", "from": "head", "channel": 2, "act": "none"},
            {"name": "flow_x", "from": "head", "channel": 3, "act": "none"}])
        self.assertEqual(head_outputs(2), head_outputs(4)[:2])
        self.assertEqual(OUTPUT_NAMES, {2: ("foreground", "distance"),
                                        4: ("foreground", "distance", "flow_y", "flow_x")})
        torch.manual_seed(0)
        m = SegUNet(levels=2, base=4, n_out=4)
        randomise_bn(m, torch.Generator().manual_seed(1))
        m.eval()
        x = torch.randn(1, 1, 64, 48)
        with torch.no_grad():
            ref = m(x)[0]
        outs = [{**q, "act": "none"} for q in head_outputs(4)]
        got, _ = run_graph(m.to_graph(), outs, to_torch(fold_bn(m)), x, "bott.conv1")
        for c in range(4):
            self.assertLessEqual(float(((got[c] - ref[c]).abs() / (1 + ref[c].abs())).max()), 1e-5)


if __name__ == "__main__":
    unittest.main()
