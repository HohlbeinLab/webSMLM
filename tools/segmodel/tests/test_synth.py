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


class TestDense(unittest.TestCase):
    """place_dense(): rods that touch but never overlap, coverage that reaches monolayer values, the 50 % label rule."""

    @staticmethod
    def pack(seed, w=40.0, h=40.0):
        return C.place_dense(C.Generator(C.PCG64(seed)), w, h)

    def test_same_seed_same_packing(self):
        (c1, m1), (c2, m2) = self.pack(4), self.pack(4)
        np.testing.assert_array_equal(c1, c2)
        self.assertEqual(m1, m2)
        self.assertFalse(np.array_equal(c1, self.pack(5)[0]))

    def test_coverage_spans_the_prior_up_to_monolayers(self):
        frac = [self.pack(s)[1]["area_fraction"] for s in range(12)]
        self.assertGreaterEqual(max(frac), 0.60)          # real Scrambled: Otsu coverage 0.61
        self.assertLessEqual(min(frac), 0.45)
        self.assertLess(max(frac), 1.0)

    def test_cells_are_rods_that_never_overlap(self):
        caps, meta = self.pack(2)
        self.assertGreater(len(caps), 100)
        r, seg = caps[:, 4], np.hypot(caps[:, 2] - caps[:, 0], caps[:, 3] - caps[:, 1])
        self.assertTrue(((2 * r >= 0.5 - 1e-9) & (2 * r <= 1.4 + 1e-9)).all())       # width prior
        self.assertTrue(((seg + 2 * r <= 6.0 + 1e-9) & (seg >= -1e-12)).all())        # length >= width, <= 6 um
        gaps = [(C.seg_dist(caps[i, 0:2], caps[i, 2:4], caps[i + 1:, 0:2], caps[i + 1:, 2:4]) - r[i] - r[i + 1:]).min()
                for i in range(len(caps) - 1)]
        self.assertGreater(min(gaps), 0.0)
        self.assertLess(min(gaps), 0.06)                                               # and they do touch

    def test_a_one_pixel_domain_does_not_crash_the_row_generator(self):
        dom = np.ones((3, 3), int)
        dom[0, 0] = 0                                    # domain 0 is a single 1 um grid cell
        for seed in range(30):
            C._row_lattices(C.Generator(C.PCG64(seed)), 3.0, 3.0, np.zeros(2), dom, 0.01, np.ones((3, 3), bool))

    def test_labels_follow_the_half_coverage_rule_on_a_dense_scene(self):
        caps, _ = self.pack(1, 20.0, 20.0)
        lab_f, dist_f, _ = C.rasterise(caps, 200, 200, 0.1)
        lab, _ = C.to_camera(lab_f, dist_f)
        blk = C._blocks(lab_f, C.G)
        same = (blk[..., :, None] == blk[..., None, :]) & (blk[..., :, None] > 0)
        top = same.sum(-1).max(-1)                                                    # biggest label count per pixel
        own = (blk == lab[..., None]).sum(-1)
        self.assertTrue((own[lab > 0] >= C.G * C.G // 2).all())
        self.assertTrue((top[lab == 0] < C.G * C.G // 2).all())
        self.assertGreater((lab > 0).mean(), 0.2)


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

    def test_dense_scene_is_deterministic_and_scattered_is_untouched(self):
        from segmodel.bridge import Bridge
        with Bridge() as b:
            d1, d2 = C.generate(5, 3, b, size=96, dense_share=1.0), C.generate(5, 3, b, size=96, dense_share=1.0)
            plain, zero = C.generate(5, 3, b, size=96), C.generate(5, 3, b, size=96, dense_share=0.0)
        for k in ("image", "labels", "dist"):
            np.testing.assert_array_equal(d1[k], d2[k], err_msg=k)
            np.testing.assert_array_equal(plain[k], zero[k], err_msg=k)
        self.assertEqual(d1["meta"]["geometry"]["packing"], "dense")
        self.assertEqual(plain["meta"]["geometry"]["packing"], "scattered")
        self.assertFalse(np.array_equal(d1["labels"], plain["labels"]))


if __name__ == "__main__":
    unittest.main()
