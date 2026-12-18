"""One-file reports and comparisons over recorded run artifacts (spec 13.14)."""
import base64
import copy
import datetime
import hashlib
import html as escaping
import json
import math
import statistics
from pathlib import Path

import numpy as np
import tifffile

from .. import config, paths
from ..eval import metrics, results
from ..export.reader import read_segmodel
from ..log import SegmodelError
from ..prepare import load_set
from ..train.norm import percentile_linear
from ..bridge import BridgeError
from . import png, svg, throughput

MAX_BYTES = 25 * 1024 * 1024
SECTIONS = ("Run config and environment", "Data", "Splits and leakage", "Sample grids", "Training curves",
            "Training throughput", "Metrics", "Per-image predictions", "OOD", "Post-processing grid", "Gate 5 (downstream)",
            "Check (parity)", "Exported header")
STYLE = """body{font:16px system-ui;max-width:1200px;margin:2em auto;padding:0 1em;background:#fafafa;color:#18212c}
section{border-top:1px solid #8995a4;padding:1em 0}table{border-collapse:collapse;width:100%;font-size:.9em}
td,th{padding:.45em;border-bottom:1px solid #8995a4;text-align:left}pre{white-space:pre-wrap;overflow-wrap:anywhere}
.grid{display:flex;flex-wrap:wrap;gap:1em}figure{margin:0;width:280px;max-width:48%}img{width:100%;max-width:512px;image-rendering:auto}
svg{width:100%;max-width:700px}a{color:#1679bd}.notice{padding:1em;background:#ffe4aa;color:#352400}
@media(prefers-color-scheme:dark){body{background:#141b24;color:#e6edf5}a{color:#6bbcff}.notice{background:#5d420f;color:#fff1ce}}
"""


def _e(value):
    return escaping.escape(str(value), quote=True)


def _missing(reason):
    return "<p>not run: " + _e(reason) + "</p>"


def _nonfinite(value):
    raise ValueError(f"nonfinite JSON value {value}")


def _finite(text):
    # parse_constant sees only NaN/Infinity; a literal such as 1e999 parses to inf through parse_float.
    value = float(text)
    if not math.isfinite(value):
        _nonfinite(text)
    return value


def _read(path):
    if not Path(path).is_file():
        return None
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"), parse_constant=_nonfinite, parse_float=_finite)
    except (OSError, ValueError) as exc:
        raise SegmodelError("report", f"cannot read {path}: {exc}", "repair the recorded artifact") from None


def _pre(value, reason="input missing"):
    try:
        return _missing(reason) if value is None else "<pre>" + _e(json.dumps(value, indent=2, allow_nan=False)) + "</pre>"
    except (ValueError, TypeError) as exc:
        raise SegmodelError("report", f"invalid recorded data: {exc}", "repair the recorded artifact") from None


def _table(rows, columns):
    if not rows:
        return _missing("no results")
    cell = lambda value: "—" if value is None else f"{value:.5g}" if isinstance(value, float) else str(value)
    return "<table><thead><tr>" + "".join("<th>" + _e(c) + "</th>" for c in columns) + "</tr></thead><tbody>" + "".join(
        "<tr>" + "".join("<td>" + _e(cell(row.get(c))) + "</td>" for c in columns) + "</tr>" for row in rows) + "</tbody></table>"


def _objects(run):
    return [results.read(path) for location in ("eval", "baseline") for path in sorted((run / location).glob("*/*/metrics.json"))]


def _manifest(ctx):
    found = list((ctx.work.root / "data" / "synth").glob("*/manifest.json"))
    try:
        from ..train.data import synth_directory
        directory = synth_directory(ctx, "report")
        return directory, _read(directory / "manifest.json"), None
    except (SegmodelError, BridgeError, OSError, config.ConfigError, paths.PathRuleError) as exc:
        return None, None, f"synthetic dataset not identified: {len(found)} data/synth folders; {type(exc).__name__}: {exc}"


class Images:
    def __init__(self):
        self.count = 0

    def render(self, image, reference, prediction, caption):
        if self.count >= 48:
            return ""
        image = np.asarray(image, np.float64)
        lo, hi = percentile_linear(image, 2), percentile_linear(image, 98)
        grey = np.clip((image - lo) / (hi - lo or 1) * 255, 0, 255).astype(np.uint8)
        rgb = np.repeat(grey[:, :, None], 3, axis=2)
        g, _ = metrics.relabel(reference)
        if prediction is None:
            rgb[metrics.boundary(g > 0)] = (40, 220, 140)
        else:
            p, _ = metrics.relabel(prediction)
            gi, pj, inter, ag, ap = metrics.overlap_table(g, p)
            pairs = metrics.match(gi, pj, inter / (ag[gi] + ap[pj] - inter), .5)
            gs, ps = {a for a, _ in pairs}, {b for _, b in pairs}
            for label in np.unique(p[p > 0]):
                rgb[metrics.boundary(p == label)] = (30, 225, 90) if label in ps else (240, 40, 210)
            for label in np.unique(g[g > 0]):
                if label not in gs:
                    rgb[metrics.boundary(g == label)] = (245, 55, 55)
        stride = max(1, int(np.ceil(max(rgb.shape[:2]) / 512)))
        uri = base64.b64encode(png.encode(rgb[::stride, ::stride])).decode("ascii")
        self.count += 1
        return '<figure><img src="data:image/png;base64,' + uri + '" alt="' + _e(caption) + '"><figcaption>' + _e(caption) + '</figcaption></figure>'


def _scene_records(work, directory, manifest):
    records = {}
    if manifest:
        for scene in manifest["scenes"]:
            item = directory / scene["split"] / str(scene["index"])
            meta = _read(item / "meta.json")
            if meta:
                image_id = meta.get("image_id", str(scene["index"]))
                records[scene["split"] + "/" + image_id] = (item, meta)
    return records


def _train(run, validation_only=False):
    path = run / "train_log.jsonl"
    if not path.exists():
        return []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        raise SegmodelError("report", f"invalid training log {path}: {type(exc).__name__}: {exc}",
                            "repair train_log.jsonl") from None
    rows = []
    for number, line in enumerate(lines, 1):
        if line.strip() and (not validation_only or '"val_mAP"' in line):
            try:
                rows.append(json.loads(line, parse_constant=_nonfinite, parse_float=_finite))
            except ValueError as exc:  # JSONDecodeError, or a nonfinite value
                raise SegmodelError("report", f"invalid training log {path}:{number}: {type(exc).__name__}: {exc}",
                                    "repair train_log.jsonl") from None
    return rows


def _peer_intervals(work, cached_rows):
    intervals = {}
    for other in sorted(work.runs.iterdir()):
        if other.is_dir() and (other / "train_log.jsonl").is_file():
            try:
                rows = cached_rows[other] if other in cached_rows else _train(other, validation_only=True)
                intervals[other] = throughput.interval(rows)
            except (SegmodelError, OSError):
                # An unreadable peer cannot establish whether its interval overlaps this run.
                intervals[other] = None
    return intervals


def _throughput(work, run, train, intervals=None):
    if intervals is None:
        intervals = _peer_intervals(work, {run: train})
    return throughput.summarise(train, [value for other, value in intervals.items() if other != run])


def _document(title, sections):
    return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + _e(title) + '</title><style>' + STYLE + '</style><body><h1>' + _e(title) + '</h1>' + "".join(
        "<section><h2>" + _e(name) + "</h2>" + body + "</section>" for name, body in sections) + "</body></html>"


def cmd_report(ctx):
    run, work = ctx.run_dir, ctx.work
    directory, manifest, manifest_reason = _manifest(ctx)
    objects, tune = _objects(run), _read(run / "tune.json")
    scene_records = _scene_records(work, directory, manifest)
    real_records = {}
    from ..train import real_data
    for name in ctx.cfg["data"]["test_sets"]:
        if name != "synth-test" and (work.prepared / "splits.json").exists():
            real_records[name] = real_data.test_records(ctx) if name == real_data.TEST else load_set(work, name)
    images = Images()
    body = []
    body.append('<details><summary>Resolved run configuration</summary>' + _pre(ctx.cfg) + '</details>' + _pre(_read(work.root / "env.json"), "env.json missing"))
    summary = None if manifest is None else {k: v for k, v in manifest.items() if k != "scenes"}
    if summary is not None:
        summary["n_scenes"] = len(manifest["scenes"])
        summary["rejections"] = [scene.get("rejections") for scene in manifest["scenes"] if scene.get("rejections")]
    body.append(_pre(summary, manifest_reason or "synthetic manifest missing") + _pre([
        {"set": name, "n_images": len(records), "images": [meta for _, _, meta in records]} for name, records in real_records.items()]))
    splits = _read(work.prepared / "splits.json")
    body.append(_table([{"split": key, "n_images": len(value)} for key, value in (splits or {}).items()], ["split", "n_images"])
                + '<details><summary>Split entries</summary>' + _pre(splits, "splits.json missing") + '</details>'
                + _pre(_read(work.prepared / "leakage.json"), "leakage.json missing"))
    ordered = sorted(scene_records.items(), key=lambda entry: entry[1][1].get("pixel_size_nm", entry[1][1].get("pixel_nm", 0)))
    selected = [ordered[i] for i in sorted(set(np.linspace(0, len(ordered) - 1, min(8, len(ordered)), dtype=int)))] if ordered else []
    samples = ""
    for name, (item, meta) in selected:
        samples += images.render(tifffile.imread(item / "image.tif"), tifffile.imread(item / "labels.tif"), None, f"{name}: {meta.get('pixel_size_nm', meta.get('pixel_nm'))} nm")
    for name, records in real_records.items():
        for image, lab, meta in records:
            if lab is not None:
                lab = metrics.area_gate(lab) if name.startswith("cas12a-") else lab
                samples += images.render(image, lab, None, name + ": plain area-gated labels" if name.startswith("cas12a-") else name + ": reference labels")
    body.append((_missing(manifest_reason) if manifest_reason else "") + ('<div class="grid">' + samples + '</div>' if samples else _missing("prepared samples unavailable")))
    train = _train(run)
    curves = ""
    validation_label = (ctx.cfg["train"].get("validation_set") or "synthetic-val") + " mAP"
    losses = ["loss", "fg", "dist"] + ["flow"] * any("flow" in row for row in train)  # flow: four-head runs only
    for keys, label in ((losses, "loss"), (["lr"], "learning rate"), (["val_mAP"], validation_label)):
        series = {key: [(row["step"], row[key]) for row in train if key in row] for key in keys}
        curves += svg.line(series, "step", label)
    body.append(curves if train else _missing("train_log.jsonl missing"))
    timing = _throughput(work, run, train)
    def timing_value(key):
        value = timing[key]
        return "n/a" if value is None else f"{value * 100:.5g}%" if key.endswith("_share") else value
    body.append(_table([{"Measurement": label, "Value": timing_value(key)}
                        for key, label in throughput.LABELS.items()], ["Measurement", "Value"])
                + "<p>Wall steps/s includes only steps through the last validation and subtracts estimated idle, "
                  "trainer-blocked validation and checkpoint time; async validation work overlaps training. "
                  "Idle is estimated from the last durable timestamp; unlogged work before a stop cannot be reconstructed. "
                  "Loader wait includes worker startup. Concurrent intervals start at the recorded training start "
                  "(or first validation timestamp) and end at the last validation; peers without timestamps are counted separately.</p>")
    tables = ""
    accuracy_title = "Accuracy (synthetic and human-labelled sets)" if any(o["kind"] == "accuracy" and o["set"] != "synth-test" for o in objects) else "Accuracy (synth-test)"
    for kind, title in (("accuracy", accuracy_title), ("agreement", "Agreement with Fiji watershed")):
        tables += "<h3>" + title + "</h3>"
        rows = []
        for obj in objects:
            if obj["kind"] == kind:
                rows.append({"method": obj["method"], "set": obj["set"], **obj["pooled"], **obj["split_merge"], **obj["boundary"], **obj["width"],
                    "foreground_iou": obj.get("foreground_iou"),
                    "predicted_foreground": obj.get("foreground_fraction", {}).get("predicted_mean"),
                    "reference_foreground": obj.get("foreground_fraction", {}).get("reference_mean"),
                    "over_half_foreground": obj.get("foreground_fraction", {}).get("over_half_rate")})
                if "agreement_matched" in obj:
                    matched = obj["agreement_matched"]
                    rows.append({"method": obj["method"] + " (convention matched)", "set": obj["set"], **matched["pooled"], **matched["split_merge"], **matched["boundary"], **matched["width"]})
        tables += _table(rows, ["method", "set", "mAP", "F1_50", "foreground_iou", "predicted_foreground", "reference_foreground",
                               "over_half_foreground", "precision_50", "recall_50", "merges_per_100", "splits_per_100", "hd95_px_median", "abs_err_px_median"])
    diagnostic_rows = [{"method": obj["method"], "set": obj["set"], **obj["diagnostic"]} for obj in objects if obj.get("diagnostic")]
    if diagnostic_rows:
        tables += "<h3>Diagnostics (report only)</h3>" + _table(diagnostic_rows, ["method", "set", "c5_tight_mAP", "unlit_ref_share"])
    if any(obj["method"].startswith("omnipose:") for obj in objects):
        tables += "<p>bact_phase_omni is a phase-contrast model run on brightfield.</p>"
    if not (run / "baseline").exists():
        tables += _missing((_read(run / "steps" / "baseline.json") or {}).get("skipped", "baseline inputs missing"))
    body.append(tables)
    predictions = "<p>TP green; FP magenta; FN red. Model outputs only. Cas12a outlines show agreement, not biological ground truth. C5 and unlit-cell measures are diagnostics.</p>"
    before_predictions = images.count
    for obj in objects:
        if not obj["method"].startswith("model:"):
            continue
        for row in obj["images"]:
            mask = run / "eval" / paths.slug(obj["method"]) / obj["set"] / "masks" / (row["id"] + ".npy")
            if not mask.exists():
                continue
            if obj["set"] == "synth-test" and "test/" + row["id"] in scene_records:
                item, _ = scene_records["test/" + row["id"]]
                image, reference = tifffile.imread(item / "image.tif"), tifffile.imread(item / "labels.tif")
            else:
                record = next((record for record in real_records.get(obj["set"], []) if record[2]["image_id"] == row["id"]), None)
                if record is None:
                    continue
                image, reference, _ = record
            if obj["set"].startswith("cas12a-"):
                reference = metrics.area_gate(reference)
            caption = obj["set"] + ": " + row["id"] + (" (plain area-gated labels)" if obj["set"].startswith("cas12a-") else "")
            predictions += images.render(image, reference, np.load(mask, allow_pickle=False), caption)
    if manifest_reason:
        predictions += _missing(manifest_reason)
    if images.count == before_predictions:
        predictions += _missing("model masks or source images missing")
    body.append('<div class="grid">' + predictions + '</div>')
    ood = _read(run / "eval" / "ood.json")
    ood_body = '<p class="notice">!!! Gate 6 at risk: the OOD reference and threshold come from synthetic scenes only.</p>'
    threshold = (ood or {}).get("threshold", ((tune or {}).get("ood") or {}).get("threshold"))
    for name, row in (ood or {}).get("classes", ood or {}).items():
        ood_body += "<h3>" + _e(name) + "</h3>" + _pre(row)
        if isinstance(row, dict):
            scores = row.get("scores", [image["score"] for image in row.get("images", []) if "score" in image])
            if scores:
                ood_body += svg.hist(scores, 20, {"threshold": threshold})
    body.append(ood_body + (_missing("eval/ood.json missing") if ood is None else ""))
    grid = ((tune or {}).get("post") or {}).get("grid", [])
    xs, ys = sorted({row[0] for row in grid}), sorted({row[1] for row in grid})
    lookup = {(x, y): value for x, y, value in grid}
    body.append(svg.heatmap([[lookup.get((x, y)) for x in xs] for y in ys], xs, ys) if grid else _missing("tune grid missing"))
    downstream = [_read(path) for path in sorted((run / "downstream").glob("*/*.json"))]
    body.append(_table(downstream, ["set", "method", "n_locs", "assignment_agreement", "n_cells_matched", "d_rel_err_median"]))
    body.append(_pre(_read(run / "check.json"), "check.json missing"))
    exports = [path for path in sorted((run / "export").glob("*.safetensors")) if "cases" not in path.name]
    headers = ""
    for path in exports:
        try:
            meta, header, _ = read_segmodel(path)
        except (OSError, ValueError, KeyError) as exc:
            raise SegmodelError("report", f"cannot read export {path}: {exc}", "run export to write a valid model") from None
        summary = {k: v for k, v in header.items() if k not in ("graph", "tensors")}
        summary.update(graph_operations=len(header.get("graph", [])), tensor_count=len(header.get("tensors", {})))
        headers += "<h3>" + _e(path.name) + "</h3>" + _pre({"metadata": {k: v for k, v in meta.items() if k != "model"}, "model": summary})
    body.append(headers or _missing("exported model missing"))
    sections = list(zip(SECTIONS, body))
    document = _document("Segmentation run " + ctx.run_id, sections).encode("utf-8")
    if len(document) > MAX_BYTES:
        largest = max(sections, key=lambda item: len(item[1].encode("utf-8")))[0]
        raise SegmodelError("report", f"report exceeds 25 MB; largest section: {largest}", "reduce the recorded sample content")
    paths.atomic_write(run / "report.html", document)


def compare(work, run_ids):
    rows = []
    run_ids = list(dict.fromkeys(run_ids))
    train_by_run = {work.run(paths.safe_component(run_id)): _train(work.run(paths.safe_component(run_id))) for run_id in run_ids}
    intervals = _peer_intervals(work, train_by_run)
    for run_id in run_ids:
        run = work.run(paths.safe_component(run_id))
        cfg = config.load([run / "config.toml"])
        scientific = copy.deepcopy(cfg)
        scientific["run"].pop("seed", None)
        for section, key in config.HASH_EXCLUDED:
            scientific[section].pop(key, None)
        digest = hashlib.sha256(json.dumps(scientific, sort_keys=True).encode()).hexdigest()
        train, objects = train_by_run[run], _objects(run)
        vals = [row["val_mAP"] for row in train if row.get("val_mAP") is not None]
        tune = _read(run / "tune.json") or {}
        cells = tune.get("post", {}).get("grid", [])
        best = max(cells, key=lambda cell: cell[2]) if cells else None
        defaults = config.load([])
        overlays = {section: {key: value for key, value in keys.items() if value != defaults[section][key]} for section, keys in cfg.items()}
        row = {"run": run_id, "config_hash_except_train_seed": digest, "overlays": {s: v for s, v in overlays.items() if v},
               "train_seed": cfg["run"]["seed"], "steps": cfg["train"]["steps"], "train_log_last_val_mAP": vals[-1] if vals else None,
               "tune_best_val_mAP": best[2] if best else None, "tune_best_fg_threshold": best[0] if best else None, "tune_best_h_min": best[1] if best else None,
               "synth_test_mAP": None, "synth_test_F1_50": None, "synth_test_merges_splits_per_100": None}
        row.update(_throughput(work, run, train, intervals))
        for obj in objects:
            if not obj["method"].startswith("model:"):
                continue
            if obj["set"] == "synth-test":
                row.update(synth_test_mAP=obj["pooled"]["mAP"], synth_test_F1_50=obj["pooled"]["F1_50"],
                           synth_test_merges_splits_per_100=sum(obj["split_merge"][key] or 0 for key in ("merges_per_100", "splits_per_100")))
            else:
                row[obj["set"] + "_plain_agreement"] = obj["pooled"]["mAP"]
                row[obj["set"] + "_matched_agreement"] = obj.get("agreement_matched", {}).get("pooled", {}).get("mAP")
        ood = _read(run / "eval" / "ood.json") or {}
        for name, value in ood.get("classes", ood).items():
            if isinstance(value, dict):
                row["OOD_" + name] = value.get("flag_rate")
        rows.append(row)
    groups = []
    for digest in sorted({row["config_hash_except_train_seed"] for row in rows}):
        members = [row for row in rows if row["config_hash_except_train_seed"] == digest]
        summary = {}
        keys = set().union(*(row.keys() for row in members)) - {"train_seed", "steps"}
        for key in sorted(keys):
            values = [row[key] for row in members if isinstance(row.get(key), (float, int))]
            if values:
                summary[key] = {"mean": statistics.mean(values), "sd": statistics.stdev(values) if len(values) > 1 else None, "n": len(values)}
        groups.append({"config_hash": digest, "n": len(members), "runs": [row["run"] for row in members], "metrics": summary})
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M")
    target = work.runs / ("compare-" + stamp)
    index = 2
    while target.with_suffix(".json").exists() or target.with_suffix(".html").exists():
        target = work.runs / (f"compare-{stamp}-{index}")
        index += 1
    paths.atomic_write(target.with_suffix(".json"), json.dumps({"runs": rows, "groups": groups}, indent=2, allow_nan=False) + "\n")
    columns = list(dict.fromkeys(key for row in rows for key in row if key not in ("config_hash_except_train_seed", "overlays")))
    overlays = [{"run": row["run"], "key": section + "." + key, "value": json.dumps(value)}
                for row in rows for section, keys in row["overlays"].items() for key, value in keys.items()]
    summaries = [{"runs": ", ".join(group["runs"]), "metric": metric,
                  "mean ± sd (n)": f"{value['mean']:.5g} ± {value['sd']:.5g} ({value['n']})" if value["sd"] is not None else f"{value['mean']:.5g} ± — ({value['n']})"}
                 for group in groups for metric, value in group["metrics"].items()]
    document = _document("Run comparison", [("Runs", _table(rows, columns)), ("Config overlays (resolved differences)", _table(overlays, ["run", "key", "value"])), ("Training seed groups: mean ± sd", _table(summaries, ["runs", "metric", "mean ± sd (n)"]))])
    paths.atomic_write(target.with_suffix(".html"), document)
