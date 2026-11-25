"""Hand-computed gap weights and segmentation losses (spec 13.10)."""
import math
import unittest

import numpy as np
import torch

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


# Distance rows of the geometry tests (spec 14): the generator's own targets on touching rods.
from segmodel.synth import geometry as _G
from segmodel.synth import raster as _R


def _rod(cx, cy, tip_to_tip, width, angle=0.0):
    h = (tip_to_tip - width) / 2
    c, s = np.cos(angle), np.sin(angle)
    return (cx - h * c, cy - h * s, cx + h * c, cy + h * s, width / 2)


def _contact_pixels(lab):
    """Pixels whose 4-neighbourhood holds a different non-zero label."""
    pad = np.pad(lab, 1)
    out = np.zeros(lab.shape, bool)
    for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):
        nb = pad[1 + dy:1 + dy + lab.shape[0], 1 + dx:1 + dx + lab.shape[1]]
        out |= (lab > 0) & (nb > 0) & (nb != lab)
    return out


class TestDistanceTargets(unittest.TestCase):
    P = 0.1                                            # um per camera px: a 0.9 um rod is 9 px wide

    def check(self, rods, profile, bound=0.2):
        lab, dist = _R.labels_and_dist(_G.capsules(rods), (60, 100), self.P, 4)
        self.assertEqual(sorted(set(lab.ravel().tolist())), [0, 1, 2])
        contact = _contact_pixels(lab)
        self.assertTrue(contact.any())
        self.assertLessEqual(float(dist[contact].max()), bound)
        ys, xs = profile
        line = dist[ys, xs]
        half = len(line) // 2
        i1, i2 = int(np.argmax(line[:half])), half + int(np.argmax(line[half:]))
        self.assertGreaterEqual(min(line[i1], line[i2]) - float(line[i1:i2 + 1].min()), 0.5)

    def test_rods_touching_end_to_end(self):
        for width in (0.8, 0.9):                       # contact on a pixel edge: the spec's t <= 0.2
            self.check([_rod(2.5, 3.0, 4.0, width), _rod(6.5, 3.0, 4.0, width)], (np.full(100, 30), np.arange(0, 100)))

    def test_rods_touching_side_by_side(self):
        for width in (0.8, 0.9):
            self.check([_rod(5.0, 3.0 - width / 2, 6.0, width), _rod(5.0, 3.0 + width / 2, 6.0, width)],
                       (np.arange(0, 60), np.full(60, 50)))

    def test_contact_dist_at_any_sub_pixel_alignment(self):
        # Off the pixel grid the first full pixel beside a boundary sits 1 px inside (mean), 1 / 4 of an 8 px rod:
        # the bound is 0.3 there (measured worst 0.28 over random alignments of 8-10 px rods).
        rng = np.random.default_rng(0)
        for _ in range(12):
            w, (ox, oy) = rng.uniform(0.8, 1.0), rng.uniform(0, 0.1, 2)
            self.check([_rod(2.5 + ox, 3.0 + oy, 4.0, w), _rod(6.5 + ox, 3.0 + oy, 4.0, w)],
                       (np.full(100, int((3.0 + oy) / self.P)), np.arange(0, 100)), bound=0.3)
            self.check([_rod(5.0 + ox, 3.0 + oy - w / 2, 6.0, w), _rod(5.0 + ox, 3.0 + oy + w / 2, 6.0, w)],
                       (np.arange(0, 60), np.full(60, int((5.0 + ox) / self.P))), bound=0.3)

    def test_rods_touching_at_an_angle(self):
        rods = [_rod(3.0, 3.0, 4.0, 0.9, 0.0), _rod(3.0 + 2.0 + 2.0 * np.cos(0.2), 3.0 + 2.0 * np.sin(0.2), 4.0, 0.9, 0.2)]
        lab, dist = _R.labels_and_dist(_G.capsules(rods), (60, 100), self.P, 4)
        self.assertLessEqual(float(dist[_contact_pixels(lab)].max()), 0.2)


if __name__ == "__main__":
    unittest.main()
