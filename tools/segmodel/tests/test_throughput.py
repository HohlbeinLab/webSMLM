"""Recorded timing summaries; no trainer, device or model is imported."""
import copy
import unittest

from segmodel.report import throughput


def rows():
    return [{"step": 1, "loss": .5, "step_s": 1., "wait_s": .25},
            {"step": 1, "val_mAP": .4, "t": 104., "train_started_t": 100., "val_s": 1.,
             "ckpt_s": .5, "peak_vram_mb": 10., "loader_workers": 2},
            {"step": 2, "loss": .4, "step_s": 3., "wait_s": .75},
            {"step": 2, "val_mAP": .5, "t": 110., "train_started_t": 100., "val_s": 1.,
             "ckpt_s": .5, "peak_vram_mb": 12., "loader_workers": 2}]


class TestThroughput(unittest.TestCase):
    def test_recorded_arithmetic_and_overlapping_other_runs(self):
        got = throughput.summarise(rows(), [(103., 105.), (109., 111.), (111., 112.)])
        self.assertAlmostEqual(got["throughput_steps_per_s"], 2 / 7)
        self.assertEqual(got["throughput_step_s_mean"], 2.)
        self.assertEqual(got["throughput_step_s_p50"], 2.)
        self.assertAlmostEqual(got["throughput_step_s_p95"], 2.9)
        self.assertAlmostEqual(got["throughput_loader_wait_share"], .2)
        self.assertEqual(got["throughput_val_s_total"], 2.)
        self.assertEqual(got["throughput_val_wall_share"], .2)
        self.assertEqual(got["throughput_peak_vram_mb"], 12.)
        self.assertEqual(got["throughput_loader_workers"], 2)
        self.assertEqual(got["throughput_concurrent_runs"], 2)

    def test_missing_evidence_stays_unavailable(self):
        self.assertTrue(all(v is None for v in throughput.summarise([]).values()))
        old = [{"step": 1, "loss": .5}, {"step": 1, "val_mAP": .4}]
        self.assertTrue(all(v is None for v in throughput.summarise(old).values()))
        incomplete = rows()
        incomplete[2].pop("wait_s")
        self.assertIsNone(throughput.summarise(incomplete)["throughput_loader_wait_share"])
        incomplete[1].pop("train_started_t")
        self.assertIsNone(throughput.summarise(incomplete)["throughput_steps_per_s"])

    def test_late_validation_rows_do_not_change_summary(self):
        original = rows()
        late = [original[0], original[2], original[1], original[3]]
        self.assertEqual(throughput.summarise(original), throughput.summarise(late))
        self.assertEqual(throughput.interval(late), (104., 110.))

    def test_nonpositive_denominator_and_nonfinite_evidence_stay_unavailable(self):
        data = rows()
        data[1]["t"] = 100.5
        data[-1]["t"] = 101.
        self.assertIsNone(throughput.summarise(data)["throughput_steps_per_s"])
        data = rows()
        data[0]["step_s"] = float("inf")
        self.assertIsNone(throughput.summarise(data)["throughput_step_s_mean"])

    def test_unknown_peer_interval_does_not_claim_zero_concurrent_runs(self):
        self.assertIsNone(throughput.summarise(rows(), [None])["throughput_concurrent_runs"])
        self.assertEqual(throughput.summarise(rows(), [])["throughput_concurrent_runs"], 0)

    def test_input_is_not_mutated_and_changed_worker_count_is_visible(self):
        data = rows()
        original = copy.deepcopy(data)
        throughput.summarise(data)
        self.assertEqual(data, original)
        data[-1]["loader_workers"] = 4
        self.assertEqual(throughput.summarise(data)["throughput_loader_workers"], "2, 4")
