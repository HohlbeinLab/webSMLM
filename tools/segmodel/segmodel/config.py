"""The kit's configuration (spec §13.5): `config/default.toml`, overlaid key by key by each `--config FILE` in
order, then by each `--set SECTION.KEY=VALUE`. Standard library only: `setup` reads it before the venv exists."""
import hashlib
import json
import math
import tomllib
from pathlib import Path
from typing import NamedTuple

KIT = Path(__file__).resolve().parents[1]
DEFAULT = KIT / "config" / "default.toml"
UNKNOWN_TODO = "check the spelling; tools/segmodel/config/default.toml lists every key"


class ConfigError(Exception):
    def __init__(self, what, todo):
        super().__init__(f"{what} — {todo}")
        self.what, self.todo = what, todo


class Key(NamedTuple):
    """One key's type and range: lo..hi bound a number, a string's length or a list's item count."""
    kind: str  # int, float, bool, str, choice, thresholds, list
    lo: float = 0
    hi: float = 0
    choices: tuple = ()
    item: "Key | None" = None  # list: the type of every item
    ordered: bool = False  # list: non-decreasing, i.e. a [low, high] range


def _i(lo, hi):
    return Key("int", lo, hi)


def _f(lo, hi):
    return Key("float", lo, hi)


def _s(lo, hi):
    return Key("str", lo, hi)


def _c(*choices):
    return Key("choice", choices=choices)


def _l(item, lo, hi, ordered=False):
    return Key("list", lo, hi, item=item, ordered=ordered)


def _range(lo, hi):
    return _l(_f(lo, hi), 2, 2, ordered=True)


_B = Key("bool")
_P = _f(0.0, 1.0)  # a probability
_SEED = _i(0, 2**31 - 1)  # every seed < 2^31 (kit rule)

# A key added here is added to config/default.toml too (test_config checks both directions). Ranges follow the
# model-file contract where the value ends up in the header (spec §3: pixel size, normalisation, postprocess, ood,
# parity) and otherwise admit every value the spec, the plan's tasks and Part B use.
SCHEMA = {
    "run": {"name": _s(1, 16), "seed": _SEED, "work_dir": _s(0, 240), "device": _c("auto", "cpu", "cuda")},
    "model": {"id": _s(1, 64), "name": _s(1, 128), "version": _s(1, 32), "levels": _i(1, 6),
              "base_channels": _i(4, 128), "convs_per_level": _i(1, 4), "upsample": _c("bilinear", "nearest"),
              "batchnorm": _B, "heads": _c("fg-dist", "fg-dist-flow"),
              "pixel_size_min_nm": _f(10.0, 1000.0), "pixel_size_max_nm": _f(10.0, 1000.0),
              "modalities": _l(_c("brightfield", "phase-contrast", "fluorescence", "dic"), 1, 4)},
    "input": {"norm_lo_pct": _f(0.0, 50.0), "norm_hi_pct": _f(50.0, 100.0), "clip": _range(-100.0, 100.0),
              "invert": _B},
    "data": {"test_sets": _l(_s(1, 64), 0, 32), "ood_negatives": _l(_s(1, 64), 0, 32),
             "train_sets": _l(_s(1, 64), 0, 32), "real_presentation": _c("px79", "px158")},
    "synth": {"seed": _SEED, "test_seed": _SEED, "n_train": _i(1, 1_000_000), "n_val": _i(1, 100_000),
              "n_test": _i(1, 100_000), "size_px": _i(32, 4096), "margin_px": _i(0, 1024), "bf_quality": _i(1, 5),
              "bf_upscale": _i(1, 4), "slice_um": _f(0.01, 5.0), "node_workers": _i(-1, 256),
              "width_um": _l(_f(0.0, 10.0), 2, 2), "length_um": _l(_f(0.0, 50.0), 2, 2), "fill": _range(0.0, 1.0),
              "max_clip_frac": _f(0.0, 1.0), "prnu_pct": _range(0.0, 100.0), "zernike_sigma_waves": _f(0.0, 1.0),
              "focus_offset_um": _range(-10.0, 10.0), "confluent_p": _P, "confluent_cover": _range(0.0, 1.0),
              "height_field_um": _range(0.0, 10.0), "raised_p": _P, "raised_dz_um": _range(0.0, 20.0)},
    # [synth.stress] (a TOML table inside [synth], a section of its own here): the stress set's levers (design v3 §7.2).
    # Only values away from default.toml's enter the synth hash (synth/manifest.config_text).
    "synth.stress": {"colony_n": _l(_i(1, 100_000), 2, 2, ordered=True), "area_fraction": _range(0.0, 1.0),
                     "p_scattered": _P, "shot_scale": _f(0.1, 10.0), "read_scale": _f(0.0, 10.0)},
    "train": {"steps": _i(1, 10_000_000), "batch": _i(1, 1024), "crop_px": _i(16, 4096), "lr": _f(1e-8, 1.0),
              "lr_min": _f(0.0, 1.0), "warmup": _i(0, 10_000_000), "weight_decay": _f(0.0, 1.0),
              "grad_clip": _f(0.0, 1000.0), "amp": _c("auto", "bf16", "fp16", "off"),
              "eval_every": _i(1, 10_000_000), "eval_subset": _i(1, 100_000), "keep_last": _i(1, 1000),
              "async_validation": _B,
              "cudnn_benchmark": _B, "channels_last": _B, "compile": _B, "loader_cap": _i(1, 256),
              "num_workers": _i(-1, 64), "w_gap": _f(0.0, 1000.0), "dist_weight": _f(0.0, 1000.0), "w_flow": _f(0.0, 1000.0),
              "dist_loss": _c("bce", "smoothl1"), "dist_bg_weight": _f(0.0, 1000.0), "fg_crop_share": _P, "oom_fallback": _B,
              "real_ratio": _P, "validation_set": _s(0, 64)},
    "augment": {"preset": _c("full", "flips"), "scale": _range(0.1, 10.0), "scale_p": _P, "rot90_flip": _B, "gamma_p": _P,
                "gamma": _range(0.01, 100.0), "brightness_p": _P, "contrast_p": _P, "pct_jitter_p": _P,
                "illum_p": _P, "illum_amp": _range(0.0, 1.0), "hist_warp_p": _P, "blur_p": _P,
                "blur_sigma_px": _range(0.0, 10.0), "noise_p": _P, "noise_sigma": _range(0.0, 1.0),
                "requant_p": _P, "requant_bits": _l(_i(1, 16), 1, 16), "real_scale": _range(0.1, 10.0)},
    "tune": {"post_grid_fg": _l(_f(0.05, 0.95), 1, 64), "post_grid_h": _l(_f(0.0, 1.0), 1, 64),
             "min_area_um2": _f(0.0, 10.0), "workers": _i(1, 256)},
    "postprocess": {"id": _c("distance-watershed", "flow-tracking"), "iters": _i(1, 2000), "min_sink_count": _i(1, 10000),
                    "sink_dist_min": _f(0.0, 1.0)},
    "export": {"dtype": _c("F16", "F32", "I8"), "selftest_px": _i(32, 256), "parity_atol": _f(1e-12, 1e-3),
               "parity_rtol": _f(0.0, 1e-2)},
    "ood": {"feature": _s(1, 64), "window_px": _i(64, 1024), "k": _i(1, 32), "n_reference": _i(8, 1024),
            "margin": _f(1.0, 2.0)},
    "eval": {"thresholds": Key("thresholds"), "disable_tf32": _B},
    "check": {"headless": _B, "gpu": _c("auto", "on", "off")},
}
ORDERED_KEYS = [("model", "pixel_size_min_nm", "pixel_size_max_nm"), ("input", "norm_lo_pct", "norm_hi_pct")]
# Left out of every section hash, so changing one never re-runs a step and is accepted on a finished run (F-1): they
# name a run, a place, or how a step executes (device, worker counts, a headed browser, the check's GPU rows), not
# what it computes. A re-check with other [check] keys is `check --run <id> --set ...` (or `all --force check`).
HASH_EXCLUDED = {("run", "name"), ("run", "work_dir"), ("run", "device"), ("train", "num_workers"),
                 ("train", "loader_cap"), ("train", "async_validation"),  # loader count, validation overlap: no number moves
                 ("tune", "workers"),  # tune's process count: tune.json is merged in scene order, identical for any count
                 ("synth", "node_workers"), ("check", "headless"), ("check", "gpu")}


MAX_THRESHOLDS = 100  # values in one [eval] thresholds range; the same cap and rule as eval.thresholds_for


def thresholds_ok(v):
    """True for a "start:step:stop" string that eval accepts (the one rule; eval.thresholds_for calls it)."""
    try:
        start, step, stop = (float(x) for x in v.split(":"))
        if not all(math.isfinite(x) for x in (start, step, stop)):
            return False
        # start is 0.50 because the matching IoU thresholds begin there (spec 13.13); the count formula is eval's.
        return (start == 0.5 and start <= stop <= 1 and step > 0
                and int((stop - start) / step + 1e-8) + 1 <= MAX_THRESHOLDS)
    except (AttributeError, ValueError, OverflowError):  # OverflowError: a step so small that the count is infinite
        return False


_thresholds_ok = thresholds_ok  # the name config's own checker and older callers use


def _check(v, k):
    """(ok, v normalised: an integer given for a float key becomes a float)."""
    if k.kind == "bool":
        return isinstance(v, bool), v
    if isinstance(v, bool):  # True is an int in Python
        return False, v
    if k.kind == "int":
        return isinstance(v, int) and k.lo <= v <= k.hi, v
    if k.kind == "float":
        ok = isinstance(v, (int, float)) and k.lo <= v <= k.hi
        return ok, float(v) if ok else v
    if k.kind == "str":
        return isinstance(v, str) and k.lo <= len(v) <= k.hi, v
    if k.kind == "choice":
        return isinstance(v, str) and v in k.choices, v
    if k.kind == "thresholds":
        return _thresholds_ok(v), v
    if not isinstance(v, list) or not k.lo <= len(v) <= k.hi:
        return False, v
    out = []
    for x in v:
        ok, x = _check(x, k.item)
        if not ok:
            return False, v
        out.append(x)
    return not k.ordered or all(a <= b for a, b in zip(out, out[1:])), out


def _allowed(k):
    if k.kind == "bool":
        return "true or false"
    if k.kind == "int":
        return f"an integer from {k.lo} to {k.hi}"
    if k.kind == "float":
        return f"a number from {k.lo:g} to {k.hi:g}"
    if k.kind == "str":
        return f"a string of {k.lo} to {k.hi} characters"
    if k.kind == "choice":
        return "one of " + ", ".join(f'"{c}"' for c in k.choices)
    if k.kind == "thresholds":
        return f'"start:step:stop" with start 0.50, start ≤ stop ≤ 1, step > 0 and at most {MAX_THRESHOLDS} values'
    n = f"{k.lo}" if k.lo == k.hi else f"{k.lo} to {k.hi}"
    return f"a list of {n} items, each {_allowed(k.item)}" + (", in increasing order" if k.ordered else "")


def _toml_value(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, str):  # a JSON string is a TOML basic string once DEL is escaped too
        return json.dumps(v, ensure_ascii=False).replace("\x7f", "\\u007f")
    if isinstance(v, list):
        return "[" + ", ".join(_toml_value(x) for x in v) + "]"
    return repr(v)


def _read(p):
    try:
        with open(p, "rb") as f:
            return tomllib.load(f)
    except OSError as e:
        raise ConfigError(f"cannot read the config file {p} ({e.strerror})", "check the path") from None
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"{p} is not valid TOML ({e})", "fix its syntax") from None


def _merge(cfg, data, src):
    for sec, table in data.items():
        if sec not in SCHEMA:
            raise ConfigError(f"unknown section [{sec}] in {src}", UNKNOWN_TODO)
        if not isinstance(table, dict):
            raise ConfigError(f"[{sec}] in {src} is not a table", "write it as a [section] with key = value lines")
        for key, v in table.items():
            if isinstance(v, dict) and f"{sec}.{key}" in SCHEMA:   # [synth.stress] parses as a table inside [synth]
                _merge(cfg, {f"{sec}.{key}": v}, src)
                continue
            k = SCHEMA[sec].get(key)
            if k is None:
                raise ConfigError(f"unknown key [{sec}] {key} in {src}", UNKNOWN_TODO)
            ok, v = _check(v, k)
            if not ok:
                raise ConfigError(f"[{sec}] {key} = {_toml_value(v)} in {src} is out of range: allowed is "
                                  f"{_allowed(k)}", "use an allowed value")
            cfg[sec][key] = v


def parse_set(text):
    """`SECTION.KEY=VALUE` → (section, key, value). VALUE is a TOML value; a bare word is a string (`run.name=g0`)."""
    lhs, eq, raw = text.partition("=")
    sec, dot, key = lhs.strip().rpartition(".")   # synth.stress.colony_n: section "synth.stress"
    if not (eq and dot and sec and key):
        raise ConfigError(f"--set {text} is not SECTION.KEY=VALUE", "write it as, e.g., --set train.batch=8")
    try:
        v = tomllib.loads(f"v = {raw}")["v"]
    except tomllib.TOMLDecodeError:
        v = raw
    k = SCHEMA.get(sec, {}).get(key)
    if k is not None and k.kind in ("str", "choice", "thresholds") and not isinstance(v, str):
        v = raw  # run.name=1234 is the name "1234"
    return sec, key, v


def load(files, sets=()):
    """default.toml, then each file in `files` key by key, then each `--set` text; every value checked."""
    cfg = {s: {} for s in SCHEMA}
    for f in [DEFAULT, *files]:
        _merge(cfg, _read(f), str(f))
    for text in sets:
        sec, key, v = parse_set(text)
        _merge(cfg, {sec: {key: v}}, f"--set {text}")
    missing = [f"[{s}] {k}" for s in SCHEMA for k in SCHEMA[s] if k not in cfg[s]]
    if missing:
        raise ConfigError(f"{DEFAULT} lacks {', '.join(missing)}", "add each with its default (spec §13.5)")
    for sec, lo, hi in ORDERED_KEYS:
        if not cfg[sec][lo] < cfg[sec][hi]:
            raise ConfigError(f"[{sec}] {lo} = {cfg[sec][lo]:g} is not below {hi} = {cfg[sec][hi]:g}",
                              f"make {lo} smaller than {hi}")
    if cfg["postprocess"]["id"] == "flow-tracking" and cfg["model"]["heads"] != "fg-dist-flow":
        raise ConfigError('[postprocess] id = "flow-tracking" reads the flow outputs, which only [model] heads = '
                          '"fg-dist-flow" has', 'set [model] heads = "fg-dist-flow", or id = "distance-watershed"')
    return cfg


def section_text(cfg, sec):
    """Canonical text of a section, or of one `section.key`, for hashing: sorted keys, JSON values."""
    s, _, key = (sec, "", "") if sec in cfg else sec.rpartition(".")
    keys = [key] if key else sorted(cfg[s])
    body = "".join(f"{k} = {json.dumps(cfg[s][k], sort_keys=True)}\n" for k in keys if (s, k) not in HASH_EXCLUDED)
    return f"[{s}]\n{body}"


def sections_sha256(cfg, secs):
    return hashlib.sha256("".join(section_text(cfg, s) for s in sorted(secs)).encode("utf-8")).hexdigest()


def dumps(cfg):
    """TOML text of a resolved configuration (a run's config.toml); load([that file]) gives cfg back."""
    out = ["# The resolved configuration of this run (spec §13.5). Every command with --run <id> reads it."]
    for sec, keys in SCHEMA.items():
        out += ["", f"[{sec}]", *(f"{k} = {_toml_value(cfg[sec][k])}" for k in keys)]
    return "\n".join(out) + "\n"
