// Playwright side of the simulated live experiment: opens webSMLM, loads a segmentation model through the page's own file input,
// sets controls the way a user does (value or checkbox plus a change event), connects the page to the mock Micro-Manager
// (the Connect button, the real WebSocket path), pushes one frame as a source image, and reads status and masks back.
import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { launchPage, repoRoot } from './launch.mjs';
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
    const mine = !!(L && segSourceImage && segSourceImage.name === name && L.source === 'model');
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

// --- models --------------------------------------------------------------------------------------------------------------------

// The exported segmentation models in temp/segmodel*/runs/*/export, newest version first (then newest file). [{path, version}]
export function findModels() {
  const temp = join(repoRoot, 'temp'), found = [];
  if (!existsSync(temp)) return found;
  for (const d of readdirSync(temp).filter(n => n.startsWith('segmodel'))) {
    const runs = join(temp, d, 'runs');
    if (!existsSync(runs)) continue;
    for (const run of readdirSync(runs)) {
      const exp = join(runs, run, 'export');
      if (!existsSync(exp)) continue;
      for (const f of readdirSync(exp)) {
        const m = /^rod-bf-unet16-(\d+)\.(\d+)\.(\d+)\.safetensors$/.exec(f);
        if (m) found.push({ path: join(exp, f), version: `${m[1]}.${m[2]}.${m[3]}`, key: [+m[1], +m[2], +m[3]], mtime: statSync(join(exp, f)).mtimeMs });
      }
    }
  }
  return found.sort((a, b) => b.key[0] - a.key[0] || b.key[1] - a.key[1] || b.key[2] - a.key[2] || b.mtime - a.mtime).map(({ path, version }) => ({ path, version }));
}

// The numbers the model file records about itself (its header): {name, version, synthF1, synthMAP, fgThreshold, hMin}; nulls when absent.
export function readModelInfo(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(8);
    readSync(fd, head, 0, 8, 0);
    const n = Number(head.readBigUInt64LE(0)), buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, 8);
    const meta = JSON.parse(buf.toString('utf8')).__metadata__ || {};
    for (const v of Object.values(meta)) {
      let j; try { j = JSON.parse(v); } catch { continue; }
      if (j && typeof j === 'object' && j.metrics) {
        const s = (j.metrics.sets || []).find(x => x.name === 'synth-test') || {};
        return { name: j.name ?? null, version: j.version ?? null, synthF1: s.F1_50 ?? null, synthMAP: s.mAP ?? null,
          fgThreshold: j.metrics.post_params?.fg_threshold ?? null, hMin: j.metrics.post_params?.h_min ?? null };
      }
    }
  } finally { closeSync(fd); }
  return { name: null, version: null, synthF1: null, synthMAP: null, fgThreshold: null, hMin: null };
}
