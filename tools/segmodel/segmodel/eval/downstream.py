"""Gate-5 tracking agreement using the unchanged webSMLM headless CLI (spec 13.13)."""
import csv
import io
import json
import math
import subprocess
from collections import defaultdict, deque
from pathlib import Path

import numpy as np
import tifffile

from .. import paths, registry
from ..log import SegmodelError, skip
from ..prepare import load_set
from . import metrics


def cli_command(csv_path, mask_path, out_dir):
    return ["node", "tools/webSMLM-cli.mjs", "--file", str(csv_path), "--pxnm", "119", "--sptTrack",
            "--segmentation", str(mask_path), "--segAreaMin", "50", "--segAreaMax", "500", "--segExcludeBorder", "false", "--out", str(out_dir),
            "--frametime", "0.01", "--sptLocError", "35", "--sptSearchRange", "800", "--sptMemory", "0", "--sptTrackLenMin", "2", "--exportTrackData"]


def _csv(path):
    rows = []
    try:
        tracks = {}
        with Path(path).with_name("spt_tracks.ndjson").open(encoding="utf-8") as stream:
            for line in stream:
                track = json.loads(line)
                value = track.get("D_coeff")
                if value is not None and track.get("n_locs", 0) >= 2:
                    tracks[int(track["track_id"])] = float(value)
        with Path(path).open(newline="", encoding="utf-8-sig") as stream:
            reader = csv.DictReader(stream)
            for row in reader:
                row = {key.split(" [")[0].strip(): value for key, value in row.items() if key is not None}
                key = tuple(float(row[name]) for name in ("frame", "x", "y"))
                cell = int(float(row["cell_id"]))
                track = int(float(row.get("track_id") or -1))
                diffusion = tracks.get(track, float("nan"))
                rows.append((key, cell if cell > 0 else 0, track, diffusion))
    except (OSError, KeyError, ValueError) as exc:
        raise SegmodelError("downstream", f"cannot read tracking CSV {path}: {exc}", "run the CLI with sptTrack and segmentation") from None
    return rows


def _pairs(reference, method):
    if reference.shape != method.shape:
        raise SegmodelError("downstream", "mask shapes differ", "use the native Cas12a grid")
    g, _ = metrics.relabel(reference)
    p, _ = metrics.relabel(method)
    gi, pj, inter, ag, ap = metrics.overlap_table(g, p)
    matched = metrics.match(gi, pj, inter / (ag[gi] + ap[pj] - inter), .5)
    # Keep the original TIFF ids: CSV cell_id refers to them, not the consecutive metric ids.
    g_ids = {int(new): int(old) for new, old in zip(g.ravel(), reference.ravel()) if new}
    p_ids = {int(new): int(old) for new, old in zip(p.ravel(), method.ravel()) if new}
    return [(g_ids[a], p_ids[b]) for a, b in matched]


def compare(reference_mask, method_mask, reference_csvs, method_csvs, set_name="", method=""):
    pairs = _pairs(np.asarray(reference_mask), np.asarray(method_mask))
    matched = set(pairs)
    if len(reference_csvs) != len(method_csvs):
        raise SegmodelError("downstream", "different localisation CSV part counts", "track the same parts for both masks")
    n_locs = agree = 0
    ref_tracks, method_tracks = defaultdict(dict), defaultdict(dict)
    for part, (ref_path, method_path) in enumerate(zip(reference_csvs, method_csvs)):
        ref_rows, method_rows = _csv(ref_path), _csv(method_path)
        lookup = defaultdict(deque)
        for row in method_rows:
            lookup[row[0]].append(row)
        for key, cell, track, diffusion in ref_rows:
            if not lookup[key]:
                raise SegmodelError("downstream", "localisation rows differ between mask sources", "use the same input CSV and tracker parameters")
            _, predicted_cell, predicted_track, predicted_diffusion = lookup[key].popleft()
            n_locs += 1
            agree += (cell == predicted_cell == 0) or (cell, predicted_cell) in matched
            if cell > 0 and track >= 0 and math.isfinite(diffusion):
                ref_tracks[cell][part, track] = diffusion
            if predicted_cell > 0 and predicted_track >= 0 and math.isfinite(predicted_diffusion):
                method_tracks[predicted_cell][part, predicted_track] = predicted_diffusion
        if any(lookup.values()):
            raise SegmodelError("downstream", "extra localisation rows in the method CSV", "use the same input CSV for both masks")
    cells, errors = [], []
    for ref_id, method_id in pairs:
        a, b = list(ref_tracks[ref_id].values()), list(method_tracks[method_id].values())
        d_ref, d_method = float(np.median(a)) if a else None, float(np.median(b)) if b else None
        error = abs(d_method - d_ref) / d_ref if len(a) >= 10 and len(b) >= 10 and d_ref > 0 else None
        if error is not None:
            errors.append(error)
        cells.append({"ref_id": ref_id, "method_id": method_id, "n_tracks_ref": len(a), "n_tracks_method": len(b),
                      "d_ref": d_ref, "d_method": d_method, "d_rel_err": error})
    return {"set": set_name, "method": method, "reference": "fiji-watershed", "n_locs": n_locs,
            "assignment_agreement": agree / n_locs if n_locs else None, "n_cells_matched": len(pairs),
            "n_cells_d_compared": len(errors),
            "n_cells_d_undefined": sum(cell["d_ref"] is not None and cell["d_ref"] <= 0 for cell in cells),
            "d_rel_err_median": float(np.median(errors)) if errors else None, "per_cell": cells}


def run_mask(ctx, set_name, method, mask, csv_parts):
    """Track each part independently. Operators acquire the GPU lock before launching this command."""
    location = ctx.run_dir / "baseline" / "tracking" if method.startswith("omnipose:") else ctx.run_dir / "downstream"
    output = paths.check_len(location / paths.slug(method) / paths.safe_component(set_name))
    array = np.asarray(mask)
    if array.max(initial=0) > 65535:
        raise SegmodelError("downstream", "the CLI mask exceeds uint16 labels", "relabel the mask before tracking")
    buffer = io.BytesIO()
    tifffile.imwrite(buffer, array.astype(np.uint16), photometric="minisblack")
    mask_path = output / "mask.tif"
    paths.atomic_write(mask_path, buffer.getvalue())
    csvs = []
    for part, source in enumerate(csv_parts, 1):
        directory = output / f"part-{part}"
        try:
            subprocess.run(cli_command(source, mask_path, directory), cwd=ctx.repo, check=True)
        except FileNotFoundError:
            raise SegmodelError("downstream", f"part {part}: Node.js is unavailable", "install Node.js 20+ and rerun downstream") from None
        except (OSError, subprocess.CalledProcessError) as exc:
            raise SegmodelError("downstream", f"part {part}: CLI failed: {exc}", 'run "npm --prefix tools ci", then rerun downstream') from None
        csvs.append(directory / "result.csv")
    return csvs


def cmd_downstream(ctx):
    sources = registry.load()
    summary = {"sets": {}, "completed": []}
    def skipped(name, reason, method=None):
        entry = summary["sets"].setdefault(name, {"methods": {}})
        if method is None:
            entry["skipped"] = reason
        else:
            entry["methods"][method] = {"skipped": reason}
        skip("downstream", f"{name}: {method + ': ' if method else ''}{reason}")
    for name in ("cas12a-targeting", "cas12a-scrambled"):
        if name not in ctx.cfg["data"]["test_sets"]:
            skipped(name, "not configured")
            continue
        records = load_set(ctx.work, name)
        if not records:
            skipped(name, "no prepared images")
            continue
        parts = [p for p in sources[name].expect_paths(ctx.repo) if p.suffix.lower() == ".csv" and "localisations_part" in p.name]
        if not parts or any(not p.is_file() for p in parts):
            skipped(name, "localisation CSVs absent; run download")
            continue
        entry = summary["sets"].setdefault(name, {"methods": {}})
        for _, reference, meta in records:
            reference = metrics.area_gate(reference)
            ref_csvs = run_mask(ctx, name, "fiji-watershed", reference, parts)
            methods = [(f"model:{ctx.cfg['model']['id']}-{ctx.cfg['model']['version']}", "eval")]
            if not getattr(ctx.args, "no_baseline", False):
                methods.append(("omnipose:tuned", "baseline"))
            else:
                skipped(name, "--no-baseline", "omnipose:tuned")
            for method, location in methods:
                mask = ctx.run_dir / location / paths.slug(method) / name / "masks" / (meta["image_id"] + ".npy")
                if not mask.is_file():
                    if location == "baseline":
                        skipped(name, "not present", "omnipose:tuned")
                        continue
                    raise SegmodelError("downstream", f"{name}: model mask is missing", "run eval first")
                prediction = metrics.area_gate(np.load(mask, allow_pickle=False))
                method_csvs = run_mask(ctx, name, method, prediction, parts)
                obj = compare(reference, prediction, ref_csvs, method_csvs, name, method)
                target = ctx.run_dir / "downstream" / paths.slug(method) / (name + ".json")
                paths.atomic_write(target, json.dumps(obj, indent=2, allow_nan=False) + "\n")
                entry["methods"][method] = {"status": "complete"}
            obj = compare(reference, reference, ref_csvs, ref_csvs, name, "fiji-watershed")
            paths.atomic_write(ctx.run_dir / "downstream" / "fiji-watershed" / (name + ".json"),
                               json.dumps(obj, indent=2, allow_nan=False) + "\n")
            entry["methods"]["fiji-watershed"] = {"status": "complete"}
        summary["completed"].append(name)
    paths.atomic_write(ctx.run_dir / "downstream" / "summary.json", json.dumps(summary, indent=2, allow_nan=False) + "\n")
    if not summary["completed"]:
        return False
