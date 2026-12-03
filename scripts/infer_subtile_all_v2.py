import os
for _k in ['OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS']: os.environ.setdefault(_k, '1')  # many procs: avoid oversubscription (export to override)
import json, sys, argparse, multiprocessing as mp
from collections import deque
from concurrent.futures import ThreadPoolExecutor, ProcessPoolExecutor, as_completed
DIANNE = "/projects/activities/komp-histopath/USERS/domans/DIANNE"
for p_ in ('dianne-core', 'dianne-utils', 'dianne-viewer'): sys.path.insert(0, f"{DIANNE}/{p_}")
import dianne_utils as dianne
import pandas as pd
import numpy as np
from tqdm.auto import tqdm
from functools import lru_cache
from scipy.spatial import cKDTree
from dianne_utils.subtilegpu import inferSubtileFromFeatures, build_subtile_table
from dianne_utils.utils import getSubtileClassifierForFromStrokes
from dianne_core import PCMA, getPatchRepresentation
from dianne_utils import interpolatePoints, extractContoursForQuPath, preparePatchesFromStrokes
from dianne_viewer.contours import make_prob_mask_from_points

FEAT = '{d}{s}/features/1-ctranspath_features.parquet'
GRID = '{d}{s}/features/false-1-ctranspath_features.tsv.gz'
GRID_COLS = ['barcode', 'array_row', 'array_col', 'pxl_row_in_wsi', 'pxl_col_in_wsi']

def load_grid(dataPath, sample, **kw): return pd.read_csv(GRID.format(d=dataPath, s=sample), index_col=0, **kw)
def outputs(savePath, sample): return [f'{savePath}/{sample}-{f}' for f in ['contours.geojson', 'patch-quantiles.parquet']]

# ---- training: once per (classifier, settings), cached in-process; async version lets it overlap with inference ----
@lru_cache(maxsize=None)
def train_clf(classifierPaths, dataPath, clf_name, qs, ts, sub, body_overlap=0.25, train_patch_size=8, alpha=0.8):
    """As in the viewer: the saved clf is NOT used for subtile inference; it is retrained from the saved drawings on
    subtile-level CTransPath features, then cleaned for the GPU kernel."""
    drawings, _ = dianne.loadGUIClassifier(classifierPaths, clf_name, return_drawings=True)
    def subtile_data(sample):
        return build_subtile_table(pd.read_parquet(FEAT.format(d=dataPath, s=sample)), load_grid(dataPath, sample),
                                   subgrid=(sub, sub), val_range=2.0, ctranspath_ts=ts)
    return getSubtileClassifierForFromStrokes(drawings, list(drawings), np.array(qs), subtile_data, subtile_size=ts // sub,
                                              body_overlap=body_overlap, patch_size=train_patch_size, augFunc=PCMA, alpha=alpha, seed=0)[0]

_TRAIN_POOL = ThreadPoolExecutor(2)
@lru_cache(maxsize=None)
def train_async(*a): return _TRAIN_POOL.submit(train_clf, *a)   # cached Future: same args -> same training, never twice

# ---- stage 1 (threads, I/O): load inputs for the GPU ----
def load_inputs(sample, dataPath):
    return pd.read_parquet(FEAT.format(d=dataPath, s=sample)), load_grid(dataPath, sample, usecols=GRID_COLS)

# ---- stage 2 (GPU, main thread): returns small arrays only ----
def infer(df_features, df_grid, clf, qs, sub, radius):
    y, x, p = inferSubtileFromFeatures(df_features, df_grid[['array_row', 'array_col']], clf, radius=radius,
                                       qs=np.array(qs), subgrid=(sub, sub), val_range=2.0, verbose=False)
    return np.asarray(y), np.asarray(x), np.asarray(p)

# ---- stage 3 (process pool, CPU): interpolate, contours, patches, quantiles ----
def postprocess(sample, clf_name, savePath, y, x, p, dataPath, qs, ts=224, sub=7, patch_size=4, prob_cutoff=0.5, sigma=30,
                min_area=4000, multiplier=2, body_overlap=0.25, save_debug=False):
    try:
        df_features, df_grid = load_inputs(sample, dataPath)
        xi, yi, pi = interpolatePoints(x, y, p, multiplier=multiplier)
        shy, shx = df_grid[['pxl_row_in_wsi', 'pxl_col_in_wsi']].min(axis=0).values
        px, py = [(v + 0.5) * ts / sub + o - ts / 2 for v, o in ((xi, shx), (yi, shy))]
        fshape = (int(df_grid['pxl_row_in_wsi'].max() + ts), int(df_grid['pxl_col_in_wsi'].max() + ts))
        dmap, fshape = make_prob_mask_from_points(px, py, pi, fshape, ts / sub)
        gj = extractContoursForQuPath(dmap, fshape, cutoff=prob_cutoff, min_area=min_area, sigma=sigma,
                                      annotation_name='Positive', savepath=savePath, prefix=f'{sample}-contours')
        strokes = {'strokes_positive': [{'id': f'{k}-{j}', 'group_id': k, 'points': [{'x': x_, 'y': y_} for x_, y_ in r]}
                                        for k, f in enumerate(gj['features']) for j, r in enumerate(f['geometry']['coordinates'])],
                   'strokes_negative': []}
        df_sub, df_feat_sub = build_subtile_table(df_features, df_grid, subgrid=(sub, sub), val_range=2.0, ctranspath_ts=ts)
        dataPS = preparePatchesFromStrokes(strokes, df_sub, tile_size=ts // sub, body_overlap=body_overlap, patch_size=patch_size)
        se = pd.Series({t: p_ for p_, tl in dataPS['positive'].items() for t in tl})
        if save_debug:
            d, j = cKDTree(df_sub[['x', 'y']].values).query(np.c_[px, py])
            pid = pd.Series(df_sub.index[j]).map(se).where(d <= ts / sub)
            pd.DataFrame({'xi': px, 'yi': py, 'pi': pi, 'patch_id': pid.values}).to_parquet(f'{savePath}/{sample}-points-debug.parquet')
        if se.empty: return sample, clf_name, None
        pc = df_sub.loc[se.index, ['x', 'y']].groupby(se.values).mean().rename_axis('patch')  # patch center = mean of member subtile x/y
        pc.to_parquet(f'{savePath}/{sample}-patch-centers.parquet')
        dfq = getPatchRepresentation(df_feat_sub, pd.DataFrame({'patch': se}), np.array(qs), sample_id=sample)
        tall = dfq.astype("float32").stack(level=0, future_stack=True)
        tall.index.names = ["sample", "patch", "quantile"]
        tall.columns = tall.columns.astype(str)
        tall.to_parquet(f"{savePath}/{sample}-patch-quantiles.parquet.tmp", engine="pyarrow", compression="zstd", compression_level=19,
                        use_dictionary=False, write_statistics=False, column_encoding={c: "BYTE_STREAM_SPLIT" for c in tall.columns})
        os.replace(f"{savePath}/{sample}-patch-quantiles.parquet.tmp", f"{savePath}/{sample}-patch-quantiles.parquet")  # atomic: a kill never leaves a partial "done" file
        return sample, clf_name, None
    except Exception as e:
        import traceback; return sample, clf_name, traceback.format_exc()

def recover_patch_centers(sample, clf_name, savePath, dataPath, ts=224, sub=7, patch_size=4, body_overlap=0.25):
    """CPU-only: rebuild patches from the saved contours.geojson (no inference) and write {sample}-patch-centers.parquet.
    Written only if the rebuilt patch IDs equal those in the saved patch-quantiles.parquet; else returns a mismatch message."""
    try:
        out, qf = f'{savePath}/{sample}-patch-centers.parquet', f'{savePath}/{sample}-patch-quantiles.parquet'
        if os.path.exists(out) or not os.path.exists(qf): return sample, clf_name, None   # done already / no positives
        with open(f'{savePath}/{sample}-contours.geojson') as f: gj = json.load(f)
        strokes = {'strokes_positive': [{'id': f'{k}-{j}', 'group_id': k, 'points': [{'x': x_, 'y': y_} for x_, y_ in r]}
                                        for k, ft in enumerate(gj['features']) for j, r in enumerate(ft['geometry']['coordinates'])],
                   'strokes_negative': []}
        df_features, df_grid = load_inputs(sample, dataPath)
        df_sub, _ = build_subtile_table(df_features, df_grid, subgrid=(sub, sub), val_range=2.0, ctranspath_ts=ts)
        dataPS = preparePatchesFromStrokes(strokes, df_sub, tile_size=ts // sub, body_overlap=body_overlap, patch_size=patch_size)
        se = pd.Series({t: p_ for p_, tl in dataPS['positive'].items() for t in tl})
        pc = df_sub.loc[se.index, ['x', 'y']].groupby(se.values).mean().rename_axis('patch')
        saved = set(pd.read_parquet(qf, columns=[]).index.get_level_values('patch'))
        if set(pc.index) != saved:
            return sample, clf_name, f'patch ID mismatch: rebuilt {len(pc)} vs saved {len(saved)}, diff {len(set(pc.index) ^ saved)}; nothing written'
        pc.to_parquet(out); return sample, clf_name, None
    except Exception as e:
        import traceback; return sample, clf_name, traceback.format_exc()

def recover_all(samples, clf_names, dataPath, saveRoot, cpus=None, **kw):
    """Run recover_patch_centers over samples x classifiers in a process pool (kw: ts, sub, patch_size, body_overlap = values used originally)."""
    cpus = cpus or max(1, len(os.sched_getaffinity(0)) - 1); errs = []
    with ProcessPoolExecutor(cpus, mp_context=mp.get_context('spawn')) as ex:
        fs = [ex.submit(recover_patch_centers, s, c, f'{saveRoot}/{c}', dataPath, **kw) for s in samples for c in clf_names]
        bar = tqdm(total=len(fs), desc='recover centers', mininterval=0.5)   # tqdm.auto: widget bar in Jupyter, text bar in a terminal
        for f in as_completed(fs):
            (r := f.result())[2] and errs.append(r); bar.set_postfix(sample=r[0][-12:], failed=len(errs)); bar.update(1)
        bar.close()
    for s, c, tb in errs: print(f'FAILED {c} {s}:\n{tb}')
    print(f'done; {len(fs) - len(errs)}/{len(fs)} ok, {len(errs)} failed')
    return errs

def run(samples, clf_names, classifierPaths, dataPath, saveRoot, qs, ts=224, sub=7, radius=2, cpus=None, loaders=4, prefetch=4,
        **post_kw):
    """Sample-major pipeline: loader threads prefetch -> GPU infers (main thread, one sample at a time, all classifiers)
    -> CPU process pool postprocesses while the GPU moves on. Classifier training runs in background threads, cached."""
    qs = tuple(qs); cpus = cpus or max(1, len(os.sched_getaffinity(0)) - 1)
    save = {c: f'{saveRoot}/{c}' for c in clf_names}
    for d in save.values(): os.makedirs(d, exist_ok=True)
    todo = [(s, [c for c in clf_names if not all(os.path.exists(f) for f in outputs(save[c], s))]) for s in samples]
    todo = [(s, cs) for s, cs in todo if cs]
    print(f'{len(todo)}/{len(samples)} samples have pending work; {cpus} postprocess procs')
    if not todo: return
    ppool = ProcessPoolExecutor(cpus, mp_context=mp.get_context('spawn'))   # spawn: never fork after CUDA init
    tr = {c: train_async(classifierPaths, dataPath, c, qs, ts, sub) for c in dict.fromkeys(c for _, cs in todo for c in cs)}
    lpool, win, post, errs = ThreadPoolExecutor(loaders), deque(), [], []
    it = iter(todo)
    def feed():
        while len(win) < prefetch and (t := next(it, None)): win.append((t, lpool.submit(load_inputs, t[0], dataPath)))
    feed()
    bar = tqdm(total=sum(len(cs) for _, cs in todo), desc='infer+post')
    while win:
        (s, cs), fut = win.popleft(); feed()
        df_features, df_grid = fut.result()
        for c in cs:
            y, x, p = infer(df_features, df_grid, tr[c].result(), qs, sub, radius)   # blocks only until that clf is trained
            post.append(ppool.submit(postprocess, s, c, save[c], y, x, p, dataPath, qs, ts=ts, sub=sub, **post_kw))
        for f in [f for f in post if f.done()]:
            post.remove(f); bar.update(1); r = f.result(); r[2] and errs.append(r)
    for f in as_completed(post):
        bar.update(1); r = f.result(); r[2] and errs.append(r)
    ppool.shutdown(); lpool.shutdown(); bar.close()
    for s, c, tb in errs: print(f'FAILED {c} {s}:\n{tb}')
    print(f'done; {len(errs)} failed')

if __name__ == '__main__':
    ap = argparse.ArgumentParser(description='Pipelined subtile inference: GPU inference + CPU postprocessing in parallel.')
    ap.add_argument('--clfIndex', type=int, nargs='+', default=[0], help='Classifier indices (0-based); -1 = all.')
    ap.add_argument('--cpus', type=int, default=None, help='Postprocess processes (default: available CPUs - 1).')
    ap.add_argument('--loaders', type=int, default=4, help='Loader threads.')
    ap.add_argument('--prefetch', type=int, default=4, help='Samples loaded ahead of the GPU.')
    ap.add_argument('--save_debug', action='store_true')
    ap.add_argument('--recover_centers', action='store_true', help='Only recover patch-centers.parquet from saved outputs (no inference).')
    args = ap.parse_args()

    projectDir = '/projects/activities/komp-histopath'
    classifierPaths = f'{projectDir}/annotations/KOMP-scale1/'
    dataPath = f'{projectDir}/results-STQ-KOMP-all/'

    # ------------------------------------------------------------------------------------------------------------------------

    # tissue = 'kidney'
    # clf_paths = ['KOMP-glomeruli-10', 'KOMP-innermedulla-10', 'KOMP-osom-10',
    #              'KOMP-cortex-10', 'KOMP-adipose-10', 'KOMP-isom-10']

    tissue = 'pancreas'
    clf_paths = ['KOMP-pancreas-adipose-20', 'KOMP-pancreas-ducts-vessels-20', 'KOMP-pancreas-exocrine-20',
                'KOMP-pancreas-islets-20', 'KOMP-pancreas-lymph-node', 'KOMP-pancreas-mnci']

    # ------------------------------------------------------------------------------------------------------------------------

    clf_names = clf_paths if -1 in args.clfIndex else [clf_paths[i] for i in args.clfIndex]
    with open(f'{projectDir}/USERS/domans/subtile-inference/KOMP/all_{tissue}_samples.txt') as tf:
        samples = [l.strip() for l in tf if l.strip()]

    print(f'Found {len(samples)} samples; classifiers: {clf_names}')
    if args.recover_centers: sys.exit(recover_all(samples, clf_names, dataPath, f'{projectDir}/USERS/domans/subtile-inference/KOMP', cpus=args.cpus))
    run(samples, clf_names, classifierPaths, dataPath, f'{projectDir}/USERS/domans/subtile-inference/KOMP',
        np.linspace(0.05, 0.95, 10, endpoint=True), cpus=args.cpus, loaders=args.loaders, prefetch=args.prefetch,
        save_debug=args.save_debug)
