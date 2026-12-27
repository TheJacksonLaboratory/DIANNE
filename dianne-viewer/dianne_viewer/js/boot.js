/**
 * boot.js
 *
 * Top-level wiring: declares the constants injected by Python (BASE_URL,
 * SAMPLES, META, …), instantiates every createX() factory in the correct
 * dependency order, and wires cross-references between modules.
 *
 * All __TOKEN__ placeholders below are replaced by create_viewer() before
 * the script is delivered to the browser.
 */

// ── Injected constants ────────────────────────────────────────────────────
const BASE_URL                 = __BASE_URL__;
const SAMPLES                  = __SAMPLES__;
const SAMPLE_META              = __SAMPLE_META__;
const SAMPLE_XENIUM_META       = __SAMPLE_XENIUM_META__;
const SAMPLE_CELLS_META        = __SAMPLE_CELLS_META__;
const HAS_RUN_INFERENCE        = __HAS_RUN_INFERENCE__;
const HAS_RUN_SUBTILE_INFERENCE = __HAS_RUN_SUBTILE_INFERENCE__;
const ROI_ONLY = __ROI_ONLY__;   // auto-created fn: ROI tool only, no whole-slide "Run subtile"
const HAS_ROI = __HAS_ROI__;   // server's subtile run fn supports temporary ROI data
const HAS_RUN_SEARCH            = __HAS_RUN_SEARCH__;
const HAS_CUDA                 = __HAS_CUDA__;
const CPU_CORES                = __CPU_CORES__;   // server-process usable cores
const RUN_USES_GPU             = __RUN_USES_GPU__; // run fn executes on GPU -> faster loader animation
const HAS_SAVE                 = __HAS_SAVE__;
const HAS_LOAD                 = __HAS_LOAD__;
const SAMPLE_SIZES             = __SAMPLE_SIZES__;
const INFERENCE_MS_PER_CELL    = __INFERENCE_MS_PER_CELL__;
const MAX_CELLS                = __MAX_CELLS__;
const IS_MULTICHANNEL          = __IS_MULTICHANNEL__;
const IS_MONOCHANNEL           = __IS_MONOCHANNEL__;
const SAMPLE_IS_MONO           = __SAMPLE_IS_MONO__;
const MONO_META                = __MONO_META__;
const SAMPLE_SECONDARY_META    = __SAMPLE_SECONDARY_META__;
const SAMPLE_SECONDARY_MATRIX  = __SAMPLE_SECONDARY_MATRIX__;
const DRAW_ON_SECONDARY        = __DRAW_ON_SECONDARY__;
const TILE_SIZE                = __TILE_SIZE__;
const HAS_TILE_COORDS          = __HAS_TILE_COORDS__;
const HAS_VISIUM               = __HAS_VISIUM__;
const VISIUM_GENES_BY_SAMPLE   = __VISIUM_GENES_BY_SAMPLE__;
const SAMPLE_MAPPING           = __SAMPLE_MAPPING__;
const SAMPLE_METADATA          = __SAMPLE_METADATA__;
const KOMP_SAMPLES             = __KOMP_SAMPLES__;  // samples with a KOMP provenance graph ("P" badge)
const MPP                      = __MPP__;  // µm per image pixel; null if not provided
const _STOP_URL                = __STOP_URL__;
const HAS_MATRICES             = __HAS_MATRICES__;
const ADJUST_PRIMARY_MATRICES  = __ADJUST_PRIMARY_MATRICES__;
const CURRENT_USER             = __CURRENT_USER__; // resolved once server-side (whoami, or 'Unknown')
const PERSISTED_SETTINGS       = __PERSISTED_SETTINGS__; // loaded once server-side from .<user>-dianne-settings.json, if present

// ── Mutable session state ─────────────────────────────────────────────────
let ACTIVE_SAMPLE = SAMPLES[0];
let META          = SAMPLE_META[ACTIVE_SAMPLE] || __META__;
let ANNOTATION_LAYERS = [];  // loaded asynchronously via /annotation_layers

// ── DOM element references ────────────────────────────────────────────────
const root             = document.getElementById('iv-root');
const statusLeft       = document.getElementById('iv-status-left');
const statusCoord      = document.getElementById('iv-status-coord');
const statusPerf       = document.getElementById('iv-status-perf');
const statusUser       = document.getElementById('iv-status-user');
const gaugePendFill    = document.getElementById('iv-gauge-pend-fill');
const gaugePendTxt     = document.getElementById('iv-gauge-pend-txt');
const gaugeRxFill      = document.getElementById('iv-gauge-rx-fill');
const gaugeRxTxt       = document.getElementById('iv-gauge-rx-txt');
const samplesRibbon    = document.getElementById('iv-samples');

function log(msg) { statusLeft.textContent = msg; }
statusUser.textContent = '\u{1F464} ' + CURRENT_USER;
if (HAS_CUDA) document.getElementById('iv-status-gpu').style.display = '';
document.getElementById('iv-status-cpu').textContent = CPU_CORES + ' CPU' + (CPU_CORES === 1 ? '' : 's');
// Local (browser-machine) WebGPU badge: shown whenever WebGPU is usable; green when it will actually be used
// (no server CUDA + "Use local GPU" ticked), grey when merely available.
(function () {
  const el = document.getElementById('iv-status-lgpu');
  let ok = false, name = '';
  const paint = () => {
    if (!ok) return;
    const used = !HAS_CUDA && !!settings.get('useLocalGpu');
    el.style.display = '';
    el.style.color = used ? '#3fb950' : '#8b949e';
    el.textContent = 'Local GPU';
    el.title = 'WebGPU available on this computer: ' + name + (used ? '\nIn use for Run / Run subtile' : (HAS_CUDA ? '\nNot used: server has CUDA' : '\nTick Settings → "Use local GPU" to use it'));
  };
  ivLocalGpuProbe().then(r => { ok = r.ok; name = r.text; paint(); });
  window.__ivPaintLocalGpu = paint;   // re-run once `settings` exists / changes (see below)
})();
statusUser.title = 'Annotations created/edited in this session are attributed to this user';

// ── Status-bar monitors ───────────────────────────────────────────────────
createNetworkGauges({ gaugePendFill, gaugePendTxt, gaugeRxFill, gaugeRxTxt });
createPerfMonitor({ statusPerf });

// reserve space at the bottom so persistent footers don't overlap content
try {
  samplesRibbon.style.paddingBottom = '56px';
  document.getElementById('iv-main').style.paddingBottom = '56px';
} catch (e) {}

// ── Tile layer ────────────────────────────────────────────────────────────
const tileLayer = document.createElement('div');
tileLayer.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;z-index:0;';
root.appendChild(tileLayer);
// secLayer is created after viewport + settings are ready; see below.

// crosshair for click tool
const cross = document.createElement('div');
cross.style.cssText = [
  'position:absolute', 'pointer-events:none', 'display:none', 'z-index:4',
  'width:14px', 'height:14px', 'margin:-7px 0 0 -7px',
  'border-radius:50%', 'border:2px solid #ff0',
  'box-shadow:0 0 0 1px #000',
].join(';');
root.appendChild(cross);

// ── Overlay controls panel (top-right) ────────────────────────────────────
const overlayControls = document.createElement('div');
overlayControls.dataset.ivUi = 'true';
overlayControls.style.cssText = [
  'position:absolute', 'top:8px', 'right:8px', 'z-index:11',
  'display:flex', 'align-items:center', 'gap:6px',
  'padding:4px 6px', 'border-radius:6px',
  'background:rgba(0,0,0,0.55)', 'color:#eee',
  'font:12px monospace',
].join(';');
overlayControls.innerHTML = [
  '<span id="iv-primary-opacity-wrap" title="Primary image opacity" style="display:none;align-items:center;gap:4px;">',
  '  <span>1st</span>',
  '  <input id="iv-primary-opacity" type="range" min="0" max="1" step="0.01" value="1" style="width:35px;">',
  '</span>',
  '<span id="iv-secondary-opacity-wrap" title="Secondary image opacity" style="display:none;align-items:center;gap:4px;">',
  '  <input id="iv-secondary-enabled" type="checkbox" checked title="Enable secondary image fetching (uncheck to stop fetching for better network performance)" style="cursor:pointer;margin:0 2px 0 0;">',
  '  <span>2nd</span>',
  '  <input id="iv-secondary-opacity" type="range" min="0" max="1" step="0.01" value="1" style="width:35px;">',
  '</span>',
  '<button id="iv-contour-show" title="Show contours from inferred probabilities (threshold/sigma/min-area in Settings)" style="cursor:pointer;background:#222;border:1px solid #555;color:#eee;border-radius:4px;font:12px monospace;padding:2px 6px;">Get</button>',
  '<button id="iv-contour-add" title="Create draft annotations from contours" style="cursor:pointer;background:#222;border:1px solid #555;color:#eee;border-radius:4px;font:12px monospace;padding:2px 6px;">Add</button>',
  '<span title="Overlay transparency"> </span>',
  '<input id="iv-alpha" type="range" min="0" max="1" step="0.01" value="0.55" style="width:35px;">',
  '<span title="Low probability color"> </span>',
  '<input id="iv-low" type="color" value="#FFA500" style="width:18px;height:24px;border:none;background:none;padding:0;cursor:pointer;">',
  '<span title="High probability color"> </span>',
  '<input id="iv-high" type="color" value="#0000FF" style="width:18px;height:24px;border:none;background:none;padding:0;cursor:pointer;">',
].join('');
root.appendChild(overlayControls);

// ── Coord-transform helpers (used by overlay_controls + setActiveSample) ──
function _primToSec(mat, x, y) {
  var dx = x - mat.tx, dy = y - mat.ty;
  return { x: mat.mi00 * dx + mat.mi01 * dy,
           y: mat.mi10 * dx + mat.mi11 * dy };
}
function _secToPrim(mat, x, y) {
  return { x: mat.m00 * x + mat.m01 * y + mat.tx,
           y: mat.m10 * x + mat.m11 * y + mat.ty };
}
function _tfmStrokeList(list, fn) {
  return list.map(function(s) {
    var out = Object.assign({}, s, { points: s.points.map(function(p) { return fn(p.x, p.y); }) });
    if (Array.isArray(s.holes)) out.holes = s.holes.map(function(ring) { return ring.map(function(p) { return fn(p.x, p.y); }); });
    return out;
  });
}
function _buildServerStrokesPayload() {
  var out = {};
  for (var _s in strokesBySample) {
    var _raw = strokesBySample[_s];
    var _mat = DRAW_ON_SECONDARY && SAMPLE_SECONDARY_MATRIX[_s];
    if (_mat) {
      out[_s] = {
        strokes_positive: _tfmStrokeList(_raw.strokes_positive, function(x, y) { return _primToSec(_mat, x, y); }),
        strokes_negative: _tfmStrokeList(_raw.strokes_negative, function(x, y) { return _primToSec(_mat, x, y); }),
      };
    } else {
      out[_s] = _raw;
    }
  }
  return out;
}

// ── Viewport ──────────────────────────────────────────────────────────────
const l0       = META.levels[0];
const viewport = createViewport(root, l0.width, l0.height);

// ── Settings ──────────────────────────────────────────────────────────────
if (IS_MULTICHANNEL) { overlayControls.style.right = '104px'; }
const settings = createSettings(overlayControls, root, {
  inferMsPerCell: INFERENCE_MS_PER_CELL,
  maxCellsBoundaries: MAX_CELLS,
}, BASE_URL, PERSISTED_SETTINGS, HAS_CUDA);
settings.onChange(k => { if (k === null || k === 'useLocalGpu') window.__ivPaintLocalGpu(); });

// ── Secondary image layer (created after viewport+settings; inserted before tileLayer) ─
// _overlayCtrlApi must be declared before createSecondaryLayer because its constructor
// immediately calls _resizeSecCanvas → getSecondaryFetchEnabled, which closes over this var.
let _overlayCtrlApi = null;
let roiTool = null;   // set below when the server supports temporary ROI data
let promptTool = null;
const secLayer = createSecondaryLayer({
  root, viewport, settings,
  ACTIVE_SAMPLE_REF: () => ACTIVE_SAMPLE,
  SAMPLE_SECONDARY_META,
  SAMPLE_SECONDARY_MATRIX,
  getSecondaryFetchEnabled: () => _overlayCtrlApi ? _overlayCtrlApi.getSecondaryFetchEnabled() : true,
  BASE_URL,
});
// createSecondaryLayer inserts its canvas into root; move tileLayer back to end
// so the secondary canvas stacks beneath tiles.
root.appendChild(tileLayer);

// ── Tiles ─────────────────────────────────────────────────────────────────
const tiles = IS_MULTICHANNEL
    ? createMultichannelTiles(tileLayer, BASE_URL, META, viewport, ACTIVE_SAMPLE)
    : createTiles(tileLayer, BASE_URL, META, viewport, ACTIVE_SAMPLE, settings);

// ── Monochannel image canvas ───────────────────────────────────────────────
let mono2d = null;
const monoCanvas = document.createElement('canvas');
monoCanvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;z-index:1;pointer-events:none;';
root.appendChild(monoCanvas);
if (IS_MONOCHANNEL && MONO_META) {
  new ResizeObserver(() => {
    monoCanvas.width  = root.clientWidth  || 1;
    monoCanvas.height = root.clientHeight || 1;
    if (mono2d) mono2d.redraw();
  }).observe(root);
  monoCanvas.width  = root.clientWidth  || 1;
  monoCanvas.height = root.clientHeight || 1;
  mono2d = createMono2D(
    monoCanvas, BASE_URL, MONO_META, viewport, settings,
    () => ACTIVE_SAMPLE,
    s => !!(SAMPLE_IS_MONO[s])
  );
}
function _updateMonoLayerVisibility() {
  const isMono = !!(IS_MONOCHANNEL && MONO_META && SAMPLE_IS_MONO[ACTIVE_SAMPLE]);
  tileLayer.style.display  = isMono ? 'none' : '';
  monoCanvas.style.display = isMono ? ''     : 'none';
}
_updateMonoLayerVisibility();

// ── Spatial hover / cells / transcripts / patches / visium / draw ─────────
const rightControlsRow = document.createElement('div');
rightControlsRow.dataset.ivUi = 'true';
rightControlsRow.style.cssText = [
  'position:absolute', 'top:46px', 'right:8px', 'z-index:11',
  'display:flex', 'flex-direction:row', 'align-items:flex-start', 'gap:6px',
].join(';');
root.appendChild(rightControlsRow);

const hoverInteraction = createHoverInteraction(root, viewport, BASE_URL);
hoverInteraction.clearSample(ACTIVE_SAMPLE);
hoverInteraction.setHasTranscripts(!!(SAMPLE_XENIUM_META[ACTIVE_SAMPLE] &&
  SAMPLE_XENIUM_META[ACTIVE_SAMPLE].genes &&
  SAMPLE_XENIUM_META[ACTIVE_SAMPLE].genes.length));

const _hoverCellCallbacks = {
  onCellsLoaded: (cells, sample, tileKey) => hoverInteraction.addCells(cells, sample, tileKey),
  onSampleChanged: (sample) => {},
  hideTooltip: () => hoverInteraction.hideTooltip(),
};
const _hoverTxCallbacks = {
  onTranscriptsLoaded: (pts, sample, tileKey) => hoverInteraction.addTranscripts(pts, sample, tileKey),
  onSampleChanged: (sample) => {},
  hideTooltip: () => hoverInteraction.hideTooltip(),
};

const transcripts = createXeTranscripts(
  root, BASE_URL, META, SAMPLE_XENIUM_META[ACTIVE_SAMPLE],
  viewport, log, rightControlsRow, ACTIVE_SAMPLE, _hoverTxCallbacks
);
const cells = createXeCells(
  root, BASE_URL, META, SAMPLE_CELLS_META[ACTIVE_SAMPLE],
  viewport, log, rightControlsRow, ACTIVE_SAMPLE, settings,
  ANNOTATION_LAYERS, _hoverCellCallbacks
);
// Hit-testing must re-check live visibility on every hover — a category/gene
// toggle doesn't touch hover.js's spatial index, so without this a hidden
// cell/transcript would keep winning nearest-hit and re-showing its tooltip
// on the next mousemove ("ghost" tooltip for something no longer drawn).
hoverInteraction.setCellVisibilityFilter(cell => cells.isCellVisible(cell));
hoverInteraction.setTranscriptVisibilityFilter(pt => transcripts.isTranscriptVisible(pt));
const patches = HAS_TILE_COORDS
  ? createPatchOverlay(root, viewport, settings, (drawn, total) => log(`${drawn} tiles displayed (${total} total)`))
  : null;
if (patches) patches.setContext(ACTIVE_SAMPLE, BASE_URL, TILE_SIZE, SAMPLE_SECONDARY_MATRIX[ACTIVE_SAMPLE]);
const visiumOverlay = HAS_VISIUM
  ? createVisiumOverlay(root, viewport, VISIUM_GENES_BY_SAMPLE)
  : null;
if (visiumOverlay) visiumOverlay.setContext(ACTIVE_SAMPLE, BASE_URL);
// Keeps the Annotations tab's list-row highlight in sync with whichever
// canvas layer (draw.js's +/- strokes, or annotations_canvas.js's library
// annotations) currently holds a selection — wired below as the onSelect
// callback for both, so a selection driven from either the list (row click)
// or a canvas dblclick ends up highlighting the same row. _metadataPanel is
// declared further below (with `let`, initialized to null) — safe to
// reference here since this only runs later, on an actual selection.
function _syncAnnotationsTabSelection(kind, id) {
  const api = _metadataPanel && _metadataPanel.getAnnotationsApi && _metadataPanel.getAnnotationsApi();
  if (api && typeof api.selectRow === 'function') api.selectRow(kind, id);
}
// Fired once per finished lasso stroke (annotationsCanvas's onLassoSelect)
// with every library annotation id the drawn area touched — replaces the
// Annotations tab's checked set outright, same as a fresh lasso replaces
// its own on-canvas outline (see annotations_canvas.js's _lassoReset).
function _syncAnnotationsTabChecks(ids) {
  const api = _metadataPanel && _metadataPanel.getAnnotationsApi && _metadataPanel.getAnnotationsApi();
  if (api && typeof api.setCheckedIds === 'function') api.setCheckedIds(ids);
}
// Selecting a stroke clears any active library-annotation selection on the
// other canvas layer, so only one yellow highlight (list + canvas) is ever
// shown at a time; annotationsCanvas is declared with `const` further below
// but, same as above, this callback only runs on a later user interaction.
const draw = createDraw(root, viewport, settings, (id, kind) => {
  if (id != null) annotationsCanvas.clearSelection();
  _syncAnnotationsTabSelection(kind, id);
});
hoverInteraction.setDrawRef(draw);

// Keep the Annotations tab list / badges / thumbnail overlays in sync with
// direct draw+/draw- mutations that don't go through boot.js's own
// _pushPromotedStroke / _deletePosNegStroke helpers (i.e. drawing a new
// stroke, undo, and Delete-key/selection removal, all wired directly by
// toolbar.js to the draw object). Wrapping here — rather than editing
// draw.js — keeps draw.js focused purely on canvas/geometry concerns.
function _refreshAfterDrawChange() {
  strokesBySample[ACTIVE_SAMPLE] = draw.getStrokes();
  _refreshAnnotationBadges();
  if (_metadataPanel && _metadataPanel.getAnnotationsApi()) _metadataPanel.getAnnotationsApi().refresh();
  if (typeof sampleRibbonApi !== 'undefined' && sampleRibbonApi) sampleRibbonApi.updateThumbOverlays();
  // Drawing/undoing/deleting/clearing a draw+/draw- stroke changes the
  // pos/neg counts in the Metadata tab's "Annotations" column too — keep it
  // live instead of only updating on the next unrelated sort/filter/click.
  if (_metadataPanel) _metadataPanel.refreshTable();
}
for (const _drawFn of ['onMouseUp', 'undoLast', 'deleteSelected', 'clear']) {
  const _orig = draw[_drawFn];
  draw[_drawFn] = function (...args) {
    const result = _orig.apply(draw, args);
    _refreshAfterDrawChange();
    return result;
  };
}

// ── §2-§13 annotation library subsystem (coexists with draw.js pos/neg) ────
function _getMppForSample(sample) {
  const m = SAMPLE_META[sample];
  return (m && m.mpp) || MPP || null;
}
// sampleRibbonApi / _metadataPanel are created further below; this indirection
// lets annotations.js notify them (list refresh, thumbnail overlay, badges)
// on every mutation (add/delete/edit/status/promote/undo/redo) instead of
// only when the user switches tabs or samples.
let _onAnnotationsChange = null;
// Created here (rather than down in the "Modals" section below) because
// createAnnotations() needs it immediately, to show the reviewed-annotation
// edit-confirmation dialog in the same style as every other app dialog.
const modalHelpers = createModalHelpers();
const annotations = createAnnotations({
  viewport, log,
  getMppForSample: _getMppForSample,
  baseUrl: BASE_URL,
  currentUser: CURRENT_USER,
  confirmEditReviewed: (ann) => modalHelpers.showConfirm(
    `"${ann.label || ann.class}" has been reviewed. Editing it will change its status to "edited". Continue?`),
  onPromotedToPosNeg: (sample, cls, copies, groupId) => _pushPromotedStroke(sample, cls, copies, groupId),
  onChange: (sample) => { if (typeof _onAnnotationsChange === 'function') _onAnnotationsChange(sample); },
});
const annotationsCanvas = createAnnotationsCanvas({
  container: root, viewport, annotations,
  getActiveSample: () => ACTIVE_SAMPLE,
  settings,
  log,
  onSelect: (id) => {
    if (id != null) draw.clearSelection();
    _syncAnnotationsTabSelection('library', id);
  },
  onLassoSelect: (ids) => _syncAnnotationsTabChecks(ids),
});

// ── per-sample stroke storage ──────────────────────────────────────────────
const strokesBySample = {};
const viewportStateBySample  = {};
const transcriptStateBySample = {};
const cellStateBySample = {};
for (const sample of SAMPLES) {
  strokesBySample[sample] = { strokes_positive: [], strokes_negative: [] };
}

// §3/§4/§5: bridge into the pre-existing draw+/draw- stroke system, which is
// the actual positive/negative set consumed downstream (not this file's own
// annotations-store 'positive'/'negative' buckets, which only track
// promoted-copy provenance). Used both for the Annotations tab summary and
// to make "Copy → pos/neg" promotions show up as real strokes.
function _countGroups(list) {
  const seen = new Set();
  for (const s of (list || [])) seen.add(s.group_id !== undefined ? s.group_id : s.id);
  return seen.size;
}
function _getPosNegCounts(sample) {
  const s = (sample === ACTIVE_SAMPLE) ? draw.getStrokes() : (strokesBySample[sample] || { strokes_positive: [], strokes_negative: [] });
  return {
    positive: _countGroups(s.strokes_positive),
    negative: _countGroups(s.strokes_negative),
  };
}
function _getPosNegStrokes(sample) {
  return (sample === ACTIVE_SAMPLE) ? draw.getStrokes() : (strokesBySample[sample] || { strokes_positive: [], strokes_negative: [] });
}
// Delete a single draw+/draw- stroke by id so it can be removed from the
// Annotations tab list, not just via "undo last".
function _deletePosNegStroke(sample, cls, id) {
  if (sample === ACTIVE_SAMPLE) {
    draw.selectStroke(id);
    draw.deleteSelected();
    strokesBySample[sample] = draw.getStrokes();
  } else {
    const bucket = strokesBySample[sample] || { strokes_positive: [], strokes_negative: [] };
    const key = cls === 'negative' ? 'strokes_negative' : 'strokes_positive';
    bucket[key] = (bucket[key] || []).filter(s => s.id !== id);
    strokesBySample[sample] = bucket;
  }
  _refreshAnnotationBadges();
  if (_metadataPanel && _metadataPanel.getAnnotationsApi()) _metadataPanel.getAnnotationsApi().refresh();
  if (_metadataPanel) _metadataPanel.refreshTable();
  sampleRibbonApi.updateThumbOverlays();
}
// "Copy → anno": import a draw+/draw- stroke into the annotation library as
// an independent copy (mirrors the existing "Copy → pos/neg" promotion, just
// in the opposite direction), tagging the new annotation's class from the
// stroke's kind so it's easy to tell where it came from. Strokes sharing the
// same group_id (e.g. several disjoint noodle-brush contours from one
// stroke) are imported together as a single grouped library annotation, so
// undo/redo/export/copy/promote treat the whole shape (holes included) as
// one unit.
function _strokeToRings(stroke) {
  const closeRing = pts => {
    const points = (pts || []).map(p => ({ x: p.x, y: p.y }));
    if (points.length < 3) return null;
    const first = points[0], last = points[points.length - 1];
    if (Math.hypot(last.x - first.x, last.y - first.y) > 1e-6) points.push({ x: first.x, y: first.y });
    return points;
  };
  const rings = [closeRing(stroke.points)].filter(Boolean);
  for (const hole of (stroke.holes || [])) { const r = closeRing(hole); if (r) rings.push(r); }
  return rings;
}
// Ring nesting assembly (outer+holes vs. disjoint siblings) lives in
// annotations.js (assembleRingsIntoPieces / buildAnnotationsFromRings) so
// this stroke-import path, the noodle-brush freehand draw path, and any
// future multi-contour source all resolve nesting identically.
function _importStrokeToAnnotation(sample, cls, stroke) {
  const strokes = _getPosNegStrokes(sample);
  const bucket = (cls === 'negative' ? strokes.strokes_negative : strokes.strokes_positive) || [];
  const siblings = (stroke.group_id !== undefined)
    ? bucket.filter(s => s.group_id === stroke.group_id)
    : [stroke];
  const rings = siblings.flatMap(_strokeToRings);
  if (!rings.length) return null;
  const anns = annotations.buildAnnotationsFromRings(sample, rings, { cls });
  if (!anns.length) return null;
  annotations.addAnnotationGroup(sample, 'library', anns);
  return anns[0];
}
// Turn each promoted library annotation copy into exactly ONE draw+/draw-
// stroke object (outer ring as `points`, any additional rings as `holes` on
// that same stroke object) instead of flattening every ring into its own
// sibling stroke \u2014 a single multi-ring/hole annotation should reappear as
// one multi-contour positive/negative stroke, not several. Only genuinely
// disjoint sibling pieces (separate annotations sharing one group_id)
// become separate stroke objects, still tagged with that shared group_id so
// draw.js/the Annotations tab continue to treat them as one logical action.
function _pushPromotedStroke(sample, cls, copies, groupId) {
  const copyList = Array.isArray(copies) ? copies : [copies];
  const strokeObjs = [];
  for (const ann of copyList) {
    const rings = ann.rings || [];
    if (!rings.length || !rings[0] || !rings[0].length) continue;
    const strokeObj = { id: ann.id, points: rings[0].map(p => ({ x: p.x, y: p.y })), group_id: groupId };
    const holes = rings.slice(1).filter(r => r && r.length);
    if (holes.length) strokeObj.holes = holes.map(r => r.map(p => ({ x: p.x, y: p.y })));
    strokeObjs.push(strokeObj);
  }
  if (!strokeObjs.length) return;
  if (sample === ACTIVE_SAMPLE) {
    const cur = draw.getStrokes();
    const nextPos = cls === 'positive' ? [...cur.strokes_positive, ...strokeObjs] : cur.strokes_positive;
    const nextNeg = cls === 'negative' ? [...cur.strokes_negative, ...strokeObjs] : cur.strokes_negative;
    draw.setStrokes(nextPos, nextNeg);
    strokesBySample[sample] = { strokes_positive: nextPos, strokes_negative: nextNeg };
  } else {
    const bucket = strokesBySample[sample] || { strokes_positive: [], strokes_negative: [] };
    if (cls === 'positive') bucket.strokes_positive = [...bucket.strokes_positive, ...strokeObjs];
    else bucket.strokes_negative = [...bucket.strokes_negative, ...strokeObjs];
    strokesBySample[sample] = bucket;
  }
  _refreshAnnotationBadges();
  if (_metadataPanel && _metadataPanel.getAnnotationsApi()) _metadataPanel.getAnnotationsApi().refresh();
  if (_metadataPanel) _metadataPanel.refreshTable();
  sampleRibbonApi.updateThumbOverlays();
}

// ── Toolbar ────────────────────────────────────────────────────────────────
const affineAligner = createAffineAligner({
  BASE_URL,
  getSample: () => ACTIVE_SAMPLE,
  onApplied: (sample, mat) => {
    SAMPLE_SECONDARY_MATRIX[sample] = mat;
    if (patches) patches.setContext(ACTIVE_SAMPLE, BASE_URL, TILE_SIZE, SAMPLE_SECONDARY_MATRIX[ACTIVE_SAMPLE]);
    secLayer.drawSecondaryLayer(viewport.getTransform());
    log('Aligned (affine): saved to affine/' + sample + '.affine.csv');
  },
});
const toolbar = createToolbar(root, viewport, draw, BASE_URL,
  HAS_RUN_INFERENCE ? { onRun: (btn) => _overlayCtrlApi.runInference(btn) } : null,
  HAS_RUN_SEARCH ? { onRun: (btn) => _overlayCtrlApi.runSearch(btn) } : null,
  (HAS_RUN_SUBTILE_INFERENCE && !ROI_ONLY) ? { onRun: (btn) => _overlayCtrlApi.runSubtileInference(btn) } : null,
  (HAS_SAVE || HAS_LOAD) ? {
    onSave: HAS_SAVE ? async function(name, btn) {
      if (btn) { btn.disabled = true; }
      strokesBySample[ACTIVE_SAMPLE] = draw.getStrokes();
      try {
        await fetch(BASE_URL + '/strokes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ by_sample: _buildServerStrokesPayload() }),
        });
      } catch (e) {}
      fetch(BASE_URL + '/save_classifier', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }).then(r => r.json()).then(res => {
        log(res.ok ? ('Saved classifier: ' + name) : ('Save error: ' + (res.error || 'unknown')));
      }).catch(err => log('Save error: ' + err))
        .finally(() => { if (btn) btn.disabled = false; });
    } : null,
    onLoad: HAS_LOAD ? function(name, btn) {
      if (btn) { btn.disabled = true; }
      fetch(BASE_URL + '/load_classifier', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }).then(r => r.json()).then(res => {
        if (res.ok) {
          log('Loaded classifier: ' + name);
          const bySample = res.strokes_by_sample || {};
          for (const [s, sd] of Object.entries(bySample)) {
            const mat  = DRAW_ON_SECONDARY && SAMPLE_SECONDARY_MATRIX[s];
            const toP  = mat ? (list => _tfmStrokeList(list, (x, y) => _secToPrim(mat, x, y))) : (list => list);
            strokesBySample[s] = {
              strokes_positive: toP(sd.strokes_positive || []),
              strokes_negative: toP(sd.strokes_negative || []),
            };
          }
          const activeSd = strokesBySample[ACTIVE_SAMPLE] || { strokes_positive: [], strokes_negative: [] };
          draw.setStrokes(activeSd.strokes_positive, activeSd.strokes_negative);
          _refreshAfterDrawChange();
        } else {
          log('Load error: ' + (res.error || 'unknown'));
        }
      }).catch(err => log('Load error: ' + err))
        .finally(() => { if (btn) btn.disabled = false; });
    } : null,
    listNames: HAS_LOAD ? function() {
      return fetch(BASE_URL + '/classifier_names').then(r => r.json()).catch(() => []);
    } : null,
  } : null,
  settings,
  patches,
  visiumOverlay,
  (IS_MONOCHANNEL && mono2d) ? { mono2d, monoMeta: MONO_META, isSampleMono: s => !!(SAMPLE_IS_MONO[s]) } : null,
  { dropdown: secLayer.getSecChDropdown() },
  hoverInteraction,
  HAS_MATRICES ? {
    onAffineAlign: function() {
      if (!SAMPLE_SECONDARY_META[ACTIVE_SAMPLE]) { log('Align: no secondary image for ' + ACTIVE_SAMPLE); return; }
      affineAligner.open();
    },
    onAlign: function(btn, manualShift) {
      if (btn) btn.disabled = true;
      let body;
      if (manualShift && manualShift.manual_dx !== undefined) {
        body = { sample: ACTIVE_SAMPLE, manual_dx: manualShift.manual_dx, manual_dy: manualShift.manual_dy };
      } else {
        const vpRect = root.getBoundingClientRect();
        const tl = viewport.toImageSpace(0, 0);
        const br = viewport.toImageSpace(vpRect.width, vpRect.height);
        const vp = { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
        body = { sample: ACTIVE_SAMPLE, viewport: vp };
      }
      fetch(BASE_URL + '/align', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then(r => r.json()).then(res => {
        if (res.ok && res.matrix) {
          SAMPLE_SECONDARY_MATRIX[ACTIVE_SAMPLE] = res.matrix;
          secLayer.drawSecondaryLayer(viewport.getTransform());
          const dx = res.shift ? res.shift.dx.toFixed(1) : '?';
          const dy = res.shift ? res.shift.dy.toFixed(1) : '?';
          log('Aligned: dx=' + dx + ' dy=' + dy + ' px');
        } else {
          log('Align error: ' + (res.error || 'unknown'));
        }
      }).catch(err => log('Align error: ' + err))
        .finally(() => { if (btn) btn.disabled = false; });
    },
  } : null,
  { annotationsCanvas, annotations, getActiveSample: () => ACTIVE_SAMPLE }
);
toolbar.setMonoActive(!!(IS_MONOCHANNEL && SAMPLE_IS_MONO[ACTIVE_SAMPLE]));
// Expose draw on toolbar for overlay_controls reference
toolbar.draw = draw;

// ── Overlay controls (pred layer + opacity sliders + inference) ────────────
secLayer.initSecChState();
secLayer.buildSecChPanel();
_overlayCtrlApi = createOverlayControls({
  root, viewport, overlayControls, toolbar,
  BASE_URL,
  ACTIVE_SAMPLE_REF: () => ACTIVE_SAMPLE,
  SAMPLE_META, SAMPLE_SECONDARY_META,
  DRAW_ON_SECONDARY, SAMPLE_SECONDARY_MATRIX,
  SAMPLE_SIZES, settings,
  tileLayer, secondaryCanvas: secLayer.secondaryCanvas,
  HAS_RUN_INFERENCE,
  HAS_RUN_SUBTILE_INFERENCE,
  HAS_RUN_SEARCH,
  RUN_USES_GPU,
  drawSecondaryLayer: (t) => secLayer.drawSecondaryLayer(t),
  setActiveSampleFn: (s) => setActiveSample(s),
  scrollSampleRibbonFn: (s) => sampleRibbonApi.scrollToSample(s),
  strokesBySample,
  buildServerStrokesPayload: _buildServerStrokesPayload,
  annotations,
  onAnnotationsAdded: (ids) => {
    const api = _metadataPanel && _metadataPanel.getAnnotationsApi && _metadataPanel.getAnnotationsApi();
    if (api && typeof api.checkIds === 'function') api.checkIds(ids);
  },
});
window.addEventListener('resize', _overlayCtrlApi.resizePredLayer);
_overlayCtrlApi.resizePredLayer();

// ── Temporary ROI (frame + subtile feature cache; see roi.js) ───────────────
roiTool = (HAS_ROI && HAS_RUN_SUBTILE_INFERENCE) ? createRoiTool({
  root, viewport, toolbar, BASE_URL,
  getSample: () => ACTIVE_SAMPLE,
  getMpp: () => _getMppForSample(ACTIVE_SAMPLE),
  overlayApi: _overlayCtrlApi, log, settings,
}) : null;

// ── Subtile point prompts (experimental; see prompt.js) ─────────────────────
promptTool = createPromptTool({
  root, viewport, toolbar, settings, overlayApi: _overlayCtrlApi, BASE_URL,
  getSample: () => ACTIVE_SAMPLE, log,
});

// ── Fullscreen ────────────────────────────────────────────────────────────
createFullscreen({
  overlayControls,
  resizePredLayer: _overlayCtrlApi.resizePredLayer,
  settings,
});

// ── setActiveSample ────────────────────────────────────────────────────────
let _metadataPanel = null;  // declared here to avoid TDZ when setActiveSample is called during ribbon init
// Samples whose annotation/stroke data has actually been loaded into this
// client's in-memory stores (vs. merely knowing its metadata). The Metadata
// tab's per-sample annotation-coverage column must fall back to the
// server-side /annotations/summary snapshot for every sample NOT in this
// set, otherwise unvisited samples wrongly show up empty.
const _visitedSamples = new Set([ACTIVE_SAMPLE]);
let _annotationsSummaryBySample = {};
function setActiveSample(sampleName) {
  if (!SAMPLE_META[sampleName]) return;
  const changed = sampleName !== ACTIVE_SAMPLE;
  if (changed) {
    _visitedSamples.add(sampleName);
    strokesBySample[ACTIVE_SAMPLE] = draw.getStrokes();
    viewportStateBySample[ACTIVE_SAMPLE] = viewport.getTransform();
    if (typeof cells.getState === 'function')
      cellStateBySample[ACTIVE_SAMPLE] = cells.getState();
    if (typeof transcripts.getState === 'function')
      transcriptStateBySample[ACTIVE_SAMPLE] = transcripts.getState();

    fetch(BASE_URL + '/choose_sample', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sample: sampleName }),
    }).catch(() => {});

    // §8: switching away from a slide triggers a save of the slide being left, if dirty.
    annotations.saveIfDirty(ACTIVE_SAMPLE);

    ACTIVE_SAMPLE = sampleName;
    META = SAMPLE_META[sampleName];
    const l0Sample = META.levels[0];

    annotations.loadSample(ACTIVE_SAMPLE).then(() => {
      annotationsCanvas.redraw();
      if (_metadataPanel && _metadataPanel.getAnnotationsApi()) _metadataPanel.getAnnotationsApi().refresh();
      if (typeof sampleRibbonApi !== 'undefined') _refreshAnnotationBadges();
      // The row-click handler that triggered this switch already re-rendered
      // the Metadata table synchronously, before this async load had
      // finished — so its "Annotations" column was computed from this
      // sample's still-empty in-memory store. Re-render again now that the
      // real data is in, instead of leaving that row stale until some other
      // click/sort/filter happens to force a re-render.
      if (_metadataPanel) _metadataPanel.refreshTable();
    });

    if (roiTool) roiTool.onSampleChange();
    hoverInteraction.clearSample(sampleName);
    hoverInteraction.setHasTranscripts(!!(SAMPLE_XENIUM_META[sampleName] &&
      SAMPLE_XENIUM_META[sampleName].genes &&
      SAMPLE_XENIUM_META[sampleName].genes.length));

    tiles.setSample(ACTIVE_SAMPLE);
    tiles.setMeta(META);

    const savedVP = viewportStateBySample[sampleName];
    if (savedVP) {
      viewport.setImageSize(l0Sample.width, l0Sample.height, false);
      viewport.setTransform(savedVP.scale, savedVP.ox, savedVP.oy);
    } else {
      viewport.setImageSize(l0Sample.width, l0Sample.height, true);
    }
    for (const ctrl of secLayer.getSecRgbInFlight().values()) ctrl.abort();
    secLayer.getSecRgbInFlight().clear();
    for (const m of secLayer.getSecChInFlight()) { for (const ctrl of m.values()) ctrl.abort(); m.clear(); }
    secLayer.secCompCache.clear();
    secLayer.initSecChState();
    secLayer.buildSecChPanel();
    transcripts.setContext(ACTIVE_SAMPLE, META, SAMPLE_XENIUM_META[ACTIVE_SAMPLE],
      transcriptStateBySample[sampleName] || null);
    cells.setContext(ACTIVE_SAMPLE, META, SAMPLE_CELLS_META[ACTIVE_SAMPLE],
      cellStateBySample[sampleName] || null);
    if (patches) patches.setContext(ACTIVE_SAMPLE, BASE_URL, TILE_SIZE, SAMPLE_SECONDARY_MATRIX[ACTIVE_SAMPLE]);
    if (visiumOverlay) visiumOverlay.setContext(ACTIVE_SAMPLE, BASE_URL);
    if (mono2d) mono2d.setSample(ACTIVE_SAMPLE);
    _updateMonoLayerVisibility();
    _updateWandPixelSource();
    if (toolbar && typeof toolbar.setMonoActive === 'function')
      toolbar.setMonoActive(!!(SAMPLE_IS_MONO[ACTIVE_SAMPLE]));
    if (toolbar && typeof toolbar.checkActiveUsers === 'function') toolbar.checkActiveUsers();
    _overlayCtrlApi.clearPredPoints();
    _overlayCtrlApi.clearContours();
    _overlayCtrlApi.drawPredLayer();
    secLayer.drawSecondaryLayer(viewport.getTransform());
    _overlayCtrlApi.updateOpacitySliderVisibility();

    const savedStrokes = strokesBySample[ACTIVE_SAMPLE];
    draw.setStrokes(savedStrokes.strokes_positive, savedStrokes.strokes_negative);
    if (promptTool) promptTool.onSampleChange();
  }

  for (const card of samplesRibbon.querySelectorAll('[data-sample-card]')) {
    const isActive = card.dataset.sampleName === sampleName;
    card.style.outline   = isActive ? '2px solid #53d9ff' : 'none';
    card.style.background= isActive ? '#272727' : '#1d1d1d';
  }
  log('Sample: ' + sampleName + (SAMPLE_MAPPING[sampleName] ? ' (' + SAMPLE_MAPPING[sampleName] + ')' : ''));

  // Sync metadata panel row highlights
  if (_metadataPanel) _metadataPanel.syncActiveSample();
}

// Expose to window for external callers
window.setActiveSample = setActiveSample;

// ── Sample ribbon ──────────────────────────────────────────────────────────
_overlayCtrlApi.updateOpacitySliderVisibility();

const sampleRibbonApi = createSampleRibbon({
  samplesRibbon, root, viewport,
  SAMPLES, SAMPLE_META, SAMPLE_XENIUM_META, SAMPLE_CELLS_META,
  SAMPLE_MAPPING, SAMPLE_METADATA, KOMP_SAMPLES,
  BASE_URL,
  ACTIVE_SAMPLE_REF: () => ACTIVE_SAMPLE,
  setActiveSampleFn: setActiveSample,
  getAnnotationsForMinimap: (sampleName) => annotations.listAnnotations(sampleName, 'library'),
});
sampleRibbonApi.buildSampleRibbon();

// ── Lazy samples: poll the server until every sample has connected (or failed) ──
(function _pollSampleStatus() {
  const done = new Set(SAMPLES.filter(s => SAMPLE_META[s]));
  if (done.size >= SAMPLES.length) return;
  const tick = async () => {
    try {
      const qs = [...done].map(s => 'seen=' + encodeURIComponent(s)).join('&');
      const st = await (await fetch(BASE_URL + '/sample_status?' + qs)).json();
      for (const [s, v] of Object.entries(st)) {
        if (done.has(s)) continue;
        if (v.status === 'ready' && v.payload) {
          const p = v.payload;
          SAMPLE_META[s] = p.meta;
          if (p.xenium_meta) SAMPLE_XENIUM_META[s] = p.xenium_meta;
          if (p.cells_meta) SAMPLE_CELLS_META[s] = p.cells_meta;
          if (p.secondary_meta) SAMPLE_SECONDARY_META[s] = p.secondary_meta;
          if (p.secondary_matrix) SAMPLE_SECONDARY_MATRIX[s] = p.secondary_matrix;
          SAMPLE_IS_MONO[s] = !!p.is_mono;
          done.add(s);
          sampleRibbonApi.markSampleReady(s);
        } else if (v.status === 'error') {
          done.add(s);
          sampleRibbonApi.markSampleError(s, v.error);
        }
      }
      _refreshAnnotationBadges();
    } catch (e) { /* server busy: retry */ }
    if (done.size < SAMPLES.length) setTimeout(tick, 1000);
  };
  setTimeout(tick, 500);
})();
function _refreshAnnotationBadges() {
  // A sample not yet visited this session has an empty in-memory annotations
  // store regardless of what's actually saved for it (same caveat as
  // getAnnotationSummary below), so its badge must fall back to the
  // server-side /annotations/summary snapshot instead of falsely showing 0.
  sampleRibbonApi.updateAnnotationBadges(s => {
    if (!_visitedSamples.has(s)) {
      const summary = _annotationsSummaryBySample[s];
      return { dirty: false, count: summary ? (summary.library || 0) : 0 };
    }
    return {
      dirty: annotations.isDirty(s),
      count: annotations.listAnnotations(s, 'library').length,
    };
  });
  // Keep the per-thumbnail annotation-preview dots/outlines in sync too.
  // This piggybacks on the same (infrequent: on mutation + 5s poll) cadence
  // as the badges above, rather than the high-frequency viewport pan/zoom
  // path, since it redraws every sample's minimap preview, not just the
  // active one.
  sampleRibbonApi.redrawAnnotationPreviews();
}
_refreshAnnotationBadges();

// ── Metadata panel (tab strip + panel) ────────────────────────────────────
_metadataPanel = createMetadataPanel({
  samplesRibbon, root,
  SAMPLES, SAMPLE_META, SAMPLE_METADATA,
  BASE_URL,
  ACTIVE_SAMPLE_REF: () => ACTIVE_SAMPLE,
  setActiveSampleFn: setActiveSample,
  onFilterChange: (samples) => sampleRibbonApi.setVisibleSamples(samples),
  onSampleSelect: (name) => sampleRibbonApi.scrollToSample(name),
  scrollRibbonToSample: (name) => sampleRibbonApi.scrollToSample(name),
  // Force the thumbnail rect/annotation-preview canvases to the ribbon's
  // new on-screen size right after a tab switch reveals/resizes it, rather
  // than waiting on ResizeObserver (which can lag a frame behind a
  // display:none -> visible transition and leave the overlays stale).
  onTabChange: (tab) => {
    if (tab === 'samples' || tab === 'annotations') requestAnimationFrame(() => sampleRibbonApi.forceResizeAll());
  },
  buildAnnotationsPanel: (annotContainer) => createAnnotationsTab({
    container: annotContainer,
    annotations,
    annotationsCanvas,
    getActiveSample: () => ACTIVE_SAMPLE,
    viewport,
    settings,
    log,
    getPosNegCounts: _getPosNegCounts,
    getPosNegStrokes: _getPosNegStrokes,
    onDeletePosNegStroke: _deletePosNegStroke,
    onImportPosNegToAnnotation: _importStrokeToAnnotation,
    // draw.selectStroke's own onSelect hook (wired above) already clears any
    // active library-annotation selection and syncs this tab's highlight.
    onSelectPosNegStroke: (cls, id) => {
      draw.selectStroke(id);
      draw.panZoomTo(id);
    },
    modalHelpers,
  }),
  getAnnotationSummary: (sampleName) => {
    // A sample this client hasn't loaded yet this session has empty
    // in-memory stores regardless of what's actually saved for it, so its
    // row must fall back to the server-side /annotations/summary snapshot
    // fetched once at boot instead of the (falsely empty) live counts.
    if (!_visitedSamples.has(sampleName)) {
      const s = _annotationsSummaryBySample[sampleName];
      if (!s) return { text: '\u2014' };
      const lib = s.library || 0, pos = s.positive_strokes || 0, neg = s.negative_strokes || 0;
      if (!lib && !pos && !neg) return { text: '\u2014' };
      return { text: `${lib} lib / ${pos} pos / ${neg} neg` };
    }
    const anns = annotations.listAnnotations(sampleName, 'library');
    const { positive: posCount, negative: negCount } = _getPosNegCounts(sampleName);
    if (!anns.length && !posCount && !negCount) return { text: '\u2014' };
    return { text: `${anns.length} lib / ${posCount} pos / ${negCount} neg` };
  },
});

// One-time fetch of cross-sample annotation counts, so the Metadata tab's
// overview table reflects every sample's true saved state immediately,
// not just whichever samples happen to get visited during this session.
fetch(BASE_URL + '/annotations/summary').then(r => r.json()).then(res => {
  if (res && res.ok && res.summary) {
    _annotationsSummaryBySample = res.summary;
    if (_metadataPanel) _metadataPanel.refreshTable();
    _refreshAnnotationBadges();
  }
}).catch(() => {});

// Now that both exist, route every annotations.js mutation straight through
// to the list/thumbnail/badges (fixes: undo/redo, boolean ops, vertex-edit,
// and status/class changes not refreshing until a tab/sample switch).
_onAnnotationsChange = () => {
  annotationsCanvas.redraw();
  sampleRibbonApi.updateThumbOverlays();
  if (_metadataPanel && _metadataPanel.getAnnotationsApi()) _metadataPanel.getAnnotationsApi().refresh();
  _refreshAnnotationBadges();
  // Keep the Metadata tab's "Annotations" column live too, not just the
  // Annotations tab itself — otherwise an edit only shows up there once
  // some unrelated sort/filter/click happens to force a re-render.
  if (_metadataPanel) _metadataPanel.refreshTable();
};

// ── Scale bar ─────────────────────────────────────────────────────────────
createScaleBar(root, viewport, MPP);

// ── Footer controls ───────────────────────────────────────────────────────
createFooterControls({
  SAMPLES,
  ACTIVE_SAMPLE_REF: () => ACTIVE_SAMPLE,
  BASE_URL,
  STOP_URL: _STOP_URL,
  draw, strokesBySample,
  drawPredLayer:   _overlayCtrlApi.drawPredLayer,
  clearPredPoints: _overlayCtrlApi.clearPredPoints,
  modalHelpers,
  log,
  resizePredLayer: _overlayCtrlApi.resizePredLayer,
  forceResizeSampleRibbon: sampleRibbonApi.forceResizeAll,
  // tiles.js / multichannel.js only redraw on viewport.onChange (pan/zoom),
  // not on a plain container resize, so re-notify with the unchanged
  // transform to make them re-fetch/cover the newly (un)revealed area.
  refitViewport: () => { const t = viewport.getTransform(); viewport.setTransform(t.scale, t.ox, t.oy); },
});

// ── Root event listeners ──────────────────────────────────────────────────
// crosshair on click-tool mouseup
root.addEventListener('mouseup', e => {
  if (toolbar.getActiveTool() !== 'click') { cross.style.display = 'none'; return; }
  const r = root.getBoundingClientRect();
  cross.style.left    = (e.clientX - r.left) + 'px';
  cross.style.top     = (e.clientY - r.top)  + 'px';
  cross.style.display = 'block';
});

// coordinate display
root.addEventListener('mousemove', e => {
  const r   = root.getBoundingClientRect();
  const vpX = e.clientX - r.left;
  const vpY = e.clientY - r.top;
  const img = viewport.toImageSpace(vpX, vpY);
  const ix  = Math.round(img.x);
  const iy  = Math.round(img.y);
  statusCoord.textContent = 'x: ' + ix + '  y: ' + iy;
});
root.addEventListener('mouseleave', () => { statusCoord.textContent = ''; });

// ── flush strokes (window API) ─────────────────────────────────────────────
window.ivFlushStrokes = function() {
  strokesBySample[ACTIVE_SAMPLE] = draw.getStrokes();
  const payload = { by_sample: strokesBySample };
  let totalPos = 0, totalNeg = 0;
  for (const sample in strokesBySample) {
    totalPos += (strokesBySample[sample].strokes_positive || []).length;
    totalNeg += (strokesBySample[sample].strokes_negative || []).length;
  }
  fetch(BASE_URL + '/strokes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(() => {
    log('All annotations transferred (' + totalPos + ' pos, ' + totalNeg + ' neg across all samples)');
  }).catch(err => log('Transfer error: ' + err));
};

// ── status bar — viewport onChange ─────────────────────────────────────────
viewport.onChange(t => {
  secLayer.drawSecondaryLayer(t);
  _overlayCtrlApi.drawPredLayer();
  _overlayCtrlApi.drawContourLayer();
  sampleRibbonApi.updateThumbOverlays();
  const lvl  = META.levels;
  const sens = settings ? settings.get('levelSensitivity') : 1.0;
  const level = (tiles && tiles.getLevel) ? tiles.getLevel() : (() => {
    let l = META.n_levels - 1;
    for (let i = 0; i < META.n_levels; i++) {
      if (t.scale >= sens / lvl[i].downsample) { l = i; break; }
    }
    return l;
  })();
  const _mappedName = SAMPLE_MAPPING[ACTIVE_SAMPLE] ? ' (' + SAMPLE_MAPPING[ACTIVE_SAMPLE] + ')' : '';
  log('sample ' + ACTIVE_SAMPLE + _mappedName + '  |  zoom ' + t.scale.toFixed(3) + 'x  |  level ' + level
    + '  (' + lvl[level].width + 'x' + lvl[level].height + ')');
});

// ── Trigger initial tile load ──────────────────────────────────────────────
tiles.update(viewport.getTransform());
secLayer.drawSecondaryLayer(viewport.getTransform());

log('Ready: ' + ACTIVE_SAMPLE);

// ── §8 autosave + initial annotation load for the starting sample ─────────
annotations.loadSample(ACTIVE_SAMPLE).then(() => {
  if (_metadataPanel && _metadataPanel.getAnnotationsApi()) _metadataPanel.getAnnotationsApi().refresh();
  annotationsCanvas.redraw();
  _refreshAnnotationBadges();
  if (_metadataPanel) _metadataPanel.refreshTable();
});
annotations.startAutosave(() => ACTIVE_SAMPLE, 60000);
setInterval(_refreshAnnotationBadges, 5000);
window.addEventListener('beforeunload', () => { annotations.saveIfDirty(ACTIVE_SAMPLE); });

// ── route annotation-tool mouse/keyboard events (polygon/freehand/vertex/ruler) ──
const ANNOT_MOUSE_TOOLS = ['annot_polygon', 'annot_draw', 'annot_draw_positive', 'annot_draw_negative', 'annot_vertex_edit', 'annot_drag', 'annot_split', 'annot_merge', 'annot_erase', 'annot_grow', 'annot_wand', 'annot_lasso', 'ruler'];
function _isUiEventTarget(target) {
  return Boolean(target && target.closest && target.closest('[data-iv-ui="true"]'));
}
// Cmd/Meta + drag on the "draw" tool (annot_draw) → temporary pan, same
// behavior as draw+/draw- in toolbar.js. Hides annotationsCanvas's own
// crosshair for the duration so it doesn't freeze at its pre-drag position.
let annotCmdPanning = false, annotPanX = 0, annotPanY = 0;
root.addEventListener('mousedown', e => {
  const tool = toolbar.getActiveTool();
  if (ANNOT_MOUSE_TOOLS.includes(tool) && !_isUiEventTarget(e.target)) {
    if (tool === 'annot_draw' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      annotCmdPanning = true;
      annotPanX = e.clientX; annotPanY = e.clientY;
      root.style.cursor = 'grabbing';
      annotationsCanvas.onMouseLeave();
      return;
    }
    const r = root.getBoundingClientRect();
    annotationsCanvas.onMouseDown(e.clientX - r.left, e.clientY - r.top, e.altKey);
  }
});
root.addEventListener('mousemove', e => {
  if (annotCmdPanning) {
    viewport.panBy(e.clientX - annotPanX, e.clientY - annotPanY);
    annotPanX = e.clientX; annotPanY = e.clientY;
    return;
  }
  const tool = toolbar.getActiveTool();
  if (ANNOT_MOUSE_TOOLS.includes(tool)) {
    const r = root.getBoundingClientRect();
    annotationsCanvas.onMouseMove(e.clientX - r.left, e.clientY - r.top);
  }
});
root.addEventListener('mouseup', () => {
  if (annotCmdPanning) { annotCmdPanning = false; root.style.cursor = 'none'; return; }
  const tool = toolbar.getActiveTool();
  if (ANNOT_MOUSE_TOOLS.includes(tool)) annotationsCanvas.onMouseUp();
});
root.addEventListener('mouseleave', () => {
  const tool = toolbar.getActiveTool();
  if (ANNOT_MOUSE_TOOLS.includes(tool)) annotationsCanvas.onMouseLeave();
});

// ── touch support (iOS/mobile): 1-finger draw/interact for annot_* tools.
// 2-finger pan + pinch-zoom is handled centrally in toolbar.js (tool-agnostic);
// if a second finger lands mid-stroke here, hand off to that by ending ours.
let annotTouching = false;
root.addEventListener('touchstart', e => {
  if (e.touches.length >= 2) {
    if (annotTouching) { annotationsCanvas.onMouseUp(); annotTouching = false; }
    return;
  }
  const tool = toolbar.getActiveTool();
  if (e.touches.length === 1 && ANNOT_MOUSE_TOOLS.includes(tool) && !_isUiEventTarget(e.target)) {
    e.preventDefault();
    const r = root.getBoundingClientRect();
    annotTouching = true;
    annotationsCanvas.onMouseDown(e.touches[0].clientX - r.left, e.touches[0].clientY - r.top, false);
  }
}, { passive: false });
root.addEventListener('touchmove', e => {
  if (annotTouching && e.touches.length === 1) {
    e.preventDefault();
    const r = root.getBoundingClientRect();
    annotationsCanvas.onMouseMove(e.touches[0].clientX - r.left, e.touches[0].clientY - r.top);
  }
}, { passive: false });
function _endAnnotTouch(e) {
  if (annotTouching && e.touches.length === 0) { annotationsCanvas.onMouseUp(); annotTouching = false; }
}
root.addEventListener('touchend', _endAnnotTouch, { passive: false });
root.addEventListener('touchcancel', _endAnnotTouch, { passive: false });

// Cmd key held/released on the "draw" tool → update cursor in real time,
// mirroring toolbar.js's draw+/draw- behavior.
document.addEventListener('keydown', e => {
  if ((e.key === 'Meta' || e.code === 'ControlLeft') && toolbar.getActiveTool() === 'annot_draw' && !annotCmdPanning) {
    root.style.cursor = 'grab';
  }
});
document.addEventListener('keyup', e => {
  if ((e.key === 'Meta' || e.code === 'ControlLeft') && toolbar.getActiveTool() === 'annot_draw') {
    annotCmdPanning = false;
    root.style.cursor = 'none';
  }
});
document.addEventListener('keydown', e => {
  const tool = toolbar.getActiveTool();
  if (['annot_polygon', 'annot_wand', 'annot_lasso', 'annot_drag', 'ruler'].includes(tool)) annotationsCanvas.onKeyDown(e);
});

// ── wand pixel source: picks the pixel provider matching whichever renderer
// is currently on screen (plain RGB tiles / multichannel composite /
// monochannel2D composite) so the wand samples real displayed pixels
// regardless of image type. IS_MULTICHANNEL is fixed for the whole session
// (chosen at boot); monochannel2D can additionally override per-sample, so
// this is re-run on every sample switch (see _updateMonoLayerVisibility's
// call site below).
function _canvasRegion(canvasEl, sx, sy, sw, sh) {
  if (!canvasEl) return null;
  const x = Math.max(0, Math.floor(sx));
  const y = Math.max(0, Math.floor(sy));
  const w = Math.max(0, Math.min(canvasEl.width - x, Math.ceil(sw)));
  const h = Math.max(0, Math.min(canvasEl.height - y, Math.ceil(sh)));
  if (w <= 0 || h <= 0) return null;
  try { return canvasEl.getContext('2d').getImageData(x, y, w, h); }
  catch (e) { return null; }
}
function _updateWandPixelSource() {
  const isMonoActive = !!(IS_MONOCHANNEL && MONO_META && SAMPLE_IS_MONO[ACTIVE_SAMPLE]);
  if (isMonoActive) {
    annotationsCanvas.setPixelSource({ getRegion: (x, y, w, h) => _canvasRegion(monoCanvas, x, y, w, h) });
  } else if (IS_MULTICHANNEL && typeof tiles.getCanvas === 'function') {
    annotationsCanvas.setPixelSource({ getRegion: (x, y, w, h) => _canvasRegion(tiles.getCanvas(), x, y, w, h) });
  } else if (typeof tiles.getRenderedRegion === 'function') {
    annotationsCanvas.setPixelSource({ getRegion: (x, y, w, h) => tiles.getRenderedRegion(x, y, w, h) });
  } else {
    annotationsCanvas.setPixelSource(null);
  }
}
_updateWandPixelSource();

// ── Async annotation layers ────────────────────────────────────────────────
fetch(BASE_URL + '/annotation_layers')
  .then(r => r.json())
  .then(layers => {
    ANNOTATION_LAYERS = layers;
    cells.setAnnotationLayers(layers);
  })
  .catch(() => {});

// ── Guided demo ────────────────────────────────────────────────────────────
window.__ivDemo = createDemo();
