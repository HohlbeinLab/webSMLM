"""Known-answer tests for segmodel.eval.metrics (spec §13.13)."""
import unittest
from unittest.mock import patch

import numpy as np

from segmodel.eval import metrics as M


class TestAgreementMetrics(unittest.TestCase):
    def test_c5_can_reuse_the_already_computed_tight_row(self):
        ref = np.ones((10, 10), np.int32)
        row = M.image_metrics(ref, ref)
        with patch.object(M, "image_metrics", side_effect=AssertionError("tight metrics computed twice")):
            obj = M.cas12a_diagnostics(ref, ref, ref, tight_row=row)
        self.assertEqual(obj["c5_tight_mAP"], 1.)

    def test_expand_matches_skimage_including_distance_ties(self):
        from skimage.segmentation import expand_labels
        lab = np.zeros((17, 21), np.int32)
        lab[8, 5], lab[8, 15] = 3, 9
        for source in (lab, np.zeros_like(lab)):
            for distance in (0, 1, 5, 8):
                np.testing.assert_array_equal(M.expand(source, distance), expand_labels(source, distance=distance))

    def test_convention_half_ties_use_python_even_rounding(self):
        ref = np.ones((10, 10), np.int32)
        for width, expected in ((11., 2), (13., 4)):
            with self.subTest(width=width), patch.object(M, "width", return_value=width):
                self.assertEqual(M.convention_k(ref, 100., .6), expected)

    def test_nm_pooling_scales_pair_values_before_aggregation(self):
        blank = np.zeros((2, 2), np.int32)
        first = {**M.image_metrics(blank, blank), "hd95_px": [1., 3.], "width_err_px": [-3., 1.], "pixel_size_nm": 65.}
        second = {**M.image_metrics(blank, blank), "hd95_px": [2.], "width_err_px": [2.], "pixel_size_nm": 160.}
        for global_pitch in (None, 999.):
            obj = M.summarise([first, second], px_nm=global_pitch)
            self.assertEqual(obj["boundary"]["hd95_nm_median"], 195.)
            self.assertAlmostEqual(obj["boundary"]["hd95_nm_mean"], 580 / 3)
            self.assertEqual(obj["width"]["err_nm_median"], 65.)
            self.assertEqual(obj["width"]["abs_err_nm_median"], 195.)
        second.pop("pixel_size_nm")
        self.assertIsNone(M.summarise([first, second])["boundary"]["hd95_nm_median"])

    def test_prior_convention_known_answers_uses_only_reference(self):
        ref = np.zeros((20, 20), np.int32)
        ref[3:13, 3:13] = 1
        with patch.object(M, "width", return_value=8.6):
            self.assertEqual(M.convention_k(ref, 119., .85), 1)
        with patch.object(M, "width", return_value=6.):
            self.assertEqual(M.convention_k(ref, 119., .85), 0)
        self.assertEqual(M.convention_k(np.zeros_like(ref), 119., .85), 0)

    def test_expand_never_overlaps_or_erases_instance_ids(self):
        lab = np.zeros((7, 9), np.int32)
        lab[3, 2], lab[3, 6] = 2, 7
        result = M.expand(lab, 3)
        self.assertEqual(result[3, 2], 2)
        self.assertEqual(result[3, 6], 7)
        self.assertEqual(set(np.unique(result)), {0, 2, 7})
        self.assertTrue(np.all(result[lab > 0] == lab[lab > 0]))
        np.testing.assert_array_equal(M.expand(lab, 0), lab)

    def test_area_gate_ignores_large_labelled_background(self):
        lab = np.ones((40, 40), np.int32)
        lab[3:11, 3:13] = 2
        lab[23:31, 23:33] = 3
        got = M.area_gate(lab, 50, 500)
        self.assertEqual(M.relabel(got)[1], 2)
        self.assertEqual(int(np.count_nonzero(got)), 160)

    def test_diagnostics_are_explicit_and_unlit_share_is_per_reference_cell(self):
        ref = np.zeros((32, 32), np.int32)
        ref[2:10, 2:12], ref[20:28, 20:30] = 1, 2
        pred = np.where(ref == 1, 1, 0)
        result = M.cas12a_diagnostics(ref, pred, ref)
        self.assertAlmostEqual(result["unlit_ref_share"], .5)
        self.assertAlmostEqual(result["c5_tight_mAP"], .5)


def rod(shape, y0, x0, h, w, lab=1, out=None):
    out = np.zeros(shape, np.int32) if out is None else out
    out[y0:y0 + h, x0:x0 + w] = lab
    return out


class TestMetrics(unittest.TestCase):
    def test_identical_is_perfect(self):
        g = rod((40, 40), 5, 5, 6, 20, 1)
        rod((40, 40), 20, 5, 6, 20, 2, g)
        r = M.summarise([M.image_metrics(g, g)])
        self.assertEqual(r["pooled"]["mAP"], 1.0)
        self.assertEqual(r["pooled"]["F1_50"], 1.0)
        self.assertEqual(r["boundary"]["hd95_px_median"], 0.0)
        self.assertEqual(r["width"]["abs_err_px_median"], 0.0)

    def test_both_empty_is_one(self):
        z = np.zeros((8, 8), np.int32)
        r = M.summarise([M.image_metrics(z, z)])
        self.assertEqual(r["pooled"]["mAP"], 1.0)
        self.assertIsNone(r["count_error"])

    def test_missed_cell(self):
        g = rod((40, 40), 5, 5, 6, 20, 1)
        rod((40, 40), 20, 5, 6, 20, 2, g)
        p = rod((40, 40), 5, 5, 6, 20, 7)                  # only the first cell, other id
        m = M.image_metrics(g, p)
        self.assertEqual(m["tp"][0], 1)
        self.assertEqual(m["fn"][0], 1)
        self.assertEqual(m["fp"][0], 0)
        self.assertAlmostEqual(M.summarise([m])["pooled"]["ap"][0], 0.5)

    def test_merge_two_into_one(self):
        g = rod((30, 50), 10, 5, 6, 18, 1)
        rod((30, 50), 10, 23, 6, 18, 2, g)                  # touching end to end
        p = rod((30, 50), 10, 5, 6, 36, 1)
        m = M.image_metrics(g, p)
        self.assertEqual((m["merges"], m["merged_gt"]), (1, 2))
        self.assertEqual(m["splits"], 0)

    def test_split_one_into_two(self):
        g = rod((30, 50), 10, 5, 6, 36, 1)
        p = rod((30, 50), 10, 5, 6, 18, 1)
        rod((30, 50), 10, 23, 6, 18, 2, p)
        m = M.image_metrics(g, p)
        self.assertEqual((m["splits"], m["split_fragments"]), (1, 2))
        self.assertEqual(m["merges"], 0)

    def test_shift_by_one_px_gives_hd95_one(self):
        g = rod((40, 60), 10, 10, 9, 30)
        p = rod((40, 60), 10, 11, 9, 30)
        self.assertEqual(M.image_metrics(g, p)["hd95_px"], [1.0])

    def test_width_exact_for_both_parities(self):
        for w in range(1, 13):
            self.assertEqual(M.width(rod((40, 80), 5, 5, w, 50) > 0), float(w), w)
            self.assertEqual(M.width(rod((80, 40), 5, 5, 50, w) > 0), float(w), w)

    def test_width_rotated_rod_within_one_px(self):
        yy, xx = np.mgrid[0:120, 0:120]
        for w in (6, 7, 8, 9, 10):
            d = np.abs((yy - 60) - (xx - 60)) / np.sqrt(2)          # distance to the 45-degree axis
            along = np.abs((yy - 60) + (xx - 60)) / np.sqrt(2)
            mask = (d <= w / 2) & (along <= 30)
            self.assertLessEqual(abs(M.width(mask) - w), 1.0, w)

    def test_pooled_differs_from_per_image_mean(self):
        g1 = rod((20, 20), 2, 2, 5, 12)                      # perfect image, 1 cell
        g2 = rod((40, 40), 2, 2, 5, 12, 1)
        rod((40, 40), 12, 2, 5, 12, 2, g2)
        rod((40, 40), 22, 2, 5, 12, 3, g2)
        p2 = np.zeros_like(g2)                                 # all 3 missed
        r = M.summarise([M.image_metrics(g1, g1), M.image_metrics(g2, p2)])
        self.assertAlmostEqual(r["pooled"]["mAP"], 0.25)     # 1 TP of 4 cells
        self.assertAlmostEqual(r["per_image_mean"]["mAP"], 0.5)

    def test_relabel_noncontiguous_ids(self):
        lab = np.array([[0, 9, 9], [4, 0, 0], [4, 0, 100]])
        r, n = M.relabel(lab)
        self.assertEqual(n, 3)
        np.testing.assert_array_equal(r, [[0, 1, 1], [2, 0, 0], [2, 0, 3]])

    def test_iou_threshold_steps(self):
        g = rod((30, 30), 5, 5, 10, 10)                       # 100 px
        p = rod((30, 30), 5, 5, 10, 8)                         # 80 px inside: IoU 0.8
        tp = M.image_metrics(g, p)["tp"]
        self.assertEqual(tp, [1, 1, 1, 1, 1, 1, 1, 0, 0, 0])  # matched up to t = 0.80


if __name__ == "__main__":
    unittest.main()
