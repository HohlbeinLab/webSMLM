"""BN/quantisation/proxy gates and postprocess/OOD tuning on synthetic data only (spec 13.11)."""
import contextlib
import io
import json
import copy
import multiprocessing
import queue
import signal
import time
import traceback

import numpy as np
import torch

from .. import log, paths
from ..bridge import Bridge
from ..export import proxy32, ood
from ..export.fold import check_modules, fold_bn, quantise
from ..export.graph import to_torch, run_graph
from ..export.selftest import make_selftest
from ..log import SegmodelError
from ..train.data import arrays, split_records, synth_directory, refuse_frozen_run, training_splits
from ..train.loop import load_checkpoint
from ..train.model import head_outputs
from . import metrics, pipeline

POLL_S = 1.0    # how often a waiting side checks that the other one is still alive
JOIN_S = 30.0   # time a worker that delivered gets to close its bridge and exit before it is stopped


def fold_check(model, cfg, folded):
    """Check fold algebra in float64, retaining the stored float32 weight rounding."""
    reference = copy.deepcopy(model).double()
    generator = torch.Generator().manual_seed(cfg["run"]["seed"])
    outputs = [{**q, "act": "none"} for q in head_outputs(model.head.out_channels)]
    weights = {name: tuple(None if tensor is None else tensor.double() for tensor in pair)
               for name, pair in to_torch(folded).items()}
    feature = cfg["ood"]["feature"]
    maximum = 0.
    for _ in range(4):
        x = torch.randn(1, 1, 256, 256, generator=generator, dtype=torch.float64)
        with torch.no_grad():
            ref = reference(x)[0]
        got, _ = run_graph(model.to_graph(), outputs, weights, x, feature)
        maximum = max(maximum, float((torch.stack(got) - ref).abs().div(1 + ref.abs()).max()))
    if maximum > 1e-5:
        raise SegmodelError("tune", f"BN fold relative error {maximum:g} exceeds 1e-5", "inspect the folded modules")
    return maximum


def _job(inbox):
    """The parent's (reference, cells); a worker whose parent is gone exits instead of waiting forever."""
    while True:
        try:
            return inbox.get(timeout=POLL_S)
        except queue.Empty:
            if not multiprocessing.parent_process().is_alive():
                raise SystemExit(1)


def _tune_worker(rank, threads, inbox, outbox):
    """One [tune] workers > 1 process. From inbox: (desc, deployed, owned [(index, record)]), then (reference,
    cells). Makes the forward maps of its val scenes once, keeps them, then sends for every grid cell
    [(index, image_metrics row, OOD score)] of those scenes. desc is this process's own copy."""
    signal.signal(signal.SIGINT, signal.SIG_IGN)   # Ctrl+C is the parent's; it stops the workers
    try:
        # CPU forward results depend on the intra-op thread count (measured: 1 and 6 threads differ from 24), so a
        # worker uses the parent's count and its maps equal the serial path's bit for bit.
        torch.set_num_threads(threads)
        desc, deployed, owned = _job(inbox)
        weights, held, t0 = to_torch(deployed), [], time.perf_counter()
        with Bridge() as bridge:
            for index, record in owned:
                scene = arrays(record)
                image, pxnm = scene["image"], scene["meta"]["pixel_size_nm"]
                fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0], pxnm, bridge)
                fm.pop("norm_resampled")   # finish does not read it
                held.append((index, fm, pxnm, scene["labels"]))
            t_maps = time.perf_counter() - t0
            reference, cells = _job(inbox)
            out, t0 = [], time.perf_counter()
            for fg, h in cells:
                desc["postprocess"]["params"].update(fg_threshold=fg, h_min=h)
                part = []
                for index, fm, pxnm, label in held:
                    result = pipeline.finish(desc, fm, reference, pxnm, bridge)
                    part.append((index, metrics.image_metrics(label, result["labels"]), result["score"]))
                out.append(part)
        message = ("rows", rank, (out, len(owned), t_maps, time.perf_counter() - t0))
    except Exception as e:
        message = ("error", rank, (f"{type(e).__name__}: {e}", traceback.format_exc()))
    if multiprocessing.parent_process().is_alive():   # an unread message would hold this process at exit
        outbox.put(message)


def _collect(procs, outbox, poll_s=POLL_S):
    """Each worker's grid rows, in worker order. A worker's error, or its exit without a message (seen on two polls
    in a row, so that a message sent just before the exit is still read), is a SegmodelError."""
    parts, gone = {}, set()
    while len(parts) < len(procs):
        try:
            kind, rank, payload = outbox.get(timeout=poll_s)
        except queue.Empty:
            dead = {r for r, p in enumerate(procs) if r not in parts and not p.is_alive()}
            if dead & gone:
                r = min(dead & gone)
                raise SegmodelError("tune", f"tune worker {r} stopped (exit code {procs[r].exitcode}) without its "
                                    "results", "rerun tune; with [tune] workers = 1 a failure shows in this process")
            gone = dead
            continue
        if kind == "error":
            what, trace = payload
            log.warn("tune", f"tune worker {rank} failed:\n{trace}")
            raise SegmodelError("tune", f"tune worker {rank} failed: {what}", "fix the cause shown above and rerun tune")
        parts[rank], n, t_maps, t_grid = payload
        log.info("tune", f"worker {rank}: maps of {n} val scenes in {t_maps:.1f} s, grid in {t_grid:.1f} s")
    return [parts[r] for r in range(len(procs))]


@contextlib.contextmanager
def _scene_workers(n, desc, deployed, val_records):
    """n spawned processes, each with its own Bridge, worker r owning the val scenes r, r + n, ...; yields
    rows(reference, cells) -> one list per worker of one [(index, row, score)] list per cell. The workers are
    stopped on the way out, also after an error or an interrupt."""
    mp = multiprocessing.get_context("spawn")
    outbox, inboxes, procs = mp.Queue(), [], []
    desc = copy.deepcopy(desc)   # a queue pickles later, in its own thread: no later change of desc may reach it
    try:
        for r in range(n):
            inboxes.append(mp.Queue())
            # Small start arguments: start() waits until the child has read them, the queue does not.
            p = mp.Process(target=_tune_worker, name=f"segmodel-tune-{r}", daemon=True,
                           args=(r, torch.get_num_threads(), inboxes[r], outbox))
            p.start()
            procs.append(p)
            inboxes[r].put((desc, deployed, [(i, val_records[i]) for i in range(r, len(val_records), n)]))
        log.info("tune", f"val scenes in {n} worker processes")

        def rows(reference, cells):
            for inbox in inboxes:
                inbox.put((reference, cells))
            parts = _collect(procs, outbox)
            for p in procs:
                p.join(JOIN_S)
            return parts
        yield rows
    finally:
        for p in procs:
            if p.is_alive():
                p.terminate()   # its Node bridge sees its stdin close and ends too
            p.join()
        for q in (outbox, *inboxes):
            q.cancel_join_thread()   # an unread reference must not hold this process at exit
            q.close()


def _merge_grid(cells, parts):
    """The serial grid loop's result from the workers' rows: rows merged in scene index order, then the same
    pooled mAP, first-cell OOD scores and strict > best cell."""
    grid, scores, best, post = [], [], -1., None
    for k, (fg, h) in enumerate(cells):
        merged = sorted((entry for part in parts for entry in part[k]), key=lambda entry: entry[0])
        value = metrics.summarise([row for _, row, _ in merged])["pooled"]["mAP"]
        grid.append([fg, h, value])
        if not scores:
            scores = [score for _, _, score in merged]
        if value > best:
            best, post = value, {"fg_threshold": fg, "h_min": h}
    return grid, scores, best, post


def tune_model(ctx, train_records, val_records, real_records=None, calibration_records=None):
    """Select postprocessing on the primary validation split; bank inputs are training-only."""
    refuse_frozen_run(ctx, "tune")
    cfg = ctx.cfg
    if cfg["train"].get("real_ratio", 0.) and not real_records:
        raise SegmodelError("tune", "real_ratio needs authorised real training windows", "load the real train split")
    paths.refuse_baseline(ctx.run_dir, root=ctx.work.root)
    checkpoint = ctx.run_dir / "checkpoints" / "best.pt"
    if not checkpoint.is_file():
        raise SegmodelError("tune", f"no best checkpoint at {checkpoint}", "run train first")
    if not train_records or not val_records:
        raise SegmodelError("tune", "synthetic train/val scenes are missing", "run synth first")
    model = load_checkpoint(checkpoint, "cpu")
    check_modules(model)
    folded = fold_bn(model)
    fold_max = fold_check(model, cfg, folded)
    stored, deployed = quantise(folded, cfg["export"]["dtype"])
    weights = to_torch(deployed)
    desc = pipeline.desc_for(cfg, model.to_graph())
    parity = cfg["export"]
    proxy_stats = []
    maps, labels = [], []
    n = min(cfg["tune"]["workers"], len(val_records))
    # With n > 1 the workers start first, so their forward maps overlap the self-test and the OOD reference here.
    workers = _scene_workers(n, desc, deployed, val_records) if n > 1 else contextlib.nullcontext()
    with workers as worker_rows, Bridge() as bridge:
        x, expected = make_selftest(desc, weights, parity["selftest_px"], cfg["run"]["seed"], bridge)
        actual, _ = proxy32.forward(desc["graph"]["ops"], desc["graph"]["outputs"], deployed, x, desc["ood"]["feature"])
        proxy_stats.append(proxy32.check(actual, list(expected[0]), parity["parity_atol"], parity["parity_rtol"]))
        # With workers the val maps are theirs; this loop then runs only for the proxy checks of scenes 0 and 1.
        for index, record in enumerate(val_records if worker_rows is None else val_records[:2]):
            scene = arrays(record)
            image, pxnm = scene["image"], scene["meta"]["pixel_size_nm"]
            fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0], pxnm, bridge)
            maps.append((fm, pxnm))
            labels.append(scene["labels"])
            if index < 2:
                xp = pipeline.network_input(desc, image, image.shape[1], image.shape[0], pxnm, bridge)[0]
                expected, _ = run_graph(desc["graph"]["ops"], desc["graph"]["outputs"], weights,
                                        torch.from_numpy(xp), desc["ood"]["feature"])
                actual, _ = proxy32.forward(desc["graph"]["ops"], desc["graph"]["outputs"], deployed, xp, desc["ood"]["feature"])
                proxy_stats.append(proxy32.check(actual, [v.numpy() for v in expected],
                                                parity["parity_atol"], parity["parity_rtol"]))
        candidates, candidate_sources = [], []
        order = np.random.default_rng(cfg["run"]["seed"]).permutation(len(train_records))
        for i in order:
            scene = arrays(train_records[i])
            image = scene["image"]
            fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0],
                                       scene["meta"]["pixel_size_nm"], bridge)
            candidates.extend(fm["windows"])
            candidate_sources.extend({"kind": "synth", "scene": str(i), "window": w, "split": "train"}
                                     for w in range(len(fm["windows"])))
            if len(candidates) >= 4 * cfg["ood"]["n_reference"]:
                break
        if len(candidates) < 4 * cfg["ood"]["n_reference"]:
            raise SegmodelError("tune", "training scenes provide fewer than 4 × n_reference OOD windows",
                                "generate more train scenes or lower [ood] n_reference")
        dtype = np.float16 if cfg["export"]["dtype"] == "F16" else np.float32
        ratio = cfg["train"].get("real_ratio", 0.)
        selected_sources = []
        if ratio:
            count_synth = len(candidates)
            order = np.random.default_rng(np.random.SeedSequence([cfg["run"]["seed"], 0x4f4f44])).permutation(len(real_records))
            for i in order:
                scene = arrays(real_records[i])
                meta = scene["meta"]
                if meta.get("split") != "train" or meta.get("source_split") != "train":
                    raise SegmodelError("tune", "non-training real frame in OOD candidates", "use only the authorised train partition")
                image = scene["image"]
                fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0], meta["pixel_size_nm"], bridge)
                candidates.extend(fm["windows"])
                candidate_sources.extend({"kind": "real", "source": meta["source"], "image_id": meta["image_id"],
                    "field_id": meta["field_id"], "window": w, "split": "train"} for w in range(len(fm["windows"])))
            reference, selected = ood.mixed_reference(candidates, ["synth"] * count_synth + ["real"] * (len(candidates) - count_synth),
                                                       cfg["ood"]["n_reference"], cfg["run"]["seed"], ratio, dtype)
            selected_sources = [candidate_sources[i] for i in selected]
        else:
            reference = ood.reference(candidates, cfg["ood"]["n_reference"], cfg["run"]["seed"], dtype)
        if worker_rows is not None:
            cells = [(fg, h) for fg in cfg["tune"]["post_grid_fg"] for h in cfg["tune"]["post_grid_h"]]
            grid, scores, best, post = _merge_grid(cells, worker_rows(reference, cells))
        else:
            grid, scores, best, post = [], [], -1., None
            for fg in cfg["tune"]["post_grid_fg"]:
                for h in cfg["tune"]["post_grid_h"]:
                    desc["postprocess"]["params"].update(fg_threshold=fg, h_min=h)
                    rows = []
                    image_scores = []
                    for (fm, pxnm), label in zip(maps, labels):
                        result = pipeline.finish(desc, fm, reference, pxnm, bridge)
                        rows.append(metrics.image_metrics(label, result["labels"]))
                        image_scores.append(result["score"])
                    value = metrics.summarise(rows)["pooled"]["mAP"]
                    grid.append([fg, h, value])
                    if not scores:
                        scores = image_scores
                    if value > best:
                        best, post = value, {"fg_threshold": fg, "h_min": h}
        desc["postprocess"]["params"].update(post)
        for record in calibration_records or []:
            scene = arrays(record)
            image, pitch = scene["image"], scene["meta"]["pixel_size_nm"]
            fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0], pitch, bridge)
            scores.append(pipeline.finish(desc, fm, reference, pitch, bridge)["score"])
        quality_maps, quality_labels = maps, labels
        if len(quality_maps) != len(val_records):
            quality_maps, quality_labels = [], []
            for record in val_records:
                scene = arrays(record)
                image, pitch = scene["image"], scene["meta"]["pixel_size_nm"]
                quality_maps.append((pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0], pitch, bridge), pitch))
                quality_labels.append(scene["labels"])
        quality = []
        for index, ((fm, pitch), label) in enumerate(zip(quality_maps, quality_labels)):
            prediction = pipeline.finish(desc, fm, reference, pitch, bridge)["labels"] > 0
            foreground = label > 0
            union = np.count_nonzero(prediction | foreground)
            meta = val_records[index]["meta"]
            quality.append({"image_id": str(meta.get("image_id", index)), "field_id": meta.get("field_id"),
                "foreground_iou": float(np.count_nonzero(prediction & foreground) / union) if union else 1.,
                "predicted_fraction": float(np.mean(prediction)), "reference_fraction": float(np.mean(foreground))})
    quantisation = {"dtype": cfg["export"]["dtype"],
                    "proxy_p99_abs": max(x["proxy_p99_abs"] for x in proxy_stats),
                    "proxy_max_abs": max(x["proxy_max_abs"] for x in proxy_stats),
                    "kept_f32": [name for name, value in stored.items()
                                 if name.endswith(".weight") and cfg["export"]["dtype"] == "F16" and value.dtype == np.float32]}
    tuned = {"post": {**post, "grid": grid}, "ood": {**cfg["ood"], "n_calibration": len(scores),
             "threshold": ood.threshold(scores, cfg["ood"]["margin"]), "calibration_scores": scores},
             "quantisation": quantisation, "fold_max_rel": fold_max}
    tuned["validation"] = {"set": cfg["train"].get("validation_set") or "synth-val", "split": "val",
                           "kind": "accuracy", "n_images": len(val_records), "mAP": best,
                           "foreground_iou": float(np.mean([r["foreground_iou"] for r in quality])),
                           "over_half_foreground": float(np.mean([r["predicted_fraction"] > .5 for r in quality])),
                           "predicted_foreground_fraction": float(np.mean([r["predicted_fraction"] for r in quality])),
                           "reference_foreground_fraction": float(np.mean([r["reference_fraction"] for r in quality])), "images": quality}
    if ratio:
        n_real = sum(r["kind"] == "real" for r in selected_sources)
        tuned["ood"]["reference_counts"] = {"synth": cfg["ood"]["n_reference"] - n_real, "real": n_real}
        tuned["ood"]["reference_sources"] = selected_sources
    buffer = io.BytesIO()
    torch.save({"weights": deployed, "stored": stored, "config": cfg, "graph": model.to_graph()}, buffer)
    paths.atomic_write(ctx.run_dir / "deployed.pt", buffer.getvalue())
    buffer = io.BytesIO()
    np.savez(buffer, **reference)
    paths.atomic_write(ctx.run_dir / "ood.npz", buffer.getvalue())
    paths.atomic_write(ctx.run_dir / "tune.json", json.dumps(tuned, indent=2, allow_nan=False) + "\n")


def cmd_tune(ctx):
    refuse_frozen_run(ctx, "tune")
    from ..train.inputs import check
    check(ctx)
    directory = synth_directory(ctx, "tune")
    synthetic, real, validation = training_splits(ctx, directory)
    calibration = split_records(directory, "val") if ctx.cfg["train"].get("validation_set") else None
    return tune_model(ctx, synthetic, validation, real_records=real, calibration_records=calibration)
