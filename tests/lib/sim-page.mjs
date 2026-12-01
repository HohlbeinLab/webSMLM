// Playwright side of the simulated live experiment: opens webSMLM, loads a segmentation model through the page's own file input,
// sets controls the way a user does (value or checkbox plus a change event), connects the page to the mock Micro-Manager
// (the Connect button, the real WebSocket path), pushes one frame as a source image, and reads status and masks back.
import { existsSync } from 'node:fs';
import { launchPage } from './launch.mjs';
import { SimSkip } from './sim-movie.mjs';

export const openApp = ({ html, headless = false, highPerfGpu } = {}) => launchPage({ headless, http: true, html, highPerfGpu });

// settings: {controlId: value}; a checkbox takes a boolean, anything else is written as text. Throws for a control that is not there.
export async function setControls(page, settings) {
  await page.evaluate(s => {
    for (const [id, v] of Object.entries(s)) {
      const el = document.getElementById(id);
      if (!el) throw new Error(`webSMLM has no control "${id}"`);
      if (el.type === 'checkbox') el.checked = !!v; else el.value = String(v);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, settings);
}

// The model goes through #segModelFile exactly as Load model does; Apply segmentation is ticked; localisation of the streamed frames
// (the page runs detect/fit on every chunk, meaningless on brightfield) is switched off unless `localise`: the uniform box filter at
// its maximum threshold finds no spot, so the chunks cost the page almost nothing and the segmentation is measured on its own.
export async function prepareApp(page, { modelPath, settings = {}, localise = false }) {
  if (!existsSync(modelPath)) throw new SimSkip(`the model ${modelPath} does not exist — pass --model <file.safetensors>`);
  // Controls first: Use GPU unticked before the model loads, so a CPU run never starts the WebGPU warm-up that Load model begins.
  await setControls(page, { ...(localise ? {} : { detFilter: 'box', detection_box_thr: 65535 }), ...settings });
  await page.setInputFiles('#segModelFile', modelPath);
  await page.waitForFunction(() => typeof segSelectedModel === 'function' && !!segSelectedModel(), null, { timeout: 180000 });
  await page.evaluate(() => { const a = document.getElementById('applySegmentation'); if (!a.checked) { a.checked = true; a.dispatchEvent(new Event('change', { bubbles: true })); } });
}

export const connectStream = (page, url) => page.evaluate(u => {
  const en = document.getElementById('liveStreamEnabled');
  if (!en.checked) { en.checked = true; en.dispatchEvent(new Event('change', { bubbles: true })); }
  document.getElementById('liveStreamWsUrl').value = u;
  document.getElementById('liveStreamConnectBtn').click();
}, url);

// Pushes one frame as a brightfield source image (window.webSMLM.liveStream.pushSourceImage: segmented once with the selected model, the
// newest source wins). Resolves {name, ms (the call), mine (the committed mask is this frame's), mask {b64, bpe, w, h} or null}; a source
// overtaken by a newer one resolves with mine = false.
export function pushSource(page, name, bytes) {
  return page.evaluate(async ({ name, b }) => {
    const bin = atob(b), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const t0 = performance.now();
    const r = await window.webSMLM.liveStream.pushSourceImage(new File([u], name, { type: 'image/tiff' }));
    const L = typeof segmentedImageLabels !== 'undefined' ? segmentedImageLabels : null;
    // The committed mask is this frame's only when the map cache that segmentWithModel() sets right after committing was made from this
    // source's own pixels: with pushes overlapping (a fast stream) a call can return while an older mask is still the committed one.
    const mine = !!(L && segSourceImage && segSourceImage.name === name && L.source === 'model' && segModelMapCache && segModelMapCache.sourceRef === segSourceImage.img);
    let mask = null;
    if (mine) {
      const a = L.arr, v = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      let s = '';
      for (let i = 0; i < v.length; i += 0x8000) s += String.fromCharCode.apply(null, v.subarray(i, i + 0x8000));
      mask = { b64: btoa(s), bpe: a.BYTES_PER_ELEMENT, w: L.w, h: L.h };
    }
    return { name, ms: performance.now() - t0, mine, accepted: r.accepted, cells: r.cells, mask };
  }, { name, b: Buffer.from(bytes).toString('base64') });
}

// The live route (the app segments the streamed frames itself): records every mask live mode shows for a frame it has computed (not a stale
// one) with the wall-clock instant it was set, keyed by the frame's number in the stream; drainLive() hands the records over (once).
export const installLiveHook = page => page.evaluate(() => {
  window.__simLive = [];
  const orig = segLiveSetShown;
  window.segLiveSetShown = function (o, entry, r, stale) {
    orig.apply(this, arguments);
    if (stale) return;
    const a = r.labels, v = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    let s = '';
    for (let i = 0; i < v.length; i += 0x8000) s += String.fromCharCode.apply(null, v.subarray(i, i + 0x8000));
    window.__simLive.push({ frame: o.frame, at: performance.timeOrigin + performance.now(), mask: { b64: btoa(s), bpe: a.BYTES_PER_ELEMENT, w: entry.w, h: entry.h }, path: entry.info && entry.info.path, adapter: entry.info && entry.info.adapter });
  };
});
export const drainLive = page => page.evaluate(() => { const a = window.__simLive || []; window.__simLive = []; return a; });
// Resolves once live mode has nothing running, pending or scheduled (the last frame is shown or was overtaken).
export const waitLiveIdle = (page, timeout = 120000) => page.waitForFunction(() => { const i = segLiveInfo(); return !i.busy && !i.pending; }, null, { timeout });

// A mask returned by pushSource() as a typed label array.
export function decodeMask(m) {
  const buf = Buffer.from(m.b64, 'base64'), ab = new ArrayBuffer(buf.length);
  new Uint8Array(ab).set(buf);
  return m.bpe === 4 ? new Int32Array(ab) : m.bpe === 2 ? new Uint16Array(ab) : new Uint8Array(ab);
}

// Heap, GPU adapter, the model status line, the frames the session has taken in.
export const appStatus = page => page.evaluate(async () => {
  let adapter = '';
  try {
    if (!paramValue('useGpu')) adapter = 'off (CPU)';                       // never starts WebGPU for a run that did not use it
    else { const e = await getGpuEngine(); adapter = e && e.available ? gpuAdapterLabel(e) || 'GPU' : 'none (CPU)'; }
  } catch { adapter = 'unknown'; }
  return { heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null, adapter, useGpu: !!paramValue('useGpu'),
    segInfo: (document.getElementById('segModelInfo') || {}).textContent || '', frames: liveStreamState ? liveStreamState.frameOffset : 0,
    pxnm: paramValue('pxnm') };
});

// The model files of this checkout and what they record about themselves (tests/lib/sim-models.mjs: no Playwright, the dashboard uses it too).
export { findModels, readModelInfo } from './sim-models.mjs';
