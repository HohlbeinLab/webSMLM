"""The synthetic generator (spec 13.9, the test_synth.py row of spec 14).

Geometry and rasterisation (steps 0-2: packing, septa, debris, the 50 % label rule, distance targets, volume
fractions) are pure numpy. Optics, camera, the manifest and the synth command (steps 3-7, 13.9.2) need Node and the
pinned inSiliScope module in temp/segmodel/vendor, and skip with the reason without them."""
import contextlib
import hashlib
import io
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from scipy import ndimage

from segmodel import cli, config, imageio, paths, registry, seeds
from segmodel.bridge import BridgeError
from segmodel.log import SegmodelError
from segmodel.synth import geometry as G
from segmodel.synth import raster as R
from segmodel.train.instance_targets import normalised_edt

CFG = config.load([], ["synth.confluent_p=0"])   # the Task 7 generator: the geometry tests below describe it
KIT = Path(__file__).resolve().parents[1]
SRC = registry.load()["insiliscope-viewer-module"]
MODULE = KIT.parents[1] / "temp" / "segmodel" / SRC.dest
HAVE_NODE = bool(shutil.which("node"))
NEEDS = ("needs Node.js 20+ and the pinned inSiliScope module in temp/segmodel/vendor "
         "(python tools/segmodel/segmodel.py download)")
TINY = ["synth.n_train=6", "synth.n_val=2", "synth.n_test=2", "synth.size_px=64", "synth.margin_px=16"]


def one(ax, ay, bx, by, r, sd=0.0):
    return G.capsules([(ax, ay, bx, by, r, sd)])


def nn_gaps(caps):
    """Per cell: the gap (segment distance - r - r) to its nearest other cell, in um (negative = overlap)."""
    A, B, r = np.c_[caps["ax"], caps["ay"]], np.c_[caps["bx"], caps["by"]], caps["r"]
    out = np.full(len(caps), np.inf)
    for i in range(len(caps)):
        gap = G.seg_dist(A[i], B[i], A, B) - r[i] - r
        gap[i] = np.inf
        out[i] = gap.min()
    return out


def cap_at(cx, cy, tip_to_tip, width, angle):
    """A capsule centred at (cx, cy) um; tip-to-tip length and width in um, angle in radians."""
    h = (tip_to_tip - width) / 2
    c, s = np.cos(angle), np.sin(angle)
    return one(cx - h * c, cy - h * s, cx + h * c, cy + h * s, width / 2)


class TestLabelRule(unittest.TestCase):
    def test_half_coverage_rule_on_a_hand_built_lattice(self):
        lat = np.zeros((8, 8), np.int32)
        lat[0:2, 0:4] = 3                    # pixel (0,0): 8/16 of label 3 -> 3
        lat[0:1, 4:8] = 2
        lat[1, 4:7] = 2                      # pixel (0,1): 7/16 of label 2 -> background
        lat[4:6, 0:4] = 1
        lat[6:8, 0:4] = 2                    # pixel (1,0): 8 + 8 -> tie, higher id (2)
        lat[4:8, 4:5] = 1
        lat[4:8, 5:6] = 1
        lat[4:6, 6:7] = 1                    # pixel (1,1): 10/16 of label 1 -> 1
        d = np.where(lat > 0, 0.5, 0).astype(np.float32)
        lab, dist = R.to_camera(lat, d, 4)
        np.testing.assert_array_equal(lab, [[3, 0], [2, 1]])
        np.testing.assert_allclose(dist, [[0.25, 0], [0.25, 0.5 * 10 / 16]])


class TestRasterise(unittest.TestCase):
    def test_dist_is_max_normalised_per_instance_and_zero_on_background(self):
        caps = G.capsules([(1.0, 1.0, 3.0, 1.2, 0.4), (1.0, 2.2, 3.5, 3.0, 0.45), (4.6, 0.5, 4.6, 3.5, 0.3)])
        lab_f, dist_f = R.rasterise_lattice(caps, (40, 50), 0.1, 4)
        for k in (1, 2, 3):
            self.assertEqual(float(dist_f[lab_f == k].max()), 1.0)
        self.assertEqual(float(dist_f[lab_f == 0].max()), 0.0)
        lab, dist = R.labels_and_dist(caps, (40, 50), 0.1, 4)
        self.assertEqual(sorted(set(lab.ravel().tolist())), [0, 1, 2, 3])
        self.assertEqual(float(dist[lab == 0].max()), 0.0)
        self.assertLessEqual(float(dist.max()), 1.0)

    def test_segment_distance(self):
        a, b = np.array([0.0, 0.0]), np.array([2.0, 0.0])
        A = np.array([[1.0, 1.0], [1.0, -1.0], [3.0, 0.0]])
        B = np.array([[1.0, 3.0], [1.0, 1.0], [4.0, 0.0]])
        np.testing.assert_allclose(G.seg_dist(a, b, A, B), [1.0, 0.0, 1.0])

    def test_lattice_area_is_the_capsule_area(self):
        for p, g, W, L, ang in [(0.065, 4, 0.5, 1.0, 0.3), (0.1, 4, 0.85, 2.5, 0.0), (0.16, 4, 1.4, 8.0, 1.0),
                                (0.08, 4, 0.7, 4.0, 2.2), (0.12, 4, 0.85, 2.5, 0.8)]:
            caps = cap_at(8.013, 8.021, L, W, ang)
            lab_f, _ = R.rasterise_lattice(caps, (int(16 / p), int(16 / p)), p, g)
            s = p / g
            area = (lab_f == 1).sum() * s * s
            exact = np.pi * (W / 2) ** 2 + W * (L - W)
            self.assertAlmostEqual(area / exact, 1.0, delta=0.01, msg=f"p={p} W={W} L={L} ang={ang}")

    def test_subpixel_shift_moves_the_label_centroid_by_the_shift(self):
        # The camera label is a binary 50 % decision, so one shift is quantised by whole boundary pixels (up to
        # ~0.1 px on a 30 px rod); over many shifts the centroid follows the shift without bias.
        p, W, L, ang = 0.1, 0.85, 3.0, 0.6
        n = (120, 120)

        def centroid(cx, cy):
            lab, _ = R.labels_and_dist(cap_at(cx, cy, L, W, ang), n, p, 4)
            ys, xs = np.nonzero(lab == 1)
            return np.array([(xs + 0.5).mean(), (ys + 0.5).mean()])

        base = centroid(6.0, 6.0)
        rng = np.random.default_rng(1)
        shift = rng.uniform(-0.1, 0.1, (40, 2))
        err = np.array([centroid(6.0 + dx, 6.0 + dy) - base - [dx / p, dy / p] for dx, dy in shift])
        self.assertLessEqual(float(np.abs(err.mean(0)).max()), 0.05)
        self.assertLessEqual(float(np.abs(err).max()), 0.15)
        for ax in (0, 1):                                   # error vs shift (px): a scale error shows as a slope
            slope = np.polyfit(shift[:, ax] / p, err[:, ax], 1)[0]
            self.assertLessEqual(abs(slope), 0.05, msg=f"axis {ax}")

    def test_labels_are_disjoint_consecutive_and_septum_keeps_one_label(self):
        caps = G.capsules([(1.0, 1.0, 3.0, 1.2, 0.4, 0.7), (1.0, 2.2, 3.5, 3.0, 0.45, 0.0), (4.6, 0.5, 4.6, 3.5, 0.3, 0.5)])
        lab, dist = R.labels_and_dist(caps, (40, 50), 0.1, 4)
        self.assertEqual(lab.dtype, np.int32)
        self.assertEqual(sorted(set(lab.ravel().tolist())), [0, 1, 2, 3])
        plain = caps.copy()
        plain["septum_d"] = 0
        lab2, dist2 = R.labels_and_dist(plain, (40, 50), 0.1, 4)
        np.testing.assert_array_equal(lab, lab2)                      # a septum changes the volume fractions only
        np.testing.assert_array_equal(dist, dist2)

    def test_ids_are_consecutive_when_a_cell_covers_no_pixel_by_half(self):
        caps = G.capsules([(1.0, 1.0, 1.0, 1.0, 0.01), (2.0, 2.0, 3.0, 2.0, 0.4)])    # the first is far below one pixel
        lab, _ = R.labels_and_dist(caps, (40, 50), 0.1, 4)
        self.assertEqual(sorted(set(lab.ravel().tolist())), [0, 1])

    def test_non_square_canvas(self):
        caps = cap_at(3.0, 2.0, 2.5, 0.85, 0.2)
        lab, dist = R.labels_and_dist(caps, (48, 80), 0.1, 4)
        self.assertEqual(lab.shape, (48, 80))
        self.assertEqual(dist.shape, (48, 80))
        ys, xs = np.nonzero(lab)
        self.assertAlmostEqual((xs + 0.5).mean() * 0.1, 3.0, delta=0.05)
        self.assertAlmostEqual((ys + 0.5).mean() * 0.1, 2.0, delta=0.05)

    def test_non_square_volume_fractions_keep_the_axes(self):
        caps = cap_at(1.8, 0.7, 1.2, 0.5, 0.0)                         # inside the 1.5 (y) x 2.5 (x) um optics canvas
        ff, fd = R.volume_fractions(caps, np.array([[0.5, 1.1, 0.2]]), (30, 50), 0.05, 0.25, 0.5)
        self.assertEqual(ff.shape[1:], (30, 50))
        for f, (x, y) in ((ff, (1.8, 0.7)), (fd, (0.5, 1.1))):
            w = f.sum(0)
            ys, xs = np.mgrid[0:30, 0:50]
            self.assertAlmostEqual(float((w * (xs + 0.5)).sum() / w.sum()) * 0.05, x, delta=0.03)
            self.assertAlmostEqual(float((w * (ys + 0.5)).sum() / w.sum()) * 0.05, y, delta=0.03)
        self.assertGreater(float(ff.sum()) * 0.25 * 0.05 ** 2, 0.5 * 0.5 * 1.2 * 0.5)    # the cell is inside, not clipped

    def test_a_cell_cut_by_the_canvas_edge_keeps_its_whole_cell_distance(self):
        caps = cap_at(-1.9, 2.0, 4.0, 0.9, 0.0)                        # only the left cap reaches into the canvas
        _, dist = R.labels_and_dist(caps, (40, 40), 0.1, 4)
        self.assertGreater(float(dist.max()), 0.0)
        self.assertLess(float(dist.max()), 0.3)                        # normalised by the whole cell, not by the visible cap


class TestVolume(unittest.TestCase):
    def test_chord_height_sums_over_slices(self):
        r, dz, pitch = 0.425, 0.25, 0.02
        caps = cap_at(2.0, 2.0, 3.0, 2 * r, 0.0)                       # axis along x at y = 2.0
        z_top = 2 * r
        fc, fd = R.volume_fractions(caps, np.zeros((0, 3)), (200, 200), pitch, dz, z_top)
        self.assertEqual(fc.dtype, np.float32)
        self.assertEqual(fc.shape[0], int(np.ceil(z_top / dz)))
        self.assertEqual(float(fd.max()), 0.0)
        total = fc.sum(0) * dz
        x = int(2.0 / pitch)                                           # mid-cell
        for dy in (0.0, 0.1, 0.2, 0.3):
            y = int((2.0 + dy) / pitch)
            d = (y + 0.5) * pitch - 2.0
            exact = 2 * np.sqrt(r * r - d * d)
            self.assertAlmostEqual(total[y, x] / exact, 1.0, delta=0.02, msg=f"d={d}")
        self.assertEqual(float(fc.max()), 1.0)                         # the axis sample fills the slices below 2r

    def test_septum_thins_the_cell_at_mid_cell_only(self):
        r, dz, pitch, sd = 0.425, 0.25, 0.02, 0.6
        for s_um in (0.0, 0.15, 0.6):                                  # axis coordinate from mid-cell
            caps = cap_at(2.0, 2.0, 3.0, 2 * r, 0.0)
            caps["septum_d"] = sd
            fc, _ = R.volume_fractions(caps, np.zeros((0, 3)), (200, 200), pitch, dz, 2 * r)
            x, y = int((2.0 + s_um) / pitch), int(2.0 / pitch)
            h = np.sqrt(r * r - ((y + 0.5) * pitch - 2.0) ** 2)
            xc = (x + 0.5) * pitch - 2.0
            want = 2 * h * (1 - sd * np.exp(-((xc / 0.15) ** 2)))
            self.assertAlmostEqual(fc[:, y, x].sum() * dz / want, 1.0, delta=0.03, msg=f"s={s_um}")

    def test_debris_fractions_and_z_top_is_the_largest_diameter(self):
        deb = np.array([[1.0, 1.0, 0.3]])
        fc, fd = R.volume_fractions(one(2.0, 3.0, 3.0, 3.0, 0.5), deb, (100, 100), 0.04, 0.25, 1.0)
        self.assertGreater(float(fd[:, 25, 25].sum()), 0.0)
        self.assertEqual(float(fc[:, 25, 25].sum()), 0.0)
        self.assertEqual(fc.shape[0], 4)
        # the scene's zTop helper: the largest cell diameter
        caps = G.capsules([(0, 0, 1, 0, 0.4), (0, 2, 1, 2, 0.6)])
        self.assertAlmostEqual(G.z_top_um(caps), 1.2)


class TestGeometry(unittest.TestCase):
    def test_same_scene_same_arrays_in_any_call_order(self):
        a = G.draw_geometry(7, 3, CFG)
        G.draw_geometry(7, 4, CFG)
        G.draw_geometry(8, 3, CFG)
        b = G.draw_geometry(7, 3, CFG)
        self.assertEqual(a[0], b[0])
        np.testing.assert_array_equal(a[1], b[1])
        np.testing.assert_array_equal(a[2], b[2])
        self.assertEqual(a[3], b[3])
        self.assertNotEqual(a[0], G.draw_geometry(7, 4, CFG)[0])
        self.assertEqual(a[1].dtype, G.CAPSULE)

    def test_pixel_size_is_log_uniform_in_range(self):
        p = np.array([G.draw_pixel_size(1, i, CFG) for i in range(400)])
        self.assertGreaterEqual(p.min(), 65.0)
        self.assertLessEqual(p.max(), 160.0)
        self.assertAlmostEqual(float(np.log(p).mean()), (np.log(65) + np.log(160)) / 2, delta=0.06)

    def test_scene_mix_septa_and_debris(self):
        meta = [G.draw_geometry(2, i, CFG)[3] for i in range(40)]
        packs = [m["packing"] for m in meta]
        self.assertTrue(0.3 < packs.count("scattered") / 40 < 0.9)
        self.assertIn("colony", packs)
        self.assertTrue(any(m["n_debris"] > 0 for m in meta))
        self.assertTrue(any(m["n_debris"] == 0 for m in meta))
        sep = sum(m["n_septa"] for m in meta) / sum(m["n_cells"] for m in meta)
        self.assertAlmostEqual(sep, 0.2, delta=0.06)

    def test_cells_obey_the_width_and_length_priors(self):
        for i in range(6):
            _, caps, _, _ = G.draw_geometry(3, i, CFG)
            r2 = 2 * caps["r"]
            seg = np.hypot(caps["bx"] - caps["ax"], caps["by"] - caps["ay"])
            self.assertTrue(((r2 >= 0.5 - 1e-9) & (r2 <= 1.4 + 1e-9)).all())
            self.assertTrue(((seg + r2 >= 1.0 - 1e-9) & (seg + r2 <= 8.0 + 1e-9)).all())
            sd = caps["septum_d"]
            self.assertTrue(((sd == 0) | ((sd >= 0.2) & (sd <= 0.8))).all())

    def test_debris_radii_and_positions(self):
        found = 0
        for i in range(20):
            p, caps, deb, m = G.draw_geometry(4, i, CFG)
            self.assertEqual(deb.shape, (m["n_debris"], 3))
            if len(deb):
                found += 1
                self.assertTrue(((deb[:, 2] >= 0.1) & (deb[:, 2] <= 0.4)).all())
                ext = (CFG["synth"]["size_px"] + 2 * CFG["synth"]["margin_px"]) * p / 1000
                self.assertTrue(((deb[:, :2] >= 0) & (deb[:, :2] <= ext)).all())
        self.assertGreater(found, 3)

    def test_non_square_canvas_extent(self):
        cfg = {**CFG, "synth": {**CFG["synth"], "size_px": 256, "size_py": 128, "margin_px": 16}}
        p, caps, deb, m = G.draw_geometry(5, 1, cfg)
        self.assertEqual(m["canvas_px"], [160, 288])
        ex, ey = 288 * p / 1000, 160 * p / 1000
        self.assertEqual(m["extent_um"], [ey, ex])
        scattered = []
        for i in range(40):
            if len(scattered) == 3:
                break
            mi = G.draw_geometry(5, i, cfg)[3]
            if mi["packing"] == "scattered" and mi["n_cells"] > 30:
                scattered.append(i)
        self.assertTrue(scattered)
        for i in scattered:                                            # centres and debris fill x over ex and y over ey
            p, caps, deb, _ = G.draw_geometry(5, i, cfg)
            ex, ey = 288 * p / 1000, 160 * p / 1000
            cy, cx = (caps["ay"] + caps["by"]) / 2, (caps["ax"] + caps["bx"]) / 2
            self.assertLessEqual(float(cy.max()), ey)
            self.assertGreater(float(cx.max()), ey)
            self.assertLessEqual(float(cx.max()), ex)
            if len(deb):
                self.assertLessEqual(float(deb[:, 1].max()), ey)

    def test_scattered_respects_gap_and_attempt_cap(self):
        rng = seeds.rng(11)
        caps, m = G.place_scattered(rng, 60.0, 60.0, CFG)
        self.assertGreater(len(caps), 5)
        self.assertLessEqual(m["attempts"], m["attempt_limit"])
        self.assertEqual(m["attempt_limit"], 20 * m["n_target"])
        for i in range(len(caps) - 1):
            gap = (G.seg_dist(np.array([caps["ax"][i], caps["ay"][i]]), np.array([caps["bx"][i], caps["by"][i]]),
                              np.c_[caps["ax"][i + 1:], caps["ay"][i + 1:]], np.c_[caps["bx"][i + 1:], caps["by"][i + 1:]])
                   - caps["r"][i] - caps["r"][i + 1:])
            self.assertGreaterEqual(float(gap.min(initial=1.0)), m["gap_um"] - 1e-9)
        crowded, mc = G.place_scattered(seeds.rng(12), 30.0, 30.0, CFG, frac=0.95)
        self.assertEqual(mc["attempts"], mc["attempt_limit"])          # saturates and stops at 20 n attempts
        self.assertLess(mc["area_fraction"], 0.95)

    def test_colony_count_overlap_and_division(self):
        for seed in range(8):
            caps, m = G.place_colony(seeds.rng(seed), 90.0, 90.0, CFG)
            self.assertTrue(20 <= m["n_target"] <= 200)
            self.assertEqual(len(caps), m["n_target"])
            self.assertTrue(1 <= m["founders"] <= 4)
            self.assertGreaterEqual(float(nn_gaps(caps).min()), -0.02, msg=f"seed {seed}")
            self.assertLessEqual(m["max_overlap_um"], 0.02)
            self.assertTrue(m["settled"])
            nn = nn_gaps(caps)
            self.assertGreaterEqual(float((nn <= 0.02).mean()), 0.9, msg=f"seed {seed}: cells touch their neighbours")

    def test_colony_that_does_not_settle_is_flagged(self):
        with mock.patch.object(G, "SETTLE_ITERS", 0), mock.patch.object(G, "GROW_STEPS", 1), \
                mock.patch.object(G, "RELAX_ITERS", 1):
            flags = [G.place_colony(seeds.rng(s), 90.0, 90.0, CFG)[1] for s in range(6)]
        bad = [m for m in flags if m["max_overlap_um"] > 0.02]
        self.assertTrue(bad)
        self.assertTrue(all(m["settled"] is False for m in bad))
        self.assertEqual(G.place_scattered(seeds.rng(1), 40.0, 40.0, CFG)[1]["settled"], True)

    def test_division_length_stays_in_the_length_prior(self):
        cfg = {**CFG, "synth": {**CFG["synth"], "length_um": [4.0, 0.3]}}    # 2 * median = 8 um: the clip is reached
        for s in range(4):
            caps, _ = G.place_colony(seeds.rng(s), 90.0, 90.0, cfg)
            L = np.hypot(caps["bx"] - caps["ax"], caps["by"] - caps["ay"]) + 2 * caps["r"]
            self.assertLessEqual(float(L.max()), 8.0 + 1e-9)

    def test_scattered_target_count_uses_the_expected_cell_area(self):
        wm, ws, lm, ls = 0.85, 0.08, 2.5, 0.30
        mean_area = wm * lm * np.exp(ls ** 2 / 2) - (wm ** 2 + ws ** 2) * (1 - np.pi / 4)     # E[W L - (1 - pi/4) W^2]
        _, m = G.place_scattered(seeds.rng(3), 50.0, 50.0, CFG, frac=0.2)
        self.assertEqual(m["n_target"], round(0.2 * 2500 / mean_area))

    def test_forced_pixel_size(self):
        a = G.draw_geometry(7, 3, CFG)
        for x in (G.draw_geometry(7, 3, CFG, p_nm=None), G.draw_geometry(7, 3, CFG, p_nm=a[0])):
            self.assertEqual(x[0], a[0])
            np.testing.assert_array_equal(x[1], a[1])
            np.testing.assert_array_equal(x[2], a[2])
            self.assertEqual(x[3], a[3])
        f = G.draw_geometry(7, 3, CFG, p_nm=65.0)
        self.assertEqual(f[0], 65.0)
        self.assertEqual(f[3]["pixel_nm"], 65.0)
        self.assertAlmostEqual(f[3]["extent_um"][0], 640 * 0.065)
        self.assertEqual(f[3]["packing"], a[3]["packing"])          # the other streams do not depend on p

    def test_the_stress_keys_reach_the_packing_and_camera_draws(self):
        colonies = config.load([], ["synth.confluent_p=0", "synth.stress.p_scattered=0", "synth.stress.colony_n=[30, 30]"])
        for i in range(3):
            m = G.draw_geometry(5, i, colonies)[3]
            self.assertEqual((m["packing"], m["n_target"]), ("colony", 30))
        frac = config.load([], ["synth.stress.area_fraction=[0.3, 0.3]"])
        self.assertEqual(G.place_scattered(seeds.rng(3), 50.0, 50.0, frac)[1]["area_fraction_target"], 0.3)
        gen = _gen()
        base = gen.draw_camera(5, 2, 0, CFG)
        noisy = gen.draw_camera(5, 2, 0, config.load([], ["synth.stress.shot_scale=2", "synth.stress.read_scale=3"]))
        # shot noise x2: a quarter of the e- per ADU (same mean ADU, B = fill x range x gain); read noise in ADU x3
        self.assertEqual(noisy["gain_e_per_adu"], base["gain_e_per_adu"] / 4)
        self.assertEqual(noisy["read_noise_e"] / noisy["gain_e_per_adu"], 3 * base["read_noise_e"] / base["gain_e_per_adu"])
        self.assertEqual({k: v for k, v in noisy.items() if k not in ("gain_e_per_adu", "read_noise_e")},
                         {k: v for k, v in base.items() if k not in ("gain_e_per_adu", "read_noise_e")})

    def test_labels_follow_the_half_coverage_rule_on_a_colony(self):
        caps, _ = G.place_colony(seeds.rng(1), 20.0, 20.0, CFG)
        lab_f, dist_f = R.rasterise_lattice(caps, (200, 200), 0.1, 4)
        lab, _ = R.to_camera(lab_f, dist_f, 4)
        blk = R._blocks(lab_f, 4)
        same = (blk[..., :, None] == blk[..., None, :]) & (blk[..., :, None] > 0)
        top = same.sum(-1).max(-1)                                      # the biggest label count per pixel
        own = (blk == lab[..., None]).sum(-1)
        self.assertTrue((own[lab > 0] >= 8).all())
        self.assertTrue((top[lab == 0] < 8).all())
        self.assertGreater((lab > 0).mean(), 0.2)

    def test_daughters_end_to_end_within_five_degrees(self):
        rng = seeds.rng(3)
        for th in (0.0, 0.7, 2.5):
            ctr, W, Ld = np.array([10.0, 20.0]), 0.85, 5.0
            (c1, t1), (c2, t2) = G.divide(rng, ctr, th, Ld)
            for t in (t1, t2):
                self.assertLessEqual(abs(np.rad2deg(t - th)), 5.0 + 1e-9)
            axis = np.array([np.cos(th), np.sin(th)])
            for c, sgn in ((c1, -1), (c2, 1)):
                np.testing.assert_allclose(c - ctr, sgn * Ld / 4 * axis, atol=1e-9)


# --- steps 3-7 and 13.9.2: optics, camera, scenes, manifest and the synth command --------------------------------

class TestConfluent(unittest.TestCase):
    # Digests of the Task 7 generator (a89d285): draw_geometry over 30 scenes of dataset D at the default [synth], and
    # draw_scene (its meta) over 12 scenes at TINY. With confluent_p = 0 (and the later height keys off) they must not move.
    GEOMETRY = {None: "037ab95ecd0194a5d8e74db7e583ada16e85e30fdaab545e46b679bd625e0c59",
                7: "564e4f65ff3a37acf049a5832e39aac9e29d1f03c03dd0da4aa765f7f0f60373"}
    SCENE_META = {None: "3b8a5274ae73108f0ae3d990cd2fc9b69a3581a2386844e2577f7294f5f9be10",
                  7: "9b6e8e820dc7eaba98820aec48c55845759827a83bb005690fdf792596af07f2"}

    @staticmethod
    def geometry_digest(cfg, D, n=30):
        h = hashlib.sha256()
        for i in range(n):
            p, caps, debris, meta = G.draw_geometry(D, i, cfg)
            h.update(np.float64(p).tobytes() + caps.tobytes() + np.ascontiguousarray(debris).tobytes()
                     + json.dumps(meta, sort_keys=True).encode())
        return h.hexdigest()

    @staticmethod
    def meta_digest(cfg, D, n=12):
        from segmodel.synth import generate
        h = hashlib.sha256()
        for i in range(n):
            h.update(json.dumps(generate.draw_scene(D, i, "train", cfg), sort_keys=True).encode())
        return h.hexdigest()

    def test_confluent_p_0_reproduces_the_task_7_geometry_and_meta_bit_for_bit(self):
        off = config.load([], ["synth.confluent_p=0"])
        tiny = config.load([], TINY + ["synth.confluent_p=0", "synth.height_field_um=[0.0, 0.0]", "synth.raised_p=0"])
        for D in (None, 7):
            d = off["synth"]["seed"] if D is None else D
            self.assertEqual(self.geometry_digest(off, d), self.GEOMETRY[D], f"geometry of dataset {d}")
            self.assertEqual(self.meta_digest(tiny, d), self.SCENE_META[D], f"meta of dataset {d}")

    def test_the_digests_can_fail_confluent_scenes_differ(self):
        on = config.load([], TINY + ["synth.confluent_p=1"])
        off = config.load([], TINY + ["synth.confluent_p=0"])
        self.assertNotEqual(self.geometry_digest(on, 7, 20), self.geometry_digest(off, 7, 20))

    def test_confluent_draws_come_from_stage_7_and_only_when_switched_on(self):
        calls = []
        real = seeds.stage_seed
        with mock.patch.object(seeds, "stage_seed", lambda D, i, st, a=0: (calls.append(st), real(D, i, st, a))[1]):
            for i in range(20):
                G.draw_geometry(7, i, config.load([], TINY + ["synth.confluent_p=0"]))
            self.assertNotIn("confluent", calls)
            for i in range(20):
                G.draw_geometry(7, i, config.load([], TINY + ["synth.confluent_p=0.3"]))
        self.assertIn("confluent", calls)
        self.assertNotIn("height", calls)

    def test_a_confluent_colony_fills_its_mask_without_overlap(self):
        cfg = config.load([])
        fills, placed, deleted = [], 0, 0
        for s in range(10):
            caps, m = G.place_confluent(seeds.rng(s), seeds.rng(1000 + s), 50.0, 50.0, cfg)
            placed, deleted = placed + m["n_placed"], deleted + m["n_deleted"]       # every colony, settled or not
            if not m["settled"]:
                continue                                    # draw_geometry redraws these (the policy test below)
            rc = seeds.rng(1000 + s)
            rc.uniform(*cfg["synth"]["confluent_cover"])
            mask, cell = G.draw_mask(rc, 50.0, 50.0, m["cover_drawn"])
            lab = R.rasterise_lattice(caps, 500, 0.1, 2)[0] > 0
            yy, xx = np.mgrid[:1000, :1000]
            mk = mask[np.minimum(((yy + .5) * 0.05 / cell).astype(int), mask.shape[0] - 1),
                      np.minimum(((xx + .5) * 0.05 / cell).astype(int), mask.shape[1] - 1)]
            fills.append(float(lab[mk].mean()))
            self.assertGreaterEqual(float(nn_gaps(caps).min()), -0.02, msg=f"seed {s}")
            self.assertLessEqual(m["max_overlap_um"], 0.02)
            self.assertGreaterEqual(m["mask_share"], m["cover_drawn"] - 1e-9)       # at least the drawn share: blobs merge in jumps
        self.assertGreaterEqual(len(fills), 8, "at most 2 of 10 colonies unsettled")
        self.assertGreaterEqual(float(np.mean(fills)), 0.85, fills)
        self.assertLessEqual(deleted / placed, 0.05, (deleted, placed))              # the share dropped over all 10, unfiltered

    def test_every_row_of_a_lattice_reaches_past_both_far_edges_of_its_field(self):
        cfg = config.load([])
        far = float(np.hypot(7.5, 7.5))                     # a single domain on a 15 um canvas, its seed at the centre
        for s in range(30):
            xc, yc, Lc, w = G._row_layout(seeds.rng(s), cfg, far)
            near, last = float((xc - Lc / 2)[:, 0].max()), float((xc + Lc / 2)[:, -1].min())
            self.assertLessEqual(near, -far, f"seed {s}: a row starts {near + far:.2f} um inside the field")
            self.assertGreaterEqual(last, far, f"seed {s}: a row ends {far - last:.2f} um short of the field")

    def test_the_mask_covers_the_drawn_share_and_is_one_blob(self):
        for cover in (0.3, 0.6, 1.0):
            mask, cell = G.draw_mask(seeds.rng(4), 40.0, 30.0, cover)
            self.assertGreaterEqual(float(mask.mean()), cover - 1e-9)
            self.assertEqual(ndimage.label(mask)[1], 1)

    def test_draw_geometry_marks_confluent_and_ordinary_colonies_and_an_unsettled_one_is_flagged(self):
        cfg = config.load([], TINY + ["synth.confluent_p=1"])
        meta = None
        for i in range(60):
            m = G.draw_geometry(5, i, cfg)[3]
            if m["packing"] == "colony":
                meta = m
                break
        self.assertTrue(meta["confluent"] and meta["n_deleted"] <= 0.05 * meta["n_placed"] + 1)
        with mock.patch.object(G, "CONFLUENT_DROP_SHARE", -1.0):
            self.assertFalse(G.draw_geometry(5, i, cfg)[3]["settled"])
        mid = config.load([], TINY + ["synth.confluent_p=0.5"])
        flags = {G.draw_geometry(5, i, mid)[3].get("confluent") for i in range(60)}
        self.assertEqual(flags, {True, False, None})        # None: a scattered scene carries no such key


class TestHeights(unittest.TestCase):
    # The scenes of the generator without the height keys (confluent_p at its default 0.3) at TINY: the height keys at
    # their off values must reproduce them. geometry = draw_geometry over 30 scenes, meta = draw_scene over 12.
    GEOMETRY = {20261110: "624af8a4e2f8c753ff42540c1428e086973bb3ad17fa6c7cb31d26bfe5cdf119",
                7: "2ed1034d5b3190dec937a7a143d88c2ebb37a0ed845a810f31d947ffd176cdc9"}
    SCENE_META = {20261110: "847b6f89e82296d40da25b0d7647c821569f98566d298ab91966323cc59230f3",
                  7: "19041704b477d34d5663a678034e921b9cc20ee33c842b96e656538c2555b360"}
    OFF = ["synth.height_field_um=[0.0, 0.0]", "synth.raised_p=0"]

    def test_both_keys_off_reproduce_commit_1_geometry_and_meta_bit_for_bit(self):
        off = config.load([], TINY + self.OFF)
        for D in (20261110, 7):
            self.assertEqual(TestConfluent.geometry_digest(off, D), self.GEOMETRY[D], f"geometry of dataset {D}")
            self.assertEqual(TestConfluent.meta_digest(off, D), self.SCENE_META[D], f"meta of dataset {D}")
        meta = _gen().draw_scene(7, 3, "train", off)
        self.assertFalse({"capsule_z_um", "height"} & set(meta["geometry"]))

    def test_the_digests_can_fail_the_default_height_keys_change_the_meta(self):
        on = config.load([], TINY)
        self.assertNotEqual(TestConfluent.meta_digest(on, 7), self.SCENE_META[7])

    def test_heights_draw_from_stage_height_only_when_switched_on_and_never_move_the_geometry(self):
        calls = []
        real = seeds.stage_seed
        with mock.patch.object(seeds, "stage_seed", lambda D, i, st, a=0: (calls.append(st), real(D, i, st, a))[1]):
            for i in range(6):
                _gen().draw_scene(7, i, "train", config.load([], TINY + self.OFF))
            self.assertNotIn("height", calls)
            _gen().draw_scene(7, 1, "train", config.load([], TINY))
        self.assertIn("height", calls)
        on, off = config.load([], TINY), config.load([], TINY + self.OFF)
        for i in range(10):
            a, b = G.draw_geometry(7, i, on), G.draw_geometry(7, i, off)
            np.testing.assert_array_equal(a[1], b[1])
            self.assertEqual(a[3], b[3])

    def test_the_height_field_is_smooth_and_has_the_drawn_range(self):
        f = G.height_field(seeds.rng(3), 0.8)
        self.assertAlmostEqual(float(np.abs(f).max()), 0.8, places=9)
        n = 667                                               # a 40 um canvas at an optics pitch of 0.06 um
        x = (np.arange(n) + 0.5) * 40.0 / n
        h = G.sample_field(f, *np.meshgrid(x, x), 40.0, 40.0)
        self.assertLess(float(max(np.abs(np.diff(h, axis=0)).max(), np.abs(np.diff(h, axis=1)).max())), 0.05)
        self.assertLessEqual(float(np.abs(h).max()), 0.8 + 1e-9)
        self.assertGreater(float(np.ptp(h)), 0.3)             # it does vary over the field

    def test_cell_heights_stay_within_twice_the_drawn_amplitude_and_zTop_follows(self):
        cfg = config.load([], TINY + ["synth.height_field_um=[0.4, 0.6]", "synth.raised_p=0"])
        amps = []
        for i in range(12):
            p, caps, debris, gm = G.draw_geometry(5, i, cfg)
            ex, ey = gm["extent_um"][1], gm["extent_um"][0]
            z, hm = G.draw_heights(5, i, 0, caps, gm["packing"], ex, ey, cfg)
            amps.append(hm["amplitude_um"])
            self.assertTrue(0.4 <= hm["amplitude_um"] <= 0.6)
            self.assertEqual(hm["raised_cells"], 0)
            self.assertTrue(len(z) == len(caps) and (z >= -1e-12).all() and (z <= 2 * hm["amplitude_um"] + 1e-12).all())
            if len(caps):
                self.assertAlmostEqual(G.z_top_um(caps, z), float((2 * caps["r"] + z).max()))
                self.assertGreaterEqual(G.z_top_um(caps, z), G.z_top_um(caps))
        self.assertGreater(float(np.ptp(amps)), 0.05)

    def test_a_raised_cluster_is_a_compact_part_of_a_colony_lifted_by_dz(self):
        on = config.load([], TINY + ["synth.height_field_um=[0.0, 0.0]", "synth.raised_p=1"])
        flat = config.load([], TINY + ["synth.height_field_um=[0.0, 0.5]", "synth.raised_p=0"])
        got = 0
        for i in range(40):
            p, caps, debris, gm = G.draw_geometry(5, i, on)
            ex, ey = gm["extent_um"][1], gm["extent_um"][0]
            z, hm = G.draw_heights(5, i, 0, caps, gm["packing"], ex, ey, on)
            if gm["packing"] != "colony":
                self.assertEqual(hm["raised_cells"], 0)         # scattered scenes never carry a raised cluster
                continue
            self.assertTrue(1 <= hm["raised_cells"] <= len(caps) - 1)
            self.assertTrue(1.0 <= hm["raised_dz_um"] <= 3.0)
            up = z > 1e-9                                       # amplitude 0: only the cluster has a height
            self.assertEqual(int(up.sum()), hm["raised_cells"])
            self.assertTrue(np.allclose(z[up], hm["raised_dz_um"]))
            c = np.c_[(caps["ax"] + caps["bx"]) / 2, (caps["ay"] + caps["by"]) / 2]
            if hm["raised_cells"] >= 3 and len(caps) >= 20:
                spread = lambda m: np.hypot(*(c[m] - c[m].mean(0)).T).mean()
                self.assertLess(spread(up), spread(np.ones(len(caps), bool)))
            got += 1
        self.assertGreater(got, 5)
        caps = G.draw_geometry(5, 2, flat)[1]
        self.assertEqual(G.draw_heights(5, 2, 0, caps, "colony", 9.6, 9.6, flat)[1]["raised_cells"], 0)   # raised_p = 0

    def test_volume_fractions_put_a_lifted_cell_higher(self):
        cap = cap_at(5.0, 5.0, 2.5, 0.85, 0.3)
        def centroid(z):
            f = R.volume_fractions(cap, np.zeros((0, 3)), 100, 0.1, 0.25, G.z_top_um(cap, [z]), [z])[0]
            prof = f.sum((1, 2))
            return float(((np.arange(len(prof)) + 0.5) * 0.25 * prof).sum() / prof.sum()), len(prof)
        (c0, n0), (c2, n2) = centroid(0.0), centroid(2.0)
        self.assertAlmostEqual(c0, 0.425, delta=0.05)
        self.assertAlmostEqual(c2 - c0, 2.0, delta=0.1)
        self.assertGreater(n2, n0)


def _gen():
    from segmodel.synth import generate
    return generate


def _bridges(cls):
    from segmodel.bridge import Bridge, IscBridge
    cls.wb = Bridge()
    cls.addClassCleanup(cls.wb.close)
    cls.ib = IscBridge(MODULE, SRC.sha256)
    cls.addClassCleanup(cls.ib.close)


def js_gauss(seed, frame, n):
    """A test-only reference of webSMLM's simNoiseGauss on pixel i's own stream (makeSimNoiseRng(seed, frame), then
    u.pixel(i)): its two uniforms are ((w >>> 9) + 0.5) 2^-23 of words 0 and 1 of pcg4d(seed, frame, i, 0)."""
    w = np.array([seeds.pcg4d(seed, frame, i, 0)[:2] for i in range(n)], np.float64)
    u = (np.floor(w / 512) + 0.5) * 2.0 ** -23
    return np.sqrt(-2 * np.log(u[:, 0])) * np.cos(6.283185307179586 * u[:, 1])


def one_cell(meta, cx, cy, angle, dn, mu, dz, condenser_na=0.3, L=2.5, W=0.85):
    """meta with one hand-placed capsule (um, canvas coordinates, 100 nm pixels) in place of its drawn scene: no
    debris, no Zernike terms, fixed optics, focus at the cell's mid-height + dz."""
    r, h, c, s = W / 2, (L - W) / 2, np.cos(angle), np.sin(angle)
    meta = json.loads(json.dumps(meta))
    meta["pixel_size_nm"] = 100.0
    meta["geometry"].update(capsules=[[cx - h * c, cy - h * s, cx + h * c, cy + h * s, r, 0.0]], debris=[])
    meta["geometry"].pop("capsule_z_um", None)
    meta["geometry"].pop("height", None)
    meta["optics"].update(cell_dn=[dn], cell_mu=[mu], zernike_noll_waves={str(j): 0.0 for j in range(5, 12)},
                          wavelength_nm=550.0, na=1.4, condenser_na=condenser_na, n_medium=1.337,
                          cell_mid_height_um=r, focus_um=r + dz)
    return meta


@unittest.skipUnless(HAVE_NODE and MODULE.is_file(), NEEDS)
class TestOpticsAndCamera(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.gen = _gen()
        cls.cfg = config.load([], TINY)
        _bridges(cls)
        cls.template = cls.gen.draw_scene(cls.cfg["synth"]["seed"], 0, "train", cls.cfg)

    def _offsets(self, n, dn, mu, condenser_na):
        """(dy, dx) of the contrast centroid from the footprint centroid, in pixels, for n isolated cells in focus at
        random sub-pixel positions and angles. The footprint is the sub-sample lattice the labels come from: the
        50 % pixel mask's own centroid sits up to 0.2 px off it. The window is the pixel mask dilated 4 px."""
        rng, yy, xx, out = np.random.default_rng(7), *np.mgrid[:64, :64], []
        for _ in range(n):
            cx, cy, ang = 1.6 + 3.2 + rng.uniform(0, 0.1), 1.6 + 3.2 + rng.uniform(0, 0.1), rng.uniform(0, np.pi)
            meta = one_cell(self.template, cx, cy, ang, dn=dn, mu=mu, dz=0.0, condenser_na=condenser_na)
            t, lab, _, _ = self.gen.render_optics(meta, self.ib)
            lat = R.rasterise_lattice(G.capsules(meta["geometry"]["capsules"]), (96, 96), 0.1, 4)[0]
            ys, xs = np.nonzero(lat == 1)
            mask_c = np.array([ys.mean(), xs.mean()]) / 4 + 0.125 - 0.5 - 16     # sub-sample centres -> field pixels
            c = np.abs(t.astype(np.float64) - 1) * ndimage.binary_dilation(lab == 1, iterations=4)
            out.append(np.array([(yy * c).sum(), (xx * c).sum()]) / c.sum() - mask_c)
        return np.array(out)

    def test_contrast_centroid_of_an_isolated_cell_in_focus_is_its_mask_centroid(self):
        # Spec 14's row is met for an ABSORBING cell (no index step): phase contrast is shifted by the engine's
        # condenser sources (next test), which this registration check is not about.
        d = self._offsets(6, dn=0.0, mu=0.1, condenser_na=0.3)
        self.assertLess(float(np.hypot(*d.T).max()), 0.1, d)

    def test_the_engines_off_centre_condenser_sources_shift_phase_contrast_by_at_most_0_2_px(self):
        # The pinned module's condenser sources are a Fibonacci spiral (r = NA_c sqrt((i + 0.5)/N), theta = i x the
        # golden angle), not centrosymmetric, so a phase cell's in-focus image sits off its footprint along +y
        # (measured 0.10 / 0.07 / 0.15 px at NA_c 0.15 / 0.3 / 0.55). A module that changes this fails here: re-measure.
        for na_c in (0.15, 0.35, 0.55):
            d = self._offsets(3, dn=0.04, mu=0.1, condenser_na=na_c)
            self.assertLessEqual(float(np.hypot(*d.T).max()), 0.2, (na_c, d))
            if na_c == 0.55:
                self.assertGreater(float(d[:, 0].mean()), 0.05, d)              # the +y shift is still there

    def test_a_pure_phase_cell_shows_contrast_out_of_focus_with_opposite_signs(self):
        mean = {}
        for dz in (-1.0, 0.0, 1.0):
            t, lab, _, _ = self.gen.render_optics(one_cell(self.template, 4.8, 4.8, 0.5, 0.04, 0.0, dz), self.ib)
            mean[dz] = float((t[lab == 1] - 1).mean())
        self.assertLess(mean[-1.0] * mean[1.0], 0, mean)
        self.assertLess(abs(mean[0.0]), 0.1 * min(abs(mean[-1.0]), abs(mean[1.0])), mean)

    def test_the_edge_of_a_cell_raised_by_2_um_is_softer_than_an_in_focus_one_at_the_same_focus(self):
        def sharpness(raise_um):
            meta = one_cell(self.template, 4.8, 4.8, 0.5, 0.04, 0.1, 0.0)
            if raise_um:
                meta["geometry"]["capsule_z_um"] = [raise_um]
            t, lab, _, _ = self.gen.render_optics(meta, self.ib)
            gy, gx = np.gradient(t.astype(np.float64))
            near = ndimage.binary_dilation(lab == 1, iterations=4)
            return float(np.hypot(gx, gy)[near].max() / (t.max() - t.min()))
        focused, raised = sharpness(0.0), sharpness(2.0)
        self.assertLess(raised, 0.85 * focused, (focused, raised))

    def _frames(self, lam, gain, read_e, cam, n=40, offset_std=0.0, prnu=0.0):
        return np.stack([self.wb.camera(lam, 100.0, offset_std, prnu, gain, read_e, 1000 + s, cam) for s in range(n)])

    def test_scmos_temporal_variance(self):
        lam, g, rn = np.full((32, 32), 1000.0), 1.5, 2.0
        var = self._frames(lam, g, rn, {"type": "scmos", "bitDepth": 16}).var(0, ddof=1).mean()
        self.assertLess(abs(var / ((1000 + rn ** 2) / g ** 2 + 1 / 12) - 1), 0.03)

    def test_emccd_variance_is_twice_the_shot_noise(self):
        cam = {"type": "emccd", "bitDepth": 16, "qe": 0.9, "emGain": 100.0, "cic": 0.002}
        g = 2.0
        var = self._frames(np.full((32, 32), 500.0), g, 2.0, cam).var(0, ddof=1).mean()
        self.assertLess(abs(var / (2 * (0.9 * 500 + 0.002) / g ** 2) - 1), 0.05)

    def test_offset_and_prnu_maps_come_from_frames_1_and_2_of_the_noise_seed(self):
        cam, n = {"type": "scmos", "bitDepth": 16}, 64 * 64
        # Dark and without read noise the ADU are exactly the offset map rounded: f32(offset + 3 x gauss(frame 1)).
        dark = self.wb.camera(np.zeros((64, 64)), 100.0, 3.0, 0.0, 1.0, 0.0, 5, cam).ravel().astype(np.float64)
        off = (100.0 + 3.0 * js_gauss(5, 1, n)).astype(np.float32).astype(np.float64)
        np.testing.assert_array_equal(dark, np.floor(off + 0.5))
        # Bright (25,000 ADU, no clipping) with a 1 % PRNU that dominates the shot noise: the ADU follow frame 2.
        bright = self.wb.camera(np.full((64, 64), 1e5), 100.0, 0.0, 0.01, 4.0, 0.0, 5, cam).ravel()
        corr = {f: float(np.corrcoef(bright, js_gauss(5, f, n))[0, 1]) for f in (1, 2)}
        self.assertGreater(corr[2], 0.9, corr)
        self.assertLess(abs(corr[1]), 0.1, corr)
        self.assertLess(abs(bright.std() / (np.sqrt(1e5 + (0.01 * 1e5) ** 2) / 4) - 1), 0.1)


@unittest.skipUnless(HAVE_NODE and MODULE.is_file(), NEEDS)
class TestScenes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.gen = _gen()
        cls.cfg = config.load([], TINY)
        cls.D = cls.cfg["synth"]["seed"]
        _bridges(cls)

    def scene(self, i, **kw):
        return self.gen.generate_scene(self.D, i, "train", self.cfg, self.wb, self.ib, **kw)

    # One scene's output at GENERATOR_VERSION 2.0.0: scene train/1 of the default [synth] at 64 px (TINY); recorded on
    # Windows 11, Node 24.21.0, numpy 2.x. A change of the generator, the engine or the camera chain changes it.
    PINNED_2_0_0 = {"image": "0177ba1f254e6f8a9216ce4375c102d107ffd1e2ca7eb0cdae821e31b549d628",
                    "labels": "1c3e165a39bbc2c67a1e15858ba41786e817e2ea734e391e919b8da461fb9c90",
                    "dist": "bcbf2a1ab863c52a623c1ad1f1e5177d13df358f6b22a3cc3e39c5e20deab8ba"}

    def test_the_generator_output_is_pinned_at_its_version(self):
        from segmodel.synth.manifest import GENERATOR_VERSION
        s = self.gen.generate_scene(self.D, 1, "train", config.load([], TINY + TestHeights.OFF), self.wb, self.ib)
        got = {k: hashlib.sha256(np.ascontiguousarray(s[k]).tobytes()).hexdigest() for k in self.PINNED_2_0_0}
        self.assertEqual((GENERATOR_VERSION, got), ("2.0.0", self.PINNED_2_0_0),
                         "the generator's output changed: bump GENERATOR_VERSION (synth/manifest.py) and re-pin here")

    # The same at the default [synth]: height keys on (and confluent_p 0.3). Scene train/24 is an ordinary colony with a
    # raised cluster; train/18 and train/72 are confluent colonies (72 with a raised cluster).
    PINNED_ON = {1: {"image": "d028a4783774210d993d6d09acf4965c12ad36bca708f528d5623848ec1d502b",
                     "labels": "1c3e165a39bbc2c67a1e15858ba41786e817e2ea734e391e919b8da461fb9c90",
                     "dist": "bcbf2a1ab863c52a623c1ad1f1e5177d13df358f6b22a3cc3e39c5e20deab8ba"},
                 18: {"image": "0200381d7f69b2775eb6c5c3098ab3c18949b97b601228b6a0b0bbba56e1d821",
                      "labels": "320fd81a4998ed32b322205c9e8a6e448e6b5116a02fbd868e62291d8ead5840",
                      "dist": "d2af0e58284e314aa016632268894c28d85f3e9de7e91a5a35dcd5ab131659b4"},
                 24: {"image": "50aa43aa9e87c963a57458949207f33c38242e716bddbe6dcd1e9f4fac116f1c",
                      "labels": "8d409820cdd3ae2b0629af981cbde0b3e38a020d4ca8b2bf086ece8ae6124cb2",
                      "dist": "fff017800b231b4944f878c94bcae93b965f1d4369d0e38e2e216cc4ce533ae6"},
                 72: {"image": "fa1fdbda6e082d127486c0843b09c66ea9762bbfa085ed56455c0adeb8750da3",
                      "labels": "b2874d3933e90eef810104c894cdc72d890e93f365374b899f225f7cfe8e6e39",
                      "dist": "068acd3a59a8093746aa75eb5d8d382699199ba529e2f258e9932e46b370bfce"}}

    def test_the_default_generator_output_is_pinned(self):
        from segmodel.synth.manifest import GENERATOR_VERSION
        cfg = config.load([], TINY)
        got = {}
        for i in self.PINNED_ON:
            s = self.gen.generate_scene(self.D, i, "train", cfg, self.wb, self.ib)
            got[i] = {k: hashlib.sha256(np.ascontiguousarray(s[k]).tobytes()).hexdigest() for k in ("image", "labels", "dist")}
        self.assertEqual((GENERATOR_VERSION, got), ("2.0.0", self.PINNED_ON),
                         "the confluent or height path changed the default output: the synth hash covers the config "
                         "text, not this code, so bump GENERATOR_VERSION (synth/manifest.py) and re-pin PINNED_ON here")

    def test_at_most_max_clip_frac_clipped_after_the_fill_rule_over_20_scenes(self):
        rejections = 0
        for i in range(20):
            s = self.scene(i)
            m, top = s["meta"], 2 ** s["meta"]["camera"]["bits"] - 1
            rejections += m["rejections"]
            self.assertLessEqual(m["result"]["clipped_frac"], self.cfg["synth"]["max_clip_frac"])
            self.assertEqual(m["rejections"], m["attempts"]["geometry"] + m["attempts"]["camera"])
            self.assertEqual(m["seeds"]["camera"], seeds.stage_seed(self.D, i, "camera", m["attempts"]["camera"]))
            if not m["camera"]["export8"]:
                self.assertLessEqual(np.mean((s["image"] <= 0) | (s["image"] >= top)), 0.001)
        self.assertLessEqual(rejections, 2)      # the fill prior itself rarely clips (spec 13.9.3 step 5, review I20)

    def test_camera_redraws_are_counted_and_reseeded(self):
        real, calls = self.gen.render_camera, []

        def clip_twice(t, meta, wb):
            calls.append(meta["camera"]["noise_seed"])
            image, clipped = real(t, meta, wb)
            return image, (1.0 if len(calls) <= 2 else clipped)

        with mock.patch.object(self.gen, "render_camera", clip_twice):
            m = self.scene(3)["meta"]
        self.assertEqual((m["attempts"]["camera"], m["rejections"]), (2, m["attempts"]["geometry"] + 2))
        self.assertEqual(calls, [seeds.stage_seed(self.D, 3, "camera", a) for a in range(3)])
        self.assertEqual(m["seeds"]["camera"], calls[-1])
        with mock.patch.object(self.gen, "render_camera", lambda t, meta, wb: (t, 1.0)):
            with self.assertRaisesRegex(self.gen.SceneError, r"scene train/3 .*20 camera redraws"):
                self.scene(3)

    def test_an_unsettled_colony_is_redrawn_three_times_then_refused(self):
        real = G.draw_geometry

        def unsettled_until(k):
            def draw(D, i, cfg, p_nm=None, a=0):
                p, caps, debris, meta = real(D, i, cfg, p_nm=p_nm, a=a)
                return p, caps, debris, {**meta, "settled": a >= k}
            return draw

        with mock.patch.object(G, "draw_geometry", unsettled_until(2)):
            m = self.scene(1)["meta"]
        self.assertEqual(m["attempts"]["geometry"], 2)
        self.assertEqual(m["seeds"]["geometry"], seeds.stage_seed(self.D, 1, "geometry", 2))
        self.assertEqual(m["rejections"], 2 + m["attempts"]["camera"])
        with mock.patch.object(G, "draw_geometry", unsettled_until(4)):
            with self.assertRaisesRegex(self.gen.SceneError, r"scene train/1 .*unsettled after 3 redraws"):
                self.scene(1)

    def test_processed_8_bit_export_holds_integers_0_to_255(self):
        img = self.scene(0, override={"export8": True})["image"]
        self.assertEqual(img.dtype, np.float32)
        np.testing.assert_array_equal(img, np.round(img))
        self.assertEqual((float(img.min()), float(img.max())), (0.0, 255.0))

    def test_render_from_meta_alone_reproduces_the_scene_bit_for_bit(self):
        for i in (0, 1):
            s = self.scene(i)
            r = self.gen.render_from_meta(json.loads(json.dumps(s["meta"])), self.wb, self.ib)
            for k in ("image", "labels", "dist"):
                self.assertEqual(r[k].dtype, s[k].dtype)
                np.testing.assert_array_equal(r[k], s[k])
            self.assertEqual(r["meta"], s["meta"])
        self.assertEqual((s["image"].dtype, s["labels"].dtype, s["dist"].dtype), (np.float32, np.uint16, np.float32))

    def test_overrides_force_drawn_values_and_non_square_canvases(self):
        s = self.scene(2, override={"pixel_nm": 65.0, "size_px": 64, "size_py": 48})
        m = s["meta"]
        self.assertEqual((s["image"].shape, s["labels"].shape, s["dist"].shape), ((48, 64),) * 3)
        self.assertEqual((m["pixel_size_nm"], m["scene"]["size_py"], m["grid"]["spec"]["height"]), (65.0, 48, 48))
        up = m["grid"]["upscale"]
        self.assertEqual((m["grid"]["x0"], m["grid"]["y0"]), (16 * up, 16 * up))
        self.assertEqual(m["grid"]["canvas_cells"], [(48 + 32) * up, (64 + 32) * up])
        self.assertGreaterEqual(m["grid"]["ny"], m["grid"]["canvas_cells"][0])
        self.assertGreaterEqual(m["grid"]["nx"], m["grid"]["canvas_cells"][1])
        plain = self.scene(2)["meta"]
        per_cell = ("cell_dn", "cell_mu", "cell_mid_height_um", "focus_um")
        self.assertEqual({k: v for k, v in m["optics"].items() if k not in per_cell},
                         {k: v for k, v in plain["optics"].items() if k not in per_cell})
        self.assertEqual((m["illumination"], m["seeds"]), (plain["illumination"], plain["seeds"]))
        with self.assertRaisesRegex(ValueError, "not drawn values"):
            self.scene(2, override={"pixle_nm": 65.0})


class TestEdgeProfileFit(unittest.TestCase):
    OFFS = None

    @classmethod
    def setUpClass(cls):
        from segmodel.synth import measure_real
        cls.mr = measure_real
        cls.offs = measure_real.OFFS[measure_real.OFFS >= -2]

    def test_the_fit_recovers_a_known_core_and_halo_within_10_percent_and_on_no_bound(self):
        for c, s1, h, s2 in ((0.9, 1.6, 0.35, 4.0), (0.5, 1.2, 0.2, 3.0), (1.4, 2.0, 0.6, 5.0), (1.0, 1.5, 0.5, 3.5)):
            rel = self.mr.profile_model(self.offs, c, s1, h, s2, 7.14)
            f = self.mr.fit_edge_profile(self.offs, rel, 7.14)
            self.assertAlmostEqual(f["c"] / c, 1.0, delta=0.1, msg=(c, h, f))
            self.assertAlmostEqual(f["h"] / h, 1.0, delta=0.1, msg=(c, h, f))
            self.assertEqual(f["on_bound"], [], (c, h, f))
            self.assertEqual(f["hinge_active"], [], (c, h, f))          # amplitudes under the cap: the data decided

    def test_a_flat_plateau_is_held_at_the_cap_and_reported_not_run_to_the_bounds(self):
        # a profile that only a huge core cancelled by a huge halo can follow: a flat 0.2 plateau, no structure
        flat = np.full(len(self.offs), 0.2)
        f = self.mr.fit_edge_profile(self.offs, flat, 7.14)
        self.assertLessEqual(max(f["c"], f["h"]), self.mr.FIT_CAP + 0.1, f)         # the hinge holds the core near the cap
        self.assertEqual(f["hinge_active"], ["c"], f)                               # ... and the result says so
        self.assertEqual(f["on_bound"], ["sigma1_px"], f)                           # the width ran to its bound: not a measurement
        free = self.mr.fit_edge_profile(self.offs, flat, 7.14, hinge=0.0)           # without the hinge the core runs to its bound
        self.assertIn("c", free["on_bound"], free)

    def test_a_halo_above_the_cap_is_reported_as_set_by_the_hinge(self):
        # shaped like the real Targeting profile (core 1.4, 1.06 px; halo 3.81 px) but with a halo the cap does not allow
        rel = self.mr.profile_model(self.offs, 1.4, 1.06, 1.8, 3.81, 7.14)
        f = self.mr.fit_edge_profile(self.offs, rel, 7.14)
        self.assertGreater(f["h"], self.mr.FIT_CAP)
        self.assertLess(f["h"], 1.7)                                                # held near the cap, not at the true 1.8
        self.assertEqual((f["hinge_active"], f["on_bound"]), (["h"], []), f)

    def test_halo_width_and_edge_statistics_of_a_hand_made_profile(self):
        o = self.mr.OFFS
        p = 0.4 + 0.4 * np.exp(-(o / 1.5) ** 2) - 0.2 * np.exp(-((np.abs(o) - 4.0) / 1.0) ** 2) * (o > 0)
        st = self.mr.edge_stats(p, 0.4)
        self.assertAlmostEqual(st["peak_n"], 0.8, places=2)
        self.assertAlmostEqual(st["min_n"], float(p[o >= -2].min()))
        self.assertAlmostEqual(st["fwhm_px"], 2 * 1.5 * np.sqrt(np.log(2)) * 1.0, delta=0.6)
        self.assertGreater(st["halo_px"], 1.0)
        self.assertLess(st["halo_px"], 6.0)
        self.assertFalse(st["halo_censored"])                   # the dip closes inside the window
        dark = self.mr.edge_stats(0.4 - 0.2 * np.exp(-(o / 1.5) ** 2), 0.4)
        self.assertNotIn("fwhm_px", dark)                       # a dark cell has no bright peak to measure

    def test_a_halo_that_runs_to_the_end_of_the_window_is_marked_censored(self):
        o = self.mr.OFFS
        closed = 0.4 + 0.4 * np.exp(-(o / 1.5) ** 2) - 0.1 * ((o > 3) & (o < 8))
        open_ = 0.4 + 0.4 * np.exp(-(o / 1.5) ** 2) - 0.1 * (o > 3)           # still below the background at o[-1]
        self.assertEqual(self.mr.halo_width(o, closed, 0.4), (4.5, False))
        width, censored = self.mr.halo_width(o, open_, 0.4)
        self.assertEqual((width, censored), (11.0, True))                      # 11 px is a lower bound on the halo's width
        self.assertEqual(self.mr.halo_width(o, 0.4 + 0.4 * np.exp(-(o / 1.5) ** 2), 0.4), (0.0, False))
        st = self.mr.edge_stats(open_, 0.4)
        self.assertEqual((st["halo_px"], st["halo_censored"]), (11.0, True))

    def test_the_envelope_row_and_line_say_censored_beside_the_verdict(self):
        stats = [{"halo_px": float(v), "halo_censored": v >= 11.0} for v in np.linspace(0.0, 11.0, 21)]
        t = self.mr.envelope_table({"T": {"halo_px": 12.0, "halo_censored": True}, "S": {"halo_px": 2.0, "halo_censored": False}}, stats)
        row = t["halo_px"]
        self.assertEqual(row["verdict"], {"T": "OUT (above)", "S": "IN"})
        self.assertEqual((row["censored"], row["n_censored"]), ({"T": True, "S": False}, 1))
        line = self.mr.envelope_line("halo_px", row)
        self.assertIn("T 12.000 OUT (above) (censored: the dip reaches the window end)", line)
        self.assertNotIn("S 2.000 IN (censored", line)

    def test_the_envelope_count_must_be_a_positive_integer(self):
        for bad in ("0", "-3", "x"):
            err = io.StringIO()
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as c:
                self.mr.main(["--envelope", bad])
            self.assertEqual(c.exception.code, 2, bad)
            self.assertIn("--envelope", err.getvalue())

    def test_the_envelope_table_says_in_or_out_with_the_side(self):
        stats = [{"peak_n": v, "noise_frac": 0.02} for v in np.linspace(0.5, 0.9, 41)]
        t = self.mr.envelope_table({"f": {"peak_n": 0.7, "noise_frac": 0.5}, "g": {"peak_n": 0.1}}, stats)
        self.assertEqual(t["peak_n"]["verdict"], {"f": "IN", "g": "OUT (below)"})
        self.assertEqual(t["noise_frac"]["verdict"], {"f": "OUT (above)"})
        self.assertAlmostEqual(t["peak_n"]["p5_p95"][0], 0.52, places=6)
        self.assertEqual(t["halo_px"]["n"], 0)                  # no scene measured it: no verdict, no crash
        self.assertNotIn("verdict", t["halo_px"])

    def test_the_isolated_edge_profile_fit_of_the_real_targeting_field_is_off_its_bounds(self):
        try:
            sets = self.mr.load_sets()
        except SegmodelError as e:
            self.skipTest(f"{e}")
        img, fiji = sets["cas12a-targeting"]
        m, _, iso, _ = self.mr.field_measures(img.astype(np.float64), fiji.astype(np.int32))
        med = np.median(iso, 0)
        rel = (med * (m["P99"] - m["P1"]) + m["P1"]) / m["bg_B_adu"] - 1
        f = self.mr.fit_edge_profile(self.mr.OFFS[self.mr.OFFS >= -2], rel[self.mr.OFFS >= -2], 0.85 / self.mr.PX_UM)
        self.assertEqual(f["on_bound"], [], f)
        self.assertEqual(f["hinge_active"], [n for n in ("c", "h") if f[n] > self.mr.FIT_CAP], f)   # a regularised value says so


@unittest.skipUnless(HAVE_NODE and MODULE.is_file(), NEEDS)
class TestEnvelope(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from segmodel.synth import measure_real
        cls.mr = measure_real
        cls.cfg = config.load([])
        _bridges(cls)

    def test_every_statistic_of_a_generator_rendered_field_is_inside_the_envelope(self):
        env = self.mr.envelope_scenes(24, self.cfg, self.wb, self.ib, size_px=192)
        held = self.mr.envelope_scenes(9, self.cfg, self.wb, self.ib, first=self.mr.ENVELOPE_FIRST_INDEX + 500, size_px=192)
        real = {"held-out": {k: float(np.median([d[k] for d in held if k in d]))
                             for k in self.mr.STATS if any(k in d for d in held)}}
        t = self.mr.envelope_table(real, env)
        for k, row in t.items():
            if k in real["held-out"]:
                self.assertEqual(row["verdict"]["held-out"], "IN", (k, row))
        self.assertIn("peak_n", real["held-out"])               # the held-out scenes did have isolated cells

    def test_the_command_writes_envelope_json_outside_the_runs_folder(self):
        tmp = tempfile.mkdtemp(prefix="segmodel-env-")
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        (Path(tmp) / "vendor").mkdir()
        shutil.copy(MODULE, Path(tmp) / SRC.dest)
        ctx = cli.context(cli._parser().parse_args(["synth", "--work-dir", tmp]))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.mr.envelope(ctx, 2, real={"fake": {"noise_frac": 0.02, "span_frac": 0.7, "halo_px": 12.0, "halo_censored": True}},
                             size_px=128)
        f = Path(tmp) / "envelope" / "envelope.json"
        d = json.loads(f.read_text(encoding="utf-8"))
        self.assertEqual((d["n_scenes"], d["pixel_nm"], set(d["statistics"])), (2, 119.0, set(self.mr.STATS)))
        self.assertEqual(d["statistics"]["halo_px"]["censored"], {"fake": True})        # stored beside the verdict
        self.assertIn("noise_frac", out.getvalue())
        self.assertFalse((Path(tmp) / "runs").exists())


class TestSynthHash(unittest.TestCase):
    ALT = {"seed": 1, "test_seed": 2, "n_train": 7, "n_val": 3, "n_test": 4, "size_px": 65, "margin_px": 17,
           "bf_quality": 2, "bf_upscale": 3, "slice_um": 0.3, "width_um": [0.9, 0.08], "length_um": [2.4, 0.3],
           "fill": [0.1, 0.6], "max_clip_frac": 0.002, "prnu_pct": [0.0, 2.0], "zernike_sigma_waves": 0.04,
           "focus_offset_um": [-0.5, 0.5], "confluent_p": 0.5, "confluent_cover": [0.4, 0.9],
           "height_field_um": [0.0, 0.5], "raised_p": 0.5, "raised_dz_um": [1.0, 2.0]}

    def test_the_synth_hash_follows_every_synth_value_and_its_inputs(self):
        from segmodel.synth import manifest as mf
        DEFAULTS = config.load([])
        self.assertEqual(set(self.ALT), set(config.SCHEMA["synth"]) - {"node_workers"})   # a new key needs a row
        base = mf.synth_hash(DEFAULTS, "m", "s")
        for k, v in self.ALT.items():
            cfg = json.loads(json.dumps(DEFAULTS))
            cfg["synth"][k] = v
            self.assertNotEqual(mf.synth_hash(cfg, "m", "s"), base, k)
        self.assertEqual(mf.synth_hash(config.load([], ["synth.node_workers=3"]), "m", "s"), base)
        # [model]'s pixel-size range: every scene's pixel size is drawn from it (geometry step 0)
        for k, v in (("pixel_size_min_nm", 60.0), ("pixel_size_max_nm", 170.0)):
            cfg = json.loads(json.dumps(DEFAULTS))
            cfg["model"][k] = v
            self.assertNotEqual(mf.synth_hash(cfg, "m", "s"), base, k)
        self.assertEqual(mf.synth_hash(config.load([], ["model.base_channels=8"]), "m", "s"), base)
        self.assertNotEqual(mf.synth_hash(DEFAULTS, "m2", "s"), base)
        self.assertNotEqual(mf.synth_hash(DEFAULTS, "m", "s2"), base)
        with mock.patch.object(mf, "GENERATOR_VERSION", "9.9.9"):
            self.assertNotEqual(mf.synth_hash(DEFAULTS, "m", "s"), base)

    # synth_hash(default config, "m", "s") before [synth.stress] existed: the keys at their defaults keep every dataset.
    DEFAULT_HASH = "5dec9c71221696c864892517886dcdd9a1d5733bbecc1656b2ed92af0b12235d"
    STRESS_ALT = {"colony_n": [200, 400], "area_fraction": [0.1, 0.5], "p_scattered": 0.0, "shot_scale": 2.0,
                  "read_scale": 2.0}

    def test_stress_keys_enter_the_synth_hash_only_away_from_their_defaults(self):
        from segmodel.synth import manifest as mf
        DEFAULTS = config.load([])
        self.assertEqual(set(self.STRESS_ALT), set(config.SCHEMA["synth.stress"]))   # a new key needs a row
        self.assertEqual(mf.synth_hash(DEFAULTS, "m", "s"), self.DEFAULT_HASH)
        self.assertEqual(mf.synth_hash(config.load([], ["synth.stress.p_scattered=0.6"]), "m", "s"), self.DEFAULT_HASH)
        for k, v in self.STRESS_ALT.items():
            cfg = json.loads(json.dumps(DEFAULTS))
            cfg["synth.stress"][k] = v
            self.assertNotEqual(mf.synth_hash(cfg, "m", "s"), self.DEFAULT_HASH, k)
            self.assertIn(f"[synth.stress]\n{k} = ", mf.config_text(cfg))

    @unittest.skipUnless(HAVE_NODE, "needs Node.js 20+ on the PATH (nodejs.org)")
    def test_an_unrelated_edit_of_webSMLM_html_keeps_the_slice_hash(self):
        from segmodel.bridge import Bridge
        html = (KIT.parents[1] / "webSMLM.html").read_text(encoding="utf-8")
        self.assertIn("function segPercentile(", html)
        self.assertIn("6.283185307179586*u()", html)
        with tempfile.TemporaryDirectory() as d:
            shas = []
            for text in (html, html.replace("function segPercentile(", "function segPercentile(/* edited */", 1),
                         html.replace("6.283185307179586*u()", "6.2831853071795860*u()", 1)):
                Path(d, "webSMLM.html").write_text(text, encoding="utf-8")
                with Bridge(html=Path(d, "webSMLM.html")) as b:
                    shas.append((b.info["html_sha256"], b.info["sliced_sha256"]))
        self.assertNotEqual(shas[0][0], shas[1][0])
        self.assertEqual(shas[0][1], shas[1][1])          # an unrelated function: same data
        self.assertNotEqual(shas[0][1], shas[2][1])       # a camera function: new data


@unittest.skipUnless(HAVE_NODE and MODULE.is_file(), NEEDS)
class TestSynthCommand(unittest.TestCase):
    """Two tiny datasets (spec 14's --verify config), made with 2 and 3 pool workers."""

    @classmethod
    def setUpClass(cls):
        tmp = tempfile.mkdtemp(prefix="segmodel-synth-")
        cls.addClassCleanup(shutil.rmtree, tmp, ignore_errors=True)
        cls.ctx, cls.out = {}, {}
        for n in (2, 3):
            root = Path(tmp) / f"w{n}"
            (root / "vendor").mkdir(parents=True)
            shutil.copy(MODULE, root / SRC.dest)
            cls.ctx[n] = cls.context(root, f"synth.node_workers={n}")
            cli.run_step(cls.ctx[n], "synth")
            cls.out[n] = cls.ctx[n].work.synth(cli.synth_inputs(cls.ctx[n]))

    @staticmethod
    def context(root, *sets, verify=None):
        argv = ["synth", "--work-dir", str(root)] + [a for s in (*TINY, *sets) for a in ("--set", s)]
        return cli.context(cli._parser().parse_args(argv + (["--verify", str(verify)] if verify else [])))

    def manifest(self, n):
        return json.loads((self.out[n] / "manifest.json").read_text(encoding="utf-8"))

    def test_per_scene_arrays_do_not_depend_on_the_worker_count(self):
        a, b = ({(e["split"], e["index"]): e for e in self.manifest(n)["scenes"]} for n in (2, 3))
        self.assertEqual(len(a), 10)
        self.assertEqual(sorted(a), sorted(b))
        for k in a:
            self.assertEqual({f: a[k]["sha256"][f] for f in ("image", "labels", "dist")},
                             {f: b[k]["sha256"][f] for f in ("image", "labels", "dist")}, k)
            self.assertEqual((a[k]["seeds"], a[k]["rejections"]), (b[k]["seeds"], b[k]["rejections"]))

    def test_manifest_schema_layout_and_marker(self):
        from segmodel.synth import manifest as mf
        m = self.manifest(2)
        self.assertEqual(list(m), list(mf.KEYS))
        self.assertEqual(m["synth_hash"], self.out[2].name)
        self.assertEqual((m["seed"], m["test_seed"], m["generator_version"]), (20261110, 20261111, "2.0.0"))
        self.assertEqual(set(m["insiliscope"]), {"commit", "version", "abi", "world_version", "module_sha256"})
        self.assertEqual((m["insiliscope"]["abi"], m["insiliscope"]["module_sha256"]), (20, SRC.sha256))
        self.assertEqual(set(m["websmlm"]), {"html_sha256", "build", "sliced_sha256"})
        self.assertEqual(m["config_text"], mf.config_text(self.ctx[2].cfg))
        self.assertEqual(set(m["generation"]), {"scenes_per_s", "workers", "size_px"})
        self.assertEqual((m["generation"]["workers"], m["generation"]["size_px"]), (2, 64))
        self.assertGreater(m["generation"]["scenes_per_s"], 0)
        self.assertEqual([(e["split"], e["index"]) for e in m["scenes"]],
                         [("train", i) for i in range(6)] + [("val", 6), ("val", 7), ("test", 0), ("test", 1)])
        for e in m["scenes"]:
            self.assertEqual(set(e), {"index", "split", "seeds", "rejections", "sha256"})
            self.assertEqual(set(e["seeds"]), {"geometry", "optics", "illumination", "camera", "scale"})
            d = self.out[2] / e["split"] / str(e["index"])
            self.assertEqual(e, mf.entry(d, e["split"], e["index"]))
            img, lab, dist = (imageio.read(d / f"{k}.tif") for k in ("image", "labels", "dist"))
            self.assertEqual((img.dtype, lab.dtype, dist.dtype, img.shape), (np.float32, np.uint16, np.float32, (64, 64)))
            meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
            self.assertEqual((meta["split"], meta["index"], meta["pixel_size_nm"]),
                             (e["split"], e["index"], meta["geometry"]["pixel_nm"]))
        self.assertEqual(list(mf.scenes(self.out[2])), m["scenes"])
        self.assertTrue(cli.up_to_date(self.ctx[2], "synth"))
        from segmodel.train.data import synth_directory              # train and eval find the same folder
        self.assertEqual(synth_directory(self.ctx[2]), self.out[2])
        moved = self.context(self.ctx[2].work.root, "model.pixel_size_max_nm=170.0")
        self.assertNotEqual(cli.synth_inputs(moved), self.out[2].name)   # a new pixel-size range is a new dataset
        self.assertFalse(cli.up_to_date(moved, "synth"))

    def test_verify_passes_and_catches_a_changed_scene(self):
        with tempfile.TemporaryDirectory() as d:                 # its own copy: the failing run drops the marker
            root = Path(d) / "w"
            shutil.copytree(self.ctx[2].work.root, root)
            ctx = self.context(root, verify=4)
            marker = cli.marker_path(ctx, "synth").read_bytes()
            cli.run_step(ctx, "synth")                            # passes, keeps the marker
            self.assertEqual(cli.marker_path(ctx, "synth").read_bytes(), marker)
            img = ctx.work.synth(self.out[2].name) / "train" / "0" / "image.tif"
            imageio.write(img, imageio.read(img) + np.float32(1))
            with self.assertRaisesRegex(SegmodelError, r"--verify: scene train/0 renders differently"):
                cli.run_step(ctx, "synth")

    def _run(self, n):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cli.run_step(self.ctx[n], "synth")
        return out.getvalue()

    def test_a_stopped_run_resumes_without_half_scenes_and_keeps_the_first_runs_record(self):
        before = self.manifest(3)
        split = self.out[3] / "train"
        shutil.rmtree(split / "2")
        (split / ".tmp-4-99999").mkdir()                          # a scene a stopped worker left half written
        (split / ".tmp-4-99999" / "image.tif").write_bytes(b"half")
        self._run(3)
        self.assertEqual(self.manifest(3), before)               # scenes appended; kit commit, node, numpy, rate kept
        self.assertEqual(sorted(p.name for p in split.iterdir()), [str(i) for i in range(6)])
        (self.out[3] / "manifest.json").unlink()                  # stopped before its first manifest write
        log = self._run(3)
        m = self.manifest(3)
        self.assertEqual(m["scenes"], before["scenes"])
        self.assertEqual(m["generation"], {"scenes_per_s": None, "workers": None, "size_px": 64})
        self.assertIn("leakage: not compared (no real sets prepared)", log)
        self.assertNotIn("clean", log)
        report = {"clean": True, "checks": [{"synth_dir": str(self.out[3]), "compared": True, "n_real": 3}]}
        with mock.patch("segmodel.prepare.image_leakage", return_value=report):
            self.assertIn("leakage check against 3 prepared real test images: clean", self._run(3))

    def test_a_worker_whose_isc_bridge_fails_closes_its_websmlm_bridge(self):
        gen, started = _gen(), []
        real = gen.Bridge

        def spy():
            started.append(real())
            return started[-1]

        try:
            with mock.patch.object(gen, "Bridge", spy), mock.patch.object(gen, "IscBridge",
                                                                          side_effect=BridgeError("no module")), \
                    mock.patch.object(gen.signal, "signal"), mock.patch.object(gen.util, "Finalize"):
                gen._init_worker("m", "s")
            self.assertEqual(len(started), 1)
            self.assertIsNotNone(started[0]._p.poll())            # closed: its Node process has ended
            self.assertNotIn("wb", gen._W)
            self.assertIn("BridgeError: no module", gen._W["error"])
            with self.assertRaisesRegex(gen.SceneError, "bridges did not start"):
                gen._job(("out", "train", 1, 0, {}))
        finally:
            for b in started:
                b.close()
            gen._W.clear()


class TestWriteScene(unittest.TestCase):
    SCENE = {"image": np.zeros((4, 4), np.float32), "labels": np.zeros((4, 4), np.uint16),
             "dist": np.zeros((4, 4), np.float32), "meta": {"seeds": {"geometry": 1}, "rejections": 0}}

    def test_a_briefly_held_temp_folder_is_renamed_after_retries_else_named(self):
        gen, real, calls = _gen(), os.rename, []

        def held(n):
            def rename(a, b):
                calls.append(a)
                if len(calls) <= n:
                    raise PermissionError(13, "The process cannot access the file")
                return real(a, b)
            return rename

        with tempfile.TemporaryDirectory() as d, mock.patch.object(gen.time, "sleep"):
            with mock.patch.object(gen.os, "rename", held(2)):
                gen.write_scene(d, "train", 0, self.SCENE)
            self.assertEqual(len(calls), 3)
            self.assertTrue(Path(d, "train", "0", "image.tif").is_file())
            calls.clear()
            with mock.patch.object(gen.os, "rename", held(99)):
                with self.assertRaisesRegex(gen.SceneError, r"cannot rename .*after 5 tries"):
                    gen.write_scene(d, "train", 1, self.SCENE)
            self.assertEqual(len(calls), 5)


def _edt_before_shared_helper(m):
    """The distance expression rasterise_lattice wrote inline before it used normalised_edt (the reference)."""
    e = ndimage.distance_transform_edt(m)
    return (e / e.max()).astype(np.float32)


def _rasterise_lattice_before_shared_helper(caps, n_px, p_um, g):
    """The reference for the whole-function check: rasterise_lattice with its EDT written inline, a verbatim copy of
    its body from before it used normalised_edt (the docstring dropped)."""
    ny, nx = R._shape(n_px)
    s = p_um / g
    lab = np.zeros((ny * g, nx * g), np.int32)
    dist = np.zeros((ny * g, nx * g), np.float32)
    for k, c in enumerate(caps, 1):
        ax, ay, bx, by, r = float(c["ax"]), float(c["ay"]), float(c["bx"]), float(c["by"]), float(c["r"])
        x0, x1 = int(np.floor((min(ax, bx) - r) / s)) - 1, int(np.ceil((max(ax, bx) + r) / s)) + 1
        y0, y1 = int(np.floor((min(ay, by) - r) / s)) - 1, int(np.ceil((max(ay, by) + r) / s)) + 1
        cx0, cx1, cy0, cy1 = max(x0, 0), min(x1, nx * g), max(y0, 0), min(y1, ny * g)
        if cx0 >= cx1 or cy0 >= cy1:
            continue
        yy, xx = np.mgrid[y0:y1, x0:x1]
        m = G._pt_seg((xx + 0.5) * s, (yy + 0.5) * s, ax, ay, bx, by) <= r
        if not m.any():
            continue
        e = ndimage.distance_transform_edt(m)
        e = (e / e.max()).astype(np.float32)
        sub = np.s_[cy0 - y0:cy1 - y0, cx0 - x0:cx1 - x0]
        win = np.s_[cy0:cy1, cx0:cx1]
        put = m[sub] & (lab[win] == 0)
        lab[win][put] = k
        dist[win][put] = e[sub][put]
    return lab, dist


class TestRasteriseSharedDistance(unittest.TestCase):
    """rasterise_lattice takes its instance distance from train.instance_targets.normalised_edt, which pads a mask
    that touches the grid edge with background. The window mask has one sample of margin on every side, so the
    padding path is never taken and each value equals the former inline expression bit for bit."""

    @staticmethod
    def random_capsule(rng, s, ext):
        """One capsule row (ax, ay, bx, by, r) in um, its centre up to 1 um outside the (ey, ex) um field. Kinds:
        free orientation; axis-aligned; ends and radius on half-sample steps (s/2) of the lattice; thin, long or
        point-like."""
        kind = int(rng.integers(4))
        W, L, th = rng.uniform(0.5, 1.4), rng.uniform(1.0, 8.0), rng.uniform(0.0, np.pi)
        if kind == 1:
            th = float(rng.choice([0.0, np.pi / 2]))
        if kind == 3:
            W = rng.uniform(0.02, 0.3)
            L = float(rng.choice([W, rng.uniform(W, 12.0)]))
        cx, cy = rng.uniform(-1.0, ext[1] + 1.0), rng.uniform(-1.0, ext[0] + 1.0)
        h = (max(L, W) - W) / 2
        row = [cx - h * np.cos(th), cy - h * np.sin(th), cx + h * np.cos(th), cy + h * np.sin(th), W / 2]
        if kind == 2:
            row = [round(v / (s / 2)) * (s / 2) for v in row]
            row[4] = max(row[4], s / 2)
        return row

    @staticmethod
    def window_masks(caps, n_px, p_um, g):
        """The masks rasterise_lattice hands normalised_edt (its real window masks), and its result."""
        seen, real = [], R.normalised_edt

        def spy(m):
            seen.append(m)
            return real(m)

        with mock.patch.object(R, "normalised_edt", spy):
            out = R.rasterise_lattice(caps, n_px, p_um, g)
        return seen, out

    def test_window_mask_never_touches_its_border_and_the_helper_is_bit_identical(self):
        rng, canvas, n_caps, n_masks = np.random.default_rng(20261127), (48, 64), 3000, 0
        for i in range(n_caps):
            p = float(rng.choice([0.065, 0.1, 0.16])) if i % 3 == 0 else float(rng.uniform(0.065, 0.16))
            g = int(rng.choice([2, 4, 6]))
            row = self.random_capsule(rng, p / g, (canvas[0] * p, canvas[1] * p))
            for m in self.window_masks(G.capsules([row]), canvas, p, g)[0]:
                n_masks += 1
                for side, edge in (("top", m[0]), ("bottom", m[-1]), ("left", m[:, 0]), ("right", m[:, -1])):
                    self.assertFalse(edge.any(), f"capsule {i} {row} p={p} g={g}: the window mask touches its {side} edge")
                old, new = _edt_before_shared_helper(m), normalised_edt(m)
                self.assertEqual((old.dtype, new.dtype), (np.float32, np.float32))
                self.assertTrue(np.array_equal(old, new), f"capsule {i} {row} p={p} g={g}")
                self.assertEqual(old.tobytes(), new.tobytes(), f"capsule {i} {row} p={p} g={g}")
        self.assertGreaterEqual(n_masks, int(0.8 * n_caps))      # most capsules reach the canvas: the check is not vacuous

    def test_the_padding_path_changes_values_for_a_mask_that_touches_the_edge(self):
        m = np.zeros((9, 9), bool)
        m[:, :5] = True                                          # touches the top, bottom and left edges
        self.assertFalse(np.array_equal(_edt_before_shared_helper(m), normalised_edt(m)))

    def test_rasterise_lattice_equals_its_inline_version_on_seeded_lattices(self):
        cfg, lattices = config.load([], TINY), []
        mg, sx = cfg["synth"]["margin_px"], cfg["synth"]["size_px"]
        sy = cfg["synth"].get("size_py", sx)
        for i in range(60):                                      # drawn scenes: scattered, colonies, confluent, septa
            p_nm, caps, _, _ = G.draw_geometry(11, i, cfg)
            lattices.append((caps, (sy + 2 * mg, sx + 2 * mg), p_nm / 1000, (4, 4, 2, 6)[i % 4]))
        rng = np.random.default_rng(20261128)
        for i in range(140):                                     # dense random fields: overlaps, cells cut by the edge
            p, g = float(rng.uniform(0.065, 0.16)), (4, 2, 6, 4)[i % 4]
            canvas = (int(rng.integers(24, 80)), int(rng.integers(24, 80)))
            rows = [self.random_capsule(rng, p / g, (canvas[0] * p, canvas[1] * p)) for _ in range(int(rng.integers(5, 40)))]
            lattices.append((G.capsules(rows), canvas, p, g))
        cut = overlapping = 0
        for k, (caps, canvas, p, g) in enumerate(lattices):
            lab_a, dist_a = _rasterise_lattice_before_shared_helper(caps, canvas, p, g)
            lab_b, dist_b = R.rasterise_lattice(caps, canvas, p, g)
            self.assertEqual((lab_a.dtype, dist_a.dtype), (lab_b.dtype, dist_b.dtype))
            self.assertTrue(np.array_equal(lab_a, lab_b), f"lattice {k}: labels")
            self.assertTrue(np.array_equal(dist_a, dist_b), f"lattice {k}: dist")
            self.assertEqual(dist_a.tobytes(), dist_b.tobytes(), f"lattice {k}: dist bytes")
            cut += bool((np.minimum(caps["ax"], caps["bx"]) - caps["r"] < 0).any())
            overlapping += bool(len(caps) > 1 and nn_gaps(caps).min() < 0)
        self.assertGreaterEqual(len(lattices), 200)
        self.assertGreater(cut, 0)
        self.assertGreater(overlapping, 0)


if __name__ == "__main__":
    unittest.main()
