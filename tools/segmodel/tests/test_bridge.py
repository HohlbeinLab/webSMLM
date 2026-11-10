"""The Node bridge runs webSMLM.html's own functions (needs Node; skipped without it)."""
import hashlib
import shutil
import unittest

import numpy as np

from segmodel.bridge import KIT, Bridge, BridgeError

HTML = KIT.parents[1] / "webSMLM.html"


@unittest.skipUnless(shutil.which("node"), "Node.js not found")
class TestBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.b = Bridge()

    @classmethod
    def tearDownClass(cls):
        cls.b.close()

    def test_ping_reports_the_html_it_sliced(self):
        self.assertEqual(self.b.info["html_sha256"], hashlib.sha256(HTML.read_bytes()).hexdigest())
        self.assertRegex(self.b.info["build"], r"^\d{4}-\d{2}-\d{2}[a-z]+$")
        self.assertIn("hWatershedLabels", self.b.info["functions"])

    def test_watershed_two_blobs(self):
        yy, xx = np.mgrid[0:40, 0:60]
        img = (1000 * np.exp(-((xx - 15) ** 2 + (yy - 20) ** 2) / 40)
               + 1000 * np.exp(-((xx - 45) ** 2 + (yy - 20) ** 2) / 40)).astype(np.float32)
        lab = self.b.call("hWatershedLabels", img, 60, 40,
                          {"hMin": 50, "threshold": 100, "peakFlooding": 100, "invert": False})
        self.assertEqual(lab.dtype, np.int32)
        lab = lab.reshape(40, 60)
        self.assertEqual(sorted(set(lab.ravel().tolist()) - {0}), [1, 2])
        self.assertNotEqual(lab[20, 15], lab[20, 45])

    def test_camera_noise_is_seeded_and_has_scmos_statistics(self):
        n = 200_000
        lam = np.full(n, 1000.0, np.float32)
        off = np.full(n, 100.0, np.float32)
        cam = {"type": "scmos", "bitDepth": 16}
        _, a = self.b.call("applySimCameraNoise", lam.copy(), off, 1.0, 2.0, 7, 0, cam, out=(0,))
        _, b = self.b.call("applySimCameraNoise", lam.copy(), off, 1.0, 2.0, 7, 0, cam, out=(0,))
        np.testing.assert_array_equal(a, b)
        self.assertAlmostEqual(float(a.mean()), 1100.0, delta=0.5)
        self.assertAlmostEqual(float(a.var()) / (1000 + 4 + 1 / 12), 1.0, delta=0.02)

    def test_unlisted_function_is_refused(self):
        with self.assertRaises(BridgeError):
            self.b.call("eval", "1")


if __name__ == "__main__":
    unittest.main()
