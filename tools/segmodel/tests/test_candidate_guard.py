"""The owned writer APIs refuse the shipped run before opening or changing any of its files."""
import argparse
import tempfile
import unittest
from pathlib import Path

from segmodel import cli, config, paths
from segmodel.export import cases
from segmodel.eval import tune
from segmodel.log import SegmodelError
from segmodel.train import loop


class TestFrozenRun(unittest.TestCase):
    def test_frozen_run_is_rejected_before_all_owned_writers(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = paths.Work(Path(tmp))
            name = "20261127-0410-f-wgap0-s3"
            directory = work.run(name)
            directory.mkdir(parents=True)
            marker = directory / "sentinel"
            marker.write_bytes(b"frozen")
            cfg = config.load([], ["run.device=cpu", "model.levels=1", "model.base_channels=4"])
            ctx = cli.Ctx(cfg, argparse.Namespace(), work, name, directory, cli.REPO, cli.KIT)
            for call in (lambda: loop.run_training(ctx, [], []), lambda: tune.tune_model(ctx, [], []),
                         lambda: cases.export_model(ctx, {}, [], [])):
                with self.subTest(call=call), self.assertRaisesRegex(SegmodelError, "R_v1.*frozen"):
                    call()
                self.assertEqual(list(directory.iterdir()), [marker])
                self.assertEqual(marker.read_bytes(), b"frozen")


if __name__ == "__main__":
    unittest.main()
