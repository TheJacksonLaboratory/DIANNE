/**
 * sample_ribbon.js
 *
 * Builds and manages the left-hand sample thumbnail ribbon, including:
 *   - per-sample thumbnail cards with lazy loading
 *   - viewport-rectangle overlay canvases on thumbnails
 *   - hover tooltip showing SAMPLE_METADATA (if provided)
 *   - click-to-switch and click-inside-thumb-to-pan behavior
 *
 * Exposes:
 *   createSampleRibbon({
 *     samplesRibbon, root, viewport,
 *     SAMPLES, SAMPLE_META, SAMPLE_XENIUM_META, SAMPLE_CELLS_META,
 *     SAMPLE_MAPPING, SAMPLE_METADATA, KOMP_SAMPLES,
 *     BASE_URL,
 *     ACTIVE_SAMPLE_REF,
 *     setActiveSampleFn,
 *   })
 *   → { buildSampleRibbon, updateThumbOverlays }
 */
function createSampleRibbon({
  samplesRibbon, root, viewport,
  SAMPLES, SAMPLE_META, SAMPLE_XENIUM_META, SAMPLE_CELLS_META,
  SAMPLE_MAPPING, SAMPLE_METADATA, KOMP_SAMPLES = [],
  BASE_URL,
  ACTIVE_SAMPLE_REF,
  setActiveSampleFn,
  getAnnotationsForMinimap,  // optional: (sampleName) => [{rings, area}] visible library annotations (§10)
}) {
  // per-sample thumbnail overlay canvases (keyed by sample name)
  const thumbCanvases = {};  // top layer: current-viewport rect, active sample only, redrawn per pan/zoom frame
  const annotCanvases = {};  // layer below: library-annotation preview, all samples, redrawn infrequently
  const annotBadges = {};  // §3: dirty/count badge elements, keyed by sample name

  function updateAnnotationBadges(getInfoFn) {
    if (typeof getInfoFn !== 'function') return;
    for (const [sampleName, el] of Object.entries(annotBadges)) {
      const info = getInfoFn(sampleName) || {};
      const count = info.count || 0;
      if (!count && !info.dirty) { el.style.display = 'none'; continue; }
      el.style.display = 'inline-block';
      el.textContent = (info.dirty ? '● ' : '') + count;
      el.title = (info.dirty ? 'Unsaved changes — ' : '') + count + ' annotation(s)';
    }
  }

  // ── Layout / display constants ────────────────────────────────────────────
  const TOOLTIP_MAX_LABEL_CHARS = 25;  // max chars for key/value in sample hover tooltip
  const TOOLTIP_MAX_ROWS        = 20;   // max metadata rows shown in the hover tooltip before truncating

  // ── Tooltip for sample metadata ────────────────────────────────────────────
  const _hasAnyMeta = SAMPLES.some(s => {
    const m = SAMPLE_METADATA[s];
    return m && Object.keys(m).length > 0;
  });

  let _tooltip = null;
  if (_hasAnyMeta) {
    _tooltip = document.createElement('div');
    _tooltip.style.cssText = [
      'position:fixed', 'pointer-events:none', 'display:none', 'z-index:2147483648',
      'background:rgba(0,0,0,0.85)', 'color:#ddd', 'font:11px monospace',
      'border:1px solid #444', 'border-radius:6px', 'padding:6px 8px',
      'box-shadow:0 4px 12px rgba(0,0,0,0.7)',
    ].join(';');
    document.body.appendChild(_tooltip).dataset.ivFloat = '1';
  }

  function _truncate(str, max) {
    const s = String(str);
    return s.length > max ? s.slice(0, max) + '\u2026' : s;
  }

  function _buildTooltipContent(sampleName) {
    const meta = SAMPLE_METADATA[sampleName];
    if (!meta || !Object.keys(meta).length) return '';
    const _allEntries = Object.entries(meta);
    const _capped = _allEntries.length > TOOLTIP_MAX_ROWS;
    const entries = _capped ? _allEntries.slice(0, TOOLTIP_MAX_ROWS) : _allEntries;
    const rows = entries.map(([k, v]) =>
      `<tr>
        <td style="color:#888;padding:1px 8px 1px 0;white-space:nowrap;font-weight:bold;" title="${_escapeHtml(k)}">${_escapeHtml(_truncate(k, TOOLTIP_MAX_LABEL_CHARS))}</td>
        <td style="color:#eee;padding:1px 0;word-break:break-all;" title="${_escapeHtml(v)}">${_escapeHtml(_truncate(String(v), TOOLTIP_MAX_LABEL_CHARS))}</td>
      </tr>`
    ).join('');
    const moreRow = _capped
      ? `<tr><td colspan="2" style="color:#666;padding:2px 0 0;font-style:italic;">… ${_allEntries.length - TOOLTIP_MAX_ROWS} more</td></tr>`
      : '';
    return `<table style="border-collapse:collapse;min-width:160px;">${rows}${moreRow}</table>`;
  }

  // ── Coord helpers for thumbnail viewport rect ──────────────────────────────
  function _imgToThumbPx(imgX, imgY, sampleMeta, thumbLevel, containerW) {
    const THUMB_SIZE = 256;
    const lMeta = sampleMeta.levels[thumbLevel];
    const l0    = sampleMeta.levels[0];
    const ts    = Math.min(THUMB_SIZE / lMeta.width, THUMB_SIZE / lMeta.height);
    const newW  = Math.round(lMeta.width  * ts);
    const newH  = Math.round(lMeta.height * ts);
    const offX  = Math.floor((THUMB_SIZE - newW) / 2);
    const offY  = Math.floor((THUMB_SIZE - newH) / 2);
    const lvlX  = imgX * lMeta.width  / l0.width;
    const lvlY  = imgY * lMeta.height / l0.height;
    return {
      x: (lvlX * ts + offX) * containerW / THUMB_SIZE,
      y: (lvlY * ts + offY) * containerW / THUMB_SIZE,
    };
  }

  function _thumbImageArea(sampleMeta, thumbLevel, containerW) {
    const THUMB_SIZE = 256;
    const lMeta = sampleMeta.levels[thumbLevel];
    const ts    = Math.min(THUMB_SIZE / lMeta.width, THUMB_SIZE / lMeta.height);
    const newW  = Math.round(lMeta.width  * ts);
    const newH  = Math.round(lMeta.height * ts);
    const offX  = Math.floor((THUMB_SIZE - newW) / 2);
    const offY  = Math.floor((THUMB_SIZE - newH) / 2);
    return {
      x0: offX * containerW / THUMB_SIZE,
      y0: offY * containerW / THUMB_SIZE,
      x1: (offX + newW) * containerW / THUMB_SIZE,
      y1: (offY + newH) * containerW / THUMB_SIZE,
    };
  }

  // Rect overlay (thumbCanvases): the current-viewport indicator, redrawn on
  // every pan/zoom (viewport.onChange) — cheap since only the active
  // sample's canvas is ever (re)drawn, others are just cleared.
  function updateThumbOverlays() {
    for (const [sampleName, canvas] of Object.entries(thumbCanvases)) {
      const ctx2 = canvas.getContext('2d');
      ctx2.clearRect(0, 0, canvas.width, canvas.height);
      if (sampleName !== ACTIVE_SAMPLE_REF()) continue;

      const m = SAMPLE_META[sampleName];
      const thumbLevel = Math.max(0, Number(m.n_levels) - 1);
      const containerW = canvas.width;
      const area = _thumbImageArea(m, thumbLevel, containerW);

      const vpW = root.clientWidth;
      const vpH = root.clientHeight;
      const tl  = viewport.toImageSpace(0, 0);
      const br  = viewport.toImageSpace(vpW, vpH);

      const p0 = _imgToThumbPx(tl.x, tl.y, m, thumbLevel, containerW);
      const p1 = _imgToThumbPx(br.x, br.y, m, thumbLevel, containerW);

      const cx0 = Math.max(p0.x, area.x0);
      const cy0 = Math.max(p0.y, area.y0);
      const cx1 = Math.min(p1.x, area.x1);
      const cy1 = Math.min(p1.y, area.y1);
      if (cx0 >= cx1 || cy0 >= cy1) continue;

      ctx2.save();
      ctx2.beginPath();
      ctx2.rect(area.x0, area.y0, area.x1 - area.x0, area.y1 - area.y0);
      ctx2.clip();
      ctx2.strokeStyle = 'rgba(255,55,55,0.92)';
      ctx2.lineWidth = 1.5;
      ctx2.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
      ctx2.restore();
    }
  }

  // §10: library-annotation preview (annotCanvases, a separate layer under
  // the rect canvas): small ones as dots, large ones as simplified outlines,
  // thresholded by screen-space size at minimap scale. Drawn for EVERY
  // sample, not just the active one — but kept on its own canvas and its own
  // (infrequent) refresh path so it never has to redraw on every pan/zoom
  // frame like the rect overlay does.
  function _drawAnnotationPreview(sampleName) {
    const canvas = annotCanvases[sampleName];
    if (!canvas) return;
    const ctx2 = canvas.getContext('2d');
    ctx2.clearRect(0, 0, canvas.width, canvas.height);
    if (typeof getAnnotationsForMinimap !== 'function') return;

    const m = SAMPLE_META[sampleName];
    const thumbLevel = Math.max(0, Number(m.n_levels) - 1);
    const containerW = canvas.width;
    const area = _thumbImageArea(m, thumbLevel, containerW);
    const DOT_THRESHOLD_PX = 5;  // outline vs dot cutoff, in minimap px

    ctx2.save();
    ctx2.beginPath();
    ctx2.rect(area.x0, area.y0, area.x1 - area.x0, area.y1 - area.y0);
    ctx2.clip();
    for (const ann of getAnnotationsForMinimap(sampleName)) {
      if (!ann.rings || !ann.rings[0] || !ann.rings[0].length) continue;
      const pts = ann.rings[0].map(p => _imgToThumbPx(p.x, p.y, m, thumbLevel, containerW));
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (const p of pts) { if (p.x < minx) minx = p.x; if (p.x > maxx) maxx = p.x; if (p.y < miny) miny = p.y; if (p.y > maxy) maxy = p.y; }
      const w = maxx - minx, h = maxy - miny;
      ctx2.fillStyle = 'rgba(83,217,255,0.9)';
      ctx2.strokeStyle = 'rgba(83,217,255,0.9)';
      if (Math.max(w, h) < DOT_THRESHOLD_PX) {
        ctx2.beginPath();
        ctx2.arc((minx + maxx) / 2, (miny + maxy) / 2, 1.5, 0, Math.PI * 2);
        ctx2.fill();
      } else {
        ctx2.lineWidth = 1;
        ctx2.beginPath();
        ctx2.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx2.lineTo(pts[i].x, pts[i].y);
        ctx2.closePath();
        ctx2.stroke();
      }
    }
    ctx2.restore();
  }

  function redrawAnnotationPreviews() {
    for (const sampleName of Object.keys(annotCanvases)) _drawAnnotationPreview(sampleName);
  }

  // Force every thumbnail's canvases to match their current on-screen size
  // and redraw both layers, bypassing ResizeObserver. Call this right after
  // toggling the ribbon's visibility/width (e.g. on a tab switch) — a
  // display:none → visible transition doesn't always get picked up by
  // ResizeObserver in time for the next paint, which otherwise leaves the
  // rect/annotation overlays stale (wrong size or just not drawn) until some
  // later event (like switching tabs again) happens to trigger a resize.
  function forceResizeAll() {
    for (const [sampleName, canvas] of Object.entries(thumbCanvases)) {
      const wrap = canvas.parentElement;
      if (!wrap) continue;
      const w = wrap.clientWidth;
      if (w <= 0) continue;
      const annotCanvas = annotCanvases[sampleName];
      if (canvas.width !== w || canvas.height !== w) { canvas.width = w; canvas.height = w; }
      if (annotCanvas && (annotCanvas.width !== w || annotCanvas.height !== w)) { annotCanvas.width = w; annotCanvas.height = w; }
    }
    updateThumbOverlays();
    redrawAnnotationPreviews();
  }

  // SenNet provenance tree modal (dark mode); graph + provgraph assets come from the server's /sennet_graph
  async function _showSennetTree(id, route = '/sennet_graph', label = 'SenNet') {
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483651;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center';
    const box = document.createElement('div');
    box.style.cssText = 'position:relative;width:95%;max-height:95%;overflow:auto;background:#1b1d21;color:#e4e6ea;border-radius:8px;padding:12px;font:13px monospace;box-shadow:0 6px 20px rgba(0,0,0,0.6)';
    const x = document.createElement('button');
    x.type = 'button'; x.textContent = '\u00d7';
    x.style.cssText = 'position:absolute;top:4px;right:8px;z-index:20;border:0;background:none;color:#e4e6ea;font-size:22px;cursor:pointer';
    const body = document.createElement('div');
    body.textContent = 'Loading ' + label + ' provenance for ' + id + '\u2026';
    box.append(x, body); ov.appendChild(box); document.body.appendChild(ov).dataset.ivFloat = '1';
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); } };   // Esc ignored: close only via × / backdrop
    x.onclick = close; ov.onclick = e => { if (e.target === ov) close(); };
    document.addEventListener('keydown', onKey, true);
    try {
      const r = await fetch(BASE_URL + route + '?id=' + encodeURIComponent(id));
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      if (!window.provGraph) {
        const st = document.createElement('style'); st.textContent = d.css; document.head.appendChild(st);
        const sc = document.createElement('script'); sc.textContent = d.js; document.head.appendChild(sc);
      }
      if (!ov.isConnected) return;
      body.textContent = '';
      window.provGraph(body, Object.assign({}, d.data, { mode: 'tree', height: 900, dark: true, base: BASE_URL, mpp: (SAMPLE_META[ACTIVE_SAMPLE_REF()] || {}).mpp || (typeof MPP !== 'undefined' ? MPP : null) }));
    } catch (err) { body.textContent = 'Could not load ' + label + ' graph: ' + err.message; }
  }

  function buildSampleRibbon() {
    samplesRibbon.innerHTML = '';
    let thumbObserver = null;
    if ('IntersectionObserver' in window) {
      thumbObserver = new IntersectionObserver((entries, observer) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const wrap = entry.target;
          const img = wrap.querySelector('img[data-thumb-src]');
          if (!img || img.dataset.thumbLoaded === '1') {
            observer.unobserve(wrap);
            continue;
          }
          img.src = img.dataset.thumbSrc;
          img.dataset.thumbLoaded = '1';
          observer.unobserve(wrap);
        }
      }, {
        root: samplesRibbon,
        rootMargin: '120px 0px',
        threshold: 0.01,
      });
    }

    const legend = document.createElement('div');
    legend.style.cssText = [
      'display:flex', 'gap:6px', 'align-items:center', 'flex-wrap:wrap',
      'padding:2px 0 6px 0', 'border-bottom:1px solid #2f2f2f',
      'margin-bottom:2px',
    ].join(';');
    samplesRibbon.appendChild(legend);

    function _buildCard(sampleName) {
      const hasXe = !!(SAMPLE_XENIUM_META[sampleName] || SAMPLE_CELLS_META[sampleName]);
      const card = document.createElement('button');
      card.dataset.sampleCard = 'true';
      card.dataset.sampleName = sampleName;
      card.type = 'button';
      card.style.cssText = [
        'width:100%', 'text-align:left', 'cursor:pointer',
        'border:1px solid #4a4a4a', 'border-radius:6px',
        'background:#1d1d1d', 'color:#e6e6e6', 'padding:6px',
        'display:flex', 'flex-direction:column', 'gap:6px',
      ].join(';');

      const thumbWrap = document.createElement('div');
      thumbWrap.style.cssText = [
        'width:100%', 'aspect-ratio:1/1', 'overflow:hidden',
        'position:relative', 'border-radius:4px', 'background:#0f0f0f',
        'border:1px solid #303030',
      ].join(';');
      const m = SAMPLE_META[sampleName];
      console.log(`Sample ${sampleName} has ${m.n_levels} levels`);
      const thumbLevel = Math.max(0, Number(m.n_levels) - 1);
      console.log(`Using thumbnail level ${thumbLevel} for sample ${sampleName}`);
      const img = document.createElement('img');
      img.alt = sampleName;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;object-position:center center;display:block;';
      img.dataset.thumbSrc = BASE_URL + '/thumb?sample=' + encodeURIComponent(sampleName)
        + '&level=' + thumbLevel + '&size=256';
      img.dataset.thumbLoaded = '0';
      if (!thumbObserver) {
        img.src = img.dataset.thumbSrc;
        img.dataset.thumbLoaded = '1';
      }
      thumbWrap.appendChild(img);
      if (thumbObserver) thumbObserver.observe(thumbWrap);

      // Overlay canvas for the library-annotation preview (all samples; sits
      // below the viewport-rect canvas so each can be redrawn independently).
      const annotCanvas = document.createElement('canvas');
      annotCanvas.width  = 1;
      annotCanvas.height = 1;
      annotCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1;';
      thumbWrap.appendChild(annotCanvas);
      annotCanvases[sampleName] = annotCanvas;

      // Overlay canvas for the current-viewport rectangle (active sample only)
      const thumbCanvas = document.createElement('canvas');
      thumbCanvas.width  = 1;
      thumbCanvas.height = 1;
      thumbCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;';
      thumbWrap.appendChild(thumbCanvas);

      const resizeThumbCanvas = () => {
        const w = thumbWrap.clientWidth;
        if (w > 0 && (thumbCanvas.width !== w || thumbCanvas.height !== w)) {
          thumbCanvas.width  = w;
          thumbCanvas.height = w;
          annotCanvas.width  = w;
          annotCanvas.height = w;
          updateThumbOverlays();
          _drawAnnotationPreview(sampleName);
        }
      };
      new ResizeObserver(resizeThumbCanvas).observe(thumbWrap);
      thumbCanvases[sampleName] = thumbCanvas;

      const label = document.createElement('div');
      label.textContent = sampleName;
      label.style.cssText = [
        'font:12px monospace', 'line-height:1.3',
        'white-space:nowrap', 'overflow:hidden', 'text-overflow:ellipsis',
      ].join(';');

      if (SAMPLE_MAPPING[sampleName]) {
        const sublabel = document.createElement('div');
        sublabel.textContent = '(' + SAMPLE_MAPPING[sampleName] + ')';
        sublabel.style.cssText = [
          'font:11px monospace', 'line-height:1.3', 'color:#aaa',
          'white-space:nowrap', 'overflow:hidden', 'text-overflow:ellipsis',
        ].join(';');
        label.appendChild(sublabel);
      }

      const badge = document.createElement('div');
      badge.textContent = hasXe ? 'XE' : 'HE';
      badge.title = hasXe ? 'Xenium overlays available' : 'H&E image only';
      badge.style.cssText = [
        'font:10px monospace', 'align-self:flex-start', 'flex:none',
        'width:fit-content', 'white-space:nowrap',
        'padding:1px 6px', 'border-radius:999px',
        'border:1px solid ' + (hasXe ? '#1f7a3a' : '#555'),
        'color:' + (hasXe ? '#8cffb1' : '#bdbdbd'),
        'background:' + (hasXe ? 'rgba(31,122,58,0.2)' : 'rgba(80,80,80,0.25)'),
      ].join(';');

    // format + storage badges, right-aligned on the same row as the HE/XE badge
    const _mkPill = (txt, title, framed = true) => {
    const b = document.createElement('div');
    b.textContent = txt; b.title = title;
    b.style.cssText = 'flex:none;white-space:nowrap;line-height:1;' + (framed
        ? 'font:10px monospace;padding:1px 6px;border-radius:999px;border:1px solid #3a5a8a;color:#a8c8ff;background:rgba(58,90,138,0.2)'
        : 'font-size:12px;padding:0 1px');
    return b;
    };

    const badgeRow = document.createElement('div');
    badgeRow.style.cssText = 'display:flex;align-items:center;gap:3px;width:100%;';
    badge.style.marginRight = 'auto';
    badgeRow.appendChild(badge);

    const sennetId = (SAMPLE_METADATA[sampleName] || {}).sennet_id;
    if (sennetId) {
      const sb = _mkPill('S', 'SenNet provenance tree: ' + sennetId);
      sb.style.cursor = 'pointer';
      sb.addEventListener('click', e => { e.stopPropagation(); _showSennetTree(String(sennetId)); });
      badgeRow.appendChild(sb);
    }
    if (KOMP_SAMPLES.includes(sampleName)) {
      const kb = _mkPill('P', 'Provenance tree: ' + sampleName);
      kb.style.cursor = 'pointer';
      kb.addEventListener('click', e => { e.stopPropagation(); _showSennetTree(sampleName, '/komp_graph', 'KOMP'); });
      badgeRow.appendChild(kb);
    }
    if (m.format) badgeRow.appendChild(_mkPill(m.format, 'Image format: ' + m.format));
    if (m.storage) {
    const cloud = m.storage === 'cloud';
    badgeRow.appendChild(_mkPill(
        cloud ? '\u2601\uFE0F' : '\uD83D\uDCBD',
        cloud ? 'Remote storage (DICOMweb / HTTP / S3)' : 'Local / mounted disk',
        false
    ));
    }

      card.appendChild(thumbWrap);
      card.appendChild(label);
      card.appendChild(badgeRow);

      // §3: dirty/annotation-count indicator (updated via updateAnnotationBadges)
      const annotBadge = document.createElement('div');
      annotBadge.dataset.annotBadge = sampleName;
      annotBadge.style.cssText = [
        'font:10px monospace', 'align-self:flex-start', 'flex:none',
        'width:fit-content', 'white-space:nowrap', 'display:none',
        'padding:1px 6px', 'border-radius:999px',
        'border:1px solid #ffb020', 'color:#ffd27a',
        'background:rgba(255,176,32,0.15)',
      ].join(';');
      card.appendChild(annotBadge);
      annotBadges[sampleName] = annotBadge;

      // ── Hover tooltip (only when this sample has metadata) ─────────────────
      const sampleMeta = SAMPLE_METADATA[sampleName];
      const hasMeta = sampleMeta && Object.keys(sampleMeta).length > 0;
      if (_tooltip && hasMeta) {
        const tooltipContent = _buildTooltipContent(sampleName);
        card.addEventListener('mouseenter', () => {
          _tooltip.innerHTML = tooltipContent;
          _tooltip.style.display = 'block';
        });
        card.addEventListener('mousemove', e => {
          const MARGIN = 12;
          let tx = e.clientX + MARGIN;
          let ty = e.clientY + MARGIN;
          // Keep tooltip on-screen
          const tw = _tooltip.offsetWidth  || 200;
          const th = _tooltip.offsetHeight || 100;
          if (tx + tw > window.innerWidth)  tx = e.clientX - tw - MARGIN;
          if (ty + th > window.innerHeight) ty = e.clientY - th - MARGIN;
          _tooltip.style.left = tx + 'px';
          _tooltip.style.top  = ty + 'px';
        });
        card.addEventListener('mouseleave', () => {
          _tooltip.style.display = 'none';
        });
      }

      // ── Click handler ──────────────────────────────────────────────────────
      card.addEventListener('click', e => {
        const thumbRect = thumbWrap.getBoundingClientRect();
        const inThumb = (e.clientX >= thumbRect.left && e.clientX <= thumbRect.right &&
                         e.clientY >= thumbRect.top  && e.clientY <= thumbRect.bottom);

        const wasSampleAlreadyActive = (sampleName === ACTIVE_SAMPLE_REF());
        setActiveSampleFn(sampleName);

        if (inThumb && wasSampleAlreadyActive) {
          const clickX = e.clientX - thumbRect.left;
          const clickY = e.clientY - thumbRect.top;
          const containerW = thumbRect.width;
          const THUMB_SIZE = 256;
          const lMeta = m.levels[thumbLevel];
          const l0    = m.levels[0];
          const ts    = Math.min(THUMB_SIZE / lMeta.width, THUMB_SIZE / lMeta.height);
          const newW  = Math.round(lMeta.width  * ts);
          const newH  = Math.round(lMeta.height * ts);
          const offX  = Math.floor((THUMB_SIZE - newW) / 2);
          const offY  = Math.floor((THUMB_SIZE - newH) / 2);
          const jpegX = clickX * THUMB_SIZE / containerW;
          const jpegY = clickY * THUMB_SIZE / containerW;
          const lvlX  = (jpegX - offX) / ts;
          const lvlY  = (jpegY - offY) / ts;
          const imgX  = Math.max(0, Math.min(l0.width,  lvlX * l0.width  / lMeta.width));
          const imgY  = Math.max(0, Math.min(l0.height, lvlY * l0.height / lMeta.height));

          const t   = viewport.getTransform();
          const vpW = root.clientWidth;
          const vpH = root.clientHeight;
          const newOx = vpW / 2 - imgX * t.scale;
          const newOy = vpH / 2 - imgY * t.scale;
          viewport.panBy(newOx - t.ox, newOy - t.oy);
        }
      });

      return card;
    }
    _buildCardFn = _buildCard;
    for (const sampleName of SAMPLES)
      samplesRibbon.appendChild(SAMPLE_META[sampleName] ? _buildCard(sampleName) : _placeholderCard(sampleName));
    setActiveSampleFn(ACTIVE_SAMPLE_REF());
  }

  // ── Lazy samples: hourglass card until the server finishes connecting ──────
  let _buildCardFn = null;
  function _placeholderCard(sampleName, error) {
    const card = document.createElement('div');
    card.dataset.sampleCard = 'true';
    card.dataset.sampleName = sampleName;
    card.title = error ? 'Failed to open: ' + error : 'Connecting\u2026';
    card.style.cssText = [
      'width:100%', 'box-sizing:border-box', 'border:1px solid ' + (error ? '#7a1f1f' : '#4a4a4a'), 'border-radius:6px',
      'background:#1d1d1d', 'color:#e6e6e6', 'padding:6px', 'display:flex', 'flex-direction:column', 'gap:6px',
      'cursor:' + (error ? 'not-allowed' : 'progress'), 'opacity:0.7',
    ].join(';');
    const icon = document.createElement('div');
    icon.textContent = error ? '\u26A0' : '\u231B';
    icon.style.cssText = 'width:100%;aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;font-size:32px;'
      + 'border-radius:4px;background:#0f0f0f;border:1px solid #303030;' + (error ? 'color:#ff8c8c;' : '');
    const label = document.createElement('div');
    label.textContent = sampleName;
    label.style.cssText = 'font:12px monospace;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    card.appendChild(icon);
    card.appendChild(label);
    return card;
  }
  function _swapCard(sampleName, make) {
    const old = samplesRibbon.querySelector('[data-sample-card][data-sample-name="' + CSS.escape(sampleName) + '"]');
    if (!old) return;
    const card = make();
    card.style.display = old.style.display;   // keep the metadata-panel filter state
    old.replaceWith(card);
  }
  /** SAMPLE_META[sampleName] (+ xenium/cells meta) is now filled in: swap the placeholder for the full card. */
  function markSampleReady(sampleName) {
    if (_buildCardFn) _swapCard(sampleName, () => _buildCardFn(sampleName));
    _drawAnnotationPreview(sampleName);
  }
  function markSampleError(sampleName, error) { _swapCard(sampleName, () => _placeholderCard(sampleName, error)); }

  /**
   * Show only the given samples in the ribbon (hide others).
   * Called by metadata_panel when filters change.
   * @param {string[]} samples — array of sample names to show
   */
  function setVisibleSamples(samples) {
    const s = new Set(samples);
    for (const card of samplesRibbon.querySelectorAll('[data-sample-card]')) {
      card.style.display = s.has(card.dataset.sampleName) ? '' : 'none';
    }
  }

  /**
   * Scroll the ribbon so the card for the given sample is visible.
   */
  function scrollToSample(sampleName) {
    const card = samplesRibbon.querySelector('[data-sample-card][data-sample-name="' + CSS.escape(sampleName) + '"]');
    if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  return { buildSampleRibbon, updateThumbOverlays, redrawAnnotationPreviews, forceResizeAll, setVisibleSamples, scrollToSample, updateAnnotationBadges, markSampleReady, markSampleError };
}
