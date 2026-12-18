"""Gate G1b (design v3 §9): the oracle round trip, no network. On the dense stress test set (generate.stress_cfg), GT
labels -> targets (foreground, per-instance normalised EDT, 5 x the unit flows) -> webSMLM's segPostFlowTracking
through the bridge -> labels must reach F1 at IoU 0.9 >= 0.98, and at least what segPostDistanceWatershed gets from the
same ground-truth maps. Prints both F1 values, the per-scene numbers and each scene's worst cells."""
import re
import shutil
import time
import unittest
from pathlib import Path

import numpy as np
import torch

from segmodel import config
from segmodel.bridge import Bridge
from segmodel.eval import metrics
from segmodel.synth import generate, geometry, raster
from segmodel.train.flows import FLOW_TARGET_SCALE, flows_batch
from segmodel.train.targets import instance_targets

N_SCENES = 12
POST = {"fgThreshold": 0.5, "hMin": 0.5}                         # rod-bf-unet16-2.0.0's postprocess params
FLOW = {"iters": 200, "minSinkCount": 10, "sinkDistMin": 0.1}    # [postprocess] defaults
MIN_AREA_UM2 = 0.1
T90 = metrics.THRESHOLDS.index(0.9)


def stress_labels(i, cfg):
    """(meta, labels) of stress scene i: the generator's settled draw rasterised by its own rule, no optics."""
    meta = generate.draw_settled(generate.STRESS_SEED, i, "stress", generate.stress_cfg(cfg), generate.STRESS_OVERRIDE)
    s, mg = meta["scene"], meta["scene"]["margin_px"]
    canvas = (s["size_py"] + 2 * mg, s["size_px"] + 2 * mg)
    lab, _ = raster.labels_and_dist(geometry.capsules(meta["geometry"]["capsules"]), canvas, meta["pixel_size_nm"] / 1000,
                                    s["label_subsamples"])
    return meta, metrics.relabel(lab[mg:mg + s["size_py"], mg:mg + s["size_px"]])[0]


def misses(gt, pred, t=0.9):
    """GT cells with no match at IoU >= t: (area px, best IoU, on the image border, number of touching cells)."""
    gi, pj, inter, ag, ap = metrics.overlap_table(gt, pred)
    iou = inter / (ag[gi] + ap[pj] - inter)
    hit = {g for g, _ in metrics.match(gi, pj, iou, t)}
    best = np.zeros(len(ag))
    np.maximum.at(best, gi, iou)
    edge = np.zeros(len(ag), bool)
    edge[np.r_[gt[0], gt[-1], gt[:, 0], gt[:, -1]]] = True
    a, b = np.r_[gt[:, :-1].ravel(), gt[:-1].ravel()], np.r_[gt[:, 1:].ravel(), gt[1:].ravel()]
    k = (a > 0) & (b > 0) & (a != b)
    pairs = np.unique(np.c_[np.minimum(a[k], b[k]), np.maximum(a[k], b[k])], axis=0)
    touch = np.bincount(pairs.ravel(), minlength=len(ag))
    return [(int(ag[g]), float(best[g]), bool(edge[g]), int(touch[g])) for g in range(1, len(ag)) if g not in hit]


def f1_90(rows):
    p = metrics.summarise(rows)["pooled"]
    return metrics._f1(p["tp"][T90], p["fp"][T90], p["fn"][T90])


@unittest.skipUnless(shutil.which("node"), "needs Node.js 20+ on the PATH (nodejs.org)")
class TestOracleRoundTrip(unittest.TestCase):
    def test_g1b_flow_tracking_on_ground_truth_maps_recovers_the_dense_stress_set(self):
        cfg = config.load([])
        self.assertNotIn(generate.STRESS_SEED, (cfg["synth"]["seed"], cfg["synth"]["test_seed"]))
        rows, counts = {"flow-tracking": [], "distance-watershed": []}, []
        print("\nG1b  scene  px_nm  cells  min_px  F1@0.9 flow  F1@0.9 dw  merges/splits flow  misses flow "
              "(border, touching, median area)  s: draw+targets  flow  dw")
        with Bridge() as b:
            for i in range(N_SCENES):
                t0 = time.perf_counter()
                meta, gt = stress_labels(i, cfg)
                self.assertTrue(meta["geometry"]["confluent"], i)
                fg, dist = instance_targets(gt)
                fy, fx = (FLOW_TARGET_SCALE * flows_batch(torch.from_numpy(gt[None]))[0]).numpy()
                h, w = gt.shape
                o = {**POST, "minAreaPx": int(b.call("segMinAreaPx", MIN_AREA_UM2, meta["pixel_size_nm"]))}
                t1 = time.perf_counter()
                ft = b.call("segPostFlowTracking", fg.ravel(), dist.ravel(), fy.ravel(), fx.ravel(), w, h,
                            {**o, **FLOW}).reshape(h, w)
                t2 = time.perf_counter()
                dw = b.call("segPostDistanceWatershed", fg.ravel(), dist.ravel(), w, h, o).reshape(h, w)
                t3 = time.perf_counter()
                r = {k: metrics.image_metrics(gt, lab) for k, lab in (("flow-tracking", ft), ("distance-watershed", dw))}
                for k in rows:
                    rows[k].append(r[k])
                counts.append(int(gt.max()))
                bad = sorted(misses(gt, metrics.relabel(ft)[0]), key=lambda m: m[1])
                rf = r["flow-tracking"]
                print(f"G1b  {i:5d}  {meta['pixel_size_nm']:5.1f}  {counts[-1]:5d}  {o['minAreaPx']:6d}  "
                      f"{f1_90([rf]):11.4f}  {f1_90([r['distance-watershed']]):9.4f}  {rf['merges']:6d}/{rf['splits']:<6d}"
                      f"      {len(bad):4d} ({sum(m[2] for m in bad)}, {sum(m[3] > 0 for m in bad)}, "
                      f"{np.median([m[0] for m in bad]) if bad else 0:.0f})  {t1 - t0:6.1f}  {t2 - t1:5.1f}  {t3 - t2:4.1f}")
                if bad:
                    print("G1b         worst (area px, best IoU, border, touching): " + "; ".join(
                        f"({a}, {q:.3f}, {'B' if e else '-'}, {n})" for a, q, e, n in bad[:4]))
        f1 = {k: f1_90(v) for k, v in rows.items()}
        print(f"G1b  pooled F1@0.9: flow-tracking {f1['flow-tracking']:.4f}, distance-watershed "
              f"{f1['distance-watershed']:.4f}; cells per scene median {np.median(counts):.0f} "
              f"(range {min(counts)}-{max(counts)})")
        self.assertGreaterEqual(float(np.median(counts)), 200, "the stress set is not dense")
        self.assertGreaterEqual(f1["flow-tracking"], 0.98)
        self.assertGreaterEqual(f1["flow-tracking"], f1["distance-watershed"])


class TestFlowScaleTie(unittest.TestCase):
    def test_the_kits_flow_target_scale_is_the_apps_flow_scale(self):
        """The network's flow channels are FLOW_TARGET_SCALE x the unit flow in training and SEG_FLOW_SCALE x in the app's
        flow-tracking: one number, two files."""
        html = (Path(__file__).resolve().parents[3] / "webSMLM.html").read_text(encoding="utf-8")
        m = re.search(r"^const SEG_FLOW_SCALE=([0-9.]+);", html, re.M)
        self.assertIsNotNone(m, "no `const SEG_FLOW_SCALE=…;` line in webSMLM.html")
        self.assertEqual(float(m.group(1)), FLOW_TARGET_SCALE)


if __name__ == "__main__":
    unittest.main()
