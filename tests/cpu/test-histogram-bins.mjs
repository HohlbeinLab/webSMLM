#!/usr/bin/env node
// Bins of the shared histogram (computeHist()/drawHistogram()): whole-number values (track length, frame, cell area) get
// bins that each hold the same number of possible values, so no gaps and no alternating heights; other values keep equal
// bins from 0. On the log count axis a bin with a single value has a bar. The track-length fit returns the known τ.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };

const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(() => {
    const sum = a => a.reduce((x, y) => x + y, 0), out = {}, rnd = mulberry32(3);
    // Every whole number of the range the same number of times: all bins but the last filled one must be equal.
    out.even = [1, 2, 37, 59, 80, 81, 137, 500, 4999].map(top => { const v = []; for (let i = 0; i <= top; i++) for (let q = 0; q < 8; q++) v.push(i);
      computeHist('t', v, ''); const H = histData, full = [...H.hist].filter(c => c > 0), gap = H.hist.findIndex(c => c === 0);
      return { top, bw: H.bw, nb: H.nb, ok: Number.isInteger(H.bw) && H.nb <= 80 && sum(H.hist) === v.length && H.hi > top + 0.5 && Math.abs(H.lo + H.nb * H.bw - H.hi) < 1e-9 &&
        full.slice(0, -1).every(c => c === 8 * H.bw) && (gap < 0 || gap === full.length) }; });
    computeHist('t', [7, 7, 7], ''); out.one = sum(histData.hist) === 3 && histData.hist[7] === 3;
    computeHist('t', [-3, -1, 0, 2], ''); out.neg = histData.lo === -3.5 && sum(histData.hist) === 4;
    computeHist('t', [1, 2, 3], '', null, false, 40); out.reach = histData.hi > 40;
    const f = Array.from({ length: 900 }, () => 100 * rnd()); computeHist('t', f, 'nm');
    out.real = { lo: histData.lo, nb: histData.nb, n: sum(histData.hist), hi: histData.hi / Math.max(...f) };

    // Track lengths with count ~ exp(−L/2.7), and three single long tracks.
    const tau = 2.7, L = Array.from({ length: 100000 }, () => 1 + Math.floor(-tau * Math.log(1 - rnd()))); L.push(44, 48, 53);
    lastSpt = { trackLengths: L }; computeHist('SPT track length', L, 'locs', [], true);
    out.tau = fitTrackLifetime(histData).tau; out.counts = [1, 2, 3, 53].map(v => [histData.hist[Math.round((v - histData.lo) / histData.bw - 0.5)], L.filter(x => x === v).length]);
    drawHistogram();
    // Bars as drawn: the runs of bar colour in the pixel row that has most of them = the bins with a value.
    const cv = $('raw'), g = cv.getContext('2d'), I = g.getImageData(0, 0, cv.width, cv.height).data; g.save(); const c = document.createElement('canvas').getContext('2d'); c.fillStyle = plotColors().bar; c.fillRect(0, 0, 1, 1); const b = c.getImageData(0, 0, 1, 1).data; g.restore();
    let most = 0; for (let y = 0; y < cv.height; y++) { let n = 0, on = false; for (let x = 0; x < cv.width; x++) { const p = 4 * (y * cv.width + x), is = Math.abs(I[p] - b[0]) + Math.abs(I[p + 1] - b[1]) + Math.abs(I[p + 2] - b[2]) < 12; if (is && !on) n++; on = is; } most = Math.max(most, n); }
    out.bars = most; out.filled = histData.hist.filter(c => c > 0).length; out.single = histData.hist.filter(c => c === 1).length;
    return out;
  });
  record('whole numbers: every bin holds the same number of values', r.even.every(e => e.ok), JSON.stringify(r.even.filter(e => !e.ok)));
  record('one value, negative values and a requested reach', r.one && r.neg && r.reach, JSON.stringify([r.one, r.neg, r.reach]));
  record('other values keep equal bins from 0 with 5 % headroom', r.real.lo === 0 && r.real.nb === 45 && r.real.n === 900 && Math.abs(r.real.hi - 1.05) < 1e-9, JSON.stringify(r.real));
  record('track lengths: one bar per length', r.counts.every(([a, b]) => a === b), JSON.stringify(r.counts));
  record(`track-length fit gives the known lifetime (${r.tau.toFixed(3)} for 2.7)`, Math.abs(r.tau - 2.7) < 0.05, String(r.tau));
  record(`log axis: a bar for every filled bin, single values too (${r.filled}, ${r.single} single)`, r.bars === r.filled && r.single >= 3, JSON.stringify([r.bars, r.filled, r.single]));
  await page.evaluate(() => drawSptTrackLenHist()); if (process.argv[2]) await page.locator('#raw').screenshot({ path: process.argv[2] });
} catch (err) { record('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-histogram-bins', { results });
console.log(`\n  ${results.length - failures.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
console.log('Histogram checks passed.');
