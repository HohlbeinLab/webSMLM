#!/usr/bin/env node
// The microtubule cell field built in its background worker (buildMicrotubuleStructureAsync())
// gives exactly the same dye sites, in the same order, as the main-thread build, for fixed seeds. A window that needs more
// memory than the module has is refused with what to lower, and the next simulation works.
import { launchPage } from '../lib/launch.mjs';
import assert from 'node:assert/strict';

const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(async () => {
    $('simulation_structureType').value = 'microtubules'; $('simulation_structureType').dispatchEvent(new Event('change'));
    const out = [];
    for (const seed of [7, 424242]) {
      $('simulation_mt_seed').value = seed; $('simulation_mt_seed').dispatchEvent(new Event('change'));
      const a = await buildMicrotubuleStructureAsync(72, 72), b = buildMicrotubuleStructure(72, 72);
      let diff = a.length === b.length ? 0 : -1;
      if (!diff) for (let i = 0; i < a.length; i++) if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]) diff++;
      out.push({ seed, n: a.length, diff, worker: !!getCellFieldWorker() });
    }
    return out;
  });
  for (const o of r) {
    assert.ok(o.worker, 'cell-field worker available');
    assert.ok(o.n > 0 && o.diff === 0, `seed ${o.seed}: ${o.n} sites, ${o.diff} differ`);
    console.log(`  seed ${o.seed}: ${o.n.toLocaleString()} sites identical (worker vs main thread)`);
  }
  const big = await page.evaluate(async () => {
    const set = (id, v) => { $(id).value = v; $(id).dispatchEvent(new Event('change')); }, sim = async (fov, px) => { set('simulation_fov', fov); set('simulation_pxnm', px); logHistory.length = 0; await runSimulation(); return logHistory.map(e => String(e.text || '')).filter(t => t.startsWith('!!!')).join(' | '); };
    set('simulation_mt_seed', 1249); set('simulation_seed', 5); set('frames', 50);
    const refused = await sim(512, 200), small = await sim(64, 100);
    return { refused, small, n: stack && stack.n, w: stack && stack.w, worker: !!_cellFieldWorker };
  });
  assert.match(big.refused, /^!!! Simulate movie failed: a microtubule field of 113×113 µm .* needs more memory .*lower FOV \(pixels\)[^|]*$/, JSON.stringify(big));
  assert.ok(!/failed/.test(big.small) && big.n === 50 && big.w === 64 && big.worker, JSON.stringify(big));
  console.log('  a field that is too large: refused with the remedy, the next simulation runs in a new worker');
  console.log('Cell-field worker: PASS');
} finally { await browser.close(); }
