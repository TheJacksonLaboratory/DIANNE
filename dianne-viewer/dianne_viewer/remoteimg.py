"""RGB pyramids from generic TIFF (SVS / NDPI / plain pyramidal), DICOM-WSI (DICOMweb), GDC slides (tile API) and OME-Zarr v3 (OMERO / NGFF), served through PyramidImage.

Paths:  "DICOM:/{study_uid}/{series_uid}"   (server: env DIANNE_DICOMWEB_URL, default NCI IDC proxy)
        "ZARR:/https://host/x.zarr/0"      (URL or local path of one multiscale image group)
        "GDC:/{file_id}"                (open-access slide, read tile by tile from api.gdc.cancer.gov)
Optional deps (imported lazily): wsidicom + dicomweb-client (DICOM), tensorstore (ZARR), requests (GDC).
"""
import io
import json
import math
import os
import re
import warnings
import numpy as np
from concurrent.futures import ThreadPoolExecutor
from PIL import Image
from .tiff import PyramidImage

DICOMWEB_URL = "https://proxy.imaging.datacommons.cancer.gov/current/viewer-only-no-downloads-see-tinyurl-dot-com-slash-3j3d9jyp/dicomWeb"

warnings.filterwarnings('ignore', message='No bulk data URI handler', category=UserWarning)  # harmless pydicom notice


def split_prefix(path):
    """Return ('ZARR'|'DICOM'|'GDC', rest) if *path* carries a source prefix, else (None, path)."""
    p = str(path)
    for pre in ('ZARR', 'DICOM', 'GDC'):
        if p[:len(pre) + 1].upper() == pre + ':':
            rest = p[len(pre) + 1:]
            if pre == 'ZARR' and rest.lstrip('/').lower().startswith(('http://', 'https://')):
                rest = rest.lstrip('/')   # "ZARR:/https://…" -> "https://…"; local paths keep their leading '/'
            return pre, rest
    return None, p


def is_dicom_dir(path):
    """True for a local directory holding .dcm files (or a DICOMDIR index file)."""
    p = str(path)
    if not os.path.isdir(p):
        return False
    with os.scandir(p) as it:
        return any(e.name.lower().endswith('.dcm') or e.name == 'DICOMDIR' for e in it)


def source_info(img):
    """{'format', 'storage'} badges for the sample ribbon: storage is 'cloud' for DICOMweb or any URL (http, s3, gs, ...), else 'disk'."""
    p, n = str(img.path), type(img).__name__
    if n == 'DicomImage':
        return {'format': 'DICOM', 'storage': 'disk' if os.path.isdir(p) else 'cloud'}
    if n == 'OmeZarrImage':
        return {'format': 'Zarr', 'storage': 'cloud' if re.match(r'(?i)zarr:/*[a-z][a-z0-9+.-]*://', p) else 'disk'}
    if n == 'GdcImage':
        return {'format': 'SVS', 'storage': 'cloud'}
    ext = os.path.splitext(p.split('?')[0].lower())[1]
    fmt = ('SVS' if ext == '.svs' else 'NDPI' if ext == '.ndpi' else 'TIFF') if n == 'GenericTiffImage' else 'OME-TIFF'
    return {'format': fmt, 'storage': 'cloud' if re.match(r'(?i)(?!file:)[a-z][a-z0-9+.-]*://', p) else 'disk'}


class _Level:
    """Lazy (H, W, 3) uint8 array: slicing triggers a region read via reader(y0, y1, x0, x1)."""
    dtype = np.dtype('uint8')
    ndim = 3

    def __init__(self, h, w, reader, tile):
        self.shape, self.chunks, self._read = (h, w, 3), (tile, tile, 3), reader

    def __getitem__(self, key):
        if not isinstance(key, tuple):
            key = (key,)
        key = (tuple(key) + (slice(None),) * 3)[:3]
        (y0, y1, _), (x0, x1, _) = (k.indices(n) for k, n in zip(key[:2], self.shape[:2]))
        return self._read(y0, y1, x0, x1)[:, :, key[2]]

    def __array__(self, dtype=None, copy=None):
        a = self[:]
        return a if dtype is None else a.astype(dtype)


class _LazyRGBImage(PyramidImage):
    def __init__(self, path, sizes, readers):
        z = {str(i): _Level(h, w, r, self.TILE) for i, ((w, h), r) in enumerate(zip(sizes, readers))}
        super().__init__(path, _zarr_store=z)


class DicomImage(_LazyRGBImage):
    def __init__(self, path):
        from wsidicom import WsiDicom
        if os.path.isdir(str(path)):   # local folder of .dcm files
            name, self.slide = str(path), WsiDicom.open(str(path))
        else:
            from wsidicom import WsiDicomWebClient
            from dicomweb_client.api import DICOMwebClient
            parts = [s for s in str(path).strip('/').split('/') if s]
            if len(parts) != 2:
                raise ValueError(f"DICOM path must be 'DICOM:/<study_uid>/<series_uid>' or a local directory, got {path!r}")
            client = WsiDicomWebClient(DICOMwebClient(os.environ.get('DIANNE_DICOMWEB_URL', DICOMWEB_URL)))
            name, self.slide = f'DICOM:/{parts[0]}/{parts[1]}', WsiDicom.open_web(client, *parts)
        lvls = list(self.slide.levels)
        def mk(lvl):
            def read(y0, y1, x0, x1):
                if y1 <= y0 or x1 <= x0:
                    return np.zeros((max(y1 - y0, 0), max(x1 - x0, 0), 3), np.uint8)
                a = self.slide.read_region((x0, y0), lvl.level, (x1 - x0, y1 - y0))  # x, y in this level's pixels
                return np.asarray(a.convert('RGB'))
            return read
        super().__init__(name, [(l.size.width, l.size.height) for l in lvls], [mk(l) for l in lvls])


class OmeZarrImage(_LazyRGBImage):
    def __init__(self, path):
        import tensorstore as ts
        base = str(path).rstrip('/')
        if not base.lower().startswith(('http://', 'https://')):
            base = re.sub(r'/{2,}', '/', os.path.abspath(os.path.expanduser(base)))   # tensorstore rejects '//' (e.g. from 'ZARR://abs/path')
        kv = ({'driver': 'http', 'base_url': base} if base.lower().startswith(('http://', 'https://'))
              else {'driver': 'file', 'path': base + '/'})
        res = ts.KvStore.open({**kv, **({'base_url': base + '/'} if kv['driver'] == 'http' else {})}).result().read('zarr.json').result()
        if res.state != 'value':
            raise ValueError(f'{base}/zarr.json not found (only OME-Zarr v3 image groups are supported)')
        ms = json.loads(bytes(res.value))['attributes']['ome']['multiscales'][0]
        axes = [a['name'] for a in ms['axes']]
        if not {'c', 'y', 'x'} <= set(axes):
            raise ValueError(f'OME-Zarr axes {axes} lack c/y/x')
        arrs = [ts.open({'driver': 'zarr3', 'kvstore': {**kv, **({'base_url': f"{base}/{d['path']}"} if kv['driver'] == 'http'
                                                              else {'path': f"{base}/{d['path']}/"})}}).result() for d in ms['datasets']]
        ci, yi, xi = axes.index('c'), axes.index('y'), axes.index('x')
        if arrs[0].shape[ci] != 3 or arrs[0].dtype.numpy_dtype != np.uint8:
            raise ValueError(f'only 3-channel uint8 RGB OME-Zarr is supported (shape {arrs[0].shape}, dtype {arrs[0].dtype})')
        def mk(arr):
            def read(y0, y1, x0, x1):
                idx = [0] * len(axes)   # t, z (and anything else) fixed at 0
                idx[ci], idx[yi], idx[xi] = slice(0, 3), slice(y0, y1), slice(x0, x1)
                sub = arr[tuple(idx)].read().result()
                rest = [a for a in axes if a in ('c', 'y', 'x')]   # remaining axes keep file order
                return np.ascontiguousarray(np.transpose(sub, [rest.index('y'), rest.index('x'), rest.index('c')]))
            return read
        super().__init__('ZARR:' + base, [(a.shape[xi], a.shape[yi]) for a in arrs], [mk(a) for a in arrs])


class GdcImage(_LazyRGBImage):
    """GDC slide via the Deep Zoom style tile API: only the tiles in view are downloaded."""
    API = 'https://api.gdc.cancer.gov/tile'

    def __init__(self, path):
        import requests
        from requests.adapters import HTTPAdapter
        from urllib3.util.retry import Retry
        fid = str(path).strip('/')
        if not re.fullmatch(r'[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', fid):
            raise ValueError(f"GDC path must be 'GDC:/<file_id>' (a UUID), got {path!r}")
        self._ses = requests.Session()   # retries also cover connection resets
        self._ses.mount('https://', HTTPAdapter(pool_maxsize=16, max_retries=Retry(
            total=5, backoff_factor=0.5, status_forcelist=(429, 500, 502, 503, 504))))
        self._pool = ThreadPoolExecutor(8)
        m = self._get(f'metadata/{fid}').json()
        W, H, T, O = (int(m[k]) for k in ('Width', 'Height', 'TileSize', 'Overlap'))
        top = math.ceil(math.log2(max(W, H)))   # Deep Zoom level of full resolution
        sizes, readers = [], []
        for k in range(top + 1):
            w, h = math.ceil(W / 2**k), math.ceil(H / 2**k)
            sizes.append((w, h))
            readers.append(self._reader(fid, top - k, w, h, T, O))
            if max(w, h) <= 2 * self.TILE:
                break
        super().__init__('GDC:/' + fid, sizes, readers)

    def _get(self, url, **params):
        res = self._ses.get(f'{self.API}/{url}', params=params, timeout=60)
        res.raise_for_status()
        return res

    def _reader(self, fid, level, w, h, T, O):
        def tile(cr):
            c, r = cr
            a = np.asarray(Image.open(io.BytesIO(self._get(fid, level=level, x=c, y=r).content)).convert('RGB'))
            top, left = O if r else 0, O if c else 0   # drop the overlap with the previous tiles
            return a[top:top + min(T, h - r * T), left:left + min(T, w - c * T)]

        def read(y0, y1, x0, x1):
            out = np.full((max(y1 - y0, 0), max(x1 - x0, 0), 3), 255, np.uint8)
            if not out.size:
                return out
            jobs = [(c, r) for r in range(y0 // T, (y1 - 1) // T + 1) for c in range(x0 // T, (x1 - 1) // T + 1)]
            for (c, r), a in zip(jobs, self._pool.map(tile, jobs)):
                ys, xs = max(y0, r * T), max(x0, c * T)
                part = a[ys - r * T:y1 - r * T, xs - c * T:x1 - c * T]
                out[ys - y0:ys - y0 + part.shape[0], xs - x0:xs - x0 + part.shape[1]] = part
            return out
        return read


def is_generic_rgb_tiff(tif):
    """True for a non-OME TIFF whose first series is interleaved RGB(A) (SVS, NDPI, plain pyramidal)."""
    if tif.is_ome or not tif.series:
        return False
    lv = tif.series[0].levels[0]
    return lv.axes == 'YXS' and lv.shape[-1] in (3, 4)


class GenericTiffImage(_LazyRGBImage):
    """Non-OME RGB TIFF: each series-0 level is read via series.levels[i].aszarr(), re-tiled to uniform 512 px
    (NDPI strips / odd SVS tile sizes don't leak into the viewer's tile grid)."""
    def __init__(self, path, tif):
        import zarr
        self._tif = tif   # keep the file handle alive
        zs = [zarr.open(lv.aszarr(), mode='r') for lv in tif.series[0].levels]
        arrs = [z['0'] if isinstance(z, zarr.Group) else z for z in zs]   # version-dependent: Array or 1-array Group
        rd = lambda a: (lambda y0, y1, x0, x1: np.ascontiguousarray(a[y0:y1, x0:x1, :3]))
        super().__init__(path, [(a.shape[1], a.shape[0]) for a in arrs], [rd(a) for a in arrs])
