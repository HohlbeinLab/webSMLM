"""Synthetic scene sampling with restart-independent crop indices and spawn workers."""
import functools
import json
import os
import random
import signal
from fractions import Fraction
from pathlib import Path

import numpy as np
import torch
from torch.utils.data import DataLoader, Dataset

from ..log import SegmodelError
from .augment import geometry, intensity, real_crop
from .norm import normalise_image


def refuse_frozen_run(ctx, step):
    """Never let a candidate writer target the shipped run; real-data experiments get a new model version."""
    if ctx.run_dir is not None and Path(ctx.run_dir).resolve().name.casefold() == "20261127-0410-f-wgap0-s3":
        raise SegmodelError(step, "R_v1 is frozen; its run cannot be written", "start a new candidate run")
    real = (ctx.cfg["data"].get("train_sets") or ctx.cfg["train"].get("real_ratio")
            or ctx.cfg["train"].get("validation_set"))
    if real and (ctx.cfg["model"]["id"], ctx.cfg["model"]["version"]) != ("rod-bf-unet16", "2.0.0"):
        raise SegmodelError(step, "real-data fitting requires rod-bf-unet16-2.0.0", "use a new candidate configuration")


def real_draw(seed, index, ratio):
    """Indexed, shuffled exact mixture blocks; resume and worker scheduling cannot change the domain."""
    if not np.isfinite(ratio) or not 0 <= ratio <= 1 or index < 0:
        raise ValueError("real ratio must be finite in [0,1] and crop index nonnegative")
    fraction = Fraction(str(float(ratio))).limit_denominator(10000)
    if abs(float(fraction) - ratio) > 1e-12:
        raise ValueError("real ratio needs a denominator no larger than 10000")
    if fraction.numerator in (0, fraction.denominator):
        return bool(fraction.numerator)
    block, offset = divmod(index, fraction.denominator)
    rng = np.random.default_rng(np.random.SeedSequence([seed, block, 0x5245414c]))
    return bool(rng.permutation(fraction.denominator)[offset] < fraction.numerator)


def pixel_size_nm(meta):
    """The generator's drawn pixel size, kept at this adapter boundary."""
    return float(meta["pixel_size_nm"] if "pixel_size_nm" in meta else meta["pixel_nm"])


def load_scene(scene_dir):
    """Read one fixed-layout synthetic scene; generator arrays remain lazily loaded."""
    import tifffile
    scene_dir = Path(scene_dir)
    record = {key: tifffile.imread(scene_dir / f"{key}.tif") for key in ("image", "labels", "dist")}
    meta = json.loads((scene_dir / "meta.json").read_text(encoding="utf-8"))
    record["meta"] = {**meta, "pixel_size_nm": pixel_size_nm(meta)}
    return record


def scene_record(scene_dir):
    """A small, picklable record; images are opened only when a worker draws a crop."""
    scene_dir = Path(scene_dir)
    meta = json.loads((scene_dir / "meta.json").read_text(encoding="utf-8"))
    return {"dir": scene_dir, "meta": {**meta, "pixel_size_nm": pixel_size_nm(meta)}}


def arrays(record):
    return record if "image" in record else load_scene(record["dir"])


def cell_count(record):
    if "labels" in record:
        labels = record["labels"]
    else:
        import tifffile
        labels = tifffile.imread(record["dir"] / "labels.tif")
    return int(np.count_nonzero(np.unique(labels) > 0))


def validate_scene(record, crop_px=1):
    """Validate one scene at a time before any checkpoint; retain no disk arrays."""
    try:
        scene = arrays(record)
        image, labels, dist = (np.asarray(scene[key]) for key in ("image", "labels", "dist"))
        if image.ndim != 2 or labels.shape != image.shape or dist.shape != image.shape:
            raise ValueError("image, labels and dist must share one 2D grid")
        if min(image.shape) < crop_px:
            raise ValueError(f"crop {crop_px} exceeds scene size {image.shape[1]}×{image.shape[0]}")
        if labels.dtype.kind not in "ui" or np.any(labels < 0):
            raise ValueError("labels must be nonnegative instance integers")
        if not np.isfinite(image).all() or not np.isfinite(dist).all():
            raise ValueError("image and dist must be finite")
        if float(image.max()) == float(image.min()):
            raise ValueError("image is flat")
        if np.any(dist < 0) or np.any(dist > 1):
            raise ValueError("distance targets must be in [0,1]")
        pitch = pixel_size_nm(scene["meta"])
        if not np.isfinite(pitch) or pitch <= 0:
            raise ValueError("pixel size must be finite and positive")
        return int(np.count_nonzero(np.unique(labels) > 0))
    except (KeyError, OSError, TypeError, ValueError) as exc:
        raise SegmodelError("train", f"invalid synthetic scene {record.get('dir', 'array')}: {exc}",
                            "inspect the scene files and [train] crop_px, or rerun synth") from None


def synth_directory(ctx, step="train", bridge_factory=None):
    """Locate the current content-addressed synthetic dataset, without reading real data."""
    from .. import paths
    from ..cli import sha256_file
    from ..bridge import Bridge
    try:
        from ..synth.manifest import synth_hash
    except ModuleNotFoundError:
        raise SegmodelError(step, "synthetic generator is not available yet", "run synth once it is available") from None
    module = ctx.work.vendor / "insiliscope_module.js"
    if not module.is_file():
        raise SegmodelError(step, f"no pinned renderer at {module}", "run the authorised download step first")
    with (bridge_factory or Bridge)() as bridge:
        digest = synth_hash(ctx.cfg, sha256_file(module), bridge.info["sliced_sha256"])
    directory = ctx.work.synth(digest)
    paths.refuse_baseline(directory, root=ctx.work.root)
    if not (directory / "manifest.json").is_file():
        raise SegmodelError(step, f"no synthetic dataset manifest in {directory}", "run synth for this configuration")
    return directory


def split_records(directory, split):
    folder = Path(directory) / split
    if not folder.is_dir():
        raise SegmodelError("train", f"synthetic split {split} is missing at {folder}", "run synth for this configuration")
    directories = [p for p in folder.iterdir() if p.is_dir() and p.name.isascii() and p.name.isdigit()]
    return [scene_record(p) for p in sorted(directories, key=lambda p: int(p.name))]


def training_splits(ctx, directory):
    """Synthetic gradient stream, authorised real gradient stream, and the explicitly chosen validation set."""
    from ..prepare import load_training_set
    synthetic = split_records(directory, "train")
    validation = split_records(directory, "val")
    names = ctx.cfg["data"].get("train_sets", [])
    if len(set(names)) != len(names):
        raise SegmodelError("train", "duplicate real training source", "list each registered source once")
    if ctx.cfg["train"].get("real_ratio", 0.) and not names:
        raise SegmodelError("train", "real_ratio needs a registered data.train_sets source", "prepare the verified training source")
    real = [r for name in names for r in load_training_set(ctx, name, "train")]
    selected = ctx.cfg["train"].get("validation_set", "")
    if selected:
        if selected not in names:
            raise SegmodelError("train", "validation_set must be a registered training source", "use its field-held-out val split")
        validation = load_training_set(ctx, selected, "val")
    return synthetic, real, validation


def worker_seed(seed, worker_id, resume_count):
    return int(np.random.SeedSequence([seed, worker_id, resume_count]).generate_state(1)[0])


def seed_worker(seed, resume_count, worker_id):
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    value = worker_seed(seed, worker_id, resume_count)
    random.seed(value)
    np.random.seed(value)
    torch.manual_seed(value)
    torch.set_num_threads(1)


def make_loader(dataset, batch, start, count, num_workers, resume_count, device):
    cap = dataset.cfg["train"].get("loader_cap", 8)
    workers = max(0, min(cap, (os.cpu_count() or 1) - 1)) if num_workers == -1 else min(cap, num_workers)
    generator = torch.Generator().manual_seed(dataset.seed)
    return DataLoader(dataset, batch_size=batch, sampler=range(start, start + count),
                      num_workers=workers, persistent_workers=workers > 0, pin_memory=str(device).startswith("cuda"),
                      multiprocessing_context="spawn" if workers else None, generator=generator,
                      worker_init_fn=functools.partial(seed_worker, dataset.seed, resume_count))


class SynthCrops(Dataset):
    """One indexed (image [1,H,W], labels [H,W], dist [H,W]) crop.

    Records contain image/labels/dist arrays and meta. The random stream belongs to
    the committed crop index; loader prefetch and worker assignment cannot advance it.
    """
    def __init__(self, records, cfg, crop_px=None):
        if not records:
            raise SegmodelError("train", "no synthetic training scenes", "run synth first")
        self.records, self.cfg = records, cfg
        self.seed, self.crop = cfg["run"]["seed"], crop_px or cfg["train"]["crop_px"]
        if self.crop % (2 ** cfg["model"]["levels"]):
            raise SegmodelError("train", "crop_px is not divisible by the model stride", "choose a multiple of 2**model.levels")
        counts = np.array([validate_scene(s, self.crop) for s in records], np.float64)
        if counts.sum() == 0:
            raise SegmodelError("train", "synthetic training scenes have no cells", "regenerate the synthetic set")
        self.weights = counts / counts.sum()

    def __len__(self):
        return 2 ** 31 - 1

    def __getitem__(self, index):
        rng = np.random.Generator(np.random.PCG64(np.random.SeedSequence([self.seed, index])))
        force_fg = rng.random() < self.cfg["train"]["fg_crop_share"]
        for _ in range(10000):
            scene = arrays(self.records[int(rng.choice(len(self.records), p=self.weights))])
            image, lab, dist = scene["image"], scene["labels"], scene["dist"]
            height, width = lab.shape
            if min(height, width) < self.crop:
                raise SegmodelError("train", f"crop {self.crop} exceeds scene size {width}×{height}",
                                    "lower [train] crop_px or generate larger scenes")
            y, x = int(rng.integers(height - self.crop + 1)), int(rng.integers(width - self.crop + 1))
            crop = (slice(y, y + self.crop), slice(x, x + self.crop))
            labels = lab[crop]
            if force_fg and not labels.any():
                continue
            try:
                img = intensity(rng, image[crop], self.cfg)
                inp = self.cfg["input"]
                img = normalise_image(img, {"lo": inp["norm_lo_pct"], "hi": inp["norm_hi_pct"],
                                           "clip": inp["clip"], "invert": inp["invert"]})
            except ValueError:
                continue
            img, labels, target = geometry(rng, img, labels, dist[crop], self.cfg)
            return (torch.from_numpy(img[None].copy()).float(), torch.from_numpy(labels.copy()).long(),
                    torch.from_numpy(target.copy()).float())
        raise SegmodelError("train", "cannot draw a nonflat foreground crop after 10000 attempts",
                            "inspect synthetic scenes and crop size")


class MixedCrops(SynthCrops):
    """Synthetic stream plus indexed real draws; real fields, then their frames, are sampled uniformly."""
    def __init__(self, records, real_records, cfg, crop_px=None):
        super().__init__(records, cfg, crop_px)
        self.ratio = cfg["train"].get("real_ratio", 0.)
        real_draw(self.seed, 0, self.ratio)
        self.fields = {}
        if self.ratio:
            if not real_records:
                raise SegmodelError("train", "real_ratio is positive but no real training records exist", "run prepare for a verified training source")
            for record in real_records:
                field = record["meta"].get("field_id")
                if not field:
                    raise SegmodelError("train", "real training record has no field_id", "prepare field-disjoint records")
                validate_scene(record)
                self.fields.setdefault((record["meta"].get("source", "real"), field), []).append(record)
        self.field_ids = sorted(self.fields)

    def __getitem__(self, index):
        if not real_draw(self.seed, index, self.ratio):
            return super().__getitem__(index)
        rng = np.random.default_rng(np.random.SeedSequence([self.seed, index, 0x43524f50]))
        force_fg = rng.random() < self.cfg["train"]["fg_crop_share"]
        for _ in range(10000):
            records = self.fields[self.field_ids[int(rng.integers(len(self.field_ids)))]]
            scene = arrays(records[int(rng.integers(len(records)))])
            try:
                image, labels, distance, _ = real_crop(rng, scene["image"], scene["labels"],
                                                      pixel_size_nm(scene["meta"]), self.cfg, self.crop, scene["dist"])
            except ValueError as exc:
                raise SegmodelError("train", f"invalid real crop: {exc}", "inspect real field and augmentation bounds") from None
            if force_fg and not labels.any():
                continue
            return (torch.from_numpy(image[None].copy()).float(), torch.from_numpy(labels.copy()).long(),
                    torch.from_numpy(distance.copy()).float())
        raise SegmodelError("train", "cannot draw a foreground real crop after 10000 attempts", "inspect the real masks")
