"""Baseline agreement on the two Cas12a brightfield fields (spec §13.12; Task 0.4).

    python -m segmodel.eval.baselines [--work-dir DIR] [--no-omnipose] [--cpu]

Reference = the lab's Fiji watershed masks. They partition the WHOLE field (background regions get labels
too), and sptPALM-Python keeps as cells only regions of 50-500 px (cellarea_pixels_min/max in its
input_parameter.pkl, read without unpickling). The same area gate is applied to every method's output,
as the lab's pipeline does. Scores are "agreement with Fiji watershed", never accuracy.

The test fields have no validation split, so every "tuned" row is tuned on the two fields themselves:
an optimistic ceiling, labelled as such.
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np

from segmodel.bridge import KIT, Bridge
from segmodel.download import fetch
from segmodel.eval import metrics as M
from segmodel.train.norm import percentile_linear

REPO = KIT.parents[1]
DATA = REPO / "temp" / "sptPALM-Python" / "experimental_data"
SETS = {"cas12a-targeting": "Cas12aTargeting", "cas12a-scrambled": "Cas12aScrambled"}
AREA_GATE = (50, 500)                       # px at 119 nm/px, inclusive
PIXEL_NM = 119.0
LABELS = "algorithm:fiji-watershed-macro"
OMNI_URL = "https://raw.githubusercontent.com/kevinjohncutler/omnipose-models/main/bact_phase_omnitorch_0"
OMNI_SIZE = 26_556_243


def area_gate(lab, lo=AREA_GATE[0], hi=AREA_GATE[1]):
    g, n = M.relabel(lab)
    areas = np.bincount(g.ravel(), minlength=n + 1)
    keep = (areas >= lo) & (areas <= hi)
    keep[0] = False
    return M.relabel(np.where(keep[g], g, 0))[0]


def load_sets(data_dir=DATA):
    import tifffile
    out = {}
    for name, stem in SETS.items():
        img_p, lab_p = data_dir / f"{stem}_procBrightfield.tif", data_dir / f"{stem}_procBrightfield_segm.tif"
        if not img_p.exists() or not lab_p.exists():
            raise SystemExit(f"segmodel baseline: {img_p.name} is missing — run "
                             f"\"npm --prefix tools run data:download:{name}\" first.")
        out[name] = (tifffile.imread(img_p).astype(np.float32), tifffile.imread(lab_p).astype(np.int32))
    return out


def watershed_settings():
    """webSMLM's source defaults (setSegmentationDefaults: H = 5 % of range, threshold = min) + the grid."""
    default = {"name": "default", "h_pct": 5.0, "threshold": "min", "invert": False}
    grid = [{"name": f"h{h}-t{t}-{'inv' if inv else 'pos'}", "h_pct": h, "threshold": t, "invert": inv}
            for h in (2.5, 5.0, 10.0, 20.0) for t in ("min", "P10", "P30") for inv in (False, True)]
    return [default] + grid


def watershed(bridge, img, s):
    lo, hi = float(img.min()), float(img.max())
    thr = lo if s["threshold"] == "min" else float(percentile_linear(img, float(s["threshold"][1:])))
    lab = bridge.call("hWatershedLabels", img, img.shape[1], img.shape[0],
                      {"hMin": s["h_pct"] / 100 * (hi - lo), "threshold": thr, "peakFlooding": 100,
                       "invert": bool(s["invert"])})
    return lab.reshape(img.shape)


def omnipose_settings():
    default = {"name": "default", "invert": False, "mask_threshold": 0.0, "cluster": False,
               "flow_threshold": 0.4, "rescale": None}
    grid = [{"name": f"inv{int(inv)}-mt{mt}-cl{int(cl)}-ft{ft}-rs{rs or 1}", "invert": inv, "mask_threshold": mt,
             "cluster": cl, "flow_threshold": ft, "rescale": rs}
            for inv in (False, True) for mt in (-1.0, 0.0, 0.3) for cl in (False, True)
            for ft in (0.0, 0.4) for rs in (None, round(PIXEL_NM / 65.0, 3))]
    return [default] + grid


def run_omnipose(work, sets, baseline_python, gpu):
    model_dir = work / "data" / "baseline-models"
    sha = fetch(OMNI_URL, model_dir / "bact_phase_omnitorch_0", size=OMNI_SIZE)
    jobdir = work / "runs" / "phase0-baseline" / "omnipose-job"
    jobdir.mkdir(parents=True, exist_ok=True)
    images = []
    for k, (img, _) in sets.items():
        np.save(jobdir / f"{k}.npy", img)
        images.append({"id": k, "npy": str(jobdir / f"{k}.npy")})
    settings = omnipose_settings()
    job = {"model_dir": str(model_dir), "gpu": gpu, "out_dir": str(jobdir / "masks"), "images": images,
           "settings": settings}
    (jobdir / "job.json").write_text(json.dumps(job, indent=1), encoding="utf-8")
    runner = Path(__file__).with_name("omnipose_runner.py")
    subprocess.run([str(baseline_python), "-I", str(runner), str(jobdir / "job.json")], check=True)
    info = json.loads((jobdir / "masks" / "runner.json").read_text(encoding="utf-8"))
    preds = {s["name"]: {k: np.load(jobdir / "masks" / s["name"] / f"{k}.npy") for k in sets} for s in settings}
    return settings, preds, info, sha


def score(preds, refs):
    return M.summarise([M.image_metrics(refs[k], area_gate(preds[k])) for k in refs], px_nm=PIXEL_NM)


def report_method(out, rows, method, s, preds, refs, extra=None):
    """Writes one metrics.json per set plus the pooled 'cas12a-both' row."""
    for setname, sub in [(k, [k]) for k in refs] + [("cas12a-both", list(refs))]:
        summ = score({k: preds[k] for k in sub}, {k: refs[k] for k in sub})
        rec = {"method": method, "set": setname, "kind": "agreement", "labels": LABELS,
               "area_gate_px": list(AREA_GATE), "pixel_size_nm": PIXEL_NM, "params": {**s, **(extra or {})}, **summ}
        d = out / method / setname
        d.mkdir(parents=True, exist_ok=True)
        (d / "metrics.json").write_text(json.dumps(rec, indent=1), encoding="utf-8")
        rows.append(rec)


def pick(settings, preds, refs):
    """Default plus the grid setting with the best pooled mAP over both fields (tuned on test)."""
    best = max((s for s in settings if s["name"] != "default"), key=lambda s: score(preds[s["name"]], refs)["pooled"]["mAP"])
    return settings[0], best


def table(rows):
    f = lambda v: "—" if v is None else f"{v:.3f}"
    out = ["| method | set | n ref | mAP | AP50 | F1@0.5 | merges/100 | splits/100 | HD95 px | Δwidth px |",
           "|---|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        p, sm = r["pooled"], r["split_merge"]
        out.append(f"| {r['method']} | {r['set']} | {r['n_gt']} | {f(p['mAP'])} | {f(p['ap'][0])} | {f(p['F1_50'])} | "
                   f"{f(sm['merges_per_100'])} | {f(sm['splits_per_100'])} | {f(r['boundary']['hd95_px_median'])} | "
                   f"{f(r['width']['err_px_median'])} |")
    return "\n".join(out)


def main(argv=None):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")   # Windows pipes default to cp1252
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--work-dir", type=Path, default=REPO / "temp" / "segmodel")
    ap.add_argument("--no-omnipose", action="store_true")
    ap.add_argument("--cpu", action="store_true", help="run Omnipose on the CPU")
    ap.add_argument("--baseline-python", type=Path,
                    default=Path(os.environ.get("LOCALAPPDATA", "")) / "webSMLM" / "segmodel" / "venv-baseline"
                    / "Scripts" / "python.exe")
    a = ap.parse_args(argv)
    sets = load_sets()
    refs = {k: area_gate(lab) for k, (_, lab) in sets.items()}
    out = a.work_dir / "runs" / "phase0-baseline" / "baseline"
    rows = []
    settings = watershed_settings()
    with Bridge() as b:
        preds = {s["name"]: {k: watershed(b, img, s) for k, (img, _) in sets.items()} for s in settings}
    d, t = pick(settings, preds, refs)
    report_method(out, rows, "watershed-default", d, preds[d["name"]], refs)
    report_method(out, rows, "watershed-tuned-on-test", t, preds[t["name"]], refs)
    if not a.no_omnipose:
        settings, preds, info, sha = run_omnipose(a.work_dir, sets, a.baseline_python, gpu=not a.cpu)
        d, t = pick(settings, preds, refs)
        extra = {"weights_sha256": sha, "runner": {k: v for k, v in info.items() if k != "timings"}}
        report_method(out, rows, "omnipose-default", d, preds[d["name"]], refs, extra)
        report_method(out, rows, "omnipose-tuned-on-test", t, preds[t["name"]], refs, extra)
    md = table(rows)
    (out / "summary.md").write_text(md + "\n", encoding="utf-8")
    print(md)


if __name__ == "__main__":
    sys.exit(main())
