"""Gap pixels computed after geometry augmentation (spec 13.10)."""
import numpy as np
import torch
import torch.nn.functional as F

from .instance_targets import normalised_edt


def instance_targets(labels):
    """Foreground and per-instance normalised EDT; other cells and thin gaps are background to each EDT."""
    labels = np.asarray(labels)
    if (labels.ndim != 2 or labels.dtype.kind not in "buif" or not labels.size
            or not np.isfinite(labels).all() or np.any(labels < 0)
            or np.any(labels > 2**32 - 1) or np.any(labels != np.floor(labels))):
        raise ValueError("labels must be a finite nonnegative 2D integer partition")
    distance = np.zeros(labels.shape, np.float32)
    for value in np.unique(labels[labels > 0]):
        yy, xx = np.nonzero(labels == value)
        box = np.s_[yy.min():yy.max() + 1, xx.min():xx.max() + 1]
        mask = labels[box] == value
        values = normalised_edt(mask)
        distance[box][mask] = values[mask]
    return (labels > 0).astype(np.float32), distance


def gap_mask(labels):
    """Background with at least two distinct positive labels in a 5 by 5 window.

    Accept [H,W] or [B,H,W]; preserve numpy versus torch and the torch device.
    """
    numpy = isinstance(labels, np.ndarray)
    lab = torch.as_tensor(labels)
    shape = lab.shape
    x = lab.reshape(-1, 1, *shape[-2:]).double()
    hi = F.max_pool2d(x, 5, 1, 2)
    lo = -F.max_pool2d(-torch.where(x > 0, x, torch.inf), 5, 1, 2)
    gap = ((x == 0) & (hi > lo)).reshape(shape)
    return gap.numpy() if numpy else gap
