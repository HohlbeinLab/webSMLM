#!/usr/bin/env node
// Every GPU fit kernel against its CPU fitter on the same simulated spots: the same fits accepted, the same numbers
// (99th percentile, since a fit near the end of its tolerance may stop one step apart). Cases:
// ordinary, dim and very bright spots, a dark background (fitted background at 0), a spot 4000 px from the origin (32-bit
// positions) and a tolerance (mleEps) finer than 32 bits resolve. Skipped without WebGPU.
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };
const CASES = { ordinary: [1000, 10, 3, 30, 1e-3], dim: [80, 2, 3, 30, 1e-3], 'dark background': [1000, 0.05, 3, 30, 1e-3], bright: [3e6, 200, 4, 30, 1e-3], 'far from the origin': [5000, 20, 4, 4000, 1e-3], 'fine tolerance': [5000, 20, 4, 1000, 1e-6] };

const { browser, page } = await launchPage({ headless: true });
try {
  if (!(await checkGpu(page)).available) { console.log('Fit parity: SKIP (WebGPU unavailable)'); process.exit(0); }
  for (const [name, args] of Object.entries(CASES)) {
    const r = await page.evaluate(async ([N, bg, r, X, eps]) => {
      const rnd = mulberry32(17), gn = () => Math.sqrt(-2 * Math.log(rnd() + 1e-300)) * Math.cos(2 * Math.PI * rnd());
      const pois = m => { if (m > 40) return Math.max(0, Math.round(m + Math.sqrt(m) * gn())); const L = Math.exp(-m); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };
      const engine = await getGpuEngine(), K = 2 * r + 1, k2 = K * K, W = X + 30, H = 31, cx = X, cy = 15, n = 400, s = 1.3, A4 = 0.4, img = new Float32Array(W * H);
      const mk = () => ({ A: new Float32Array(n * 4), B: new Float32Array(n * 4), w: new Float32Array(n * k2), f: new Int32Array(n).map((_, i) => i), cpu: [] });
      const rot = (a, b, p) => gaussianMLEellipticangled(img, W, H, cx, cy, K, s, 1, 0, eps, a, b, p, 2);
      // name: [seed row builder arguments, CPU fit, GPU call]
      const FIX = { key: 'test-spherical-fixbg', wgsl: wgslFitSpherical(true), maxIter: 20, results: [16, 16, 8] };
      const kernels = {
        spherical: [(b, m) => buildFitSeedRow(img, W, cx, cy, r, K, k2, s, 1, 0, b.A, b.B, b.w, m), () => gaussianMLEspheric(img, W, H, cx, cy, K, s, 1, 0, eps, 2), q => fitBatchGpuFlat(...q)],
        elliptical: [(b, m) => buildFitSeedRowEll(img, W, cx, cy, r, K, k2, s, s, 1, 0, b.A, b.B, b.w, m), () => gaussianMLEelliptic(img, W, H, cx, cy, K, s, 1, 0, eps, 2), q => fitBatchGpuFlatEll3D(...q)],
        'fixed angle': [(b, m) => buildFitSeedRowEll(img, W, cx, cy, r, K, k2, s, s, 1, 0, b.A, b.B, b.w, m), () => rot(A4, null, null), q => fitBatchGpuFlatRotFixed(...q, A4)],
        'free angle': [(b, m) => buildFitSeedRowEll(img, W, cx, cy, r, K, k2, s * 1.05, s * 0.95, 1, 0, b.A, b.B, b.w, m), () => rot(null, null, null), q => fitBatchGpuFlatRotFree(...q)],
        phasor: [(b, m) => buildFitSeedRowPhasor(img, W, H, cx, cy, r, K, k2, 1, 0, b.A, b.B, b.w, m), () => phasorFit(img, W, H, cx, cy, K, 1, 0), q => fitBatchGpuFlatPhasor(...q)],
        'spherical, held background': [(b, m) => buildFitSeedRowFixedBg(img, W, cx, cy, r, K, k2, s, bg, 1, 0, b.A, b.B, b.w, m), () => gaussianMLEsphericFixedBg(img, W, H, cx, cy, K, s, bg, 1, 0, eps), q => fitBatchGpuFlat(...q, undefined, null, FIX)],
        'pinned angle': [(b, m) => buildFitSeedRowEllPinned(img, W, cx, cy, r, K, k2, s, A4, null, 1, 0, b.A, b.B, b.w, m), () => rot(null, null, A4), q => fitBatchGpuFlatRotFree(...q, undefined, null, GPU_FIT_SPEC_ROT_PIN)],
        'pinned angle, held background': [(b, m) => buildFitSeedRowEllPinned(img, W, cx, cy, r, K, k2, s, A4, bg, 1, 0, b.A, b.B, b.w, m), () => rot(null, bg, A4), q => fitBatchGpuFlatRotFree(...q, undefined, null, GPU_FIT_SPEC_ROT_PIN_FIXBG)],
        'free angle, held background': [(b, m) => buildFitSeedRowEllFixedBg(img, W, cx, cy, r, K, k2, s, bg, 1, 0, b.A, b.B, b.w, m), () => rot(null, bg, null), q => fitBatchGpuFlatRotFree(...q, undefined, null, GPU_FIT_SPEC_ROT_FREE_FIXBG)] };
      const b = Object.fromEntries(Object.keys(kernels).map(k => [k, mk()]));
      for (let m = 0; m < n; m++) {
        const x = cx + rnd() - 0.5, y = cy + rnd() - 0.5, sx = 1.1 + 0.5 * rnd(), sy = 1.1 + 0.5 * rnd();
        for (let j = 0; j < H; j++) for (let i = X - 14; i < X + 15; i++) img[j * W + i] = pois(N * mleGInt(i, x, sx) * mleGInt(j, y, sy) + bg);
        for (const k in kernels) { kernels[k][0](b[k], m); b[k].cpu.push(kernels[k][1]()); }
      }
      engine.fitRnVar = 2; const out = {};
      for (const k in kernels) {
        const q = b[k], got = new Map((await kernels[k][2]([engine, q.A, q.B, q.w, q.f, n, r, eps])).map(L => [L.frame, L]));
        let cpu = 0, differ = 0, pos = 0, rel = 0; const d = [];
        q.cpu.forEach((C, m) => { const L = got.get(m); if (C) cpu++; if (!C !== !L) differ++; if (!C || !L) return;
          d.push([Math.max(Math.abs(C.x - L.x), Math.abs(C.y - L.y)), Math.max(...['photons', 'sigma', 'lpx', 'lpy'].filter(p => C[p]).map(p => Math.abs(L[p] / C[p] - 1)))]); });
        const p99 = i => d.map(v => v[i]).sort((x, y) => x - y)[Math.floor(0.99 * (d.length - 1))]; if (d.length) { pos = p99(0); rel = p99(1); }
        out[k] = { cpu, gpu: got.size, differ, pos: +pos.toExponential(1), rel: +rel.toExponential(1) };
      }
      return out;
    }, args);
    for (const [k, v] of Object.entries(r)) record(`${name}: ${k}`, v.cpu > 200 && v.differ <= 1 && v.pos < 1e-3 && v.rel < 1e-3 && (name !== 'dark background' || v.cpu > 360), JSON.stringify(v));
  }
} catch (e) { record('run completed', false, e.message); }
finally { await browser.close(); }
writeResults('test-fit-parity', { results });
console.log(`  ${results.length - failures.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
console.log('Fit parity checks passed.');
