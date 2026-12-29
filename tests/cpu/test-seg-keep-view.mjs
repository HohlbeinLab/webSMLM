#!/usr/bin/env node
// Zoom and pan stay when a parameter changes (webSMLM.html, MODULE: spt drawSegmentedImage()): a committed mask replaced by
// another for an image of the same size (Foreground threshold, Seed dynamics, Invert intensity, Watershed settings, a method
// change, the area limits) keeps the raw panel's view (zoom, centre, atFit) and the reconstruction panel's; the view is fitted
// only when the size changed (new data, crop, uncrop) or nothing was shown before. The live mask already keeps the view.
// A 1024×1024 one-frame movie. CPU only.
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
const tile = (W, H) => { const o = new Uint16Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) o[y * W + x] = nat[(y % nh) * nw + (x % nw)]; return o; };
const N = 1024, movie = Buffer.from(encodeMultiFrameTiff16([tile(N, N)], N, N));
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
  });
  const keyA = await page.evaluate(async ({ b }) => (await loadSegModel(__mk('a.safetensors', b))).key, { b: bA });
  const tick = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
  const idle = () => page.waitForFunction(() => !segPending && !segLiveInfo().busy, null, { timeout: 120000 });
  const fire = (id, v, ev = 'change') => page.evaluate(([id, v, ev]) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event(ev)); }, [id, v, ev]);
  // A change that re-runs the segmentation and waits until the new mask is committed (the labels object is replaced).
  const change = async (id, v) => {
    await page.evaluate(() => { window.__prev = segmentedImageLabels; });
    await fire(id, v);
    await page.waitForFunction(() => segmentedImageLabels && segmentedImageLabels !== window.__prev && !segPending, null, { timeout: 120000 });
  };
  const rawV = () => page.evaluate(() => ({ zoom: rawView.zoom, cx: rawView.cx, cy: rawView.cy, atFit: rawView.atFit }));
  const srV = () => page.evaluate(() => ({ zoom: view.zoom, cx: view.cx, cy: view.cy, atFit: view.atFit }));
  const near = (a, b) => Math.abs(a.zoom - b.zoom) < 1e-9 && Math.abs(a.cx - b.cx) < 1e-9 && Math.abs(a.cy - b.cy) < 1e-9 && a.atFit === b.atFit;

  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movie });
  await page.waitForFunction(N => stack?.n === 1 && stack.w === N && !$('runBtn').disabled, N);
  // ---- 1. Nothing shown before: the first mask fits the view. ----
  await tick(true); await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 120000 });
  const first = await rawV();
  record('the first committed mask fits the view (nothing was zoomed)', first.atFit === true, json(first));

  // ---- 2. A zoomed, off-centre raw view survives every parameter change. ----
  await page.evaluate(() => { rawView.zoom = 4; rawView.cx = 300; rawView.cy = 700; rawView.atFit = false; clampRawView(); drawRawView(); });
  const z0 = await rawV();
  const steps = [['segModelFgThreshold', '0.6'], ['segModelHMin', '0.05'], ['segModelInvert', true], ['segModelInvert', false], ['segModelFgThreshold', '']];
  const kept = [];
  for (const [id, v] of steps) { await change(id, v); kept.push([id, near(await rawV(), z0)]); }
  record('zoomed raw view kept through Foreground threshold, Seed dynamics, Invert intensity on and off (each re-runs the model)', kept.every(([, ok]) => ok) && z0.zoom === 4 && z0.atFit === false, json({ z0, kept, now: await rawV() }));
  await fire('segAreaMin', '30'); await fire('segAreaMax', '90');
  record('the Min./Max. cell area limits keep it too (they only repaint)', near(await rawV(), z0), json(await rawV()));
  await fire('segAreaMin', '0'); await fire('segAreaMax', '');
  // Watershed settings and a method change (same image size: the Data projection of the one frame).
  await page.evaluate(() => selectSegMethod('watershed'));
  await page.waitForFunction(() => segmentedImageLabels?.source === 'watershed' && !segPending, null, { timeout: 120000 });
  const wsKept = [near(await rawV(), z0)];
  await change('segHMin', '50'); wsKept.push(near(await rawV(), z0));
  await change('segInvert', true); wsKept.push(near(await rawV(), z0));
  await change('segInvert', false);
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 120000 });
  wsKept.push(near(await rawV(), z0));
  record('...and through a method change (model → Watershed → model) and the Watershed\'s own settings (Seed dynamics, Invert)', wsKept.every(Boolean) && (await rawV()).zoom === 4, json({ wsKept, now: await rawV() }));
  // The painted pixels are the new mask's, drawn at the kept view.
  const paint = await page.evaluate(() => { const cv = $('raw'), d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - d[i + 1]) > 30 || Math.abs(d[i + 1] - d[i + 2]) > 30) n++; return { colour: n, zoom: rawView.zoom, title: $('rawTitle').textContent }; });
  record('the zoomed panel shows the new mask (coloured cells, "Segmented image")', paint.colour > 100 && paint.title === 'Segmented image' && paint.zoom === 4, json(paint));

  // ---- 3. The reconstruction panel's view: Show segm. on, a parameter change, the same view. ----
  await page.evaluate(() => { $('srSegOverlayBtn').click(); view.zoom *= 3; view.cx = 400; view.cy = 350; view.atFit = false; clampView(); drawView(); });
  const s0 = await srV();
  await change('segModelFgThreshold', '0.65'); const s1 = await srV();
  await change('segModelInvert', true); const s2 = await srV(); await change('segModelInvert', false);
  record('the reconstruction panel keeps its zoom and pan across parameter changes with Show segm. on (the overlay follows the new mask)', near(s0, s1) && near(s0, s2) && s0.atFit === false, json({ s0, s1, s2 }));

  // ---- 4. A crop and an uncrop (the size changes) fit the view again; so does new data. ----
  await page.evaluate(() => { rawView.zoom = 4; rawView.cx = 300; rawView.cy = 700; rawView.atFit = false; });
  await page.evaluate(() => { window.__prev = segmentedImageLabels; return applyCropToRaw(100, 200, 400, 600); });
  await page.waitForFunction(() => segmentedImageLabels && segmentedImageLabels.w === 300 && !segPending, null, { timeout: 120000 });
  const afterCrop = await rawV();
  await page.evaluate(() => { rawView.zoom = 3; rawView.cx = 100; rawView.cy = 100; rawView.atFit = false; });
  await page.evaluate(() => uncropRaw());
  await page.waitForFunction(N => segmentedImageLabels && segmentedImageLabels.w === N && !segPending, N, { timeout: 120000 });
  const afterUncrop = await rawV();
  record('a crop and an uncrop (the image size changes) fit the raw view again', afterCrop.atFit === true && afterUncrop.atFit === true && afterCrop.zoom !== 4 && afterUncrop.zoom !== 3, json({ afterCrop, afterUncrop }));
  await page.evaluate(() => { window.__oldStack = stack; });
  await page.setInputFiles('#file', { name: 'movie2.tif', mimeType: 'image/tiff', buffer: movie });
  await page.waitForFunction(N => stack && stack !== window.__oldStack && stack.n === 1 && stack.w === N && !$('runBtn').disabled, N);
  await tick(true);
  await page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 120000 });
  record('new data and its first mask: fitted', (await rawV()).atFit === true, json(await rawV()));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-seg-keep-view', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation keep-view checks passed.');
