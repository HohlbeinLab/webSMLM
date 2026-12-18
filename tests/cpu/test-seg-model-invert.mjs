#!/usr/bin/env node
// Invert intensity for a segmentation model (webSMLM.html, MODULE: segmodel/spt): segModelInvert flips the network
// input on top of the model's own normalisation.invert (an XOR). Off is the model's file as it was (bit for bit);
// on changes the maps and equals the same weights in a file whose own flag is flipped; the setting is in the live
// cache key, the one-shot map cache, the logged command and the settings file. The live rows are in
// test-segmodel-live.mjs, the headless ones in test-segmodel-headless.mjs. CPU only.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, readSegModel, writeSegModel } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const nat = Uint16Array.from(A.t('native.input'));
const sourceBytes = Buffer.from(encodeMultiFrameTiff16([nat], natA.w, natA.h));
const bA = b64(readFileSync(FIXTURES.A.model));
// The same weights in a file whose own normalisation.invert is flipped (a new header, so a new key).
const flipped = (() => { const p = readSegModel(readFileSync(FIXTURES.A.model)); p.model.name = 'Tiny A flipped'; p.model.input.normalisation.invert = !p.model.input.normalisation.invert; return b64(writeSegModel(p)); })();

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
    window.__same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  });
  const keys = await page.evaluate(async ({ a, f }) => ({ a: (await loadSegModel(__mk('a.safetensors', a))).key, f: (await loadSegModel(__mk('flipped.safetensors', f))).key }), { a: bA, f: flipped });
  await page.evaluate(k => selectSegMethod('model:' + k), keys.a);

  // ---- 1. The core: off = the file as it was; on differs; the XOR with the model's own flag. ----
  const core = await page.evaluate(async ({ px, w, h, ka, kf }) => {
    const mA = segModels.get(ka), mF = segModels.get(kf), img = Float32Array.from(px);
    const run = (m, o) => segmentWithModelCore(m, img, w, h, { pxnm: 100, useGpu: false, ...o });
    const base = await run(mA, {}), off = await run(mA, { invert: false }), on = await run(mA, { invert: true });
    const fOff = await run(mF, {}), fOn = await run(mF, { invert: true });
    const maps = (a, b) => __same(a.maps.fg, b.maps.fg) && __same(a.maps.dist, b.maps.dist);
    return { flags: [mA.desc.input.normalisation.invert, mF.desc.input.normalisation.invert],
      offIsBase: maps(base, off) && __same(base.labels, off.labels) && base.ood.score === off.ood.score,
      onDiffers: !maps(base, on), onCells: [base.nCells, on.nCells],
      xorA: maps(on, fOff) && __same(on.labels, fOff.labels), xorB: maps(base, fOn) && __same(base.labels, fOn.labels),
      sameObj: segEffectiveNorm(mA.desc.input.normalisation, false) === mA.desc.input.normalisation, flip: JSON.stringify(segEffectiveNorm({ lo: 1, invert: false }, true)),
      flipMissing: JSON.stringify(segEffectiveNorm({ lo: 1 }, true)), unchanged: mA.desc.input.normalisation.invert === false };
  }, { px: Array.from(A.t('native.input')), w: natA.w, h: natA.h, ka: keys.a, kf: keys.f });
  record('core: invert false (and no option) is the file as it was: the same maps, labels and OOD score, bit for bit', core.offIsBase && core.sameObj, json(core));
  record('core: invert true changes the network input (different maps)', core.onDiffers && core.flags[0] === false && core.flags[1] === true, json(core));
  record('core: invert is an XOR with the model\'s own flag: invert on = a file whose flag is flipped, and invert on a model that already inverts = the original',
    core.xorA && core.xorB, json(core));
  record('segEffectiveNorm(): flips the flag without touching the model\'s own object', core.flip === '{"lo":1,"invert":true}' && core.flipMissing === '{"lo":1,"invert":true}' && core.unchanged, json(core));

  // ---- 2. The live cache key and the nearest-entry lookup carry the effective flag. ----
  const k = await page.evaluate(() => {
    const m = (key, inv) => ({ key, desc: { input: { normalisation: { lo: 1, hi: 99, invert: inv } } } });
    const base = segLiveKey(m('a', false), 3, 100, 0), cache = makeSegLiveCache();
    segLiveCachePut(cache, segLiveKey(m('a', false), 4, 100, 0), { frame: 4, bytes: 1 }, 1e9);
    return { off: base === segLiveKey(m('a', false), 3, 100, 0, false), on: base !== segLiveKey(m('a', false), 3, 100, 0, true),
      xor: segLiveKey(m('a', true), 3, 100, 0, true) === base && segLiveKey(m('a', true), 3, 100, 0, false) === segLiveKey(m('a', false), 3, 100, 0, true),
      arity: segLiveKey.length, famArity: segLiveFamily.length,
      nearOff: segLiveCacheNearest(cache, m('a', false), 3, 100, 0, 5, 20)?.frame, nearOn: segLiveCacheNearest(cache, m('a', false), 3, 100, 0, 5, 20, true) };
  });
  record('live key: the invert setting is part of the family (off = the old key; on differs; on over a flipped file = off over the original); arity unchanged',
    k.off && k.on && k.xor && k.arity === 4 && k.famArity === 3, json(k));
  record('live nearest-entry lookup: a mask of the other polarity is never "nearby"', k.nearOff === 4 && k.nearOn === null, json(k));

  // ---- 3. The control: markup, rows, PARAMS. ----
  const ui0 = await page.evaluate(() => ({ param: JSON.stringify(PARAMS.segModelInvert), inRows: SEG_ROWS_MODEL.includes('segModelInvertRow'), parent: $('segModelInvertRow').parentElement.id,
    first: SEG_ROWS_MODEL.indexOf('segModelInvertRow') === 1, title: $('segModelInvertRow').title, text: $('segModelInvertRow').textContent.trim(), checked: $('segModelInvert').checked,
    hidden: $('segModelInvertRow').style.display === 'none' }));
  record('PARAMS.segModelInvert: a bool on #segModelInvert, default false; the row is a direct child of #segBox in SEG_ROWS_MODEL, titled, shown with a model selected (the rows follow the method, not Apply)',
    ui0.param === json({ type: 'bool', id: 'segModelInvert', label: 'Model invert intensity', default: false }) && ui0.inRows && ui0.parent === 'segBox' && ui0.title.length > 40
    && /brighter/.test(ui0.title) && /by eye/.test(ui0.title) && ui0.text === 'Invert intensity' && !ui0.checked && !ui0.hidden, json(ui0));

  // ---- 4. The one-shot run: source image, model A; ticking Invert re-runs the network and equals the core. ----
  const vis = () => page.evaluate(() => $('segModelInvertRow').style.display !== 'none');
  const tick = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
  const setInv = on => page.evaluate(on => { $('segModelInvert').checked = on; $('segModelInvert').dispatchEvent(new Event('change')); }, on);
  const waitRun = n => page.waitForFunction(n => _segForwardCount >= n && !segPending && segmentedImageLabels?.source === 'model', n, { timeout: 60000 });
  await tick(true);
  await page.setInputFiles('#segSourceFile', { name: 'source.tif', mimeType: 'image/tiff', buffer: sourceBytes });
  await page.waitForFunction(() => segSourceImage?.name === 'source.tif' && segmentedImageLabels?.source === 'model' && !segPending, null, { timeout: 60000 });
  const n0 = await page.evaluate(() => _segForwardCount), L0 = await page.evaluate(() => Array.from(segmentedImageLabels.arr));
  record('the row shows with Apply ticked and a model selected', await vis());
  await setInv(true); await waitRun(n0 + 1);
  const on = await page.evaluate(async () => ({ labels: Array.from(segmentedImageLabels.arr), n: _segForwardCount, inv: segModelMapCache.invert,
    cmds: logHistory.filter(e => e.type === 'cmd').map(e => e.jsOverride || '').filter(Boolean).at(-1),
    ref: Array.from((await segmentWithModelCore(segSelectedModel(), segSourceImage.img, segSourceImage.w, segSourceImage.h, { pxnm: paramValue('pxnm'), useGpu: false, invert: true })).labels) }));
  record('ticking Invert re-runs the network (one run) and commits the labels of a core run with invert true; the map cache records the setting',
    on.n === n0 + 1 && on.inv === true && __cmp(on.labels, on.ref), json({ n: on.n - n0, inv: on.inv }));
  record('the logged command carries the setting, runnable ($(\'segModelInvert\').checked=true; then selectSegMethod)',
    /^\$\('segModelInvert'\)\.checked=true; .*\nselectSegMethod\('model:[0-9a-f]+'\)$/.test(on.cmds), on.cmds);
  const nPost = await page.evaluate(() => _segForwardCount);
  await page.evaluate(() => { $('segModelFgThreshold').value = '0.6'; $('segModelFgThreshold').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => !segPending, null, { timeout: 30000 }); await page.waitForTimeout(200);
  record('a threshold change with Invert on reuses the cached maps (no network run)', await page.evaluate(n => _segForwardCount === n, nPost));
  await page.evaluate(() => { $('segModelFgThreshold').value = ''; $('segModelFgThreshold').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => !segPending, null, { timeout: 30000 });
  await setInv(false); await waitRun(nPost + 1);
  const off = await page.evaluate(() => ({ labels: Array.from(segmentedImageLabels.arr), n: _segForwardCount, inv: segModelMapCache.invert }));
  record('unticking Invert re-runs the network and gives the first run\'s labels again, bit for bit (off = before)', off.inv === false && off.n === nPost + 1 && __cmp(off.labels, L0), json({ n: off.n, inv: off.inv }));

  // ---- 5. Rows with Watershed, the settings file, headless config. ----
  await page.evaluate(() => selectSegMethod('watershed'));
  const wsRow = await vis();
  await page.evaluate(k => selectSegMethod('model:' + k), keys.a);
  const mRow = await vis();
  record('the row is hidden with Watershed selected and back with a model', wsRow === false && mRow === true, json({ wsRow, mRow }));
  const settings = await page.evaluate(async () => {
    $('segModelInvert').checked = true;
    const vals = Object.fromEntries(Object.keys(PARAMS).map(id => [id, paramValue(id)]));
    const j = buildSettingsJson(vals);
    $('segModelInvert').checked = false;
    const f = new File([JSON.stringify(j)], 'settings.json');
    await loadSettingsJson(f);
    return { saved: j.values.segModelInvert, loaded: $('segModelInvert').checked, cfg: defaultConfig().segModelInvert };
  });
  record('the setting is in the settings file and loads back; the headless default is false', settings.saved === true && settings.loaded === true && settings.cfg === false, json(settings));
  await page.evaluate(() => { $('segModelInvert').checked = false; });
  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

function __cmp(a, b) { return a.length === b.length && a.every((v, i) => v === b[i]); }
writeResults('test-seg-model-invert', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model Invert intensity checks passed.');
