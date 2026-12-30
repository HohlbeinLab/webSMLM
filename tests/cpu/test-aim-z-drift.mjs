#!/usr/bin/env node
// AIM drift correction on 3D localizations whose z fills the whole calibrated range, as in a thick sample: what is seen
// at one time is a fixed z window through a drifting structure, so the histogram of z alone does not move.
//   1. z drift several hundred nm long is recovered, on the first segment too;
//   2. a first segment with few localizations, mostly noise (laser not on yet), and a gap do not get a random shift, in x/y or z;
//   3. the grid that has to widen its columns to fit in memory still recovers the drift;
//   4. without z drift the estimate stays flat, and Stop applies nothing.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };

const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(async () => {
    const N = 10000, PX = 100, FOV = 100, WIN = 600;
    const rnd = mulberry32(5), gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
    // sites spread over far more z than the ±600 nm that can be localized at a time
    const sites = Array.from({ length: 3000 }, () => [5 + (FOV - 10) * rnd(), 5 + (FOV - 10) * rnd(), -2000 + 4000 * rnd()]);
    const make = (drift, perFrame, noise = () => 0) => {   // noise(f): false detections at random positions
      const locs = [];
      for (let f = 0; f < N; f++) { const [dx, dy, dz] = drift(f);
        for (let n = perFrame(f) * (0.5 + rnd()); n > rnd(); n--) {
          const s = sites[(rnd() * sites.length) | 0], z = s[2] + dz + 35 * gauss();
          if (Math.abs(z) < WIN) locs.push({ frame: f, x: s[0] + (dx + 8 * gauss()) / PX, y: s[1] + (dy + 8 * gauss()) / PX, z, zClamped: false, photons: 1000 });
        }
        for (let n = noise(f); n > rnd(); n--) locs.push({ frame: f, x: FOV * rnd(), y: FOV * rnd(), z: WIN * (2 * rnd() - 1), zClamped: false, photons: 1000 }); }
      return locs;
    };
    const cfg = { driftMethod: 'aim', driftSeg: 100, driftRoi: 120, driftZ: true, samplePct: 100 };
    const run = async (locs, drift, hooks = {}) => {
      const logs = [], out = await driftCore(locs, PX, cfg, { onLog: s => logs.push(s), onProgress: () => {}, ...hooks });
      const d = out.drift, err = (rec, i) => { const e = []; for (let f = 50; f < N - 50; f += 10) e.push(rec[f] * (i < 2 ? PX : 1) + drift(f)[i]);
        const m = e.slice().sort((a, b) => a - b)[e.length >> 1]; return { rms: Math.sqrt(e.reduce((a, v) => a + (v - m) ** 2, 0) / e.length), max: Math.max(...e.map(v => Math.abs(v - m))) }; };
      return { n: locs.length, stopped: !!out.stopped, x: err(d.fdx, 0), y: err(d.fdy, 1), z: d.fdz && err(d.fdz, 2), logs: logs.join('\n') };
    };
    const D = f => [40 * f / N, 30 * Math.sin(3 * f / N), 600 * f / N + 60 * Math.sin(8 * f / N)], flat = f => [40 * f / N, 0, 0], many = () => 30;
    const out = {};
    out.drift = await run(make(D, many), D);
    out.sparse = await run(make(D, f => f < 100 ? 0.1 : f >= 5000 && f < 5300 ? 0 : 30, f => f < 100 ? 1.5 : 0), D);
    const keep = DRIFT_GRID_MAX_BYTES; DRIFT_GRID_MAX_BYTES = 400000;
    out.widened = await run(make(D, many), D);
    DRIFT_GRID_MAX_BYTES = keep;
    out.flat = await run(make(flat, many), flat);
    const L = make(D, many), z0 = L.map(l => l.z); let calls = 0;
    out.stop = await run(L, D, { shouldStop: () => ++calls > 250 });
    out.stop.untouched = L.every((l, i) => l.z === z0[i]);
    return out;
  });
  const show = q => q && `rms ${q.rms.toFixed(1)}, max ${q.max.toFixed(1)} nm`;
  const good = (q, rms, max) => !!q && q.rms < rms && q.max < max;
  record('z drift of 600 nm recovered', good(r.drift.z, 10, 30), `${show(r.drift.z)} (${r.drift.n} locs)`);
  record('x/y drift recovered', good(r.drift.x, 5, 15) && good(r.drift.y, 5, 15), `x ${show(r.drift.x)}; y ${show(r.drift.y)}`);
  record('sparse first segment and gap: x/y', good(r.sparse.x, 5, 15) && good(r.sparse.y, 5, 15), `x ${show(r.sparse.x)}; y ${show(r.sparse.y)}`);
  record('sparse first segment and gap: z', good(r.sparse.z, 10, 30), show(r.sparse.z));
  record('widened columns', /columns widened/.test(r.widened.logs) && good(r.widened.z, 20, 60), show(r.widened.z));
  record('no z drift stays flat', good(r.flat.z, 10, 25), show(r.flat.z));
  record('Stop applies nothing', r.stop.stopped && r.stop.untouched);
  console.log(`\nResults: ${writeResults('test-aim-z-drift', { results })}`);
} finally { await browser.close(); }
if (failures.length) { console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`); process.exitCode = 1; }
else console.log('\nAll AIM z drift checks passed.');
