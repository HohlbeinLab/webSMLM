"""The Node bridges: webSMLM.html's own functions and inSiliScope's brightfield engine, and the spec §13.9.1
contract test (needs Node, and for the inSiliScope part the pinned module; skipped with the reason otherwise)."""
import gc
import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
import warnings
from pathlib import Path
from unittest.mock import patch

import numpy as np

from segmodel import paths, registry
from segmodel.bridge import (KIT, PINNED_ABI, PINNED_SCENE_SHA256, Bridge, BridgeError, IscBridge, _DT,
                             contract_check)

HTML = KIT.parents[1] / "webSMLM.html"
WORK = paths.Work(KIT.parents[1] / "temp" / "segmodel")
SOURCES = registry.load()
SRC = SOURCES["insiliscope-viewer-module"]
MODULE = WORK.root / SRC.dest
HAVE_NODE = bool(shutil.which("node"))
NEEDS_NODE = "needs Node.js 20+ on the PATH (nodejs.org)"
NEEDS_MODULE = ("needs Node.js and the pinned inSiliScope module in temp/segmodel/vendor "
                "(python tools/segmodel/segmodel.py download)")
SPEC = {"modality": "BrightField", "size": 64, "frames": 1, "pixel-nm": 100, "bf-quality": 3, "bf-upscale": 2,
        "bf-margin-um": 3}


@unittest.skipUnless(HAVE_NODE, NEEDS_NODE)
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
        self.assertRegex(self.b.info["sliced_sha256"], r"^[0-9a-f]{64}$")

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

    def test_framing_round_trip_of_every_dtype(self):
        sent = {}
        for code, dt in _DT.items():
            if np.issubdtype(dt, np.integer):
                i = np.iinfo(dt)
                sent[code] = np.array([i.min, -1 if i.min else 1, 0, 7, i.max], dt)
            else:
                sent[code] = np.array([-np.inf, -0.0, np.finfo(dt).tiny, 1 / 3, np.finfo(dt).max, np.nan], dt)
        sent["empty"] = np.zeros(0, np.float32)
        got = self.b.request({"op": "echo", "args": {"arrays": sent, "rest": [3, 2.5, "x", None, True]}})
        self.assertEqual(got["rest"], [3, 2.5, "x", None, True])
        self.assertEqual(set(got["arrays"]), set(sent))
        for k, v in sent.items():
            self.assertEqual(got["arrays"][k].dtype, v.dtype, k)
            np.testing.assert_array_equal(got["arrays"][k], v, err_msg=k)
            self.assertEqual(got["arrays"][k].tobytes(), v.tobytes(), k)   # -0.0 and NaN bits too


@unittest.skipUnless(HAVE_NODE, NEEDS_NODE)
class TestWebsmlmBridgeStartup(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.raw = HTML.read_bytes()
        with Bridge() as b:
            cls.sliced = b.info["sliced_sha256"]

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def _copy(self, name, data):
        p = Path(self.tmp.name) / name
        p.write_bytes(data)
        return p

    def test_renamed_allow_listed_function_fails_at_start_up_naming_it(self):
        bad = self.raw.replace(b"\nfunction segPercentile(", b"\nfunction segPercentileGone(", 1)
        self.assertNotEqual(bad, self.raw)
        with self.assertRaises(BridgeError) as e:
            Bridge(html=self._copy("renamed.html", bad))
        self.assertIn("segPercentile()", str(e.exception))

    def test_sliced_sha256_ignores_edits_elsewhere_and_line_endings(self):
        lf = self.raw.replace(b"\r\n", b"\n")
        for name, data in (("edited-lf.html", lf + b"\n<!-- an unrelated edit -->\n"), ("lf.html", lf),
                           ("crlf.html", lf.replace(b"\n", b"\r\n"))):
            with Bridge(html=self._copy(name, data)) as b:
                self.assertEqual(b.info["sliced_sha256"], self.sliced, name)
                self.assertEqual(b.info["html_sha256"], hashlib.sha256(data).hexdigest(), name)

    def test_sliced_sha256_follows_an_edit_inside_the_camera_functions(self):
        edited = self.raw.replace(b"\nfunction applySimCameraNoise(img,", b"\nfunction applySimCameraNoise(img ,", 1)
        self.assertNotEqual(edited, self.raw)
        with Bridge(html=self._copy("camera-edit.html", edited)) as b:
            self.assertNotEqual(b.info["sliced_sha256"], self.sliced)


class TestBridgeProcess(unittest.TestCase):
    def test_node_child_runs_in_its_own_process_group_on_windows(self):
        with patch("segmodel.bridge.subprocess.Popen", side_effect=RuntimeError("not started")) as popen:
            with self.assertRaises(RuntimeError):
                Bridge(node="node")
            with self.assertRaises(RuntimeError):
                IscBridge("insiliscope_module.js", "0" * 64, node="node")
        self.assertEqual(popen.call_count, 2)
        want = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
        for c in popen.call_args_list:
            self.assertEqual(c.kwargs.get("creationflags", 0), want)

    @unittest.skipUnless(HAVE_NODE, NEEDS_NODE)
    def test_a_stale_reply_is_refused_and_breaks_the_bridge(self):
        with Bridge() as b:
            h = json.dumps({"op": "ping", "id": 999, "arrays": []}).encode("utf-8")
            b._p.stdin.write(struct.pack("<I", len(h)) + h)      # a request whose reply nobody reads
            b._p.stdin.flush()
            with self.assertRaisesRegex(BridgeError, "reply 999 to request"):
                b.request({"op": "ping"})
            with self.assertRaisesRegex(BridgeError, "unusable"):
                b.request({"op": "ping"})

    @unittest.skipUnless(HAVE_NODE, NEEDS_NODE)
    def test_an_interrupted_request_breaks_the_bridge(self):
        with Bridge() as b:
            real, calls = b._read, []

            def interrupted(n):
                if not calls:
                    calls.append(n)
                    raise KeyboardInterrupt
                return real(n)
            with patch.object(b, "_read", side_effect=interrupted):
                with self.assertRaises(KeyboardInterrupt):
                    b.request({"op": "ping"})
            with self.assertRaisesRegex(BridgeError, "unusable"):
                b.request({"op": "ping"})

    @unittest.skipUnless(HAVE_NODE, NEEDS_NODE)
    def test_close_leaves_no_resource_warning(self):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            b = Bridge()
            b.close()
            b.close()   # idempotent
            del b
            gc.collect()
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, ResourceWarning)], [])

    def test_contract_scene_differs_between_its_slices(self):
        # Two equal slices would leave a flipped slice order invisible to the pinned scene hash.
        from segmodel.bridge import _contract_screens
        phase, atten, slices, z_top, dz = _contract_screens(250, 250, 0.05)
        self.assertEqual((phase.shape, atten.shape, slices), ((2, 250, 250), (2, 250, 250), 2))
        self.assertAlmostEqual(z_top, slices * dz)
        self.assertGreater(float(np.abs(phase[0] - phase[1]).max()), 0.1 * float(phase.max()))


@unittest.skipUnless(HAVE_NODE and MODULE.is_file(), NEEDS_MODULE)
class TestIscBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ib = IscBridge(MODULE, SRC.sha256)

    @classmethod
    def tearDownClass(cls):
        cls.ib.close()

    def test_ping(self):
        p = self.ib.ping()
        self.assertEqual(p["abi"], PINNED_ABI)
        self.assertEqual(PINNED_ABI, 20)
        self.assertEqual(p["module_sha256"], SRC.sha256)
        self.assertRegex(p["world_version"], r"^\d{4}-\d{2}-\d{2}$")

    def test_grid(self):
        g = self.ib.grid(SPEC)
        self.assertEqual(g, {"nx": 250, "ny": 250, "slices": 1, "z_top_um": 1.0, "object_z_um": 0.5, "sources": 24,
                             "upscale": 2, "x0": 60, "y0": 60})

    def test_grid_upscale_is_raised_to_keep_the_pitch_below_lambda_over_4n(self):
        self.assertEqual(self.ib.grid({**SPEC, "pixel-nm": 160, "bf-upscale": 1})["upscale"], 2)
        self.assertEqual(self.ib.grid({**SPEC, "bf-upscale": 3})["upscale"], 3)

    def test_grid_equals_the_engine_rule_over_pixel_sizes_upscales_and_margins(self):
        # grid() refuses unless nx and ny are FastSize(size*up + 2*margin cells) on both axes; the field is
        # 25 x 26 px so the two axes differ.
        for px in (65, 100, 103, 110, 160, 200):
            for up in (0, 2, 3):
                for margin in (1, 3):
                    spec = {**SPEC, "size": 25, "height": 26, "pixel-nm": px, "bf-upscale": up, "bf-margin-um": margin}
                    with self.subTest(px=px, up=up, margin=margin):
                        g = self.ib.grid(spec)
                        want = max(up or 1, math.ceil(px / (550 / (4 * 1.337))))   # the engine's defaults
                        self.assertEqual(g["upscale"], want)
                        m = math.ceil(margin * 1000 * want / px - 1e-9)
                        self.assertEqual((g["x0"], g["y0"]), (m, m))

    def test_grid_refuses_an_upscale_the_engine_did_not_use(self):
        self.assertEqual(self.ib.grid(SPEC, upscale=2)["upscale"], 2)
        for up in (1, 3):
            with self.assertRaisesRegex(BridgeError, f"upscale {up}"):
                self.ib.grid(SPEC, upscale=up)

    def test_grid_needs_an_explicit_margin(self):
        spec = {k: v for k, v in SPEC.items() if k != "bf-margin-um"}
        with self.assertRaisesRegex(BridgeError, "bf-margin-um"):
            self.ib.grid(spec)

    def test_field_origin_and_x_fastest_layout(self):
        # An opaque half-plane (atten 0) cut E px into the field along one axis: dark before E, bright after,
        # uniform along the other axis. A centred field (or a y-fastest layout) would move or turn the edge.
        spec = {**SPEC, "size": 26, "height": 31}
        g = self.ib.grid(spec)
        up, E = g["upscale"], 10
        yy, xx = np.mgrid[0:g["ny"], 0:g["nx"]]
        for axis, cells, origin in (("x", xx, g["x0"]), ("y", yy, g["y0"])):
            atten = (cells >= origin + up * E).astype(np.float32)[None]
            t = self.ib.bf(spec, 1, 1.0, 0.5, np.zeros_like(atten), atten)
            self.assertEqual(t.shape, (31, 26))
            t = t if axis == "x" else t.T
            self.assertLess(float(t[:, :E - 1].max()), 0.1, axis)
            self.assertGreater(float(t[:, E + 2:].min()), 0.9, axis)

    def test_slice_0_is_the_lowest(self):
        # A weak phase disc is in focus (least contrast) when the focal plane is at its slice's height,
        # object_z + k*dz.
        g = self.ib.grid(SPEC)
        yy, xx = np.mgrid[0:g["ny"], 0:g["nx"]]
        disc = ((xx - g["nx"] / 2) ** 2 + (yy - g["ny"] / 2) ** 2 < 16 ** 2).astype(np.float32) * 0.2
        dz = 1.0
        for focus in (0, 1):
            contrast = []
            for k in (0, 1):
                phase = np.zeros((2, g["ny"], g["nx"]), np.float32)
                phase[k] = disc
                contrast.append(float(self.ib.bf({**SPEC, "z": dz / 2 + focus * dz}, 2, 2 * dz, dz / 2, phase).std()))
            self.assertLess(contrast[focus], 0.5 * contrast[1 - focus], f"focus at slice {focus}: {contrast}")

    def test_empty_screens_give_T_1(self):
        # The engine's float32 round-off grows about 2 ulps per slice (1.07e-6 at 3 slices): the contract
        # bound holds for the one or two slices of the contract and the fixed scene.
        g = self.ib.grid(SPEC)
        for slices in (1, 2):
            phase = np.zeros((slices, g["ny"], g["nx"]), np.float32)
            for atten in (np.ones_like(phase), None):     # amplitude 1 (mu = 0), or no attenuation screen
                t = self.ib.bf(SPEC, slices, 1.5, 1.5 / slices / 2, phase, atten)
                self.assertEqual((t.shape, t.dtype), ((64, 64), np.float32))
                self.assertLessEqual(float(np.abs(t.astype(np.float64) - 1).max()), 1e-6)

    def test_bf_refuses_screens_of_the_wrong_size_naming_the_reason(self):
        g = self.ib.grid(SPEC)
        with self.assertRaisesRegex(BridgeError, "bad phase slices"):
            self.ib.bf(SPEC, 2, 1.0, 0.25, np.zeros((1, g["ny"], g["nx"]), np.float32), None)
        phase = np.zeros((1, g["ny"], g["nx"]), np.float32)
        with self.assertRaisesRegex(BridgeError, "atten"):
            self.ib.bf(SPEC, 1, 1.0, 0.5, phase, np.ones(10, np.float32))
        with self.assertRaisesRegex(BridgeError, "bad option 'no-such-option=1'"):
            self.ib.bf({**SPEC, "no-such-option": 1}, 1, 1.0, 0.5, phase, None)
        self.assertEqual(self.ib.ping()["abi"], PINNED_ABI)   # still serving after the refusals

    def test_bf_world_renders_the_default_cell_field(self):
        t = self.ib.bf_world({"modality": "BrightField", "size": 16, "frames": 1, "bf-quality": 1})
        self.assertEqual((t.shape, t.dtype), ((16, 16), np.float32))
        self.assertTrue(np.isfinite(t).all() and (t >= 0).all())

    def test_contract_check(self):
        r = contract_check(WORK, SOURCES)
        self.assertEqual(r["abi"], PINNED_ABI)
        self.assertLessEqual(r["empty_T_max_dev"], 1e-6)
        self.assertEqual(r["scene_sha256"], PINNED_SCENE_SHA256)
        self.assertTrue(r["pcg4d_parity"])
        self.assertEqual(r["failed"], [])
        self.assertTrue(r["ok"], r)

    def test_module_sha256_check_refuses_a_modified_copy_before_evaluating_it(self):
        # Evaluating this copy would exit with code 7; the check must stop it first (exit code 1).
        with tempfile.TemporaryDirectory() as tmp:
            copy = Path(tmp) / "insiliscope_module.js"
            copy.write_bytes(MODULE.read_bytes() + b"\nprocess.exit(7);\n")
            got = hashlib.sha256(copy.read_bytes()).hexdigest()
            with self.assertRaises(BridgeError) as e:
                IscBridge(copy, SRC.sha256)
        self.assertIn("exit code 1", str(e.exception))
        self.assertIn(SRC.sha256, str(e.exception))
        self.assertIn(got, str(e.exception))


if __name__ == "__main__":
    unittest.main()
