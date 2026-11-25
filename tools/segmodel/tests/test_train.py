"""CPU training, restart, loader and GPU fallback contracts using tiny local arrays."""
import argparse
import copy
import json
import shutil
import signal
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch
import tifffile

from segmodel import cli, config, paths
from segmodel.train import loop
from segmodel.train.data import SynthCrops, worker_seed, make_loader, load_scene, scene_record
from segmodel.train.augment import geometry, intensity
from segmodel.train.model import SegUNet


def scenes():
    yy, xx = np.mgrid[:64, :64]
    records = []
    for i in range(4):
        lab = np.zeros((64, 64), np.int32)
        lab[12:28, 8 + i:24 + i] = 1
        lab[35:51, 36:49] = 2
        records.append({"image": (xx + yy * .3 + (lab > 0) * 15).astype(np.float32),
                        "labels": lab, "dist": (lab > 0).astype(np.float32),
                        "meta": {"pixel_size_nm": 100., "cell_count": 2}})
    return records


class TestTrain(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        torch.set_num_threads(1)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def ctx(self, name="one", **changes):
        sets = ["run.device=cpu", "model.levels=1", "model.base_channels=4", "model.convs_per_level=1",
                "train.steps=6", "train.batch=2", "train.crop_px=16", "train.num_workers=2",
                "train.eval_every=3", "train.eval_subset=2", "train.warmup=2"]
        sets += [f"{k}={v}" for k, v in changes.items()]
        cfg = config.load([], sets)
        work = paths.Work(self.root)
        run = work.run(name)
        run.mkdir(parents=True, exist_ok=True)
        paths.atomic_write(run / "config.toml", config.dumps(cfg))
        return cli.Ctx(cfg, argparse.Namespace(resume=False), work, name, run, cli.REPO, cli.KIT)

    def train(self, ctx):
        with patch.object(loop, "validate", return_value=.25):
            return loop.run_training(ctx, scenes(), scenes())

    def weights(self, ctx):
        return torch.load(ctx.run_dir / "checkpoints" / "last.pt", weights_only=False, map_location="cpu")

    def semantic_log(self, ctx):
        return [{k: v for k, v in json.loads(row).items() if k not in ("step_s", "mem_free_frac")}
                for row in (ctx.run_dir / "train_log.jsonl").read_text(encoding="utf-8").splitlines()]

    def test_same_seed_same_log_and_weights(self):
        a, b = self.ctx("a"), self.ctx("b")
        self.assertIsNone(self.train(a))
        self.train(b)
        self.assertEqual(self.semantic_log(a), self.semantic_log(b))
        for key, value in self.weights(a)["model"].items():
            self.assertTrue(torch.equal(value, self.weights(b)["model"][key]), key)

    def test_six_steps_equal_interrupted_three_then_resume(self):
        a, b = self.ctx("a"), self.ctx("b")
        self.train(a)
        original = loop.train_step
        calls = 0

        def interrupt(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 4:
                raise KeyboardInterrupt
            return original(*args, **kwargs)

        with patch.object(loop, "train_step", side_effect=interrupt):
            with self.assertRaises(SystemExit) as stop:
                self.train(b)
        self.assertEqual(stop.exception.code, 130)
        saved = self.weights(b)
        self.assertEqual(saved["step"], 3)
        self.assertEqual(saved["sampler"]["next_index"], 6)
        b.args.resume = True
        self.train(b)
        for key, value in self.weights(a)["model"].items():
            self.assertTrue(torch.equal(value, self.weights(b)["model"][key]), key)
        self.assertEqual(self.semantic_log(a), self.semantic_log(b))
        self.assertEqual(self.weights(b)["resume_count"], 1)

    def test_refuse_fresh_train_over_checkpoints(self):
        ctx = self.ctx()
        self.train(ctx)
        before = (ctx.run_dir / "checkpoints" / "last.pt").read_bytes()
        with self.assertRaisesRegex(Exception, r"checkpoints.*--resume"):
            self.train(ctx)
        self.assertEqual(before, (ctx.run_dir / "checkpoints" / "last.pt").read_bytes())

    def test_ctrl_c_finishes_current_update_before_checkpoint(self):
        ctx = self.ctx(**{"train.steps": 1})
        original = loop.train_step

        def interrupt(*args, **kwargs):
            result = original(*args, **kwargs)
            signal.raise_signal(signal.SIGINT)
            return result

        with patch.object(loop, "train_step", side_effect=interrupt):
            with self.assertRaises(SystemExit) as stopped:
                self.train(ctx)
        self.assertEqual(stopped.exception.code, 130)
        self.assertEqual(self.weights(ctx)["step"], 1)

    def test_resume_only_steps_change_and_checks_own_configuration(self):
        ctx = self.ctx(**{"train.steps": 3})
        self.train(ctx)
        ck = self.weights(ctx)
        ctx.args.resume = True
        ctx.cfg["train"]["steps"] = 6
        self.train(ctx)
        now = self.weights(ctx)
        self.assertEqual(now["scheduler"]["start_step"], 3)
        self.assertEqual(now["scheduler"]["start_lr"], ck["effective"]["lr"])
        self.assertEqual(now["step"], 6)
        self.assertEqual(config.load([ctx.run_dir / "config.toml"])["train"]["steps"], 6)
        ctx.cfg["train"]["batch"] = 3
        paths.atomic_write(ctx.run_dir / "config.toml", config.dumps(ctx.cfg))
        with self.assertRaisesRegex(Exception, r"\[train\] batch"):
            self.train(ctx)

    def test_resume_discards_log_rows_beyond_checkpoint(self):
        ctx = self.ctx()
        self.train(ctx)
        with (ctx.run_dir / "train_log.jsonl").open("a", encoding="utf-8") as f:
            f.write('{"step": 7, "loss": 999}\n{"step":8')
        ctx.args.resume = True
        self.train(ctx)
        rows = self.semantic_log(ctx)
        self.assertTrue(all(r["step"] <= 6 for r in rows))
        self.assertEqual(len([r for r in rows if "loss" in r]), 6)

    def test_checkpoint_schema_copies_and_load_model(self):
        ctx = self.ctx()
        self.train(ctx)
        ck = self.weights(ctx)
        for key in ("model", "optimiser", "scheduler", "scaler", "rng", "step", "sampler", "effective",
                    "config_sha256", "resume_count"):
            self.assertIn(key, ck)
        self.assertEqual(set(ck["rng"]), {"python", "numpy", "torch", "cuda"})
        self.assertEqual(ck["config_sha256"], loop.configuration_hash(ctx.cfg))
        self.assertFalse((ctx.run_dir / "checkpoints" / "best.pt").is_symlink())
        loaded = loop.load_checkpoint(ctx.run_dir / "checkpoints" / "last.pt", "cpu")
        self.assertIsInstance(loaded, SegUNet)
        self.assertFalse(loaded.training)

    def test_injected_oom_halves_batch_and_lr_records_retry(self):
        ctx = self.ctx(**{"train.batch": 8})
        original, calls = loop.train_step, 0

        def fail_once(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise torch.cuda.OutOfMemoryError("injected")
            return original(*args, **kwargs)

        with patch.object(loop, "train_step", side_effect=fail_once):
            self.train(ctx)
        ck = self.weights(ctx)
        self.assertEqual(ck["effective"]["batch"], 4)
        self.assertEqual(ck["scheduler"]["batch_scale"], .5)
        rows = self.semantic_log(ctx)
        self.assertEqual([row["batch"] for row in rows if "loss" in row], [8, 4, 4, 4, 4, 4])

    def test_failed_forward_does_not_commit_bn_statistics(self):
        ctx = self.ctx(**{"train.batch": 8})
        original, calls = loop.train_step, 0

        def fail_after_forward(model, optimiser, scaler, batch, device, amp_dtype, cfg):
            nonlocal calls
            calls += 1
            if calls == 2:
                model(batch[0].to(device))
                raise torch.cuda.OutOfMemoryError("after BN update")
            return original(model, optimiser, scaler, batch, device, amp_dtype, cfg)

        with patch.object(loop, "train_step", side_effect=fail_after_forward):
            self.train(ctx)
        self.assertTrue(all(int(value) == 6 for name, value in self.weights(ctx)["model"].items()
                            if name.endswith("num_batches_tracked")))

    def test_fallback_ladder_and_exhaustion(self):
        e = {"batch": 32, "crop_px": 256, "lr": .001}
        for expected in [(16, 256), (8, 256), (4, 256), (4, 192), (4, 128)]:
            e = loop.lower_memory(e)
            self.assertEqual((e["batch"], e["crop_px"]), expected)
        self.assertAlmostEqual(e["lr"], .000125)
        with self.assertRaisesRegex(Exception, "128"):
            loop.lower_memory(e)

    def test_spill_rule_exact_line_and_warmup(self):
        history = {i: .1 for i in range(2, 11)}
        self.assertIsNone(loop.spill_message(50, .5, .04, history))
        self.assertIsNone(loop.spill_message(51, .5, .05, history))
        self.assertEqual(loop.spill_message(51, .5, .04, history),
                         'GPU memory is spilling to system memory (step time ×5.0) — lower [train] batch, '
                         'or set "CUDA - Sysmem Fallback Policy" to "Prefer No Sysmem Fallback" in the NVIDIA Control Panel.')

    def test_worker_seeds_differ_per_worker_and_resume(self):
        self.assertEqual(len({worker_seed(1234, w, r) for w in range(2) for r in range(2)}), 4)

    def test_loader_two_workers_matches_direct_crops(self):
        ctx = self.ctx()
        dataset = SynthCrops(scenes(), ctx.cfg)
        loader = make_loader(dataset, 2, 0, 4, 2, 0, "cpu")
        try:
            got = next(iter(loader))
            for channel in range(3):
                expected = torch.stack([dataset[i][channel] for i in range(2)])
                self.assertTrue(torch.equal(got[channel], expected))
        finally:
            loop.close_loader(loader)

    def test_geometry_alignment_intensity_and_flips_preset(self):
        ctx = self.ctx()
        x = scenes()[0]["labels"].astype(np.float32)
        cfg = copy.deepcopy(ctx.cfg)
        cfg["augment"]["preset"] = "flips"
        a, lab, dist = geometry(np.random.default_rng(42), x, x.astype(np.int32), x, cfg)
        np.testing.assert_array_equal(a, lab)
        np.testing.assert_array_equal(a, dist)
        np.testing.assert_array_equal(intensity(np.random.default_rng(1), x, cfg), x)

    def test_scale_uses_nearest_labels_and_bilinear_distance(self):
        ctx = self.ctx()
        cfg = copy.deepcopy(ctx.cfg)
        cfg["augment"].update(rot90_flip=False, scale_p=1., scale=[.5, .5])
        impulse = np.zeros((4, 4), np.float32)
        impulse[1, 1] = 1.
        _, lab, dist = geometry(np.random.default_rng(1), impulse, impulse.astype(np.int32), impulse, cfg)
        self.assertFalse(lab.any())
        self.assertAlmostEqual(float(dist[1, 1]), .25)

    def test_command_selects_current_synth_hash_and_local_disk_scenes(self):
        ctx = self.ctx(**{"train.steps": 1})
        vendor = ctx.work.vendor / "insiliscope_module.js"
        paths.atomic_write(vendor, "local unit fixture")
        dataset = ctx.work.synth("tiny-fixture")
        paths.atomic_write(dataset / "manifest.json", "{}")
        for split in ("train", "val"):
            for i, scene in enumerate(scenes()):
                directory = dataset / split / str(i)
                directory.mkdir(parents=True)
                for key in ("image", "labels", "dist"):
                    tifffile.imwrite(directory / f"{key}.tif", scene[key])
                paths.atomic_write(directory / "meta.json", json.dumps(scene["meta"]))
        manifest = types.ModuleType("segmodel.synth.manifest")
        manifest.synth_hash = lambda cfg, module, sliced: "tiny-fixture"
        with patch.dict("sys.modules", {"segmodel.synth.manifest": manifest}), \
                patch.object(loop, "Bridge") as bridge, patch.object(loop, "validate", return_value=.25):
            bridge.return_value.__enter__.return_value.info = {"sliced_sha256": "local unit hash"}
            self.assertIsNone(loop.cmd_train(ctx))
        self.assertEqual(self.weights(ctx)["step"], 1)

    def test_disk_scene_adapter_reads_tiff_and_metadata(self):
        scene = scenes()[0]
        for key in ("image", "labels", "dist"):
            tifffile.imwrite(self.root / f"{key}.tif", scene[key])
        paths.atomic_write(self.root / "meta.json", json.dumps(scene["meta"]))
        got = load_scene(self.root)
        for key in ("image", "labels", "dist"):
            np.testing.assert_array_equal(got[key], scene[key])
        self.assertEqual(got["meta"]["pixel_size_nm"], 100.)

    def test_disk_loader_keeps_arrays_lazy_in_spawn_payload(self):
        ctx = self.ctx()
        scene = scenes()[0]
        for key in ("image", "labels", "dist"):
            tifffile.imwrite(self.root / f"{key}.tif", scene[key])
        paths.atomic_write(self.root / "meta.json", json.dumps(scene["meta"]))
        record = scene_record(self.root)
        self.assertNotIn("image", record)
        dataset = SynthCrops([record], ctx.cfg)
        self.assertNotIn("image", dataset.records[0])
        self.assertEqual(dataset[0][0].shape, (1, 16, 16))

    @unittest.skipUnless(shutil.which("node"), "Node required by the validation bridge")
    def test_validation_uses_fold_graph_and_bridge_pooled_map(self):
        ctx = self.ctx()
        model = SegUNet(levels=1, base=4, convs=1).eval()
        score = loop.validate(model, scenes(), ctx.cfg)
        self.assertGreaterEqual(score, 0.)
        self.assertLessEqual(score, 1.)


if __name__ == "__main__":
    unittest.main()
