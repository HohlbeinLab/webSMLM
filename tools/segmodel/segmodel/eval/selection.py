"""Validation-only D2 selection, followed by a single test veto bound to the selected artifacts."""
import argparse
import copy
import hashlib
import json
from pathlib import Path

from .. import config, paths
from ..train import real_data
from . import results
from .evaluate import validation_decision, synth_test_veto


def _sha(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def choose(work, runs):
    """Read only config, tune, training-input identity and checkpoint bytes; never open eval/."""
    work = Path(work).resolve()
    rows, selected, frozen, identities = [], [], {}, set()
    for name in runs:
        directory = work / "runs" / paths.safe_component(name)
        if not directory.resolve().is_relative_to(work):
            raise ValueError("run resolves outside the work directory")
        cfg = config.load([directory / "config.toml"])
        if cfg["model"]["id"] != "rod-bf-unet16" or cfg["model"]["version"] != "2.0.0":
            raise ValueError("D2 needs a new rod-bf-unet16-2.0.0 candidate")
        validation = _json(directory / "tune.json")["validation"]
        source = cfg["train"]["validation_set"]
        if (not source or source not in cfg["data"]["train_sets"] or validation["set"] != source
                or validation["split"] != "val" or validation["kind"] != "accuracy"):
            raise ValueError("D2 checkpoint/postprocess selection requires the registered real validation split")
        inputs = _json(directory / "training-inputs.json")
        common = copy.deepcopy(cfg)
        common["run"]["seed"], common["train"]["real_ratio"] = 0, 0.
        identities.add((config.sections_sha256(common, common.keys()), inputs["dataset_sha256"],
                        json.dumps(inputs["source_sha256"], sort_keys=True)))
        row = {"ratio": cfg["train"]["real_ratio"], "seed": cfg["run"]["seed"],
               "stage": "validation", "mAP": validation["mAP"], "foreground_iou": validation["foreground_iou"],
               "over_half_foreground": validation["over_half_foreground"]}
        rows.append(row)
        selected.append({"run": name, "ratio": row["ratio"], "seed": row["seed"]})
        for relative in ("config.toml", "tune.json", "training-inputs.json", "checkpoints/best.pt", "deployed.pt", "ood.npz"):
            file = directory / relative
            frozen[str(file)] = _sha(file)
    if len(identities) != 1:
        raise ValueError("D2 paired runs must share the recipe, field split, input data and source code")
    return {"work_dir": str(work), "decision": validation_decision(rows), "runs": selected,
            "validation_rows": rows, "frozen_files": frozen,
            "deepbacs_test_ids": real_data.definition()["split"]["test"], "deepbacs_split_sha256": real_data.SPLIT_SHA256}


def veto(selection):
    """Read test metrics for baseline plus chosen ratio only, after verifying the immutable selection inputs."""
    work = Path(selection["work_dir"]).resolve()
    for name, expected in selection["frozen_files"].items():
        file = Path(name)
        if not file.resolve().is_relative_to(work) or _sha(file) != expected:
            raise ValueError("a selected artifact changed before the test veto")
    choice, rows = selection["decision"], []
    if choice["status"] != "SELECTED_PENDING_TEST_VETO":
        raise ValueError("no validation-selected candidate; tests cannot choose an alternative")
    for run in selection["runs"]:
        if run["ratio"] not in (0., choice["ratio"]):
            continue
        directory = work / "runs" / paths.safe_component(run["run"])
        cfg = config.load([directory / "config.toml"])
        method = f"model:{cfg['model']['id']}-{cfg['model']['version']}"
        obj = results.read(directory / "eval" / paths.slug(method) / "synth-test" / "metrics.json")
        if obj["set"] != "synth-test" or obj["kind"] != "accuracy":
            raise ValueError("the release veto requires synth-test accuracy")
        rows.append({"ratio": run["ratio"], "seed": run["seed"], "stage": "synth-test", "mAP": obj["pooled"]["mAP"]})
    synthetic = synth_test_veto(choice, rows)
    result = {"selection": selection, "synth_test_veto": synthetic, "test_rows": rows, "passes": synthetic["passes"]}
    if not synthetic["passes"]:
        result["deepbacs_foreground_veto"] = {"passes": None, "status": "not_run", "reason": "synth-test veto failed"}
        return result
    if real_data.text_sha(real_data.SPLIT_FILE) != selection["deepbacs_split_sha256"]:
        raise ValueError("DeepBacs test definition changed after selection")
    quality = []
    for run in selection["runs"]:
        if run["ratio"] != choice["ratio"]:
            continue
        directory = work / "runs" / paths.safe_component(run["run"])
        obj = results.read(directory / "eval" / paths.slug("model:rod-bf-unet16-2.0.0") / real_data.TEST / "metrics.json")
        if obj["set"] != real_data.TEST or obj["kind"] != "accuracy" or [i["id"] for i in obj["images"]] != selection["deepbacs_test_ids"]:
            raise ValueError("foreground veto requires the complete fixed DeepBacs test partition")
        fraction = sum(i["predicted_foreground_fraction"] > .5 for i in obj["images"]) / len(obj["images"])
        quality.append({"seed": run["seed"], "foreground_iou": obj["foreground_iou"],
                        "over_half_foreground": fraction, "n_images": len(obj["images"])})
    sane = len(quality) == 3 and all(q["foreground_iou"] >= .50 and q["over_half_foreground"] == 0 for q in quality)
    result["deepbacs_foreground_veto"] = {"passes": sane, "per_seed": quality}
    result["passes"] = synthetic["passes"] and sane
    return result


def write_once(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with path.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps(value, indent=2, allow_nan=False) + "\n")
    except FileExistsError:
        raise ValueError(f"decision already exists at {path}; it will not be overwritten") from None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    choose_parser = sub.add_parser("choose")
    choose_parser.add_argument("--work-dir", required=True, type=Path)
    choose_parser.add_argument("--runs", nargs="+", required=True)
    choose_parser.add_argument("--out", required=True, type=Path)
    veto_parser = sub.add_parser("veto")
    veto_parser.add_argument("--selection", required=True, type=Path)
    veto_parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)
    value = choose(args.work_dir, args.runs) if args.command == "choose" else veto(_json(args.selection))
    write_once(args.out, value)
    print(f"{args.out}: sha256 {_sha(args.out)}")
    if args.command == "choose":
        return 0 if value["decision"]["status"] == "SELECTED_PENDING_TEST_VETO" else 2
    return 0 if value["passes"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
