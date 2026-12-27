/**
 * settings.js
 *
 * Gear button (⚙) + floating settings panel, appended to the overlay-controls
 * bar. Persists values to localStorage between sessions and notifies registered
 * listeners on every change. Also synced server-side, to
 * .<username>-dianne-settings.json in the notebook's working directory,
 * whenever the panel is closed — `persistedSettings` (loaded once at server
 * startup from that same file) seeds a fresh browser's initial values before
 * this browser's own localStorage overrides are applied.
 *
 * Exposes:
 *   settings.get(key)       → current value
 *   settings.set(key, val)  → update + persist + notify listeners
 *   settings.onChange(fn)   → register callback  fn(key, val)
 *                             key === null signals a full reset
 */
function createSettings(toolbarEl, rootEl, defaults, baseUrl, persistedSettings, hasCuda) {
  const LS_KEY = 'ivViewerSettings';

  const DEFAULTS = Object.assign({
    zoomSpeed          : 0.001,      // zoom factor per mouse-wheel deltaY unit
    levelSensitivity   : 0.5,        // multiplier for pyramid level-switch threshold
    tileCacheSize      : 300,        // max image tile blobs held in browser memory
    prefetchBorder     : 1,          // extra tile rows/cols loaded outside viewport
    nativeFullscreen   : false,      // fullscreen button uses the browser's native Fullscreen API (off: custom in-page fullscreen)
    renderQuality      : 'pixelated',// CSS image-rendering for tile <img> elements
    roiEnabled         : false,      // experimental: show the ROI toolbar button
    rgbProcessing      : 'none',     // server-side RGB tile processing: 'none' | 'macenko_<target>'
    jpegQuality        : 90,         // JPEG compression quality for image tiles (1–95)
    cellCacheSize      : 500,        // max cell JSON tile responses in memory
    maxCellsBoundaries : 25000,      // force dots when visible cell count exceeds this (0 = off)
    inferMsPerCell     : 0.25,       // loader animation ms per cell in inference sample
    patchOpacity       : 0.35,       // semi-transparency of the patch/tile overlay (0–1)
    contourSimplify    : true,       // auto-simplify newly drawn library annotation contours
    contourSimplifyPx  : 1.0,        // simplification tolerance, in *screen* px (scale-independent)
    contourSimplifyOnExport : false, // additionally re-simplify at GeoJSON export time
    contourSimplifyExportPx : 50,    // export tolerance, in *image*-space px (not screen-scaled)
    probContourThreshold : 0.5,      // "show contours"/"Add" probability cutoff (0-1)
    probContourSigma     : 30,       // Gaussian blur sigma before thresholding, full-res image px
    probContourMinArea   : 5000,     // minimum contour area to keep, full-res image px²
    enableSubtileInference : false,  // show the "Run subtile" toolbar button (GPU if available, else CPU; needs precomputed features without CUDA)
    exportJpegMap      : false,      // experimental: after inference, save {sample}-{class}-map.jpeg (1 px per tile/subtile, grayscale = probability) in the annotations dir
    roiMaxPx           : 5000,       // experimental: max ROI frame side, level-0 px
    roiMaxResizedPx    : 8000,       // experimental: max side of the ROI after resizing to the target mpp
    enablePromptSubtiles : false,    // experimental: show the "prompt" tool (subtile point prompts)
    useLocalGpu        : false,      // no server CUDA: run Run/Run-subtile inference on this browser's GPU (WebGPU)
  }, defaults || {});

  const _hasCuda = !!hasCuda;

  // Load persisted values; only accept keys/types that exist in DEFAULTS.
  let vals = Object.assign({}, DEFAULTS);
  // Server-synced snapshot (from .<username>-dianne-settings.json) applies
  // first, so a fresh browser for this user starts from their last-synced
  // state; this browser's own localStorage (if any) then overrides it below.
  if (persistedSettings && typeof persistedSettings === 'object') {
    for (const k of Object.keys(DEFAULTS)) {
      if (k in persistedSettings && typeof persistedSettings[k] === typeof DEFAULTS[k]) vals[k] = persistedSettings[k];
    }
  }
  try {
    const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      for (const k of Object.keys(DEFAULTS)) {
        if (k in saved && typeof saved[k] === typeof DEFAULTS[k]) vals[k] = saved[k];
      }
    }
  } catch (e) {}
  // A previously-persisted 'true' from a CUDA-capable server must not silently
  // "enable" the button on a server without CUDA — clamp regardless of source.
  if (_hasCuda || !ivLocalGpuSupported()) vals.useLocalGpu = false;

  // Sync the current values to the server-side per-user settings file
  // whenever the Settings panel is closed (§ export user settings).
  function _syncToServer() {
    if (!baseUrl) return;
    fetch(baseUrl + '/settings/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: vals }),
    }).catch(() => {});
  }

  const listeners = [];

  function get(key) { return vals[key]; }

  function set(key, value) {
    if (key === 'useLocalGpu' && (_hasCuda || !ivLocalGpuSupported())) value = false;
    vals[key] = value;
    try { localStorage.setItem(LS_KEY, JSON.stringify(vals)); } catch (e) {}
    for (const fn of listeners) fn(key, value);
  }

  function onChange(fn) { listeners.push(fn); }

  // ── Gear button ─────────────────────────────────────────────────────────────
  const gearBtn = document.createElement('button');
  gearBtn.type = 'button';
  gearBtn.title = 'Viewer settings';
  gearBtn.dataset.demoId = 'settings-btn';
  gearBtn.dataset.ivUi = 'true';
  gearBtn.style.cssText = [
    'font:12px monospace', 'padding:5px 7px', 'border-radius:6px',
    'border:1px solid #333', 'background:#262626', 'color:#e6e6e6',
    'cursor:pointer', 'display:flex', 'align-items:center', 'line-height:1',
  ].join(';');
  gearBtn.innerHTML = '<span style="font-size:14px">⚙</span>';
  toolbarEl.appendChild(gearBtn);

  // ── Panel ────────────────────────────────────────────────────────────────────
  // Panel lives in rootEl (not toolbarEl) so it is not cropped by the flex
  // container or the toolbar's stacking context.
  const panel = document.createElement('div');
  panel.dataset.ivUi = 'true';
  panel.dataset.demoId = 'settings-panel';
  panel.style.cssText = [
    'position:absolute', 'z-index:20',
    'min-width:318px', 'max-height:78vh', 'overflow-y:auto',
    'background:#1b1b1b', 'color:#ddd',
    'border-radius:8px', 'border:1px solid #3a3a3a',
    'box-shadow:0 6px 28px rgba(0,0,0,0.88)',
    'font:12px monospace', 'display:none',
    // rootEl gets cursor:none while a draw tool is active (custom crosshair
    // cursor drawn on the canvas instead) — without an explicit override the
    // panel inherits that and the real cursor stays invisible while hovering
    // over settings, so force it back to normal here.
    'cursor:auto',
  ].join(';');
  // Prevent scrolling inside the panel from triggering viewer zoom.
  panel.addEventListener('wheel', e => e.stopPropagation());
  rootEl.appendChild(panel);

  function _reposition() {
    const btnRect  = gearBtn.getBoundingClientRect();
    const rootRect = rootEl.getBoundingClientRect();
    const top   = btnRect.bottom - rootRect.top + 4;
    const right = rootRect.right - btnRect.right;
    panel.style.top   = Math.max(4, Math.round(top))   + 'px';
    panel.style.right = Math.max(4, Math.round(right)) + 'px';
  }

  // ── UI helpers ───────────────────────────────────────────────────────────────
  function _makeSectionHeader(label, demoId) {
    const h = document.createElement('div');
    h.style.cssText = [
      'padding:8px 12px 4px', 'font-weight:700', 'font-size:11px',
      'color:#53d9ff', 'letter-spacing:0.5px',
      'border-bottom:1px solid #2a2a2a',
    ].join(';');
    h.textContent = label;
    if (demoId) h.dataset.demoId = demoId;
    return h;
  }

  function _makeRow(label, controlEl, hint) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 12px;min-height:28px;';
    const lbl = document.createElement('span');
    lbl.style.cssText = 'flex:0 0 178px;color:#bbb;font-size:11px;';
    lbl.textContent = label;
    if (hint) lbl.title = hint;
    row.appendChild(lbl);
    row.appendChild(controlEl);
    return row;
  }

  function _makeHint(text) {
    const d = document.createElement('div');
    d.style.cssText = 'padding:0 14px 6px;font-size:10px;color:#555;';
    d.textContent = text;
    return d;
  }

  function _makeSlider({ key, min, max, step, format, commitOnly }) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;align-items:center;gap:6px;flex:1;';
    const slider = document.createElement('input');
    slider.type  = 'range';
    slider.min   = String(min);
    slider.max   = String(max);
    slider.step  = String(step);
    slider.value = String(vals[key]);
    slider.style.cssText = 'flex:1;min-width:72px;cursor:pointer;';
    const badge = document.createElement('span');
    badge.style.cssText = 'min-width:42px;text-align:right;color:#8cf;font-size:11px;white-space:nowrap;';
    const fmt = format || (v => String(Math.round(v)));
    badge.textContent = fmt(Number(vals[key]));
    // commitOnly: just update the badge while dragging (cheap, local feedback)
    // and only call set() — which notifies listeners and can trigger expensive
    // recomputes — once the slider is released ('change'), not on every 'input'.
    slider.addEventListener('input', () => {
      const v = Number(slider.value);
      badge.textContent = fmt(v);
      if (!commitOnly) set(key, v);
    });
    if (commitOnly) {
      slider.addEventListener('change', () => set(key, Number(slider.value)));
    }
    wrap.appendChild(slider);
    wrap.appendChild(badge);
    return wrap;
  }

  function _makeNumber({ key, min, max, step }) {
    const inp = document.createElement('input');
    inp.type  = 'number';
    inp.min   = String(min);
    inp.max   = String(max);
    inp.step  = String(step);
    inp.value = String(vals[key]);
    inp.style.cssText = [
      'width:88px', 'background:#111', 'color:#ddd',
      'border:1px solid #444', 'border-radius:4px',
      'padding:2px 6px', 'font:12px monospace',
    ].join(';');
    inp.addEventListener('change', () => {
      const v = Math.max(Number(inp.min), Math.min(Number(inp.max), Number(inp.value)));
      inp.value = String(v);
      set(key, v);
    });
    return inp;
  }

  function _makeCheckbox({ key, disabled }) {
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.checked = !!vals[key];
    inp.disabled = !!disabled;
    inp.style.cssText = disabled ? 'cursor:not-allowed;opacity:0.5;' : 'cursor:pointer;';
    inp.addEventListener('change', () => set(key, inp.checked));
    return inp;
  }

  function _makeSelect({ key, options }) {
    const sel = document.createElement('select');
    sel.style.cssText = [
      'flex:1', 'background:#111', 'color:#ddd',
      'border:1px solid #444', 'border-radius:4px',
      'padding:2px 6px', 'font:12px monospace', 'cursor:pointer',
    ].join(';');
    for (const [value, label] of options) {
      const opt = document.createElement('option');
      opt.value       = value;
      opt.textContent = label;
      if (vals[key] === value) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => set(key, sel.value));
    return sel;
  }

  // ── Panel builder (called on init and on reset) ──────────────────────────────
  function _buildPanel() {
    panel.innerHTML = '';

    // Sticky title bar
    const titleRow = document.createElement('div');
    titleRow.style.cssText = [
      'display:flex', 'align-items:center', 'justify-content:space-between',
      'padding:10px 12px 8px', 'border-bottom:1px solid #2a2a2a',
      'font-size:13px', 'font-weight:700', 'color:#eee',
      'position:sticky', 'top:0', 'background:#1b1b1b', 'z-index:1',
    ].join(';');
    const titleSpan = document.createElement('span');
    titleSpan.textContent = '⚙ Settings';
    const closeX = document.createElement('button');
    closeX.textContent = '✕';
    closeX.title = 'Close';
    closeX.dataset.demoId = 'settings-close-btn';
    closeX.style.cssText = [
      'background:transparent', 'border:none', 'color:#777',
      'cursor:pointer', 'font-size:14px', 'padding:0 2px', 'line-height:1',
    ].join(';');
    closeX.addEventListener('click', () => { panel.style.display = 'none'; _syncToServer(); });
    titleRow.appendChild(titleSpan);
    titleRow.appendChild(closeX);
    panel.appendChild(titleRow);

    // ── Navigation ─────────────────────────────────────────────────────────────
    panel.appendChild(_makeSectionHeader('Navigation', 'settings-section-navigation'));

    panel.appendChild(_makeRow(
      'Use native fullscreen',
      _makeCheckbox({ key: 'nativeFullscreen' }),
      'On: the fullscreen button uses the browser\'s native fullscreen (Esc exits, hides browser/Jupyter chrome).\n' +
      'Off: in-page fullscreen that just fills the browser window.'));

    panel.appendChild(_makeRow(
      'Scroll / zoom speed',
      _makeSlider({ key: 'zoomSpeed', min: 0.0002, max: 0.005, step: 0.0001,
        format: v => v.toFixed(4) }),
      'Zoom factor applied per mouse-wheel deltaY unit. Default: 0.001'));

    panel.appendChild(_makeRow(
      'Level switch threshold',
      _makeSlider({ key: 'levelSensitivity', min: 0.25, max: 3.0, step: 0.05,
        format: v => v.toFixed(2) }),
      'Controls when the viewer switches to the next pyramid resolution.\n' +
      'Low = load higher-res tiles earlier (sharper, more requests).\n' +
      'High = stay on lower-res tiles longer (faster, coarser).'));
    panel.appendChild(_makeHint('◄ Sharper / more data ──────── Faster / coarser ►'));

    // ── Tile cache ─────────────────────────────────────────────────────────────
    panel.appendChild(_makeSectionHeader('Tile Cache', 'settings-section-tile-cache'));

    panel.appendChild(_makeRow(
      'Max cached tiles',
      _makeSlider({ key: 'tileCacheSize', min: 50, max: 1000, step: 10,
        format: v => String(Math.round(v)) }),
      'Number of decoded image tiles kept in browser memory.\nHigher = faster panning, more RAM used.'));

    panel.appendChild(_makeRow(
      'Prefetch border (tiles)',
      _makeSlider({ key: 'prefetchBorder', min: 0, max: 3, step: 1,
        format: v => String(Math.round(v)) }),
      'Extra rows/columns of tiles loaded beyond the visible viewport.\n' +
      '0 = no prefetch, 1 = default 1-tile border, 3 = aggressive.'));

    panel.appendChild(_makeRow(
      'Render quality',
      _makeSelect({
        key: 'renderQuality',
        options: [
          ['pixelated', 'Pixelated (crisp pixel edges)'],
          ['smooth',    'Smooth (bilinear / anti-aliased)'],
        ],
      }),
      'CSS image-rendering applied to each tile img when zoomed in.'));

    panel.appendChild(_makeRow(
      'JPEG tile quality',
      _makeSlider({ key: 'jpegQuality', min: 10, max: 95, step: 5,
        format: v => String(Math.round(v)) }),
      'Server-side JPEG compression quality for RGB image tiles.\n' +
      'Lower = smaller network payload, faster loading, more artifacts.\n' +
      'Higher = better fidelity, larger transfers. Change takes effect on next tile fetch.'));
    panel.appendChild(_makeHint('\u25c4 Smaller / faster ────────────────── Sharper / larger ►'));

    // ── Cell overlay ───────────────────────────────────────────────────────────
    panel.appendChild(_makeSectionHeader('Cell Overlay', 'settings-section-cell-overlay'));

    panel.appendChild(_makeRow(
      'Max cached cell tiles',
      _makeSlider({ key: 'cellCacheSize', min: 50, max: 500, step: 10,
        format: v => String(Math.round(v)) }),
      'Max cell JSON tile responses kept in browser memory.'));

    panel.appendChild(_makeRow(
      'Max cells → boundaries',
      _makeNumber({ key: 'maxCellsBoundaries', min: 0, max: 100000, step: 500 }),
      'When the total number of visible cells exceeds this threshold, all cells\n' +
      'are rendered as dots instead of boundary polygons (faster, less detail).\n' +
      '0 = always honour the server decision.'));
    panel.appendChild(_makeHint('0 = always honour server  •  suggested: 2 000 – 10 000'));

    // ── Inference loader ───────────────────────────────────────────────────────
    panel.appendChild(_makeSectionHeader('Inference Loader', 'settings-section-inference-loader'));

    panel.appendChild(_makeRow(
      'Animation ms / cell',
      _makeNumber({ key: 'inferMsPerCell', min: 0, max: 5.0, step: 0.01 }),
      'Progress-bar animation duration = n_cells × this value (ms).\n' +
      'Tune to match actual inference wall-clock speed.\n' +
      'Example: 5 000 cells × 0.15 ms = 0.75 s'));
    panel.appendChild(_makeHint('Matches server-side INFERENCE_MS_PER_CELL'));

    // ── Subtile inference ("Run subtile" toolbar button) ────────────────────────
    panel.appendChild(_makeSectionHeader('Subtile Inference', 'settings-section-subtile-inference'));

    const _gpuOk = !_hasCuda && ivLocalGpuSupported();
    const _gpuCb = _makeCheckbox({ key: 'useLocalGpu', disabled: !_gpuOk });
    const _subCb = _makeCheckbox({ key: 'enableSubtileInference' });
    panel.appendChild(_makeRow(
      'Use local GPU',
      _gpuCb,
      'No CUDA on the server: run the Run / Run subtile inference kernel on THIS computer\'s GPU\n' +
      'via WebGPU. Features are downloaded to the browser once (cached afterwards), so the first\n' +
      'run on a slide can transfer hundreds of MB. Falls back to the server on any failure.'));
    const _gpuHint = _makeHint(_hasCuda ? 'Not needed: the server has CUDA.'
      : _gpuOk ? 'Checking WebGPU…' : 'Unavailable: WebGPU needs Chrome on https:// or localhost.');
    panel.appendChild(_gpuHint);
    if (_gpuOk) ivLocalGpuProbe().then(r => { _gpuHint.textContent = r.text; if (!r.ok) { _gpuCb.disabled = true; set('useLocalGpu', false); _gpuCb.checked = false; } });
    panel.appendChild(_makeRow(
      'Enable subtile inference',
      _subCb,
      'Shows a "Run subtile" toolbar button that trains the classifier on subtile features,\n' +
      'then runs a finer-grained inference pass per subtile: on the server GPU (CUDA) or "Use local GPU"\n' +
      'if available, otherwise on server CPUs (~5x slower). Without CUDA the slide\'s subtile\n' +
      'features must already exist (they are not extracted on CPU).'));
    if (!_hasCuda) panel.appendChild(_makeHint('No server CUDA: runs on CPUs (or local GPU), needs precomputed features.'));

    // ── Probability contours ("show contours" eye button / "Add" button) ───────
    panel.appendChild(_makeSectionHeader('Probability Contours', 'settings-section-probability-contours'));

    panel.appendChild(_makeRow(
      'Probability threshold',
      _makeSlider({ key: 'probContourThreshold', min: 0, max: 1, step: 0.01,
        format: v => v.toFixed(2), commitOnly: true }),
      'Probability cutoff (0-1) for extracting contours from the inference\n' +
      'heatmap, used by both the eye (show) and Add buttons next to Prob. Opacity.'));

    panel.appendChild(_makeRow(
      'Blur sigma (image px)',
      _makeSlider({ key: 'probContourSigma', min: 0, max: 500, step: 1,
        format: v => String(Math.round(v)), commitOnly: true }),
      'Gaussian blur applied to the probability mask (full-resolution image px)\n' +
      'before thresholding. Higher = smoother, more merged contours.'));

    panel.appendChild(_makeRow(
      'Min area (image px²)',
      _makeNumber({ key: 'probContourMinArea', min: 0, max: 1e9, step: 1000 }),
      'Contours smaller than this area (full-resolution image px²) are\n' +
      'discarded as noise. Default 1,000,000 px² (~ 1000×1000 px).'));

    // ── Patch overlay ──────────────────────────────────────────────────────────
    panel.appendChild(_makeSectionHeader('Patch Overlay', 'settings-section-patch-overlay'));

    panel.appendChild(_makeRow(
      'Patch opacity',
      _makeSlider({ key: 'patchOpacity', min: 0, max: 1, step: 0.05,
        format: v => v.toFixed(2) }),
      'Fill opacity for the Tiles overlay rectangles (0 = invisible, 1 = solid).'));

    // ── Annotation contours ─────────────────────────────────────────────────
    panel.appendChild(_makeSectionHeader('Annotation Contours', 'settings-section-annotation-contours'));

    panel.appendChild(_makeRow(
      'Auto-simplify on draw',
      _makeCheckbox({ key: 'contourSimplify' }),
      'Automatically reduce vertex count of newly drawn polygon/freehand\n' +
      'library annotations (Douglas-Peucker decimation). Keeps saved GeoJSON\n' +
      'small without visibly changing the outline.'));

    panel.appendChild(_makeRow(
      'Simplify tolerance (screen px)',
      _makeSlider({ key: 'contourSimplifyPx', min: 0.25, max: 20, step: 0.25,
        format: v => v.toFixed(2) }),
      'Max allowed on-screen deviation of the simplified outline from the\n' +
      'original stroke, in screen pixels — converted to image-space tolerance\n' +
      'using the zoom level active when the contour is finished, so contours\n' +
      'drawn zoomed-in or zoomed-out are simplified consistently.'));
    panel.appendChild(_makeHint('Higher = fewer vertices / smaller GeoJSON, lower = more faithful outline'));

    panel.appendChild(_makeRow(
      'Auto-simplify on export',
      _makeCheckbox({ key: 'contourSimplifyOnExport' }),
      'Re-simplify every contour again right before GeoJSON download/export\n' +
      '(on top of, or instead of, the on-draw pass above). Since export is not\n' +
      'tied to a viewport zoom level, this tolerance is a fixed image-space\n' +
      'pixel value (see below) rather than a screen-px one.'));

    panel.appendChild(_makeRow(
      'Export tolerance (image px)',
      _makeSlider({ key: 'contourSimplifyExportPx', min: 1, max: 500, step: 1,
        format: v => String(Math.round(v)) }),
      'Max allowed deviation of the exported outline from the original, in\n' +
      'full-resolution image pixels. Large slides can tolerate a much more\n' +
      'aggressive tolerance here (tens to hundreds of px) than the on-screen\n' +
      'draw-time setting, since one image px is a tiny fraction of a screen px\n' +
      'once zoomed out.'));
    panel.appendChild(_makeHint('Aggressive: 100–300 px  •  Conservative: 10–30 px'));

    // ── Experimental ────────────────────────────────────────────────────────────────────
    panel.appendChild(_makeSectionHeader('Experimental', 'settings-section-experimental'));
    panel.appendChild(_makeRow(
      'Enable ROI',
      _makeCheckbox({ key: 'roiEnabled' }),
      'Shows the ROI toolbar button (draw a frame, compute features, run subtile inference on it only).'));
    panel.appendChild(_makeRow(
      'Enable subtile prompts',
      _makeCheckbox({ key: 'enablePromptSubtiles' }),
      'Shows the "prompt" tool: click positive / negative points to segment similar tissue. Needs\n' +
      'features/seg-subtile-1-ctranspath_prompt.npz next to the sample image.'));
    panel.appendChild(_makeRow(
      'Export JPEG map',
      _makeCheckbox({ key: 'exportJpegMap' }),
      'After each inference run, saves {sample}-{class}-map.jpeg in the annotations directory: one pixel per\n' +
      'tile/subtile (depending on the run), grayscale: pixel value = probability × 255 (0 = no prediction).\n' +
      'The class is taken from the class picker next to "Get".'));
    panel.appendChild(_makeRow(
      'ROI max frame (px)',
      _makeNumber({ key: 'roiMaxPx', min: 256, max: 20000, step: 500 }),
      'Largest ROI frame side, in full-resolution pixels. Larger frames need much more RAM and time\n' +
      'to resize, extract features, and infer. The server hard-caps this at 20 000.'));
    panel.appendChild(_makeRow(
      'ROI max resized (px)',
      _makeNumber({ key: 'roiMaxResizedPx', min: 256, max: 20000, step: 500 }),
      'Largest side of the ROI after resizing to the target mpp (limits upscaling, i.e. how small the\n' +
      'target mpp can be). Held in RAM as RGB: 8000² ≈ 190 MB, 20 000² ≈ 1.2 GB (plus copies).'));
    panel.appendChild(_makeRow(
      'RGB processing',
      _makeSelect({ key: 'rgbProcessing', options: [
        ['none', 'None'], ['macenko_stq', 'Macenko STQ'], ['macenko_tcga', 'Macenko TCGA'], ['macenko_gtex', 'Macenko GTEX']] }),
      'Processes every RGB tile before display. Macenko: stain-normalizes to the chosen reference;\n' +
      'the slide stain is estimated once from a low-resolution overview. Display only (does not affect\n' +
      'analysis/features). Slower tile loads.'));

    panel.appendChild(_makeHint('Experimental / risky: large ROI limits can exhaust memory or take very long — raise with care'));

    // ── Sticky footer with reset button ────────────────────────────────────────
    const footer = document.createElement('div');
    footer.style.cssText = [
      'padding:8px 12px 10px', 'border-top:1px solid #2a2a2a',
      'display:flex', 'justify-content:flex-end',
      'position:sticky', 'bottom:0', 'background:#1b1b1b',
    ].join(';');
    const resetBtn = document.createElement('button');
    resetBtn.textContent = 'Reset to defaults';
    resetBtn.title = 'Restore all settings to built-in defaults (clears saved values)';
    resetBtn.dataset.demoId = 'settings-reset-btn';
    resetBtn.style.cssText = [
      'padding:4px 10px', 'border-radius:4px', 'border:1px solid #555',
      'background:#333', 'color:#bbb', 'cursor:pointer', 'font:11px monospace',
    ].join(';');
    resetBtn.addEventListener('click', () => {
      Object.assign(vals, DEFAULTS);
      try { localStorage.removeItem(LS_KEY); } catch (e) {}
      for (const fn of listeners) fn(null, null);  // null key = full reset signal
      _buildPanel();
      _reposition();
    });
    footer.appendChild(resetBtn);
    panel.appendChild(footer);
  }

  _buildPanel();

  // ── Toggle ───────────────────────────────────────────────────────────────────
  gearBtn.addEventListener('click', e => {
    e.stopPropagation();
    const opening = panel.style.display === 'none';
    panel.style.display = opening ? 'block' : 'none';
    if (opening) _reposition();
  });

  document.addEventListener('click', e => {
    if (panel.style.display === 'none') return;
    if (!panel.contains(e.target) && e.target !== gearBtn) { panel.style.display = 'none'; _syncToServer(); }
  });

  return { get, set, onChange };
}
