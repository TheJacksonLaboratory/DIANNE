import gzip
import json
import os
import queue
import re
import secrets
import socket
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, quote
import multiprocessing
import cv2
import numpy as np
from dianne_utils.mask import extractContoursForQuPath
from dianne_utils.utils import InferenceCancelled

from .contours import make_prob_mask_from_points, center_contour_vertices
from . import promptutils

# Standard H&E stain vectors (Ruifrok & Johnston), rows = stains, cols = RGB
_HE_MATRIX = np.array([
    [0.65, 0.70, 0.29],   # Hematoxylin
    [0.07, 0.99, 0.11],   # Eosin
    [0.27, 0.57, 0.78],   # Residual/background
])
_M_INV = np.linalg.pinv(_HE_MATRIX)

def is_he_image(rgb: np.ndarray, residual_thresh=0.15, neg_thresh=0.05):
    """
    rgb: HxWx3 uint8 numpy array
    Returns (is_he, mean_residual, neg_fraction, H) where H is HxW hematoxylin channel
    """
    h, w = rgb.shape[:2]
    arr = rgb.astype(float).reshape(-1, 3)
    arr[arr == 0] = 1
    od = -np.log(arr / 255.0)

    conc = od @ _M_INV
    recon = conc @ _HE_MATRIX
    residual = np.linalg.norm(od - recon, axis=1).mean()
    neg_frac = (conc[:, :2] < -0.05).mean()

    is_he = residual < residual_thresh and neg_frac < neg_thresh
    H = conc[:, 0].reshape(h, w)

    return is_he, residual, neg_frac, H

def getShift(img1, img2, dist_cutoff=0.8, contrastThreshold=0.005, edgeThreshold=20):
    """Compute median (dx, dy) translation between img1 and img2 via SIFT+FLANN keypoint matching."""
    img1 = np.ascontiguousarray(img1)
    img2 = np.ascontiguousarray(img2)

    sift = cv2.SIFT_create(contrastThreshold=contrastThreshold, edgeThreshold=edgeThreshold)
    kp1, des1 = sift.detectAndCompute(img1, None)
    kp2, des2 = sift.detectAndCompute(img2, None)

    # print(f"Found {len(kp1)} SIFT keypoints in img1, {len(kp2)} in img2")

    if des1 is None or des2 is None or len(des1) < 2 or len(des2) < 2:
        return None

    # FLANN KD-tree expects CV_32F descriptors for SIFT.
    des1 = np.ascontiguousarray(des1, dtype=np.float32)
    des2 = np.ascontiguousarray(des2, dtype=np.float32)

    matches = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=50)).knnMatch(des1, des2, k=2)
    good = [m for pair in matches if len(pair) == 2 for m, n in [pair] if m.distance < dist_cutoff * n.distance]

    # print(f"Found {len(good)} good SIFT matches")

    if len(good) < 3:
        return None

    pts1 = np.array([kp1[m.queryIdx].pt for m in good])
    pts2 = np.array([kp2[m.trainIdx].pt for m in good])

    dx, dy = np.median(pts1 - pts2, axis=0)
    return float(dx), float(dy)

class _ViewerHTTPServer(ThreadingHTTPServer):
    # A larger accept backlog avoids short request bursts getting stuck in
    # browser-pending state when many tiles/thumbnails are requested at once.
    request_queue_size = 128
    daemon_threads = True

# Prefer the 'spawn' start method to avoid forking from non-main threads.
# Forking from a non-main thread can leave Intel TBB in an invalid state and
# cause Numba/TBB errors like: "Attempted to fork from a non-main thread...".
# force=True overrides any prior setting (e.g. Jupyter's default 'fork').
try:
    if multiprocessing.get_start_method(allow_none=True) != 'spawn':
        multiprocessing.set_start_method('spawn', force=True)
except Exception:
    pass


def _matrix_dict(M):
    """2x3 (or 3x3) secondary->primary affine array -> dict used by the JS side (forward + inverse linear part)."""
    M = np.asarray(M, dtype=float)
    L, Mi = M[:2, :2], np.linalg.inv(M[:2, :2])
    return {'m00': L[0, 0], 'm01': L[0, 1], 'm10': L[1, 0], 'm11': L[1, 1], 'tx': float(M[0, -1]), 'ty': float(M[1, -1]),
            'mi00': Mi[0, 0], 'mi01': Mi[0, 1], 'mi10': Mi[1, 0], 'mi11': Mi[1, 1]}


class ViewerServer:
    """
    Tiny HTTP server running in a daemon thread.
    Routes:
      GET  /meta          → image metadata JSON
      GET  /tile?level=&row=&col=  → JPEG bytes
            GET  /xenium_meta   → transcript metadata JSON
            GET  /xenium_tile?grid=&level=&row=&col=&genes=  → transcript JSON
            GET  /xenium_cells?level=&row=&col=  → cells JSON
      POST /click         → {img_x, img_y, vp_x, vp_y, zoom}
            POST /strokes       → {strokes_positive:[...], strokes_negative:[...]}
            POST /run_inference → tile-level classifier train + inference
            POST /run_subtile_inference → same, but GPU subtile-level inference
            POST /search        → re-train classifier, propose an uncurated patch to review,
                                   with a preview inference overlay restricted to that patch
            GET  /inference_progress → phase/fraction of the in-flight run_inference,
                                        run_subtile_inference, or search call, for progress UI
            POST /cancel_inference   → cooperative-cancel the in-flight run/search call (Esc in the UI)
            GET  /active_users?sample=  → other users' usernames actively viewing `sample`
    """

    def __init__(self, image=None, images=None, chosen_sample=None, host=None, port=None,
                 xenium=None, xenium_cells=None, xenium_by_sample=None, xenium_cells_by_sample=None,
                 run_inference_fn=None, run_subtile_inference_fn=None, run_search_fn=None, sample_sizes=None,
                 save_fn=None, load_fn=None, list_names_fn=None,
                 secondary_images=None, annotations_dir=None, username=None, sample_names=None):
        if images is None:
            if image is None:
                raise ValueError('ViewerServer requires image or images')
            default_name = str(chosen_sample) if chosen_sample is not None else 'default'
            images = {default_name: image}

        self.images = dict(images)
        # all sample names, incl. ones still connecting in the background (lazy mode); self.images only holds ready ones
        self.sample_names = [str(n) for n in (sample_names or self.images.keys())]
        self._sample_state = {}   # lazy samples: {sample: {'status': 'ready', 'payload': {...}} | {'status': 'error', 'error': str}}
        self._sample_lock = threading.Lock()
        if not self.images:
            raise ValueError('ViewerServer requires at least one sample image')

        if chosen_sample is None:
            self.chosen_sample = next(iter(self.images.keys()))
        else:
            self.chosen_sample = str(chosen_sample)
            if self.chosen_sample not in self.images:
                raise ValueError(f"unknown chosen_sample '{self.chosen_sample}'")

        self.image   = self.images[self.chosen_sample]

        # Backward compatibility: allow either a single xenium object or per-sample maps.
        self.xenium_by_sample = {str(k): v for k, v in (xenium_by_sample or {}).items()}
        self.xenium_cells_by_sample = {str(k): v for k, v in (xenium_cells_by_sample or {}).items()}
        if xenium is not None and not self.xenium_by_sample:
            for sample in self.sample_names:
                self.xenium_by_sample[sample] = xenium
        if xenium_cells is not None and not self.xenium_cells_by_sample:
            for sample in self.sample_names:
                self.xenium_cells_by_sample[sample] = xenium_cells

        self.xenium = self.xenium_by_sample.get(self.chosen_sample)
        self.xenium_cells = self.xenium_cells_by_sample.get(self.chosen_sample)
        if host:
            self.host = host
        else:
            try:
                self.host = socket.gethostbyname(socket.gethostname())
            except socket.gaierror:
                self.host = '127.0.0.1'
        self.run_inference_fn = run_inference_fn
        self.run_subtile_inference_fn = run_subtile_inference_fn
        self.run_search_fn = run_search_fn
        self.sample_sizes = {
            str(k): int(v)
            for k, v in sample_sizes.items()
            if v is not None
        } if sample_sizes else {}
        # ── dedicated inference worker thread ─────────────────────────────────
        # Numba / Intel TBB must always be called from the same thread to avoid
        # "Attempted to fork from a non-main thread" warnings.  A single worker
        # thread is created here (before the HTTP server starts) and all
        # /run_inference and /run_subtile_inference requests are serialised
        # through it via a queue (each queue item carries which fn to call).
        self._inference_queue = queue.Queue(maxsize=1)
        self._rgb_lock, self._rgb_norms, self._rgb_est = threading.Lock(), {}, {}   # display RGB processing (Macenko) state
        self._inference_worker = threading.Thread(
            target=self._inference_loop, daemon=True, name='dianne-inference-worker'
        )
        self._inference_worker.start()
        # Set by POST /cancel_inference (e.g. the client's Esc handler); a
        # run_*_inference_fn that supports cooperative cancellation (see
        # supports_cancel) polls it between its slower steps.
        self._cancel_event = threading.Event()
        self._gpu_job = None   # (job_id, job dict) published by _local_gpu_offload; single slot
        # Polled by the client (GET /inference_progress) while a /run_inference
        # or /run_subtile_inference POST is in flight, so the loading modal can
        # show which phase is running (e.g. "computing features" vs "GPU
        # inference") instead of a single opaque spinner. Updated from the
        # inference worker thread; read from HTTP handler threads — plain dict
        # replacement is fine here (no partial-write hazard, GIL-protected).
        self._inference_progress = {'active': False, 'phase': 'idle', 'message': '',
                                     'fraction': None, 'sample': None}
        self.save_fn           = save_fn
        self.load_fn           = load_fn
        self.list_names_fn     = list_names_fn
        self.secondary_images  = {str(k): v for k, v in (secondary_images or {}).items()}

        self.clicks  = []
        self.strokes_by_sample = {
            sample: {'strokes_positive': [], 'strokes_negative': []}
            for sample in self.sample_names
        }
        self._annotation_layers_json = '[]'

        # ── §2/§8 library/positive/negative annotation store (per slide) ──────
        # In-memory: {sample: {'library': [...], 'positive': [...], 'negative': [...]}}
        # annotation objects follow task.md §2's schema (id/group_id/label/class/
        # status/locked/author/timestamps/slide_id/area/perimeter/...).
        # Persisted to disk as gzip-compressed GeoJSON FeatureCollections, one
        # file per sample, alongside the existing named 'Save classifier' flow
        # (which is untouched and remains available separately).
        self.annotations_by_sample = {
            sample: {'library': [], 'positive': [], 'negative': []}
            for sample in self.sample_names
        }
        self.annotations_dir = os.environ.get('DIANNE_ANNOTATIONS_DIR') or annotations_dir or os.path.join(os.getcwd(), '.dianne_annotations')
        # Identity recorded as author/last-editor on annotations, and used to
        # namespace this user's class-colors file and history log (see
        # _class_colors_path / _history_log_path_for_date below).
        self.username = str(username) if username else 'Unknown'
        # Class colors are global (not per-slide, a class means the same thing
        # across every sample), persisted to their own small per-user JSON
        # file alongside the per-sample GeoJSON annotation files, so
        # different annotators keep independent color schemes.
        self.class_colors = self._load_class_colors_from_disk()
        # Multi-user "who's looking at what" indicator: a per-user lock file
        # in annotations_dir records this user's active sample + timestamp,
        # refreshed on every /choose_sample. Other clients poll /active_users
        # to show a blinking dot when someone else is on the same sample; a
        # lock older than 1h (app closed without hitting Stop) is ignored.
        self._write_lock_file(self.chosen_sample)
        self._tile_coords_fn  = None   # callable(sample) -> {'x': [...], 'y': [...]}
        self._tile_size       = None   # int, secondary-space pixels
        self._visium_ads      = {}     # dict[sample] -> AnnData (spots × genes)
        # Alignment matrices — set by create_viewer after construction
        self._align_matrices = {}          # {sample: matrix_dict|None}
        self._adjust_primary_matrices = True
        self._affine_dir = None            # set by create_viewer; <dir>/<sample>.affine.csv persisted here
        self._aligner_cache = {}           # {(sample, 'primary'|'secondary'): (png, w, h, ds)}

        if port is None:
            with socket.socket() as s:
                s.bind(('', 0))
                port = s.getsockname()[1]
        self.port = port

        self._server = _ViewerHTTPServer(('0.0.0.0', port), self._make_handler())
        self._server.handle_error = lambda *a: None  # silence broken pipe / connection reset
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._stopped = False  # set True as soon as /stop is received or stop() is called

    def _set_inference_progress(self, phase, message='', fraction=None, sample=None, active=True):
        self._inference_progress = {
            'active': active, 'phase': phase, 'message': message,
            'fraction': fraction, 'sample': sample,
        }

    def _local_gpu_offload(self, job, timeout=60):
        """Publish `job` (see dianne_utils.utils._gpu_job_*) for the browser to run on the user's
        local GPU via WebGPU, and block (inference worker thread) until it POSTs the probabilities.
        Returns float32 probs, or None (browser gone/failed/unsupported) so the caller falls back
        to its server-side path."""
        jid = secrets.token_hex(8)
        job.update(t=time.monotonic(), probs=None, done=threading.Event())
        self._gpu_job = (jid, job)
        self._inference_progress = {'active': True, 'phase': 'local_gpu', 'job': jid, 'fraction': None,
                                    'message': 'Waiting for local GPU (browser)…', 'sample': job.get('sample')}
        try:
            while not job['done'].wait(0.5):
                if self._cancel_event.is_set():
                    raise InferenceCancelled('cancelled during local GPU inference')
                if time.monotonic() - job['t'] > timeout:
                    print('[local-gpu] browser stopped responding; falling back to server-side inference')
                    break
            return job['probs']
        finally:
            self._gpu_job = None
            if job['probs'] is None:
                self._set_inference_progress('running', 'Local GPU unavailable — running on server…', sample=job.get('sample'))

    def _gpu_job_get(self, qs):
        cur = self._gpu_job
        jid = (qs.get('job') or [''])[0]
        if cur is None or cur[0] != jid:
            return None
        cur[1]['t'] = time.monotonic()
        return cur[1]

    def _inference_loop(self):
        """Long-lived worker: picks up (fn, fn_kwargs, result_event, result_box) tuples."""
        while True:
            item = self._inference_queue.get()
            if item is None:   # sentinel → shut down
                break
            fn, fn_kwargs, result_event, result_box = item
            sample = fn_kwargs.get('active_sample')
            # Opt-in browser-GPU offload (Settings → "Use local GPU"); only for run fns that support it.
            want_gpu = fn_kwargs.pop('_local_gpu', False) and getattr(fn, 'supports_local_gpu', False)
            if want_gpu:
                fn_kwargs = {**fn_kwargs, 'local_gpu_fn': self._local_gpu_offload}
            # Only functions built to report phases (e.g. makeSubtileRunFn's
            # run fn, which sets .supports_progress) get a progress_cb — a
            # plain run_inference_fn that doesn't accept the kwarg would
            # otherwise TypeError.
            if getattr(fn, 'supports_progress', False):
                fn_kwargs = {
                    **fn_kwargs,
                    'progress_cb': lambda phase, message='', fraction=None, _sample=sample: (
                        self._set_inference_progress(phase, message, fraction, _sample)
                    ),
                }
                self._set_inference_progress('starting', 'Starting…', sample=sample)
            else:
                self._set_inference_progress('running', 'Training & running inference…', sample=sample)
            if want_gpu or getattr(fn, 'supports_cancel', False):
                self._cancel_event.clear()
            if getattr(fn, 'supports_cancel', False):
                fn_kwargs = {**fn_kwargs, 'cancel_event': self._cancel_event}
            if getattr(fn, 'supports_subtile_cache', False):
                fn_kwargs = {**fn_kwargs, 'cache_user': self.username}
            try:
                result_box['result'] = fn(**fn_kwargs)
            except InferenceCancelled:
                result_box['cancelled'] = True
            except Exception as exc:
                result_box['error'] = exc
            finally:
                self._set_inference_progress('idle', '', active=False, sample=sample)
                result_event.set()

    def start(self):
        self._thread.start()

    def stop(self):
        self._stopped = True
        self._remove_lock_file()
        self._inference_queue.put(None)   # stop worker
        self._server.shutdown()

    # ── multi-user active-sample lock files (see _write_lock_file above) ──────

    def _lock_file_path(self):
        return os.path.join(self.annotations_dir, f'.{self._safe_filename_component(self.username)}-active.lock')

    def _write_lock_file(self, sample):
        self._ensure_annotations_dir()
        try:
            with open(self._lock_file_path(), 'w') as f:
                json.dump({'sample': sample, 'timestamp': datetime.now(timezone.utc).isoformat()}, f)
            os.chmod(self._lock_file_path(), 0o664)
        except OSError:
            pass

    def _remove_lock_file(self):
        try:
            os.remove(self._lock_file_path())
        except OSError:
            pass

    def get_active_users(self, sample):
        """Other users' lock files pointing at `sample` within the last hour."""
        users = []
        try:
            entries = os.listdir(self.annotations_dir)
        except OSError:
            return users
        now = datetime.now(timezone.utc)
        own = self._safe_filename_component(self.username)
        for name in entries:
            m = re.fullmatch(r'\.(.+)-active\.lock', name)
            if not m or m.group(1) == own:
                continue
            try:
                with open(os.path.join(self.annotations_dir, name)) as f:
                    data = json.load(f)
                ts = datetime.fromisoformat(data['timestamp'])
                if data.get('sample') == sample and (now - ts).total_seconds() < 3600:
                    users.append(m.group(1))
            except (OSError, ValueError, KeyError):
                continue
        return users

    # ── §8 annotation persistence (independent of the named classifier save) ──

    @staticmethod
    def _annotation_to_geojson_feature(ann):
        """Convert one in-memory annotation object (task.md §2 schema) to a
        GeoJSON Feature. Rings sharing group_id are merged into a single
        Polygon-with-holes geometry (first ring = outer, remainder = holes)."""
        rings = ann.get('rings') or []
        coords = [r for r in rings] if rings else []
        geometry = {'type': 'Polygon', 'coordinates': coords} if coords else None
        props = {k: v for k, v in ann.items() if k != 'rings'}
        return {'type': 'Feature', 'geometry': geometry, 'properties': props}

    def _sample_annotations_path(self, sample):
        safe = str(sample).replace(os.sep, '_')
        return os.path.join(self.annotations_dir, f'{safe}.annotations.geojson.gz')

    @staticmethod
    def _clean_bucket(bucket):
        """Drop the retired promoted_copies bookkeeping (superseded by
        derived_from, which is what the client now uses to dedupe on
        promote) and collapse duplicate copies left over from repeated
        promotion before that dedup-on-promote fix existed: within each of
        library/positive/negative, keep only the most-recently-updated
        annotation per source id (derived_from), dropping earlier copies of
        the same source. Annotations with no derived_from (nothing was ever
        promoted from them) are left untouched. Applied on both load and
        save so already-saved files and already-open sessions self-heal."""
        for cls in ('library', 'positive', 'negative'):
            anns = bucket.get(cls) or []
            for ann in anns:
                ann.pop('promoted_copies', None)
            latest_by_source = {}
            for ann in anns:
                src = ann.get('derived_from')
                if not src:
                    continue
                cur = latest_by_source.get(src)
                if cur is None or (ann.get('updated_at') or '') >= (cur.get('updated_at') or ''):
                    latest_by_source[src] = ann
            keep = {id(a) for a in latest_by_source.values()}
            bucket[cls] = [a for a in anns if not a.get('derived_from') or id(a) in keep]
        return bucket

    def _ensure_annotations_dir(self):
        """Create annotations_dir group-writable + setgid if it doesn't exist
        yet, and best-effort fix its mode if it does. annotations_dir is
        shared across every user of a dataset (annotations, class colors,
        history logs, and dianne_utils' subtile feature cache all write into
        it), so whichever user's request happens to create it first must not
        leave it with a restrictive default-umask mode that locks everyone
        else out -- every writer into this directory must go through this
        instead of a bare os.makedirs, or that "first writer" can just as
        easily be save_class_colors or append_history_log as save_annotations."""
        old_umask = os.umask(0)
        try:
            os.makedirs(self.annotations_dir, mode=0o775, exist_ok=True)
        finally:
            os.umask(old_umask)
        try:
            os.chmod(self.annotations_dir, 0o2775)
        except PermissionError:
            # Dir already exists and is owned by another user (shared
            # multi-user annotations_dir) -- chmod requires ownership, so a
            # non-owner can't change it even though its own permission bits
            # already grant this user group write access via setgid. Not
            # fatal, and must not block saving into it.
            pass

    def save_annotations(self, sample, library=None, positive=None, negative=None):
        """Persist one sample's annotation sets to a compressed GeoJSON file.
        Called by the /annotations/save route (autosave, manual save, and
        on-slide-switch flush per task.md §8)."""
        bucket = self.annotations_by_sample.setdefault(
            sample, {'library': [], 'positive': [], 'negative': []})
        if library is not None:
            bucket['library'] = library
        if positive is not None:
            bucket['positive'] = positive
        if negative is not None:
            bucket['negative'] = negative
        self._clean_bucket(bucket)

        self._ensure_annotations_dir()

        features = []
        for cls in ('library', 'positive', 'negative'):
            for ann in bucket.get(cls, []):
                features.append(self._annotation_to_geojson_feature(ann))
        fc = {'type': 'FeatureCollection', 'sample': sample, 'features': features}
        payload = json.dumps(fc).encode('utf-8')
        with gzip.open(self._sample_annotations_path(sample), 'wb') as f:
            f.write(payload)
        try:
            os.chmod(self._sample_annotations_path(sample), 0o664)
        except PermissionError:
            # File already existed and is owned by another user -- chmod
            # requires ownership regardless of the file's own permission
            # bits, so a non-owner can't fix perms here even though the
            # write above (via that file's existing group-write bit)
            # already succeeded. Must not fail the save over this.
            pass
        return True

    def load_annotations(self, sample):
        """Load a previously-saved sample's annotation sets, if present on disk."""
        path = self._sample_annotations_path(sample)
        if not os.path.exists(path):
            return self.annotations_by_sample.get(
                sample, {'library': [], 'positive': [], 'negative': []})
        with gzip.open(path, 'rb') as f:
            fc = json.loads(f.read().decode('utf-8'))
        bucket = {'library': [], 'positive': [], 'negative': []}
        for feat in fc.get('features', []):
            props = dict(feat.get('properties') or {})
            geom = feat.get('geometry') or {}
            props['rings'] = geom.get('coordinates', [])
            cls = 'library'
            if props.get('_promoted_class') in ('positive', 'negative'):
                cls = props['_promoted_class']
            bucket.setdefault(cls, []).append(props)
        self._clean_bucket(bucket)
        self.annotations_by_sample[sample] = bucket
        return bucket

    def _annotation_counts(self, sample):
        """Per-sample library/positive/negative annotation counts, reading
        from disk when this sample hasn't been touched yet this session
        (an untouched sample still has real saved data on disk, just not in
        the in-memory cache). Used by /annotations/summary for the Metadata
        tab's cross-sample overview, which must not depend on which samples
        the client happens to have visited already."""
        bucket = self.annotations_by_sample.get(sample) or {}
        if not any(bucket.get(k) for k in ('library', 'positive', 'negative')):
            try:
                bucket = self.load_annotations(sample)
            except Exception:
                bucket = bucket or {'library': [], 'positive': [], 'negative': []}
        return {k: len(bucket.get(k) or []) for k in ('library', 'positive', 'negative')}

    @staticmethod
    def _stroke_group_count(strokes):
        """Count distinct draw+/draw- annotations among raw stroke objects,
        treating strokes sharing a group_id (e.g. several disjoint pieces of
        one noodle-brush sweep) as one annotation, same convention as the
        client's own _countGroups in boot.js."""
        seen = set()
        for s in (strokes or []):
            if not isinstance(s, dict):
                continue
            seen.add(s.get('group_id', s.get('id')))
        return len(seen)

    @staticmethod
    def _safe_filename_component(value):
        """Sanitize a string (username, date) for safe use as one path
        component — collapses anything that isn't alnum/._- to a single
        underscore so odd usernames can't escape annotations_dir or collide
        with the field separators used in the file names below."""
        safe = re.sub(r'[^A-Za-z0-9_.-]+', '_', str(value))
        return safe or 'unknown'

    def _clear_subtile_cache(self, samples=None):
        """Remove this user's {sample}.{user}.subtile-patches.tmp files (all samples by default). Exact paths, not a
        glob, so another user whose name ends in this one's can't be matched. Never touches other users' files."""
        user = self._safe_filename_component(self.username)
        for sample in (self.sample_names if samples is None else samples):
            try:
                os.remove(os.path.join(self.annotations_dir, f'{self._safe_filename_component(sample)}.{user}.subtile-patches.tmp'))
            except OSError:
                pass

    def _class_colors_path(self):
        # Namespaced per user (§ Reset colors) so different annotators keep
        # independent color schemes and "Reset colors" only ever clears the
        # current user's own file.
        user = self._safe_filename_component(self.username)
        return os.path.join(self.annotations_dir, f'{user}_class_colors.json')

    def _history_log_path_for_date(self, date_str):
        # One file per user per calendar day — every session for the same
        # user on the same day appends to (extends) this same file.
        user = self._safe_filename_component(self.username)
        day = self._safe_filename_component(date_str)
        return os.path.join(self.annotations_dir, f'{user}_{day}.log')

    def _user_settings_path(self):
        # Lives in the notebook's cwd (not annotations_dir) per user request:
        # a per-user Settings-panel snapshot, synced whenever that panel is
        # closed, so a fresh browser/session for the same user starts from
        # their last-synced viewer preferences.
        user = self._safe_filename_component(self.username)
        return os.path.join(os.getcwd(), f'.{user}-dianne-settings.json')

    def load_user_settings(self):
        """Read this user's persisted settings snapshot, if any (loaded once
        at viewer startup and injected into the page, mirroring class_colors'
        own load-on-init pattern)."""
        path = self._user_settings_path()
        if not os.path.exists(path):
            return {}
        try:
            with open(path, 'r', encoding='utf-8') as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def save_user_settings(self, settings_dict):
        """'/settings/save' route: overwrite this user's settings snapshot
        with the full current Settings-panel state, sent whenever the panel
        is closed."""
        if not isinstance(settings_dict, dict):
            return
        with open(self._user_settings_path(), 'w', encoding='utf-8') as f:
            json.dump(settings_dict, f)

    def _channels_preset_path(self, name):
        # Shared (not per-user) — a channel preset describes a multiplex
        # panel's display settings, meant to be reusable by any annotator
        # working on the same/similar panel. Lives in the notebook's cwd,
        # alongside the per-user settings file (see _user_settings_path).
        return os.path.join(os.getcwd(), f'.channels.{self._safe_filename_component(name)}.json')

    def list_channel_presets(self):
        """'/channels/list' route: names of all saved channel presets."""
        prefix, suffix = '.channels.', '.json'
        try:
            names = [
                fn[len(prefix):-len(suffix)] for fn in os.listdir(os.getcwd())
                if fn.startswith(prefix) and fn.endswith(suffix)
            ]
        except OSError:
            names = []
        return sorted(names)

    def save_channel_preset(self, name, channels):
        """'/channels/save' route: write {channel_name: {enabled, color,
        opacity, intensityMin, intensityMax}} to .channels.<name>.json."""
        if not isinstance(channels, dict):
            return
        with open(self._channels_preset_path(name), 'w', encoding='utf-8') as f:
            json.dump(channels, f)

    def load_channel_preset(self, name):
        """'/channels/load' route: read a saved channel preset, or {} if none."""
        path = self._channels_preset_path(name)
        if not os.path.exists(path):
            return {}
        try:
            with open(path, 'r', encoding='utf-8') as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _load_class_colors_from_disk(self):
        path = self._class_colors_path()
        if not os.path.exists(path):
            return {}
        try:
            with open(path, 'r', encoding='utf-8') as f:
                return json.load(f)
        except Exception:
            return {}

    def save_class_colors(self, colors):
        """Persist the global class → color map (§ class colors must save
        along with classes and all the other details)."""
        if not isinstance(colors, dict):
            return
        self.class_colors.update(colors)
        self._ensure_annotations_dir()
        with open(self._class_colors_path(), 'w', encoding='utf-8') as f:
            json.dump(self.class_colors, f)

    def reset_class_colors(self):
        """'Reset colors' button (§ class colors): clear the current user's
        saved class-color file, if any, and the in-memory map. Colors are
        namespaced per username, so this never touches another user's
        saved colors."""
        self.class_colors = {}
        path = self._class_colors_path()
        if os.path.exists(path):
            os.remove(path)

    def generate_contours(self, xi, yi, pi, delta, cutoff, full_width, full_height,
                           downfactor=16, min_area=10**6, sigma=75, annotation_name='Positive'):
        """"Show contours" / "Add" buttons: turn the already-computed inference
        probability overlay (the xi/yi/pi points + delta the client already has
        from /run_inference, the same points drawn as the on-screen heatmap)
        into contour polygons. full_width/full_height are the primary image's
        full-resolution dimensions, supplied by the client from META (avoids
        re-deriving them server-side from the image object)."""
        downsampled_map, fshape = make_prob_mask_from_points(
            xi, yi, pi, (full_height, full_width), delta, downfactor=downfactor)
        return center_contour_vertices(extractContoursForQuPath(
            downsampled_map, fshape, cutoff=cutoff, min_area=min_area,
            downfactor=downfactor, sigma=sigma, annotation_name=annotation_name), downfactor)

    def export_prob_map(self, sample, class_name, xi, yi, pi, delta):
        """Save {sample}-{class}-map.jpeg in annotations_dir: 1 pixel per tile/subtile (grid step = delta),
        grayscale, value = round(255 * probability); grid cells without a point are 0."""
        xi, yi = np.asarray(xi, float), np.asarray(yi, float)
        pi = np.clip(np.asarray(pi, float), 0, 1)
        if not len(xi) or not (len(xi) == len(yi) == len(pi)) or not delta > 0:
            raise ValueError('no valid points to export')
        cx, cy = np.rint((xi - xi.min()) / delta).astype(int), np.rint((yi - yi.min()) / delta).astype(int)
        if (cx.max() + 1) * (cy.max() + 1) > 10**8:
            raise ValueError('map too large')
        gray = np.zeros((cy.max() + 1, cx.max() + 1), np.uint8)
        gray[cy, cx] = np.rint(pi * 255).astype(np.uint8)
        self._ensure_annotations_dir()
        s, c = self._safe_filename_component(sample), self._safe_filename_component(class_name or 'unclassified')
        path = os.path.join(self.annotations_dir, f'{s}-{c}-map.jpeg')
        if not cv2.imwrite(path, gray, [cv2.IMWRITE_JPEG_QUALITY, 100]):
            raise IOError('failed to write ' + path)
        return path

    def append_history_log(self, entries):
        """Append transient status-bar messages to this user's persistent
        history log (task.md §9) — one file per user per calendar day (UTC
        date of each entry's own timestamp), so multiple sessions for the
        same user on the same day extend the same file. `entries` is a list
        of {ts, message}."""
        if not entries:
            return
        self._ensure_annotations_dir()
        by_date = {}
        for e in entries:
            ts = e.get('ts') or datetime.now(timezone.utc).isoformat()
            date_str = ts[:10] if len(ts) >= 10 else datetime.now(timezone.utc).strftime('%Y-%m-%d')
            by_date.setdefault(date_str, []).append((ts, e.get('message', '')))
        for date_str, lines in by_date.items():
            with open(self._history_log_path_for_date(date_str), 'a', encoding='utf-8') as f:
                for ts, message in lines:
                    f.write(f"[{ts}] {message}\n")

    @property
    def base_url(self):
        import os
        service_prefix = os.environ.get('JUPYTERHUB_SERVICE_PREFIX', '')
        if service_prefix:
            # Strip trailing slash, add proxy path
            prefix = service_prefix.rstrip('/')
            return f"{prefix}/proxy/{self.port}"
        return f"http://{self.host}:{self.port}"

    @property
    def strokes(self):
        """Backward-compat property: return strokes for current sample."""
        return self.strokes_by_sample.get(self.chosen_sample, {'strokes_positive': [], 'strokes_negative': []})

    # ── alignment helpers ─────────────────────────────────────────────────────

    @staticmethod
    def _get_lowres_gray(img, max_dim=1000):
        """Extract a low-res float32 alignment channel from any supported image type.

        Returns (channel_array, downsample_factor) where downsample_factor is the
        number of full-resolution pixels per low-res pixel.

        If the image looks like H&E brightfield, this returns the low-res
        hematoxylin channel; otherwise it returns grayscale intensity.
        """
        import numpy as np
        import zarr

        z = getattr(img, '_z', None)
        if z is None:
            raise RuntimeError('image has no zarr store (_z)')

        n_levels = img.n_levels
        levels_meta = img.levels

        # Find the finest level that still fits within max_dim on its longest axis
        best = n_levels - 1
        for i in range(n_levels):
            h, w = levels_meta[i]['shape']
            if max(h, w) <= max_dim:
                best = i
                break

        arr = z[str(best)] if isinstance(z, (zarr.Group, dict)) else z
        data = arr[:]  # load into memory

        rgb = None
        if data.ndim == 2:
            gray = data.astype(np.float32)
        elif data.ndim == 3:
            channels_last = getattr(img, '_channels_last', False)
            if channels_last:      # (H, W, C)
                rgb = data[:, :, :min(3, data.shape[2])]
                gray = rgb.astype(np.float32).mean(axis=2)
            else:                  # (C, H, W)
                rgb = np.moveaxis(data[:min(3, data.shape[0])], 0, -1)
                gray = rgb.astype(np.float32).mean(axis=2)
        else:
            raise RuntimeError(f'unexpected zarr array shape {data.shape}')

        # Use the hematoxylin channel for alignment when this looks like H&E.
        if rgb is not None and rgb.shape[2] == 3:
            rgbf = rgb.astype(np.float32)
            if np.issubdtype(rgb.dtype, np.floating):
                vmax = float(np.nanmax(rgbf))
                vmin = float(np.nanmin(rgbf))
                if vmax <= 1.5 and vmin >= 0.0:
                    rgb8 = np.clip(rgbf * 255.0, 0, 255).astype(np.uint8)
                elif vmax > vmin:
                    rgb8 = np.clip((rgbf - vmin) / (vmax - vmin) * 255.0, 0, 255).astype(np.uint8)
                else:
                    rgb8 = np.zeros_like(rgbf, dtype=np.uint8)
            elif np.issubdtype(rgb.dtype, np.integer):
                iinfo = np.iinfo(rgb.dtype)
                scale = max(float(iinfo.max), 1.0)
                rgb8 = np.clip(rgbf / scale * 255.0, 0, 255).astype(np.uint8)
            else:
                rgb8 = np.clip(rgbf, 0, 255).astype(np.uint8)

            is_he, _residual, _neg_frac, h_chan = is_he_image(rgb8)
            if is_he:
                print(f"Detected H&E image at level {best}, using hematoxylin channel for alignment")
                gray = h_chan.astype(np.float32)

        h0, _w0 = levels_meta[0]['shape']
        h_lr = gray.shape[0]
        ds = h0 / h_lr  # full-res pixels per low-res pixel
        return gray, ds

    def _set_matrix(self, sample, mat):
        """Store the secondary->primary matrix for `sample` and persist it to <affine_dir>/<sample>.affine{,_inv}.csv."""
        self._align_matrices[sample] = mat
        if not self._affine_dir:
            return
        try:
            M = np.array([[mat['m00'], mat['m01'], mat['tx']], [mat['m10'], mat['m11'], mat['ty']]], dtype=float)
            Mi = np.linalg.inv(np.vstack([M, [0, 0, 1]]))[:2]
            os.makedirs(self._affine_dir, exist_ok=True)
            stem = os.path.join(self._affine_dir, self._safe_filename_component(sample))
            for path, A in ((stem + '.affine.csv', M), (stem + '.affine_inv.csv', Mi)):
                np.savetxt(path + '.tmp', A, delimiter=',', fmt='%.10f')
                os.replace(path + '.tmp', path)
        except Exception as exc:
            print(f'[DIANNE] could not save affine for {sample!r}: {exc}', flush=True)

    def _aligner_image(self, sample, which, max_dim=1500):
        """(png_bytes, w, h, ds) low-res RGB view of the primary/secondary image for the interactive aligner."""
        key = (sample, which)
        if key not in self._aligner_cache:
            img = (self.images if which == 'primary' else self.secondary_images).get(sample)
            if img is None:
                raise RuntimeError(f'no {which} image for sample {sample!r}')
            z = getattr(img, '_z', None)
            if z is None:
                raise RuntimeError('image has no zarr store (_z)')
            import zarr
            best = img.n_levels - 1
            for i in range(img.n_levels):
                if max(img.levels[i]['shape']) <= max_dim:
                    best = i
                    break
            d = np.asarray((z[str(best)] if isinstance(z, (zarr.Group, dict)) else z)[:])
            if d.ndim == 3:
                if not getattr(img, '_channels_last', False):
                    d = np.moveaxis(d, 0, -1)
                d = d[..., :3] if d.shape[2] in (3, 4) else d.astype(np.float32).mean(axis=2)
            if d.dtype != np.uint8:
                d = d.astype(np.float32)
                lo, hi = np.percentile(d, (0.5, 99.5))
                d = np.clip((d - lo) / max(hi - lo, 1e-6) * 255.0, 0, 255).astype(np.uint8)
            if d.ndim == 2:
                d = np.stack([d] * 3, axis=-1)
            h, w = d.shape[:2]
            ok, buf = cv2.imencode('.png', np.ascontiguousarray(d[..., ::-1]))
            if not ok:
                raise RuntimeError('PNG encoding failed')
            self._aligner_cache[key] = (buf.tobytes(), w, h, img.levels[0]['shape'][0] / h)
        return self._aligner_cache[key]

    def _aligner_info(self, sample):
        fpng, fw, fh, fs = self._aligner_image(sample, 'primary')
        _mpng, mw, mh, ms = self._aligner_image(sample, 'secondary')
        return {'ok': True, 'fw': fw, 'fh': fh, 'fs': fs, 'mw': mw, 'mh': mh, 'ms': ms,
                'matrix': self._align_matrices.get(sample)}

    def _aligner_autotune(self, sample, M):
        """Refine a visually-good 2x3 secondary->primary matrix with coarse-to-fine ECC (affine) on gradient-magnitude images of the aligner thumbnails."""
        M = np.asarray(M, dtype=float)
        if M.shape != (2, 3) or not np.isfinite(M).all() or abs(np.linalg.det(M[:, :2])) < 1e-12:
            raise ValueError('matrix must be a finite, invertible 2x3 array')
        fpng, fw, fh, fs = self._aligner_image(sample, 'primary')
        mpng, mw, mh, ms = self._aligner_image(sample, 'secondary')
        gray = lambda b: cv2.imdecode(np.frombuffer(b, np.uint8), cv2.IMREAD_GRAYSCALE).astype(np.float32)
        F, Mv = gray(fpng), gray(mpng)
        H0 = np.eye(3); H0[:2, :2] = M[:, :2] * (ms / fs); H0[:2, 2] = M[:, 2] / fs      # secondary-down -> primary-down
        Wd = np.linalg.inv(H0)                                                           # primary-down -> secondary-down
        def edges(a):   # blurred gradient magnitude: polarity- and stain-independent (e.g. H&E vs mIF)
            a = cv2.GaussianBlur(a, (0, 0), 2)
            g = cv2.magnitude(cv2.Sobel(a, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(a, cv2.CV_32F, 0, 1, ksize=3))
            return g / (float(np.percentile(g, 99)) + 1e-6)
        crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 100, 1e-5)
        cc = 0.0
        for base in (250, 500, 900):
            sp, ss = min(1.0, base / max(fw, fh)), min(1.0, base / max(mw, mh))
            f = cv2.resize(F, None, fx=sp, fy=sp, interpolation=cv2.INTER_AREA)
            m = cv2.resize(Mv, None, fx=ss, fy=ss, interpolation=cv2.INTER_AREA)
            P, S = np.diag([sp, sp, 1.0]), np.diag([ss, ss, 1.0])
            W = (S @ Wd @ np.linalg.inv(P))[:2].astype(np.float32)
            cc, W = cv2.findTransformECC(edges(f), edges(m), W, cv2.MOTION_AFFINE, crit, None, 5)
            Wd = np.linalg.inv(S) @ np.vstack([W, [0, 0, 1]]) @ P
        H = np.linalg.inv(Wd)
        # safety: the tuning is meant to be small; reject large jumps of the secondary corners (primary-down px)
        c = np.array([[0, 0, 1], [mw, 0, 1], [mw, mh, 1], [0, mh, 1]], dtype=float).T
        moved = float(np.abs((H @ c)[:2] - (H0 @ c)[:2]).max())
        if moved > 0.1 * max(fw, fh):
            raise RuntimeError('optimizer drifted too far from the current alignment; not applied')
        Mn = np.hstack([H[:2, :2] * (fs / ms), (H[:2, 2] * fs)[:, None]])
        return {'ok': True, 'M': Mn.tolist(), 'cc': float(cc), 'moved_px': moved * fs}

    def _aligner_save(self, sample, M):
        M = np.asarray(M, dtype=float)
        if M.shape != (2, 3) or not np.isfinite(M).all() or abs(np.linalg.det(M[:, :2])) < 1e-12:
            raise ValueError('matrix must be a finite, invertible 2x3 array')
        mat = _matrix_dict(M)
        self._set_matrix(sample, mat)
        return {'ok': True, 'matrix': mat}

    def _compute_alignment(self, sample, viewport=None):
        """Compute translation correction via phase cross-correlation.

        Warps the secondary image into primary space (using the current affine
        matrix), runs phase_cross_correlation against the primary image, and
        returns an updated matrix dict with tx/ty corrected.

        If adjust_primary_matrices is True the shift is applied in the primary
        direction (shift subtracted); otherwise it is applied directly to the
        secondary transform (shift added).  Both cases update
        self._align_matrices[sample] and return the new matrix.
        """
        import numpy as np
        try:
            from skimage.registration import phase_cross_correlation
        except ImportError:
            raise RuntimeError(
                'scikit-image is required for alignment. '
                'Install it with: pip install scikit-image'
            )

        primary_img   = self.images.get(sample)
        secondary_img = self.secondary_images.get(sample)

        if primary_img is None:
            raise RuntimeError(f'no primary image for sample {sample!r}')
        if secondary_img is None:
            raise RuntimeError(f'no secondary image for sample {sample!r}')

        MAX_DIM = 1000
        primary_gray, prim_ds = self._get_lowres_gray(primary_img,   MAX_DIM)
        sec_gray,     sec_ds  = self._get_lowres_gray(secondary_img, MAX_DIM)

        mat = self._align_matrices.get(sample)

        if mat is not None:
            from scipy.ndimage import affine_transform

            # Optional: crop to viewport region (primary low-res coords)
            if viewport:
                x0 = max(0,  int(viewport.get('x', 0)            / prim_ds))
                y0 = max(0,  int(viewport.get('y', 0)            / prim_ds))
                x1 = min(primary_gray.shape[1],
                         int((viewport.get('x', 0) + viewport.get('w', primary_gray.shape[1]*prim_ds)) / prim_ds))
                y1 = min(primary_gray.shape[0],
                         int((viewport.get('y', 0) + viewport.get('h', primary_gray.shape[0]*prim_ds)) / prim_ds))
                if x1 <= x0 or y1 <= y0:
                    x0, y0, x1, y1 = 0, 0, primary_gray.shape[1], primary_gray.shape[0]
            else:
                x0, y0 = 0, 0
                y1, x1 = primary_gray.shape

            primary_crop = primary_gray[y0:y1, x0:x1]

            s   = prim_ds / sec_ds
            bx  = x0 * prim_ds - mat['tx']
            by  = y0 * prim_ds - mat['ty']
            A   = np.array([
                [mat['mi11'] * s,  mat['mi10'] * s],
                [mat['mi01'] * s,  mat['mi00'] * s],
            ])
            b   = np.array([
                (mat['mi10'] * bx + mat['mi11'] * by) / sec_ds,
                (mat['mi00'] * bx + mat['mi01'] * by) / sec_ds,
            ])
            warped_sec = affine_transform(
                sec_gray, A, offset=b,
                output_shape=primary_crop.shape,
                order=1, cval=0.0,
            )
        else:
            # No matrix: resize secondary to primary dimensions and align
            from PIL import Image as _PIL
            primary_crop = primary_gray
            ph, pw = primary_gray.shape
            _max_val = sec_gray.max()
            sec_uint8 = np.clip(sec_gray / (_max_val + 1e-6) * 255, 0, 255).astype(np.uint8)
            warped_sec = np.array(
                _PIL.fromarray(sec_uint8).resize((pw, ph), _PIL.Resampling.BILINEAR)
            ).astype(np.float32)

        # Phase cross-correlation: subtract mean to eliminate DC dominance
        # (DC component causes a spurious half-image-size shift when not removed).
        def _norm_for_corr(a):
            """Zero-mean, unit-std normalization; zero out warped background pixels."""
            a = a.copy()
            mask = a != 0
            if mask.sum() < 100:
                return a
            a -= a[mask].mean()
            std = a[mask].std()
            if std > 0:
                a /= std
            a[~mask] = 0.0
            return a

        ref  = _norm_for_corr(primary_crop)
        mov  = _norm_for_corr(warped_sec)

        # Default robust fallback: phase cross-correlation.
        shift, _err, _phase = phase_cross_correlation(ref, mov, normalization=None)

        # Clamp shift to ≤ 25 % of the image size to reject wrap-around artifacts
        max_shift_r = ref.shape[0] * 0.25
        max_shift_c = ref.shape[1] * 0.25
        shift = np.array([
            float(np.clip(shift[0], -max_shift_r, max_shift_r)),
            float(np.clip(shift[1], -max_shift_c, max_shift_c)),
        ])

        # Optionally refine with SIFT+FLANN. If SIFT cannot produce enough
        # features/matches, keep the phase-correlation shift.
        def _to_u8(a):
            a = np.asarray(a, dtype=np.float32)
            if a.size == 0:
                return np.zeros((0, 0), dtype=np.uint8)
            lo, hi = float(np.nanmin(a)), float(np.nanmax(a))
            if hi <= lo:
                return np.zeros_like(a, dtype=np.uint8)
            return np.clip((a - lo) / (hi - lo) * 255.0, 0, 255).astype(np.uint8)

        sift_shift = getShift(_to_u8(ref), _to_u8(mov))
        if sift_shift is not None:
            sx, sy = sift_shift
            shift = np.array([sy, sx], dtype=np.float32)

        # Convert low-res shift to full-res primary-image pixels
        dx = float(shift[1]) * prim_ds   # x (col)
        dy = float(shift[0]) * prim_ds   # y (row)

        # phase_cross_correlation(primary, warped_sec) returns the displacement
        # that must be added to warped_sec to align it with primary.
        # warped_sec is secondary mapped into primary space via tx/ty, so
        # adding (dx, dy) to tx/ty corrects the secondary matrix.
        #
        # adjust_primary_matrices=True  → conceptually the primary is "off";
        #   we correct by reversing the shift direction.
        # adjust_primary_matrices=False → secondary is the moving image;
        #   apply the shift directly (default positive sense).
        sign = 1.0 if self._adjust_primary_matrices else -1.0

        if mat is not None:
            new_mat = dict(mat)
            new_mat['tx'] = mat['tx'] + sign * dx
            new_mat['ty'] = mat['ty'] + sign * dy
        else:
            new_mat = {
                'm00': 1.0, 'm01': 0.0, 'm10': 0.0, 'm11': 1.0,
                'tx':  sign * dx,  'ty': sign * dy,
                'mi00': 1.0, 'mi01': 0.0, 'mi10': 0.0, 'mi11': 1.0,
            }

        self._set_matrix(sample, new_mat)
        return {'matrix': new_mat, 'shift': {'dx': dx, 'dy': dy}}

    def _apply_manual_shift(self, sample, dx, dy):
        """Apply an explicit translation (primary-image pixels) without image analysis."""
        mat  = self._align_matrices.get(sample)
        sign = 1.0 if self._adjust_primary_matrices else -1.0
        if mat is not None:
            new_mat = dict(mat)
            new_mat['tx'] = mat['tx'] + sign * dx
            new_mat['ty'] = mat['ty'] + sign * dy
        else:
            new_mat = {
                'm00': 1.0, 'm01': 0.0, 'm10': 0.0, 'm11': 1.0,
                'tx':  sign * dx, 'ty': sign * dy,
                'mi00': 1.0, 'mi01': 0.0, 'mi10': 0.0, 'mi11': 1.0,
            }
        self._set_matrix(sample, new_mat)
        return {'matrix': new_mat, 'shift': {'dx': dx, 'dy': dy}}

    def register_sample(self, sample, img, payload, secondary=None, xenium=None, xenium_cells=None, matrix=None):
        """Lazy mode: publish a sample whose connection finished in the background. payload is sent to the client by /sample_status."""
        with self._sample_lock:
            self.images[sample] = img
            if secondary is not None: self.secondary_images[sample] = secondary
            if xenium is not None: self.xenium_by_sample[sample] = xenium
            if xenium_cells is not None: self.xenium_cells_by_sample[sample] = xenium_cells
            self._align_matrices[sample] = matrix
            self._sample_state[sample] = {'status': 'ready', 'payload': payload}

    def fail_sample(self, sample, error):
        with self._sample_lock:
            self._sample_state[sample] = {'status': 'error', 'error': str(error)}

    def sample_status(self, seen=()):
        """{sample: {'status': 'pending'|'ready'|'error', ...}}; payloads are omitted for samples in *seen*."""
        with self._sample_lock:
            out = {}
            for n in self.sample_names:
                st = self._sample_state.get(n)
                if st is None:
                    out[n] = {'status': 'ready' if n in self.images else 'pending'}
                elif st['status'] == 'ready' and n in seen:
                    out[n] = {'status': 'ready'}
                else:
                    out[n] = st
            return out

    def set_sample(self, sample):
        sample_name = str(sample)
        if sample_name not in self.images:
            raise KeyError(sample_name)
        self.chosen_sample = sample_name
        self.image = self.images[sample_name]
        self.xenium = self.xenium_by_sample.get(sample_name)
        self.xenium_cells = self.xenium_cells_by_sample.get(sample_name)
        self._write_lock_file(sample_name)

    def _sample_from_qs(self, qs):
        requested = qs.get('sample', [self.chosen_sample])[0]
        return str(requested)

    _komp_full_lock = threading.Lock(); _komp_full_cache = {}   # dicts keep insertion order -> LRU

    def _rgb_process(self, mode, sample, image, data, quality):
        """Display-only RGB tile processing ('macenko_<stq|tcga|gtex>'); unknown mode or failed stain estimate -> tile unchanged.
        The slide's stain is estimated once from a low-res mosaic (cached per sample), so tiles are consistent."""
        tgt = mode[8:] if mode.startswith('macenko_') else None
        if tgt not in ('stq', 'tcga', 'gtex'): return data
        from dianne_utils import macenko
        with self._rgb_lock:
            norm = self._rgb_norms.get(tgt) or self._rgb_norms.setdefault(tgt, macenko.getNormalizer(target=tgt))
            if sample not in self._rgb_est:
                try:
                    big = [i for i, m in image.levels.items() if max(m['shape'][:2]) >= 1024]
                    lv = min(big, key=lambda i: max(image.levels[i]['shape'][:2])) if big else 0
                    m = image.levels[lv]; T = image.TILE; mos = np.full((*m['shape'][:2], 3), 255, np.uint8)
                    for r in range(m['n_tiles_y']):
                        for c in range(m['n_tiles_x']):
                            t = cv2.imdecode(np.frombuffer(image.get_tile(lv, r, c), np.uint8), cv2.IMREAD_COLOR)[:, :, ::-1]
                            blk = mos[r*T:(r+1)*T, c*T:(c+1)*T]; blk[:] = t[:blk.shape[0], :blk.shape[1]]   # edge tiles may come back padded
                    shift = 255 - int(np.quantile(mos[::4, ::4].ravel(), 0.95))   # same brightness shift as macenko.loadImage
                    mos = np.clip(mos.astype(np.int16) + shift, 0, 255).astype(np.uint8)
                    self._rgb_est[sample] = (shift, *norm.estimate(mos))
                except Exception as e:
                    print(f'[DIANNE] RGB processing: stain estimate failed for {sample}: {e}'); self._rgb_est[sample] = None
            est = self._rgb_est[sample]
        if est is None: return data
        t = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)[:, :, ::-1]
        out = norm.transformr(np.clip(t.astype(np.int16) + est[0], 0, 255).astype(np.uint8), est[1], est[2])
        return cv2.imencode('.jpg', np.ascontiguousarray(out[:, :, ::-1]), [cv2.IMWRITE_JPEG_QUALITY, quality])[1].tobytes()

    def _komp_thumb_url(self, s):
        """Thumbnail URL for a kompframe sample: /komp_thumb if its sidecar exists, else /thumb if loaded in the viewer, else None."""
        q = quote(str(s), safe='')
        if self._komp_file(s, ('thumbnail.jpeg', 'thumbnail.tiff')): return f'/komp_thumb?sample={q}'   # true-aspect sidecar preferred (/thumb is padded square)
        if s in self.sample_names: return f'/thumb?sample={q}'

    def _komp_slide_url(self, s):
        """URL of <komp_dir>/<sample>/slide.jpeg if it exists, else None."""
        if self._komp_file(s, ('slide.jpeg',)): return f'/komp_thumb?sample={quote(str(s), safe="")}&kind=slide'

    def _komp_roi(self, s):
        """Sample contour on its slide.jpeg as [[x, y], ...] in 0-1 coords from roifile.json ({"0": {"points": xs}, "1": {"points": ys}}), else None."""
        p = self._komp_file(s, ('roifile.json',))
        try:
            with open(p) as f: d = json.load(f)
            pts = [[round(float(x), 4), round(float(y), 4)] for x, y in zip(d['0']['points'], d['1']['points'])]
            return pts if len(pts) > 2 else None
        except Exception:
            return None

    def _komp_file(self, s, names):
        """First existing <komp_dir>/<sample>/<name> for a kompframe sample (never a path outside komp_dir), else None."""
        if s in self._komp_all and self._komp_dir and os.sep not in str(s):
            return next((p for p in (os.path.join(self._komp_dir, str(s), n) for n in names) if os.path.isfile(p)), None)

    def _komp_full(self, s, drop=False):
        """RGB pyramid of <komp_dir>/<sample>/image.ome.tiff for the graph's live 'Full' view: opened on first use, kept in a small LRU (max 6), closed on drop. None if absent."""
        with self._komp_full_lock:
            im = self._komp_full_cache.pop(s, None)
            if drop:
                self._komp_full_close(im); return None
            if im is None:
                p = self._komp_file(s, ('image.ome.tiff',))
                if p is None: return None
                from .tiff import PyramidImage
                im = PyramidImage(p)
            self._komp_full_cache[s] = im
            while len(self._komp_full_cache) > 6: self._komp_full_close(self._komp_full_cache.pop(next(iter(self._komp_full_cache))))
            return im

    @staticmethod
    def _komp_full_close(im):
        try: im and im._z.store.close()
        except Exception: pass

    # ── handler factory (closure over self) ───────────────────────────────────

    def _make_handler(self):
        srv = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_OPTIONS(self):
                self._respond(204)

            def do_GET(self):
                parsed = urlparse(self.path)
                qs     = parse_qs(parsed.query)
                sample_name = srv._sample_from_qs(qs)
                image = srv.images.get(sample_name)

                if image is None and parsed.path in ('/meta', '/tile', '/channel_tile', '/thumb'):
                    pending = sample_name in srv.sample_names and sample_name not in srv._sample_state
                    self._respond(503 if pending else 404, b'sample still connecting' if pending else b'unknown sample')
                    return

                if parsed.path == '/meta':
                    body = json.dumps(image.metadata).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/sennet_graph':
                    sid = qs.get('id', [''])[0]
                    if sid not in getattr(srv, '_sennet_ids', ()):   # only ids supplied via sample_metadata
                        self._respond(404, b'unknown sennet_id')
                        return
                    try:
                        from .provgraph import provapi
                        d = os.path.dirname(os.path.abspath(provapi.__file__))
                        body = json.dumps({'data': provapi.graph(sid), 'js': open(os.path.join(d, 'provgraph.js')).read(), 'css': open(os.path.join(d, 'provgraph.css')).read()}, default=str).encode()
                        self._respond(200, body, 'application/json')
                    except Exception as exc:
                        self._respond(502, f'{type(exc).__name__}: {exc}'.encode())

                elif parsed.path == '/komp_thumb':   # sidecar thumbnail of a kompframe sample that is not loaded in the viewer
                    s = qs.get('sample', [''])[0]
                    p = srv._komp_file(s, ('slide.jpeg',) if qs.get('kind') == ['slide'] else ('thumbnail.jpeg', 'thumbnail.tiff'))
                    if p is None:
                        self._respond(404, b'no thumbnail')
                        return
                    try:
                        import io
                        from PIL import Image
                        im = Image.open(p).convert('RGB'); im.thumbnail((min(int(qs.get('big', ['0'])[0]), 2048) or 256,) * 2, resample=Image.LANCZOS)
                        buf = io.BytesIO(); im.save(buf, format='JPEG', quality=85)
                        self._respond(200, buf.getvalue(), 'image/jpeg')
                    except Exception as exc:
                        self._respond(400, f'{type(exc).__name__}: {exc}'.encode())

                elif parsed.path in ('/komp_full_meta', '/komp_full_tile', '/komp_full_close'):   # live full-resolution view of a kompframe sample's image.ome.tiff (RGB only)
                    s = qs.get('sample', [''])[0]
                    try:
                        if parsed.path == '/komp_full_close': srv._komp_full(s, drop=True); self._respond(200, b'ok'); return
                        im = srv._komp_full(s)
                        if im is None: self._respond(404, b'no image.ome.tiff'); return
                        if parsed.path == '/komp_full_meta': self._respond(200, json.dumps(im.metadata).encode(), 'application/json')
                        else: self._respond(200, im.get_tile(int(qs['level'][0]), int(qs['row'][0]), int(qs['col'][0]), quality=max(1, min(95, int(qs.get('quality', ['85'])[0])))), 'image/jpeg')
                    except Exception as exc:
                        self._respond(400, f'{type(exc).__name__}: {exc}'.encode())

                elif parsed.path == '/komp_graph':
                    sid = qs.get('id', [''])[0]
                    kf = getattr(srv, '_kompframe', None)
                    if kf is None or sid not in srv._komp_samples:   # only samples present in the supplied kompframe
                        self._respond(404, b'unknown komp sample')
                        return
                    try:
                        from .kompgraph import kompapi
                        d = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'provgraph')
                        body = json.dumps({'data': kompapi.graph(sid, kf, srv._komp_meta, thumbs=srv._komp_thumb_url, slidepics=srv._komp_slide_url, rois=srv._komp_roi, fulls=lambda s: srv._komp_file(s, ('image.ome.tiff',)) is not None), 'js': open(os.path.join(d, 'provgraph.js')).read(), 'css': open(os.path.join(d, 'provgraph.css')).read()}, default=str).encode()
                        self._respond(200, body, 'application/json')
                    except Exception as exc:
                        self._respond(502, f'{type(exc).__name__}: {exc}'.encode())

                elif parsed.path == '/sample_status':
                    seen = set(qs.get('seen', []))
                    self._respond(200, json.dumps(srv.sample_status(seen), default=str).encode(), 'application/json')

                elif parsed.path == '/samples':
                    body = json.dumps({
                        'chosen_sample': srv.chosen_sample,
                        'samples': srv.sample_names,
                    }).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/active_users':
                    body = json.dumps({'users': srv.get_active_users(sample_name)}).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path.startswith('/local_gpu/'):
                    job = srv._gpu_job_get(qs)
                    what = parsed.path[len('/local_gpu/'):]
                    if job is None:
                        self._respond(404, b'no such job')
                    elif what == 'meta':
                        n_ch = int(job['feats'].shape[1])
                        meta = {k: job[k] for k in ('kind', 'sample', 'key', 'intercept')}
                        meta.update(n=int(job['nbr'].shape[0]), n_rows=int(job['feats'].shape[0]), S=int(job['nbr'].shape[1]), n_ch=n_ch,
                                    nq=int(len(job['qs'])), qs=job['qs'].tolist(), coef=job['coef'].tolist(),
                                    int8=job['feats'].dtype == np.int8)
                        self._respond(200, json.dumps(meta).encode(), 'application/json')
                    elif what == 'nbr':
                        self._respond(200, np.ascontiguousarray(job['nbr'], dtype='<i4').tobytes(), 'application/octet-stream')
                    elif what == 'cnt':
                        self._respond(200, np.ascontiguousarray(job['cnt'], dtype=np.uint8).tobytes(), 'application/octet-stream')
                    elif what == 'feat':
                        try:
                            c0, c1 = int(qs['c0'][0]), int(qs['c1'][0])
                            f = job['feats']
                            assert 0 <= c0 < c1 <= f.shape[1]
                        except Exception:
                            self._respond(400, b'bad channel range')
                            return
                        self._respond(200, np.ascontiguousarray(f[:, c0:c1]).tobytes(), 'application/octet-stream')
                    else:
                        self._respond(404, b'unknown')

                elif parsed.path == '/prompt_status':   # can ?sample= be point-prompted?
                    sample = parse_qs(parsed.query).get('sample', [''])[0]
                    try:
                        promptutils.load(srv.images.get(sample))
                        out = {'ok': True}
                    except Exception as exc:
                        out = {'ok': False, 'error': f'{type(exc).__name__}: {exc}'}
                    self._respond(200, json.dumps(out).encode(), 'application/json')

                elif parsed.path == '/inference_progress':
                    body = json.dumps(srv._inference_progress).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/roi_status':   # temporary ROI cache of this user for ?sample=
                    roi_api = getattr(srv.run_subtile_inference_fn, 'roi', None)
                    meta = roi_api.status(sample_name, srv.username) if roi_api and sample_name in srv.sample_names else None
                    body = json.dumps({'ok': roi_api is not None, 'meta': meta,
                                       'limits': getattr(roi_api, 'limits', None)}).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/stop':
                    srv._stopped = True  # signal immediately so _has_active_viewer sees it
                    self._respond(200, b'{}', 'application/json')
                    threading.Thread(target=srv.stop, daemon=True).start()

                elif parsed.path == '/xenium_meta':
                    xenium = srv.xenium_by_sample.get(sample_name)
                    if xenium is None:
                        self._respond(404)
                    else:
                        body = json.dumps(xenium.metadata).encode()
                        self._respond(200, body, 'application/json')

                elif parsed.path == '/xenium_cells_meta':
                    xenium_cells = srv.xenium_cells_by_sample.get(sample_name)
                    if xenium_cells is None:
                        self._respond(404)
                    else:
                        body = json.dumps(xenium_cells.metadata).encode()
                        self._respond(200, body, 'application/json')

                elif parsed.path == '/tile':
                    try:
                        level   = int(qs['level'][0])
                        row     = int(qs['row'][0])
                        col     = int(qs['col'][0])
                        quality = max(1, min(95, int(qs.get('quality', ['85'])[0])))
                        # MonochannelImage does not use JPEG quality — call without kwarg
                        if hasattr(image, 'dtype_kind'):
                            data = image.get_tile(level, row, col)
                        else:
                            data = image.get_tile(level, row, col, quality=quality)
                        if qs.get('rgb') and not hasattr(image, 'dtype_kind'): data = srv._rgb_process(qs['rgb'][0], sample_name, image, data, quality)
                        self._respond(200, data, 'image/jpeg' if not hasattr(image, 'dtype_kind') else 'image/png')
                    except Exception as e:
                        self._respond(400, str(e).encode())

                elif parsed.path == '/channel_tile':
                    try:
                        channel = int(qs['channel'][0])
                        level   = int(qs['level'][0])
                        row     = int(qs['row'][0])
                        col     = int(qs['col'][0])
                        data    = image.get_channel_tile(channel, level, row, col)
                        self._respond(200, data, 'image/png')
                    except Exception as e:
                        self._respond(400, str(e).encode())

                elif parsed.path == '/aligner_info':
                    try:
                        self._respond(200, json.dumps(srv._aligner_info(sample_name)).encode(), 'application/json')
                    except Exception as e:
                        self._respond(400, json.dumps({'ok': False, 'error': str(e)}).encode(), 'application/json')

                elif parsed.path == '/aligner_image':
                    try:
                        which = 'secondary' if qs.get('which', ['primary'])[0] == 'secondary' else 'primary'
                        self._respond(200, srv._aligner_image(sample_name, which)[0], 'image/png')
                    except Exception as e:
                        self._respond(400, str(e).encode())

                elif parsed.path == '/thumb':
                    try:
                        ready = getattr(image, '_thumb_ready', None)
                        if ready is not None:
                            ready.wait(timeout=120)
                        big = min(int(qs.get('big', ['0'])[0]), 2048)   # big=<px>: larger preview from the smallest pyramid level that is >= px (ignores the 256px sidecar thumb)
                        data = None if big else image.thumb
                        if data is None:
                            level = int(qs.get('level', [str(image.n_levels - 1)])[0])
                            size = int(qs.get('size', ['256'])[0])
                            if big:
                                size = big; level = max([i for i, m in image.levels.items() if max(m['shape'][:2]) >= big] or [0])
                            data = image.get_level_thumbnail(level, size=size)
                        self._respond(200, data, 'image/jpeg')
                    except Exception as e:
                        self._respond(400, str(e).encode())

                elif parsed.path == '/xenium_tile':
                    xenium = srv.xenium_by_sample.get(sample_name)
                    if xenium is None:
                        self._respond(404)
                    else:
                        try:
                            grid = int(qs['grid'][0])
                            level = int(qs['level'][0])
                            row = int(qs['row'][0])
                            col = int(qs['col'][0])
                            genes = [gene for gene in qs.get('genes', [''])[0].split(',') if gene]
                            body = json.dumps({
                                'points': xenium.get_tile_transcripts(grid, level, row, col, genes)
                            }).encode()
                            self._respond(200, body, 'application/json')
                        except Exception as e:
                            self._respond(400, str(e).encode())

                elif parsed.path == '/xenium_cells':
                    xenium_cells = srv.xenium_cells_by_sample.get(sample_name)
                    if xenium_cells is None:
                        self._respond(404)
                    else:
                        try:
                            level = int(qs['level'][0])
                            row = int(qs['row'][0])
                            col = int(qs['col'][0])
                            body = json.dumps({
                                'cells': xenium_cells.get_tile_cells(level, row, col)
                            }).encode()
                            self._respond(200, body, 'application/json')
                        except Exception as e:
                            self._respond(400, str(e).encode())
                elif parsed.path == '/tile_coords':
                    fn = srv._tile_coords_fn
                    if fn is None:
                        self._respond(404, b'no tile_coords_fn')
                    else:
                        try:
                            result = fn(sample_name)
                            xs = result.get('x', [])
                            ys = result.get('y', [])
                            if hasattr(xs, 'tolist'): xs = xs.tolist()
                            if hasattr(ys, 'tolist'): ys = ys.tolist()
                            body = json.dumps({'x': xs, 'y': ys}).encode()
                            self._respond(200, body, 'application/json')
                        except Exception as e:
                            self._respond(500, str(e).encode())

                elif parsed.path == '/visium_genes':
                    ad = srv._visium_ads.get(sample_name)
                    gene = qs.get('gene', [None])[0]
                    if ad is None or gene is None:
                        self._respond(404, b'no visium data for sample or gene missing')
                    elif gene not in ad.var_names:
                        self._respond(404, ('gene not found: ' + gene).encode())
                    else:
                        try:
                            import numpy as _np
                            xs  = ad.obs['x'].values.tolist()
                            ys  = ad.obs['y'].values.tolist()
                            col = ad[:, gene].X
                            if hasattr(col, 'toarray'):
                                col = col.toarray().ravel()
                            else:
                                col = _np.asarray(col).ravel()
                            body = json.dumps({
                                'x':         xs,
                                'y':         ys,
                                'values':    col.tolist(),
                                'spot_size': float(ad.uns.get('spot_size', 100)),
                            }).encode()
                            self._respond(200, body, 'application/json')
                        except Exception as e:
                            self._respond(500, str(e).encode())

                elif parsed.path == '/annotation_layers':
                    body = srv._annotation_layers_json.encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/annotations/load':
                    sample = qs.get('sample', [srv.chosen_sample])[0]
                    try:
                        bucket = srv.load_annotations(sample)
                        body = json.dumps({'ok': True, 'sample': sample, 'class_colors': srv.class_colors, **bucket}).encode()
                        self._respond(200, body, 'application/json')
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                        self._respond(200, body, 'application/json')

                elif parsed.path == '/annotations/summary':
                    # Cross-sample annotation-coverage counts for the Metadata
                    # tab's overview table (fed to the client once at boot).
                    # Library counts are read from disk when a sample hasn't
                    # been visited this session; pos/neg stroke counts reflect
                    # whatever the server currently knows (there is no
                    # session-independent persistence for draw+/draw- strokes
                    # outside the opt-in named 'Save classifier' flow).
                    try:
                        summary = {}
                        for sample in srv.sample_names:
                            counts = srv._annotation_counts(sample)
                            strokes = srv.strokes_by_sample.get(sample, {})
                            counts['positive_strokes'] = srv._stroke_group_count(strokes.get('strokes_positive'))
                            counts['negative_strokes'] = srv._stroke_group_count(strokes.get('strokes_negative'))
                            summary[sample] = counts
                        body = json.dumps({'ok': True, 'summary': summary}).encode()
                        self._respond(200, body, 'application/json')
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                        self._respond(200, body, 'application/json')

                elif parsed.path == '/annotations/export':
                    # QuPath-compatible GeoJSON export (task.md §13).
                    # ?sample=NAME (or 'all' for every open sample) &include=library,positive,negative
                    sample_q = qs.get('sample', [srv.chosen_sample])[0]
                    include = set((qs.get('include', ['library,positive,negative'])[0]).split(','))
                    samples = srv.sample_names if sample_q == 'all' else [sample_q]
                    features = []
                    for s in samples:
                        bucket = srv.annotations_by_sample.get(s, {})
                        for cls in ('library', 'positive', 'negative'):
                            if cls not in include:
                                continue
                            for ann in bucket.get(cls, []):
                                feat = srv._annotation_to_geojson_feature(ann)
                                feat['properties']['slide_id'] = s
                                features.append(feat)
                    fc = {'type': 'FeatureCollection', 'features': features}
                    body = json.dumps(fc).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/cell_profile':
                    xenium = srv.xenium_by_sample.get(sample_name)
                    if xenium is None:
                        self._respond(404, b'no transcripts for this sample')
                    else:
                        try:
                            he_x      = float(qs['x'][0])
                            he_y      = float(qs['y'][0])
                            he_radius = float(qs.get('radius', ['40'])[0])
                            result    = xenium.get_cell_profile(he_x, he_y, he_radius)
                            body      = json.dumps(result).encode()
                            self._respond(200, body, 'application/json')
                        except Exception as e:
                            self._respond(400, str(e).encode())

                elif parsed.path == '/classifier_names':
                    if srv.list_names_fn is None:
                        body = json.dumps([]).encode()
                    else:
                        try:
                            names = list(srv.list_names_fn())
                            body  = json.dumps(names).encode()
                        except Exception as exc:
                            body = json.dumps({'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/channels/list':
                    body = json.dumps(srv.list_channel_presets()).encode()
                    self._respond(200, body, 'application/json')

                elif parsed.path == '/secondary_tile':
                    sec_image = srv.secondary_images.get(sample_name)
                    if sec_image is None:
                        self._respond(404)
                    else:
                        try:
                            level   = int(qs['level'][0])
                            row     = int(qs['row'][0])
                            col     = int(qs['col'][0])
                            quality = max(1, min(95, int(qs.get('quality', ['85'])[0])))
                            if hasattr(sec_image, 'n_channels'):
                                data = sec_image.get_rgb_tile(level, row, col, quality=quality)
                            else:
                                data = sec_image.get_tile(level, row, col, quality=quality)
                            self._respond(200, data, 'image/jpeg')
                        except Exception as e:
                            self._respond(400, str(e).encode())

                elif parsed.path == '/secondary_channel_tile':
                    sec_image = srv.secondary_images.get(sample_name)
                    if sec_image is None or not hasattr(sec_image, 'n_channels'):
                        self._respond(404)
                    else:
                        try:
                            channel = int(qs['channel'][0])
                            level   = int(qs['level'][0])
                            row     = int(qs['row'][0])
                            col     = int(qs['col'][0])
                            data    = sec_image.get_channel_tile(channel, level, row, col)
                            self._respond(200, data, 'image/png')
                        except Exception as e:
                            self._respond(400, str(e).encode())

                elif parsed.path == '/mono_tile':
                    # Single-channel greyscale PNG tile — use the requested sample's image
                    _mono_img = srv.images.get(sample_name)
                    if _mono_img is None or not hasattr(_mono_img, 'dtype_kind'):
                        self._respond(404, b'not a monochannel image')
                    else:
                        try:
                            level = int(qs['level'][0])
                            row   = int(qs['row'][0])
                            col   = int(qs['col'][0])
                            data  = _mono_img.get_tile(level, row, col)
                            self._respond(200, data, 'image/png')
                        except Exception as e:
                            self._respond(400, str(e).encode())

                elif parsed.path == '/mono_lut':
                    # 256-entry RGBA LUT — sample-agnostic; find any MonochannelImage
                    _mono_img = next(
                        (img for img in srv.images.values() if hasattr(img, 'get_lut')),
                        None
                    )
                    if _mono_img is None:
                        self._respond(404, b'no monochannel image available')
                    else:
                        try:
                            cmap_name = qs.get('cmap', ['viridis'])[0]
                            lut = _mono_img.get_lut(cmap_name)
                            body = json.dumps({'lut': lut}).encode()
                            self._respond(200, body, 'application/json')
                        except Exception as e:
                            self._respond(400, str(e).encode())

                else:
                    self._respond(404)

            def do_POST(self):
                n    = int(self.headers.get('Content-Length', 0))
                body = self.rfile.read(n)
                parsed = urlparse(self.path)

                if parsed.path == '/local_gpu/result':   # raw little-endian float32 probabilities
                    job = srv._gpu_job_get(parse_qs(parsed.query))
                    if job is None or len(body) != 4 * job['nbr'].shape[0]:
                        self._respond(400, b'bad job or result size')
                        return
                    job['probs'] = np.frombuffer(body, dtype='<f4').astype(np.float32)
                    job['done'].set()
                    self._respond(200, b'ok')
                    return

                try:
                    data = json.loads(body)
                except Exception:
                    self._respond(400, b'bad json')
                    return

                if parsed.path in ('/local_gpu/progress', '/local_gpu/fail'):
                    job = srv._gpu_job_get(parse_qs(parsed.query))
                    if job is None:
                        self._respond(404, b'no such job')
                        return
                    if parsed.path == '/local_gpu/fail':
                        print(f"[local-gpu] browser reported failure: {str(data.get('error'))[:300]}")
                        job['done'].set()   # probs stays None -> server-side fallback
                    else:
                        srv._inference_progress = {**srv._inference_progress, 'phase': 'local_gpu',
                            'message': str(data.get('message', ''))[:200],
                            'fraction': data.get('fraction') if isinstance(data.get('fraction'), (int, float)) else None}
                    self._respond(200, b'ok')
                    return

                if parsed.path == '/click':
                    next_clicks = []
                    if isinstance(data, dict) and isinstance(data.get('clicks'), list):
                        next_clicks = data.get('clicks', [])
                    elif isinstance(data, list):
                        next_clicks = data
                    elif isinstance(data, dict):
                        next_clicks = [data]

                    srv.clicks.clear()
                    srv.clicks.extend(next_clicks)

                elif parsed.path == '/strokes':
                    if isinstance(data, dict) and 'by_sample' in data:
                        # New format: strokes organized by sample
                        by_sample = data.get('by_sample', {})
                        for sample, sample_strokes_data in by_sample.items():
                            if sample in srv.strokes_by_sample:
                                pos = list(sample_strokes_data.get('strokes_positive', []))
                                neg = list(sample_strokes_data.get('strokes_negative', []))
                                srv.strokes_by_sample[sample]['strokes_positive'] = pos
                                srv.strokes_by_sample[sample]['strokes_negative'] = neg
                                if not pos and not neg:   # Clear all / Clear sample -> drop this user's patch cache
                                    srv._clear_subtile_cache([sample])
                    else:
                        # Legacy format: single sample strokes
                        next_positive = []
                        next_negative = []
                        if isinstance(data, dict):
                            next_positive = list(data.get('strokes_positive', []))
                            next_negative = list(data.get('strokes_negative', []))
                        elif isinstance(data, list):
                            # Backward compatibility with legacy single-list payload.
                            next_positive = list(data)

                        sample_strokes = srv.strokes_by_sample.get(srv.chosen_sample)
                        if sample_strokes:
                            sample_strokes['strokes_positive'].clear()
                            sample_strokes['strokes_positive'].extend(next_positive)
                            sample_strokes['strokes_negative'].clear()
                            sample_strokes['strokes_negative'].extend(next_negative)
                            if not next_positive and not next_negative:
                                srv._clear_subtile_cache([srv.chosen_sample])

                elif parsed.path == '/choose_sample':
                    sample = data.get('sample') if isinstance(data, dict) else None
                    if sample is None:
                        self._respond(400, b'missing sample')
                        return
                    try:
                        srv.set_sample(sample)
                    except KeyError:
                        self._respond(404, b'unknown sample')
                        return

                elif parsed.path == '/save_classifier':
                    name = data.get('name', '').strip() if isinstance(data, dict) else ''
                    # Sanitize before it's used to build a filesystem path in save_fn
                    # (classifierPaths/{name}.pklz) — a raw '/' or '..' would otherwise
                    # let a client write/read outside classifierPaths.
                    name = srv._safe_filename_component(name) if name else name
                    if not name:
                        body = json.dumps({'ok': False, 'error': 'missing name'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    if srv.save_fn is None:
                        body = json.dumps({'ok': False, 'error': 'save not configured'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try: 
                        srv.save_fn(strokes_by_sample=srv.strokes_by_sample, clfname=name)
                        body = json.dumps({'ok': True}).encode()
                    except Exception as exc:
                        import traceback; traceback.print_exc()
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/load_classifier':
                    name = data.get('name', '').strip() if isinstance(data, dict) else ''
                    # See /save_classifier above: same path-traversal sanitization.
                    name = srv._safe_filename_component(name) if name else name
                    if not name:
                        body = json.dumps({'ok': False, 'error': 'missing name'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    if srv.load_fn is None:
                        body = json.dumps({'ok': False, 'error': 'load not configured'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try:
                        result = srv.load_fn(clfname=name)
                        # load_fn may return (drawings, clf) or just clf
                        if isinstance(result, tuple) and len(result) == 2:
                            drawings, _clf = result
                        else:
                            drawings = None
                        if drawings and isinstance(drawings, dict):
                            for sample, sample_strokes in drawings.items():
                                if sample in srv.strokes_by_sample and isinstance(sample_strokes, dict):
                                    srv.strokes_by_sample[sample]['strokes_positive'] = list(sample_strokes.get('strokes_positive', []))
                                    srv.strokes_by_sample[sample]['strokes_negative'] = list(sample_strokes.get('strokes_negative', []))
                        srv._clear_subtile_cache()   # new classifier/annotations loaded -> drop this user's patch cache
                        body = json.dumps({'ok': True, 'strokes_by_sample': drawings or {}}).encode()
                    except Exception as exc:
                        import traceback; traceback.print_exc()
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/aligner_autotune':
                    try:
                        body = json.dumps(srv._aligner_autotune(str(data.get('sample', srv.chosen_sample)), data.get('M'))).encode()
                    except Exception as _exc:
                        body = json.dumps({'ok': False, 'error': str(_exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/aligner_save':
                    try:
                        result = srv._aligner_save(str(data.get('sample', srv.chosen_sample)), data.get('M'))
                        body = json.dumps(result).encode()
                    except Exception as _exc:
                        body = json.dumps({'ok': False, 'error': str(_exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/align':
                    sample = data.get('sample', srv.chosen_sample) if isinstance(data, dict) else srv.chosen_sample
                    try:
                        manual_dx = data.get('manual_dx') if isinstance(data, dict) else None
                        manual_dy = data.get('manual_dy') if isinstance(data, dict) else None
                        if manual_dx is not None and manual_dy is not None:
                            result = srv._apply_manual_shift(str(sample), float(manual_dx), float(manual_dy))
                        else:
                            viewport = data.get('viewport') if isinstance(data, dict) else None
                            result = srv._compute_alignment(str(sample), viewport)
                        body = json.dumps({'ok': True, **result}).encode()
                    except Exception as _exc:
                        import traceback as _tb; _tb.print_exc()
                        body = json.dumps({'ok': False, 'error': str(_exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/annotations/save':
                    # task.md §8: autosave / manual-save / on-slide-switch flush.
                    # Independent of the named 'Save classifier' flow (§15 misc).
                    sample = data.get('sample') if isinstance(data, dict) else None
                    if not sample:
                        body = json.dumps({'ok': False, 'error': 'missing sample'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try:
                        srv.save_annotations(
                            sample,
                            library=data.get('library'),
                            positive=data.get('positive'),
                            negative=data.get('negative'),
                        )
                        if data.get('class_colors'):
                            srv.save_class_colors(data.get('class_colors'))
                        body = json.dumps({'ok': True}).encode()
                    except Exception as exc:
                        import traceback; traceback.print_exc()
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/history_log':
                    # task.md §9: persistent flush of the status-bar message history.
                    entries = data.get('entries', []) if isinstance(data, dict) else []
                    try:
                        srv.append_history_log(entries)
                        body = json.dumps({'ok': True}).encode()
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/settings/save':
                    # Settings panel close: persist the full current settings
                    # to this user's .<username>-dianne-settings.json.
                    try:
                        srv.save_user_settings(data.get('settings') if isinstance(data, dict) else None)
                        body = json.dumps({'ok': True}).encode()
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/channels/save':
                    name = data.get('name', '').strip() if isinstance(data, dict) else ''
                    if not name:
                        body = json.dumps({'ok': False, 'error': 'missing name'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try:
                        srv.save_channel_preset(name, data.get('channels'))
                        body = json.dumps({'ok': True}).encode()
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/channels/load':
                    name = data.get('name', '').strip() if isinstance(data, dict) else ''
                    if not name:
                        body = json.dumps({'ok': False, 'error': 'missing name'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try:
                        channels = srv.load_channel_preset(name)
                        body = json.dumps({'ok': True, 'channels': channels}).encode()
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/annotations/reset_colors':
                    # "Reset colors" button: clear the current user's saved
                    # class-color file (namespaced per username).
                    try:
                        srv.reset_class_colors()
                        body = json.dumps({'ok': True}).encode()
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/annotations/contours':
                    # "Show contours" / "Add" buttons: extract contour polygons
                    # from the already-computed inference overlay (no re-running
                    # inference — see ViewerServer.generate_contours).
                    try:
                        geojson = srv.generate_contours(
                            xi=data.get('xi') or [],
                            yi=data.get('yi') or [],
                            pi=data.get('pi') or [],
                            delta=float(data.get('delta', 448)),
                            cutoff=float(data.get('cutoff', 0.5)),
                            sigma=float(data.get('sigma', 75)),
                            min_area=float(data.get('min_area', 10**6)),
                            full_width=int(data.get('full_width')),
                            full_height=int(data.get('full_height')),
                        )
                        body = json.dumps({'ok': True, 'geojson': geojson}).encode()
                    except Exception as exc:
                        import traceback; traceback.print_exc()
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/prompt_mask':
                    try:
                        out = {'ok': True, **promptutils.run(
                            srv.images.get(data.get('sample')), data.get('points') or [], data.get('neg_points') or [],
                            **{k: data[k] for k in ('alpha', 'max_frac', 'connected', 'scale') if k in data})}
                    except Exception as exc:
                        out = {'ok': False, 'error': str(exc)}
                    self._respond(200, json.dumps(out).encode(), 'application/json')
                    return

                elif parsed.path == '/annotations/export_map':
                    try:
                        path = srv.export_prob_map(
                            data.get('sample'), data.get('class_name'), data.get('xi') or [], data.get('yi') or [],
                            data.get('pi') or [], float(data.get('delta', 0)))
                        body = json.dumps({'ok': True, 'path': path}).encode()
                    except Exception as exc:
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                    self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/run_inference':
                    if srv.run_inference_fn is None:
                        body = json.dumps({'ok': False, 'error': 'run_inference not configured'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    active_sample = (
                        data.get('active_sample', srv.chosen_sample)
                        if isinstance(data, dict) else srv.chosen_sample
                    )
                    # Submit to the dedicated inference worker thread so that
                    # Numba/TBB always runs in the same persistent thread.
                    result_event = threading.Event()
                    result_box   = {}
                    try:
                        srv._inference_queue.put_nowait((
                            srv.run_inference_fn,
                            {'strokes_by_sample': srv.strokes_by_sample,
                             'active_sample': active_sample,
                             '_local_gpu': bool(isinstance(data, dict) and data.get('local_gpu'))},
                            result_event,
                            result_box,
                        ))
                    except queue.Full:
                        body = json.dumps({'ok': False, 'error': 'inference already running'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    result_event.wait()  # block HTTP handler thread until done
                    if result_box.get('cancelled'):
                        body = json.dumps({'ok': False, 'cancelled': True, 'error': 'Cancelled by user'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    if 'error' in result_box:
                        import traceback as _tb
                        _tb.print_exc()
                        body = json.dumps({'ok': False, 'error': str(result_box['error'])}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try:
                        result = result_box['result']
                        if not isinstance(result, dict):
                            raise ValueError('run_inference_fn must return a dict')
                        sample_out = result.get('sample', active_sample)
                        xi = [float(v) for v in result['xi']]
                        yi = [float(v) for v in result['yi']]
                        pi = [float(v) for v in result['pi']]
                        style = {
                            'delta':     float(result.get('delta', 448)),
                            'alpha':     float(result.get('alpha', 0.5)),
                            'colorLow':  str(result.get('color_low',  '#FFA500')),
                            'colorHigh': str(result.get('color_high', '#0000FF')),
                        }
                        payload = {'ok': True, 'sample': sample_out,
                                   'overlay': {'xi': xi, 'yi': yi, 'pi': pi, 'style': style}}
                        body = json.dumps(payload).encode()
                        self._respond(200, body, 'application/json')
                    except Exception as exc:
                        import traceback
                        traceback.print_exc()
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                        self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/run_subtile_inference':
                    # Same protocol as /run_inference (flush strokes client-side first,
                    # then this trains/reuses the tile-level classifier and runs the
                    # finer-grained GPU subtile pass — see dianne_utils.utils.makeSubtileRunFn).
                    if srv.run_subtile_inference_fn is None:
                        body = json.dumps({'ok': False, 'error': 'run_subtile_inference not configured'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    active_sample = (
                        data.get('active_sample', srv.chosen_sample)
                        if isinstance(data, dict) else srv.chosen_sample
                    )
                    result_event = threading.Event()
                    result_box   = {}
                    use_roi = bool(isinstance(data, dict) and data.get('roi'))   # train/infer on the cached temporary ROI
                    try:
                        srv._inference_queue.put_nowait((
                            srv.run_subtile_inference_fn,
                            {'strokes_by_sample': srv.strokes_by_sample,
                             'active_sample': active_sample,
                             **({'roi': True} if use_roi else {}),
                             '_local_gpu': bool(isinstance(data, dict) and data.get('local_gpu'))},
                            result_event,
                            result_box,
                        ))
                    except queue.Full:
                        body = json.dumps({'ok': False, 'error': 'inference already running'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    result_event.wait()  # block HTTP handler thread until done
                    if result_box.get('cancelled'):
                        body = json.dumps({'ok': False, 'cancelled': True, 'error': 'Cancelled by user'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    if 'error' in result_box:
                        import traceback as _tb
                        _tb.print_exc()
                        body = json.dumps({'ok': False, 'error': str(result_box['error'])}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try:
                        result = result_box['result']
                        if not isinstance(result, dict):
                            raise ValueError('run_subtile_inference_fn must return a dict')
                        sample_out = result.get('sample', active_sample)
                        xi = [float(v) for v in result['xi']]
                        yi = [float(v) for v in result['yi']]
                        pi = [float(v) for v in result['pi']]
                        style = {
                            'delta':     float(result.get('delta', 32)),
                            'alpha':     float(result.get('alpha', 0.5)),
                            'colorLow':  str(result.get('color_low',  '#FFA500')),
                            'colorHigh': str(result.get('color_high', '#0000FF')),
                        }
                        payload = {'ok': True, 'sample': sample_out,
                                   'overlay': {'xi': xi, 'yi': yi, 'pi': pi, 'style': style}}
                        body = json.dumps(payload).encode()
                        self._respond(200, body, 'application/json')
                    except Exception as exc:
                        import traceback
                        traceback.print_exc()
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                        self._respond(200, body, 'application/json')
                    return

                elif parsed.path == '/search':
                    # Re-train the tile-level classifier on the latest +/- strokes
                    # (across every sample, already flushed by the client before
                    # this POST) and propose an uncurated patch to review next —
                    # see dianne_utils.utils.makeSearchFn.
                    if srv.run_search_fn is None:
                        body = json.dumps({'ok': False, 'error': 'search not configured'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    result_event = threading.Event()
                    result_box   = {}
                    try:
                        srv._inference_queue.put_nowait((
                            srv.run_search_fn,
                            {'strokes_by_sample': srv.strokes_by_sample},
                            result_event,
                            result_box,
                        ))
                    except queue.Full:
                        body = json.dumps({'ok': False, 'error': 'inference already running'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    result_event.wait()  # block HTTP handler thread until done
                    if result_box.get('cancelled'):
                        body = json.dumps({'ok': False, 'cancelled': True, 'error': 'Cancelled by user'}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    if 'error' in result_box:
                        import traceback as _tb
                        _tb.print_exc()
                        body = json.dumps({'ok': False, 'error': str(result_box['error'])}).encode()
                        self._respond(200, body, 'application/json')
                        return
                    try:
                        result = result_box['result']
                        if result is None:
                            body = json.dumps({'ok': False,
                                'error': 'No proposal available (need at least one positive and one '
                                         'negative annotation, and at least one uncurated patch left).'}).encode()
                            self._respond(200, body, 'application/json')
                            return
                        payload = {
                            'ok': True,
                            'sample': str(result['sample']),
                            'bbox': {
                                'x0': float(result['x0']), 'y0': float(result['y0']),
                                'x1': float(result['x1']), 'y1': float(result['y1']),
                            },
                            'probability': float(result.get('probability', 0.0)),
                        }
                        overlay = result.get('overlay')
                        if overlay:
                            payload['overlay'] = {
                                'xi': [float(v) for v in overlay['xi']],
                                'yi': [float(v) for v in overlay['yi']],
                                'pi': [float(v) for v in overlay['pi']],
                                'style': {
                                    'delta':     float(overlay.get('delta', 448)),
                                    'alpha':     float(overlay.get('alpha', 0.5)),
                                    'colorLow':  str(overlay.get('color_low',  '#FFA500')),
                                    'colorHigh': str(overlay.get('color_high', '#0000FF')),
                                },
                            }
                        body = json.dumps(payload).encode()
                        self._respond(200, body, 'application/json')
                    except Exception as exc:
                        import traceback
                        traceback.print_exc()
                        body = json.dumps({'ok': False, 'error': str(exc)}).encode()
                        self._respond(200, body, 'application/json')
                    return

                elif parsed.path in ('/roi_compute', '/roi_clear'):
                    roi_api = getattr(srv.run_subtile_inference_fn, 'roi', None)
                    out = {'ok': False, 'error': 'ROI not supported'}
                    sample = data.get('sample') if isinstance(data, dict) else None
                    if roi_api is not None and sample in srv.sample_names:
                        try:
                            if parsed.path == '/roi_clear':
                                roi_api.clear(sample, srv.username)
                                out = {'ok': True}
                            else:
                                box = [float(v) for v in data['box']]
                                kw = dict(active_sample=sample, box=box, tile_px=float(data['tile_px']),
                                          in_mpp=float(data['in_mpp']), target_mpp=float(data['target_mpp']),
                                          image=srv.images.get(sample),
                                          max_px=int(data.get('max_px') or 0) or None, max_resized=int(data.get('max_resized') or 0) or None)
                                result_event, result_box = threading.Event(), {}
                                srv._inference_queue.put_nowait((roi_api.compute, kw, result_event, result_box))
                                result_event.wait()
                                if result_box.get('cancelled'):
                                    out = {'ok': False, 'cancelled': True, 'error': 'Cancelled by user'}
                                elif 'error' in result_box:
                                    out = {'ok': False, 'error': str(result_box['error'])}
                                else:
                                    out = {'ok': True, 'meta': result_box['result']}
                        except queue.Full:
                            out = {'ok': False, 'error': 'inference already running'}
                        except Exception as exc:
                            out = {'ok': False, 'error': str(exc)}
                    elif roi_api is not None:
                        out = {'ok': False, 'error': 'unknown sample'}
                    self._respond(200, json.dumps(out).encode(), 'application/json')
                    return

                elif parsed.path == '/cancel_inference':
                    # Esc in the UI: sets a flag a supports_cancel run_*_inference_fn
                    # polls between its slower steps, so the blocked HTTP handler
                    # thread for the in-flight request (see result_event.wait() above)
                    # returns promptly instead of running to completion or hanging.
                    srv._cancel_event.set()
                    self._respond(200, json.dumps({'ok': True}).encode(), 'application/json')
                    return

                self._respond(200, b'ok')

            # ── helpers ───────────────────────────────────────────────────────

            def _respond(self, status, body=b'', content_type='text/plain'):
                self.send_response(status)
                self.send_header('Content-Type',                  content_type)
                self.send_header('Content-Length',                str(len(body)))
                self.send_header('Access-Control-Allow-Origin',   '*')
                self.send_header('Access-Control-Allow-Methods',  'GET, POST, OPTIONS')
                self.send_header('Access-Control-Allow-Headers',  'Content-Type')
                self.end_headers()
                if body:
                    self.wfile.write(body)

            def log_message(self, *a):
                pass

            def handle_error(self, request, client_address):
                pass  # silence ConnectionResetError / BrokenPipeError from aborted tile fetches

        return Handler