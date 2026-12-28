/**
 * toolbar.js
 *
 * Owns the tool buttons DOM and all mouse event routing.
 * This is the ONLY place that attaches mousedown/mousemove/mouseup/wheel
 * to the container. Based on active tool it delegates to:
 *   - viewport  (pan tool)
 *   - draw      (draw tool)
 *   - baseUrl   (click tool → POST /click)
 *
 * Button layout (vertical groups):
 *   Row 1   — pan ✥ | draw (annot_draw) | draw+ | draw-
 *   Row 1b‡ — ruler | polygon | lasso | vertex-edit | split | erase | grow | undo/redo/export/import
 *   Row 2*  — brush-mode | color-picker | undo
 *   Row 3*  — Width [slider]
 *   Row 4*  — Smoothing [slider]
 *   Row 5   — flush ⬇ | visibility 👀 | tiles
 *   Row 6   — save 💾 | load 📂 | inference ▶ | Search | Run subtile   (only if any are enabled)
 *   Row 7†  — [2D Options] [genes]
 *
 *   *  Only visible while draw+/draw- is active.
 *   ‡  Hidden while pan (the default tool) or draw+/draw- is active; shown
 *      once "draw" (annot_draw) or one of its own tools is selected.
 *   †  Only present when a monochannel image and/or visium overlay is active.
 *
 * Exposes:
 *   toolbar.getActiveTool()   → 'pan' | 'draw_positive' | 'draw_negative' | 'click'
 *   toolbar.setTool(name)
 *   toolbar.setInputLocked(bool)  → force 'pan' and disable other tool buttons (pan/zoom stay live)
 */

function createToolbar(container, viewport, draw, baseUrl, runInferenceOptions, searchOptions, runSubtileInferenceOptions, saveLoadOptions, settings, patchOverlay, visiumOverlay, monoOptions, secChOptions, hoverInteraction, alignOptions, annotationsOptions) {
  const ZOOM_SPEED = 0.001;

  let activeTool = 'pan';
  let inputLocked = false;   // true while inference is in flight (see setInputLocked)
  let _toolBeforeLock = null;

  // ── Shared button style helpers ────────────────────────────────────────────
  const _btnCss = [
    'background:transparent', 'border:1px solid #888',
    'color:#eee', 'border-radius:4px', 'padding:2px 7px',
    'cursor:pointer', 'font-size:13px', 'line-height:1.4',
  ].join(';');

  function _mkRow(extraCss) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-direction:row;gap:4px;align-items:center;' + (extraCss || '');
    return row;
  }

  // ── Build toolbar container (vertical column of rows) ──────────────────────
  const bar = document.createElement('div');
  bar.dataset.ivUi = 'true';
  bar.style.cssText = [
    'position:absolute', 'top:8px', 'left:8px', 'z-index:10',
    'display:flex', 'flex-direction:column', 'gap:4px',
    'background:rgba(0,0,0,0.55)',
    'padding:4px 6px', 'border-radius:6px',
  ].join(';');
  container.appendChild(bar);

  // ── Row 1: pan / draw+ / draw- ────────────────────────────────────────────
  const toolRow = _mkRow();
  bar.appendChild(toolRow);

  const tools = [
    { name: 'pan',           label: '✥',     title: 'Pan / zoom' },
    { name: 'annot_draw',    label: 'draw',  title: 'Freehand/disk brush → unclassified library annotation', freehandCls: 'unclassified' },
    { name: 'draw_positive', label: 'draw+', title: 'Draw positive contour' },
    { name: 'draw_negative', label: 'draw-', title: 'Draw negative contour' },
    { name: 'prompt',        label: 'prompt', title: 'Subtile point prompts (experimental)' },
    // { name: 'click',         label: '⊕',     title: 'Click to record point' },
  ];

  // Class + color picker for new draw/polygon annotations (hidden for pan and draw+/draw-)
  let classRow = null, classPicker = null;
  if (annotationsOptions && annotationsOptions.annotationsCanvas) {
    const _acc = annotationsOptions.annotationsCanvas;
    classPicker = createClassPicker({
      annotations: annotationsOptions.annotations, getSample: annotationsOptions.getActiveSample,
      onChange: c => _acc.setFreehandMode(c), redraw: () => _acc.redraw(),
    });
    classRow = _mkRow();
    classRow.style.display = 'none';
    classRow.appendChild(classPicker.el);
    bar.insertBefore(classRow, toolRow.nextSibling);
  }

  const buttons = {};
  let promptHooks = null, promptOk = false;  // set by prompt.js
  for (const t of tools) {
    const btn = document.createElement('button');
    btn.textContent = t.label;
    btn.title       = t.title;
    btn.style.cssText = _btnCss;
    btn.addEventListener('click', () => {
      setTool(t.name);
      // annot_draw/annot_draw_positive/annot_draw_negative drive the shared
      // annotationsCanvas 'freehand' tool — must set its mode/tool explicitly,
      // otherwise it keeps whatever internal tool (e.g. 'polygon') was last set.
      if (t.freehandCls !== undefined && annotationsOptions && annotationsOptions.annotationsCanvas) {
        annotationsOptions.annotationsCanvas.setFreehandMode(classPicker ? classPicker.get() : t.freehandCls);
        annotationsOptions.annotationsCanvas.setTool('freehand');
      } else if (annotationsOptions && annotationsOptions.annotationsCanvas) {
        // pan / draw_positive / draw_negative don't touch annotationsCanvas —
        // without this it keeps whatever annot_* tool was last active (e.g.
        // 'freehand'), leaving its cursor/crosshair preview frozen on screen
        // since it stops receiving mousemove once toolbar's activeTool changes.
        annotationsOptions.annotationsCanvas.setTool(null);
      }
    });
    btn.dataset.demoId = 'tool-' + t.name.replace(/_/g, '-');
    toolRow.appendChild(btn);
    buttons[t.name] = btn;
  }

  // ── Active-sample indicator: blinking green dot when another user's
  // ".{user}-active.lock" file (written server-side on /choose_sample)
  // points at this same sample within the last hour. Placed at the end of
  // Row 1, after the last tool button.
  const _activeDotBlink = document.createElement('style');
  _activeDotBlink.textContent = '@keyframes iv-active-blink { 0%,100%{opacity:1} 50%{opacity:0.15} }';
  document.head.appendChild(_activeDotBlink);
  const activeDot = document.createElement('span');
  activeDot.dataset.demoId = 'active-user-dot';
  activeDot.style.cssText = 'display:none;width:25px;height:25px;border-radius:50%;flex-shrink:0;' +
    'background:#22ff55;box-shadow:0 0 6px 2px rgba(34,255,85,0.8);animation:iv-active-blink 1s ease-in-out infinite;';
  toolRow.appendChild(activeDot);

  function checkActiveUsers() {
    const sample = annotationsOptions && annotationsOptions.getActiveSample();
    if (!sample) return;
    fetch(`${baseUrl}/active_users?sample=${encodeURIComponent(sample)}`)
      .then(r => r.json())
      .then(res => {
        const users = (res && res.users) || [];
        activeDot.style.display = users.length ? 'block' : 'none';
        activeDot.title = users.length ? `Also active on this sample: ${users.join(', ')}` : '';
      })
      .catch(() => {});
  }
  checkActiveUsers();
  setInterval(checkActiveUsers, 20000);

  // ── Row 1b: §6 annotation library tools (polygon / freehand / vertex-edit / ruler) ──
  if (annotationsOptions && annotationsOptions.annotationsCanvas) {
    const _ac = annotationsOptions.annotationsCanvas;
    const _ann = annotationsOptions.annotations;
    const annotRow = _mkRow();
    bar.appendChild(annotRow);
    const annotTools = [
      { name: 'ruler',             label: '📏', title: 'Ruler tool (single measurement, Esc to remove)' },
      { name: 'annot_polygon',     label: '△',  title: 'Polygon tool: click to place vertices, Enter to close' }, // triangle symbol: '△'
      { name: 'annot_lasso',       label: '➰', title: 'Lasso: drag a freehand area to select every annotation it touches (checkmarks them in the Annotations tab); the drawn area stays on screen until you draw a new one, switch tools, or press Esc' },
    //   { name: 'annot_draw',        label: 'draw',  title: 'Freehand/disk brush → unclassified library annotation', freehandCls: 'unclassified' },
    //   { name: 'annot_draw_positive', label: 'draw+', title: 'Freehand/disk brush → positive library annotation', freehandCls: 'positive' },
    //   { name: 'annot_draw_negative', label: 'draw-', title: 'Freehand/disk brush → negative library annotation', freehandCls: 'negative' },
      { name: 'annot_vertex_edit', label: '*',  title: 'Vertex edit: drag/insert/delete vertices' },
      { name: 'annot_drag',        label: '✛',  title: 'Drag: click to select a named contour, then drag to reposition it; drag the circle around it to rotate' },
      { name: 'annot_split',       label: '✂',  title: 'Split: draw a line fully across the selected annotation to divide it' },
      { name: 'annot_merge',       label: '∪',  title: 'Merge: select an annotation, then click a second, overlapping one to merge it in (keeps the first one\'s class)' },
      { name: 'annot_erase',       label: '⊖',  title: 'Erase: chomp out area from the selected annotation with an adjustable disk' },
      { name: 'annot_grow',        label: '⊕',  title: 'Grow: add area onto the selected annotation with an adjustable disk' },
    //   { name: 'annot_wand',        label: '✨', title: 'Wand: click-drag to quick-select by color/optical-density similarity (snaps to edges beyond the brush); release and drag again to keep filling in the same region, Enter to accept, Esc to cancel. Alt+click for single-seed mode: move the mouse to ramp tolerance, click/Enter to accept, Esc to cancel.' },
    ];
    // annot_draw / annot_draw_positive / annot_draw_negative all drive the
    // same underlying annotationsCanvas 'freehand' tool (line or noodle/disk
    // brush, same as draw+/draw- in the main toolbar), just tagging the
    // resulting annotation's class before creation.
    function _isAnnotDrawTool(name) {
      return name === 'annot_draw' || name === 'annot_draw_positive' || name === 'annot_draw_negative';
    }
    for (const t of annotTools) {
      const btn = document.createElement('button');
      btn.textContent = t.label;
      btn.title = t.title;
      btn.style.cssText = _btnCss;
      // annotationsCanvas uses unprefixed internal tool names ('polygon',
      // 'freehand', 'vertex_edit', 'ruler'); the toolbar's own activeTool
      // keeps the 'annot_' prefix so it doesn't collide with other tool names.
      btn.addEventListener('click', () => {
        setTool(t.name);
        if (_isAnnotDrawTool(t.name)) {
          _ac.setFreehandMode(t.freehandCls);
          _ac.setTool('freehand');
        } else {
          _ac.setTool(t.name.replace(/^annot_/, ''));
        }
      });
      btn.dataset.demoId = 'tool-' + t.name.replace(/_/g, '-');
      annotRow.appendChild(btn);
      buttons[t.name] = btn;
    }
    // const finishPolyBtn = document.createElement('button');
    // finishPolyBtn.textContent = '✓';
    // finishPolyBtn.title = 'Finish polygon';
    // finishPolyBtn.style.cssText = _btnCss;
    // finishPolyBtn.addEventListener('click', () => _ac.finishPolygon());
    // annotRow.appendChild(finishPolyBtn);

    const undoAnnotBtn = document.createElement('button');
    undoAnnotBtn.textContent = '↩︎';
    undoAnnotBtn.title = 'Undo annotation geometry edit';
    undoAnnotBtn.dataset.demoId = 'annot-undo-btn';
    undoAnnotBtn.style.cssText = _btnCss;
    undoAnnotBtn.addEventListener('click', () => { _ann.undo(annotationsOptions.getActiveSample()); _ac.redraw(); });
    annotRow.appendChild(undoAnnotBtn);

    const redoAnnotBtn = document.createElement('button');
    redoAnnotBtn.textContent = '↪︎';
    redoAnnotBtn.title = 'Redo annotation geometry edit';
    redoAnnotBtn.style.cssText = _btnCss;
    redoAnnotBtn.addEventListener('click', () => { _ann.redo(annotationsOptions.getActiveSample()); _ac.redraw(); });
    annotRow.appendChild(redoAnnotBtn);

    const exportBtn = document.createElement('button');
    exportBtn.textContent = '⤓ GeoJSON';
    exportBtn.title = 'Export annotations to QuPath-compatible GeoJSON';
    exportBtn.dataset.demoId = 'annot-export-btn';
    exportBtn.style.cssText = _btnCss + ';font-size:11px;';
    exportBtn.addEventListener('click', () => {
      const simplifyPx = (settings && settings.get('contourSimplifyOnExport')) ? settings.get('contourSimplifyExportPx') : 0;
      _ann.downloadGeoJSON(annotationsOptions.getActiveSample(), undefined, undefined, simplifyPx);
    });
    annotRow.appendChild(exportBtn);

    // ── Import external GeoJSON: reads a Polygon/MultiPolygon FeatureCollection
    // (e.g. QuPath export, or this tool's own export) and adds one library
    // annotation per polygon. Class/label/notes are pulled from whatever
    // property names the source file happens to use; a feature with no
    // recognizable class falls back to 'imported' rather than 'unclassified'
    // so imported shapes stay visually/searchably distinct from freehand-drawn
    // ones with no class assigned yet.
    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.geojson,.json,application/geo+json,application/json';
    importInput.style.display = 'none';
    annotRow.appendChild(importInput);

    const importBtn = document.createElement('button');
    importBtn.textContent = '⤒ GeoJSON';
    importBtn.title = 'Import external GeoJSON annotations into the library';
    importBtn.style.cssText = _btnCss + ';font-size:11px;';
    importBtn.addEventListener('click', () => importInput.click());
    annotRow.appendChild(importBtn);

    function _importClassFromProps(props) {
      if (!props) return 'imported';
      if (typeof props.class === 'string' && props.class) return props.class;
      const c = props.classification;
      if (typeof c === 'string' && c) return c;
      if (c && typeof c === 'object' && typeof c.name === 'string' && c.name) return c.name;
      return 'imported';
    }
    function _importLabelFromProps(props) {
      return (props && (props.label || props.name || props.title)) || '';
    }
    function _importNotesFromProps(props) {
      return (props && (props.notes || props.description || props.comment)) || '';
    }
    function _importRingsFromPolygonCoords(coords) {
      return (coords || []).filter(r => r && r.length >= 3).map(ring => ring.map(c => ({ x: c[0], y: c[1] })));
    }
    // Normalizes any top-level GeoJSON shape (FeatureCollection / Feature /
    // GeometryCollection / bare geometry) into a flat array of Features, so
    // whichever variant an external tool happens to export still imports.
    function _featuresFromGeoJSON(gj) {
      if (!gj || !gj.type) return [];
      if (gj.type === 'FeatureCollection') return gj.features || [];
      if (gj.type === 'Feature') return [gj];
      if (gj.type === 'GeometryCollection') return (gj.geometries || []).map(g => ({ type: 'Feature', geometry: g, properties: {} }));
      return [{ type: 'Feature', geometry: gj, properties: {} }];
    }

    importInput.addEventListener('change', () => {
      const file = importInput.files && importInput.files[0];
      importInput.value = ''; // allow re-importing the same file later
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        let gj;
        try {
          gj = JSON.parse(reader.result);
        } catch (e) {
          _ann.logAndRecord(`Import GeoJSON: "${file.name}" is not valid JSON.`);
          return;
        }
        const sample = annotationsOptions.getActiveSample();
        const anns = [];
        let skipped = 0;
        let grpCounter = 0;
        for (const feat of _featuresFromGeoJSON(gj)) {
          const geom = feat && feat.geometry;
          if (!geom) { skipped++; continue; }
          let polygons;
          if (geom.type === 'Polygon') polygons = [geom.coordinates];
          else if (geom.type === 'MultiPolygon') polygons = geom.coordinates || [];
          else { skipped++; continue; }
          const props = feat.properties || {};
          const cls = _importClassFromProps(props);
          const label = _importLabelFromProps(props);
          const notes = _importNotesFromProps(props);
          // Multiple polygons within one MultiPolygon feature are one logical
          // shape — share a group_id so they undo/delete together, same
          // convention as any other multi-piece annotation (§6).
          const groupId = polygons.length > 1 ? ('grp_import_' + (grpCounter++) + '_' + Date.now().toString(36)) : undefined;
          for (const polyCoords of polygons) {
            const rings = _importRingsFromPolygonCoords(polyCoords);
            if (!rings.length) { skipped++; continue; }
            const ann = _ann.makeAnnotation({ sample, rings, cls, label, groupId });
            if (notes) ann.notes = notes;
            _ann.recomputeMetrics(ann);
            anns.push(ann);
          }
        }
        if (!anns.length) {
          _ann.logAndRecord(`Import GeoJSON: no importable Polygon/MultiPolygon features found in "${file.name}".`);
          return;
        }
        _ann.addAnnotationGroup(sample, 'library', anns);
        _ann.logAndRecord(
          `Imported ${anns.length} annotation${anns.length === 1 ? '' : 's'} from "${file.name}"` +
          (skipped ? ` (${skipped} feature${skipped === 1 ? '' : 's'} skipped)` : '') + '.'
        );
      };
      reader.readAsText(file);
    });

    // ── Row 1c: brush controls for annot_draw/draw+/draw- (same controls as
    // the main toolbar's draw+/draw-: brush-mode toggle, width/disk-radius
    // slider, smoothing slider) — hidden unless one of those tools is active.
    const annotBrushRow = _mkRow();
    annotBrushRow.style.display = 'none';
    bar.appendChild(annotBrushRow);

    const annotBrushModeBtn = document.createElement('button');
    annotBrushModeBtn.textContent = '⬤';
    annotBrushModeBtn.title = 'Brush mode: line — click for disk (noodle)';
    annotBrushModeBtn.style.cssText = _btnCss;
    annotBrushRow.appendChild(annotBrushModeBtn);

    const annotWidthLabel = document.createElement('span');
    annotWidthLabel.textContent = 'Width';
    annotWidthLabel.style.cssText = 'color:#ddd;font-size:11px;white-space:nowrap;';
    annotBrushRow.appendChild(annotWidthLabel);

    const annotWidthSlider = document.createElement('input');
    annotWidthSlider.type = 'range';
    annotWidthSlider.min = '1'; annotWidthSlider.max = '10'; annotWidthSlider.step = '1'; annotWidthSlider.value = '2';
    annotWidthSlider.style.cssText = 'width:90px;';
    annotBrushRow.appendChild(annotWidthSlider);

    const annotSmoothLabel = document.createElement('span');
    annotSmoothLabel.textContent = 'Smooth';
    annotSmoothLabel.style.cssText = 'color:#ddd;font-size:11px;white-space:nowrap;';
    annotBrushRow.appendChild(annotSmoothLabel);

    const annotSmoothSlider = document.createElement('input');
    annotSmoothSlider.type = 'range';
    annotSmoothSlider.min = '0'; annotSmoothSlider.max = '1'; annotSmoothSlider.step = '0.05'; annotSmoothSlider.value = '0.35';
    annotSmoothSlider.style.cssText = 'width:60px;';
    annotBrushRow.appendChild(annotSmoothSlider);

    function _syncAnnotBrushModeBtn(bm) {
      if (bm === 'noodle') {
        annotBrushModeBtn.textContent = '∿';
        annotBrushModeBtn.title = 'Brush mode: disk (noodle) — click for line';
        annotWidthSlider.min = '50'; annotWidthSlider.max = '2000'; annotWidthSlider.step = '20';
        // Clamp the engine's actual radius into the slider's range and write it
        // back, so the displayed slider value always matches what will actually
        // be drawn/extracted (avoids UI showing 50 while brushRadius stays e.g. 40).
        const cur = _ac.getBrushRadius ? _ac.getBrushRadius() : 300;
        const clamped = Math.max(50, Math.min(2000, cur));
        if (clamped !== cur && _ac.setBrushRadius) _ac.setBrushRadius(clamped);
        annotWidthSlider.value = String(clamped);
      } else {
        annotBrushModeBtn.textContent = '⬤';
        annotBrushModeBtn.title = 'Brush mode: line — click for disk (noodle)';
        annotWidthSlider.min = '1'; annotWidthSlider.max = '10'; annotWidthSlider.step = '1';
      }
    }
    annotBrushModeBtn.addEventListener('click', () => {
      const next = (_ac.getBrushMode && _ac.getBrushMode() === 'noodle') ? 'line' : 'noodle';
      _ac.setBrushMode(next);
      _syncAnnotBrushModeBtn(next);
    });
    annotWidthSlider.addEventListener('input', () => _ac.setBrushRadius(Number(annotWidthSlider.value)));
    annotSmoothSlider.addEventListener('input', () => _ac.setSmoothing(Number(annotSmoothSlider.value)));

    const _origSetToolForAnnotBrush = setTool;
    annotationsOptions._syncAnnotBrushRow = (name) => {
      const show = _isAnnotDrawTool(name);
      annotBrushRow.style.display = show ? 'flex' : 'none';
      if (show) _syncAnnotBrushModeBtn(_ac.getBrushMode ? _ac.getBrushMode() : 'line');
    };

    // ── Row 1d: eraser/grow disk-size control — always a disk footprint
    // (no line-mode toggle makes sense for chomping/growing area), so just a
    // single adjustable-size slider, hidden unless annot_erase/annot_grow active.
    function _isSculptTool(name) { return name === 'annot_erase' || name === 'annot_grow'; }
    const annotSculptRow = _mkRow();
    annotSculptRow.style.display = 'none';
    bar.appendChild(annotSculptRow);

    const annotSculptLabel = document.createElement('span');
    annotSculptLabel.textContent = 'Size';
    annotSculptLabel.style.cssText = 'color:#ddd;font-size:11px;white-space:nowrap;';
    annotSculptRow.appendChild(annotSculptLabel);

    const annotSculptSlider = document.createElement('input');
    annotSculptSlider.type = 'range';
    annotSculptSlider.min = '5'; annotSculptSlider.max = '2000'; annotSculptSlider.step = '5';
    annotSculptSlider.value = String(_ac.getSculptRadius ? _ac.getSculptRadius() : 150);
    annotSculptSlider.style.cssText = 'width:120px;';
    annotSculptRow.appendChild(annotSculptSlider);
    annotSculptSlider.addEventListener('input', () => _ac.setSculptRadius(Number(annotSculptSlider.value)));

    const _origSyncAnnotBrushRow = annotationsOptions._syncAnnotBrushRow;
    annotationsOptions._syncAnnotBrushRow = (name) => {
      _origSyncAnnotBrushRow(name);
      const show = _isSculptTool(name);
      annotSculptRow.style.display = show ? 'flex' : 'none';
      if (show) annotSculptSlider.value = String(_ac.getSculptRadius ? _ac.getSculptRadius() : 150);
    };

    // ── Row 1e: wand controls — brush footprint Size + similarity Tolerance,
    // hidden unless annot_wand is active. Size only matters in brush (drag)
    // mode; Tolerance doubles as brush-mode's fixed threshold and seed-mode's
    // ramp ceiling (see annotations_canvas.js's wand implementation).
    function _isWandTool(name) { return name === 'annot_wand'; }
    const annotWandRow = _mkRow();
    annotWandRow.style.display = 'none';
    bar.appendChild(annotWandRow);

    const annotWandSizeLabel = document.createElement('span');
    annotWandSizeLabel.textContent = 'Size';
    annotWandSizeLabel.style.cssText = 'color:#ddd;font-size:11px;white-space:nowrap;';
    annotWandRow.appendChild(annotWandSizeLabel);

    const annotWandSizeSlider = document.createElement('input');
    annotWandSizeSlider.type = 'range';
    annotWandSizeSlider.min = '5'; annotWandSizeSlider.max = '400'; annotWandSizeSlider.step = '5';
    annotWandSizeSlider.value = String(_ac.getWandRadius ? _ac.getWandRadius() : 60);
    annotWandSizeSlider.style.cssText = 'width:90px;';
    annotWandRow.appendChild(annotWandSizeSlider);
    annotWandSizeSlider.addEventListener('input', () => _ac.setWandRadius(Number(annotWandSizeSlider.value)));

    const annotWandTolLabel = document.createElement('span');
    annotWandTolLabel.textContent = 'Tolerance';
    annotWandTolLabel.style.cssText = 'color:#ddd;font-size:11px;white-space:nowrap;';
    annotWandRow.appendChild(annotWandTolLabel);

    const annotWandTolSlider = document.createElement('input');
    annotWandTolSlider.type = 'range';
    annotWandTolSlider.min = '1'; annotWandTolSlider.max = '100'; annotWandTolSlider.step = '1';
    annotWandTolSlider.value = String(_ac.getWandTolerance ? _ac.getWandTolerance() : 24);
    annotWandTolSlider.style.cssText = 'width:80px;';
    annotWandRow.appendChild(annotWandTolSlider);
    annotWandTolSlider.addEventListener('input', () => _ac.setWandTolerance(Number(annotWandTolSlider.value)));

    const _origSyncAnnotBrushRow2 = annotationsOptions._syncAnnotBrushRow;
    annotationsOptions._syncAnnotBrushRow = (name) => {
      _origSyncAnnotBrushRow2(name);
      const show = _isWandTool(name);
      annotWandRow.style.display = show ? 'flex' : 'none';
      if (show) {
        annotWandSizeSlider.value = String(_ac.getWandRadius ? _ac.getWandRadius() : 60);
        annotWandTolSlider.value = String(_ac.getWandTolerance ? _ac.getWandTolerance() : 24);
      }
    };

    // The annotation-library tools row (ruler/polygon/lasso/vertex-edit/
    // split/erase/grow + undo/redo/export/import) is only relevant once
    // you're working with library annotations — hidden for the default
    // pan tool and for the draw+/draw- strokes tool, which don't use it.
    // Clicking "draw" (annot_draw) reveals it, same as any of its own tools.
    const _origSyncAnnotBrushRow3 = annotationsOptions._syncAnnotBrushRow;
    annotationsOptions._syncAnnotBrushRow = (name) => {
      _origSyncAnnotBrushRow3(name);
      annotRow.style.display = (_isPanLike(name) || _isDrawTool(name)) ? 'none' : 'flex';
    };
  }


  // ── Rows 2–4: draw-mode controls (hidden unless draw tool active) ──────────

  // Row 2: brush mode | color picker | undo
  const drawRow2 = _mkRow();
  drawRow2.style.display = 'none';
  bar.appendChild(drawRow2);

  const brushModeBtn = document.createElement('button');
  brushModeBtn.textContent = '∿';
  brushModeBtn.title = 'Brush mode: line';
  brushModeBtn.dataset.brushModeBtn = '';
  brushModeBtn.dataset.demoId = 'brush-mode-btn';
  brushModeBtn.style.cssText = [
    'background:rgba(255,255,255,0.15)', 'border:1px solid #aaa',
    'color:#eee', 'border-radius:4px', 'padding:2px 7px',
    'cursor:pointer', 'font-size:14px', 'line-height:1.3',
  ].join(';');
  drawRow2.appendChild(brushModeBtn);

  const colorPicker = document.createElement('input');
  colorPicker.type = 'color';
  colorPicker.value = '#ff2222';
  colorPicker.title = 'Stroke color';
  colorPicker.dataset.demoId = 'color-picker';
  colorPicker.style.cssText = 'width:26px;height:26px;border:none;background:none;cursor:pointer;padding:0;';
  drawRow2.appendChild(colorPicker);

  const undoBtn = document.createElement('button');
  undoBtn.textContent = '↩';
  undoBtn.title = 'Undo last stroke';
  undoBtn.dataset.demoId = 'undo-btn';
  undoBtn.style.cssText = _btnCss;
  drawRow2.appendChild(undoBtn);

  // clearBtn — kept hidden for backward compat (demo scripts may look for it)
  const clearBtn = document.createElement('button');
  clearBtn.textContent = '✕';
  clearBtn.title = 'Clear all strokes';
  clearBtn.style.cssText = _btnCss + ';display:none;';
  drawRow2.appendChild(clearBtn);

  // Row 3: Width slider
  const drawRow3 = _mkRow();
  drawRow3.style.display = 'none';
  bar.appendChild(drawRow3);

  const widthLabel = document.createElement('span');
  widthLabel.textContent = 'Width';
  widthLabel.style.cssText = 'color:#ddd;font-size:11px;white-space:nowrap;';
  drawRow3.appendChild(widthLabel);

  const widthSlider = document.createElement('input');
  widthSlider.type = 'range';
  widthSlider.min = '1'; widthSlider.max = '10'; widthSlider.step = '1'; widthSlider.value = '2';
  widthSlider.title = 'Stroke width (px)';
  widthSlider.dataset.demoId = 'width-slider';
  widthSlider.style.cssText = 'width:100px;';
  drawRow3.appendChild(widthSlider);

  // Row 4: Smoothing slider
  const drawRow4 = _mkRow();
  drawRow4.style.display = 'none';
  bar.appendChild(drawRow4);

  const smoothLabel = document.createElement('span');
  smoothLabel.textContent = 'Smoothing';
  smoothLabel.style.cssText = 'color:#ddd;font-size:11px;white-space:nowrap;';
  drawRow4.appendChild(smoothLabel);

  const smoothSlider = document.createElement('input');
  smoothSlider.type = 'range';
  smoothSlider.min = '0'; smoothSlider.max = '1'; smoothSlider.step = '0.05'; smoothSlider.value = '0.35';
  smoothSlider.title = 'Stroke smoothing';
  smoothSlider.dataset.demoId = 'smooth-slider';
  smoothSlider.style.cssText = 'width:75px;';
  drawRow4.appendChild(smoothSlider);

  // ── Row 5: action buttons (always visible) ─────────────────────────────────
  const actionRow = _mkRow();
  bar.appendChild(actionRow);

  // flush button
  const flushBtn = document.createElement('button');
  flushBtn.textContent = '⬇';
  flushBtn.title = 'Send strokes to Python';
  flushBtn.dataset.demoId = 'flush-btn';
  flushBtn.style.cssText = _btnCss + ';font-size:15px;';
  flushBtn.addEventListener('click', () => window.ivFlushStrokes());
  actionRow.appendChild(flushBtn);

  // annotations visibility toggle
  let annotationsVisible = true;
  const toggleAnnotBtn = document.createElement('button');
  toggleAnnotBtn.textContent = 'Hide';
  toggleAnnotBtn.title = 'Toggle annotations visibility';
  toggleAnnotBtn.dataset.demoId = 'toggle-annot-btn';
  toggleAnnotBtn.style.cssText = [
    'background:rgba(255,255,255,0.2)', 'border:1px solid #888',
    'color:#eee', 'border-radius:4px', 'padding:2px 7px',
    'cursor:pointer', 'font-size:13px', 'line-height:1.4',
  ].join(';');
  toggleAnnotBtn.addEventListener('click', () => {
    annotationsVisible = !annotationsVisible;
    draw.setVisible(annotationsVisible);
    toggleAnnotBtn.style.background = annotationsVisible ? 'rgba(255,255,255,0.2)' : 'transparent';
    toggleAnnotBtn.style.opacity = annotationsVisible ? '1' : '0.45';
  });
  actionRow.appendChild(toggleAnnotBtn);

  // Tiles (patch overlay) toggle
  if (patchOverlay) {
    actionRow.appendChild(patchOverlay.toggleBtn);
  }

  // Align button (shown whenever matrices are present)
  if (alignOptions && typeof alignOptions.onAlign === 'function') {
    const alignBtn = document.createElement('button');
    alignBtn.textContent = 'Align';
    alignBtn.title = 'Manual align by default (pick two anchors). Hold Option/Alt and click for auto-align (SIFT+phase). Hold Shift and click for the interactive affine aligner.';
    alignBtn.dataset.demoId = 'align-btn';
    alignBtn.style.cssText = [
      'background:rgba(80,200,255,0.15)', 'border:1px solid #40b8e8',
      'color:#9de0f5', 'border-radius:4px', 'padding:2px 7px',
      'cursor:pointer', 'font-size:12px', 'line-height:1.4', 'white-space:nowrap',
    ].join(';');
    alignBtn.addEventListener('click', e => {
      if (!alignBtn.disabled) {
        if (e.shiftKey && typeof alignOptions.onAffineAlign === 'function') {
          alignOptions.onAffineAlign();
        } else if (!e.altKey && typeof draw.enterManualAlignMode === 'function') {
          // Plain click → manual anchor mode
          manualAligning     = true;
          manualAlignStep    = 1;
          manualAlignAnchor1 = null;
          manualAlignBtn     = alignBtn;
          container.style.cursor = 'none';
          draw.enterManualAlignMode();
        } else {
          // Alt/Option + click → auto-align
          alignBtn.style.opacity = '0.55';
          alignOptions.onAlign(alignBtn);
          alignBtn.style.opacity = '1';
        }
      }
    });
    actionRow.appendChild(alignBtn);
  }

  // ── Row 6 (save row) — built lazily; appended to bar only if non-empty ───
  const _saveRow = _mkRow();

  // Save button (optional)
  if (saveLoadOptions && typeof saveLoadOptions.onSave === 'function') {
    const saveBtn = document.createElement('button');
    saveBtn.title = 'Save classifier';
    saveBtn.textContent = '💾';
    saveBtn.dataset.demoId = 'save-btn';
    saveBtn.style.cssText = _btnCss + ';font-size:14px;';
    saveBtn.addEventListener('click', async () => {
      const names = (saveLoadOptions.listNames && await saveLoadOptions.listNames()) || [];
      const overlay = document.createElement('div');
      overlay.style.cssText = [
        'position:fixed','left:0','top:0','width:100%','height:100%',
        'display:flex','align-items:center','justify-content:center',
        'z-index:2147483649','background:rgba(0,0,0,0.55)',
      ].join(';');
      const box = document.createElement('div');
      box.style.cssText = [
        'min-width:260px','background:#1b1b1b','color:#eee',
        'border-radius:8px','border:1px solid #3a3a3a',
        'box-shadow:0 6px 24px rgba(0,0,0,0.8)',
        'padding:16px 18px','font:13px monospace',
      ].join(';');
      box.innerHTML = '<div style="font-weight:700;color:#53d9ff;margin-bottom:10px;">Save classifier</div>';
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = 'Classifier name…';
      input.style.cssText = 'width:100%;box-sizing:border-box;background:#111;color:#eee;border:1px solid #555;border-radius:4px;padding:5px 6px;font:13px monospace;margin-bottom:12px;outline:none;';
      if (names.length) {
        input.setAttribute('list', 'save-classifier-names');
        const datalist = document.createElement('datalist');
        datalist.id = 'save-classifier-names';
        for (const n of names) {
          const opt = document.createElement('option');
          opt.value = n;
          datalist.appendChild(opt);
        }
        box.appendChild(datalist);
      }
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.style.cssText = 'padding:5px 10px;border-radius:6px;border:1px solid #555;background:#333;color:#bbb;cursor:pointer;font:12px monospace';
      const okBtn = document.createElement('button');
      okBtn.textContent = 'Save';
      okBtn.style.cssText = 'padding:5px 14px;border-radius:6px;border:none;background:#1f8cff;color:#fff;cursor:pointer;font:12px monospace';
      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(okBtn);
      box.appendChild(input);
      box.appendChild(btnRow);
      overlay.appendChild(box);
      document.body.appendChild(overlay).dataset.ivFloat = '1';
      input.focus();
      function _close() { overlay.remove(); document.removeEventListener('keydown', _key, true); }
      function _submit() {
        const name = input.value.trim();
        _close();
        if (name) saveLoadOptions.onSave(name, saveBtn);
      }
      function _key(e) {
        if (e.key === 'Enter') { e.stopImmediatePropagation(); _submit(); }
        else if (e.key === 'Escape' || e.key === 'Esc') { e.stopImmediatePropagation(); e.preventDefault(); _close(); }
      }
      cancelBtn.addEventListener('click', _close);
      okBtn.addEventListener('click', _submit);
      overlay.addEventListener('click', e => { if (e.target === overlay) _close(); });
      document.addEventListener('keydown', _key, true);
    });
    _saveRow.appendChild(saveBtn);
  }

  // Load button (optional)
  if (saveLoadOptions &&
      typeof saveLoadOptions.onLoad === 'function' &&
      typeof saveLoadOptions.listNames === 'function') {
    const loadBtn = document.createElement('button');
    loadBtn.title = 'Load classifier';
    loadBtn.textContent = '📂';
    loadBtn.dataset.demoId = 'load-btn';
    loadBtn.style.cssText = _btnCss + ';font-size:14px;';
    loadBtn.addEventListener('click', async () => {
      const names = await saveLoadOptions.listNames();
      if (!names || !names.length) { alert('No saved classifiers found.'); return; }
      const overlay = document.createElement('div');
      overlay.style.cssText = [
        'position:fixed','left:0','top:0','width:100%','height:100%',
        'display:flex','align-items:center','justify-content:center',
        'z-index:2147483649','background:rgba(0,0,0,0.55)',
      ].join(';');
      const box = document.createElement('div');
      box.style.cssText = [
        'min-width:260px','background:#1b1b1b','color:#eee',
        'border-radius:8px','border:1px solid #3a3a3a',
        'box-shadow:0 6px 24px rgba(0,0,0,0.8)',
        'padding:16px 18px','font:13px monospace',
      ].join(';');
      box.innerHTML = '<div style="font-weight:700;color:#53d9ff;margin-bottom:10px;">Load classifier</div>';
      const select = document.createElement('select');
      select.style.cssText = 'width:100%;background:#111;color:#eee;border:1px solid #555;border-radius:4px;padding:4px;font:13px monospace;margin-bottom:12px;';
      for (const n of names) {
        const opt = document.createElement('option');
        opt.value = n; opt.textContent = n;
        select.appendChild(opt);
      }
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.style.cssText = 'padding:5px 10px;border-radius:6px;border:1px solid #555;background:#333;color:#bbb;cursor:pointer;font:12px monospace';
      const okBtn = document.createElement('button');
      okBtn.textContent = 'Load';
      okBtn.style.cssText = 'padding:5px 14px;border-radius:6px;border:none;background:#1f8cff;color:#fff;cursor:pointer;font:12px monospace';
      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(okBtn);
      box.appendChild(select);
      box.appendChild(btnRow);
      overlay.appendChild(box);
      document.body.appendChild(overlay).dataset.ivFloat = '1';
      function _close() { overlay.remove(); document.removeEventListener('keydown', _key, true); }
      function _key(e) { if (e.key === 'Escape' || e.key === 'Esc') { e.stopImmediatePropagation(); e.preventDefault(); _close(); } }
      cancelBtn.addEventListener('click', _close);
      overlay.addEventListener('click', e => { if (e.target === overlay) _close(); });
      document.addEventListener('keydown', _key, true);
      okBtn.addEventListener('click', () => {
        const chosen = select.value;
        _close();
        if (chosen) saveLoadOptions.onLoad(chosen, loadBtn);
      });
    });
    _saveRow.appendChild(loadBtn);
  }

  // Run inference button (optional)
  if (runInferenceOptions && typeof runInferenceOptions.onRun === 'function') {
    const runBtn = document.createElement('button');
    runBtn.title = 'Train classifier & run inference on active sample';
    runBtn.style.cssText = [
      'width:26px', 'height:26px', 'border-radius:50%', 'border:none',
      'background:radial-gradient(circle, #00ff88 0%, #00cc55 100%)',
      'cursor:pointer', 'font-size:11px', 'padding:0',
      'box-shadow:0 0 8px 2px rgba(0,255,136,0.65)',
      'transition:box-shadow 0.2s, opacity 0.2s',
      'display:flex', 'align-items:center', 'justify-content:center',
      'color:#003322', 'font-weight:700',
    ].join(';');
    runBtn.textContent = 'Run';
    runBtn.dataset.demoId = 'run-inference-btn';
    runBtn.addEventListener('mouseenter', () => {
      if (!runBtn.disabled) runBtn.style.boxShadow = '0 0 14px 5px rgba(0,255,136,0.95)';
    });
    runBtn.addEventListener('mouseleave', () => {
      if (!runBtn.disabled) runBtn.style.boxShadow = '0 0 8px 2px rgba(0,255,136,0.65)';
    });
    runBtn.addEventListener('click', () => {
      if (!runBtn.disabled) runInferenceOptions.onRun(runBtn);
    });
    _saveRow.appendChild(runBtn);

    // Search button — only ever shown alongside Run; proposes an uncurated
    // patch to review next, using the same classifier Run trains (see
    // dianne_utils.utils.makeSearchFn).
    if (searchOptions && typeof searchOptions.onRun === 'function') {
      const searchBtn = document.createElement('button');
      searchBtn.title = 'Re-train classifier & propose an uncurated patch to review';
      searchBtn.textContent = 'Search';
      searchBtn.dataset.demoId = 'search-btn';
      searchBtn.style.cssText = [
        'background:rgba(0,255,136,0.12)', 'border:1px solid #00cc55',
        'color:#8cffc4', 'border-radius:4px', 'padding:2px 8px',
        'cursor:pointer', 'font-size:12px', 'line-height:1.4',
        'transition:opacity 0.2s',
      ].join(';');
      searchBtn.addEventListener('click', () => {
        if (!searchBtn.disabled) searchOptions.onRun(searchBtn);
      });
      _saveRow.appendChild(searchBtn);
    }
  }

  // Run subtile inference button (optional; only built when the server has a
  // run_subtile_inference_fn configured). Its visibility (not just its
  // presence) also depends on the "Enable subtile inference" Settings-panel
  // checkbox, which itself can only be turned on when CUDA is available — see
  // settings.js — so it's kept in sync with settings.onChange rather than
  // decided once at toolbar-build time.
  if (runSubtileInferenceOptions && typeof runSubtileInferenceOptions.onRun === 'function') {
    const subtileRunBtn = document.createElement('button');
    subtileRunBtn.title = 'Train classifier & run subtile inference on active sample (GPU if available, else CPU)';
    subtileRunBtn.textContent = 'Run subtile';
    subtileRunBtn.dataset.demoId = 'run-subtile-inference-btn';
    subtileRunBtn.style.cssText = _btnCss + ';font-size:11px;white-space:nowrap;';
    subtileRunBtn.addEventListener('click', () => {
      if (!subtileRunBtn.disabled) runSubtileInferenceOptions.onRun(subtileRunBtn);
    });
    _saveRow.appendChild(subtileRunBtn);

    function _syncSubtileRunBtnVisibility() {
      subtileRunBtn.style.display = (settings && settings.get('enableSubtileInference')) ? '' : 'none';
    }
    _syncSubtileRunBtnVisibility();
    if (settings) {
      settings.onChange((key) => {
        if (key === null || key === 'enableSubtileInference') _syncSubtileRunBtnVisibility();
      });
    }
  }

  // ── Append row 6 if it has any buttons ──────────────────────────────────────
  if (_saveRow.children.length > 0) bar.appendChild(_saveRow);

  // ── Row 7: 2D Options (monochannel) and/or Genes (visium) ─────────────────
  if ((monoOptions && monoOptions.mono2d && monoOptions.monoMeta) || visiumOverlay) {
    const { mono2d, monoMeta, isSampleMono } = monoOptions || {};

    const monoRow = _mkRow('position:relative;');
    bar.appendChild(monoRow);

    // 2D Options button — only when mono2d is present
    let monoBtn = null;
    if (mono2d) {
      monoBtn = document.createElement('button');
      monoBtn.textContent = '2D Options ▾';
      monoBtn.title = '2D display options (colourmap / palette)';
      monoBtn.dataset.demoId = 'mono-options-btn';
      monoBtn.style.cssText = [
        'background:rgba(80,130,255,0.18)', 'border:1px solid #5599ff',
        'color:#aac8ff', 'border-radius:4px', 'padding:2px 8px',
        'cursor:pointer', 'font-size:12px', 'line-height:1.4', 'white-space:nowrap',
      ].join(';');
      monoRow.appendChild(monoBtn);
    }

    // Genes button — always right of 2D Options when visiumOverlay is present
    if (visiumOverlay) monoRow.appendChild(visiumOverlay.genesBtn);

    // ── 2D Options dropdown panel ───────────────────────────────────────────────
    if (!mono2d) {
      // Genes-only row — nothing more needed
      monoRow.dataset.monoRowEl = 'true';
      monoRow._setActive = function() {}; // genes visibility managed externally
    } else {
    const monoPanel = document.createElement('div');
    monoPanel.dataset.ivUi = 'true';
    monoPanel.style.cssText = [
      'display:none', 'position:absolute', 'top:100%', 'left:0', 'margin-top:4px',
      'background:rgba(12,12,18,0.97)', 'border:1px solid #3a4a6a',
      'border-radius:8px', 'padding:10px 12px', 'z-index:20',
      'min-width:270px', 'box-shadow:0 6px 24px rgba(0,0,0,0.8)',
      'font:12px monospace', 'color:#dde',
    ].join(';');
    monoRow.appendChild(monoPanel);

    // Helper: label row
    function _panelLabel(text) {
      const el = document.createElement('div');
      el.textContent = text;
      el.style.cssText = 'color:#7a9fc8;font-size:11px;margin:8px 0 3px 0;text-transform:uppercase;letter-spacing:0.05em;';
      return el;
    }
    // Helper: radio-style toggle button pair
    function _radioGroup(options, initial, onChange) {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;gap:4px;';
      const btns = {};
      for (const { value, label } of options) {
        const b = document.createElement('button');
        b.textContent = label;
        b.style.cssText = [
          'padding:2px 8px', 'border-radius:4px', 'cursor:pointer',
          'font:12px monospace', 'border:1px solid #556',
          'color:#cce', 'transition:background 0.1s',
        ].join(';');
        b.style.background = value === initial ? 'rgba(85,153,255,0.35)' : 'rgba(255,255,255,0.06)';
        b.addEventListener('click', (function(val) {
          return function() {
            for (const bb of Object.values(btns)) bb.style.background = 'rgba(255,255,255,0.06)';
            btns[val].style.background = 'rgba(85,153,255,0.35)';
            onChange(val);
          };
        })(value));
        btns[value] = b;
        wrap.appendChild(b);
      }
      return { el: wrap, btns, setActive(v) {
        for (const [vk, bb] of Object.entries(btns))
          bb.style.background = vk === v ? 'rgba(85,153,255,0.35)' : 'rgba(255,255,255,0.06)';
      }};
    }
    // Helper: cmap <select>, filtered to the supplied list
    function _cmapSelect(names, initial) {
      const sel = document.createElement('select');
      sel.style.cssText = 'width:100%;background:#111;color:#dde;border:1px solid #445;border-radius:4px;padding:3px 4px;font:12px monospace;';
      for (const name of (names || [])) {
        const opt = document.createElement('option');
        opt.value = name; opt.textContent = name;
        if (name === initial) opt.selected = true;
        sel.appendChild(opt);
      }
      return sel;
    }

    // Read current settings
    const cur = mono2d.getDisplaySettings();
    const allCmaps    = monoMeta.all_cmaps    || [];
    const allPalettes = monoMeta.all_palettes || allCmaps;

    // Mode toggle
    monoPanel.appendChild(_panelLabel('Mode'));
    const modeToggle = _radioGroup(
      [{ value: 'palette', label: 'Palette (labels)' }, { value: 'cmap', label: 'Heatmap (cmap)' }],
      cur.mode,
      v => { mono2d.setDisplaySettings({ mode: v }); _updatePanelVisibility(v); }
    );
    monoPanel.appendChild(modeToggle.el);

    // ── Palette section ──────────────────────────────────────────────────────
    const palSection = document.createElement('div');
    monoPanel.appendChild(palSection);

    palSection.appendChild(_panelLabel('Palette source'));
    const palSelect = _cmapSelect(allPalettes, cur.palette);
    palSelect.addEventListener('change', () => mono2d.setDisplaySettings({ palette: palSelect.value }));
    palSection.appendChild(palSelect);

    palSection.appendChild(_panelLabel('Color order'));
    const colorsToggle = _radioGroup(
      [{ value: 'sequential', label: 'Sequential' }, { value: 'random', label: 'Random' }],
      cur.colors,
      v => mono2d.setDisplaySettings({ colors: v })
    );
    palSection.appendChild(colorsToggle.el);

    // ── Cmap section ─────────────────────────────────────────────────────────
    const cmapSection = document.createElement('div');
    monoPanel.appendChild(cmapSection);

    cmapSection.appendChild(_panelLabel('Colormap'));
    const cmapSelect = _cmapSelect(allCmaps, cur.cmap);
    cmapSelect.addEventListener('change', () => mono2d.setDisplaySettings({ cmap: cmapSelect.value }));
    cmapSection.appendChild(cmapSelect);

    // Reversed checkbox
    const revRow = document.createElement('div');
    revRow.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:5px;cursor:pointer;';
    const revChk = document.createElement('input');
    revChk.type = 'checkbox';
    revChk.id = 'mono2d-reversed-chk';
    revChk.checked = !!cur.reversed;
    revChk.style.cursor = 'pointer';
    const revLbl = document.createElement('label');
    revLbl.htmlFor = 'mono2d-reversed-chk';
    revLbl.textContent = 'Reversed';
    revLbl.style.cssText = 'color:#dde;font-size:12px;cursor:pointer;user-select:none;';
    revChk.addEventListener('change', () => mono2d.setDisplaySettings({ reversed: revChk.checked }));
    revRow.appendChild(revChk);
    revRow.appendChild(revLbl);
    cmapSection.appendChild(revRow);

    cmapSection.appendChild(_panelLabel('Display range'));
    const rangeRow = document.createElement('div');
    rangeRow.style.cssText = 'display:flex;gap:6px;align-items:center;';

    const vminLabel = document.createElement('span');
    vminLabel.textContent = 'Min';
    vminLabel.style.cssText = 'color:#9ab;font-size:11px;';
    const vminInput = document.createElement('input');
    vminInput.type = 'number'; vminInput.step = 'any';
    vminInput.value = String(cur.vmin);
    vminInput.style.cssText = 'width:80px;background:#111;color:#dde;border:1px solid #445;border-radius:4px;padding:2px 4px;font:12px monospace;';
    vminInput.title = 'Minimum display value (data units)';

    const vmaxLabel = document.createElement('span');
    vmaxLabel.textContent = 'Max';
    vmaxLabel.style.cssText = 'color:#9ab;font-size:11px;';
    const vmaxInput = document.createElement('input');
    vmaxInput.type = 'number'; vmaxInput.step = 'any';
    vmaxInput.value = String(cur.vmax);
    vmaxInput.style.cssText = 'width:80px;background:#111;color:#dde;border:1px solid #445;border-radius:4px;padding:2px 4px;font:12px monospace;';
    vmaxInput.title = 'Maximum display value (data units)';

    function _applyRange() {
      const mn = parseFloat(vminInput.value);
      const mx = parseFloat(vmaxInput.value);
      if (Number.isFinite(mn) && Number.isFinite(mx) && mn < mx)
        mono2d.setDisplaySettings({ vmin: mn, vmax: mx });
    }
    vminInput.addEventListener('change', _applyRange);
    vmaxInput.addEventListener('change', _applyRange);

    // Data range hint
    const rangeHint = document.createElement('div');
    rangeHint.style.cssText = 'color:#668;font-size:10px;margin-top:2px;';
    const _fmtN = v => (v != null && Number.isFinite(Number(v))) ? Number(v).toPrecision(4) : '?';
    rangeHint.textContent = 'Data: [' + _fmtN(monoMeta.data_min) + ', ' + _fmtN(monoMeta.data_max) + ']';

    rangeRow.appendChild(vminLabel); rangeRow.appendChild(vminInput);
    rangeRow.appendChild(vmaxLabel); rangeRow.appendChild(vmaxInput);
    cmapSection.appendChild(rangeRow);
    cmapSection.appendChild(rangeHint);

    // Show/hide palette vs cmap sections based on mode
    function _updatePanelVisibility(mode) {
      palSection.style.display  = mode === 'palette' ? 'block' : 'none';
      cmapSection.style.display = mode === 'cmap'    ? 'block' : 'none';
    }
    _updatePanelVisibility(cur.mode);

    // Also sync panel controls when mono2d settings change externally (e.g. sample switch)
    function _syncPanelFromSettings() {
      const s = mono2d.getDisplaySettings();
      modeToggle.setActive(s.mode);
      palSelect.value  = s.palette;
      cmapSelect.value = s.cmap;
      colorsToggle.setActive(s.colors);
      vminInput.value = String(s.vmin);
      vmaxInput.value = String(s.vmax);
      revChk.checked  = !!s.reversed;
      _updatePanelVisibility(s.mode);
    }

    // Toggle panel open/close
    let _monoPanelOpen = false;
    function _closeMonoPanel() {
      _monoPanelOpen = false;
      monoPanel.style.display = 'none';
      monoBtn.textContent = '2D Options ▾';
      monoBtn.style.background = 'rgba(80,130,255,0.18)';
      document.removeEventListener('keydown', _monoPanelKeydown, true);
    }
    function _openMonoPanel() {
      _syncPanelFromSettings();
      _monoPanelOpen = true;
      monoPanel.style.display = 'block';
      monoBtn.textContent = '2D Options ▴';
      monoBtn.style.background = 'rgba(85,153,255,0.35)';
      document.addEventListener('keydown', _monoPanelKeydown, true);
    }
    function _monoPanelKeydown(e) {
      if (e.key === 'Escape' || e.key === 'Esc') {
        _closeMonoPanel();
        e.stopImmediatePropagation();  // prevent fullscreen Esc handler from also firing
        e.preventDefault();
      }
    }
    monoBtn.addEventListener('click', () => {
      if (_monoPanelOpen) _closeMonoPanel(); else _openMonoPanel();
    });

    // setActive controls visibility of the monoBtn; the row stays visible if genes are present.
    monoRow.dataset.monoRowEl = 'true';
    monoRow._setActive = function(active) {
      monoBtn.style.display = active ? '' : 'none';
      if (!active) _closeMonoPanel();
      // Only hide the whole row if genes are also absent
      const hasGenes = !!(visiumOverlay && visiumOverlay.genesBtn &&
                          visiumOverlay.genesBtn.parentNode === monoRow);
      monoRow.style.display = (active || hasGenes) ? 'flex' : 'none';
    };
    // Initial state — setMonoActive() will be called by viewer immediately after creation.
    } // end else (mono2d present)
  }

  // ── Row 8: Secondary channel toggle ──────────────────────────────────────
  let _secChRow = null;
  if (secChOptions && secChOptions.dropdown) {
    _secChRow = _mkRow('position:relative;');
    _secChRow.style.display = 'none';
    bar.appendChild(_secChRow);

    // Secondary channel button name
    const secChName = 'Secondary Channels';
    const secChBtn = document.createElement('button');
    secChBtn.textContent = ` ${secChName} \u25be`;
    secChBtn.title = 'Secondary image channel controls';
    secChBtn.dataset.demoId = 'sec-ch-btn';
    secChBtn.style.cssText = [
      'background:rgba(80,130,255,0.18)', 'border:1px solid #5599ff',
      'color:#aac8ff', 'border-radius:4px', 'padding:2px 8px',
      'cursor:pointer', 'font-size:12px', 'line-height:1.4', 'white-space:nowrap',
    ].join(';');
    _secChRow.appendChild(secChBtn);

    const _secChDropdown = secChOptions.dropdown;
    _secChDropdown.style.position = 'absolute';
    _secChDropdown.style.top = '100%';
    _secChDropdown.style.left = '0';
    _secChDropdown.style.marginTop = '4px';
    _secChDropdown.style.zIndex = '20';
    _secChRow.appendChild(_secChDropdown);

    secChBtn.addEventListener('click', () => {
      const open = _secChDropdown.style.display !== 'none';
      _secChDropdown.style.display = open ? 'none' : 'block';
      secChBtn.textContent = open ? ` ${secChName} \u25be` : ` ${secChName} \u25b4`;
      secChBtn.style.background = open ? 'rgba(80,130,255,0.18)' : 'rgba(85,153,255,0.35)';
    });
  }

  // Expose setMonoActive so setActiveSample can toggle the 2D Options row
  function setMonoActive(active) {
    const monoRow = bar.querySelector('[data-mono-row-el]');
    if (monoRow && typeof monoRow._setActive === 'function') monoRow._setActive(active);
  }

  // ── Draw mode controls wiring ──────────────────────────────────────────────

  brushModeBtn.addEventListener('click', () => {
    const next = (typeof draw.getBrushMode === 'function' && draw.getBrushMode() === 'noodle')
      ? 'line' : 'noodle';
    if (typeof draw.setBrushMode === 'function') draw.setBrushMode(next);
    _syncBrushModeBtn(next);
    _syncWidthSlider(next);
    container.style.cursor = 'none';
  });

  function _syncBrushModeBtn(bm) {
    if (bm === 'noodle') {
      brushModeBtn.textContent = '∿';
      brushModeBtn.title       = 'Brush mode: disk (noodle) — click for line';
      brushModeBtn.style.background = 'rgba(255,255,100,0.20)';
    } else {
      brushModeBtn.textContent = '⬤';
      brushModeBtn.title       = 'Brush mode: line — click for disk (noodle)';
      brushModeBtn.style.background = 'rgba(255,255,255,0.15)';
    }
  }

  function _syncWidthSlider(bm) {
    if (bm === 'noodle') {
      widthSlider.min   = '50';
      widthSlider.max   = '2000';
      widthSlider.step  = '20';
      widthSlider.title = 'Disk radius (px)';
      widthSlider.value = String(
        (typeof draw.getNoodleRadius === 'function') ? draw.getNoodleRadius() : 300
      );
    } else {
      widthSlider.min   = '1';
      widthSlider.max   = '10';
      widthSlider.step  = '1';
      widthSlider.title = 'Stroke width (px)';
      widthSlider.value = String(
        (typeof draw.getWidth === 'function') ? draw.getWidth() : 2
      );
    }
  }

  colorPicker.addEventListener('input',  () => draw.setColor(colorPicker.value));
  widthSlider.addEventListener('input',  () => {
    const bm = (typeof draw.getBrushMode === 'function') ? draw.getBrushMode() : 'line';
    if (bm === 'noodle') {
      if (typeof draw.setNoodleRadius === 'function') draw.setNoodleRadius(Number(widthSlider.value));
    } else {
      draw.setWidth(Number(widthSlider.value));
    }
  });
  smoothSlider.addEventListener('input', () => {
    if (typeof draw.setSmoothing === 'function') draw.setSmoothing(Number(smoothSlider.value));
  });
  undoBtn.addEventListener('click', () => draw.undoLast());
  clearBtn.addEventListener('click', () => draw.clear());

  function _isDrawTool(name) {
    return name === 'draw_positive' || name === 'draw_negative';
  }

  function _isUiEventTarget(target) {
    return Boolean(target && target.closest && target.closest('[data-iv-ui="true"]'));
  }

  function setTool(name) {
    if (inputLocked && name !== 'pan') return;  // drawing tools disabled while inference runs
    if (name === 'prompt' && !promptOk) return;
    activeTool = name;
    for (const [n, btn] of Object.entries(buttons)) {
      btn.style.background = (n === name) ? 'rgba(255,255,255,0.2)' : 'transparent';
    }
    const showDraw = _isDrawTool(name) ? 'flex' : 'none';
    drawRow2.style.display = showDraw;
    if (classRow) {
      classRow.style.display = (_isPanLike(name) || _isDrawTool(name)) ? 'none' : 'flex';
      classPicker.refresh();
      annotationsOptions.annotationsCanvas.setFreehandMode(classPicker.get());
    }
    drawRow3.style.display = showDraw;
    drawRow4.style.display = showDraw;
    if (_isDrawTool(name)) {
      draw.setMode(name === 'draw_negative' ? 'negative' : 'positive');
      if (typeof draw.getColor === 'function') colorPicker.value = draw.getColor();
      if (typeof draw.getSmoothing === 'function') smoothSlider.value = String(draw.getSmoothing());
      const bm = (typeof draw.getBrushMode === 'function') ? draw.getBrushMode() : 'line';
      _syncBrushModeBtn(bm);
      _syncWidthSlider(bm);
    } else if (typeof draw.onMouseLeave === 'function') {
      // Leaving the draw tool stops feeding draw.onMouseMove (see the pointer
      // handlers below), so its crosshair cursor would otherwise stay frozen
      // on screen at its last position — explicitly clear it here.
      draw.onMouseLeave();
    }
    if (annotationsOptions && typeof annotationsOptions._syncAnnotBrushRow === 'function') {
      annotationsOptions._syncAnnotBrushRow(name);
    }
    container.style.cursor =
      name === 'pan'        ? 'grab' :
      name === 'annot_drag' ? 'grab' :
      name === 'prompt'     ? 'crosshair' :
      (_isDrawTool(name) || _isAnnotDrawTool2(name) || _isSculptTool2(name) || _isWandTool2(name)) ? 'none' :
      'cell';
    if (promptHooks) promptHooks.onTool(name);
  }

  function _isPanLike(name) { return name === 'pan' || name === 'prompt'; }

  function _isAnnotDrawTool2(name) {
    return name === 'annot_draw' || name === 'annot_draw_positive' || name === 'annot_draw_negative';
  }
  // Eraser/grow use a hidden native cursor too, so annotationsCanvas can draw
  // its own disk-radius cursor preview (mirrors the noodle brush's cursor).
  function _isSculptTool2(name) {
    return name === 'annot_erase' || name === 'annot_grow';
  }
  // Wand uses the same hidden-native-cursor + custom disk-preview convention.
  function _isWandTool2(name) {
    return name === 'annot_wand';
  }

  // Disables every non-pan tool button while inference is running (pan/zoom
  // stay usable) — called from overlay_controls.js around run/search POSTs.
  function setInputLocked(locked) {
    if (locked === inputLocked) return;
    inputLocked = locked;
    if (locked) { _toolBeforeLock = activeTool; setTool('pan'); }
    for (const [n, btn] of Object.entries(buttons)) {
      if (n === 'pan') continue;
      btn.disabled = locked;
      btn.style.opacity = locked ? '0.35' : '1';
      btn.style.cursor  = locked ? 'not-allowed' : 'pointer';
    }
    if (!locked) setPromptAvailable(promptOk);
    if (!locked && _toolBeforeLock) { setTool(_toolBeforeLock); _toolBeforeLock = null; }
  }

  function setPromptAvailable(ok, reason) {
    promptOk = !!ok;
    const b = buttons.prompt;
    b.disabled = !ok || inputLocked;
    b.style.opacity = b.disabled ? '0.35' : '1';
    b.style.cursor  = b.disabled ? 'not-allowed' : 'pointer';
    b.title = 'Subtile point prompts (experimental)' + (!ok && reason ? ' — unavailable: ' + reason : '');
    if (!ok && activeTool === 'prompt') setTool('pan');
  }

  setTool('pan');   // initial state


  let panning = false, panX = 0, panY = 0, panOx = 0, panOy = 0;
  let drawing  = false;
  let cmdPanning = false;  // Cmd/Meta (or left Ctrl) held in draw mode → temporary pan
  let mouseDownPos = null;
  const clicks = [];

  // ── manual-align anchor state ────────────────────────────────────────────
  let manualAligning     = false;
  let manualAlignStep    = 0;    // 1 = waiting for 1st click, 2 = waiting for 2nd
  let manualAlignAnchor1 = null; // image-space {x, y} of first anchor
  let manualAlignBtn     = null;

  container.addEventListener('mousedown', e => {
    if (_isUiEventTarget(e.target)) return;
    // Manual align anchor picking takes absolute priority over all other tools.
    if (manualAligning && e.button === 0) {
      e.preventDefault();
      const [vpX, vpY] = _toVPArr(e);
      const imgPt = viewport.toImageSpace(vpX, vpY);
      if (manualAlignStep === 1) {
        // First click: place anchor and wait for second.
        manualAlignAnchor1 = imgPt;
        manualAlignStep    = 2;
        if (typeof draw.setManualAlignAnchor1 === 'function') draw.setManualAlignAnchor1(imgPt);
      } else if (manualAlignStep === 2) {
        // Second click: compute shift and trigger alignment.
        const dx = manualAlignAnchor1.x - imgPt.x;
        const dy = manualAlignAnchor1.y - imgPt.y;
        manualAligning     = false;
        manualAlignStep    = 0;
        manualAlignAnchor1 = null;
        if (typeof draw.exitManualAlignMode === 'function') draw.exitManualAlignMode();
        const _btn = manualAlignBtn;
        manualAlignBtn = null;
        container.style.cursor = activeTool === 'pan' ? 'grab' : (_isDrawTool(activeTool) ? 'none' : 'cell');
        if (_btn) _btn.style.opacity = '0.55';
        alignOptions.onAlign(_btn, { manual_dx: dx, manual_dy: dy });
        if (_btn) _btn.style.opacity = '1';
      }
      return;
    }
    if (e.button !== 0) return;
    mouseDownPos = { x: e.clientX, y: e.clientY };
    const { x: vpX, y: vpY } = _toVP(e);

    if (_isPanLike(activeTool)) {
      panning = true;
      panX = e.clientX; panY = e.clientY;
      const t = viewport.getTransform();
      panOx = t.ox; panOy = t.oy;
      container.style.cursor = 'grabbing';
    } else if (_isDrawTool(activeTool)) {
      if (e.metaKey || e.ctrlKey) {
        // Command/Ctrl held → temporary pan. Hide the crosshair for the duration —
        // mousemove below skips draw.onMouseMove while cmdPanning, so without
        // this it would otherwise stay frozen at its pre-drag position.
        // preventDefault also blocks the OS/browser's Ctrl+click → context-menu
        // emulation (seen e.g. under Jupyter on Linux) from hijacking the drag.
        e.preventDefault();
        e.stopPropagation();
        cmdPanning = true;
        panX = e.clientX; panY = e.clientY;
        container.style.cursor = 'grabbing';
        if (typeof draw.onMouseLeave === 'function') draw.onMouseLeave();
      } else {
        drawing = true;
        draw.onMouseDown(vpX, vpY);
      }
    }
  });

  window.addEventListener('mousemove', e => {
    // Keep the manual-align cursor alive regardless of active tool.
    if (manualAligning && typeof draw.onMouseMove === 'function') {
      draw.onMouseMove(..._toVPArr(e));
    }
    if (_isPanLike(activeTool) && panning) {
      viewport.panBy(e.clientX - panX, e.clientY - panY);
      panX = e.clientX; panY = e.clientY;
    } else if (_isDrawTool(activeTool)) {
      if (cmdPanning) {
        viewport.panBy(e.clientX - panX, e.clientY - panY);
        panX = e.clientX; panY = e.clientY;
      } else {
        // always forward to draw for cursor tracking; draw.onMouseMove internally
        // skips point recording when no active stroke
        draw.onMouseMove(..._toVPArr(e));
      }
    }
    // Hover tooltip (pan mode only, not while actively panning or drawing)
    if (hoverInteraction && activeTool === 'pan' && !panning) {
      const [hvX, hvY] = _toVPArr(e);
      hoverInteraction.onMouseMove(hvX, hvY);
    }
  });

  // Ctrl+click is remapped to right-click on some platforms (e.g. Jupyter on
  // Linux) — suppress the resulting context menu so it doesn't hijack the drag.
  container.addEventListener('contextmenu', e => {
    if (e.ctrlKey) { e.preventDefault(); e.stopPropagation(); }
  });

  container.addEventListener('mouseleave', () => {
    if (typeof draw.onMouseLeave === 'function') draw.onMouseLeave();
    if (hoverInteraction) hoverInteraction.onMouseLeave();
  });

  window.addEventListener('mouseup', e => {
    if (_isPanLike(activeTool) && panning) {
      panning = false;
      container.style.cursor = activeTool === 'prompt' ? 'crosshair' : 'grab';
      if (activeTool === 'prompt') {
        if (promptHooks && mouseDownPos && _dist(e, mouseDownPos) < 4) promptHooks.onClick(..._toVPArr(e), e.altKey || e.shiftKey);
      } else if (hoverInteraction && mouseDownPos && _dist(e, mouseDownPos) < 4) {  // single click → hover click panel
        const [vpX, vpY] = _toVPArr(e);
        hoverInteraction.onMouseClick(vpX, vpY);
      }
    } else if (_isDrawTool(activeTool)) {
      if (cmdPanning) {
        cmdPanning = false;
        container.style.cursor = 'none';
      } else if (drawing) {
        drawing = false;
        draw.onMouseUp();
      }
    } else if (activeTool === 'click') {
      // only fire if not dragged
      if (mouseDownPos && _dist(e, mouseDownPos) < 4) {
        const [vpX, vpY] = _toVPArr(e);
        _sendClick(vpX, vpY);
      }
    }
    mouseDownPos = null;
  });

  // Cmd/Ctrl key held/released in draw mode → update cursor in real time
  document.addEventListener('keydown', e => {
    if ((e.key === 'Meta' || e.code === 'ControlLeft') && _isDrawTool(activeTool) && !drawing) {
      container.style.cursor = 'grab';
    }
  });
  document.addEventListener('keyup', e => {
    if ((e.key === 'Meta' || e.code === 'ControlLeft') && _isDrawTool(activeTool)) {
      cmdPanning = false;
      container.style.cursor = 'none';
    }
  });

  // double-click → select contour under cursor; no fallback zoom-reset
  container.addEventListener('dblclick', e => {
    if (_isUiEventTarget(e.target)) return;
    if (typeof draw.hitTestStroke === 'function') {
      const [vpX, vpY] = _toVPArr(e);
      const hitId = draw.hitTestStroke(vpX, vpY);
      if (hitId !== null) {
        draw.selectStroke(hitId);
        return;
      }
    }
    const _ac = annotationsOptions && annotationsOptions.annotationsCanvas;
    if (_ac && typeof _ac.hitTest === 'function') {
      const [vpX, vpY] = _toVPArr(e);
      const imgPt = viewport.toImageSpace(vpX, vpY);
      const hit = _ac.hitTest(imgPt);
      if (hit) _ac.setSelected(hit.id);
    }
    // viewport.reset() intentionally removed — dblclick miss no longer resets zoom
  });

  // Escape → deselect (if selection exists, consumes the event so fullscreen is not also exited)
  // Delete → remove selected contour
  document.addEventListener('keydown', e => {
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'Escape') {
      // Cancel manual align mode first; Escape consumed so fullscreen isn't exited.
      if (manualAligning) {
        manualAligning     = false;
        manualAlignStep    = 0;
        manualAlignAnchor1 = null;
        if (manualAlignBtn) { manualAlignBtn.style.opacity = '1'; manualAlignBtn = null; }
        if (typeof draw.exitManualAlignMode === 'function') draw.exitManualAlignMode();
        container.style.cursor = activeTool === 'pan' ? 'grab' : (_isDrawTool(activeTool) ? 'none' : 'cell');
        e.stopImmediatePropagation();
        return;
      }
      if (typeof draw.hasSelection === 'function' && draw.hasSelection()) {
        draw.clearSelection();
        e.stopImmediatePropagation();  // prevent fullscreen Escape handler from firing
        return;
      }
      const _ac = annotationsOptions && annotationsOptions.annotationsCanvas;
      if (_ac && typeof _ac.hasSelection === 'function' && _ac.hasSelection()) {
        _ac.clearSelection();
        e.stopImmediatePropagation();
      }
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (typeof draw.deleteSelected === 'function') draw.deleteSelected();
      const _ac = annotationsOptions && annotationsOptions.annotationsCanvas;
      if (_ac && typeof _ac.deleteSelected === 'function') _ac.deleteSelected();
    }
  });

  // wheel → zoom in any mode
  container.addEventListener('wheel', e => {
    if (_isUiEventTarget(e.target)) return;
    e.preventDefault();
    const [vpX, vpY] = _toVPArr(e);
    const zs = settings ? settings.get('zoomSpeed') : ZOOM_SPEED;
    viewport.zoomAt(vpX, vpY, -e.deltaY * zs);
  }, { passive: false });

  // ── Touch support (iOS/mobile): 1-finger pan/draw, 2-finger pan + pinch-zoom.
  // Once a gesture starts with N fingers it runs until all fingers lift (no
  // reseeding mid-gesture) — simplest way to avoid position jumps when a
  // finger count changes mid-touch. 2-finger pan/zoom is tool-agnostic, so it
  // also works while an annot_* library tool is active (see boot.js, which
  // handles 1-finger touch for those tools).
  container.style.touchAction = 'none';
  let touchMode = null; // null | 'pan' | 'draw' | 'multi'
  let tPanX = 0, tPanY = 0;
  let pinchMidPrev = null, pinchDistPrev = null;

  function _touchPt(t) {
    const r = container.getBoundingClientRect();
    return { x: t.clientX - r.left, y: t.clientY - r.top };
  }
  function _touchMid(a, b) { return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }; }
  function _touchDist(a, b) { return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); }
  function _endTouch() {
    if (touchMode === 'draw') draw.onMouseUp();
    touchMode = null;
    pinchMidPrev = null; pinchDistPrev = null;
  }

  container.addEventListener('touchstart', e => {
    if (_isUiEventTarget(e.target)) return;
    e.preventDefault();
    if (e.touches.length === 2) {
      _endTouch(); // cancel any in-progress 1-finger pan/draw first
      touchMode = 'multi';
      pinchMidPrev  = _touchMid(e.touches[0], e.touches[1]);
      pinchDistPrev = _touchDist(e.touches[0], e.touches[1]);
    } else if (e.touches.length === 1 && !touchMode) {
      const { x: vpX, y: vpY } = _touchPt(e.touches[0]);
      if (_isPanLike(activeTool)) {
        touchMode = 'pan';
        tPanX = e.touches[0].clientX; tPanY = e.touches[0].clientY;
      } else if (_isDrawTool(activeTool)) {
        touchMode = 'draw';
        draw.onMouseDown(vpX, vpY);
      }
    }
  }, { passive: false });

  container.addEventListener('touchmove', e => {
    if (_isUiEventTarget(e.target)) return;
    e.preventDefault();
    if (touchMode === 'multi' && e.touches.length === 2) {
      const mid  = _touchMid(e.touches[0], e.touches[1]);
      const dist = _touchDist(e.touches[0], e.touches[1]);
      viewport.panBy(mid.x - pinchMidPrev.x, mid.y - pinchMidPrev.y);
      const r = container.getBoundingClientRect();
      viewport.zoomAt(mid.x - r.left, mid.y - r.top, dist / pinchDistPrev - 1);
      pinchMidPrev = mid; pinchDistPrev = dist;
    } else if (touchMode === 'pan' && e.touches.length === 1) {
      viewport.panBy(e.touches[0].clientX - tPanX, e.touches[0].clientY - tPanY);
      tPanX = e.touches[0].clientX; tPanY = e.touches[0].clientY;
    } else if (touchMode === 'draw' && e.touches.length === 1) {
      const { x: vpX, y: vpY } = _touchPt(e.touches[0]);
      draw.onMouseMove(vpX, vpY);
    }
  }, { passive: false });

  function _onTouchEnd(e) { if (e.touches.length === 0) _endTouch(); }
  container.addEventListener('touchend', _onTouchEnd, { passive: false });
  container.addEventListener('touchcancel', _onTouchEnd, { passive: false });

  // ── click → POST to server ─────────────────────────────────────────────────
  function _sendClick(vpX, vpY) {
    const img  = viewport.toImageSpace(vpX, vpY);
    const t    = viewport.getTransform();
    clicks.push({
      img_x: Math.round(img.x),
      img_y: Math.round(img.y),
      vp_x:  Math.round(vpX),
      vp_y:  Math.round(vpY),
      zoom:  parseFloat(t.scale.toFixed(4)),
    });

    fetch(`${baseUrl}/click`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clicks }),
    }).catch(() => {});
  }

  // ── helpers ────────────────────────────────────────────────────────────────
  function _toVP(e) {
    const r = container.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function _toVPArr(e) {
    const r = container.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  function _dist(a, b) {
    return Math.hypot(a.clientX - b.x, a.clientY - b.y);
  }

  function setSecChVisible(visible) {
    if (_secChRow) _secChRow.style.display = visible ? 'flex' : 'none';
  }

  return {
    getActiveTool: () => activeTool,
    setTool,
    setInputLocked,
    setMonoActive,
    setSecChVisible,
    setPromptAvailable,
    setPromptVisible: (show) => {
      buttons.prompt.style.display = show ? '' : 'none';
      if (!show && activeTool === 'prompt') setTool('pan');
    },
    setPromptHooks: (hooks) => { promptHooks = hooks; bar.insertBefore(hooks.row, toolRow.nextSibling); },
    checkActiveUsers,
    // Insert an extra button row right after the save/run row (or at the end if that row is absent).
    addRow: (el) => bar.insertBefore(el, _saveRow.parentNode === bar ? _saveRow.nextSibling : null),
  };
}