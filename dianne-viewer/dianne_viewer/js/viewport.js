/**
 * viewport.js
 *
 * Owns the pan/zoom transform state and coordinate conversion.
 * Does NOT handle mouse events directly — toolbar.js calls the
 * public mutators (panBy, zoomAt, reset) based on active tool.
 *
 * Exposes:
 *   viewport.panBy(dx, dy)
 *   viewport.zoomAt(mx, my, delta)   delta > 0 = zoom in
 *   viewport.reset()                 fit image to container
 *   viewport.toImageSpace(vpX, vpY)  → {x, y}  (image pixels, can be fractional)
 *   viewport.toScreenSpace(imgX, imgY) → {x, y} (viewport pixels)
 *   viewport.getTransform()          → {scale, ox, oy}
 *   viewport.fitBBox(x0,y0,x1,y1)    pan/zoom so the image-space rect fills the view
 *   viewport.onChange(fn)            register callback fired after every change
 */

function createViewport(container, imageWidth, imageHeight) {
  const MIN_SCALE = 0.002;
  const MAX_SCALE = 2.0;

  let imgWidth = imageWidth;
  let imgHeight = imageHeight;

  let scale = 1, ox = 0, oy = 0;
  const listeners = [];

  // ── init: fit image into container ────────────────────────────────────────
  function reset() {
    const cw = container.clientWidth;
    const ch = container.clientHeight;
    scale = Math.min(cw / imgWidth, ch / imgHeight);
    ox    = (cw - imgWidth  * scale) / 2;
    oy    = (ch - imgHeight * scale) / 2;
    _notify();
  }

  function setImageSize(width, height, doReset = true) {
    imgWidth = Number(width);
    imgHeight = Number(height);
    if (doReset) {
      reset();
    } else {
      _notify();
    }
  }

  // ── mutators ───────────────────────────────────────────────────────────────
  function panBy(dx, dy) {
    ox += dx;
    oy += dy;
    _notify();
  }

  function zoomAt(mx, my, delta) {
    const factor   = 1 + delta;
    const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * factor));
    const ratio    = newScale / scale;
    ox    = mx - ratio * (mx - ox);
    oy    = my - ratio * (my - oy);
    scale = newScale;
    _notify();
  }

  // ── coordinate conversion ──────────────────────────────────────────────────
  function toImageSpace(vpX, vpY) {
    return {
      x: (vpX - ox) / scale,
      y: (vpY - oy) / scale,
    };
  }

  function toScreenSpace(imgX, imgY) {
    return {
      x: imgX * scale + ox,
      y: imgY * scale + oy,
    };
  }

  function getTransform() {
    return { scale, ox, oy };
  }

  function getImageSize() {
    return { width: imgWidth, height: imgHeight };
  }

  // ── direct transform setter (for state restore) ────────────────────────────
  function setTransform(s, oxx, oyy) {
    scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, s));
    ox = oxx;
    oy = oyy;
    _notify();
  }

  // ── fit an image-space rectangle into the container (small margin) ─────────
  function fitBBox(x0, y0, x1, y1, marginFrac = 0.06) {
    const cw = container.clientWidth;
    const ch = container.clientHeight;
    const bw = Math.max(1e-6, x1 - x0);
    const bh = Math.max(1e-6, y1 - y0);
    const pad = 1 + 2 * marginFrac;
    const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.min(cw / (bw * pad), ch / (bh * pad))));
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    scale = newScale;
    ox = cw / 2 - cx * newScale;
    oy = ch / 2 - cy * newScale;
    _notify();
  }

  // ── change notifications ───────────────────────────────────────────────────
  function onChange(fn) {
    listeners.push(fn);
  }

  function _notify() {
    const t = getTransform();
    for (const fn of listeners) fn(t);
  }

  // fit on creation
  reset();

  return { panBy, zoomAt, reset, setImageSize, setTransform, fitBBox, toImageSpace, toScreenSpace, getTransform, getImageSize, onChange };
}