"""Pre-registered paired decisions cannot select on a test score or omit a seed."""
import unittest

from segmodel.eval import evaluate
from segmodel import config


class TestDecision(unittest.TestCase):
    def rows(self):
        return [{"ratio": ratio, "seed": seed, "stage": "validation", "mAP": .5 + gain,
                 "foreground_iou": .6 if ratio == 0 else .8, "over_half_foreground": 0.}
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

    def test_high_instance_map_cannot_adopt_background_filling_masks(self):
        rows = self.rows()
        for row in rows:
            if row["ratio"]:
                row.update(mAP=.95, foreground_iou=.05, over_half_foreground=1.)
        try:
            result = evaluate.validation_decision(rows)
        except ValueError as exc:
            self.fail(f"foreground-aware validation inputs are unsupported: {exc}")
        self.assertEqual(result["status"], "NO_ADOPTION")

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

    def test_real_inputs_invalidate_their_consuming_step_markers(self):
        import argparse
        import tempfile
        from pathlib import Path
        from segmodel import cli, paths
        cfg = config.load([], ["run.device=cpu"])
        with tempfile.TemporaryDirectory() as tmp:
            work = paths.Work(Path(tmp))
            ctx = cli.Ctx(cfg, argparse.Namespace(), work, "unit", work.run("unit"), cli.REPO, cli.KIT)
            before = {step: cli.reads_sha256(ctx, step) for step in ("train", "tune", "export")}
            cfg["data"]["train_sets"] = ["deepbacs-ecoli-bf-train"]
            for step in before:
                self.assertNotEqual(cli.reads_sha256(ctx, step), before[step], step)

    def test_synth_test_is_only_a_veto_after_selection(self):
        self.assertTrue(callable(getattr(evaluate, "synth_test_veto", None)), "post-selection veto is missing")
        choice = evaluate.validation_decision(self.rows())
        test = [{"ratio": ratio, "seed": seed, "stage": "synth-test", "mAP": .5 + gain}
                for ratio, gain in ((0., 0.), (.15, .005)) for seed in (1234, 1235, 1236)]
        self.assertTrue(evaluate.synth_test_veto(choice, test)["passes"])
        for row in test:
            if row["ratio"]:
                row["mAP"] = .49
        self.assertFalse(evaluate.synth_test_veto(choice, test)["passes"])
        with self.assertRaises(ValueError):
            evaluate.synth_test_veto({"status": "NO_ADOPTION", "ratio": 0}, test)
        with self.assertRaises(ValueError):
            evaluate.synth_test_veto(choice, test + [{"ratio": .3, "seed": 1234, "stage": "synth-test", "mAP": 1.}])


class TestSetSemantics(unittest.TestCase):
    def test_deepbacs_is_accuracy_cas12a_is_agreement_and_both_report_flags(self):
        import numpy as np
        cfg = config.load([], ["run.device=cpu"])
        y, x = np.mgrid[:20, :20]
        image = (x + 2 * y).astype(np.float32)
        lab = np.zeros((20, 20), np.int32)
        lab[4:12, 4:12] = 1
        def predictor(image, meta):
            return {"labels": lab, "score": 1.25, "threshold": 1.}
        for name, kind in (("deepbacs-test-unit", "accuracy"), ("cas12a-unit", "agreement")):
            meta = {"image_id": "one", "field_id": "field-a", "pixel_size_nm": 100., "labels_kind": "human:instance"}
            result = evaluate.score_set([(image, lab, meta)], predictor, cfg, "model:unit", name)
            self.assertEqual(result["kind"], kind)
            self.assertEqual(result["ood"]["flag_rate"], 1.)
            self.assertEqual(result["images"][0]["field_id"], "field-a")
            self.assertEqual(result["foreground_fraction"]["over_half_rate"], 0.)


if __name__ == "__main__":
    unittest.main()
