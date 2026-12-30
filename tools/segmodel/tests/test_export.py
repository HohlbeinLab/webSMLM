"""Two-pass writer, pure-Python reader, quantisation (spec §3.1-§3.7, §13.11 step 3)."""
import copy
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
from segmodel.export import cases, writer
from segmodel.export.fold import fold_bn
from segmodel.train.model import SegUNet
from segmodel.log import SegmodelError
from segmodel.registry import load as load_registry
from tests.test_results import result as result_fixture
from tests.test_train import scenes

from segmodel.export.fold import quantise
from segmodel.export.graph import run_graph
from segmodel.export.reader import read_segmodel
from segmodel.export.selftest import make_selftest
from segmodel.export.writer import write_segmodel


def tiny_model():
    return {"schema": "webSMLM-segmodel/1", "id": "t", "name": "T", "version": "1.0.0"}


def tiny_tensors():
    return {"a.weight": np.ones((2, 1, 3, 3), np.float16), "a.bias": np.zeros(2, np.float32)}


def write_mismatched(directory, contract="1", schema="webSMLM-segmodel/2"):
    """A file framed by the writer's own helpers whose safetensors metadata says `contract` while its model JSON says
    `schema` (default: contract 1 over schema /2). Every hash is valid, so only the schema/contract check can refuse it."""
    entries, data = writer.layout(tiny_tensors())
    text = writer.dumps({**tiny_model(), "schema": schema, "tensors": entries})
    meta = {"format": "webSMLM-segmodel", "contract": contract, "model": text,
            "model_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "data_sha256": hashlib.sha256(data).hexdigest(), "producer": "test"}
    path = Path(directory) / "mismatch.safetensors"
    writer.write_atomic(path, writer.frame(meta, entries, data))
    return path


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

    def test_describe_model_contract_2_has_no_mac_cap_and_carries_frames_and_tiling(self):
        graph = [conv("bott.conv0", "input", 1024, 512), conv("head", "bott.conv0", 512, 2, 1, "none")]   # 4.7 M MAC/px
        with self.assertRaisesRegex(SegmodelError, "MAC"):
            cases.describe_model(self.cfg, graph, self.tuned, self.manifest, [self.evaluation])
        big = cases.describe_model(self.cfg, graph, self.tuned, self.manifest, [self.evaluation], contract=2)
        self.assertEqual(big["tiling"]["halo"], 1)               # one k=3 conv at level 0 (the head's k=1 adds nothing)
        one = cases.describe_model(self.cfg, self.model.to_graph(), self.tuned, self.manifest, [self.evaluation],
                                   created="2026-12-18T00:00:00Z")
        two = cases.describe_model(self.cfg, self.model.to_graph(), self.tuned, self.manifest, [self.evaluation],
                                   created="2026-12-18T00:00:00Z", contract=2, canonical_tile=64)
        self.assertEqual(two["schema"], "webSMLM-segmodel/2")
        self.assertEqual(two["tiling"], {"canonical_tile": 64, "halo": cases.receptive_halo(self.model.to_graph())})
        self.assertEqual(two["input"]["frames"], {"count": 1, "interval_s": None})
        self.assertEqual(two["input"]["pad"]["multiple"], 2 ** cases.graph_depth(self.model.to_graph()))
        rest = lambda d: {k: v for k, v in d.items() if k not in ("schema", "tiling", "input")}
        self.assertEqual(rest(two), rest(one))
        self.assertEqual(one["schema"], "webSMLM-segmodel/1")
        self.assertNotIn("tiling", one)

    def test_contract_2_ood_feature_must_be_a_conv2d(self):
        """The runtime's compile rule for contract 2; a contract-1 header keeps accepting any op."""
        tap = lambda op: [conv("c", "input", 1, 4), {"id": "bott.conv0", "in": ["c"], **op}, conv("up", "c", 4, 4), conv("head", "up", 4, 2, 1, "none")]
        for op in ({"op": "instance_norm", "act": "relu"}, {"op": "maxpool2d"}):
            with self.subTest(op=op["op"]), self.assertRaisesRegex(SegmodelError, f"bott.conv0.*{op['op']}"):
                cases.describe_model(self.cfg, tap(op), self.tuned, self.manifest, [self.evaluation], contract=2)
        one = cases.describe_model(self.cfg, tap({"op": "maxpool2d"}), self.tuned, self.manifest, [self.evaluation])
        self.assertEqual((one["schema"], one["ood"]["feature"]), ("webSMLM-segmodel/1", "bott.conv0"))
        two = cases.describe_model(self.cfg, self.model.to_graph(), self.tuned, self.manifest, [self.evaluation], contract=2)
        self.assertEqual(two["ood"]["feature"], "bott.conv0")

    def test_synth_config_hash_keeps_old_hashes_and_follows_the_stress_levers(self):
        def digest(cfg):
            return cases.describe_model(cfg, self.model.to_graph(), self.tuned, self.manifest,
                                        [self.evaluation])["training_data"]["sources"][0]["config_sha256"]
        before = "02a172689ae7ed5a84d9ab4c92c79292983534390ae23ee620ba03b3235ebd90"   # sections_sha256(default, ["synth"]) at HEAD
        self.assertEqual(config.sections_sha256(config.load([]), ["synth"]), before)
        self.assertEqual(digest(self.cfg), before)
        moved = copy.deepcopy(self.cfg)
        moved["synth.stress"]["shot_scale"] = 2.0
        self.assertNotEqual(digest(moved), before)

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


def conv(op_id, src, cin, cout, k=3, act="relu"):
    return {"id": op_id, "op": "conv2d", "in": [src], "cin": cin, "cout": cout, "k": k, "act": act}


class TestContract2Format(unittest.TestCase):
    def _model(self, schema):
        m = tiny_model()
        m["schema"] = schema
        return m

    def test_contract_follows_the_schema_string(self):
        for schema, contract in (("webSMLM-segmodel/1", "1"), ("webSMLM-segmodel/2", "2")):
            with tempfile.TemporaryDirectory() as d:
                path = write_segmodel(d, self._model(schema), tiny_tensors(), "test")
                self.assertEqual(read_segmodel(path)[0]["contract"], contract)

    def test_unknown_schema_is_refused_by_the_writer(self):
        for schema in ("webSMLM-segmodel/3", "webSMLM-segmodel/", "garbage"):
            with tempfile.TemporaryDirectory() as d, self.assertRaises(ValueError, msg=schema):
                write_segmodel(d, self._model(schema), tiny_tensors(), "test")

    def test_reader_refuses_a_schema_contract_mismatch_and_an_unknown_contract(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaisesRegex(ValueError, "contract"):
                read_segmodel(write_mismatched(d))
            with self.assertRaisesRegex(ValueError, "contract"):
                read_segmodel(write_mismatched(d, contract="3", schema="webSMLM-segmodel/3"))

    def test_frame_refuses_a_header_over_the_runtime_limit(self):
        self.assertEqual(writer.MAX_HEADER, 100_000_000)       # webSMLM.html ST_MAX_HEADER
        with patch.object(writer, "MAX_HEADER", 100):
            writer.frame({}, {}, b"")
            with self.assertRaisesRegex(ValueError, "header"):
                writer.frame({"k": "x" * 200}, {}, b"")

    def test_mac_cap_is_contract_one_only_and_unknown_ops_raise(self):
        big = [conv("a", "input", 1024, 1024)]
        with self.assertRaises(ValueError):
            cases.mac_per_px(big, 1)
        self.assertGreater(cases.mac_per_px(big, 2), 1e6)
        bogus = [{"id": "x", "op": "bogus", "in": ["input"]}]
        for contract in (1, 2):
            with self.assertRaises(ValueError):
                cases.mac_per_px(bogus, contract)
        for walk in (cases.graph_depth, cases.receptive_halo):
            with self.assertRaises(ValueError):
                walk(bogus)

    def test_mac_per_op_known_answers(self):
        pooled = [conv("c", "input", 1, 13, 1, "none"), {"id": "p", "op": "maxpool2d", "in": ["c"]},
                  {"id": "a", "op": "attn", "in": ["p"], "heads": 2, "window": 4},        # C = (13-1)/3 = 4, level 1
                  {"id": "n", "op": "instance_norm", "in": ["a"], "act": "relu"},
                  {"id": "s", "op": "add", "in": ["n", "a"], "act": "none"},
                  {"id": "m", "op": "mul", "in": ["s", "a"]}]
        self.assertEqual(cases.mac_per_px(pooled, 2), 13 + 2 * 4 * 16 / 4)               # conv + attn; norm/add/mul cost 0
        pooled[2]["window"] = 0                                                           # whole tile = 1024 tokens
        self.assertEqual(cases.mac_per_px(pooled, 2), 13 + 2 * 4 * 1024 / 4)
        temporal = [conv("q", "input", 1, 4, 1, "none"), conv("kvg", "input", 1, 9, 1, "none"),
                    {"id": "t", "op": "tattn", "in": ["q", "kvg"], "heads": 2, "radius": 1}]
        self.assertEqual(cases.mac_per_px(temporal, 2), 4 + 9 + 2 * 4 * 1 * 9)           # frames defaults to 1
        self.assertEqual(cases.mac_per_px(temporal, 2, frames=3), 4 + 9 + 2 * 4 * 3 * 9)

    def test_attn_input_must_be_3c_plus_1_channels_with_c_divisible_by_heads(self):
        for channels, heads in ((12, 1), (13, 3), (7, 4), (1, 1)):         # 12 is not 3C+1; C = 4 or 2 is not divisible; C = 0
            attn = [conv("c", "input", 1, channels, 1, "none"),
                    {"id": "a", "op": "attn", "in": ["c"], "heads": heads, "window": 0}]
            for walk in (cases.mac_per_px, cases.graph_depth, cases.receptive_halo):
                with self.subTest(channels=channels, heads=heads, walk=walk.__name__):
                    with self.assertRaisesRegex(ValueError, "'a'"):
                        walk(attn)
        good = [conv("c", "input", 1, 13, 1, "none"), {"id": "a", "op": "attn", "in": ["c"], "heads": 4, "window": 0}]
        self.assertEqual(cases._level_channels(good)["a"], (0, 4))

    def test_receptive_halo_of_a_two_level_graph(self):
        ops = [conv("a", "input", 1, 1), conv("b", "a", 1, 1), {"id": "p", "op": "maxpool2d", "in": ["b"]},
               conv("c", "p", 1, 1), conv("d", "c", 1, 1), {"id": "u", "op": "upsample2d", "in": ["d"], "mode": "nearest"},
               conv("e", "u", 1, 1)]
        self.assertEqual(cases.graph_depth(ops), 1)
        # convs: 1+1 (level 0) + 2·(1+1) (level 1) + 1 (level 0) = 7; the upsample to level 0 adds 2^0 = 1 (nearest) or
        # 2^1 = 2 (bilinear; also when the op records no mode); the pool adds nothing. 8 and 9 round up to a multiple of 2.
        self.assertEqual(cases.receptive_halo(ops), 8)
        ops[5]["mode"] = "bilinear"
        self.assertEqual(cases.receptive_halo(ops), 10)
        del ops[5]["mode"]
        self.assertEqual(cases.receptive_halo(ops), 10)
        self.assertEqual(cases.graph_depth([]), 0)
        # k = 1 convs add nothing; a concat keeps its first input's level
        flat = [conv("a", "input", 1, 2, 1), {"id": "k", "op": "concat", "in": ["a", "input"]}, conv("h", "k", 3, 1, 1)]
        self.assertEqual((cases.graph_depth(flat), cases.receptive_halo(flat)), (0, 0))

    def test_receptive_halo_of_the_kit_model_is_a_multiple_of_its_stride(self):
        for levels in (1, 2, 4):
            ops = SegUNet(levels=levels, base=4, convs=2).to_graph()
            self.assertEqual(cases.graph_depth(ops), levels)
            self.assertEqual(cases.receptive_halo(ops) % 2 ** levels, 0)
        # enc0 (1) + bott (2) + dec0 (1) + head (k=1: 0) = 4, plus the upsample to level 0: nearest 1 (5 -> 6), bilinear 2
        for mode, halo in (("nearest", 6), ("bilinear", 6)):
            self.assertEqual(cases.receptive_halo(SegUNet(levels=1, base=4, convs=1, upsample=mode).to_graph()), halo)

    def test_receptive_halo_bounds_the_measured_reach_of_kit_graphs(self):
        """The oracle: run_graph on SegUNet's graph with positive random weights and zero biases (so a one-pixel impulse
        survives every ReLU and max-pool and nothing else is non-zero), perturb one input pixel at every alignment modulo
        2^D and take the farthest output pixel that changes. The halo must cover it, be a multiple of the stride and not be
        absurdly loose (reach + 3·(2^D - 1) + 2^D)."""
        torch.manual_seed(0)
        size, out = 384, [{"from": "head", "channel": 0, "act": "none"}]
        for mode in ("nearest", "bilinear"):
            for depth in (1, 2, 3):
                for convs in (1, 2, 3):
                    with self.subTest(mode=mode, depth=depth, convs=convs):
                        ops = SegUNet(levels=depth, base=2, convs=convs, upsample=mode, batchnorm=False).to_graph()
                        weights = {o["id"]: ((torch.rand(o["cout"], o["cin"], o["k"], o["k"]) + .5) / o["cin"],
                                             torch.zeros(o["cout"])) for o in ops if o["op"] == "conv2d"}
                        run = lambda x: run_graph(ops, out, weights, x, "head")[0][0]
                        centre, reach = size // 2, 0
                        for phase in range(2 ** depth):
                            x = torch.zeros(1, 1, size, size)
                            x[..., centre + phase, centre + phase] = 1
                            ys, xs = torch.nonzero(run(x) != 0, as_tuple=True)
                            self.assertGreater(ys.numel(), 0)
                            reach = max(reach, int((ys - centre - phase).abs().max()), int((xs - centre - phase).abs().max()))
                        halo = cases.receptive_halo(ops)
                        self.assertGreaterEqual(halo, reach)
                        self.assertEqual(halo % 2 ** depth, 0)
                        self.assertLessEqual(halo, reach + 3 * (2 ** depth - 1) + 2 ** depth)

    def test_contract_one_header_is_unchanged(self):
        """describe() with the default contract rebuilds committed fixture A's model JSON byte for byte. The three values
        the fixture takes from its trained weights (fg_threshold, OOD threshold, n_reference) and its training_data (a hash
        of the training scenes) are read from the file; every other key and the key order come from describe()."""
        spec = cases.FIXTURES[0]
        path = cli.REPO / "tests" / "fixtures" / "segmodel" / f"{spec['id']}-{spec['version']}.safetensors"
        meta, fixture, _ = read_segmodel(path)
        ops = SegUNet(spec["levels"], spec["base"], spec["convs"], spec["upsample"], True, 1, len(spec["outputs"])).to_graph()
        self.assertEqual(ops, fixture["graph"]["ops"])
        desc = cases.describe(spec, ops, fixture["postprocess"]["params"]["fg_threshold"], fixture["ood"]["threshold"],
                              fixture["ood"]["n_reference"], trained=True)
        desc["training_data"] = fixture["training_data"]
        self.assertEqual(writer.dumps({**desc, "tensors": fixture["tensors"]}), meta["model"])
        self.assertEqual(desc["schema"], "webSMLM-segmodel/1")
        self.assertNotIn("tiling", desc)
        self.assertNotIn("frames", desc["input"])

    def test_describe_contract_2_adds_frames_tiling_and_the_graph_stride(self):
        spec = cases.FIXTURES[0]
        ops = SegUNet(spec["levels"], spec["base"], spec["convs"], spec["upsample"], True, 1, len(spec["outputs"])).to_graph()
        one = cases.describe(spec, ops, .5, 1., 8)
        two = cases.describe(spec, ops, .5, 1., 8, contract=2, canonical_tile=64)
        self.assertEqual(two["schema"], "webSMLM-segmodel/2")
        self.assertEqual(two["input"]["frames"], {"count": 1, "interval_s": None})
        self.assertEqual(two["input"]["pad"], {"multiple": 2 ** cases.graph_depth(ops), "mode": "reflect"})
        self.assertEqual(two["tiling"], {"canonical_tile": 64, "halo": cases.receptive_halo(ops)})
        self.assertEqual(cases.describe(spec, ops, .5, 1., 8, contract=2, canonical_tile=128, halo=12)["tiling"],
                         {"canonical_tile": 128, "halo": 12})
        keys = list(two)
        self.assertEqual(keys[keys.index("graph") + 1], "tiling")
        rest = lambda d: {k: v for k, v in d.items() if k not in ("schema", "input", "tiling")}
        self.assertEqual(rest(two), rest(one))
        self.assertEqual(two["input"]["normalisation"], one["input"]["normalisation"])

    def test_receptive_halo_covers_the_radius_of_tattn(self):
        """tattn reads tokens up to `radius` level-l pixels away, so it widens the halo like a conv does. The oracle: perturb one
        input pixel of either frame and take the farthest output pixel that moves."""
        frame = lambda op: {**op, "scope": "frame"}
        ops = [frame(conv("a", "input", 1, 2, 3, "none")), frame({"id": "p", "op": "maxpool2d", "in": ["a"]}),
               frame(conv("q", "p", 2, 2, 1, "none")), frame(conv("kvg", "p", 2, 5, 1, "none")),
               {"id": "t", "op": "tattn", "in": ["q", "kvg"], "heads": 1, "radius": 2},
               {"id": "u", "op": "upsample2d", "in": ["t"], "mode": "nearest"}, conv("head", "u", 2, 1, 1, "none")]
        halo = cases.receptive_halo(ops)
        self.assertEqual(halo, 6)                              # conv 1 + radius 2·2 + upsample 1 = 6, a multiple of 2
        torch.manual_seed(0)
        weights = {o["id"]: (torch.rand(o["cout"], o["cin"], o["k"], o["k"]) + .5, torch.zeros(o["cout"])) for o in ops if o["op"] == "conv2d"}
        weights["t"] = (torch.zeros(1, 2), None)
        run = lambda x: run_graph(ops, [{"from": "head", "channel": 0, "act": "none"}], weights, x, "a")[0][0]
        centre, still, reach = 16, run(torch.zeros(2, 1, 40, 40)), 0
        for tau in (0, 1):
            for phase in (0, 1):
                x = torch.zeros(2, 1, 40, 40)
                x[tau, 0, centre + phase, centre + phase] = 1
                ys, xs = torch.nonzero(run(x) != still, as_tuple=True)
                reach = max(reach, int((ys - centre - phase).abs().max()), int((xs - centre - phase).abs().max()))
        self.assertGreater(reach, 2)                           # beyond conv + upsample alone
        self.assertGreaterEqual(halo, reach)

    def test_describe_contract_2_takes_a_frame_count_with_its_interval(self):
        spec, ops = cases.FIXTURES[0], [conv("bott.conv1", "input", 1, 2, 1, "none")]
        clip = {"count": 3, "interval_s": {"min": .5, "max": 60.}}
        desc = cases.describe(spec, ops, .5, 1., 8, contract=2, canonical_tile=64, frames=clip)
        self.assertEqual(desc["input"]["frames"], clip)
        for bad in ({"count": 3, "interval_s": None}, {"count": 1, "interval_s": {"min": .5, "max": 60.}}, {"count": 0, "interval_s": None}):
            with self.subTest(frames=bad), self.assertRaisesRegex(ValueError, "frames"):
                cases.describe(spec, ops, .5, 1., 8, contract=2, canonical_tile=64, frames=bad)

    def test_contract_2_selftest_must_fit_the_canonical_tile(self):
        """Every device runs the self-test as one tile, so the runtime refuses a larger one; contract 1 has no such tile."""
        spec, ops = cases.FIXTURES[0], [conv("bott.conv1", "input", 1, 2, 1, "none")]
        weights = {"bott.conv1": (torch.ones(2, 1, 1, 1), torch.zeros(2))}
        bridge = types.SimpleNamespace(call=lambda name, img, *_: (0., 4095.) if name == "segPercentile" else img / np.float32(4095))
        spec = {**spec, "outputs": [{"name": "foreground", "from": "bott.conv1", "channel": 0, "act": "sigmoid"}]}
        one, two = (cases.describe(spec, ops, .5, 1., 8, contract=c, canonical_tile=64) for c in (1, 2))
        for frames in (1, 3):
            with self.subTest(frames=frames), self.assertRaisesRegex(SegmodelError, "96x96.*64"):
                make_selftest(two, weights, 96, 1, None, frames)                      # refused before any work: no bridge needed
            self.assertEqual(make_selftest(two, weights, 64, 1, bridge, frames)[0].shape, (frames, 1, 64, 64))   # the boundary
        self.assertEqual(make_selftest(one, weights, 96, 1, bridge)[0].shape, (1, 1, 96, 96))

    def test_make_selftest_runs_the_whole_clip_through_a_temporal_graph(self):
        frame = lambda op: {**op, "scope": "frame"}
        ops = [frame(conv("bott.conv1", "input", 1, 2, 3, "none")), frame(conv("q", "bott.conv1", 2, 2, 1, "none")),
               frame(conv("kvg", "bott.conv1", 2, 5, 1, "none")), {"id": "t", "op": "tattn", "in": ["q", "kvg"], "heads": 1, "radius": 1},
               conv("head", "t", 2, 1, 1, "none")]
        spec = {**cases.FIXTURES[0], "outputs": [{"name": "foreground", "from": "head", "channel": 0, "act": "sigmoid"}]}
        desc = cases.describe(spec, ops, .5, 1., 8, contract=2, canonical_tile=64, frames={"count": 3, "interval_s": {"min": .5, "max": 60.}})
        torch.manual_seed(3)
        weights = {o["id"]: (torch.randn(o["cout"], o["cin"], o["k"], o["k"]), torch.randn(o["cout"])) for o in ops if o["op"] == "conv2d"}
        weights["t"] = (torch.randn(1, 3), None)
        bridge = types.SimpleNamespace(call=lambda name, img, *_: (0., 4095.) if name == "segPercentile" else img / np.float32(4095))
        x, y = make_selftest(desc, weights, 32, 5, bridge, frames=3)
        self.assertEqual((x.shape, y.shape), ((3, 1, 32, 32), (1, 1, 32, 32)))
        run = lambda avail: run_graph(ops, desc["graph"]["outputs"], weights, torch.from_numpy(x), "bott.conv1", avail)[0][0].numpy()
        np.testing.assert_array_equal(y[0, 0], run([True] * 3))
        self.assertGreater(np.abs(y[0, 0] - run([False, False, True])).max(), 1e-3)       # the past frames do count

    def test_describe_contract_2_refuses_tiling_the_runtime_would_refuse(self):
        """spec 4.1: canonical_tile and halo are multiples of 2^D and canonical_tile >= 2*halo + 2^D (here D = 2, halo 28)."""
        spec = cases.FIXTURES[0]
        ops = SegUNet(spec["levels"], spec["base"], spec["convs"], spec["upsample"], True, 1, len(spec["outputs"])).to_graph()
        halo, stride = cases.receptive_halo(ops), 2 ** cases.graph_depth(ops)
        self.assertEqual((halo, stride), (28, 4))
        for tile, h, why in ((66, halo, "canonical_tile 66"), (64, 30, "halo 30"), (56, halo, "canonical_tile 56"),
                             (24, None, "canonical_tile 24")):
            with self.subTest(tile=tile, halo=h):
                with self.assertRaisesRegex(ValueError, why):
                    cases.describe(spec, ops, .5, 1., 8, contract=2, canonical_tile=tile, halo=h)
        exact = 2 * halo + stride                                              # the boundary is allowed
        self.assertEqual(cases.describe(spec, ops, .5, 1., 8, contract=2, canonical_tile=exact)["tiling"],
                         {"canonical_tile": exact, "halo": halo})
