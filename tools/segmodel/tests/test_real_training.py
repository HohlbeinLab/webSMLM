"""Small CPU oracles for real-mask targets, physical scale and indexed mixture sampling."""
import unittest

import numpy as np

from segmodel import config
from segmodel.log import SegmodelError
from segmodel.train import data, targets
from segmodel.train import augment


class TestRealTargets(unittest.TestCase):
    def setUp(self):
        self.assertTrue(callable(getattr(targets, "instance_targets", None)), "real mask target conversion is missing")

    def test_targets_keep_instance_boundaries_and_background_gap(self):
        labels = np.zeros((7, 11), np.int32)
        labels[1:6, 1:5] = 7
        labels[1:6, 6:10] = 90000
        fg, dist = targets.instance_targets(labels)
        np.testing.assert_array_equal(fg, labels > 0)
        self.assertFalse(fg[:, 5].any())
        self.assertTrue((dist[:, 5] == 0).all())
        self.assertEqual(float(dist[3, 2]), 1.)
        self.assertEqual(float(dist[3, 7]), 1.)
        self.assertEqual(float(dist[3, 1]), .5)

    def test_touching_instances_have_separate_distance_peaks(self):
        labels = np.zeros((7, 10), np.int32)
        labels[1:6, 1:5] = 1
        labels[1:6, 5:9] = 2
        _, dist = targets.instance_targets(labels)
        np.testing.assert_array_equal(dist[3, 1:9], [.5, 1., 1., .5, .5, 1., 1., .5])

    def test_empty_border_and_invalid_masks(self):
        fg, dist = targets.instance_targets(np.zeros((4, 4), np.uint16))
        self.assertFalse(fg.any())
        self.assertFalse(dist.any())
        _, dist = targets.instance_targets(np.ones((3, 3), np.int32))
        np.testing.assert_array_equal(dist, [[.5, .5, .5], [.5, 1., .5], [.5, .5, .5]])
        for bad in (np.array([[.5]]), np.array([[-1]]), np.array([[np.nan]]), np.ones((2, 2, 2))):
            with self.subTest(bad=bad.shape), self.assertRaises(ValueError):
                targets.instance_targets(bad)


class TestMixture(unittest.TestCase):
    def setUp(self):
        self.assertTrue(callable(getattr(data, "real_draw", None)), "indexed mixture selection is missing")

    def test_registered_arms_have_exact_counts_and_stable_resume(self):
        for ratio, expected in ((0., 0), (.15, 15), (.30, 30), (.50, 50), (1., 100)):
            with self.subTest(ratio=ratio):
                whole = [data.real_draw(1234, i, ratio) for i in range(100)]
                self.assertEqual(sum(whole), expected)
                resumed = [data.real_draw(1234, i, ratio) for i in range(37, 100)]
                self.assertEqual(whole[37:], resumed)
        self.assertNotEqual([data.real_draw(1234, i, .3) for i in range(100)],
                            [data.real_draw(1235, i, .3) for i in range(100)])

    def test_bad_ratio_or_index_is_refused(self):
        for ratio in (-.1, 1.1, np.nan, np.inf):
            with self.assertRaises(ValueError):
                data.real_draw(1, 0, ratio)
        with self.assertRaises(ValueError):
            data.real_draw(1, -1, .3)

    def test_zero_ratio_is_the_same_synthetic_stream(self):
        self.assertTrue(callable(getattr(data, "MixedCrops", None)), "mixed crop dataset is missing")
        cfg = config.load([], ["run.device=cpu", "train.crop_px=32", "augment.preset=flips"])
        y, x = np.mgrid[:64, :64]
        labels = np.ones((64, 64), np.int32)
        scene = {"image": (x + y * .1).astype(np.float32), "labels": labels,
                 "dist": np.ones((64, 64), np.float32), "meta": {"pixel_size_nm": 100.}}
        baseline = data.SynthCrops([scene], cfg)
        mixed = data.MixedCrops([scene], [], cfg)
        for i in (0, 1, 37):
            for a, b in zip(baseline[i], mixed[i]):
                np.testing.assert_array_equal(a.numpy(), b.numpy())

    def test_real_draws_reach_the_loader_and_resume_identically(self):
        self.assertTrue(callable(getattr(data, "MixedCrops", None)), "mixed crop dataset is missing")
        cfg = config.load([], ["run.device=cpu", "train.crop_px=32", "augment.preset=flips"])
        cfg["train"]["real_ratio"] = .5
        y, x = np.mgrid[:64, :64]
        def scene(label, field):
            return {"image": (x + y * .1).astype(np.float32), "labels": np.full((64, 64), label, np.int32),
                    "dist": np.ones((64, 64), np.float32), "meta": {"pixel_size_nm": 100., "field_id": field}}
        mixed = data.MixedCrops([scene(1, "synth")], [scene(2, "real")], cfg)
        real_count = 0
        for i in range(20):
            a = mixed[i]
            real_count += bool((a[1] == 2).any())
            if i >= 12:
                for left, right in zip(a, mixed[i]):
                    np.testing.assert_array_equal(left.numpy(), right.numpy())
        self.assertEqual(real_count, 10)
        with self.assertRaises(SegmodelError):
            data.MixedCrops([scene(1, "synth")], [], cfg)


class TestRealAugmentation(unittest.TestCase):
    def setUp(self):
        self.assertTrue(callable(getattr(augment, "real_crop", None)), "seeded real crop recipe is missing")
        self.cfg = config.load([], ["run.device=cpu"])
        y, x = np.mgrid[:320, :320]
        self.image = (x + 2 * y + .003 * x * y).astype(np.float32)
        self.labels = np.zeros((320, 320), np.int32)
        self.labels[20:300, 30:159] = 11
        self.labels[20:300, 160:290] = 77

    def test_augmented_crop_is_seeded_finite_and_keeps_gaps(self):
        a = augment.real_crop(np.random.default_rng(9), self.image, self.labels, 100., self.cfg)
        b = augment.real_crop(np.random.default_rng(9), self.image, self.labels, 100., self.cfg)
        for x, y in zip(a[:3], b[:3]):
            np.testing.assert_array_equal(x, y)
        image, labels, dist, pitch = a
        self.assertEqual(image.shape, (256, 256))
        self.assertEqual(labels.shape, image.shape)
        self.assertEqual(dist.shape, image.shape)
        self.assertTrue(np.isfinite(image).all())
        self.assertTrue(np.isfinite(dist).all())
        self.assertTrue(set(np.unique(labels)) <= {0, 11, 77})
        self.assertTrue((dist[labels == 0] == 0).all())
        self.assertTrue(targets.gap_mask(labels).any())
        self.assertGreaterEqual(pitch, 65.)
        self.assertLessEqual(pitch, 160.)
        c = augment.real_crop(np.random.default_rng(10), self.image, self.labels, 100., self.cfg)
        self.assertFalse(np.array_equal(image, c[0]))

    def test_scale_never_leaves_either_trained_boundary(self):
        for pitch in (65., 66., 100., 159., 160.):
            for seed in range(8):
                with self.subTest(pitch=pitch, seed=seed):
                    out = augment.real_crop(np.random.default_rng(seed), self.image, self.labels, pitch, self.cfg)
                    self.assertGreaterEqual(out[3], 65.)
                    self.assertLessEqual(out[3], 160.)

    def test_out_of_range_native_pitch_and_tiny_fields_fail(self):
        for pitch in (64., 161., np.nan):
            with self.assertRaises(ValueError):
                augment.real_crop(np.random.default_rng(0), self.image, self.labels, pitch, self.cfg)
        with self.assertRaises(ValueError):
            augment.real_crop(np.random.default_rng(0), self.image[:40, :40], self.labels[:40, :40], 100., self.cfg)


if __name__ == "__main__":
    unittest.main()
