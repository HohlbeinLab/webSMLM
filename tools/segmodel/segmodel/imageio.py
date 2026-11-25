"""TIFF I/O of the kit (tifffile): every write goes through paths.atomic_write (temp file, then os.replace)."""
import io

import numpy as np
import tifffile

from . import paths


def write(path, array):
    """One 2D array as a TIFF of its own dtype; returns the path."""
    buf = io.BytesIO()
    tifffile.imwrite(buf, np.ascontiguousarray(array))
    return paths.atomic_write(path, buf.getvalue())


def read(path):
    return tifffile.imread(path)
