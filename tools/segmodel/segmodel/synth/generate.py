"""Synthetic brightfield scenes (spec 13.9.3 steps 3-7, 13.9.2) and the `synth` command (spec 13.1).

A scene is first drawn, then rendered:
- draw_scene() makes every random value from the stage streams of seeds.stage_seed only (scale, geometry, optics,
  illumination, camera), so a scene depends on (dataset seed, index, [synth]) and never on a worker or the order;
- render_from_meta() renders a scene from its meta alone: labels and distance targets (raster.py), the screens
  (screens.py), the engine's transmission T (isc bridge, op bf), the illumination (illum.py) and webSMLM's camera
  (websmlm bridge, op camera), then the optional processed 8-bit export.
generate_scene() adds the two redraw rules: a colony that did not settle is redrawn with the geometry stream's next
attempt index (at most GEOMETRY_REDRAWS times), a camera that clips more than max_clip_frac of the field with the
camera stream's next attempt index (at most CAMERA_REDRAWS times); meta "rejections" counts both.

meta.json holds the drawn values (everything but "grid", "result" and "written_on"), the engine spec and grid
("grid"), and the outputs ("result"). The canvas (camera field plus margin_px on every side) maps onto the engine's
nx x ny optics grid by padding (screens.py): canvas cell (0, 0) is grid cell (0, 0), the FFT padding is on the high
side, and the camera field starts at grid cell margin_px * up, the grid op's x0 and y0.
"""
import json
import math
import multiprocessing
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import time
from multiprocessing import util
from pathlib import Path

import numpy as np

from segmodel import imageio, log, paths, registry, seeds
from segmodel.bridge import KIT, Bridge, BridgeError, IscBridge
from segmodel.eval.metrics import relabel
from segmodel.log import SegmodelError
from segmodel.synth import geometry, illum, raster, screens
from segmodel.synth import manifest as mf
from segmodel.synth.manifest import GENERATOR_VERSION
from segmodel.train.norm import percentile_linear

# Optics priors (spec 13.9.3 step 4), broad on purpose (domain randomisation).
WAVELENGTH_NM = (500.0, 650.0)
NA_OBJECTIVE = (1.25, 1.49)
NA_CONDENSER = (0.15, 0.55)
N_MEDIUM = (1.33, 1.34)
# The spec's Zernike j = 5-11 are Noll indices (astigmatism, coma, trefoil, primary spherical: piston, tilts and
# defocus left out). The engine's per-term options zern.0..zern.27 use the OSA/ANSI index in waves (checked on the
# pinned module: psf-zernike-preset=AstigmatismModerate renders exactly as None plus zern.5=0.15, webSMLM's
# astigModerate {5: 0.15}); a zern.<j> replaces that term of the preset, which is set to None.
NOLL_TO_OSA = {5: 3, 6: 5, 7: 7, 8: 8, 9: 6, 10: 9, 11: 12}
# Screen materials (step 3): drawn per cell (dn, mu) and per scene for the debris.
CELL_DN, CELL_MU = (0.02, 0.06), (0.0, 0.1)
DEBRIS_DN, DEBRIS_MU = (0.0, 0.1), (0.2, 1.0)
# Camera priors (step 6).
P_SCMOS, P_BITS16 = 0.9, 0.7
GAIN_E_PER_ADU, READ_NOISE_E = (0.25, 2.0), (1.0, 3.0)
OFFSET_ADU, OFFSET_STD_ADU = (50.0, 500.0), (0.0, 3.0)
QE, CIC, EM_GAIN = 0.9, 0.002, (10.0, 300.0)
P_EXPORT8, EXPORT8_PCT = 0.3, (0.1, 99.9)
GEOMETRY_REDRAWS = 3     # task-7 ruling 9: an unsettled colony is redrawn at most 3 times, then the scene fails
CAMERA_REDRAWS = 20      # the spec gives no bound; 20 redraws that all clip mean a broken prior, not bad luck
MANIFEST_EVERY_S = 30.0  # the manifest is rewritten this often while scenes complete (and at the end)
SIZE_KEYS = ("size_px", "size_py", "margin_px")


class SceneError(RuntimeError):
    """A scene that cannot be made under the redraw rules; the message names it."""


def upscale_for(p_nm, wavelength_nm, n_medium, minimum):
    """The engine's UpscaleFor: optics cells per pixel and axis, raised until the pitch is <= lambda / (4 n)."""
    need = math.ceil(p_nm * 1e-3 / (wavelength_nm * 1e-3 / (4 * max(1.0, n_medium))) - 1e-9)
    return min(8, max(1, minimum, need))


def _force(d, override, used):
    """Replace drawn values by forced ones (after the draws, so the streams stay the same); a list keeps its length."""
    for k in d.keys() & override.keys():
        v = override[k]
        d[k] = [v] * len(d[k]) if isinstance(d[k], list) and not isinstance(v, list) else v
        used.add(k)
    return d


def draw_optics(D, i, caps, cfg, z_off=None):
    """The optics stream: priors, Zernike terms, the screen materials and the texture seed; focus = the median cell's
    mid-height (its radius, plus its height offset z_off when the scene has one: a cell lies on the coverslip) plus
    focus_offset_um. The per-cell draws come last, so only they depend on the cell count."""
    s = cfg["synth"]
    r = seeds.rng(seeds.stage_seed(D, i, "optics"))
    o = {"wavelength_nm": float(r.uniform(*WAVELENGTH_NM)), "na": float(r.uniform(*NA_OBJECTIVE)),
         "condenser_na": float(r.uniform(*NA_CONDENSER)), "n_medium": float(r.uniform(*N_MEDIUM)),
         "focus_offset_um": float(r.uniform(*s["focus_offset_um"]))}
    o["zernike_noll_waves"] = {str(j): float(r.normal(0.0, s["zernike_sigma_waves"])) for j in NOLL_TO_OSA}
    o["debris_dn"], o["debris_mu"] = float(r.uniform(*DEBRIS_DN)), float(r.uniform(*DEBRIS_MU))
    o["texture_seed"] = int(r.integers(0, 2 ** 31))
    o["cell_dn"] = r.uniform(*CELL_DN, len(caps)).tolist()
    o["cell_mu"] = r.uniform(*CELL_MU, len(caps)).tolist()
    o["cell_mid_height_um"] = (float(np.median(caps["r"] if z_off is None else caps["r"] + z_off)) if len(caps)
                               else s["width_um"][0] / 2)
    return o


def draw_camera(D, i, a, cfg):
    """The camera stream at attempt a (a > 0: a redraw after clipping); the stream's seed is webSMLM's noise seed.
    Every value is drawn for both camera types, so the stream does not depend on the type. [synth.stress] shot_scale k
    divides the drawn e- per ADU by k^2 (B = fill x range x gain falls with it, so the mean ADU stays and the shot noise
    grows by k) and the read noise in e- by k^2 / read_scale (read noise in ADU x read_scale); at 1 both are the draws."""
    s, st = cfg["synth"], cfg["synth.stress"]
    seed = seeds.stage_seed(D, i, "camera", a)
    r = seeds.rng(seed)
    return {"type": "scmos" if r.random() < P_SCMOS else "emccd", "bits": 16 if r.random() < P_BITS16 else 12,
            "offset": float(r.uniform(*OFFSET_ADU)), "offset_std": float(r.uniform(*OFFSET_STD_ADU)),
            "prnu_pct": float(r.uniform(*s["prnu_pct"])),
            "read_noise_e": float(r.uniform(*READ_NOISE_E)) * st["read_scale"] / st["shot_scale"] ** 2,
            "gain_e_per_adu": float(r.uniform(*GAIN_E_PER_ADU)) / st["shot_scale"] ** 2,
            "em_gain": float(r.uniform(*EM_GAIN)),
            "qe": QE, "cic": CIC, "fill": float(r.uniform(*s["fill"])), "export8": bool(r.random() < P_EXPORT8),
            "noise_seed": seed}


def _scene_cfg(cfg, override):
    s = {**cfg["synth"], **{k: override[k] for k in SIZE_KEYS if k in override}}
    s.setdefault("size_py", s["size_px"])
    return {**cfg, "synth": s}


def _set_camera(meta, D, i, cfg, override, a):
    used = set()
    meta["camera"] = _force(draw_camera(D, i, a, cfg), override, used)
    meta["seeds"]["camera"] = seeds.stage_seed(D, i, "camera", a)
    meta["attempts"]["camera"] = a
    meta["rejections"] = meta["attempts"]["geometry"] + a
    return used


def draw_scene(D, i, split, cfg, override=None, a_geom=0, a_cam=0):
    """Every drawn value of scene i of dataset D as a JSON-ready meta. override forces drawn values (pixel_nm, a
    size key, or any key of the optics, illumination or camera draws); an unknown key is a ValueError."""
    override = dict(override or {})
    c = _scene_cfg(cfg, override)
    s = c["synth"]
    p_nm, caps, debris, gmeta = geometry.draw_geometry(D, i, c, p_nm=override.get("pixel_nm"), a=a_geom)
    used = {"pixel_nm", *SIZE_KEYS} & override.keys()
    heights = geometry.draw_heights(D, i, a_geom, caps, gmeta["packing"], gmeta["extent_um"][1], gmeta["extent_um"][0], c)
    optics = _force(draw_optics(D, i, caps, c, None if heights is None else heights[0]), override, used)
    optics["focus_um"] = optics["cell_mid_height_um"] + optics["focus_offset_um"]
    meta = {"generator_version": GENERATOR_VERSION, "dataset_seed": D, "split": split, "index": i,
            "seeds": {st: seeds.stage_seed(D, i, st, a_geom if st == "geometry" else 0)
                      for st in ("geometry", "optics", "illumination", "camera", "scale")},
            "attempts": {"geometry": a_geom, "camera": 0}, "rejections": a_geom,
            "pixel_size_nm": p_nm,
            "scene": {"size_px": s["size_px"], "size_py": s["size_py"], "margin_px": s["margin_px"],
                      "bf_quality": s["bf_quality"], "bf_upscale": s["bf_upscale"], "slice_um": s["slice_um"],
                      "label_subsamples": 2 * s["bf_upscale"]},
            "geometry": {**gmeta, "capsules": [list(map(float, row)) for row in caps.tolist()],
                         "debris": np.asarray(debris, float).tolist()},
            "optics": optics,
            "illumination": _force(illum.draw(D, i), override, used)}
    if heights is not None:   # the height keys' own record; absent when both switches are off
        meta["geometry"].update(capsule_z_um=[float(v) for v in heights[0]], height=heights[1],
                                z_top_um=geometry.z_top_um(caps, heights[0]))
    used |= _set_camera(meta, D, i, c, override, a_cam)
    if override.keys() - used:
        raise ValueError(f"override keys {sorted(override.keys() - used)} are not drawn values of a scene")
    return json.loads(json.dumps(meta))   # exactly what meta.json holds (tuples -> lists, keys -> str)


def engine_spec(meta, up):
    """The engine's option set for the scene (isc_scope_options names). The margin given is half an optics cell
    short of margin_px pixels, so the engine's ceil(margin / pitch) lands on margin_px * up cells whatever the
    rounding."""
    s, o, p = meta["scene"], meta["optics"], meta["pixel_size_nm"]
    return {"modality": "BrightField", "size": s["size_px"], "height": s["size_py"], "frames": 1, "pixel-nm": p,
            "na": o["na"], "bf-condenser-na": o["condenser_na"], "bf-wavelength-nm": o["wavelength_nm"],
            "bf-n-medium": o["n_medium"], "z": o["focus_um"], "bf-quality": s["bf_quality"],
            "bf-upscale": s["bf_upscale"], "bf-margin-um": (s["margin_px"] * up - 0.5) * p / 1000 / up,
            "bf-aberrations": 1, "psf-zernike-preset": "None",
            **{f"zern.{NOLL_TO_OSA[int(j)]}": v for j, v in o["zernike_noll_waves"].items()}}


def label_rows(lab):
    """The capsule row (0-based) behind each label that relabel() gives `lab` (a raster of 1-based rows): entry k is
    the row of label k + 1, labels being numbered in order of first appearance in raster order."""
    u, first = np.unique(np.asarray(lab).ravel(), return_index=True)
    keep = u != 0
    return u[keep][np.argsort(first[keep], kind="stable")].astype(np.int64) - 1


def render_optics(meta, ib, rows=False):
    """(T float32 [h, w], labels u16|u32, dist f32, grid) of a drawn scene; with rows=True a fifth item, the capsule
    row behind each label (label_rows(), so a time-lapse can follow a cell from frame to frame)."""
    s, o, p = meta["scene"], meta["optics"], meta["pixel_size_nm"]
    h, w, mg = s["size_py"], s["size_px"], s["margin_px"]
    canvas = (h + 2 * mg, w + 2 * mg)
    caps = geometry.capsules(meta["geometry"]["capsules"])
    debris = np.asarray(meta["geometry"]["debris"], float).reshape(-1, 3)
    g = s["label_subsamples"]
    lab_f, dist_f = raster.rasterise_lattice(caps, canvas, p / 1000, g)
    lab, dist = raster.to_camera(lab_f, dist_f, g)
    crop = np.s_[mg:mg + h, mg:mg + w]
    labels = relabel(lab[crop])[0]
    row_of = label_rows(lab[crop]) if rows else None
    labels = labels.astype(np.uint16 if labels.max(initial=0) <= 0xFFFF else np.uint32)
    up = upscale_for(p, o["wavelength_nm"], o["n_medium"], s["bf_upscale"])
    spec = engine_spec(meta, up)
    gr = ib.grid(spec, upscale=up)
    if (gr["x0"], gr["y0"]) != (mg * up, mg * up):
        raise SceneError(f"the engine put the camera field at cells ({gr['x0']}, {gr['y0']}), not {mg * up}")
    cells = (canvas[0] * up, canvas[1] * up)
    # The label lattice (g per pixel) is the screens' sub-sample lattice (2 per optics cell) when g = 2 up.
    phase, atten, sl = screens.build(caps, debris, cells, p / 1000 / up, s["slice_um"], o, gr,
                                     lab_f if g == 2 * up else None, meta["geometry"].get("capsule_z_um"))
    t = ib.bf(spec, sl["slices"], sl["z_top_um"], sl["object_z_um"], phase, atten)
    grid = {"spec": spec, **gr, **sl, "canvas_cells": list(cells),
            "mapping": "pad: canvas cell (0, 0) = grid cell (0, 0), FFT padding on the high side; camera field at "
                       "grid cells [y0, y0 + h*upscale) x [x0, x0 + w*upscale)"}
    out = (t, labels, dist[crop].astype(np.float32), json.loads(json.dumps(grid)))
    return (*out, row_of) if rows else out


def export8(adu):
    """The processed 8-bit export: [P0.1, P99.9] stretched linearly to 0-255 and rounded (float32 integers)."""
    lo, hi = percentile_linear(adu, list(EXPORT8_PCT))
    return np.round(np.clip((adu - lo) / max(hi - lo, 1e-9), 0, 1) * 255).astype(np.float32)


def camera_lam(t, meta):
    """Expected electrons (photons for an EMCCD) per pixel before the camera's noise: T (1 + a g + b ramp) B."""
    c = meta["camera"]
    return t.astype(np.float64) * illum.field(meta["illumination"], *t.shape) * illum.background_e(c)
def render_camera(t, meta, wb, frame=0):
    """(image float32, clipped fraction): lam_e = T (1 + a g + b ramp) B through webSMLM's camera; the clipped
    fraction counts ADU at 0 or 2^bits - 1 before the 8-bit export. `frame` is the camera's noise stream (0 for a
    still scene; a time-lapse frame t uses 3 + t: same fixed pattern, new shot and read noise)."""
    c = meta["camera"]
    lam = camera_lam(t, meta)
    cam = {"type": c["type"], "bitDepth": c["bits"]}
    if c["type"] == "emccd":
        cam.update(qe=c["qe"], emGain=c["em_gain"], cic=c["cic"])
    adu = wb.camera(lam, c["offset"], c["offset_std"], c["prnu_pct"] / 100, c["gain_e_per_adu"], c["read_noise_e"],
                    c["noise_seed"], cam, frame)
    clipped = float(np.count_nonzero((adu <= 0) | (adu >= 2 ** c["bits"] - 1)) / adu.size)
    return (export8(adu) if c["export8"] else adu.astype(np.float32)), clipped


def _scene(meta, labels, dist, grid, image, clipped):
    meta = {**meta, "grid": grid, "result": {"clipped_frac": clipped, "n_cells": int(labels.max(initial=0))}}
    return {"image": image, "labels": labels, "dist": dist, "meta": meta}


def render_from_meta(meta, wb, ib):
    """The scene from its meta.json alone: {image f32 [h, w], labels u16|u32, dist f32, meta}."""
    t, labels, dist, grid = render_optics(meta, ib)
    return _scene(meta, labels, dist, grid, *render_camera(t, meta, wb))


def draw_settled(D, i, split, cfg, override=None):
    """draw_scene under the geometry redraw rule: an unsettled colony is redrawn at the next attempt index."""
    for a_geom in range(GEOMETRY_REDRAWS + 1):
        meta = draw_scene(D, i, split, cfg, override, a_geom)
        if meta["geometry"]["settled"]:
            return meta
    raise SceneError(f"scene {split}/{i} of dataset seed {D}: its colony is still unsettled after {GEOMETRY_REDRAWS} "
                     "redraws")


# The dense stress test set (design v3 §7.2, gate G1b): every scene a confluent monolayer covering U(0.5, 1) of the
# field, at low camera fill (below the training prior's 0.15), 512 px at 65 nm so a field holds 200-400 cells. Its own
# dataset seed, no default [synth] seed; never used for tuning. Scene i: generate_scene(STRESS_SEED, i, "stress",
# stress_cfg(cfg), wb, ib, STRESS_OVERRIDE), or its drawn meta alone from draw_settled with the same arguments.
STRESS_SEED = 20261217
STRESS_OVERRIDE = {"pixel_nm": 65.0, "size_px": 512}


def stress_cfg(cfg):
    return {**cfg, "synth": {**cfg["synth"], "confluent_p": 1.0, "confluent_cover": [0.5, 1.0], "fill": [0.03, 0.15]},
            "synth.stress": {**cfg["synth.stress"], "p_scattered": 0.0}}


def generate_scene(D, i, split, cfg, wb, ib, override=None):
    """Scene i of dataset D under the redraw rules: {image f32 [h, w], labels u16|u32, dist f32, meta}."""
    name = f"scene {split}/{i} of dataset seed {D}"
    meta = draw_settled(D, i, split, cfg, override)
    t, labels, dist, grid = render_optics(meta, ib)
    c = _scene_cfg(cfg, override or {})
    for a_cam in range(CAMERA_REDRAWS + 1):
        if a_cam:
            _set_camera(meta, D, i, c, dict(override or {}), a_cam)
        image, clipped = render_camera(t, meta, wb)
        if clipped <= cfg["synth"]["max_clip_frac"]:
            return _scene(meta, labels, dist, grid, image, clipped)
    raise SceneError(f"{name}: {clipped:.3%} of the pixels still clip after {CAMERA_REDRAWS} camera redraws")


# --- writing, the worker pool and the command ---------------------------------------------------------------------

def _platform():
    return f"{sys.platform}-{platform.machine()}"


def write_scene(out, split, i, scene):
    """Write a scene into a temp folder, rename it to <out>/<split>/<i> when complete; returns its manifest line."""
    final = Path(out) / split / str(i)
    tmp = final.parent / f".tmp-{i}-{os.getpid()}"
    shutil.rmtree(tmp, ignore_errors=True)
    for k in ("image", "labels", "dist"):
        imageio.write(tmp / f"{k}.tif", scene[k])
    meta = {**scene["meta"], "written_on": {"platform": _platform(), "numpy": np.__version__}}
    paths.atomic_write(tmp / "meta.json", json.dumps(meta, indent=1) + "\n")
    _rename(tmp, final)
    return mf.entry(final, split, i)


RENAME_TRIES, RENAME_WAIT_S = 5, 0.2   # a virus scanner or the indexer can hold a just-written file for a moment


def _rename(tmp, final):
    for k in range(RENAME_TRIES):
        try:
            return os.rename(tmp, final)
        except PermissionError as e:
            if k == RENAME_TRIES - 1:
                raise SceneError(f"cannot rename {tmp} to {final} after {RENAME_TRIES} tries ({e}); another program "
                                 "holds a file in it") from None
            time.sleep(RENAME_WAIT_S)


_W = {}   # per pool worker: its two bridges, or why they did not start


def _close_worker():
    for k in ("ib", "wb"):
        if k in _W:
            _W.pop(k).close()


def _init_worker(module, sha):
    signal.signal(signal.SIGINT, signal.SIG_IGN)   # Ctrl+C is the parent's; it stops the pool
    util.Finalize(None, _close_worker, exitpriority=10)
    try:
        _W["wb"] = Bridge()
        _W["ib"] = IscBridge(module, sha)
    except Exception as e:   # a raising initializer would make the pool restart workers forever
        _close_worker()      # the bridge that did start
        _W["error"] = f"{type(e).__name__}: {e}"


def _job(job):
    out, split, D, i, cfg = job
    if "error" in _W:
        raise SceneError(f"a worker's bridges did not start: {_W['error']}")
    return write_scene(out, split, i, generate_scene(D, i, split, cfg, _W["wb"], _W["ib"]))


def _module(ctx):
    """(module path, pinned sha256): Node and the verified viewer module, else the step fails naming the remedy."""
    if not shutil.which("node"):
        raise SegmodelError("synth", "needs Node.js 20+", "install it from nodejs.org, then rerun.")
    src = registry.require_use(registry.load()["insiliscope-viewer-module"], "generator")
    module = ctx.work.root / src.dest
    if not module.is_file():
        raise SegmodelError("synth", f"the inSiliScope module {module} is missing", "run download first")
    if mf.file_sha256(module) != src.sha256:
        raise SegmodelError("synth", f"{module} does not match the sha256 datasets.toml pins", "rerun download")
    return module, src


def _run_text(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def _header(ctx, digest, module, src, wb, ib):
    m = re.search(r"\b[0-9a-f]{40}\b", src.url)
    lines = module.read_text(encoding="utf-8", errors="replace").splitlines()[:2]
    ping = ib.ping()
    return {"synth_hash": digest, "generator_version": GENERATOR_VERSION,
            "kit_commit": _run_text(["git", "-C", str(KIT), "rev-parse", "HEAD"]),
            "seed": ctx.cfg["synth"]["seed"], "test_seed": ctx.cfg["synth"]["test_seed"],
            "insiliscope": {"commit": m.group(0) if m else "unknown",
                            "version": lines[1].lstrip("/ ").split(", sha256")[0] if len(lines) > 1 else "unknown",
                            "abi": ping["abi"], "world_version": ping["world_version"],
                            "module_sha256": ping["module_sha256"]},
            "websmlm": {k: wb.info[k] for k in ("html_sha256", "build", "sliced_sha256")},
            "node": _run_text(["node", "--version"]), "numpy": np.__version__, "config_text": mf.config_text(ctx.cfg)}


def workers(cfg, n_jobs):
    n = cfg["synth"]["node_workers"]
    n = max(1, (os.cpu_count() or 2) - 1) if n == -1 else max(1, n)
    return max(1, min(n, n_jobs))


def dataset_dir(ctx, module, wb):
    return ctx.work.synth(mf.synth_hash(ctx.cfg, mf.file_sha256(module), wb.info["sliced_sha256"]))


def cmd_synth(ctx):
    """Generate every missing scene of the [synth] dataset (or check N of them with --verify N: returns False)."""
    module, src = _module(ctx)
    with Bridge() as wb, IscBridge(module, src.sha256) as ib:
        out = dataset_dir(ctx, module, wb)
        header = _header(ctx, out.name, module, src, wb, ib)
    if getattr(ctx.args, "verify", None) is not None:
        return verify(ctx, out, ctx.args.verify, module, src.sha256)
    old = mf.read(out / "manifest.json") or {}
    if old:   # a resumed dataset keeps the record of the run that started it; scenes are only appended
        header = {k: old[k] for k in mf.KEYS if k not in ("generation", "scenes")}
    known = {(e["split"], e["index"]): e for e in old.get("scenes", [])}
    for split in mf.SPLITS:
        for p in (out / split).glob(".tmp-*"):   # scenes a stopped run left half written
            shutil.rmtree(p, ignore_errors=True)
    entries, todo = {}, []
    for split, D, i in mf.jobs(ctx.cfg):
        d = out / split / str(i)
        if d.is_dir():
            entries[(split, i)] = known.get((split, i)) or mf.entry(d, split, i)
        else:
            todo.append((str(out), split, D, i, ctx.cfg))
    n, size = workers(ctx.cfg, len(todo)), ctx.cfg["synth"]["size_px"]
    # The rate of the first run that made scenes (also a stopped one) stays the dataset's rate.
    generation = old.get("generation") if (old.get("generation") or {}).get("scenes_per_s") is not None else None

    def save():
        mf.write(out / "manifest.json", {**header, "generation": generation, "scenes": list(entries.values())})

    if todo:
        log.info("synth", f"{len(todo)} of {len(entries) + len(todo)} scenes to make in {out} with {n} workers")
        t0 = last = time.monotonic()
        made = 0
        try:
            with multiprocessing.get_context("spawn").Pool(n, _init_worker, (str(module), src.sha256)) as pool:
                for e in pool.imap_unordered(_job, todo):
                    entries[(e["split"], e["index"])] = e
                    made += 1
                    if time.monotonic() - last > MANIFEST_EVERY_S:
                        last = time.monotonic()
                        save()
                        log.info("synth", f"{made} of {len(todo)} scenes, {made / (last - t0):.2f} scenes/s")
                pool.close()
                pool.join()
        except (SceneError, BridgeError) as e:
            raise SegmodelError("synth", str(e), "rerun synth to continue; complete scenes are kept") from None
        finally:
            dt = time.monotonic() - t0
            if generation is None and made:
                generation = {"scenes_per_s": made / dt, "workers": n, "size_px": size}
            save()
        log.info("synth", f"{made} scenes in {dt:.1f} s: {made / dt:.3f} scenes/s with {n} workers at {size} px")
    if generation is None:   # the manifest that recorded it is gone and nothing was left to make
        generation = {"scenes_per_s": None, "workers": None, "size_px": size}
        log.warn("synth", "the generation rate was lost with the earlier manifest; it is recorded as unknown")
    save()
    try:
        from segmodel import prepare
        image_leakage = prepare.image_leakage
    except (ImportError, AttributeError) as e:
        log.skip("synth", f"the leakage check against the real test sets (prepare.image_leakage unavailable: {e})")
    else:
        report = image_leakage(ctx.work, out)   # raises on a hit; None without a manifest
        check = next((c for c in (report or {}).get("checks", []) if Path(c["synth_dir"]) == out), None)
        if check and check.get("compared"):
            log.info("synth", f"leakage check against {check['n_real']} prepared real test images: clean")
        else:
            log.info("synth", "leakage: not compared (no real sets prepared)")


def verify(ctx, out, n, module, sha):
    """synth --verify N: N scenes spread over the dataset are drawn again and rendered from their meta.json; drawn
    values must match exactly, arrays bit for bit on the platform that wrote them (elsewhere a difference is reported
    with its size, not failed). Returns False (a check: the step's marker is kept)."""
    if n < 1:
        raise SegmodelError("synth", f"--verify {n} checks no scene", "give a count of 1 or more")
    m = mf.read(out / "manifest.json")
    if not m or len(m["scenes"]) != len(mf.jobs(ctx.cfg)):
        raise SegmodelError("synth", f"--verify: the dataset {out} is missing or incomplete", "run synth first")
    picks = [m["scenes"][k] for k in sorted(set(np.linspace(0, len(m["scenes"]) - 1, n).round().astype(int)))]
    seed = {"train": ctx.cfg["synth"]["seed"], "val": ctx.cfg["synth"]["seed"], "test": ctx.cfg["synth"]["test_seed"]}
    elsewhere = []
    with Bridge() as wb, IscBridge(module, sha) as ib:
        for e in picks:
            name, d = f"{e['split']}/{e['index']}", out / e["split"] / str(e["index"])
            stored = json.loads((d / "meta.json").read_text(encoding="utf-8"))
            drawn = draw_scene(seed[e["split"]], e["index"], e["split"], ctx.cfg, None,
                               stored["attempts"]["geometry"], stored["attempts"]["camera"])
            bad = sorted(k for k in drawn if stored.get(k) != drawn[k])
            if bad:
                raise SegmodelError("synth", f"--verify: scene {name} draws different values ({', '.join(bad)})",
                                    "the generator or its inputs changed; regenerate the dataset")
            r = render_from_meta(stored, wb, ib)
            diff = {k: _max_diff(imageio.read(d / f"{k}.tif"), r[k]) for k in ("image", "labels", "dist")}
            diff = {k: v for k, v in diff.items() if v != 0}
            if r["meta"]["grid"] != stored["grid"]:
                diff["grid"] = "differs"
            if not diff:
                continue
            if stored["written_on"]["platform"] == _platform():
                raise SegmodelError("synth", f"--verify: scene {name} renders differently ({diff})",
                                    "the generator, the engine or the camera chain changed; regenerate the dataset")
            elsewhere.append(f"{name} {diff}")
    for line in elsewhere:
        log.warn("synth", f"--verify: written on another platform, differs by {line}")
    log.info("synth", f"--verify: {len(picks) - len(elsewhere)} of {len(picks)} scenes identical")
    return False


def _max_diff(a, b):
    """0 when bit for bit equal; else the largest absolute difference (inf for a shape or dtype change)."""
    if a.shape != b.shape or a.dtype != b.dtype:
        return float("inf")
    if np.array_equal(a, b):
        return 0
    return float(np.abs(a.astype(np.float64) - b.astype(np.float64)).max())
