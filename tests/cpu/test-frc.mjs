#!/usr/bin/env node
// The tiled FRC against known answers.
//   1. the ring sums of a tile equal those of two separate transforms over the whole frequency plane, in a worker too;
//   2. for random sites localized n times on average with precision σ the curve is a/(1+a), a = n/2·exp(−4π²σ²q²), so the
//      resolution is 2πσ/√ln(3n): found for a small, a large (tiles sampled), a long and a narrow field of view;
//   3. halves of whole frame blocks give the resolution of the molecules, not of their repeats in consecutive frames;
//   4. a resolution that is coarse for the tile, or finer than the first pixel, is found by adapting the pixel.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };

const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(async () => {
    const PX = 100, rnd = mulberry32(3), gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd()), out = {};
    { // 1
      const T = 256, n = 4000, job = { T, nSplit: 2, wx: 256, wy: 200.5, x: new Float32Array(n), y: new Float32Array(n), h: new Uint8Array(n) };
      for (let i = 0; i < n; i++) { job.x[i] = 256 * rnd(); job.y[i] = 200 * rnd(); job.h[i] = (rnd() * 4) | 0; }
      const got = frcTileSums(job), nR = T / 2; let worst = 0;
      for (let s = 0; s < 2; s++) {
        const im = [0, 1].map(half => { const re = new Float64Array(T * T), i0 = new Float64Array(T * T);
          for (let i = 0; i < n; i++) if (((job.h[i] >> s) & 1) === half) re[(job.y[i] | 0) * T + (job.x[i] | 0)] += (0.5 - 0.5 * Math.cos(2 * Math.PI * job.x[i] / job.wx)) * (0.5 - 0.5 * Math.cos(2 * Math.PI * job.y[i] / job.wy));
          fft2d(re, i0, T, -1); return [re, i0]; });
        const ref = new Float64Array(3 * nR);
        for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) { const q = Math.round(Math.hypot(x < nR ? x : x - T, y < nR ? y : y - T)), j = y * T + x; if (q >= nR || x === nR) continue;
          const [[a, b], [c, d]] = [[im[0][0][j], im[0][1][j]], [im[1][0][j], im[1][1][j]]]; ref[q] += a * c + b * d; ref[nR + q] += a * a + b * b; ref[2 * nR + q] += c * c + d * d; }
        for (let q = 0; q < nR; q++) for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(got[3 * s * nR + k * nR + q] - ref[k * nR + q]) / ref[nR + q]);
      }
      const pool = await getPsfWorkerPool(), w = pool && await dispatchPsfWorker(pool[0], { frcTile: job });
      out.sums = { worst, worker: !!w && !w.err && w.sums.every((v, i) => v === got[i]) };
    }
    const poisson = m => { const L = Math.exp(-m); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };
    // sites per µm², n = mean localizations per site, sigma in nm; frames are spread so that no site repeats in a row
    const make = (wUm, hUm, perUm2, n, sigma) => { const L = [];
      for (let i = Math.round(wUm * hUm * perUm2); i > 0; i--) { const x = wUm * rnd(), y = hUm * rnd();
        for (let k = poisson(n); k > 0; k--) L.push({ x: 5 + (1000 * x + sigma * gauss()) / PX, y: 5 + (1000 * y + sigma * gauss()) / PX, frame: (rnd() * 20000) | 0, lpx: sigma / PX, lpy: sigma / PX, photons: 1000, sigma: 1.3, bgstd: 1 }); }
      return L; };
    const run = async (L, n, sigma, mag = 10, split) => { const t = performance.now(), logs = [], q = await frcResolution(L, PX, mag, () => {}, m => logs.push(m), split);
      return { locs: L.length, res: q.res, err: q.resErr, expected: 2 * Math.PI * sigma / Math.sqrt(Math.log(3 * n)), tiles: q.tiles, occupied: q.tilesOccupied, pix: q.pixNm, tileNm: q.tileNm, ms: performance.now() - t, passes: logs.filter(m => m.startsWith('sampling')).length }; };
    out.small = await run(make(6, 6, 300, 8, 10), 8, 10);
    out.large = await run(make(120, 120, 12, 8, 10), 8, 10);
    out.long = await run(make(60, 4, 80, 8, 10), 8, 10);
    out.narrow = await run(make(20, 0.8, 300, 8, 10), 8, 10);
    { // 3: every visit to a site lasts 5 consecutive frames
      const L = []; for (const l of make(8, 8, 200, 8, 10)) for (let k = 0; k < 5; k++) L.push({ ...l, x: l.x + 0.03 * gauss(), y: l.y + 0.03 * gauss(), frame: l.frame + k });
      const b = frcHalves(L, 'blocks'), at = new Map(), counts = [0, 0]; let mixed = 0;
      L.forEach((l, i) => { const j = Math.floor(l.frame / b.block), h = b.halves[i] & 1; if (at.has(j) && at.get(j) !== h) mixed++; at.set(j, h); });
      for (const h of at.values()) counts[h]++;
      out.halves = { block: b.block, mixed, counts, few: frcHalves(L.map(l => ({ ...l, frame: l.frame % 10 })), 'blocks').block };
      out.repeats = {}; for (const s of ['blocks', 'random']) out.repeats[s] = await run(L, 8, Math.hypot(10, 3 / Math.sqrt(5)), 10, s);
    }
    const keep = frcTargetPixel; frcTargetPixel = async () => ({ pixNm: 60, lpNm: null, lpSrc: null });
    out.finer = await run(make(10, 10, 200, 8, 10), 8, 10);
    frcTargetPixel = async () => ({ pixNm: 5, lpNm: null, lpSrc: null });
    out.coarse = await run(make(60, 60, 20, 3, 80), 3, 80); frcTargetPixel = keep;
    return out;
  });
  record('ring sums of a tile', r.sums.worst < 1e-9, `largest relative difference ${r.sums.worst.toExponential(1)}`);
  record('worker = main thread', r.sums.worker);
  const show = q => `${q.res.toFixed(1)} ± ${q.err.toFixed(1)} nm, expected ${q.expected.toFixed(1)} (${q.locs} locs, ${q.tiles}/${q.occupied} tiles of ${(q.tileNm / 1000).toFixed(1)} µm at ${q.pix.toFixed(1)} nm, ${q.passes} pass(es), ${Math.round(q.ms)} ms)`;
  const near = (q, tol) => Math.abs(q.res / q.expected - 1) < tol;
  record('6 × 6 µm', near(r.small, 0.05), show(r.small));
  record('120 × 120 µm, a sample of the tiles', near(r.large, 0.05) && r.large.tiles < r.large.occupied, show(r.large));
  record('60 × 4 µm', near(r.long, 0.05), show(r.long));
  record('20 × 0.8 µm, narrower than a tile', near(r.narrow, 0.07), show(r.narrow));
  record('halves are whole blocks, as many in each', r.halves.block === 500 && !r.halves.mixed && Math.abs(r.halves.counts[0] - r.halves.counts[1]) <= 1 && r.halves.few === 0, JSON.stringify(r.halves));
  record('5 frames per visit, blocks', near(r.repeats.blocks, 0.06), show(r.repeats.blocks));
  record('5 frames per visit, random halves look better', r.repeats.random.res < 0.8 * r.repeats.blocks.res, show(r.repeats.random));
  record('resolution coarse for the tile', near(r.coarse, 0.05) && r.coarse.passes > 1, show(r.coarse));
  record('first pixel too coarse', near(r.finer, 0.05) && r.finer.passes > 1, show(r.finer));
  console.log(`\nResults: ${writeResults('test-frc', { results })}`);
} finally { await browser.close(); }
if (failures.length) { console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`); process.exitCode = 1; }
else console.log('\nAll FRC checks passed.');
