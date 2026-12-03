"""Selection reads validation artifacts only and binds the exact trained inputs/checkpoints."""
import importlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

from segmodel import config


class TestSelectionFiles(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(importlib.util.find_spec("segmodel.eval.selection"), "validation selection command is missing")
        self.module = importlib.import_module("segmodel.eval.selection")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work = Path(self.tmp.name)
        self.runs = []
        for ratio, gain in ((0., 0.), (.15, .03), (.30, .04), (.50, .05)):
            for seed in (1234, 1235, 1236):
                name = f"unit-r{round(ratio * 100):02d}-s{seed}"
                self.runs.append(name)
                directory = self.work / "runs" / name
                (directory / "checkpoints").mkdir(parents=True)
                cfg = config.load([], [f"run.seed={seed}", f"train.real_ratio={ratio}", "model.version=2.0.0",
                                       "train.validation_set=licensed-real", "data.train_sets=['licensed-real']"])
                (directory / "config.toml").write_text(config.dumps(cfg), encoding="utf-8")
                (directory / "tune.json").write_text(json.dumps({"validation": {"set": "licensed-real", "split": "val",
                    "kind": "accuracy", "mAP": .5 + gain, "foreground_iou": .6 if ratio == 0 else .8,
                    "over_half_foreground": 0.}}), encoding="utf-8")
                (directory / "training-inputs.json").write_text(json.dumps({"dataset_sha256": "a" * 64,
                    "source_sha256": {"training-code": "b" * 64}}), encoding="utf-8")
                (directory / "checkpoints" / "best.pt").write_bytes(b"unit checkpoint hash input")
                (directory / "deployed.pt").write_bytes(b"unit deployed hash input")
                (directory / "ood.npz").write_bytes(b"unit reference hash input")
                # If selection opens a test metric, this poison fails decoding immediately.
                (directory / "eval").mkdir()
                (directory / "eval" / "metrics.json").write_bytes(b"\xff\xfe")

    def test_choice_does_not_read_tests_and_freezes_every_run(self):
        chosen = self.module.choose(self.work, self.runs)
        self.assertEqual(chosen["decision"]["ratio"], .15)
        self.assertEqual(chosen["decision"]["seed"], 1234)
        self.assertEqual(len(chosen["runs"]), 12)
        self.assertTrue(all(len(h) == 64 for h in chosen["frozen_files"].values()))

    def test_a_changed_deployed_reference_cannot_reach_the_test_veto(self):
        chosen = self.module.choose(self.work, self.runs)
        (self.work / "runs" / self.runs[0] / "ood.npz").write_bytes(b"changed reference")
        with self.assertRaisesRegex(ValueError, "artifact changed"):
            self.module.veto(chosen)

    def test_different_split_or_recipe_cannot_be_a_paired_comparison(self):
        directory = self.work / "runs" / self.runs[-1]
        inputs = directory / "training-inputs.json"
        inputs.write_text(json.dumps({"dataset_sha256": "c" * 64, "source_sha256": {"training-code": "b" * 64}}), encoding="utf-8")
        with self.assertRaises(ValueError):
            self.module.choose(self.work, self.runs)

    def test_changed_checkpoint_after_selection_and_overwritten_decision_are_refused(self):
        chosen = self.module.choose(self.work, self.runs)
        (self.work / "runs" / self.runs[0] / "checkpoints" / "best.pt").write_bytes(b"changed")
        with self.assertRaises(ValueError):
            self.module.veto(chosen)
        out = self.work / "decision.json"
        self.module.write_once(out, chosen)
        with self.assertRaises(ValueError):
            self.module.write_once(out, chosen)

    def test_cli_failure_of_the_release_veto_has_a_nonzero_exit(self):
        import numpy as np
        from segmodel import paths
        from segmodel.eval import evaluate, results
        chosen = self.module.choose(self.work, self.runs)
        choice = self.work / "selection.json"
        self.module.write_once(choice, chosen)
        y, x = np.mgrid[:8, :8]
        image, labels = (x + y).astype(np.float32), np.zeros((8, 8), np.int32)
        labels[2:6, 2:6] = 1
        for run in chosen["runs"]:
            if run["ratio"] not in (0., .15):
                continue
            cfg = config.load([self.work / "runs" / run["run"] / "config.toml"])
            predicted = labels if run["ratio"] == 0 else np.zeros_like(labels)
            obj = evaluate.score_set([(image, labels, {"pixel_size_nm": 100., "image_id": "unit",
                                      "labels_kind": "synthetic:unit"})],
                lambda image, meta: {"labels": predicted, "score": .1, "threshold": 1.},
                cfg, "model:rod-bf-unet16-2.0.0", "synth-test")
            path = self.work / "runs" / run["run"] / "eval" / paths.slug(obj["method"]) / "synth-test" / "metrics.json"
            results.write(path, obj)
        output = self.work / "veto.json"
        code = self.module.main(["veto", "--selection", str(choice), "--out", str(output)])
        self.assertNotEqual(code, 0)
        self.assertFalse(json.loads(output.read_text())["synth_test_veto"]["passes"])

    def test_good_instance_scores_do_not_release_background_filling_test_masks(self):
        import numpy as np
        from segmodel import paths
        from segmodel.eval import evaluate, results
        chosen = self.module.choose(self.work, self.runs)
        y, x = np.mgrid[:8, :8]
        image, labels = (x + y).astype(np.float32), np.zeros((8, 8), np.int32)
        labels[2:6, 2:6] = 1
        for run in chosen["runs"]:
            if run["ratio"] not in (0., .15):
                continue
            cfg = config.load([self.work / "runs" / run["run"] / "config.toml"])
            method = "model:rod-bf-unet16-2.0.0"
            for name, ids in (("synth-test", ["unit"]), ("deepbacs-ecoli-bf-test", chosen.get("deepbacs_test_ids", ["unit"]))):
                records = [(image, labels, {"pixel_size_nm": 100., "image_id": i, "labels_kind": "human:unit"}) for i in ids]
                pred = labels if name == "synth-test" else np.ones_like(labels)
                obj = evaluate.score_set(records, lambda image, meta: {"labels": pred, "score": .1, "threshold": 1.},
                                         cfg, method, name)
                results.write(self.work / "runs" / run["run"] / "eval" / paths.slug(method) / name / "metrics.json", obj)
        result = self.module.veto(chosen)
        self.assertTrue(result["synth_test_veto"]["passes"])
        self.assertTrue("deepbacs_foreground_veto" in result, "held-out foreground sanity is missing")
        self.assertFalse(result["deepbacs_foreground_veto"]["passes"])
        self.assertFalse(result["passes"])

    def test_complete_accurate_held_out_masks_pass_both_release_vetoes(self):
        import numpy as np
        from segmodel import paths
        from segmodel.eval import evaluate, results
        chosen = self.module.choose(self.work, self.runs)
        image = np.arange(64, dtype=np.float32).reshape(8, 8)
        labels = np.zeros((8, 8), np.int32)
        labels[2:6, 2:6] = 1
        for run in chosen["runs"]:
            if run["ratio"] not in (0., .15):
                continue
            cfg = config.load([self.work / "runs" / run["run"] / "config.toml"])
            method = "model:rod-bf-unet16-2.0.0"
            for name, ids in (("synth-test", ["unit"]),
                              ("deepbacs-ecoli-bf-test", chosen["deepbacs_test_ids"])):
                records = [(image, labels, {"pixel_size_nm": 100., "image_id": i,
                            "labels_kind": "human:unit"}) for i in ids]
                obj = evaluate.score_set(records,
                    lambda image, meta: {"labels": labels, "score": .1, "threshold": 1.}, cfg, method, name)
                results.write(self.work / "runs" / run["run"] / "eval" / paths.slug(method) / name / "metrics.json", obj)
        result = self.module.veto(chosen)
        self.assertTrue(result["passes"])
        self.assertTrue(result["synth_test_veto"]["passes"])
        self.assertTrue(result["deepbacs_foreground_veto"]["passes"])
        self.assertEqual([r["n_images"] for r in result["deepbacs_foreground_veto"]["per_seed"]], [15, 15, 15])


if __name__ == "__main__":
    unittest.main()
