"""Connector between the viewer and the external (non-DIANNE) `segsubtile` point-prompt segmentation.

Prompt data are looked up next to the sample image: <dir of image>/features/seg-subtile-1-ctranspath_prompt.npz
"""
import os
import sys
import threading
from functools import lru_cache

import numpy as np

_LIB_DIR = '/projects/activities/komp-histopath/USERS/domans/lib/'
_NPZ = os.path.join('features', 'seg-subtile-1-ctranspath_prompt.npz')
_MIN_CELL_PX, _MAX_CELLS = 16, 150_000   # heatmap resolution floor (image px) and size cap
_lock = threading.Lock()                 # one computation at a time (memory heavy)


def _segsubtile():
    if _LIB_DIR not in sys.path:
        sys.path.append(_LIB_DIR)
    import segsubtile
    return segsubtile


@lru_cache(maxsize=4)
def _cached(path, mtime):   # mtime in the key: a regenerated .npz is reloaded
    return _segsubtile().load_prompt_data(path)


def load(image):
    """(xy, W, fshape) for a viewer image object; raises if unavailable or made for a different image."""
    if image is None:
        raise ValueError('sample is not loaded')
    path = os.path.join(os.path.dirname(str(image.path)), _NPZ)
    data = _cached(path, os.path.getmtime(path))
    level0 = image.metadata['levels'][0]
    if tuple(data[2]) != (level0['height'], level0['width']):
        raise ValueError(f'prompt data shape {data[2]} does not match the image')
    return data


def _heatmap(mask, extent):
    """Block-average the selected (== 0) pixels of a prompt mask into square heatmap cells."""
    sel = mask == 0
    n = np.count_nonzero(sel)
    if not n:
        return {'xi': [], 'yi': [], 'pi': [], 'delta': 1}
    ds = extent[1] / mask.shape[1]
    b = max(1, int(np.ceil(_MIN_CELL_PX / ds)), int(np.ceil(np.sqrt(n / _MAX_CELLS))))
    rows, cols = np.flatnonzero(sel.any(1)), np.flatnonzero(sel.any(0))
    i0, j0 = rows[0] // b * b, cols[0] // b * b
    crop = sel[i0:rows[-1] + 1, j0:cols[-1] + 1]
    crop = np.pad(crop, [(0, -s % b) for s in crop.shape])
    cov = crop.reshape(crop.shape[0] // b, b, crop.shape[1] // b, b).sum((1, 3))
    i, j = np.nonzero(cov * 2 >= b * b)
    return {'xi': ((j0 + (j + .5) * b) * ds).tolist(), 'yi': ((i0 + (i + .5) * b) * ds).tolist(),
            'pi': [1.0] * len(i), 'delta': float(b * ds)}


def run(image, points, neg_points=(), alpha=0.1, max_frac=0.25, connected=True, scale=2):
    """Compute the prompted mask and return it as heatmap points {xi, yi, pi, delta}."""
    pts, neg = (np.asarray(p, float).reshape(-1, 2) for p in (points, neg_points))
    alpha, max_frac, scale = float(alpha), float(max_frac), int(scale)
    if not (len(pts) and len(pts) + len(neg) <= 500 and np.isfinite(pts).all() and np.isfinite(neg).all()):
        raise ValueError('need 1-500 finite points, at least one positive')
    if not (0 < alpha < 1 and 0 < max_frac <= 1 and 1 <= scale <= 8):
        raise ValueError('parameter out of range: 0 < alpha < 1, 0 < max_frac <= 1, 1 <= SCALE <= 8')
    with _lock:
        xy, W, fshape = load(image)
        mask, extent = _segsubtile().prompt_mask(xy, W, fshape, pts, neg_points=neg, alpha=alpha,
                                                 max_frac=max_frac, connected=bool(connected), SCALE=scale)
        return _heatmap(mask, extent)
