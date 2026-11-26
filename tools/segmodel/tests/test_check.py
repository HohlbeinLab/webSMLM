"""`check` (spec §13.15) with the bridge contract and the Node parity test faked: order, command line, check.json,
the §13.4 messages and the [check] keys. The real run is test_smoke."""
import argparse
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from segmodel import check, cli, config, paths
from segmodel.bridge import BridgeError
from segmodel.log import SegmodelError

GOOD = {"abi": 20, "empty_T_max_dev": 0.0, "scene_sha256": "s", "pcg4d_parity": True, "failed": [], "ok": True}


class TestCheck(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name) / "repo"
        (self.repo / "tools" / "node_modules" / "playwright").mkdir(parents=True)
        self.work = paths.Work(Path(tmp.name) / "work")
        self.run_dir = self.work.run("20261126-1200-smoke")
        self.export = self.run_dir / "export"
        self.export.mkdir(parents=True)
        (self.export / "rod-bf-unet16-1.0.0.safetensors").write_bytes(b"m")
        (self.export / "parity-cases.safetensors").write_bytes(b"c")
        self.order, self.rows, self.code = [], [{"path": "cpu", "pass": True}], 0
        self.contract = dict(GOOD)
        for p in (mock.patch.object(check.shutil, "which", return_value="node"),
                  mock.patch.object(check.bridge, "contract_check", side_effect=self.fake_contract),
                  mock.patch.object(check.subprocess, "run", side_effect=self.fake_node)):
            p.start()
            self.addCleanup(p.stop)

    def fake_contract(self, work, sources):
        self.order.append("contract")
        self.assertIn("insiliscope-viewer-module", sources)
        if isinstance(self.contract, Exception):
            raise self.contract
        return self.contract

    def fake_node(self, argv, **kw):
        self.order.append("node")
        self.argv, self.kw = argv, kw
        out = Path(argv[argv.index("--json") + 1])
        if self.rows is not None:
            out.write_text(json.dumps({"pass": self.code == 0, "rows": self.rows}), encoding="utf-8")
        return subprocess.CompletedProcess(argv, self.code)

    def old_table(self):
        p = self.run_dir / "check.json"
        p.write_text(json.dumps({"pass": True, "rows": [{"path": "cpu", "pass": True, "old": True}]}), encoding="utf-8")
        return p

    def ctx(self, *sets, headless=False):
        cfg = config.load([], list(sets))
        return cli.Ctx(cfg, argparse.Namespace(headless=headless), self.work, self.run_dir.name, self.run_dir,
                       self.repo, cli.KIT)

    def fails(self, ctx):
        with self.assertRaises(SegmodelError) as e:
            check.cmd_check(ctx)
        return str(e.exception)

    def test_contract_first_then_the_parity_test_from_the_repo_root(self):
        self.assertIsNone(check.cmd_check(self.ctx()))
        self.assertEqual(self.order, ["contract", "node"])
        self.assertEqual(self.argv, ["node", str(self.repo / "tests" / "cpu" / "test-segmodel-parity.mjs"),
                                     "--model", str((self.export / "rod-bf-unet16-1.0.0.safetensors").resolve()),
                                     "--cases", str((self.export / "parity-cases.safetensors").resolve()),
                                     "--json", str((self.run_dir / "check.json").resolve())])
        self.assertEqual(self.kw["cwd"], self.repo)
        out = json.loads((self.run_dir / "check.json").read_text(encoding="utf-8"))
        self.assertEqual(out["contract"], GOOD)
        self.assertEqual(out["rows"], self.rows)

    def test_headless_from_the_config_or_the_flag_and_gpu_off(self):
        for ctx in (self.ctx("check.headless=true"), self.ctx(headless=True)):
            check.cmd_check(ctx)
            self.assertIn("--headless", self.argv)
            self.assertNotIn("--no-gpu", self.argv)
        check.cmd_check(self.ctx("check.gpu=off"))
        self.assertIn("--no-gpu", self.argv)
        self.assertNotIn("--headless", self.argv)

    def test_a_failed_contract_item_is_named_and_stops_check(self):
        self.contract = dict(GOOD, scene_sha256="x", failed=["scene_sha256"], ok=False)
        err = self.fails(self.ctx())
        self.assertTrue(err.startswith("segmodel check: the bridge contract failed: scene_sha256"), err)
        self.assertEqual(self.order, ["contract"])

    def test_a_failed_contract_replaces_an_older_table(self):
        p = self.old_table()
        self.contract = dict(GOOD, abi=19, failed=["abi"], ok=False)
        self.fails(self.ctx())
        self.assertEqual(json.loads(p.read_text(encoding="utf-8")),
                         {"pass": False, "contract": self.contract, "rows": []})

    def test_a_non_finite_contract_value_is_written_as_null(self):
        self.contract = dict(GOOD, empty_T_max_dev=float("nan"), failed=["empty_T_max_dev"], ok=False)
        self.fails(self.ctx())
        text = (self.run_dir / "check.json").read_text(encoding="utf-8")
        out = json.loads(text, parse_constant=lambda c: self.fail(f"{c} in check.json"))  # strict JSON, as the report
        self.assertIsNone(out["contract"]["empty_T_max_dev"])
        self.assertEqual(out["contract"]["failed"], ["empty_T_max_dev"])

    def test_a_bridge_that_cannot_start_is_a_contract_failure(self):
        p = self.old_table()
        self.contract = BridgeError("websmlm-bridge.mjs stopped unexpectedly (exit code 1): segPercentile() not found")
        err = self.fails(self.ctx())
        self.assertIn("bridge contract", err)
        self.assertIn("segPercentile()", err)
        self.assertEqual(self.order, ["contract"])
        self.assertFalse(p.exists())

    def test_a_parity_test_that_writes_no_table(self):
        p = self.old_table()
        self.rows = None
        err = self.fails(self.ctx())
        self.assertIn("the parity test wrote no table (exit code 0)", err)
        self.assertFalse(p.exists())

    def test_a_missing_export_leaves_no_older_table(self):
        p = self.old_table()
        (self.export / "parity-cases.safetensors").unlink()
        self.fails(self.ctx())
        self.assertFalse(p.exists())

    def test_a_failing_parity_test_fails_check_and_keeps_check_json(self):
        self.code, self.rows = 1, [{"path": "cpu", "pass": False}, {"path": "cpu", "pass": True}]
        err = self.fails(self.ctx())
        self.assertIn("1 of 2 parity rows failed", err)
        self.assertIn("check.json", err)
        out = json.loads((self.run_dir / "check.json").read_text(encoding="utf-8"))
        self.assertEqual((out["pass"], out["contract"]), (False, GOOD))

    def test_node_missing(self):
        with mock.patch.object(check.shutil, "which", return_value=None):
            self.assertEqual(self.fails(self.ctx()),
                             "segmodel check: needs Node.js 20+ — install it from nodejs.org, then rerun.")
        self.assertEqual(self.order, [])

    def test_test_tools_missing(self):
        (self.repo / "tools" / "node_modules" / "playwright").rmdir()
        self.assertEqual(self.fails(self.ctx()),
                         'segmodel check: needs the test tools — run "npm --prefix tools install".')
        self.assertEqual(self.order, [])

    def test_the_exported_file_is_needed(self):
        (self.export / "parity-cases.safetensors").unlink()
        err = self.fails(self.ctx())
        self.assertIn("parity-cases.safetensors", err)
        self.assertIn("run export", err)

    def test_the_model_file_follows_the_model_id_and_version(self):
        (self.export / "x-2.0.0.safetensors").write_bytes(b"m")
        check.cmd_check(self.ctx("model.id=x", "model.version=2.0.0"))
        self.assertEqual(self.argv[self.argv.index("--model") + 1],
                         str((self.export / "x-2.0.0.safetensors").resolve()))

    def test_gpu_on_needs_a_gpu_row(self):
        err = self.fails(self.ctx("check.gpu=on"))
        self.assertIn("no GPU row", err)
        self.rows = [{"path": "cpu", "pass": True}, {"path": "gpu", "pass": True}]
        self.assertIsNone(check.cmd_check(self.ctx("check.gpu=on")))


if __name__ == "__main__":
    unittest.main()
