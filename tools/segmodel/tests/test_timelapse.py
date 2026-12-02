"""Time-lapse generator (synth/timelapse.py): the growth model needs no bridge and is tested everywhere; the rendered
movie needs Node and the pinned inSiliScope module in temp/segmodel/vendor, and skips with the reason without them."""
import contextlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import numpy as np

from segmodel import cli, config, imageio, registry, seeds
from segmodel.bridge import Bridge, IscBridge
from segmodel.log import SegmodelError
from segmodel.synth import generate as gen
from segmodel.synth import geometry as G
from segmodel.synth import raster as R
from segmodel.synth import timelapse as T

KIT = Path(__file__).resolve().parents[1]
SRC = registry.load()["insiliscope-viewer-module"]
MODULE = KIT.parents[1] / "temp" / "segmodel" / SRC.dest
HAVE_NODE = bool(shutil.which("node"))
NEEDS = ("needs Node.js 20+ and the pinned inSiliScope module in temp/segmodel/vendor "
         "(python tools/segmodel/segmodel.py download)")
CFG = config.load([], [])
TINY = ["synth.size_px=64", "synth.margin_px=16"]
FAST = dict(frames=80, doubling_min=25.0)     # many divisions in a short run


def table(m):
    return T.cells_table(m)


class TestParams(unittest.TestCase):
    def test_defaults_and_overrides(self):
        self.assertEqual(T.params(), T.DEFAULTS)
        self.assertEqual(T.params(frames=7, dt_min=None)["frames"], 7)
        self.assertEqual(T.params(frames=7, dt_min=None)["dt_min"], T.DEFAULTS["dt_min"])

    def test_unknown_and_out_of_range_are_refused_by_name(self):
        with self.assertRaisesRegex(ValueError, "unknown time-lapse parameter.*nope"):
            T.params(nope=1)
        for bad in ({"frames": 0}, {"dt_min": 0}, {"doubling_min": -1}, {"rate_cv": 2}, {"founders": 0}):
            with self.assertRaisesRegex(ValueError, next(iter(bad))):
                T.params(**bad)

    def test_pixel_size_stays_inside_the_models_range(self):
        for S in range(60):
            p = G.draw_pixel_size(S, 0, CFG)
            self.assertTrue(65.0 <= p <= 160.0, p)
        for p in (64.9, 160.1):
            with self.assertRaisesRegex(ValueError, "outside the models' trained range 65.0-160.0"):
                T.simulate(1, CFG, T.params(frames=2, pixel_nm=p))
        m = T.simulate(1, CFG, T.params(frames=2, pixel_nm=120.0))
        self.assertEqual(m["pixel_size_nm"], 120.0)
        self.assertTrue(65.0 <= T.simulate(5, CFG, T.params(frames=2))["pixel_size_nm"] <= 160.0)

    def test_flux_joins_the_parameters_only_when_asked(self):
        self.assertNotIn("flux", T.params())                      # existing movies keep their hash
        self.assertNotIn("flux", T.params(flux=False))
        self.assertTrue(T.params(flux=True)["flux"])
        cfg = config.load([], TINY)
        h = lambda P: T.movie_hash(cfg, 424242, P, "m", "s")
        self.assertEqual(h(T.params()), h(T.params(flux=False)))
        self.assertNotEqual(h(T.params()), h(T.params(flux=True)))   # a movie with flux files is a movie of its own
    def test_the_hash_follows_every_input(self):
        base = T.movie_hash(CFG, 1, T.params(), "m", "s")
        self.assertEqual(base, T.movie_hash(CFG, 1, T.params(), "m", "s"))
        for other in (T.movie_hash(CFG, 2, T.params(), "m", "s"), T.movie_hash(CFG, 1, T.params(frames=9), "m", "s"),
                      T.movie_hash(CFG, 1, T.params(), "m2", "s"), T.movie_hash(CFG, 1, T.params(), "m", "s2"),
                      T.movie_hash(config.load([], ["synth.width_um=[0.9, 0.08]"]), 1, T.params(), "m", "s")):
            self.assertNotEqual(base, other)


class TestSeedHint(unittest.TestCase):
    def test_the_two_training_seeds_warn_and_say_why(self):
        s = CFG["synth"]
        self.assertEqual(set(T.SEEDS_TO_AVOID), {s["seed"], s["test_seed"]})
        for seed, word in ((20261110, "training and validation"), (20261111, "test scenes")):
            w = T.seed_warning(seed)
            self.assertIn(str(seed), w)
            self.assertIn(word, w)
            self.assertIn(str(T.SUGGESTED_SEED), w)
        for seed in (T.SUGGESTED_SEED, 1, 1234, 20261112):
            self.assertIsNone(T.seed_warning(seed))

    def test_the_suggested_seed_is_not_one_to_avoid(self):
        self.assertNotIn(T.SUGGESTED_SEED, T.SEEDS_TO_AVOID)

    def test_help_names_both_seeds_and_the_defaults_are_the_modules(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit):
            cli._parser().parse_args(["timelapse", "--help"])
        text = " ".join(out.getvalue().split())
        for needle in ("20261110", "20261111", "424242", "training and validation", "test scenes"):
            self.assertIn(needle, text)
        for k, label in (("frames", "number of frames (default {})"), ("dt_min", "(default {}); the playback"),
                         ("doubling_min", "its length (default {})"), ("rate_cv", "growth rate (default {})"),
                         ("founders", "in frame 0 (default {})"), ("pad_um", "washed out (default {})"),
                         ("relax_iters", "at most (default {})"), ("focus_drift_um", "(default {}: none)"),
                         ("illum_drift_deg", "(default {}: none)")):
            self.assertIn(label.format(T.DEFAULTS[k]), text, k)
        self.assertEqual(T.SUGGESTED_SEED, 424242)

    def test_the_command_warns_once_for_a_seed_to_avoid_and_never_for_another(self):
        if not (HAVE_NODE and MODULE.is_file()):
            self.skipTest(NEEDS)
        for seed, n in ((20261110, 1), (20261111, 1), (424242, 0)):
            out = io.StringIO()
            with tempfile.TemporaryDirectory(prefix="segmodel-tl-") as tmp, contextlib.redirect_stdout(out):
                code = cli.main(["timelapse", "--seed", str(seed), "--frames", "1", "--out", str(Path(tmp) / "m")]
                                + [a for s in TINY for a in ("--set", s)])
            self.assertEqual(code, 0)
            self.assertEqual(out.getvalue().count("warning"), n, out.getvalue())


class TestGrowth(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = T.simulate(424242, CFG, T.params(**FAST))
        cls.n = [len(f["id"]) for f in cls.m["frames"]]

    def test_same_seed_same_cells_other_seed_other_cells(self):
        again = T.simulate(424242, CFG, T.params(**FAST))
        for a, b in zip(self.m["frames"], again["frames"]):
            for k in ("id", "ctr", "th", "W", "L", "septum", "dn", "mu"):
                self.assertTrue(np.array_equal(a[k], b[k]), k)
        self.assertEqual(self.m["cells"], again["cells"])
        other = T.simulate(424243, CFG, T.params(**FAST))
        self.assertFalse(np.array_equal(self.m["frames"][-1]["ctr"], other["frames"][-1]["ctr"]))

    def test_the_count_grows_and_cells_divide(self):
        self.assertEqual(self.n[0], T.DEFAULTS["founders"])
        self.assertGreater(self.n[-1], 4 * self.n[0])
        divs = [d for e in self.m["events"] for d in e["divisions"]]
        self.assertGreater(len(divs), 30)
        # the alive count follows births: one more per division (the mother goes, two daughters come), less washouts
        for t in range(1, len(self.n)):
            ev = self.m["events"][t]
            self.assertEqual(self.n[t], self.n[t - 1] + len(ev["divisions"]) - len(ev["washed_out"]), t)

    def test_cells_divide_at_about_twice_their_birth_length(self):
        t = table(self.m)
        ratios, halves = [], []
        for c in self.m["cells"].values():
            if c["parent"] < 0 or c["end"] != "division":
                continue
            rows = t["id"] == c["id"]
            L = t["length"][rows][np.argsort(t["frame"][rows])]
            ratios.append(L[-1] / L[0])
            for kid in (self.m["cells"][k] for k in c["children"]):
                Lk = t["length"][(t["id"] == kid["id"]) & (t["frame"] == kid["first"])][0]
                halves.append(Lk / L[-1])
        self.assertGreater(len(ratios), 20)
        self.assertTrue(1.8 <= float(np.median(ratios)) <= 2.2, np.median(ratios))
        self.assertTrue(0.45 <= min(halves) and max(halves) <= 0.62, (min(halves), max(halves)))

    def test_no_overlap_beyond_tolerance_and_the_record_agrees(self):
        worst = 0.0
        for t in (0, 20, 50, len(self.n) - 1):
            fr = self.m["frames"][t]
            caps = G.capsules(np.c_[G._rows(fr["ctr"][:, 0], fr["ctr"][:, 1], fr["th"], fr["W"], fr["L"])])
            for i in range(len(caps) - 1):
                d = G.seg_dist(np.array([caps["ax"][i], caps["ay"][i]]), np.array([caps["bx"][i], caps["by"][i]]),
                               np.c_[caps["ax"], caps["ay"]][i + 1:], np.c_[caps["bx"], caps["by"]][i + 1:])
                worst = max(worst, float((caps["r"][i] + caps["r"][i + 1:] - d).max()))
        self.assertLess(worst, 0.05, "two cells overlap by more than half a pixel at 100 nm/px")
        self.assertLess(max(f["max_overlap_um"] for f in self.m["frames"]), 0.05)

    def test_a_crowded_colony_keeps_its_cells_nearly_disjoint(self):
        m = T.simulate(424242, CFG, T.params(frames=300))
        self.assertGreater(len(m["frames"][-1]["id"]), 600)
        self.assertLess(max(f["max_overlap_um"] for f in m["frames"]), 0.12)

    def test_lineage_is_consistent(self):
        cells, t = self.m["cells"], table(self.m)
        n_frames = len(self.m["frames"])
        for c in cells.values():
            rows = t["id"] == c["id"]
            self.assertEqual(np.sort(t["frame"][rows]).tolist(), list(range(c["first"], c["last"] + 1)), c)
            self.assertEqual(np.unique(t["width"][rows]).size, 1)
            if c["parent"] >= 0:
                p = cells[c["parent"]]
                self.assertEqual((p["end"], c["first"], c["id"] in p["children"]), ("division", p["last"] + 1, True))
                self.assertEqual(t["width"][rows][0], t["width"][t["id"] == p["id"]][0])      # daughters keep the width
            if c["end"] == "division":
                self.assertEqual(len(c["children"]), 2)
                self.assertLess(c["last"], n_frames - 1)
            else:
                self.assertEqual(c["children"], [])
        self.assertEqual(sorted(cells), list(range(len(cells))))                          # ids 0..n-1, never reused

    def test_the_septum_builds_up_before_division_and_not_at_birth(self):
        t = table(self.m)
        first, last = [], []
        for c in (c for c in self.m["cells"].values() if c["parent"] >= 0 and c["end"] == "division"):
            rows = t["id"] == c["id"]
            s = t["septum"][rows][np.argsort(t["frame"][rows])]
            first.append(s[0])
            last.append(s[-1])
            self.assertTrue((np.diff(s) >= -1e-12).all(), "the septum never recedes within a cycle")
        self.assertEqual(max(first), 0.0)
        self.assertGreater(float(np.mean(np.array(last) > 0.05)), 0.7)

    def test_washout_ends_the_cell_and_the_field_is_open(self):
        m = T.simulate(424242, CFG, T.params(frames=200, doubling_min=30.0, pad_um=0.0))
        out = [i for e in m["events"] for i in e["washed_out"]]
        self.assertGreater(len(out), 0)
        for i in out:
            self.assertEqual(m["cells"][i]["end"], "washout")
        ey, ex = m["canvas_um"]
        for fr in m["frames"]:
            self.assertTrue(((fr["ctr"][:, 0] > 0) & (fr["ctr"][:, 0] < ex) & (fr["ctr"][:, 1] > 0)
                             & (fr["ctr"][:, 1] < ey)).all())

    def test_a_runaway_is_refused_with_a_remedy(self):
        old = T.MAX_CELLS
        T.MAX_CELLS = 30
        try:
            with self.assertRaisesRegex(SegmodelError, "more than 30.*fewer --frames"):
                T.simulate(424242, CFG, T.params(**FAST))
        finally:
            T.MAX_CELLS = old

    def test_the_growth_stream_is_its_own(self):
        self.assertEqual(seeds.STAGES["growth"], 8)
        self.assertEqual(seeds.stage_seed(424242, 0, "growth"), seeds.pcg4d(424242, 0, 8, 0)[0] & 0x7FFFFFFF)

    def test_drifts_change_only_the_optics_of_later_frames(self):
        a = T.simulate(7, CFG, T.params(frames=4, focus_drift_um=1.0, illum_drift_deg=30.0))
        cam = T.movie_camera(7, CFG)
        m0, m3 = T.frame_meta(a, 0, cam), T.frame_meta(a, 3, cam)
        self.assertEqual(m0["optics"]["focus_um"], a["optics"]["focus_um"])
        self.assertAlmostEqual(m3["optics"]["focus_um"], a["optics"]["focus_um"] + 1.0)
        self.assertAlmostEqual(m3["illumination"]["direction_rad"] - m0["illumination"]["direction_rad"],
                               np.radians(30.0))
        self.assertFalse(cam["export8"])


@unittest.skipUnless(HAVE_NODE and MODULE.is_file(), NEEDS)
class TestRenderedMovie(unittest.TestCase):
    ARGS = ["--seed", "424242", "--frames", "5", "--doubling-min", "8"] + [a for s in TINY for a in ("--set", s)]

    @classmethod
    def run_cli(cls, out, workers):
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            code = cli.main(["timelapse", *cls.ARGS, "--workers", str(workers), "--out", str(out)])
        assert code == 0, buf.getvalue()
        return buf.getvalue()

    @classmethod
    def setUpClass(cls):
        tmp = tempfile.mkdtemp(prefix="segmodel-timelapse-")
        cls.addClassCleanup(shutil.rmtree, tmp, ignore_errors=True)
        cls.a, cls.b = Path(tmp) / "a", Path(tmp) / "b"
        cls.run_cli(cls.a, 2)
        cls.run_cli(cls.b, 3)
        cls.ja, cls.jb = (json.loads((d / "timelapse.json").read_text(encoding="utf-8")) for d in (cls.a, cls.b))

    def test_two_runs_give_the_same_movie_whatever_the_worker_count(self):
        self.assertEqual(self.ja["movie_sha256"], self.jb["movie_sha256"])
        for fa, fb in zip(self.ja["frame_records"], self.jb["frame_records"]):
            self.assertEqual(fa["sha256"], fb["sha256"])
        for k in ("image", "labels", "tracks"):
            for t in range(5):
                self.assertEqual((self.a / k / f"{t:05d}.tif").read_bytes(), (self.b / k / f"{t:05d}.tif").read_bytes())

    def test_a_finished_movie_is_reused_and_the_last_line_names_it(self):
        out = self.run_cli(self.a, 2)
        self.assertIn("the movie is already made", out)
        self.assertEqual(out.strip().splitlines()[-1], f"timelapse: ready {self.a.resolve()}")
        self.assertEqual(json.loads((self.a / "timelapse.json").read_text(encoding="utf-8")), self.ja)

    def test_layout_types_and_header(self):
        j = self.ja
        self.assertEqual((j["format"], j["complete"], j["frames"], j["seed"]), ("webSMLM-timelapse", True, 5, 424242))
        self.assertTrue(65.0 <= j["pixel_size_nm"] <= 160.0)
        self.assertEqual((j["size_px"], j["size_py"]), (64, 64))
        self.assertFalse(j["camera"]["export8"])
        self.assertEqual(len(j["frame_records"]), 5)
        for t in range(5):
            img, lab, trk = (imageio.read(self.a / k / f"{t:05d}.tif") for k in ("image", "labels", "tracks"))
            self.assertEqual((img.dtype, lab.dtype, trk.dtype, img.shape), (np.uint16, np.uint16, np.uint16, (64, 64)))
            self.assertLessEqual(int(img.max()), 2 ** j["camera"]["bits"] - 1)
            rec = j["frame_records"][t]
            self.assertEqual(rec["n_cells"], int(lab.max()))
            self.assertEqual(sorted(np.unique(lab[lab > 0]).tolist()), list(range(1, rec["n_cells"] + 1)))
        z = np.load(self.a / "cells.npz")
        self.assertEqual(sorted(z.files), sorted(["frame", "id", "cx", "cy", "theta", "width", "length", "septum", "z"]))
        self.assertEqual(T.table_sha256({k: z[k] for k in z.files}), j["cells_sha256"])

    def test_labels_and_tracks_are_the_rasterised_cells(self):
        z = np.load(self.a / "cells.npz")
        p_um, mg, n = self.ja["pixel_size_nm"] / 1000, 16, 64
        for t in range(5):
            r = z["frame"] == t
            caps = G.capsules(np.c_[G._rows(z["cx"][r], z["cy"][r], z["theta"][r], z["width"][r], z["length"][r]),
                                    z["septum"][r]])
            lab_f, dist_f = R.rasterise_lattice(caps, (n + 2 * mg, n + 2 * mg), p_um, 4)
            lab, _ = R.to_camera(lab_f, dist_f, 4)
            expect = np.r_[0, z["id"][r]][lab[mg:mg + n, mg:mg + n]]
            trk = imageio.read(self.a / "tracks" / f"{t:05d}.tif")
            self.assertTrue(np.array_equal(expect, trk), t)
            labels = imageio.read(self.a / "labels" / f"{t:05d}.tif")
            for k in range(1, int(labels.max()) + 1):
                self.assertEqual(np.unique(trk[labels == k]).size, 1, (t, k))              # one cell id per label

    def test_the_cells_grow_in_the_images(self):
        a0 = (imageio.read(self.a / "labels" / "00000.tif") > 0).sum()
        a4 = (imageio.read(self.a / "labels" / "00004.tif") > 0).sum()
        self.assertGreater(int(a4), int(a0))

    def test_noise_is_new_in_every_frame_and_a_frame_renders_again_bit_for_bit(self):
        z = self.ja
        movie = T.simulate(424242, config.load([], TINY), T.params(**z["params"]))
        meta = T.frame_meta(movie, 1, z["camera"])
        ids = movie["frames"][1]["id"].tolist()
        with Bridge() as wb, IscBridge(MODULE, SRC.sha256) as ib:
            img1 = T.render_frame(meta, ids, wb, ib, 1)[0]
            img1b = T.render_frame(meta, ids, wb, ib, 1)[0]
            img2 = T.render_frame(meta, ids, wb, ib, 2)[0]
        self.assertTrue(np.array_equal(img1, img1b))
        self.assertTrue(np.array_equal(img1, imageio.read(self.a / "image" / "00001.tif")))
        self.assertFalse(np.array_equal(img1, img2))
        diff = img1.astype(float) - img2                  # the same cells, another noise stream: noise only
        self.assertLess(abs(float(diff.mean())), 0.2 * float(diff.std()))

    def test_flux_is_the_expected_electron_image_before_the_cameras_noise(self):
        z = self.ja
        movie = T.simulate(424242, config.load([], TINY), T.params(**z["params"]))
        meta = T.frame_meta(movie, 1, z["camera"])
        ids = movie["frames"][1]["id"].tolist()
        with Bridge() as wb, IscBridge(MODULE, SRC.sha256) as ib:
            plain = T.render_frame(meta, ids, wb, ib, 1)
            withf = T.render_frame(meta, ids, wb, ib, 1, True)
        self.assertEqual((len(plain), len(withf)), (4, 5))
        for x, y in zip(plain[:3], withf[:3]):
            self.assertTrue(np.array_equal(x, y))                  # asking for the flux changes nothing else
        lam = withf[4]
        self.assertEqual((lam.dtype, lam.shape), (np.float32, plain[0].shape))
        self.assertGreaterEqual(float(lam.min()), 0.0)
        c = z["camera"]
        if c["type"] == "scmos":                                    # offset + electrons / gain = the image's mean
            expect = c["offset"] + float(lam.astype(np.float64).mean()) / c["gain_e_per_adu"]
            self.assertLess(abs(float(plain[0].mean()) - expect), 0.03 * expect)
    def test_render_optics_default_is_unchanged_and_rows_name_the_capsule_behind_each_label(self):
        cfg = config.load([], TINY)
        meta = gen.draw_scene(cfg["synth"]["seed"], 3, "train", cfg)
        with IscBridge(MODULE, SRC.sha256) as ib:
            four = gen.render_optics(meta, ib)
            five = gen.render_optics(meta, ib, rows=True)
        self.assertEqual((len(four), len(five)), (4, 5))
        for x, y in zip(four, five[:4]):
            if isinstance(x, np.ndarray):
                self.assertTrue(np.array_equal(x, y))
        labels, rows = five[1], five[4]
        self.assertEqual(len(rows), int(labels.max()))
        g = meta["scene"]["label_subsamples"]
        lab_f, dist_f = R.rasterise_lattice(G.capsules(meta["geometry"]["capsules"]), (96, 96),
                                            meta["pixel_size_nm"] / 1000, g)
        lab, _ = R.to_camera(lab_f, dist_f, g)
        self.assertTrue(np.array_equal(np.r_[0, rows + 1][labels], lab[16:80, 16:80]))


if __name__ == "__main__":
    unittest.main()
