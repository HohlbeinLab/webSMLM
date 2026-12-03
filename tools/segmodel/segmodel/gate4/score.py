"""Gate 4, scoring half: the annotators' label TIFFs against each method's masks (rulings A2, A3, A4, A6, A7).

Headline = pooled whole-field `eval.metrics` numbers (`image_metrics` per field, `summarise` over the fields) per
method and annotator, and their plain mean over the annotators. Interval = a paired block bootstrap: every field is cut
into grid x grid blocks and its whole-field result is decomposed exactly over them (ruling A4a: every count goes to the
block of one cell's centroid, so the rows sum to the whole-field numbers and the identity draw is the headline); the
blocks are resampled with replacement over all fields and the pooled numbers are recomputed from the resampled rows.
The draws are made once and shared by every method, every annotator and the ceiling, so each paired difference gets
its own interval from the same draws. The reading of a difference comes from its interval only; no pass or fail and no
margin is stated (gate 4 gives no number)."""
import json
import math
import re
import time
from pathlib import Path

import numpy as np
import tifffile
from scipy import ndimage

from .. import log, paths
from ..cli import REPO
from ..eval import metrics as M
from ..log import SegmodelError
from ..train.norm import percentile_linear  # the kit's one percentile (a lint test forbids np.percentile elsewhere)
from . import fields

STEP = "gate4 score"
KEY_FORMAT = "webSMLM-gate4-key"
REPORT_FORMAT = "webSMLM-gate4-report"
DEFAULT_SEED = fields.DEFAULT_SEED
DEFAULT_BOOT = 2000
DEFAULT_GRID = 4
MIN_CELLS = 20      # per annotated field: fewer is refused (a wrong macro output or a wrong image)
MIN_CELL_PX = 30    # the protocol's minimum cell size; smaller annotated objects are warned about
INTERVAL = (2.5, 97.5)
METRICS = ("mAP", "F1_50", "merges_splits_per_100")
METRIC_LABELS = {"mAP": ("mAP (IoU 0.50 to 0.95)", 3), "F1_50": ("F1 at IoU 0.5", 3),
                 "merges_splits_per_100": ("merges + splits per 100 reference cells (lower is better)", 1)}
MASK_EXTENSIONS = (".npy", ".tif", ".tiff")
ANNOTATION_EXTENSIONS = (".tif", ".tiff")
RESERVED_ANNOTATORS = ("cells", "mean")  # keys of a method's entry in the report
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,31}\Z")
EIGHT = np.ones((3, 3), bool)
LISTED = 5  # ids named in one warning before "and N more"
LIMITS = ("The interval is a block bootstrap inside these fields: it measures cell-sampling noise, not "
          "field-to-field variation.",
          "No pass or fail is stated: gate 4 gives no number; the owner sets the margin.",
          "Annotation rules version: {protocol_version}.")


def _refuse(what, todo):
    raise SegmodelError(STEP, what, todo)


# ---------------------------------------------------------------- inputs

def _load_key(path):
    path = Path(path)
    try:
        key = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        _refuse(f"cannot read the key file {path}: {e}", "give the key/key.json that `export` wrote (not the handout)")
    if not isinstance(key, dict) or key.get("format") != KEY_FORMAT:
        got = key.get("format") if isinstance(key, dict) else type(key).__name__
        _refuse(f"{path} is not a gate 4 key (its format is {got!r}, expected {KEY_FORMAT!r})",
                "give the key/key.json that `export` wrote")
    if key.get("version") != 1:
        _refuse(f"{path} has key version {key.get('version')!r} and only version 1 is read",
                "export the fields again with this kit")
    flds, seen = key.get("fields"), set()
    ok = isinstance(flds, list) and bool(flds) and isinstance(key.get("protocol_version"), str)
    for f in flds if ok else ():
        ok = (ok and isinstance(f, dict) and all(isinstance(f.get(k), str) and f[k] for k in ("blind_id", "set", "image_id"))
              and all(isinstance(f.get(k), int) and not isinstance(f.get(k), bool) and f[k] > 0 for k in ("height", "width"))
              and f["blind_id"] not in seen)
        seen.add(f.get("blind_id") if isinstance(f, dict) else None)
    if not ok:
        _refuse(f"{path} has no usable list of fields (blind_id, set, image_id, height, width) or protocol_version",
                "give the key/key.json that `export` wrote, unedited")
    return key


def _check_int(name, value, low, todo):
    if isinstance(value, bool) or not isinstance(value, int) or value < low:
        _refuse(f"--{name} {value!r} is not a whole number of at least {low}", todo)


def parse_named(items, what):
    """`NAME=DIR` strings to an ordered {name: dir}; a malformed item or a repeated name is refused."""
    out = {}
    for item in items or ():
        name, sep, folder = str(item).partition("=")
        if not (sep and name and folder):
            _refuse(f"{what} {item!r} is not written NAME=DIR", "write a name, an equals sign and the folder, with no space")
        if name in out:
            _refuse(f"{what} {name} is given twice", "give each name once")
        out[name] = folder
    return out


def _check_names(named, what, reserved=()):
    for name in named:
        if not NAME.match(str(name)) or name in reserved:
            extra = f" and is not one of {', '.join(reserved)}" if reserved else ""
            _refuse(f"{what} name {name!r} is not allowed (it must be 1 to 32 letters, digits, '_', '.' or '-', "
                    f"starting with a letter or digit{extra})", "choose another name")


def _load(path, label):
    try:
        return np.load(path, allow_pickle=False) if path.suffix.lower() == ".npy" else tifffile.imread(path)
    except Exception as e:  # tifffile and numpy raise their own types, ValueError or OSError, depending on the damage
        _refuse(f"cannot read {label} ({path}): {e}", "give a standard label TIFF (a method may also give a .npy)")


def _labels(path, label, height, width):
    """(labels, ids) of one mask file: labels are consecutive ints 1..n (0 = background, id gaps closed), ids[k] is the
    id that cell k has in the file. Refuses anything that is not a 2D integer label image of the key's size."""
    a = _load(path, label)
    if a.ndim != 2:
        _refuse(f"{label} ({path.name}) is not a 2D label image (its shape is {a.shape})",
                "save one 2D label image (0 = background, one whole number per cell)")
    if a.shape != (height, width):
        _refuse(f"{label} ({path.name}) is {a.shape[1]} x {a.shape[0]} px but the key says the field is "
                f"{width} x {height} px", "annotate the handout image itself, without cropping or scaling it")
    if a.dtype.kind not in "iuf":
        _refuse(f"{label} ({path.name}) has the type {a.dtype}, not an integer label image",
                "save the label image (16-bit), not a binary mask or a picture")
    if a.dtype.kind == "f" and not (np.isfinite(a).all() and (a == np.floor(a)).all()):
        _refuse(f"{label} ({path.name}) holds values that are not whole numbers",
                "save the label image, not a picture of it: one whole number per cell")
    if a.min() < 0:
        _refuse(f"{label} ({path.name}) holds negative ids", "save the label image with 0 = background and ids above 0")
    ids, inverse = np.unique(a.ravel(), return_inverse=True)
    inverse = inverse.reshape(a.shape)
    if ids[0] == 0:
        return inverse.astype(np.int32), ids
    return (inverse + 1).astype(np.int32), np.concatenate([[0], ids])


def _cell_count(lab):
    return int(lab.max(initial=0))


def _listed(items):
    return ", ".join(items[:LISTED]) + (f" and {len(items) - LISTED} more" if len(items) > LISTED else "")


def _annotation_warnings(lab, ids, who, bid):
    out = []
    multi = []
    for k, sl in enumerate(ndimage.find_objects(lab), 1):
        if sl is not None:
            pieces = ndimage.label(lab[sl] == k, structure=EIGHT)[1]
            if pieces > 1:
                multi.append(f"id {int(ids[k])} has {pieces} pieces")
    if multi:
        out.append(f"{who}, field {bid}: {len(multi)} annotated cell(s) in several 8-connected pieces "
                   f"({_listed(multi)}); a cell is one connected region, check the drawing")
    area = np.bincount(lab.ravel())[1:]
    small = [f"id {int(ids[k + 1])}: {int(a)} px" for k, a in enumerate(area) if a < MIN_CELL_PX]
    if small:
        out.append(f"{who}, field {bid}: {len(small)} annotated object(s) below {MIN_CELL_PX} px, the protocol's "
                   f"minimum ({_listed(small)})")
    return out


def _annotation_file(folder, name, bid):
    hits = [folder / (bid + e) for e in ANNOTATION_EXTENSIONS if (folder / (bid + e)).is_file()]
    if len(hits) > 1:
        _refuse(f"annotator {name}: {hits[0].name} and {hits[1].name} both exist in {folder}", "keep one file per field")
    if not hits:
        _refuse(f"annotator {name} has no {bid}.tif in {folder}",
                "every field needs a label TIFF named by its blind id (other files in the folder are ignored)")
    return hits[0]


def _read_annotators(ann_dirs, flds):
    out = {}
    for name, folder in ann_dirs.items():
        folder = Path(folder)
        if not folder.is_dir():
            _refuse(f"annotator {name}: folder {folder} not found", "give the folder that holds the label TIFFs F01.tif, ...")
        labs, cells, warnings = [], {}, []
        for f in flds:
            bid = f["blind_id"]
            path = _annotation_file(folder, name, bid)
            lab, ids = _labels(path, f"annotation of annotator {name}, field {bid}", f["height"], f["width"])
            n = _cell_count(lab)
            if n < MIN_CELLS:
                _refuse(f"annotation {path.name} of annotator {name} has {n} cells and at least {MIN_CELLS} are needed",
                        "check that the Fiji macro saved the label image (16-bit) of the right field")
            warnings += _annotation_warnings(lab, ids, f"annotator {name}", bid)
            labs.append(lab)
            cells[bid] = n
        out[name] = {"labs": labs, "cells": cells, "warnings": warnings}
    return out


def _flat_source(folder, name, flds):
    folder = Path(folder)
    if not folder.is_dir():
        _refuse(f"method {name}: folder {folder} not found", "give a folder of <image id>.npy or .tif label files")
    per = {}
    for f in flds:
        hits = [folder / (f["image_id"] + e) for e in MASK_EXTENSIONS if (folder / (f["image_id"] + e)).is_file()]
        if len(hits) > 1:
            _refuse(f"method {name}: {hits[0].name} and {hits[1].name} both exist in {folder}", "keep one file per field")
        per[f["blind_id"]] = hits[0] if hits else folder / (f["image_id"] + ".npy")
    return per


def _run_sources(run, prepared, flds, replaced=()):
    """The four named methods of a kit run folder (and the Fiji regions of the prepared sets): {method: {blind id:
    file, or None for an extra-image field, which a run does not hold}}. A method in `replaced` (given with --pred) is
    not looked up (its entry is empty and the caller overwrites it), so `--pred model=DIR` also works for a run with
    no or several model__* folders."""
    run = Path(run)
    if not run.is_dir():
        _refuse(f"run folder {run} not found", "give a runs/<id> folder of the kit")
    folders = {"model": None, "omnipose_tuned": run / "baseline" / "omnipose__tuned",
               "watershed_tuned": run / "baseline" / "watershed__tuned"}
    if "model" not in replaced:
        models = sorted(p for p in (run / "eval").glob("model__*") if p.is_dir()) if (run / "eval").is_dir() else []
        if len(models) != 1:
            found = ", ".join(p.name for p in models)
            _refuse(f"{run / 'eval'} holds {len(models)} model__* folders" + (f" ({found})" if models else "")
                    + " and exactly one is needed", "keep one, or give the model masks with --pred model=DIR")
        folders["model"] = models[0]
    out = {name: {f["blind_id"]: None if f["set"] == fields.EXTRA else
                  folder / f["set"] / "masks" / (f["image_id"] + ".npy") for f in flds}
           if folder is not None else {} for name, folder in folders.items()}
    out["fiji"] = {f["blind_id"]: None if f["set"] == fields.EXTRA else
                   Path(prepared) / f["set"] / f["image_id"] / "labels.tif" for f in flds}
    return out


def _read_methods(sources, flds):
    for name, per in sources.items():   # every method covers every field, before anything is read
        for f in flds:
            p = per[f["blind_id"]]
            if p is None or not p.is_file():
                where = f" (expected {p})" if p is not None else ""
                _refuse(f"method {name} has no mask for field {f['blind_id']} ({f['set']}/{f['image_id']}){where}",
                        "add it, or give the method with --pred NAME=DIR (a field given with --image is covered only "
                        "by --pred)")
    out = {}
    for name, per in sources.items():
        labs, cells = [], {}
        for f in flds:
            lab, _ = _labels(per[f["blind_id"]], f"mask of method {name}, field {f['blind_id']}", f["height"], f["width"])
            labs.append(lab)
            cells[f["blind_id"]] = _cell_count(lab)
        out[name] = {"labs": labs, "cells": cells}
    return out


# ---------------------------------------------------------------- numbers

def _cell_blocks(lab, grid):
    """Block index (row * grid + column) of every cell id, from the block that holds its centroid; -1 for 0 and for an
    id that is not in the image, so `result[lab]` is the block of each pixel's cell."""
    h, w = lab.shape
    ys, xs = np.nonzero(lab)
    ids = lab[ys, xs]
    n = int(lab.max(initial=0))
    area = np.bincount(ids, minlength=n + 1)
    cy = np.bincount(ids, weights=ys, minlength=n + 1) / np.maximum(area, 1)
    cx = np.bincount(ids, weights=xs, minlength=n + 1) / np.maximum(area, 1)
    by = np.minimum((cy * grid / h).astype(np.int64), grid - 1)
    bx = np.minimum((cx * grid / w).astype(np.int64), grid - 1)
    block = by * grid + bx
    block[area == 0] = -1
    return block


def _block_rows(ref, pred, grid):
    """One row per block of one field: the whole-field result of `image_metrics` decomposed exactly over the blocks
    (ruling A4a), so every counted key summed over the rows is the whole-field number. The field is matched once with
    eval.metrics's own relabel, overlap_table and match (the pairs and tie-breaks `image_metrics` uses, per threshold),
    then each count goes to the block of one cell's centroid: a true positive, a false negative, a split and its
    fragments to the block of the reference cell; a false positive, a merge and its merged cells to the block of the
    prediction. n_gt and n_pred go by each cell's own block. A pair whose centroids lie in different blocks is still one
    true positive, and a merge or split across a border is still counted. The rows keep summarise()'s keys (the
    boundary and width lists empty, foreground_iou 1.0, count_error None: summarise's other outputs are not used).
    The IoU and the majority-overlap (>= 0.5 on the pair's own side) merge and split rules mirror `image_metrics`; the
    tests pin the equality, so a change there fails loudly."""
    g, ng = M.relabel(ref)
    p, npr = M.relabel(pred)
    gi, pj, inter, area_g, area_p = M.overlap_table(g, p)
    iou = inter / (area_g[gi] + area_p[pj] - inter) if len(inter) else np.zeros(0)
    cov_g = inter / area_g[gi] if len(inter) else np.zeros(0)   # share of the reference cell inside the prediction
    cov_p = inter / area_p[pj] if len(inter) else np.zeros(0)   # share of the prediction inside the reference cell
    nb = grid * grid
    bg, bp = _cell_blocks(g, grid)[1:], _cell_blocks(p, grid)[1:]   # block of reference cell k + 1, of prediction k + 1
    n_gt, n_pred = np.bincount(bg, minlength=nb), np.bincount(bp, minlength=nb)
    tp, fp, fn = [], [], []
    for t in M.THRESHOLDS:
        pairs = M.match(gi, pj, iou, t)
        hit_g = np.bincount(bg[[a - 1 for a, _ in pairs]], minlength=nb)
        hit_p = np.bincount(bp[[b - 1 for _, b in pairs]], minlength=nb)
        tp.append(hit_g)
        fn.append(n_gt - hit_g)    # reference cells without a partner, in their own block
        fp.append(n_pred - hit_p)  # predictions without a partner, in their own block
    swallowed = np.bincount(pj[cov_g >= 0.5], minlength=npr + 1)[1:]   # per prediction: reference cells it covers
    contained = np.bincount(gi[cov_p >= 0.5], minlength=ng + 1)[1:]    # per reference cell: predictions inside it
    merged, split = swallowed >= 2, contained >= 2
    merges = np.bincount(bp[merged], minlength=nb)
    merged_gt = np.bincount(bp[merged], weights=swallowed[merged], minlength=nb)
    splits = np.bincount(bg[split], minlength=nb)
    fragments = np.bincount(bg[split], weights=contained[split], minlength=nb)
    return [{"n_gt": int(n_gt[b]), "n_pred": int(n_pred[b]), "tp": [int(x[b]) for x in tp],
             "fp": [int(x[b]) for x in fp], "fn": [int(x[b]) for x in fn], "merges": int(merges[b]),
             "merged_gt": int(merged_gt[b]), "splits": int(splits[b]), "split_fragments": int(fragments[b]),
             "hd95_px": [], "width_err_px": [], "foreground_iou": 1.0, "count_error": None} for b in range(nb)]


def _numbers(rows):
    """(mAP, F1 at 0.5, merges + splits per 100 reference cells) pooled over the rows; NaN when no reference cell."""
    s = M.summarise(rows)
    sm = s["split_merge"]
    ms = math.nan if sm["merges_per_100"] is None else sm["merges_per_100"] + sm["splits_per_100"]
    return np.array([s["pooled"]["mAP"], s["pooled"]["F1_50"], ms])


def _pair(refs, preds, grid):
    whole = [M.image_metrics(r, p) for r, p in zip(refs, preds)]
    return {"head": _numbers(whole), "n_gt": sum(w["n_gt"] for w in whole), "n_pred": sum(w["n_pred"] for w in whole),
            "rows": [row for r, p in zip(refs, preds) for row in _block_rows(r, p, grid)]}


def _draws(rows, idx):
    out = np.empty((len(idx), len(METRICS)))
    for d, pick in enumerate(idx):
        out[d] = _numbers([rows[i] for i in pick])
    return out


def _interval(x):
    x = x[np.isfinite(x)]
    if not len(x):
        return None, None
    lo, hi = percentile_linear(x, INTERVAL)
    return float(lo), float(hi)


def _finite(v):
    return float(v) if v is not None and math.isfinite(v) else None


def _obj(value, draws):
    lo, hi = _interval(draws)
    return {"value": _finite(value), "lo": lo, "hi": hi}


def _metric_objects(head, draws, n_gt, n_pred):
    return {**{m: _obj(head[i], draws[:, i]) for i, m in enumerate(METRICS)}, "n_gt": n_gt, "n_pred": n_pred}


def _mean_count(values):
    m = sum(values) / len(values)
    return int(m) if m == int(m) else m


def _outside(o):
    return o["value"] is not None and o["lo"] is not None and not o["lo"] - 1e-12 <= o["value"] <= o["hi"] + 1e-12


def _interval_warnings(report):
    """Names every value (the exact whole-field number) that lies outside its own interval. The rows decompose the
    whole field exactly, so this does not happen on ordinary data; a percentile interval of a skewed statistic
    resampled from very few cells per block (or from blocks that hold no cell) does not have to contain the exact value,
    and then the reader is told instead of left to notice."""
    heads = [f"{m} / {a} / {k}" for m, per in report["methods"].items() for a in [*report["annotators"], "mean"]
             for k in METRICS if _outside(per[a][k])]
    heads += [f"ceiling / {k}" for k in METRICS if report["ceiling"] and _outside(report["ceiling"][k])]
    diffs = [f"{d['method']} / {d['annotator']} / {d['metric']}" for d in report["differences"] if _outside(d)]
    note = "the interval comes from so few cells per block that it does not contain the whole-field value; read it as rough"
    return ([f"{len(heads)} headline value(s) lie outside their own interval ({_listed(heads)}): {note}"] if heads else []) +            ([f"{len(diffs)} difference(s) lie outside their own interval ({_listed(diffs)}): {note}"] if diffs else [])


def _reading(reference, method, lo, hi, metric):
    if lo is None:
        text = f"undefined for {method} (no bootstrap draw has a value)"
    elif lo > 0:
        text = f"{reference} above {method} (interval above zero)"
    elif hi < 0:
        text = f"{reference} below {method} (interval below zero)"
    else:
        text = f"not separable from {method} (interval contains zero)"
    return text + (" (lower is better)" if metric == "merges_splits_per_100" else "")


# ---------------------------------------------------------------- report

def _fmt(o, nd):
    if o["value"] is None:
        return "n/a"
    ends = "n/a" if o["lo"] is None else f"{o['lo']:.{nd}f}, {o['hi']:.{nd}f}"
    return f"{o['value']:.{nd}f} [{ends}]"


def _table(header, rows):
    return ["| " + " | ".join(header) + " |", "|" + "|".join("---" for _ in header) + "|"] + \
           ["| " + " | ".join(r) + " |" for r in rows]


def _markdown(rep):
    names = list(rep["annotators"])
    who = names + ["mean"]
    md = ["# Gate 4 scoring report", "",
          "Values are the pooled whole-field numbers; the brackets are the 95 % interval of a paired block bootstrap "
          f"({rep['boot']} draws over {rep['n_blocks']} blocks, grid {rep['grid']} x {rep['grid']}, seed {rep['seed']}).",
          "", "## Fields", ""]
    md += _table(["Field", "Set", "Image id", "Size (px)"],
                 [[f["blind_id"], f["set"], f["image_id"], f"{f['width']} x {f['height']}"] for f in rep["fields"]])
    md += ["", "## Headline", ""]
    rows = []
    for m, per in rep["methods"].items():
        for metric in METRICS:
            label, nd = METRIC_LABELS[metric]
            rows.append([m, label] + [_fmt(per[a][metric], nd) for a in who])
    md += _table(["Method", "Metric"] + [f"annotator {a}" for a in names] + ["mean"], rows)
    if rep["ceiling"]:
        c = rep["ceiling"]
        md += ["", f"## Ceiling (annotator {c['reference']} as the reference, annotator {c['other']} as the method)", ""]
        md += _table(["Metric", "Value"], [[METRIC_LABELS[k][0], _fmt(c[k], METRIC_LABELS[k][1])] for k in METRICS])
    if rep["differences"]:
        md += ["", f"## Paired differences ({rep['reference_method']} minus the other method)", ""]
        md += _table(["Method", "Annotator", "Metric", "Difference", "Reading"],
                     [[d["method"], d["annotator"], METRIC_LABELS[d["metric"]][0],
                       _fmt(d, METRIC_LABELS[d["metric"]][1]), d["reading"]] for d in rep["differences"]])
    md += ["", "## Cells per field", ""]
    bids = [f["blind_id"] for f in rep["fields"]]
    cell_rows = [[f"annotator {a}"] + [str(rep["annotators"][a]["cells"][b]) for b in bids] for a in names]
    cell_rows += [[m] + [str(per["cells"][b]) for b in bids] for m, per in rep["methods"].items()]
    md += _table(["Mask"] + bids, cell_rows)
    warns = [w for a in names for w in rep["annotators"][a]["warnings"]] + rep["warnings"]
    md += ["", "## Warnings", ""] + ([f"- {w}" for w in warns] or ["none"])
    md += ["", "## Limits", ""]
    for line in rep["limits"]:
        md += [line, ""]
    return "\n".join(md[:-1]) + "\n"


# ---------------------------------------------------------------- entry

def score(key_path, annotators, out_dir, run_dir=None, preds=None, prepared_root=None, seed=DEFAULT_SEED,
          boot=DEFAULT_BOOT, grid=DEFAULT_GRID):
    """Scores every method against every annotator and writes out_dir/gate4_report.json and .md; returns the report.

    annotators: one or two {name: folder of <blind id>.tif}; preds: {method name: folder of <image id>.npy or .tif};
    run_dir: a kit run folder that supplies model, omnipose_tuned, watershed_tuned and fiji (a pred of the same name
    replaces it). The first method (`model` when there is one) is the reference of the paired differences. Everything
    is read and checked before anything is computed, so a refusal leaves no report behind."""
    t0 = time.perf_counter()
    _check_int("seed", seed, 0, "pass a whole number such as 20261127")
    _check_int("boot", boot, 1, "pass the number of bootstrap draws, such as 2000")
    _check_int("grid", grid, 1, "pass the blocks per field side, such as 4")
    key = _load_key(key_path)
    flds = key["fields"]
    ann_dirs, pred_dirs = dict(annotators or {}), dict(preds or {})
    if not 1 <= len(ann_dirs) <= 2:
        _refuse(f"{len(ann_dirs)} annotators given and one or two are needed", "give --annotator NAME=DIR once or twice")
    _check_names(ann_dirs, "annotator", RESERVED_ANNOTATORS)
    _check_names(pred_dirs, "method")
    out = Path(out_dir)
    if out.exists() and not out.is_dir():
        _refuse(f"{out} is a file", "choose a folder for the report")

    sources = {}
    if run_dir is not None:
        sources.update(_run_sources(run_dir, prepared_root or paths.Work(REPO / "temp" / "segmodel").prepared, flds,
                                    replaced=pred_dirs))
    for name, folder in pred_dirs.items():
        sources[name] = _flat_source(folder, name, flds)
    if not sources:
        _refuse("no method to score", "give --run RUN_DIR and/or --pred NAME=DIR")
    ann = _read_annotators(ann_dirs, flds)
    meth = _read_methods(sources, flds)
    log.info(STEP, f"{len(flds)} fields, {len(ann)} annotator(s), {len(meth)} method(s); {boot} bootstrap draws")

    names = list(ann)
    pairs = {(m, a): _pair(ann[a]["labs"], meth[m]["labs"], grid) for m in meth for a in names}
    ceiling = _pair(ann[names[0]]["labs"], ann[names[1]]["labs"], grid) if len(names) == 2 else None
    n_blocks = grid * grid * len(flds)
    idx = np.random.default_rng(seed).integers(0, n_blocks, size=(boot, n_blocks))
    t1 = time.perf_counter()
    for p in [*pairs.values(), *([ceiling] if ceiling else [])]:
        p["draws"] = _draws(p["rows"], idx)
    log.info(STEP, f"bootstrap: {boot} draws x {len(pairs) + bool(ceiling)} pairs in {time.perf_counter() - t1:.1f} s")

    res = {}   # (method, annotator or "mean") -> (head, draws, n_gt, n_pred)
    for m in meth:
        for a in names:
            p = pairs[(m, a)]
            res[(m, a)] = (p["head"], p["draws"], p["n_gt"], p["n_pred"])
        ps = [pairs[(m, a)] for a in names]
        res[(m, "mean")] = (np.mean([p["head"] for p in ps], axis=0), np.mean([p["draws"] for p in ps], axis=0),
                            _mean_count([p["n_gt"] for p in ps]), _mean_count([p["n_pred"] for p in ps]))
    reference = "model" if "model" in meth else next(iter(meth))
    if reference != "model":
        log.info(STEP, f"no method is called model: {reference} is the reference of the paired differences")
    differences = []
    for m in meth:
        if m == reference:
            continue
        for a in [*names, "mean"]:
            (h0, d0, *_), (h1, d1, *_) = res[(reference, a)], res[(m, a)]
            for i, metric in enumerate(METRICS):
                o = _obj(h0[i] - h1[i], d0[:, i] - d1[:, i])
                differences.append({"method": m, "vs": reference, "annotator": a, "metric": metric, **o,
                                    "reading": _reading(reference, m, o["lo"], o["hi"], metric)})

    warnings = []
    for label, p in [*(((f"{m} against annotator {a}"), p) for (m, a), p in pairs.items()),
                     *([(f"annotator {names[1]} against annotator {names[0]}", ceiling)] if ceiling else [])]:
        undefined = int(np.isnan(p["draws"][:, 2]).sum())
        if undefined:
            warnings.append(f"{label}: {undefined} of {boot} bootstrap draws hold no reference cell, so their merges + "
                            "splits value is undefined and the interval uses the other draws")
    report = {
        "format": REPORT_FORMAT, "version": 1, "protocol_version": key["protocol_version"], "seed": seed, "boot": boot,
        "grid": grid, "n_blocks": n_blocks, "reference_method": reference,
        "fields": [{k: f[k] for k in ("blind_id", "set", "image_id", "height", "width")} for f in flds],
        "annotators": {a: {"cells": ann[a]["cells"], "warnings": ann[a]["warnings"]} for a in names},
        "methods": {m: {"cells": meth[m]["cells"],
                        **{a: _metric_objects(*res[(m, a)]) for a in [*names, "mean"]}} for m in meth},
        "ceiling": None if ceiling is None else {"reference": names[0], "other": names[1],
                                                 **_metric_objects(ceiling["head"], ceiling["draws"], ceiling["n_gt"],
                                                                   ceiling["n_pred"])},
        "differences": differences, "warnings": warnings,
        "limits": [line.format(protocol_version=key["protocol_version"]) for line in LIMITS],
    }
    report["warnings"] += _interval_warnings(report)
    text_json = json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    text_md = _markdown(report)   # both are built before either file is replaced
    jpath = paths.atomic_write(out / "gate4_report.json", text_json)
    mpath = paths.atomic_write(out / "gate4_report.md", text_md)
    log.info(STEP, f"report: {jpath}")
    log.info(STEP, f"report: {mpath}")
    log.info(STEP, f"done in {time.perf_counter() - t0:.1f} s")
    return report
