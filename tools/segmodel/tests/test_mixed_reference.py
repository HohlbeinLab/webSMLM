"""The OOD bank includes an explicit real-training quota, with one shared coordinate system."""
import unittest

import numpy as np

from segmodel.export import ood
from segmodel.log import SegmodelError


class TestMixedReference(unittest.TestCase):
    def test_selected_vectors_include_each_domain_without_changing_the_coordinate_system(self):
        self.assertTrue(callable(getattr(ood, "mixed_reference", None)), "mixed OOD reference is missing")
        points = np.array([[i, i % 3] for i in range(20)], np.float64)
        groups = ["synth"] * 10 + ["real"] * 10
        reference, indices = ood.mixed_reference(points, groups, 8, 1234, .5, np.float32)
        self.assertEqual(sum(groups[i] == "real" for i in indices), 4)
        self.assertEqual(len(set(indices)), 8)
        np.testing.assert_allclose(reference["mean"], [9.5, .95], rtol=1e-6)
        expected = (points[indices] - points.mean(0)) / points.std(0)
        np.testing.assert_allclose(reference["ref"], expected, rtol=1e-6)

    def test_insufficient_real_windows_and_unknown_domains_are_refused(self):
        self.assertTrue(callable(getattr(ood, "mixed_reference", None)), "mixed OOD reference is missing")
        points = np.arange(32).reshape(16, 2)
        for groups in (["synth"] * 15 + ["real"], ["synth"] * 8 + ["test"] * 8):
            with self.assertRaises(SegmodelError):
                ood.mixed_reference(points, groups, 8, 1, .5)


if __name__ == "__main__":
    unittest.main()
