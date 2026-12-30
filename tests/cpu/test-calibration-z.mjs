#!/usr/bin/env node
// z from a simulated bead calibration, against the true z of a simulated movie with the same (non-Gaussian) PSF:
//   1. Calibrate measures the widths with the MLE fit the 3D methods use, with free and with fixed bead positions;
//   2. the systematic z error of Gauss MLE elliptical, Gauss MLE rotated elliptical and Phasor 3D stays small over ±400 nm;
//   3. a saved calibration gives the same model when loaded; an older file (least-squares widths) still loads, with a warning.
import { launchPage } from '../lib/launch.mjs';
import { simulateInPage } from '../lib/simulate.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };
const { browser, page } = await launchPage({ headless: true });
try {
  const cal = await page.evaluate(async () => {
    const set = (id, v) => { const el = $(id); if (el.type === 'checkbox') el.checked = v; else el.value = v; el.dispatchEvent(new Event('change')); };
    set('simulation_psfZernikePreset', 'astigModerate'); set('winr3d', 5); set('winr', 5); await runCalibrationSimulation();
    const f0 = +$('calRef').value, d = Math.round(450 / +$('calStep').value); $('calFirst').value = f0 - d; $('calLast').value = f0 + d;
    await runCalibration(); const free = cal3dW, z = cal3d, old = {}, json = buildCalibJson(calib), n = calib.pts.length;
    $('calFixedXY').checked = true; await locateBeadsForCalib(); await runCalibration(); const fixed = cal3dW;
    const load = async o => { logHistory.length = 0; await loadCalibrationJson(new File([JSON.stringify(o)], 'c.json')); return { w: cal3dW, warn: /least-squares fit/.test(JSON.stringify(logHistory)) }; };
    const back = await load(json); Object.assign(old, json); delete old.sigma_fit; const older = await load(old);
    window._w = free; window._z = z;
    return { n, free, fixed, fit: json.sigma_fit, back: JSON.stringify(back.w) === JSON.stringify(free) && !back.warn, older: !!older.w && !older.w.mle && older.warn };
  });
  record('the widths come from the MLE fit', cal.fit === 'mle' && cal.free.mle && cal.n > 300, `${cal.n} beads`);
  record('fixed bead positions give the same curves', cal.fixed.mle && ['qx', 'qy'].every(q => Math.abs(cal.fixed[q].c - cal.free[q].c) < 15 && Math.abs(cal.fixed[q].b - cal.free[q].b) < 3), JSON.stringify([cal.free.qx, cal.fixed.qx]));
  record('a saved calibration loads as it was', cal.back); record('an older file loads, with a warning', cal.older);
  await simulateInPage(page, { simulation_seed: 5, simulation_structureType: 'uniform3D', simulation_psfZernikePreset: 'astigModerate', simulation_zRange: 400, frames: 300, dens: 0.1, phot: 5000, simbg: 5 }, { writeFiles: false });
  const r = await page.evaluate(async () => {
    const gt = groundTruthByFrame(groundTruthEvents, stack.n, 0, stack.n - 1), out = {}, med = v => v.sort((a, b) => a - b)[v.length >> 1];
    for (const method of ['mle3d', 'gaussmleEll', 'phasor3d']) {
      const c = { ...buildConfigFromParams(), method, winr: 5, localize3D: true }, R = await runCore(c, stack, { zcal: _z, wcal: { ..._w, px: c.pxnm } }, { onLog: () => {}, onProgress: () => {} });
      const by = new Map(), bins = new Map(); for (const L of R.locs) { if (!by.has(L.frame)) by.set(L.frame, []); by.get(L.frame).push(L); }
      for (const [f, a] of gt) for (const g of a) { if (g.phot < 3000) continue; const L = (by.get(f) || []).find(L => Math.hypot(L.x - g.x, L.y - g.y) < 1); if (!L) continue;
        const b = Math.round(g.z / 100) * 100; if (!bins.has(b)) bins.set(b, []); bins.get(b).push(L.z - g.z); }
      out[method] = Object.fromEntries([...bins].filter(([, v]) => v.length >= 15).sort((a, b) => a[0] - b[0]).map(([b, v]) => [b, Math.round(med(v))]));
    }
    return out;
  });
  for (const [m, v] of Object.entries(r)) { const e = Object.values(v).map(Math.abs), mean = e.reduce((a, b) => a + b, 0) / e.length;   // least-squares bead widths: 42 nm
    record(`${m}: systematic z error below 30 nm on average over depth`, e.length >= 7 && mean < 30 && Math.max(...e) < 60, `${mean.toFixed(0)} nm ${JSON.stringify(v)}`); }
} catch (e) { record('run completed', false, e.message); }
finally { await browser.close(); }
writeResults('test-calibration-z', { results });
console.log(`  ${results.length - failures.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
console.log('Calibration z checks passed.');
