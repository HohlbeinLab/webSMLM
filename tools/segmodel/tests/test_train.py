"""CPU training, restart, loader and GPU fallback contracts using tiny local arrays."""
import argparse
import contextlib
import copy
import json
import io
import shutil
import signal
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch
import tifffile

from segmodel import cli, config, paths
from segmodel.train import loop
from segmodel.train.data import SynthCrops, worker_seed, make_loader, load_scene, scene_record, split_records
from segmodel.train.augment import geometry, intensity
from segmodel.train.model import SegUNet


class HardStop(BaseException):
    """A kill: no handler in run_training catches it, so nothing is saved after it."""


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
        cls.previous_threads = torch.get_num_threads()
        torch.set_num_threads(1)

    @classmethod
    def tearDownClass(cls):
        torch.set_num_threads(cls.previous_threads)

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
        timing = {"step_s", "mem_free_frac", "wait_s", "t", "train_started_t", "val_s", "ckpt_s",
                  "val_block_s", "idle_s", "peak_vram_mb", "other_vram_mb", "loader_workers"}
        return [{k: v for k, v in json.loads(row).items() if k not in timing}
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
        with self.assertRaisesRegex(Exception, r"\[train\] batch") as refused:
            self.train(ctx)
        self.assertIn("--set train.batch=2", str(refused.exception))
        self.assertEqual(config.load([ctx.run_dir / "config.toml"])["train"]["batch"], 2)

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

    def test_scale_bilinear_distance_has_no_antialias(self):
        ctx = self.ctx()
        cfg = copy.deepcopy(ctx.cfg)
        cfg["augment"].update(rot90_flip=False, scale_p=1., scale=[.5, .5])
        impulse = np.zeros((4, 4), np.float32)
        impulse[1, 1] = 1.
        _, lab, dist = geometry(np.random.default_rng(1), impulse, impulse.astype(np.int32), impulse, cfg)
        self.assertAlmostEqual(float(dist[1, 1]), .25)

    def test_scaled_labels_match_image_outside_half_intensity_ties(self):
        cfg = self.ctx().cfg
        label = np.zeros((64, 64), np.int32)
        label[20:40, 20:30] = 1
        for scale in (.85, 1.18):
            with self.subTest(scale=scale):
                cfg["augment"].update(rot90_flip=False, scale_p=1., scale=[scale, scale])
                image, lab, _ = geometry(np.random.default_rng(5), label.astype(np.float32), label,
                                         label.astype(np.float32), cfg)
                decisive = ~np.isclose(image, .5, atol=1e-6, rtol=0.)
                np.testing.assert_array_equal((lab > 0)[decisive], (image >= .5)[decisive])

    def test_keyboard_interrupt_during_update_restores_uncommitted_weights(self):
        ctx = self.ctx()

        def interrupted_update(model, *args, **kwargs):
            with torch.no_grad():
                model.head.weight.add_(123.)
            raise KeyboardInterrupt

        with patch.object(loop, "train_step", side_effect=interrupted_update):
            with self.assertRaises(SystemExit) as stopped:
                self.train(ctx)
        checkpoint = self.weights(ctx)
        self.assertEqual(stopped.exception.code, 130)
        self.assertEqual(checkpoint["step"], 0)
        self.assertEqual(checkpoint["sampler"]["next_index"], 0)
        self.assertLess(float(checkpoint["model"]["head.weight"].abs().max()), 1.)

    def test_ctrl_c_bridge_failure_saves_committed_step_and_retries_final_validation(self):
        ctx = self.ctx(**{"train.steps": 3})

        def interrupted_validation(*args):
            signal.raise_signal(signal.SIGINT)
            raise RuntimeError("websmlm-bridge stopped unexpectedly")

        with patch.object(loop, "validate", side_effect=interrupted_validation):
            with self.assertRaises(SystemExit) as stopped:
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(stopped.exception.code, 130)
        self.assertEqual(self.weights(ctx)["step"], 3)
        ctx.args.resume = True
        with patch.object(loop, "validate", return_value=.75) as validation:
            loop.run_training(ctx, scenes(), scenes())
        validation.assert_called_once()
        best = torch.load(ctx.run_dir / "checkpoints" / "best.pt", weights_only=False)
        self.assertEqual(best["step"], 3)
        self.assertEqual(self.semantic_log(ctx)[-1], {"step": 3, "val_mAP": .75})

    def test_ctrl_c_worker_startup_failure_saves_step_zero(self):
        ctx = self.ctx()

        class StartupFailure:
            def __iter__(self):
                signal.raise_signal(signal.SIGINT)
                raise RuntimeError("DataLoader worker exited unexpectedly")

        with patch.object(loop, "make_loader", return_value=StartupFailure()):
            with self.assertRaises(SystemExit) as stopped:
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(stopped.exception.code, 130)
        self.assertEqual(self.weights(ctx)["step"], 0)

    def test_train_marker_reads_validation_area(self):
        ctx = self.ctx()
        before = cli.reads_sha256(ctx, "train")
        ctx.cfg["tune"]["min_area_um2"] += .1
        self.assertNotEqual(before, cli.reads_sha256(ctx, "train"))

    def test_split_records_ignore_non_numeric_entries_and_name_missing_split(self):
        (self.root / "train" / "0").mkdir(parents=True)
        paths.atomic_write(self.root / "train" / "0" / "meta.json", '{"pixel_nm":100}')
        paths.atomic_write(self.root / "train" / "Thumbs.db", "ignored")
        paths.atomic_write(self.root / "train" / "1", "numeric file")
        (self.root / "train" / "notes").mkdir()
        self.assertEqual(len(split_records(self.root, "train")), 1)
        with self.assertRaisesRegex(Exception, "segmodel.*val"):
            split_records(self.root, "val")

    def test_invalid_data_is_refused_before_step_zero_checkpoint(self):
        for name, size in (("nocells", 16), ("toobig", 128)):
            with self.subTest(name=name):
                ctx = self.ctx(name, **{"train.crop_px": size})
                records = scenes()
                if name == "nocells":
                    for record in records:
                        record["labels"][:] = 0
                with self.assertRaisesRegex(Exception, "segmodel train"):
                    self.train_records(ctx, records)
                self.assertFalse((ctx.run_dir / "checkpoints" / "last.pt").exists())

    def train_records(self, ctx, records):
        with patch.object(loop, "validate", return_value=.25):
            return loop.run_training(ctx, records, records)

    def test_nonfinite_loss_is_a_named_error(self):
        ctx = self.ctx()
        with patch.object(loop, "train_step", return_value=(float("nan"), 0., 0.)):
            with self.assertRaisesRegex(Exception, "segmodel train:.*not finite.*step 1"):
                self.train(ctx)

    def test_flow_heads_train_on_flows_of_the_augmented_labels_and_log_a_flow_term(self):
        for heads, n_out in (("fg-dist", 2), ("fg-dist-flow", 4)):
            with self.subTest(heads=heads):
                ctx = self.ctx(heads, **{"model.heads": heads, "train.steps": 2, "train.eval_every": 2})
                seen, real = [], loop.flows_batch

                def flows(labels):
                    seen.append(labels)
                    return real(labels)

                with patch.object(loop, "flows_batch", side_effect=flows):
                    self.train(ctx)
                rows = [row for row in self.semantic_log(ctx) if "loss" in row]
                self.assertEqual(len(rows), 2)
                for row in rows:
                    self.assertEqual("flow" in row, n_out == 4)
                    self.assertTrue(all(np.isfinite(row[k]) for k in ("loss", "fg", "dist", "flow") if k in row))
                    if n_out == 4:
                        self.assertEqual(list(row)[:5], ["step", "loss", "fg", "dist", "flow"])
                        self.assertGreater(row["flow"], 0.)
                self.assertEqual(len(seen), 2 if n_out == 4 else 0)
                for labels in seen:   # the batch's augmented label crops, as fg and gap see them
                    self.assertEqual((labels.dtype, tuple(labels.shape)), (torch.int64, (2, 16, 16)))
                self.assertEqual(loop.load_checkpoint(ctx.run_dir / "checkpoints" / "last.pt", "cpu").head.out_channels, n_out)

    def test_candidate_audit_hashes_the_flow_targets(self):
        from segmodel.train import inputs
        self.assertIn("tools/segmodel/segmodel/train/flows.py", inputs.SOURCE_FILES)
        self.assertTrue(all((cli.REPO / name).is_file() for name in inputs.SOURCE_FILES))

    def test_resume_snapshot_hash_and_steps_before_checkpoint_are_refused(self):
        ctx = self.ctx(**{"train.steps": 3})
        self.train(ctx)
        checkpoint = self.weights(ctx)
        damaged = copy.deepcopy(checkpoint)
        damaged["config_sha256"] = "0" * 64
        torch.save(damaged, ctx.run_dir / "checkpoints" / "last.pt")
        ctx.args.resume = True
        with self.assertRaisesRegex(Exception, "configuration hash"):
            self.train(ctx)
        torch.save(checkpoint, ctx.run_dir / "checkpoints" / "last.pt")
        ctx.cfg["train"]["steps"] = 2
        with self.assertRaisesRegex(Exception, "steps.*precedes"):
            self.train(ctx)

    def test_best_checkpoint_follows_maximum_validation_score(self):
        ctx = self.ctx(**{"train.eval_every": 2})
        with patch.object(loop, "validate", side_effect=[.9, .2, .5]):
            loop.run_training(ctx, scenes(), scenes())
        best = torch.load(ctx.run_dir / "checkpoints" / "best.pt", weights_only=False)
        self.assertEqual(best["step"], 2)
        self.assertEqual(self.weights(ctx)["step"], 6)

    def test_explicit_cuda_without_cuda_is_refused(self):
        ctx = self.ctx(**{"run.device": "cuda"})
        with patch.object(torch.cuda, "is_available", return_value=False):
            with self.assertRaisesRegex(Exception, "CUDA is unavailable"):
                self.train(ctx)

    def test_oom_at_batch_four_lowers_crop_and_logs_effective_values(self):
        ctx = self.ctx(**{"train.batch": 4, "train.crop_px": 256, "train.steps": 3})
        records = [{**s, **{key: np.tile(s[key], (4, 4)) for key in ("image", "labels", "dist")}} for s in scenes()]
        original, calls = loop.train_step, 0

        def fail_once(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise torch.cuda.OutOfMemoryError("injected crop fallback")
            return original(*args, **kwargs)

        output = io.StringIO()
        with patch.object(loop, "train_step", side_effect=fail_once), contextlib.redirect_stdout(output):
            self.train_records(ctx, records)
        self.assertEqual(self.weights(ctx)["effective"]["crop_px"], 192)
        self.assertIn("CUDA out of memory", output.getvalue())
        self.assertIn("effective batch=4, crop_px=192", output.getvalue())

    def test_oom_inside_scaler_step_rolls_back_partial_adamw_and_scaler_stage(self):
        original_step = loop.train_step
        original_scaler = torch.amp.GradScaler
        contexts = []
        for name, partial in (("control", False), ("partial", True)):
            ctx = self.ctx(name, **{"train.steps": 3, "train.batch": 8})
            contexts.append(ctx)
            calls = 0

            def injected(model, optimiser, scaler, batch, device, amp_dtype, cfg):
                nonlocal calls
                calls += 1
                if calls == 2:
                    if not partial:
                        raise torch.cuda.OutOfMemoryError("before update")

                    def partial_update(*args, **kwargs):
                        parameter = optimiser.param_groups[0]["params"][0]
                        with torch.no_grad():
                            parameter.add_(123.)
                            optimiser.state[parameter]["exp_avg"].add_(55.)
                        raise torch.cuda.OutOfMemoryError("partially applied AdamW")

                    with patch.object(optimiser, "step", side_effect=partial_update):
                        return original_step(model, optimiser, scaler, batch, device, amp_dtype, cfg)
                return original_step(model, optimiser, scaler, batch, device, amp_dtype, cfg)

            with patch.object(torch.amp, "GradScaler", side_effect=lambda *a, **k: original_scaler("cpu", enabled=True)), \
                    patch.object(loop, "train_step", side_effect=injected):
                self.train(ctx)
        first, second = (self.weights(c) for c in contexts)
        for name, tensor in first["model"].items():
            self.assertTrue(torch.equal(tensor, second["model"][name]), name)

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
        model = SegUNet(levels=1, base=4, convs=1).train()
        before = copy.deepcopy(model.state_dict())
        score = loop.validate(model, scenes(), ctx.cfg)
        self.assertGreaterEqual(score, 0.)
        self.assertLessEqual(score, 1.)
        self.assertTrue(model.training)
        for name, value in before.items():
            self.assertTrue(torch.equal(value, model.state_dict()[name]), name)

    def test_speed_switch_defaults_preserve_training_layout_and_loader_cap(self):
        cfg = config.load([])
        self.assertEqual({k: cfg["train"][k] for k in
                          ("cudnn_benchmark", "channels_last", "compile", "loader_cap")},
                         {"cudnn_benchmark": False, "channels_last": False,
                          "compile": False, "loader_cap": 8})
        ctx = self.ctx(**{"train.steps": 1})
        original = loop.train_step

        def inspect(model, optimiser, scaler, batch, device, amp_dtype, cfg):
            self.assertFalse(torch.backends.cudnn.benchmark)
            weight = next(p for p in model.parameters() if p.ndim == 4)
            self.assertTrue(weight.is_contiguous())
            return original(model, optimiser, scaler, batch, device, amp_dtype, cfg)

        with patch.object(loop, "train_step", side_effect=inspect), patch.object(torch, "compile") as compile_:
            self.train(ctx)
        compile_.assert_not_called()

    def test_loader_cap_resolves_auto_and_explicit_workers(self):
        dataset = SynthCrops(scenes(), self.ctx().cfg)
        with patch("segmodel.train.data.os.cpu_count", return_value=24):
            for requested, cap, expected in [(-1, 12, 12), (17, 12, 12), (2, 12, 2), (-1, 8, 8)]:
                dataset.cfg["train"]["loader_cap"] = cap
                loader = make_loader(dataset, 2, 0, 2, requested, 0, "cpu")
                self.assertEqual(loader.num_workers, expected)

    def test_channels_last_and_compile_keep_checkpoint_names(self):
        ctx = self.ctx(**{"train.steps": 1, "train.channels_last": "true", "train.compile": "true",
                          "train.cudnn_benchmark": "true"})
        original = loop.train_step

        def inspect(model, optimiser, scaler, batch, device, amp_dtype, cfg):
            self.assertTrue(torch.backends.cudnn.benchmark)
            weight = next(p for p in model.parameters() if p.ndim == 4)
            self.assertTrue(weight.is_contiguous(memory_format=torch.channels_last))
            seen = []
            hook = model.register_forward_pre_hook(lambda module, args: seen.append(
                args[0].is_contiguous(memory_format=torch.channels_last)))
            try:
                result = original(model, optimiser, scaler, batch, device, amp_dtype, cfg)
            finally:
                hook.remove()
            self.assertEqual(seen, [True])
            return result

        with patch.object(torch, "compile", side_effect=lambda model: model) as compile_, \
                patch.object(loop, "train_step", side_effect=inspect):
            self.train(ctx)
        compile_.assert_called_once()
        self.assertTrue(all(not k.startswith("_orig_mod.") for k in self.weights(ctx)["model"]))

    def test_compile_failure_names_missing_backend_remedy(self):
        ctx = self.ctx(**{"train.steps": 1, "train.compile": "true"})
        with patch.object(torch, "compile", side_effect=ImportError("No module named triton")):
            with self.assertRaisesRegex(cli.SegmodelError, r"compile.*Triton.*compiler.*compile=false"):
                self.train(ctx)

    def test_async_validation_default_is_blocking(self):
        self.assertFalse(config.load([])["train"]["async_validation"])

    def test_async_validation_matches_blocking_rows_and_earliest_best(self):
        contexts = [self.ctx(name, **{"train.async_validation": str(async_).lower(),
                                     "train.eval_every": 2, "train.keep_last": 1})
                    for name, async_ in [("blocking", False), ("async", True)]]
        validations, snapshots = [], []
        for ctx in contexts:
            values = iter([.7, .7, .6])
            recorded = []
            def validate(snapshot, records, cfg):
                self.assertTrue(all(p.device.type == "cpu" for p in snapshot.parameters()))
                recorded.append(copy.deepcopy(snapshot.state_dict()))
                time.sleep(.03)
                return next(values)
            with patch.object(loop, "validate", side_effect=validate):
                loop.run_training(ctx, scenes(), scenes())
            validations.append([row for row in self.semantic_log(ctx) if "val_mAP" in row])
            snapshots.append(recorded)
            best = torch.load(ctx.run_dir / "checkpoints/best.pt", map_location="cpu", weights_only=False)
            self.assertEqual(best["step"], 2)
            self.assertEqual(best["best_val_mAP"], .7)
            pending = self.weights(ctx).get("validation_pending_step")
            self.assertTrue(pending is None or pending in {r["step"] for r in validations[-1]})
        self.assertEqual(validations[0], validations[1])
        for blocking, async_ in zip(*snapshots):
            for key in blocking:
                self.assertTrue(torch.equal(blocking[key], async_[key]), key)
        for k, tensor in self.weights(contexts[0])["model"].items():
            self.assertTrue(torch.equal(tensor, self.weights(contexts[1])["model"][k]), k)

    def test_async_worker_overlaps_updates_and_protects_snapshot_checkpoint(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.eval_every": 1,
                          "train.steps": 3, "train.keep_last": 1})
        updated = threading.Event()
        original, calls = loop.train_step, 0
        worker_threads = []
        def update(*args):
            nonlocal calls
            calls += 1
            if calls == 2:
                updated.set()
            return original(*args)
        def validate(snapshot, records, cfg):
            worker_threads.append(threading.current_thread())
            self.assertTrue(updated.wait(5), "training did not overlap validation")
            if len(worker_threads) == 1:
                ck = torch.load(ctx.run_dir / "checkpoints/step-000001.pt", map_location="cpu", weights_only=False)
                for k, v in snapshot.state_dict().items():
                    self.assertTrue(torch.equal(v, ck["model"][k]), k)
            return .5
        with patch.object(loop, "validate", side_effect=validate), patch.object(loop, "train_step", side_effect=update):
            loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(len(worker_threads), 3)
        self.assertEqual(len({id(t) for t in worker_threads}), 1)
        self.assertIsNot(worker_threads[0], threading.current_thread())
        self.assertFalse(worker_threads[0].is_alive())

    def test_async_stop_drains_validation_and_preserves_best_snapshot(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.eval_every": 2})
        original, calls = loop.train_step, 0
        release = threading.Event()
        def update(*args):
            nonlocal calls
            calls += 1
            if calls == 4:
                release.set()
                raise KeyboardInterrupt
            return original(*args)
        def validate(*args):
            self.assertTrue(release.wait(5))
            return .8
        with patch.object(loop, "train_step", side_effect=update), patch.object(loop, "validate", side_effect=validate):
            with self.assertRaises(SystemExit):
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(self.weights(ctx)["step"], 3)
        best = torch.load(ctx.run_dir / "checkpoints/best.pt", map_location="cpu", weights_only=False)
        self.assertEqual(best["step"], 2)
        self.assertEqual(best["best_val_mAP"], .8)

    def test_async_failed_validation_is_retried_on_resume(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.eval_every": 2, "train.steps": 2})
        with patch.object(loop, "validate", side_effect=RuntimeError("validator offline")):
            with self.assertRaisesRegex(cli.SegmodelError, "validation of step 2 failed: validator offline"):
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(self.weights(ctx)["validation_pending_step"], 2)
        rng_before = self.weights(ctx)["rng"]["torch"]
        ctx.args.resume = True
        with patch.object(loop, "validate", return_value=.75) as validate:
            loop.run_training(ctx, scenes(), scenes())
        validate.assert_called_once()
        self.assertTrue(torch.equal(self.weights(ctx)["rng"]["torch"], rng_before))
        self.assertEqual([r for r in self.semantic_log(ctx) if "val_mAP" in r], [{"step": 2, "val_mAP": .75}])
        self.assertEqual(torch.load(ctx.run_dir / "checkpoints/best.pt", map_location="cpu", weights_only=False)["step"], 2)

    def test_async_crash_drains_worker_and_resume_keeps_late_validation_row(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.eval_every": 2})
        original, calls = loop.train_step, 0
        release = threading.Event()
        def update(*args):
            nonlocal calls
            calls += 1
            if calls == 4:
                release.set()
                raise RuntimeError("injected update failure")
            return original(*args)
        def validate(*args):
            self.assertTrue(release.wait(5))
            return .8
        with patch.object(loop, "train_step", side_effect=update), patch.object(loop, "validate", side_effect=validate):
            with self.assertRaisesRegex(RuntimeError, "injected update failure"):
                loop.run_training(ctx, scenes(), scenes())
        rows = self.semantic_log(ctx)
        self.assertEqual(rows[-1], {"step": 2, "val_mAP": .8})
        self.assertEqual(self.weights(ctx)["step"], 3)
        ctx.args.resume = True
        with patch.object(loop, "validate", return_value=.6):
            loop.run_training(ctx, scenes(), scenes())
        self.assertEqual([r["step"] for r in self.semantic_log(ctx) if "val_mAP" in r], [2, 4, 6])
        self.assertFalse(any(t.name.startswith("segmodel-validation") for t in threading.enumerate()))

    @unittest.skipUnless(shutil.which("node"), "Node required by validation bridge")
    def test_async_real_deployed_validation_value_equals_blocking(self):
        # Pins parity of the validated value through the real fold/graph/Bridge path, not snapshot timing (two
        # training steps barely move the mAP); the snapshot is pinned by the two tests that compare weights per call.
        model = SegUNet(levels=1, base=4, convs=1, batchnorm=False)
        with torch.no_grad():
            for parameter in model.parameters():
                parameter.zero_()
            model.down[0][0].weight[0, 0, 1, 1] = 1.
            model.dec[0][0].weight[0, 0, 1, 1] = 1.
            model.head.weight[:, 0, 0, 0] = 20.
            model.head.bias.fill_(-10.)
        record = copy.deepcopy(scenes()[0])
        record["labels"][:] = 0
        record["labels"][16:48, 16:48] = 1
        record["image"] = (record["labels"] > 0).astype(np.float32)
        record["dist"] = record["image"].copy()
        record["meta"]["cell_count"] = 1
        scores = []
        for async_ in (False, True):
            ctx = self.ctx("real-" + str(async_), **{"train.async_validation": str(async_).lower(),
                           "model.batchnorm": "false", "train.steps": 2,
                           "train.eval_every": 1, "train.eval_subset": 1})
            with patch.object(loop, "model_for", side_effect=lambda cfg: copy.deepcopy(model)):
                loop.run_training(ctx, [record], [record])
            scores.append([r["val_mAP"] for r in self.semantic_log(ctx) if "val_mAP" in r])
        self.assertTrue(all(value > 0 for value in scores[0]))
        self.assertEqual(scores[0], scores[1])

    def test_resume_recovers_pending_older_snapshot_and_final_boundary_in_both_modes(self):
        for mode in (True, False):
            ctx = self.ctx("recover-" + str(mode), **{"train.async_validation": "true", "train.steps": 3,
                            "train.eval_every": 2, "train.keep_last": 1})
            reached_final = threading.Event()
            original, calls = loop.train_step, 0
            def update(*args):
                nonlocal calls
                calls += 1
                result = original(*args)
                if calls == 3:
                    reached_final.set()
                return result
            def failed(*args):
                self.assertTrue(reached_final.wait(5))
                raise RuntimeError("offline")
            with patch.object(loop, "train_step", side_effect=update), patch.object(loop, "validate", side_effect=failed):
                with self.assertRaisesRegex(Exception, "offline"):
                    loop.run_training(ctx, scenes(), scenes())
            self.assertEqual(self.weights(ctx)["step"], 3)
            self.assertEqual(self.weights(ctx)["validation_pending_step"], 2)
            self.assertTrue((ctx.run_dir / "checkpoints/step-000002.pt").is_file())
            ctx.args.resume = True
            ctx.cfg["train"]["async_validation"] = mode
            with patch.object(loop, "validate", side_effect=[.5, .8]) as validate:
                loop.run_training(ctx, scenes(), scenes())
            self.assertEqual(validate.call_count, 2)
            self.assertEqual([(r["step"], r["val_mAP"]) for r in self.semantic_log(ctx) if "val_mAP" in r],
                             [(2, .5), (3, .8)])
            best = torch.load(ctx.run_dir / "checkpoints/best.pt", map_location="cpu", weights_only=False)
            self.assertEqual(best["step"], 3)

    def test_resume_rebuilds_best_from_logged_result_after_hard_stop_window(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.steps": 4, "train.eval_every": 2})
        with patch.object(loop, "validate", side_effect=[.5, .8]):
            loop.run_training(ctx, scenes(), scenes())
        checkpoint = self.weights(ctx)
        checkpoint["best_val_mAP"] = .5
        checkpoint["validation_pending_step"] = 4
        torch.save(checkpoint, ctx.run_dir / "checkpoints/last.pt")
        # Durable state from the old emission window: row4 exists, last/best still reflect the previous best.
        paths.atomic_write(ctx.run_dir / "checkpoints/best.pt", (ctx.run_dir / "checkpoints/step-000002.pt").read_bytes())
        ctx.args.resume = True
        ctx.cfg["train"]["steps"] = 6
        with patch.object(loop, "validate", return_value=.7):
            loop.run_training(ctx, scenes(), scenes())
        best = torch.load(ctx.run_dir / "checkpoints/best.pt", map_location="cpu", weights_only=False)
        self.assertEqual(best["step"], 4)
        self.assertEqual(best["best_val_mAP"], .8)

    def test_hard_stop_in_each_commit_window_resumes_to_the_blocking_result(self):
        # steps 6, eval_every 2, validations .5/.8/.7: an uninterrupted blocking run logs (2,.5) (4,.8) (6,.7) and
        # keeps best.pt at step 4. A HardStop hits one write of step 4's commit or the save right after it; the
        # resume must reach the same result. Window: (name, file whose n-th write stops, n, validations left).
        # The val row is appended by emit, not atomic_write, so that window stops its json.dumps.
        async_windows = [("step-4 rewrite", "step-000004.pt", 2, [.8, .7]), ("best.pt copy", "best.pt", 2, [.8, .7]),
                         ("val row", None, 0, [.8, .7]), ("last.pt save", "last.pt", 4, [.7])]
        blocking_windows = [("val row", None, 0, [.8, .7]), ("step-4 save", "step-000004.pt", 1, [.8, .7]),
                            ("last.pt save", "last.pt", 3, [.8, .7]), ("best.pt copy", "best.pt", 2, [.7])]
        cases = ([(True, window, resume) for window in async_windows for resume in (True, False)]
                 + [(False, window, False) for window in blocking_windows])
        write, dumps = paths.atomic_write, loop.json.dumps
        for index, (async_, (window, file, nth, left), resume_async) in enumerate(cases):
            with self.subTest(async_=async_, window=window, resume_async=resume_async):
                ctx = self.ctx(f"stop{index}", **{"train.async_validation": str(async_).lower(),
                                                 "train.eval_every": 2, "train.num_workers": 0})
                seen = {}
                def stopping_write(path, data):
                    name = Path(path).name
                    seen[name] = seen.get(name, 0) + 1
                    if name == file and seen[name] == nth:
                        raise HardStop
                    return write(path, data)
                def stopping_dumps(value, *args, **kwargs):
                    if file is None and isinstance(value, dict) and value.get("step") == 4 and "val_mAP" in value:
                        raise HardStop
                    return dumps(value, *args, **kwargs)
                with patch.object(paths, "atomic_write", side_effect=stopping_write), \
                        patch.object(loop.json, "dumps", side_effect=stopping_dumps), \
                        patch.object(loop, "validate", side_effect=[.5, .8, .7]):
                    with self.assertRaises(HardStop):
                        loop.run_training(ctx, scenes(), scenes())
                ctx.args.resume = True
                ctx.cfg["train"]["async_validation"] = resume_async
                with patch.object(loop, "validate", side_effect=left) as validate:
                    loop.run_training(ctx, scenes(), scenes())
                self.assertEqual(validate.call_count, len(left))
                self.assertEqual([(r["step"], r["val_mAP"]) for r in self.semantic_log(ctx) if "val_mAP" in r],
                                 [(2, .5), (4, .8), (6, .7)])
                best = torch.load(ctx.run_dir / "checkpoints/best.pt", map_location="cpu", weights_only=False)
                self.assertEqual((best["step"], best["best_val_mAP"]), (4, .8))

    def test_failed_validation_message_keeps_one_prefix_and_the_worker_remedy(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.eval_every": 2, "train.steps": 2})
        failure = cli.SegmodelError("train", "no synthetic validation scenes", "run synth first")
        with patch.object(loop, "validate", side_effect=failure):
            with self.assertRaises(cli.SegmodelError) as raised:
                loop.run_training(ctx, scenes(), scenes())
        text = str(raised.exception)
        self.assertEqual(text.count("segmodel train:"), 1, text)
        self.assertIn("validation of step 2 failed: no synthetic validation scenes (run synth first)", text)

    def test_async_blocked_time_is_the_trainer_wait_not_the_validation_time(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.steps": 4, "train.eval_every": 2})
        reached = threading.Event()
        original, calls, validations = loop.train_step, 0, 0
        def update(*args):
            nonlocal calls
            calls += 1
            if calls == 3:
                time.sleep(.2)  # step 2's validation stays in flight at least this long
            result = original(*args)
            if calls == 4:
                reached.set()
            return result
        def validate(*args):
            nonlocal validations
            validations += 1
            if validations == 1:
                self.assertTrue(reached.wait(5))  # ends as the trainer reaches boundary 4: almost no wait
            else:
                time.sleep(.2)  # the final validation, which the trainer waits for in full
            return .5
        with patch.object(loop, "train_step", side_effect=update), patch.object(loop, "validate", side_effect=validate):
            loop.run_training(ctx, scenes(), scenes())
        first, final = [json.loads(row) for row in (ctx.run_dir / "train_log.jsonl").read_text(encoding="utf-8").splitlines()
                        if "val_mAP" in row]
        self.assertLess(first["val_block_s"], first["val_s"] / 2)
        self.assertGreater(final["val_block_s"], final["val_s"] / 2)

    def test_worker_failure_between_boundaries_retains_pending_checkpoint_with_keep_last_one(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.eval_every": 2, "train.keep_last": 1})
        release, failed = threading.Event(), threading.Event()
        original, calls = loop.train_step, 0
        def update(*args):
            nonlocal calls
            calls += 1
            result = original(*args)
            if calls == 3:
                release.set()
                self.assertTrue(failed.wait(5))
            return result
        def validate(*args):
            self.assertTrue(release.wait(5))
            failed.set()
            raise RuntimeError("offline")
        with patch.object(loop, "train_step", side_effect=update), patch.object(loop, "validate", side_effect=validate):
            with self.assertRaisesRegex(Exception, "offline"):
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(self.weights(ctx)["step"], 3)
        self.assertTrue((ctx.run_dir / "checkpoints/step-000002.pt").is_file())
        ctx.args.resume = True
        with patch.object(loop, "validate", return_value=.8):
            loop.run_training(ctx, scenes(), scenes())
        self.assertEqual([r["step"] for r in self.semantic_log(ctx) if "val_mAP" in r], [2, 4, 6])

    def test_ctrl_c_with_failed_validation_still_saves_and_exits_130(self):
        ctx = self.ctx(**{"train.async_validation": "true", "train.eval_every": 2})
        original, calls = loop.train_step, 0
        release = threading.Event()
        def update(*args):
            nonlocal calls
            calls += 1
            if calls == 4:
                release.set()
                raise KeyboardInterrupt
            return original(*args)
        def validate(*args):
            self.assertTrue(release.wait(5))
            raise RuntimeError("offline")
        with patch.object(loop, "train_step", side_effect=update), patch.object(loop, "validate", side_effect=validate):
            with self.assertRaises(SystemExit) as stopped:
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(stopped.exception.code, 130)
        self.assertEqual(self.weights(ctx)["step"], 3)
        self.assertEqual(self.weights(ctx)["validation_pending_step"], 2)

    def test_blocking_pending_final_checkpoint_resumes_as_async(self):
        ctx = self.ctx(**{"train.async_validation": "false", "train.steps": 2, "train.eval_every": 2})
        with patch.object(loop, "validate", side_effect=KeyboardInterrupt):
            with self.assertRaises(SystemExit):
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(self.weights(ctx)["step"], 2)
        ctx.args.resume = True
        ctx.cfg["train"]["async_validation"] = True
        with patch.object(loop, "validate", return_value=.75) as validate:
            loop.run_training(ctx, scenes(), scenes())
        validate.assert_called_once()
        self.assertEqual([(r["step"], r["val_mAP"]) for r in self.semantic_log(ctx) if "val_mAP" in r], [(2, .75)])

    def test_training_log_adds_finite_timing_without_cpu_cuda_queries(self):
        for async_ in (False, True):
            ctx = self.ctx(str(async_), **{"train.async_validation": str(async_).lower(),
                                          "train.steps": 2, "train.eval_every": 1})
            def validate(*args):
                time.sleep(.01)
                return .5
            with patch.object(loop, "validate", side_effect=validate), \
                    patch.object(torch.cuda, "mem_get_info", side_effect=AssertionError("CPU queried CUDA")), \
                    patch.object(torch.cuda, "max_memory_reserved", side_effect=AssertionError("CPU queried CUDA")), \
                    patch.object(torch.cuda, "reset_peak_memory_stats", side_effect=AssertionError("CPU reset CUDA")):
                loop.run_training(ctx, scenes(), scenes())
            rows = [json.loads(line, parse_constant=lambda value: self.fail(value)) for line in
                    (ctx.run_dir / "train_log.jsonl").read_text(encoding="utf-8").splitlines()]
            for row in rows:
                if "loss" in row:
                    self.assertEqual(list(row)[:9], ["step", "loss", "fg", "dist", "lr", "batch",
                                                     "crop_px", "step_s", "mem_free_frac"])
                    self.assertGreaterEqual(row["wait_s"], 0.)
                else:
                    self.assertEqual(list(row)[:2], ["step", "val_mAP"])
                    self.assertGreaterEqual(row["val_s"], .01)
                    self.assertGreaterEqual(row["val_block_s"], 0.)
                    if not async_:
                        self.assertEqual(row["val_block_s"], row["val_s"])
                    self.assertEqual(row["idle_s"], 0.)
                    self.assertGreaterEqual(row["ckpt_s"], 0.)
                    self.assertGreaterEqual(row["t"], row["train_started_t"])
                    self.assertEqual(row["loader_workers"], 2)
                    self.assertIsNone(row["peak_vram_mb"])
                    self.assertIsNone(row["other_vram_mb"])
            ck = self.weights(ctx)
            self.assertEqual(ck["train_started_t"], rows[-1]["train_started_t"])

    def test_resume_preserves_start_and_accounts_for_idle_time(self):
        for async_ in (False, True):
            ctx = self.ctx("idle-" + str(async_), **{"train.steps": 2, "train.eval_every": 1,
                                                    "train.async_validation": str(async_).lower()})
            self.train(ctx)
            ck = self.weights(ctx)
            self.assertIn("saved_t", set(ck))
            last_t = json.loads((ctx.run_dir / "train_log.jsonl").read_text(encoding="utf-8").splitlines()[-1])["t"]
            start = ck["train_started_t"]
            ctx.args.resume = True
            ctx.cfg["train"]["steps"] = 3
            with patch.object(loop.time, "time", return_value=max(ck["saved_t"], last_t) + 7200.):
                self.train(ctx)
            current = self.weights(ctx)
            self.assertEqual(current["train_started_t"], start)
            self.assertAlmostEqual(current["idle_s"], 7200.)

    def test_resuming_legacy_checkpoint_keeps_missing_wall_evidence_unavailable(self):
        ctx = self.ctx(**{"train.steps": 1, "train.eval_every": 1})
        self.train(ctx)
        ck = self.weights(ctx)
        for key in ("train_started_t", "saved_t", "idle_s"):
            ck.pop(key, None)
        torch.save(ck, ctx.run_dir / "checkpoints/last.pt")
        ctx.args.resume = True
        ctx.cfg["train"]["steps"] = 2
        self.train(ctx)
        last = json.loads((ctx.run_dir / "train_log.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        self.assertIsNone(last["train_started_t"])
        self.assertIsNone(last["idle_s"])

    def test_blocking_val_log_failure_does_not_commit_last_checkpoint(self):
        ctx = self.ctx(**{"train.steps": 2, "train.eval_every": 2})
        original = loop.json.dumps
        def dumps(value, *args, **kwargs):
            if isinstance(value, dict) and "val_mAP" in value:
                raise OSError("locked validation log")
            return original(value, *args, **kwargs)
        with patch.object(loop.json, "dumps", side_effect=dumps), patch.object(loop, "validate", return_value=.8):
            with self.assertRaisesRegex(OSError, "locked validation log"):
                loop.run_training(ctx, scenes(), scenes())
        self.assertEqual(self.weights(ctx)["step"], 0)

    def test_vram_evidence_uses_reserved_peak_and_other_processes(self):
        mib = 1024 ** 2
        with patch.object(torch.cuda, "max_memory_reserved", return_value=7 * mib), \
                patch.object(torch.cuda, "memory_reserved", return_value=5 * mib), \
                patch.object(torch.cuda, "mem_get_info", return_value=(8 * mib, 20 * mib)), \
                patch.object(torch.cuda, "reset_peak_memory_stats") as reset:
            self.assertEqual(loop.vram_evidence(True), {"peak_vram_mb": 7., "other_vram_mb": 7.})
        reset.assert_called_once()


if __name__ == "__main__":
    unittest.main()
