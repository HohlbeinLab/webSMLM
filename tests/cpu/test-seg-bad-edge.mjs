#!/usr/bin/env node
// An outermost camera row or column that does not belong to the image (webSMLM.html, MODULE: segmodel: segBadEdges(),
// segMarkBadEdges(), segFillMissing()) is NaN in the segmentation source: drawn blank, out of the grey range and the
// Watershed's defaults, in no cell. The movie and its Data projection keep the recorded pixels. CPU only.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64 } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

// 64×48 px: background 1000 ± 20, four bright blobs (one touching the top), row 0 at 4000 in `bad`.
const W = 64, H = 48; let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const good = new Uint16Array(W * H).map((_, i) => { const x = i % W, y = (i / W) | 0; let v = 980 + 40 * rnd();
  for (const [cx, cy] of [[15, 3], [48, 14], [16, 32], [46, 36]]) v += 900 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 18); return v; });
const bad = good.slice(); for (let x = 0; x < W; x++) bad[x] = 4000 + (x % 3);
const tiff = frames => Buffer.from(encodeMultiFrameTiff16(frames, W, H));
const files = { good: b64(tiff([good])), bad: b64(tiff([bad])), movie: b64(tiff([bad, bad, bad])), model: b64(readFileSync(FIXTURES.A.model)) };

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(files => {
    window.__file = (k, name) => new File([Uint8Array.from(atob(files[k]), c => c.charCodeAt(0))], name);
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change')); $('segAreaMin').value = 0;
    window.__lines = () => logHistory.filter(e => e.type === 'log' && /^Segmentation source: the /.test(e.text)).map(e => e.text);
    window.__greyRow = y => { const d = rawFull.getContext('2d').getImageData(0, y, rawFull.width, 1).data, s = new Set(); for (let i = 0; i < d.length; i += 4) s.add(d[i]); return [...s]; };
    window.__done = () => new Promise(r => { const t = setInterval(() => { if (!segPending) { clearInterval(t); r(); } }, 20); });
  }, files);

  const d = await page.evaluate(({ good, W, H }) => {
    const at = {}; const sides = { top: (x, y) => y === 0, bottom: (x, y) => y === H - 1, left: x => x === 0, right: x => x === W - 1, 'two rows': (x, y) => y < 2, black: (x, y) => y === 0 };
    at.none = segBadEdges(good, W, H);
    for (const k in sides) at[k] = segBadEdges(Float32Array.from(good, (v, i) => sides[k](i % W, (i / W) | 0) ? (k === 'black' ? 0 : 4000) : v), W, H);
    at.labels = segBadEdges(Int32Array.from(good, v => v > 1300 ? 3 : 0), W, H);
    at.small = segBadEdges(new Float32Array(100).map((_, i) => i < 10 ? 99 : i % 7), 10, 10);
    return at;
  }, { good: Array.from(good), W, H });
  record('which lines are recognised', json(d) === json({ none: [], top: ['top row'], bottom: ['bottom row'], left: ['left column'], right: ['right column'], 'two rows': [], black: ['top row'], labels: [], small: [] }), json(d));

  const src = await page.evaluate(async W => {
    await loadSegmentationSource(__file('good', 'good.tif')); const hGood = $('segHMin').value, n0 = __lines().length;
    await loadSegmentationSource(__file('bad', 'bad.tif')); const img = segSourceImage.img, st = await loadTiffFile(__file('bad', 'bad.tif'), () => {}), rec = (await st.getFrames(0, 1))[0];
    const out = { n0, lines: __lines(), nan: img.subarray(0, W).every(Number.isNaN), rest: img.subarray(W).every((v, i) => v === rec[i + W]), hGood, hBad: $('segHMin').value, step: $('segHMin').dataset.step, row0: __greyRow(0), top: Math.max(...__greyRow(14)) };
    $('segInvert').checked = true; $('segInvert').dispatchEvent(new Event('change')); refreshSegSourceDisplay(); out.inverted = __greyRow(0); $('segInvert').checked = false; $('segInvert').dispatchEvent(new Event('change'));
    return out;
  }, W);
  record('source image: the row is NaN, every other pixel as recorded, one log line', src.n0 === 0 && src.nan && src.rest && src.lines.length === 1 && src.lines[0].includes('top row of pixels differs'), json(src));
  record('source image: drawn black, white with Invert intensity; the image uses the full grey range', json(src.row0) === '[0]' && json(src.inverted) === '[255]' && src.top > 240, json(src));
  record("Watershed's defaults are those of the image without the row", src.hGood === src.hBad && +src.step >= 1, json(src));

  const seg = await page.evaluate(async W => {
    const out = {}, row = L => L.subarray(0, W).every(v => v === 0), median = a => { const o = a.slice(); o.set(new Float32Array(W).fill(a.subarray(W).slice().sort()[(a.length - W) >> 1]), 0); return o; };
    $('segThreshold').value = 1200; $('segThreshold').dispatchEvent(new Event('change'));
    $('applySegmentation').checked = false; applySegmentationNow(); await __done(); const L = Int32Array.from(segmentedImageLabels.arr); out.ws = { cells: new Set(L).size - 1, row0: row(L) };
    const m = await loadSegModel(__file('model', 'a.safetensors')); await __done();
    out.model = { row0: row(Int32Array.from(segmentedImageLabels.arr)), source: segmentedImageLabels.source };
    const o = { pxnm: 100, cpuOnly: true, postProcess: false }, a = await segmentWithModelCore(m, segSourceImage.img, 64, 48, o), b = await segmentWithModelCore(m, median(segSourceImage.img), 64, 48, o);
    out.maps = { row0: a.maps.fg.subarray(0, W).every(v => v === 0), finite: a.maps.fg.every(Number.isFinite), same: a.maps.fg.subarray(W).every((v, i) => v === b.maps.fg[i + W]) };
    return out;
  }, W);
  record('Watershed: four cells, none in the row', seg.ws.cells === 4 && seg.ws.row0, json(seg.ws));
  record('model: no cell in the row, and the maps elsewhere are those of a neutral row', seg.model.row0 && seg.model.source === 'model' && seg.maps.row0 && seg.maps.finite && seg.maps.same, json(seg));

  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: tiff([bad, bad, bad]) });
  await page.waitForFunction(() => stack?.n === 3 && !$('runBtn').disabled && _projCache?.stack === stack);
  const mv = await page.evaluate(async W => {
    const f = (await stack.getFrames(0, 1))[0], out = { frame: f[1], proj: _projCache.img[1], seg: Number.isNaN((await ensureSegSource(stack)).img[1]) };
    clearSegmentationForNewData(); const key = [...segModels.keys()][0]; selectSegMethod('model:' + key); applySegmentationNow();
    for (let i = 0; i < 200 && !segLive.shown; i++) await new Promise(r => setTimeout(r, 50));
    out.live = segLive.shown && segLive.shown.labels.subarray(0, W).every(v => v === 0); out.after = (await stack.getFrames(0, 1))[0][1];
    applyCropToRaw(4, 4, 60, 44); await __done(); out.crop = segBadEdges((await stack.getFrames(0, 1))[0], stack.w, stack.h);
    return out;
  }, W);
  record('movie: frames and Data projection keep the recorded pixels, the segmentation of either leaves the row out', mv.frame === 4001 && mv.after === 4001 && Math.abs(mv.proj - 4001) < 0.01 && mv.seg && mv.live === true && mv.crop.length === 0, json(mv));

  const hl = await page.evaluate(async W => {
    const lines = [], r = await analyze({ file: __file('movie', 'm.tif'), segmentationModel: __file('model', 'a.safetensors'), segmentationSource: __file('bad', 's.tif'), useGpu: false, pxnm: 100, onLog: s => lines.push(s) });
    return { row0: r.segmentation.labels.subarray(0, W).every(v => v === 0), said: lines.filter(s => /^Segmentation source: the top row/.test(s)).length };
  }, W);
  record('analyze(): the same, with its log line', hl.row0 && hl.said === 1, json(hl));
} finally { await browser.close(); }
writeResults('test-seg-bad-edge', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('seg-bad-edge: all passed');
