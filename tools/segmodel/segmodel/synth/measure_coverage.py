"""Cell coverage of the two real Cas12a fields, two independent ways (the generator's area-fraction prior must span them).

    python -m segmodel.synth.measure_coverage

(a) Fiji regions gated to 50-500 px (the baseline's cells; these are watershed polygons, so they include some
background and overstate the cell area); (b) the global Otsu threshold of the image (cells are bright).
"""
import json
import sys

import numpy as np
from skimage.filters import threshold_otsu

from segmodel.eval.baselines import area_gate, load_sets


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    out = {}
    for k, (img, lab) in load_sets().items():
        gated, otsu = area_gate(lab) > 0, img > threshold_otsu(img)
        out[k] = {"shape": list(img.shape), "fiji_gated_fraction": float(gated.mean()),
                  "otsu_fraction": float(otsu.mean()), "otsu_threshold": float(threshold_otsu(img)),
                  "gated_and_otsu_fraction": float((gated & otsu).mean()),
                  "otsu_inside_gated": float((gated & otsu).sum() / max(gated.sum(), 1))}
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    sys.exit(main())
