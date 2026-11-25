"""Synthetic geometry and rasterisation (spec 13.9.3 steps 0-2): packing, septa, debris, the 50 % label rule,
per-instance distance targets and volume fractions. Pure numpy; no Node."""
import unittest
from unittest import mock

import numpy as np

from segmodel import config, seeds
from segmodel.synth import geometry as G
from segmodel.synth import raster as R

CFG = config.load([])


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


if __name__ == "__main__":
    unittest.main()
