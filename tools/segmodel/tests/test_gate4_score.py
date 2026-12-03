"""Gate 4 scorer (segmodel.gate4.score and its command line): pooled whole-field headline, paired block bootstrap,
the ceiling of two annotators, readings taken from the intervals only. Everything runs on a synthetic stand-in
annotator (rods on a jittered lattice, in a temp dir); nothing here reads temp/ and nothing is saved as an annotation
outside a test's own temp folder."""
import contextlib
import functools
import hashlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import tifffile
from scipy import ndimage

from segmodel import imageio
from segmodel.eval import metrics as M
from segmodel.gate4 import __main__ as gate4_cli
from segmodel.gate4 import fields
from segmodel.gate4 import score as G4
from segmodel.log import SegmodelError
from segmodel.train.norm import percentile_linear

SIZE, PITCH, HALF, RADIUS = 160, 20, 7.0, 3.0   # field side, lattice pitch, rod half length and radius (px)
BOOT = 150
METRIC_NAMES = ("mAP", "F1_50", "merges_splits_per_100")
CROSS = ndimage.generate_binary_structure(2, 1)
# image id -> (index of its stand-in field, set); the key lists them in the blind order F01 = beta, F02 = alpha
FIELDS = {"alpha-set__1a2b3c4d": (0, "alpha-set"), "beta-set__5e6f7a8b": (1, "beta-set")}
LIMIT_LINES = ("The interval is a block bootstrap inside these fields: it measures cell-sampling noise, not "
               "field-to-field variation.",
               "No pass or fail is stated: gate 4 gives no number; the owner sets the margin.")


def make_truth(seed, count=60):
    """`count` non-touching capsules (rods) on a jittered 8 x 8 lattice, ids 1..count."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[:SIZE, :SIZE].astype(np.float64)
    lab = np.zeros((SIZE, SIZE), np.uint16)
    nodes = [(PITCH // 2 + PITCH * i, PITCH // 2 + PITCH * j) for i in range(SIZE // PITCH) for j in range(SIZE // PITCH)]
    for k, n in enumerate(sorted(rng.permutation(len(nodes))[:count]), 1):
        cy, cx = np.array(nodes[n]) + rng.uniform(-1, 1, 2)
        t = rng.uniform(0, np.pi)
        ay, ax, by, bx = cy - HALF * np.sin(t), cx - HALF * np.cos(t), cy + HALF * np.sin(t), cx + HALF * np.cos(t)
        vy, vx = by - ay, bx - ax
        s = np.clip(((yy - ay) * vy + (xx - ax) * vx) / (vy * vy + vx * vx), 0, 1)
        d = np.hypot(yy - (ay + s * vy), xx - (ax + s * vx))
        lab[(d <= RADIUS) & (lab == 0)] = k
    return lab


def jitter(lab, seed, frac, drop=0, merges=0):
    """A copy with a one-pixel erosion or dilation of a share `frac` of the cells, `drop` cells left out and `merges`
    pairs of neighbouring cells joined into one connected object."""
    rng = np.random.default_rng(seed)
    ids = [int(i) for i in np.unique(lab) if i]
    gone = {int(i) for i in rng.choice(ids, drop, replace=False)} if drop else set()
    com = {i: np.array(c) for i, c in zip(ids, ndimage.center_of_mass(lab > 0, lab, ids))}
    absorbed, free = {}, [i for i in ids if i not in gone]
    for _ in range(merges):
        i = free.pop(int(rng.integers(len(free))))
        j = min(free, key=lambda c: np.hypot(*(com[c] - com[i])))
        free.remove(j)
        absorbed[j] = i
    out = np.zeros_like(lab)
    for i in ids:
        if i in gone:
            continue
        m = lab == i
        if rng.random() < frac:
            m = ndimage.binary_dilation(m, CROSS) if rng.random() < 0.5 else ndimage.binary_erosion(m, CROSS)
        out[m & (out == 0)] = absorbed.get(i, i)
    for j, i in absorbed.items():   # a bridge makes the pair one object
        for t in np.linspace(0, 1, int(np.hypot(*(com[i] - com[j]))) * 2 + 1):
            y, x = np.rint(com[j] + t * (com[i] - com[j])).astype(int)
            patch = out[y - 1:y + 2, x - 1:x + 2]
            patch[patch == 0] = i
    return out


def shifted(lab, dx=6):
    out = np.zeros_like(lab)
    out[:, dx:] = lab[:, :-dx]
    return out


@functools.lru_cache(maxsize=None)
def standins(k):
    """The k-th field's truth, the two stand-in annotators and the four stand-in methods (read only)."""
    t = make_truth(100 + k)
    return {"T": t, "A": jitter(t, 1 + k, 0.3, drop=2), "B": jitter(t, 11 + k, 0.2, merges=1),
            "good": jitter(t, 21 + k, 0.1), "merged": jitter(t, 31 + k, 0.0, merges=10), "shifted": shifted(t),
            "empty": np.zeros_like(t)}


def make_key(**changes):
    fl = [{"blind_id": bid, "set": FIELDS[iid][1], "image_id": iid, "source_sha256": "0" * 64,
           "pixel_size_nm": 119.0, "height": SIZE, "width": SIZE}
          for bid, iid in (("F01", "beta-set__5e6f7a8b"), ("F02", "alpha-set__1a2b3c4d"))]
    key = {"format": "webSMLM-gate4-key", "version": 1, "protocol_version": "v1", "seed": 3, "fields": fl}
    key.update(changes)
    return key


def put_annotation(folder, blind_id, arr):
    tifffile.imwrite(folder / f"{blind_id}.tif", arr)


def put_mask(folder, image_id, arr):
    np.save(folder / f"{image_id}.npy", arr)


def lay_out(root, annotators=None, methods=None):
    """key.json, one folder of `<blind id>.tif` per annotator and one folder of `<image id>.npy` per method under
    root (each given as name -> stand-in kind); returns (key path, {annotator: dir}, {method: dir})."""
    annotators = annotators or {"A": "A", "B": "B"}
    methods = methods or {m: m for m in ("good", "merged", "shifted", "empty")}
    root = Path(root)
    key = make_key()
    key_path = root / "key.json"
    key_path.write_text(json.dumps(key), encoding="utf-8")
    ann, preds = {}, {}
    for name, kind in annotators.items():
        d = ann[name] = root / f"ann_{name}"
        d.mkdir()
        for f in key["fields"]:
            put_annotation(d, f["blind_id"], standins(FIELDS[f["image_id"]][0])[kind])
        (d / "F01.png").write_bytes(b"not a label image")   # other files of the folder are ignored
        (d / "notes.txt").write_text("remarks", encoding="utf-8")
    for name, kind in methods.items():
        d = preds[name] = root / f"pred_{name}"
        d.mkdir()
        for iid, (k, _) in FIELDS.items():
            put_mask(d, iid, standins(k)[kind])
    return key_path, ann, preds


class Fixture(unittest.TestCase):
    boot = 30

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.out = self.root / "out"

    def lay_out(self, annotators=None, methods=None):
        self.key_path, self.ann, self.preds = lay_out(self.root, annotators, methods)

    def run_score(self, **kw):
        kw = {"key_path": self.key_path, "annotators": self.ann, "preds": self.preds, "out_dir": self.out,
              "boot": self.boot, **kw}
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                return G4.score(**kw)
        finally:
            self.logged = buf.getvalue()

    def refuses(self, *fragments, **kw):
        with self.assertRaises(SegmodelError) as cm:
            self.run_score(**kw)
        for f in fragments:
            self.assertIn(f, str(cm.exception))
        self.assertIn("segmodel gate4 score:", str(cm.exception))
        self.assertFalse((self.out / "gate4_report.json").exists(), "a refusal must not write a report")
        return str(cm.exception)


def metric(report, method, annotator, name):
    return report["methods"][method][annotator][name]


def difference(report, method, vs, annotator, name):
    (d,) = [d for d in report["differences"] if (d["method"], d["vs"], d["annotator"], d["metric"]) ==
            (method, vs, annotator, name)]
    return d


class TestKnownAnswers(Fixture):
    def test_annotation_equal_to_method_scores_one_and_empty_zero(self):
        self.lay_out({"A": "T"}, {"same": "T", "empty": "empty"})
        r = self.run_score()
        same, empty = r["methods"]["same"]["A"], r["methods"]["empty"]["A"]
        for name, v in (("mAP", 1.0), ("F1_50", 1.0), ("merges_splits_per_100", 0.0)):
            self.assertEqual(same[name], {"value": v, "lo": v, "hi": v}, name)
        for name in ("mAP", "F1_50", "merges_splits_per_100"):
            self.assertEqual(empty[name], {"value": 0.0, "lo": 0.0, "hi": 0.0}, name)
        self.assertEqual((same["n_gt"], same["n_pred"], empty["n_gt"], empty["n_pred"]), (120, 120, 120, 0))
        self.assertIsNone(r["ceiling"])


class TestComputation(unittest.TestCase):
    """One shared report: two annotators, four methods, BOOT draws."""

    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls._tmp.name)
        cls.key_path, cls.ann, cls.preds = lay_out(cls.root)
        with contextlib.redirect_stdout(io.StringIO()):
            cls.report = G4.score(cls.key_path, cls.ann, cls.root / "out", preds=cls.preds, boot=BOOT)

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def value(self, method, name, annotator="A"):
        return metric(self.report, method, annotator, name)["value"]

    def test_ordering_good_merged_shifted_empty(self):
        for name in ("mAP", "F1_50"):
            v = [self.value(m, name) for m in ("good", "merged", "shifted", "empty")]
            self.assertTrue(v[0] > v[1] > v[2] > v[3], (name, v))
        ms = {m: self.value(m, "merges_splits_per_100") for m in ("good", "merged", "shifted", "empty")}
        self.assertEqual(max(ms, key=ms.get), "merged", ms)

    def test_paired_difference_and_its_reading(self):
        d = difference(self.report, "shifted", "good", "A", "mAP")
        self.assertGreater(d["lo"], 0)
        self.assertEqual(d["reading"], "good above shifted (interval above zero)")
        self.assertAlmostEqual(d["value"], self.value("good", "mAP") - self.value("shifted", "mAP"), places=12)
        e = difference(self.report, "merged", "good", "B", "merges_splits_per_100")
        self.assertLess(e["hi"], 0)
        self.assertEqual(e["reading"], "good below merged (interval below zero) (lower is better)")
        self.assertEqual(len(self.report["differences"]), 3 * 3 * 3)   # three other methods, A / B / mean, three metrics

    def test_ceiling_with_two_annotators(self):
        c = self.report["ceiling"]
        self.assertEqual((c["reference"], c["other"]), ("A", "B"))
        self.assertTrue(0 < c["mAP"]["value"] < 1 and 0 < c["F1_50"]["value"] < 1, c)
        self.assertEqual((c["n_gt"], c["n_pred"]), (self.report["methods"]["good"]["A"]["n_gt"],
                                                    self.report["annotators"]["B"]["cells"]["F01"] +
                                                    self.report["annotators"]["B"]["cells"]["F02"]))

    def test_value_lies_inside_its_interval_for_all_three_metrics(self):
        for m, per in self.report["methods"].items():
            for a in ("A", "B", "mean"):
                for name in METRIC_NAMES:
                    o = per[a][name]
                    self.assertTrue(o["lo"] <= o["value"] <= o["hi"], (m, a, name, o))
        c = self.report["ceiling"]
        for name in METRIC_NAMES:
            self.assertTrue(c[name]["lo"] <= c[name]["value"] <= c[name]["hi"], (name, c[name]))
        for d in self.report["differences"]:
            self.assertTrue(d["lo"] <= d["value"] <= d["hi"], d)

    def test_a_merge_across_a_block_border_is_counted_so_nothing_needs_a_warning(self):
        # 'merged' joins neighbouring cells, many of them in different blocks: the rows keep every merge, so the
        # whole-field value is inside its interval and the report has nothing to warn about
        o = metric(self.report, "merged", "A", "merges_splits_per_100")
        self.assertTrue(o["lo"] < o["value"] < o["hi"], o)
        self.assertEqual(self.report["warnings"], [])

    def test_mean_is_the_plain_mean_of_the_annotators(self):
        for name in METRIC_NAMES:
            self.assertAlmostEqual(self.value("good", name, "mean"),
                                   (self.value("good", name, "A") + self.value("good", name, "B")) / 2, places=12)

    def test_mean_interval_is_the_interval_of_the_per_draw_mean(self):
        n_blocks = self.report["n_blocks"]
        idx = np.random.default_rng(self.report["seed"]).integers(0, n_blocks, size=(BOOT, n_blocks))
        key_fields = make_key()["fields"]

        def draws(annotator):
            refs = [standins(FIELDS[f["image_id"]][0])[annotator] for f in key_fields]
            preds = [standins(FIELDS[f["image_id"]][0])["good"] for f in key_fields]
            return G4._draws(G4._pair(refs, preds, 4)["rows"], idx)
        da, db = draws("A"), draws("B")
        differs = False
        for i, name in enumerate(METRIC_NAMES):
            lo, hi = percentile_linear((da[:, i] + db[:, i]) / 2, (2.5, 97.5))
            mean = metric(self.report, "good", "mean", name)
            self.assertEqual((mean["lo"], mean["hi"]), (float(lo), float(hi)), name)
            a, b = metric(self.report, "good", "A", name), metric(self.report, "good", "B", name)
            differs |= ((a["lo"] + b["lo"]) / 2, (a["hi"] + b["hi"]) / 2) != (mean["lo"], mean["hi"])
        self.assertTrue(differs, "averaging the annotators' interval ends must not give the same numbers")

    def test_headline_is_the_whole_field_number_and_the_identity_draw_reproduces_it(self):
        refs = [standins(k)["A"] for k in (0, 1)]
        preds = [standins(k)["good"] for k in (0, 1)]
        whole = M.summarise([M.image_metrics(r, p) for r, p in zip(refs, preds)])["pooled"]["mAP"]
        block_rows = [row for r, p in zip(refs, preds) for row in G4._block_rows(r, p, 4)]
        self.assertEqual(len(block_rows), 2 * 16)
        blocks = M.summarise(block_rows)["pooled"]["mAP"]
        self.assertTrue(0 < whole < 1, whole)
        self.assertEqual(blocks, whole)
        self.assertEqual(self.value("good", "mAP"), whole)

    def test_fields_cells_and_settings_are_reported(self):
        r = self.report
        self.assertEqual([f["blind_id"] for f in r["fields"]], ["F01", "F02"])
        self.assertEqual(r["fields"][0], {"blind_id": "F01", "set": "beta-set", "image_id": "beta-set__5e6f7a8b",
                                          "height": 160, "width": 160})
        self.assertEqual((r["format"], r["version"], r["protocol_version"]), ("webSMLM-gate4-report", 1, "v1"))
        self.assertEqual((r["seed"], r["boot"], r["grid"], r["n_blocks"]), (20261127, BOOT, 4, 32))
        self.assertEqual(list(r["annotators"]), ["A", "B"])
        self.assertEqual(r["annotators"]["A"]["cells"], {"F01": 58, "F02": 58})
        self.assertEqual(r["methods"]["empty"]["cells"], {"F01": 0, "F02": 0})
        self.assertEqual(r["methods"]["good"]["cells"], {"F01": 60, "F02": 60})
        self.assertEqual(r["limits"][2], "Annotation rules version: v1.")
        json.dumps(r, allow_nan=False)


class TestBootstrap(Fixture):
    def test_same_seed_same_numbers_other_seed_other_intervals(self):
        self.lay_out({"A": "A"}, {"good": "good", "merged": "merged"})
        a = self.run_score(seed=5)
        b = self.run_score(seed=5)
        c = self.run_score(seed=6)
        self.assertEqual(json.dumps(a), json.dumps(b))
        def ends(r):
            return [(o["lo"], o["hi"]) for per in r["methods"].values() for o in (per["A"]["mAP"], per["A"]["F1_50"])]
        self.assertNotEqual(ends(a), ends(c))
        self.assertEqual([m["A"]["mAP"]["value"] for m in a["methods"].values()],
                         [m["A"]["mAP"]["value"] for m in c["methods"].values()])   # the headline does not depend on the seed

    def test_identical_methods_differ_by_exactly_zero(self):
        self.lay_out({"A": "A", "B": "B"}, {"good": "good", "twin": "good"})
        r = self.run_score()
        for a in ("A", "B", "mean"):
            for name in ("mAP", "F1_50", "merges_splits_per_100"):
                d = difference(r, "twin", "good", a, name)
                self.assertEqual((d["value"], d["lo"], d["hi"]), (0.0, 0.0, 0.0))
                self.assertEqual(d["reading"], "not separable from twin (interval contains zero)"
                                 + (" (lower is better)" if name.startswith("merges") else ""))

    def test_one_annotator_has_no_ceiling_and_mean_equals_it(self):
        self.lay_out({"A": "A"}, {"good": "good"})
        r = self.run_score()
        self.assertIsNone(r["ceiling"])
        self.assertEqual(r["methods"]["good"]["mean"], r["methods"]["good"]["A"])
        self.assertEqual(list(r["annotators"]), ["A"])

    def test_swapping_the_annotators_keeps_the_ceiling_mAP_and_F1_values(self):
        # the whole-field values are symmetric; the block rows are not (a true positive goes to the block of the
        # reference cell, see test_a_pair_across_a_block_border...), so only the values are compared, not the intervals
        self.lay_out({"A": "A", "B": "B"}, {"good": "good"})
        ab = self.run_score()["ceiling"]
        ba = self.run_score(annotators={"B": self.ann["B"], "A": self.ann["A"]})["ceiling"]
        self.assertEqual((ba["reference"], ba["other"]), ("B", "A"))
        for name in ("mAP", "F1_50"):
            self.assertEqual(ab[name]["value"], ba[name]["value"], name)
        self.assertTrue(0 < ab["mAP"]["value"] < 1)


COUNTED = ("n_gt", "n_pred", "tp", "fp", "fn", "merges", "merged_gt", "splits", "split_fragments")


def sums(rows):
    """Every counted key of the rows summed over the blocks (the per-threshold lists element by element)."""
    return {k: (np.sum([r[k] for r in rows], axis=0).tolist() if isinstance(rows[0][k], list)
                else int(sum(r[k] for r in rows))) for k in COUNTED}


def voronoi(seed, n, size=96, holes=3):
    """A partition of the field into n cells around random points (ids with gaps) and a few background discs."""
    rng = np.random.default_rng(seed)
    pts = rng.uniform(0, size, (n, 2))
    yy, xx = np.mgrid[:size, :size]
    d = (yy[..., None] - pts[:, 0]) ** 2 + (xx[..., None] - pts[:, 1]) ** 2
    lab = (d.argmin(-1) + 1) * 3
    for cy, cx in rng.uniform(0, size, (holes, 2)):
        lab[(yy - cy) ** 2 + (xx - cx) ** 2 < 36] = 0
    return lab.astype(np.uint16)


class TestDecomposition(Fixture):
    """Ruling A4a: the block rows are an exact decomposition of the whole-field result."""

    def check(self, ref, pred, grid=4):
        rows = G4._block_rows(ref, pred, grid)
        whole = M.image_metrics(ref, pred)
        self.assertEqual(len(rows), grid * grid)
        self.assertEqual(sums(rows), {k: whole[k] for k in COUNTED})
        return rows, whole

    def test_rows_sum_to_the_whole_field_exactly_and_the_identity_draw_is_the_headline(self):
        seen = {"merges": 0, "merged_gt": 0, "splits": 0, "split_fragments": 0}
        # the last two pairs are the ceiling, in both directions
        pairs = [(a, m) for a in ("A", "B") for m in ("good", "merged", "shifted", "empty")] + [("A", "B"), ("B", "A")]
        for k in (0, 1):
            for ref_kind, pred_kind in pairs:
                ref, pred = standins(k)[ref_kind], standins(k)[pred_kind]
                for grid in (4, 3, 1, 7):
                    _, whole = self.check(ref, pred, grid)
                for key in seen:
                    seen[key] += whole[key]
        self.assertTrue(all(v > 0 for v in seen.values()), seen)   # merges and splits are really exercised
        for ref_kind, pred_kind in pairs:                          # the pooled identity draw over both fields
            refs = [standins(k)[ref_kind] for k in (0, 1)]
            preds = [standins(k)[pred_kind] for k in (0, 1)]
            pair = G4._pair(refs, preds, 4)
            np.testing.assert_array_equal(G4._numbers(pair["rows"]), pair["head"], str((ref_kind, pred_kind)))
            whole = M.summarise([M.image_metrics(r, p) for r, p in zip(refs, preds)])
            self.assertEqual(M.summarise(pair["rows"])["pooled"], whole["pooled"])
            self.assertEqual(M.summarise(pair["rows"])["split_merge"], whole["split_merge"])

    def test_random_partitions_with_merges_splits_ties_and_holes(self):
        seen = {"merges": 0, "splits": 0}
        for seed in range(12):
            a, b = voronoi(seed, 30), voronoi(100 + seed, 11)
            for ref, pred in ((a, b), (b, a), (a, a), (a, np.roll(a, 3, axis=1))):
                _, whole = self.check(ref, pred, 4)
                seen["merges"] += whole["merges"]
                seen["splits"] += whole["splits"]
        self.assertTrue(seen["merges"] > 0 and seen["splits"] > 0, seen)

    def test_rows_keep_the_keys_summarise_reads(self):
        rows, whole = self.check(standins(0)["A"], standins(0)["merged"])
        for r in rows:
            self.assertEqual(set(r), set(whole))
            self.assertEqual((r["hd95_px"], r["width_err_px"], r["foreground_iou"], r["count_error"]),
                             ([], [], 1.0, None))
            self.assertTrue(all(type(r[k]) is int for k in ("n_gt", "n_pred", "merges", "merged_gt", "splits",
                                                           "split_fragments")))
            self.assertTrue(all(type(v) is int for k in ("tp", "fp", "fn") for v in r[k]))
        self.assertEqual(len(rows[0]["tp"]), len(M.THRESHOLDS))
        M.summarise(rows)   # and summarise accepts them

    def test_a_pair_across_a_block_border_is_one_true_positive_in_the_reference_block(self):
        ref = np.zeros((SIZE, SIZE), np.uint16)
        ref[10:15, 33:46] = 1    # centroid column 39: block 0 of 4
        pred = np.zeros_like(ref)
        pred[10:15, 34:47] = 1   # centroid column 40: block 1

        def counts(r):
            return (r["n_gt"], r["n_pred"], r["tp"][0], r["fp"][0], r["fn"][0])
        rows, whole = self.check(ref, pred)
        self.assertEqual(whole["tp"][0], 1)
        self.assertEqual(counts(rows[0]), (1, 0, 1, 0, 0))
        self.assertEqual(counts(rows[1]), (0, 1, 0, 0, 0))
        swapped, _ = self.check(pred, ref)   # roles swapped: the true positive follows the new reference cell
        self.assertEqual(counts(swapped[0]), (0, 1, 0, 0, 0))
        self.assertEqual(counts(swapped[1]), (1, 0, 1, 0, 0))

    def test_unmatched_cells_go_to_their_own_blocks(self):
        ref = np.zeros((SIZE, SIZE), np.uint16)
        ref[10:15, 10:20] = 1       # block 0
        pred = np.zeros_like(ref)
        pred[130:135, 130:140] = 1  # block 15
        rows, _ = self.check(ref, pred)
        self.assertEqual((rows[0]["fn"][0], rows[0]["fp"][0], rows[15]["fp"][0], rows[15]["fn"][0]), (1, 0, 1, 0))

    def test_a_merge_and_a_split_across_a_border_are_counted_once_in_one_block(self):
        two = np.zeros((SIZE, SIZE), np.uint16)
        two[10:15, 30:37] = 1       # centroid column 33: block 0
        two[10:15, 44:51] = 2       # centroid column 47: block 1
        one = np.zeros_like(two)
        one[10:15, 30:51] = 1       # centroid column 40: block 1
        rows, whole = self.check(two, one)   # one prediction majority-covers both cells
        self.assertEqual((whole["merges"], whole["merged_gt"], whole["splits"]), (1, 2, 0))
        self.assertEqual([(i, r["merges"], r["merged_gt"]) for i, r in enumerate(rows) if r["merges"]], [(1, 1, 2)])
        rows, whole = self.check(one, two)   # one reference cell majority-contains both predictions
        self.assertEqual((whole["splits"], whole["split_fragments"], whole["merges"]), (1, 2, 0))
        self.assertEqual([(i, r["splits"], r["split_fragments"]) for i, r in enumerate(rows) if r["splits"]],
                         [(1, 1, 2)])

    def test_a_value_outside_its_interval_is_still_named(self):
        # a percentile interval of a skewed statistic from few cells per block need not contain the exact value, so
        # the report keeps a neutral guard; it cannot fire on these stand-ins (TestComputation asserts no warnings)
        inside = {"value": 1.0, "lo": 0.5, "hi": 2.0}
        outside = {"value": 5.0, "lo": 0.5, "hi": 2.0}
        good = {k: inside for k in METRIC_NAMES}
        report = {"annotators": {"A": {}}, "ceiling": None,
                  "differences": [dict(outside, method="m", annotator="A", metric="mAP")],
                  "methods": {"x": {"A": {**good, "mAP": outside}, "mean": good}}}
        text = " ".join(G4._interval_warnings(report))
        self.assertIn("x / A / mAP", text)
        self.assertIn("m / A / mAP", text)
        self.assertNotIn("border", text)
        self.assertEqual(G4._interval_warnings({**report, "differences": [], "methods": {"x": {"A": good, "mean": good}}}),
                         [])


class TestRefusals(Fixture):
    def setUp(self):
        super().setUp()
        self.lay_out({"A": "A"}, {"good": "good"})

    def test_key(self):
        bad = self.root / "bad_key.json"
        bad.write_text(json.dumps(make_key(format="something-else")), encoding="utf-8")
        self.refuses("webSMLM-gate4-key", key_path=bad)
        bad.write_text(json.dumps(make_key(version=2)), encoding="utf-8")
        self.refuses("version", key_path=bad)
        bad.write_text("{not json", encoding="utf-8")
        self.refuses("key", key_path=bad)
        bad.write_text(json.dumps(make_key(fields=[])), encoding="utf-8")
        self.refuses("usable list of fields", key_path=bad)
        dup = make_key()
        dup["fields"][1]["blind_id"] = "F01"
        bad.write_text(json.dumps(dup), encoding="utf-8")
        self.refuses("usable list of fields", key_path=bad)
        self.refuses("key", key_path=self.root / "absent.json")

    def test_annotation_folder_missing_a_field(self):
        (self.ann["A"] / "F02.tif").unlink()
        self.refuses("F02.tif", "annotator A")

    def test_tiff_extension_is_accepted(self):
        (self.ann["A"] / "F02.tif").rename(self.ann["A"] / "F02.tiff")
        self.assertEqual(self.run_score()["annotators"]["A"]["cells"]["F02"], 58)

    def test_shape_mismatch(self):
        put_annotation(self.ann["A"], "F01", np.zeros((150, 160), np.uint16))
        self.refuses("F01.tif", "150")

    def test_not_a_2d_image(self):
        put_annotation(self.ann["A"], "F01", np.zeros((SIZE, SIZE, 3), np.uint8))
        self.refuses("F01.tif", "2D")

    def test_fractional_float_mask(self):
        put_annotation(self.ann["A"], "F01", standins(1)["A"].astype(np.float32) + 0.5)
        self.refuses("F01.tif", "whole numbers")

    def test_integral_float_mask_is_accepted(self):
        put_annotation(self.ann["A"], "F01", standins(1)["A"].astype(np.float32))
        self.assertEqual(self.run_score()["annotators"]["A"]["cells"]["F01"], 58)

    def test_negative_ids(self):
        put_annotation(self.ann["A"], "F01", standins(1)["A"].astype(np.int32) - 1)
        self.refuses("F01.tif", "negative")

    def test_too_few_cells(self):
        t = standins(1)["T"].copy()
        t[t > 10] = 0
        put_annotation(self.ann["A"], "F01", t)
        self.refuses("F01.tif", "10 cells", "at least 20")

    def test_method_not_covering_a_field(self):
        (self.preds["good"] / "alpha-set__1a2b3c4d.npy").unlink()
        self.refuses("method good", "F02", "alpha-set__1a2b3c4d")

    def test_method_mask_checks(self):
        put_mask(self.preds["good"], "beta-set__5e6f7a8b", np.zeros((10, 10), np.uint8))
        self.refuses("beta-set__5e6f7a8b.npy", "10")
        put_mask(self.preds["good"], "beta-set__5e6f7a8b", standins(1)["good"].astype(np.float32) * 0.5)
        self.refuses("beta-set__5e6f7a8b.npy", "whole numbers")

    def test_a_method_with_both_npy_and_tif_is_ambiguous(self):
        tifffile.imwrite(self.preds["good"] / "beta-set__5e6f7a8b.tif", standins(1)["good"])
        self.refuses("beta-set__5e6f7a8b", "both")

    def test_no_method(self):
        self.refuses("no method", preds={})

    def test_two_model_folders_in_a_run(self):
        run = self.root / "run"
        for name in ("model__one-1.0.0", "model__two-1.0.0"):
            (run / "eval" / name).mkdir(parents=True)
        self.refuses("model__one-1.0.0", "model__two-1.0.0", run_dir=run)

    def test_run_without_a_model_folder_or_missing(self):
        run = self.root / "run"
        (run / "eval").mkdir(parents=True)
        self.refuses("model__", run_dir=run)
        self.refuses("not found", run_dir=self.root / "no-run")

    def test_names_and_counts(self):
        self.refuses("annotator", annotators={})
        self.refuses("annotator", annotators={"A": self.ann["A"], "B": self.ann["A"], "C": self.ann["A"]})
        self.refuses("mean", annotators={"mean": self.ann["A"]})
        self.refuses("name", preds={"bad name|": self.preds["good"]})
        self.refuses("boot", boot=0)
        self.refuses("grid", grid=0)


class TestWriteOrder(Fixture):
    def test_a_failure_while_rendering_leaves_the_previous_report_untouched(self):
        self.lay_out({"A": "A"}, {"good": "good"})
        self.run_score()
        old = {n: (self.out / n).read_bytes() for n in ("gate4_report.json", "gate4_report.md")}
        with mock.patch.object(G4, "_markdown", side_effect=RuntimeError("render failed")):
            with self.assertRaises(RuntimeError):
                self.run_score(seed=99)
        self.assertEqual({n: (self.out / n).read_bytes() for n in old}, old)
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), sorted(old))   # and no temp file is left behind
        self.run_score(seed=99)   # a normal run still replaces both
        self.assertNotEqual((self.out / "gate4_report.json").read_bytes(), old["gate4_report.json"])


class TestWarnings(Fixture):
    def free_spot(self, lab, h, w):
        free = ndimage.binary_erosion(lab == 0, np.ones((h + 4, w + 4), bool))
        y, x = np.argwhere(free)[0]
        return y, x

    def test_two_pieces_and_a_small_object_are_warnings_not_refusals(self):
        self.lay_out({"A": "A"}, {"good": "good"})
        a = standins(1)["A"].astype(np.uint16).copy()
        y, x = self.free_spot(a, 3, 3)
        piece_of = int(a.max())
        a[y:y + 3, x:x + 3] = piece_of                                   # a second piece of an existing id
        y, x = self.free_spot(a, 3, 4)
        a[y:y + 3, x:x + 4] = int(a.max()) + 7                           # a 12 px object, with an id gap
        put_annotation(self.ann["A"], "F01", a)
        r = self.run_score()
        text = "\n".join(r["annotators"]["A"]["warnings"])
        self.assertIn("F01", text)
        self.assertIn(f"id {piece_of}", text)
        self.assertIn("pieces", text)
        self.assertIn("below 30 px", text)
        self.assertIn("12 px", text)
        self.assertEqual(r["annotators"]["A"]["cells"], {"F01": 59, "F02": 58})   # the small object is one more cell
        self.assertIn("pieces", (self.out / "gate4_report.md").read_text(encoding="utf-8"))

    def test_clean_annotation_has_no_warnings(self):
        self.lay_out({"A": "T"}, {"good": "good"})
        self.assertEqual(self.run_score()["annotators"]["A"]["warnings"], [])


def build_run_tree(root):
    """A fake kit run folder (model good, Omnipose tuned merged, watershed tuned shifted) and a fake prepared root whose
    labels.tif (the Fiji regions) are the truth, laid out like the real ones; returns (run, prepared)."""
    run, prepared = Path(root) / "run", Path(root) / "prepared"
    for iid, (k, set_name) in FIELDS.items():
        for folder, kind in (("eval/model__rod-bf-unet16-1.0.0", "good"), ("baseline/omnipose__tuned", "merged"),
                             ("baseline/watershed__tuned", "shifted")):
            d = run / folder / set_name / "masks"
            d.mkdir(parents=True, exist_ok=True)
            np.save(d / f"{iid}.npy", standins(k)[kind])
        d = prepared / set_name / iid
        d.mkdir(parents=True)
        imageio.write(d / "labels.tif", standins(k)["T"])
        imageio.write(d / "labels_raw.tif", np.zeros((SIZE, SIZE), np.uint16))   # never used
    return run, prepared


class TestRunResolution(Fixture):
    def test_the_four_methods_are_found_in_a_run_tree(self):
        self.lay_out({"A": "T"}, {"extra_method": "empty"})
        run, prepared = build_run_tree(self.root)
        r = self.run_score(run_dir=run, prepared_root=prepared)
        self.assertEqual(list(r["methods"]), ["model", "omnipose_tuned", "watershed_tuned", "fiji", "extra_method"])

        def v(m):
            return r["methods"][m]["A"]["mAP"]["value"]
        self.assertEqual(v("fiji"), 1.0)
        self.assertTrue(v("fiji") > v("model") > v("omnipose_tuned") > v("watershed_tuned") > v("extra_method"))
        self.assertEqual(v("extra_method"), 0.0)
        self.assertTrue(all(d["vs"] == "model" for d in r["differences"]))
        self.assertEqual({d["method"] for d in r["differences"]},
                         {"omnipose_tuned", "watershed_tuned", "fiji", "extra_method"})
        self.assertEqual(r["methods"]["model"]["cells"], {"F01": 60, "F02": 60})
        # --pred overrides a run method of the same name
        r2 = self.run_score(run_dir=run, prepared_root=prepared, preds={"model": self.preds["extra_method"]})
        self.assertEqual(r2["methods"]["model"]["A"]["mAP"]["value"], 0.0)

    def test_the_remedy_pred_model_works_while_run_is_given(self):
        self.lay_out({"A": "T"}, {"model": "good"})
        run, prepared = build_run_tree(self.root)
        shutil.copytree(run / "eval" / "model__rod-bf-unet16-1.0.0", run / "eval" / "model__second-1.0.0")
        refusal = self.refuses("model__rod-bf-unet16-1.0.0", "model__second-1.0.0", "--pred model=DIR",
                               run_dir=run, prepared_root=prepared, preds={})
        self.assertIn("2 model__* folders", refusal)
        r = self.run_score(run_dir=run, prepared_root=prepared)   # preds = {"model": good}: the folder lookup is skipped
        self.assertEqual(list(r["methods"]), ["model", "omnipose_tuned", "watershed_tuned", "fiji"])
        self.assertEqual(r["methods"]["model"]["cells"], {"F01": 60, "F02": 60})
        shutil.rmtree(run / "eval")                              # no model folder at all is fine with --pred model
        self.assertEqual(list(self.run_score(run_dir=run, prepared_root=prepared)["methods"])[0], "model")
        shutil.rmtree(self.out)
        self.refuses("model__", run_dir=run, prepared_root=prepared, preds={})

    def test_the_reference_is_model_or_else_the_first_method_and_a_log_line_says_which(self):
        self.lay_out({"A": "T"}, {"good": "good", "merged": "merged"})
        r = self.run_score()
        self.assertEqual(r["reference_method"], "good")
        self.assertIn("no method is called model", self.logged)
        self.assertIn("good is the reference", self.logged)
        run, prepared = build_run_tree(self.root)
        r = self.run_score(run_dir=run, prepared_root=prepared)
        self.assertEqual(r["reference_method"], "model")
        self.assertNotIn("is the reference", self.logged)

    def test_a_run_method_missing_a_file_names_method_and_field(self):
        self.lay_out({"A": "T"}, {"keep": "good"})
        run, prepared = self.root / "run", self.root / "prepared"
        (run / "eval" / "model__rod-bf-unet16-1.0.0").mkdir(parents=True)
        self.refuses("method model", "F01", "beta-set__5e6f7a8b", run_dir=run, prepared_root=prepared)


class TestCli(Fixture):
    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = gate4_cli.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def export_and_annotate(self):
        """Exports synthetic fields with A1's exporter and writes the stand-in annotations under the blind ids."""
        prepared, protocol = self.root / "prepared", self.root / "protocol.md"
        protocol.write_text("Gate 4 test protocol, v1.\nDraw every cell.\n", encoding="utf-8")
        for iid, (k, set_name) in FIELDS.items():
            d = prepared / set_name / iid
            imageio.write(d / "image.tif", (np.random.default_rng(k).random((SIZE, SIZE)) * 255).astype(np.float32))
            imageio.write(d / "labels.tif", standins(k)["T"])
            (d / "meta.json").write_text(json.dumps({"set": set_name, "image_id": iid, "source_file": "C:\\x\\" + set_name,
                                                     "source_sha256": hashlib.sha256(set_name.encode()).hexdigest(),
                                                     "pixel_size_nm": 119, "modality": "brightfield"}), encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()):
            key = fields.export_fields(self.root / "exp", prepared, sets=tuple(s for _, s in FIELDS.values()),
                                       protocol_path=protocol)
        ann = {}
        for name in ("A", "B"):
            ann[name] = d = self.root / f"ann_{name}"
            d.mkdir()
            for f in key["fields"]:
                put_annotation(d, f["blind_id"], standins(FIELDS[f["image_id"]][0])[name])
        preds = {}
        for name in ("good", "merged"):
            preds[name] = d = self.root / f"pred_{name}"
            d.mkdir()
            for f in key["fields"]:
                put_mask(d, f["image_id"], standins(FIELDS[f["image_id"]][0])[name])
        return key, self.root / "exp" / "key" / "key.json", ann, preds

    def test_export_then_score_end_to_end(self):
        key, key_path, ann, preds = self.export_and_annotate()
        argv = ["score", "--key", str(key_path), "--annotator", f"A={ann['A']}", "--annotator", f"B={ann['B']}",
                "--pred", f"good={preds['good']}", "--pred", f"merged={preds['merged']}", "--out", str(self.out),
                "--boot", "40", "--grid", "3", "--seed", "11"]
        code, out, err = self.run_cli(*argv)
        self.assertEqual((code, err), (0, ""))
        self.assertIn("gate4_report.json", out)
        text = (self.out / "gate4_report.json").read_text(encoding="utf-8")
        report = json.loads(text, parse_constant=lambda c: self.fail(f"{c} in the report"))
        self.assertEqual((report["seed"], report["boot"], report["grid"], report["n_blocks"]), (11, 40, 3, 18))
        self.assertEqual(report["protocol_version"], key["protocol_version"])
        self.assertEqual([f["blind_id"] for f in report["fields"]], [f["blind_id"] for f in key["fields"]])
        self.assertEqual(list(report["methods"]), ["good", "merged"])
        self.assertTrue(report["methods"]["good"]["A"]["mAP"]["value"] > report["methods"]["merged"]["A"]["mAP"]["value"])
        self.assertIsNotNone(report["ceiling"])
        md = (self.out / "gate4_report.md").read_text(encoding="utf-8")
        lines = md.splitlines()
        for line in LIMIT_LINES + ("Annotation rules version: v1.",):
            self.assertIn(line, lines)
        self.assertEqual(lines[-1], "Annotation rules version: v1.")
        for word in ("good", "merged", "Ceiling", "mAP", "F1", "merges"):
            self.assertIn(word, md)
        self.assertEqual(report["limits"], list(LIMIT_LINES) + ["Annotation rules version: v1."])
        # the version in the report comes from the key; a second run overwrites the first report
        other = json.loads(key_path.read_text(encoding="utf-8"))
        other["protocol_version"] = "v7"
        k7 = self.root / "key7.json"
        k7.write_text(json.dumps(other), encoding="utf-8")
        argv[argv.index("--key") + 1] = str(k7)
        self.assertEqual(self.run_cli(*argv)[0], 0)
        self.assertEqual(json.loads((self.out / "gate4_report.json").read_text(encoding="utf-8"))["protocol_version"], "v7")
        self.assertEqual((self.out / "gate4_report.md").read_text(encoding="utf-8").splitlines()[-1],
                         "Annotation rules version: v7.")
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), ["gate4_report.json", "gate4_report.md"])

    def test_run_and_prepared_flags_reach_the_scorer(self):
        self.lay_out({"A": "T"}, {"x": "empty"})
        run, prepared = build_run_tree(self.root)
        code, out, err = self.run_cli("score", "--key", str(self.key_path), "--annotator", f"A={self.ann['A']}",
                                      "--run", str(run), "--prepared", str(prepared), "--out", str(self.out),
                                      "--boot", "10")
        self.assertEqual((code, err), (0, ""))
        r = json.loads((self.out / "gate4_report.json").read_text(encoding="utf-8"))
        self.assertEqual(list(r["methods"]), ["model", "omnipose_tuned", "watershed_tuned", "fiji"])
        self.assertEqual(r["methods"]["fiji"]["A"]["mAP"]["value"], 1.0)
        self.assertEqual(r["boot"], 10)
        code, _, err = self.run_cli("score", "--key", str(self.key_path), "--annotator", f"A={self.ann['A']}",
                                    "--annotator", f"A={self.ann['A']}", "--run", str(run), "--out", str(self.out))
        self.assertEqual(code, 1)
        self.assertIn("given twice", err)

    def test_refusals_exit_1_and_usage_errors_exit_2(self):
        key, key_path, ann, preds = self.export_and_annotate()
        base = ["score", "--key", str(key_path), "--pred", f"good={preds['good']}", "--out", str(self.out)]
        code, _, err = self.run_cli(*base, "--annotator", f"A={ann['A']}", "--annotator", f"B={self.root / 'nowhere'}")
        self.assertEqual(code, 1)
        self.assertIn("segmodel gate4 score:", err)
        code, _, err = self.run_cli(*base, "--annotator", "A")
        self.assertEqual(code, 1)
        self.assertIn("NAME=DIR", err)
        for argv in (["score"], ["score", "--key", str(key_path)]):
            code, _, err = self.run_cli(*argv)
            self.assertEqual(code, 2, argv)
            self.assertIn("usage:", err)
        self.assertFalse(self.out.exists())


if __name__ == "__main__":
    unittest.main()
