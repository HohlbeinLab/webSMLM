"""Task S scene generator: seeded determinism, the 50 % label rule, per-instance distance normalisation."""
import shutil
import unittest

import numpy as np

from segmodel.synth import capsule as C


class TestLabelRule(unittest.TestCase):
    def test_half_coverage_rule_on_a_hand_built_lattice(self):
        lat = np.zeros((8, 8), np.int32)
        lat[0:2, 0:4] = 3                    # pixel (0,0): 8/16 of label 3 -> 3
        lat[0:1, 4:8] = 2
        lat[1, 4:7] = 2                      # pixel (0,1): 7/16 of label 2 -> background
        lat[4:6, 0:4] = 1
        lat[6:8, 0:4] = 2                    # pixel (1,0): 8 + 8 -> tie, higher id (2)
        lat[4:8, 4:5] = 1
        lat[4:8, 5:6] = 1
        lat[4:6, 6:7] = 1                    # pixel (1,1): 10/16 of label 1 -> 1
        d = np.where(lat > 0, 0.5, 0).astype(np.float32)
        lab, dist = C.to_camera(lat, d)
        np.testing.assert_array_equal(lab, [[3, 0], [2, 1]])
        np.testing.assert_allclose(dist, [[0.25, 0], [0.25, 0.5 * 10 / 16]])


class TestRasterise(unittest.TestCase):
    def test_dist_is_max_normalised_per_instance_and_zero_on_background(self):
        caps = np.array([[1.0, 1.0, 3.0, 1.2, 0.4], [1.0, 2.2, 3.5, 3.0, 0.45], [4.6, 0.5, 4.6, 3.5, 0.3]])
        lab_f, dist_f, thick_f = C.rasterise(caps, 40, 50, 0.1)
        for k in (1, 2, 3):
            self.assertEqual(float(dist_f[lab_f == k].max()), 1.0)
        self.assertEqual(float(dist_f[lab_f == 0].max()), 0.0)
        self.assertAlmostEqual(float(thick_f.max()), 0.9, places=2)
        lab, dist = C.to_camera(lab_f, dist_f)
        self.assertEqual(sorted(set(lab.ravel().tolist())), [0, 1, 2, 3])
        self.assertEqual(float(dist[lab == 0].max()), 0.0)
        self.assertLessEqual(float(dist.max()), 1.0)

    def test_segment_distance(self):
        a, b = np.array([0.0, 0.0]), np.array([2.0, 0.0])
        A = np.array([[1.0, 1.0], [1.0, -1.0], [3.0, 0.0]])
        B = np.array([[1.0, 3.0], [1.0, 1.0], [4.0, 0.0]])
        np.testing.assert_allclose(C.seg_dist(a, b, A, B), [1.0, 0.0, 1.0])


@unittest.skipUnless(shutil.which("node"), "Node.js not found")
class TestDeterminism(unittest.TestCase):
    def test_same_seed_same_scene(self):
        from segmodel.bridge import Bridge
        with Bridge() as b:
            s1, s2 = C.generate(5, 3, b, size=96), C.generate(5, 3, b, size=96)
            s3 = C.generate(5, 4, b, size=96)
        for k in ("image", "labels", "dist"):
            np.testing.assert_array_equal(s1[k], s2[k], err_msg=k)
        self.assertEqual(s1["meta"], s2["meta"])
        self.assertFalse(np.array_equal(s1["image"], s3["image"]))
        self.assertEqual(s1["image"].shape, (96, 96))


if __name__ == "__main__":
    unittest.main()
