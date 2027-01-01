#!/usr/bin/env node
// Localization files and exports off the beaten track.
//   CSV: rows without x, y or frame; angle units; one precision next to per-axis
//   ones; reading in pieces equals reading at once, also above the browser's
//   string limit (~0.5 GB); memory budget. HDF5 whose table header lies outside
//   the first page. Saving: positions that change meanwhile, a filter that
//   leaves nothing, rows without uncertainty. The page after a load: Pixel size
//   with clustered events, Picasso files and terminal results; the old movie
//   and ground truth are gone; the newest selection wins.
//   --html=FILE  test another copy of the app; --quick leaves out the 560 MB CSV
import { launchPage } from '../lib/launch.mjs';
import assert from 'node:assert/strict';

const html = process.argv.find(a => a.startsWith('--html='))?.slice(7) || null, quick = process.argv.includes('--quick');
const { browser, page } = await launchPage({ headless: true, html });
let failed = 0;
const check = async (what, inPage, judge) => { try { judge(await page.evaluate(inPage)); console.log(`  ok  ${what}`); } catch (e) { failed++; console.log(`  FAIL ${what}: ${e.message.split('\n').slice(0, 4).join(' ').slice(0, 260)}`); } };
const near = (a, b, tol = 0.01) => a.flat().forEach((v, i) => assert.ok(Math.abs(v - b.flat()[i]) < tol, `${JSON.stringify(a)} instead of ${JSON.stringify(b)}`));

try {
  await page.evaluate(() => {
    window.showSaveFilePicker = undefined;
    window.HEAD = '"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"';
    window.csvFile = (rows, head = HEAD, name = 't.csv') => new File([[head, ...rows].join('\n') + '\n'], name);
    window.mk = (n, f = () => ({})) => Array.from({ length: n }, (_, i) => ({ frame: i, x: 10 + i % 50, y: 5 + i % 30, photons: 1000, bg: 1, bgstd: 1, sigma: 1.2, lpx: 0.1, lpy: 0.1, ...f(i) }));
    window.setPx = v => { $('pxnm').value = v; $('pxnm').dispatchEvent(new Event('change')); };
    window.xnm = (L = lastResult.locs[0], edge = 0.5) => (L.x + edge) * lastResult.px;
    window.texts = () => logHistory.map(e => e.text || '').join('\n');
    window.saved = []; downloadBlob = async b => { saved.push(b); };
    window.show = locs => { lastResult = { locs, w: 70, h: 50, px: 100, mag: 5, det: null }; renderLocs = null; syncButtons(); };
    setPx(100);
  });
  await check('CSV rows without x, y or frame are skipped and counted', () => { const log = []; const r = parseCsvLocs('"id","frame","x [nm]","y [nm]","intensity [photon]"\n1,1,100,200,500\n2,2,,300,500\n3,x,100,300,500\n4,4,NaN,1,1\n5,5, ,1,1\r\n6,6,0,0,\n', m => log.push(m)); return { f: r.locs.map(L => [L.frame, L.x, L.y]), log: log.join() }; },
    r => { assert.deepEqual(r.f, [[0, 0.5, 1.5], [5, -0.5, -0.5]]); assert.match(r.log, /!!! 4 row\(s\) skipped/); });
  await check('angle in rad, in deg and without unit', () => ['angle [rad]', 'angle [deg]', 'angle'].map(h => parseCsvLocs(`"id","frame","x [nm]","y [nm]","intensity [photon]","${h}"\n1,1,1,2,5,${h.includes('rad') ? 1.5 : 90}`).locs[0].angle), r => near(r, [1.5, Math.PI / 2, Math.PI / 2], 1e-9));
  await check('per-axis precisions win over one for both axes, in any order', () => [['uncertainty [nm],lpx [nm],lpy [nm]', '10,8,12'], ['lpx [nm],lpy [nm],uncertainty [nm]', '8,12,10'], ['uncertainty [nm],lpx [nm],lpy [nm]', '10,,'], ['uncertainty [nm]', '10']].map(([h, v]) => { const L = parseCsvLocs(`"id",frame,x [nm],y [nm],intensity [photon],${h}\n1,1,1,2,5,${v}`).locs[0]; return [L.lpx * 100, L.lpy * 100]; }),
    r => near(r, [[8, 12], [8, 12], [10, 10], [10, 10]], 1e-9));
  await check('a CSV read in pieces equals one read at once', async () => { const rows = Array.from({ length: 420000 }, (_, i) => `${i + 1},${1 + i % 999},${(i * 7.31 % 9000).toFixed(1)},${(i * 3.7 % 9000).toFixed(1)},130,${i % 4000},1,1,10`), f = csvFile(rows, HEAD + ',"µ"');
    const a = await parseLocTableFile(f, { px: 100 }), b = parseCsvLocs(await f.text(), () => {}, 100); return { MB: f.size / 1048576, same: JSON.stringify(a) === JSON.stringify(b), n: a.locs.length }; },
    r => { assert.ok(r.MB > 16, `${r.MB} MB is one piece`); assert.equal(r.n, 420000); assert.ok(r.same); });
  await check('CSV above the memory budget is refused', async () => { try { await parseLocTableFile(csvFile(Array(100000).fill('1,1,1,1,1,1,1,1,1')), { px: 100, memBudgetGB: 0.01 }); return 'loaded'; } catch (e) { return e.message; } }, r => assert.match(r, /above the memory budget/));
  if (!quick) await check('CSV of 560 MB', async () => { const row = '1,1,1050.0,1050.0,130.0,1000.0,1.0,1.0,10.0,' + '0'.repeat(1955) + '\n', big = new Blob([row.repeat(20000)]);   // wide rows: many bytes, few localizations
    const f = new File([HEAD + ',"pad"\n', ...Array(14).fill(big)], 'big.csv'); try { return { MB: f.size / 1e6, n: (await parseLocTableFile(f, { px: 100 })).locs.length }; } catch (e) { return { MB: f.size / 1e6, n: e.message }; } }, r => { assert.ok(r.MB > 545, r.MB); assert.equal(r.n, 280000); });
  await check('HDF5: table header outside the pages read so far', async () => {
    const { blob } = await buildPicassoBlob(mk(6), 100, 1.3, 'a.hdf5', { w: 70, h: 50, frames: 6 }), src = new Uint8Array(await blob.arrayBuffer());
    const out = new Uint8Array(400000); out.set(src); const dv = new DataView(out.buffer); let sn = 0; while (String.fromCharCode(...out.subarray(sn, sn + 4)) !== 'SNOD') sn++;
    for (let i = 0; i < dv.getUint16(sn + 6, true); i++) { const at = sn + 8 + i * 40 + 8, to = 200000 + i * 70000; out.copyWithin(to, dv.getUint32(at, true), dv.getUint32(at, true) + 4096); dv.setUint32(at, to, true); }   // move both object headers
    try { return (await parsePicassoLocs(new File([out], 'far.hdf5'), { px: 100 })).locs.map(L => Math.round(L.x)); } catch (e) { return 'refused: ' + e.message; } }, r => assert.deepEqual(r, [10, 11, 12, 13, 14, 15]));

  await check('saving while the positions change writes nothing', async () => { const out = {};
    for (const fmt of ['smlm', 'hdf5']) { const l = mk(2500000); show(l); lastResult.fromCsv = true; lastResult.csvCoordinatePx = 100; saved.length = 0; let done = false, moved = false, usable = null; const p = exportLocs(fmt).then(() => { done = true; });
      while (!done) { await new Promise(r => setTimeout(r, 1)); if (!done && !moved) { moved = true; usable = ['driftBtn', 'runBtn', 'loadBtn', 'sptTrackBtn'].filter(b => !$(b).disabled); rescaleLoadedCsv(200); } }
      await p; out[fmt] = { moved, usable, saved: saved.length }; setPx(100); } out.log = texts().slice(-900); out.busy = _busy.length; return out; },
    r => { assert.ok(r.smlm.moved, 'the export never yielded'); assert.deepEqual(r.smlm.usable, []); assert.equal(r.smlm.saved, 0); if (r.hdf5.moved) assert.equal(r.hdf5.saved, 0); assert.match(r.log, /!!! Save data failed: the positions changed/); assert.equal(r.busy, 0); });
  await check('saving undisturbed works', async () => { show(mk(1000)); saved.length = 0; for (const f of ['csv', 'smlm', 'hdf5']) await exportLocs(f); return [saved.length, _busy.length]; }, r => assert.deepEqual(r, [3, 0]));
  await check('a filter that leaves nothing: no file', async () => { show(mk(5)); renderLocs = []; saved.length = 0; let err = ''; try { await exportLocs('csv'); } catch (e) { err = e.message; } renderLocs = null; return { n: saved.length, err, log: texts().slice(-300) }; }, r => { assert.equal(r.n, 0); assert.equal(r.err, ''); assert.match(r.log, /no localisation passes/); });
  await check('CSV rows without uncertainty are kept, with NaN', async () => { const t = buildCsvText(mk(5, i => i === 2 ? { photons: 0, lpx: NaN, lpy: NaN } : {}), 100, 1.3).parts.join('').trim().split('\n'), c = t[0].split(',').findIndex(h => /uncertainty/.test(h)); return t.slice(1).map(l => l.split(',')[c] === 'NaN'); }, r => assert.deepEqual(r, [false, false, true, false, false]));

  const TWO = ['1,1,1050,1050,130,1000,1,1,10', '2,2,1051,1050,130,1000,1,1,10', '3,9,3050,2050,130,1000,1,1,10'];
  await page.evaluate(r => { window.TWO = r; }, TWO);
  await check('Pixel size after temporal clustering keeps the events in place', async () => { await loadCsvFile(csvFile(TWO)); _tableFilters.push({ cluster: 'xy', maxNm: 50, text: 'c' }); const at = () => getBaseLocs().map(L => xnm(L)), a = at(); setPx(200); await tick(); const b = at(); setPx(100); _tableFilters.length = 0; return [a, b]; }, r => { assert.equal(r[0].length, 2); near(r[1], r[0]); });
  await check('Pixel size on a Picasso CSV and a ThunderSTORM CSV', async () => { const out = []; for (const [f, e] of [[csvFile(['0,0,1000,2000,500'], 'id,frame,x [nm],y [nm],intensity [photon]'), 0], [csvFile(TWO), 0.5]]) { await loadCsvFile(f); const a = xnm(undefined, e); setPx(200); out.push([a, xnm(undefined, e)]); setPx(100); } return out; }, r => near(r, [[1000, 1000], [1050, 1050]]));
  await check('a terminal result from a CSV follows Pixel size like a loaded one', async () => { applyHeadlessResultToSession(await analyze({ file: csvFile(TWO), pxnm: 100 })); const a = xnm(); setPx(200); const b = xnm(); setPx(100); return [a, b]; }, r => near(r, [1050, 1050]));
  await check('the movie, its crop and its image are gone after a localization file', async () => {
    const F = Array.from({ length: 3 }, (_, k) => new Float32Array(400).fill(100).map((v, i) => v + i + k)); const pixels = () => { const c = $('raw'); return c.getContext('2d').getImageData(0, 0, c.width, c.height).data; }, apart = (a, b) => a.length !== b.length ? 255 : a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);
    const s = makeStack(20, 20, 3, 100, i => F[i]); stack = rotateNewStack(s); await presentStack(newEpoch()); applyCropToRaw(2, 2, 18, 18); await new Promise(r => setTimeout(r, 200)); const before = pixels();
    await loadCsvFile(csvFile(TWO)); await new Promise(r => setTimeout(r, 300)); const after = pixels(); drawEmptyPanel('raw'); const empty = pixels(); return { movie: apart(before, empty), after: apart(after, empty), kept: [stack, originalStack, unrotatedStack, rotatedStack, rawFull].filter(Boolean).length, crop: $('rawCropBtn').classList.contains('on') }; },
    r => { assert.ok(r.movie > 50); assert.ok(r.after <= 3, `the raw panel differs from an empty one by ${r.after}`); assert.deepEqual([r.kept, r.crop], [0, false]); });   // up to 3 levels: Chrome smooths text differently once a canvas has been read
  await check('a terminal result clears the ground truth', async () => { groundTruthEvents = [{ x: 1, y: 1 }]; groundTruth = []; simTrueDrift = {}; applyHeadlessResultToSession(await analyze({ file: csvFile(TWO), pxnm: 100 })); return [groundTruthEvents, groundTruth, simTrueDrift, simSaved]; }, r => assert.deepEqual(r, [null, null, null, null]));
  await check('the newest selection wins', async () => { const slow = new File([new Uint8Array(100)], 'slow.tif'), sl = slow.slice.bind(slow); slow.slice = (...a) => { const b = sl(...a), ab = b.arrayBuffer.bind(b); b.arrayBuffer = async () => { await new Promise(r => setTimeout(r, 200)); return ab(); }; return b; };
    const n = logHistory.length, old = loadFiles([slow]); await loadFiles([csvFile(TWO)]); await old; return { locs: lastResult?.locs.length, slow: logHistory.slice(n).some(e => /slow\.tif/.test(JSON.stringify(e))) }; }, r => assert.deepEqual(r, { locs: 3, slow: false }));
} finally { await browser.close(); }
if (failed) { console.log(`${failed} check(s) FAILED`); process.exit(1); }
console.log('PASS');
