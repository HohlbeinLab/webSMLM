"""Hand-computed gap weights and segmentation losses (spec 13.10)."""
import math
import unittest

import numpy as np
import torch

from segmodel.train.flows import FLOW_TARGET_SCALE
from segmodel.train.targets import gap_mask
from segmodel.train.losses import seg_loss


class TestTargets(unittest.TestCase):
    def test_gap_requires_two_distinct_instances_and_background(self):
        lab = np.zeros((7, 9), np.int32)
        lab[3, 2], lab[3, 6] = 9, 40000
        got = gap_mask(lab)
        self.assertTrue(got[3, 4])
        self.assertFalse(got[3, 2])
        self.assertFalse(got[3, 0])
        lab[3, 6] = 9
        self.assertFalse(gap_mask(lab).any())

    def test_batched_gap_matches_numpy_and_empty(self):
        lab = torch.zeros((2, 5, 5), dtype=torch.int64)
        lab[1, 2, 1], lab[1, 2, 3] = 1, 2
        got = gap_mask(lab)
        self.assertEqual(got.shape, lab.shape)
        self.assertFalse(got[0].any())
        np.testing.assert_array_equal(got.numpy(), gap_mask(lab.numpy()))

    def test_weighted_bce_and_distance_formula(self):
        z = torch.tensor([[[[0., 1., -2.]], [[1., -1., 2.]]]])
        fg = torch.tensor([[[1., 0., 0.]]])
        dist = torch.tensor([[[0.8, 0., 0.]]])
        gap = torch.tensor([[[False, True, False]]])
        cfg = {"w_gap": 10., "dist_bg_weight": .1, "dist_weight": 2., "dist_loss": "bce"}
        total, lf, ld = seg_loss(z, fg, dist, gap, cfg)
        bce = lambda x, y: max(x, 0) - x * y + math.log1p(math.exp(-abs(x)))
        expected_fg = (bce(0, 1) + 11 * bce(1, 0) + bce(-2, 0)) / 13
        expected_d = (bce(1, .8) + bce(-1, 0) + .1 * bce(2, 0)) / 2.1
        self.assertAlmostEqual(lf.item(), expected_fg, places=6)
        self.assertAlmostEqual(ld.item(), expected_d, places=6)
        self.assertAlmostEqual(total.item(), expected_fg + 2 * expected_d, places=6)

    def test_smoothl1_applies_to_sigmoid_and_backpropagates(self):
        z = torch.tensor([[[[0., 1., 0.]], [[-1., 2., 0.]]]], requires_grad=True)
        fg, target = torch.tensor([[[1., 0., 1.]]]), torch.tensor([[[.8, 0., .45]]])
        gap = torch.zeros_like(fg, dtype=torch.bool)
        cfg = {"dist_loss": "smoothl1", "dist_bg_weight": .1, "dist_weight": 1., "w_gap": 10.}
        total, _, ld = seg_loss(z, fg, target, gap, cfg)
        difference = [abs(1 / (1 + math.exp(1)) - .8), 1 / (1 + math.exp(-2)), .05]
        hand = [d * d / .2 if d < .1 else d - .05 for d in difference]
        self.assertAlmostEqual(ld.item(), (hand[0] + .1 * hand[1] + hand[2]) / 2.1, places=6)
        total.backward()
        self.assertTrue(torch.isfinite(z.grad).all())

    def test_flow_term_is_half_mse_against_five_unit_flows_and_optional(self):
        gen = torch.Generator().manual_seed(3)
        z = torch.randn(2, 4, 5, 6, generator=gen)
        fg = (torch.rand(2, 5, 6, generator=gen) > .5).float()
        dist, gap = torch.rand(2, 5, 6, generator=gen), torch.rand(2, 5, 6, generator=gen) > .8
        angle = torch.rand(2, 5, 6, generator=gen) * 6.283
        flows = torch.stack([angle.sin(), angle.cos()], 1) * fg[:, None]   # unit inside cells, 0 outside
        cfg = {"w_gap": 10., "dist_bg_weight": .1, "dist_weight": 1., "dist_loss": "bce", "w_flow": 2.}
        three = seg_loss(z[:, :2], fg, dist, gap, cfg)
        self.assertEqual(len(three), 3)
        for got, want in zip(seg_loss(z, fg, dist, gap, cfg), three):   # flows=None: the extra heads are ignored
            self.assertEqual(got.item(), want.item())
        still = z.clone()
        still[:, 2:4] = 0
        total, lf, ld, lflow = seg_loss(still, fg, dist, gap, cfg, torch.zeros_like(flows))
        self.assertEqual(lflow.item(), 0.)
        self.assertEqual(total.item(), three[0].item())
        exact = z.clone()
        exact[:, 2:4] = FLOW_TARGET_SCALE * flows
        total, lf, ld, lflow = seg_loss(exact, fg, dist, gap, cfg, flows)
        self.assertEqual(lflow.item(), 0.)
        self.assertEqual((total.item(), lf.item(), ld.item()), tuple(v.item() for v in three))
        total, _, _, lflow = seg_loss(z, fg, dist, gap, cfg, flows)
        hand = .5 * ((z[:, 2:4].double() - 5 * flows.double()) ** 2).mean().item()   # both channels, every pixel
        self.assertAlmostEqual(lflow.item(), hand, places=5)
        self.assertAlmostEqual(total.item(), three[0].item() + 2 * hand, places=4)
        _, _, _, low = seg_loss(z.bfloat16(), fg, dist, gap, cfg, flows)
        self.assertEqual(low.dtype, torch.float32)


if __name__ == "__main__":
    unittest.main()
