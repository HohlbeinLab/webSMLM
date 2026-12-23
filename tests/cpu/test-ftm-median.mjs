#!/usr/bin/env node
// Temporal median filter (FTM): the sliding-window median equals a brute-force one (a fresh sort per frame) for odd and
// even windows, ties, both stack ends and a chunk inside a longer stack; a NaN pixel terminates and reads as no signal;
// the worker pool returns the main thread's values bit for bit, for Localize's chunks and for the scrub preview.
// Localize filters each frame once.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };

const { browser, page } = await launchPage({ headless: true });
try {
  // A filter that never returns would block the page: the time limit turns that into a failure.
  const evaluate = (fn, arg) => Promise.race([page.evaluate(fn, arg),
    new Promise((_, rej) => setTimeout(() => rej(new Error('no result after 30 s: the filter does not terminate')), 30000).unref())]);
  await page.evaluate(() => {
    window._ref = (raw, i, win, n, off) => {                         // raw: the pixel's whole time series
      const s = Math.max(0, Math.min(n - win, i - (win >> 1)));
      const v = Array.from(raw.slice(s, s + win), x => Number.isNaN(x) ? Infinity : x).sort((a, b) => a < b ? -1 : a > b ? 1 : 0), m = win >> 1;
      const c = raw[i] - (win % 2 ? v[m] : (v[m - 1] + v[m]) / 2) + off;
      return c > off ? c : off;
    };
    window._series = (n, levels, seed, nanShare = 0) => { const r = mulberry32(seed);
      return Float32Array.from({ length: n }, () => r() < nanShare ? NaN : 100 + Math.floor(r() * levels) + (r() < 0.1 ? 500 : 0)); };
  });

  const series = await evaluate(async () => {
    const bad = []; let compared = 0;
    for (const win of [3, 4, 11, 50, 51]) for (const levels of [3, 40, 5000]) for (const nan of [0, 0.02, 0.7]) {
      const n = 160, raw = _series(n, levels, win * 7 + levels, nan);
      for (const [from, to] of [[0, n], [0, 40], [60, 110], [120, n]]) {   // core frames of a chunk, with the context Localize gives it
        const c0 = Math.max(0, Math.min(n - win, from - (win >> 1))), c1 = Math.max(0, Math.min(n - win, to - 1 - (win >> 1))) + win;
        const ctx = []; for (let f = c0; f < c1; f++) ctx.push(raw.subarray(f, f + 1));
        const out = await ftmChunk(ctx, 1, 1, c0, from, to, win, n, 100);
        for (let i = from; i < to; i++) { compared++; const want = Math.fround(_ref(raw, i, win, n, 100)); if (out[i - from][0] !== want) bad.push({ win, levels, nan, from, i, got: out[i - from][0], want }); }
      }
    }
    return { compared, bad: bad.length, first: bad[0] };
  });
  record(`sliding median = brute force (${series.compared.toLocaleString('en')} values, NaN included)`, series.bad === 0, JSON.stringify(series));

  const pool = await evaluate(async () => {
    const p = await getPool(); if (!p) return { skipped: true };
    const w = 13, h = 29, n = 70, win = 20, px = Array.from({ length: w * h }, (_, i) => _series(n, 60, i + 1, i % 5 ? 0 : 0.05));
    const frames = Array.from({ length: n }, (_, f) => Float32Array.from(px, s => s[f]));
    const same = (a, b) => a.length === b.length && a.every((f, i) => f.every((v, k) => v === b[i][k]));
    const main = await ftmChunk(frames, w, h, 0, 5, 65, win, n, 100), par = await ftmChunkParallel(frames, w, h, 0, 5, 65, win, n, 100, p);
    // the scrub preview, on the pool and (with the pool switched off) on the main thread, against the chunk's frames
    const st = { w, h, n, getFrames: async (a, b) => frames.slice(a, b) }, at = [5, 12, 40, 64], prev = [], serial = [];
    for (const i of at) prev.push(await ftmFrame(st, i, win, 100));
    const keep = _pool; _pool = null; try { for (const i of at) serial.push(await ftmFrame(st, i, win, 100)); } finally { _pool = keep; }
    const want = at.map(i => main[i - 5]);
    return { workers: p.length, chunk: same(main, par), preview: same(want, prev), serial: same(want, serial), finite: main.every(f => f.every(Number.isFinite)) };
  });
  if (pool.skipped) console.log('  worker pool: SKIP (no Web Workers here)');
  else {
    record('worker chunks = main thread, bit for bit', pool.chunk, JSON.stringify(pool));
    record('scrub preview (pool and main thread) = the frames Localize gets', pool.preview && pool.serial, JSON.stringify(pool));
    record('NaN pixels give finite output', pool.finite, JSON.stringify(pool));
  }
  // Localize corrects every frame once: the shape test's calibration check before a Run must not run chunks of its own.
  for (const serial of [false, true]) {
    const r = await page.evaluate(async serial => {
      const set = o => { for (const [k, v] of Object.entries(o)) { const el = $(k); if (el.type === 'checkbox') el.checked = !!v; else el.value = v; el.dispatchEvent(new Event('change')); } };
      set({ frames: 900, simulation_fov: 128, dens: 0.1, simulation_seed: 5, simulation_psfModel: 'gaussian', simulation_structureType: 'uniform3D', useGpu: false });
      await runSimulation(); set({ ftmEnabled: true, shapeTest: true, chunkmb: PARAMS.chunkmb.min });
      for (const k of ['workerMinTotalPx', 'workerMinPxFrame', 'workerMinFrames']) paramOverrides[k] = serial ? 1e15 : 1;
      const n0 = logHistory.length; lastResult = null; await run();
      const text = logHistory.slice(n0).map(e => e.text || '').join('\n'), chunks = [...text.matchAll(/FTM correcting frames (\d+)–(\d+)/g)].map(m => [+m[1], +m[2]]);
      return { locs: lastResult.locs.length, workers: /parallel: \d+ CPU workers/.test(text), shape: lastResult && $('shapeTest').checked, chunks, n: stack.n };
    }, serial);
    // The serial path asks for 32 frames at a time and starts a new chunk at such a request, so chunks may overlap by one.
    let next = 1; const once = r.chunks.every(([a, b]) => { const ok = a <= next && next - a <= (serial ? 32 : 0); next = b + 1; return ok; }) && next === r.n + 1;
    record(`Localize filters each frame once (${serial ? 'serial' : 'workers'}, ${r.chunks.length} chunks, shape test on)`, once && r.chunks.length > 1 && r.locs > 100 && r.shape && r.workers === !serial, JSON.stringify(r));
  }
} catch (e) { record('run completed', false, e.message); }
finally { await browser.close(); }

writeResults('test-ftm-median', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
if (failures.length) { console.error('FTM median checks failed.'); process.exit(1); }
console.log('FTM median checks passed.');
