#!/usr/bin/env node
// The tiled FRC against known answers.
//   1. the ring sums of a tile equal those of two separate transforms over the whole frequency plane, in a worker too;
//   2. for random sites localized n times on average with precision σ the curve is a/(1+a), a = n/2·exp(−4π²σ²q²), so the
//      resolution is 2πσ/√ln(3n): found for a small, a large (tiles sampled), a long and a narrow field of view;
//   3. halves of whole frame blocks give the resolution of the molecules, not of their repeats in consecutive frames;
//      Linking the repeats gives it with either split, also when a few molecules stay on for thousands of frames;
//   4. a resolution that is coarse for the tile, or finer than the first pixel, is found by adapting the pixel;
//   5. in 3D the axial and shell resolutions equal the crossing of the direction-averaged <a>/(1+<a>), with
//      a = n/2·exp(−4π²(σxy²qxy² + σz²qz²)), z at the calibration edge is ignored, and a cube's sums equal a direct 3D transform.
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
    const run = async (L, n, sigma, mag = 10, split, link) => { const t = performance.now(), logs = [], q = await frcResolution(L, PX, mag, () => {}, m => logs.push(m), split, false, link);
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
      out.linked = {}; for (const s of ['blocks', 'random']) out.linked[s] = await run(L, 8, Math.hypot(10, 3 / Math.sqrt(5)), 10, s, true);
      out.linked.gain1 = await run(L.map(l => ({ ...l, lpx: l.lpx / 8, lpy: l.lpy / 8 })), 8, Math.hypot(10, 3 / Math.sqrt(5)), 10, 'random', true);   // precision far too small, as with Gain 1
      out.linked.gain1b = await run(L.map(l => ({ ...l, lpx: l.lpx / 20, lpy: l.lpy / 20 })), 8, Math.hypot(10, 3 / Math.sqrt(5)), 10, 'random', true);   // beyond FRC_NENA_MAX
      // Which precision the positions support, given a NeNA of 200 nm where the true precision is 10 nm, reported right or 20 times too small.
      const once = make(8, 8, 200, 8, 10), locs3 = L.map(l => ({ ...l, x: l.x + 0.1 * gauss(), y: l.y + 0.1 * gauss() }));
      out.which = [frcWhichPrecision(locs3, PX, 200, 10), frcWhichPrecision(locs3, PX, 10 * Math.SQRT2, 0.5), frcWhichPrecision(once, PX, 200, 10)];
      const walk = []; for (const l of make(8, 8, 200, 1, 10)) { let { x, y } = l; for (let k = 0; k < 8; k++) { walk.push({ ...l, x, y, frame: l.frame + k }); x += 1.4 * gauss(); y += 1.4 * gauss(); } }   // steps as wide as a NeNA of 100 nm
      out.which.push(frcWhichPrecision(walk, PX, 100, 5));
      const stuck = L.slice(); for (let i = 0; i < 12; i++) { const x = 10 + 60 * rnd(), y = 10 + 60 * rnd(); for (let f = 0; f < 5000; f++) stuck.push({ ...L[0], x: x + 0.03 * gauss(), y: y + 0.03 * gauss(), frame: 4000 + f }); }
      out.stuck = {}; for (const k of [false, true]) out.stuck[k] = await run(stuck, 8, Math.hypot(10, 3 / Math.sqrt(5)), 10, 'blocks', k);
      out.repeats = {}; for (const s of ['blocks', 'random']) out.repeats[s] = await run(L, 8, Math.hypot(10, 3 / Math.sqrt(5)), 10, s);
    }
    const keep = frcTargetPixel; frcTargetPixel = async () => ({ pixNm: 60, lpNm: null, lpSrc: null });
    out.finer = await run(make(10, 10, 200, 8, 10), 8, 10);
    frcTargetPixel = async () => ({ pixNm: 5, lpNm: null, lpSrc: null });
    out.coarse = await run(make(60, 60, 20, 3, 80), 3, 80); frcTargetPixel = keep;
    { // 5
      const T = 32, n = 500, job = { T, nSplit: 1, wx: 32, wy: 30, wz: 20, x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n), h: new Uint8Array(n) };
      for (let i = 0; i < n; i++) { job.x[i] = 32 * rnd(); job.y[i] = 30 * rnd(); job.z[i] = 20 * rnd(); job.h[i] = (rnd() * 2) | 0; }
      const got = frcCubeSums(job), cone = frcCubeSums({ ...job, axialOnly: true }), nR = T / 2, ref = new Float64Array(6 * nR), hann = (v, w) => 1 - Math.cos(2 * Math.PI * v / w);
      const co = Float64Array.from({ length: T }, (_, i) => Math.cos(2 * Math.PI * i / T)), si = Float64Array.from({ length: T }, (_, i) => Math.sin(2 * Math.PI * i / T));
      const w = Array.from(job.x, (x, i) => hann(x, 32) * hann(job.y[i], 30) * hann(job.z[i], 20)), g = v => v < nR ? v : v - T;
      for (let kz = 0; kz < T; kz++) for (let ky = 0; ky < T; ky++) for (let kx = 0; kx < T; kx++) {
        const r2 = g(kx) ** 2 + g(ky) ** 2 + g(kz) ** 2, q = Math.round(Math.sqrt(r2)); if (q >= nR || kx === nR || g(kx) ** 2 + g(ky) ** 2 >= nR * nR) continue;
        const f = [0, 0, 0, 0]; for (let i = 0; i < n; i++) { const p = (kx * (job.x[i] | 0) + ky * (job.y[i] | 0) + kz * (job.z[i] | 0)) % T, o = 2 * job.h[i]; f[o] += w[i] * co[p]; f[o + 1] -= w[i] * si[p]; }
        const v = [f[0] * f[2] + f[1] * f[3], f[0] ** 2 + f[1] ** 2, f[2] ** 2 + f[3] ** 2];
        for (let k = 0; k < 3; k++) { if (g(kz) ** 2 >= FRC_AXIAL_COS2 * r2) ref[k * nR + q] += v[k]; ref[(3 + k) * nR + q] += v[k]; }
      }
      let worst = 0, coneWorst = 0; for (let k = 0; k < 6; k++) for (let q = 0; q < nR; q++) { const norm = ref[(k < 3 ? 1 : 4) * nR + q] || 1; worst = Math.max(worst, Math.abs(got[k * nR + q] - ref[k * nR + q]) / norm); if (k < 3 && q < 0.9 * nR) coneWorst = Math.max(coneWorst, Math.abs(cone[k * nR + q] - got[k * nR + q]) / norm); }
      out.cube = { worst, coneWorst };
      const expected = (n, sxy, sz, minCos) => { let lo = 1e-4, hi = 0.2; for (let it = 0; it < 60; it++) { const q = (lo + hi) / 2; let s = 0; for (let i = 0; i < 400; i++) { const c = minCos + (1 - minCos) * (i + 0.5) / 400; s += n / 2 * Math.exp(-4 * Math.PI ** 2 * q * q * (sxy * sxy * (1 - c * c) + sz * sz * c * c)); } s /= 400; if (s / (1 + s) > 1 / 7) lo = q; else hi = q; } return 2 / (lo + hi); };
      const run3 = async (sz, n = 8) => { const L = []; for (let i = 0; i < 6000; i++) { const x = 5000 * rnd(), y = 5000 * rnd(), z = 1500 * rnd(); for (let k = poisson(n); k > 0; k--) L.push({ x: 5 + (x + 10 * gauss()) / PX, y: 5 + (y + 10 * gauss()) / PX, z: z + sz * gauss() - 700, frame: (rnd() * 20000) | 0, lpx: 0.1, lpy: 0.1, photons: 1000, sigma: 1.3, bgstd: 1 }); }
        for (let i = 0; i < 3000; i++) L.push({ ...L[i], x: 5 + 50 * rnd(), y: 5 + 50 * rnd(), z: 900, zClamped: true });
        const t1 = performance.now(), prog = [], logs = []; await frcResolution(L, PX, 10, p => prog.push([p, performance.now()]), m => logs.push(m), 'blocks', true, true); frcTargetPixel = async () => ({ pixNm: 40, lpNm: 10, lpSrc: null });
        const t2 = performance.now(), prog2 = []; await frcResolution(L, PX, 10, p => prog2.push([p, performance.now()]), m => logs.push(m), 'blocks', true, true); frcTargetPixel = keep;
        // jump: the largest step that took 0.3 s or longer (a stage over in a few ms may jump, nobody sees the bar stand still)
        out.progress = [[prog, t1], [prog2, t2]].map(([v, t0]) => {
          const steps = v.map(([p, t], i) => ({ by: p - (i ? v[i - 1][0] : 0), ms: t - (i ? v[i - 1][1] : t0) })), max = l => l.reduce((m, q) => q.by > m.by ? q : m, { by: 0, ms: 0 });
          return { n: v.length, up: steps.every(q => q.by >= 0) && v.every(q => q[0] <= 1), largest: max(steps), jump: max(steps.filter(q => q.ms >= 300)), stillMs: Math.max(...steps.map(q => q.ms)), end: v.at(-1)[0] };
        });
        const t = performance.now(), q = await frcResolution(L, PX, 10, () => {}, () => {}, 'blocks', true), one = (r, c) => ({ res: r.res, err: r.resErr, expected: expected(n, 10, sz, c), tiles: r.tiles, occupied: r.tilesOccupied, pix: r.pixNm, tileNm: r.N * r.pixNm, locs: L.length, passes: 1, ms: performance.now() - t });
        return { axial: one(q.z3.axial, Math.cos(20 * Math.PI / 180)), shell: one(q.z3.shell, 0) }; };
      out.iso = await run3(10); out.aniso = await run3(40);
    }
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
  for (const s of ['blocks', 'random']) record(`5 frames per visit, linked, ${s}`, near(r.linked[s], 0.06), show(r.linked[s]));
  record('5 frames per visit, linked by NeNA when the precision is far too small', near(r.linked.gain1, 0.1), show(r.linked.gain1));
  record('5 frames per visit, linked by NeNA when the precision is 20 times too small', near(r.linked.gain1b, 0.1), show(r.linked.gain1b));
  record('which precision do the positions support', r.which.join() === 'reported,nena,none,moving', r.which.join());
  record('molecules on for 5000 frames, linked', near(r.stuck.true, 0.06), show(r.stuck.true));
  record('molecules on for 5000 frames, not linked: looks better', r.stuck.false.res < 0.8 * r.stuck.false.expected, show(r.stuck.false));
  record('resolution coarse for the tile', near(r.coarse, 0.05) && r.coarse.passes > 1, show(r.coarse));
  record('first pixel too coarse', near(r.finer, 0.05) && r.finer.passes > 1, show(r.finer));
  record('sums of a cube', r.cube.worst < 1e-5 && r.cube.coneWorst < 1e-5, JSON.stringify(r.cube));
  for (const k of ['iso', 'aniso']) for (const p of ['axial', 'shell']) record(`3D, σz = ${k === 'iso' ? 10 : 40} nm, ${p}`, near(r[k][p], 0.07), show(r[k][p]));
  record('one progress bar over all stages', r.progress.every(p => p.n > 20 && p.up && p.end === 1 && p.jump.by < 0.35), JSON.stringify(r.progress));
  console.log(`\nResults: ${writeResults('test-frc', { results })}`);
} finally { await browser.close(); }
if (failures.length) { console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`); process.exitCode = 1; }
else console.log('\nAll FRC checks passed.');
