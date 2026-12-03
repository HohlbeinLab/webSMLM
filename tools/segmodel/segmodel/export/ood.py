"""OOD feature standardisation, seeded farthest-point reference and calibration (spec 11.2.5)."""
import numpy as np

from ..log import SegmodelError


def reference(candidates, n_reference, seed, dtype=np.float16):
    x = np.asarray(candidates, np.float64)
    if x.ndim != 2 or len(x) < n_reference or not np.isfinite(x).all():
        raise SegmodelError("tune", "not enough finite candidate windows for the OOD reference", "generate more training scenes")
    mean, std = x.mean(0), x.std(0)
    median = float(np.median(std))
    std = np.maximum(std, 1e-3 * median if median > 0 else 1e-3)
    z = (x - mean) / std
    chosen = []
    distances = np.full(len(z), np.inf)
    index = int(np.random.default_rng(seed).integers(len(z)))
    for _ in range(n_reference):
        chosen.append(index)
        distances = np.minimum(distances, np.sum((z - z[index]) ** 2, axis=1))
        distances[chosen] = -1
        index = int(np.argmax(distances))
    return {"mean": mean.astype(np.float32), "std": std.astype(np.float32),
            "ref": np.clip(z[chosen], -1e3, 1e3).astype(dtype)}


def threshold(scores, margin):
    scores = np.asarray(scores, np.float64)
    if not scores.size or not np.isfinite(scores).all() or np.any(scores < 0):
        raise SegmodelError("tune", "no finite nonnegative OOD calibration scores", "score every synthetic val image")
    return float(margin * scores.max())


def mixed_reference(candidates, groups, n_reference, seed, real_share, dtype=np.float16):
    """One shared standardisation, then FPS quotas from synthetic and real TRAINING windows only."""
    x = np.asarray(candidates, np.float64)
    groups = np.asarray(groups)
    if (x.ndim != 2 or len(x) != len(groups) or not np.isfinite(x).all()
            or not np.isfinite(real_share) or not 0 < real_share <= 1
            or not np.isin(groups, ["synth", "real"]).all()):
        raise SegmodelError("tune", "invalid mixed OOD training windows", "supply finite train-only synth/real candidates")
    mean, std = x.mean(0), x.std(0)
    median = float(np.median(std))
    std = np.maximum(std, 1e-3 * median if median > 0 else 1e-3)
    z = (x - mean) / std
    n_real = max(1, int(round(n_reference * real_share)))
    selected = []
    rng = np.random.default_rng(seed)
    for group, count in (("synth", n_reference - n_real), ("real", n_real)):
        pool = np.flatnonzero(groups == group)
        if len(pool) < count:
            raise SegmodelError("tune", f"not enough {group} training windows for OOD quota {count}",
                                "use more training windows or a smaller reference bank")
        if not count:
            continue
        distances = np.full(len(pool), np.inf)
        index = int(rng.integers(len(pool)))
        chosen = []
        for _ in range(count):
            chosen.append(index)
            distances = np.minimum(distances, np.sum((z[pool] - z[pool[index]]) ** 2, axis=1))
            distances[chosen] = -1
            index = int(np.argmax(distances))
        selected.extend(int(pool[i]) for i in chosen)
    return ({"mean": mean.astype(np.float32), "std": std.astype(np.float32),
             "ref": np.clip(z[selected], -1e3, 1e3).astype(dtype)}, selected)


def ood_reference(desc, weights, images, pxnm, dtype, bridge):
    """Fixture reference: retain its seeded-input/all-window convention and byte layout."""
    from ..eval.pipeline import forward_maps
    x = np.stack([v for img in images for v in forward_maps(desc, weights, img, img.shape[1], img.shape[0], pxnm, bridge)["windows"]])
    mean, std = x.mean(0), x.std(0)
    median = float(np.median(std))
    std = np.maximum(std, 1e-3 * median if median > 0 else 1e-3)
    return mean.astype(np.float32), std.astype(np.float32), np.clip((x - mean) / std, -1e3, 1e3).astype(dtype)
