#!/usr/bin/env node
// What the detect/fit workers and the GPU fit batches do when something interferes:
//   1. Scrubbing and changing settings with the FTM view on during a Run (both correct the shown frame, on the Run's workers
//      if they could): the Run ends with the undisturbed result. A Run started while a preview is under way does too.
//   2. A message that can't be sent to a worker (out of memory) ends Localize and Simulate movie with an error; the next
//      Run is undisturbed. The same for a GPU batch whose memory can't be had.
//   3. Workers that answer late (busy page) are used, and a start that was given up is tried again.
//   4. Batches read back out of order give the same order of localizations, and a slow GPU holds detection back.
// GPU parts are skipped without WebGPU. Usage: test-worker-jobs.mjs [--only=1|2|3|4]
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const only = (process.argv.find(a => a.startsWith('--only=')) || '').slice(7);
const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id} — ${JSON.stringify(detail)}`); };

async function part(name, title, body) {
  if (only && only !== name) return;
  const { browser, page } = await launchPage({ headless: true });
  try {
    const gpu = (await checkGpu(page)).available;
    if (!gpu) console.log(`  part ${name}, GPU: SKIP (WebGPU unavailable)`);
    await page.evaluate(() => {
      window._set = o => { for (const [k, v] of Object.entries(o)) { const el = PARAMS[k].id && $(PARAMS[k].id);
        if (!el) { paramOverrides[k] = v; continue; }
        if (el.type === 'checkbox') el.checked = !!v; else el.value = v; el.dispatchEvent(new Event('change')); } };
      window._wait = ms => new Promise(r => setTimeout(r, ms));
      window._end = (p, ms) => Promise.race([p.then(() => 'ended', e => 'rejected: ' + e.message), _wait(ms).then(() => 'timeout')]);
      window._go = async (ms = 20000) => { const from = logHistory.length, end = await _end(run(), ms), said = JSON.stringify(logHistory.slice(from));
        let h = 0; for (const l of lastResult?.locs || []) h = (h * 31 + Math.round(l.frame * 7919 + l.x * 13e3 + l.y * 101e3)) % 2147483647;
        return { end, n: lastResult?.locs.length, sum: h, failed: /!!! Run failed[^"]*/.exec(said)?.[0], idle: !$('runBtn').disabled && $('stopBtn').disabled }; };
    });
    const simulate = o => page.evaluate(async o => { _set(o); await runSimulation(); }, { simulation_seed: 5, simulation_psfModel: 'gaussian', simulation_structureType: 'uniform3D',
      gain: 0.34, camoffset: 100, shapeTest: false, method: 'gaussmle', frames: 1200, dens: 0.6, detection_wavelet_thr: 3, gpuBatchMb: 1, workerMinTotalPx: 1, workerMinPxFrame: 1, ...o });
    await body({ page, gpu, simulate });
  } catch (e) { record(title + ': completed', false, e.message); }
  finally { await browser.close(); }
}

await part('1', 'preview during a Run', async ({ page, gpu, simulate }) => {
  await simulate({ ftmEnabled: true, ftmWindow: 50 });
  for (const useGpu of gpu ? [false, true] : [false]) {
    const r = await page.evaluate(async useGpu => {
      _set({ useGpu }); rawFtmView = true;
      const want = await _go(), p = _go(); let shown = 0; const draw = drawRaw; drawRaw = (...a) => { shown++; return draw(...a); };
      for (let i = 0; i < 40 && $('runBtn').disabled; i++) { if (i % 8 === 7) _set({ detection_wavelet_thr: i % 16 === 7 ? 3.1 : 3 }); else { $('scrub').value = 20 * i; $('scrub').dispatchEvent(new Event('input')); } await _wait(20); }
      const got = await p; drawRaw = draw; _set({ detection_wavelet_thr: 3 });
      const again = await _go(); showFrame(300); const overlap = await _go();
      return { want, got, shown, again, overlap }; }, useGpu);
    const same = x => x.end === 'ended' && x.idle && x.n > 1000 && x.n === r.want.n && x.sum === r.want.sum;
    record(`${useGpu ? 'GPU' : 'CPU'} fits: scrubbing and settings during an FTM Run leave it alone`, same(r.want) && same(r.got) && r.shown > 0, r);
    record(`${useGpu ? 'GPU' : 'CPU'} fits: a Run started during a preview is undisturbed`, same(r.overlap), r.overlap);
  }
});

await part('2', 'work that cannot be handed over', async ({ page, gpu, simulate }) => {
  await simulate({});
  const cases = [['CPU', { useGpu: false, ftmEnabled: false }], ['FTM, CPU', { useGpu: false, ftmEnabled: true, ftmWindow: 50 }], ['GPU', { useGpu: true, ftmEnabled: false }], ['FTM, GPU', { useGpu: true, ftmEnabled: true, ftmWindow: 50 }]];
  for (const [name, o] of cases.filter(c => gpu || !c[1].useGpu)) {
    const r = await page.evaluate(async o => { _set(o); const want = await _go(); let k = 0;
      for (const w of await getPool()) { const post = w.postMessage; w.postMessage = function (m, t) { if (m.frames && ++k === 15) throw new DOMException('out of memory', 'DataCloneError'); return post.call(this, m, t || []); }; }
      const got = await _go(8000); return { want, got, next: got.end === 'timeout' ? null : await _go() }; }, o);
    record(`${name}: a message that can't be sent ends the Run with an error`, r.got.end === 'ended' && /out of memory/.test(r.got.failed) && r.got.idle && r.next.n === r.want.n && r.next.sum === r.want.sum && r.want.n > 1000, r);
    if (r.got.end === 'timeout') return;
  }
  if (gpu) {
    const r = await page.evaluate(async () => { _set({ useGpu: true, ftmEnabled: false, gpuBatchMb: 0.3 }); const e = await getGpuEngine(), mk = e.mkBuf; let k = 0;
      e.mkBuf = (...a) => { if (++k > 25) throw new RangeError('Array buffer allocation failed'); return mk(...a); }; const got = await _go(8000); e.mkBuf = mk; return { got, k, next: await _go() }; });
    record('GPU: a batch without memory ends the Run with an error', r.k > 25 && r.got.end === 'ended' && /allocation failed/.test(r.got.failed) && r.got.idle && r.next.end === 'ended' && !r.next.failed && r.next.n > 1000, r);
  }
  const s = await page.evaluate(async () => { _set({ useGpu: false }); let k = 0;
    for (const w of await getSimWorkerPool()) { const post = w.postMessage; w.postMessage = function (m, t) { if (m.simBatch && ++k === 9) throw new DOMException('out of memory', 'DataCloneError'); return post.call(this, m, t || []); }; }
    const from = logHistory.length, end = await _end(runSimulation(), 8000); return { end, said: /!!![^"]*out of memory[^"]*/.exec(JSON.stringify(logHistory.slice(from)))?.[0], idle: !$('simBtn')?.disabled }; });
  record('Simulate movie: a message that can\'t be sent ends it with an error', s.end === 'ended' && !!s.said && s.idle, s);
});

await part('3', 'slow start', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const p = getPool(); await _wait(0); const t = performance.now(); while (performance.now() - t < 3500); const busy = (await p)?.length;
    resetPool(); const ping = pingWorker; pingWorker = async () => ({ pong: 0, late: 1, err: 'timeout' }); const late = await getPool(); pingWorker = ping;
    return { busy, late: late === undefined, retry: (await getPool())?.length }; });
  record('workers are used after a late answer, and started again after a start that was given up', r.busy > 0 && r.late && r.retry === r.busy, r);
});

await part('4', 'slow readback', async ({ page, gpu, simulate }) => {
  if (!gpu) return;
  await simulate({ dens: 2, frames: 3000, gpuBatchMb: 0.3 });
  const r = await page.evaluate(async () => { _set({ useGpu: true }); const e = await getGpuEngine(), map = GPUBuffer.prototype.mapAsync, mk = e.mkBuf, out = []; let live = 0, peak = 0;
    e.mkBuf = (size, use, label) => { const b = mk(size, use, label); if (/:params$/.test(label)) { peak = Math.max(peak, ++live); const d = b.destroy; b.destroy = function () { live--; return d.call(this); }; } return b; };
    const delay = f => { GPUBuffer.prototype.mapAsync = async function (...a) { await map.apply(this, a); const ms = f(); if (ms) await _wait(ms); }; };
    for (const f of [() => 0, () => Math.random() * 120, () => Math.random() * 120, () => 250]) { delay(f); live = peak = 0; const x = await _go(40000); out.push({ ...x, batches: e.stats.dispatches, peak }); }
    GPUBuffer.prototype.mapAsync = map; e.mkBuf = mk; return out; });
  record('delayed readbacks give the same localizations in the same order', r.every(x => x.end === 'ended' && x.n === r[0].n && x.sum === r[0].sum) && r[0].n > 10000 && r[0].batches > 15, r);
  record('detection waits for a slow GPU', r[3].peak < 0.7 * r[3].batches, { batches: r[3].batches, mostAtOnce: r[3].peak });
});

writeResults(`test-worker-jobs${only ? '-' + only : ''}`, { results });
console.log(`  ${results.length - failures.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
console.log('Worker job checks passed.');
