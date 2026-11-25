"""Hand-computed gap weights and segmentation losses (spec 13.10)."""
import math
import unittest

import numpy as np
import torch
import torch.nn.functional as F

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
        z = torch.tensor([[[[0., 1.]], [[-1., 2.]]]], requires_grad=True)
        fg, target = torch.tensor([[[1., 0.]]]), torch.tensor([[[.8, 0.]]])
        gap = torch.zeros_like(fg, dtype=torch.bool)
        cfg = {"dist_loss": "smoothl1", "dist_bg_weight": .1, "dist_weight": 1., "w_gap": 10.}
        total, _, ld = seg_loss(z, fg, target, gap, cfg)
        expected = F.smooth_l1_loss(z[:, 1].sigmoid(), target, reduction="none")
        self.assertAlmostEqual(ld.item(), ((expected[0, 0, 0] + .1 * expected[0, 0, 1]) / 1.1).item())
        total.backward()
        self.assertTrue(torch.isfinite(z.grad).all())


if __name__ == "__main__":
    unittest.main()
