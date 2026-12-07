/**
 * annotations_tab.js
 *
 * Builds the "Annotations" left-ribbon tab content (task.md §3/§4): a list of
 * library annotations for the active slide with rename/class/notes editing,
 * search/filter/sort, multi-select bulk actions, visibility/opacity toggles,
 * lock icons, a running summary, and promotion actions (§5) to/from
 * positive/negative.
 *
 * Exposes createAnnotationsTab({ container, annotations, annotationsCanvas,
 *   getActiveSample, viewport, settings, log, getPosNegCounts, getPosNegStrokes,
 *   onDeletePosNegStroke, onImportPosNegToAnnotation, onSelectPosNegStroke,
 *   modalHelpers }) → { refresh, onShow, selectRow, checkIds, setCheckedIds }
 *
 * selectRow(kind, id) — 'library'|'positive'|'negative', or (null, null) to
 * clear — highlights the matching row yellow and scrolls it into view.
 * Called by boot.js whenever a canvas-driven selection (list click, or
 * dblclick-to-select a contour) changes, so the list and canvas always agree
 * on which annotation/stroke is selected regardless of which side drove it.
 *
 * checkIds(ids) — adds ids to the checked set (used for freshly-created
 * annotations). setCheckedIds(ids) — replaces the whole checked set (used by
 * the lasso select tool, see annotations_canvas.js).
 */
// Deterministic per-class default color (used until the user overrides it
// with a color swatch), so classes are visually distinguishable
// on the canvas/minimap without every class needing manual setup.
const CLASS_PALETTE = ['#53d9ff', '#ffd23f', '#7cff6b', '#ff6bd8', '#ff8c42', '#a58bff', '#6bffe0', '#ff6b6b'];
function _defaultClassColor(cls) {
  let h = 0;
  for (let i = 0; i < cls.length; i++) h = (h * 31 + cls.charCodeAt(i)) >>> 0;
  return CLASS_PALETTE[h % CLASS_PALETTE.length];
}

/** Compact class input (custom dropdown of known classes) + per-class color
 *  swatch, same behavior as the rows of the Annotations tab. Used by the
 *  toolbar (draw class) and the Get/Add contour import row.
 *  Returns { el, get(), refresh() }; onChange(cls) fires when the class changes. */
function createClassPicker({ annotations, getSample, onChange, redraw }) {
  const el = document.createElement('div');
  el.style.cssText = 'display:flex;align-items:center;gap:4px;font:10px monospace;color:#ccc;';
  const wrap = document.createElement('div');
  wrap.style.cssText = 'position:relative;display:inline-block;';
  const inp = document.createElement('input');
  inp.value = 'unclassified'; inp.placeholder = 'class'; inp.autocomplete = 'off'; inp.title = 'Annotation class';
  inp.style.cssText = 'width:80px;background:#111;border:1px solid #333;border-radius:3px;color:#9de0f5;font:10px monospace;';
  const dd = document.createElement('div');
  dd.style.cssText = 'display:none;position:absolute;top:100%;left:0;z-index:20;background:#181818;border:1px solid #444;border-radius:4px;max-height:140px;overflow-y:auto;min-width:100px;box-shadow:0 2px 6px rgba(0,0,0,.5);';
  const col = document.createElement('input');
  col.type = 'color';
  col.style.cssText = 'width:18px;height:18px;border:none;background:none;cursor:pointer;padding:0;';
  const get = () => inp.value.trim() || 'unclassified';
  function sync() {
    const c = get();
    col.title = 'Color for class "' + c + '"';
    col.value = annotations.getClassColor(c) || _defaultClassColor(c);
    if (!annotations.getClassColor(c)) annotations.setClassColor(getSample(), c, col.value, true);
  }
  function openDd() {
    dd.innerHTML = '';
    const classes = annotations.knownClasses(getSample());
    if (!classes.length) { dd.style.display = 'none'; return; }
    for (const cls of classes) {
      const o = document.createElement('div');
      o.textContent = cls;
      o.style.cssText = 'padding:3px 6px;font:10px monospace;color:#ddd;cursor:pointer;white-space:nowrap;';
      o.addEventListener('mouseenter', () => o.style.background = '#2a2a2a');
      o.addEventListener('mouseleave', () => o.style.background = 'transparent');
      o.addEventListener('mousedown', e => { e.preventDefault(); inp.value = cls; dd.style.display = 'none'; inp.dispatchEvent(new Event('change')); });
      dd.appendChild(o);
    }
    dd.style.display = 'block';
  }
  inp.addEventListener('focus', openDd);
  inp.addEventListener('click', openDd);
  inp.addEventListener('blur', () => { dd.style.display = 'none'; });
  inp.addEventListener('change', () => { inp.value = get(); sync(); if (onChange) onChange(get()); });
  col.addEventListener('input', () => { annotations.setClassColor(getSample(), get(), col.value, true); if (redraw) redraw(); });
  col.addEventListener('change', () => { annotations.setClassColor(getSample(), get(), col.value); if (redraw) redraw(); });
  wrap.append(inp, dd);
  el.append(wrap, col);
  sync();
  return { el, get, refresh: sync };
}

function createAnnotationsTab({ container, annotations, annotationsCanvas, getActiveSample, viewport, settings, log, getPosNegCounts, getPosNegStrokes, onDeletePosNegStroke, onImportPosNegToAnnotation, onSelectPosNegStroke, modalHelpers }) {
  container.style.padding = '6px';
  container.style.gap = '6px';
  container.style.overflowY = 'auto';
  // Browser's native context menu (e.g. Jupyter's cell menu bleeding through)
  // has no use inside this panel; suppress it everywhere in the tab.
  container.addEventListener('contextmenu', e => e.preventDefault());

  let sortKey = 'label';
  let sortDir = 1;
  let filterText = '';
  let filterClass = '';
  let filterStatus = '';
  let selectedIds = new Set();
  let _selectionSample = null; // sample selectedIds/selectedKind/selectedRowId belong to

  // ── single-row selection highlight (distinct from the multi-select
  // checkboxes above, which drive bulk actions) — tracks whichever row was
  // last selected from either direction (list click, or dblclick-to-select
  // a contour on the canvas) so exactly one row shows the yellow highlight.
  let selectedKind = null; // 'library' | 'positive' | 'negative' | null
  let selectedRowId = null;
  const ROW_BORDER_SELECTED = '2px solid #ffd23f';
  const ROW_BG_SELECTED = '#332b0f';

  // ── toolbar: search / filter / sort ────────────────────────────────────
  const bar = document.createElement('div');
  bar.dataset.demoId = 'annot-tab-toolbar';
  bar.style.cssText = 'display:flex;flex-direction:column;gap:4px;flex-shrink:0;';
  container.appendChild(bar);

  const searchInput = document.createElement('input');
  searchInput.placeholder = 'Search label/class/status\u2026';
  searchInput.style.cssText = 'width:100%;box-sizing:border-box;background:#111;color:#eee;border:1px solid #444;border-radius:4px;padding:4px 6px;font:11px monospace;';
  searchInput.addEventListener('input', () => { filterText = searchInput.value.trim().toLowerCase(); refresh(); });
  bar.appendChild(searchInput);

  const sortRow = document.createElement('div');
  sortRow.style.cssText = 'display:flex;gap:4px;align-items:center;';
  const sortSelect = document.createElement('select');
  sortSelect.style.cssText = 'flex:1;background:#111;color:#eee;border:1px solid #444;border-radius:4px;font:11px monospace;';
  for (const [val, label] of [['label', 'Label'], ['class', 'Class'], ['updated_at', 'Date'], ['area', 'Area']]) {
    const opt = document.createElement('option'); opt.value = val; opt.textContent = label; sortSelect.appendChild(opt);
  }
  sortSelect.addEventListener('change', () => { sortKey = sortSelect.value; refresh(); });
  const sortDirBtn = document.createElement('button');
  sortDirBtn.textContent = '\u2191';
  sortDirBtn.style.cssText = 'background:transparent;border:1px solid #666;color:#ddd;border-radius:4px;cursor:pointer;padding:2px 8px;';
  sortDirBtn.addEventListener('click', () => { sortDir *= -1; sortDirBtn.textContent = sortDir === 1 ? '\u2191' : '\u2193'; refresh(); });
  sortRow.appendChild(sortSelect);
  sortRow.appendChild(sortDirBtn);
  bar.appendChild(sortRow);

  const summaryEl = document.createElement('div');
  summaryEl.style.cssText = 'font:10px monospace;color:#8cf;padding:2px 0;flex-shrink:0;';
  container.appendChild(summaryEl);

  // "All" / "None" selection helpers, always visible above the bulk-action
  // row, so the user can select/deselect every currently-listed annotation
  // for deletion/export without clicking each checkbox individually.
  const selectRow = document.createElement('div');
  selectRow.dataset.demoId = 'annot-tab-bulk-row';
  selectRow.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap;align-items:center;flex-shrink:0;';
  container.appendChild(selectRow);
  let currentAnnIds = [];
  const selectAllBtn = document.createElement('button');
  selectAllBtn.textContent = 'All';
  selectAllBtn.style.cssText = 'background:#222;border:1px solid #555;color:#eee;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';
  selectAllBtn.addEventListener('click', () => { selectedIds = new Set(currentAnnIds); refresh(); });
  selectRow.appendChild(selectAllBtn);
  const selectInvertBtn = document.createElement('button');
  selectInvertBtn.textContent = '*';
  selectInvertBtn.title = 'Invert selection';
  selectInvertBtn.style.cssText = 'background:#222;border:1px solid #555;color:#eee;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';
  selectInvertBtn.addEventListener('click', () => { selectedIds = new Set(currentAnnIds.filter(id => !selectedIds.has(id))); refresh(); });
  selectRow.appendChild(selectInvertBtn);
  const selectNoneBtn = document.createElement('button');
  selectNoneBtn.textContent = 'None';
  selectNoneBtn.style.cssText = 'background:#222;border:1px solid #555;color:#eee;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';
  selectNoneBtn.addEventListener('click', () => { selectedIds.clear(); refresh(); });
  selectRow.appendChild(selectNoneBtn);

  // Bulk-select helpers scoped to a status or class, so a user working
  // through review (or wanting to bulk-recolor/promote/delete one class)
  // can multi-select without hand-picking every checkbox. Each press
  // replaces the current checked set (deselects everything first) rather
  // than adding to it, so pressing one of these is a clean "select exactly
  // this group", not a cumulative filter.
  function _selectByPredicate(predicate) {
    const sample = getActiveSample();
    if (!sample) return;
    selectedIds.clear();
    for (const a of annotations.listAnnotations(sample, 'library')) {
      if (predicate(a)) selectedIds.add(a.id);
    }
    refresh();
  }
  const statusButtons = {};  // status -> button, so _syncBulkRow can enable/disable each
  function _mkSelectByStatusBtn(status) {
    const b = document.createElement('button');
    b.textContent = status.charAt(0).toUpperCase() + status.slice(1);
    b.title = 'Check every "' + status + '" annotation';
    b.style.cssText = 'background:#222;border:1px solid #555;color:#eee;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';
    b.addEventListener('click', () => _selectByPredicate(a => a.status === status));
    selectRow.appendChild(b);
    statusButtons[status] = b;
  }
  for (const status of ['reviewed', 'proposed', 'edited', 'draft']) _mkSelectByStatusBtn(status);

  const classSelect = document.createElement('select');
  classSelect.title = 'Check every annotation of the chosen class';
  classSelect.style.cssText = 'background:#222;border:1px solid #555;color:#eee;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 2px;max-width:104px;';
  classSelect.addEventListener('change', () => {
    if (!classSelect.value) return;
    _selectByPredicate(a => a.class === classSelect.value);
    classSelect.value = '';  // reset to placeholder so it can be reused as a fresh trigger
  });
  selectRow.appendChild(classSelect);
  // Distinct classes actually present among this sample's library
  // annotations — deliberately not annotations.knownClasses(sample), which
  // also includes classes with zero current annotations (e.g. offered by
  // the per-row class autocomplete/color-reset), and would let this
  // dropdown "select" a class with nothing to select.
  function _classesInUse(sample) {
    const set = new Set();
    for (const a of annotations.listAnnotations(sample, 'library')) set.add(a.class);
    return Array.from(set).sort();
  }
  function _refreshClassSelect() {
    const sample = getActiveSample();
    const classes = sample ? _classesInUse(sample) : [];
    classSelect.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Class…';
    classSelect.appendChild(placeholder);
    for (const cls of classes) {
      const opt = document.createElement('option');
      opt.value = cls; opt.textContent = cls;
      classSelect.appendChild(opt);
    }
  }

  const resetColorsBtn = document.createElement('button');
  resetColorsBtn.textContent = 'Reset colors';
  resetColorsBtn.title = 'Reset every class color to its default';
  resetColorsBtn.style.cssText = 'background:#222;border:1px solid #555;color:#eee;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';
  resetColorsBtn.addEventListener('click', async () => {
    if (!modalHelpers) return;
    const ok = await modalHelpers.showConfirm('Reset all class colors to their defaults? This clears your saved class-color file.');
    if (!ok) return;
    await annotations.resetClassColors(getActiveSample());
    refresh();
    annotationsCanvas.redraw();
  });
  selectRow.appendChild(resetColorsBtn);

  // Enable/disable a button or <select> in place, dimming it rather than
  // hiding it — the bulk-action row and the selection-helper row (All/None/
  // status/class) stay visible at all times; only their applicability
  // (something selected, something to select, at least one matching
  // annotation, etc.) changes whether each control is clickable.
  function _setEnabled(el, enabled) {
    if (!el) return;
    el.disabled = !enabled;
    el.style.opacity = enabled ? '1' : '0.35';
    el.style.cursor = enabled ? 'pointer' : 'default';
  }

  // Delete/Simplify/Export join the same row as All/None/status/class/Reset
  // colors (right after Reset colors), rather than a row of their own.
  function _mkBulkBtn(label, onClick) {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'background:#222;border:1px solid #555;color:#eee;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';
    b.addEventListener('click', onClick);
    selectRow.appendChild(b);
    return b;
  }
  const deleteBtn = _mkBulkBtn('Delete', async () => {
    if (!modalHelpers || !selectedIds.size) return;
    const sample = getActiveSample();
    const ok = await modalHelpers.showConfirm(`Delete ${selectedIds.size} selected annotation(s)?`);
    if (!ok) return;
    // Expand to whole groups (§6): deleting one piece of a multi-ring/hole
    // shape must remove every sibling sharing its group_id.
    const seenGroups = new Set();
    for (const id of selectedIds) {
      const ann = annotations.findAnnotation(sample, 'library', id);
      const gid = ann ? ann.group_id : id;
      if (seenGroups.has(gid)) continue;
      seenGroups.add(gid);
      annotations.deleteAnnotationGroup(sample, 'library', gid);
    }
    selectedIds.clear();
    refresh(); annotationsCanvas.redraw();
  });
  // Reduce vertex count of already-drawn contours (e.g. imported, or drawn
  // before turning on auto-simplify). Tolerance uses the same screen-px
  // setting as the auto-simplify-on-draw path, converted via the viewport's
  // *current* zoom level (the level the user is looking at when they choose
  // to simplify), so the visual fidelity trade-off is a screen concept
  // regardless of what zoom the contour was originally drawn at.
  const simplifyBtn = _mkBulkBtn('Simplify', () => {
    if (!viewport || typeof annotations.simplifyAnnotation !== 'function' || !selectedIds.size) return;
    const sample = getActiveSample();
    const screenTolPx = (settings ? settings.get('contourSimplifyPx') : null) || 1.5;
    const { scale } = viewport.getTransform();
    const tolerancePx = screenTolPx / (scale || 1);
    for (const id of selectedIds) annotations.simplifyAnnotation(sample, 'library', id, tolerancePx);
    refresh(); annotationsCanvas.redraw();
  });
  const exportBtn = _mkBulkBtn('Export', () => {
    if (!selectedIds.size) return;
    const sample = getActiveSample();
    const anns = annotations.listAnnotations(sample, 'library').filter(a => selectedIds.has(a.id));
    // Group by group_id (§6): a group of one ring exports as a Polygon;
    // several sibling rings (disjoint noodle pieces / separately-added
    // holes) export as a single MultiPolygon feature, one polygon entry per
    // sibling annotation (each entry's own rings[0]=outer, rest=holes).
    const groups = annotations.groupAnnotationsByGroupId(anns);
    const fc = {
      type: 'FeatureCollection',
      features: groups.map(group => {
        const props = { ...group[0], rings: undefined };
        if (group.length === 1) {
          return { type: 'Feature', geometry: { type: 'Polygon', coordinates: group[0].rings.map(r => r.map(p => [p.x, p.y])) }, properties: props };
        }
        return {
          type: 'Feature',
          geometry: { type: 'MultiPolygon', coordinates: group.map(a => a.rings.map(r => r.map(p => [p.x, p.y]))) },
          properties: props,
        };
      }),
    };
    const simplifyPx = (settings && settings.get('contourSimplifyOnExport')) ? settings.get('contourSimplifyExportPx') : 0;
    if (simplifyPx && typeof annotations.simplifyFeatureCollection === 'function') annotations.simplifyFeatureCollection(fc, simplifyPx);
    const blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'annotations_selection.geojson';
    document.body.appendChild(a); a.click(); a.remove();
  });

  // Manual save (§8): autosave already covers this (periodic check + flush
  // on sample switch / page unload), but a visible button gives the user a
  // way to force a save on demand -- e.g. right before closing the browser
  // tab some other way, or just for peace of mind. Unlike Delete/Simplify/
  // Export it doesn't depend on selectedIds, so it's never dimmed by _setEnabled below.
  const saveNowBtn = _mkBulkBtn('Save', async () => {
    const sample = getActiveSample();
    if (!sample) return;
    const res = await annotations.saveSample(sample);
    if (res && res.ok) annotations.logAndRecord('Saved annotations for ' + sample);
  });
  saveNowBtn.title = 'Save annotations for this sample right now.\n'
    + 'Autosave already runs on its own: every 60 seconds while an annotation has unsaved '
    + 'changes, and immediately when you switch to another sample’s tab.';

  // Bulk copy-to-positive/negative: same per-row "Copy" action
  // (annotations.promoteToPosNeg) applied to every checkmarked annotation at
  // once, so reviewing a batch doesn't require clicking Copy on each row.
  const bulkCopyPosBtn = _mkBulkBtn('Copy', () => {
    if (!selectedIds.size) return;
    const sample = getActiveSample();
    for (const id of selectedIds) annotations.promoteToPosNeg(sample, id, 'positive');
    refresh(); annotationsCanvas.redraw();
  });
  bulkCopyPosBtn.title = 'Copy all checked annotations to positive';
  bulkCopyPosBtn.style.cssText = 'background:#123;border:1px solid #22f0ff;color:#22f0ff;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';
  const bulkCopyNegBtn = _mkBulkBtn('Copy', () => {
    if (!selectedIds.size) return;
    const sample = getActiveSample();
    for (const id of selectedIds) annotations.promoteToPosNeg(sample, id, 'negative');
    refresh(); annotationsCanvas.redraw();
  });
  bulkCopyNegBtn.title = 'Copy all checked annotations to negative';
  bulkCopyNegBtn.style.cssText = 'background:#321;border:1px solid #ff5233;color:#ff5233;border-radius:4px;cursor:pointer;font:10px monospace;padding:2px 6px;';

  const listEl = document.createElement('div');
  listEl.dataset.demoId = 'annot-tab-list';
  listEl.style.cssText = 'display:flex;flex-direction:column;gap:4px;flex:1 1 auto;overflow-y:auto;min-height:0;';
  container.appendChild(listEl);

  // ── row rendering ───────────────────────────────────────────────────────
  function _rowEl(ann, sample) {
    const isSelected = selectedKind === 'library' && String(selectedRowId) === String(ann.id);
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-direction:column;gap:2px;padding:5px 6px;border-radius:5px;cursor:pointer;' +
      `border:${isSelected ? ROW_BORDER_SELECTED : '1px solid #333'};background:${isSelected ? ROW_BG_SELECTED : '#191919'};`;
    row.dataset.annId = ann.id;
    row.dataset.kind = 'library';
    row.addEventListener('contextmenu', e => e.preventDefault());

    const top = document.createElement('div');
    top.style.cssText = 'display:flex;align-items:center;gap:5px;';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.demoId = 'annot-row-checkbox';
    checkbox.checked = selectedIds.has(ann.id);
    checkbox.addEventListener('click', e => e.stopPropagation());
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedIds.add(ann.id); else selectedIds.delete(ann.id);
      _syncBulkRow();
    });
    top.appendChild(checkbox);

    // const lockIcon = document.createElement('span');
    // lockIcon.textContent = annotations.isLocked(ann) ? '\ud83d\udd12' : '\ud83d\udd13';
    // lockIcon.title = 'Status: ' + ann.status;
    // top.appendChild(lockIcon);

    // Class input with a custom (non-native) dropdown, plus its color
    // swatch, now on the top row right after the checkbox. Unlike a
    // <datalist>, this always lists every known class regardless of what's
    // currently typed in the input — datalist filtering is native browser
    // behavior (and inconsistent across browsers) that can't be turned off,
    // so a small hand-rolled overlay is used instead.
    const classWrap = document.createElement('div');
    classWrap.dataset.demoId = 'annot-row-class';
    classWrap.style.cssText = 'position:relative;display:inline-block;';

    const classInput = document.createElement('input');
    classInput.value = ann.class;
    classInput.placeholder = 'class';
    classInput.autocomplete = 'off';
    classInput.style.cssText = 'width:80px;background:#111;border:1px solid #333;border-radius:3px;color:#9de0f5;font:10px monospace;';
    classInput.addEventListener('click', e => { e.stopPropagation(); _openClassDropdown(); });
    classInput.addEventListener('focus', () => _openClassDropdown());
    classInput.addEventListener('blur', () => { classDropdown.style.display = 'none'; });
    classInput.addEventListener('change', () => {
      const newClass = classInput.value;
      const applySingle = () => {
        annotations.editMetadata(sample, 'library', ann.id, { class: newClass });
        colorInput.title = 'Color for class "' + newClass + '"';
        colorInput.value = annotations.getClassColor(newClass) || _defaultClassColor(newClass);
        refresh();
      };
      const applyBulk = (ids) => {
        for (const id of ids) annotations.editMetadata(sample, 'library', id, { class: newClass });
        refresh();
      };
      // If this row is one of two-or-more checkmarked annotations, offer to
      // apply the class change to the whole checked set; declining (or a
      // lone checked row, or no modalHelpers available) falls back to
      // editing just this annotation, same as before.
      const proceed = async () => {
        if (selectedIds.has(ann.id) && selectedIds.size > 1 && modalHelpers) {
          const ok = await modalHelpers.showConfirm(
            `Change class of all ${selectedIds.size} selected annotations to "${newClass}"?`);
          if (ok) { applyBulk(Array.from(selectedIds)); return; }
        }
        applySingle();
      };
      // Editing a reviewed annotation's metadata needs the same confirm
      // dialog as a geometry edit (annotations_canvas.js); a canceled dialog
      // just re-renders the row so the input snaps back to its saved value.
      if (annotations.isLocked(ann)) annotations.requestUnlockForEdit(sample, 'library', ann.id).then(ok => ok ? proceed() : refresh());
      else proceed();
    });
    classWrap.appendChild(classInput);

    const classDropdown = document.createElement('div');
    classDropdown.style.cssText = 'display:none;position:absolute;top:100%;left:0;z-index:20;background:#181818;border:1px solid #444;border-radius:4px;max-height:140px;overflow-y:auto;min-width:100px;box-shadow:0 2px 6px rgba(0,0,0,.5);';
    classWrap.appendChild(classDropdown);

    function _openClassDropdown() {
      const classes = annotations.knownClasses(sample);
      classDropdown.innerHTML = '';
      if (!classes.length) { classDropdown.style.display = 'none'; return; }
      for (const cls of classes) {
        const opt = document.createElement('div');
        opt.textContent = cls;
        opt.style.cssText = 'padding:3px 6px;font:10px monospace;color:#ddd;cursor:pointer;white-space:nowrap;';
        opt.addEventListener('mouseenter', () => opt.style.background = '#2a2a2a');
        opt.addEventListener('mouseleave', () => opt.style.background = 'transparent');
        // mousedown fires before the input's blur, so the selection
        // registers before the dropdown gets hidden by the blur handler.
        opt.addEventListener('mousedown', e => {
          e.preventDefault();
          classInput.value = cls;
          classDropdown.style.display = 'none';
          classInput.dispatchEvent(new Event('change'));
        });
        classDropdown.appendChild(opt);
      }
      classDropdown.style.display = 'block';
    }

    top.appendChild(classWrap);

    // Per-class color swatch (§ class designation): drives canvas/minimap
    // stroke color for every annotation sharing this class — stored globally
    // in annotations.js so it applies to every instance of the class and is
    // persisted alongside the rest of the annotation data.
    const colorInput = document.createElement('input');
    colorInput.type = 'color';
    colorInput.dataset.demoId = 'annot-row-color';
    colorInput.value = annotations.getClassColor(ann.class) || _defaultClassColor(ann.class);
    colorInput.title = 'Color for class "' + ann.class + '"';
    colorInput.style.cssText = 'width:18px;height:18px;border:none;background:none;cursor:pointer;padding:0;';
    colorInput.addEventListener('click', e => e.stopPropagation());
    // 'input' fires continuously while the native color popup is still open
    // (e.g. every drag tick); update live (silent: no dirty/notify, so
    // nothing rebuilds the Annotations list) so the swatch/canvas preview
    // the color without tearing down the <input> the popup is anchored to
    // — doing that would force-close the still-open native picker. 'change'
    // fires once the popup actually closes, so it's safe to persist +
    // refresh there.
    colorInput.addEventListener('input', () => {
      annotations.setClassColor(sample, ann.class, colorInput.value, true);
      annotationsCanvas.redraw();
    });
    colorInput.addEventListener('change', () => {
      annotations.setClassColor(sample, ann.class, colorInput.value);
      refresh();
    });
    top.appendChild(colorInput);
    if (!annotations.getClassColor(ann.class)) annotations.setClassColor(sample, ann.class, colorInput.value);

    // Label field now lives on the second (meta) row. Defaults to an empty
    // string (rather than a placeholder value like "Untitled") so a fresh
    // annotation just shows an empty box with a "Notes" placeholder hint.
    const labelEl = document.createElement('input');
    labelEl.dataset.demoId = 'annot-row-notes';
    labelEl.value = ann.label || '';
    labelEl.placeholder = 'Notes';
    labelEl.style.cssText = 'flex:1;min-width:100px;background:#111;border:1px solid #333;border-radius:3px;color:#eee;font:10px monospace;padding:2px 4px;';
    labelEl.addEventListener('click', e => e.stopPropagation());
    labelEl.addEventListener('change', () => {
      const apply = () => { annotations.editMetadata(sample, 'library', ann.id, { label: labelEl.value }); refresh(); };
      if (annotations.isLocked(ann)) annotations.requestUnlockForEdit(sample, 'library', ann.id).then(ok => ok ? apply() : refresh());
      else apply();
    });
    top.appendChild(labelEl);

    // Author (purple) / last-editor (light blue) user icons, hover shows
    // who + when. Library annotations only — pos/neg strokes have no author.
    function _userIcon(color, title) {
      const span = document.createElement('span');
      span.title = title;
      span.style.cssText = 'display:inline-flex;flex-shrink:0;';
      span.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="${color}"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4.4 3.6-8 8-8s8 3.6 8 8"/></svg>`;
      return span;
    }
    const authorIcon = _userIcon('#a58bff', `Created by ${ann.author || 'unknown'}\n${ann.created_at ? new Date(ann.created_at).toLocaleString() : ''}`);
    authorIcon.dataset.demoId = 'annot-row-creator';
    top.appendChild(authorIcon);
    const editorIcon = _userIcon('#7ec8ff', `Last edited by ${ann.last_editor || 'unknown'}\n${ann.updated_at ? new Date(ann.updated_at).toLocaleString() : ''}`);
    editorIcon.dataset.demoId = 'annot-row-editor';
    top.appendChild(editorIcon);

    const visBtn = document.createElement('button');
    visBtn.dataset.demoId = 'annot-row-visibility';
    const isVis = typeof annotationsCanvas.isVisible === 'function' ? annotationsCanvas.isVisible(ann.id) : true;
    visBtn.textContent = '👀';
    visBtn.style.cssText = 'background:transparent;border:none;cursor:pointer;font-size:13px;' +
      'opacity:' + (isVis ? '1' : '0.35') + ';';
    visBtn.addEventListener('click', e => {
      e.stopPropagation();
      const wasVisible = typeof annotationsCanvas.isVisible === 'function' ? annotationsCanvas.isVisible(ann.id) : true;
      const newVisible = !wasVisible;
      // If this row is part of the current checkmarked selection, the
      // toggle applies to every checked annotation (bulk action); otherwise
      // it's just this one row, as before. No confirmation needed either way.
      const targets = selectedIds.has(ann.id) ? Array.from(selectedIds) : [ann.id];
      for (const id of targets) annotationsCanvas.setVisibility(id, newVisible);
      refresh();
    });
    top.appendChild(visBtn);

    const delBtn = document.createElement('button');
    delBtn.dataset.demoId = 'annot-row-delete';
    delBtn.textContent = '\u2715';
    delBtn.title = 'Delete';
    delBtn.style.cssText = 'background:transparent;border:none;color:#f66;cursor:pointer;font-size:12px;';
    delBtn.addEventListener('click', e => {
      e.stopPropagation();
      // Delete the whole group_id group (§6) so a single click removes every
      // sibling ring/hole belonging to this logical annotation.
      annotations.deleteAnnotationGroup(sample, 'library', ann.group_id); refresh(); annotationsCanvas.redraw();
    });
    top.appendChild(delBtn);
    row.appendChild(top);

    const meta = document.createElement('div');
    meta.style.cssText = 'font:10px monospace;color:#999;display:flex;gap:8px;flex-wrap:wrap;align-items:center;';

    // Quick status designation: exclusive push-buttons instead of a dropdown
    // (task feedback: faster than opening a <select>). "Draft" is pressed by
    // default; clicking another status un-presses it.
    const statusRow = document.createElement('div');
    statusRow.dataset.demoId = 'annot-row-status';
    statusRow.style.cssText = 'display:flex;gap:2px;';
    for (const s of annotations.STATUS_VALUES) {
      const b = document.createElement('button');
      b.textContent = s.replace('_', ' ');
      b.title = s;
      const active = s === ann.status;
      b.style.cssText = 'font:9px monospace;padding:2px 4px;border-radius:3px;cursor:pointer;' +
        (active ? 'background: #747474;border:1px solid #a2a2a2;color:#012;' : 'background:#111;border:1px solid #333;color:#999;');
      b.addEventListener('click', e => { e.stopPropagation(); annotations.setStatus(sample, 'library', ann.id, s); refresh(); });
      statusRow.appendChild(b);
    }
    const toPos = document.createElement('button');
    toPos.textContent = 'Copy';
    toPos.style.cssText = 'background:#123;border:1px solid #22f0ff;color:#22f0ff;border-radius:3px;font:9px monospace;cursor:pointer;';
    toPos.addEventListener('click', e => { e.stopPropagation(); annotations.promoteToPosNeg(sample, ann.id, 'positive'); refresh(); });
    const toNeg = document.createElement('button');
    toNeg.textContent = 'Copy';
    toNeg.style.cssText = 'background:#321;border:1px solid #ff5233;color:#ff5233;border-radius:3px;font:9px monospace;cursor:pointer;';
    toNeg.addEventListener('click', e => { e.stopPropagation(); annotations.promoteToPosNeg(sample, ann.id, 'negative'); refresh(); });
    statusRow.appendChild(toPos); statusRow.appendChild(toNeg);
    const areaEl = document.createElement('span');
    const rounded_area = Math.round(ann.area * 100) / 100;
    areaEl.textContent = annotations.formatArea(rounded_area, sample);
    areaEl.style.cssText = 'white-space:nowrap;flex-shrink:0;padding:2px 5px;border-radius:8px;background:#111;border:1px solid #333;color:#999;font:9px monospace;';
    statusRow.appendChild(areaEl);
    meta.appendChild(statusRow);
    row.appendChild(meta);

    const _activate = () => { annotationsCanvas.setSelected(ann.id); annotationsCanvas.panZoomTo(ann); };
    row.addEventListener('click', _activate);
    // Clicks on inner controls stopPropagation, so select via capture phase.
    row.addEventListener('click', e => { if (e.target !== row && e.target !== delBtn) _activate(); }, true);
    return row;
  }

  // Keeps every selection-related control's enabled/disabled state in sync
  // with the current checkmarks — called after any change to selectedIds
  // (checkbox toggle, All/None, a bulk-select button, a bulk action). Rows
  // themselves (and the bulk-action row) always stay visible; only whether
  // each control would currently do anything determines if it's greyed out.
  function _syncBulkRow() {
    const hasSelection = selectedIds.size > 0;
    _setEnabled(deleteBtn, hasSelection);
    _setEnabled(simplifyBtn, hasSelection);
    _setEnabled(exportBtn, hasSelection);
    _setEnabled(bulkCopyPosBtn, hasSelection);
    _setEnabled(bulkCopyNegBtn, hasSelection);

    const allSelected = currentAnnIds.length > 0 && currentAnnIds.every(id => selectedIds.has(id));
    _setEnabled(selectAllBtn, currentAnnIds.length > 0 && !allSelected);
    _setEnabled(selectInvertBtn, currentAnnIds.length > 0);
    _setEnabled(selectNoneBtn, hasSelection);

    const sample = getActiveSample();
    const anns = sample ? annotations.listAnnotations(sample, 'library') : [];
    for (const [status, b] of Object.entries(statusButtons)) {
      _setEnabled(b, anns.some(a => a.status === status));
    }
    _setEnabled(classSelect, sample ? _classesInUse(sample).length > 0 : false);
  }

  function _summaryText(sample) {
    const anns = annotations.listAnnotations(sample, 'library');
    const byClass = {};
    for (const a of anns) { byClass[a.class] = (byClass[a.class] || 0) + a.area; }
    const parts = Object.entries(byClass).map(([c, areaPx2]) => `${c}: ${annotations.formatArea(areaPx2, sample)}`);
    // Positive/negative counts come from the pre-existing draw+/draw- stroke
    // system (strokesBySample in boot.js), not from this module's own
    // 'positive'/'negative' promoted-copy buckets, so the summary reflects
    // what the pathologist actually drew with the original tools.
    if (typeof getPosNegCounts === 'function') {
      const counts = getPosNegCounts(sample) || { positive: 0, negative: 0 };
      parts.push(`positive: ${counts.positive}`, `negative: ${counts.negative}`);
    } else {
      const pos = annotations.listAnnotations(sample, 'positive');
      const neg = annotations.listAnnotations(sample, 'negative');
      parts.push(`positive: ${pos.length}`, `negative: ${neg.length}`);
    }
    return `${anns.length} annotation(s) \u2014 ` + parts.join(' | ');
  }

  // ── draw+/draw- stroke rows (task feedback: these need to show up in the
  // list too, not just as a summary count) ───────────────────────────────
  // Several raw strokes can share one group_id (e.g. a noodle-brush sweep
  // that traced multiple contour pieces, some possibly holes of others), so
  // they must render/act as ONE row instead of one row per raw stroke.
  function _strokeRowEl(strokes, cls, sample) {
    const primary = strokes[0];
    const isSelected = selectedKind === cls && String(selectedRowId) === String(primary.id);
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:5px;cursor:pointer;' +
      `border:${isSelected ? ROW_BORDER_SELECTED : '1px solid #333'};background:${isSelected ? ROW_BG_SELECTED : '#151515'};`;
    row.dataset.annId = String(primary.id);
    row.dataset.kind = cls;
    row.addEventListener('contextmenu', e => e.preventDefault());
    const _activate = () => { if (typeof onSelectPosNegStroke === 'function') onSelectPosNegStroke(cls, primary.id); };
    row.addEventListener('click', _activate);
    row.addEventListener('click', e => { if (e.target !== row && e.target !== delBtn) _activate(); }, true);
    const dot = document.createElement('span');
    dot.textContent = '\u25cf';
    dot.style.color = cls === 'negative' ? '#ff5233' : '#22f0ff';
    row.appendChild(dot);
    const label = document.createElement('span');
    label.textContent = strokes.length > 1 ? `${cls} stroke (${strokes.length} contours)` : `${cls} stroke`;
    label.style.cssText = 'flex:1;color:#ccc;font:11px monospace;';
    row.appendChild(label);
    const areaEl = document.createElement('span');
    areaEl.style.cssText = 'font:10px monospace;color:#999;';
    // Each stroke object already carries its own outer ring (points) plus
    // any hole rings (holes) as one assembled piece; sum those per-piece
    // areas (not a flat sum of every raw ring) so a hole correctly
    // subtracts rather than inflating the total.
    const totalArea = strokes.reduce((sum, s) => sum + annotations.computeAreaPx2([s.points, ...(s.holes || [])]), 0);
    areaEl.textContent = annotations.formatArea(totalArea, sample);
    row.appendChild(areaEl);
    const toAnnoBtn = document.createElement('button');
    toAnnoBtn.textContent = 'Copy \u2192 anno';
    toAnnoBtn.title = 'Copy this contour (all parts) into the annotation library';
    toAnnoBtn.style.cssText = 'background:#222;border:1px solid #ffd23f;color:#ffd23f;border-radius:3px;font:9px monospace;cursor:pointer;';
    toAnnoBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (typeof onImportPosNegToAnnotation === 'function') onImportPosNegToAnnotation(sample, cls, primary);
      refresh();
    });
    row.appendChild(toAnnoBtn);
    const delBtn = document.createElement('button');
    delBtn.textContent = '\u2715';
    delBtn.title = 'Delete';
    delBtn.style.cssText = 'background:transparent;border:none;color:#f66;cursor:pointer;font-size:12px;';
    delBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (typeof onDeletePosNegStroke === 'function') for (const s of strokes) onDeletePosNegStroke(sample, cls, s.id);
      refresh();
    });
    row.appendChild(delBtn);
    return row;
  }

  function refresh() {
    const sample = getActiveSample();
    // Bulk-action checkmarks and the single-row highlight are scoped to
    // whichever sample they were made on; carrying them over to a newly
    // active sample would let a bulk action (Delete/Simplify/Copy) reach
    // ids the user never checked on THIS slide.
    if (sample !== _selectionSample) {
      _selectionSample = sample;
      selectedIds.clear();
      selectedKind = null;
      selectedRowId = null;
    }
    _refreshClassSelect();
    listEl.innerHTML = '';
    if (!sample) return;
    let anns = annotations.listAnnotations(sample, 'library').slice();
    if (filterText) {
      anns = anns.filter(a =>
        a.label.toLowerCase().includes(filterText) ||
        a.class.toLowerCase().includes(filterText) ||
        a.status.toLowerCase().includes(filterText));
    }
    anns.sort((a, b) => {
      const va = a[sortKey], vb = b[sortKey];
      if (va < vb) return -1 * sortDir;
      if (va > vb) return 1 * sortDir;
      return 0;
    });
    // Track the ids currently on screen (post filter/sort) so "All" selects
    // exactly what's visible, not every annotation that ever existed.
    currentAnnIds = anns.map(a => a.id);
    for (const ann of anns) listEl.appendChild(_rowEl(ann, sample));
    if (typeof getPosNegStrokes === 'function') {
      const strokes = getPosNegStrokes(sample) || { strokes_positive: [], strokes_negative: [] };
      // Group raw strokes by group_id (falling back to each stroke's own id
      // when ungrouped) so several contour pieces from one noodle sweep
      // render as a single list row instead of one row per piece.
      const _groupStrokes = list => {
        const order = [];
        const groups = new Map();
        for (const s of (list || [])) {
          const gid = s.group_id !== undefined ? s.group_id : s.id;
          if (!groups.has(gid)) { groups.set(gid, []); order.push(gid); }
          groups.get(gid).push(s);
        }
        return order.map(gid => groups.get(gid));
      };
      for (const group of _groupStrokes(strokes.strokes_positive)) listEl.appendChild(_strokeRowEl(group, 'positive', sample));
      for (const group of _groupStrokes(strokes.strokes_negative)) listEl.appendChild(_strokeRowEl(group, 'negative', sample));
    }
    summaryEl.textContent = _summaryText(sample);
    _syncBulkRow();
  }

  // Called by boot.js (via draw.js's / annotations_canvas.js's onSelect
  // hooks) whenever the canvas-side selection changes, and also fires back
  // for a selection the list itself triggered (row click → canvas select →
  // onSelect → here), which keeps this as the single place that updates the
  // highlight state instead of duplicating it in every row's click handler.
  function selectAnnotationRow(kind, id) {
    selectedKind = id != null ? (kind || null) : null;
    selectedRowId = id != null ? id : null;
    // Restyle in place (no rebuild) so open dropdowns / focused inputs in a clicked row survive.
    for (const el of listEl.children) {
      if (el.dataset.annId === undefined) continue;
      const sel = id != null && el.dataset.kind === selectedKind && el.dataset.annId === String(id);
      el.style.border = sel ? ROW_BORDER_SELECTED : '1px solid #333';
      el.style.background = sel ? ROW_BG_SELECTED : (el.dataset.kind === 'library' ? '#191919' : '#151515');
    }
    if (id == null) return;
    const rowEl = Array.from(listEl.children).find(el => el.dataset.kind === kind && el.dataset.annId === String(id));
    if (rowEl) rowEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // Up/Down arrows step through the rows (library + positive/negative) and
  // activate each as if clicked, so the canvas follows. Listens on window in
  // capture phase so it runs before Jupyter's cell-command handlers; only
  // active while focus is inside this tab (container is focusable, so row
  // clicks focus it) and not in a text field.
  container.tabIndex = -1;
  container.style.outline = 'none';
  // Buttons that rebuild the list (status, promote, visibility...) destroy the focused element; reclaim focus.
  container.addEventListener('click', () => setTimeout(() => { if (!container.contains(document.activeElement)) container.focus({ preventScroll: true }); }, 0), true);
  window.addEventListener('keydown', e => {
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const t = e.target;
    if (!(t instanceof Element) || !container.contains(t) || t.closest('textarea,select,[contenteditable]') || t === searchInput) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (t !== container && t.matches('input')) container.focus(); // leave row text fields (commits edits via blur)
    const rows = Array.from(listEl.children).filter(el => el.dataset.annId !== undefined);
    if (!rows.length) return;
    const cur = rows.findIndex(el => el.dataset.kind === selectedKind && el.dataset.annId === String(selectedRowId));
    const d = e.key === 'ArrowDown' ? 1 : -1;
    const next = cur < 0 ? (d > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, cur + d));
    if (next !== cur) rows[next].click();
  }, true);

  // Called by boot.js after annotations are created programmatically (e.g.
  // the overlay controls' "Add" button turning temp contours into draft
  // annotations) so the new rows show up already checkmarked, ready for the
  // bulk actions (export/delete/promote) without the user re-selecting them.
  function checkIds(ids) {
    for (const id of (ids || [])) selectedIds.add(id);
    refresh();
  }

  // Called by boot.js after a lasso-select gesture on the canvas (see
  // annotations_canvas.js's onLassoSelect) — replaces the whole checked set
  // with exactly what the lasso just touched, unlike checkIds above (which
  // only adds, used for freshly-created annotations).
  function setCheckedIds(ids) {
    selectedIds = new Set(ids || []);
    refresh();
  }

  return { refresh, onShow: refresh, selectRow: selectAnnotationRow, checkIds, setCheckedIds };
}