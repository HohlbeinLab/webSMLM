"""Runtime pre-processing pinned to independent references (spec §4.6, §5): webSMLM's segPercentile =
np.percentile on float64 exactly; segResample = torch's antialiased bilinear within 1e-6; the kit's
normalise mirror = segNormalise bit for bit; no stray np.percentile/np.quantile in the kit."""
import re
import shutil
import unittest
from pathlib import Path

import numpy as np

from segmodel.train import norm as N

KITPKG = Path(__file__).resolve().parents[1] / "segmodel"


class TestLint(unittest.TestCase):
    def test_no_direct_percentile_calls(self):
        bad = []
        for p in KITPKG.rglob("*.py"):
            if p.name == "norm.py" and p.parent.name == "train":
                continue
            for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
                if re.search(r"\b(np|numpy)\.(percentile|quantile|nanpercentile|nanquantile)\(", line):
                    bad.append(f"{p.relative_to(KITPKG)}:{i}")
        self.assertEqual(bad, [], "use segmodel.train.norm.percentile_linear")


@unittest.skipUnless(shutil.which("node"), "Node.js not found")
class TestAgainstJs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from segmodel.bridge import Bridge
        cls.b = Bridge()
        cls.rng = np.random.default_rng(7)

    @classmethod
    def tearDownClass(cls):
        cls.b.close()

    def test_percentile_equals_numpy_float64(self):
        qs = [0.0, 1.0, 12.5, 37.3, 50.0, 99.0, 99.99, 100.0]
        for n in (1, 2, 3, 7, 1000, 65536):
            for kind in ("normal", "ints", "dups"):
                if kind == "normal":
                    x = self.rng.normal(100, 30, n).astype(np.float32)
                elif kind == "ints":
                    x = self.rng.integers(0, 256, n).astype(np.float32)
                else:
                    x = np.repeat(self.rng.normal(0, 1, max(1, n // 10)).astype(np.float32), 10)[:n]
                js = np.array(self.b.call("segPercentile", x, qs))
                ref = N.percentile_linear(x, qs)
                np.testing.assert_array_equal(js, ref, err_msg=f"n={n} {kind}")

    def test_normalise_mirror_is_bit_identical(self):
        x = self.rng.normal(500, 120, 4096).astype(np.float32)
        lo, hi = N.percentile_linear(x, [1, 99])
        for nm in ({"invert": False, "clip": [-1.0, 2.0]}, {"invert": True, "clip": [-1.0, 2.0]},
                   {"invert": False, "clip": None}):
            js = self.b.call("segNormalise", x, float(lo), float(hi), nm)
            np.testing.assert_array_equal(js, N.normalise(x, lo, hi, nm), err_msg=str(nm))

    def test_resample_matches_torch_antialiased_bilinear(self):
        try:
            import torch
            import torch.nn.functional as F
        except ImportError:
            self.skipTest("torch not installed")
        img = self.rng.uniform(-1, 2, (61, 83)).astype(np.float32)
        for (h2, w2) in ((73, 99), (51, 70), (214, 291), (18, 25), (61, 99), (40, 83)):
            js = self.b.call("segResample", img, 83, 61, w2, h2).reshape(h2, w2)
            ref = F.interpolate(torch.from_numpy(img)[None, None], size=(h2, w2), mode="bilinear",
                                align_corners=False, antialias=True)[0, 0].numpy()
            self.assertLessEqual(float(np.abs(js - ref).max()), 1e-6, f"{h2}x{w2}")


if __name__ == "__main__":
    unittest.main()
