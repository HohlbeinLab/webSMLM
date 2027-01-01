#!/usr/bin/env node
// Post-processing off the main thread (webSMLM.html, MODULE: segmodel, segPostRun()): the model's distance-watershed and
// the one-shot Watershed run in a segmentation-family worker with the labels of the main-thread functions bit for bit;
// the newest waiting job of a tag wins; no worker = this thread; a threshold change on a 2048×2048 committed mask no
// longer blocks the page for the watershed's 1–2 s (longest main-thread task, measured against the main-thread
// fallback); "computing…" shows while a run is in flight; the GPU path names its adapter in the status text. CPU only.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const bA = b64(readFileSync(FIXTURES.A.model));

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
    // A 2048×2048 pair of maps (a few thousand rods; foreground 0.95, distance 0–1 inside each rod) and a test hook counting the jobs the worker gets.
    window.__bigMaps = () => {
      const w = 2048, h = 2048, rnd = mulberry32(5), fg = new Float32Array(w * h), dist = new Float32Array(w * h);
      for (let k = 0; k < 2600; k++) {
        const rw = 6 + Math.floor(rnd() * 4), rh = 20 + Math.floor(rnd() * 25), x0 = Math.floor(rnd() * (w - rw - 2)), y0 = Math.floor(rnd() * (h - rh - 2));
        for (let y = y0; y < y0 + rh; y++) for (let x = x0; x < x0 + rw; x++) {
          const d = Math.min(x - x0 + 1, x0 + rw - x, y - y0 + 1, y0 + rh - y) / (rw / 2 + 0.5), i = y * w + x;
          fg[i] = 0.95; if (d > dist[i]) dist[i] = Math.min(1, d);
        }
      }
      return { w, h, fg, dist };
    };
  });
  const key = await page.evaluate(async ({ b }) => (await loadSegModel(__mk('tiny-a.safetensors', b))).key, { b: bA });

  // ---- 1. The worker's labels equal the main-thread functions' (a real network's maps, and 2048×2048 rods). ----
  const eq = await page.evaluate(async ({ px, w, h }) => {
    const m = segSelectedModel(), r = await segmentWithModelCore(m, Float32Array.from(px), w, h, { pxnm: 100, useGpu: false });
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    const out = {};
    for (const [name, mp] of [['network maps', { fg: r.maps.fg, dist: r.maps.dist, w, h }], ['2048 rods', __bigMaps()]]) {
      const p = { ...mp, fgThreshold: 0.8, hMin: 0.2, minAreaPx: 5 };
      const loc = segPostLocal('post', p), wk = await segPostRun('post', p, 'eq');
      out[name] = { labels: same(loc.labels, wk.labels), areas: same(loc.areas, wk.areas), cells: loc.areas.length - 1, ms: Math.round(wk.ms), types: [wk.labels.constructor.name, wk.areas.constructor.name].join(),
        maps: mp.fg.length };
    }
    out.workerUsed = !!_segPostWorker;
    // The core with and without the runner: same labels, areas, cell count and info but msPost.
    const viaCore = await segmentWithModelCore(m, null, w, h, { pxnm: 100, maps: { fg: r.maps.fg, dist: r.maps.dist, ood: r.ood, info: r.info }, postRunner: p => segPostRun('post', p, 'core') });
    out.core = { labels: same(viaCore.labels, r.labels), areas: same(viaCore.areas, r.areas), nCells: viaCore.nCells === r.nCells };
    // The one-shot Watershed: a smooth random image through the worker and hWatershedLabels() itself.
    const wsImg = new Float32Array(300 * 300), rnd = mulberry32(9);
    for (let i = 0; i < wsImg.length; i++) wsImg[i] = 1000 * Math.sin((i % 300) / 17) * Math.cos(Math.floor(i / 300) / 23) + 50 * rnd();
    const wp = { img: wsImg, w: 300, h: 300, hMin: 30, threshold: -200, peakFlooding: 100, invert: false };
    for (const invert of [false, true]) {
      const q = { ...wp, invert }, loc = hWatershedLabels(q.img, q.w, q.h, q), wk = await segPostRun('ws', q, 'ws');
      out['ws invert ' + invert] = { same: same(loc, wk.labels), cells: Math.max(...loc), areas: wk.areas };
    }
    out.srcKept = wsImg[0] !== undefined && wsImg.length === 90000;   // the source was copied, not detached
    return out;
  }, { px: Array.from(A.t('native.input')), w: natA.w, h: natA.h });
  record('worker = main thread, bit for bit: the fixture network\'s maps and 2048×2048 rods (labels and label areas)',
    eq['network maps'].labels && eq['network maps'].areas && eq['2048 rods'].labels && eq['2048 rods'].areas && eq['2048 rods'].cells > 1000 && eq['network maps'].cells > 0
    && eq.workerUsed && eq['2048 rods'].types === 'Int32Array,Int32Array', json(eq));
  record('the core with the runner gives the same labels, areas and cell count as without', eq.core.labels && eq.core.areas && eq.core.nCells, json(eq.core));
  record('the one-shot Watershed in the worker = hWatershedLabels() on this thread, plain and inverted; the source image is not detached',
    eq['ws invert false'].same && eq['ws invert false'].cells > 1 && eq['ws invert true'].same && eq['ws invert true'].cells > 1 && eq.srcKept, json({ a: eq['ws invert false'], b: eq['ws invert true'] }));

  // ---- 2. Errors: a bad watershed setting rejects with the main-thread function's own message. ----
  const err = await page.evaluate(async () => {
    const q = { img: new Float32Array(16), w: 4, h: 4, hMin: NaN, threshold: 0, peakFlooding: 100, invert: false };
    let a = null, b = null;
    try { hWatershedLabels(q.img, q.w, q.h, q); } catch (e) { a = e.message; }
    try { await segPostRun('ws', q, 'err'); } catch (e) { b = e.message; }
    const ok = await segPostRun('ws', { ...q, img: Float32Array.from({ length: 16 }, (_, i) => i), hMin: 0 }, 'err');   // the worker still serves the next job
    return { a, b, next: ok.labels.length };
  });
  record('a watershed setting error rejects with the same message as on this thread, and the next job still runs', !!err.a && err.a === err.b && err.next === 16, json(err));

  // ---- 3. Latest wins per tag: of five jobs queued behind a running one, only the newest of the tag runs. ----
  const lw = await page.evaluate(async () => {
    const mp = __bigMaps(), p = { ...mp, fgThreshold: 0.8, hMin: 0.2, minAreaPx: 5 }, small = { fg: Float32Array.of(1, 1, 1, 0, 1, 1, 1), dist: Float32Array.of(0.5, 0.9, 0.5, 0, 0.5, 0.9, 0.5), w: 7, h: 1, fgThreshold: 0.5, hMin: 0.05, minAreaPx: 1 };
    const jobs = [segPostRun('post', p, 'a')];                      // runs for about a second
    await new Promise(r => setTimeout(r, 30));
    for (let i = 0; i < 3; i++) jobs.push(segPostRun('post', { ...small, hMin: 0.05 + i / 100 }, 'a'));   // waiting, each superseding the last
    jobs.push(segPostRun('post', small, 'b'));                      // another tag: never superseded by tag a's jobs
    jobs.push(segPostRun('post', small, 'a'));
    const r = await Promise.all(jobs);
    return { shape: r.map(x => x === null ? 'null' : 'job'), lastLabels: Array.from(r[5].labels), queue: _segPostQueue.length, busy: _segPostBusy };
  });
  record('latest wins per tag: [running, superseded, superseded, superseded, other tag, newest] resolves job, null, null, null, job, job; the queue drains',
    json(lw.shape) === json(['job', 'null', 'null', 'null', 'job', 'job']) && json(lw.lastLabels) === '[1,1,1,0,2,2,2]' && lw.queue === 0 && lw.busy === false, json(lw));

  // ---- 4. No worker (_segMaxWorkers = 0): this thread, the same labels, no job to the worker. ----
  const nw = await page.evaluate(async () => {
    const p = { ...__bigMaps(), fgThreshold: 0.8, hMin: 0.2, minAreaPx: 5 }, loc = segPostLocal('post', p);
    _segMaxWorkers = 0; let r;
    try { r = await segPostRun('post', p, 'nw'); } finally { _segMaxWorkers = Infinity; }
    return { same: r.labels.every((v, i) => v === loc.labels[i]) && r.areas.length === loc.areas.length, busy: _segPostBusy };
  });
  record('no workers: segPostRun() computes on this thread with the same labels', nw.same && nw.busy === false, json(nw));

  // ---- 5. A model threshold change on a committed 2048×2048 mask: the page is not blocked for the watershed. ----
  await page.evaluate(() => {
    const mp = __bigMaps(), img = new Float32Array(mp.w * mp.h);
    for (let i = 0; i < img.length; i++) img[i] = 1000 + 500 * (1 - mp.dist[i]) + (i % 7);
    segSourceImage = { name: 'syn.tif', img, w: mp.w, h: mp.h };
    $('pxnm').value = 100;
    const m = segSelectedModel();
    window.__seedCache = () => { segModelMapCache = { key: m.key, sourceRef: img, f: 1, invert: false, w: mp.w, h: mp.h, fg: mp.fg, dist: mp.dist, ood: { score: 0, threshold: 1, flagged: false, windows: [] },
      info: { f: 1, pT: 100, W2: mp.w, H2: mp.h, resampled: false, path: 'cpu-workers', adapter: '', tiles: 1, msNetwork: 100, msPost: 0 } }; };
    window.__seedCache();
    $('segAreaMin').value = 0;
    $('segExcludeBorder').checked = false;   // the small fixtures' cells touch the border (test-seg-border-cells.mjs)
  });
  const measure = (maxWorkers, thresholds) => page.evaluate(async ({ maxWorkers, thresholds }) => {
    _segMaxWorkers = maxWorkers; __seedCache();
    const tasks = [], po = new PerformanceObserver(l => { for (const e of l.getEntries()) tasks.push(Math.round(e.duration)); }); po.observe({ type: 'longtask' });
    const idle = async prev => { const t0 = performance.now(); while ((segPending || segmentedImageLabels === prev) && performance.now() - t0 < 60000) await new Promise(r => setTimeout(r, 20)); await new Promise(r => setTimeout(r, 120)); };
    let prev = segmentedImageLabels;
    if (!$('applySegmentation').checked) { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); await idle(prev); }
    tasks.length = 0;
    const out = { wall: [], sawComputing: false, ms: [] }, poll = setInterval(() => { if (segModelInfoText().includes('computing…')) out.sawComputing = true; }, 10);
    for (const v of thresholds) {
      prev = segmentedImageLabels; const t0 = performance.now();
      $('segModelFgThreshold').value = v; $('segModelFgThreshold').dispatchEvent(new Event('change'));
      await idle(prev); out.wall.push(Math.round(performance.now() - t0 - 120));
      out.ms.push(Math.round(segSelectedModel().lastRunInfo.msPost));
    }
    clearInterval(poll); po.disconnect(); _segMaxWorkers = Infinity;
    out.longest = Math.max(0, ...tasks); out.tasks = tasks; out.cells = segmentedImageData.length; out.computingAfter = segModelInfoText().includes('computing…');
    out.text = segModelInfoText().split('\n')[1];
    return out;
  }, { maxWorkers, thresholds });
  const mw = await measure(Infinity, ['0.5', '0.6', '0.7']);
  const mm = await measure(0, ['0.5', '0.6', '0.7']);
  console.log(`  threshold change on a 2048×2048 mask (${mw.cells} cells): longest main-thread task ${mw.longest} ms with the worker (${json(mw.tasks)}; watershed ${json(mw.ms)} ms), ${mm.longest} ms on the main thread (watershed ${json(mm.ms)} ms)`);
  record('2048×2048, 3 threshold changes: the longest main-thread task with the worker stays under 250 ms (the watershed alone takes ≥ 500 ms)',
    mw.longest < 250 && Math.min(...mw.ms) > 500 && mw.cells > 1000, json({ mw: { longest: mw.longest, ms: mw.ms }, mm: { longest: mm.longest, ms: mm.ms } }));
  record('the same changes with no worker block the page for the watershed (≥ 500 ms task): the worker is what removes it', mm.longest >= 500 && mm.longest > 3 * mw.longest, json({ mw: mw.longest, mm: mm.longest }));
  record('the status line says "computing…" while a run is in flight and not after it', mw.sawComputing && !mw.computingAfter && /^Last run: \d+ of \d+ segmented cells kept · CPU workers \d+ ms · cell splitting \d+ ms$/.test(mw.text), json({ saw: mw.sawComputing, after: mw.computingAfter, text: mw.text }));

  // ---- 6. Three quick changes: the last value wins (the labels are those of a fresh run at it) and few watersheds run. ----
  const quick = await page.evaluate(async () => {
    _segMaxWorkers = Infinity; __seedCache();
    let n = 0; const orig = dispatchSegWorker; window.dispatchSegWorker = (wk, payload, tr) => { if (payload.segPost) n++; return orig(wk, payload, tr); };
    const prev = segmentedImageLabels;
    for (const v of ['0.3', '0.4', '0.5']) { $('segModelFgThreshold').value = v; $('segModelFgThreshold').dispatchEvent(new Event('change')); }
    const t0 = performance.now(); while ((segPending || segmentedImageLabels === prev) && performance.now() - t0 < 60000) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 300));
    window.dispatchSegWorker = orig;
    const m = segSelectedModel(), c = segModelMapCache, pp = m.desc.postprocess.params;
    const fresh = segPostLocal('post', { fg: c.fg, dist: c.dist, w: c.w, h: c.h, fgThreshold: 0.5, hMin: paramValue('segModelHMin') || pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, 100) });
    const got = segmentedImageLabels.arr;
    return { jobs: n, same: got.length === fresh.labels.length && got.every((v, i) => v === fresh.labels[i]), pending: segPending };
  });
  record('three quick threshold changes: the committed mask is the last value\'s, with at most two watershed jobs run', quick.same && quick.jobs >= 1 && quick.jobs <= 2 && !quick.pending, json(quick));

  // ---- 7. The GPU path's name in the status text (the adapter's vendor and architecture). ----
  const names = await page.evaluate(() => ({
    gpuNamed: segPathText('gpu', 'intel xe-lpg'), gpuBare: segPathText('gpu', ''), cpu: segPathText('cpu-workers', 'ignored'), main: segPathText('cpu-main', ''),
    label: gpuAdapterLabel({ adapterInfo: { vendor: 'nvidia', architecture: 'ada', device: 'd', description: 'long text' } }),
    desc: gpuAdapterLabel({ adapterInfo: { vendor: '', architecture: '', device: '', description: 'Some GPU' } }),
    none: gpuAdapterLabel({ adapterInfo: { vendor: '', architecture: ' ' } }) + '|' + gpuAdapterLabel({}) + '|' + gpuAdapterLabel(null),
  }));
  record('segPathText()/gpuAdapterLabel(): "GPU (vendor architecture)", the description when those are empty, plain names otherwise',
    names.gpuNamed === 'GPU (intel xe-lpg)' && names.gpuBare === 'GPU' && names.cpu === 'CPU workers' && names.main === 'main thread'
    && names.label === 'nvidia ada' && names.desc === 'Some GPU' && names.none === '||', json(names));

  record('the detect/fit worker pool was never created', await page.evaluate(() => _pool === undefined));
  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-seg-post-worker', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation post-processing worker checks passed.');
