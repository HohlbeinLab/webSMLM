#!/usr/bin/env node
// What ends or rejects during Localize works the same on every path:
//   1. A worker that crashes ends the Run with an error, on the CPU pool, with GPU fits and with FTM (in its filter and in
//      its detect phase); the buttons come back and the next Run, on a fresh pool, gives the undisturbed result.
//   2. The memory guard (Total memory budget) stops a Run whose localizations outgrow it, with CPU and with GPU fits.
//   3. CPU and GPU fits share one accept rule: no fit pinned at a width bound or beyond the drift gate, near-equal counts.
//   4. An MLE Run on a movie scaled to 0–1 says that its counts can't be photons; one in photons doesn't.
//   5. A Run whose movie can't be read to the end keeps what it found, by frame, shown whole and marked as incomplete.
//   6. A refused Run (3D method without calibration) leaves the current result alone; a Pixel size changed during a Run applies.
//   7. The timing lines share one total, and FTM without Web Workers is reported as fitted on the CPU.
// GPU parts are skipped without WebGPU.
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };

const { browser, page } = await launchPage({ headless: true });
try {
  const gpu = (await checkGpu(page)).available;
  if (!gpu) console.log('  GPU parts: SKIP (WebGPU unavailable)');
  const paths = gpu ? [['CPU', false], ['GPU', true]] : [['CPU', false]];
  await page.evaluate(() => {
    window._set = o => { for (const [k, v] of Object.entries(o)) { const el = PARAMS[k].id && $(PARAMS[k].id);
      if (!el) { paramOverrides[k] = v; continue; }
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v; el.dispatchEvent(new Event('change')); } };
    window._within = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r('timeout'), ms))]);
    window._logText = () => JSON.stringify(logHistory);
  });
  const set = o => page.evaluate(o => _set(o), o);
  const simulate = o => page.evaluate(async o => { _set(o); await runSimulation(); }, { simulation_seed: 5, simulation_psfModel: 'gaussian',
    simulation_structureType: 'uniform3D', gain: 0.34, camoffset: 100, shapeTest: false, workerMinTotalPx: 1, workerMinPxFrame: 1, ...o });

  // ---- 1. crashed worker ----
  await simulate({ frames: 300, dens: 0.3 });
  for (const [name, useGpu, ftm, crashOn] of [['CPU pool', false, false, 'frames'], ['GPU fit', true, false, 'frames'],
    ['FTM filter', false, true, 'any'], ['FTM detect, CPU', false, true, 'frames'], ['FTM detect, GPU fit', true, true, 'frames']]) {
    if (useGpu && !gpu) continue;
    await set({ method: 'gaussmle', useGpu, ftmEnabled: ftm, ftmWindow: 50 });
    const r = await page.evaluate(async crashOn => {
      await run(); const want = lastResult.locs.length;
      const pool = await getPool(); if (!pool) return { skipped: true };
      pool[0].terminate();                                             // replaced by one that throws on its first (detect) job
      pool[0] = new Worker(URL.createObjectURL(new Blob([workerSource() + `;const _job=onmessage;onmessage=e=>{ if('${crashOn}'==='any'||e.data.frames) throw new Error('boom'); _job(e); };`])));
      logHistory.length = 0;
      const ended = await _within(run().then(() => 'ended', e => 'rejected: ' + e.message), 15000);
      const o = { ended, error: /!!![^"]*boom/.test(_logText()), idle: !$('runBtn').disabled && $('stopBtn').disabled, want };
      if (ended === 'timeout') return o;
      const again = await _within(run().then(() => 'ended'), 60000);
      return { ...o, again, got: lastResult?.locs.length, fresh: _pool !== pool };
    }, crashOn);
    if (r.skipped) { console.log(`  ${name}: SKIP (no Web Workers here)`); continue; }
    record(`${name}: a crashed worker ends the Run with an error, the next Run is undisturbed`,
      r.ended === 'ended' && r.error && r.idle && r.again === 'ended' && r.got === r.want && r.want > 0 && r.fresh, JSON.stringify(r));
    if (r.ended === 'timeout') throw new Error('the Run never ended; the remaining checks need a working page');
  }
  await set({ ftmEnabled: false });

  // ---- 3. one accept rule (dim emitters: many borderline fits) ----
  if (gpu) {
    await simulate({ frames: 400, dens: 0.3, phot: 300, simbg: 20 });
    for (const method of ['gaussmle', 'mle3d']) for (const winr of [3, 4]) {
      const r = {};
      for (const [name, useGpu] of paths) {
        await set({ method, useGpu, localize3D: false, winr2d: winr, winr3d: winr });
        r[name] = await page.evaluate(async () => { await run(); const L = lastResult.locs, w = l => l.sx ? [l.sx, l.sy] : [l.sigma];
          return { n: L.length, pinned: L.filter(l => w(l).some(s => s <= MLE_MIN_SIGMA + 1e-6 || s >= MLE_MAX_SIGMA - 1e-6)).length }; });
      }
      record(`${method}, fit radius ${winr}: CPU and GPU accept the same fits`, r.CPU.pinned === 0 && r.GPU.pinned === 0
        && r.CPU.n > 1000 && Math.abs(r.GPU.n - r.CPU.n) <= 0.001 * r.CPU.n, JSON.stringify(r));
    }
  }

  // ---- 4. counts that cannot be photons ----
  await simulate({ frames: 40, dens: 0.1, phot: 2000, simbg: 10 });
  const low = await page.evaluate(async () => { const out = {}, frames = await stack.getFrames(0, stack.n);
    for (const [k, d] of [['photons', 1], ['scaled', 65535]]) { const said = [], st = { w: stack.w, h: stack.h, n: stack.n, px: stack.px, getFrames: async (a, b) => frames.slice(a, b).map(f => f.map(v => (v - 100) * 0.34 / d)) };
      await runCore({ ...buildConfigFromParams(), method: 'gaussmle', gain: 1, camoffset: 0 }, st, {}, { onLog: m => said.push(m), onProgress: () => {} }); out[k] = /need photon counts/.test(said.join()); } return out; });
  record('a movie scaled to 0–1 is reported, one in photons is not', low.scaled && !low.photons, JSON.stringify(low));

  // ---- 5. unreadable movie ----
  await simulate({ frames: 600, dens: 0.3, phot: 2000, simbg: 10 });
  await set({ method: 'gaussmle', useGpu: false, srPreviewMs: 1 });
  for (const [name, o] of [['CPU pool', { useGpu: false, workerMinFrames: 1 }], ['one thread', { useGpu: false, workerMinFrames: 1e9 }], ...(gpu ? [['GPU', { useGpu: true, workerMinFrames: 1 }]] : [])]) {
    await set(o);
    const r = await page.evaluate(async () => {
      await run(); const want = lastResult.locs.length, read = stack.getFrames; logHistory.length = 0;
      stack.getFrames = async (a, b) => { if (a >= 320) throw new Error('disk gone'); return read.call(stack, a, b); };
      await run(); stack.getFrames = read; await _within(new Promise(r => setTimeout(r, 300)), 400);
      const L = lastResult.locs, shown = $('srInfo').textContent.split(' ')[0].replace(/\D/g, '');
      return { want, kept: L.length, shown: +shown, sorted: L.every((l, i) => !i || l.frame >= L[i - 1].frame), incomplete: lastResult.incomplete, said: /The result is incomplete: [^"]*?kept/.exec(_logText())?.[0], failed: /Run failed[^"]*disk gone/.test(_logText()), idle: !$('runBtn').disabled }; });
    record(`${name}: a Run that can't read on keeps a marked, sorted, fully shown part`, r.failed && r.incomplete && r.sorted && r.kept > 100 && r.kept < r.want && r.shown === r.kept && !!r.said && r.idle, JSON.stringify(r));
  }
  await set({ useGpu: false, workerMinFrames: 1 });

  // ---- 6. refusal, Pixel size ----
  const keep = await page.evaluate(async () => { await run(); const L = lastResult; lastDrift = { fake: 1 }; $('zmin').value = 5; _set({ method: 'mle3d', localize3D: true });
    await run(); const o = { same: lastResult === L, drift: !!lastDrift, zmin: $('zmin').value, idle: !$('runBtn').disabled }; lastDrift = null; $('zmin').value = ''; _set({ method: 'gaussmle' }); return o; });
  record('a refused Run leaves the result alone', keep.same && keep.drift && keep.zmin === '5' && keep.idle, JSON.stringify(keep));
  const px = await page.evaluate(async () => { const before = paramValue('pxnm'), p = run(); await new Promise(r => setTimeout(r, 60)); const during = $('runBtn').disabled; _set({ pxnm: 80 }); await p; const o = { during, px: lastResult.px }; _set({ pxnm: before }); return o; });
  record('a Pixel size changed during a Run applies to its result', px.during && px.px === 80, JSON.stringify(px));

  // ---- 7. timing lines ----
  const share = await page.evaluate(async () => { const said = [], r = await runCore({ ...buildConfigFromParams(), useGpu: false }, stack, {}, { onLog: m => said.push(m), onProgress: () => {} });
    const pct = k => +said.find(m => m.startsWith(k)).match(/(\d+)%/)[1], n = (await getPool()).length, t = r.timings; return { detect: pct('detect'), fit: pct('fit '), want: [100 * t.tDetect / n / t.dt, 100 * t.tFit / n / t.dt].map(Math.round) }; });
  record('detect and fit are shares of the same wall time', Math.abs(share.detect - share.want[0]) <= 1 && Math.abs(share.fit - share.want[1]) <= 1, JSON.stringify(share));
  if (gpu) {
    const r = await page.evaluate(async () => { const ping = pingWorker, said = []; resetPool(); pingWorker = async () => ({ pong: 0, err: 'blocked' });
      const x = await runCore({ ...buildConfigFromParams(), useGpu: true, ftmEnabled: true, ftmWindow: 50 }, stack, {}, { onLog: m => said.push(m), onProgress: () => {} }); pingWorker = ping; _pool = undefined;
      return { n: x.locs.length, path: x.stageTimings.fit.path, ms: Math.round(x.stageTimings.fit.ms), said: said.some(m => /GPU fit not used/.test(m)) }; });
    record('FTM without Web Workers is reported as fitted on the CPU', r.n > 100 && r.path === 'cpu' && r.ms > 0 && r.said, JSON.stringify(r));
  }

  // ---- 2. memory guard ----
  await simulate({ frames: 1500, dens: 1, phot: 2000, simbg: 10 });
  await set({ method: 'gaussmle', mag: 2 });
  // a budget just above the movie cache (98 MB)
  for (const [name, useGpu] of paths) {
    await set({ useGpu, memBudgetGB: 0.1 });
    const r = await page.evaluate(async () => { logHistory.length = 0; await run();
      return { locs: lastResult.locs.length, lastFrame: 1 + lastResult.locs.reduce((m, l) => Math.max(m, l.frame), 0), frames: stack.n, autoStop: /Auto-stopping/.test(_logText()) }; });
    record(`${name} fits: the memory guard stops the Run`, r.autoStop && r.locs > 0 && r.lastFrame < r.frames, JSON.stringify(r));
  }
} catch (e) { record('run completed', false, e.message); }
finally { await browser.close(); }

writeResults('test-run-guards', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
if (failures.length) { console.error('Run guard checks failed.'); process.exit(1); }
console.log('Run guard checks passed.');
