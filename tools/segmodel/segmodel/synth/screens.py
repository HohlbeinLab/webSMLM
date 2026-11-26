"""Phase and amplitude screens for inSiliScope's brightfield engine (spec 13.9.3 step 3; research-e section 2).

The engine's isc_bf_begin_phase contract: phase[k, y, x] = k0 * dz * dn of slice k (slice 0 the lowest, x fastest),
atten the amplitude factor, ny x nx the grid op's. The canvas (camera field plus margin_px on every side, at the
optics pitch p / up) sits at grid cells [0, cy) x [0, cx); the cells beyond it are the engine's FFT padding and stay
empty (phase 0, amplitude 1), so the camera field starts at cell margin_px * up on both axes, the grid op's x0 / y0.
The engine applies no taper on this path, so the specimen is faded here with the engine's own ramp
(BrightfieldRender.cpp, Update) over the outer half of the margin. The engine measures that ramp from the grid edges
because its world fills the padding; ours ends at the canvas, so it is measured from the canvas edges.
"""
import numpy as np
from scipy import ndimage

from segmodel import seeds
from segmodel.synth import geometry, raster

TEXTURE_AMP = 0.05        # cells: dn * (1 + 0.05 * texture), the texture of unit standard deviation
TEXTURE_SIGMA_UM = 0.2    # its Gaussian filter (the spec leaves the length scale open)


def taper(n, t):
    """The engine's cosine ramp along one axis of n cells: at distance d from the nearer edge,
    0.5 - 0.5 cos(pi (d + 0.5) / t) for d < t, else 1 (t = 0: no taper)."""
    d = np.minimum(np.arange(n), n - 1 - np.arange(n))
    return np.where(d >= t, 1.0, 0.5 - 0.5 * np.cos(np.pi * (d + 0.5) / max(1, t)))


def texture(seed, shape, pitch_um):
    """Gaussian-filtered white noise of unit standard deviation on the optics canvas (the cells' index texture)."""
    g = ndimage.gaussian_filter(seeds.rng(seed).standard_normal(shape), TEXTURE_SIGMA_UM / pitch_um)
    return g / g.std()


def cell_map(lab, values):
    """Per optics cell (2 x 2 sub-samples of the lattice `lab`, ids = capsule row + 1): the mean of values[id - 1]
    over its sub-samples inside a cell, 0 where none is."""
    v = np.r_[0.0, np.asarray(values, float)][lab]
    h, w = lab.shape[0] // 2, lab.shape[1] // 2
    total = v.reshape(h, 2, w, 2).sum((1, 3))
    count = (lab > 0).reshape(h, 2, w, 2).sum((1, 3))
    return total / np.maximum(count, 1)


def build(caps, debris, cells, pitch_um, slice_um, optics, grid, lab=None, z_off=None):
    """(phase, atten) float32 [slices, ny, nx] for the engine, and {slices, z_top_um, dz_um, object_z_um, taper_cells}.

    cells = (cy, cx) canvas cells; grid = the grid op's reply (nx, ny, x0 = the margin in cells). z_off (um, per
    capsule) lifts each cell's axis from its radius r to r + z_off (spatial focus and the raised cluster; None = r).
    Slices of slice_um run from 0 to zTop (geometry.z_top_um: the cells' highest point, max(z_off + 2r)), so the engine
    gets z_top = slices * slice_um (its dz = z_top / slices = slice_um) and object_z = dz / 2. optics holds the
    material draws: per-cell dn and mu (mu the intensity absorption, 1/um; atten = exp(-mu dz f / 2)), the debris' dn
    and mu, the texture seed and the wavelength. lab is the sub-sample lattice at pitch_um / 2
    (raster.rasterise_lattice with g = 2) if the caller has it.
    """
    cy, cx = cells
    f_c, f_d = raster.volume_fractions(caps, debris, cells, pitch_um, slice_um, geometry.z_top_um(caps, z_off), z_off)
    slices, dz = f_c.shape[0], slice_um
    if lab is None:
        lab = raster.rasterise_lattice(caps, cells, pitch_um, 2)[0]
    t = grid["x0"] // 2
    w = taper(cy, t)[:, None] * taper(cx, t)[None, :]
    dn = cell_map(lab, optics["cell_dn"]) * (1 + TEXTURE_AMP * texture(optics["texture_seed"], cells, pitch_um))
    mu = cell_map(lab, optics["cell_mu"])
    k0 = 2 * np.pi / (optics["wavelength_nm"] * 1e-3)
    phase = np.zeros((slices, grid["ny"], grid["nx"]), np.float32)
    atten = np.ones_like(phase)
    phase[:, :cy, :cx] = k0 * dz * w * (f_c * dn + f_d * optics["debris_dn"])
    atten[:, :cy, :cx] = np.exp(-0.5 * dz * w * (f_c * mu + f_d * optics["debris_mu"]))
    return phase, atten, {"slices": slices, "z_top_um": slices * dz, "dz_um": dz, "object_z_um": dz / 2,
                          "taper_cells": t}
