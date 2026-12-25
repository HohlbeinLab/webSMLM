#!/usr/bin/env node
// The cell number of every localization (webSMLM.html, MODULE: spt, syncCellIds()): cell_id = the mask's label, -1 = in no
// cell (background, outside the mask, a cell outside Min./Max. cell area), without Track. Checked where it is read: the
// table and its filters, the reconstruction's rows, merged events, the exports, per-cell and whole-field tracks, a new
// mask, changed limits, moved positions, a dropped mask, a file's own numbers, and analyze(). CPU only.
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const same = (id, got, want) => {
  let ok = true; try { assert.deepEqual(got, want); } catch { ok = false; }
  results.push({ id, ok, got }); if (!ok) failures.push(id);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};

// A 40×20 mask: cell 1 = 10×10 px at (2,2), cell 7 = 4×5 px at (20,2) (labels need not be consecutive).
const W = 40, H = 20, mask = new Uint16Array(W * H);
for (let y = 2; y < 12; y++) for (let x = 2; x < 12; x++) mask[y * W + x] = 1;
for (let y = 2; y < 7; y++) for (let x = 20; x < 24; x++) mask[y * W + x] = 7;
const maskBytes = Buffer.from(encodeMultiFrameTiff16([mask], W, H));
// Localizations in nm at 100 nm/px, pixel-edge frame: two frames each in cell 1, in cell 7, between them, and one outside the mask.
const spots = [[1, 550, 550, 900], [2, 560, 550, 1000], [1, 2150, 450, 800], [2, 2160, 450, 700], [1, 1500, 1500, 600], [2, 1510, 1500, 500], [1, 4350, 300, 400]];
const csv = (extra = '', cell = () => '') => Buffer.from(`"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"${extra}\n` +
  spots.map(([f, x, y, n], i) => `${i + 1},${f},${x},${y},130,${n},5,2,10${cell(i)}`).join('\n') + '\n');

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__ids = () => lastResult.locs.map(L => L.cell_id === undefined ? null : L.cell_id);
    window.__filter = s => { openTable(); $('tableFilter').value = s; commitFilter(); return _tableFiltered ? _tableFiltered.length : null; };
    window.__set = (id, v) => { $(id).value = v; $(id).dispatchEvent(new Event('change')); };
    window.__close = () => $('tableModal').classList.remove('open');
    window.__log = () => logHistory.filter(e => e.type !== 'cmd' && e.type !== 'term').map(e => e.text).join('\n');
  });
  const load = async (name, buffer) => {
    await page.setInputFiles('#file', { name, mimeType: 'text/csv', buffer });
    await page.waitForFunction(() => lastResult?.locs.length === 7 && srFull);
  };
  const loadMask = async (buffer = maskBytes) => {
    await page.evaluate(() => { window.__old = segmentedImageLabels; });
    await page.setInputFiles('#segFile', { name: 'mask.tif', mimeType: 'image/tiff', buffer });
    await page.waitForFunction(() => segmentedImageLabels && segmentedImageLabels !== window.__old && !segPending);
  };
  await page.evaluate(() => { __set('pxnm', '100'); });
  await load('locs.csv', csv());

  // 1. Without a mask there is no column; a filter on it says what is missing.
  same('no mask: no cell column', await page.evaluate(() => { openTable(); return _tableData.cols.includes('cell_id'); }), false);
  same('no mask: a cell_id filter names the reason', await page.evaluate(() => { __filter('cell_id > 0'); return [/segmentation mask/.test($('tableCount').textContent), _tableFilters.length]; }), [true, 0]);

  // 2. A mask: numbers without Track, -1 = none (also outside the mask).
  await page.evaluate(() => { __filter('intensity > 450'); __close(); });
  await loadMask();
  await page.evaluate(() => { __set('segAreaMin', '0'); __set('segAreaMax', ''); });
  same('a new mask keeps the table filters that are there', await page.evaluate(() => _tableFilters.map(f => f.expr)), ['intensity > 450']);
  await page.evaluate(() => resetFilters());
  same('table: cell_id is the mask label, -1 = none', await page.evaluate(() => { openTable(); return [_tableData.cols.slice(-2), __ids(), lastResult.locs.map(L => L.cell_area), lastSpt]; }),
    [['cell_id', 'cell_area'], [1, 1, 7, 7, -1, -1, -1], [100, 100, 20, 20, -1, -1, -1], null]);

  // 3. Filters reach the rows that are drawn and exported.
  same('filter cell_id > 0', await page.evaluate(() => [__filter('cell_id > 0'), renderLocs.length]), [4, 4]);
  same('filter cell_id = -1: everything in no cell', await page.evaluate(() => { resetFilters(); const n = __filter('cell_id = -1'); resetFilters(); __filter('cell_id > 0'); return n; }), 3);
  same('filters stack: cell_id = 7', await page.evaluate(() => [__filter('cell_id = 7'), renderLocs.length]), [2, 2]);

  // 4. The area limits: a cell outside them is none, and the filter follows without touching the table.
  same('limits: cell 7 (20 px) below Min. cell area → -1, the filter is applied again',
    await page.evaluate(() => { __close(); __set('segAreaMin', '50'); return [__ids(), renderLocs.length]; }), [[1, 1, -1, -1, -1, -1, -1], 0]);
  same('limits back', await page.evaluate(() => { __set('segAreaMin', '0'); return [__ids(), renderLocs.length]; }), [[1, 1, 7, 7, -1, -1, -1], 2]);
  await page.evaluate(() => resetFilters());

  // 5. Exports, without the table having been opened for these localizations.
  same('CSV and .smlm columns', await page.evaluate(async () => {
    syncCellIds(); const text = buildCsvText(lastResult.locs, 100, 1.3).parts.join(''), head = text.split('\n')[0];
    const at = head.split(',').indexOf('"cell_id"'), rows = text.trim().split('\n').slice(1).map(r => +r.split(',')[at]);
    const back = await parseLocTableFile(new File([await buildSmlmBlob(lastResult.locs, 100, 1.3, 'x.smlm', () => {})], 'x.smlm'), { onLog: () => {}, onProgress: () => {} });
    return [rows, back.locs.map(L => L.cell_id)];
  }), [[1, 1, 7, 7, -1, -1, -1], [1, 1, 7, 7, -1, -1, -1]]);

  // 6. Merged events lie in the cell of their averaged position.
  same('merged events carry the number', await page.evaluate(() => {
    __filter('tempClusteringXY < 50'); const r = _tableData.base.map(L => [L.nMerged, L.cell_id]).sort((a, b) => a[0] - b[0] || a[1] - b[1]); resetFilters(); return r;
  }), [[1, -1], [2, -1], [2, 1], [2, 7]]);

  // 7. Positions that move get their number from the mask again.
  same('moved positions are looked up again', await page.evaluate(() => {
    __filter('cell_id = 1'); for (const L of lastResult.locs.slice(2, 4)) L.x -= 15; pcForgetIndex(); refreshCellIds();
    const r = [__ids(), renderLocs.length]; for (const L of lastResult.locs.slice(2, 4)) L.x += 15; pcForgetIndex(); resetFilters(); return r;
  }), [[1, 1, 1, 1, -1, -1, -1], 4]);

  // 8. Tracks of the whole field keep the numbers and survive a new mask; the track table has the cell.
  same('whole-field Track: numbers stay, track table has the cell', await page.evaluate(async () => {
    lastResult.locs.splice(6, 1); __set('sptSearchRange', '100'); await runSptTrack(); openTrackTable();
    return [lastSpt.usedSegmentation, _trackTableData.rows.map(r => r.cell_id).sort((a, b) => a - b), buildSptSummaryCsvText(_trackTableData.rows).split('\n')[0].endsWith(',"cell_id"')];
  }), [false, [-1, 1, 7], true]);
  same('a new mask renumbers but keeps whole-field tracks', await page.evaluate(() => {
    $('trackTableModal').classList.remove('open');
    acceptSegmentation(segmentedImageLabels.arr.map(v => v === 7 ? 3 : v), 40, 20, 'imported'); openTable();
    return [__ids(), !!lastSpt, lastResult.locs.every(L => L.track_id >= 0)];
  }), [[1, 1, 3, 3, -1, -1], true, true]);

  // 9. Per-cell Track: the same numbers, kept with the tracks when the limits change, gone with the next mask.
  same('per-cell Track gives the same numbers', await page.evaluate(async () => {
    __close(); $('segFilterTracks').checked = true; await runSptTrack(); const t = __ids().sort((a, b) => a - b);
    __set('segAreaMin', '50'); openTable(); const kept = __ids().sort((a, b) => a - b); __set('segAreaMin', '0');
    return [lastSpt.usedSegmentation, t, kept, lastResult.locs.filter(L => L.track_id >= 0).length];
  }), [true, [-1, -1, 1, 1, 3, 3], [-1, -1, 1, 1, 3, 3], 4]);

  // 10. The mask goes: the numbers and the filters on them go too, other filters stay.
  same('mask dropped: numbers and their filters go, others stay', await page.evaluate(async () => {
    $('segFilterTracks').checked = false; await runSptTrack(); __filter('cell_id > 0'); __filter('intensity > 750'); __close();
    clearSegmentationResult(true);
    return [__ids().every(v => v === null), _tableFilters.map(f => f.expr), renderLocs.length, /Table filter cell_id > 0 removed/.test(__log())];
  }), [true, ['intensity > 750'], 3, true]);

  // 11. A file's own numbers stay as long as there is no mask, also when a mask attempt comes to nothing.
  await load('withcells.csv', csv(',"cell_id","cell_area [px]"', i => i < 2 ? ',5,60' : ',-1,-1'));
  same('numbers from a file are kept without a mask', await page.evaluate(() => { clearSegmentationResult(true); openTable(); const n = __filter('cell_id = 5'); __close(); return [__ids(), n]; }), [[5, 5, -1, -1, -1, -1, -1], 2]);

  // 12. Headless: with a mask but without sptTrack, in the filters and in merged events.
  const head = await page.evaluate(async ({ m, c }) => {
    const f = (b, n) => new File([Uint8Array.from(atob(b), x => x.charCodeAt(0))], n), lines = [];
    const cfg = { file: f(c, 'locs.csv'), segmentationFile: f(m, 'mask.tif'), pxnm: 100, segAreaMin: 0, useGpu: false, onLog: s => lines.push(s) };
    const a = await window.webSMLM.analyze(cfg), b = await window.webSMLM.analyze({ ...cfg, file: f(c, 'locs.csv'), segmentationFile: f(m, 'mask.tif'), tableFilters: ['tempClusteringXY < 50', 'cell_id > 0'] });
    return { ids: a.locs.map(L => L.cell_id), spt: a.spt, csv: a.csvText.split('\n')[0].includes('"cell_id"'), events: b.locs.map(L => L.cell_id).sort((x, y) => x - y), line: lines.some(l => l.startsWith('4/7 localization(s) lie in a cell')) };
  }, { m: maskBytes.toString('base64'), c: csv().toString('base64') });
  same('analyze() with segmentationFile, no sptTrack', head, { ids: [1, 1, 7, 7, -1, -1, -1], spt: null, csv: true, events: [1, 7], line: true });

  // 13. Cost on 1,000,000 localizations (a note, not a limit).
  const ms = await page.evaluate(() => {
    const rows = Array.from({ length: 1e6 }, (_, i) => ({ x: i % 40, y: i % 20, frame: 0, photons: 1 })), M = { arr: new Int32Array(800).fill(1), w: 40, h: 20 }, t = performance.now();
    markCells(rows, M, new Map([[1, 800]])); return performance.now() - t;
  });
  console.log(`  note 1,000,000 localizations marked in ${ms.toFixed(0)} ms`); results.push({ id: 'mark-1M-ms', ok: true, ms });
} finally { await browser.close(); }
writeResults('test-cell-column', { results, failures });
if (failures.length) { console.error(`FAILED: ${failures.join('; ')}`); process.exit(1); }
console.log('PASS cell column');
