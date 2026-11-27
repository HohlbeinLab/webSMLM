"""Pre-registered paired decisions cannot select on a test score or omit a seed."""
import unittest

from segmodel.eval import evaluate
from segmodel import config


class TestDecision(unittest.TestCase):
    def rows(self):
        return [{"ratio": ratio, "seed": seed, "stage": "validation", "mAP": .5 + gain}
                for ratio, gain in ((0., 0.), (.15, .035), (.30, .06), (.50, .07))
                for seed in (1234, 1235, 1236)]

    def test_smallest_qualifying_arm_is_selected_with_three_paired_seeds(self):
        self.assertTrue(callable(getattr(evaluate, "validation_decision", None)), "paired decision is missing")
        result = evaluate.validation_decision(self.rows())
        self.assertEqual(result["ratio"], .15)
        self.assertEqual(result["seed"], 1234)
        self.assertAlmostEqual(result["arms"][0]["mean_delta"], .035)
        self.assertEqual(result["status"], "SELECTED_PENDING_TEST_VETO")

    def test_mean_gain_without_a_clear_paired_lower_bound_does_not_adopt(self):
        self.assertTrue(callable(getattr(evaluate, "validation_decision", None)), "paired decision is missing")
        rows = self.rows()
        for row in rows:
            if row["ratio"]:
                row["mAP"] = .501 if row["seed"] == 1234 else .54
        self.assertEqual(evaluate.validation_decision(rows)["status"], "NO_ADOPTION")

    def test_exactly_the_margin_is_not_an_improvement_above_it(self):
        rows = self.rows()
        for row in rows:
            if row["ratio"]:
                row["mAP"] = .52
        self.assertEqual(evaluate.validation_decision(rows)["status"], "NO_ADOPTION")

    def test_missing_duplicate_test_stage_and_nonfinite_rows_are_refused(self):
        self.assertTrue(callable(getattr(evaluate, "validation_decision", None)), "paired decision is missing")
        for rows in (self.rows()[:-1], self.rows() + [self.rows()[0]],
                     [{**r, "stage": "test"} for r in self.rows()],
                     [{**r, "mAP": float("nan")} for r in self.rows()]):
            with self.assertRaises(ValueError):
                evaluate.validation_decision(rows)

    def test_real_keys_validate_and_change_the_training_hash(self):
        cfg = config.load([], ["data.train_sets=['licensed-real']", "train.real_ratio=0.15",
                               "train.validation_set=licensed-real", "augment.real_scale=[0.9,1.1]"])
        pure = config.load([], [])
        self.assertNotEqual(config.sections_sha256(cfg, ["train", "data", "augment"]),
                            config.sections_sha256(pure, ["train", "data", "augment"]))
        for value in ("-0.1", "1.01"):
            with self.assertRaises(config.ConfigError):
                config.load([], ["train.real_ratio=" + value])


if __name__ == "__main__":
    unittest.main()
