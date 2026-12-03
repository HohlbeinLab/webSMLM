"""Baseline helpers: the sptPALM-Python area gate and the setting grids (no data, no Omnipose needed)."""
import unittest
import tempfile
import json
import argparse
import importlib.util
import types
import contextlib
import io
from pathlib import Path
from unittest.mock import patch

import numpy as np

from segmodel.eval import baselines as B
from segmodel import cli, config, paths
from segmodel.log import SegmodelError


class TestBaselines(unittest.TestCase):
    def test_area_gate_is_inclusive_and_relabels(self):
        lab = np.zeros((40, 40), np.int32)
        lab[0:7, 0:7] = 5          # 49 px: below 50, dropped
        lab[10:15, 0:10] = 9       # 50 px: kept (inclusive)
        lab[20:40, 0:25] = 3       # 500 px: kept (inclusive)
        lab[0:40, 26:40] = 7       # 560 px: above 500, dropped (background region)
        out = B.area_gate(lab)
        self.assertEqual(sorted(np.unique(out).tolist()), [0, 1, 2])
        self.assertEqual(int((out == 1).sum()), 50)
        self.assertEqual(int((out == 2).sum()), 500)

    def test_grids(self):
        ws = B.watershed_settings()
        self.assertEqual(ws[0]["name"], "default")
        self.assertEqual(len(ws), 1 + 4 * 3 * 2)
        om = B.omnipose_settings()
        self.assertEqual(om[0], {"name": "default", "invert": False, "mask_threshold": 0.0, "cluster": True,
                                 "flow_threshold": 0.0, "rescale": None})
        self.assertEqual(len(om), 7)
        self.assertEqual({s["mask_threshold"] for s in om[1:]}, {-1., 0., .3})
        self.assertEqual({s["rescale"] for s in om[1:]}, {None, 119 / 65})
        self.assertTrue(all(s["cluster"] and s["flow_threshold"] == 0 and not s["invert"] for s in om))
        self.assertEqual(len({s["name"] for s in om}), len(om))

    def test_pick_reads_only_synthetic_val(self):
        val = [(np.zeros((8, 8)), np.zeros((8, 8), np.int32), {"labels_kind": "synthetic", "image_id": "val", "pixel_size_nm": 100})]
        settings = [{"name": "default"}, {"name": "val-winner"}, {"name": "test-winner"}]
        score_tables = {"synth-val": {"val-winner": .8, "test-winner": .1}, "cas12a-targeting": {"val-winner": .1, "test-winner": 1}}
        seen = []
        def fake_score(records, predictor, cfg, method, set_name):
            self.assertIs(records, val)
            seen.append(set_name)
            return {"pooled": {"mAP": score_tables[set_name][method.split(":")[-1]]}}
        with patch.object(B, "score_set", side_effect=fake_score):
            best, grid = B.pick_val(settings, val, lambda s, x, m: x, config.load([]), "watershed")
        self.assertEqual(best["name"], "val-winner")
        self.assertEqual(seen, ["synth-val", "synth-val"])
        self.assertEqual(len(grid), 2)

    def test_omnipose_job_is_local_and_under_baseline(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            weights = root / "data" / "baseline-models" / "bact_phase_omnitorch_0"
            weights.parent.mkdir(parents=True)
            weights.write_bytes(b"test pinned weights")
            out = root / "runs" / "run1" / "baseline" / "jobs"
            images = {"val-0": (np.zeros((4, 4), np.float32), None, {"pixel_size_nm": 80})}
            def run(argv, **kwargs):
                job = json.loads(Path(argv[-1]).read_text())
                self.assertEqual(job["model_dir"], str(weights.parent))
                self.assertFalse(job["gpu"])
                self.assertEqual(job["images"][0]["pixel_size_nm"], 80)
                self.assertTrue(Path(job["out_dir"]).is_relative_to(out))
                for s in job["settings"]:
                    target = Path(job["out_dir"]) / s["name"] / "val-0.npy"
                    target.parent.mkdir(parents=True, exist_ok=True)
                    np.save(target, np.zeros((4, 4), np.int32))
                (Path(job["out_dir"]) / "runner.json").write_text("{}")
            with patch.object(B.subprocess, "run", side_effect=run):
                settings, predictions, _, digest = B.run_omnipose(root, images, "baseline-python", False, job_dir=out)
            self.assertEqual(len(settings), 7)
            self.assertEqual(len(predictions), 7)
            self.assertEqual(len(digest), 64)

    def test_setup_failure_preserves_watershed_results(self):
        with tempfile.TemporaryDirectory() as directory:
            cfg = config.load([], ["run.device=cpu", "data.test_sets=['synth-test']"])
            work = paths.Work(directory)
            ctx = cli.Ctx(cfg, argparse.Namespace(setup=True), work, "one", work.run("one"), cli.REPO, cli.KIT)
            record = (np.zeros((8, 8), np.float32), np.zeros((8, 8), np.int32),
                      {"image_id": "scene", "labels_kind": "synthetic", "pixel_size_nm": 100})
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr), patch.object(B, "synthetic_records", return_value=[record]), patch.object(B, "Bridge"), \
                    patch.object(B, "watershed", return_value=record[1]), \
                    patch.object(B.env, "ensure_baseline", side_effect=SegmodelError("baseline", "Omnipose skipped — test setup failure", "retry baseline --setup")):
                self.assertIsNone(B.cmd_baseline(ctx))
            self.assertEqual(stderr.getvalue(), "segmodel baseline: Omnipose skipped — test setup failure — retry baseline --setup\n")
            for method in ("watershed:default", "watershed:tuned"):
                self.assertTrue((ctx.run_dir / "baseline" / paths.slug(method) / "synth-test" / "metrics.json").is_file())
            self.assertIn("test setup failure", json.loads((ctx.run_dir / "baseline" / "summary.json").read_text())["omnipose"]["skipped"])

    def test_missing_weights_prints_exact_download_remedy(self):
        with tempfile.TemporaryDirectory() as directory:
            cfg = config.load([], ["run.device=cpu", "data.test_sets=['synth-test']"])
            work = paths.Work(directory)
            ctx = cli.Ctx(cfg, argparse.Namespace(setup=False), work, "one", work.run("one"), cli.REPO, cli.KIT)
            python = work.root / "baseline-python"
            python.write_bytes(b"local test interpreter")
            record = (np.zeros((8, 8), np.float32), np.zeros((8, 8), np.int32),
                      {"image_id": "scene", "labels_kind": "synthetic:true-footprint", "pixel_size_nm": 100})
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr), patch.object(B, "synthetic_records", return_value=[record]), \
                    patch.object(B, "Bridge"), patch.object(B, "watershed", return_value=record[1]), \
                    patch.object(B.env, "venv_python", return_value=python):
                B.cmd_baseline(ctx)
            weights = work.root / "data" / "baseline-models" / "bact_phase_omnitorch_0"
            todo = 'run "python tools/segmodel/segmodel.py download --only omnipose-bact-phase"'
            self.assertEqual(stderr.getvalue(), f"segmodel baseline: Omnipose skipped — Omnipose weights missing at {weights} — {todo}\n")
            self.assertEqual(json.loads((ctx.run_dir / "baseline" / "summary.json").read_text(encoding="utf-8"))["omnipose"]["todo"], todo)

    def test_gpu_memory_fallback_uses_shared_query_and_warns(self):
        cfg = config.load([], ["run.device=cuda"])
        stdout = io.StringIO()
        with patch.object(B.env, "query_gpu", return_value={"free_mib": 1378}) as query, contextlib.redirect_stdout(stdout):
            self.assertFalse(B._use_gpu(cfg))
        query.assert_called_once_with()
        self.assertIn("baseline: warning — Omnipose CPU fallback", stdout.getvalue())
        self.assertIn("1378", stdout.getvalue())
        self.assertNotIn("skipped", stdout.getvalue())
        cfg["run"]["device"] = "cpu"
        with patch.object(B.env, "query_gpu") as query:
            self.assertFalse(B._use_gpu(cfg))
        query.assert_not_called()

    def test_missing_gpu_memory_reading_falls_back_without_claiming_zero_vram(self):
        cfg = config.load([], ["run.device=auto"])
        stdout = io.StringIO()
        with patch.object(B.env, "query_gpu", return_value={"free_mib": None}), contextlib.redirect_stdout(stdout):
            self.assertFalse(B._use_gpu(cfg))
        self.assertIn("NVIDIA memory reading is unavailable", stdout.getvalue())
        self.assertNotIn("0 MiB", stdout.getvalue())

    def test_job_path_is_resolved_inside_run_baseline_and_has_no_phase0_default(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            weights = root / "data" / "baseline-models" / "bact_phase_omnitorch_0"
            weights.parent.mkdir(parents=True)
            weights.write_bytes(b"local weights")
            bad_paths = [root.parent / "outside", root / "baseline", root / "runs" / "one" / "not-baseline",
                         root / "runs" / "one" / "baseline" / ".." / ".." / "outside"]
            with patch.object(B.subprocess, "run") as run:
                for bad in bad_paths:
                    with self.subTest(path=bad), self.assertRaises(SegmodelError):
                        B.run_omnipose(root, {}, "python", False, job_dir=bad)
                with self.assertRaises(SegmodelError):
                    B.run_omnipose(root, {}, "python", False)
            run.assert_not_called()

    def test_baseline_marker_ignores_tune_and_missing_source_names_download(self):
        with tempfile.TemporaryDirectory() as directory:
            cfg = config.load([])
            work = paths.Work(directory)
            ctx = cli.Ctx(cfg, argparse.Namespace(), work, "one", work.run("one"), cli.REPO, cli.KIT)
            before = cli.reads_sha256(ctx, "baseline")
            cfg["tune"]["min_area_um2"] *= 2
            self.assertEqual(cli.reads_sha256(ctx, "baseline"), before)
            with self.assertRaises(SegmodelError) as caught:
                B.load_sets(work.root)
            self.assertEqual(caught.exception.step, "download")
            self.assertIn("download --only cas12a-targeting", caught.exception.todo)

    def test_standalone_runner_uses_exact_omnipose_call_and_per_image_pitch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "model").mkdir()
            (root / "model" / "bact_phase_omnitorch_0").write_bytes(b"weights")
            np.save(root / "image.npy", np.zeros((4, 4), np.float32))
            job = {"model_dir": str(root / "model"), "gpu": False, "out_dir": str(root / "out"),
                   "images": [{"id": "one", "npy": str(root / "image.npy"), "pixel_size_nm": 80}],
                   "settings": B.omnipose_settings()}
            (root / "job.json").write_text(json.dumps(job))
            calls = []
            model = types.SimpleNamespace(eval=lambda image, **kwargs: (calls.append(kwargs) or np.zeros(image.shape, np.int32),))
            models = types.SimpleNamespace(CellposeModel=lambda **kwargs: model)
            torch = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: False), __version__="test", version=types.SimpleNamespace(cuda=None))
            spec = importlib.util.spec_from_file_location("standalone_omni", Path(B.__file__).with_name("omnipose_runner.py"))
            runner = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(runner)
            with patch.dict("sys.modules", {"torch": torch, "cellpose_omni": types.SimpleNamespace(models=models), "omnipose": types.SimpleNamespace(__version__="test")}), patch.dict("os.environ"):
                runner.main(root / "job.json")
            self.assertEqual(len(calls), 7)
            self.assertEqual({call["rescale"] for call in calls}, {None, 80 / 65})
            for call in calls:
                self.assertEqual({k: call[k] for k in ("channels", "flow_threshold", "cluster", "omni", "resample", "invert")},
                                 {"channels": None, "flow_threshold": 0, "cluster": True, "omni": True, "resample": True, "invert": False})

    def _run_runner(self, root, fail):
        """Four images im0..im3 (image i has shape (4+i, 6+i) and value i) under settings a (mask_threshold 0)
        and b (0.3); the fake eval raises fail(i, mask_threshold) when it is an exception, else returns label i+1."""
        (root / "model").mkdir()
        (root / "model" / "bact_phase_omnitorch_0").write_bytes(b"weights")
        images = []
        for i in range(4):
            np.save(root / f"im{i}.npy", np.full((4 + i, 6 + i), i, np.float32))
            images.append({"id": f"im{i}", "npy": str(root / f"im{i}.npy"), "pixel_size_nm": 80})
        common = {"invert": False, "flow_threshold": 0., "cluster": True, "rescale": None}
        job = {"model_dir": str(root / "model"), "gpu": False, "out_dir": str(root / "out"), "images": images,
               "settings": [{"name": "a", "mask_threshold": 0., **common}, {"name": "b", "mask_threshold": .3, **common}]}
        (root / "job.json").write_text(json.dumps(job))
        def evaluate(image, **kwargs):
            i = int(image[0, 0])
            exc = fail(i, kwargs["mask_threshold"])
            if exc is not None:
                raise exc
            return (np.full(image.shape, i + 1, np.int64),)
        models = types.SimpleNamespace(CellposeModel=lambda **kwargs: types.SimpleNamespace(eval=evaluate))
        torch = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: False), __version__="test", version=types.SimpleNamespace(cuda=None))
        spec = importlib.util.spec_from_file_location("standalone_omni", Path(B.__file__).with_name("omnipose_runner.py"))
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
        stderr = io.StringIO()
        with patch.dict("sys.modules", {"torch": torch, "cellpose_omni": types.SimpleNamespace(models=models), "omnipose": types.SimpleNamespace(__version__="test")}), \
                patch.dict("os.environ"), contextlib.redirect_stderr(stderr):
            runner.main(root / "job.json")
        return root / "out", stderr.getvalue()

    def test_runner_scores_an_omnipose_value_error_as_an_empty_mask_and_records_it(self):
        text = "Expected n_neighbors <= n_samples_fit, but n_neighbors = 5, n_samples_fit = 3 " + "x" * 400
        with tempfile.TemporaryDirectory() as directory:
            out, stderr = self._run_runner(Path(directory), lambda i, mt: ValueError(text) if (i, mt) == (2, .3) else None)
            for setting in ("a", "b"):
                for i in range(4):
                    mask = np.load(out / setting / f"im{i}.npy")
                    self.assertEqual((mask.dtype, mask.shape), (np.dtype(np.int32), (4 + i, 6 + i)))
                    self.assertTrue(np.all(mask == (0 if (setting, i) == ("b", 2) else i + 1)), (setting, i))
            info = json.loads((out / "runner.json").read_text(encoding="utf-8"))
            self.assertEqual(info["failures"], [{"setting": "b", "id": "im2", "error": text[:300]}])
            self.assertEqual(info["failure_counts"], {"a": 0, "b": 1})
            self.assertEqual(len(info["timings"]), 8)
            self.assertEqual(stderr.count("\n"), 1)
            self.assertIn("a 0/4", stderr)
            self.assertIn("b 1/4", stderr)

    def test_runner_refuses_value_errors_on_more_than_a_quarter_of_one_setting(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RuntimeError, r"setting b .*2 of 4"):
                self._run_runner(Path(directory), lambda i, mt: ValueError("few points") if mt == .3 and i < 2 else None)
            self.assertFalse((Path(directory) / "out" / "runner.json").exists())

    def test_runner_does_not_swallow_other_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RuntimeError, "CUDA out of memory"):
                self._run_runner(Path(directory), lambda i, mt: RuntimeError("CUDA out of memory") if i == 1 else None)

    def test_baseline_warns_and_keeps_omnipose_value_error_counts_in_summary(self):
        with tempfile.TemporaryDirectory() as directory:
            cfg = config.load([], ["run.device=cpu", "data.test_sets=['synth-test']"])
            work = paths.Work(directory)
            ctx = cli.Ctx(cfg, argparse.Namespace(setup=False), work, "one", work.run("one"), cli.REPO, cli.KIT)
            python = work.root / "baseline-python"
            python.write_bytes(b"local test interpreter")
            weights = work.root / "data" / "baseline-models" / "bact_phase_omnitorch_0"
            weights.parent.mkdir(parents=True)
            weights.write_bytes(b"test pinned weights")
            record = (np.zeros((8, 8), np.float32), np.zeros((8, 8), np.int32),
                      {"image_id": "scene", "labels_kind": "synthetic:true-footprint", "pixel_size_nm": 100})
            failures = [{"setting": "default", "id": "val-0", "error": "few points"},
                        {"setting": "mt0.3-native", "id": "synth-test-0", "error": "few points"}]
            counts = {s["name"]: 0 for s in B.omnipose_settings()} | {"default": 1, "mt0.3-native": 1}
            def run(argv, **kwargs):
                job = json.loads(Path(argv[-1]).read_text())
                for s in job["settings"]:
                    for im in job["images"]:
                        target = Path(job["out_dir"]) / s["name"] / f"{im['id']}.npy"
                        target.parent.mkdir(parents=True, exist_ok=True)
                        np.save(target, np.zeros((8, 8), np.int32))
                (Path(job["out_dir"]) / "runner.json").write_text(json.dumps({"failures": failures, "failure_counts": counts}))
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout), patch.object(B, "synthetic_records", return_value=[record]), \
                    patch.object(B, "Bridge"), patch.object(B, "watershed", return_value=record[1]), \
                    patch.object(B.env, "venv_python", return_value=python), patch.object(B.subprocess, "run", side_effect=run):
                self.assertIsNone(B.cmd_baseline(ctx))
            warnings = [line for line in stdout.getvalue().splitlines() if line.startswith("baseline: warning — Omnipose")]
            self.assertEqual(len(warnings), 1, stdout.getvalue())
            self.assertIn("2 image-settings", warnings[0])
            self.assertIn("scored as empty", warnings[0])
            summary = json.loads((ctx.run_dir / "baseline" / "summary.json").read_text(encoding="utf-8"))["omnipose"]
            self.assertEqual(summary["runner"]["failure_counts"], counts)
            self.assertEqual(summary["runner"]["failures"], failures)
            self.assertEqual(set(summary), {"best", "grid", "weights_sha256", "runner"})


if __name__ == "__main__":
    unittest.main()
