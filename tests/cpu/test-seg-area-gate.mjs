#!/usr/bin/env node
// Min./Max. cell area (webSMLM.html, MODULE: spt): the cells shown are the cells Track tracks. One predicate
// (segAreaPasses()) serves linkTracksPerCell() and every cell overlay; a limits change repaints and recounts without
// re-segmenting. Here on a committed (imported) mask of known cell areas: the Segmented image on the raw panel, the SR
// overlay canvas and its cache, the cell counts, the area histogram (keeps every cell), the colour of a cell, and the
// display = tracking agreement over many limit pairs. The live mask's rows are in test-segmodel-live.mjs. CPU only.
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

// A 120×100 mask of six rectangles with known areas (label = index + 1): 10, 49, 50, 51, 400, 2500 px.
const W = 120, H = 100, RECTS = [[2, 2, 5, 2], [10, 2, 7, 7], [20, 2, 10, 5], [34, 2, 17, 3], [60, 2, 20, 20], [2, 30, 50, 50]];
const mask = new Uint16Array(W * H);
RECTS.forEach(([x0, y0, rw, rh], k) => { for (let y = y0; y < y0 + rh; y++) for (let x = x0; x < x0 + rw; x++) mask[y * W + x] = k + 1; });
const AREAS = RECTS.map(([, , rw, rh]) => rw * rh);
assert.deepEqual(AREAS, [10, 49, 50, 51, 400, 2500]);
const maskBytes = Buffer.from(encodeMultiFrameTiff16([mask], W, H));
// Two small masks for the "a newly committed mask is painted at the limits then current" regression: three cells of 50, 400 and 900 px (A), 50, 400 and 2000 px (B).
const smallMask = (big) => { const m = new Uint16Array(W * H); [[2, 2, 10, 5], [20, 2, 20, 20], [2, 40, ...big]].forEach(([x0, y0, rw, rh], k) => { for (let y = y0; y < y0 + rh; y++) for (let x = x0; x < x0 + rw; x++) m[y * W + x] = k + 1; }); return Buffer.from(encodeMultiFrameTiff16([m], W, H)); };
const maskA = smallMask([30, 30]), maskB = smallMask([50, 40]);
const movieBytes = Buffer.from(encodeMultiFrameTiff16([new Uint16Array(W * H).fill(500), new Uint16Array(W * H).fill(520)], W, H));

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movieBytes });
  await page.waitForFunction(() => stack?.w === 120 && stack?.h === 100 && !$('runBtn').disabled);
  await page.evaluate(() => { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => !segPending && segmentedImageLabels?.source === 'watershed');   // the flat movie's (empty) watershed mask first
  await page.setInputFiles('#segFile', { name: 'mask.tif', mimeType: 'image/tiff', buffer: maskBytes });
  await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && !segPending);

  const set = (lo, hi) => page.evaluate(([lo, hi]) => { $('segAreaMin').value = lo; $('segAreaMax').value = hi; $('segAreaMax').dispatchEvent(new Event('change')); }, [lo, hi]);
  // The colour of a pixel of rectangle k on the raw panel's canvas, and the alpha on the SR overlay canvas.
  const rawPx = k => page.evaluate(([x, y]) => Array.from(rawFull.getContext('2d').getImageData(x, y, 1, 1).data), [RECTS[k][0], RECTS[k][1]]);
  const ovAlpha = k => page.evaluate(([x, y]) => buildSegOverlayCanvas().getContext('2d').getImageData(x, y, 1, 1).data[3], [RECTS[k][0], RECTS[k][1]]);
  const shownIds = () => page.evaluate(() => [...segCommittedShown()].sort((a, b) => a - b));
  const info = () => page.evaluate(() => $('rawInfo').textContent);

  // ---- 1. The defaults: Max. is the largest cell, Min. is 50, so the 10 px and 49 px cells are hidden. ----
  const d = await page.evaluate(() => ({ min: paramValue('segAreaMin'), max: paramValue('segAreaMax'), cells: segmentedImageData.map(c => [c.id, c.areaPx]), title: $('rawTitle').textContent }));
  record('the imported mask has the six known areas; Max. cell area was set to the largest, Min. is the default 50',
    json(d.cells) === json(AREAS.map((a, i) => [i + 1, a])) && d.min === 50 && d.max === 2500 && d.title === 'Segmented image', json(d));
  record('default limits: the cells of 50, 51, 400 and 2500 px are shown, 10 and 49 px are hidden', json(await shownIds()) === '[3,4,5,6]', json(await shownIds()));
  record('the raw panel says "4 of 6 segmented cells kept"', (await info()) === '— 4 of 6 segmented cells kept', await info());
  const px0 = await Promise.all(RECTS.map((_, k) => rawPx(k)));
  const hidden = k => px0[k][0] === 0 && px0[k][1] === 0 && px0[k][2] === 0, coloured = k => px0[k][0] + px0[k][1] + px0[k][2] > 0;
  record('the Segmented image paints the shown cells in colour and the hidden ones black', [0, 1].every(hidden) && [2, 3, 4, 5].every(coloured), json(px0));
  record('the SR overlay canvas is transparent over the hidden cells and opaque over the shown ones',
    (await ovAlpha(0)) === 0 && (await ovAlpha(1)) === 0 && (await ovAlpha(2)) === 255 && (await ovAlpha(5)) === 255);

  // ---- 2. A limits change repaints and recounts; the overlay canvas cache follows the gate; a cell keeps its colour. ----
  const cv0 = await page.evaluate(() => { window.__cv = buildSegOverlayCanvas(); return window.__cv === buildSegOverlayCanvas(); });
  await set(0, 2500);
  const cv1 = await page.evaluate(() => buildSegOverlayCanvas() !== window.__cv);
  const px1 = await Promise.all(RECTS.map((_, k) => rawPx(k)));
  record('the SR overlay canvas is cached for one gate and rebuilt when Min./Max. change', cv0 && cv1, json({ cv0, cv1 }));
  record('Min. 0: every cell is shown and counted ("6 of 6 segmented cells kept"); a cell that was shown keeps its colour',
    json(await shownIds()) === '[1,2,3,4,5,6]' && (await info()) === '— 6 of 6 segmented cells kept' && px1.every((p, k) => p[0] + p[1] + p[2] > 0)
    && [2, 3, 4, 5].every(k => json(px1[k]) === json(px0[k])), json({ info: await info(), px0, px1 }));
  await set(50, 399);
  record('Max. 399: the 400 and 2500 px cells are hidden, 50 and 51 px stay ("2 of 6 segmented cells kept")', json(await shownIds()) === '[3,4]' && (await info()) === '— 2 of 6 segmented cells kept', await info());
  await set(51, 51);
  record('limits are inclusive on both ends (Min. = Max. = 51 shows only the 51 px cell)', json(await shownIds()) === '[4]');
  await set(100, 50);
  record('Min. above Max.: no cell is shown or tracked', json(await shownIds()) === '[]' && (await info()) === '— 0 of 6 segmented cells kept', await info());
  await set(0, '');
  record('a blank Max. means no upper limit', json(await shownIds()) === '[1,2,3,4,5,6]');

  // ---- 3. Display = tracking: one loc in every cell, linkTracksPerCell() keeps exactly the cells shown. ----
  const agree = await page.evaluate(async rects => {
    const locs = rects.map(([x, y], k) => ({ x, y, frame: 0 })), cfg = { sptSearchRange: 800, sptMemory: 0 }, out = [];
    const lims = [[0, Infinity], [50, Infinity], [50, 400], [51, 51], [0, 49], [400, 2500], [2501, Infinity], [100, 50]];
    for (const [lo, hi] of lims) {
      $('segAreaMin').value = lo; $('segAreaMax').value = hi === Infinity ? '' : hi; $('segAreaMax').dispatchEvent(new Event('change'));
      const linked = await linkTracksPerCell(locs, 100, cfg, segmentedImageLabels, paramValue('segAreaMin'), paramValue('segAreaMax'));
      out.push({ lo, hi, shown: [...segCommittedShown()].sort((a, b) => a - b), tracked: [...new Set(linked.filter(L => L.cell_id > 0).map(L => L.cell_id))].sort((a, b) => a - b) });
    }
    return out;
  }, RECTS);
  record('display = tracking: linkTracksPerCell() keeps exactly the cells shown, over eight limit pairs', agree.every(r => json(r.shown) === json(r.tracked)) && agree[1].shown.length === 4, json(agree));

  // ---- 4. The area histogram: cells outside the limits dimmed, the axis near an entered Max., a huge background left off. ----
  await set(10, 300);
  const hist = await page.evaluate(() => {
    const sum = a => a.reduce((x, y) => x + y, 0), areas = segmentedImageData.map(c => c.areaPx), shot = () => ({ n: histData.n, bars: sum(histData.hist), full: sum(histData.kept), nKept: histData.nKept, larger: histData.larger, hi: histData.hi });
    drawSegAreaHist(); const entered = { ...shot(), want: areas.filter(a => a <= 360).length, pass: areas.filter(a => a >= 10 && a <= 300).length };
    // 100 cells of 250–349 px and a background of 40000 px
    const real = segmentedImageData, auto = _segAreaMaxAuto, max = $('segAreaMax').value;
    segmentedImageData = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, areaPx: 250 + i })).concat({ id: 101, areaPx: 40000 });
    $('segAreaMax').value = _segAreaMaxAuto = '40000'; drawSegAreaHist(); const bg = shot();
    $('segAreaMax').value = '300'; drawSegAreaHist(); const bg300 = shot();
    histView = { x0: 260, x1: 320 }; $('segAreaMax').value = '310'; drawSegAreaHist(); const zoom = { ...histView };
    segmentedImageData = real; _segAreaMaxAuto = auto; $('segAreaMax').value = max; drawSegAreaHist();
    return { entered, bg, bg300, zoom };
  });
  record('the cell-area histogram counts all six cells, draws those up to 1.2 × Max. and only those within the limits at full colour',
    hist.entered.n === 6 && hist.entered.bars === hist.entered.want && hist.entered.larger === 6 - hist.entered.want && hist.entered.pass > 0 && hist.entered.pass < 6 && hist.entered.full === hist.entered.pass && hist.entered.nKept === hist.entered.pass, json(hist.entered));
  record('a huge background is left off the axis and counted (Max. automatic); an entered Max. ends the axis just above it',
    hist.bg.larger === 1 && hist.bg.bars === 100 && hist.bg.nKept === 101 && hist.bg.hi < 400 && hist.bg300.hi < 380 && hist.bg300.hi > 300 && hist.bg300.nKept === 51, json(hist));
  record('a new limit keeps the histogram zoom', hist.zoom.x0 === 260 && hist.zoom.x1 === 320, json(hist.zoom));
  await page.evaluate(() => drawSegShow());

  // ---- 4b. A typed edit repaints once: input (coalesced to the next frame) and the change after it find the same limits. ----
  await set(0, '');
  const typed = await page.evaluate(async () => {
    let n = 0; const orig = paintSegmentedMask; window.paintSegmentedMask = () => { n++; return orig(); };
    try {
      const el = $('segAreaMin');
      for (const v of ['6', '60', '600']) { el.value = v; el.dispatchEvent(new Event('input')); }   // three keystrokes within one frame
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterInput = n;
      el.dispatchEvent(new Event('change'));                                                          // the blur that ends the edit
      return { afterInput, afterChange: n, shown: [...segCommittedShown()] };
    } finally { window.paintSegmentedMask = orig; }
  });
  record('typing a limit repaints once per frame, and the change event that ends the edit adds no second repaint',
    typed.afterInput === 1 && typed.afterChange === 1 && json(typed.shown) === '[6]', json(typed));
  await set(0, '');

  // ---- 4c. A newly committed mask is painted at the limits entered before it (they stay); a blank Max. follows
  // the next mask's largest cell. ----
  const load = (name, buf) => page.evaluate(() => { window.__prev = segmentedImageLabels; }).then(() => page.setInputFiles('#segFile', { name, mimeType: 'image/tiff', buffer: buf }))
    .then(() => page.waitForFunction(() => segmentedImageLabels !== window.__prev && segmentedImageLabels?.source === 'imported' && !segPending));
  await load('a.tif', maskA); await set(0, 400);
  const aInfo = await info();
  await load('b.tif', maskB);                                      // Max. stays 400: the 2000 px cell is hidden
  const bFirst = { info: await info(), max: await page.evaluate(() => paramValue('segAreaMax')) };
  const big = await page.evaluate(() => Array.from(rawFull.getContext('2d').getImageData(2, 40, 1, 1).data));   // a pixel of the 2000 px cell
  record('mask A at limits 0–400: "2 of 3 segmented cells kept"; mask B keeps the entered Max. of 400',
    aInfo === '— 2 of 3 segmented cells kept' && bFirst.max === 400 && bFirst.info === '— 2 of 3 segmented cells kept', json({ aInfo, bFirst }));
  record('mask B is painted at those limits: the 2000 px cell is black and the text says "2 of 3 segmented cells kept" (no stale mask)',
    big[0] === 0 && big[1] === 0 && big[2] === 0 && (await info()) === '— 2 of 3 segmented cells kept' && json(await shownIds()) === '[1,2]', json({ big, info: await info(), shown: await shownIds() }));
  await set(0, ''); await load('b.tif', maskB);
  const auto = { info: await info(), max: await page.evaluate(() => paramValue('segAreaMax')) };
  await load('mask.tif', maskBytes);
  auto.next = await page.evaluate(() => [paramValue('segAreaMax'), Math.max(...segmentedImageData.map(c => c.areaPx))]);
  record('an emptied Max. follows the largest cell of each new mask, so nothing is hidden',
    auto.max === 2000 && auto.info === '— 3 of 3 segmented cells kept' && auto.next[0] === auto.next[1], json(auto));
  await set(0, '');

  // ---- 5. Unticked Apply segmentation: the limits rows are hidden, a stray change event does nothing. ----
  record('a limits change with Apply segmentation unticked does nothing and throws nothing', await page.evaluate(() => {
    $('applySegmentation').checked = false; $('segAreaMin').value = 7; $('segAreaMin').dispatchEvent(new Event('change')); return true; }));
} finally { await browser.close(); }

writeResults('test-seg-area-gate', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Cell-area gate checks passed.');
