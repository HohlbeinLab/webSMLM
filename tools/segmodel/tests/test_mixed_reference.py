"""The OOD bank includes an explicit real-training quota, with one shared coordinate system."""
import unittest
import argparse
import copy
import json
import tempfile
from pathlib import Path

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


class TestMixedTuning(unittest.TestCase):
    def test_real_bank_quota_and_separate_calibration_do_not_change_validation_count(self):
        import inspect
        import torch
        from segmodel import cli, config, paths
        from segmodel.eval import tune
        from segmodel.train.model import SegUNet
        from tests.test_train import scenes
        self.assertIn("real_records", inspect.signature(tune.tune_model).parameters, "mixed tuning is not wired")
        previous = torch.get_num_threads()
        torch.set_num_threads(1)
        self.addCleanup(torch.set_num_threads, previous)
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config.load([], ["run.device=cpu", "model.version=2.0.0", "model.levels=1", "model.base_channels=4",
                "model.convs_per_level=1", "ood.feature=bott.conv0", "ood.window_px=64", "ood.n_reference=8", "ood.k=1",
                "train.real_ratio=0.5", "train.validation_set=unit-real", "tune.post_grid_fg=[0.4]", "tune.post_grid_h=[0.1]"])
            work = paths.Work(Path(tmp))
            directory = work.run("unit-mixed")
            (directory / "checkpoints").mkdir(parents=True)
            torch.manual_seed(11)
            model = SegUNet(levels=1, base=4, convs=1).eval()
            torch.save({"config": cfg, "model": model.state_dict()}, directory / "checkpoints" / "best.pt")
            ctx = cli.Ctx(cfg, argparse.Namespace(), work, directory.name, directory, cli.REPO, cli.KIT)
            real = copy.deepcopy(scenes() * 2)
            for i, record in enumerate(real):
                record["image"] += (np.sin(np.mgrid[:64, :64][1] / 4) * 9).astype(np.float32)
                record["meta"].update(source="unit-real", image_id=f"real-{i}", field_id="field-a", split="train", source_split="train")
            validation = copy.deepcopy(real[:2])
            for record in validation:
                record["meta"].update(split="val", field_id="field-val")
            tune.tune_model(ctx, scenes() * 8, validation, real_records=real, calibration_records=scenes()[:3])
            saved = json.loads((directory / "tune.json").read_text())
            self.assertEqual(saved["validation"]["n_images"], 2)
            self.assertEqual(saved["validation"]["set"], "unit-real")
            self.assertEqual(saved["ood"]["n_calibration"], 5)
            self.assertEqual(saved["ood"]["reference_counts"], {"synth": 4, "real": 4})
            self.assertTrue(all(r["split"] == "train" for r in saved["ood"]["reference_sources"] if r["kind"] == "real"))
            self.assertAlmostEqual(saved["ood"]["threshold"], 1.1 * max(saved["ood"]["calibration_scores"]))


if __name__ == "__main__":
    unittest.main()
