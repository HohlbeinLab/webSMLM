#!/usr/bin/env node
// Exclude cells at the border (webSMLM.html, MODULE: spt: segBorderIds(), segCellPasses()): a cell with a pixel on the
// outermost line of the image is not shown, counted, numbered or tracked, on the page, live and in analyze(); switching
// it off brings it back without a new segmentation. A blank outermost line (segMarkBadEdges()) moves the border inwards.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64 } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

// 60×50 px mask. 1 touches the top, 2 the right, 3 the bottom-left corner; 4 is in the middle, 5 one pixel off the
// left border, 6 starts at row 1: it touches the border only when row 0 is blank.
const W = 60, H = 50, boxes = { 1: [5, 0, 12, 9], 2: [52, 20, 60, 30], 3: [0, 42, 8, 50], 4: [25, 20, 35, 30], 5: [1, 20, 9, 30], 6: [30, 1, 40, 9] };
const mask = new Uint16Array(W * H); for (const [id, [x0, y0, x1, y1]] of Object.entries(boxes)) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) mask[y * W + x] = +id;
let seed = 5; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const image = new Uint16Array(W * H).map((_, i) => 980 + 40 * rnd() + (mask[i] ? 60 : 0)), blank = image.slice(); for (let x = 0; x < W; x++) blank[x] = 4000;
const tiff = frames => b64(Buffer.from(encodeMultiFrameTiff16(frames, W, H)));
// Two locs per cell in consecutive frames, one in the background.
const csv = 'id,frame,x [nm],y [nm],intensity [photon]\n' + Object.entries(boxes).flatMap(([id, [x0, y0, x1, y1]]) => [1, 2].map(f => `${id}${f},${f},${50 * (x0 + x1)},${50 * (y0 + y1)},500`)).concat('99,1,2000,4500,500').join('\n');
const files = { mask: tiff([mask]), image: tiff([image]), blank: tiff([blank]), movie: tiff([blank, blank, blank]), csv: b64(Buffer.from(csv)), model: b64(readFileSync(FIXTURES.A.model)) };

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(files => {
    window.__file = (k, name) => new File([Uint8Array.from(atob(files[k]), c => c.charCodeAt(0))], name);
    window.__set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    window.__shown = () => [...segCommittedShown()];
    window.__cells = () => { syncCellIds(); return [...new Set(lastResult.locs.map(L => L.cell_id))].sort((a, b) => a - b); };
    __set('useGpu', false); __set('segAreaMin', 0);
  }, files);
  const on = await page.evaluate(() => $('segExcludeBorder').checked && PARAMS.segExcludeBorder.default === true);
  record('on by default', on, json(on));

  const a = await page.evaluate(async () => {
    await loadFiles([__file('csv', 'locs.csv')]); await loadSegmentedImage(__file('mask', 'mask.tif')); const L = segmentedImageLabels;
    const at = (x, y) => [...rawFull.getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3).some(v => v > 0), sr = (x, y) => buildSegOverlayCanvas().getContext('2d').getImageData(x, y, 1, 1).data[3] > 0;
    const snap = () => ({ shown: __shown(), cells: __cells(), info: $('rawInfo').textContent, raw: [at(8, 4), at(30, 25)], sr: [sr(8, 4), sr(30, 25)] });
    const o = { on: snap(), log: logHistory.map(e => e.text).filter(t => /^Segmented image: 6/.test(t)) };
    __set('segExcludeBorder', false); o.off = snap(); o.sameMask = segmentedImageLabels === L; __set('segExcludeBorder', true);
    __set('segFilterTracks', true); await runSptTrack(); o.tracked = [...new Set(lastResult.locs.filter(l => l.track_id >= 0).map(l => l.cell_id))].sort(); o.said = logHistory.some(e => /without the cells at the border/.test(e.text || ''));
    drawSegAreaHist(); o.hist = [histData.nKept, histData.kept.reduce((x, y) => x + y, 0), histData.n]; return o;
  });
  record('mask: the three cells at the border are not shown, counted or numbered; one pixel off the border stays', json(a.on.shown) === '[4,5,6]' && json(a.on.cells) === '[-1,4,5,6]' && a.on.info.includes('3 of 6 segmented cells kept') && json([a.on.raw, a.on.sr]) === '[[false,true],[false,true]]', json(a.on));
  record('the log says how many are left out', a.log.length === 1 && a.log[0].includes('3 at the border left out'), json(a.log));
  record('switched off: all six, the mask untouched', json(a.off.shown) === '[1,2,3,4,5,6]' && json(a.off.cells) === '[-1,1,2,3,4,5,6]' && json([a.off.raw, a.off.sr]) === '[[true,true],[true,true]]' && a.sameMask, json(a.off));
  record('Track links only the others, and says so; the area histogram dims the three', json(a.tracked) === '[4,5,6]' && a.said && json(a.hist) === '[3,3,6]', json([a.tracked, a.said, a.hist]));

  const b = await page.evaluate(async () => {
    clearSegmentationForNewData(); await loadSegmentationSource(__file('image', 'i.tif')); await loadSegmentedImage(__file('mask', 'mask.tif')); const o = { plain: __shown() };
    clearSegmentationForNewData(); await loadSegmentationSource(__file('blank', 'b.tif')); await loadSegmentedImage(__file('mask', 'mask.tif')); o.blank = __shown(); return o;
  });
  record('a blank top row: the border is the row below it', json(b) === json({ plain: [4, 5, 6], blank: [4, 5] }), json(b));

  const h = await page.evaluate(async () => {
    const run = async cfg => { const lines = [], r = await analyze({ file: __file('csv', 'l.csv'), segmentationFile: __file('mask', 'm.tif'), pxnm: 100, segAreaMin: 0, useGpu: false, onLog: s => lines.push(s), ...cfg }); return [...new Set(r.locs.map(L => L.cell_id))].sort((x, y) => x - y); };
    return { def: await run({}), off: await run({ segExcludeBorder: false }), track: await run({ sptTrack: true }), trackOff: await run({ sptTrack: true, segExcludeBorder: false }) };
  });
  const want = { def: [-1, 4, 5, 6], off: [-1, 1, 2, 3, 4, 5, 6] };
  record('analyze(): the same rule, with and without tracking, and it can be switched off', json(h) === json({ ...want, track: want.def, trackOff: want.off }), json(h));

  await page.evaluate(() => clearSegmentationForNewData());   // else the source image stays, and is what the model segments
  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: Buffer.from(files.movie, 'base64') });
  await page.waitForFunction(() => stack?.n === 3 && !$('runBtn').disabled);
  const l = await page.evaluate(async () => {
    const m = await loadSegModel(__file('model', 'a.safetensors')); selectSegMethod('model:' + m.key); applySegmentationNow(); for (let i = 0; i < 200 && !segLive.shown; i++) await new Promise(r => setTimeout(r, 50));
    const s = segLive.shown; s.labels.fill(0); s.labels[1 * s.w + 30] = 1; s.labels[2 * s.w + 40] = 2; s.areas = Uint32Array.of(0, 5, 5); s.cells = null; s.shownFor = null;
    const on = [...segLiveShownIds(s)]; __set('segExcludeBorder', false); return { bounds: s.bounds, on, off: [...segLiveShownIds(s)] };
  });
  record('live mask: the same rule, with the blank row', json(l) === json({ bounds: { x0: 0, y0: 1, x1: 60, y1: 50 }, on: [2], off: [1, 2] }), json(l));
} finally { await browser.close(); }
writeResults('test-seg-border-cells', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('seg-border-cells: all passed');
