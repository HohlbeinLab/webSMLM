"""Distance targets on touching rods (spec 6.1, 14): the generator's own dist on rods that touch.
Pure numpy; no torch."""
import unittest

import numpy as np

from segmodel.synth import geometry as G
from segmodel.synth import raster as R


def rod(cx, cy, tip_to_tip, width, angle=0.0):
    h = (tip_to_tip - width) / 2
    c, s = np.cos(angle), np.sin(angle)
    return (cx - h * c, cy - h * s, cx + h * c, cy + h * s, width / 2)


def contact_pixels(lab):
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
        lab, dist = R.labels_and_dist(G.capsules(rods), (60, 100), self.P, 4)
        self.assertEqual(sorted(set(lab.ravel().tolist())), [0, 1, 2])
        contact = contact_pixels(lab)
        self.assertTrue(contact.any())
        self.assertLessEqual(float(dist[contact].max()), bound)
        ys, xs = profile
        line = dist[ys, xs]
        half = len(line) // 2
        i1, i2 = int(np.argmax(line[:half])), half + int(np.argmax(line[half:]))
        self.assertGreaterEqual(min(line[i1], line[i2]) - float(line[i1:i2 + 1].min()), 0.5)

    def testrods_touching_end_to_end(self):
        for width in (0.8, 0.9):                       # contact on a pixel edge: the spec's t <= 0.2
            self.check([rod(2.5, 3.0, 4.0, width), rod(6.5, 3.0, 4.0, width)], (np.full(100, 30), np.arange(0, 100)))

    def testrods_touching_side_by_side(self):
        for width in (0.8, 0.9):
            self.check([rod(5.0, 3.0 - width / 2, 6.0, width), rod(5.0, 3.0 + width / 2, 6.0, width)],
                       (np.arange(0, 60), np.full(60, 50)))

    def test_contact_dist_at_any_sub_pixel_alignment(self):
        # Off the pixel grid the first full pixel beside a boundary sits 1 px inside (mean), 1 / 4 of an 8 px rod:
        # the bound is 0.3 there (measured worst 0.28 over random alignments of 8-10 px rods).
        rng = np.random.default_rng(0)
        for _ in range(12):
            w, (ox, oy) = rng.uniform(0.8, 1.0), rng.uniform(0, 0.1, 2)
            self.check([rod(2.5 + ox, 3.0 + oy, 4.0, w), rod(6.5 + ox, 3.0 + oy, 4.0, w)],
                       (np.full(100, int((3.0 + oy) / self.P)), np.arange(0, 100)), bound=0.3)
            self.check([rod(5.0 + ox, 3.0 + oy - w / 2, 6.0, w), rod(5.0 + ox, 3.0 + oy + w / 2, 6.0, w)],
                       (np.arange(0, 60), np.full(60, int((5.0 + ox) / self.P))), bound=0.3)

    def testrods_touching_at_an_angle(self):
        rods = [rod(3.0, 3.0, 4.0, 0.9, 0.0), rod(3.0 + 2.0 + 2.0 * np.cos(0.2), 3.0 + 2.0 * np.sin(0.2), 4.0, 0.9, 0.2)]
        lab, dist = R.labels_and_dist(G.capsules(rods), (60, 100), self.P, 4)
        self.assertLessEqual(float(dist[contact_pixels(lab)].max()), 0.2)


if __name__ == "__main__":
    unittest.main()
