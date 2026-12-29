#!/usr/bin/env node
// The raw-panel crop tool with the REAL mouse while a segmentation mask is shown (webSMLM.html, MODULE: render setRawPlot()):
// the crop button stays usable over the Segmented image (it was disabled, so a crop could neither be made nor undone with a mask
// on the panel); a click on the button, two corner clicks on #raw and a click on the button again crop and uncrop with a model
// on one-frame data, with a source image, in live mode and with a Localize result (the confirm dialog); the button is disabled
// only while a plot or the histogram owns the panel (or without a stack); it stays enabled during the Show image hold. CPU only.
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
const tile = (W, H, mirror = false) => { const o = new Uint16Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) o[y * W + x] = nat[(y % nh) * nw + (mirror ? nw - 1 - (x % nw) : x % nw)]; return o; };
const tiff = (frames, W) => Buffer.from(encodeMultiFrameTiff16(frames, W, W));
const W = 160, one = tiff([tile(W, W)], W), three = tiff([tile(W, W), tile(W, W, true), tile(W, W)], W), src = tiff([tile(W, W, true)], W);
const C = { x0: 20, y0: 30, x1: 100, y1: 110 }, cw = C.x1 - C.x0, ch = C.y1 - C.y0;
const bA = b64(readFileSync(FIXTURES.A.model));

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change')); $('liveUpdate').checked = false; $('liveUpdate').dispatchEvent(new Event('change'));
    $('segAreaMin').value = 0;
    $('segExcludeBorder').checked = false;   // the small fixtures' cells touch the border (test-seg-border-cells.mjs)
  });
  await page.evaluate(async ({ b }) => { await loadSegModel(__mk('a.safetensors', b)); }, { b: bA });
  const dialogs = [];
  let dialogAnswer = 'accept';
  page.on('dialog', async d => { dialogs.push(d.message().slice(0, 60)); if (dialogAnswer === 'accept') await d.accept(); else await d.dismiss(); });

  const load = (buf, n) => page.evaluate(() => { window.__old = stack; }).then(() => page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: buf }))
    .then(() => page.waitForFunction(n => stack && stack !== window.__old && stack.n === n && !$('runBtn').disabled, n));
  const tick = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
  const mask = () => page.evaluate(() => segmentedImageLabels ? { w: segmentedImageLabels.w, h: segmentedImageLabels.h, source: segmentedImageLabels.source } : null);
  const committed = w => page.waitForFunction(w => segmentedImageLabels?.source === 'model' && segmentedImageLabels.w === w && !segPending, w, { timeout: 60000 });
  const btn = () => page.evaluate(() => { const b = $('rawCropBtn'); return { disabled: b.disabled, on: b.classList.contains('on'), cursor: getComputedStyle(b).cursor, mode: rawCropMode, cropped: !!originalStack }; });
  // The page coordinates of a native pixel of the raw panel (the inverse of rawClickToNative()).
  const at = (nx, ny) => page.evaluate(([nx, ny]) => { const cv = $('raw'), r = cv.getBoundingClientRect(), cwd = cv.clientWidth || cv.width, chd = cv.clientHeight || cv.height;
    const sw = cwd / rawView.zoom, sh = chd / rawView.zoom; return [r.left + ((nx - rawView.cx) / sw + 0.5) * r.width, r.top + ((ny - rawView.cy) / sh + 0.5) * r.height]; }, [nx, ny]);
  const clickAt = async (nx, ny) => { const [x, y] = await at(nx, ny); await page.mouse.click(x, y); };
  const realCrop = async () => {   // button, then the two corners (the way a user does it)
    await page.click('#rawCropBtn');
    await clickAt(C.x0 + 0.5, C.y0 + 0.5); await clickAt(C.x1 - 0.5, C.y1 - 0.5);
  };

  record('without a movie the crop button is disabled', (await btn()).disabled === true, json(await btn()));
  // ---- 1. One-frame data + model: the committed mask is shown; the button is usable; crop and uncrop with the mouse. ----
  await load(one, 1); await tick(true); await committed(W);
  const b0 = await btn();
  record('with a committed model mask on the panel the crop button is enabled (no red not-allowed cursor)', !b0.disabled && b0.cursor !== 'not-allowed' && !b0.on && (await page.evaluate(() => rawSegView)), json(b0));
  await realCrop(); await committed(cw);
  const b1 = await btn(), m1 = await mask();
  record('button + two corner clicks on the mask view crop to the region; Apply stays ticked; the mask is of the cropped size; the tool stays on and enabled',
    m1.w === cw && m1.h === ch && b1.cropped && b1.on && b1.mode && !b1.disabled && await page.evaluate(() => $('applySegmentation').checked), json({ m1, b1 }));
  await page.click('#rawCropBtn'); await committed(W);
  const b2 = await btn(), m2 = await mask();
  record('a click on the button with the mask shown uncrops (no dialog without a Localize result): the whole image, the tool off', m2.w === W && !b2.cropped && !b2.on && !b2.mode && !b2.disabled && dialogs.length === 0, json({ m2, b2, dialogs }));

  // ---- 2. The confirm dialog when a Localize result exists (dismiss: stay cropped; accept: uncrop). ----
  await realCrop(); await committed(cw);
  await page.evaluate(() => run());
  await page.waitForFunction(() => lastResult && !$('runBtn').disabled && $('runBtn').textContent !== 'Stop', null, { timeout: 120000 });
  dialogAnswer = 'dismiss'; await page.click('#rawCropBtn'); await page.waitForTimeout(300);
  const d1 = await btn(), dm = await mask();
  record('with a Localize result the button asks first: dismissing keeps the crop, its results and the tool on', dialogs.length === 1 && d1.cropped && d1.on && dm.w === cw && await page.evaluate(() => !!lastResult), json({ dialogs, d1, dm }));
  dialogAnswer = 'accept'; await page.click('#rawCropBtn'); await committed(W);
  const d2 = await btn();
  record('accepting uncrops through the button: the whole image, the results discarded, the tool off', dialogs.length === 2 && !d2.cropped && !d2.on && await page.evaluate(() => lastResult === null), json({ dialogs, d2 }));

  // ---- 3. A plot or the histogram owns the panel: disabled (and enabled again once a frame or the mask is back). ----
  const lbl = () => page.evaluate(() => $('segShowModeBtn').textContent);
  const cyc0 = await lbl();
  await page.click('#segShowModeBtn');                         // Show projection (the segmentation's source)
  await page.waitForFunction(() => segShowMode === 'source' && $('rawTitle').textContent === 'Data projection');
  const hs = await btn(), cyc1 = await lbl();
  await page.click('#segShowModeBtn');                         // Show area histogram
  const h1 = await btn(), cyc2 = await lbl();
  await page.click('#segShowModeBtn');                         // back to the segmentation image
  const h2 = await btn();
  record('the raw-panel toggle cycles segmented image → projection → area histogram, naming the next step', cyc0 === 'Show projection' && cyc1 === 'Show area histogram' && cyc2 === 'Show segmentation image' && !hs.disabled && await page.evaluate(() => segShowMode === 'image'), json({ cyc0, cyc1, cyc2, hs }));
  await page.evaluate(() => { computeHist('test', [1, 2, 3, 4], 'px'); drawHistogram(); });
  const h3 = await btn();
  await page.evaluate(() => showFrame(0));
  const h4 = await btn();
  record('disabled only while the histogram or a plot owns the panel, enabled over the mask and over a frame', h1.disabled && !h2.disabled && h3.disabled && !h4.disabled, json({ h1, h2, h3, h4 }));
  // The Show image hold: the button stays enabled while the source is shown.
  await tick(false); await tick(true); await committed(W);
  const hold2 = await page.evaluate(async () => { await showSegmentationSourceWhileHeld(); const o = { held: segSourceShowing, disabled: $('rawCropBtn').disabled, title: $('rawTitle').textContent }; restoreSegmentationAfterHold(); return o; });
  record('the crop button stays enabled during the Show image hold (the source is shown)', hold2.held && !hold2.disabled && hold2.title === 'Source image', json(hold2));

  // ---- 4. A source image: the same, and the source is cut and restored. ----
  await load(one, 1); await tick(true); await committed(W);
  await page.setInputFiles('#segSourceFile', { name: 'src.tif', mimeType: 'image/tiff', buffer: src });
  await page.waitForFunction(() => segSourceImage?.name === 'src.tif' && !segPending && segmentedImageLabels?.source === 'model');
  await realCrop(); await committed(cw);
  const s1 = await page.evaluate(() => ({ w: segSourceImage && segSourceImage.w, full: !!(segSourceImage && segSourceImage.full) }));
  await page.click('#rawCropBtn'); await committed(W);
  const s2 = await page.evaluate(() => ({ w: segSourceImage && segSourceImage.w, full: !!(segSourceImage && segSourceImage.full) }));
  record('with a source image: the mouse crop cuts it (kept, named), a click on the button restores it whole', s1.w === cw && s1.full && s2.w === W && !s2.full, json({ s1, s2 }));

  // ---- 5. Live mode (three frames): the frame is on the panel; crop and uncrop with the mouse. ----
  await page.evaluate(() => { const m = $('segMethod').value; clearSegmentationForNewData(); selectSegMethod(m); });   // the source image above would be kept by the load
  await load(three, 3); await tick(true);
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && !segLiveInfo().pending, null, { timeout: 60000 });
  await realCrop();
  await page.waitForFunction(w => segLiveInfo().live && segLive.shown && segLive.shown.w === w && !segLiveInfo().pending, cw, { timeout: 60000 });
  const l1 = await btn();
  await page.click('#rawCropBtn');
  await page.waitForFunction(w => segLiveInfo().live && segLive.shown && segLive.shown.w === w && !segLiveInfo().pending, W, { timeout: 60000 });
  const l2 = await btn();
  record('live mode: the mouse crop restarts live on the cropped frames, the button uncrops them', l1.cropped && l1.on && !l2.cropped && !l2.on, json({ l1, l2 }));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-seg-crop-ui', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation crop UI checks passed.');
