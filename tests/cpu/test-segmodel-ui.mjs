#!/usr/bin/env node
// Segmentation model UI (webSMLM.html, MODULE: spt and pipeline; spec §8): Load model… (the Segmentation method menu's
// last entry) and Load data add a model
// to Segmentation method, the option list / rows / status line follow the registry, a model run replaces the
// watershed run, and the refusals of loadSegModel() / segmentWithModel() are the logged texts. Part 2: the model
// thresholds, the map cache, the logged commands, the segMethod guard and the re-run triggers. The page is served
// over http so the segmentation workers exist (a file:// page may get none). Log texts are read unwrapped from
// logHistory, never from the 80-column #logText.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { launchPage, repoRoot } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, readSegModel, writeSegModel, readLogLines } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const nat = Uint16Array.from(A.t('native.input'));
const movieBytes = Buffer.from(encodeMultiFrameTiff16([nat], natA.w, natA.h));   // one-frame data: a model segments the frame once, committed
const imageB64 = b64(encodeMultiFrameTiff16([nat], natA.w, natA.h));
const maskPx = new Uint16Array(natA.w * natA.h); maskPx[5 * natA.w + 5] = 1;
const maskB64 = b64(encodeMultiFrameTiff16([maskPx], natA.w, natA.h));
const FILE_A = 'tiny-d2-bilinear-f16-1.0.0.safetensors';
const bA = b64(readFileSync(FIXTURES.A.model)), bB = b64(readFileSync(FIXTURES.B.model));
const variant = (fx, name) => { const p = readSegModel(readFileSync(fx.model)); p.model.name = name; return b64(writeSegModel(p)); };
const notModel = (() => { const p = readSegModel(readFileSync(FIXTURES.A.model)); p.metadata.format = 'other'; return b64(writeSegModel(p, { rehash: false })); })();

const { browser, page, url } = await launchPage({ headless: true, http: true });
await page.evaluate(() => { $('segExcludeBorder').checked = false; });   // the small images' cells touch the border (test-seg-border-cells.mjs)
const lines = () => readLogLines(page);
const cmds = () => page.evaluate(() => logHistory.filter(e => e.type === 'cmd').map(e => e.jsOverride || jsCommandFor(e.config)));
const after = async action => { const before = (await lines()).length; const r = await action(); return { r, added: (await lines()).slice(before) }; };
const waitModelRun = () => page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending);
const tickApply = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
const options = () => page.evaluate(() => [...$('segMethod').options].map(o => [o.value, o.textContent, o.disabled]));
const visible = ids => page.evaluate(ids => Object.fromEntries(ids.map(id => [id, $(id).style.display !== 'none'])), ids);
const COMMON = ['segAreaMinRow', 'segAreaMaxRow', 'segExcludeBorderRow'];
const WATERSHED = ['segHMinRow', 'segThresholdRow', 'segPeakFloodingRow', 'segInvertRow'];
const MODEL = ['segModelFgRow', 'segModelHMinRow', 'segLiveRow'];
const allRows = [...COMMON, ...WATERSHED, ...MODEL];
const shown = (v, ids) => ids.every(id => v[id]), hidden = (v, ids) => ids.every(id => !v[id]);
const REFUSE_NONE = '!!! Segmentation model: no model selected — choose Load model… in Segmentation method and pick a .safetensors file (the bundled model: https://github.com/HohlbeinLab/webSMLM/tree/main/models/segmentation).';
const REFUSE_NOIMG = '!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.';
const REFUSE_METHOD = (v, cur) => `!!! Segmentation method: "${v}" is not available here — kept "${cur}". For a segmentation model, choose Load model… in Segmentation method first.`;
const PROJ_NOTE = "(segmentation source: the movie's Data projection — headless runs need segmentationSource, an image file)";
const OOD_PREFIX = "!!! Segmentation model: this image looks unlike Tiny A's training images (feature distance ";
const fxA = readSegModel(readFileSync(FIXTURES.A.model)).model.postprocess.params;
const caseTiff = name => { const c = A.meta.find(m => m.name === name); return Buffer.from(encodeMultiFrameTiff16([Uint16Array.from(A.t(name + '.input'))], c.w, c.h)); };

try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));   // the path regexes below name the CPU paths
    $('segBox').open = true;
  });
  const rememberRow = () => page.evaluate(() => $('segRememberRow').style.display !== 'none');
  record('Remember loaded models is hidden before any model is loaded', !(await rememberRow()));

  // 1-2. The list before any model: Watershed and the Load model… entry, which opens the file picker and keeps the method.
  const o0 = await options();
  record('initial list on an http page: Watershed and Load model… (the bundled model is a button, not an entry)',
    json(o0) === json([['watershed', 'Watershed', false], ['load-model', 'Load model…', false]]), json(o0));
  await page.evaluate(() => { window.showOpenFilePicker = undefined; });   // the plain file input, which Playwright can see
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.selectOption('#segMethod', 'load-model')]);
  const kept = await page.evaluate(() => $('segMethod').value);
  record('choosing Load model… opens the model file picker and keeps Watershed selected', chooser.element && kept === 'watershed'
    && await chooser.element().evaluate(e => e.id) === 'segModelFile', json({ kept }));
  record('Load model… is never an available method (a settings file cannot select it)', await page.evaluate(() => !segMethodAvailable('load-model') && segMethodAvailable('watershed')));
  record('before any Apply: the Watershed rows and the area rows show, the model rows do not', (v => shown(v, [...COMMON, ...WATERSHED]) && hidden(v, MODEL))(await visible(allRows)), json(await visible(allRows)));
  record('PARAMS.segMethod.default stays watershed (anti-goal 8)', await page.evaluate(() => PARAMS.segMethod.default === 'watershed'));

  // The movie: one frame of fixture A's native input.
  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movieBytes });
  await page.waitForFunction(() => stack?.w === 33 && stack?.h === 29);
  assert.equal(await page.evaluate(() => paramValue('pxnm')), natA.pxnm, 'the test movie assumes Pixel size = fixture A native');

  // 3. Load data routes a model: nothing else is touched, A is added and selected.
  const l3 = await page.evaluate(async ({ b, name }) => {
    const st = stack, sentinel = { locs: [], w: 33, h: 29, sentinel: true };
    lastResult = sentinel;
    await loadFiles([__mk(name, b)]);
    const out = { sameStack: stack === st, sameResult: lastResult === sentinel, applied: $('applySegmentation').checked, value: $('segMethod').value, keys: [...segModels.keys()],
      title: $('segMethod').selectedOptions[0]?.title };
    lastResult = null;
    return out;
  }, { b: bA, name: FILE_A });
  const keyA = l3.keys[0];
  record('Load data with a model file: stack and lastResult untouched, Apply unticked, A selected',
    l3.sameStack && l3.sameResult && !l3.applied && l3.keys.length === 1 && l3.value === 'model:' + keyA, json(l3));
  const o3 = await options();
  record('option list after loading A (the bundled model stays offered as a button, never as an entry)', json(o3) === json([['watershed', 'Watershed', false], ['model:' + keyA, 'Tiny A 1.0.0', false], ['load-model', 'Load model…', false]])
    && await page.evaluate(() => $('segBundledRow').style.display !== 'none' && $('segBundledRow').children.length === 1), json(o3));
  record('option title carries modality, range and key', l3.title === `Tiny A 1.0.0 — brightfield, 65–160 nm/px (${keyA})`, l3.title);
  const L3 = await lines();
  record('log: the loadSegModel command', (await cmds()).includes(`loadSegModel("${FILE_A}")`), json(await cmds()));
  const loadLine = /^Segmentation model loaded: Tiny A 1\.0\.0 \([0-9a-f]{12}\), 0\.01 M parameters, F16, trained at 65–160 nm\/px for brightfield; self-test passed on CPU \(max difference [0-9.e+-]+\)\.$/;
  record('log: the load line, and the citation line', L3.some(s => loadLine.test(s))
    && L3.includes('Segmentation model Tiny A 1.0.0 cites: webSMLM test fixture (trained on synthetic scenes).'), json(L3));
  record('log: no metrics line when the set list is empty, no nominal line without a nominal', !L3.some(s => /first metrics set|nominal pixel size/.test(s)), json(L3));
  record('Load model never ticks Apply or clears the movie (the stack is still the loaded one)', await page.evaluate(() => stack.w === 33 && !$('applySegmentation').checked));

  // 4. Load data refusals.
  const mix = await after(() => page.evaluate(async ({ b, name, m }) => { await loadFiles([__mk(name, b), __mk('m.tif', m)]); return stack.w; }, { b: bA, name: FILE_A, m: b64(movieBytes) }));
  record('Load data: a model mixed with a movie is refused, the stack stays',
    mix.r === 33 && mix.added.includes(`!!! Load data: the selection mixes a segmentation model (${FILE_A}) with other files — pick one type at a time.`), json(mix));
  const two = await after(() => page.evaluate(async ({ a, b }) => { await loadFiles([__mk('first.safetensors', a), __mk('second.safetensors', b)]); return segModels.size; }, { a: bA, b: bB }));
  record('Load data: two models load only the first (an already loaded one) and say so',
    two.added.includes('!!! Multiple model files selected — loading only first.safetensors.') && two.added.some(s => s.endsWith('is already loaded — selected it.')) && two.r === 1, json(two));
  const tiff = await after(() => page.evaluate(async b => { await loadFiles([__mk('x.safetensors', b)]); return { w: stack.w, n: segModels.size }; }, b64(movieBytes)));
  record('Load data: a TIFF named *.safetensors gives R1 and never reaches the movie loader',
    tiff.added.includes('!!! Load model: x.safetensors is not a safetensors file (bad header length or no "{") — choose a .safetensors file written by tools/segmodel.') && tiff.r.w === 33 && tiff.r.n === 1, json(tiff));
  const other = await after(() => page.evaluate(async b => { await loadFiles([__mk('other.safetensors', b)]); return segModels.size; }, notModel));
  record('Load data: a safetensors file that is not a segmentation model gives R2',
    other.added.includes('!!! Load model: other.safetensors is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.') && other.r === 1, json(other));

  // 5-6. A second model, the truncated name, and loading A again.
  const l5 = await page.evaluate(async b => { await loadFiles([__mk('tiny-d3-nearest-i8-1.0.0.safetensors', b)]); return { keys: [...segModels.keys()], text: $('segMethod').selectedOptions[0].textContent, value: $('segMethod').value }; }, bB);
  const keyB = l5.keys[1];
  record('a long display name is cut at 27 characters plus an ellipsis; B is selected',
    l5.keys.length === 2 && l5.text === 'Tiny B with a long display …' && l5.text.length === 28 && l5.value === 'model:' + keyB, json(l5));
  const L5 = await lines();
  record('log: the nominal pixel size line for B', L5.includes('Segmentation model Tiny B with a long display name 1.0.0: nominal pixel size 120 nm.'), json(L5.slice(-6)));
  const l6 = await after(() => page.evaluate(async ({ b, name }) => { await loadFiles([__mk(name, b)]); return { size: segModels.size, value: $('segMethod').value }; }, { b: bA, name: FILE_A }));
  record('loading A again adds nothing and selects it',
    l6.r.size === 2 && l6.r.value === 'model:' + keyA && l6.added.includes(`Segmentation model Tiny A 1.0.0 (${keyA}) is already loaded — selected it.`), json(l6));

  // 7-9. Rows, status line 1, and a model run.
  await tickApply(true);
  await page.evaluate(() => selectSegMethod('watershed'));
  await page.waitForFunction(() => segmentedImageLabels?.source === 'watershed' && !segPending);
  const vWs = await visible(allRows);
  record('rows with Apply ticked and watershed', shown(vWs, [...COMMON, ...WATERSHED]) && hidden(vWs, MODEL), json(vWs));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await waitModelRun();
  const vModel = await visible(allRows);
  record('rows with Apply ticked and a model', shown(vModel, [...COMMON, ...MODEL]) && hidden(vModel, WATERSHED), json(vModel));
  const info = await page.evaluate(() => ({ text: segModelInfoText(), fg: $('segModelFgThreshold').placeholder, h: $('segModelHMin').placeholder }));
  record('status line 1 and the threshold placeholders',
    info.text.split('\n')[0] === `Model: Tiny A 1.0.0 · 65–160 nm/px · 0.01 M parameters · ${keyA}` && info.fg === '0.80' && info.h === '0.20', json(info));
  const L9 = await lines();
  const runLine = L9.find(s => /^Segmentation model Tiny A 1\.0\.0: \d+ cell\(s\) in 33×29 px; pixel size 100 nm; network on (CPU workers|main thread) in 1 tile\(s\), \d+ ms; distance-watershed \(foreground ≥ 0\.80, seed dynamics 0\.20\) \d+ ms\.$/.test(s));
  const nCells = await page.evaluate(() => segmentedImageData.length);
  record('log: the run line, then the Segmented image line (same cell count)',
    !!runLine && +runLine.match(/: (\d+) cell/)[1] === nCells && nCells > 0 && L9.includes(`Segmented image: ${nCells} cell(s), 33×29.`), json({ runLine, nCells }));
  record('status line 2 after the run', /^Last run: \d+ of \d+ segmented cells kept · (CPU workers|main thread) \d+ ms · cell splitting \d+ ms$/.test(info.text.split('\n')[1] || ''), json(info));
  await page.evaluate(() => { _segMaxWorkers = 0; _segBypassMapCache = true; });   // the map cache would skip the network
  await page.evaluate(() => runAutoSegmentation());
  const mainRun = await page.evaluate(() => { _segMaxWorkers = Infinity; _segBypassMapCache = false; return segModelInfoText().split('\n')[1]; });
  record('with no workers the run and status line say main thread', /^Last run: \d+ of \d+ segmented cells kept · main thread \d+ ms/.test(mainRun), mainRun);

  // 10. Refusals instead of a watershed run.
  const r10 = await after(() => page.evaluate(k => { selectSegMethod('model:ffffffffffff'); return $('segMethod').value === 'model:' + k; }, keyA));
  record('selectSegMethod with an unknown key refuses and keeps the selection', r10.r && r10.added.includes(REFUSE_NONE), json(r10));
  const r10b = await after(() => page.evaluate(async () => { $('segMethod').value = ''; await runAutoSegmentation(); return segmentedImageLabels; }));
  record('an empty method is refused (no watershed run) and the mask is cleared', r10b.r === null && r10b.added.includes(REFUSE_NONE), json(r10b));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await waitModelRun();

  // 13-14. The terminal shadow, and the recalled analyze() file.
  await page.evaluate(() => selectSegMethod('watershed'));
  await page.waitForFunction(() => segmentedImageLabels?.source === 'watershed' && !segPending);
  const t13 = await after(() => page.evaluate(async name => { await runTerminalStatement(`loadSegModel("${name}")`); return $('segMethod').value; }, FILE_A));
  record('terminal: loadSegModel("<name>") re-selects the loaded model', t13.r === 'model:' + keyA && t13.added.some(s => s.endsWith('is already loaded — selected it.')), json(t13));
  await waitModelRun();
  record('a recalled analyze() still loads the movie, not the model file', await page.evaluate(() => resolveTerminalConfig({}).file.name) === 'movie.tif');
  // A file name with a double quote: the logged command is still one valid string, and the terminal recalls it.
  const qName = 'tiny "quoted".safetensors';
  const tq = await after(async () => {
    const js = await page.evaluate(async ({ b, name }) => { await loadSegModel(__mk(name, b)); return logHistory.filter(e => e.type === 'cmd').at(-1).jsOverride; }, { b: bA, name: qName });
    await waitModelRun();
    const err = await page.evaluate(js => runTerminalStatement(js).then(() => null, e => String(e && e.message || e)), js);
    await waitModelRun();
    return { js, err };
  });
  record('a model file name with a double quote is logged as a valid command, and the terminal recalls it',
    tq.r.js === `loadSegModel(${JSON.stringify(qName)})` && tq.r.err === null && tq.added.filter(s => s.endsWith('is already loaded — selected it.')).length === 2, json(tq));

  // Source and mask files register without becoming the default file; a model run reads the source image.
  await page.setInputFiles('#segSourceFile', { name: 'source.tif', mimeType: 'image/tiff', buffer: Buffer.from(imageB64, 'base64') });
  await page.waitForFunction(() => segSourceImage?.name === 'source.tif' && segmentedImageLabels?.source === 'model' && !segPending);
  await page.setInputFiles('#segFile', { name: 'mask.tif', mimeType: 'image/tiff', buffer: Buffer.from(maskB64, 'base64') });
  await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && !segPending);
  const reg = await page.evaluate(() => ({ source: _terminalFileRegistry.has('source.tif'), mask: _terminalFileRegistry.has('mask.tif'), last: _lastTerminalFile.name }));
  record('source and mask files are recallable by name but never the default file; loadSegmentationSource logs its command',
    reg.source && reg.mask && reg.last === 'movie.tif' && (await cmds()).includes('loadSegmentationSource("source.tif")'), json(reg));
  record('the source image line names a segmentation source (not a watershed one)', (await lines()).includes('Segmentation source image: source.tif (33×29).'), json((await lines()).filter(s => /source image/.test(s))));
  const viaTerm = await page.evaluate(async b => {
    window.__mask9 = __mk('mask9.tif', b);
    await runTerminalStatement('loadSegmentedImage(__mask9)');
    while (segPending) await new Promise(r => setTimeout(r, 10));
    let noArg = 'ok'; try { await loadSegmentationSource(); } catch (e) { noArg = e.message; }
    return { last: _lastTerminalFile.name, known: _terminalFileRegistry.has('mask9.tif'), source: segmentedImageLabels && segmentedImageLabels.source, noArg };
  }, maskB64);
  record('terminal loadSegmentedImage(<File>) registers the mask without making it the default file; loadSegmentationSource() without a file does nothing',
    viaTerm.last === 'movie.tif' && viaTerm.known && viaTerm.source === 'imported' && viaTerm.noArg === 'ok', json(viaTerm));
  // A source of another size than the loaded movie (not live): refused with the size message, the source in use stays.
  const upC = A.meta.find(m => m.name === 'up');
  const wrong = await after(async () => {
    await page.evaluate(() => { window.__nLog = logHistory.length; });
    await page.setInputFiles('#segSourceFile', { name: 'small.tif', mimeType: 'image/tiff', buffer: caseTiff('up') });
    await page.waitForFunction(() => !segPending && logHistory.slice(__nLog).some(e => e.type === 'log' && String(e.text).startsWith('!!! Load source image failed')));
    return page.evaluate(() => segSourceImage && segSourceImage.name);
  });
  record('a source image of another size than the loaded movie is refused with the size message; the source in use stays',
    wrong.r === 'source.tif' && wrong.added.includes(`!!! Load source image failed: image is ${upC.w}×${upC.h}, but the loaded movie is 33×29. Use an image of the same pixel dimensions.`), json(wrong));
  await page.evaluate(() => runAutoSegmentation(true));
  record('a run with a separate source image replaces the imported mask', await page.evaluate(() => segmentedImageLabels.source === 'model'));

  // Wrapper guards: a bad Pixel size and a mismatched source are refused before the core; no stale effect from a cancelled run.
  const g1 = await after(() => page.evaluate(async () => { const n = _segForwardCount; $('pxnm').value = '-5'; await runAutoSegmentation(); $('pxnm').value = '100'; return { ran: _segForwardCount - n, mask: segmentedImageLabels }; }));
  record('a non-positive Pixel size is refused before the core', g1.r.ran === 0 && g1.r.mask === null
    && g1.added.includes('!!! Segmentation model: Pixel size (nm) must be a positive number (it is -5) — set Pixel size (nm).'), json(g1));
  const g2 = await after(() => page.evaluate(async () => {
    const n = _segForwardCount, keep = segSourceImage;
    segSourceImage = { name: 'bad', img: new Uint16Array(10), w: 33, h: 29 };
    try { await runAutoSegmentation(); } finally { segSourceImage = keep; }
    return { ran: _segForwardCount - n, mask: segmentedImageLabels };
  }));
  record('a source with the wrong number of pixels is refused before the core', g2.r.ran === 0 && g2.r.mask === null
    && g2.added.includes('!!! Segmentation model: the source image has 10 values for 33×29 px (957 expected) — choose another image.'), json(g2));

  const prog = await page.evaluate(async () => {
    let cap = null; const orig = segmentWithModelCore;
    window.segmentWithModelCore = (m, img, w, h, o) => { cap = o.onProgress; return orig(m, img, w, h, o); };
    try { await runAutoSegmentation(); } finally { window.segmentWithModelCore = orig; }
    setProg(null); cap(33); const live = $('prog').style.width;
    segJob++; cap(66); const stale = $('prog').style.width;
    setProg(null);
    return { live, stale, source: segmentedImageLabels && segmentedImageLabels.source };
  });
  record('progress updates move the bar only while the run is current', prog.live === '33%' && prog.stale === '33%' && prog.source === 'model', json(prog));

  const late = await after(() => page.evaluate(async () => {
    const orig = segmentWithModelCore; let calls = 0, gate; const gated = new Promise(r => { gate = r; });
    window.segmentWithModelCore = async (m, img, w, h, o) => { if (calls++ === 0) { await gated; throw new Error('model not loaded'); } return orig(m, img, w, h, o); };
    try {
      const p1 = runAutoSegmentation();
      while (calls < 1) await new Promise(r => setTimeout(r, 5));
      const p2 = runAutoSegmentation();
      await p2; gate(); await p1;
    } finally { window.segmentWithModelCore = orig; }
    return { source: segmentedImageLabels && segmentedImageLabels.source, pending: segPending };
  }));
  record('a cancelled run that fails late is silent and leaves the newer run committed',
    late.r.source === 'model' && !late.r.pending && !late.added.some(s => /failed|model not loaded/.test(s)), json(late));

  // Memory: the wrappers pass the budget and the resident bytes to the core.
  const mem = await page.evaluate(async () => {
    // need1: the least per-worker budget at which the picker finds a tile for this 33x29 image (padded to the model's multiple).
    const m = segSelectedModel(), c = m.compiled, P = 1 << c.D, Wp = Math.ceil(33 / P) * P, Hp = Math.ceil(29 / P) * P, models = segModelsResidentBytes();
    let lo = 0, hi = 1 << 30;
    while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (segPickWorkers(c, Wp, Hp, 1, segCpuArenaCap(), () => mid)) hi = mid; else lo = mid; }
    const need1 = hi;
    const own = Object.getOwnPropertyDescriptor(stack, 'residentBytes'), base = (stack.residentBytes || 0) + models;
    const run = async (budget, resident) => {
      $('memBudgetGB').value = String(budget / 1073741824);
      if (resident) Object.defineProperty(stack, 'residentBytes', { value: resident, configurable: true });
      const n = logHistory.length;
      _segBypassMapCache = true;   // the memory checks are on the network path
      try { await runAutoSegmentation(); } finally { _segBypassMapCache = false; $('memBudgetGB').value = ''; if (resident) { if (own) Object.defineProperty(stack, 'residentBytes', own); else delete stack.residentBytes; } }
      return { texts: logHistory.slice(n).filter(e => e.type === 'log').map(e => e.text), mask: segmentedImageLabels && segmentedImageLabels.source };
    };
    return { models, need1, withoutModels: await run(need1 + 1000, 0), withModels: await run(base + need1 + 1000, 0), withMovie: await run(base + need1 + 1000, 10 * 1048576) };
  });
  const memRe = /^!!! Segmentation model: not enough memory for one tile \(\d+ MB needed, \d+ MB available\) — free memory or raise Total memory budget\.$/;
  record('the resident bytes of the loaded models count against the memory budget', mem.models > 0 && mem.withoutModels.texts.some(s => memRe.test(s)) && mem.withoutModels.mask === null, json(mem.withoutModels));
  record('the same budget plus the models passes', !mem.withModels.texts.some(s => memRe.test(s)) && mem.withModels.mask === 'model', json(mem.withModels));
  record('the movie\'s resident bytes count against the memory budget too', mem.withMovie.texts.some(s => memRe.test(s)) && mem.withMovie.mask === null, json(mem.withMovie));
  await page.evaluate(() => runAutoSegmentation(true));

  // Load model guards: R0 by size, a non-refusal error, and R13m/R13w through the wrapper.
  const g3 = await after(() => page.evaluate(async () => {
    const big = { name: 'big.safetensors', size: 300 * 1048576, arrayBuffer: async () => { throw new Error('must not be read'); } };
    const bad = { name: 'range.safetensors', size: 100, arrayBuffer: () => Promise.reject(new RangeError('Array buffer allocation failed')) };
    return [await loadSegModel(big), await loadSegModel(bad)];
  }));
  record('R0 by file size without reading; a RangeError is logged as "Load model failed", both return null',
    g3.r[0] === null && g3.r[1] === null && g3.added.includes('!!! Load model: big.safetensors is 300 MB, over the 256 MB limit for model files — use a smaller model.')
    && g3.added.includes('!!! Load model failed: Array buffer allocation failed'), json(g3));
  const g4 = await after(() => page.evaluate(async b => {
    $('memBudgetGB').value = '0.00001';
    try { return await loadSegModel(__mk('tight.safetensors', b)); } finally { $('memBudgetGB').value = ''; }
  }, bA));
  record('R13m fires through Load model with a tiny budget; nothing is added',
    g4.r === null && g4.added.some(s => /^!!! Load model: tight\.safetensors needs \d+ MB of working memory for its smallest tile, over the 0 MB per segmentation worker — use a smaller model\.$/.test(s)), json(g4));
  // R13w needs more weight copies than one tile's bytes, which the real pool (1-4 workers) may not give: a stand-in pool
  // of n references to the first real worker (restored after) sets the copies to 1 + n on any machine. R13w refuses
  // before the self-test, so no tile is posted to it.
  const g5 = await after(() => page.evaluate(async b => {
    const m = await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'B.safetensors'), c = m.compiled, real = await getSegWorkerPool();
    const si = m.selftest, e0 = 2 * c.halo + (1 << c.D), need = segArenaBytes(c, Math.max(e0, si.W), Math.max(e0, si.H), true);
    const n = Math.ceil(2 * need / m.bytes), copies = 1 + n, keep = _segPool, n0 = segModels.size;
    _segPool = new Array(n).fill(real ? real[0] : {});
    try {
      const resident = (stack.residentBytes || 0) + segModelsResidentBytes(), avail = Math.floor((need + m.bytes * copies) / 2);
      $('memBudgetGB').value = String((resident + avail) / 1073741824);
      const r = await loadSegModel(__mk('weights.safetensors', b));
      return { refused: r === null, added: segModels.size - n0, need, w: m.bytes, copies };
    } finally { _segPool = keep; $('memBudgetGB').value = ''; }
  }, bB));
  const w13 = g5.r;
  record(`R13w fires through Load model (${w13.copies} copies of ${w13.w} B over a budget that holds one ${w13.need} B tile); nothing is added`,
    w13.refused && w13.added === 0 && g5.added.includes(`!!! Load model: weights.safetensors needs ${(w13.w * w13.copies / 1048576).toFixed(0)} MB for its weights (${w13.copies} copies), over the memory budget — free memory or raise Total memory budget.`), json(g5));

  // 15. LRU at four models: the least recently selected one goes.
  await tickApply(false);
  const m2 = await page.evaluate(async b => { const m = await loadSegModel(__mk('m2.safetensors', b)); const pool = await getSegWorkerPool(); return { key: m && m.key, w0: pool && pool[0]._segKey, size: segModels.size }; }, variant(FIXTURES.A, 'M2'));
  record('a loaded model has its self-test run on the first segmentation worker', !!m2.key && m2.w0 === m2.key && m2.size === 3, json(m2));
  const m3 = await page.evaluate(async b => { await loadSegModel(__mk('m3.safetensors', b)); return segModels.size; }, variant(FIXTURES.A, 'M3'));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  const l15 = await after(() => page.evaluate(async b => { await loadSegModel(__mk('m4.safetensors', b)); return { size: segModels.size, keys: [...segModels.keys()] }; }, variant(FIXTURES.A, 'M4')));
  record('a fifth model evicts the least recently selected one (B), logs it, and A stays selectable',
    m3 === 4 && l15.r.size === 4 && !l15.r.keys.includes(keyB) && l15.r.keys.includes(keyA)
    && l15.added.includes(`Segmentation model Tiny B with a long display name 1.0.0 (${keyB}) unloaded — at most 4 models stay loaded; Load model… adds it again.`), json({ m3, l15 }));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  const lru = await page.evaluate(k => ({ value: $('segMethod').value, loaded: [...$('segMethod').options].filter(o => o.value.startsWith('model:')).length,
    saved: [...$('segMethod').options].filter(o => o.value.startsWith('saved:')).map(o => o.value.slice(6)) }), keyA);
  // Remember loaded models (on by default) keeps the evicted model listed as "(saved)".
  record('after the eviction the list has Watershed, four models and the evicted one as (saved)', lru.value === 'model:' + keyA && lru.loaded === 4 && lru.saved.length === 1, json(lru));

  // The row shows while there is a model; off forgets them all, on again keeps the ones loaded now.
  const rem = await page.evaluate(async () => {
    const o = { row: $('segRememberRow').style.display !== 'none' };
    await setRememberSegModels(false); o.off = segSavedModels.size; o.rowOff = $('segRememberRow').style.display !== 'none';
    { const p = setRememberSegModels(true), q = setRememberSegModels(false); await Promise.all([p, q]); o.quick = segSavedModels.size + (await segSavedTx('readonly', m => m.getAllKeys())).length;   // off while the files are being saved
      setRememberSegModels(true); setRememberSegModels(false); await setRememberSegModels(true); o.again = (await segSavedTx('readonly', m => m.getAllKeys())).length - segModels.size; await setRememberSegModels(false); }
    await setRememberSegModels(true); o.on = [...segSavedModels.keys()].sort().join() === [...segModels.keys()].sort().join();
    o.pads = ['segInvertRow', 'segModelInvertRow', 'segAreaMinRow'].map(id => getComputedStyle($(id)).paddingLeft); return o;
  });
  record('Remember loaded models: shown with a model; off forgets, on again keeps the loaded models; Invert intensity is not indented',
    rem.row && rem.rowOff && rem.off === 0 && rem.quick === 0 && rem.again === 0 && rem.on && new Set(rem.pads).size === 1, json(rem));

  // 11-12. No image; clearing for new data keeps the models.
  const n12 = await page.evaluate(() => segModels.size), o12 = await options();
  const g11 = await after(() => page.evaluate(async () => {
    clearSegmentationForNewData(); stack = null;
    syncButtons();
    const afterClear = { apply: $('segApplyBtn').disabled, size: segModels.size, n: $('segMethod').options.length };
    $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 100));
    return { afterClear, mask: segmentedImageLabels };
  }));
  record('clearSegmentationForNewData keeps the models and their options; with no data Apply segmentation is greyed out',
    g11.r.afterClear.apply && g11.r.afterClear.size === n12 && g11.r.afterClear.n === o12.length, json(g11.r.afterClear));
  record('with no image a forced model run is refused', g11.added.includes(REFUSE_NOIMG) && g11.r.mask === null, json(g11));

  record('no unhandled promise rejection during the whole run', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));

  // ---- Part 2. Sources are fixture A cases loaded with Load source image; part 1 ended with no movie
  // (clearSegmentationForNewData(); stack=null;), Apply ticked and model A selected. ----
  const settle = () => page.waitForFunction(() => !segPending);
  const fire = (id, value, ev = 'change') => page.evaluate(({ id, value, ev }) => { $(id).value = value; $(id).dispatchEvent(new Event(ev)); }, { id, value, ev });
  const loadSource = async (name, c) => {
    await page.setInputFiles('#segSourceFile', { name, mimeType: 'image/tiff', buffer: caseTiff(c) });
    await page.waitForFunction(n => segSourceImage?.name === n && !segPending, name);
  };
  const line2 = () => page.evaluate(() => segModelInfoText().split('\n')[1] || '');
  const lastCmd = () => page.evaluate(() => { const e = logHistory.filter(e => e.type === 'cmd').at(-1);
    return { js: e.jsOverride || jsCommandFor(e.config), config: e.config, hasFile: e.config.file !== undefined, hasSource: e.config.segmentationSource !== undefined }; });
  // Fires a control change and waits for its run: a new mask? its source? network runs?
  const postOnly = async (id, value) => {
    await page.evaluate(() => { window.__prev = segmentedImageLabels; window.__n = _segForwardCount; });
    await fire(id, value); await settle();
    return page.evaluate(() => ({ fresh: !!segmentedImageLabels && segmentedImageLabels !== window.__prev, source: segmentedImageLabels && segmentedImageLabels.source, net: _segForwardCount - window.__n }));
  };
  // The committed mask equals the distance-watershed of the cached maps at these settings (0 = the model's value).
  const matchesPost = (fgT, hMin, pxnm) => page.evaluate(({ fgT, hMin, pxnm }) => {
    if (typeof segModelMapCache === 'undefined' || !segModelMapCache || !segmentedImageLabels) return false;
    const c = segModelMapCache, pp = segSelectedModel().desc.postprocess.params;
    const exp = segPostDistanceWatershed(c.fg, c.dist, c.w, c.h, { fgThreshold: fgT || pp.fg_threshold, hMin: hMin || pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, pxnm) });
    const got = segmentedImageLabels.arr;
    return exp.length === got.length && exp.every((v, i) => v === got[i]);
  }, { fgT, hMin, pxnm });

  const params = await page.evaluate(() => JSON.stringify([PARAMS.segModelFgThreshold, PARAMS.segModelHMin, PARAMS.segMethod]));
  record('PARAMS: the two model rows and the documented segMethod options', params === json([
    { type: 'number', id: 'segModelFgThreshold', label: 'Model foreground threshold', min: 0, max: 1, step: 0.05, default: 0, blankAtDefault: true },
    { type: 'number', id: 'segModelHMin', label: 'Model seed dynamics (distance)', min: 0, max: 1, step: 0.01, default: 0, blankAtDefault: true },
    { type: 'enum', id: 'segMethod', label: 'Segmentation method', options: ['watershed', 'model'], default: 'watershed' }]), params);

  // An imported mask does not depend on Pixel size: with no movie and no source image (a CSV plus a mask), a Pixel size
  // change keeps it and runs nothing.
  await page.setInputFiles('#segFile', { name: 'mask0.tif', mimeType: 'image/tiff', buffer: Buffer.from(maskB64, 'base64') });
  await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && !segPending);
  const px0 = await after(async () => { const o = await postOnly('pxnm', '110'); await fire('pxnm', '100'); await settle(); return o; });
  record('no movie, no source image: a Pixel size change keeps the imported mask and runs nothing',
    px0.r.source === 'imported' && !px0.r.fresh && px0.r.net === 0 && !px0.added.includes(REFUSE_NOIMG), json(px0));

  // 3. Commands with the fields blank (first, before any field is set), and 5: no "is outside" line at 100 nm.
  const blank = await page.evaluate(() => [$('segModelFgThreshold').value, $('segModelHMin').value]);
  const r3 = await after(() => loadSource('native.tif', 'native'));
  const c3 = await lastCmd();
  record('a network run logs Invert intensity, the threshold fields (blank = 0) and selectSegMethod',
    json(blank) === '["",""]' && c3.js === `$('segModelInvert').checked=false; $('segModelFgThreshold').value=0; $('segModelHMin').value=0;\nselectSegMethod('model:${keyA}')`, json({ blank, c3 }));
  record('with no movie the command has no file: and names the model and source files (F-9)',
    !c3.hasFile && c3.config.segmentationModel === FILE_A && c3.config.segmentationSource === 'native.tif' && c3.config.pxnm === 100, json(c3));
  record('a separate source image adds no Data projection note', !r3.added.includes(PROJ_NOTE), json(r3.added));
  record('at 100 nm (inside 65–160 nm) no "is outside" line', !r3.added.some(s => s.includes('is outside'))
    && await page.evaluate(() => segmentedImageLabels?.source === 'model'), json(r3.added));

  // 2. Placeholders.
  const ph = await page.evaluate(() => [$('segModelFgThreshold').placeholder, $('segModelHMin').placeholder]);
  record('placeholders show the model\'s own values', ph[0] === fxA.fg_threshold.toFixed(2) && ph[1] === '0.20', json(ph));
  // the whole placeholder fits the field's text box (a longer text is cut off: "model: 0.5")
  const phFit = await page.evaluate(() => ['segModelFgThreshold', 'segModelHMin'].map(id => {
    const e = $(id), cs = getComputedStyle(e), c = document.createElement('canvas').getContext('2d'); c.font = cs.font;
    return { id, text: e.placeholder, width: Math.ceil(c.measureText(e.placeholder).width), room: e.getBoundingClientRect().width - ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((s, k) => s + parseFloat(cs[k]), 0) };
  }));
  record('placeholders fit their fields without being cut off', phFit.every(f => f.room > 0 && f.width <= f.room), json(phFit));

  // 1. Threshold and in-range Pixel size: a new mask from the cached maps, no network run.
  const t1 = await postOnly('segModelFgThreshold', '0.6');
  const m1 = await matchesPost(0.6, 0, 100);
  const d1 = await page.evaluate(() => {
    if (typeof segModelMapCache === 'undefined' || !segModelMapCache) return null;
    const c = segModelMapCache, pp = segSelectedModel().desc.postprocess.params, o = { hMin: pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, 100) };
    const a = segPostDistanceWatershed(c.fg, c.dist, c.w, c.h, { ...o, fgThreshold: 0.6 }), b = segPostDistanceWatershed(c.fg, c.dist, c.w, c.h, { ...o, fgThreshold: pp.fg_threshold });
    return a.some((v, i) => v !== b[i]);
  });
  record('Foreground threshold re-runs only the post-processing, at the new threshold (which changes the mask)',
    t1.fresh && t1.source === 'model' && t1.net === 0 && m1 && d1 === true, json({ t1, m1, d1 }));
  const p1 = await postOnly('pxnm', '110');
  const mp = await matchesPost(0.6, 0, 110);
  record('an in-range Pixel size change re-runs only the post-processing (min. area at the new size)',
    p1.fresh && p1.source === 'model' && p1.net === 0 && mp, json({ p1, mp }));
  await fire('pxnm', '100'); await settle();
  await fire('segModelFgThreshold', ''); await settle();

  // 4. Settings guard.
  await page.evaluate(() => selectSegMethod('watershed'));
  await page.waitForFunction(() => segmentedImageLabels?.source === 'watershed' && !segPending);
  const s4 = await after(() => page.evaluate(async () => {
    await loadSettingsJson(new File([JSON.stringify({ format: 'webSMLM-settings', values: { segMethod: 'model:ffffffffffff' } })], 's.json'));
    return $('segMethod').value;
  }));
  record('Load settings with an unavailable segMethod keeps the current method and says so',
    s4.r === 'watershed' && s4.added.includes(REFUSE_METHOD('model:ffffffffffff', 'watershed')) && s4.added.includes('0 of 1 values applied.'), json(s4));
  const avail = await page.evaluate(k => typeof segMethodAvailable === 'function'
    ? [segMethodAvailable('watershed'), segMethodAvailable('model:' + k), segMethodAvailable('model:ffffffffffff'), segMethodAvailable('')] : null, keyA);
  record('segMethodAvailable: enabled options only', json(avail) === '[true,true,false,false]', json(avail));
  const s4b = await after(() => page.evaluate(async k => {
    await loadSettingsJson(new File([JSON.stringify({ format: 'webSMLM-settings', values: { segMethod: 'model:' + k } })], 's2.json'));
    return $('segMethod').value;
  }, keyA));
  await waitModelRun();
  record('Load settings naming a loaded model applies it', s4b.r === 'model:' + keyA && s4b.added.includes('1 of 1 values applied.')
    && !s4b.added.some(s => s.startsWith('!!! Segmentation method')), json(s4b));

  // 5. Pixel size outside the range: resampled at 250 nm, refused at 700 nm.
  await loadSource('up.tif', 'up');
  const r5 = await after(async () => { await fire('pxnm', '250'); await settle(); });
  const st5 = await line2();
  record('Pixel size 250 nm: the resampling line, and status line 2 says resampled',
    r5.added.includes("Segmentation model: Pixel size 250 nm is outside Tiny A's 65–160 nm range — resampled ×1.5625 to 160 nm (31×28 px).")
    && st5.includes('· resampled ×1.5625') && await page.evaluate(() => segmentedImageLabels?.source === 'model'), json({ added: r5.added, st5 }));
  const r5b = await after(async () => { await fire('pxnm', '700'); await settle(); return page.evaluate(() => segmentedImageLabels); });
  record('Pixel size 700 nm: the 4× refusal and no mask', r5b.r === null
    && r5b.added.includes("!!! Segmentation model: Pixel size 700 nm is more than 4× outside Tiny A's 65–160 nm range — check Pixel size (nm)."), json(r5b));
  await fire('pxnm', '100'); await settle();
  record('with no mask (after the refusal), a Pixel size change back into range runs the model again',
    await page.evaluate(() => segmentedImageLabels?.source === 'model'), json(await page.evaluate(() => segmentedImageLabels && segmentedImageLabels.source)));

  // 6. The out-of-distribution warning.
  const r6 = await after(() => loadSource('ood.tif', 'ood'));
  const st6 = await line2();
  record('an out-of-distribution source: the warning line, and status line 2 ends "out of range"',
    r6.added.some(s => s.startsWith(OOD_PREFIX)) && st6.endsWith('· out of range — see log'), json({ added: r6.added, st6 }));
  const r6b = await after(() => loadSource('native2.tif', 'native'));
  record('the native source: no out-of-distribution line for that run', !r6b.added.some(s => s.startsWith(OOD_PREFIX))
    && await page.evaluate(() => segmentedImageLabels?.source === 'model') && !(await line2()).includes('out of range'), json(r6b.added));

  // A superseded run never writes the map cache: the first run is held at the core until a newer run has committed.
  const sup = await page.evaluate(async () => {
    const orig = segmentWithModelCore; let calls = 0, gate; const gated = new Promise(r => { gate = r; });
    window.segmentWithModelCore = async (...a) => { if (calls++ === 0) await gated; return orig(...a); };
    _segBypassMapCache = true;
    try {
      const p1 = segmentWithModel();
      while (calls < 1) await new Promise(r => setTimeout(r, 5));
      await segmentWithModel();
      const newer = segModelMapCache;
      gate(); await p1;
      return { kept: !!newer && segModelMapCache === newer, source: segmentedImageLabels && segmentedImageLabels.source, calls, pending: segPending };
    } finally { window.segmentWithModelCore = orig; _segBypassMapCache = false; }
  });
  record('a superseded run leaves the map cache to the newer run', sup.kept && sup.source === 'model' && sup.calls === 2 && !sup.pending, json(sup));

  // 7. An imported mask, then a model control change regenerates.
  await page.setInputFiles('#segFile', { name: 'mask2.tif', mimeType: 'image/tiff', buffer: Buffer.from(maskB64, 'base64') });
  await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && !segPending);
  const px7 = await postOnly('pxnm', '110');
  await fire('pxnm', '100'); await settle();
  record('with a source image, a Pixel size change keeps the imported mask (no run, no network)',
    px7.source === 'imported' && !px7.fresh && px7.net === 0 && await page.evaluate(() => segmentedImageLabels?.source === 'imported'), json(px7));
  const t7 = await postOnly('segModelHMin', '0.3');
  const m7 = await matchesPost(0, 0.3, 100);
  record('an imported mask, then Seed dynamics (distance): a model mask again, from the cached maps', t7.source === 'model' && t7.net === 0 && m7, json({ t7, m7 }));
  await fire('segModelHMin', ''); await settle();

  // 8. Show image and opacity read the model mask as any other.
  const s8 = await page.evaluate(async () => {
    await showSegmentationSourceWhileHeld(); const held = $('rawTitle').textContent;
    restoreSegmentationAfterHold(); const back = $('rawTitle').textContent;
    $('segOpacity').value = '0'; $('segOpacity').dispatchEvent(new Event('input')); const op = $('segOpacityValue').textContent;
    $('segOpacity').value = '50'; $('segOpacity').dispatchEvent(new Event('input'));
    return { held, back, op, source: segmentedImageLabels && segmentedImageLabels.source };
  });
  record('Show image and opacity work on a model mask', s8.held === 'Source image' && s8.back === 'Segmented image' && s8.op === '0%' && s8.source === 'model', json(s8));

  // Ruling (a): a non-Error rejection is normalised; changeSegMethod's un-awaited run raises no unhandled rejection.
  const ra = await after(() => page.evaluate(async k => {
    const orig = segmentWithModelCore, u0 = __unhandled.length;
    window.segmentWithModelCore = () => Promise.reject('plain string');
    try { selectSegMethod('model:' + k); while (segPending) await new Promise(r => setTimeout(r, 10)); await new Promise(r => setTimeout(r, 50)); }
    finally { window.segmentWithModelCore = orig; }
    return { unhandled: __unhandled.slice(u0), mask: segmentedImageLabels };
  }, keyA));
  record('a non-Error rejection is logged as "Segmentation model failed", with no unhandled rejection',
    ra.added.includes('!!! Segmentation model failed: plain string') && ra.r.unhandled.length === 0 && ra.r.mask === null, json(ra));
  await page.evaluate(() => runAutoSegmentation());

  // Ruling (b): the Pixel-size check runs before the source is resolved (no projection or image work first).
  const rb = await after(() => page.evaluate(async () => {
    const orig = segResolveSource; let calls = 0;
    window.segResolveSource = (...a) => { calls++; return orig(...a); };
    $('pxnm').value = '-5';
    try { await segmentWithModel(); } finally { $('pxnm').value = '100'; window.segResolveSource = orig; }
    return calls;
  }));
  record('a bad Pixel size is refused before the source is resolved', rb.r === 0
    && rb.added.includes('!!! Segmentation model: Pixel size (nm) must be a positive number (it is -5) — set Pixel size (nm).'), json(rb));
  await page.evaluate(() => runAutoSegmentation());

  // 9. Switching to Watershed during a model run (forced network): immediately, and while the network runs.
  const s9 = await page.evaluate(async k => {
    const sleep = ms => new Promise(r => setTimeout(r, ms)), out = {};
    _segBypassMapCache = true;
    try {
      const p = segmentWithModel(); selectSegMethod('watershed'); await p;
      while (segPending) await sleep(10);
      out.immediate = segmentedImageLabels && segmentedImageLabels.source;
      selectSegMethod('model:' + k); while (segPending) await sleep(10);
      const orig = segmentWithModelCore; let started; const go = new Promise(r => { started = r; });
      window.segmentWithModelCore = (...a) => { started(); return orig(...a); };
      try { const p2 = segmentWithModel(); await go; selectSegMethod('watershed'); await p2; while (segPending) await sleep(10); }
      finally { window.segmentWithModelCore = orig; }
      out.during = segmentedImageLabels && segmentedImageLabels.source;
    } finally { _segBypassMapCache = false; }
    return out;
  }, keyA);
  record('switching to Watershed during a model run leaves the watershed mask', s9.immediate === 'watershed' && s9.during === 'watershed', json(s9));

  // 10. ALEX re-runs a model mask, as it does a watershed one.
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await waitModelRun();
  const toggleAlex = () => page.evaluate(() => { $('alexEnabled').checked = !$('alexEnabled').checked; $('alexEnabled').dispatchEvent(new Event('change')); });
  const alex = await after(async () => { await toggleAlex(); await settle(); return page.evaluate(() => segmentedImageLabels && segmentedImageLabels.source); });
  record('toggling ALEX re-runs a model mask', alex.r === 'model' && alex.added.some(s => /^Segmented image: \d+ cell\(s\), /.test(s)), json(alex));
  await toggleAlex(); await settle();

  // 3 (cont.) and F-9: the movie's Data projection as source; file: is the movie, not the last-registered settings file.
  await page.evaluate(() => { const m = $('segMethod').value; clearSegmentationForNewData(); selectSegMethod(m); });   // a loaded source image or mask would be kept by the load
  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movieBytes });
  await page.waitForFunction(() => stack?.w === 33 && !$('runBtn').disabled);
  await page.evaluate(() => loadSettingsJson(new File([JSON.stringify({ format: 'webSMLM-settings', values: { segOpacity: 50 } })], 'later.json')));
  const r3b = await after(async () => { await tickApply(true); await waitModelRun(); });
  const c3b = await lastCmd();
  record('Data projection source: the note, and the command has the movie as file: and no segmentationSource (F-9)',
    r3b.added.includes(PROJ_NOTE) && c3b.config.file === 'movie.tif' && !c3b.hasSource && c3b.config.segmentationModel === FILE_A
    && await page.evaluate(() => _lastTerminalFile.name) === 'later.json', json({ added: r3b.added, c3b }));
  const cli = await page.evaluate(() => {
    logCmdStyle = 'cli'; renderLogText();
    const s = formatLogEntry(logHistory.filter(e => e.type === 'cmd').at(-1), true, null);
    logCmdStyle = 'js'; renderLogText();
    return s;
  });
  record('the CLI form of the command names the model file and the movie', cli.includes(`--segmentationModel ${FILE_A}`) && cli.includes('--file movie.tif'), cli);

  // 4 (cont.): the autorun query guard, on a fresh page.
  const page2 = await browser.newPage();
  try {
    await page2.goto(url + '?autorun=1&segMethod=' + encodeURIComponent('model:ffffffffffff'));
    await page2.waitForFunction(() => window.webSMLM?.analyze && logHistory.some(e => e.type === 'log' && String(e.text).startsWith('autorun=1 but no ?fileUrl=')));
    const L2 = await readLogLines(page2), v2 = await page2.evaluate(() => $('segMethod').value);
    record('autorun: an unavailable segMethod is refused and the method stays', L2.includes(REFUSE_METHOD('model:ffffffffffff', 'watershed')) && v2 === 'watershed', json({ v2, L2: L2.slice(-4) }));
  } finally { await page2.close(); }

  // 5. Bundled models (models/segmentation): a Download button under Load model, never a menu entry; withheld where the page cannot
  // fetch them. The click warns first (a network request to the site, named in the dialog) and requests nothing when the dialog is
  // declined; accepted, a failed download is logged with the way to get the file by hand, and the real file, served at that path,
  // is downloaded and loaded like Load model (selected, its file name kept, its button gone).
  const BUNDLED = 'rod-bf-unet16-2.0.0.safetensors';
  const page3 = await browser.newPage();
  try {
    await page3.goto(url);
    await page3.waitForFunction(() => window.webSMLM?.analyze);
    await page3.evaluate(() => { $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change')); $('segBox').open = true; });   // the button sits in the (closed by default) Segmentation section
    const row = () => page3.evaluate(() => ({ shown: $('segBundledRow').style.display !== 'none', labels: [...$('segBundledRow').children].map(b => b.textContent),
      options: [...$('segMethod').options].map(o => [o.value, o.disabled]) }));
    const r0 = await row();
    record('http page: one Download button under Load model, and no bundled entry in the Segmentation method menu',
      r0.shown && json(r0.labels) === json(['Download Rod bacteria BF 2.0.0']) && json(r0.options) === json([['watershed', false], ['load-model', false]]), json(r0));
    const noHttp = await page3.evaluate(() => {
      const keep = segBundledAvailable; segBundledAvailable = () => false;
      try { syncSegMethodOptions(); return { shown: $('segBundledRow').style.display !== 'none', options: [...$('segMethod').options].map(o => [o.value, o.disabled]) }; }
      finally { segBundledAvailable = keep; syncSegMethodOptions(); }
    });
    record('page not served over http(s): no Download button, Load model… stays', !noHttp.shown && json(noHttp.options) === json([['watershed', false], ['load-model', false]]), json(noHttp));

    let hits = 0, serve = false;
    await page3.route('**/models/segmentation/' + BUNDLED, route => { hits++; return serve ? route.fulfill({ status: 200, contentType: 'application/octet-stream', body: readFileSync(join(repoRoot, 'models', 'segmentation', BUNDLED)) }) : route.fulfill({ status: 404, body: '' }); });
    const logged = prefix => page3.waitForFunction(p => logHistory.some(e => e.type === 'log' && String(e.text).startsWith(p)), prefix);
    // Clicks the button and answers the warning dialog; → the dialog's text.
    const click = async accept => {
      const dlg = new Promise(res => page3.once('dialog', d => { res(d.message()); return accept ? d.accept() : d.dismiss(); }));
      await page3.click('#segBundledRow button');
      return dlg;
    };

    // No path other than the button makes a request: the menu cannot name the model, and selectSegMethod() refuses it.
    const L0 = (await readLogLines(page3)).length;
    await page3.evaluate(v => selectSegMethod(v), 'bundled:' + BUNDLED);
    record('a bundled: method value is refused and requests nothing', (await readLogLines(page3)).slice(L0).includes(REFUSE_NONE) && hits === 0, json({ hits }));

    // Dismissed: the warning names the request, the file and the site; nothing is fetched.
    const warn = await click(false);
    await logged(`Download of ${BUNDLED} cancelled`);
    record('the warning names the network request, the file and the site', /network request/.test(warn) && warn.includes('/models/segmentation/' + BUNDLED) && warn.includes(new URL(url).host) && /nothing you loaded is uploaded/i.test(warn), warn);
    record('declining the warning requests nothing and loads nothing', hits === 0 && await page3.evaluate(() => segModels.size === 0 && $('segMethod').value === 'watershed'), json({ hits }));

    // Accepted, but the site answers 404: logged with the way to get the file, the method stays Watershed.
    await click(true);
    await logged(`!!! Segmentation model: could not download ${BUNDLED} (the site answered 404) — download it from https://github.com/`);
    record('accepted but failed: logged with the way to get the file, the method stays Watershed, the button stays',
      hits === 1 && (await row()).shown && await page3.evaluate(() => $('segMethod').value === 'watershed'), json({ hits }));

    // Accepted, the real file: downloaded and loaded like Load model.
    serve = true;
    await click(true);
    await page3.waitForFunction(() => segModels.size === 1 && $('segMethod').value.startsWith('model:'), null, { timeout: 120000 });
    const got = await page3.evaluate(() => ({ key: [...segModels.keys()][0], file: [...segModels.values()][0].fileName, value: $('segMethod').value, options: [...$('segMethod').options].map(o => o.value) }));
    record('accepting downloads and loads the model: selected, file name kept, its button gone',
      hits === 2 && got.file === BUNDLED && got.value === 'model:' + got.key && !got.options.some(v => v.startsWith('bundled:')) && !(await row()).shown, json({ hits, got }));
  } finally { await page3.close(); }

  record('no unhandled promise rejection in part 2', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-segmodel-ui', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model UI checks passed.');
