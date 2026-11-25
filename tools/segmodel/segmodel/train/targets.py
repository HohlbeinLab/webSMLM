"""Gap pixels computed after geometry augmentation (spec 13.10)."""
import numpy as np
import torch
import torch.nn.functional as F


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
