"""Omnipose comparator, run ONLY inside the baseline environment (spec §13.3).

    <baseline-python> -I omnipose_runner.py job.json

Standalone on purpose: stdlib + numpy + cellpose_omni, never the segmodel package (its pins conflict).
Omnipose is under the Omnipose NonCommercial License: it is an offline benchmark only, and its masks are
written under runs/<id>/baseline/ only (never training data).

job.json: {"model_dir": dir holding bact_phase_omnitorch_0 (pre-downloaded, never fetched here),
           "gpu": bool, "out_dir": dir,
           "images": [{"id": str, "npy": path to a 2D float32 image, "pixel_size_nm": float}],
           "settings": [{"name": str, "invert": bool, "mask_threshold": float, "flow_threshold": float,
                         "cluster": bool, "rescale": float or null}]}
Non-null rescale selects physical scaling, evaluated per image as pixel_size_nm / 65.
Writes <out_dir>/<setting>/<id>.npy (int32 labels) and <out_dir>/runner.json (versions, timings).
"""
import json
import os
import sys
import time
from pathlib import Path

WEIGHTS = "bact_phase_omnitorch_0"


def main(job_path):
    job = json.loads(Path(job_path).read_text(encoding="utf-8"))
    model_dir = Path(job["model_dir"])
    if not (model_dir / WEIGHTS).is_file():
        sys.exit(f"omnipose_runner: {model_dir / WEIGHTS} is missing — run the kit's download step first.")
    os.environ["CELLPOSE_LOCAL_MODELS_PATH"] = str(model_dir)      # read at import time
    import numpy as np
    import torch
    from cellpose_omni import models
    import omnipose
    gpu = bool(job.get("gpu")) and torch.cuda.is_available()
    model = models.CellposeModel(gpu=gpu, model_type="bact_phase_omni")
    out_dir = Path(job["out_dir"])
    timings = []
    for s in job["settings"]:
        (out_dir / s["name"]).mkdir(parents=True, exist_ok=True)
        for im in job["images"]:
            img = np.load(im["npy"]).astype(np.float32)
            t0 = time.perf_counter()
            rescale = None if s.get("rescale") is None else float(im["pixel_size_nm"]) / 65.
            masks = model.eval(img, channels=None, rescale=rescale, invert=False,
                               mask_threshold=float(s["mask_threshold"]),
                               flow_threshold=0, cluster=True,
                               omni=True, resample=True, show_progress=False)[0]
            timings.append({"setting": s["name"], "id": im["id"], "s": time.perf_counter() - t0})
            np.save(out_dir / s["name"] / f"{im['id']}.npy", np.asarray(masks, dtype=np.int32))
    info = {"omnipose": getattr(omnipose, "__version__", "?"), "torch": torch.__version__,
            "cuda": torch.version.cuda, "gpu": gpu, "numpy": np.__version__, "timings": timings}
    (out_dir / "runner.json").write_text(json.dumps(info, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main(sys.argv[1])
