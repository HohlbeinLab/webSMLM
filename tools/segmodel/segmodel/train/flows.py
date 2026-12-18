"""Cellpose flow targets (Stringer et al. 2021, Nature Methods 18:100; Cellpose is BSD-3-Clause), a port of
`dynamics.masks_to_flows_gpu` of the pinned release 4.2.1.1, the one implementation that release has (it runs on any
device). Heat diffuses from each instance's centre; the flow is the normalised central-difference gradient of the
instance's own heat, so it points at its centre. Channel 0 = dy (rows, down), channel 1 = dx.
The gradient reads only the own instance (a neighbour in another instance or the background counts 0), as the
Cellpose paper and 1.x define it; 4.2.1.1 reads the touching instance's heat at a contact, which points about a third
of the contact pixels of a dense colony into the neighbour (spec 5.1, gate G1b). Everything else is 4.2.1.1's. What
was read and the measurements: docs/superpowers/notes/cellpose-flows-verification.md (gate G1a compares the pixels
away from contacts with Cellpose)."""
# Ported from Cellpose (github.com/MouseLand/cellpose, dynamics.py of release 4.2.1.1):
# Copyright © 2020, 2025 Howard Hughes Medical Institute, authored by Carsen Stringer, Michael Rariden and Marius
# Pachitariu. Redistribution and use in source and binary forms, with or without modification, are permitted provided
# that the following conditions are met: Redistributions of source code must retain the above copyright notice, this
# list of conditions and the following disclaimer. Redistributions in binary form must reproduce the above copyright
# notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided
# with the distribution. Neither the name of HHMI nor the names of its contributors may be used to endorse or promote
# products derived from this software without specific prior written permission.
# THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
# INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
# DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
# SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
# SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
# WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
# OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
import numpy as np
import torch

FLOW_TARGET_SCALE = 5.0  # the network's flow target is 5x the unit flow (Cellpose train._loss_fn_seg)

# Cellpose's neighbour order: self, up, down, left, right, diagonals; the gradient reads 2 - 1 (dy) and 4 - 3 (dx)
_NEIGHBOURS = ((0, 0), (-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1))
# flows_batch's order: neighbour k + 4 is opposite k (k = 1..4: up, up-left, left, up-right), so one slice adds the
# four pairs; the gradient reads 5 - 1 (dy) and 7 - 3 (dx)
_PAIRED = ((0, 0), (-1, 0), (-1, -1), (0, -1), (-1, 1), (1, 0), (1, 1), (0, 1), (1, -1))


def mask_centre(ys, xs):
    """The instance pixel nearest (squared distance) the mean of its coordinates, the mean rounded half-to-even in
    bounding-box coordinates (Cellpose `center_of_mass`); first in the given order (raster order) on ties."""
    ys, xs = np.asarray(ys, np.int64), np.asarray(xs, np.int64)
    y0, x0 = ys.min(), xs.min()
    ym = y0 + int(np.round((ys - y0).sum() / len(ys)))
    xm = x0 + int(np.round((xs - x0).sum() / len(xs)))
    i = int(np.argmin((ys - ym) ** 2 + (xs - xm) ** 2))
    return int(ys[i]), int(xs[i])


def diffusion_iterations(ys, xs):
    """The instance's own count: twice its bounding-box height + width + 2 (Cellpose `get_centers`)."""
    return int(2 * (np.ptp(np.asarray(ys, np.int64)) + 1 + np.ptp(np.asarray(xs, np.int64)) + 1 + 2))


def masks_to_flows_ref(labels):
    """`labels` [H, W], 0 = background, any other value one instance (ids need not be consecutive). Returns [2, H, W]
    float32 unit flows, 0 outside instances and where the gradient vanishes. As in Cellpose, one diffusion runs over
    the whole image for the largest `diffusion_iterations` of its instances; both the 3x3 average and the gradient read
    only the own instance's heat."""
    labels = np.asarray(labels)
    out = np.zeros((2,) + labels.shape, np.float32)
    pad = np.pad(labels, 1)  # every instance pixel has all 8 neighbours
    y, x = np.nonzero(pad)
    if len(y) == 0:
        return out
    lab = pad[y, x]
    w = pad.shape[1]
    nb = np.stack([(y + dy) * w + (x + dx) for dy, dx in _NEIGHBOURS])
    same = pad.ravel()[nb] == lab  # a neighbour outside the instance counts 0 ("leaky" boundary)
    centres, n_iter = [], 0
    for v in np.unique(lab):
        sel = lab == v
        cy, cx = mask_centre(y[sel], x[sel])
        centres.append(cy * w + cx)
        n_iter = max(n_iter, diffusion_iterations(y[sel], x[sel]))
    T = np.zeros(pad.size)
    for _ in range(n_iter):
        T[centres] += 1.0
        t = T[nb] * same  # Jacobi: the right side is the previous iteration's T
        # opposite neighbours summed in pairs, so T keeps the instance's mirror symmetries exactly and a gradient that
        # vanishes in exact arithmetic (a symmetric instance's centre) is 0, not a float-rounding direction
        T[nb[0]] = (t[0] + (((t[1] + t[2]) + (t[3] + t[4])) + ((t[5] + t[8]) + (t[6] + t[7])))) / 9.0
    g = T[nb[1:5]] * same[1:5]  # the own heat of up, down, left, right: another instance counts 0 here too
    dy = g[1] - g[0]
    dx = g[3] - g[2]
    norm = 1e-60 + np.sqrt(dy ** 2 + dx ** 2)
    out[0, y - 1, x - 1] = dy / norm
    out[1, y - 1, x - 1] = dx / norm
    return out


def flows_batch(labels):
    """`masks_to_flows_ref` of every image of `labels` [B, H, W] (any integer dtype, any torch device; ids per image)
    at once: [B, 2, H, W] float32 on the same device. float64 throughout with the reference's rounding and summation
    order, so equal to it bit for bit; one diffusion over the instance pixels of the whole batch, each image stopping
    at its own iteration count."""
    B, H, W = labels.shape
    dev = labels.device
    out = torch.zeros(B, 2, H, W, dtype=torch.float32, device=dev)
    b, y, x = torch.nonzero(labels).unbind(1)  # int64, raster order (the centre's tie order)
    if len(b) == 0:
        return out
    lab = labels[b, y, x].long()
    inst, inv = torch.unique(torch.stack([b, lab], 1), dim=0, return_inverse=True)  # instance = (image, id)

    def per_inst(v, how):
        return torch.zeros(len(inst), dtype=v.dtype, device=dev).scatter_reduce(0, inv, v, how, include_self=False)

    y0, x0 = per_inst(y, "amin"), per_inst(x, "amin")
    cnt = torch.bincount(inv, minlength=len(inst)).double()
    # mask_centre: the mean rounded half-to-even (torch.round) in bounding-box coordinates, then the nearest pixel
    ym = y0 + torch.round(per_inst(y - y0[inv], "sum").double() / cnt).long()
    xm = x0 + torch.round(per_inst(x - x0[inv], "sum").double() / cnt).long()
    d2 = (y - ym[inv]) ** 2 + (x - xm[inv]) ** 2
    rank = torch.arange(len(b), device=dev)
    centre = per_inst(torch.where(d2 == per_inst(d2, "amin")[inv], rank, len(b)), "amin")
    ext = 2 * ((per_inst(y, "amax") - y0 + 1) + (per_inst(x, "amax") - x0 + 1) + 2)  # diffusion_iterations
    n_img = torch.zeros(B, dtype=torch.long, device=dev).scatter_reduce(0, inst[:, 0], ext, "amax")
    n_px, n_centre = n_img[b], n_img[inst[:, 0]]

    Wp = W + 2  # 1-px zero frame: every instance pixel has all 8 neighbours, none from another image
    p = (b * (H + 2) + y + 1) * Wp + x + 1
    nb = p + torch.tensor([dy * Wp + dx for dy, dx in _PAIRED], device=dev)[:, None]  # [9, N]
    pad = torch.zeros(B, H + 2, Wp, dtype=torch.long, device=dev)
    pad[:, 1:-1, 1:-1] = labels
    nb_same = torch.where(pad.view(-1)[nb] == lab, nb, 0)  # a neighbour outside the instance reads cell 0 (frame): 0
    centres = p[centre]
    nine = torch.tensor(9.0, dtype=torch.float64, device=dev)  # on CUDA, x / a CPU scalar is x * (1/9), 1 ulp off
    T = torch.zeros(pad.numel(), dtype=torch.float64, device=dev)
    for t in range(int(n_img.max())):  # an image past its count adds no heat and keeps its T
        T[centres] += n_centre > t
        v = T[nb_same]
        s = v[1:5] + v[5:]  # up+down, ul+dr, left+right, ur+dl
        s = s[:2] + s[2:]   # the reference's ((up+down) + (left+right)), ((ul+dr) + (ur+dl))
        T[p] = torch.where(n_px > t, (v[0] + (s[0] + s[1])) / nine, v[0])
    v = T[nb_same]  # the gradient reads the own instance's heat (another instance or the background: cell 0, 0)
    dy, dx = v[5] - v[1], v[7] - v[3]
    norm = 1e-60 + torch.sqrt(dy * dy + dx * dx)
    out[b, 0, y, x] = (dy / norm).float()
    out[b, 1, y, x] = (dx / norm).float()
    return out
