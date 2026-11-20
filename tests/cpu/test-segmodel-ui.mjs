#!/usr/bin/env node
// Segmentation model UI (webSMLM.html, MODULE: spt and pipeline; spec §8): Load model and Load data add a model
// to Segmentation method, the option list / rows / status line follow the registry, a model run replaces the
// watershed run, and the refusals of loadSegModel() / segmentWithModel() are the logged texts. The page is served
// over http so the segmentation workers exist (a file:// page may get none). Log texts are read unwrapped from
// logHistory, never from the 80-column #logText.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, readSegModel, writeSegModel, readLogLines } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const nat = Uint16Array.from(A.t('native.input'));
const movieBytes = Buffer.from(encodeMultiFrameTiff16([nat, nat], natA.w, natA.h));
const imageB64 = b64(encodeMultiFrameTiff16([nat], natA.w, natA.h));
const maskPx = new Uint16Array(natA.w * natA.h); maskPx[5 * natA.w + 5] = 1;
const maskB64 = b64(encodeMultiFrameTiff16([maskPx], natA.w, natA.h));
const FILE_A = 'tiny-d2-bilinear-f16-1.0.0.safetensors';
const bA = b64(readFileSync(FIXTURES.A.model)), bB = b64(readFileSync(FIXTURES.B.model));
const variant = (fx, name) => { const p = readSegModel(readFileSync(fx.model)); p.model.name = name; return b64(writeSegModel(p)); };
const notModel = (() => { const p = readSegModel(readFileSync(FIXTURES.A.model)); p.metadata.format = 'other'; return b64(writeSegModel(p, { rehash: false })); })();

const { browser, page } = await launchPage({ headless: true, http: true });
const lines = () => readLogLines(page);
const cmds = () => page.evaluate(() => logHistory.filter(e => e.type === 'cmd').map(e => e.jsOverride || jsCommandFor(e.config)));
const after = async action => { const before = (await lines()).length; const r = await action(); return { r, added: (await lines()).slice(before) }; };
const waitModelRun = () => page.waitForFunction(() => segmentedImageLabels?.source === 'model' && !segPending);
const tickApply = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
const options = () => page.evaluate(() => [...$('segMethod').options].map(o => [o.value, o.textContent, o.disabled]));
const visible = ids => page.evaluate(ids => Object.fromEntries(ids.map(id => [id, $(id).style.display !== 'none'])), ids);
const COMMON = ['segLoadRow', 'segAreaMinRow', 'segAreaMaxRow'];
const WATERSHED = ['segHMinRow', 'segThresholdRow', 'segPeakFloodingRow', 'segInvertRow'];
const MODEL = ['segModelInfo', 'segModelFgRow', 'segModelHMinRow'];
const allRows = [...COMMON, ...WATERSHED, ...MODEL];
const shown = (v, ids) => ids.every(id => v[id]), hidden = (v, ids) => ids.every(id => !v[id]);
const REFUSE_NONE = '!!! Segmentation model: no model selected — click Load model and choose a .safetensors file.';
const REFUSE_NOIMG = '!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.';

try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));   // the path regexes below name the CPU paths
  });

  // 1-2. The list before any model, and the button follows Apply segmentation.
  const o0 = await options();
  record('initial list: Watershed and the disabled placeholder; Load model disabled',
    json(o0) === json([['watershed', 'Watershed', false], ['model', 'Model — load a file', true]]) && await page.evaluate(() => $('segModelBtn').disabled), json(o0));
  await tickApply(true);
  const en = await page.evaluate(() => $('segModelBtn').disabled);
  await tickApply(false);
  const dis = await page.evaluate(() => $('segModelBtn').disabled);
  record('Load model is enabled with Apply segmentation and disabled without', en === false && dis === true, json({ en, dis }));
  record('all ten rows hidden while Apply segmentation is unticked', hidden(await visible(allRows), allRows), json(await visible(allRows)));
  record('PARAMS.segMethod.default stays watershed (anti-goal 8)', await page.evaluate(() => PARAMS.segMethod.default === 'watershed'));

  // The movie: 2 frames of fixture A's native input.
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
  record('option list after loading A', json(o3) === json([['watershed', 'Watershed', false], ['model:' + keyA, 'Tiny A 1.0.0', false]]), json(o3));
  record('option title carries modality, range and key', l3.title === `Tiny A 1.0.0 — brightfield, 65–160 nm/px (${keyA})`, l3.title);
  const L3 = await lines();
  record('log: the loadSegModel command', (await cmds()).includes(`loadSegModel("${FILE_A}")`), json(await cmds()));
  const loadLine = /^Segmentation model loaded: Tiny A 1\.0\.0 \([0-9a-f]{12}\), 0\.01 M parameters, F16, trained at 65–160 nm\/px for brightfield; self-test passed on CPU \(max difference [0-9.e+-]+\)\.$/;
  record('log: the load line, and the citation line', L3.some(s => loadLine.test(s))
    && L3.includes('Segmentation model Tiny A 1.0.0 cites: webSMLM test fixture (seeded initialisation).'), json(L3));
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
  const info = await page.evaluate(() => ({ text: $('segModelInfo').textContent, fg: $('segModelFgThreshold').placeholder, h: $('segModelHMin').placeholder }));
  record('status line 1 and the threshold placeholders',
    info.text.split('\n')[0] === `Model: Tiny A 1.0.0 · 65–160 nm/px · 0.01 M parameters · ${keyA}` && info.fg === 'model: 0.80' && info.h === 'model: 0.20', json(info));
  const L9 = await lines();
  const runLine = L9.find(s => /^Segmentation model Tiny A 1\.0\.0: \d+ cell\(s\) in 33×29 px; pixel size 100 nm; network on (CPU workers|main thread) in 1 tile\(s\), \d+ ms; distance-watershed \(foreground ≥ 0\.80, seed dynamics 0\.20\) \d+ ms\.$/.test(s));
  const nCells = await page.evaluate(() => segmentedImageData.length);
  record('log: the run line, then the Segmented image line (same cell count)',
    !!runLine && +runLine.match(/: (\d+) cell/)[1] === nCells && nCells > 0 && L9.includes(`Segmented image: ${nCells} cell(s), 33×29.`), json({ runLine, nCells }));
  record('status line 2 after the run', /^Last run: \d+ cells · (CPU workers|main thread) \d+ ms · watershed \d+ ms$/.test(info.text.split('\n')[1] || ''), json(info));
  await page.evaluate(() => { _segMaxWorkers = 0; });
  await page.evaluate(() => runAutoSegmentation());
  const mainRun = await page.evaluate(() => { _segMaxWorkers = Infinity; return $('segModelInfo').textContent.split('\n')[1]; });
  record('with no workers the run and status line say main thread', /^Last run: \d+ cells · main thread \d+ ms/.test(mainRun), mainRun);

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

  // Source and mask files register without becoming the default file; a model run reads the source image.
  await page.setInputFiles('#segSourceFile', { name: 'source.tif', mimeType: 'image/tiff', buffer: Buffer.from(imageB64, 'base64') });
  await page.waitForFunction(() => segSourceImage?.name === 'source.tif' && segmentedImageLabels?.source === 'model' && !segPending);
  await page.setInputFiles('#segFile', { name: 'mask.tif', mimeType: 'image/tiff', buffer: Buffer.from(maskB64, 'base64') });
  await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && !segPending);
  const reg = await page.evaluate(() => ({ source: _terminalFileRegistry.has('source.tif'), mask: _terminalFileRegistry.has('mask.tif'), last: _lastTerminalFile.name }));
  record('source and mask files are recallable by name but never the default file; loadSegmentationSource logs its command',
    reg.source && reg.mask && reg.last === 'movie.tif' && (await cmds()).includes('loadSegmentationSource("source.tif")'), json(reg));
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
      try { await runAutoSegmentation(); } finally { $('memBudgetGB').value = ''; if (resident) { if (own) Object.defineProperty(stack, 'residentBytes', own); else delete stack.residentBytes; } }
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
  const w13 = await page.evaluate(async b => {
    const m = await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'B.safetensors'), c = m.compiled, pool = await getSegWorkerPool();
    const si = m.selftest, e0 = 2 * c.halo + (1 << c.D), need = segArenaBytes(c, Math.max(e0, si.W), Math.max(e0, si.H), true), copies = 1 + (pool ? pool.length : 0);
    return { need, w: m.bytes, copies, resident: (stack.residentBytes || 0) + segModelsResidentBytes() };
  }, bB);
  if (w13.w * w13.copies > w13.need) {
    const g5 = await after(() => page.evaluate(async ({ b, avail }) => {
      const resident = (stack.residentBytes || 0) + segModelsResidentBytes();
      $('memBudgetGB').value = String((resident + avail) / 1073741824);
      try { return await loadSegModel(__mk('weights.safetensors', b)); } finally { $('memBudgetGB').value = ''; }
    }, { b: bB, avail: Math.floor((w13.need + w13.w * w13.copies) / 2) }));
    record(`R13w fires through Load model (${w13.copies} copies of ${w13.w} B over a budget that holds one ${w13.need} B tile); nothing is added`,
      g5.r === null && g5.added.includes(`!!! Load model: weights.safetensors needs ${(w13.w * w13.copies / 1048576).toFixed(0)} MB for its weights (${w13.copies} copies), over the memory budget — free memory or raise Total memory budget.`), json(g5));
  } else console.log(`SKIP R13w through Load model: ${w13.copies} copies of fixture B (${w13.w} B) fit under one ${w13.need} B tile on this machine; needs ≥ ${Math.ceil(w13.need / w13.w)} copies`);

  // 15. LRU at four models: the least recently selected one goes.
  await tickApply(false);
  const m2 = await page.evaluate(async b => { const m = await loadSegModel(__mk('m2.safetensors', b)); const pool = await getSegWorkerPool(); return { key: m && m.key, w0: pool && pool[0]._segKey, size: segModels.size }; }, variant(FIXTURES.A, 'M2'));
  record('a loaded model has its self-test run on the first segmentation worker', !!m2.key && m2.w0 === m2.key && m2.size === 3, json(m2));
  const m3 = await page.evaluate(async b => { await loadSegModel(__mk('m3.safetensors', b)); return segModels.size; }, variant(FIXTURES.A, 'M3'));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  const l15 = await after(() => page.evaluate(async b => { await loadSegModel(__mk('m4.safetensors', b)); return { size: segModels.size, keys: [...segModels.keys()] }; }, variant(FIXTURES.A, 'M4')));
  record('a fifth model evicts the least recently selected one (B), logs it, and A stays selectable',
    m3 === 4 && l15.r.size === 4 && !l15.r.keys.includes(keyB) && l15.r.keys.includes(keyA)
    && l15.added.includes(`Segmentation model Tiny B with a long display name 1.0.0 (${keyB}) unloaded — at most 4 models stay loaded; Load model adds it again.`), json({ m3, l15 }));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  const lru = await page.evaluate(k => ({ value: $('segMethod').value, options: [...$('segMethod').options].length }), keyA);
  record('after the eviction the list has Watershed and four models', lru.value === 'model:' + keyA && lru.options === 5, json(lru));

  // 11-12. No image; clearing for new data keeps the models.
  const n12 = await page.evaluate(() => segModels.size), o12 = await options();
  const g11 = await after(() => page.evaluate(async () => {
    clearSegmentationForNewData(); stack = null;
    const afterClear = { btn: $('segModelBtn').disabled, size: segModels.size, n: $('segMethod').options.length };
    $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 100));
    return { afterClear, btn: $('segModelBtn').disabled, mask: segmentedImageLabels };
  }));
  record('clearSegmentationForNewData keeps the models and their options, and disables Load model',
    g11.r.afterClear.btn && g11.r.afterClear.size === n12 && g11.r.afterClear.n === o12.length, json(g11.r.afterClear));
  record('with no image the model run is refused and Load model is enabled again', g11.added.includes(REFUSE_NOIMG) && g11.r.btn === false && g11.r.mask === null, json(g11));

  record('no unhandled promise rejection during the whole run', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-segmodel-ui', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model UI checks passed.');
