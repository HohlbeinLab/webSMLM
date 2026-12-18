"""Self-contained run reports and seed comparisons, from deterministic local fixtures."""
import io
import json
import re
import shutil
import tempfile
import unittest
import subprocess
import sys
import contextlib
from html import unescape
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
        resolver = patch("segmodel.train.data.synth_directory", side_effect=lambda ctx, step: ctx.work.synth("fixture"))
        resolver.start()
        self.addCleanup(resolver.stop)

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
        self.json(run / "eval" / "ood.json", {"threshold": 1., "classes": {"N1": {"flag_rate": .1, "images": [{"score": .2}, {"score": 1.2}]}, "N2": {"flag_rate": 1., "images": [{"score": 2.}]}, "N3": {"status": "deferred", "reason": "source absent"}}})
        self.json(run / "check.json", {"passed": True, "cpu": {"max_error": 0.}})
        self.json(run / "downstream" / paths.slug(method) / "cas12a-targeting.json", {"set": "cas12a-targeting", "method": method, "assignment_agreement": .8, "d_rel_err_median": .1, "n_locs": 20, "n_cells_matched": 2})
        export = run / "export"
        export.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(cli.REPO / "tests" / "fixtures" / "segmodel" / "tiny-d2-bilinear-f16-1.0.0.safetensors", export / "fixture.safetensors")
        return SimpleNamespace(cfg=cfg, work=self.work, run_dir=run, run_id=run_id, args=SimpleNamespace(), repo=cli.REPO, kit=cli.KIT)

    def test_all_sections_in_order_and_self_contained(self):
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
        self.assertEqual(len(re.findall(r'<h2', text)), 13)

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

    def test_compare_uses_tune_best_and_renders_tables_without_duplicate_runs(self):
        self.fixture("a", seed=1)
        self.fixture("b", seed=2)
        grid = [[.5, .1, .8765], [.4, .1, .7123]]
        for name in ("a", "b"):
            self.json(self.work.run(name) / "tune.json", {"post": {"grid": grid}})
        html.compare(self.work, ["a", "b", "a"])
        artifact = next(self.work.runs.glob("compare-*.json"))
        data = json.loads(artifact.read_text(encoding="utf-8"))
        self.assertEqual(len(data["runs"]), 2)
        row = data["runs"][0]
        expected = max(cell[2] for cell in json.loads((self.work.run("a") / "tune.json").read_text(encoding="utf-8"))["post"]["grid"])
        self.assertEqual(row["tune_best_val_mAP"], expected)
        self.assertEqual(row["train_log_last_val_mAP"], .73)
        self.assertEqual(data["groups"][0]["metrics"]["tune_best_val_mAP"]["mean"], expected)
        text = artifact.with_suffix(".html").read_text(encoding="utf-8")
        self.assertIn(f"{expected:.5g} ± 0 (2)", text)
        self.assertGreaterEqual(text.count("<table>"), 3)
        self.assertIn("train.steps", text)

    def test_compare_same_minute_keeps_both_artifacts(self):
        self.fixture()
        with patch.object(html, "datetime") as clock:
            clock.datetime.now.return_value.strftime.return_value = "20261126-1048"
            html.compare(self.work, ["one"])
            html.compare(self.work, ["one"])
        self.assertEqual(len(list(self.work.runs.glob("compare-*.json"))), 2)
        self.assertEqual(len(list(self.work.runs.glob("compare-*.html"))), 2)

    def test_histogram_shows_threshold_outside_scores_and_legend_has_colour_key(self):
        chart = svg.hist([.1, .2, .3], 5, {"threshold": 5.})
        self.assertIn("stroke-dasharray", chart)
        self.assertIn("threshold", chart)
        doc = ElementTree.fromstring(svg.line({"loss": [(0, 1)], "fg": [(0, .5)]}, "step", "loss"))
        ns = {"s": "http://www.w3.org/2000/svg"}
        legend = [node for node in doc.findall("s:text", ns) if node.text in ("loss", "fg") and node.attrib.get("y") == "35"]
        self.assertEqual(len(legend), 2)
        self.assertTrue(all("style" not in node.attrib for node in legend))
        swatches = doc.findall("s:rect", ns)
        self.assertEqual([node.attrib["fill"] for node in swatches], [node.attrib["stroke"] for node in doc.findall("s:polyline", ns)])

    def test_loss_chart_plots_the_flow_term_only_when_the_log_has_it(self):
        ctx = self.fixture()
        for flow in (False, True):
            rows = [{"step": i, "loss": 1 / i, "fg": .2, "dist": .3, **({"flow": .4} if flow else {}), "lr": .001}
                    for i in range(1, 4)]
            paths.atomic_write(ctx.run_dir / "train_log.jsonl", "".join(json.dumps(row) + "\n" for row in rows))
            html.cmd_report(ctx)
            text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
            self.assertIn('y="35">dist</text>', text)
            self.assertEqual('y="35">flow</text>' in text, flow)

    def test_heatmap_cell_text_contrast_and_neutral_missing(self):
        doc = ElementTree.fromstring(svg.heatmap([[.3, .7, .9, None]], [1, 2, 3, 4], [0]))
        ns = {"s": "http://www.w3.org/2000/svg"}
        rects = doc.findall("s:rect", ns)
        labels = [n for n in doc.findall("s:text", ns) if n.text in ("0.300", "0.700", "0.900", "—")]
        self.assertEqual(len(labels), 4)
        def lum(rgb):
            channels = [c / 255 for c in rgb]
            return sum(w * (c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4) for w, c in zip((.2126, .7152, .0722), channels))
        for rect, label in zip(rects[:3], labels[:3]):
            fill = [int(c) for c in re.findall(r'\d+', rect.attrib["fill"])]
            style = label.attrib.get("style", "")
            self.assertIn(style, ("fill:#000000", "fill:#ffffff"))
            foreground = 0 if style.endswith("#000000") else 1
            self.assertGreaterEqual((max(foreground, lum(fill)) + .05) / (min(foreground, lum(fill)) + .05), 4.5)
        self.assertEqual(rects[-1].attrib["fill"], "#808080")

    def test_manifest_resolution_and_failure_reason_in_all_three_sections(self):
        ctx = self.fixture()
        self.json(self.work.synth("other") / "manifest.json", {"scenes": []})
        with patch("segmodel.train.data.synth_directory", return_value=self.work.synth("fixture")) as resolve:
            html.cmd_report(ctx)
        resolve.assert_called_once_with(ctx, "report")
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("test/synth-0", text)
        with patch("segmodel.train.data.synth_directory", side_effect=SegmodelError("report", "Node unavailable", "install Node")):
            html.cmd_report(ctx)
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertGreaterEqual(text.count("synthetic dataset not identified: 2 data/synth folders"), 3)
        self.assertIn("Node unavailable", text)

    def test_real_set_gating_matches_scoring_and_numbers(self):
        ctx = self.fixture()
        name, image_id = "cas12a-targeting", "cas"
        ctx.cfg["data"]["test_sets"].append(name)
        lab = np.zeros((32, 32), np.uint16)
        lab[1:3, 1:6] = 1
        lab[10:20, 10:20] = 2
        image = np.arange(1024, dtype=np.float32).reshape(32, 32)
        meta = {"image_id": image_id, "labels_kind": "algorithm:fiji-watershed-macro", "pixel_size_nm": 119}
        out = self.work.prepared / name / image_id
        out.mkdir(parents=True)
        tifffile.imwrite(out / "image.tif", image)
        tifffile.imwrite(out / "labels.tif", lab)
        self.json(out / "meta.json", meta)
        self.json(self.work.prepared / "splits.json", {"test." + name: [image_id]})
        method = f"model:{ctx.cfg['model']['id']}-{ctx.cfg['model']['version']}"
        pred = np.zeros_like(lab)
        pred[10:16, 10:20] = 2
        with contextlib.redirect_stdout(io.StringIO()):
            obj = score_set([(image, lab, meta)], lambda x, m: {"labels": pred, "score": 0., "threshold": 1.}, ctx.cfg, method, name,
                            ctx.run_dir / "eval" / paths.slug(method) / name)
        references = []
        original = html.Images.render
        def capture(owner, image, reference, prediction, caption):
            if name in caption:
                references.append(reference.copy())
            return original(owner, image, reference, prediction, caption)
        with patch.object(html.Images, "render", capture):
            html.cmd_report(ctx)
        self.assertEqual(len(references), 2)
        self.assertTrue(all(np.count_nonzero(ref) == 100 for ref in references))
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("plain area-gated labels", text)
        self.assertAlmostEqual(obj["pooled"]["mAP"], .3)
        written = results.read(ctx.run_dir / "eval" / paths.slug(method) / name / "metrics.json")
        row = next(row for row in re.findall(r'<tr>(.*?)</tr>', text) if row.startswith(f'<td>{method}</td><td>{name}</td>'))
        cells = [unescape(value) for value in re.findall(r'<td>(.*?)</td>', row)]
        self.assertEqual(float(cells[2]), written["pooled"]["mAP"])

    def test_fp_fn_colours_and_hostile_header_and_method_are_escaped(self):
        import base64
        ref, pred = np.zeros((40, 40), np.uint16), np.zeros((40, 40), np.uint16)
        ref[2:12, 2:12] = pred[2:12, 2:12] = 1
        ref[20:30, 2:12] = 2
        pred[20:30, 20:30] = 2
        rendered = html.Images().render(np.zeros((40, 40)), ref, pred, '<script>alert("caption")</script>')
        raw = re.search(r'base64,([^"]+)', rendered).group(1)
        with Image.open(io.BytesIO(base64.b64decode(raw))) as image:
            pixels = np.asarray(image).copy()
            colours = set(map(tuple, pixels.reshape(-1, 3)))
        self.assertTrue({(30, 225, 90), (240, 40, 210), (245, 55, 55)} <= colours)
        np.testing.assert_array_equal(pixels[2, 2], [30, 225, 90])
        np.testing.assert_array_equal(pixels[20, 20], [240, 40, 210])
        np.testing.assert_array_equal(pixels[20, 2], [245, 55, 55])
        self.assertNotIn("<script>", rendered)
        ctx = self.fixture()
        path = next((ctx.run_dir / "eval").glob("*/*/metrics.json"))
        obj = results.read(path)
        obj["method"] = 'watershed:<script>alert("method")</script>'
        results.write(path, obj)
        read = html.read_segmodel
        def hostile(path):
            meta, model, tensors = read(path)
            model["description"] = '<script>alert("header")</script>'
            return meta, model, tensors
        with patch.object(html, "read_segmodel", hostile):
            html.cmd_report(ctx)
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertNotIn("<script>", text)
        self.assertIn("&lt;script&gt;", text)
        self.assertIn("OOD scores and counts", text)

    def test_nonfinite_recorded_artifacts_raise_named_error(self):
        for file in ("check.json", "downstream/model/cas12a-targeting.json"):
            for text in (json.dumps({"error": float("nan")}), '{"error": 1e999}'):  # 1e999 overflows to inf
                with self.subTest(file=file, text=text):
                    ctx = self.fixture()
                    paths.atomic_write(ctx.run_dir / file, text + "\n")
                    with self.assertRaisesRegex(SegmodelError, "nonfinite"):
                        html.cmd_report(ctx)

    def test_nonfinite_training_log_has_named_error(self):
        ctx = self.fixture()
        paths.atomic_write(ctx.run_dir / "train_log.jsonl", json.dumps({"step": 1, "val_mAP": float("nan")}) + "\n")
        with self.assertRaises(SegmodelError):
            html.compare(self.work, [ctx.run_id])

    def test_training_log_refusal_names_file_line_and_exception_type(self):
        ctx = self.fixture()
        path = ctx.run_dir / "train_log.jsonl"
        for bad, kind in (('{"step": 2, "val_mAP": 1e999}', "ValueError: nonfinite"),
                          ('{"step": 2, "val_mAP": NaN}', "ValueError: nonfinite"),
                          ("not-json", "JSONDecodeError")):
            with self.subTest(bad=bad):
                paths.atomic_write(path, json.dumps({"step": 1, "loss": .5}) + "\n\n" + bad + "\n")
                with self.assertRaises(SegmodelError) as raised:
                    html.compare(self.work, [ctx.run_id])
                self.assertIn(f"{path}:3: {kind}", str(raised.exception))

    def test_compare_does_not_import_torch_for_compare(self):
        self.fixture()
        code = "import sys\nfrom segmodel.report.html import compare\nfrom segmodel.paths import Work\ncompare(Work(sys.argv[1]), ['one'])\nassert 'torch' not in sys.modules\n"
        result = subprocess.run([sys.executable, "-c", code, str(self.work.root)], cwd=cli.KIT,
                                capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_throughput_section_tolerates_old_log_and_compare_adds_only_keys(self):
        ctx = self.fixture()
        html.cmd_report(ctx)
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        self.assertIn("Training throughput", text)
        section = text.split("<h2>Training throughput</h2>", 1)[1].split("</section>", 1)[0]
        self.assertIn("n/a", section)
        html.compare(self.work, [ctx.run_id])
        data = json.loads(next(self.work.runs.glob("compare-*.json")).read_text(encoding="utf-8"))
        self.assertIsNone(data["runs"][0]["throughput_steps_per_s"])
        self.assertEqual(data["runs"][0]["train_log_last_val_mAP"], .73)

    def test_throughput_compare_counts_other_runs_from_val_timestamps(self):
        ctx = self.fixture()
        self.fixture("other")
        from tests.test_throughput import rows
        for name in ("one", "other"):
            paths.atomic_write(self.work.run(name) / "train_log.jsonl",
                               "".join(json.dumps(row) + "\n" for row in rows()))
        html.compare(self.work, ["one"])
        data = json.loads(next(self.work.runs.glob("compare-*.json")).read_text(encoding="utf-8"))
        self.assertEqual(data["runs"][0]["throughput_concurrent_runs"], 1)
        self.assertAlmostEqual(data["runs"][0]["throughput_steps_per_s"], 2 / 7)

    def test_compare_parses_each_compared_log_once_and_preserves_existing_fields(self):
        ctx = self.fixture()
        self.fixture("other")
        original = html._train
        calls = []
        def read(run, *args, **kwargs):
            calls.append(run.name)
            return original(run, *args, **kwargs)
        with patch.object(html, "_train", side_effect=read):
            html.compare(self.work, ["one", "other"])
        self.assertEqual(sorted(calls), ["one", "other"])
        with patch.object(html, "_throughput", return_value={}):
            before = set(self.work.runs.glob("compare-*.json"))
            html.compare(self.work, [ctx.run_id])
            baseline = json.loads(next(iter(set(self.work.runs.glob("compare-*.json")) - before)).read_text(encoding="utf-8"))["runs"][0]
        before = set(self.work.runs.glob("compare-*.json"))
        html.compare(self.work, [ctx.run_id])
        actual = json.loads(next(iter(set(self.work.runs.glob("compare-*.json")) - before)).read_text(encoding="utf-8"))["runs"][0]
        self.assertEqual({k: v for k, v in actual.items() if not k.startswith("throughput_")}, baseline)

    def test_training_log_read_oserror_is_named(self):
        ctx = self.fixture()
        with patch.object(Path, "read_text", side_effect=OSError("locked")):
            with self.assertRaisesRegex(SegmodelError, "train_log.jsonl: OSError: locked"):
                html._train(ctx.run_dir)

    def test_peer_read_oserror_is_unknown_and_shares_render_as_percent(self):
        ctx = self.fixture()
        other = self.fixture("other")
        from tests.test_throughput import rows
        paths.atomic_write(ctx.run_dir / "train_log.jsonl", "".join(json.dumps(row) + "\n" for row in rows()))
        original = html._train
        def read(run, *args, **kwargs):
            if run == other.run_dir:
                raise OSError("locked peer")
            return original(run, *args, **kwargs)
        with patch.object(html, "_train", side_effect=read):
            html.cmd_report(ctx)
        text = (ctx.run_dir / "report.html").read_text(encoding="utf-8")
        section = text.split("<h2>Training throughput</h2>", 1)[1].split("</section>", 1)[0]
        self.assertIn("20%", section)
        self.assertIn("<td>Other runs without timestamps</td><td>1</td>", section)

    def test_peer_interval_scan_skips_non_validation_json_rows(self):
        ctx = self.fixture()
        other = self.fixture("other")
        paths.atomic_write(other.run_dir / "train_log.jsonl", "not-json-step\n" + json.dumps(
            {"step": 1, "val_mAP": .5, "t": 100.}) + "\n")
        data = html._throughput(self.work, ctx.run_dir, [{"step": 1, "val_mAP": .5, "t": 100.}])
        self.assertEqual(data["throughput_concurrent_runs"], 1)

    def test_manifest_config_and_path_errors_become_named_notes(self):
        ctx = self.fixture()
        for error in (config.ConfigError("bad config", "fix it"), paths.PathRuleError("bad path", "fix it")):
            with self.subTest(error=error), patch("segmodel.train.data.synth_directory", side_effect=error):
                directory, manifest, reason = html._manifest(ctx)
            self.assertIsNone(directory)
            self.assertIsNone(manifest)
            self.assertIn(f"{type(error).__name__}: {error}", reason)


if __name__ == "__main__":
    unittest.main()
