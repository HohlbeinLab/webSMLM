"""Baseline helpers: the sptPALM-Python area gate and the setting grids (no data, no Omnipose needed)."""
import unittest

import numpy as np

from segmodel.eval import baselines as B


class TestBaselines(unittest.TestCase):
    def test_area_gate_is_inclusive_and_relabels(self):
        lab = np.zeros((40, 40), np.int32)
        lab[0:7, 0:7] = 5          # 49 px: below 50, dropped
        lab[10:15, 0:10] = 9       # 50 px: kept (inclusive)
        lab[20:40, 0:25] = 3       # 500 px: kept (inclusive)
        lab[0:40, 26:40] = 7       # 560 px: above 500, dropped (background region)
        out = B.area_gate(lab)
        self.assertEqual(sorted(np.unique(out).tolist()), [0, 1, 2])
        self.assertEqual(int((out == 1).sum()), 50)
        self.assertEqual(int((out == 2).sum()), 500)

    def test_grids(self):
        ws = B.watershed_settings()
        self.assertEqual(ws[0]["name"], "default")
        self.assertEqual(len(ws), 1 + 4 * 3 * 2)
        om = B.omnipose_settings()
        self.assertEqual(om[0], {"name": "default", "invert": False, "mask_threshold": 0.0, "cluster": False,
                                 "flow_threshold": 0.4, "rescale": None})
        self.assertEqual(len({s["name"] for s in om}), len(om))


if __name__ == "__main__":
    unittest.main()
