#!/usr/bin/env node
// Crop restricts the segmentation (webSMLM.html, MODULE: in/out applyCropToRaw()/uncropRaw(), MODULE: spt segCropCarry()):
// after a crop or an uncrop Apply segmentation stays ticked and the segmentation runs again on the new stack (one-frame data:
// one committed mask of the region, the network sees only the cropped size; several frames: live restarts on the cropped
// frames; Watershed: the cropped Data projection); a loaded source image or imported mask of the ORIGINAL movie's size is
// cut with the same rectangle and restored on uncrop, one of another size is dropped with a line saying why; the
// Min./Max. gate and Show segm. still work. Headless: analyze({crop*}) cuts segmentationSource / segmentationFile of the
// uncropped movie's size the same way. A 2048×2048 movie (a large size). CPU only.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const nw = natA.w, nh = natA.h, nat = Uint16Array.from(A.t('native.input'));
// Planes tiled from fixture A's native input (the tiny model finds cells everywhere), optionally mirrored.
const tile = (W, H, mirror = false) => { const o = new Uint16Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const sx = mirror ? nw - 1 - (x % nw) : x % nw; o[y * W + x] = nat[(y % nh) * nw + sx]; } return o; };
const tiff = (frames, W, H) => Buffer.from(encodeMultiFrameTiff16(frames, W, H));
const N = 2048, RECT = { x0: 100, y0: 200, x1: 300, y1: 500 }, RECT2 = { x0: 640, y0: 64, x1: 840, y1: 214 };
const movie = tiff([tile(N, N)], N, N), srcFull = tiff([tile(N, N, true)], N, N);
const maskPlane = new Uint16Array(N * N); for (let k = 0; k < 60; k++) for (let y = 0; y < 30; y++) for (let x = 0; x < 30; x++) maskPlane[(40 + y + 33 * k) * N + 60 + x + 29 * k] = k + 1;
const maskFull = tiff([maskPlane], N, N);
const cw = RECT.x1 - RECT.x0, ch = RECT.y1 - RECT.y0;
const bA = b64(readFileSync(FIXTURES.A.model));

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
    $('segAreaMin').value = 0;
    $('segExcludeBorder').checked = false;   // the small fixtures' cells touch the border (test-seg-border-cells.mjs)
    // The sizes of every network run (the core's w, h), so "the model sees only the cropped size" is read, not assumed.
    window.__coreSizes = []; const orig = segmentWithModelCore;
    window.segmentWithModelCore = (m, img, w, h, o) => { if (!o.maps) __coreSizes.push([w, h]); return orig(m, img, w, h, o); };
  });
  const keyA = await page.evaluate(async ({ b }) => (await loadSegModel(__mk('a.safetensors', b))).key, { b: bA });
  const lines = () => page.evaluate(() => logHistory.filter(e => e.type === 'log').map(e => e.text));
  const after = async action => { const n = (await lines()).length; const r = await action(); return { r, added: (await lines()).slice(n) }; };
  const load = (buf, W, H, n = 1) => page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: buf }).then(() => page.waitForFunction(([n, W, H]) => stack?.n === n && stack.w === W && stack.h === H && !$('runBtn').disabled, [n, W, H], { timeout: 120000 }));
  const tick = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
  const committed = (source, w) => page.waitForFunction(([s, w]) => segmentedImageLabels?.source === s && segmentedImageLabels.w === w && !segPending, [source, w], { timeout: 120000 });
  const crop = r => page.evaluate(r => applyCropToRaw(r.x0, r.y0, r.x1, r.y1), r);
  const uncrop = () => page.evaluate(() => uncropRaw());
  const mask = () => page.evaluate(() => segmentedImageLabels ? { w: segmentedImageLabels.w, h: segmentedImageLabels.h, source: segmentedImageLabels.source, labels: Array.from(segmentedImageLabels.arr), cells: segmentedImageData.length } : null);
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const coreOn = (what, rect) => page.evaluate(async ({ what, rect }) => {
    const cut = (a, w) => { if (!rect) return a; const cw = rect.x1 - rect.x0, ch = rect.y1 - rect.y0, o = new Float32Array(cw * ch); for (let y = 0; y < ch; y++) o.set(a.subarray((rect.y0 + y) * w + rect.x0, (rect.y0 + y) * w + rect.x0 + cw), y * cw); return o; };
    const full = what === 'frame' ? (await (originalStack || stack).getFrames(0, 1))[0] : (segSourceImage.full || segSourceImage).img, W = what === 'frame' ? (originalStack || stack).w : (segSourceImage.full || segSourceImage).w;
    const img = cut(Float32Array.from(full), W), w = rect ? rect.x1 - rect.x0 : W, h = rect ? rect.y1 - rect.y0 : W;
    return Array.from((await segmentWithModelCore(segSelectedModel(), img, w, h, { pxnm: paramValue('pxnm'), useGpu: false })).labels);
  }, { what, rect });
  const sizes = () => page.evaluate(() => __coreSizes.slice());

  // ---- 1. One-frame data + model: crop, uncrop. ----
  await load(movie, N, N); await tick(true);   // model A is the selected method (Load model selected it)
  await committed('model', N);
  const full1 = await mask();
  const c1 = await after(() => crop(RECT));
  await committed('model', cw);
  const m1 = await mask(), st1 = await page.evaluate(() => ({ apply: $('applySegmentation').checked, method: $('segMethod').value, wanted: segLiveWanted(), btn: $('srSegOverlayBtn').style.display, info: $('rawInfo').textContent }));
  record('crop: Apply stays ticked, the model stays selected, the mask is of the cropped size and committed (no starting over)',
    st1.apply && st1.method === 'model:' + keyA && m1.w === cw && m1.h === ch && m1.source === 'model' && m1.labels.length === cw * ch && m1.cells > 0, json({ st1, w: m1.w, h: m1.h, cells: m1.cells }));
  const sz = await sizes();
  record('the model\'s input is the cropped size: the network ran on 2048×2048 first and on 200×300 for the crop, not on the whole image again',
    json(sz) === json([[N, N], [cw, ch]]), json(sz));
  record('the cropped mask = the model on that region of the frame, bit for bit', same(m1.labels, await coreOn('frame', RECT)), 'labels differ');
  record('the crop line says the segmentation sees only the region', c1.added.some(x => x.startsWith('Cropped to x 100–300, y 200–500') && x.includes('the segmentation will only see this region')), json(c1.added));
  // The Min./Max. gate and Show segm. after a crop.
  const gate = await page.evaluate(async () => {
    const cells = segmentedImageData.slice().sort((a, b) => a.areaPx - b.areaPx), small = cells[0];
    const info0 = $('rawInfo').textContent;
    $('segAreaMin').value = small.areaPx + 1; $('segAreaMin').dispatchEvent(new Event('change'));
    const px = id => { const i = segmentedImageLabels.arr.indexOf(id); return [i % segmentedImageLabels.w, Math.floor(i / segmentedImageLabels.w)]; };
    const [x, y] = px(small.id), a = buildSegOverlayCanvas().getContext('2d').getImageData(x, y, 1, 1).data[3];
    const out = { info0, info1: $('rawInfo').textContent, alpha: a, n: cells.length, shown: segCommittedShown().size };
    $('segAreaMin').value = 0; $('segAreaMin').dispatchEvent(new Event('change'));
    return out;
  });
  record('after a crop the Min./Max. gate hides the smallest cell (transparent on the overlay, counted) and Show segm. is available',
    gate.alpha === 0 && gate.shown < gate.n && /segmented cells kept/.test(gate.info1) && st1.btn === '', json(gate));
  await page.evaluate(() => { __coreSizes.length = 0; });
  const c2 = await after(() => uncrop());
  await committed('model', N);
  const full2 = await mask();
  record('uncrop: the segmentation runs again on the whole image (network 2048×2048) and gives the first full mask bit for bit',
    full2.w === N && same(full2.labels, full1.labels) && json(await sizes()) === json([[N, N]]) && c2.added.some(x => x.startsWith('Uncropped')), json({ w: full2.w, sizes: await sizes() }));

  // ---- 2. A source image of the original size is cut with the crop and restored on uncrop. ----
  await page.setInputFiles('#segSourceFile', { name: 'src.tif', mimeType: 'image/tiff', buffer: srFullBuf() });
  await page.waitForFunction(() => segSourceImage?.name === 'src.tif' && !segPending && segmentedImageLabels?.source === 'model');
  const fullSrc = await mask();
  await crop(RECT); await committed('model', cw);
  const s2 = await page.evaluate(() => ({ name: segSourceImage.name, w: segSourceImage.w, h: segSourceImage.h, full: segSourceImage.full && [segSourceImage.full.w, segSourceImage.full.h], info: segSourceText() }));
  const m2 = await mask();
  record('a source image of the original size is cut with the crop (same rectangle), keeps its name, and the model segments the cut image',
    s2.name === 'src.tif' && s2.w === cw && s2.h === ch && json(s2.full) === json([N, N]) && m2.w === cw && same(m2.labels, await coreOn('src', RECT)), json(s2));
  await crop(RECT2); await committed('model', RECT2.x1 - RECT2.x0);
  const m2b = await mask();
  record('a second crop cuts the source from the full image, not from the first cut (chained crops)',
    m2b.w === RECT2.x1 - RECT2.x0 && same(m2b.labels, await coreOn('src', RECT2)), json({ w: m2b.w }));
  await uncrop(); await committed('model', N);
  const m2c = await mask(), s2c = await page.evaluate(() => ({ w: segSourceImage.w, full: !!segSourceImage.full, name: segSourceImage.name }));
  record('uncrop restores the full source image and its mask, bit for bit', s2c.w === N && !s2c.full && s2c.name === 'src.tif' && same(m2c.labels, fullSrc.labels), json(s2c));
  // A source image loaded while cropped is the cropped size: an uncrop cannot restore it, so it is dropped with the reason.
  await crop(RECT); await committed('model', cw);
  await page.setInputFiles('#segSourceFile', { name: 'small.tif', mimeType: 'image/tiff', buffer: tiff([tile(cw, ch, true)], cw, ch) });
  await page.waitForFunction(() => segSourceImage?.name === 'small.tif' && !segPending && segmentedImageLabels?.source === 'model');
  const drop = await after(async () => { await uncrop(); await committed('model', N); return page.evaluate(() => ({ src: segSourceImage, apply: $('applySegmentation').checked })); });
  record('a source image of another size than the original movie is dropped on uncrop with one !!! line saying why; Apply stays ticked and the whole image is segmented from the Data projection',
    drop.r.src === null && drop.r.apply && drop.added.filter(x => x.startsWith('!!! Segmentation: the source image small.tif is 200×300, not the 2048×2048 of the original movie,') && x.endsWith("Load one of the original movie's size.")).length === 1, json(drop));

  // ---- 3. An imported mask of the original size is cut and restored. ----
  await page.setInputFiles('#segFile', { name: 'mask.tif', mimeType: 'image/tiff', buffer: maskFull });
  await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && !segPending);
  const fullMask = await mask();
  await crop({ x0: 40, y0: 30, x1: 640, y1: 430 }); await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && segmentedImageLabels.w === 600 && !segPending);
  const mm = await mask(), keep = await page.evaluate(() => ({ apply: $('applySegmentation').checked, full: !!segmentedImageLabels.full }));
  const want = await page.evaluate(arr => { const o = new Uint16Array(600 * 400); for (let y = 0; y < 400; y++) for (let x = 0; x < 600; x++) o[y * 600 + x] = arr[(30 + y) * 2048 + 40 + x]; return Array.from(o); }, fullMask.labels);
  record('an imported mask of the original size is cut with the crop (no model or Watershed run replaces it) and Apply stays ticked',
    mm.w === 600 && mm.h === 400 && mm.source === 'imported' && same(mm.labels, want) && keep.apply && keep.full && mm.cells > 3, json({ w: mm.w, keep, cells: mm.cells }));
  await uncrop(); await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && segmentedImageLabels.w === 2048);
  record('uncrop restores the full imported mask bit for bit', same((await mask()).labels, fullMask.labels));
  await page.evaluate(() => { rawCropMode = true; $('rawCropBtn').classList.add('on'); });   // the tool as a click on Crop leaves it
  await crop(RECT); await page.waitForFunction(() => segmentedImageLabels?.w === 200);
  const tool = await page.evaluate(() => ({ mode: rawCropMode, on: $('rawCropBtn').classList.contains('on'), original: !!originalStack }));
  record('a crop stays active with its tool on while the mask takes the panel (one click on the crop button uncrops)', tool.mode && tool.on && tool.original, json(tool));
  await uncrop(); await page.waitForFunction(() => segmentedImageLabels?.w === 2048);
  await crop(RECT); await page.waitForFunction(() => segmentedImageLabels?.w === 200);
  await page.setInputFiles('#segFile', { name: 'smallmask.tif', mimeType: 'image/tiff', buffer: tiff([new Uint16Array(cw * ch).fill(0).map((_, i) => (i % 50 === 0 ? 1 : 0))], cw, ch) });
  await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && segmentedImageLabels.w === 200 && segmentedImageData.length === 1);
  const dropM = await after(async () => { await uncrop(); await committed('model', N).catch(() => null); return page.evaluate(() => ({ source: segmentedImageLabels && segmentedImageLabels.source, w: segmentedImageLabels && segmentedImageLabels.w, apply: $('applySegmentation').checked })); });
  record('an imported mask of another size than the original movie is dropped on uncrop with one !!! line; the model then segments the whole image',
    dropM.added.filter(x => x.startsWith('!!! Segmentation: the imported segmentation mask is 200×300, not the 2048×2048 of the original movie,')).length === 1
    && dropM.r.apply && dropM.r.w === N && dropM.r.source !== 'imported', json(dropM));

  // ---- 4. Watershed: the cropped Data projection; several frames + model: live restarts on the cropped frames. ----
  const M = 512; await load(tiff([tile(M, M)], M, M), M, M); await page.evaluate(() => selectSegMethod('watershed')); await tick(true); await committed('watershed', M);
  await crop({ x0: 64, y0: 64, x1: 264, y1: 364 }); await committed('watershed', 200);
  record('Watershed: a crop segments the cropped Data projection (mask of the cropped size), uncrop the whole one', (await mask()).h === 300);
  await uncrop(); await committed('watershed', M);
  const W3 = 128, frames3 = tiff([tile(W3, W3), tile(W3, W3, true), tile(W3, W3)], W3, W3);
  await load(frames3, W3, W3, 3);
  await page.evaluate(k => selectSegMethod('model:' + k), keyA); await tick(true);
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && !segLiveInfo().pending, null, { timeout: 60000 });
  await crop({ x0: 8, y0: 16, x1: 72, y1: 80 });
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && segLive.shown.w === 64 && !segLiveInfo().pending, null, { timeout: 60000 });
  const live = await page.evaluate(() => ({ apply: $('applySegmentation').checked, w: segLive.shown.w, h: segLive.shown.h, labels: segLive.shown.labels.length }));
  record('several frames + model: live mode restarts on the cropped frames (the shown mask is 64×64) without ticking Apply again', live.apply && live.w === 64 && live.h === 64 && live.labels === 64 * 64, json(live));
  await uncrop();
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && segLive.shown.w === 128 && !segLiveInfo().pending, null, { timeout: 60000 });
  record('uncrop: live mode restarts on the whole frames', await page.evaluate(() => segLive.shown.w === 128));

  // ---- 5. Headless: analyze({crop*}) cuts a source image or mask of the uncropped movie's size. ----
  const W5 = 128;
  const spots = [[40, 40], [50, 90], [90, 50], [100, 100]];
  const mv = Array.from({ length: 6 }, (_, f) => Uint16Array.from({ length: W5 * W5 }, (_, i) => { const x = i % W5, y = Math.floor(i / W5);
    return Math.round(100 + 3 * ((Math.imul(i + 1, 2654435761 + f) >>> 20) / 4096) + spots.reduce((a, [cx, cy]) => a + 3000 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * 1.3 ** 2)), 0)); }));
  const lab = new Uint16Array(W5 * W5); spots.forEach(([cx, cy], k) => { for (let y = cy - 6; y <= cy + 6; y++) for (let x = cx - 6; x <= cx + 6; x++) lab[y * W5 + x] = k + 1; });
  const R5 = { x0: 20, y0: 30, x1: 80, y1: 110 };
  const head = await page.evaluate(async ({ movieB, srcB, labB, R5, W5, mB }) => {
    const mk = (n, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], n), out = {};
    for (const [tag, extra] of [['model', { segmentationModel: mk('a.safetensors', mB), segmentationSource: mk('s.tif', srcB) }], ['mask', { segmentationFile: mk('l.tif', labB), sptTrack: true, segAreaMin: 1 }]]) {
      const lines = [];
      const r = await window.webSMLM.analyze({ file: mk('m.tif', movieB), pxnm: 100, useGpu: false, cropX0: R5.x0, cropY0: R5.y0, cropX1: R5.x1, cropY1: R5.y1, ...extra, onLog: m => lines.push(m) });
      out[tag] = { lines: lines.filter(l => l.includes('segmentation') || l.includes('Segmentation')), seg: r.segmentation && { w: r.segmentation.w, h: r.segmentation.h, n: r.segmentation.labels.length, nCells: r.segmentation.nCells }, nLocs: r.locs.length, cellIds: r.locs.filter(L => L.cell_id > 0).length };
    }
    return out;
  }, { movieB: b64(tiff(mv, W5, W5)), srcB: b64(tiff([tile(W5, W5)], W5, W5)), labB: b64(tiff([lab], W5, W5)), R5, W5, mB: bA });
  const cw5 = R5.x1 - R5.x0, ch5 = R5.y1 - R5.y0;
  record('headless crop + segmentationSource of the uncropped size: cut with the crop (log line), no size warning, the labels are of the cropped size',
    head.model.seg && head.model.seg.w === cw5 && head.model.seg.h === ch5 && head.model.seg.n === cw5 * ch5 && head.model.lines.some(l => l.includes('is the size of the uncropped movie: cut with the crop')) && !head.model.lines.some(l => l.startsWith('!!!')), json(head.model));
  record('headless crop + segmentationFile (a mask) of the uncropped size: cut with the crop, no size warning, the spots in the region get cell ids',
    head.mask.lines.some(l => l.includes('is the size of the uncropped movie: cut with the crop')) && !head.mask.lines.some(l => l.startsWith('!!!')) && head.mask.nLocs > 0 && head.mask.cellIds > 0, json(head.mask));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

function srFullBuf() { return srcFull; }
writeResults('test-seg-crop', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation crop checks passed.');
