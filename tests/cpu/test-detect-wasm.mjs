#!/usr/bin/env node
// Spot detection in WebAssembly = the JavaScript functions, bit for bit: the filtered frame and the maxima, for all
// filters, over frame sizes, σ, thresholds and borders, integer and fractional pixels, a NaN pixel and a flat frame. The
// JavaScript maxima are checked against their definition by brute force. Workers get the kernels too, and a Run without
// them (JavaScript detection) gives the same localizations. The embedded module matches its source.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };

try { execFileSync(process.execPath, [fileURLToPath(new URL('../../tools/detect-wasm/build.mjs', import.meta.url)), '--check'], { stdio: 'pipe' }); record('the embedded module was built from detect.ts', true); }
catch (e) { record('the embedded module was built from detect.ts', false, String(e.stderr || e).trim()); }

const { browser, page } = await launchPage({ headless: true });
try {
  await page.evaluate(() => {
    window._frame = (w, h, seed, int) => { const r = mulberry32(seed), a = new Float32Array(w * h);
      for (let i = 0; i < a.length; i++) a[i] = 200 + 30 * (r() + r() + r() - 1.5);
      for (let q = 0; q < Math.max(1, w * h / 1500); q++) { const x = 5 + Math.floor(r() * (w - 10)), y = 5 + Math.floor(r() * (h - 10));
        for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) a[(y + j) * w + x + i] += 300 * Math.exp(-(i * i + j * j) / 3.4); }
      return int ? a.map(Math.round) : a; };
    window._js = (img, w, h, sigma, exact, mode, thr, border) => {   // detectSpots()'s JavaScript path
      const box = mode === 'box', filt = box ? uniformBP(img, w, h, sigma) : mode === 'wave' ? waveletBP(img, w, h) : bandpass(img, w, h, sigma, exact);
      const med = thr.median != null;
      return { filt, maxima: localMaxima(filt, w, h, med ? medianThreshold(filt, thr.median) : thr, !box && !med, border, box ? maximaRadius(sigma) : 1) }; };
    // The filtered frame wasmDetect() left in the kernels' memory: behind the input frame (1024 bytes in), 16-byte aligned.
    window._wasmFilt = (w, h) => new Float32Array(_dw.memory.buffer, (1024 + 4 * w * h + 79) & ~15, w * h);
  });

  const inWorker = await page.evaluate(() => new Promise(res => {
    const wk = new Worker(URL.createObjectURL(new Blob([workerSource() + '\nonmessage=()=>postMessage(!!detectKernels());'])));
    wk.onmessage = e => { wk.terminate(); res(e.data); }; wk.onerror = e => { wk.terminate(); res(e.message); }; wk.postMessage(0);
  }));
  record('the kernels start in the page and in a worker', inWorker === true && await page.evaluate(() => !!detectKernels()), String(inWorker));

  const eq = await page.evaluate(() => {
    const out = { cases: 0, wasm: 0, maxima: 0, bad: [] };
    const m4 = { median: 4 }, modes = [['wave', false, [4, 0, m4]], ['dog', false, [4, 0, m4]], ['dog', true, [4, 0, m4]], ['box', false, [25, 0, -5]]];
    for (const [w, h, sigmas] of [[17, 16, [1.3]], [33, 20, [0.5, 1.3]], [20, 41, [1.3]], [64, 64, [0.5, 1.3, 3.5]], [127, 90, [0.8, 2]], [130, 131, [1.3, 3.5]], [511, 300, [1.3]]])
      for (const int of [true, false]) { const img = _frame(w, h, w + h, int);
        for (const sigma of sigmas) for (const [mode, exact, thrs] of modes) for (const thr of thrs) for (const border of [1, 4, 7]) {
          const W = wasmDetect(img, w, h, sigma, exact, mode, thr, border), J = _js(img, w, h, sigma, exact, mode, thr, border);
          out.cases++; if (!W) continue;                             // frame too small for the kernels
          out.wasm++; out.maxima += W.length;
          const F = _wasmFilt(w, h); let diff = 0; for (let i = 0; i < w * h; i++) if (F[i] !== J.filt[i]) diff++;
          if (diff || JSON.stringify(W) !== JSON.stringify(J.maxima)) out.bad.push({ w, h, int, sigma, mode, exact, thr, border, diff, n: [W.length, J.maxima.length] });
        } }
    return out;
  });
  record(`filtered frames and maxima are identical (${eq.wasm} of ${eq.cases} cases on the kernels, ${eq.maxima.toLocaleString('en')} maxima)`,
    !eq.bad.length && eq.wasm > 0.8 * eq.cases, JSON.stringify(eq.bad.slice(0, 3)));

  const brute = await page.evaluate(() => {
    const w = 90, h = 70, img = _frame(w, h, 3, false), out = [];
    for (const [mode, thr, sigma] of [['wave', 1, 1.3], ['dog', 1, 1.3], ['box', 5, 1.3]]) {
      const { filt, maxima } = _js(img, w, h, sigma, false, mode, thr, 4), r = mode === 'box' ? 3 : 1, want = [];
      let m = 0, v = 0; for (const x of filt) m += x / filt.length; for (const x of filt) v += (x - m) ** 2 / filt.length;
      const t = mode === 'box' ? thr : m + thr * Math.sqrt(v);
      for (let y = 4; y < h - 4; y++) for (let x = 4; x < w - 4; x++) { const c = filt[y * w + x]; if (!(c > t)) continue; let top = -Infinity;
        for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++) for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) top = Math.max(top, filt[j * w + i] === c && j * w + i < y * w + x ? Infinity : filt[j * w + i]);
        if (c === top) want.push([x, y]); }
      out.push({ mode, n: maxima.length, same: want.length > 0 && JSON.stringify(want) === JSON.stringify(maxima) });
    }
    return out;
  });
  record('JavaScript maxima = their definition (brute force)', brute.every(b => b.same), JSON.stringify(brute));

  // Noise estimate = Median: the threshold from the exact quantiles, the same as mean + k·σ on plain noise, and nearly
  // unmoved by bright spots, which raise mean + k·σ. A frame that is mostly one value uses mean + k·σ.
  const med = await page.evaluate(() => {
    const w = 200, r = mulberry32(11), g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const noise = Float32Array.from({ length: w * w }, () => 100 + 5 * g()), spots = noise.slice();
    for (let y = 8; y < w - 8; y += 12) for (let x = 8; x < w - 8; x += 12) for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) spots[(y + j) * w + x + i] += 800 * Math.exp(-(i * i + j * j) / 3.4);
    const exact = (f, k) => { const v = Float32Array.from(f).sort(), q = p => v[Math.ceil(v.length * p) - 1]; return q(.5) + k * (q(.5) - q(.1587)); };
    const out = []; for (const mode of ['wave', 'dog']) { const F = f => _js(f, w, w, 1.3, false, mode, 4, 4).filt.slice(), N = F(noise), P = F(spots);
      out.push({ mode, noise: medianThreshold(N, 4), exactN: exact(N, 4), mean: noiseThreshold(N, 4), spots: medianThreshold(P, 4), exactP: exact(P, 4), meanSpots: noiseThreshold(P, 4) }); }
    const bulk = new Float32Array(w * w).fill(3); for (let i = 0; i < 500; i++) bulk[i * 71] = 50 + i;
    return { out, bulk: medianThreshold(bulk, 4) === noiseThreshold(bulk, 4) };
  });
  const near = (a, b, t) => Math.abs(a / b - 1) < t;
  record('median threshold = its exact quantiles', med.out.every(o => near(o.noise, o.exactN, 0.003) && near(o.spots, o.exactP, 0.03)), JSON.stringify(med.out));
  record('median threshold: the present one on plain noise, far below it among bright spots', med.out.every(o => near(o.noise, o.mean, 0.03) && o.spots < 0.6 * o.meanSpots), JSON.stringify(med.out));
  record('median threshold of a frame that is mostly one value', med.bulk);

  // Saturated spots: 2×2 and 3×1 plateaus on a flat background give one maximum each.
  const flatTop = await page.evaluate(() => { const w = 64, h = 48, img = new Float32Array(w * h).fill(100), out = {};
    for (const [x, y] of [[15, 15], [16, 15], [15, 16], [16, 16], [40, 30], [41, 30], [42, 30]]) img[y * w + x] = 4095;
    for (const [mode, thr] of [['wave', 4], ['dog', 4], ['box', 25]]) out[mode] = [wasmDetect(img, w, h, 1.3, false, mode, thr, 4), _js(img, w, h, 1.3, false, mode, thr, 4).maxima];
    return out; });
  record('a saturated spot (equal pixels) is one maximum', Object.values(flatTop).every(([a, b]) => a.length === 2 && JSON.stringify(a) === JSON.stringify(b)), JSON.stringify(flatTop));

  const edge = await page.evaluate(() => {
    const w = 64, h = 48, flat = new Float32Array(w * h).fill(137), nan = _frame(w, h, 9, true); nan[20 * w + 30] = NaN;
    const both = (img, ...a) => [JSON.stringify(wasmDetect(img, w, h, ...a)), JSON.stringify(_js(img, w, h, ...a).maxima)];
    return { flat: [both(flat, 1.3, false, 'wave', 4, 4), both(flat, 1.3, false, 'wave', { median: 4 }, 4), both(flat, 1.3, false, 'box', 25, 4)],
      nan: [['wave', 4], ['box', 25]].map(([m, t]) => { const [a, b] = both(nan, 1.3, false, m, t, 4); return a === b; }),
      tiny: [wasmDetect(new Float32Array(100), 10, 10, 3, true, 'dog', 4, 1), detectSpots(new Float32Array(100), 10, 10, 1.3, false, 'wave', 4, 1).maxima.length] };
  });
  record('a flat frame has no spots', edge.flat.every(([a, b]) => a === '[]' && b === '[]'), JSON.stringify(edge.flat).slice(0, 200));
  record('a NaN pixel gives the same maxima in both', edge.nan.every(Boolean), JSON.stringify(edge.nan));
  record('a frame smaller than the filter goes to JavaScript', edge.tiny[0] === null && edge.tiny[1] === 0, JSON.stringify(edge.tiny));

  // Crops narrower than the filter: every filter stays inside the frame, and a frame of one value stays that value.
  const small = await page.evaluate(() => { const bad = []; for (const w of [2, 5, 8, 11, 17]) for (const s of [0.8, 1.3, 3]) for (const [name, f] of [['dog', a => bandpass(a, w, w + 1, s, false)], ['dog exact', a => bandpass(a, w, w + 1, s, true)], ['wave', a => waveletBP(a, w, w + 1)], ['box', a => uniformBP(a, w, w + 1, s)]]) {
      const flat = f(new Float32Array(w * (w + 1)).fill(500)); if (!flat.every(v => Math.abs(v) < 0.01)) bad.push([name, w, s].join(' ')); } return bad; });
  record('filters on crops narrower than they are', !small.length, small.slice(0, 5).join('; '));

  const run = await page.evaluate(async () => {
    const set = o => { for (const [k, v] of Object.entries(o)) { const el = $(k); if (el.type === 'checkbox') el.checked = !!v; else el.value = v; el.dispatchEvent(new Event('change')); } };
    set({ frames: 100, simulation_seed: 5, simulation_psfModel: 'gaussian', simulation_structureType: 'uniform3D', useGpu: false });
    await runSimulation();
    const locs = async () => { lastResult = null; await run(); return lastResult.locs.map(L => [L.frame, L.x, L.y, L.photons].join()).sort().join(';'); };
    const pool = await locs();                                        // workers, on the kernels
    paramOverrides.workerMinTotalPx = 1e15; paramOverrides.workerMinPxFrame = 1e15; _dw = null;
    const serial = await locs();                                     // main thread, JavaScript detection
    set({ detection_noise: 'median' });
    const medSerial = await locs(); _dw = undefined; delete paramOverrides.workerMinTotalPx; delete paramOverrides.workerMinPxFrame;
    const medPool = await locs(), cmd = logHistory.filter(e => JSON.stringify(e).includes('detection_noise')).length;
    set({ detFilter: 'box' }); const boxRow = $('detection_noiseRow').style.display; set({ detFilter: 'wave', detection_noise: 'mean' });
    return { n: pool.split(';').length, same: pool === serial, nMed: medPool.split(';').length, sameMed: medPool === medSerial, cmd, boxRow };
  });
  record(`a Run gives the same localizations without the kernels (${run.n})`, run.same && run.n > 100, JSON.stringify(run));
  record(`Noise estimate = Median: the same in workers and without the kernels, more spots (${run.nMed}), and in the logged command`,
    run.sameMed && run.nMed > run.n && run.cmd >= 2 && run.boxRow === 'none', JSON.stringify(run));
} catch (err) { record('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-detect-wasm', { results });
console.log(`\n  ${results.length - failures.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
console.log('Detection kernel checks passed.');
