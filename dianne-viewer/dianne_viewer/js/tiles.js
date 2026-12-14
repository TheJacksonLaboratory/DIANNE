/**
 * tiles.js
 *
 * Tile cache, fetcher, and renderer.
 * Listens to viewport.onChange and keeps the tile layer in sync.
 *
 * Responsibilities:
 *   - choose the right pyramid level for current scale
 *   - compute which tiles are visible (+ 1-tile prefetch border)
 *   - fetch missing tiles, abort stale requests
 *   - position fetched <img> elements in the tile layer div
 *   - evict LRU tiles when cache exceeds MAX_CACHED
 *
 * Exposes:
 *   tiles.update(transform)   called by viewport.onChange
 *   tiles.setLevel(n)         force a specific level (optional override)
 */

function createTiles(tileLayer, baseUrl, meta, viewport, sampleName = null, settings = null) {
  let currentMeta = meta;
  let activeSample = sampleName;
  const TILE      = meta.tile_size;   // 512
  const MAX_CACHED = 300;
  const PREFETCH   = 1;               // tiles outside viewport to prefetch

  // cache: key "L-R-C" → { img, lastUsed, loading }
  const cache   = new Map();
  // in-flight AbortControllers: key "L-R-C" → AbortController
  const inflight = new Map();

  let currentLevel = meta.n_levels - 1;
  let fallbackLevel = currentLevel; // keep visible until new level is ready
  let frameRequested = false;
  let pendingTransform = null;

  // ── level selection ────────────────────────────────────────────────────────
  // Pick the finest level whose downsampled pixel is still >= 1 screen pixel.
  // i.e. we want  TILE * scale / downsample  to be reasonably sized.
  function bestLevel(scale) {
    const sensitivity = settings ? settings.get('levelSensitivity') : 1.0;
    for (let i = 0; i < currentMeta.n_levels; i++) {
      if (scale >= sensitivity / currentMeta.levels[i].downsample) return i;
    }
    return currentMeta.n_levels - 1;
  }

  // ── visible tile range ─────────────────────────────────────────────────────
  function visibleRange(level, transform, pad) {
    const { scale, ox, oy } = transform;
    const lm  = currentMeta.levels[level];
    const l0  = currentMeta.levels[0];
    const cw  = tileLayer.parentElement.clientWidth;
    const ch  = tileLayer.parentElement.clientHeight;

    const x0 = Math.max(0, (-ox / scale) / (l0.width  / lm.width));
    const y0 = Math.max(0, (-oy / scale) / (l0.height / lm.height));
    const x1 = Math.min(lm.width,  ((cw - ox) / scale) / (l0.width  / lm.width));
    const y1 = Math.min(lm.height, ((ch - oy) / scale) / (l0.height / lm.height));

    return {
      c0: Math.max(0,               Math.floor(x0 / TILE) - pad),
      r0: Math.max(0,               Math.floor(y0 / TILE) - pad),
      c1: Math.min(lm.n_tiles_x - 1, Math.floor(x1 / TILE) + pad),
      r1: Math.min(lm.n_tiles_y - 1, Math.floor(y1 / TILE) + pad),
    };
  }

  // ── tile key ───────────────────────────────────────────────────────────────
  const key = (l, r, c) => `${l}-${r}-${c}`;

  // ── position a tile img in the layer ──────────────────────────────────────
  // Tiles are positioned in level-0 image space scaled to screen space.
  function positionTile(img, level, row, col, transform) {
    const { scale, ox, oy } = transform;
    const lm        = currentMeta.levels[level];
    const l0        = currentMeta.levels[0];
    const downsample = l0.width / lm.width;

    const imgX   = col * TILE * downsample;
    const imgY   = row * TILE * downsample;
    const screenX = Math.floor(imgX * scale + ox);
    const screenY = Math.floor(imgY * scale + oy);
    // Ceil the size so adjacent tiles overlap by a sub-pixel rather than leaving a gap.
    const screenX1 = Math.floor((col + 1) * TILE * downsample * scale + ox) + 1;
    const screenY1 = Math.floor((row + 1) * TILE * downsample * scale + oy) + 1;
    const screenW = screenX1 - screenX;
    const screenH = screenY1 - screenY;

    img.style.position  = 'absolute';
    img.style.left      = screenX + 'px';
    img.style.top       = screenY + 'px';
    img.style.width     = screenW + 'px';
    img.style.height    = screenH + 'px';
    img.style.maxWidth  = 'none';
    img.style.maxHeight = 'none';
    img.style.imageRendering = 'pixelated';
  }

  // ── reposition all cached tiles (called after every pan/zoom) ─────────────
  function repositionAll(transform) {
    const ready = newLevelReady(transform);
    for (const [k, entry] of cache) {
      const [l, r, c] = k.split('-').map(Number);
      positionTile(entry.img, l, r, c, transform);
      // show current level always; show fallback level only until current is ready
      if (l === currentLevel) {
        entry.img.style.display = 'block';
      } else if (l === fallbackLevel) {
        entry.img.style.display = ready ? 'none' : 'block';
      } else {
        entry.img.style.display = 'none';
      }
    }
  }

  // true when every visible tile at currentLevel is already in cache
  function newLevelReady(transform) {
    const vis = visibleRange(currentLevel, transform, 0);
    for (let r = vis.r0; r <= vis.r1; r++)
      for (let c = vis.c0; c <= vis.c1; c++)
        if (!cache.has(key(currentLevel, r, c))) return false;
    return true;
  }

  // ── fetch one tile ─────────────────────────────────────────────────────────
  function fetchTile(level, row, col) {
    const k = key(level, row, col);
    if (cache.has(k) || inflight.has(k)) return;

    const ctrl = new AbortController();
    inflight.set(k, ctrl);

    const sampleQuery = activeSample == null ? '' : `&sample=${encodeURIComponent(activeSample)}`;
    const qualityQuery = settings ? `&quality=${Math.round(settings.get('jpegQuality'))}` : '';
    const rgbQuery = settings && settings.get('rgbProcessing') !== 'none' ? `&rgb=${settings.get('rgbProcessing')}` : '';
    const url = `${baseUrl}/tile?level=${level}&row=${row}&col=${col}${sampleQuery}${qualityQuery}${rgbQuery}`;
    fetch(url, { signal: ctrl.signal })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.blob();
      })
      .then(blob => {
        inflight.delete(k);
        const img      = document.createElement('img');
        img.src        = URL.createObjectURL(blob);
        img.draggable  = false;
        positionTile(img, level, row, col, viewport.getTransform());
        img.style.display = (level === currentLevel) ? 'block' : 'none';
        tileLayer.appendChild(img);
        cache.set(k, { img, lastUsed: Date.now() });
        evict(viewport.getTransform());

        // If current level became ready, hide fallback immediately.
        if (newLevelReady(viewport.getTransform())) {
          repositionAll(viewport.getTransform());
        }
      })
      .catch(() => { inflight.delete(k); });   // aborted or failed — silent
  }

  // ── abort inflight requests not in the visible+prefetch set ───────────────
  function abortStale(requestedKeys) {
    for (const [k, ctrl] of inflight) {
      if (!requestedKeys.has(k)) {
        ctrl.abort();
        inflight.delete(k);
      }
    }
  }

  // ── LRU eviction ──────────────────────────────────────────────────────────
  function evict(transform) {
    const _prefetch = settings ? Math.round(settings.get('prefetchBorder')) : PREFETCH;
    const vis = visibleRange(currentLevel, transform, _prefetch);
    let minNeeded = (vis.r1 - vis.r0 + 1) * (vis.c1 - vis.c0 + 1);
    if (fallbackLevel !== currentLevel) {
      const fv = visibleRange(fallbackLevel, transform, 0);
      minNeeded += (fv.r1 - fv.r0 + 1) * (fv.c1 - fv.c0 + 1);
    }
    const maxCached = Math.max(settings ? settings.get('tileCacheSize') : MAX_CACHED, minNeeded + 10);
    if (cache.size <= maxCached) return;

    // Protect visible tiles of current and fallback levels from eviction.
    const protectedKeys = new Set();
    const currentVis = visibleRange(currentLevel, transform, 0);
    for (let r = currentVis.r0; r <= currentVis.r1; r++) {
      for (let c = currentVis.c0; c <= currentVis.c1; c++) {
        protectedKeys.add(key(currentLevel, r, c));
      }
    }
    if (fallbackLevel !== currentLevel) {
      const fallbackVis = visibleRange(fallbackLevel, transform, 0);
      for (let r = fallbackVis.r0; r <= fallbackVis.r1; r++) {
        for (let c = fallbackVis.c0; c <= fallbackVis.c1; c++) {
          protectedKeys.add(key(fallbackLevel, r, c));
        }
      }
    }

    const sorted = [...cache.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    let needRemove = cache.size - maxCached;
    for (const [k, entry] of sorted) {
      if (needRemove <= 0) break;
      if (protectedKeys.has(k)) continue;
      if (entry.img.parentElement === tileLayer) tileLayer.removeChild(entry.img);
      URL.revokeObjectURL(entry.img.src);
      cache.delete(k);
      needRemove -= 1;
    }
  }

  function chooseFallbackLevel(transform, targetLevel) {
    // Prefer nearest cached level with at least one visible tile present.
    for (let d = 1; d < currentMeta.n_levels; d++) {
      const lower = targetLevel - d;
      const upper = targetLevel + d;
      if (lower >= 0 && hasVisibleCachedTile(lower, transform)) return lower;
      if (upper < currentMeta.n_levels && hasVisibleCachedTile(upper, transform)) return upper;
    }
    return fallbackLevel;
  }

  function clearCache() {
    for (const [, entry] of cache) {
      if (entry.img.parentElement === tileLayer) tileLayer.removeChild(entry.img);
      URL.revokeObjectURL(entry.img.src);
    }
    cache.clear();
    for (const [, ctrl] of inflight) {
      ctrl.abort();
    }
    inflight.clear();
  }

  function setMeta(nextMeta) {
    currentMeta = nextMeta;
    currentLevel = currentMeta.n_levels - 1;
    fallbackLevel = currentLevel;
    clearCache();
    scheduleUpdate(viewport.getTransform());
  }

  function setSample(nextSample) {
    activeSample = nextSample;
    clearCache();
    scheduleUpdate(viewport.getTransform());
  }

  function hasVisibleCachedTile(level, transform) {
    const vis = visibleRange(level, transform, 0);
    for (let r = vis.r0; r <= vis.r1; r++) {
      for (let c = vis.c0; c <= vis.c1; c++) {
        if (cache.has(key(level, r, c))) return true;
      }
    }
    return false;
  }

  // ── main update — called on every viewport change ─────────────────────────
  function update(transform) {
    const newLevel = bestLevel(transform.scale);

    if (newLevel !== currentLevel) {
      fallbackLevel = chooseFallbackLevel(transform, newLevel);
      currentLevel = newLevel;
    }

    // touch last-used for visible cached tiles
    const vis = visibleRange(currentLevel, transform, 0);
    for (let r = vis.r0; r <= vis.r1; r++) {
      for (let c = vis.c0; c <= vis.c1; c++) {
        const k = key(currentLevel, r, c);
        if (cache.has(k)) cache.get(k).lastUsed = Date.now();
      }
    }

    repositionAll(transform);

    // Fetch visible tiles + prefetch border and keep exactly those inflight.
    // Visible tiles are queued *first* so the browser prioritises them over
    // the prefetch border when only a few concurrent connections are available.
    const requestedKeys = new Set();
    const _prefetch = settings ? Math.round(settings.get('prefetchBorder')) : PREFETCH;

    // Phase 1 – strictly visible (highest priority)
    const visOnly = visibleRange(currentLevel, transform, 0);
    for (let r = visOnly.r0; r <= visOnly.r1; r++) {
      for (let c = visOnly.c0; c <= visOnly.c1; c++) {
        const k = key(currentLevel, r, c);
        requestedKeys.add(k);
        fetchTile(currentLevel, r, c);
      }
    }

    // Phase 2 – prefetch border (lower priority, already-queued tiles are skipped)
    if (_prefetch > 0) {
      const all = visibleRange(currentLevel, transform, _prefetch);
      for (let r = all.r0; r <= all.r1; r++) {
        for (let c = all.c0; c <= all.c1; c++) {
          const k = key(currentLevel, r, c);
          requestedKeys.add(k);
          fetchTile(currentLevel, r, c);
        }
      }
    }

    abortStale(requestedKeys);
    evict(transform);
  }

  function scheduleUpdate(transform) {
    pendingTransform = transform;
    if (frameRequested) return;
    frameRequested = true;
    requestAnimationFrame(() => {
      frameRequested = false;
      if (pendingTransform) {
        update(pendingTransform);
        pendingTransform = null;
      }
    });
  }

  // wire into viewport
  viewport.onChange(scheduleUpdate);
  scheduleUpdate(viewport.getTransform());

  // When render quality changes, update imageRendering on all cached tiles.
  // When levelSensitivity changes, re-evaluate the best level immediately.
  if (settings) {
    settings.onChange((key) => {
      if (key === 'renderQuality' || key === null) {
        const q = settings.get('renderQuality');
        for (const [, entry] of cache) entry.img.style.imageRendering = q;
      }
      if (key === 'rgbProcessing') { clearCache(); scheduleUpdate(viewport.getTransform()); }
      if (key === 'levelSensitivity' || key === null) {
        scheduleUpdate(viewport.getTransform());
      }
    });
  }

  // ── pixel sampling (Wand tool) ──────────────────────────────────────────────
  // Composites the currently-displayed level's cached tile <img>s into an
  // offscreen canvas covering a screen-space rect (container-relative px, same
  // coordinate space as viewport.toScreenSpace / mouse vpX,vpY) and returns the
  // resulting ImageData. Only currentLevel tiles are drawn (never the
  // fallback level) so the wand never blends two resolutions together; any
  // area whose tile hasn't loaded yet is left transparent (alpha 0), which
  // callers treat as "no data" rather than guessing a color.
  function getRenderedRegion(x, y, w, h) {
    const rx = Math.max(0, Math.floor(x));
    const ry = Math.max(0, Math.floor(y));
    const rw = Math.max(1, Math.ceil(w));
    const rh = Math.max(1, Math.ceil(h));
    const oc = document.createElement('canvas');
    oc.width = rw; oc.height = rh;
    const octx = oc.getContext('2d');
    const { scale, ox, oy } = viewport.getTransform();
    const l0 = currentMeta.levels[0];
    for (const [k, entry] of cache) {
      const [l, r, c] = k.split('-').map(Number);
      if (l !== currentLevel) continue;
      if (!entry.img.complete || !entry.img.naturalWidth) continue;
      const lm = currentMeta.levels[l];
      const downsample = l0.width / lm.width;
      const sx = c * TILE * downsample * scale + ox;
      const sy = r * TILE * downsample * scale + oy;
      const sw = TILE * downsample * scale;
      const sh = TILE * downsample * scale;
      if (sx + sw <= rx || sx >= rx + rw || sy + sh <= ry || sy >= ry + rh) continue;
      octx.drawImage(entry.img, sx - rx, sy - ry, sw, sh);
    }
    try { return octx.getImageData(0, 0, rw, rh); }
    catch (e) { return null; }
  }

  return {
    update: scheduleUpdate,
    setLevel: l => { currentLevel = l; },
    getLevel: () => currentLevel,
    setMeta,
    setSample,
    getRenderedRegion,
  };
}