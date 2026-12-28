/**
 * prompt.js — experimental subtile point prompts ("prompt" toolbar button).
 * Click adds a point (holding Alt/Option or Shift: opposite sign), double-click selects, Del removes, Esc deselects.
 * The server-side mask (promptutils.py) is shown as the ordinary inference heatmap.
 */
function createPromptTool({ root, viewport, toolbar, settings, overlayApi, BASE_URL, getSample, log }) {
  const bySample = {};                 // sample -> [{x, y, neg}] in image px
  const HIT_PX = 10;
  let sign = false, selected = null;   // sign: true = adding negative points
  let shown = null;                    // heatmap array we put on screen (to never clear someone else's)
  let busy = false, dirty = false, lastAdded = null, available = false;

  const points = () => bySample[getSample()] || (bySample[getSample()] = []);
  const enabled = () => !!settings.get('enablePromptSubtiles');

  // ── point markers ──────────────────────────────────────────────────────────
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;z-index:3;';
  root.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!enabled()) return;
    for (const p of points()) {
      const s = viewport.toScreenSpace(p.x, p.y);
      ctx.save();
      if (p === selected) { ctx.shadowColor = '#ffe000'; ctx.shadowBlur = 18; }
      ctx.fillStyle = p.neg ? '#ff3030' : '#20d060';
      ctx.strokeStyle = p === selected ? '#ffe000' : '#fff';
      ctx.lineWidth = p === selected ? 4 : 2;
      ctx.beginPath(); ctx.arc(s.x, s.y, 7, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
      ctx.shadowBlur = 0; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(s.x - 4, s.y); ctx.lineTo(s.x + 4, s.y);
      if (!p.neg) { ctx.moveTo(s.x, s.y - 4); ctx.lineTo(s.x, s.y + 4); }
      ctx.stroke(); ctx.restore();
    }
  }
  new ResizeObserver(() => { canvas.width = root.clientWidth; canvas.height = root.clientHeight; draw(); }).observe(root);
  viewport.onChange(draw);

  // ── sub-rows ───────────────────────────────────────────────────────────────
  const box = document.createElement('div');
  box.style.cssText = 'display:none;flex-direction:column;gap:4px;color:#ddd;font-size:11px;';
  const rows = [0, 1, 2].map(() => {
    const r = box.appendChild(document.createElement('div'));
    r.style.cssText = 'display:flex;gap:6px;align-items:center;white-space:nowrap;';
    return r;
  });
  const css = 'background:rgba(255,255,255,0.08);border:1px solid #888;color:#eee;border-radius:4px;';
  function button(text, title, onClick) {
    const b = rows[0].appendChild(document.createElement('button'));
    b.textContent = text; b.title = title; b.style.cssText = css + 'padding:2px 8px;cursor:pointer;';
    b.addEventListener('click', onClick);
    return b;
  }
  function field(row, label, el, title) {
    const l = rows[row].appendChild(document.createElement('label'));
    l.title = title; l.style.cssText = 'display:flex;gap:3px;align-items:center;';
    l.append(label, el);
    el.addEventListener('change', update);
    return el;
  }
  function number(value, min, max, step) {
    const i = document.createElement('input');
    Object.assign(i, { type: 'number', value, min, max, step });
    i.style.cssText = css + 'width:52px;';
    return i;
  }
  const posBtn = button('+ point', 'Add positive (include) points; holding Alt/Option or Shift adds the opposite', () => setSign(false));
  const negBtn = button('− point', 'Add negative (exclude) points', () => setSign(true));
  button('✕', 'Remove all prompt points of this sample', () => { points().length = 0; selected = null; draw(); update(); });
  const alpha = field(1, 'alpha', number(0.1, 0.01, 0.99, 0.01), 'Restart probability: higher = more local');
  const maxFrac = field(1, 'max_frac', number(0.25, 0.01, 1, 0.01), 'Largest region, as a fraction of all subtiles');
  const conn = document.createElement('input');
  conn.type = 'checkbox'; conn.checked = true;
  field(2, 'connected', conn, 'Keep only the blobs under the positive points');
  const scale = document.createElement('select');
  for (const v of [1, 2, 4, 8]) scale.add(new Option(v, v, v === 2, v === 2));
  scale.style.cssText = css + 'background:#222;';
  field(2, 'SCALE', scale, 'Mask pixels per subtile: higher = smoother borders, slower');
  function setSign(neg) { sign = neg; paintSign(neg); }
  function paintSign(neg) {   // highlight the sign a click would add right now
    posBtn.style.background = neg ? 'transparent' : 'rgba(32,208,96,0.45)';
    negBtn.style.background = neg ? 'rgba(255,48,48,0.45)' : 'transparent';
  }
  setSign(false);
  function onAlt(e) {         // held Alt/Option temporarily reverses the sign
    if (e.key !== 'Alt' || toolbar.getActiveTool() !== 'prompt') return;
    e.preventDefault();       // keeps Alt release from focusing the browser menu
    paintSign(sign !== (e.type === 'keydown'));
  }
  window.addEventListener('keydown', onAlt);
  window.addEventListener('keyup', onAlt);
  window.addEventListener('blur', () => paintSign(sign));   // Alt+Tab never delivers the keyup

  // ── mask request (one in flight; the latest state wins) ────────────────────
  function clearShown() {
    if (shown && overlayApi.getPredPoints() === shown) { overlayApi.clearContours(); window.ivSetOverlayPoints([]); }
    shown = null;
  }
  async function update() {
    if (busy) { dirty = true; return; }
    const sample = getSample(), pts = points();
    const xy = neg => pts.filter(p => p.neg === neg).map(p => [p.x, p.y]);
    if (!available || !xy(false).length) { clearShown(); return; }   // negatives alone do nothing
    busy = true; dirty = false;
    const added = lastAdded; lastAdded = null;
    box.style.cursor = 'progress';
    try {
      const r = await (await fetch(BASE_URL + '/prompt_mask', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sample, points: xy(false), neg_points: xy(true), alpha: Number(alpha.value),
                               max_frac: Number(maxFrac.value), connected: conn.checked, scale: Number(scale.value) }) })).json();
      if (sample !== getSample() || dirty) { /* stale result: recomputed below */ }
      else if (!r.ok) {
        log('Prompt: ' + r.error);
        if (added && r.error.startsWith('No tissue') && pts.includes(added)) { pts.splice(pts.indexOf(added), 1); draw(); }
      } else {
        shown = r.xi.map((x, i) => ({ xi: x, yi: r.yi[i], pi: r.pi[i] }));
        overlayApi.clearContours();
        window.ivSetOverlayPoints(shown, { delta: r.delta });
        if (!shown.length) log('Prompt: empty selection (try connected off, or a lower alpha)');
      }
    } catch (err) {
      log('Prompt request failed: ' + err);
    } finally {
      busy = false; box.style.cursor = '';
      if (dirty) update();
    }
  }

  // ── interaction ────────────────────────────────────────────────────────────
  function hit(vpX, vpY) {
    return points().find(p => { const s = viewport.toScreenSpace(p.x, p.y); return Math.hypot(s.x - vpX, s.y - vpY) <= HIT_PX; });
  }
  function onClick(vpX, vpY, reverse) {
    if (hit(vpX, vpY)) return;          // also keeps a double-click from stacking points
    const p = viewport.toImageSpace(vpX, vpY), img = viewport.getImageSize();
    if (p.x < 0 || p.y < 0 || p.x >= img.width || p.y >= img.height) return;
    lastAdded = { x: p.x, y: p.y, neg: sign !== reverse };
    points().push(lastAdded);
    selected = null; draw(); update();
  }
  root.addEventListener('dblclick', e => {
    if (toolbar.getActiveTool() !== 'prompt' || (e.target.closest && e.target.closest('[data-iv-ui="true"]'))) return;
    const r = root.getBoundingClientRect();
    selected = hit(e.clientX - r.left, e.clientY - r.top) || null;
    draw();
    e.stopImmediatePropagation();
  }, true);
  window.addEventListener('keydown', e => {
    const tag = document.activeElement && document.activeElement.tagName;
    if (!selected || tag === 'TEXTAREA' || (tag === 'INPUT' && document.activeElement.type !== 'checkbox')) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { points().splice(points().indexOf(selected), 1); update(); }
    else if (e.key !== 'Escape') return;
    selected = null; draw();
    e.preventDefault(); e.stopImmediatePropagation();
  }, true);

  // ── availability / tool switching ──────────────────────────────────────────
  async function check() {
    const sample = getSample();
    available = false;   // the button keeps its state until the answer, so the tool stays selected across samples
    if (!enabled()) return;
    let r;
    try { r = await (await fetch(BASE_URL + '/prompt_status?sample=' + encodeURIComponent(sample))).json(); }
    catch (err) { r = { ok: false, error: String(err) }; }
    if (sample !== getSample()) return;
    available = !!r.ok;
    toolbar.setPromptAvailable(available, r.error);
    if (!available) log('Prompts unavailable for ' + sample + ': ' + r.error);
    else if (toolbar.getActiveTool() === 'prompt') update();
  }
  function onSampleChange() { selected = null; shown = null; lastAdded = null; draw(); check(); }
  function syncEnabled() { toolbar.setPromptVisible(enabled()); if (!enabled()) { selected = null; clearShown(); } draw(); check(); }

  toolbar.setPromptHooks({ row: box, onClick, onTool: name => {
    box.style.display = name === 'prompt' ? 'flex' : 'none';
    if (name !== 'prompt') { selected = null; draw(); }
    else if (!shown || overlayApi.getPredPoints() !== shown) update();
  } });
  settings.onChange(k => { if (k === null || k === 'enablePromptSubtiles') syncEnabled(); });
  toolbar.setPromptAvailable(false, 'checking prompt data…');
  syncEnabled();

  return { onSampleChange };
}
