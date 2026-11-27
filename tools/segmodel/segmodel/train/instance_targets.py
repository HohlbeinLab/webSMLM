"""Per-instance Euclidean distance normalisation shared by raster and real masks."""
import numpy as np
from scipy import ndimage


def normalised_edt(mask):
    """Distance to non-instance pixels, max-normalised, float32; outside the grid is background."""
    mask = np.asarray(mask, bool)
    if mask.ndim != 2:
        raise ValueError("an instance must be a 2D mask")
    if not mask.any():
        return np.zeros(mask.shape, np.float32)
    border = mask[0].any() or mask[-1].any() or mask[:, 0].any() or mask[:, -1].any()
    distance = ndimage.distance_transform_edt(np.pad(mask, 1) if border else mask)
    if border:
        distance = distance[1:-1, 1:-1]
    return (distance / distance.max()).astype(np.float32)
