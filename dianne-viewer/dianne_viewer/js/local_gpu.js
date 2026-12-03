/**
 * local_gpu.js
 *
 * Opt-in ("Use local GPU" in Settings) offload of the windowed-quantile + logistic-classifier inference kernel
 * (tile-level Run and subtile Run) to the *browser machine's* GPU via WebGPU, for servers without CUDA.
 *
 * Protocol (server side: ViewerServer._local_gpu_offload): the server trains the classifier, publishes a job and
 * blocks; this module (triggered from the inference-progress poll, see overlay_controls.js) downloads
 *   meta (classifier weights), nbr (per-point neighbour feature-row ids, -1 = zero pad), cnt, and the feature
 *   matrix in channel chunks (sized to the GPU's max storage-binding size),
 * accumulates logit[k] += sum_c sum_q W[c,q] * quantile_q(window values of channel c) per chunk on the GPU,
 * applies sigmoid and POSTs float32 probabilities back. Any failure → /local_gpu/fail → server-side fallback.
 * Feature chunks / neighbour tables are cached in Cache Storage keyed by a content fingerprint, so re-running
 * after adding annotations (new weights, same features) only re-downloads the tiny weight vector.
 */
const LG_CACHE = 'dianne-local-gpu';
const LG_PREFIX = '/__dianne_gpu__/';

function ivLocalGpuSupported() { return !!(window.isSecureContext && navigator.gpu); }

async function ivLocalGpuProbe() {   // → {ok, text}
  if (!window.isSecureContext) return { ok: false, text: 'WebGPU needs a secure context (https:// or localhost).' };
  if (!navigator.gpu) return { ok: false, text: 'WebGPU is not available in this browser.' };
  try {
    const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!a) return { ok: false, text: 'No WebGPU adapter found.' };
    const i = a.info || {};
    const name = [i.vendor, i.architecture, i.description].filter(Boolean).join(' ') || 'GPU';
    return { ok: true, text: name + (a.isFallbackAdapter ? ' (software fallback — slow)' : '') +
      ' • max buffer ' + Math.round(a.limits.maxStorageBufferBindingSize / 2 ** 20) + ' MiB' };
  } catch (e) { return { ok: false, text: 'WebGPU error: ' + e }; }
}

function _lgShader(S, NQ, int8) {
  const ld = int8
    ? 'let ix = r * u.cc + c; let w = feat[ix >> 2u]; let sh = (ix & 3u) * 8u; return f32(bitcast<i32>(w << (24u - sh)) >> 24u);'
    : 'return feat[r * u.cc + c];';
  return `
struct U { off: u32, n: u32, c0: u32, cc: u32 };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> nbr: array<i32>;
@group(0) @binding(2) var<storage, read> cnt: array<u32>;
@group(0) @binding(3) var<storage, read> feat: array<${int8 ? 'u32' : 'f32'}>;
@group(0) @binding(4) var<storage, read> coef: array<f32>;
@group(0) @binding(5) var<storage, read> qs: array<f32>;
@group(0) @binding(6) var<storage, read_write> logit: array<f32>;
fn ld(r: u32, c: u32) -> f32 { ${ld} }
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let k = u.off + g.x;
  if (k >= u.n) { return; }
  let cn = max(cnt[k], 1u);
  var nb: array<i32, ${S}>;
  for (var i = 0u; i < cn; i = i + 1u) { nb[i] = nbr[k * ${S}u + i]; }
  var lo: array<u32, ${NQ}>; var fr: array<f32, ${NQ}>;
  for (var q = 0u; q < ${NQ}u; q = q + 1u) {
    let p = qs[q] * f32(cn - 1u); let l = floor(p);
    lo[q] = u32(l); fr[q] = p - l;
  }
  var acc = 0.0;
  for (var c = 0u; c < u.cc; c = c + 1u) {
    var v: array<f32, ${S}>;
    for (var i = 0u; i < cn; i = i + 1u) {
      let r = nb[i];
      var x = 0.0;
      if (r >= 0) { x = ld(u32(r), c); }
      var j = i;
      loop { if (j == 0u || v[j - 1u] <= x) { break; } v[j] = v[j - 1u]; j = j - 1u; }
      v[j] = x;
    }
    for (var q = 0u; q < ${NQ}u; q = q + 1u) {
      let a = v[lo[q]]; let b = v[min(lo[q] + 1u, cn - 1u)];
      acc = acc + coef[(u.c0 + c) * ${NQ}u + q] * (a + (b - a) * fr[q]);
    }
  }
  logit[k] = logit[k] + acc;
}`;
}

async function ivRunLocalGpuJob(baseUrl, jobId, shouldStop) {
  const q = '?job=' + encodeURIComponent(jobId);
  const post = (path, body, raw) => fetch(baseUrl + path + q, { method: 'POST', body: raw ? body : JSON.stringify(body) });
  let lastPost = 0;
  const report = (message, fraction, force) => {
    const t = performance.now();
    if (!force && t - lastPost < 700) return;
    lastPost = t;
    post('/local_gpu/progress', { message, fraction }).catch(() => {});
  };
  const stopCheck = () => { if (shouldStop()) throw new Error('__cancelled__'); };
  let device = null, cache = null;
  try {
    if (!ivLocalGpuSupported()) throw new Error('WebGPU unavailable');
    const meta = await (await fetch(baseUrl + '/local_gpu/meta' + q)).json();
    const ck = encodeURIComponent(meta.sample) + '/' + meta.key + '/';
    if (window.caches) {
      try {   // drop stale entries of this sample (features changed), keep the rest
        cache = await caches.open(LG_CACHE);
        const sp = LG_PREFIX + encodeURIComponent(meta.sample) + '/';
        for (const r of await cache.keys()) {
          const p = new URL(r.url).pathname;
          if (p.startsWith(sp) && !p.startsWith(LG_PREFIX + ck)) await cache.delete(r);
        }
      } catch (e) { cache = null; }
    }
    const getBuf = async (path, name) => {
      const req = new Request(location.origin + LG_PREFIX + ck + name);
      if (cache) { try { const hit = await cache.match(req); if (hit) return await hit.arrayBuffer(); } catch (e) {} }
      const r = await fetch(baseUrl + path + (path.includes('?') ? '&' : '?') + q.slice(1));
      if (!r.ok) throw new Error('download failed: ' + path);
      const buf = await r.arrayBuffer();
      if (cache) cache.put(req, new Response(buf)).catch(() => {});
      return buf;
    };

    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('no WebGPU adapter');
    const maxBind = adapter.limits.maxStorageBufferBindingSize;
    device = await adapter.requestDevice({ requiredLimits: {
      maxStorageBufferBindingSize: maxBind, maxBufferSize: adapter.limits.maxBufferSize } });
    let lost = null;
    device.lost.then(i => { lost = i.message || 'device lost'; });

    const { n, n_rows, S, n_ch, nq } = meta, esz = meta.int8 ? 1 : 4;
    if (n * S * 4 > maxBind) throw new Error('neighbour table exceeds GPU buffer limit');
    report('Downloading neighbour table…', 0, true);
    const nbrBuf = await getBuf('/local_gpu/nbr', 'nbr');
    const cnt8 = new Uint8Array(await getBuf('/local_gpu/cnt', 'cnt'));
    const cnt32 = new Uint32Array(n); for (let i = 0; i < n; i++) cnt32[i] = cnt8[i];

    const mk = (data, usage) => {
      const b = device.createBuffer({ size: Math.max(16, (data.byteLength + 3) & ~3), usage: usage | GPUBufferUsage.COPY_DST });
      if (data.byteLength & 3) { const t = new Uint8Array((data.byteLength + 3) & ~3); t.set(data); data = t; }
      device.queue.writeBuffer(b, 0, data);
      return b;
    };
    const ST = GPUBufferUsage.STORAGE;
    const nbrG = mk(new Int32Array(nbrBuf), ST), cntG = mk(cnt32, ST);
    const coefG = mk(new Float32Array(meta.coef), ST), qsG = mk(new Float32Array(meta.qs), ST);
    const logitG = device.createBuffer({ size: n * 4, usage: ST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(logitG, 0, new Float32Array(n));
    const uni = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const mod = device.createShaderModule({ code: _lgShader(S, nq, meta.int8) });
    const info = await mod.getCompilationInfo();
    const err = info.messages.find(m => m.type === 'error');
    if (err) throw new Error('shader: ' + err.message);
    const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });

    const chunkCh = Math.max(1, Math.min(n_ch, Math.floor(Math.min(maxBind, 256 * 2 ** 20) / (n_rows * esz))));
    const nChunks = Math.ceil(n_ch / chunkCh);
    let px = 65536;   // pixels per dispatch; adapted to ~100 ms so no single submit nears the GPU watchdog
    for (let ci = 0; ci < nChunks; ci++) {
      const c0 = ci * chunkCh, c1 = Math.min(n_ch, c0 + chunkCh), cc = c1 - c0;
      report('Local GPU: downloading features ' + (ci + 1) + '/' + nChunks + '…', ci / nChunks, true);
      stopCheck();
      let fb = await getBuf('/local_gpu/feat?c0=' + c0 + '&c1=' + c1, 'f' + c0 + '-' + c1);
      const featG = mk(new Uint8Array(fb), ST);
      fb = null;
      const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [uni, nbrG, cntG, featG, coefG, qsG, logitG]
        .map((b, i) => ({ binding: i, resource: { buffer: b } })) });
      for (let off = 0; off < n;) {
        stopCheck();
        if (lost) throw new Error(lost);
        const cnt_ = Math.min(px, n - off);
        device.queue.writeBuffer(uni, 0, new Uint32Array([off, n, c0, cc]));
        const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
        pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.dispatchWorkgroups(Math.ceil(cnt_ / 64)); pass.end();
        device.queue.submit([enc.finish()]);
        const t0 = performance.now();
        await device.queue.onSubmittedWorkDone();
        const dt = Math.max(performance.now() - t0, 1);
        px = Math.max(4096, Math.min(1 << 20, Math.round(px * Math.min(2, Math.max(0.5, 100 / dt)) / 64) * 64));
        off += cnt_;
        report('Local GPU: computing ' + (ci + 1) + '/' + nChunks, (ci + off / n) / nChunks);
      }
      featG.destroy();
    }
    const stage = device.createBuffer({ size: n * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(logitG, 0, stage, 0, n * 4);
    device.queue.submit([enc.finish()]);
    await stage.mapAsync(GPUMapMode.READ);
    const z = new Float32Array(stage.getMappedRange().slice(0));
    stage.unmap();
    if (lost) throw new Error(lost);
    const probs = new Float32Array(n);
    for (let i = 0; i < n; i++) probs[i] = 1 / (1 + Math.exp(-(z[i] + meta.intercept)));
    stopCheck();
    const r = await post('/local_gpu/result', probs, true);
    if (!r.ok) throw new Error('server rejected result');
    return true;
  } catch (e) {
    if (e && e.message === '__cancelled__') return false;
    console.warn('Local GPU inference failed; server falls back to its own path:', e);
    try { await post('/local_gpu/fail', { error: String(e && e.message || e) }); } catch (_) {}
    return false;
  } finally {
    try { device && device.destroy(); } catch (_) {}
  }
}
