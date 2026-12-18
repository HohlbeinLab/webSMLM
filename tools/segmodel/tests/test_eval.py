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
from segmodel.eval import evaluate, metrics, pipeline, results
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
            def camera(self, lam, offset, offset_std, prnu, gain, read_noise, seed, cam, frame=0):
                return (lam / gain + offset).astype(np.float32)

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

    def test_four_head_deployed_model_reads_foreground_and_distance_by_name(self):
        work = paths.Work(self.root)
        run = work.run("tiny")
        run.mkdir(parents=True)
        model = SegUNet(levels=1, base=4, convs=1, n_out=4).eval()
        with torch.no_grad():
            model.head.weight.zero_()
            model.head.bias.copy_(torch.tensor([10., -10., 3., -3.]))
        stored, deployed = quantise(fold_bn(model), "F16")
        torch.save({"weights": deployed, "stored": stored, "config": self.cfg, "graph": model.to_graph()}, run / "deployed.pt")
        paths.atomic_write(run / "tune.json", json.dumps({"post": {"fg_threshold": .5, "h_min": .2},
            "ood": {**self.cfg["ood"], "threshold": 1.}}))
        np.savez(run / "ood.npz", mean=np.zeros(8, np.float32), std=np.ones(8, np.float32), ref=np.zeros((8, 8), np.float16))
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", run, cli.REPO, cli.KIT)
        image, _, meta = records()[0]
        with Bridge() as bridge:
            predictor = evaluate.Predictor(ctx, bridge)
            self.assertEqual([q["name"] for q in predictor.desc["graph"]["outputs"]],
                             ["foreground", "distance", "flow_y", "flow_x"])
            out = predictor(image, meta)
        self.assertGreater(float(out["fg"].min()), .99)
        self.assertLess(float(out["dist"].max()), .01)

    def test_finish_runs_the_post_processing_the_description_names(self):
        # Two discs whose flows (5 x the unit vector) point at their centres; the app's own functions through the bridge.
        y, x = np.mgrid[:20, :34].astype(np.float64)
        fg, dist, fy, fx = (np.zeros((20, 34), np.float32) for _ in range(4))
        for cy, cx in ((10, 9), (10, 24)):
            d = np.hypot(y - cy, x - cx)
            inside, n = d <= 6, np.maximum(d, 1)
            fg[inside], dist[inside] = 1, (1 - d / 6)[inside]
            fy[inside], fx[inside] = (-5 * (y - cy) / n)[inside], (-5 * (x - cx) / n)[inside]
        cfg = config.load([], ["model.heads=fg-dist-flow", "postprocess.id=flow-tracking", "model.levels=1",
                               "model.base_channels=4", "model.convs_per_level=1", "ood.feature=bott.conv0", "ood.k=1"])
        desc = pipeline.desc_for(cfg, SegUNet(levels=1, base=4, convs=1, n_out=4).to_graph())
        self.assertEqual(desc["postprocess"], {"id": "flow-tracking", "params": {"fg_threshold": .5, "h_min": .2,
            "min_area_um2": .1, "iters": 200, "min_sink_count": 10, "sink_dist_min": .1}})
        fm = {"maps": [fg, dist, fy, fx], "windows": [np.zeros(4)]}
        ood = {"mean": np.zeros(4, np.float32), "std": np.ones(4, np.float32), "ref": np.zeros((1, 4), np.float32)}
        with Bridge() as bridge:
            got = pipeline.finish(desc, fm, ood, 100., bridge)
            want = bridge.call("segPostFlowTracking", fg.ravel(), dist.ravel(), fy.ravel(), fx.ravel(), 34, 20,
                               {"fgThreshold": .5, "hMin": .2, "minAreaPx": got["min_area_px"], "iters": 200,
                                "minSinkCount": 10, "sinkDistMin": .1})
        self.assertEqual(got["n_cells"], 2)
        np.testing.assert_array_equal(got["labels"].ravel(), want)
        self.assertIs(got["flow_y"], fy)
        self.assertIs(got["flow_x"], fx)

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

    def test_mixed_pitch_nm_metrics_are_converted_per_image_and_pair(self):
        ref = np.zeros((40, 40), np.int32)
        ref[10:20, 5:35] = 1
        predictions, scenes = {}, []
        for i, (pitch, extra) in enumerate(((65., 1), (160., 3))):
            pred = np.zeros_like(ref)
            pred[10:20 + extra, 5:35] = 1
            predictions[str(i)] = pred
            scenes.append((np.zeros(ref.shape, np.float32), ref.copy(),
                           {"image_id": str(i), "pixel_size_nm": pitch, "labels_kind": "synthetic:true-footprint"}))
        out = self.root / "mixed"
        obj = evaluate.score_set(scenes, lambda x, m: {"labels": predictions[m["image_id"]], "score": 0., "threshold": 1.},
                                 self.cfg, "model:tiny", "synth-test", out)
        self.assertEqual(obj["boundary"]["hd95_px_median"], 2.)
        self.assertEqual(obj["boundary"]["hd95_nm_median"], 272.5)
        self.assertEqual(obj["boundary"]["hd95_nm_mean"], 272.5)
        self.assertEqual(obj["width"]["err_nm_median"], 272.5)
        self.assertEqual(obj["width"]["abs_err_nm_median"], 272.5)
        self.assertEqual(results.read(out / "metrics.json"), obj)

    def test_accuracy_label_allow_list_and_cas_only_convention(self):
        image, ref, meta = records()[0]
        for label, kind in (("human:blind", "accuracy"), ("synthetic:true-footprint", "accuracy"),
                            ("algorithm:other", "agreement"), ("unknown", "agreement"), ("human", "agreement"), (None, "agreement")):
            with self.subTest(label=label), patch.object(metrics, "convention_k") as prior, patch.object(metrics, "expand") as expansion:
                obj = evaluate.score_set([(image, ref, {**meta, "labels_kind": label})],
                    lambda x, m: {"labels": ref, "score": 0., "threshold": 1.}, self.cfg, "model:tiny", "other-test")
                self.assertEqual(obj["kind"], kind)
                self.assertNotIn("agreement_matched", obj)
                prior.assert_not_called()
                expansion.assert_not_called()

    def test_merged_foreground_is_lit_even_when_area_gate_removes_it(self):
        image, ref, meta = records()[0]
        raw = np.ones(ref.shape, np.int32)
        obj = evaluate.score_set([(image, ref, {**meta, "labels_kind": "algorithm:fiji-watershed-macro"})],
            lambda x, m: {"labels": raw, "score": 0., "threshold": 1.}, self.cfg, "model:tiny", "cas12a-targeting", self.root / "cas")
        self.assertEqual(obj["pooled"]["recall_50"], 0.)
        self.assertEqual(obj["diagnostic"]["unlit_ref_share"], 0.)
        self.assertEqual(obj["diagnostic"]["c5_tight_mAP"], 0.)
        self.assertEqual(results.read(self.root / "cas" / "metrics.json"), obj)

    def test_repeated_scoring_clears_stale_masks_once(self):
        scenes = records()
        out = self.root / "score"
        def predictor(image, meta):
            return {"labels": scenes[0][1], "score": 0., "threshold": 1.}
        evaluate.score_set(scenes, predictor, self.cfg, "model:tiny", "synth-test", out)
        fresh = [(image, lab, {**meta, "image_id": f"fresh-{i}"}) for i, (image, lab, meta) in enumerate(scenes)]
        paths.atomic_write(out / "masks" / "old" / "orphan.npy", b"stale")
        evaluate.score_set(fresh, predictor, self.cfg, "model:tiny", "synth-test", out)
        self.assertEqual({p.name for p in (out / "masks").iterdir()}, {"fresh-0.npy", "fresh-1.npy"})
        self.assertEqual([row["id"] for row in results.read(out / "metrics.json")["images"]], ["fresh-0", "fresh-1"])

    def test_n2_matches_generator_camera_meta_and_pixel_output(self):
        from segmodel.synth import generate, illum
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        transmission = np.linspace(.8, 1.2, 64, dtype=np.float32).reshape(8, 8)
        class Isc:
            def bf_world(self, spec):
                return transmission.copy()
        class Web:
            def camera(self, lam, offset, offset_std, prnu, gain, read_noise, seed, cam, frame=0):
                return (lam / gain + offset).astype(np.float32)
            def call(self, name, lam, offset, *args, **kwargs):
                return {}, lam + offset
        with patch.object(generate, "draw_camera", wraps=generate.draw_camera) as drawn:
            rendered = evaluate.render_n2(ctx, Isc(), Web())
            self.assertEqual(drawn.call_count, 8)
        for i, (image, _, meta) in enumerate(rendered):
            dataset_seed = self.cfg["synth"]["test_seed"]
            expected = {"camera": generate.draw_camera(dataset_seed, i, 0, self.cfg), "illumination": illum.draw(dataset_seed, i)}
            self.assertEqual(meta["camera"], expected["camera"])
            self.assertEqual(meta["illumination"], expected["illumination"])
            np.testing.assert_array_equal(image, generate.render_camera(transmission, expected, Web())[0])

    def test_n3_missing_modules_fail_instead_of_becoming_deferred(self):
        self.cfg["data"]["ood_negatives"] = []
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        for name in ("segmodel.synth.generate", "missing_generator_dependency"):
            with self.subTest(name=name), patch.object(evaluate, "synthetic_records", return_value=records()), \
                    patch.object(evaluate, "Bridge"), patch.object(evaluate, "IscBridge"), \
                    patch.object(evaluate, "render_n2", return_value=[]), \
                    patch.object(evaluate, "render_n3", side_effect=ModuleNotFoundError("missing dependency", name=name)), \
                    patch.object(evaluate, "run_eval") as runner:
                with self.assertRaises(ModuleNotFoundError):
                    evaluate.cmd_eval(ctx)
                runner.assert_not_called()

    def test_n2_redraws_clipped_cameras_and_keeps_illumination(self):
        from segmodel.synth import generate
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        class Isc:
            def bf_world(self, spec):
                return np.ones((8, 8), np.float32)
        calls = []
        def camera(D, i, a, cfg):
            return {"attempt": a, "scene": i}
        def render(transmission, meta, wb):
            calls.append((meta["camera"].copy(), meta["illumination"].copy()))
            a = meta["camera"]["attempt"]
            return np.full(transmission.shape, a, np.float32), .1 if a == 0 else self.cfg["synth"]["max_clip_frac"]
        with patch.object(generate, "draw_camera", side_effect=camera), patch.object(generate, "render_camera", side_effect=render):
            rendered = evaluate.render_n2(ctx, Isc(), None)
        self.assertEqual(len(calls), 16)
        for i, (image, _, meta) in enumerate(rendered):
            self.assertEqual(meta["attempts"]["camera"], 1)
            self.assertEqual(meta["camera"]["scene"], i)
            self.assertEqual(calls[2 * i][1], calls[2 * i + 1][1])
            np.testing.assert_array_equal(image, np.ones((8, 8), np.float32))
        with patch.object(generate, "draw_camera", side_effect=camera), \
                patch.object(generate, "render_camera", return_value=(np.ones((8, 8), np.float32), .1)) as render:
            with self.assertRaisesRegex(evaluate.log.SegmodelError, "N2.*clip"):
                evaluate.render_n2(ctx, Isc(), None)
        self.assertEqual(render.call_count, generate.CAMERA_REDRAWS + 1)

    def test_thresholds_follow_the_config_rule_including_its_value_cap(self):
        self.cfg["eval"]["thresholds"] = "0.50:0.005:0.995"  # exactly config.MAX_THRESHOLDS values
        values = evaluate.thresholds_for(self.cfg)
        self.assertEqual(len(values), config.MAX_THRESHOLDS)
        self.assertEqual((values[0], values[-1]), (.5, .995))

    def test_invalid_thresholds_refuse_before_prediction(self):
        for value in ("bad", "0.5:0:0.95", "0.5:-.1:.95", "0.5:.1:1.1", "nan:.05:.95", ".5:inf:.95",
                      "0.5:.004:.95", "0.5:1e-320:1"):  # 113 values over the cap; a count that overflows
            with self.subTest(value=value), patch.object(metrics, "image_metrics") as measured:
                self.cfg["eval"]["thresholds"] = value
                with self.assertRaises(evaluate.log.SegmodelError):
                    evaluate.score_set(records(), None, self.cfg, "model:tiny", "synth-test")
                measured.assert_not_called()

    def test_cas_scores_compute_tight_metrics_once(self):
        image, ref, meta = records()[0]
        with patch.object(metrics, "image_metrics", wraps=metrics.image_metrics) as measured:
            evaluate.score_set([(image, ref, {**meta, "labels_kind": "algorithm:fiji-watershed-macro"})],
                lambda x, m: {"labels": ref, "score": 0., "threshold": 1.}, self.cfg, "model:tiny", "cas12a-targeting")
        self.assertEqual(measured.call_count, 3)  # plain, convention-matched and tight reference

    def test_cas_scores_hand_the_tight_row_to_c5_and_keep_its_numbers(self):
        image, ref, meta = records()[0]
        scene = [(image, ref, {**meta, "labels_kind": "algorithm:fiji-watershed-macro"})]
        predictor = lambda x, m: {"labels": ref, "score": 0., "threshold": 1.}
        with patch.object(metrics, "cas12a_diagnostics", wraps=metrics.cas12a_diagnostics) as c5:
            obj = evaluate.score_set(scene, predictor, self.cfg, "model:tiny", "cas12a-targeting")
        args, kwargs = c5.call_args
        self.assertIn("tight_row", kwargs)
        recomputed = metrics.cas12a_diagnostics(*args, foreground=kwargs["foreground"])  # without the reused row
        self.assertEqual(obj["images"][0]["diagnostic"], recomputed)

    def test_feature_without_expected_relu_has_named_error(self):
        model = torch.nn.Sequential(torch.nn.Conv2d(1, 1, 3))
        model.conv = {"feature": model[0]}
        with self.assertRaisesRegex(evaluate.log.SegmodelError, "feature"):
            evaluate._feature_module(model, [{"id": "feature", "act": "relu"}], "feature")

    def test_cpu_device_fallback_and_tf32_configuration_without_cuda(self):
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        self.cfg["run"]["device"] = "cuda"
        with patch.object(torch.cuda, "is_available", return_value=False):
            with self.assertRaisesRegex(evaluate.log.SegmodelError, "CUDA is unavailable"):
                evaluate.Predictor(ctx, None)
        self.cfg["run"]["device"] = "auto"
        before = torch.backends.cuda.matmul.allow_tf32, torch.backends.cudnn.allow_tf32
        try:
            torch.backends.cuda.matmul.allow_tf32 = torch.backends.cudnn.allow_tf32 = True
            with patch.object(torch.cuda, "is_available", return_value=False):
                with self.assertRaisesRegex(evaluate.log.SegmodelError, "run tune first"):
                    evaluate.Predictor(ctx, None)
            self.assertFalse(torch.backends.cuda.matmul.allow_tf32)
            self.assertFalse(torch.backends.cudnn.allow_tf32)
        finally:
            torch.backends.cuda.matmul.allow_tf32, torch.backends.cudnn.allow_tf32 = before

    def test_empty_generated_controls_do_not_claim_prepared_images(self):
        self.cfg["data"]["test_sets"] = []
        work = paths.Work(self.root)
        ctx = cli.Ctx(self.cfg, argparse.Namespace(), work, "tiny", work.run("tiny"), cli.REPO, cli.KIT)
        with patch.object(evaluate, "Bridge"), patch.object(evaluate, "Predictor") as predictor, patch.object(evaluate.log, "skip") as skipped:
            predictor.return_value.threshold = 1.
            evaluate.run_eval(ctx, {}, {"N1": [], "N2": [], "N3": []})
        messages = {call.args[1].split(":")[0]: call.args[1] for call in skipped.call_args_list}
        self.assertIn("prepared", messages["N1"])
        self.assertNotIn("prepared", messages["N2"])
        self.assertNotIn("prepared", messages["N3"])


if __name__ == "__main__":
    unittest.main()
