"""[tune] workers: the spawned scene workers give the serial result bit for bit, and fail by name."""
import argparse
import json
import multiprocessing
import queue
import tempfile
import threading
import unittest
from pathlib import Path

import numpy as np
import torch

from segmodel import cli, config, paths
from segmodel.log import SegmodelError
from segmodel.eval import tune
from segmodel.train.model import SegUNet
from tests.test_train import scenes

OVERRIDES = ["run.device=cpu", "model.levels=1", "model.base_channels=4", "model.convs_per_level=1",
             "ood.feature=bott.conv0", "ood.window_px=64", "ood.n_reference=8", "ood.k=1",
             "tune.post_grid_fg=[0.4,0.5]", "tune.post_grid_h=[0.1,0.2]"]
WAIT_S = 300   # a hang fails the test instead of blocking the suite


def val_scenes(n):
    """n scenes that differ from each other, so the per-scene OOD scores pin the merge order."""
    out = []
    for i in range(n):
        s = scenes()[i % 4]
        s = {**s, "image": s["image"] + np.sin(np.mgrid[:64, :64][1] / (2 + i)).astype(np.float32) * (3 + 2 * i)}
        out.append(s)
    return out


def run_tune(work, name, workers, val):
    cfg = config.load([], OVERRIDES + [f"tune.workers={workers}"])
    run = work.run(name)
    (run / "checkpoints").mkdir(parents=True)
    torch.manual_seed(11)
    model = SegUNet(levels=1, base=4, convs=1).eval()
    torch.save({"config": cfg, "model": model.state_dict()}, run / "checkpoints" / "best.pt")
    ctx = cli.Ctx(cfg, argparse.Namespace(), work, name, run, cli.REPO, cli.KIT)
    box = {}

    def target():
        try:
            box["result"] = tune.tune_model(ctx, scenes() * 8, val)
        except BaseException as e:
            box["error"] = e

    t = threading.Thread(target=target, daemon=True)
    t.start()
    t.join(WAIT_S)
    if t.is_alive():
        raise AssertionError(f"tune_model with {workers} workers did not return within {WAIT_S} s")
    if "error" in box:
        raise box["error"]
    return run


class TestTuneWorkers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.previous_threads = torch.get_num_threads()
        torch.set_num_threads(1)

    @classmethod
    def tearDownClass(cls):
        torch.set_num_threads(cls.previous_threads)

    def test_default_is_serial_and_schema_refuses_zero(self):
        self.assertEqual(config.load([])["tune"]["workers"], 1)
        self.assertEqual(config.load([], ["tune.workers=3"])["tune"]["workers"], 3)
        with self.assertRaisesRegex(config.ConfigError, r"\[tune\] workers"):
            config.load([], ["tune.workers=0"])

    def test_three_workers_write_the_serial_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = paths.Work(Path(tmp))
            val = val_scenes(5)   # 3 workers own 2, 2 and 1 scenes
            serial = run_tune(work, "serial", 1, val)
            parallel = run_tune(work, "parallel", 3, val)
            self.assertEqual((serial / "tune.json").read_bytes(), (parallel / "tune.json").read_bytes())
            scores = json.loads((serial / "tune.json").read_text(encoding="utf-8"))["ood"]["calibration_scores"]
            self.assertEqual(len(set(scores)), 5)   # distinct, so a wrong merge order would show
            with np.load(serial / "ood.npz") as a, np.load(parallel / "ood.npz") as b:
                self.assertEqual(sorted(a.files), sorted(b.files))
                for key in a.files:
                    np.testing.assert_array_equal(a[key], b[key])
                    self.assertEqual(a[key].dtype, b[key].dtype)
            a = torch.load(serial / "deployed.pt", weights_only=False)
            b = torch.load(parallel / "deployed.pt", weights_only=False)
            self.assertEqual(a["graph"], b["graph"])
            for key in ("weights", "stored"):
                self.assertEqual(set(a[key]), set(b[key]))
                for name in a[key]:
                    x, y = a[key][name], b[key][name]   # weights: (w, b) pairs; stored: one array
                    for u, v in (zip(x, y) if isinstance(x, tuple) else [(x, y)]):
                        np.testing.assert_array_equal(u, v)
                        self.assertEqual(u.dtype, v.dtype)
            self.assertEqual((a["config"]["tune"].pop("workers"), b["config"]["tune"].pop("workers")), (1, 3))
            self.assertEqual(a["config"], b["config"])
            self.assertEqual(multiprocessing.active_children(), [])

    def test_worker_failure_is_named_and_leaves_no_children(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = paths.Work(Path(tmp))
            val = val_scenes(4)
            val[2] = {"dir": Path(tmp) / "no-such-scene", "meta": {"pixel_size_nm": 100.}}   # owned by worker 2
            with self.assertRaisesRegex(SegmodelError, r"segmodel tune: tune worker 2 failed: FileNotFoundError"):
                run_tune(work, "broken", 3, val)
            self.assertEqual(multiprocessing.active_children(), [])
            self.assertFalse((work.run("broken") / "tune.json").exists())

    def test_a_worker_that_exits_without_a_message_is_named(self):
        class Dead:
            exitcode = 3

            def is_alive(self):
                return False
        with self.assertRaisesRegex(SegmodelError, r"tune worker 0 stopped \(exit code 3\)"):
            tune._collect([Dead()], queue.Queue(), poll_s=.05)


if __name__ == "__main__":
    unittest.main()
