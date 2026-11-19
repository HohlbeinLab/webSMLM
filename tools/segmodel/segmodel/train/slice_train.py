"""Task S training script (not the Phase 2 `train` command): SegUNet on synthetic slice scenes only.

    python -m segmodel.train.slice_train --data temp/segmodel/data/slice --run temp/segmodel/runs/slice-1

256 px crops (scenes drawn in proportion to their cell count; >= 90 % of crops hold a cell), intensity
augmentation (a subset of spec §13.10 [augment]), normalisation through train/norm.py exactly as the
runtime (percentile 1/99, clip [-1, 2]), rot90/flip. Loss L_fg + L_dist with the gap weight (spec §13.10).
AdamW, linear warm-up then cosine, grad clip 1.0, bf16 autocast on CUDA. The checkpoint is chosen by
synthetic-val pooled mAP only (a fixed subset); no real image is read here.
"""
import argparse
import json
import math
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from scipy import ndimage

from segmodel.bridge import Bridge
from segmodel.eval.slice_eval import NORM, load_val, synth_score
from segmodel.train.model import SegUNet
from segmodel.train.norm import normalise_image

CONFIG = {"levels": 4, "base": 16, "convs": 2, "upsample": "bilinear", "batchnorm": True}


def load_train(data):
    files = sorted((Path(data) / "train").glob("*.npz"))
    n, (H, W) = len(files), np.load(files[0])["image"].shape
    imgs, labs, dists = np.empty((n, H, W), np.float32), np.empty((n, H, W), np.uint16), np.empty((n, H, W), np.float16)
    for k, f in enumerate(files):
        z = np.load(f)
        imgs[k], labs[k], dists[k] = z["image"], z["labels"], z["dist"]
    return imgs, labs, dists


def augment(rng, x):
    """Intensity augmentation of one crop (on [0, 1] min-max units), before normalisation."""
    lo, hi = x.min(), x.max()
    x = (x - lo) / max(hi - lo, 1e-9)
    if rng.random() < 0.5:
        x = x ** rng.uniform(0.67, 1.5)
    if rng.random() < 0.5:
        a, phi = rng.uniform(0, 0.3), rng.uniform(0, 2 * np.pi)
        yy, xx = np.mgrid[0:x.shape[0], 0:x.shape[1]] / x.shape[0] - 0.5
        x = x * (1 + a * (np.cos(phi) * xx + np.sin(phi) * yy))
    if rng.random() < 0.3:
        x = ndimage.gaussian_filter(x, rng.uniform(0, 1))
    if rng.random() < 0.5:
        x = x + rng.normal(0, rng.uniform(0, 0.02), x.shape)
    if rng.random() < 0.3:
        q = 2 ** int(rng.choice([8, 10, 12])) - 1
        x = np.round(np.clip(x, 0, 1) * q) / q
    return x


def make_batch(seed, data, weights, batch, crop):
    imgs, labs, dists = data
    rng = np.random.default_rng(seed)
    X = np.empty((batch, 1, crop, crop), np.float32)
    L = np.empty((batch, crop, crop), np.int32)
    T = np.empty((batch, crop, crop), np.float32)
    k = 0
    while k < batch:
        i = rng.choice(len(imgs), p=weights)
        y, x = rng.integers(0, imgs.shape[1] - crop + 1), rng.integers(0, imgs.shape[2] - crop + 1)
        lab = labs[i, y:y + crop, x:x + crop]
        if rng.random() < 0.9 and not lab.any():
            continue
        try:
            img = normalise_image(augment(rng, imgs[i, y:y + crop, x:x + crop].astype(np.float64)), NORM)
        except ValueError:                                 # flat crop
            continue
        r, f = int(rng.integers(4)), rng.random() < 0.5
        g = (lambda a: np.rot90(a, r)[:, ::-1] if f else np.rot90(a, r))
        X[k, 0], L[k], T[k] = g(img), g(lab), g(dists[i, y:y + crop, x:x + crop])
        k += 1
    return X, L, T


def losses(z, lab, t, w_gap=10.0, bg_w=0.1):
    """L_fg (BCE, gap-weighted) and L_dist (BCE, weight 1 on fg and gap, bg_w elsewhere), spec §13.10."""
    z = z.float()
    fg = (lab > 0).float()
    lf = lab.float()[:, None]
    big = 1e9
    mx = F.max_pool2d(lf, 5, 1, 2)
    mn = -F.max_pool2d(-torch.where(lf > 0, lf, torch.full_like(lf, big)), 5, 1, 2)
    gap = ((lf == 0) & (mx > 0) & (mn < big) & (mx != mn)).float()[:, 0]   # bg with >= 2 labels in 5x5
    w = 1 + w_gap * gap
    l_fg = (w * F.binary_cross_entropy_with_logits(z[:, 0], fg, reduction="none")).sum() / w.sum()
    v = torch.where((fg > 0) | (gap > 0), 1.0, bg_w)
    l_d = (v * F.binary_cross_entropy_with_logits(z[:, 1], t, reduction="none")).sum() / v.sum()
    return l_fg, l_d


def main(argv=None):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--run", type=Path, required=True)
    ap.add_argument("--steps", type=int, default=7000)
    ap.add_argument("--warmup", type=int, default=300)
    ap.add_argument("--batch", type=int, default=32)
    ap.add_argument("--crop", type=int, default=256)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--lr-min", type=float, default=1e-5)
    ap.add_argument("--eval-every", type=int, default=500)
    ap.add_argument("--eval-subset", type=int, default=64)
    ap.add_argument("--seed", type=int, default=1234)
    a = ap.parse_args(argv)
    a.run.mkdir(parents=True, exist_ok=True)
    random.seed(a.seed)
    np.random.seed(a.seed)
    torch.manual_seed(a.seed)
    torch.backends.cudnn.allow_tf32 = torch.backends.cuda.matmul.allow_tf32 = False
    torch.backends.cudnn.benchmark = True
    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    amp = dev.type == "cuda" and torch.cuda.is_bf16_supported()
    t0 = time.time()
    data = load_train(a.data)
    counts = data[1].reshape(len(data[1]), -1).max(1).astype(np.float64)   # labels are 1..n per scene
    weights = np.maximum(counts, 1) / np.maximum(counts, 1).sum()
    val = load_val(a.data, a.eval_subset)
    log = open(a.run / "train_log.jsonl", "w", encoding="utf-8")
    emit = lambda rec: (log.write(json.dumps(rec) + "\n"), log.flush(), print(json.dumps(rec), flush=True))
    emit({"event": "start", "args": {k: str(v) for k, v in vars(a).items()}, "n_train": len(counts),
          "n_val_subset": len(val), "load_s": time.time() - t0, "device": str(dev), "bf16": amp,
          "torch": torch.__version__})
    model = SegUNet(**CONFIG).to(dev)
    opt = torch.optim.AdamW(model.parameters(), lr=a.lr, weight_decay=1e-4)
    fmin = a.lr_min / a.lr
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: (s + 1) / a.warmup if s < a.warmup else
                                              fmin + (1 - fmin) * 0.5 * (1 + math.cos(math.pi * (s - a.warmup) / max(1, a.steps - a.warmup))))
    best, bridge = -1.0, Bridge()
    pool = ThreadPoolExecutor(8)
    ahead = {s: pool.submit(make_batch, [a.seed, s], data, weights, a.batch, a.crop) for s in range(min(16, a.steps))}
    t_log, acc = time.time(), []
    for step in range(a.steps):
        X, L, T = ahead.pop(step).result()
        if step + 16 < a.steps:
            ahead[step + 16] = pool.submit(make_batch, [a.seed, step + 16], data, weights, a.batch, a.crop)
        X, L, T = (torch.from_numpy(v).to(dev, non_blocking=True) for v in (X, L, T))
        with torch.autocast(dev.type, dtype=torch.bfloat16, enabled=amp):
            z = model(X)
        l_fg, l_d = losses(z, L, T)
        loss = l_fg + l_d
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        sched.step()
        acc.append((loss.item(), l_fg.item(), l_d.item()))
        if (step + 1) % 50 == 0:
            m = np.mean(acc, 0)
            emit({"step": step + 1, "loss": m[0], "l_fg": m[1], "l_dist": m[2], "lr": sched.get_last_lr()[0],
                  "steps_per_s": 50 / (time.time() - t_log),
                  "gpu_max_alloc_gb": torch.cuda.max_memory_allocated() / 1e9 if dev.type == "cuda" else None})
            t_log, acc = time.time(), []
        if (step + 1) % a.eval_every == 0 or step + 1 == a.steps:
            te = time.time()
            model.eval()
            s = synth_score(model, bridge, val, dev)
            model.train()
            ck = {"model": model.state_dict(), "config": CONFIG, "step": step + 1, "val_mAP": s["pooled"]["mAP"],
                  "args": {k: str(v) for k, v in vars(a).items()}}
            torch.save(ck, a.run / "last.pt")
            if s["pooled"]["mAP"] > best:
                best = s["pooled"]["mAP"]
                torch.save(ck, a.run / "best.pt")
            emit({"step": step + 1, "val_mAP": s["pooled"]["mAP"], "val_F1_50": s["pooled"]["F1_50"],
                  "best": best, "eval_s": time.time() - te})
            t_log = time.time()
    bridge.close()
    emit({"event": "end", "wall_s": time.time() - t0, "best_val_mAP": best})


if __name__ == "__main__":
    sys.exit(main())
