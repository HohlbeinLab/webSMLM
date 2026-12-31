#!/usr/bin/env node
// Live updates of the reconstruction during a Run (webSMLM.html, previewPacer(), zRange()): one slow preview, such as the first,
// must not hold back the next ones, a really slow render must; previews colour by depth from a sample, the final image does not.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — ${JSON.stringify(got)}`}`); };

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  const pace = await page.evaluate(() => { const run = a => { const p = previewPacer(800, 15000); return a.map(p); }; return { cold: run([1600, 100, 1200, 1100, 90]), slow: run([2000, 2100, 2200]), huge: run([9000]) }; });
  check('after a slow first preview the pace is that of the fast ones', JSON.stringify(pace.cold) === '[4800,800,800,800,800]', pace.cold);
  check('slow renders: 3 times their duration, at most the ceiling', JSON.stringify([pace.slow, pace.huge]) === '[[6000,6000,6000],[15000]]', pace);

  const z = await page.evaluate(() => {
    const rnd = mulberry32(3), locs = Array.from({ length: 400000 }, (_, i) => ({ x: 50 * rnd(), y: 50 * rnd(), frame: i, photons: 500, sigma: 1.3, z: i % 50 ? 800 * (rnd() - 0.5) : NaN }));
    const zs = locs.map(L => L.z).filter(isFinite).sort((a, b) => a - b), want = { lo: zs[Math.floor(zs.length * 0.01)], hi: zs[Math.floor(zs.length * 0.99)] };
    window._locs = locs; window._want = want;
    return { want, exact: zRange(locs), sample: zRange(locs, 'z', ZRANGE_PREVIEW_LOCS), none: zRange(locs, 'dist'), one: zRange([{ z: 1 }]) };
  });
  check('exact range = 1st and 99th percentile, without NaN', z.exact.lo === z.want.lo && z.exact.hi === z.want.hi && z.none === null && z.one === null, z);
  check('sampled range within 1 % of the depth', Math.abs(z.sample.lo - z.want.lo) < 8 && Math.abs(z.sample.hi - z.want.hi) < 8, z);
  const r = await page.evaluate(async () => { $('useGpu').checked = false; $('mag').value = 4;
    lastResult = { locs: _locs, w: 50, h: 50, px: 100, mag: 4, det: null };
    await rerender(true, true); const live = { ...lastResult.zr.z, sampled: lastResult._zrSampled, field: $('zmin').value };
    await rerender(true, false); return { live, final: { ...lastResult.zr.z, sampled: lastResult._zrSampled }, want: _want, field: [$('zmin').value, $('zmax').value] }; });
  check('a preview samples and leaves the z fields empty', r.live.sampled === true && r.live.field === '' && r.live.lo !== r.want.lo, r);
  check('the final image has the exact range, also in the z fields', r.final.sampled === false && r.final.lo === r.want.lo && r.final.hi === r.want.hi && +r.field[0] === Math.floor(r.want.lo) && +r.field[1] === Math.ceil(r.want.hi), r);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-sr-preview', { results });
if (failures.length) { console.error(`Live updates: ${failures.length} FAILED`); process.exit(1); }
console.log('Live updates: PASS');
