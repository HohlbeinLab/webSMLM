"""Result schemas, prior-only agreement and deployed CPU evaluation (spec 13.13)."""
import argparse
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from segmodel import cli, config, paths
from segmodel.bridge import Bridge
from segmodel.registry import load as load_registry
from segmodel.eval import evaluate, metrics, results
from segmodel.export.fold import fold_bn, quantise
from segmodel.train.model import SegUNet


def records():
    y, x = np.mgrid[:32, :32]
    first = np.zeros((32, 32), np.int32)
    first[3:11, 3:13] = 1
    second = first.copy()
    second[20:28, 20:30] = 2
    return [(np.asarray(x + y * .3 + (lab > 0) * 20, np.float32), lab,
             {"image_id": str(i), "pixel_size_nm": 100., "labels_kind": "synthetic:true-footprint"})
            for i, lab in enumerate((first, second))]


class TestEval(unittest.TestCase):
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
        self.root = Path(self.tmp.name)
        self.cfg = config.load([], ["run.device=cpu", "model.id=tiny", "model.levels=1", "model.base_channels=4",
                                   "model.convs_per_level=1", "ood.feature=bott.conv0", "ood.window_px=64",
                                   "ood.n_reference=8", "ood.k=1", 'data.test_sets=["synth-test"]'])

    def test_two_image_accuracy_result_pools_counts_and_writes_masks(self):
        scenes = records()

        def predictor(image, meta):
            lab = scenes[int(meta["image_id"])][1]
            return {"labels": lab.copy() if meta["image_id"] == "0" else np.zeros_like(lab),
                    "score": .2 if meta["image_id"] == "0" else 2., "threshold": 1.}

        out = self.root / "score"
        result = evaluate.score_set(scenes, predictor, self.cfg, "model:tiny-1.0.0", "synth-test", out)
        self.assertTrue(set(results.REQUIRED) <= result.keys())
        self.assertEqual(result["kind"], "accuracy")
        self.assertAlmostEqual(result["pooled"]["mAP"], 1 / 3)
        self.assertAlmostEqual(result["per_image_mean"]["mAP"], .5)
        self.assertEqual(result["ood"]["flag_rate"], .5)
        self.assertEqual(len(result["images"]), 2)
        self.assertEqual(results.read(out / "metrics.json"), result)
        self.assertEqual(np.load(out / "masks" / "0.npy").dtype, np.int32)

    def test_agreement_keeps_plain_headline_and_fixes_prior_before_prediction(self):
        image, ref, meta = records()[0]
        meta["labels_kind"] = "algorithm:fiji-watershed-macro;area:50-500px"
        tight = np.zeros_like(ref)
        tight[4:10, 4:12] = 1
        self.cfg["synth"]["width_um"][0] = .6
        order = []
        prior = metrics.convention_k

        def convention(*args):
            order.append("prior")
            return prior(*args)

        def predictor(image, meta):
            order.append("prediction")
            return {"labels": tight, "score": .1, "threshold": 1.}

        with patch.object(metrics, "convention_k", side_effect=convention):
            result = evaluate.score_set([(image, ref, meta)], predictor, self.cfg, "model:tiny-1.0.0", "cas12a-targeting")
        self.assertEqual(order, ["prior", "prediction"])
        self.assertEqual(result["kind"], "agreement")
        self.assertEqual(result["agreement_matched"]["k"], 1)
        self.assertEqual(result["pooled"]["mAP"], 0.)
        self.assertGreater(result["agreement_matched"]["pooled"]["mAP"], .9)
        self.assertIn("diagnostic", result)

    def test_n2_uses_eight_seeded_cellfield_worlds_and_camera(self):
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        calls = []

        class Isc:
            def bf_world(self, spec):
                calls.append(spec)
                return np.linspace(.9, 1.1, 32 * 32).astype(np.float32).reshape(32, 32)

        class Web:
            def call(self, name, lam, offset, *args, **kwargs):
                self_name = name
                if self_name != "applySimCameraNoise":
                    raise AssertionError(name)
                return {}, lam + offset

        rendered = evaluate.render_n2(ctx, Isc(), Web())
        self.assertEqual(len(rendered), 8)
        self.assertEqual(sorted([s["pixel-nm"] for s in calls]), [65., 65., 100., 100., 130., 130., 160., 160.])
        self.assertEqual(len({s["seed"] for s in calls}), 8)
        self.assertTrue(all(0 <= s["seed"] < 2 ** 31 for s in calls))

    def test_n3_renders_four_at_each_true_scale_then_declares_wrong_scale(self):
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        drawn = []

        def generate(D, i, split, cfg, wb, ib, override=None):
            drawn.append(override["pixel_nm"])
            return {"image": records()[0][0], "labels": records()[0][1], "meta": {"pixel_nm": override["pixel_nm"]}}

        rendered = evaluate.render_n3(ctx, None, None, generate)
        self.assertEqual(drawn, [65.] * 4 + [160.] * 4)
        self.assertEqual([row[2]["pixel_size_nm"] for row in rendered], [520.] * 4 + [20.] * 4)

    def test_cpu_deployed_eval_writes_result_quantisation_and_ood_files(self):
        work = paths.Work(self.root)
        run = work.run("tiny")
        (run / "checkpoints").mkdir(parents=True)
        torch.manual_seed(2)
        model = SegUNet(levels=1, base=4, convs=1).eval()
        stored, deployed = quantise(fold_bn(model), "F16")
        torch.save({"weights": deployed, "stored": stored, "config": self.cfg, "graph": model.to_graph()}, run / "deployed.pt")
        torch.save({"model": model.state_dict(), "config": self.cfg}, run / "checkpoints" / "best.pt")
        tuned = {"post": {"fg_threshold": .5, "h_min": .2}, "ood": {**self.cfg["ood"], "threshold": 1.}}
        paths.atomic_write(run / "tune.json", json.dumps(tuned))
        np.savez(run / "ood.npz", mean=np.zeros(8, np.float32), std=np.ones(8, np.float32), ref=np.zeros((8, 8), np.float16))
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", run, cli.REPO, cli.KIT)
        original = evaluate.Predictor.__call__
        with patch.object(evaluate.Predictor, "__call__", autospec=True, side_effect=original) as forward:
            self.assertIsNone(evaluate.run_eval(ctx, {"synth-test": records()}, {"N1": [], "N2": [], "N3": None}))
        self.assertEqual(forward.call_count, 4)
        output = results.read(run / "eval" / "model__tiny-1.0.0" / "synth-test" / "metrics.json")
        self.assertIn("delta_mAP_synth_test", output["quantisation"])
        ood = json.loads((run / "eval" / "ood.json").read_text(encoding="utf-8"))
        self.assertEqual(ood["classes"]["synth-test"]["n"], 2)
        self.assertEqual(ood["classes"]["N3"]["status"], "deferred")

    def test_unfolded_reference_calls_model_instead_of_deployed_weights(self):
        work = paths.Work(self.root)
        run = work.run("tiny")
        run.mkdir(parents=True)
        model = SegUNet(levels=1, base=4, convs=1).eval()
        with torch.no_grad():
            model.head.weight.zero_()
            model.head.bias.fill_(10.)
        stored, deployed = quantise(fold_bn(model), "F16")
        deployed["head"][1][:] = -10.
        torch.save({"weights": deployed, "stored": stored, "config": self.cfg, "graph": model.to_graph()}, run / "deployed.pt")
        paths.atomic_write(run / "tune.json", json.dumps({"post": {"fg_threshold": .5, "h_min": .2},
            "ood": {**self.cfg["ood"], "threshold": 1.}}))
        np.savez(run / "ood.npz", mean=np.zeros(8, np.float32), std=np.ones(8, np.float32), ref=np.zeros((8, 8), np.float16))
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", run, cli.REPO, cli.KIT)
        image, _, meta = records()[0]
        with Bridge() as bridge, patch.object(model, "forward", wraps=model.forward) as forward:
            graph = evaluate.Predictor(ctx, bridge)
            unfolded = evaluate.Predictor(ctx, bridge, model)
            self.assertLess(float(graph(image, meta)["fg"].max()), .01)
            self.assertGreater(float(unfolded(image, meta)["fg"].min()), .99)
            forward.assert_called_once()

    def test_synthetic_command_uses_current_hash_without_prepare_lookup(self):
        self.cfg["data"]["ood_negatives"] = []
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        paths.atomic_write(work.vendor / "insiliscope_module.js", "local unit module")
        with patch.dict("sys.modules", {"segmodel.prepare": None}), \
                patch.object(evaluate, "synthetic_records", return_value=records()) as synthetic, \
                patch.object(evaluate, "run_eval", return_value=None) as runner, \
                patch.object(evaluate, "Bridge"), patch.object(evaluate, "IscBridge") as isc, \
                patch.object(evaluate, "render_n2", return_value=[]), patch.object(evaluate, "render_n3", return_value=[]):
            self.assertIsNone(evaluate.cmd_eval(ctx))
        synthetic.assert_called_once_with(ctx, "test")
        self.assertEqual(set(runner.call_args.args[1]), {"synth-test"})
        self.assertEqual(isc.call_args.args[1], load_registry(cli.KIT / "datasets.toml")["insiliscope-viewer-module"].sha256)

    def test_eval_marker_reads_the_width_prior(self):
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        before = cli.reads_sha256(ctx, "eval")
        self.cfg["synth"]["width_um"][0] += .1
        self.assertNotEqual(before, cli.reads_sha256(ctx, "eval"))


if __name__ == "__main__":
    unittest.main()
