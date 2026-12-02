"""Time-lapse of growing and dividing rod cells: the data of the simulated live experiment.

A movie is "scene 0" of a dataset seed S: its pixel size, optics, illumination and camera are the draws that scene 0
of a still dataset with that seed would make (seeds.stage_seed(S, 0, ...)), made once, and every frame is rendered by
the same engine as the training scenes (generate.render_optics() and render_camera(): raster, screens, inSiliScope's
brightfield engine, webSMLM's camera). What differs is the cells, which come from the `growth` stream of
seeds.stage_seed and are moved forward in time here, and the camera's noise, which is a new stream per frame
(frame 3 + t) over the same fixed pattern. The growth rules are our own; SyMBac's idea of capsule cells that
elongate, divide and push each other is the only thing they share with it (no SyMBac code is used).

Two clocks: biology time (`dt_min` minutes between two frames, with `doubling_min` the mean time a cell takes to double
its length) is set here and stored in the movie; the playback rate (frames per second) is the harness's.

Cells (all lengths in um, tip to tip L, width W, axis angle th, x right, y down, origin the canvas corner):
- elongation: L grows exponentially, L(t + dt) = L exp(r dt), r = ln 2 / doubling_min times a log-normal factor of
  sd `rate_cv`, drawn per cell;
- division: an "adder" cell divides once it has added one length D ~ median_length x N(1, DIVISION_CV) since birth, so
  it divides at about twice its birth length and the size settles at the training prior's median; the two daughters
  are L / 2 long, end to end along the mother's axis with +-5 degrees of jitter (geometry.divide()), and inherit its
  width and its optical material (dn, mu);
- a septum builds up over the last fifth of the cycle (depth up to U(SEPTUM_D), as the training scenes' septa);
- contact: geometry.relax(rotate=True) after every frame, so cells push, slide and turn, and a cell that is still
  squeezed by a neighbour after that (overlap above INHIBIT_UM) grows more slowly the more it is squeezed, to nothing
  at INHIBIT_UM: a crowded colony thus keeps its cells (nearly) disjoint instead of jamming into overlaps;
- the field is open: a cell whose centre leaves the canvas by more than `pad_um` is washed out.
Cells have persistent ids (never reused); `cells` is the lineage, `frames[t]` the state at frame t.

On disk (`write_movie()`; folder <work>/data/timelapse/s<seed>-<hash12>, or --out):
  image/NNNNN.tif   uint16 ADU of frame NNNNN (raw camera counts: never the per-scene 8-bit export, which would
                    stretch every frame by its own percentiles)
  labels/NNNNN.tif  instance labels as a training scene has them (1..n in raster order of first appearance)
  tracks/NNNNN.tif  the same instances, each carrying its cell's persistent id
  cells.npz         one row per cell and frame: frame, id, cx, cy, theta, width, length, septum, z (um)
  timelapse.json    parameters, hashes, per-frame records (cell count, divisions, washouts, overlap, clipping) and
                    the lineage; movie_sha256 identifies the whole movie (same seed and parameters = same hash)
"""
import hashlib
import io
import json
import math
import multiprocessing
import platform
import re
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree

from segmodel import imageio, log, paths, seeds
from segmodel.bridge import KIT, Bridge, BridgeError, IscBridge
from segmodel.log import SegmodelError
from segmodel.synth import generate as gen
from segmodel.synth import geometry as G
from segmodel.synth import illum
from segmodel.synth import manifest as mf

TIMELAPSE_VERSION = "1.0.0"
NOISE_FRAME0 = 3         # camera noise stream of frame 0 (0 is a still scene's, 1 and 2 are the offset and PRNU maps)
SUGGESTED_SEED = 424242
# Dataset seeds whose still scenes trained, validated and tested the models: a movie made with one of them can repeat
# one of those scenes (same optics, camera, pixel size), so its score would be flattered. Only a hint, no refusal.
SEEDS_TO_AVOID = {20261110: "the training and validation scenes", 20261111: "the test scenes"}
SEPTUM_START = 0.8       # cycle progress at which the septum starts to form
RELAX_TOL_UM = 0.005     # a frame is relaxed until no pair overlaps more than this (or relax_iters rounds passed)
INHIBIT_UM = 0.02        # a cell squeezed by this much (overlap with a neighbour after relaxing) stops growing
MAX_CELLS = 6000         # cells alive in the open field; more is a runaway (a very short doubling time)
MAX_WORKERS = 8
DEFAULTS = {"frames": 120, "dt_min": 2.0, "doubling_min": 60.0, "rate_cv": 0.15, "founders": 4, "pixel_nm": None,
            "pad_um": 8.0, "relax_iters": 60, "focus_drift_um": 0.0, "illum_drift_deg": 0.0}


def params(**kw):
    """DEFAULTS overridden by kw (None keeps the default), checked: unknown keys and out-of-range values raise
    ValueError naming the key."""
    flux = bool(kw.pop("flux", False))        # not in DEFAULTS: it joins the parameters (and so the movie's hash) only when true
    unknown = sorted(set(kw) - set(DEFAULTS))
    if unknown:
        raise ValueError(f"unknown time-lapse parameter(s) {unknown}; known: {sorted(DEFAULTS)}")
    p = {**DEFAULTS, **{k: v for k, v in kw.items() if v is not None}}
    for k in ("frames", "founders", "relax_iters"):
        p[k] = int(p[k])
    for k in ("dt_min", "doubling_min", "rate_cv", "pad_um", "focus_drift_um", "illum_drift_deg"):
        p[k] = float(p[k])
    if p["pixel_nm"] is not None:
        p["pixel_nm"] = float(p["pixel_nm"])
    ok = {"frames": 1 <= p["frames"] <= 20000, "dt_min": p["dt_min"] > 0, "doubling_min": p["doubling_min"] > 0,
          "rate_cv": 0 <= p["rate_cv"] <= 1, "founders": 1 <= p["founders"] <= 500, "pad_um": p["pad_um"] >= 0,
          "relax_iters": 1 <= p["relax_iters"] <= 5000}
    bad = [k for k, v in ok.items() if not v]
    if bad:
        raise ValueError("time-lapse parameter(s) out of range: " + ", ".join(f"{k}={p[k]}" for k in bad))
    if flux:
        p["flux"] = True
    return p


def check_pixel_nm(p_nm, cfg):
    lo, hi = cfg["model"]["pixel_size_min_nm"], cfg["model"]["pixel_size_max_nm"]
    if not lo <= p_nm <= hi:
        raise ValueError(f"pixel_nm={p_nm} is outside the models' trained range {lo}-{hi} nm/px")


def seed_warning(seed):
    """The one line printed for a seed the models were trained or tested on; None for any other."""
    why = SEEDS_TO_AVOID.get(int(seed))
    if why is None:
        return None
    return (f"seed {seed} made {why} of the segmentation models, so a movie from it can repeat one of those scenes and "
            f"flatter the score; use another number, for example {SUGGESTED_SEED}")


# --- the cells --------------------------------------------------------------------------------------------------

_KEYS = ("id", "parent", "W", "Lb", "Ld", "L", "rate", "ctr", "th", "dn", "mu", "sepmax", "pen")


def _septum(C):
    """Septum depth per cell: 0 until SEPTUM_START of the length added this cycle, then a smoothstep up to sepmax."""
    prog = np.clip((C["L"] - C["Lb"]) / np.maximum(C["Ld"] - C["Lb"], 1e-9), 0.0, 1.0)
    s = np.clip((prog - SEPTUM_START) / (1.0 - SEPTUM_START), 0.0, 1.0)
    return C["sepmax"] * s * s * (3.0 - 2.0 * s)


def _height_field(S, cfg):
    """(amp, field) of the movie's spatial focus offset, as draw_heights() makes a scene's (same stream, same first two
    draws), or None with both height keys off. No raised cluster: it belongs to a colony scene."""
    s = cfg["synth"]
    lo, hi = s["height_field_um"]
    if hi <= 0 and s["raised_p"] <= 0:
        return None
    rh = seeds.rng(seeds.stage_seed(S, 0, "height"))
    amp = float(rh.uniform(lo, hi))
    return amp, G.height_field(rh, amp)


def _heights(hf, C, ex, ey):
    if hf is None:
        return None
    amp, f = hf
    cx, cy = C["ctr"][:, 0], C["ctr"][:, 1]
    return amp + G.sample_field(f, cx, cy, ex, ey) if len(cx) else np.zeros(0)


def _snapshot(C, hf, ex, ey):
    z = _heights(hf, C, ex, ey)
    return {"id": C["id"].copy(), "ctr": C["ctr"].copy(), "th": C["th"].copy(), "W": C["W"].copy(),
            "L": C["L"].copy(), "septum": _septum(C), "z": None if z is None else np.asarray(z, float),
            "dn": C["dn"].copy(), "mu": C["mu"].copy(), "max_overlap_um": float(C["pen"].max(initial=0.0))}


def _founders(rng, o, P, cfg, mg_um, sx_um, sy_um, r_mean, lm):
    n = P["founders"]
    W, Lb = G._draw_wl(rng, cfg, n)
    ctr = np.c_[rng.uniform(mg_um + 0.1 * sx_um, mg_um + 0.9 * sx_um, n),
                rng.uniform(mg_um + 0.1 * sy_um, mg_um + 0.9 * sy_um, n)]
    th = rng.uniform(0, np.pi, n)
    delta = np.clip(lm * (1 + G.DIVISION_CV * rng.normal(size=n)), 0.5 * lm, 1.5 * lm)
    phase = rng.uniform(0, 1, n)
    rate = r_mean * np.exp(P["rate_cv"] * rng.normal(size=n))
    sepmax = rng.uniform(*G.SEPTUM_D, n)
    return {"id": np.arange(n, dtype=np.int64), "parent": np.full(n, -1, np.int64), "W": W, "Lb": Lb, "Ld": Lb + delta,
            "L": Lb + phase * delta, "rate": rate, "ctr": ctr, "th": th, "dn": np.asarray(o["cell_dn"], float),
            "mu": np.asarray(o["cell_mu"], float), "sepmax": sepmax, "pen": np.zeros(n)}


def _relax(C, iters):
    """Push-apart rounds on the cells in place; returns the largest overlap left (um)."""
    if len(C["id"]) < 2:
        return 0.0
    return G.relax(C["ctr"], C["th"], C["W"], C["L"], iters, tol=RELAX_TOL_UM, rotate=True)


def _overlaps(C):
    """Per cell, its largest overlap (um) with a neighbour: r_i + r_j minus the distance of the two axis segments, 0
    where the cells do not touch (the quantity relax() drives to zero)."""
    pen = np.zeros(len(C["id"]))
    if len(pen) < 2:
        return pen
    ctr, L = C["ctr"], C["L"]
    d, hl, R = np.c_[np.cos(C["th"]), np.sin(C["th"])], (L - C["W"]) / 2, C["W"] / 2
    pr = cKDTree(ctr).query_pairs(float(L.max()), output_type="ndarray")
    if not len(pr):
        return pen
    I, J = pr[:, 0], pr[:, 1]
    near = np.hypot(*(ctr[I] - ctr[J]).T) < (L[I] + L[J]) / 2
    I, J = I[near], J[near]
    p, q = G.seg_closest(ctr[I] - hl[I, None] * d[I], ctr[I] + hl[I, None] * d[I],
                         ctr[J] - hl[J, None] * d[J], ctr[J] + hl[J, None] * d[J])
    ov = R[I] + R[J] - np.hypot(*(p - q).T)
    np.maximum.at(pen, I, ov)
    np.maximum.at(pen, J, ov)
    return np.maximum(pen, 0.0)


def _advance(C, rng, P, next_id, r_mean, lm, ex, ey):
    """One frame of biology time: grow (less when squeezed), divide, relax, wash out. Returns (cells, next_id, events)."""
    C = {k: v.copy() for k, v in C.items()}
    C["L"] = C["L"] * np.exp(C["rate"] * P["dt_min"] * np.clip(1.0 - C["pen"] / INHIBIT_UM, 0.0, 1.0))
    div = np.flatnonzero(C["L"] >= C["Ld"])
    ev = {"divisions": [], "washed_out": []}
    if len(div):
        keep = np.ones(len(C["id"]), bool)
        keep[div] = False
        new = {k: [] for k in _KEYS}
        for j in div:
            (c0, t0), (c1, t1) = G.divide(rng, C["ctr"][j], C["th"][j], C["L"][j])
            half = max(float(C["L"][j]) / 2, float(C["W"][j]))
            delta = np.clip(lm * (1 + G.DIVISION_CV * rng.normal(size=2)), 0.5 * lm, 1.5 * lm)
            rate = r_mean * np.exp(P["rate_cv"] * rng.normal(size=2))
            sep = rng.uniform(*G.SEPTUM_D, 2)
            kids = []
            for d, (c, th) in enumerate(((c0, t0), (c1, t1))):
                kids.append(next_id)
                for k, v in (("id", next_id), ("parent", C["id"][j]), ("W", C["W"][j]), ("Lb", half),
                             ("Ld", half + delta[d]), ("L", half), ("rate", rate[d]), ("ctr", c), ("th", th),
                             ("dn", C["dn"][j]), ("mu", C["mu"][j]), ("sepmax", sep[d]), ("pen", 0.0)):
                    new[k].append(v)
                next_id += 1
            ev["divisions"].append([int(C["id"][j]), kids[0], kids[1]])
        C = {k: np.concatenate([C[k][keep], np.asarray(new[k], dtype=C[k].dtype).reshape((-1,) + C[k].shape[1:])])
             for k in _KEYS}
    _relax(C, P["relax_iters"])
    pad = P["pad_um"]
    inside = ((C["ctr"][:, 0] > -pad) & (C["ctr"][:, 0] < ex + pad)
              & (C["ctr"][:, 1] > -pad) & (C["ctr"][:, 1] < ey + pad))
    if not inside.all():
        ev["washed_out"] = [int(i) for i in C["id"][~inside]]
        C = {k: v[inside] for k, v in C.items()}
    C["pen"] = _overlaps(C)
    return C, next_id, ev


def simulate(S, cfg, P):
    """The movie's cells and its scene draws, frame by frame (numpy only, no bridge). Deterministic in (S, cfg, P).

    Returns {seed, params, pixel_size_nm, canvas_um [ey, ex], scene, optics, illumination, debris, height, frames,
    events, cells}: frames[t] the state at frame t (arrays aligned with each other: id, ctr, th, W, L, septum, z, dn,
    mu, plus max_overlap_um), events[t] {divisions [[parent, child, child]], washed_out [ids]}, cells {id: lineage
    record {id, parent, first, last, end, children}}."""
    s = cfg["synth"]
    p_nm = P["pixel_nm"] if P["pixel_nm"] is not None else G.draw_pixel_size(S, 0, cfg)
    check_pixel_nm(p_nm, cfg)
    sx, sy, mg = s["size_px"], s.get("size_py", s["size_px"]), s["margin_px"]
    ex, ey = (sx + 2 * mg) * p_nm / 1000, (sy + 2 * mg) * p_nm / 1000
    mg_um, sx_um, sy_um = mg * p_nm / 1000, sx * p_nm / 1000, sy * p_nm / 1000
    lm = s["length_um"][0]
    r_mean = math.log(2) / P["doubling_min"]
    rng = seeds.rng(seeds.stage_seed(S, 0, "growth"))
    hf = _height_field(S, cfg)
    # The founders' per-cell material comes from the optics stream, as a still scene's cells' does; the focus is set
    # by the founders' median mid-height (a cell lies on the coverslip, lifted by its height offset).
    o = gen.draw_optics(S, 0, G.capsules([(0, 0, 0, 0, 0.5)] * P["founders"]), cfg)
    C = _founders(rng, o, P, cfg, mg_um, sx_um, sy_um, r_mean, lm)
    z0 = _heights(hf, C, ex, ey)
    mid = float(np.median(C["W"] / 2 + (0 if z0 is None else z0)))
    o["cell_mid_height_um"] = mid
    o["focus_um"] = mid + o["focus_offset_um"]
    debris = np.zeros((0, 3))
    if rng.random() < G.P_DEBRIS:
        m = int(rng.poisson(G.DEBRIS_MEAN))
        debris = np.c_[rng.uniform(0, ex, m), rng.uniform(0, ey, m), rng.uniform(*G.DEBRIS_R, m)]
    _relax(C, G.SETTLE_ITERS)
    C["pen"] = _overlaps(C)
    frames, events, next_id = [_snapshot(C, hf, ex, ey)], [{"divisions": [], "washed_out": []}], P["founders"]
    cells = {int(i): {"id": int(i), "parent": -1, "first": 0, "last": 0, "end": None, "children": []}
             for i in C["id"]}
    for t in range(1, P["frames"]):
        C, next_id, ev = _advance(C, rng, P, next_id, r_mean, lm, ex, ey)
        for par, a, b in ev["divisions"]:
            cells[par].update(end="division", children=[a, b])
            for k in (a, b):
                cells[k] = {"id": k, "parent": par, "first": t, "last": t, "end": None, "children": []}
        for k in ev["washed_out"]:
            cells[k]["end"] = "washout"
        for k in C["id"]:
            cells[int(k)]["last"] = t
        if len(C["id"]) == 0:
            raise SegmodelError("timelapse", f"every cell has left the canvas by frame {t}",
                                "use a larger --pad-um or fewer --frames")
        if len(C["id"]) > MAX_CELLS:
            raise SegmodelError("timelapse", f"{len(C['id'])} cells at frame {t} (more than {MAX_CELLS})",
                                "use fewer --frames, a smaller --dt-min or a longer --doubling-min")
        frames.append(_snapshot(C, hf, ex, ey))
        events.append(ev)
    for c in cells.values():
        if c["end"] is None:
            c["end"] = "movie_end"
    scene = {"size_px": sx, "size_py": sy, "margin_px": mg, "bf_quality": s["bf_quality"],
             "bf_upscale": s["bf_upscale"], "slice_um": s["slice_um"], "label_subsamples": 2 * s["bf_upscale"]}
    return {"seed": int(S), "params": dict(P), "pixel_size_nm": float(p_nm), "canvas_um": [ey, ex], "scene": scene,
            "optics": o, "illumination": illum.draw(S, 0), "debris": debris, "height": hf, "frames": frames,
            "events": events, "cells": cells}


# --- rendering --------------------------------------------------------------------------------------------------

def frame_meta(movie, t, camera):
    """The scene meta of frame t in the form render_optics() and render_camera() read. `camera` is the movie's camera
    draw (movie_camera())."""
    fr, P = movie["frames"][t], movie["params"]
    n_t = max(P["frames"] - 1, 1)
    caps = G.capsules(np.c_[G._rows(fr["ctr"][:, 0], fr["ctr"][:, 1], fr["th"], fr["W"], fr["L"]), fr["septum"]]
                      if len(fr["id"]) else [])
    geometry = {"capsules": [list(map(float, row)) for row in caps.tolist()],
                "debris": np.asarray(movie["debris"], float).tolist()}
    if fr["z"] is not None:
        geometry["capsule_z_um"] = [float(v) for v in fr["z"]]
    optics = {**movie["optics"], "cell_dn": fr["dn"].tolist(), "cell_mu": fr["mu"].tolist()}
    optics["focus_um"] = movie["optics"]["focus_um"] + P["focus_drift_um"] * t / n_t
    ill = dict(movie["illumination"])
    ill["direction_rad"] = ill["direction_rad"] + math.radians(P["illum_drift_deg"]) * t / n_t
    return json.loads(json.dumps({"pixel_size_nm": movie["pixel_size_nm"], "scene": movie["scene"],
                                  "geometry": geometry, "optics": optics, "illumination": ill, "camera": camera}))


def movie_camera(S, cfg, a=0):
    """The movie's camera at attempt a: webSMLM's noise-model draw of scene 0, as raw ADU (no 8-bit export)."""
    return {**gen.draw_camera(S, 0, a, cfg), "export8": False}


def render_frame(meta, ids, wb, ib, t, flux=False):
    """(image uint16, labels, tracks, clipped fraction) of frame t, plus with flux the expected-electron image (float32, before the camera's noise): the frame's capsules (rows aligned with `ids`, the
    cells' persistent ids) through the still-scene renderer; tracks is labels with each instance carrying its cell id."""
    tt, labels, _dist, _grid, rows = gen.render_optics(meta, ib, rows=True)
    adu, clipped = gen.render_camera(tt, meta, wb, NOISE_FRAME0 + t)
    if adu.max(initial=0) > 0xFFFF:
        raise gen.SceneError(f"frame {t}: an ADU value above 65535")
    lut = np.r_[0, np.asarray(ids, np.int64)[rows]] if len(rows) else np.zeros(1, np.int64)
    tracks = lut[labels]
    if tracks.max(initial=0) > 0xFFFF:
        raise gen.SceneError(f"frame {t}: a cell id above 65535")
    out = (np.rint(adu).astype(np.uint16), labels, tracks.astype(np.uint16), float(clipped))
    return (*out, gen.camera_lam(tt, meta).astype(np.float32)) if flux else out


def _write_frame(out, t, image, labels, tracks, flux=None):
    names = {"image": image, "labels": labels, "tracks": tracks}
    for k, a in names.items():
        imageio.write(Path(out) / k / f"{t:05d}.tif", a)
    sha = {k: mf.file_sha256(Path(out) / k / f"{t:05d}.tif") for k in names}
    if flux is not None:       # raw little-endian float32, h x w: the microscope model's input (tests/lib/sim-microscope.mjs)
        path = Path(out) / "flux" / f"{t:05d}.f32"
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(np.ascontiguousarray(flux, dtype="<f4").tobytes())
        sha["flux"] = mf.file_sha256(path)
    return sha


def _frame_job(job):
    out, t, meta, ids, flux = job
    if "error" in gen._W:
        raise gen.SceneError(f"a worker's bridges did not start: {gen._W['error']}")
    image, labels, tracks, clipped, *lam = render_frame(meta, ids, gen._W["wb"], gen._W["ib"], t, flux)
    return t, {"n_cells": int(labels.max(initial=0)), "clipped_frac": clipped,
               "sha256": _write_frame(out, t, image, labels, tracks, lam[0] if lam else None)}


def movie_hash(cfg, S, P, module_sha256, sliced_sha256):
    text = "\n".join([mf.config_text(cfg), f"generator {mf.GENERATOR_VERSION}", f"timelapse {TIMELAPSE_VERSION}",
                      f"seed {int(S)}", "params " + json.dumps(P, sort_keys=True), f"module {module_sha256}",
                      f"sliced {sliced_sha256}"])
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def movie_dir(work, S, digest):
    return Path(work.root) / "data" / "timelapse" / f"s{int(S)}-{digest[:12]}"


def cells_table(movie):
    """The rows of cells.npz as a dict of arrays: one row per cell and frame."""
    cols = {k: [] for k in ("frame", "id", "cx", "cy", "theta", "width", "length", "septum", "z")}
    for t, fr in enumerate(movie["frames"]):
        n = len(fr["id"])
        cols["frame"].append(np.full(n, t, np.int32))
        cols["id"].append(fr["id"].astype(np.int32))
        cols["cx"].append(fr["ctr"][:, 0])
        cols["cy"].append(fr["ctr"][:, 1])
        cols["theta"].append(fr["th"])
        cols["width"].append(fr["W"])
        cols["length"].append(fr["L"])
        cols["septum"].append(fr["septum"])
        cols["z"].append(np.zeros(n) if fr["z"] is None else fr["z"])
    return {k: np.concatenate(v) for k, v in cols.items()}


def table_sha256(table):
    """sha256 of the table's arrays (the .npz zip stores a timestamp, so the file itself is not hashed)."""
    h = hashlib.sha256()
    for k in sorted(table):
        h.update(k.encode("ascii"))
        h.update(np.ascontiguousarray(table[k]).astype(table[k].dtype.newbyteorder("<"), copy=False).tobytes())
    return h.hexdigest()


def write_movie(out, movie, header, wb, ib, cfg, module, sha, workers=None):
    """Render every frame into `out` and write cells.npz and timelapse.json (complete: true last). Frame 0 is rendered
    here first: a camera whose frame 0 clips more than max_clip_frac is redrawn (camera attempt a, as a still scene's
    is), and the attempt is then the movie's."""
    out = Path(out)
    S, P = movie["seed"], movie["params"]
    n, flux = P["frames"], bool(P.get("flux"))
    for a in range(gen.CAMERA_REDRAWS + 1):
        camera = movie_camera(S, cfg, a)
        image, labels, tracks, clipped, *lam = render_frame(frame_meta(movie, 0, camera), movie["frames"][0]["id"], wb, ib, 0, flux)
        if clipped <= cfg["synth"]["max_clip_frac"]:
            break
    else:
        raise gen.SceneError(f"movie of seed {S}: {clipped:.3%} of frame 0 still clips after {gen.CAMERA_REDRAWS} "
                             "camera redraws")
    header = {**header, "camera": camera, "camera_attempt": a, "complete": False}
    paths.atomic_write(out / "timelapse.json", json.dumps(header, indent=1) + "\n")
    records = {0: {"n_cells": int(labels.max(initial=0)), "clipped_frac": clipped,
                   "sha256": _write_frame(out, 0, image, labels, tracks, lam[0] if lam else None)}}
    jobs = [(str(out), t, frame_meta(movie, t, camera), movie["frames"][t]["id"].tolist(), flux) for t in range(1, n)]
    if jobs:
        k = gen.workers(cfg, len(jobs)) if workers is None else max(1, int(workers))
        k = max(1, min(k, MAX_WORKERS, len(jobs)))
        log.info("timelapse", f"{n} frames to render in {out} with {k} workers")
        t0 = last = time.monotonic()
        try:
            # A Node bridge's WebAssembly memory only grows (4 GB at most): a worker that renders a second big canvas can run out
            # (the bridge stops with no message), so above one megapixel every frame gets a fresh worker. The frames are the same.
            fresh = 1 if cfg["synth"]["size_px"] * cfg["synth"].get("size_py", cfg["synth"]["size_px"]) > 1024 * 1024 else None
            with multiprocessing.get_context("spawn").Pool(k, gen._init_worker, (str(module), sha), maxtasksperchild=fresh) as pool:
                for t, rec in pool.imap_unordered(_frame_job, jobs):
                    records[t] = rec
                    if time.monotonic() - last > 30:
                        last = time.monotonic()
                        log.info("timelapse", f"{len(records)} of {n} frames, {len(records) / (last - t0):.2f} frames/s")
                pool.close()
                pool.join()
        except (gen.SceneError, BridgeError) as e:
            raise SegmodelError("timelapse", str(e), "rerun timelapse; the movie is rendered again from frame 0") from None
        log.info("timelapse", f"{n} frames in {time.monotonic() - t0:.1f} s with {k} workers "
                              f"at {movie['pixel_size_nm']:.0f} nm/px")
    table = cells_table(movie)
    paths.atomic_write(out / "cells.npz", _npz_bytes(table))
    ev = movie["events"]
    frames = [{"frame": t, "n_alive": len(movie["frames"][t]["id"]), "n_cells": records[t]["n_cells"],
               "divisions": ev[t]["divisions"], "washed_out": ev[t]["washed_out"],
               "max_overlap_um": movie["frames"][t]["max_overlap_um"], "clipped_frac": records[t]["clipped_frac"],
               "sha256": records[t]["sha256"]} for t in range(n)]
    cells_sha = table_sha256(table)
    digest = hashlib.sha256("\n".join(
        [*(frames[t]["sha256"][k] for t in range(n) for k in ("image", "labels", "tracks")), cells_sha]).encode("ascii")
    ).hexdigest()
    final = {**header, "complete": True, "movie_sha256": digest, "cells_sha256": cells_sha, "frame_records": frames,
             "cells": [movie["cells"][i] for i in sorted(movie["cells"])]}
    paths.atomic_write(out / "timelapse.json", json.dumps(final, indent=1) + "\n")
    return final


def _npz_bytes(table):
    buf = io.BytesIO()
    np.savez_compressed(buf, **table)
    return buf.getvalue()


def read_movie(out):
    """timelapse.json of a movie folder, None if there is none."""
    try:
        return json.loads((Path(out) / "timelapse.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


# --- the command ------------------------------------------------------------------------------------------------

def _run_text(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def cmd_timelapse(ctx):
    """Make (or find) the movie of --seed with the given parameters; the last line printed is `timelapse: ready DIR`."""
    a, cfg = ctx.args, ctx.cfg
    seed = SUGGESTED_SEED if a.seed is None else int(a.seed)
    warning = seed_warning(seed)
    if warning:
        log.warn("timelapse", warning)
    try:
        P = params(**{k: getattr(a, k, None) for k in DEFAULTS}, flux=bool(getattr(a, "flux", False)))
        if P["pixel_nm"] is not None:
            check_pixel_nm(P["pixel_nm"], cfg)
    except ValueError as e:
        raise SegmodelError("timelapse", str(e), "see timelapse --help") from None
    module, src = gen._module(ctx)
    with Bridge() as wb, IscBridge(module, src.sha256) as ib:
        digest = movie_hash(cfg, seed, P, mf.file_sha256(module), wb.info["sliced_sha256"])
        out = Path(a.out).resolve() if getattr(a, "out", None) else movie_dir(ctx.work, seed, digest)
        done = read_movie(out)
        if done and done.get("complete") and done.get("hash") == digest:
            log.info("timelapse", f"seed {seed}: the movie is already made")
        else:
            movie = simulate(seed, cfg, P)
            ping = ib.ping()
            m = re.search(r"\b[0-9a-f]{40}\b", src.url)
            header = {"format": "webSMLM-timelapse", "timelapse_version": TIMELAPSE_VERSION,
                      "generator_version": mf.GENERATOR_VERSION, "hash": digest, "seed": seed, "params": P,
                      "frames": P["frames"], "pixel_size_nm": movie["pixel_size_nm"],
                      "size_px": cfg["synth"]["size_px"], "size_py": cfg["synth"].get("size_py", cfg["synth"]["size_px"]),
                      "dt_min": P["dt_min"], "kit_commit": _run_text(["git", "-C", str(KIT), "rev-parse", "HEAD"]),
                      "insiliscope": {"commit": m.group(0) if m else "unknown", "abi": ping["abi"],
                                      "world_version": ping["world_version"], "module_sha256": ping["module_sha256"]},
                      "websmlm": {k: wb.info[k] for k in ("html_sha256", "build", "sliced_sha256")},
                      "node": _run_text(["node", "--version"]), "numpy": np.__version__,
                      "platform": f"{sys.platform}-{platform.machine()}", "config_text": mf.config_text(cfg)}
            done = write_movie(out, movie, header, wb, ib, cfg, module, src.sha256, getattr(a, "workers", None))
    log.info("timelapse", f"seed {seed}: {done['frames']} frames, {done['pixel_size_nm']:.1f} nm/px, "
                          f"{done['frame_records'][0]['n_cells']} to {done['frame_records'][-1]['n_cells']} cells, "
                          f"movie_sha256 {done['movie_sha256'][:16]}")
    log.info("timelapse", f"ready {out}")
