
import os
import json
import psutil
import tifffile
import numpy as np
import pandas as pd
import cv2
from tqdm.auto import tqdm
from IPython.display import display, HTML
import pickle

from dianne_core import loadAd, preparePatchesWSI, getPatchRepresentation, trainClassifier
from dianne_core import loadDataAndPreparePatches

from joblib import Parallel, delayed

import numpy as np
import pandas as pd
from matplotlib import pyplot as plt
from matplotlib.patches import Rectangle
from matplotlib.collections import PatchCollection
from collections import defaultdict
import scipy
from skimage.measure import label
from scipy.spatial import KDTree

from sklearn.metrics import roc_curve, auc, roc_auc_score
from sklearn.metrics import precision_recall_curve, average_precision_score

from dianne_core import PCMA
from dianne_core import inferProbFast
from .interpolation import interpolate_points as interpolatePoints
from .stqutils import get_metrics

class InferenceCancelled(Exception):
    """Raised cooperatively by a run_*_inference_fn when its cancel_event is
    set (see ViewerServer / POST /cancel_inference) -- lets a slow feature
    extraction or training loop stop between checkpoints instead of running
    to completion with no way to abort."""

def createH2(slide, mpath=None, mpp=0.2208187960959237):
    df_temp = pd.read_csv(f'{mpath}/{slide}.matrix-H.csv', header=None)
    df_temp.iloc[:2,:2] *= 0.25 / mpp
    sname = f'{mpath}/{slide}.matrix-H-2.csv'
    if not os.path.isfile(sname):
        df_temp.to_csv(sname, index=False, header=False)
    return

def assign_nearest_shape(
    df: pd.DataFrame,
    contours: dict,
    x_col: str = "x_centroid",
    y_col: str = "y_centroid",
    id_col: str = "nearest_shape_id",
    dist_col: str = "nearest_shape_dist",
    inside_col: str = "inside_shape",
) -> pd.DataFrame:
    """
    Assign each cell the ID of the nearest shape contour, the distance to it,
    and whether the cell is inside or outside that shape.

    For each cell, the distance is computed as the minimum Euclidean distance
    from the cell's (x, y) position to any point on any shape's contour.
    A cell is considered "inside" if it falls within the polygon defined by
    its nearest shape's contour.

    Parameters
    ----------
    df : pd.DataFrame
        DataFrame with columns x_col and y_col (cell centroids).
    contours : dict
        Mapping of shape_id -> np.ndarray of shape (N_points, 2),
        where each row is an (x, y) contour point.
    x_col : str
        Column name for x coordinates in df.
    y_col : str
        Column name for y coordinates in df.
    id_col : str
        Name of the output column for nearest shape ID.
    dist_col : str
        Name of the output column for distance to nearest shape.
    inside_col : str
        Name of the output column for inside/outside flag (bool).

    Returns
    -------
    pd.DataFrame
        Input DataFrame with three new columns: id_col, dist_col, and inside_col.
    """
    # Stack all contour points into one array, tracking which shape each belongs to
    all_points = []
    all_ids = []
    for shape_id, contour in contours.items():
        contour = np.asarray(contour)
        all_points.append(contour)
        all_ids.extend([shape_id] * len(contour))

    all_points = np.vstack(all_points)  # (total_points, 2)
    all_ids = np.array(all_ids)         # (total_points,)

    # Build a single KDTree over all contour points
    tree = KDTree(all_points)

    # Query the tree for every cell centroid in one shot
    cell_coords = df[[x_col, y_col]].to_numpy()  # (n_cells, 2)
    distances, indices = tree.query(cell_coords, workers=-1)  # parallel

    df = df.copy()
    df[id_col] = all_ids[indices]
    df[dist_col] = distances

    # Pre-format contours for cv2: each must be (N, 1, 2) int32
    cv2_contours = {
        shape_id: np.asarray(contour, dtype=np.float32).reshape(-1, 1, 2)
        for shape_id, contour in contours.items()
    }

    # Check inside/outside for each cell against its nearest shape
    inside = np.empty(len(df), dtype=bool)
    nearest_ids = df[id_col].to_numpy()

    for i, (point, shape_id) in enumerate(zip(cell_coords, nearest_ids)):
        # pointPolygonTest returns: +1 inside, 0 on boundary, -1 outside
        result = cv2.pointPolygonTest(
            cv2_contours[shape_id],
            (float(point[0]), float(point[1])),
            measureDist=False,
        )
        inside[i] = result >= 0  # True if inside or on boundary

    df[inside_col] = inside
    return df

def test5(PCMA_alpha, patch_size_=8, train_samples=[], test_samples=[], field='Fibrous-tissue', cl='Fibrous',
         annopath = '/projects/activities/kappsen-tmc/USERS/domans/differential-annotator-dev/expert-annotation', classifierPaths=None,
         patchCoordinates=None, tile_size=None, ads=None, samples=None, qs=None, mpp=None, ts=None, scale=1., n_bootstrap=100):
    print(f'PCMA: {PCMA_alpha}')
    y_true_all, y_pred_all = [], []
    pth = 0.5
    ath = 0.0
    aurocs, auprcs, recalls, precisions, f1_scores, accuracies, fprs = [], [], [], [], [], [], []
    for ic in range(5):
        strokes_by_sample = loadGUIClassifier(classifierPaths, f'{cl}1.0', return_drawings=True, verbose=False)[0]
        
        body_overlap = 0.25
        subset_strokes_by_sample = {}
        seed = ic
        np.random.seed(seed)
        for sample in train_samples:
            subset_strokes_by_sample[sample] = {}
            for k in ['strokes_positive', 'strokes_negative']:
                sub_ = strokes_by_sample[sample][k]
                n_ = len(sub_)
                idx = np.random.choice(np.arange(n_), n_ // 2, replace=False)
                subset_strokes_by_sample[sample][k] = [v for i, v in enumerate(sub_) if i in idx]
        clf = getClassifierForFromStrokes(subset_strokes_by_sample, patchCoordinates, tile_size, body_overlap, patch_size_,
                                        ads, samples, qs, augFunc=PCMA, alpha=PCMA_alpha, seed=0)[0]
    
        for infSample in test_samples:
            x, y, p = inferProbFast(ads[infSample], clf, qs, tsize=ts/mpp, R=2, erode=False, verbose=False)
            mfile = f'{annopath}/{infSample.replace("-", "_")}-{field}.tiff'
            
            M = 4
            xi, yi, pi = interpolatePoints(x, y, p, multiplier=M)
            means = get_tile_mask_means3_fast(mfile, int(ts/M), mpp, np.vstack([xi, yi]).T.round(0).astype(int), scale=scale, verbose=False)
            result = {'sample': infSample, 'manual_annotation': np.mean(means)}
            y_pred = pd.Series(pi)
            y_true = pd.Series(means)

            y_true_all.append(y_true)
            y_pred_all.append(y_pred)

            result.update(get_metrics(y_pred, y_true, pth, ath, prefix='dianne_', verbose=False))
            try:
                auroc = roc_auc_score(y_true > 0., y_pred)
                auprc = average_precision_score(y_true > 0., y_pred)
                result.update({'auroc': auroc, 'auprc': auprc})
            except Exception as exception:
                print(exception)

            recalls.append(result['dianne_recall'])
            precisions.append(result['dianne_precision'])
            f1_scores.append(result['dianne_f1_score'])
            accuracies.append(result['dianne_accuracy'])
            fprs.append(result['dianne_fpr'])
            aurocs.append(auroc)
            auprcs.append(auprc)
    
            print(f"{ic}: AUROC/AUPRC/recall {result['auroc']:.3f}/{result['auprc']:.3f}/{result['dianne_recall']:.3f}")

    mmaping = {'AUROC': aurocs, 'AUPRC': auprcs, 'Recall': recalls, 'FPR': fprs, 'Precision': precisions, 'F1 Score': f1_scores, 'Accuracy': accuracies}
    for name, scores in mmaping.items():
        print(f"{name}\t{np.mean(scores):.3f}±{np.std(scores):.3f}")
    
    def do_bootstrap(y_true, y_pred, pth, ath, n_bootstrap, verbose=False):
        if n_bootstrap > 0:
            y_true = pd.concat(y_true_all).to_numpy()
            y_pred = pd.concat(y_pred_all).to_numpy()
            rng = np.random.default_rng(0)

            aurocs, auprcs, recalls, precisions, f1_scores, accuracies, fprs = [], [], [], [], [], [], []
            n = len(y_true)

            def one_bootstrap(idx, y_true, y_pred, pth, ath):
                yt, yp = y_true[idx], y_pred[idx]
                yt_bin = (yt > ath).astype(int)

                scores = get_metrics(pd.Series(yp), pd.Series(yt), pth, ath,
                                    prefix='dianne_', verbose=False)
                return {
                    "auroc": roc_auc_score(yt_bin, yp),
                    "auprc": average_precision_score(yt_bin, yp),
                    "recall": scores['dianne_recall'],
                    "precision": scores['dianne_precision'],
                    "f1": scores['dianne_f1_score'],
                    "accuracy": scores['dianne_accuracy'],
                    "fpr": scores['dianne_fpr'],
                }

            all_idx = [rng.choice(n, size=n, replace=True) for _ in range(n_bootstrap)]

            gen = Parallel(n_jobs=-1, return_as="generator")(delayed(one_bootstrap)(idx, y_true, y_pred, pth, ath) for idx in all_idx)
            results = list(tqdm(gen, total=n_bootstrap, desc="Bootstrapping", disable=not verbose))

            aurocs     = [r["auroc"] for r in results]
            auprcs     = [r["auprc"] for r in results]
            recalls    = [r["recall"] for r in results]
            precisions = [r["precision"] for r in results]
            f1_scores  = [r["f1"] for r in results]
            accuracies = [r["accuracy"] for r in results]
            fprs       = [r["fpr"] for r in results]

            for name, scores in [
                ("AUROC", aurocs),
                ("AUPRC", auprcs),
                ("Recall", recalls),
                ("Precision", precisions),
                ("F1 Score", f1_scores),
                ("Accuracy", accuracies),
                ("FPR", fprs),
            ]:
                lower = np.percentile(scores, 2.5)
                upper = np.percentile(scores, 97.5)
                print(f"{name}: {np.mean(scores):.3f} (95% CI: {lower:.3f} - {upper:.3f})")

    do_bootstrap(y_true_all, y_pred_all, pth, ath, n_bootstrap)

    return

def splitit(S):
    arr = np.array([v.split(' ')[-1].split('/') for v in S.split('\n')]).astype(float)
    m = arr.mean(axis=0).round(3)
    s = arr.std(axis=0).round(3)
    print(f'AUROC/AUPRC/recall {m[0]}±{s[0]}/{m[1]}±{s[1]}/{m[2]}±{s[2]}')

def get_tile_mask_means3_fast(mfile, ts, mpp, coords, scale=None, verbose=False, dfac=4):
    m = tifffile.imread(mfile)
    if scale is not None:
        m = cv2.resize(m, None, fx=scale, fy=scale, interpolation=cv2.INTER_NEAREST)
    H, W = m.shape
    h = int(0.5 * ts / mpp)
    x, y = coords[:, 0], coords[:, 1]

    # --- means via integral image (vectorized) ---
    ii = cv2.integral(m)  # (H+1, W+1), int32/float64 depending on dtype
    x0, x1 = np.clip(x - h, 0, W), np.clip(x + h, 0, W)
    y0, y1 = np.clip(y - h, 0, H), np.clip(y + h, 0, H)
    area = (x1 - x0) * (y1 - y0)
    s = ii[y1, x1] - ii[y0, x1] - ii[y1, x0] + ii[y0, x0]
    means = np.where(area > 0, s / np.maximum(area, 1) / 255., 0.0)

    # --- labels at low res; dominant object per patch ---
    ml, num = scipy.ndimage.label(m[::dfac, ::dfac])
    ml = ml.astype(np.int32)
    hl = max(h // dfac, 1)
    Hl, Wl = ml.shape
    xl, yl = x // dfac, y // dfac
    objects = np.zeros(len(coords), dtype=np.int32)
    if num:
        # per-label integral images are too heavy for many labels, so use a
        # small grid of samples within each patch instead of every pixel
        offs = np.linspace(-hl, hl - 1, 8).astype(int)
        votes = np.stack([ml[np.clip(yl + dy, 0, Hl - 1), np.clip(xl + dx, 0, Wl - 1)]
                          for dy in offs for dx in offs], axis=1)  # (N, 64)
        for i in range(0, len(votes), 200_000):  # chunked mode of nonzero labels
            v = votes[i:i + 200_000]
            order = np.sort(v, axis=1)
            # mode of nonzero entries
            res = np.zeros(len(v), dtype=np.int32)
            for r in range(len(v)):
                nz = order[r][order[r] != 0]
                if nz.size:
                    res[r] = np.bincount(nz).argmax()
            objects[i:i + 200_000] = res
    return means

def get_tile_mask_means3(mfile, ts, mpp, coords, scale=None, verbose=False):
    try:
        m = tifffile.imread(mfile)
        if not scale is None:
            m = cv2.resize(m, None, fx=scale, fy=scale, interpolation=cv2.INTER_NEAREST)
        if verbose:
            print(m.shape)
        dfac = 4
        m_labeled, num = scipy.ndimage.label(m[::dfac, ::dfac])
        if dfac != 1:
            m_labeled = cv2.resize(m_labeled, None, fx=dfac, fy=dfac, interpolation=cv2.INTER_NEAREST)  
        if verbose:
            print(f'Found {num} objects in mask')
        h = int(0.5 * ts / mpp)

        def process(x0, y0):
            patch = m[y0-h:y0+h, x0-h:x0+h]
            if patch.shape[0] == 0 or patch.shape[1] == 0:
                return 0.0, 0
            tv = patch.mean() / 255.
            patch_l = m_labeled[y0-h:y0+h, x0-h:x0+h]
            nz = patch_l[patch_l != 0]
            obj = np.bincount(nz).argmax() if len(nz) else 0
            return tv, obj

        if verbose:
            print("Computing means and objects for all coordinates in parallel...")
        results = Parallel(n_jobs=-1)(delayed(process)(x, y) for x, y in coords)
        means, objects = zip(*results)

        # means = []
        # objects = []
        # for i in range(len(coords)):
        #     x0, y0 = coords[i]
        #     h = int(0.5 * ts / mpp)
        #     temp = m[y0-h:y0+h, x0-h:x0+h]
        #     if temp.shape[0]>0 and temp.shape[1]>0:
        #         tv = temp.mean() / 255.
        #         temp2 = m_labeled[y0-h:y0+h, x0-h:x0+h]
        #         l, c = np.unique(temp2[temp2!=0], return_counts=True)
        #         if len(l) > 0:
        #             obj = l[np.argmax(c)]
        #         else:
        #             obj = 0
        #     else:
        #         tv = 0.0
        #         obj = 0
        #     means.append(tv)
        #     objects.append(obj)
        if verbose:
            print("Computed means and objects for all coordinates.")
    except Exception as exception:
        print(f'Error in get_tile_mask_means: {exception}')
        means = [0.0] * len(coords)
        m_labeled = None
        objects = [0] * len(coords)
    return m_labeled, means, objects

def loadSTQParams(path, F, fs=None):
    if fs is None:
        with open(path + '/grid/grid.json', 'r') as tempFile:
            info = json.loads(tempFile.read())
    else:
        with fs.open(path + '/grid/grid.json', 'r') as tempFile:
            info = json.loads(tempFile.read())
    ts = info['spot_horizontal_spacing'] # tile spacing (center-to-center tile distance) in um
    d = info['spot_diamter'] if 'spot_diamter' in info else info['spot_diameter'] # spot diameter in um
    mpp = d / info['spot_diameter_fullres'] # pixel size in um
    tile_size = int(F * info['spot_diameter_fullres']) # tile size in pixels (e.g. 224 means 224x224 pixel tiles)
    print(f'Loaded tile spacing: {ts}, tile size: {tile_size}, mpp: {mpp}.')
    return ts, mpp, tile_size

def reshape_strokes(strokes):
    result = {}
    
    for c in ['positive', 'negative']:
        grouped = defaultdict(list)   # group_id -> [points1, points2, ...]
        ungrouped = []                # each becomes a single-element list
        
        for d in strokes[f'strokes_{c}']:
            points = d['points']
            if 'group_id' in d:
                grouped[d['group_id']].append(np.array([[p['x'], p['y']] for p in points]))
            else:
                ungrouped.append([np.array([[p['x'], p['y']] for p in points])])  # wrap in list -> [[points]]
        
        # Combine: ungrouped entries + grouped entries (each as [p1, p2, ...])
        result[c] = ungrouped + list(grouped.values())
    
    return result

def getTilesInContour(contours, df_grid, tile_size=224, body_overlap=0.25, debug=False, patch_size=8):
    """Get a dict mapping patch index to a list of tile_ids from df_grid whose corresponding
    tiles overlap with the contour by at least body_overlap fraction.
    Tiles are grouped into spatially contiguous patches, aiming for patch_size**2 tiles per
    patch arranged in a patch_size x patch_size grid; patches left undersized after merging
    are kept as-is, except a single leftover 1-tile patch, which is dropped (see below).

    Parameters:
    contours:     List of Nx2 arrays of (x, y) points. First contour is the outer boundary;
                  subsequent contours are holes (Swiss-cheese style, even-odd fill rule).
    df_grid:      DataFrame with columns 'x' and 'y' for tile center coordinates, indexed by tile_id.
    tile_size:    Size of the square tile in pixels (default 224).
    body_overlap: Minimum fraction of tile area covered by contour to include a tile (default 0.25).
    patch_size:   Side length of each patch in tiles; each patch contains up to patch_size**2 tiles (default 8).

    Returns:
    dict: { patch_index (int): [tile_id, ...] } arranged in row-major order (top-left to
          bottom-right within the patch). A patch left with only 1 tile after merging has
          that tile's id duplicated so it is returned as a 2-tile patch instead of being
          dropped (see note above on why that doesn't fully resolve the flat-CDF risk).
          Returns {} on failure or if no tiles overlap the contour.
    """
    try:
        cs = [np.asarray(c, dtype=np.int32) for c in (contours if isinstance(contours, list) else [contours])]
        all_pts = np.concatenate(cs)
        (x_min, y_min), (x_max, y_max) = all_pts.min(axis=0), all_pts.max(axis=0)

        mask = np.zeros((y_max - y_min, x_max - x_min), dtype=np.uint8)
        for i, c in enumerate(cs):
            cv2.fillPoly(mask, [c - [x_min, y_min]], color=(i % 2) ^ 1)  # even-odd: fill then punch holes

        integral = cv2.integral(mask)
        half = tile_size // 2

        df_sel = df_grid[
            (df_grid['x'] + half > x_min) & (df_grid['x'] - half < x_max) &
            (df_grid['y'] + half > y_min) & (df_grid['y'] - half < y_max)
        ]
        xs, ys = df_sel['x'].values, df_sel['y'].values

        cx0 = np.clip(xs - half - x_min, 0, mask.shape[1])
        cx1 = np.clip(xs + half - x_min, 0, mask.shape[1])
        cy0 = np.clip(ys - half - y_min, 0, mask.shape[0])
        cy1 = np.clip(ys + half - y_min, 0, mask.shape[0])
        valid = (cx1 > cx0) & (cy1 > cy0)

        sums = integral[cy1, cx1] - integral[cy0, cx1] - integral[cy1, cx0] + integral[cy0, cx0]
        mask_hits = valid & (sums > body_overlap * tile_size ** 2)

        df_hits = df_sel[mask_hits].copy()
        if df_hits.empty:
            return {}

        T = patch_size ** 2
        xs_h, ys_h = df_hits['x'].values, df_hits['y'].values
        span_x = max(xs_h.max() - xs_h.min() + tile_size, tile_size)
        span_y = max(ys_h.max() - ys_h.min() + tile_size, tile_size)
        n = max(1, round(len(df_hits) / T))
        asp = span_x / span_y
        ncols = max(1, round((n * asp) ** 0.5))
        nrows = max(1, round(n / ncols))

        df_hits['_r'] = np.clip(((ys_h - ys_h.min()) / span_y * nrows).astype(int), 0, nrows - 1)
        df_hits['_c'] = np.clip(((xs_h - xs_h.min()) / span_x * ncols).astype(int), 0, ncols - 1)

        cells = {k: g.sort_values(['y','x']).index.tolist()
                 for k, g in df_hits.groupby(['_r','_c'])}

        def adjacent(k, cells, diag=False):
            r, c = k
            cands = [(r-1,c),(r+1,c),(r,c-1),(r,c+1)] + ([(r-1,c-1),(r-1,c+1),(r+1,c-1),(r+1,c+1)] if diag else [])
            return min((n for n in cands if n in cells and n != k), key=lambda n: len(cells[n]), default=None)

        while True:
            small = [k for k, v in cells.items() if len(v) < T]
            if not small: break
            if len(small) == len(cells):
                cells = {(0,0): [t for v in cells.values() for t in v]}; break
            merged_any = False
            for sk in sorted(small, key=lambda k: len(cells[k])):
                if sk not in cells: continue
                best = adjacent(sk, cells) or adjacent(sk, cells, diag=True)
                if best is None: continue
                cells[best].extend(cells.pop(sk)); merged_any = True
            if not merged_any: break

        # A 1-tile leftover patch has no second tile to give it, so duplicate its sole
        # tile id to make it a 2-tile patch (rather than dropping it). Note this does not
        # give getPatchRepresentation's per-patch quantile any real spread -- both tiles
        # are identical, so every quantile level still collapses to the same constant
        # value ("flat CDF"), which can still blow up (division by a zero range) when the
        # classifier pipeline differentiates it into a PDF later on.
        cells = {k: (v * 2 if len(v) == 1 else v) for k, v in cells.items()}

        return {i: df_hits.loc[ids, ['x','y']].sort_values(['y','x']).index.tolist()
                for i, (_, ids) in enumerate(sorted(cells.items()))}

    except Exception as e:
        if debug:
            print(f"Error in getTilesInContour: {e}")
        return {}

def preparePatchesFromStrokes(strokes, df_grid, tile_size=224, body_overlap=0.25, patch_size=8, debug=False):

    """Prepare patches from strokes.

    Args:
        strokes (dict): Dictionary containing positive and negative strokes.
        df_grid (DataFrame): DataFrame containing grid information.
        tile_size (int): Size of each tile.
        body_overlap (float): Overlap threshold for body.
        patch_size (int): Size of each patch.

    Returns:
        dict: Dictionary containing patches for positive and negative strokes.
    """

    if debug:
        for c in ['positive', 'negative']:
            for d in strokes[f'strokes_{c}']:
                print(f"Class: {c}, annotation ID: {d['group_id'] if 'group_id' in d.keys() else 'NA'}, contour ID: {d['id']}, number of points: {len(d['points'])}")

    contours = reshape_strokes(strokes)

    data = {}
    for cl in ['positive', 'negative']:
        data[cl] = {}
        for i, c in enumerate(contours[cl]):
            # Pass a list of 1 or more contours
            if debug:
                print(len(c), "contours in this annotation")
            indices = getTilesInContour(c, df_grid, tile_size, body_overlap, patch_size=patch_size, debug=debug)
            if debug:
                print(f"Number of patches in {cl} contour {i}: {len(indices)}")
            data[cl].update({f"A-{cl[0]}-{i}-P{patch_idx}": tile_ids for patch_idx, tile_ids in indices.items()})

    return data

def visualizePatches(dataPS, df_grid, tile_size, figsize=(5, 5), lw=0.1, alpha=0.9,
                    edgecolors={'positive': 'red', 'negative': 'blue'}, verbose=False, fontsize=6):
    fig, ax = plt.subplots(figsize=figsize)
    x_min, y_min = df_grid[['x', 'y']].min().values - tile_size
    x_max, y_max = df_grid[['x', 'y']].max().values + tile_size
    ax.set_xlim(x_min, x_max)
    ax.set_ylim(y_min, y_max)
    ax.set_aspect('equal')
    ax.invert_yaxis()
    for cl in ['positive', 'negative']:
        for patch_id in dataPS[cl].keys():
            indices = dataPS[cl][patch_id]
            if verbose:
                print(f"Number of tiles in {cl} patch {patch_id}: {len(indices)}")
            patches = []
            patch_color = np.random.rand(3,)
            for tile_id in indices:
                row = df_grid.loc[tile_id]
                rect = Rectangle((row['x'] - tile_size // 2, row['y'] - tile_size // 2),
                                tile_size, tile_size, edgecolor=edgecolors[cl],
                                facecolor=patch_color, lw=lw, alpha=alpha)
                patches.append(rect)
            patch_center = df_grid.loc[indices][['x', 'y']].mean().values
            ax.text(patch_center[0], patch_center[1], str(patch_id), color='white', fontsize=fontsize, ha='center', va='center')
            ax.add_collection(PatchCollection(patches, match_original=True))
    plt.show()
    return

def getClassifierForFromStrokes(strokes_by_sample, patchCoordinates, tile_size, body_overlap, patch_size, ads, samples, qs, augFunc=None, alpha=0.8, seed=0, showPatches=False):

    # Identify samples that carry at least one annotation
    active_samples = [
        s for s in samples
        if s in strokes_by_sample and (
            len(strokes_by_sample[s].get('strokes_positive', [])) > 0 or
            len(strokes_by_sample[s].get('strokes_negative', [])) > 0
        )
    ]

    if not active_samples:
        print("No annotations provided for any sample.")
        return None, None, None

    has_any_pos = any(len(strokes_by_sample[s].get('strokes_positive', [])) > 0 for s in active_samples)
    has_any_neg = any(len(strokes_by_sample[s].get('strokes_negative', [])) > 0 for s in active_samples)

    if not has_any_pos:
        print("No positive annotations available across any sample.")
        return None, None, None
    if not has_any_neg:
        print("No negative annotations available across any sample.")
        return None, None, None

    all_patchesCDFsMod = []
    all_annotations = {}

    for sample in active_samples:
        strokes = strokes_by_sample[sample]
        sample_coords = patchCoordinates[['x', 'y']].xs(sample, level='sample', axis=0, drop_level=False)

        dataPS = preparePatchesFromStrokes(strokes, sample_coords, tile_size=tile_size,
                                           body_overlap=body_overlap, patch_size=patch_size, debug=False)

        if not dataPS['positive'] and not dataPS['negative']:
            # e.g. every stroke on this sample was too small to yield a usable
            # (>= 2-tile) patch. Nothing to build here; skip rather than fall
            # through to an empty-index concat below.
            continue

        if showPatches:
            visualizePatches(dataPS, sample_coords, tile_size=tile_size, fontsize=6)

        # Build tile→patch mapping and retrieve coordinates for annotated patches.
        # Two annotation contours can independently claim the same tile at their
        # boundary (e.g. adjacent strokes); the dict comprehension below then lets
        # whichever patch is iterated last win that tile, silently stealing it from
        # the other. Usually this just costs the loser one tile, but a 1-tile
        # "leftover" patch (see getTilesInContour) has both its tile-list entries
        # equal to that same tile, so losing it leaves the patch with zero tiles in
        # `se` while it still exists as a key in dataPS. Left unhandled, that patch
        # would still be added to `annotations` below but have no row in
        # patchesCDFsMod, and trainClassifier's `.loc[...]` would raise a
        # "not in index" KeyError. Drop any such fully-overlapped patch here instead.
        se = pd.concat([
            pd.Series({tile: patch for patch, tiles in dataPS[cl].items() for tile in tiles})
            for cl in ['positive', 'negative']
        ])
        surviving_patches = set(se.values)
        for cl in ['positive', 'negative']:
            for patch in [p for p in dataPS[cl] if p not in surviving_patches]:
                print(f"Sample {sample}: patch {patch} lost all its tiles to an "
                      f"overlapping annotation and will be skipped.")
                del dataPS[cl][patch]

        if not isinstance(se.index, pd.MultiIndex):
            assert len(se.index[0])==2, "Expected tile index to be a tuple of (sample, barcode)"
            # Convert to multiindex with 'sample' and 'barcode' levels
            se.index = pd.MultiIndex.from_tuples(se.index, names=['sample', 'barcode'])
        else:
            se.index.names = ['sample', 'barcode']

        patchCoordinatesMod = patchCoordinates[['x', 'y']].loc[se.index].copy()
        patchCoordinatesMod['patch'] = se.values

        patchesCDFs_sample = getPatchRepresentation(
            ads[sample], patchCoordinatesMod.xs(sample, level='sample', axis=0), qs, sample_id=sample
        )
        all_patchesCDFsMod.append(patchesCDFs_sample)

        # Accumulate annotations for this sample
        sample_annotations = {(v[0][0], k): 'positive' for k, v in dataPS['positive'].items()}
        sample_annotations.update({(v[0][0], k): 'negative' for k, v in dataPS['negative'].items()})
        all_annotations.update(sample_annotations)

    if not all_patchesCDFsMod:
        print("No patch representations could be built.")
        return None, None, None

    patchesCDFsMod = pd.concat(all_patchesCDFsMod)
    annotations = all_annotations

    # has_any_pos/has_any_neg above only checked raw stroke presence; strokes
    # that were too small (e.g. 1-tile) to yield a usable patch are dropped by
    # preparePatchesFromStrokes, so recheck against the classes that actually
    # survived before handing off to trainClassifier — with only one class (or
    # none) present, LR.fit()/the PCMA augmentation step are not defined.
    annotation_classes = set(annotations.values())
    if 'positive' not in annotation_classes:
        print("No usable positive patches (annotated strokes were too small).")
        return None, None, None
    if 'negative' not in annotation_classes:
        print("No usable negative patches (annotated strokes were too small).")
        return None, None, None

    # print(patchesCDFsMod)
    # print(annotations)

    try:
        clf = trainClassifier(annotations, patchesCDFsMod, alpha=alpha, seed=seed, augFunc=augFunc)
    except Exception as e:
        print(f"Error training classifier: {e}")
        clf = None

    return clf, patchesCDFsMod, annotations

def subtilePatchCachePath(cache_dir, sample, user):
    """Per-user, per-sample patch cache file; sanitization mirrors ViewerServer._safe_filename_component."""
    import re
    f = lambda v: re.sub(r'[^A-Za-z0-9_.-]+', '_', str(v)) or 'unknown'
    return os.path.join(cache_dir, f'{f(sample)}.{f(user)}.subtile-patches.tmp')

def _patchCacheFp(strokes, extra):
    import hashlib
    return hashlib.sha256(json.dumps([strokes.get('strokes_positive', []), strokes.get('strokes_negative', []), extra],
                                     sort_keys=True, default=str).encode()).hexdigest()

def _patchCacheLoad(path, fp):
    """(patchesCDFs, annotations) if the file exists and its fingerprint matches, else None. No pickle (allow_pickle=False)."""
    try:
        with np.load(path, allow_pickle=False) as z:
            if str(z['fp']) != fp:
                return None
            cols = pd.MultiIndex.from_arrays([z['c0'], z['c1']], names=[n or None for n in z['cn'].tolist()])
            smp, pat = [str(v) for v in z['sample']], [str(v) for v in z['patch']]
            df = pd.DataFrame(z['v'], index=pd.MultiIndex.from_arrays([smp, pat], names=['sample', 'patch']), columns=cols)
            return df, {(a, b): str(c) for a, b, c in zip(smp, pat, z['cls'])}
    except Exception:
        return None

def _patchCacheSave(path, fp, df, ann):
    _arr = lambda x: (lambda v: v.astype(str) if v.dtype == object else v)(np.asarray(x))   # object arrays need pickle
    tmp = f'{path}.{os.getpid()}.part'
    try:
        smp, pat = df.index.get_level_values('sample'), df.index.get_level_values('patch')
        with open(tmp, 'wb') as f:
            np.savez(f, fp=fp, v=df.to_numpy(), sample=np.asarray(smp, dtype=str), patch=np.asarray(pat, dtype=str),
                     cls=np.asarray([ann[(a, b)] for a, b in zip(smp, pat)], dtype=str),
                     c0=_arr(df.columns.get_level_values(0)), c1=_arr(df.columns.get_level_values(1)),
                     cn=np.asarray([n or '' for n in df.columns.names], dtype=str))
        os.chmod(tmp, 0o664)
        os.replace(tmp, path)
    except Exception as e:
        print(f'[subtile] WARNING: failed to write patch cache {path}: {e}')
        if os.path.exists(tmp):
            os.remove(tmp)

def getSubtileClassifierForFromStrokes(strokes_by_sample, samples, qs, get_subtile_data_fn,
                                       subtile_size, body_overlap, patch_size,
                                       augFunc=None, alpha=0.8, seed=0, showPatches=False,
                                       cancel_event=None, cache_spec_fn=None):
    """Subtile-level analogue of getClassifierForFromStrokes.

    getClassifierForFromStrokes trains on tile-level AnnData features, which is a
    different feature space than the CTransPath subtile features
    dianne_utils.subtilegpu.inferSubtileFromFeatures evaluates the classifier on --
    makeSubtileRunFn used to paper over that mismatch by training tile-level and
    applying the result subtile-level anyway. This trains directly on dequantized
    CTransPath subtile features (dianne_utils.subtilegpu.build_subtile_table),
    grouped into patches by stroke/contour overlap exactly like the tile-level
    path, so train- and inference-time feature spaces actually match.

    Parameters
    ----------
    get_subtile_data_fn : callable
        sample -> (df_grid_sub, df_feat_sub), as returned by
        dianne_utils.subtilegpu.build_subtile_table for that sample.
    cache_spec_fn : callable, optional
        sample -> (cache_path, extra_key) or None. If given, a sample's pre-augmentation patch
        representation is cached at cache_path, keyed by a hash of its strokes + extra_key, and
        reused (skipping get_subtile_data_fn) while that hash is unchanged.
    subtile_size : int
        Subtile side length in pixels (e.g. ctranspath_ts / subgrid side).
    patch_size : int
        Side length of each training patch in subtiles (see getTilesInContour).

    Returns
    -------
    clf, patchesCDFs, annotations -- clf has already been through
    dianne_utils.subtilegpu.cleanupClassifier, ready for inferSubtileFromFeatures.
    """
    from .subtilegpu import cleanupClassifier

    active_samples = [
        s for s in samples
        if s in strokes_by_sample and (
            len(strokes_by_sample[s].get('strokes_positive', [])) > 0 or
            len(strokes_by_sample[s].get('strokes_negative', [])) > 0
        )
    ]

    if not active_samples:
        print("No annotations provided for any sample.")
        return None, None, None

    has_any_pos = any(len(strokes_by_sample[s].get('strokes_positive', [])) > 0 for s in active_samples)
    has_any_neg = any(len(strokes_by_sample[s].get('strokes_negative', [])) > 0 for s in active_samples)

    if not has_any_pos:
        print("No positive annotations available across any sample.")
        return None, None, None
    if not has_any_neg:
        print("No negative annotations available across any sample.")
        return None, None, None

    all_patchesCDFsMod = []
    all_annotations = {}

    for sample in active_samples:
        if cancel_event is not None and cancel_event.is_set():
            raise InferenceCancelled('cancelled while building per-sample training data')
        strokes = strokes_by_sample[sample]
        spec = cache_spec_fn(sample) if cache_spec_fn else None
        fp = _patchCacheFp(strokes, spec[1]) if spec else None
        hit = _patchCacheLoad(spec[0], fp) if spec else None
        if hit:
            all_patchesCDFsMod.append(hit[0])
            all_annotations.update(hit[1])
            continue
        df_grid_sub, df_feat_sub = get_subtile_data_fn(sample)

        dataPS = preparePatchesFromStrokes(strokes, df_grid_sub, tile_size=subtile_size,
                                           body_overlap=body_overlap, patch_size=patch_size, debug=False)

        if not dataPS['positive'] and not dataPS['negative']:
            # e.g. every stroke on this sample was too small to yield a usable
            # (>= 2-subtile) patch. Nothing to build here; skip rather than fall
            # through to an empty-index concat below.
            continue

        if showPatches:
            visualizePatches(dataPS, df_grid_sub, tile_size=subtile_size, fontsize=6)

        # Same tile/patch-stealing resolution as getClassifierForFromStrokes: a
        # subtile claimed by two overlapping contours silently goes to whichever
        # patch is iterated last, which can leave a 1-subtile "leftover" patch
        # (see getTilesInContour) with zero surviving subtiles.
        se = pd.concat([
            pd.Series({subtile: patch for patch, subtiles in dataPS[cl].items() for subtile in subtiles})
            for cl in ['positive', 'negative']
        ])
        surviving_patches = set(se.values)
        for cl in ['positive', 'negative']:
            for patch in [p for p in dataPS[cl] if p not in surviving_patches]:
                print(f"Sample {sample}: patch {patch} lost all its subtiles to an "
                      f"overlapping annotation and will be skipped.")
                del dataPS[cl][patch]

        df_patch_map = pd.DataFrame({'patch': se})
        patchesCDFs_sample = getPatchRepresentation(df_feat_sub, df_patch_map, qs, sample_id=sample)
        all_patchesCDFsMod.append(patchesCDFs_sample)

        sample_annotations = {(sample, k): 'positive' for k in dataPS['positive']}
        sample_annotations.update({(sample, k): 'negative' for k in dataPS['negative']})
        all_annotations.update(sample_annotations)
        if spec:
            _patchCacheSave(spec[0], fp, patchesCDFs_sample, sample_annotations)

    if not all_patchesCDFsMod:
        print("No patch representations could be built.")
        return None, None, None

    patchesCDFsMod = pd.concat(all_patchesCDFsMod)
    annotations = all_annotations

    annotation_classes = set(annotations.values())
    if 'positive' not in annotation_classes:
        print("No usable positive patches (annotated strokes were too small).")
        return None, None, None
    if 'negative' not in annotation_classes:
        print("No usable negative patches (annotated strokes were too small).")
        return None, None, None

    try:
        clf = trainClassifier(annotations, patchesCDFsMod, alpha=alpha, seed=seed, augFunc=augFunc)
        clf = cleanupClassifier(clf)
    except Exception as e:
        print(f"Error training classifier: {e}")
        clf = None

    return clf, patchesCDFsMod, annotations

def setNotebookWidth(widthPercent=100):
    """Set the notebook container width in a Jupyter environment."""
    display(HTML(f"""<style>:root {{ --jp-notebook-max-width: {widthPercent}%; }}
body .container, div.container {{ width: {widthPercent}% !important; }}</style>"""))
    return

def findMyJupyterServer():

    """Finds the Jupyter server running on the host"""
    
    ip, port, addresses = None, None, []
    username = psutil.Process().username()
    attributes = ['pid', 'name', 'cmdline', 'username']
    processes = [p for p in psutil.process_iter(attributes) if p.info['username']==username]
    for proc in processes:
        if 'jupyter-note' in proc.info['name']:
            cmdline = proc.info['cmdline']
            for arg in cmdline:
                if arg.startswith('--ip='):
                    ip = arg.split('=')[1]
                if arg.startswith('--port='):
                    port = arg.split('=')[1]
            if ip and port:
                addresses.append(f"http://{ip}:{port}")
            ip, port = None, None

    assert len(set(addresses))<=1, 'More than one jupyter server running ion the host.'
    return addresses[0]

def saveMaskOMETIFF(oimg, pyramidScale=2, tileSise=512, saveName=None, compression='deflate', newSize=None):

    """Save a mask image as an OME-TIFF file with pyramid levels, compatible with Vitessce.

    Parameters
    ----------
    oimg : np.ndarray
        The input image to be saved.

    pyramidScale : int, optional
        The scale factor for pyramid levels, by default 2.

    tileSise : int, optional
        The size of the tiles, by default 512.

    saveName : str, optional
        The name of the output file, by default None.

    compression : str, optional
        The compression method, by default 'deflate'.

    newSize : tuple, optional
        The new size of the image, by default None.
    """

    if not newSize is None:
        foimg = cv2.resize(oimg, (newSize[1], newSize[0]), interpolation=cv2.INTER_NEAREST)
    else:
        foimg = oimg.copy()

    levels = [foimg]
    while min(levels[-1].shape) > tileSise:
        levels.append(np.array(levels[-1][::pyramidScale, ::pyramidScale]))
    
    shape = levels[0].shape
    
    params = dict(tile=(tileSise, tileSise), photometric='minisblack', planarconfig='separate', compression=compression)

    # TODO: Generate OME XML from ome_types, which is err
    ome_xml = f"""<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openmicroscopy.org/Schemas/OME/2016-06 http://www.openmicroscopy.org/Schemas/OME/2016-06/ome.xsd">
      <Image ID="Image:0" Name="mock-annotation">
        <Pixels ID="Pixels:1" DimensionOrder="XYCZT" Type="uint8" PhysicalSizeX="0.25" PhysicalSizeXUnit="µm" PhysicalSizeY="0.25" PhysicalSizeYUnit="µm" SizeX="{shape[1]}" SizeY="{shape[0]}" SizeZ="1" SizeC="1" SizeT="1">
          <Channel ID="Channel:0:0" SamplesPerPixel="1"/>
        </Pixels>
      </Image>
    </OME>
    """

    with tifffile.TiffWriter(saveName, byteorder='>', ome=True, bigtiff=True) as tif:
        tif.write(levels[0], subifds=len(levels)-1, description=ome_xml, **params)
        for level in levels[1:]:
            tif.write(level, subfiletype=1, **params)
    
        return

def getImageShape(img):

    """Get the shape of the image.

    Parameters
    ----------
    img : str or np.ndarray
        The input image, either as a file path or a numpy array.
    
    Returns
    --------
    tuple
        The shape of the image.
    """

    if type(img) == str:
        with tifffile.TiffFile(img) as tif:
            shape = tif.pages[0].shape[1:]
    elif type(img) == np.ndarray:
        shape = img.shape[1:]
    else:
        raise ValueError("Unsupported image type. Must be either a path or a numpy array.")
        
    return shape

def maskeMockGrid(inshape, downsampleFactor=4):

    """Generate a mock grid for the image.

    Parameters
    ----------
    inshape : tuple
        The shape of the input image.

    downsampleFactor : int, optional
        The factor by which to downsample the image, by default 4.

    Returns
    --------
    np.ndarray
        The mock grid image.
    """

    shape = np.array(inshape)

    if not downsampleFactor is None:
        shape //= downsampleFactor

    oimg = np.zeros(shape, dtype=np.uint8)
    
    spacing = 400
    w = 10
    for i in range(0, oimg.shape[0], spacing):
        oimg[i:i+w, :] = 255
    
    for j in range(0, oimg.shape[1], spacing):
        oimg[:, j:j+w] = 255
    
    # Add text to the image at each patch
    for i, ip in enumerate(range(0, oimg.shape[0], spacing)):
        for j, jp in enumerate(range(0, oimg.shape[1], spacing)):
                text = f'({i},{j})'
                position = (ip + int(spacing/2), jp + int(spacing/2))
                font = cv2.FONT_HERSHEY_SIMPLEX
                font_scale = 1
                color = 255
                thickness = 2
    
                cv2.putText(oimg, text, position, font, font_scale, color, thickness)

    return oimg

def maskPatchGrid(inshape, samplePatchCoordinates, downsampleFactor=4, ts=None, mpp=0.25):

    """Generate a mask for the patch grid.

    Parameters
    ----------
    inshape : tuple
        The shape of the input image.

    samplePatchCoordinates : pd.DataFrame
        The coordinates of the sample patches.

    downsampleFactor : int, optional
        The factor by which to downsample the image, by default 4.

    ts : int, optional
        The size of the tile, by default None.

    mpp : float, optional
        The microns per pixel, by default 0.25.

    Returns
    --------
    np.ndarray
        The mask image.
    """

    gb = samplePatchCoordinates[['x', 'y', 'patch']].groupby('patch')
    df_temp = pd.concat([gb.min(), gb.max()], keys=['min', 'max'], axis=1)
    tshape = np.array(inshape)
    sh = int((ts/2)/mpp)

    if not downsampleFactor is None:
        df_temp //= downsampleFactor
        tshape //= downsampleFactor
        sh //= downsampleFactor

    oimg = np.zeros(tshape, dtype=np.uint8)

    for i, p in enumerate(df_temp.index):
        min_x, min_y, max_x, max_y = df_temp.iloc[i]

        font = cv2.FONT_HERSHEY_SIMPLEX
        font_scale = 1
        thickness = 2
        text_size = cv2.getTextSize(p, font, font_scale, thickness)[0]
        mid_x, mid_y = int((min_x+max_x)/2), int((min_y+max_y)/2)
        text_x = mid_x - text_size[0] // 2
        text_y = mid_y - text_size[1] // 2
        cv2.putText(oimg, p, (text_x, text_y),
                    font, font_scale, 255, thickness)

        cv2.rectangle(oimg, (min_x-sh, min_y-sh), (max_x+sh, max_y+sh), 255, thickness)

    return oimg

def setupClassifierPaths(basePath='classifiers/'):

    """Set up classifier paths."""

    classifierPaths = basePath
    if not os.path.exists(classifierPaths):
        os.makedirs(classifierPaths)

    return

def saveClassifier(clf, classifierPaths, clfname, outsSTQpath, samples, patchesCDFs, L, ts, mpp, N, fname, qs, startParams, plog, bp, ext='pklz'):

    """Save the classifier and its associated information to a file."""

    clf.update({'outsSTQpath': outsSTQpath, 'samples': samples, 'patches': patchesCDFs.index,
                'L': L, 'ts': ts, 'mpp': mpp, 'N': N, 'fname': fname, 'qs': qs,
                'startParams': startParams, 'plog': plog, 'bp': bp,
                'uncurated': len(patchesCDFs) - len(bp), 'total': len(patchesCDFs)})
    clf.update({cat: len([v for k, v in bp.items() if v==cat]) for cat in ['positive', 'negative', 'uncertain']})
    clf.update({'distribution-' + cat: dict(zip(*np.unique([k[0] for k, v in bp.items() if v == cat], return_counts=True))) for cat in ['positive', 'negative', 'uncertain']})
    clf.update({'distribution-' + 'all': dict(zip(*np.unique([k for k in patchesCDFs.index.get_level_values(0)], return_counts=True)))})

    with open(f'{classifierPaths}/{clfname}.{ext}', 'wb') as tempfile:
        pickle.dump(clf, tempfile)

    return

def loadClassifier(classifierPaths, clfname, ext='pklz'):

    """Load a classifier and its associated information from a file."""

    try:
        with open(f'{classifierPaths}/{clfname}.{ext}', 'rb') as tempfile:
            clf = pickle.load(tempfile)
        bp = clf.pop('bp', {})
        plog = clf.pop('plog', [])
        startParams = clf.pop('startParams', {})
    except FileNotFoundError:
        print(f"Classifier file '{clfname}' not found in '{classifierPaths}'. Returning an empty classifier.")
        clf = {}
        bp = {}
        plog = []
        startParams = {}

    return clf, bp, plog, startParams

def saveGUIClassifier(clf, classifierPaths, clfname, samples, ts, mpp, patch_size, tile_size, body_overlap, qs, patchesCDFsMod, annotationsMod, drawings, ext='pklz'):

    """Save the classifier and its associated information to a file."""

    data = {}
    data.update({'clf': clf, 'samples': samples, 'patches': patchesCDFsMod.index if patchesCDFsMod is not None else [],
                'ts': ts, 'mpp': mpp, 'N': patch_size,'qs': qs, 'tile_size': tile_size, 'drawings': drawings,
                'body_overlap': body_overlap, 'annotations': annotationsMod})

    with open(f'{classifierPaths}/{clfname}.{ext}', 'wb') as tempfile:
        pickle.dump(data, tempfile)

    return

def makeSaveFn(patchCoordinates, ads, samples, qs, ts, mpp, PCMA_alpha=0.8,
              tile_size=448, patch_size=8, body_overlap=0.25, classifierPaths=None):

    """Return a save_classifier_fn compatible with viewer.create_viewer().
    All dataset-level variables are captured once at call time; only the viewer-supplied strokes and active_sample change per invocation.
    Parameters
    ----------
    patchCoordinates : DataFrame
    ads : dict[sample -> AnnData]
    samples : list[str]
    qs : quantiles array
    ts : float  tile spacing in µm
    mpp : float microns per pixel
    tile_size : int   tile size in image pixels
    patch_size : int  patch side length in tiles
    body_overlap : float
    classifierPaths : str  path to save classifiers

    Returns
    -------
    Callable suitable for ``save_classifier_fn=`` in ``viewer.create_viewer()``.
    """

    def _savefn(*, strokes_by_sample, clfname):

        clf, patchesCDFsMod, annotations = getClassifierForFromStrokes(
            strokes_by_sample, patchCoordinates, tile_size, body_overlap, patch_size,
            ads, samples, qs, augFunc=PCMA, alpha=PCMA_alpha, seed=0, showPatches=False)

        if clf is None:
            print("No classifier to save.")

        saveGUIClassifier(clf, classifierPaths, clfname=clfname, samples=samples, ts=ts, mpp=mpp,
                            patch_size=patch_size, tile_size=tile_size, body_overlap=body_overlap, qs=qs,
                            patchesCDFsMod=patchesCDFsMod, annotationsMod=annotations, drawings=strokes_by_sample, ext='pklz')

        return None

    return _savefn

def makeLoadFn(classifierPaths=None):

    """Return a load_classifier_fn compatible with viewer.create_viewer().
    All dataset-level variables are captured once at call time; only the viewer-supplied strokes and active_sample change per invocation.
    Parameters
    ----------
    classifierPaths : str  path to load classifiers

    Returns
    -------
    Callable suitable for ``load_classifier_fn=`` in ``viewer.create_viewer()``.
    """

    def _loadfn(*, clfname):

        return loadGUIClassifier(classifierPaths, clfname, ext='pklz', return_drawings=True)

    return _loadfn

def loadGUIClassifier(classifierPaths, clfname, ext='pklz', return_drawings=False, verbose=True):

    """Load a classifier and its associated information from a file."""

    try:
        with open(f'{classifierPaths}/{clfname}.{ext}', 'rb') as tempfile:
            data = pickle.load(tempfile)
    except FileNotFoundError:
        print(f"Classifier file '{clfname}' not found in '{classifierPaths}'. Returning an empty classifier.")
        data = {}

    clf = data.get('clf', {})
    if verbose:
        print(len(data.get('patches', [])))
    drawings = data.get('drawings', {})
    count_pos = 0
    for sample in data['drawings'].keys():
        d = data['drawings'][sample]
        count_pos += len(d.get('strokes_positive', []))
    count_neg = 0
    for sample in data['drawings'].keys():
        d = data['drawings'][sample]
        count_neg += len(d.get('strokes_negative', []))
    if verbose:
        print(f"Loaded classifier with {count_pos} positive and {count_neg} negative strokes.")

    if return_drawings:
        return drawings, clf

    return clf

def makeListFn(classifierPaths=None, ext='pklz'):

    """Return a list_classifier_fn compatible with viewer.create_viewer().
    Parameters
    ----------
    classifierPaths : str  path to load classifiers
    ext : str  file extension for classifier files
    Returns
    -------
    Callable suitable for ``list_classifier_fn=`` in ``viewer.create_viewer()``.
    """

    def _listfn():
        if classifierPaths is None:
            return []
        try:
            return sorted([f[:-len(ext)-1] for f in os.listdir(classifierPaths) if f.endswith(f'.{ext}')])
        except FileNotFoundError:
            print(f"Classifier directory '{classifierPaths}' not found. Returning an empty list.")
            return []

    return _listfn

def _useGPU(gpu):
    """gpu: True / False / 'auto' (use GPU only if torch sees CUDA)."""
    if gpu != 'auto':
        return bool(gpu)
    try:
        import torch
        return torch.cuda.is_available()
    except ImportError:
        return False


def _gpu_fingerprint(arr, *extra):
    """Cheap content fingerprint (strided sample) used as the browser-side cache key of an offload job."""
    import hashlib
    a = np.ascontiguousarray(arr).reshape(-1)
    h = hashlib.blake2b(a[::max(1, a.size // 200000)].tobytes(), digest_size=8)
    h.update(repr((arr.shape, str(arr.dtype)) + extra).encode())
    return h.hexdigest()

def _tile_gpu_job(ad, clf, qs, tsize, R=2, f=1.1):
    """Local-GPU (WebGPU) job equivalent to dianne_core.inferProbFast: per-tile quantiles over the tiles within
    f*R*tsize (ball query done here, CPU), then the logistic classifier. Browser returns the probabilities."""
    from scipy.spatial import KDTree
    df = ad.to_df()
    try: cdf = ad.obs[['pxl_row_in_wsi', 'pxl_col_in_wsi']]
    except KeyError: cdf = ad.obs[['pxl_row_in_fullres', 'pxl_col_in_fullres']]
    xy = np.ascontiguousarray(cdf.values[:, [1, 0]].astype(float))
    lists = KDTree(xy).query_ball_point(xy, f * R * tsize)
    cnt = np.fromiter(map(len, lists), dtype=np.int64, count=len(lists))
    S = int(cnt.max())
    assert S <= 255
    nbr = np.full((len(lists), S), -1, dtype=np.int32)
    nbr[np.arange(S)[None, :] < cnt[:, None]] = np.concatenate([np.asarray(l, dtype=np.int32) for l in lists])
    n_ch, nq = df.shape[1], len(qs)
    stacked = pd.Index([f"{c}_{np.round(q, 2)}" for q in qs for c in df.columns])
    fi = stacked.get_indexer(clf.feat)
    if (fi == -1).any(): raise ValueError('clf.feat entries missing from features')
    w = np.zeros(nq * n_ch, dtype=np.float32)
    w[fi] = np.asarray(clf.coef_, dtype=np.float32).reshape(-1)
    feats = np.ascontiguousarray(df.values.astype(np.float32))
    return dict(kind='tile', feats=feats, nbr=nbr, cnt=cnt.astype(np.uint8), qs=np.asarray(qs, dtype=np.float32),
                coef=w.reshape(nq, n_ch).T.ravel(), intercept=float(np.asarray(clf.intercept_).reshape(-1)[0]),
                key=_gpu_fingerprint(feats, 'tile', f, R, tsize), x=xy[:, 0], y=xy[:, 1])

def _subtile_gpu_job(df_features, df_tiles, clf, qs, radius, subgrid, val_range):
    """Local-GPU job equivalent to subtilegpu.inferSubtileFromFeatures: instead of the dense padded grid, a
    per-valid-subtile neighbour-row table (-1 = zero padding) over the int8 CTransPath feature rows. None if
    the features aren't int8 (caller then stays server-side)."""
    from .subtilegpu import make_disk_offsets
    arr = df_features.to_numpy()
    if arr.dtype != np.int8 or val_range is None: return None
    sg_r, sg_c = subgrid; n_sub = sg_r * sg_c; n_tiles = len(df_tiles)
    rows, cols = df_tiles['array_row'].to_numpy(), df_tiles['array_col'].to_numpy()
    r_idx, c_idx = rows - rows.min(), cols - cols.min()
    fine_r = np.repeat(r_idx, n_sub) * sg_r + np.tile(np.repeat(np.arange(sg_r), sg_c), n_tiles)
    fine_c = np.repeat(c_idx, n_sub) * sg_c + np.tile(np.tile(np.arange(sg_c), sg_r), n_tiles)
    order = np.lexsort((fine_c, fine_r))
    vi, vj = fine_r[order].astype(np.int64), fine_c[order].astype(np.int64)
    di, dj = make_disk_offsets(radius)
    idx = np.full(((r_idx.max() + 1) * sg_r + 2 * radius, (c_idx.max() + 1) * sg_c + 2 * radius), -1, dtype=np.int32)
    idx[fine_r + radius, fine_c + radius] = np.arange(len(fine_r), dtype=np.int32)
    nbr = idx[vi[:, None] + di[None, :], vj[:, None] + dj[None, :]]
    scale = val_range / np.iinfo(np.int8).max
    return dict(kind='subtile', feats=np.ascontiguousarray(arr), nbr=nbr, cnt=np.full(len(vi), len(di), dtype=np.uint8),
                qs=np.asarray(qs, dtype=np.float32), coef=np.asarray(clf.coef_, dtype=np.float32).reshape(-1) * np.float32(scale),
                intercept=float(np.asarray(clf.intercept_).reshape(-1)[0]),
                key=_gpu_fingerprint(arr, 'subtile', radius, subgrid, val_range), vi=vi, vj=vj)

def makeRunFn(patchCoordinates, ads, samples, qs, ts, mpp, PCMA_alpha=0.8, n_jobs=16, R=2, erode=False,
              tile_size=448, patch_size=8, body_overlap=0.25, multiplier=4, alpha_img=0.5, gpu='auto'):
    """Return a run_inference_fn compatible with viewer.create_viewer().

    All dataset-level variables are captured once at call time; only the
    viewer-supplied strokes and active_sample change per invocation.

    Parameters
    ----------
    patchCoordinates : DataFrame
    ads : dict[sample -> AnnData]
    samples : list[str]
    qs : quantiles array
    ts : float  tile spacing in µm
    mpp : float microns per pixel
    tile_size : int   tile size in image pixels
    patch_size : int  patch side length in tiles
    body_overlap : float
    multiplier : int  interpolation multiplier for the heatmap

    Returns
    -------
    Callable suitable for ``run_inference_fn=`` in ``viewer.create_viewer()``.
    """

    def _runfn(*, strokes_by_sample, active_sample, local_gpu_fn=None):
        clf, _, _ = getClassifierForFromStrokes(
            strokes_by_sample, patchCoordinates, tile_size, body_overlap, patch_size,
            ads, samples, qs, augFunc=PCMA, alpha=PCMA_alpha, seed=0)
        if clf is None:
            return
        p = None
        if local_gpu_fn is not None and not _useGPU(gpu):   # opt-in, no server CUDA: kernel on the browser's GPU (WebGPU)
            job = _tile_gpu_job(ads[active_sample], clf, qs, tsize=ts / mpp, R=R)
            job['sample'] = active_sample
            p = local_gpu_fn(job)   # None -> browser unavailable/failed -> server-side path below
            if p is not None:
                x, y = job['x'], job['y']
                if erode:
                    from dianne_core.core import erodePointProbs
                    p = erodePointProbs(x, y, p, R=R)
        if p is None and _useGPU(gpu):
            x, y, p = inferProbGPU(ads[active_sample], clf, qs, tsize=ts / mpp, R=R, erode=erode, verbose=False)
        elif p is None:
            x, y, p = inferProbFast(ads[active_sample], clf, qs,
                                     tsize=ts / mpp, R=R, erode=erode, n_jobs=n_jobs, verbose=False)
        xi, yi, pi = interpolatePoints(x, y, p, multiplier=multiplier)
        return dict(sample=active_sample, xi=xi, yi=yi, pi=pi,
                    delta=(ts / mpp) / multiplier, alpha=alpha_img,
                    color_low='#FFA500', color_high='#0000FF')

    _runfn.uses_gpu = _useGPU(gpu)
    _runfn.supports_local_gpu = True
    _runfn.tile_size = tile_size
    _runfn.tile_coords = {s: {'x': ads[s].obs['pxl_col_in_wsi'].values, 'y': ads[s].obs['pxl_row_in_wsi'].values} for s in ads.keys()}
    _runfn.sizes = {s: ads[s].shape[0] for s in samples}

    return _runfn

def makeSearchFn(patchCoordinates, patchesCDFs, ads, samples, qs, ts, mpp, PCMA_alpha=0.8,
                  tile_size=448, patch_size=8, body_overlap=0.25, top_frac=0.05, top_k_min=50,
                  R=2, multiplier=4, alpha_img=0.5):
    """Return a run_search_fn compatible with viewer.create_viewer().

    Re-trains the tile-level classifier on the latest +/- annotations (exactly
    like makeRunFn's run fn) and uses it to propose an *uncurated* region for
    the user to review next.

    ``patchCoordinates``/``patchesCDFs`` here are the FULL, static ``patch_size``
    x ``patch_size`` tile grid covering every sample (as returned by
    ``loadDataAndPreparePatches``), not the irregular, stroke-shaped patches
    ``getClassifierForFromStrokes`` builds on the fly for training -- those two
    "patch" id spaces are unrelated, so a grid patch's curated/uncurated status
    is decided directly from tile overlap with existing stroke contours rather
    than from the ad-hoc training patch ids.

    Parameters
    ----------
    patchCoordinates : DataFrame, index (sample, barcode), columns x, y, patch
        The static grid patch each tile belongs to (column 'patch').
    patchesCDFs : DataFrame, index (sample, patch)
        Per-grid-patch representation for every patch of every sample.
    top_frac, top_k_min : the candidate pool for the weighted random pick is
        the top ``max(top_k_min, ceil(top_frac * n_uncurated))`` most probable
        uncurated patches; one of those is then chosen at random, weighted by
        its predicted probability.
    R, multiplier, alpha_img : same meaning as in makeRunFn -- used to build a
        preview overlay restricted to the proposed patch (see _inferPatchOverlay).

    Returns
    -------
    Callable suitable for ``run_search_fn=`` in ``viewer.create_viewer()``.
    Returns None (no proposal) if no classifier can be trained yet, or if
    every patch is already curated.
    """

    def _inferPatchOverlay(clf, sample, patch):
        """Per-tile probability for just `patch`'s tiles, interpolated into a
        denser overlay exactly like makeRunFn's whole-slide pass. A ring of
        neighboring tiles around the patch is pulled in first so inferProbFast's
        own per-tile neighborhood lookup and the erosion pass both have real
        context at the patch's edges, then discarded via `wh` -- only the
        patch's own tiles feed the overlay.

        NOTE: assumes the patch + its neighbor ring fits inside a single
        inferProbFast internal chunk (default chunk side 4000px) so that the
        returned x/y/p order matches wrkTiles' order for the `wh` mask below;
        true for any reasonably sized patch_size, but not enforced.
        """
        sh = (ts / mpp) / 2.0
        df_temp = patchCoordinates.xs(sample, level='sample', axis=0)
        infTiles = df_temp[df_temp['patch'] == patch].index.sort_values()
        tree = KDTree(df_temp[['x', 'y']].values)
        indices = tree.query_ball_point(df_temp.loc[infTiles, ['x', 'y']].values, R * 2 * sh + 2)
        wrkTiles = df_temp.index[np.unique(np.concatenate(indices))]
        x_inf, y_inf, p_inf = inferProbFast(ads[sample][wrkTiles].copy(), clf, qs,
                                             tsize=2 * sh, R=R, verbose=False, parallel=False, erode=True)
        x_inf, y_inf, p_inf = np.asarray(x_inf), np.asarray(y_inf), np.asarray(p_inf)
        wh = wrkTiles.isin(infTiles)  # Index.isin already returns an ndarray, not a Series
        xi, yi, pi = interpolatePoints(x_inf[wh], y_inf[wh], p_inf[wh], multiplier=multiplier)
        return dict(xi=xi, yi=yi, pi=pi, delta=(ts / mpp) / multiplier, alpha=alpha_img,
                    color_low='#FFA500', color_high='#0000FF')

    def _searchfn(*, strokes_by_sample):
        clf, _, _ = getClassifierForFromStrokes(
            strokes_by_sample, patchCoordinates, tile_size, body_overlap, patch_size,
            ads, samples, qs, augFunc=PCMA, alpha=PCMA_alpha, seed=0)
        if clf is None:
            return None

        # Curated static-grid patches: any grid patch with at least one tile
        # touched (>= body_overlap) by an existing positive/negative contour,
        # on any sample.
        curated_keys = set()
        for sample in samples:
            strokes = strokes_by_sample.get(sample)
            if not strokes:
                continue
            if not (strokes.get('strokes_positive') or strokes.get('strokes_negative')):
                continue
            sample_coords = patchCoordinates[['x', 'y']].xs(sample, level='sample', axis=0, drop_level=False)
            dataPS = preparePatchesFromStrokes(strokes, sample_coords, tile_size=tile_size,
                                                body_overlap=body_overlap, patch_size=patch_size)
            annotated_tiles = set()
            for cl in ('positive', 'negative'):
                for tile_ids in dataPS[cl].values():
                    annotated_tiles.update(tile_ids)
            if not annotated_tiles:
                continue
            patch_ids = patchCoordinates.loc[list(annotated_tiles), 'patch']
            curated_keys.update((sample, p) for p in patch_ids.values)

        mask = ~patchesCDFs.index.isin(list(curated_keys)) if curated_keys else np.ones(len(patchesCDFs), dtype=bool)
        uncurated = patchesCDFs.index[mask]
        if len(uncurated) == 0:
            return None

        y_pred = clf.predict_proba(patchesCDFs.loc[uncurated].values)[:, 1]

        n = len(y_pred)
        k = min(n, max(top_k_min, int(np.ceil(n * top_frac))))
        top_idx = np.argsort(y_pred)[-k:]
        weights = y_pred[top_idx].astype(float)
        weights = weights / weights.sum() if weights.sum() > 0 else np.full(k, 1.0 / k)

        choice_i = np.random.choice(len(top_idx), p=weights)
        pos = top_idx[choice_i]
        chosen_sample, chosen_patch = uncurated[pos]

        patch_tiles = patchCoordinates.xs(chosen_sample, level='sample')
        patch_tiles = patch_tiles[patch_tiles['patch'] == chosen_patch]
        half = tile_size / 2.0
        result = dict(sample=chosen_sample,
                      x0=float(patch_tiles['x'].min() - half), x1=float(patch_tiles['x'].max() + half),
                      y0=float(patch_tiles['y'].min() - half), y1=float(patch_tiles['y'].max() + half),
                      probability=float(y_pred[pos]))
        try:
            result['overlay'] = _inferPatchOverlay(clf, chosen_sample, chosen_patch)
        except Exception as exc:
            # The bbox proposal itself is the important part; a failure to build
            # the patch preview overlay must not block navigating to it.
            print(f"Search: failed to compute patch preview overlay: {exc}")
        return result

    return _searchfn

def _load_subtile_grid(img_path, F=1, model='ctranspath'):
    """Load the tile grid (array_row/array_col + full-res pixel position) needed by
    the subtile feature-extraction/inference pipeline, inferring its path from the
    WSI image path the same way it's inferred in the __main__ blocks of
    dianne_utils.ctranspath and dianne_utils.subtilegpu."""
    grid_path = os.path.join(os.path.dirname(img_path), 'features', f'false-{F}-{model}_features.tsv.gz')
    return pd.read_csv(grid_path, index_col=0)

def makeSubtileRunFn(patchCoordinates, ads, samples, qs, ts, mpp, imgs, PCMA_alpha=0.8,
                     tile_size=448, patch_size=8, subtile_patch_size=8, body_overlap=0.25,
                     F=1, model='ctranspath',
                     annotations_dir=None, ctranspath_ts=224, ctranspath_num_workers=16,
                     ctranspath_batch_size=512, radius=2, subgrid=(7, 7), val_range=2.0):
    """Return a run_subtile_inference_fn compatible with
    ``viewer.create_viewer(run_subtile_inference_fn=...)``.

    Trains the classifier directly on dequantized CTransPath subtile features
    (dianne_utils.subtilegpu.build_subtile_table / getSubtileClassifierForFromStrokes),
    grouped into patches by stroke/contour overlap the same way tile-level training
    does -- not on tile-level AnnData features the way makeRunFn (and this function,
    previously) does, since those live in a different feature space than the one
    the GPU subtile pass (dianne_utils.subtilegpu.inferSubtileFromFeatures) applies
    the classifier to. Inference then runs a finer-grained GPU pass over per-slide
    CTransPath subtile features. Those features are cached to
    ``<annotations_dir>/<sample>-<F>-<model>_features.parquet`` the first
    time a sample is requested (dianne_utils.ctranspath.extract) and reused
    on every subsequent call.

    Parameters mirror makeRunFn where they overlap; additional ones:
    imgs : dict[sample -> path to image.ome.tiff]
    subtile_patch_size : int
        Side length, in subtiles, of each training patch built from stroke/contour
        overlap (see getTilesInContour) -- the subtile-level equivalent of
        ``patch_size``, which stays tile-level (unused for subtile training).
    annotations_dir : str, optional
        Feature cache directory. Should be passed as the *same resolved*
        annotations directory ``viewer.create_viewer`` will use (i.e.
        ``str((Path(save_path or '.') / '.dianne_annotations').resolve())``)
        so the cache actually lands where the running viewer (and the user
        inspecting the directory) expects it — a mismatch here means the
        cache silently writes to the wrong place and looks like it's not
        working at all. Falls back to ``./.dianne_annotations`` (cwd-relative,
        NOT resolved) only when the caller has no ``save_path`` to give.
    """
    # Same precedence as ViewerServer.__init__: the env var, if set, always wins
    # (both here and server-side), so the two stay consistent even then.
    annotations_dir = os.environ.get('DIANNE_ANNOTATIONS_DIR') or annotations_dir \
        or os.path.join(os.getcwd(), '.dianne_annotations')

    def _features_cache_path(sample):
        return os.path.join(annotations_dir, f'{sample}-{F}-{model}_features.parquet')

    def _ensure_features(sample, df_grid, progress_cb=None, cancel_event=None):
        cache_path = _features_cache_path(sample)
        if os.path.isfile(cache_path):
            # print(f'[subtile] using cached features: {cache_path}')
            try:
                os.chmod(cache_path, 0o664) # Legacy to ensure group write access; will be removed later
            except PermissionError:
                # File is owned by another user (shared multi-user
                # annotations_dir) -- chmod requires ownership regardless of
                # the file's own permission bits, so a non-owner can't fix
                # perms here. Not fatal: whoever created the file already
                # set them (see the write path below), and this must not
                # block reading an otherwise-usable cache.
                pass
            if progress_cb:
                progress_cb('features_cached', f'Using cached features for {sample}', fraction=1.0)
            return pd.read_parquet(cache_path)
        # print(f'[subtile] no cached features at {cache_path}; extracting...')
        if not _useGPU('auto'):   # CTransPath extraction on CPUs takes hours per slide: fail fast instead
            raise RuntimeError(f'Subtile features for {sample} are not precomputed and the server has no CUDA; '
                               f'extract them on a GPU node first (expected {cache_path}).')
        if progress_cb:
            progress_cb('computing_features',
                        f'Computing image features for {sample} (first run only, ~30s)…',
                        fraction=0.0)
        from .ctranspath import extract as _ctranspath_extract
        def _batch_progress(done, total):
            if progress_cb:
                progress_cb('computing_features',
                            f'Computing image features for {sample} (first run only)… '
                            f'{done}/{total}', fraction=(done / total if total else None))
        df = _ctranspath_extract(df_grid[['pxl_row_in_wsi', 'pxl_col_in_wsi']], imgs[sample],
                                 ts=ctranspath_ts, num_workers=ctranspath_num_workers,
                                 batch_size=ctranspath_batch_size, progress_cb=_batch_progress,
                                 cancel_event=cancel_event)
        try:
            # annotations_dir is shared across every user of a dataset (the
            # viewer's own annotations/class-colors/history-log writes land
            # here too), so whoever creates it first must not leave it at a
            # restrictive default-umask mode that locks other users out --
            # same group-writable + setgid treatment as ViewerServer's own
            # _ensure_annotations_dir.
            old_umask = os.umask(0)
            try:
                os.makedirs(annotations_dir, mode=0o775, exist_ok=True)
            finally:
                os.umask(old_umask)
            try:
                os.chmod(annotations_dir, 0o2775)
            except PermissionError:
                # Dir already exists and is owned by another user -- chmod
                # requires ownership, so a non-owner can't fix it even
                # though its own permission bits already grant this user
                # group write access. Not fatal on its own; if the dir
                # really isn't writable by this user, the to_parquet() call
                # below will fail and be caught the same as any other
                # caching failure.
                pass
            df.to_parquet(cache_path)
            os.chmod(cache_path, 0o664)
            print(f'[subtile] cached features to {cache_path}')
        except Exception as exc:
            # Caching is an optimization, not a correctness requirement — a
            # failure here (permissions, missing parquet engine, ...) must not
            # break inference, but must not be silent either (this is exactly
            # the kind of failure that otherwise looks like "caching doesn't
            # work" with no visible explanation).
            print(f'[subtile] WARNING: failed to cache features to {cache_path}: {exc}')
        return df

    def _runfn(*, strokes_by_sample, active_sample, progress_cb=None, cancel_event=None, local_gpu_fn=None, cache_user=None, roi=False):
        from .subtilegpu import inferSubtileFromFeatures, build_subtile_table
        from .roi import roiDir, roiStatus

        # roi=True: train + infer on the cached temporary ROI of active_sample only (see dianne_utils.roi)
        rdir = roiDir(annotations_dir, active_sample, cache_user) if roi else None
        rmeta = roiStatus(rdir) if roi else None
        if roi and rmeta is None:
            raise RuntimeError(f'No computed ROI data for {active_sample}; compute it with the ROI button first.')
        cts = rmeta['ts0'] if roi else ctranspath_ts   # tile side, level-0 px

        # Per-call cache so a sample needed for both training (any annotated
        # sample) and inference (active_sample) isn't loaded/extracted twice.
        grid_cache, feat_cache = {}, {}

        def _get_grid(sample):
            if sample not in grid_cache:
                grid_cache[sample] = pd.read_csv(os.path.join(rdir, 'features', f'false-1-{model}_features.tsv.gz'), index_col=0) \
                    if roi else _load_subtile_grid(imgs[sample], F=F, model=model)
            return grid_cache[sample]

        def _get_features(sample, df_grid_, cb):
            if sample not in feat_cache and roi:
                feat_cache[sample] = pd.read_parquet(os.path.join(rdir, 'features', f'1-{model}_features.parquet'))
            if sample not in feat_cache:
                # Preferred: precomputed features in the sample directory.
                sd_path = os.path.join(os.path.dirname(imgs[sample]), 'features', f'1-{model}_features.parquet')
                if os.path.isfile(sd_path):
                    feat_cache[sample] = pd.read_parquet(sd_path)
                    if cb:
                        cb('features_cached', f'Using precomputed features for {sample}', fraction=1.0)
                else:
                    feat_cache[sample] = _ensure_features(sample, df_grid_, progress_cb=cb, cancel_event=cancel_event)

            return feat_cache[sample]

        def _get_subtile_data(sample):
            # Any annotated-but-not-active sample without a cached feature file
            # extracts silently here (cb=None) -- this is the step that can run
            # for minutes with zero progress feedback, which is why it must stay
            # cancellable via cancel_event even though it's not reported.
            df_grid_ = _get_grid(sample)
            df_features_ = _get_features(sample, df_grid_, cb=progress_cb if sample == active_sample else None)
            gs, fs = build_subtile_table(df_features_, df_grid_, subgrid=subgrid, val_range=val_range, ctranspath_ts=cts)
            if roi:   # drop subtiles in the white padding beyond the frame (ragged right/bottom edge)
                bx0, by0, bx1, by1 = rmeta['box']
                keep = ((gs['x'] >= bx0) & (gs['x'] < bx1) & (gs['y'] >= by0) & (gs['y'] < by1)).to_numpy()
                gs, fs = gs[keep], fs[keep]
            return gs, fs

        def _cache_spec(sample):
            # Per-user patch cache; skipped until the sample's features file exists (its stat is part of the key).
            if not cache_user or roi:
                return None
            fp_ = os.path.join(os.path.dirname(imgs[sample]), 'features', f'1-{model}_features.parquet')
            if not os.path.isfile(fp_):
                fp_ = _features_cache_path(sample)
            if not os.path.isfile(fp_):
                return None
            st = os.stat(fp_)
            return subtilePatchCachePath(annotations_dir, sample, cache_user), [
                fp_, st.st_size, st.st_mtime_ns, F, model, ctranspath_ts, list(subgrid), val_range,
                subtile_patch_size, body_overlap, [float(q) for q in qs]]

        if progress_cb:
            progress_cb('training', 'Training classifier…', fraction=None)
        clf, _, _ = getSubtileClassifierForFromStrokes(
            strokes_by_sample, [active_sample] if roi else samples, qs, _get_subtile_data,
            subtile_size=int(round(cts / subgrid[0])), body_overlap=body_overlap,
            patch_size=subtile_patch_size, augFunc=PCMA, alpha=PCMA_alpha, seed=0,
            cancel_event=cancel_event, cache_spec_fn=_cache_spec)
        if clf is None:
            if roi:
                raise RuntimeError('Cannot train on the ROI: it needs both positive and negative annotations overlapping the ROI frame.')
            return

        df_grid = _get_grid(active_sample)
        df_features = _get_features(active_sample, df_grid, cb=progress_cb)

        if cancel_event is not None and cancel_event.is_set():
            raise InferenceCancelled('cancelled before GPU inference')
        p = None
        if local_gpu_fn is not None:   # opt-in: run the windowed-quantile kernel on the user's browser GPU (WebGPU)
            job = _subtile_gpu_job(df_features, df_grid[['array_row', 'array_col']], clf, qs, radius, subgrid, val_range)
            if job is not None:
                job['sample'] = active_sample
                p = local_gpu_fn(job)
                y, x = job['vi'], job['vj']
        if p is None:
            if progress_cb:
                progress_cb('running_inference', f"Running {'GPU' if _useGPU('auto') else 'CPU'} inference…", fraction=None)
            y, x, p = inferSubtileFromFeatures(
                df_features, df_grid[['array_row', 'array_col']], clf,
                radius=radius, qs=qs, subgrid=subgrid, val_range=val_range, verbose=False)

        # min pxl_row/col_in_wsi is the *center* of the top-left tile; its top-left
        # corner (where fine index 0 starts) is ctranspath_ts/2 above/left of that.
        # Subtile (x, y) is then a cell index into that tile-aligned pixel grid, and
        # its pixel center is (index + 0.5) * subtile_size past the tile's corner —
        # the usual cell-center convention for a strided/pooled feature grid.
        shy, shx = df_grid[['pxl_row_in_wsi', 'pxl_col_in_wsi']].min(axis=0).values
        sub_r, sub_c = subgrid
        delta_y, delta_x = cts / sub_r, cts / sub_c

        xi = (x.astype(np.float64) + 0.5) * delta_x + shx - cts / 2
        yi = (y.astype(np.float64) + 0.5) * delta_y + shy - cts / 2
        pi = p.astype(np.float64)
        if roi:   # clip to the frame: tiles are white-padded past its right/bottom edge
            bx0, by0, bx1, by1 = rmeta['box']
            k = (xi >= bx0) & (xi < bx1) & (yi >= by0) & (yi < by1)
            xi, yi, pi = xi[k], yi[k], pi[k]

        return dict(sample=active_sample, xi=xi.tolist(), yi=yi.tolist(), pi=pi.tolist(),
                    delta=delta_x, alpha=0.5, color_low='#FFA500', color_high='#0000FF')

    # Tells ViewerServer._inference_loop it's safe to pass a progress_cb kwarg
    # (see GET /inference_progress) — a plain run_inference_fn (makeRunFn)
    # doesn't accept one and would TypeError if it were passed unconditionally.
    _runfn.supports_progress = True
    _runfn.supports_cancel = True
    _runfn.supports_local_gpu = True
    _runfn.supports_subtile_cache = True   # ViewerServer passes cache_user=<username>

    # ── Temporary ROI (see dianne_utils.roi): server calls these for /roi_* and passes roi=True to _runfn ──────────
    from types import SimpleNamespace
    from .roi import roiDir, roiStatus, roiClear, computeROI, MAX_ROI_PX, MAX_RESIZED_PX

    def _roi_compute(*, active_sample, box, tile_px, in_mpp, target_mpp, progress_cb=None, cancel_event=None, cache_user=None, image=None, max_px=None, max_resized=None):
        if not _useGPU('auto') and progress_cb:
            progress_cb('computing_features', 'No CUDA: computing ROI features on CPUs (slow for big frames)…', fraction=0.0)
        return computeROI(imgs.get(active_sample), roiDir(annotations_dir, active_sample, cache_user), box, tile_px, in_mpp, target_mpp,
                          progress_cb=progress_cb, cancel_event=cancel_event, num_workers=ctranspath_num_workers, image=image,
                          max_px=max_px, max_resized=max_resized)
    _roi_compute.supports_progress = _roi_compute.supports_cancel = _roi_compute.supports_subtile_cache = True
    _runfn.roi = SimpleNamespace(
        compute=_roi_compute,
        status=lambda sample, user: roiStatus(roiDir(annotations_dir, sample, user)),
        clear=lambda sample, user: roiClear(roiDir(annotations_dir, sample, user)),
        limits=dict(max_px=MAX_ROI_PX, max_resized_px=MAX_RESIZED_PX))
    return _runfn

def loadDataAndPreparePatchesStatic(samples, outsSTQpath, fname='img.data.ctranspath-1.h5ad', samplesToSTQnames=None, L=None, ts=56, mpp=0.25, N=8):

    if samplesToSTQnames is None:
        samplesToSTQnames = {sample: sample for sample in samples}

    ads = {}
    imgs = {}
    for sample in tqdm(samples):
        ads[sample], imgs[sample] = loadAd(outsSTQpath + samplesToSTQnames[sample] + '/', fname=fname, L=L)

    patchCoordinates = pd.concat([preparePatchesWSI(ads[sample].obs, N=N, spacing=ts/mpp, sample_id=sample) for sample in tqdm(samples)], axis=0)

    qs = np.linspace(0.05, 0.95, 10, endpoint=True)
    patchesCDFs = pd.concat([getPatchRepresentation(ads[sample], patchCoordinates.xs(sample, level='sample', axis=0), qs, sample_id=sample) for sample in tqdm(samples)], axis=0)

    return ads, imgs, patchCoordinates, patchesCDFs, qs, ts, mpp, L, N

def showGroundTruth2(id, ct, df_ct_tile, patchCoordinates, vmax=10):
    se_color = df_ct_tile.xs(id, level='sample')[ct].droplevel('patch')
    if se_color.ndim == 2:
        se_color = se_color.sum(axis=1)
    se_coor = patchCoordinates.xs(id, level='sample')[['x', 'y']]
    ind = se_color.index.intersection(se_coor.index)
    se_color = se_color.loc[ind]
    se_coor = se_coor.loc[ind]
    x, y, c = se_coor['x'].values, se_coor['y'].values, se_color.values
    return x, y, c, vmax, pd.Series(index=ind, data=c)

def showGroundTruth(id, ct, df_tile, patchCoordinates, vmax=10):
    se_color = df_tile.xs(id, level='sample')[ct].droplevel('patch')
    se_coor = patchCoordinates.xs(id, level='sample')[['x', 'y']]
    ind = se_color.index.intersection(se_coor.index)
    se_color = se_color.loc[ind]
    se_coor = se_coor.loc[ind]
    x, y, c = se_coor['x'].values, se_coor['y'].values, se_color.values
    return x, y, c, vmax, pd.Series(index=ind, data=c)


def inferProbGPU(ad, clf, qs, R=2, f=1.1, tsize=224, s=4000, Nmax=10**7, device=None,
                 batch_size=None, verbose=True, erode=True):
    """GPU drop-in for dianne_core.inferProbFast: arbitrary (irregular) point coordinates, Euclidean
    neighborhood of radius f*R*tsize, np.quantile-style (linear) quantiles per feature, then the classifier.
    Returns (x, y, p) like inferProbFast. Only valid for linear classifiers with coef_/intercept_ (sklearn LR);
    the classifier is fused on-GPU as a weighted sum over only the (quantile, feature) pairs it uses."""
    import torch
    from dianne_core.core import erodePointProbs
    from .subtilegpu import _free_budget_bytes, _host_free_budget_bytes

    dev = torch.device(device) if device is not None else torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    print(dev)
    ad = ad[:Nmax]
    df = ad.to_df()
    try:
        cdf = ad.obs[['pxl_row_in_wsi', 'pxl_col_in_wsi']]
    except KeyError:
        cdf = ad.obs[['pxl_row_in_fullres', 'pxl_col_in_fullres']]
    coords = np.ascontiguousarray(cdf.values[:, [1, 0]].astype(np.float64))
    nF, nq = df.shape[1], len(qs)
    stacked = pd.Index([f"{c}_{np.round(q, 2)}" for q in qs for c in df.columns])  # q-major, as in inferProbFast
    fi = stacked.get_indexer(clf.feat)
    if (fi == -1).any():
        raise ValueError(f"clf.feat entries missing: {np.array(clf.feat)[fi == -1][:5]}")
    w = np.zeros(nq * nF, dtype=np.float32)
    w[fi] = np.asarray(clf.coef_, dtype=np.float32).reshape(-1)
    w = w.reshape(nq, nF)
    used = np.nonzero(np.abs(w).any(0))[0]  # only channels the classifier touches
    feats = torch.as_tensor(df.values[:, used].astype(np.float32), device=dev)
    w_t = torch.as_tensor(w[:, used].T.copy(), device=dev)  # (Cu, nq)
    b0 = float(np.asarray(clf.intercept_).reshape(-1)[0])
    qs_t = torch.as_tensor(np.asarray(qs), dtype=torch.float32, device=dev)
    pts = torch.as_tensor(coords, dtype=torch.float32, device=dev)
    rad2 = float(f * R * tsize) ** 2
    Cu = len(used)

    def run(q_idx, c_idx, bs):
        cp, cf = pts[c_idx], feats[c_idx]
        out, a, m = [], 0, len(c_idx)
        while a < len(q_idx):
            e = min(a + bs, len(q_idx))
            try:
                d = torch.cdist(pts[q_idx[a:e]], cp).pow_(2)
                mask = d <= rad2
                cnt = mask.sum(1)  # >=1: the point itself
                K = int(cnt.max())
                dk, ik = torch.topk(d.masked_fill_(~mask, float('inf')), K, dim=1, largest=False)
                valid = torch.isfinite(dk)  # (b, K)
                g = cf[ik].permute(0, 2, 1)  # (b, Cu, K)
                g = g.masked_fill(~valid[:, None, :], float('inf')).sort(dim=-1).values
                pos = qs_t[None, :] * (cnt[:, None] - 1).float()  # (b, nq), per-row n like np.quantile
                lo = pos.floor().long()
                hi = torch.minimum(lo + 1, cnt[:, None] - 1)
                fr = (pos - lo)[:, None, :]
                lo_v = g.gather(2, lo[:, None, :].expand(-1, Cu, -1))
                hi_v = g.gather(2, hi[:, None, :].expand(-1, Cu, -1))
                Q = lo_v * (1 - fr) + hi_v * fr  # (b, Cu, nq)
                out.append(torch.sigmoid((Q * w_t[None]).sum((1, 2)) + b0).cpu())
            except RuntimeError as err:
                if dev.type != 'cuda' or 'out of memory' not in str(err).lower() or bs <= 1:
                    raise
                torch.cuda.empty_cache()
                bs = max(1, bs // 2)
                continue
            a = e
        return torch.cat(out).numpy()

    lim = coords.min(0), coords.max(0)
    gx = np.append(np.arange(lim[0][0], lim[1][0], s), lim[1][0] + 1)
    gy = np.append(np.arange(lim[0][1], lim[1][1], s), lim[1][1] + 1)
    sh = 1.25 * f * R * tsize
    X, Y, P = [], [], []
    cells = [(i, j) for i in range(len(gx) - 1) for j in range(len(gy) - 1)]
    for i, j in tqdm(cells, desc='inferProbGPU chunks', disable=not verbose):
        x0, x1, y0, y1 = gx[i], gx[i + 1], gy[j], gy[j + 1]
        cm = (coords[:, 0] >= x0) & (coords[:, 0] < x1) & (coords[:, 1] >= y0) & (coords[:, 1] < y1)
        if not cm.any():
            continue
        nm = (coords[:, 0] >= x0 - sh) & (coords[:, 0] < x1 + sh) & (coords[:, 1] >= y0 - sh) & (coords[:, 1] < y1 + sh)
        q_idx = torch.as_tensor(np.nonzero(cm)[0], device=dev)
        c_idx = torch.as_tensor(np.nonzero(nm)[0], device=dev)
        m = len(c_idx)
        if batch_size:
            bs = batch_size
        else:  # budget: cdist/mask/topk (~m) + gathered/sorted/gather (~3*Cu*K) floats per query; K from local density
            K = int(min(m, 2 * m * min(1.0, np.pi * rad2 / ((x1 - x0 + 2 * sh) * (y1 - y0 + 2 * sh))) + 8))
            budget = (_free_budget_bytes(dev) if dev.type == 'cuda' else _host_free_budget_bytes()) * 0.4
            bs = int(np.clip(budget // (4 * (3 * m + 4 * Cu * K + 8 * K)), 1, len(q_idx)))
        p = run(q_idx, c_idx, bs)
        X.append(coords[cm, 0]); Y.append(coords[cm, 1]); P.append(p)

    x, y, p = np.concatenate(X).tolist(), np.concatenate(Y).tolist(), np.concatenate(P).tolist()
    if erode:
        p = erodePointProbs(x, y, p, R=R)
    return x, y, p
