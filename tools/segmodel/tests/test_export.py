"""Two-pass writer, pure-Python reader, quantisation (spec §3.1-§3.7, §13.11 step 3)."""
import hashlib
import argparse
import json
import types
from unittest.mock import patch
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch
from segmodel import cli, config, paths
from segmodel.export import cases
from segmodel.export.fold import fold_bn
from segmodel.train.model import SegUNet
from segmodel.log import SegmodelError
from segmodel.registry import load as load_registry
from tests.test_results import result as result_fixture
from tests.test_train import scenes

from segmodel.export.fold import quantise
from segmodel.export.reader import read_segmodel
from segmodel.export.writer import write_segmodel


def tiny_model():
    return {"schema": "webSMLM-segmodel/1", "id": "t", "name": "T", "version": "1.0.0"}


class TestWriterReader(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp())
        rng = np.random.default_rng(3)
        self.t = {"a.weight": rng.normal(size=(2, 1, 3, 3)).astype(np.float16),
                  "a.bias": rng.normal(size=2).astype(np.float32),
                  "b.weight": rng.integers(-127, 128, size=(3, 2, 1, 1)).astype(np.int8),
                  "b.weight_scale": rng.uniform(0.01, 0.1, 3).astype(np.float32),
                  "b.bias": np.zeros(3, np.float32)}
        self.p = write_segmodel(self.d, tiny_model(), self.t, "test")

    def test_name_alignment_and_round_trip(self):
        self.assertEqual(self.p.name, "t-1.0.0.safetensors")
        b = self.p.read_bytes()
        n = int.from_bytes(b[:8], "little")
        self.assertEqual((8 + n) % 8, 0)
        meta, model, got = read_segmodel(self.p)
        for k, a in self.t.items():
            self.assertEqual(got[k].dtype, a.dtype)
            np.testing.assert_array_equal(got[k], a)
            off = model["tensors"][k]["data_offsets"][0]
            self.assertEqual((8 + n + off) % a.dtype.itemsize, 0, k)
        self.assertEqual(meta["model_sha256"], hashlib.sha256(meta["model"].encode("utf-8")).hexdigest())

    def test_tampered_data_is_refused(self):
        b = bytearray(self.p.read_bytes()); b[-1] ^= 1; self.p.write_bytes(bytes(b))
        with self.assertRaisesRegex(ValueError, "data_sha256 does not match"):
            read_segmodel(self.p)

    def test_quantise_f16_overflow_keeps_f32_and_i8_dequantises(self):
        w = np.ones((2, 1, 3, 3), np.float32); w[0, 0, 0, 0] = 7e4
        stored, deployed = quantise({"c": (w, np.zeros(2, np.float32))}, "F16")
        self.assertEqual(stored["c.weight"].dtype, np.float32)
        rng = np.random.default_rng(5)
        w = rng.normal(size=(4, 3, 3, 3)).astype(np.float32)
        stored, deployed = quantise({"c": (w, np.zeros(4, np.float32))}, "I8")
        q, s = stored["c.weight"], stored["c.weight_scale"]
        self.assertEqual(q.dtype, np.int8)
        np.testing.assert_array_equal(deployed["c"][0], q.astype(np.float32) * s[:, None, None, None])
        self.assertTrue(np.all(np.abs(deployed["c"][0] - w) <= s[:, None, None, None] / 2 + 1e-7))


class TestProductionExport(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.previous_threads = torch.get_num_threads()
        torch.set_num_threads(1)

    @classmethod
    def tearDownClass(cls):
        torch.set_num_threads(cls.previous_threads)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cfg = config.load([], ["run.device=cpu", "model.id=tiny", "model.levels=1", "model.base_channels=4",
            "model.convs_per_level=1", "ood.feature=bott.conv0", "ood.window_px=64", "ood.n_reference=8",
            "ood.k=1", 'data.test_sets=["synth-test"]', "export.selftest_px=32"])
        self.model = SegUNet(levels=1, base=4, convs=1).eval()
        self.tuned = {"post": {"fg_threshold": .5, "h_min": .2, "grid": [[.5, .2, .8]]},
                      "ood": {**self.cfg["ood"], "threshold": 1.2, "n_calibration": 2, "calibration_scores": [.8, 1.]},
                      "quantisation": {"dtype": "F16", "proxy_p99_abs": 1e-7, "proxy_max_abs": 2e-7, "kept_f32": []},
                      "fold_max_rel": 1e-7}
        self.manifest = {"synth_hash": "c" * 64, "scenes": [
            {"split": "val", "index": 2, "sha256": {"image": "3" * 64, "labels": "4" * 64}},
            {"split": "train", "index": 1, "sha256": {"image": "1" * 64, "labels": "2" * 64}},
            {"split": "test", "index": 0, "sha256": {"image": "5" * 64, "labels": "6" * 64}}]}
        self.evaluation = result_fixture()
        self.evaluation["method"] = "model:tiny-1.0.0"
        self.evaluation["quantisation"] = {"delta_mAP_synth_test": .001}

    def test_manifest_training_hash_and_full_description(self):
        text = f'train 1 {"1" * 64} {"2" * 64}\nval 2 {"3" * 64} {"4" * 64}\nsynth {"c" * 64}\n'
        desc = cases.describe_model(self.cfg, self.model.to_graph(), self.tuned, self.manifest, [self.evaluation])
        self.assertEqual(desc["training_data"]["sha256"], hashlib.sha256(text.encode()).hexdigest())
        self.assertEqual(desc["training_data"]["sources"][0]["n_images"], 1)
        self.assertEqual(desc["metrics"]["sets"][0]["kind"], "accuracy")
        self.assertEqual(desc["metrics"]["quantisation"]["delta_mAP_synth_test"], .001)
        self.assertEqual(desc["ood"]["metric"], "rms-standardised")
        self.assertNotIn("calibration_scores", desc["ood"])
        self.assertTrue(desc["citation"])

    def test_trained_fixtures_refuse_missing_vendor_naming_download(self):
        repo = Path(self.tmp.name)
        with self.assertRaisesRegex(Exception, "download"):
            cases.make_fixtures(repo / "out", False, repo, trained=True)

    def test_fixture_training_uses_300_cpu_steps_and_changes_weights(self):
        from segmodel.train import loop
        model = SegUNet(levels=1, base=4, convs=1)
        before = model.head.weight.detach().clone()
        previous = torch.get_num_threads()
        torch.set_num_threads(2)
        try:
            with patch.object(loop, "train_step", wraps=loop.train_step) as step:
                cases._train_fixture_model(model, cases.FIXTURES[0], scenes(), 13)
            self.assertEqual(torch.get_num_threads(), 2)
        finally:
            torch.set_num_threads(previous)
        self.assertEqual(step.call_count, 300)
        self.assertFalse(torch.equal(model.head.weight, before))
        self.assertEqual(next(model.parameters()).device.type, "cpu")

    def test_description_requires_eval_and_refuses_unsafe_strings_and_mac(self):
        with self.assertRaisesRegex(Exception, "eval"):
            cases.describe_model(self.cfg, self.model.to_graph(), self.tuned, self.manifest, [])
        self.cfg["model"]["name"] = "bad!!!name"
        with self.assertRaisesRegex(Exception, "name"):
            cases.describe_model(self.cfg, self.model.to_graph(), self.tuned, self.manifest, [self.evaluation])
        self.cfg["model"]["name"] = "Tiny"
        graph = [{"id": "head", "op": "conv2d", "in": ["input"], "cin": 1024, "cout": 1024, "k": 3, "act": "none"}]
        with self.assertRaisesRegex(Exception, "MAC"):
            cases.describe_model(self.cfg, graph, self.tuned, self.manifest, [self.evaluation])

    def test_model_and_parity_files_round_trip_through_both_readers(self):
        work = paths.Work(Path(self.tmp.name))
        run = work.run("tiny")
        run.mkdir(parents=True)
        stored, deployed = quantise(fold_bn(self.model), "F16")
        torch.save({"weights": deployed, "stored": stored, "config": self.cfg, "graph": self.model.to_graph()}, run / "deployed.pt")
        paths.atomic_write(run / "tune.json", json.dumps(self.tuned))
        np.savez(run / "ood.npz", mean=np.zeros(8, np.float32), std=np.ones(8, np.float32), ref=np.zeros((8, 8), np.float16))
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", run, cli.REPO, cli.KIT)
        inputs = [("synth-0", scenes()[0]["image"], 100.), ("declared-up", scenes()[1]["image"], 250.)]
        self.assertIsNone(cases.export_model(ctx, self.manifest, [self.evaluation], inputs))
        path = run / "export" / "tiny-1.0.0.safetensors"
        meta, desc, tensors = read_segmodel(path)
        from safetensors.numpy import load_file
        lib = load_file(str(path))
        self.assertEqual(set(tensors), set(lib))
        for name, arr in tensors.items():
            np.testing.assert_array_equal(arr, lib[name])
        from segmodel.export.reader import read_safetensors
        cases_meta, _, case_tensors, _ = read_safetensors(run / "export" / "parity-cases.safetensors")
        self.assertEqual(cases_meta["model_sha256"], meta["model_sha256"])
        self.assertEqual(len(json.loads(cases_meta["cases"])), 2)
        self.assertEqual(case_tensors["synth-0.labels"].dtype, np.int32)
        self.cfg["export"]["dtype"] = "I8"
        with self.assertRaisesRegex(SegmodelError, "tune"):
            cases.export_model(ctx, self.manifest, [self.evaluation], inputs)

    def test_four_head_model_exports_contract_1_with_its_named_outputs(self):
        torch.manual_seed(4)
        model = SegUNet(levels=1, base=4, convs=1, n_out=4).eval()
        work = paths.Work(Path(self.tmp.name))
        run = work.run("tiny")
        run.mkdir(parents=True)
        stored, deployed = quantise(fold_bn(model), "F16")
        torch.save({"weights": deployed, "stored": stored, "config": self.cfg, "graph": model.to_graph()}, run / "deployed.pt")
        paths.atomic_write(run / "tune.json", json.dumps(self.tuned))
        np.savez(run / "ood.npz", mean=np.zeros(8, np.float32), std=np.ones(8, np.float32), ref=np.zeros((8, 8), np.float16))
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", run, cli.REPO, cli.KIT)
        self.assertIsNone(cases.export_model(ctx, self.manifest, [self.evaluation], [("synth-0", scenes()[0]["image"], 100.)]))
        meta, desc, tensors = read_segmodel(run / "export" / "tiny-1.0.0.safetensors")
        self.assertEqual(meta["contract"], "1")
        self.assertEqual([(q["name"], q["channel"], q["act"]) for q in desc["graph"]["outputs"]],
                         [("foreground", 0, "sigmoid"), ("distance", 1, "sigmoid"), ("flow_y", 2, "none"), ("flow_x", 3, "none")])
        self.assertEqual(desc["postprocess"]["id"], "distance-watershed")
        self.assertEqual(tensors["head.weight"].shape, (4, 4, 1, 1))
        self.assertEqual(tensors["selftest.output"].shape, (1, 4, 32, 32))
        from segmodel.export.reader import read_safetensors
        _, _, case_tensors, _ = read_safetensors(run / "export" / "parity-cases.safetensors")
        h, w = scenes()[0]["image"].shape
        for name in ("synth-0.flow_y", "synth-0.flow_x"):   # flow parity: the cases keep the flow maps too
            self.assertEqual((case_tensors[name].dtype, case_tensors[name].shape), (np.float32, (h, w)))

    def test_flow_tracking_export_writes_its_six_parameters_in_order(self):
        self.cfg = config.load([], ["run.device=cpu", "model.id=tiny", "model.levels=1", "model.base_channels=4",
            "model.convs_per_level=1", "ood.feature=bott.conv0", "ood.window_px=64", "ood.n_reference=8",
            "ood.k=1", 'data.test_sets=["synth-test"]', "export.selftest_px=32", "model.heads=fg-dist-flow",
            "postprocess.id=flow-tracking", "postprocess.iters=150", "postprocess.min_sink_count=12",
            "postprocess.sink_dist_min=0.2"])
        torch.manual_seed(4)
        model = SegUNet(levels=1, base=4, convs=1, n_out=4).eval()
        desc = cases.describe_model(self.cfg, model.to_graph(), self.tuned, self.manifest, [self.evaluation])
        self.assertEqual(desc["postprocess"]["id"], "flow-tracking")
        self.assertEqual(list(desc["postprocess"]["params"].items()), [("fg_threshold", .5), ("h_min", .2),
            ("min_area_um2", .1), ("iters", 150), ("min_sink_count", 12), ("sink_dist_min", .2)])

    def test_known_answer_mac_per_pixel_includes_the_bottleneck_level(self):
        self.assertEqual(cases.mac_per_px(self.model.to_graph()), 548.)

    def test_cmd_export_missing_eval_is_a_named_refusal(self):
        work = paths.Work(Path(self.tmp.name))
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        with self.assertRaisesRegex(SegmodelError, "eval"):
            cases.cmd_export(ctx)
        self.assertFalse((ctx.run_dir / "export").exists())

    def test_trained_fixture_description_and_citation_agree(self):
        desc = cases.describe(cases.FIXTURES[0], self.model.to_graph(), .5, 1., 8, trained=True)
        self.assertIn("trained 300 steps", desc["description"])
        self.assertNotIn("seeded initialisation", str(desc["citation"]))

    def test_fixture_source_respects_configured_and_explicit_work_dir(self):
        repo = Path(self.tmp.name)
        self.cfg["run"]["work_dir"] = "configured"
        source = load_registry()["insiliscope-viewer-module"]
        configured, explicit = repo / "configured", repo / "explicit"
        for root in (configured, explicit):
            paths.atomic_write(root / source.dest, "local unit module")
        generator = types.ModuleType("segmodel.synth.generate")
        generator.generate_scene = lambda *args, **kwargs: scenes()[0]
        with patch.dict("sys.modules", {"segmodel.synth.generate": generator}), \
                patch.object(cases.config, "load", return_value=self.cfg), patch.object(cases, "Bridge"), \
                patch("segmodel.bridge.IscBridge") as isc:
            self.assertEqual(len(cases._fixture_scenes(repo)), 8)
            self.assertEqual(isc.call_args.args, (configured / source.dest, source.sha256))
            self.assertEqual(len(cases._fixture_scenes(repo, work_dir=explicit)), 8)
            self.assertEqual(isc.call_args.args, (explicit / source.dest, source.sha256))

    def test_missing_node_names_download_and_import_bugs_are_not_hidden(self):
        repo = Path(self.tmp.name)
        source = load_registry()["insiliscope-viewer-module"]
        paths.atomic_write(repo / "temp" / "segmodel" / source.dest, "local unit module")
        with patch("shutil.which", return_value=None):
            with self.assertRaisesRegex(SegmodelError, "Node.*download"):
                cases._fixture_scenes(repo)
        broken_generator = types.ModuleType("segmodel.synth.generate")
        with patch.dict("sys.modules", {"segmodel.synth.generate": broken_generator}):
            with self.assertRaises(ImportError):
                cases._fixture_scenes(repo)
