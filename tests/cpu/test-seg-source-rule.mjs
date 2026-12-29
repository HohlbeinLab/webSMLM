#!/usr/bin/env node
// What is segmented is automatic (webSMLM.html, MODULE: spt, runAutoSegmentation(), segLiveWanted(); there is no
// Segmentation source control): Watershed = a source image, else the Data projection; a model = a source image, else
// (one-frame data) the frame, each segmented once and committed; else (a movie of several frames) the frame shown, live.
// Rows: each case of the rule, one-frame data end to end (the committed mask feeds the right panel: "Show segm." appears
// and its overlay blends over the Data projection before Localize and over the reconstruction after, with the Min./Max.
// cell area gate applied), Track's hint when only a live mask exists, and the removed key in a settings file or an
// analyze() config. A multi-frame movie's right panel is untouched: the live mask stays on the raw panel. CPU only.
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
const W = natA.w, H = natA.h, nat = Uint16Array.from(A.t('native.input'));
const flip = a => { const o = new Uint16Array(a.length); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) o[y * W + x] = a[y * W + (W - 1 - x)]; return o; };
const tiff = frames => Buffer.from(encodeMultiFrameTiff16(frames, W, H));
const oneFrame = tiff([nat]), threeFrames = tiff([nat, flip(nat), nat]), sourceImage = tiff([flip(nat)]);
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
  const lines = () => page.evaluate(() => logHistory.filter(e => e.type === 'log').map(e => e.text));
  const after = async action => { const n = (await lines()).length; const r = await action(); return { r, added: (await lines()).slice(n) }; };
  const load = (buf, n) => page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: buf })
    .then(() => page.waitForFunction(n => stack?.n === n && stack.w === 33 && !$('runBtn').disabled, n));
  const tick = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
  const method = v => page.evaluate(v => selectSegMethod(v), v);
  const committed = (source) => page.waitForFunction(s => segmentedImageLabels?.source === s && !segPending, source, { timeout: 60000 });
  const state = () => page.evaluate(() => ({ live: segLiveInfo().live, mask: segmentedImageLabels ? segmentedImageLabels.source : null, shown: segLiveInfo().shown !== null, wanted: segLiveWanted() }));
  const coreLabels = (src) => page.evaluate(async src => {
    const img = src === 'frame' ? (await stack.getFrames(0, 1))[0] : segSourceImage.img, w = src === 'frame' ? stack.w : segSourceImage.w, h = src === 'frame' ? stack.h : segSourceImage.h;
    return Array.from((await segmentWithModelCore(segSelectedModel(), Float32Array.from(img), w, h, { pxnm: paramValue('pxnm'), useGpu: false })).labels);
  }, src);
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const colourPx = id => page.evaluate(id => { const cv = $(id), d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - d[i + 1]) > 30 || Math.abs(d[i + 1] - d[i + 2]) > 30) n++; return n; }, id);

  // ---- 1. The rule, case by case. ----
  // Watershed: one-frame data, no source image: the Data projection, committed.
  await load(oneFrame, 1); await tick(true); await method('watershed'); await committed('watershed');
  record('Watershed, no source image: committed on the Data projection, no live mode', json(await state()) === json({ live: false, mask: 'watershed', shown: false, wanted: false }), json(await state()));
  // A model on one-frame data (rule 3): the frame, once, committed; identical to the model on that frame.
  await method('model:' + keyA); await committed('model');
  const one = await page.evaluate(() => Array.from(segmentedImageLabels.arr)), oneCore = await coreLabels('frame');
  record('model + one-frame data: not live; the frame is segmented once, committed (its labels = the model on that frame, bit for bit)',
    json(await state()) === json({ live: false, mask: 'model', shown: false, wanted: false }) && same(one, oneCore) && Math.max(...one) > 0, json(await state()));

  const maxNow = await page.evaluate(() => ({ max: paramValue('segAreaMax'), largest: Math.max(...segmentedImageData.map(c => c.areaPx)), cells: segmentedImageData.length }));
  record('Max. cell area follows a new kind of mask: after the Watershed\'s mask the model\'s sets it to its own largest cell, so no cell starts hidden',
    maxNow.max === maxNow.largest && maxNow.cells > 1, json(maxNow));

  // ---- 2. One-frame data end to end: the right panel. ----
  const ui = await page.evaluate(() => ({ btn: $('srSegOverlayBtn').style.display, text: $('srSegOverlayBtn').textContent, title: $('srTitle').textContent, proj: !!(srFull && srFull._projection),
    over: segOverlayOverProjection(), recon: srIsRecon, rawTitle: $('rawTitle').textContent }));
  record('the committed mask shows the right panel\'s "Show segm." button; the right panel is the Data projection (before Localize)',
    ui.btn === '' && ui.text === 'Show segm.' && ui.title === 'Data projection' && ui.proj && ui.over && !ui.recon && ui.rawTitle === 'Segmented image', json(ui));
  const noOverlay = await colourPx('sr');
  await page.evaluate(() => $('srSegOverlayBtn').click());
  const withOverlay = await colourPx('sr'), btnOn = await page.evaluate(() => [$('srSegOverlayBtn').textContent, srSegOverlayOn]);
  record('Show segm. blends the cells over the Data projection (colour appears on a grey image; the button now says Show recon.)',
    noOverlay === 0 && withOverlay > 50 && json(btnOn) === json(['Show recon.', true]), json({ noOverlay, withOverlay, btnOn }));
  // The Min./Max. cell area gate on that overlay: raise Min. above the smallest cell.
  const gate = await page.evaluate(() => {
    const cells = segmentedImageData.slice().sort((a, b) => a.areaPx - b.areaPx), small = cells[0], large = cells.at(-1);
    const px = id => { const i = segmentedImageLabels.arr.indexOf(id); return [i % segmentedImageLabels.w, Math.floor(i / segmentedImageLabels.w)]; };
    const alpha = id => { const [x, y] = px(id); return buildSegOverlayCanvas().getContext('2d').getImageData(x, y, 1, 1).data[3]; };
    const before = [alpha(small.id), alpha(large.id)];
    $('segAreaMin').value = small.areaPx + 1; $('segAreaMin').dispatchEvent(new Event('change'));
    const after = [alpha(small.id), alpha(large.id)];
    return { areas: cells.map(c => c.areaPx), before, after, nOf: $('rawInfo').textContent };
  });
  const gatedPx = await colourPx('sr');
  record('the gate applies on the overlay: the gated cell is transparent on the overlay canvas, the others stay; fewer coloured pixels on the right panel',
    json(gate.before) === '[255,255]' && json(gate.after) === '[0,255]' && gatedPx < withOverlay && gatedPx > 0, json({ gate, withOverlay, gatedPx }));
  await page.evaluate(() => { $('segAreaMin').value = 0; $('segAreaMin').dispatchEvent(new Event('change')); });
  const full2 = await colourPx('sr');
  record('the overlay canvas is cached per gate: the original limits restore the full overlay', full2 === withOverlay, json({ full2, withOverlay }));
  // After Localize the reconstruction replaces the projection and the same overlay blends over it.
  await page.evaluate(() => { $('liveUpdate').checked = false; });
  await page.evaluate(() => run());
  await page.waitForFunction(() => srIsRecon && lastResult && !$('runBtn').disabled && $('runBtn').textContent !== 'Stop', null, { timeout: 120000 });
  const recon = await page.evaluate(() => ({ recon: srIsRecon, proj: !!(srFull && srFull._projection), on: srSegOverlayOn, text: $('srSegOverlayBtn').textContent, btn: $('srSegOverlayBtn').style.display }));
  const reconPx = await colourPx('sr');
  record('after Localize the overlay is on the reconstruction (the cells blend over it; the button stays and now offers Show overlay)', recon.recon && !recon.proj && recon.on && recon.text === 'Show overlay' && recon.btn === '' && reconPx > 50, json({ recon, reconPx }));
  // Show overlay: the source image (here the Data projection) under the localizations, no cells; a third click is the reconstruction.
  const nonBlack = () => page.evaluate(() => { const cv = $('sr'), d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.max(d[i], d[i + 1], d[i + 2]) > 8) n++; return n; });
  const btnState = () => page.evaluate(() => ({ seg: srSegOverlayOn, src: srSourceOverlayOn, text: $('srSegOverlayBtn').textContent }));
  await page.evaluate(() => cycleSrSegOverlay());
  const ov = await btnState(), ovPx = await nonBlack(), ovCells = await colourPx('sr');
  await page.evaluate(() => cycleSrSegOverlay());
  const back = await btnState(), plainPx = await nonBlack();
  record('Show overlay: the source image fills the panel under the localizations (no cells); the button then says Show recon.',
    !ov.seg && ov.src && ov.text === 'Show recon.' && ovPx > 2 * plainPx && ovCells < reconPx, json({ ov, ovPx, ovCells, reconPx, plainPx }));
  record('a third click is the plain reconstruction again (Show segm.)', !back.seg && !back.src && back.text === 'Show segm.', json(back));
  await page.evaluate(() => cycleSrSegOverlay());     // the segmentation step again, for the projection checks below
  await page.evaluate(() => toggleDataProjection());
  await page.waitForFunction(() => srFull && srFull._projection, null, { timeout: 30000 });
  const projAgain = await colourPx('sr');
  record('Show data projection after Localize: the cells blend over the projection again', projAgain > 50, String(projAgain));
  await page.evaluate(() => { $('srContrastAutoBtn').click(); });
  record('a contrast change keeps the projection overlay', await page.evaluate(() => !!srFull._projection && segOverlayOverProjection()) && await colourPx('sr') > 50);

  // ---- 3. A model on a movie of several frames, no source image (rule 4): live; the right panel is not touched. ----
  await load(threeFrames, 3); await tick(true);
  await page.waitForFunction(() => segLiveInfo().live && segLive.shown && !segLiveInfo().pending, null, { timeout: 60000 });
  const live = await page.evaluate(() => ({ btn: $('srSegOverlayBtn').style.display, mask: segmentedImageLabels, srTitle: $('srTitle').textContent, over: segOverlayOverProjection() }));
  record('model + 3-frame movie, no source image: live mode on, no committed mask, the right panel keeps the Data projection without overlay controls (untouched)',
    json(await state()) === json({ live: true, mask: null, shown: true, wanted: true }) && live.btn === 'none' && live.mask === null && live.srTitle === 'Data projection' && live.over === false, json({ s: await state(), live }));
  // Track with only a live mask: a hint, not the generic text.
  const trk = await after(async () => { await page.evaluate(() => { window.__lr = lastResult; lastResult = { locs: [{ x: 5, y: 5, frame: 0 }], px: 100, w: 33, h: 29 }; $('segFilterTracks').checked = true; return runSptTrack(); }); await page.evaluate(() => { lastResult = window.__lr; $('segFilterTracks').checked = false; }); });
  record('Track while only a live mask exists says it is a display only and points to Load source image / Load segm. image',
    trk.added.some(s => s.startsWith('!!! Track: Apply segmentation to filter tracks is ticked, but the live per-frame mask is a display only') && s.includes('Load source image') && s.includes('Load segm. image')), json(trk.added));
  // A source image (rule 2): live ends with one line, the model segments that image once, committed.
  const src = await after(async () => { await page.setInputFiles('#segSourceFile', { name: 'src.tif', mimeType: 'image/tiff', buffer: sourceImage }); await committed('model'); return state(); });
  const srcLabels = await page.evaluate(() => Array.from(segmentedImageLabels.arr)), srcCore = await coreLabels('src');
  record('model + 3-frame movie + a source image: live ends with one line; that image is segmented once and committed (labels = the model on the image)',
    src.added.filter(x => x === 'Segmentation: live per-frame segmentation is off (a source image was loaded; the model segments it once).').length === 1
    && json(src.r) === json({ live: false, mask: 'model', shown: false, wanted: false }) && same(srcLabels, srcCore) && Math.max(...srcLabels) > 0, json(src));
  // Watershed with a source image: that image, not the projection.
  await method('watershed'); await committed('watershed');
  const wsSrc = await page.evaluate(() => ({ a: segmentedImageLabels.w, key: currentWatershedSourceKey(stack) === segSourceImage }));
  record('Watershed with a source image segments that image (rule 1 unchanged)', wsSrc.key === true, json(wsSrc));

  // ---- 4. The removed key. ----
  const settings = await after(() => page.evaluate(async () => {
    const f = new File([JSON.stringify({ format: 'webSMLM-settings', version: 2, values: { segSourceMode: 'frame', segAreaMin: 7 } })], 's.json');
    await loadSettingsJson(f); return paramValue('segAreaMin');
  }));
  const LEGACY = 'Segmentation source: "segSourceMode" is ignored — the source is automatic now (a loaded source image, else the frame of one-frame data, else for a movie with a model the frame shown, live).';
  record('a settings file with segSourceMode loads: one info line, no "not recognised" warning, the other values applied',
    settings.added.filter(x => x === LEGACY).length === 1 && !settings.added.some(x => x.includes("aren't recognised")) && settings.r === 7 && settings.added.some(x => x === '1 of 2 values applied.'), json(settings.added));
  await page.evaluate(() => { $('segAreaMin').value = 0; });
  const head = await page.evaluate(async ({ movie }) => {
    const lines = [], f = __mk('m.tif', movie);
    const r = await window.webSMLM.analyze({ file: f, segSourceMode: 'frame', pxnm: 100, useGpu: false, onLog: m => lines.push(m) });
    return { ok: Array.isArray(r.locs), lines: lines.filter(m => m.includes('segSourceMode')) };
  }, { movie: b64(oneFrame) });
  record('analyze({segSourceMode}) still runs: one info line through onLog', head.ok && head.lines.length === 1 && head.lines[0] === LEGACY, json(head));
  record('the detect/fit pool and every post-processing path are quiet: no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-seg-source-rule', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation source rule checks passed.');
