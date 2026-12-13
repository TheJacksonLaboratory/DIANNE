"""Temporary ROI feature cache: crop a level-0 box, resize to a target mpp, tile it and extract CTransPath subtile features.

Output mirrors a slide's ``features/`` directory (``false-1-ctranspath_features.tsv.gz`` + ``1-ctranspath_features.parquet``)
but with tile centres expressed in *level-0 slide pixels*, so existing contours/strokes and the inference overlay line up unchanged.
"""
import json
import os
import re

import numpy as np
import pandas as pd

MAX_ROI_PX = 5000        # max frame side, level-0 pixels
MAX_RESIZED_PX = 8000    # max side of the resized (target-mpp) ROI image
HARD_MAX_PX = 20000      # absolute ceiling for both, whatever the client asks for (memory safety)
MIN_TILE_PX = 32         # min tile side at target mpp
_GRID, _FEAT, _META = 'features/false-1-ctranspath_features.tsv.gz', 'features/1-ctranspath_features.parquet', 'roi.json'


def roiDir(annotations_dir, sample, user):
    f = lambda v: re.sub(r'[^A-Za-z0-9_.-]+', '_', str(v)) or 'unknown'
    return os.path.join(annotations_dir, f'.{f(sample)}.{f(user)}.roi')


def minTargetMpp(w0, h0, in_mpp, max_resized=MAX_RESIZED_PX):
    """Smallest target mpp keeping the resized ROI within max_resized px per side."""
    return max(w0, h0) * in_mpp / max_resized


def roiStatus(d):
    """Meta dict if a complete ROI cache exists in ``d``, else None."""
    try:
        if all(os.path.isfile(os.path.join(d, p)) for p in (_GRID, _FEAT)):
            with open(os.path.join(d, _META)) as f:
                return json.load(f)
    except Exception:
        pass
    return None


def roiClear(d):
    """Remove the cache's own known files (and the then-empty dirs); nothing else is touched."""
    for p in (_GRID, _FEAT, _META):
        try:
            os.remove(os.path.join(d, p))
        except OSError:
            pass
    for p in (os.path.join(d, 'features'), d):
        try:
            os.rmdir(p)
        except OSError:
            pass


class _ArraySlide:
    """Minimal openslide-like wrapper (read_region at level 0) over an in-memory RGB array, white outside it."""
    def __init__(self, arr):
        self.arr = arr

    def read_region(self, loc, level, size):
        from PIL import Image
        x, y = loc
        w, h = size
        out = np.full((h, w, 3), 255, np.uint8)
        x0, y0, x1, y1 = max(x, 0), max(y, 0), min(x + w, self.arr.shape[1]), min(y + h, self.arr.shape[0])
        if x1 > x0 and y1 > y0:
            out[y0 - y:y1 - y, x0 - x:x1 - x] = self.arr[y0:y1, x0:x1]
        return Image.fromarray(out)


def computeROI(img_path, out_dir, box, tile_px, in_mpp, target_mpp, progress_cb=None, cancel_event=None,
               num_workers=16, batch_size=256, image=None, max_px=None, max_resized=None):
    """Crop ``box`` = (x0, y0, x1, y1) level-0 px from ``img_path``, resize to ``target_mpp``, tile at ``tile_px`` px and
    extract CTransPath subtile features into ``out_dir``. ``image``: the viewer's image object (``read_region_rgb``; any
    format) is preferred over opening ``img_path`` with openslide. Returns the meta dict (also saved as roi.json)."""
    import openslide
    from PIL import Image
    from .ctranspath import extract

    max_px, max_resized = (min(int(v or d), HARD_MAX_PX) for v, d in ((max_px, MAX_ROI_PX), (max_resized, MAX_RESIZED_PX)))
    in_mpp, target_mpp, tile_px = float(in_mpp), float(target_mpp), float(tile_px)
    if min(in_mpp, target_mpp, tile_px) <= 0:
        raise ValueError('tile size and mpp values must be positive')
    if image is not None and hasattr(image, 'read_region_rgb'):
        H, W = image.levels[0]['shape']
    else:
        slide = openslide.open_slide(img_path)
        W, H = slide.dimensions
    x0, y0 = max(int(round(box[0])), 0), max(int(round(box[1])), 0)
    x1, y1 = min(int(round(box[2])), W), min(int(round(box[3])), H)
    w0, h0 = x1 - x0, y1 - y0
    if w0 < 16 or h0 < 16:
        raise ValueError('ROI frame is too small')
    if max(w0, h0) > max_px:
        raise ValueError(f'ROI frame is larger than {max_px} px; shrink it')
    tmin = minTargetMpp(w0, h0, in_mpp, max_resized)
    if target_mpp < tmin * 0.999:
        raise ValueError(f'Target mpp {target_mpp:g} is too small for this frame (min {tmin:.4f}); '
                         f'to reduce target mpp, shrink the frame')
    scale = in_mpp / target_mpp
    rw, rh = max(1, int(round(w0 * scale))), max(1, int(round(h0 * scale)))
    tp = int(round(tile_px))
    tile_um = tp * target_mpp
    if tp < MIN_TILE_PX:
        raise ValueError(f'Tile is only {tp} px (min {MIN_TILE_PX}); increase tile size')
    if tp > min(rw, rh):
        raise ValueError(f'Tile ({tp} px) is larger than the resized frame ({rw}x{rh}); shrink the tile or enlarge the frame')

    if progress_cb:
        progress_cb('roi_reading', 'Reading and resizing ROI…', fraction=0.0)
    img = Image.fromarray(image.read_region_rgb(x0, y0, x1, y1)) if image is not None and hasattr(image, 'read_region_rgb') \
        else slide.read_region((x0, y0), 0, (w0, h0)).convert('RGB')
    if (rw, rh) != (w0, h0):
        img = img.resize((rw, rh), Image.LANCZOS if scale < 1 else Image.BICUBIC)
    nr, nc = -(-rh // tp), -(-rw // tp)
    arr = np.full((nr * tp, nc * tp, 3), 255, np.uint8)   # white-pad the ragged right/bottom edge
    arr[:rh, :rw] = np.asarray(img)
    del img

    rr, cc = np.divmod(np.arange(nr * nc), nc)
    f0 = target_mpp / in_mpp   # resized px -> level-0 px
    ts0 = tp * f0              # tile side in level-0 px
    grid = pd.DataFrame({'array_row': rr, 'array_col': cc,
                         'pxl_row_in_wsi': y0 + (rr + 0.5) * tp * f0,
                         'pxl_col_in_wsi': x0 + (cc + 0.5) * tp * f0})
    pos = pd.DataFrame({'pxl_row_in_wsi': (rr + 0.5) * tp, 'pxl_col_in_wsi': (cc + 0.5) * tp})   # resized-image coords

    def _cb(done, total):
        if progress_cb:
            progress_cb('computing_features', f'Computing ROI features… {done}/{total}', fraction=done / total if total else None)

    df = extract(pos, None, ts=tp, num_workers=num_workers, batch_size=batch_size, progress_cb=_cb,
                 cancel_event=cancel_event, slide=_ArraySlide(arr))

    old_umask = os.umask(0)
    try:
        os.makedirs(os.path.join(out_dir, 'features'), mode=0o775, exist_ok=True)
    finally:
        os.umask(old_umask)
    meta = dict(box=[x0, y0, x1, y1], tile_um=tile_um, tile_px=tp, in_mpp=in_mpp, target_mpp=target_mpp, ts0=ts0,
                n_tiles=int(nr * nc), resized=[rw, rh], grid=[int(nr), int(nc)])
    for rel, write in ((_GRID, lambda p: grid.to_csv(p, compression='gzip')), (_FEAT, df.to_parquet),
                       (_META, lambda p: json.dump(meta, open(p, 'w')))):
        p, tmp = os.path.join(out_dir, rel), os.path.join(out_dir, rel) + f'.{os.getpid()}.part'
        write(tmp)
        os.chmod(tmp, 0o664)
        os.replace(tmp, p)
    return meta
