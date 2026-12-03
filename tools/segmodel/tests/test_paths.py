"""Names and paths (spec §13.4): the Windows rules hold on every OS."""
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from segmodel import paths
from segmodel.paths import PathRuleError


class TestSafeComponent(unittest.TestCase):
    def refused(self, name, rule):
        with self.assertRaises(PathRuleError) as cm:
            paths.safe_component(name)
        self.assertIn(rule, str(cm.exception))

    def test_reserved_characters(self):
        for c in '<>:"/\\|?*':
            with self.subTest(c=c):
                self.refused(f"a{c}b", "reserved character")

    def test_control_characters(self):
        for c in ("\x00", "\x07", "\x1f", "\x7f"):
            with self.subTest(c=repr(c)):
                self.refused(f"a{c}b", "control character")

    def test_trailing_dot_and_space(self):
        self.refused("name.", "trailing dot")
        self.refused("name ", "trailing space")

    def test_reserved_names_with_or_without_extension(self):
        for n in ("CON", "con.txt", "COM1", "LPT9.log", "nul", "Aux.tar.gz", "prn"):
            with self.subTest(n=n):
                self.refused(n, "reserved name")

    def test_component_length(self):
        self.assertEqual(paths.safe_component("a" * 64), "a" * 64)
        self.refused("a" * 65, "64 characters")

    def test_empty(self):
        self.refused("", "empty")

    def test_plain_names_pass(self):
        for n in ("CONSOLE", "com10", "LPT0", "model__rod-bf-unet16-1.0.0", "läuft", "a b"):
            with self.subTest(n=n):
                self.assertEqual(paths.safe_component(n), n)


class TestCheckLen(unittest.TestCase):
    def test_path_length(self):
        ok = Path("x" * 60, "y" * 60, "z" * 60, "w" * 57)  # 240 characters with the separators
        self.assertEqual(len(str(ok)), 240)
        self.assertEqual(paths.check_len(ok), ok)
        bad = Path("x" * 60, "y" * 60, "z" * 60, "w" * 58)
        with self.assertRaises(PathRuleError) as cm:
            paths.check_len(bad)
        self.assertIn("240 characters", str(cm.exception))

    def test_every_component_is_checked_but_not_the_anchor(self):
        base = Path(tempfile.gettempdir())
        self.assertEqual(paths.check_len(base / "runs" / "x"), base / "runs" / "x")
        with self.assertRaises(PathRuleError):
            paths.check_len(base / "runs" / "a|b")
        with self.assertRaises(PathRuleError):
            paths.check_len(base / ("a" * 65))


class TestNames(unittest.TestCase):
    def test_slug(self):
        cases = {"model:rod-bf-unet16-1.0.0": "model__rod-bf-unet16-1.0.0", "watershed:default": "watershed__default",
                 "watershed:tuned": "watershed__tuned", "omnipose:default": "omnipose__default",
                 "omnipose:tuned": "omnipose__tuned", "fiji-watershed": "fiji-watershed"}
        for method, want in cases.items():
            with self.subTest(method=method):
                self.assertEqual(paths.slug(method), want)
        with self.assertRaises(PathRuleError):
            paths.slug("model:a/b")

    def test_run_id(self):
        now = datetime(2026, 11, 24, 9, 5)
        self.assertEqual(paths.run_id("default", now), "20261124-0905-default")
        self.assertEqual(paths.run_id("p1-smoothl1-s1", now), "20261124-0905-p1-smoothl1-s1")
        self.assertEqual(paths.run_id("a" * 16, now), "20261124-0905-" + "a" * 16)
        with self.assertRaises(PathRuleError) as cm:
            paths.run_id("a" * 17, now)
        self.assertIn("16 characters", str(cm.exception))
        with self.assertRaises(PathRuleError):
            paths.run_id("a:b", now)

    def test_refuse_baseline(self):
        for p in ("runs/x/baseline/y.npy", "runs/x/Baseline/y.npy"):
            with self.subTest(p=p), self.assertRaises(PathRuleError) as cm:
                paths.refuse_baseline(Path(p))
            self.assertIn("baseline", str(cm.exception))
        for p in ("runs/x/eval/y.npy", "data/baselines/y.npy", "data/prepared/baseline_x/y.npy"):
            with self.subTest(p=p):
                self.assertEqual(paths.refuse_baseline(Path(p)), Path(p))

    def test_refuse_baseline_looks_only_below_the_work_dir(self):
        root = Path("D:/baseline/webSMLM/temp/segmodel")
        ok = root / "data" / "prepared" / "x.tif"
        self.assertEqual(paths.refuse_baseline(ok, root), ok)
        with self.assertRaises(PathRuleError):
            paths.refuse_baseline(root / "runs" / "r" / "baseline" / "y.npy", root)
        with self.assertRaises(PathRuleError):  # outside the work dir every component counts
            paths.refuse_baseline(Path("D:/baseline/data/x.tif"), root)


class TestFiles(unittest.TestCase):
    def test_atomic_write_replaces_and_leaves_no_temp_file(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "sub" / "a.json"
            paths.atomic_write(p, "één\n")
            self.assertEqual(p.read_bytes(), "één\n".encode("utf-8"))
            paths.atomic_write(p, b"\x00\x01")
            self.assertEqual(p.read_bytes(), b"\x00\x01")
            self.assertEqual([q.name for q in p.parent.iterdir()], ["a.json"])

    def test_work_layout(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d).resolve()
            w = paths.Work(root)
            self.assertEqual(w.root, root)
            self.assertEqual(w.raw("cas12a-targeting"), root / "data" / "raw" / "cas12a-targeting")
            self.assertEqual(w.prepared, root / "data" / "prepared")
            self.assertEqual(w.synth("ab12"), root / "data" / "synth" / "ab12")
            self.assertEqual(w.vendor, root / "vendor")
            self.assertEqual(w.runs, root / "runs")
            self.assertEqual(w.run("20261124-0905-default"), root / "runs" / "20261124-0905-default")
            self.assertEqual(w.licences, root / "data" / "licences_accepted.json")
            self.assertEqual(w.steps, root / "steps")
            with self.assertRaises(PathRuleError):
                w.run("bad:id")


if __name__ == "__main__":
    unittest.main()
