"""The kit's only Python mirrors of runtime code (spec §13.2): percentile and normalisation.

The training loader needs them because it normalises after intensity augmentation; everywhere else the
kit runs webSMLM's own JS through the bridge. test_norm.py pins both to the JS bit for bit.
numpy computes percentiles in float32 for float32 input, so every percentile in the kit goes through
percentile_linear() on a float64 copy (a lint test forbids direct np.percentile/np.quantile calls).
"""
import numpy as np


def percentile_linear(x, q):
    """numpy's linear percentile on a float64 copy: what webSMLM's segPercentile() computes."""
    return np.percentile(np.asarray(x, dtype=np.float64), q, method="linear")


def normalise(img, lo, hi, norm):
    """segNormalise(): x' = f32((x - lo)/(hi - lo)) in f64, then invert (1 - x' in f32), then clip."""
    x = ((np.asarray(img, dtype=np.float64) - lo) / (hi - lo)).astype(np.float32)
    if norm.get("invert"):
        x = np.float32(1) - x
    if norm.get("clip") is not None:
        a, b = norm["clip"]
        x = np.minimum(np.maximum(x, np.float32(a)), np.float32(b))
    return x


def normalise_image(img, norm):
    """Percentiles of the whole image, then normalise (spec §5.2-5.3); refuses a flat image."""
    lo, hi = percentile_linear(img, [norm["lo"], norm["hi"]])
    if hi - lo <= 1e-6 * max(1.0, abs(hi)):
        raise ValueError(f"flat image: no contrast between the {norm['lo']}th and {norm['hi']}th percentiles")
    return normalise(img, lo, hi, norm)
