#!/usr/bin/env node
// channel_id (webSMLM.html, LOC_COLUMNS): the colour channel a localization file gives its rows. Read from a "channel" or
// "channel_id" column, a table column and filter only when present, written to every format, and localizations of different
// channels are neither merged (temporal clustering) nor linked (Track). CPU only.
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const same = (id, got, want) => {
  let ok = true; try { assert.deepEqual(got, want); } catch { ok = false; }
  results.push({ id, ok, got }); if (!ok) failures.push(id);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
// Two spots on two frames each. Spot A is channel 0 in both frames, spot B changes from 0 to 1.
const rows = [[1, 500, 500, 0], [2, 505, 500, 0], [1, 2500, 500, 0], [2, 2505, 500, 1]];
const csv = name => Buffer.from(`"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"${name ? `,"${name}"` : ''}\n` +
  rows.map(([f, x, y, c], i) => `${i + 1},${f},${x},${y},130,900,5,2,10${name ? `,${c}` : ''}`).join('\n') + '\n');

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  const load = async name => {
    await page.evaluate(() => { $('pxnm').value = '100'; lastResult = null; });
    await page.setInputFiles('#file', { name: 'l.csv', mimeType: 'text/csv', buffer: csv(name) });
    await page.waitForFunction(() => lastResult?.locs.length === 4 && srFull);
  };
  await load('');
  same('no channel in the file: no column, and a filter says so', await page.evaluate(() => {
    openTable(); $('tableFilter').value = 'channel_id = 1'; commitFilter();
    return [_tableData.cols.includes('channel_id'), /no channel number/.test($('tableCount').textContent), _tableFilters.length];
  }), [false, true, 0]);
  for (const name of ['channel', 'channel_id']) {
    await load(name);
    same(`column "${name}" is read, shown and filtered`, await page.evaluate(() => {
      openTable(); const has = _tableData.cols.includes('channel_id'); $('tableFilter').value = 'channel_id = 1'; commitFilter();
      const n = renderLocs.length; resetFilters(); return [lastResult.locs.map(L => L.channel_id), has, n];
    }), [[0, 0, 0, 1], true, 1]);
  }
  same('CSV, .smlm and Picasso .hdf5 round-trip (also −1)', await page.evaluate(async () => {
    const locs = lastResult.locs.map((L, i) => i ? L : { ...L, channel_id: -1 }), quiet = { onLog: () => {}, onProgress: () => {} }, out = {};
    const files = { csv: new Blob(buildCsvText(locs, 100, 1.3).parts), smlm: await buildSmlmBlob(locs, 100, 1.3, 'x.smlm', () => {}), hdf5: (await buildPicassoBlob(locs, 100, 1.3, 'x.hdf5', { w: 64, h: 64, frames: 2 }, () => {})).blob };
    for (const [k, b] of Object.entries(files)) out[k] = (await parseLocTableFile(new File([b], 'x.' + k), quiet)).locs.map(L => L.channel_id);
    return out;
  }), { csv: [-1, 0, 0, 1], smlm: [-1, 0, 0, 1], hdf5: [-1, 0, 0, 1] });
  same('merging keeps channels apart', await page.evaluate(() => clusterEvents(lastResult.locs, 50, 0, 100).map(L => [L.nMerged, L.channel_id]).sort((a, b) => b[0] - a[0] || a[1] - b[1])), [[2, 0], [1, 0], [1, 1]]);
  same('without channels both spots merge as before', await page.evaluate(() => clusterEvents(lastResult.locs.map(L => ({ ...L, channel_id: undefined })), 50, 0, 100).map(L => [L.nMerged, 'channel_id' in L])), [[2, false], [2, false]]);
  same('Track keeps channels apart; the track table has the channel', await page.evaluate(async () => {
    $('sptSearchRange').value = '100'; await runSptTrack(); openTrackTable();
    const t = lastResult.locs.map(L => L.track_id), rows = _trackTableData.rows;
    return [t[0] === t[1], t[2] === t[3], rows.map(r => r.channel_id).sort(), buildSptSummaryCsvText(rows).split('\n')[0].endsWith(',"channel_id"')];
  }), [true, false, [0, 0, 1], true]);
} finally { await browser.close(); }
writeResults('test-channel-column', { results, failures });
if (failures.length) { console.error(`FAILED: ${failures.join('; ')}`); process.exit(1); }
console.log('PASS channel column');
