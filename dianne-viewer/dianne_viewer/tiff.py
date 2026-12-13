import io
import os
import threading
import numpy as np
import tifffile
import zarr
from PIL import Image


class PyramidImage:
    """
    Wraps an OME-TIFF zarr pyramid with shape (C, H, W) per level.
    Serves JPEG tile bytes for a given pyramid level / tile coordinate.
    Tile size aligns to zarr chunk size (512) for efficient reads.
    """

    TILE = 512  # must match zarr chunk size

    def __init__(self, path, _zarr_store=None):
        self.path  = str(path)
        store      = _zarr_store if _zarr_store is not None else tifffile.imread(self.path, aszarr=True)
        self._z    = store if isinstance(store, dict) else zarr.open(store, mode='r')  # dict: lazy levels from remoteimg

        arr = self._z["0"] if isinstance(self._z, (zarr.Group, dict)) else self._z
        proper_tile = max(arr.chunks[-2], arr.chunks[-1])
        if proper_tile != self.TILE:
            if getattr(self, 'verbose', False):
                print(f"Warning: zarr chunk size {arr.chunks} does not match expected tile size {self.TILE}. "
                    f"Using tile size {proper_tile} based on zarr chunk size.")
            self.TILE = proper_tile

        self.n_levels = len(self._z)
        self.levels   = {}          # level_idx → {shape, n_tiles_x, n_tiles_y}
        # Detect channel layout: (C, H, W) vs (H, W, C)
        _arr0 = self._z["0"]
        self._channels_last = (_arr0.ndim == 3 and _arr0.shape[2] in (3, 4) and _arr0.shape[0] > 4)
        for i in range(self.n_levels):
            arr = self._z[str(i)]
            if self._channels_last:
                h, w, _ = arr.shape
            else:
                _, h, w = arr.shape
            self.levels[i] = dict(
                shape      = (h, w),
                n_tiles_y  = (h + self.TILE - 1) // self.TILE,
                n_tiles_x  = (w + self.TILE - 1) // self.TILE,
            )

        # downsample factor of each level relative to level 0
        h0, w0 = self.levels[0]['shape']
        for i, meta in self.levels.items():
            h, w = meta['shape']
            meta['downsample'] = h0 / h   # ~= 2**i for power-of-2 pyramids

        # Pre-load thumbnail from sidecar file if present; otherwise compute in background
        self._thumb_ready = threading.Event()
        base = os.path.splitext(self.path)[0]
        self.thumb: bytes | None = None
        for _ext in ('thumbnail.jpeg', 'thumbnail.tiff'):
            _thumb_path = base + _ext
            if os.path.isfile(_thumb_path):
                with open(_thumb_path, 'rb') as _f:
                    _raw = _f.read()
                img = Image.open(io.BytesIO(_raw))
                img.thumbnail((256, 256), resample=Image.LANCZOS)
                buf = io.BytesIO()
                img.save(buf, format='JPEG', quality=85)
                self.thumb = buf.getvalue()
                break

        if self.thumb is not None:
            self._thumb_ready.set()
        else:
            # Compute thumbnail in background so all images build in parallel
            def _build_thumb(self=self):
                try:
                    self.thumb = self.get_level_thumbnail(self.n_levels - 1)
                finally:
                    self._thumb_ready.set()
            threading.Thread(target=_build_thumb, daemon=True, name=f'thumb-{os.path.basename(self.path)}').start()

    # ── public API ────────────────────────────────────────────────────────────

    @property
    def metadata(self):
        """Serialisable dict sent to JS on viewer init."""
        return dict(
            n_levels  = self.n_levels,
            tile_size = self.TILE,
            levels    = {
                i: dict(
                    width      = meta['shape'][1],
                    height     = meta['shape'][0],
                    n_tiles_x  = meta['n_tiles_x'],
                    n_tiles_y  = meta['n_tiles_y'],
                    downsample = meta['downsample'],
                )
                for i, meta in self.levels.items()
            }
        )

    def get_tile(self, level: int, row: int, col: int, quality: int = 85) -> bytes:
        """
        Return JPEG bytes for the tile at (row, col) in the given pyramid level.
        Clamps at image edges so partial border tiles work correctly.
        """
        if level not in self.levels:
            raise ValueError(f"level {level} out of range 0–{self.n_levels-1}")

        meta   = self.levels[level]
        h, w   = meta['shape']
        T      = self.TILE
        arr    = self._z[str(level)]   # shape (C, H, W)

        y0 = row * T;  y1 = min(y0 + T, h)
        x0 = col * T;  x1 = min(x0 + T, w)

        if y0 >= h or x0 >= w:
            return self._blank_tile(y1-y0, x1-x0, quality=quality)

        # read tile data in channel-first or channel-last layout
        if self._channels_last:
            data = arr[y0:y1, x0:x1, :]    # numpy (th, tw, 3) uint8
            rgb  = data
        else:
            data = arr[:, y0:y1, x0:x1]   # numpy (3, th, tw) uint8
            rgb  = np.moveaxis(data, 0, -1)

        # pad to full TILE if border tile (keeps tile size uniform for JS)
        th, tw = rgb.shape[:2]
        if th < T or tw < T:
            canvas      = np.zeros((T, T, 3), dtype=np.uint8)
            canvas[:th, :tw] = rgb
            rgb         = canvas

        return self._to_jpeg(rgb, quality=quality)

    def read_region_rgb(self, x0: int, y0: int, x1: int, y1: int) -> np.ndarray:
        """Level-0 region [y0:y1, x0:x1] as (h, w, 3) uint8 RGB (any RGB-backed format: OME-TIFF, Zarr, DICOM, SVS...)."""
        arr = self._z["0"]
        a = arr[y0:y1, x0:x1, :3] if self._channels_last else np.moveaxis(arr[:3, y0:y1, x0:x1], 0, -1)
        return np.ascontiguousarray(a)

    # ── helpers ───────────────────────────────────────────────────────────────

    def _to_jpeg(self, rgb: np.ndarray, quality: int = 85) -> bytes:
        buf = io.BytesIO()
        Image.fromarray(rgb).save(buf, format='JPEG', quality=quality, **({'subsampling': 0} if quality >= 95 else {}))   # q>=95: full-resolution chroma
        return buf.getvalue()

    def _blank_tile(self, h: int = TILE, w: int = TILE, quality: int = 85) -> bytes:
        return self._to_jpeg(np.zeros((h or self.TILE, w or self.TILE, 3), dtype=np.uint8), quality=quality)

    def get_level_thumbnail(self, level: int, size: int = 256, background=(15, 15, 15), quality: int = 85) -> bytes:
        """
        Render the entire pyramid `level` into a square thumbnail of `size`×`size`.
        Preserves aspect ratio by scaling the level image to fit inside the square
        and centering it on a background canvas.
        Returns JPEG bytes.
        """
        if level not in self.levels:
            raise ValueError(f"level {level} out of range 0–{self.n_levels-1}")

        arr = self._z[str(level)]
        if self._channels_last:
            h, w, _ = arr.shape
            rgb = np.asarray(arr)           # already (H, W, C)
        else:
            _, h, w = arr.shape
            rgb = np.moveaxis(arr, 0, -1)   # (C, H, W) → (H, W, C)

        # Create PIL image
        img = Image.fromarray(rgb)

        # Compute scaled size that fits within `size` preserving aspect
        scale = min(size / float(w), size / float(h)) if (w and h) else 1.0
        new_w = max(1, int(round(w * scale)))
        new_h = max(1, int(round(h * scale)))

        resized = img.resize((new_w, new_h), resample=Image.LANCZOS)

        # Paste onto square background
        canvas = Image.new('RGB', (size, size), color=background)
        off_x = (size - new_w) // 2
        off_y = (size - new_h) // 2
        canvas.paste(resized, (off_x, off_y))

        buf = io.BytesIO()
        canvas.save(buf, format='JPEG', quality=quality)
        return buf.getvalue()
