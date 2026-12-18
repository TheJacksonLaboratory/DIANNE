/**
 * roi.js
 *
 * Temporary ROI for fast subtile-classifier experiments (server side: dianne_utils.roi / makeSubtileRunFn).
 *   ROI button, 1st click → red frame (drag edges/corners to resize, ✥ handle to move; pans/zooms with the viewer)
 *                2nd click → modal: tile size (µm), input/target mpp, [Compute] [Clear data]
 *   Once computed, "Run ROI subtile" appears: trains + infers on the ROI data only (existing contours/annotations).
 *   While data exists the frame is locked; "Clear data" in the modal unlocks it. Esc closes the modal.
 *
 * Exposes: createRoiTool(opts) → { onSampleChange }
 */
function createRoiTool({ root, viewport, toolbar, BASE_URL, getSample, getMpp, overlayApi, log, settings }) {
  // Limits live in Settings → Experimental (server re-checks and hard-caps them)
  const lim = () => ({ MAX_PX: settings.get('roiMaxPx'), MAX_RESIZED: settings.get('roiMaxResizedPx') });
  const MIN_PX = 32, MIN_TILE_PX = 32, DEF_MPP = 0.25;
  const frames = {};   // sample → {x0,y0,x1,y1} (level-0 px)
  const metas  = {};   // sample → server meta of computed data (absent = none)
  const form   = {};   // sample → last modal values {tile, inMpp, target, targetTouched}
  let editing = false;

  const css = (el, s) => { el.style.cssText = s; return el; };
  const mk = (tag, s, txt) => { const e = css(document.createElement(tag), s || ''); if (txt != null) e.textContent = txt; return e; };
  const fmt = (v, d = 4) => String(+Number(v).toFixed(d));
  const cur = () => getSample();

  // ── toolbar row ──────────────────────────────────────────────────────────
  const row = mk('div', 'display:flex;flex-direction:row;gap:4px;align-items:center;');
  const btnCss = 'background:rgba(255,60,60,0.15);border:1px solid #ff4d4d;color:#ffb3b3;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:12px;line-height:1.4;white-space:nowrap;';
  const roiBtn = mk('button', btnCss, 'ROI');
  roiBtn.dataset.demoId = 'roi-btn';
  const runBtn = mk('button', btnCss + 'display:none;', 'Run ROI subtile');
  runBtn.title = 'Train classifier & run subtile inference on the computed ROI data only';
  row.append(roiBtn, runBtn);
  toolbar.addRow(row);

  // ── frame overlay ─────────────────────────────────────────────────────────
  const frameEl = mk('div', 'position:absolute;display:none;box-sizing:border-box;border:2px solid #ff2020;background:rgba(255,32,32,0.05);pointer-events:none;z-index:9;');
  const label = mk('div', 'position:absolute;left:0;top:-18px;font:11px monospace;color:#ff8080;white-space:nowrap;background:rgba(0,0,0,0.55);padding:0 4px;border-radius:3px;');
  frameEl.appendChild(label);
  root.appendChild(frameEl);

  const HANDLES = [   // [id, css position, cursor]
    ['n', 'left:8px;right:8px;top:-6px;height:10px', 'ns-resize'], ['s', 'left:8px;right:8px;bottom:-6px;height:10px', 'ns-resize'],
    ['w', 'top:8px;bottom:8px;left:-6px;width:10px', 'ew-resize'], ['e', 'top:8px;bottom:8px;right:-6px;width:10px', 'ew-resize'],
    ['nw', 'left:-7px;top:-7px;width:13px;height:13px;background:#ff2020', 'nwse-resize'], ['se', 'right:-7px;bottom:-7px;width:13px;height:13px;background:#ff2020', 'nwse-resize'],
    ['ne', 'right:-7px;top:-7px;width:13px;height:13px;background:#ff2020', 'nesw-resize'], ['sw', 'left:-7px;bottom:-7px;width:13px;height:13px;background:#ff2020', 'nesw-resize'],
    ['move', 'left:50%;top:50%;width:22px;height:22px;margin:-11px 0 0 -11px;background:rgba(255,32,32,0.85);border-radius:50%;color:#fff;font:13px/22px monospace;text-align:center', 'move'],
  ];
  const handleEls = HANDLES.map(([id, pos, cursor]) => {
    const h = mk('div', `position:absolute;${pos};cursor:${cursor};pointer-events:auto;`, id === 'move' ? '✥' : null);
    h.dataset.ivUi = 'true';   // toolbar's pan/draw handlers ignore events on UI elements
    h.addEventListener('wheel', e => {   // …so forward zoom ourselves
      e.preventDefault();
      const r = root.getBoundingClientRect();
      viewport.zoomAt(e.clientX - r.left, e.clientY - r.top, -e.deltaY * 0.001);
    }, { passive: false });
    h.addEventListener('mousedown', e => startDrag(e, id));
    frameEl.appendChild(h);
    return h;
  });

  const on = () => !!settings.get('roiEnabled');
  function locked() { return !!metas[cur()]; }

  function layout() {
    const f = frames[cur()];
    if (!on() || !f || (!editing && !locked())) { frameEl.style.display = 'none'; return; }
    const a = viewport.toScreenSpace(f.x0, f.y0), b = viewport.toScreenSpace(f.x1, f.y1);
    frameEl.style.display = 'block';
    frameEl.style.left = a.x + 'px'; frameEl.style.top = a.y + 'px';
    frameEl.style.width = (b.x - a.x) + 'px'; frameEl.style.height = (b.y - a.y) + 'px';
    const mpp = getMpp() || DEF_MPP;
    label.textContent = `${Math.round(f.x1 - f.x0)}×${Math.round(f.y1 - f.y0)} px (${fmt((f.x1 - f.x0) * mpp, 0)}×${fmt((f.y1 - f.y0) * mpp, 0)} µm)` + (locked() ? ' · data ✓' : '');
    handleEls.forEach(h => { h.style.display = locked() ? 'none' : 'block'; });
  }
  viewport.onChange(layout);

  function startDrag(e, id) {
    if (e.button !== 0 || locked()) return;
    e.preventDefault(); e.stopPropagation();
    const { MAX_PX } = lim();
    const f0 = { ...frames[cur()] }, sx = e.clientX, sy = e.clientY, sc = viewport.getTransform().scale;
    const { width: W, height: H } = viewport.getImageSize();
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const onMove = ev => {
      const dx = (ev.clientX - sx) / sc, dy = (ev.clientY - sy) / sc, f = { ...f0 };
      if (id === 'move') {
        const w = f0.x1 - f0.x0, h = f0.y1 - f0.y0;
        f.x0 = clamp(f0.x0 + dx, 0, W - w); f.y0 = clamp(f0.y0 + dy, 0, H - h); f.x1 = f.x0 + w; f.y1 = f.y0 + h;
      } else {
        if (id.includes('w')) f.x0 = clamp(f0.x0 + dx, Math.max(0, f0.x1 - MAX_PX), f0.x1 - MIN_PX);
        if (id.includes('e')) f.x1 = clamp(f0.x1 + dx, f0.x0 + MIN_PX, Math.min(W, f0.x0 + MAX_PX));
        if (id.includes('n')) f.y0 = clamp(f0.y0 + dy, Math.max(0, f0.y1 - MAX_PX), f0.y1 - MIN_PX);
        if (id.includes('s')) f.y1 = clamp(f0.y1 + dy, f0.y0 + MIN_PX, Math.min(H, f0.y0 + MAX_PX));
      }
      frames[cur()] = f;
      layout();
    };
    const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function defaultFrame() {
    const { MAX_PX } = lim();
    const { width: W, height: H } = viewport.getImageSize();
    const t = viewport.getTransform(), r = root.getBoundingClientRect();
    const c = viewport.toImageSpace(r.width / 2, r.height / 2);
    const w = Math.min(MAX_PX, W, Math.max(MIN_PX, 0.5 * r.width / t.scale)), h = Math.min(MAX_PX, H, Math.max(MIN_PX, 0.5 * r.height / t.scale));
    const x0 = Math.max(0, Math.min(W - w, c.x - w / 2)), y0 = Math.max(0, Math.min(H - h, c.y - h / 2));
    return { x0, y0, x1: x0 + w, y1: y0 + h };
  }

  // ── status / buttons ──────────────────────────────────────────────────────
  function syncButtons() {
    row.style.display = on() ? 'flex' : 'none';
    if (!on()) closeModal();
    const m = metas[cur()];
    runBtn.style.display = m ? '' : 'none';
    roiBtn.style.background = (editing || m) ? 'rgba(255,60,60,0.45)' : 'rgba(255,60,60,0.15)';
    roiBtn.title = m ? 'ROI data computed — open ROI settings / clear data'
      : editing ? 'Click again to set tile size / mpp and compute ROI features' : 'Draw a ROI frame for fast subtile classifier experiments';
    layout();
  }

  function refreshStatus() {
    const s = cur();
    return fetch(BASE_URL + '/roi_status?sample=' + encodeURIComponent(s)).then(r => r.json()).then(res => {
      if (res.meta) { metas[s] = res.meta; const b = res.meta.box; frames[s] = { x0: b[0], y0: b[1], x1: b[2], y1: b[3] }; }
      else delete metas[s];
      if (s === cur()) syncButtons();
    }).catch(() => {});
  }

  // ── modal ─────────────────────────────────────────────────────────────────
  let modal = null;
  function closeModal() { if (modal) { modal.remove(); modal = null; document.removeEventListener('keydown', onKey, true); } }
  function onKey(e) {
    if (e.key === 'Escape' || e.key === 'Esc') { e.preventDefault(); e.stopImmediatePropagation(); closeModal(); }
  }

  // Mirrors dianne_utils.roi.computeROI's checks (server re-validates).
  function derive(f, tile, inMpp, target) {
    const { MAX_RESIZED } = lim();
    const w0 = f.x1 - f.x0, h0 = f.y1 - f.y0;
    const tmin = Math.max(w0, h0) * inMpp / MAX_RESIZED;
    const d = { w0, h0, tmin, err: null };
    if (!(tile > 0 && inMpp > 0 && target > 0)) { d.err = 'Enter positive tile size and mpp values.'; return d; }
    d.rw = Math.round(w0 * inMpp / target); d.rh = Math.round(h0 * inMpp / target);
    d.tp = Math.round(tile);
    d.nc = Math.ceil(d.rw / d.tp); d.nr = Math.ceil(d.rh / d.tp);
    if (target < tmin * 0.999) d.err = `Target mpp is too small: the upscaled ROI would exceed ${MAX_RESIZED} px per side. Minimum for this frame: ${fmt(tmin)}. To reduce target mpp, shrink the frame.`;
    else if (d.tp < MIN_TILE_PX) d.err = `Tile is only ${d.tp} px (min ${MIN_TILE_PX}): increase tile size.`;
    else if (d.tp > Math.min(d.rw, d.rh)) d.err = `Tile (${d.tp} px) is larger than the resized frame (${d.rw}×${d.rh} px): shrink the tile or enlarge the frame.`;
    return d;
  }

  function openModal(errMsg) {
    closeModal();
    const s = cur(), f = frames[s], m = metas[s];
    const inMpp0 = (m && m.in_mpp) || getMpp() || DEF_MPP;
    const st = form[s] = form[s] || { tile: '224', inMpp: fmt(inMpp0), target: fmt(inMpp0), touched: false };
    if (m) Object.assign(st, { tile: String(m.tile_px), inMpp: fmt(m.in_mpp), target: fmt(m.target_mpp), touched: true });

    const ov = css(document.createElement('div'), 'position:fixed;left:0;top:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;z-index:2147483650;background:rgba(0,0,0,0.45);');
    const box = mk('div', 'width:420px;max-width:92%;background:#1b1b1b;color:#eee;padding:16px;border-radius:8px;border:1px solid #ff4d4d;box-shadow:0 6px 20px rgba(0,0,0,0.6);font:13px monospace;');
    box.appendChild(mk('div', 'font-weight:700;color:#ff8080;margin-bottom:8px;', 'ROI subtile data'));
    box.appendChild(mk('div', 'color:#9aa;font-size:11px;margin-bottom:10px;', `Frame: x ${Math.round(f.x0)}–${Math.round(f.x1)}, y ${Math.round(f.y0)}–${Math.round(f.y1)} (${Math.round(f.x1 - f.x0)}×${Math.round(f.y1 - f.y0)} px, level 0)`));
    const inputs = {};
    const field = (key, lab, tip, disabled) => {
      const r = mk('label', 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0;', lab);
      r.title = tip;
      const i = mk('input', 'width:110px;background:#111;color:#eee;border:1px solid #555;border-radius:4px;padding:3px 6px;font:13px monospace;');
      i.type = 'number'; i.step = key === 'tile' ? '1' : '0.05'; i.min = '0'; i.value = st[key]; inputs[key] = i;
      i.addEventListener('input', () => { st[key] = i.value; if (key === 'target') st.touched = true; if (key === 'inMpp' && !st.touched) { st.target = i.value; inputs.target.value = i.value; } update(); });
      i.addEventListener('keydown', e => { if (e.key === 'Enter' && !computeBtn.disabled) computeBtn.click(); });
      r.appendChild(i); box.appendChild(r);
    };
    field('tile', 'Tile size (px)', 'Tile side in pixels at the target mpp (model input is 224 px); subtile = tile / 7');
    field('inMpp', 'Input mpp (µm/px)', 'Pixel size of the full-resolution image');
    field('target', 'Target mpp (µm/px)', 'The frame is resized to this pixel size before tiling / feature extraction');
    const info = mk('div', 'margin:8px 0;font-size:11px;color:#9ab;min-height:30px;');
    const err = mk('div', 'margin:6px 0;font-size:11px;color:#ff7070;white-space:normal;min-height:14px;', errMsg || '');
    box.append(info, err);
    if (m) box.appendChild(mk('div', 'font-size:11px;color:#6f6;margin-bottom:6px;', `Data cached: ${m.n_tiles} tiles (${m.grid[1]}×${m.grid[0]}), tile ${m.tile_px} px (${fmt(m.tile_um, 2)} µm) @ ${fmt(m.target_mpp)} mpp. Re-compute to change; Clear data to move/resize the frame.`));

    const btns = mk('div', 'display:flex;gap:8px;justify-content:flex-end;margin-top:10px;');
    const bcss = 'padding:6px 12px;border-radius:6px;border:1px solid #444;cursor:pointer;font:13px monospace;';
    const closeBtn = mk('button', bcss + 'background:#333;color:#ddd;', 'Close');
    const computeBtn = mk('button', bcss + 'background:#c0392b;color:#fff;', 'Compute');
    if (m) {
      const clr = mk('button', bcss + 'background:#333;color:#ffb3b3;', 'Clear data');
      clr.addEventListener('click', async () => {
        clr.disabled = true;
        await fetch(BASE_URL + '/roi_clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sample: s }) }).catch(() => {});
        delete metas[s]; editing = true; syncButtons(); closeModal(); log('ROI data cleared — frame can be resized/moved.');
      });
      btns.appendChild(clr);
    } else {
      const disc = mk('button', bcss + 'background:#333;color:#ddd;', 'Discard frame');
      disc.addEventListener('click', () => { delete frames[s]; editing = false; syncButtons(); closeModal(); });
      btns.appendChild(disc);
    }
    btns.append(closeBtn, computeBtn);
    box.appendChild(btns); ov.appendChild(box); document.body.appendChild(ov).dataset.ivFloat = '1'; modal = ov;

    function update() {
      const d = derive(f, +st.tile, +st.inMpp, +st.target);
      info.textContent = d.err ? `Min target mpp for this frame: ${fmt(d.tmin)}` :
        `Resized ROI: ${d.rw}×${d.rh} px · tile ${d.tp} px = ${fmt(d.tp * +st.target, 2)} µm · grid ${d.nc}×${d.nr} = ${d.nc * d.nr} tiles · min target mpp ${fmt(d.tmin)}`;
      err.textContent = d.err || '';
      computeBtn.disabled = !!d.err; computeBtn.style.opacity = d.err ? '0.4' : '1';
    }
    update();
    if (errMsg) err.textContent = errMsg;

    closeBtn.addEventListener('click', closeModal);
    ov.addEventListener('mousedown', e => { if (e.target === ov) closeModal(); });
    document.addEventListener('keydown', onKey, true);
    computeBtn.addEventListener('click', async () => {
      const p = { sample: s, box: [f.x0, f.y0, f.x1, f.y1], tile_px: +st.tile, in_mpp: +st.inMpp, target_mpp: +st.target, max_px: lim().MAX_PX, max_resized: lim().MAX_RESIZED };
      closeModal();
      const res = await overlayApi.computeRoi(p);
      await refreshStatus();
      if (res.ok) { log(`ROI data ready: ${res.meta.n_tiles} tiles. Use "Run ROI subtile".`); }
      else if (res.cancelled) log('ROI compute cancelled.');
      else { log('ROI error: ' + (res.error || 'unknown')); openModal(res.error || 'unknown error'); }
    });
  }

  roiBtn.addEventListener('click', () => {
    const s = cur();
    if (!frames[s] && !metas[s]) { frames[s] = defaultFrame(); editing = true; syncButtons(); log('ROI frame: drag edges/corners to resize, ✥ to move; click ROI again to set parameters.'); return; }
    if (!editing && !metas[s]) { editing = true; syncButtons(); return; }
    openModal();
  });
  runBtn.addEventListener('click', () => { if (!runBtn.disabled) overlayApi.runSubtileInference(runBtn, { roi: true }); });

  settings.onChange(k => { if (k === 'roiEnabled' || k === null) syncButtons(); });
  syncButtons();
  refreshStatus();
  return { onSampleChange: () => { editing = !!frames[cur()] && !metas[cur()]; closeModal(); syncButtons(); refreshStatus(); } };
}
