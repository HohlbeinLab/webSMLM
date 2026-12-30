#!/usr/bin/env node
// Track again with other settings (webSMLM.html, sptCore()): D_coeff belongs to the last tracking only. Tracks shorter than
// Min track length and localizations in no track have none, in the table, the track table, a filter and the saved CSV. CPU only.
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id} — ${JSON.stringify(got)}`); };

// A 200×200 mask with one cell over the left half: in the per-cell Track the right half is in no track.
const mask = new Uint16Array(200 * 200);
for (let y = 5; y < 195; y++) for (let x = 5; x < 100; x++) mask[y * 200 + x] = 1;
const maskBytes = Buffer.from(encodeMultiFrameTiff16([mask], 200, 200));

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(async () => {
    window._set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    // Tracks of 1 to 20 localizations, one after the other in time.
    const rnd = mulberry32(7), rows = [];
    for (let t = 0; t < 200; t++) { let x = 1000 + 18000 * rnd(), y = 1000 + 18000 * rnd();
      for (let k = 0; k <= t % 20; k++) { rows.push([rows.length + 1, 1 + 30 * t + k, x, y, 130, 900, 5, 2, 5].join()); x += 100 * (rnd() - 0.5); y += 100 * (rnd() - 0.5); } }
    _set('pxnm', 100); _set('frametime', 0.01); _set('sptLocError', 5); _set('sptSearchRange', 300); _set('useGpu', false);
    await loadFiles([new File(['"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n' + rows.join('\n')], 't.csv')]);
    while (!srFull) await new Promise(r => setTimeout(r, 50));
    // Rows with a D, and those that must not have one, counted from the localizations and from the CSV.
    window._count = min => {
      const count = rs => { const n = new Map(); for (const r of rs) if (r.t >= 0) n.set(r.t, (n.get(r.t) || 0) + 1);
        const has = rs.filter(r => isFinite(r.D)), short = has.filter(r => r.t >= 0 && n.get(r.t) < min).length, none = has.filter(r => !(r.t >= 0)).length;
        return { rows: rs.length, withD: has.length, want: rs.filter(r => r.t >= 0 && n.get(r.t) >= min).length, untracked: rs.filter(r => !(r.t >= 0)).length, short, none }; };
      const lines = buildCsvText(lastResult.locs, lastResult.px).parts.join('').trim().split('\n'), head = lines[0].split(',').map(h => h.replace(/"/g, ''));
      const ti = head.indexOf('track_id'), di = head.findIndex(h => h.startsWith('D_coeff'));
      const tr = sptTrackSummary(lastResult.locs, lastResult.px);
      return { locs: count(lastResult.locs.map(L => ({ t: L.track_id, D: L.D_coeff ?? NaN }))),
        csv: count(lines.slice(1).map(l => { const c = l.split(','); return { t: +c[ti], D: di < 0 ? NaN : parseFloat(c[di]) }; })),
        tracks: { withD: tr.filter(r => isFinite(r.D_coeff)).length, short: tr.filter(r => isFinite(r.D_coeff) && r.n_locs < min).length },
        filter: (() => { openTable(); $('tableFilter').value = 'D_coeff > -1000'; commitFilter(); const n = _tableFiltered ? _tableFiltered.length : null; resetFilters(); $('tableModal').classList.remove('open'); return n; })() };
    };
  });
  const right = (r, set) => ['locs', 'csv'].every(k => r[k].withD === r[k].want && r[k].short === 0 && r[k].none === 0) && r.tracks.short === 0 && r.filter === r.locs.withD && r.locs.withD > 0 && set(r);

  const track = min => page.evaluate(async m => { _set('sptTrackLenMin', m); await runSptTrack(); return _count(m); }, min);
  const a = await track(2);
  check('Min track length 2: a D for every track of 2 or more', right(a, r => r.locs.withD > r.locs.rows * 0.9), a);
  const b = await track(10);
  check('again with 10: none for the shorter tracks', right(b, r => r.locs.withD < a.locs.withD), b);

  await track(2);
  await page.setInputFiles('#segFile', { name: 'mask.tif', mimeType: 'image/tiff', buffer: maskBytes });
  await page.waitForFunction(() => segmentedImageLabels && !segPending);
  await page.evaluate(() => { _set('segAreaMin', '0'); _set('segAreaMax', ''); _set('segFilterTracks', true); });
  const c = await track(2);
  check('again per cell: none for localizations in no track', right(c, r => r.locs.untracked > r.locs.rows * 0.2), c);
  const d = await page.evaluate(async () => { _set('frametime', 0.02); return _count(2); });
  check('a new frame time rescales D and adds none', right(d, r => r.locs.withD === c.locs.withD), d);
  const e = await page.evaluate(async () => { _set('sptTrackLenMin', 100); await runSptTrack(); openTable(); const cols = _tableData.cols.includes('D_coeff'); $('tableModal').classList.remove('open'); return { withD: lastResult.locs.filter(L => isFinite(L.D_coeff)).length, cols }; });
  check('no track long enough: no D at all', e.withD === 0, e);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-track-again', { results });
if (failures.length) { console.error(`Track again: ${failures.length} FAILED`); process.exit(1); }
console.log('Track again: PASS');
