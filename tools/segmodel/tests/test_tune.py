"""Deployment gates, deterministic OOD selection and synthetic-val-only tuning."""
import copy
import argparse
import json
import types
import tempfile
import unittest
from collections import OrderedDict
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch
from torch import nn

from segmodel import cli, config, paths
from segmodel.log import SegmodelError
from segmodel.bridge import Bridge
from segmodel.eval import tune
from segmodel.eval.pipeline import desc_for
from segmodel.export.fold import check_modules, fold_bn, quantise
from segmodel.export.graph import run_graph, to_torch
from segmodel.export import cases, ood, proxy32
from segmodel.export.selftest import make_selftest, rod_scene
from segmodel.train.model import OUTPUT_NAMES, SegUNet, randomise_bn
from tests.test_train import scenes


class TestTune(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.previous_threads = torch.get_num_threads()
        torch.set_num_threads(1)

    @classmethod
    def tearDownClass(cls):
        torch.set_num_threads(cls.previous_threads)

    def test_refused_modules_name_the_offender_and_dropout_is_removed(self):
        offenders = [nn.ConvTranspose2d(1, 1, 3), nn.Conv2d(1, 1, 3, dilation=2),
                     nn.Upsample(scale_factor=2, mode="bilinear", align_corners=True),
                     nn.Conv2d(1, 1, 3, stride=2)]
        for module in offenders:
            with self.subTest(module=module):
                model = nn.Sequential(OrderedDict(offender=module))
                with self.assertRaisesRegex(SegmodelError, "unsupported module offender:"):
                    check_modules(model)
        model = nn.Sequential(nn.Dropout(.5), nn.Conv2d(1, 2, 3, padding=1))
        check_modules(model)
        self.assertIsInstance(model[0], nn.Identity)

    def test_overflow_uses_logger_and_keeps_only_that_weight_f32(self):
        weights = {"a": (np.full((1, 1, 1, 1), 7e4, np.float32), np.zeros(1, np.float32)),
                   "b": (np.ones((1, 1, 1, 1), np.float32), np.zeros(1, np.float32))}
        with patch("segmodel.export.fold.log.info") as info:
            stored, _ = quantise(weights, "F16")
        self.assertEqual(stored["a.weight"].dtype, np.float32)
        self.assertEqual(stored["b.weight"].dtype, np.float16)
        self.assertIn("a.weight", info.call_args.args[1])

    def test_proxy_all_ops_matches_torch_and_gate_refuses_perturbation(self):
        for mode in ("nearest", "bilinear"):
            torch.manual_seed(1)
            model = SegUNet(levels=1, base=4, convs=1, upsample=mode).eval()
            cfg = config.load([], ["model.levels=1", "model.base_channels=4", "model.convs_per_level=1",
                                   "ood.feature=bott.conv0"])
            desc = desc_for(cfg, model.to_graph())
            weights = fold_bn(model)
            x = np.random.default_rng(4).normal(size=(1, 1, 16, 20)).astype(np.float32)
            ref, _ = run_graph(model.to_graph(), desc["graph"]["outputs"], to_torch(weights), torch.from_numpy(x), "bott.conv0")
            got, _ = proxy32.forward(model.to_graph(), desc["graph"]["outputs"], weights, x, "bott.conv0")
            for a, b in zip(got, ref):
                np.testing.assert_allclose(a, b.numpy(), atol=1e-6, rtol=1e-6)
            result = proxy32.check(got, [a.numpy() for a in ref], 1e-4, 1e-3)
            self.assertLess(result["proxy_max_abs"], 1e-5)

    def test_proxy_weight_perturbations_exercise_max_and_p99_separately(self):
        ops = [{"id": "head", "op": "conv2d", "in": ["input"], "cin": 1, "cout": 1, "k": 1, "act": "none"}]
        outputs = [{"from": "head", "channel": 0, "act": "none"}]
        original = {"head": (np.zeros((1, 1, 1, 1), np.float32), np.zeros(1, np.float32))}
        for name, weight in (("max", 6e-5), ("p99", 4e-5)):
            with self.subTest(rule=name):
                x = np.ones((1, 1, 1, 1000), np.float32)
                if name == "max":
                    x[..., 1:] = 0
                expected, _ = run_graph(ops, outputs, to_torch(original), torch.from_numpy(x), "head")
                perturbed = copy.deepcopy(original)
                perturbed["head"][0].fill(weight)
                actual, _ = proxy32.forward(ops, outputs, perturbed, x, "head")
                error = np.abs(actual[0] - expected[0].numpy())
                if name == "max":
                    self.assertEqual(np.count_nonzero(error), 1)
                    self.assertGreater(float(error.max()), 1e-4 / 2)
                else:
                    self.assertTrue(np.all(error > 1e-4 / 3))
                    self.assertLessEqual(float(error.max()), 1e-4 / 2)
                with self.assertRaisesRegex(SegmodelError, "proxy"):
                    proxy32.check(actual, [a.numpy() for a in expected], 1e-4, 0.)

    def test_tune_marker_reads_all_export_gate_settings(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config.load([], ["run.device=cpu"])
            work = paths.Work(Path(tmp))
            ctx = cli.Ctx(cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
            before = cli.reads_sha256(ctx, "tune")
            for key, value in (("dtype", "I8"), ("selftest_px", 128), ("parity_atol", 5e-5), ("parity_rtol", 5e-4)):
                with self.subTest(key=key):
                    original_value = cfg["export"][key]
                    cfg["export"][key] = value
                    self.assertNotEqual(before, cli.reads_sha256(ctx, "tune"))
                    cfg["export"][key] = original_value

    def test_fold_default_on_four_random_256_inputs(self):
        torch.manual_seed(2)
        model = SegUNet().eval()
        randomise_bn(model, torch.Generator().manual_seed(3))
        graph, weights = model.to_graph(), to_torch(fold_bn(model))
        outputs = [{"from": "head", "channel": i, "act": "none"} for i in range(2)]
        for _ in range(4):
            x = torch.randn(1, 1, 256, 256)
            with torch.no_grad():
                ref = model(x)[0]
            got, _ = run_graph(graph, outputs, weights, x, "bott.conv1")
            self.assertLessEqual(float((torch.stack(got) - ref).abs().div(1 + ref.abs()).max()), 1e-5)

    def test_fold_check_small_running_variance_uses_double_without_mutating_inputs(self):
        torch.manual_seed(17)
        model = SegUNet().eval()
        with torch.no_grad():
            for name, conv in model.conv.items():
                conv.weight.mul_(8. if name == "head" else .25)
            for bn in model.bn.values():
                bn.running_var.fill_(.01)
                bn.running_mean.uniform_(-.1, .1)
            # Keep logits near zero as well as around magnitude 13, where accumulation error is exposed.
            model.head.bias.add_(torch.tensor([6.623009204864502, 7.230453014373779]))
        cfg = config.load([], ["run.device=cpu"])
        before = {key: value.clone() for key, value in model.state_dict().items()}
        folded = fold_bn(model)
        stored = copy.deepcopy(folded)
        with patch.object(tune, "run_graph", wraps=run_graph) as forward:
            self.assertLessEqual(tune.fold_check(model, cfg, folded), 1e-5)
        self.assertEqual(forward.call_count, 4)
        for call in forward.call_args_list:
            self.assertEqual(call.args[3].dtype, torch.float64)
            self.assertTrue(all(tensor.dtype == torch.float64 for pair in call.args[2].values() for tensor in pair))
        for key, value in model.state_dict().items():
            self.assertEqual(value.dtype, before[key].dtype)
            self.assertTrue(torch.equal(value, before[key]))
        for key in folded:
            for actual, original in zip(folded[key], stored[key]):
                np.testing.assert_array_equal(actual, original)
                self.assertEqual(actual.dtype, np.float32)

    def test_desc_for_and_fold_check_take_the_outputs_from_the_model(self):
        cfg = config.load([], ["run.device=cpu", "model.levels=1", "model.base_channels=4",
                               "model.convs_per_level=1", "ood.feature=bott.conv0"])
        for n_out, names in OUTPUT_NAMES.items():
            with self.subTest(n_out=n_out):
                torch.manual_seed(6)
                model = SegUNet(levels=1, base=4, convs=1, n_out=n_out).eval()
                randomise_bn(model, torch.Generator().manual_seed(7))
                outputs = desc_for(cfg, model.to_graph())["graph"]["outputs"]
                self.assertEqual([q["name"] for q in outputs], list(names))
                self.assertEqual([q["channel"] for q in outputs], list(range(n_out)))
                with patch.object(tune, "run_graph", wraps=run_graph) as forward:
                    self.assertLessEqual(tune.fold_check(model, cfg, fold_bn(model)), 1e-5)
                self.assertEqual([q["channel"] for q in forward.call_args.args[1]], list(range(n_out)))

    def test_fold_check_still_rejects_incorrect_folded_weights(self):
        torch.manual_seed(5)
        model = SegUNet(levels=1, base=4, convs=1).eval()
        cfg = config.load([], ["run.device=cpu", "ood.feature=bott.conv0"])
        folded = fold_bn(model)
        folded["head"][1][:] += .05
        with self.assertRaisesRegex(SegmodelError, "BN fold relative error"):
            tune.fold_check(model, cfg, folded)

    def test_farthest_point_seeded_and_standardised_over_candidates(self):
        candidates = np.array([[0., 0.], [1., 0.], [3., 0.], [7., 0.], [12., 0.]], np.float64)
        a = ood.reference(candidates, 3, 12, np.float16)
        b = ood.reference(candidates, 3, 12, np.float16)
        for name in ("mean", "std", "ref"):
            np.testing.assert_array_equal(a[name], b[name])
        np.testing.assert_allclose(a["mean"], [4.6, 0.], rtol=1e-6)
        self.assertGreater(float(a["std"][1]), 0.)
        self.assertEqual(a["ref"].dtype, np.float16)
        self.assertEqual(len(np.unique(a["ref"], axis=0)), 3)
        self.assertAlmostEqual(ood.threshold([.3, .9, .5], 1.1), .99)
        with self.assertRaisesRegex(Exception, "reference"):
            ood.reference(candidates, 6, 1)

    def test_tune_writes_deployed_grid_and_calibrates_every_val_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config.load([], ["run.device=cpu", "model.levels=1", "model.base_channels=4",
                                   "model.convs_per_level=1", "ood.feature=bott.conv0", "ood.window_px=64",
                                   "ood.n_reference=8", "ood.k=1", "tune.post_grid_fg=[0.4,0.5]",
                                   "tune.post_grid_h=[0.1,0.2]"])
            work = paths.Work(Path(tmp))
            run = work.run("tiny")
            (run / "checkpoints").mkdir(parents=True)
            torch.manual_seed(11)
            model = SegUNet(levels=1, base=4, convs=1).eval()
            torch.save({"config": cfg, "model": model.state_dict()}, run / "checkpoints" / "best.pt")
            ctx = cli.Ctx(cfg, argparse.Namespace(), work, "tiny", run, cli.REPO, cli.KIT)
            train = scenes() * 8
            val = scenes()[:2]
            val[0]["image"] += np.sin(np.mgrid[:64, :64][1] / 3).astype(np.float32) * 7
            self.assertIsNone(tune.tune_model(ctx, train, val))
            result = json.loads((run / "tune.json").read_text(encoding="utf-8"))
            self.assertEqual(len(result["post"]["grid"]), 4)
            self.assertEqual(result["ood"]["n_calibration"], 2)
            self.assertEqual(result["ood"]["n_reference"], 8)
            self.assertAlmostEqual(result["ood"]["threshold"], max(result["ood"]["calibration_scores"]) * 1.1)
            self.assertIn("proxy_p99_abs", result["quantisation"])
            deployed = torch.load(run / "deployed.pt", weights_only=False)
            self.assertEqual(set(deployed["weights"]), set(fold_bn(model)))
            with np.load(run / "ood.npz") as arrays:
                self.assertEqual(arrays["ref"].shape, (8, 8))
            old = (run / "tune.json").read_bytes()
            with self.assertRaisesRegex(SegmodelError, "4.*n_reference"):
                tune.tune_model(ctx, scenes(), val)
            self.assertEqual(old, (run / "tune.json").read_bytes())


class NormNet(nn.Module):
    """conv -> relu -> instance_norm -> relu -> 1x1 head: the smallest model with an instance_norm op (`op_module` as in fold_bn)."""
    def __init__(self):
        super().__init__()
        self.c1, self.norm = nn.Conv2d(1, 3, 3, padding=1), nn.InstanceNorm2d(3, affine=True, track_running_stats=False)
        self.head = nn.Conv2d(3, 2, 1)
        self.conv, self.bn, self.op_module = {"c1": self.c1, "head": self.head}, {}, {"n": self.norm}

    def to_graph(self):
        return [{"id": "c1", "op": "conv2d", "in": ["input"], "cin": 1, "cout": 3, "k": 3, "act": "relu"},
                {"id": "n", "op": "instance_norm", "in": ["c1"], "act": "relu"},
                {"id": "head", "op": "conv2d", "in": ["n"], "cin": 3, "cout": 2, "k": 1, "act": "none"}]

    def forward(self, x):
        return self.head(torch.relu(self.norm(torch.relu(self.c1(x)))))


class TestContract2Tools(unittest.TestCase):
    """Contract-2 additions to the fold/quantise/self-test tools; the ops' own executors are Task 2's."""

    def test_check_modules_accepts_only_the_instance_norm_the_runtime_implements(self):
        check_modules(nn.Sequential(nn.InstanceNorm2d(3, affine=True, track_running_stats=False, eps=1e-5)))
        for module in (nn.InstanceNorm2d(3), nn.InstanceNorm2d(3, affine=True, track_running_stats=True),
                       nn.InstanceNorm2d(3, affine=True, eps=1e-3), nn.InstanceNorm1d(3, affine=True)):
            with self.subTest(module=module):
                with self.assertRaisesRegex(SegmodelError, "unsupported module offender:"):
                    check_modules(nn.Sequential(OrderedDict(offender=module)))

    def _norm_model(self):
        torch.manual_seed(5)
        conv = nn.Conv2d(1, 3, 3, padding=1)
        norm = nn.InstanceNorm2d(3, affine=True, track_running_stats=False)
        temporal = nn.Module()
        temporal.bias_t = nn.Parameter(torch.randn(2, 3))
        with torch.no_grad():
            norm.weight.uniform_(.5, 1.5)
            norm.bias.normal_()
        ops = [{"id": "c", "op": "conv2d", "in": ["input"], "cin": 1, "cout": 3, "k": 3, "act": "relu"},
               {"id": "n", "op": "instance_norm", "in": ["c"], "act": "relu"},
               {"id": "s", "op": "add", "in": ["n", "c"], "act": "none"}, {"id": "m", "op": "mul", "in": ["s", "c"]},
               {"id": "a", "op": "attn", "in": ["m"], "heads": 1, "window": 0},
               {"id": "t", "op": "tattn", "in": ["a", "m"], "heads": 2, "radius": 1}]
        model = types.SimpleNamespace(to_graph=lambda: ops, conv={"c": conv}, bn={}, op_module={"n": norm, "t": temporal})
        return model, norm, temporal

    def test_fold_bn_passes_non_conv_tensors_through_and_quantise_keeps_them_f32(self):
        model, norm, temporal = self._norm_model()
        folded = fold_bn(model)
        self.assertEqual(set(folded), {"c", "n", "t"})            # add, mul and attn carry no tensors
        self.assertEqual(folded["c"][0].shape, (3, 1, 3, 3))
        want = {"n.weight": norm.weight, "n.bias": norm.bias, "t.bias_t": temporal.bias_t}
        for dtype in ("F16", "I8", "F32"):
            with self.subTest(dtype=dtype):
                stored, deployed = quantise(folded, dtype)
                self.assertEqual(stored["c.weight"].dtype, {"F16": np.float16, "I8": np.int8, "F32": np.float32}[dtype])
                self.assertEqual(set(stored) - {"c.weight", "c.bias", "c.weight_scale"}, set(want))
                for name, parameter in want.items():
                    self.assertEqual(stored[name].dtype, np.float32)
                    np.testing.assert_array_equal(stored[name], parameter.detach().numpy())
                np.testing.assert_array_equal(deployed["n"][0], norm.weight.detach().numpy())
                np.testing.assert_array_equal(deployed["n"][1], norm.bias.detach().numpy())
                np.testing.assert_array_equal(deployed["t"][0], temporal.bias_t.detach().numpy())
                self.assertIsNone(deployed["t"][1])

    def test_fold_bn_refuses_an_op_it_does_not_know(self):
        model = types.SimpleNamespace(to_graph=lambda: [{"id": "x", "op": "bogus", "in": ["input"]}], conv={}, bn={})
        with self.assertRaisesRegex(ValueError, "bogus"):
            fold_bn(model)

    def test_to_torch_takes_fold_bn_entries_and_deployed_pairs_alike(self):
        model, norm, temporal = self._norm_model()
        for name, weights in (("folded", fold_bn(model)), ("deployed", quantise(fold_bn(model), "F16")[1])):
            with self.subTest(weights=name):
                t = to_torch(weights)
                self.assertEqual({k: len(v) for k, v in t.items()}, {"c": 2, "n": 2, "t": 2})
                torch.testing.assert_close(t["n"][0], norm.weight.detach())
                torch.testing.assert_close(t["n"][1], norm.bias.detach())
                torch.testing.assert_close(t["t"][0], temporal.bias_t.detach())
                self.assertIsNone(t["t"][1])

    def test_fold_check_runs_a_graph_with_an_instance_norm(self):
        torch.manual_seed(8)
        model = NormNet().eval()
        with torch.no_grad():
            model.norm.weight.uniform_(.5, 1.5)
            model.norm.bias.normal_()
        cfg = {"run": {"seed": 1}, "ood": {"feature": "n"}}
        self.assertLessEqual(tune.fold_check(model, cfg, fold_bn(model)), 1e-5)
        broken = fold_bn(model)
        broken["n"]["weight"] = broken["n"]["weight"] * 1.01          # a wrong gamma must be caught, not skipped
        with self.assertRaisesRegex(SegmodelError, "fold relative error"):
            tune.fold_check(model, cfg, broken)

    def test_make_selftest_stacks_frames_and_keeps_the_single_frame_pair(self):
        torch.manual_seed(6)
        model = SegUNet(2, 4, 2, "bilinear", True, 1, 2).eval()
        randomise_bn(model, torch.Generator().manual_seed(7))
        weights, desc = to_torch(fold_bn(model)), cases.describe(cases.FIXTURES[0], model.to_graph(), .5, 1., 8)
        norm = desc["input"]["normalisation"]
        with Bridge() as bridge:
            x1, y1 = make_selftest(desc, weights, 16, 5, bridge)
            img = rod_scene(16, 16, 5).ravel()                 # the pre-frames implementation, spelled out
            lo, hi = bridge.call("segPercentile", img, [norm["lo"], norm["hi"]])
            ref = bridge.call("segNormalise", img, float(lo), float(hi), norm).reshape(1, 1, 16, 16)
            x3, y3 = make_selftest(desc, weights, 16, 5, bridge, frames=3)
            last, y_last = make_selftest(desc, weights, 16, 7, bridge)
        np.testing.assert_array_equal(x1, ref.astype(np.float32))
        self.assertEqual((x1.shape, y1.shape, x1.dtype, y1.dtype), ((1, 1, 16, 16), (1, 2, 16, 16), np.float32, np.float32))
        self.assertEqual((x3.shape, y3.shape), ((3, 1, 16, 16), (1, 2, 16, 16)))
        np.testing.assert_array_equal(x3[0], x1[0])            # frame tau is scene seed+tau, each normalised alone
        np.testing.assert_array_equal(x3[2], last[0])
        self.assertFalse(np.array_equal(x3[0], x3[1]))
        np.testing.assert_array_equal(y3, y_last)              # the output is the current (last) frame's


if __name__ == "__main__":
    unittest.main()
