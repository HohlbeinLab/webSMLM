"""Deployed evaluation, prior-only agreement and gate-6 OOD classes (spec 13.13, 11.2.6)."""
import io
import json
import shutil
import statistics
from pathlib import Path

import numpy as np
import torch
from skimage.filters import threshold_otsu

from .. import config, log, paths, seeds
from ..bridge import Bridge, IscBridge, CONTRACT_SPEC
from ..export.graph import to_torch
from ..train.data import pixel_size_nm, synth_directory, split_records, arrays
from ..train.loop import load_checkpoint
from ..registry import load as load_registry
from . import metrics, pipeline, results


def validation_decision(rows):
    """D2's registered three-seed paired rule. Test scores are not an accepted input."""
    ratios, seeds = (0., .15, .30, .50), (1234, 1235, 1236)
    values, foreground, over_half = {}, {}, {}
    for row in rows:
        if (set(row) != {"ratio", "seed", "stage", "mAP", "foreground_iou", "over_half_foreground"} or row["stage"] != "validation"
                or row["ratio"] not in ratios or row["seed"] not in seeds
                or any(isinstance(row[k], bool) or not np.isfinite(row[k]) or not 0 <= row[k] <= 1
                       for k in ("mAP", "foreground_iou", "over_half_foreground"))):
            raise ValueError("D2 selection accepts only finite, registered validation arm/seed records")
        key = (row["ratio"], row["seed"])
        if key in values:
            raise ValueError("duplicate D2 arm/seed")
        values[key] = float(row["mAP"])
        foreground[key], over_half[key] = float(row["foreground_iou"]), float(row["over_half_foreground"])
    if set(values) != {(r, s) for r in ratios for s in seeds}:
        raise ValueError("D2 requires all four arms and all three paired seeds")
    arms = []
    for ratio in ratios[1:]:
        differences = [values[ratio, s] - values[0., s] for s in seeds]
        mean = statistics.mean(differences)
        lower = mean - 2.919985580355516 * statistics.stdev(differences) / np.sqrt(3)
        foreground_deltas = [foreground[ratio, s] - foreground[0., s] for s in seeds]
        sane = (min(foreground[ratio, s] for s in seeds) >= .50 and min(foreground_deltas) >= -1e-12
                and max(over_half[ratio, s] for s in seeds) == 0.)
        arms.append({"ratio": ratio, "paired_deltas": differences, "mean_delta": mean,
                     "lower_95_one_sided": float(lower), "foreground_iou_deltas": foreground_deltas,
                     "foreground_sanity_pass": sane,
                     "qualifies": lower - .020 > 1e-12 and min(differences) >= 0 and sane})
    eligible = [a["ratio"] for a in arms if a["qualifies"]]
    if not eligible:
        return {"status": "NO_ADOPTION", "ratio": 0., "seed": None, "arms": arms}
    ratio = min(eligible)
    middle = statistics.median(values[ratio, s] for s in seeds)
    seed = min(s for s in seeds if values[ratio, s] == middle)
    return {"status": "SELECTED_PENDING_TEST_VETO", "ratio": ratio, "seed": seed, "arms": arms}


def synth_test_veto(choice, rows):
    """One release veto for the already selected arm; never rank or choose another arm on tests."""
    ratio, seeds = choice.get("ratio"), (1234, 1235, 1236)
    if choice.get("status") != "SELECTED_PENDING_TEST_VETO" or ratio not in (.15, .30, .50):
        raise ValueError("lock a validation-only selection before any synth-test veto")
    scores = {}
    for row in rows:
        if (set(row) != {"ratio", "seed", "stage", "mAP"} or row["stage"] != "synth-test"
                or row["ratio"] not in (0., ratio) or row["seed"] not in seeds
                or isinstance(row["mAP"], bool) or not np.isfinite(row["mAP"]) or not 0 <= row["mAP"] <= 1):
            raise ValueError("the veto accepts only the baseline and selected arm on synth-test")
        key = (row["ratio"], row["seed"])
        if key in scores:
            raise ValueError("duplicate synth-test arm/seed")
        scores[key] = float(row["mAP"])
    if set(scores) != {(r, s) for r in (0., ratio) for s in seeds}:
        raise ValueError("the veto needs all three paired baseline and selected-arm seeds")
    deltas = [scores[ratio, s] - scores[0., s] for s in seeds]
    mean = statistics.mean(deltas)
    return {"passes": mean >= -1e-12 and min(deltas) >= -.010 - 1e-12,
            "mean_delta": mean, "paired_deltas": deltas, "ratio": ratio}


def thresholds_for(cfg):
    """The [eval] thresholds values under config's one rule (config.thresholds_ok, config.MAX_THRESHOLDS)."""
    text = cfg["eval"]["thresholds"]
    if not config.thresholds_ok(text):   # False for a value count that overflows too
        raise log.SegmodelError("eval", "[eval] thresholds require finite 0.50:positive-step:stop with stop<=1 and at "
                                f"most {config.MAX_THRESHOLDS} values", "use 0.50:0.05:0.95")
    start, step, stop = (float(value) for value in text.split(":"))
    return tuple(round(start + i * step, 10) for i in range(int((stop - start) / step + 1e-8) + 1))


def tight_reference(image, reference):
    """C5: Otsu-bright parts of the gated Fiji reference, with the area gate reapplied."""
    return metrics.area_gate(np.where(image > threshold_otsu(image), reference, 0))


def _image_summary(row, image_id, thresholds):
    summary = metrics.summarise([row], thresholds=thresholds)
    return {"id": image_id, "n_gt": row["n_gt"], "n_pred": row["n_pred"], **summary["pooled"],
            "merges": row["merges"], "splits": row["splits"], "foreground_iou": row["foreground_iou"],
            "count_error": row["count_error"]}


def score_set(records, predictor, cfg, method, set_name, out_dir=None):
    """Return/write one method × set result; records are (image, labels, meta)."""
    if not records or any(labels is None for _, labels, _ in records):
        raise log.SegmodelError("eval", f"{set_name} has no annotated images", "run prepare for this set")
    thresholds = thresholds_for(cfg)
    label_names = [str(meta.get("labels_kind") or "unknown") for _, _, meta in records]
    labels_kind = {"accuracy" if not set_name.startswith("cas12a-") and name.startswith(("human:", "synthetic:"))
                   else "agreement" for name in label_names}
    if len(labels_kind) != 1:
        raise log.SegmodelError("eval", f"{set_name} mixes accuracy and agreement labels", "prepare distinct sets")
    kind = labels_kind.pop()
    cas12a = set_name.startswith("cas12a-")
    references = [metrics.area_gate(lab) if cas12a else lab for _, lab, _ in records]
    pitches = [pixel_size_nm(meta) for _, _, meta in records]
    if cas12a and any(p != pitches[0] for p in pitches):
        raise log.SegmodelError("eval", f"{set_name} has multiple pixel sizes for one prior convention", "group agreement sets by pixel size")
    k = metrics.convention_k(references, pitches[0], cfg["synth"]["width_um"][0]) if cas12a and kind == "agreement" else None
    if k is not None:
        log.info("eval", f"{set_name}: a-priori convention k={k} px (reference and width prior only)")
    if out_dir is not None:
        out_dir = Path(out_dir)
        masks = paths.check_len(out_dir / "masks")
        if masks.resolve() != out_dir.resolve() / "masks":
            raise log.SegmodelError("eval", "masks folder resolves outside its result directory", "use a local masks directory")
        if masks.exists():
            shutil.rmtree(masks)
        masks.mkdir(parents=True, exist_ok=True)
    rows, matched, images, scores, flags, diagnostics, tight_rows = [], [], [], [], [], [], []
    for (image, _, meta), reference in zip(records, references):
        image_id = paths.safe_component(str(meta["image_id"]))
        result = predictor(image, meta)
        raw = np.asarray(result["labels"], np.int32)
        pred = metrics.area_gate(raw) if cas12a else raw
        row = metrics.image_metrics(reference, pred, thresholds, px_nm=pixel_size_nm(meta))
        rows.append(row)
        item = _image_summary(row, image_id, thresholds)
        if "field_id" in meta:
            item["field_id"] = str(meta["field_id"])
        item["predicted_foreground_fraction"] = float(np.mean(pred > 0))
        item["reference_foreground_fraction"] = float(np.mean(reference > 0))
        scores.append(float(result["score"]))
        flags.append(bool(result["score"] > result["threshold"]))
        item["ood"] = {"score": scores[-1], "threshold": float(result["threshold"]), "flagged": flags[-1]}
        if k is not None:
            expanded = metrics.expand(raw, k)
            expanded = metrics.area_gate(expanded) if cas12a else expanded
            match = metrics.image_metrics(reference, expanded, thresholds, px_nm=pixel_size_nm(meta))
            matched.append(match)
            item["agreement_matched"] = {"k": k, **_image_summary(match, image_id, thresholds)}
        if cas12a:
            tight = tight_reference(image, reference)
            tight_row = metrics.image_metrics(tight, pred, thresholds, px_nm=pixel_size_nm(meta))
            diagnostic = metrics.cas12a_diagnostics(reference, pred, tight, thresholds, foreground=raw, tight_row=tight_row)
            diagnostics.append(diagnostic)
            tight_rows.append(tight_row)
            item["diagnostic"] = diagnostic
        images.append(item)
        if out_dir is not None:
            buffer = io.BytesIO()
            np.save(buffer, pred.astype(np.int32), allow_pickle=False)
            paths.atomic_write(paths.check_len(out_dir / "masks" / f"{image_id}.npy"), buffer.getvalue())
    pitch = pitches[0] if all(p == pitches[0] for p in pitches) else None
    summary = metrics.summarise(rows, pitch, thresholds)
    obj = {"method": method, "set": set_name, "kind": kind,
           "labels": ";".join(sorted(set(label_names))),
           **summary, "ood": {"flag_rate": sum(flags) / len(flags), "scores": scores}, "images": images}
    obj["foreground_fraction"] = {"predicted_mean": float(np.mean([i["predicted_foreground_fraction"] for i in images])),
        "reference_mean": float(np.mean([i["reference_foreground_fraction"] for i in images])),
        "over_half_rate": float(np.mean([i["predicted_foreground_fraction"] > .5 for i in images]))}
    if k is not None:
        obj["agreement_matched"] = {"k": k, **metrics.summarise(matched, pitch, thresholds)}
    if diagnostics:
        n = sum(d["n_ref"] for d in diagnostics)
        obj["diagnostic"] = {"c5_tight_mAP": metrics.summarise(tight_rows, pitch, thresholds)["pooled"]["mAP"],
                             "unlit_ref_share": sum(d["n_unlit"] for d in diagnostics) / n if n else None}
    if out_dir is not None:
        results.write(out_dir / "metrics.json", obj)
    return obj


def _feature_module(model, graph, feature):
    conv = model.conv[feature]
    op = next(op for op in graph if op["id"] == feature)
    if op["act"] != "relu":
        return conv
    for module in model.modules():
        if isinstance(module, torch.nn.Sequential):
            children = list(module.children())
            if conv in children:
                index = children.index(conv)
                activation = next((child for child in children[index + 1:] if isinstance(child, torch.nn.ReLU)), None)
                if activation is not None:
                    return activation
    raise log.SegmodelError("eval", f"cannot capture unfolded feature {feature}", "choose a supported convolution feature")


class Predictor:
    """The same runtime pre/post path for deployed graph or the true unfolded f32 model."""
    def __init__(self, ctx, bridge, model=None):
        cfg = ctx.cfg
        requested = cfg["run"]["device"]
        self.device = torch.device("cuda" if requested == "auto" and torch.cuda.is_available() else
                                   "cpu" if requested == "auto" else requested)
        if self.device.type == "cuda" and not torch.cuda.is_available():
            raise log.SegmodelError("eval", "CUDA is unavailable", "set [run] device=cpu")
        if cfg["eval"]["disable_tf32"]:
            torch.backends.cuda.matmul.allow_tf32 = torch.backends.cudnn.allow_tf32 = False
        try:
            deployed = torch.load(ctx.run_dir / "deployed.pt", map_location="cpu", weights_only=False)
            tuned = json.loads((ctx.run_dir / "tune.json").read_text(encoding="utf-8"))
            with np.load(ctx.run_dir / "ood.npz") as archive:
                self.ood = {key: archive[key].copy() for key in ("mean", "std", "ref")}
        except (OSError, KeyError, ValueError) as exc:
            raise log.SegmodelError("eval", f"cannot read tune outputs: {exc}", "run tune first") from None
        self.desc = pipeline.desc_for(cfg, deployed["graph"])
        self.desc["postprocess"]["params"].update({key: tuned["post"][key] for key in ("fg_threshold", "h_min")})
        self.desc["ood"].update(tuned["ood"])
        self.threshold = tuned["ood"]["threshold"]
        self.weights = {key: tuple(None if value is None else value.to(self.device) for value in pair)
                        for key, pair in to_torch(deployed["weights"]).items()}
        self.bridge, self.model = bridge, model.to(self.device).eval() if model is not None else None
        self.feature_module = _feature_module(self.model, deployed["graph"], self.desc["ood"]["feature"]) if self.model else None

    def _unfolded(self, ops, outputs, weights, x, feature):
        captured = []
        handle = self.feature_module.register_forward_hook(lambda module, inputs, output: captured.append(output))
        try:
            with torch.no_grad():
                logits = self.model(x)
        finally:
            handle.remove()
        maps = [torch.sigmoid(logits[0, q["channel"]]) if q["act"] == "sigmoid" else logits[0, q["channel"]] for q in outputs]
        return maps, captured[0][0]

    def __call__(self, image, meta):
        pxnm = pixel_size_nm(meta)
        fm = pipeline.forward_maps(self.desc, self.weights, image, image.shape[1], image.shape[0], pxnm,
                                   self.bridge, executor=self._unfolded if self.model is not None else None)
        result = pipeline.finish(self.desc, fm, self.ood, pxnm, self.bridge)
        return {**result, "threshold": self.threshold}


def score_ood(records, predictor):
    images = []
    for image, _, meta in records:
        result = predictor(image, meta)
        images.append({"id": str(meta["image_id"]), "score": float(result["score"]),
                       "threshold": float(result["threshold"]), "flagged": bool(result["score"] > result["threshold"])})
    return {"n": len(images), "flag_rate": sum(row["flagged"] for row in images) / len(images) if images else None,
            "images": images, "status": "scored" if images else "skipped"}


def render_n2(ctx, ib, wb):
    from ..synth.generate import CAMERA_REDRAWS, draw_camera, render_camera
    from ..synth.illum import draw as draw_illumination
    records = []
    for i in range(8):
        pitch = (65., 100., 130., 160.)[i % 4]
        seed = seeds.stage_seed(ctx.cfg["synth"]["test_seed"], i, "geometry")
        spec = {**CONTRACT_SPEC, "size": ctx.cfg["synth"]["size_px"], "pixel-nm": pitch, "seed": seed,
                "bf-quality": ctx.cfg["synth"]["bf_quality"], "bf-upscale": ctx.cfg["synth"]["bf_upscale"]}
        transmission = ib.bf_world(spec)
        meta = {"illumination": draw_illumination(ctx.cfg["synth"]["test_seed"], i)}
        for a_cam in range(CAMERA_REDRAWS + 1):
            meta["camera"] = draw_camera(ctx.cfg["synth"]["test_seed"], i, a_cam, ctx.cfg)
            image, clipped = render_camera(transmission, meta, wb)
            if clipped <= ctx.cfg["synth"]["max_clip_frac"]:
                break
        else:
            raise log.SegmodelError("eval", f"N2 scene {i} still clips after {CAMERA_REDRAWS} camera redraws",
                                   "inspect the camera priors before scoring N2")
        meta["attempts"] = {"camera": a_cam}
        records.append((image, None, {**meta, "image_id": f"N2-{i}", "pixel_size_nm": pitch,
                                     "labels_kind": "none", "seed": seed, "result": {"clipped_frac": clipped}}))
    return records


def _ood_from_results(objects):
    images = [{"id": image["id"], "set": obj["set"], **image["ood"]} for obj in objects for image in obj["images"]]
    return {"n": len(images), "flag_rate": sum(row["flagged"] for row in images) / len(images) if images else None,
            "images": images, "status": "scored" if images else "skipped"}


def render_n3(ctx, wb, ib, generate_scene=None):
    if generate_scene is None:
        from ..synth.generate import generate_scene
    records = []
    for i in range(8):
        actual, declared = (65., 520.) if i < 4 else (160., 20.)
        scene = generate_scene(ctx.cfg["synth"]["test_seed"], i, "test", ctx.cfg, wb, ib, override={"pixel_nm": actual})
        records.append((scene["image"], None, {**scene["meta"], "image_id": f"N3-{i}",
                        "pixel_size_nm": declared, "rendered_pixel_size_nm": actual, "labels_kind": "none"}))
    return records


def run_eval(ctx, datasets, negative_sets):
    method = f"model:{ctx.cfg['model']['id']}-{ctx.cfg['model']['version']}"
    root = paths.check_len(ctx.run_dir / "eval")
    if "synth-test" in ctx.cfg["data"]["test_sets"] and not (ctx.run_dir / "checkpoints" / "best.pt").is_file():
        raise log.SegmodelError("eval", "best.pt is missing for the unfolded f32 reference", "run train first")
    root.mkdir(parents=True, exist_ok=True)
    with Bridge() as bridge:
        predictor = Predictor(ctx, bridge)
        scored = {}
        for name in ctx.cfg["data"]["test_sets"]:
            if name not in datasets or not datasets[name]:
                raise log.SegmodelError("eval", f"prepared set {name} is missing", "run prepare or adjust [data] test_sets")
            output = paths.check_len(root / paths.slug(method) / paths.safe_component(name))
            scored[name] = score_set(datasets[name], predictor, ctx.cfg, method, name, output)
        if "synth-test" in scored:
            model = load_checkpoint(ctx.run_dir / "checkpoints" / "best.pt", "cpu")
            reference = Predictor(ctx, bridge, model)
            full = score_set(datasets["synth-test"], reference, ctx.cfg, method + "-unfolded", "synth-test")
            deployed_map, unfolded_map = scored["synth-test"]["pooled"]["mAP"], full["pooled"]["mAP"]
            scored["synth-test"]["quantisation"] = {"delta_mAP_synth_test": deployed_map - unfolded_map,
                "deployed_mAP_synth_test": deployed_map, "unfolded_mAP_synth_test": unfolded_map}
            results.write(root / paths.slug(method) / "synth-test" / "metrics.json", scored["synth-test"])
        classes = {"in-domain-real": _ood_from_results([obj for name, obj in scored.items() if name != "synth-test"]),
                   "synth-test": _ood_from_results([scored["synth-test"]] if "synth-test" in scored else [])}
        for name in ("N1", "N2", "N3"):
            records = negative_sets.get(name)
            if records is None:
                log.skip("eval", f"{name}: deferred until its synthetic/prepared source is available")
                classes[name] = {"n": 0, "flag_rate": None, "images": [], "status": "deferred",
                                 "reason": "source interface is not available yet"}
            else:
                classes[name] = score_ood(records, predictor)
                if not records:
                    reason = "no configured prepared images" if name == "N1" else "no generated control images"
                    log.skip("eval", f"{name}: {reason}")
        paths.atomic_write(root / "ood.json", json.dumps({"threshold": predictor.threshold, "classes": classes,
            "per_set": {name: _ood_from_results([obj]) for name, obj in scored.items()}}, indent=2, allow_nan=False) + "\n")


def synthetic_records(ctx, split="test"):
    """Select the run's content-addressed synthetic set; prepare.load_set serves real sets only."""
    directory = synth_directory(ctx, "eval")
    records = []
    for i, record in enumerate(split_records(directory, split)):
        scene = arrays(record)
        image_id = record["dir"].name if "dir" in record else str(i)
        records.append((scene["image"], scene["labels"], {**scene["meta"], "image_id": image_id,
                        "labels_kind": "synthetic:true-footprint", "split": split}))
    return records


def cmd_eval(ctx):
    from ..train.inputs import check
    from ..train import real_data
    check(ctx)
    load_set = None
    if any(name != "synth-test" for name in ctx.cfg["data"]["test_sets"]) or ctx.cfg["data"]["ood_negatives"]:
        try:
            from ..prepare import load_set
        except ModuleNotFoundError:
            raise log.SegmodelError("eval", "prepare interface is not available yet", "run prepare once it is available") from None
    datasets = {name: synthetic_records(ctx, "test") if name == "synth-test" else real_data.test_records(ctx)
                if name == real_data.TEST else load_set(ctx.work, name)
                for name in ctx.cfg["data"]["test_sets"]}
    negatives = {"N1": [record for name in ctx.cfg["data"]["ood_negatives"] for record in load_set(ctx.work, name)]}
    source = load_registry(ctx.kit / "datasets.toml")["insiliscope-viewer-module"]
    module = ctx.work.root / source.dest
    with Bridge() as wb, IscBridge(module, source.sha256) as ib:
        negatives["N2"] = render_n2(ctx, ib, wb)
        negatives["N3"] = render_n3(ctx, wb, ib)
    return run_eval(ctx, datasets, negatives)
