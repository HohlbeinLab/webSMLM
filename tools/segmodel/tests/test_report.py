"""Self-contained run reports and seed comparisons, from deterministic local fixtures."""
import io
import json
import re
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from xml.etree import ElementTree

import numpy as np
import tifffile
from PIL import Image

from segmodel import cli, config, paths
from segmodel.eval.evaluate import score_set
from segmodel.eval import results
from segmodel.report import html, png, svg
from segmodel.log import SegmodelError


class TestReport(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.work = paths.Work(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def json(self, path, value):
        paths.atomic_write(path, json.dumps(value) + "\n")

    def fixture(self, run_id="one", seed=1, steps=5, n_images=1, baseline=True):
        cfg = config.load([], ["run.device=cpu", f"run.seed={seed}", f"train.steps={steps}", "data.test_sets=['synth-test']"])
        run = self.work.run(run_id)
        paths.atomic_write(run / "config.toml", config.dumps(cfg))
        self.json(self.work.root / "env.json", {"torch": "test", "cuda": None, "node": "v22", "gpu": {"name": "CPU fixture"}})
        records, scenes = [], []
        for index in range(n_images):
            image = np.arange(32 * 32, dtype=np.float32).reshape(32, 32)
            lab = np.zeros((32, 32), np.uint16)
            lab[5:13, 5:13] = 1
            meta = {"image_id": f"synth-{index}", "pixel_size_nm": 65 + index % 96,
                    "labels_kind": "synthetic", "licence": "synthetic", "allowed_use": "train"}
            item = self.work.synth("fixture") / "test" / str(index)
            item.mkdir(parents=True, exist_ok=True)
            tifffile.imwrite(item / "image.tif", image)
            tifffile.imwrite(item / "labels.tif", lab)
            self.json(item / "meta.json", meta)
            records.append((image, lab, meta))
            scenes.append({"index": index, "split": "test", "rejections": [], "sha256": {"image": "a" * 64, "labels": "b" * 64}})
        self.json(self.work.synth("fixture") / "manifest.json", {"synth_hash": "fixture", "seed": 1, "test_seed": 2, "generator_version": "fixture", "scenes": scenes})
        self.json(self.work.prepared / "splits.json", {"train": [], "val": [], "test.synth": list(range(n_images))})
        self.json(self.work.prepared / "leakage.json", {"clean": True, "checks": [], "hits": []})
        method = f"model:{cfg['model']['id']}-{cfg['model']['version']}"
        predictor = lambda image, meta: {"labels": records[0][1], "score": .25, "threshold": 1.}
        obj = score_set(records, predictor, cfg, method, "synth-test", run / "eval" / paths.slug(method) / "synth-test")
        if baseline:
            for name in ("watershed:default", "watershed:tuned", "omnipose:default", "omnipose:tuned"):
                row = {**obj, "method": name}
                results.write(run / "baseline" / paths.slug(name) / "synth-test" / "metrics.json", row)
        else:
            self.json(run / "steps" / "baseline.json", {"skipped": "--no-baseline"})
        paths.atomic_write(run / "train_log.jsonl", "\n".join(json.dumps({"step": i, "loss": 1 / i, "fg": .2, "dist": .3, "lr": .001, "val_mAP": .7 + .01 * i}) for i in range(1, 4)) + "\n")
        self.json(run / "tune.json", {"post": {"fg_threshold": .5, "h_min": .1, "grid": [[.4, .1, .7], [.5, .1, .8]]}, "ood": {"threshold": 1.}, "window": {"size_px": 32}})
        self.json(run / "eval" / "ood.json", {"N1": {"flag_rate": .1, "scores": [.2, 1.2]}, "N2": {"flag_rate": 1., "scores": [2.]}, "N3": {"status": "deferred", "reason": "source absent"}})
        self.json(run / "check.json", {"passed": True, "cpu": {"max_error": 0.}})
        self.json(run / "downstream" / paths.slug(method) / "cas12a-targeting.json", {"set": "cas12a-targeting", "method": method, "assignment_agreement": .8, "d_rel_err_median": .1, "n_locs": 20, "n_cells_matched": 2})
        export = run / "export"
        export.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(cli.REPO / "tests" / "fixtures" / "segmodel" / "tiny-d2-bilinear-f16-1.0.0.safetensors", export / "fixture.safetensors")
        return SimpleNamespace(cfg=cfg, work=self.work, run_dir=run, run_id=run_id, args=SimpleNamespace(), repo=cli.REPO, kit=cli.KIT)

    def test_all_twelve_sections_in_order_and_self_contained(self):
        ctx = self.fixture()
        self.assertIsNone(html.cmd_report(ctx))
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        titles = re.findall(r'<h2[^>]*>(.*?)</h2>', text)
        self.assertEqual(titles, list(html.SECTIONS))
        self.assertIn("Accuracy (synth-test)", text)
        self.assertIn("Agreement with Fiji watershed", text)
        self.assertIn("phase-contrast model run on brightfield", text)
        self.assertIn("!!! Gate 6 at risk: the OOD reference and threshold come from synthetic scenes only.", text)
        for url in re.findall(r'(?:src|href)=[\"\x27]([^\"\x27]+)', text):
            self.assertTrue(url.startswith(("data:", "https://doi.org/", "https://github.com/HohlbeinLab/", "https://github.com/kevinjohncutler/")), url)
        self.assertNotIn("<script", text)

    def test_thumbnail_budget_and_size(self):
        ctx = self.fixture(n_images=48)
        html.cmd_report(ctx)
        data = (ctx.run_dir / "report.html").read_bytes()
        self.assertLessEqual(len(data), 25 * 1024 * 1024)
        images = re.findall(rb'src="data:image/png;base64,([^"]+)"', data)
        self.assertEqual(len(images), 48)
        import base64
        for raw in images:
            with Image.open(io.BytesIO(base64.b64decode(raw))) as image:
                self.assertLessEqual(max(image.size), 512)

    def test_missing_baseline_shows_recorded_reason_and_missing_inputs_remain_visible(self):
        ctx = self.fixture(baseline=False)
        (ctx.run_dir / "train_log.jsonl").unlink()
        html.cmd_report(ctx)
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("not run: --no-baseline", text)
        self.assertIn("not run: train_log.jsonl missing", text)
        self.assertEqual(len(re.findall(r'<h2', text)), 12)

    def test_png_roundtrip_and_svg_valid_xml(self):
        rgb = np.arange(12 * 19 * 3, dtype=np.uint8).reshape(12, 19, 3)
        with Image.open(io.BytesIO(png.encode(rgb))) as image:
            np.testing.assert_array_equal(np.asarray(image), rgb)
        for chart in (svg.line({"loss <a>": [(1, 1), (2, .5)]}, "step", "loss"),
                      svg.hist([0., .1, .2, 1.], 4, {"threshold": .4}), svg.heatmap([[.1, .2]], [.4, .5], [.1])):
            ElementTree.fromstring(chart)
        self.assertIn("&lt;a&gt;", svg.line({"<a>": [(0, 0)]}, "x", "y"))

    def test_compare_seed_groups_and_different_config(self):
        self.fixture("seed1", seed=1)
        self.fixture("seed2", seed=2)
        self.fixture("other", seed=1, steps=7)
        html.compare(self.work, ["seed1", "seed2", "other"])
        artifact = next(self.work.runs.glob("compare-*.json"))
        data = json.loads(artifact.read_text(encoding="utf-8"))
        self.assertEqual(len(data["runs"]), 3)
        self.assertEqual(sorted(group["n"] for group in data["groups"]), [1, 2])
        grouped = next(group for group in data["groups"] if group["n"] == 2)
        self.assertEqual(grouped["metrics"]["synth_test_mAP"]["mean"], 1.)
        self.assertEqual(grouped["metrics"]["synth_test_mAP"]["sd"], 0.)
        self.assertIn("mean ± sd", artifact.with_suffix(".html").read_text(encoding="utf-8"))

    def test_size_failure_names_largest_section(self):
        ctx = self.fixture()
        with patch.object(html, "MAX_BYTES", 200):
            with self.assertRaisesRegex(SegmodelError, "largest section"):
                html.cmd_report(ctx)

    def test_compare_cli_without_run_and_downstream_flag(self):
        with patch.object(html, "compare") as compare:
            self.assertEqual(cli.main(["report", "--compare", "a", "b", "--work-dir", str(self.work.root)]), 0)
            self.assertEqual(compare.call_args.args[1], ["a", "b"])
        self.assertTrue(cli._parser().parse_args(["downstream", "--no-baseline"]).no_baseline)


if __name__ == "__main__":
    unittest.main()
