import warnings
import numpy as np
import pandas as pd
from joblib import Parallel, delayed
from tqdm.auto import tqdm
from sklearn.metrics import roc_auc_score, average_precision_score
from dianne_core import inferProbFast, PCMA
from .interpolation import interpolate_points as interpolatePoints
from .stqutils import get_metrics
from .utils import get_tile_mask_means3_fast, loadGUIClassifier, getClassifierForFromStrokes

import warnings
import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score, average_precision_score

NAMES = ['AUROC', 'AUPRC', 'Recall', 'FPR', 'Precision', 'F1 Score', 'Accuracy']


def _metrics(yt, yp, pth, ath):
    """All 7 metrics for one (true, pred) pair; NaN if the resample has a single class."""
    try:
        s = get_metrics(pd.Series(yp), pd.Series(yt), pth, ath, prefix='dianne_', verbose=False)
        yb = yt > ath
        return [roc_auc_score(yb, yp), average_precision_score(yb, yp),
                s['dianne_recall'], s['dianne_fpr'], s['dianne_precision'],
                s['dianne_f1_score'], s['dianne_accuracy']]
    except ValueError:
        return [np.nan] * len(NAMES)


def _blocks(xy, B):
    """Patch indices grouped into square spatial blocks of side B (same units as xy)."""
    _, inv = np.unique((xy // B).astype(int), axis=0, return_inverse=True)
    inv = inv.ravel()
    return [np.flatnonzero(inv == b) for b in range(inv.max() + 1)]


def _agg_one(idx, slides, p, pth, ath):
    """One classifier (p[slide] = (y_true, y_pred)). Rows: one per slide, then 'mean'
    (equal-weight mean of per-slide metrics), then 'pooled' (slides concatenated)."""
    per = np.array([_metrics(p[s][0][idx[s]], p[s][1][idx[s]], pth, ath) for s in slides])
    pooled = _metrics(np.concatenate([p[s][0][idx[s]] for s in slides]),
                      np.concatenate([p[s][1][idx[s]] for s in slides]), pth, ath)
    return np.vstack([per, np.nanmean(per, axis=0), pooled])


def _agg(idx, slides, preds, pth, ath):
    """Same idx[s] for every classifier (ic); metrics averaged over ic."""
    return np.nanmean([_agg_one(idx, slides, p, pth, ath) for p in preds], axis=0)


def _inv(xy, B):
    """Block id of every tile (square blocks of side B)."""
    return np.unique((xy // B).astype(int), axis=0, return_inverse=True)[1].ravel()


def _stats(yt, yp, inv, nblk, pth, ath, nbins):
    """Per-block sufficient statistics: score histograms of positives/negatives (for AUROC/AUPRC)
    and TP/FP/FN/TN counts at pth (for the threshold metrics)."""
    yb, pb = yt > ath, yp > pth  # NOTE: must match the rules used inside get_metrics
    bn = np.clip((yp * nbins).astype(int), 0, nbins - 1)
    Hp, Hn = np.zeros((nblk, nbins)), np.zeros((nblk, nbins))
    np.add.at(Hp, (inv[yb], bn[yb]), 1)
    np.add.at(Hn, (inv[~yb], bn[~yb]), 1)
    C = np.stack([np.bincount(inv[m], minlength=nblk) for m in (yb & pb, ~yb & pb, yb & ~pb, ~yb & ~pb)], 1)
    return Hp, Hn, C


def _summ(P, N, C):
    """Metrics (n_draws, 7) from weighted histograms P, N (n_draws, nbins) and counts C (n_draws, 4)."""
    with np.errstate(all='ignore'):
        tp, fp = P[:, ::-1].cumsum(1), N[:, ::-1].cumsum(1)  # thresholds from high to low score
        z = np.zeros((len(tp), 1))
        t0, f0 = np.hstack([z, tp / tp[:, -1:]]), np.hstack([z, fp / fp[:, -1:]])
        auroc = ((t0[:, 1:] + t0[:, :-1]) / 2 * np.diff(f0, axis=1)).sum(1)
        prec = np.divide(tp, tp + fp, out=np.zeros_like(tp), where=(tp + fp) > 0)
        ap = (np.diff(t0, axis=1) * prec).sum(1)
        TP, FP, FN, TN = C.T
        rec, fpr, pre = TP / (TP + FN), FP / (FP + TN), TP / (TP + FP)
        return np.stack([auroc, ap, rec, fpr, pre, 2 * pre * rec / (pre + rec), (TP + TN) / C.sum(1)], 1)


def fast_boot(preds, xys, slides, B, n_boot, pth, ath, nbins=1000, seed=0):
    """Vectorized block bootstrap. A draw = multinomial block counts, so every draw's statistics are
    (counts @ per-block statistics). Returns (n_boot, n_slides + 2, 7): slides, MEAN, POOLED."""
    rng, n_ic = np.random.default_rng(seed), len(preds)
    pool, per = [[0, 0, 0] for _ in range(n_ic)], []
    for s in slides:
        inv = _inv(xys[s], B)
        nblk = inv.max() + 1
        W = rng.multinomial(nblk, np.full(nblk, 1 / nblk), size=n_boot).astype(float)  # same draws for all ic
        m = []
        for ic in range(n_ic):
            Hp, Hn, C = _stats(*preds[ic][s], inv, nblk, pth, ath, nbins)
            parts = (W @ Hp, W @ Hn, W @ C)
            m.append(_summ(*parts))
            pool[ic] = [a + b for a, b in zip(pool[ic], parts)]
        per.append(np.nanmean(m, 0))
    per = np.stack(per, 1)
    pooled = np.nanmean([_summ(*p) for p in pool], 0)
    return np.concatenate([per, np.nanmean(per, 1, keepdims=True), pooled[:, None]], 1)


def test5(PCMA_alpha, patch_size_=8, train_samples=[], test_samples=[], field='Fibrous-tissue', cl='Fibrous',
          annopath='/projects/activities/kappsen-tmc/USERS/domans/differential-annotator-dev/expert-annotation',
          classifierPaths=None, patchCoordinates=None, tile_size=None, ads=None, samples=None, qs=None,
          mpp=None, ts=None, scale=1., n_bootstrap=1000, n_ic=5, block_size=None, nbins=1000, clf_=None,
          sample_mapping=None, erode=False):
    """Train several (N=5) classifiers, predict a probability for every interpolated tile in each test slide, 
    and compare it to the presence of positive ground truth annotation pixels in that tile. Then compute AUROC, AUPRC, recall, FPR, precision, F1 and accuracy, 
    with the threshold-based ones at a fixed 0.5. The point estimate for each metric is the mean over the N classifiers, and the SD across classifiers captures 
    training variability.

    Uncertainty from the test data is estimated separately with a spatial block bootstrap. Bootstrapping 
    spatially contiguous regions is necessary to avoid overstating how precisely we know the performance: adjacent tiles 
    on a slide cover the same piece of tissue, so they share nearly the same morphology and the same annotation, and counting each one 
    as independent evidence makes the confidence intervals unrealistically narrow. By resampling whole square regions of tissue instead of individual tiles,
    the interval reflects how much the metrics depend on which areas of the slide happen to be included.

    Within each slide, square blocks of tiles are resampled with replacement, which respects the strong spatial correlation between neighboring patches. 
    The same resampled tiles are applied to all N classifiers, so every classifier is evaluated on identical regions, and metrics 
    are averaged over classifiers on each draw. With multiple slides, each slide is resampled independently, and results are combined in two ways: the equal-weight mean of 
    per-slide metrics, and the pooled metric over concatenated slides, which weights slides by patch count and also penalizes score shifts between slides. The 95% percentile 
    intervals therefore quantify regional sampling uncertainty within the given slides, not variability across slides,
    so they should not be read as expected performance on new slides.

    The pooled metrics show how the method performs when a single fixed threshold is applied across all slides. 
    If they match the per-slide (MEAN) numbers, the scores are comparable across slides. Clearly lower AUROC/AUPRC
    suggests score levels drift, so a single threshold will work better on some slides than others.
    
    ------
    block_size: side of the spatial bootstrap blocks, in the units of the interpolated (xi, yi)
    coordinates. Default = patch_size_ * ts / mpp."""

    print(f'PCMA: {PCMA_alpha}')
    pth, ath, body_overlap, M = 0.5, 0.0, 0.25, 4
    B = block_size or patch_size_ * ts / mpp
    preds, xys = [], {}  # preds[ic][slide] = (y_true, y_pred); xys[slide] = (n_patches, 2) coordinates

    for ic in range(n_ic):
        np.random.seed(ic)
        if clf_ is None:
            strokes_by_sample = loadGUIClassifier(classifierPaths, f'{cl}1.0', return_drawings=True, verbose=False)[0]
            subset = {}
            for sample in train_samples:
                subset[sample] = {}
                for k in ['strokes_positive', 'strokes_negative']:
                    sub_ = strokes_by_sample[sample][k]
                    keep = set(np.random.choice(len(sub_), len(sub_) // 2, replace=False))
                    subset[sample][k] = [v for i, v in enumerate(sub_) if i in keep]
            clf = getClassifierForFromStrokes(subset, patchCoordinates, tile_size, body_overlap, patch_size_,
                                            ads, samples, qs, augFunc=PCMA, alpha=PCMA_alpha, seed=0)[0]
        else:
            if isinstance(clf_, list):
                clf = clf_[ic]
            else:
                clf = clf_
        preds.append({})
        for s in test_samples:
            x, y, p = inferProbFast(ads[s], clf, qs, tsize=ts / mpp, R=2, erode=erode, verbose=False)
            if sample_mapping is not None:
                s_ = sample_mapping.get(s, s)
            else:
                s_ = s
            mfile = f'{annopath}/{s_.replace("-", "_")}-{field}.tiff'
            xi, yi, pi = interpolatePoints(x, y, p, multiplier=M)
            xy = np.vstack([xi, yi]).T.round(0).astype(int)
            means = get_tile_mask_means3_fast(mfile, int(ts / M), mpp, xy, scale=scale, verbose=False)
            preds[ic][s] = (np.asarray(means), np.asarray(pi))
            xys[s] = xy

    slides = list(test_samples)
    labels = slides + (['MEAN over slides', 'POOLED over slides'] if len(slides) > 1 else [])
    n_rows = len(labels)

    # Point estimates on the full data: mean ± SD over classifiers (ic) for every row
    full = {s: np.arange(len(preds[0][s][0])) for s in slides}
    by_ic = np.array([_agg_one(full, slides, p, pth, ath) for p in preds])[:, :n_rows]  # (n_ic, rows, 7)
    point, sd = np.nanmean(by_ic, axis=0), np.nanstd(by_ic, axis=0)

    lo = hi = None
    if n_bootstrap > 0:
        print(f'Block bootstrap: block_size={B:g}, blocks/slide: { {s: len(_blocks(xys[s], B)) for s in slides} }')
        res = fast_boot(preds, xys, slides, B, n_bootstrap, pth, ath, nbins)[:, :n_rows]
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', RuntimeWarning)
            lo, hi = np.nanpercentile(res, [2.5, 97.5], axis=0)

    for r, lab in enumerate(labels):
        print(f'\n{lab}')
        for m, n in enumerate(NAMES):
            ci = f' (95% CI: {lo[r, m]:.3f} - {hi[r, m]:.3f})' if lo is not None else ''
            print(f'  {n}: {point[r, m]:.3f}±{sd[r, m]:.3f}{ci}')

    return preds
