"""Summarise recorded timing without importing a trainer or querying hardware."""
import math
import statistics


LABELS = {
    "throughput_steps_per_s": "Wall steps/s (training only)",
    "throughput_step_s_mean": "Compute step mean (s)",
    "throughput_step_s_p50": "Compute step p50 (s)",
    "throughput_step_s_p95": "Compute step p95 (s)",
    "throughput_loader_wait_share": "Loader wait share of step wall",
    "throughput_val_s_total": "Validation total (s)",
    "throughput_val_wall_share": "Validation share of run wall",
    "throughput_peak_vram_mb": "Peak reserved VRAM (MiB)",
    "throughput_loader_workers": "Loader workers",
    "throughput_concurrent_runs": "Concurrent runs (other runs)",
    "throughput_concurrent_unknown": "Other runs without timestamps",
}


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def _values(rows, key):
    values = [row.get(key) for row in rows]
    return values if values and all(_number(v) for v in values) else None


def interval(rows):
    validations = [row for row in rows if "val_mAP" in row]
    times = _values(validations, "t")
    if not times:
        return None
    start = validations[0].get("train_started_t")
    # A resumed run's interval also covers the time it was stopped (idle_s is known but not placed in time),
    # so a peer that was stopped for hours can still count as concurrent: the count can be too high, never too low.
    return (min(start, min(times)) if _number(start) else min(times), max(times))


def _percentile(values, q):
    ordered = sorted(values)
    index = (len(ordered) - 1) * q
    lo, hi = math.floor(index), math.ceil(index)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (index - lo)


def summarise(rows, peer_intervals=()):
    out = dict.fromkeys(LABELS)
    validations = [row for row in rows if "val_mAP" in row]
    last_step = max((row["step"] for row in validations), default=0)
    steps = [row for row in rows if "loss" in row and row.get("step", 0) <= last_step]
    compute, wait = _values(steps, "step_s"), _values(steps, "wait_s")
    val, ckpt = _values(validations, "val_s"), _values(validations, "ckpt_s")
    blocked = _values(validations, "val_block_s")
    start = validations[0].get("train_started_t") if validations else None
    own_interval = interval(rows)
    idle = validations[-1].get("idle_s") if validations else None
    # train_started_t is taken before the model, data and loader are built, so wall and the rate include start-up
    # (about 1 % of a long run, a large share of a run of a few steps).
    wall =own_interval[1] - start - idle if own_interval and _number(start) and _number(idle) else None
    if val:
        out["throughput_val_s_total"] = sum(val)
        if wall is not None and wall > 0:
            out["throughput_val_wall_share"] = sum(val) / wall
    if wall is not None and blocked and ckpt and steps:
        train_wall = wall - sum(blocked) - sum(ckpt)
        if train_wall > 0:
            out["throughput_steps_per_s"] = len(steps) / train_wall
    if compute:
        out.update(throughput_step_s_mean=statistics.mean(compute),
                   throughput_step_s_p50=_percentile(compute, .5),
                   throughput_step_s_p95=_percentile(compute, .95))
    if compute and wait and sum(compute) + sum(wait) > 0:
        out["throughput_loader_wait_share"] = sum(wait) / (sum(compute) + sum(wait))
    peak, workers = _values(validations, "peak_vram_mb"), _values(validations, "loader_workers")
    if peak:
        out["throughput_peak_vram_mb"] = max(peak)
    if workers:
        counts = sorted(set(workers))
        out["throughput_loader_workers"] = counts[0] if len(counts) == 1 else ", ".join(map(str, counts))
    if own_interval:
        out["throughput_concurrent_unknown"] = sum(peer is None for peer in peer_intervals)
        out["throughput_concurrent_runs"] = sum(max(own_interval[0], peer[0]) <= min(own_interval[1], peer[1])
                                               for peer in peer_intervals if peer is not None)
    return {key: None if isinstance(value, float) and not math.isfinite(value) else value
            for key, value in out.items()}
