#!/usr/bin/env node
// What the segmentation panel says (webSMLM.html, MODULE: spt segSourceText(), segLastRunText(), segLiveStatus()): the info line
// under the method row says what is being segmented right now (no static "(when available)" text) and follows the rule, the
// crop and the loaded files; a model's status lines call its post-processing "cell splitting" (not "watershed", which is a
// method of its own) and the row's tooltip explains it. CPU only.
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
const tiff = (frames, W, H) => Buffer.from(encodeMultiFrameTiff16(frames, W, H));
const W = 128, one = tiff([tile(W, W)], W, W), three = tiff([tile(W, W), tile(W, W, true), tile(W, W)], W, W), src = tiff([tile(W, W, true)], W, W);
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
  const info = () => page.evaluate(() => segSourceText());
  const load = (buf, n) => page.evaluate(() => { window.__old = stack; }).then(() => page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: buf }))
    .then(() => page.waitForFunction(n => stack && stack !== window.__old && stack.n === n && !$('runBtn').disabled, n));
  const tick = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);

  record('before anything is loaded: "Segmenting: nothing loaded yet" (the static "(when available)" text is gone)', (await info()) === 'Segmenting: nothing loaded yet', await info());
  const keyA = await page.evaluate(async ({ b }) => (await loadSegModel(__mk('a.safetensors', b))).key, { b: bA });
  record('loading a model alone changes nothing about the source line', (await info()) === 'Segmenting: nothing loaded yet', await info());

  await load(one, 1);
  record('one-frame data, Apply unticked: says it is off and what it would segment', (await info()) === 'Not segmented yet — Apply segmentation would segment the loaded image (frame 1 of 1)', await info());
  await tick(true);
  await page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 60000 });
  record('model + one-frame data: "Segmenting: the loaded image (frame 1 of 1)"', (await info()) === 'Segmenting: the loaded image (frame 1 of 1)', await info());
  const run1 = await page.evaluate(() => ({ text: segModelInfoText().split('\n')[1], title: $('segMethod').closest('label').title, lastRun: segSelectedModel().lastRun }));
  record('the model\'s status line says "cell splitting N ms", not "watershed N ms", and its tooltip says what that is',
    /^Last run: \d+ of \d+ segmented cells kept · (CPU workers|main thread) \d+ ms · cell splitting \d+ ms$/.test(run1.text) && !/watershed/i.test(run1.text) && run1.lastRun === run1.text
    && /cell splitting cuts touching cells apart from the model's two maps/.test(run1.title) && /not the Watershed method/.test(run1.title), json(run1));
  // The status lines are LOG lines, once per change, not panel text.
  const logN = () => page.evaluate(() => { const t = logHistory.filter(e => e.type === 'log').map(e => e.text);
    return { gone: !document.getElementById('segSourceInfo') && !document.getElementById('segModelInfo'),
      seg: t.filter(x => x === 'Segmenting: the loaded image (frame 1 of 1)').length, run: t.filter(x => x.startsWith('Last run: ')).length,
      model: t.filter(x => x.startsWith('Model: ')).length, loaded: t.filter(x => x.startsWith('Segmentation model loaded: ')).length, all: t.length }; });
  const L1 = await logN();
  record('the status lines are log lines: no status element in the panel; "Segmenting: ..." and "Last run: ..." each logged once; no "Model:" line after a fresh load (its "loaded" line says it)',
    L1.gone && L1.seg === 1 && L1.run === 1 && L1.model === 0 && L1.loaded === 1, json(L1));
  await page.evaluate(() => { for (let i = 0; i < 6; i++) { syncSegRows(); syncSegModelInfo(); } });
  const L2 = await logN();
  record('repeated syncs of the same state add no log line', L2.all === L1.all, json({ L1, L2 }));
  await page.evaluate(() => selectSegMethod('watershed'));
  await page.waitForFunction(() => segmentedImageLabels?.source === 'watershed' && !segPending, null, { timeout: 60000 });
  record('Watershed + one-frame data: the same loaded image', (await info()) === 'Segmenting: the loaded image (frame 1 of 1)', await info());

  await load(three, 3);
  record('three frames, Watershed selected, Apply unticked: "Not segmented yet — Apply segmentation would segment the Data projection (average of 3 frames)"',
    (await info()) === 'Not segmented yet — Apply segmentation would segment the Data projection (average of 3 frames)', await info());
  await tick(true);
  await page.waitForFunction(() => segmentedImageLabels?.source === 'watershed' && !segPending, null, { timeout: 60000 });
  record('Watershed + three frames: "Segmenting: the Data projection (average of 3 frames)"', (await info()) === 'Segmenting: the Data projection (average of 3 frames)', await info());
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && !segLiveInfo().pending, null, { timeout: 60000 });
  record('model + three frames: "Segmenting: the frame shown, live (movie of 3 frames)"', (await info()) === 'Segmenting: the frame shown, live (movie of 3 frames)', await info());
  const live = await page.evaluate(() => ({ text: segModelInfoText().split('\n')[1] }));
  record('the live status line says "cell splitting N ms"', /^Live: frame 1\/3 · \d+ of \d+ segmented cells kept · (CPU workers|main thread) \d+ ms · cell splitting \d+ ms · cached \d+ frames/.test(live.text) && !/watershed/i.test(live.text), json(live));
  const L3 = await page.evaluate(() => { const t = logHistory.filter(e => e.type === 'log').map(e => e.text); return { model: t.filter(x => x.startsWith('Model: ')).length, live: t.filter(x => /^Live: frame /.test(x)).length }; });
  record('choosing the model again logs "Model: ..." once; live mode logs its frame line, not one line per mask', L3.model === 1 && L3.live >= 1 && L3.live <= 2, json(L3));
  // A crop adds its region; an uncrop takes it away.
  await page.evaluate(() => applyCropToRaw(8, 16, 72, 80));
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && segLive.shown.w === 64, null, { timeout: 60000 });
  record('cropped: the region is named ("· cropped region x 8–72, y 16–80")', (await info()) === 'Segmenting: the frame shown, live (movie of 3 frames) · cropped region x 8–72, y 16–80', await info());
  await page.evaluate(() => uncropRaw());
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && segLive.shown.w === 128, null, { timeout: 60000 });
  record('uncropped: the region is gone', (await info()) === 'Segmenting: the frame shown, live (movie of 3 frames)', await info());
  // A source image takes over (one-shot), the line names it; it follows a crop too.
  await page.setInputFiles('#segSourceFile', { name: 'src.tif', mimeType: 'image/tiff', buffer: src });
  await page.waitForFunction(() => segSourceImage?.name === 'src.tif' && segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 60000 });
  record('a source image: "Segmenting: source image src.tif"', (await info()) === 'Segmenting: source image src.tif', await info());
  await page.evaluate(() => applyCropToRaw(8, 16, 72, 80));
  await page.waitForFunction(() => segmentedImageLabels?.source === 'model' && segmentedImageLabels.w === 64 && !segPending, null, { timeout: 60000 });
  record('a source image under a crop: the name and the region', (await info()) === 'Segmenting: source image src.tif · cropped region x 8–72, y 16–80', await info());
  await tick(false);
  record('Apply unticked again: off, naming what it would segment', (await info()).startsWith('Not segmented yet — Apply segmentation would segment source image src.tif'), await info());
  // The crop's drop line says "load one of the original size" once, not twice.
  const lines = await page.evaluate(() => logHistory.filter(e => e.type === 'log').map(e => e.text));
  record('no dropped-file line repeats the original size twice', !lines.some(x => /of the original size\./.test(x) && /original movie's size/.test(x)), json(lines.filter(x => x.startsWith('!!!')).slice(-3)));

  // The same words twice in a row: a second dataset states what is segmented again (the once-per-change memory resets with the data).
  await page.evaluate(() => clearSegmentationForNewData());   // the source image above would be kept by a load (segLoadCarry())
  const sameCount = () => page.evaluate(() => logHistory.filter(e => e.type === 'log' && e.text === 'Segmenting: the loaded image (frame 1 of 1)').length);
  await load(one, 1); await tick(true);
  await page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 60000 });
  const firstCount = await sameCount();
  await load(one, 1); await tick(true);
  await page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 60000 });
  const secondCount = await sameCount();
  record('a second dataset with the same words logs the "Segmenting: ..." line again (the once-per-change memory resets with the data)', secondCount === firstCount + 1, json({ firstCount, secondCount }));
  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-seg-texts', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation texts checks passed.');
