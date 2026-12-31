#!/usr/bin/env node
// Segmentation model, headless (webSMLM.html, MODULE: pipeline analyze(); tools/webSMLM-cli.mjs; spec §9):
// analyze({segmentationModel, segmentationSource}) gives the interactive run's labels and a result.segmentation;
// every refusal carries the `analyze(): segmentationModel <name>: ` prefix (argument checks, R0/R2, a rejection
// that is not an Error, Pixel size, the source's pixel count, the memory refusals R13m/R13w); R14 runs in a worker;
// segmentation.tif's 65,535-cell limit and onRecordBlob's chunks; the CLI writes
// segmentation.tif and a summary without the labels and refuses --segmentation together with --segmentationModel.
// The page is served over http so the segmentation workers exist (the CLI's own page is file://: main thread).
// Log texts come from onLog or the unwrapped logHistory, never from the 80-column #logText.
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { launchPage, repoRoot } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, readSegModel, writeSegModel, readLogLines } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const check = async (id, fn) => { try { const r = await fn(); record(id, r === true || (r && r.ok), r && r.detail !== undefined ? r.detail : ''); } catch (e) { record(id, false, 'threw: ' + (e && e.message || e)); } };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native'), upA = A.meta.find(c => c.name === 'up');
const tiff = (name, ...more) => Buffer.from(encodeMultiFrameTiff16([Uint16Array.from(A.t(name + '.input')), ...more], A.meta.find(c => c.name === name).w, A.meta.find(c => c.name === name).h));
const nat = Uint16Array.from(A.t('native.input'));
const movieBytes = Buffer.from(encodeMultiFrameTiff16([nat, nat], natA.w, natA.h));   // 2 frames of A's native input, 33x29
const sourceBytes = Buffer.from(encodeMultiFrameTiff16([nat], natA.w, natA.h));
const upBytes = tiff('up');                                                              // 20x18: a different size than the movie
const maskPx = new Uint16Array(natA.w * natA.h); maskPx[5 * natA.w + 5] = 1;
const maskBytes = Buffer.from(encodeMultiFrameTiff16([maskPx], natA.w, natA.h));
const FILE_A = basename(FIXTURES.A.model), FILE_B = basename(FIXTURES.B.model);
const modelA = readFileSync(FIXTURES.A.model), modelB = readFileSync(FIXTURES.B.model);
const notModel = (() => { const p = readSegModel(modelA); p.metadata.format = 'other'; return writeSegModel(p, { rehash: false }); })();

const PREFIX = name => `analyze(): segmentationModel ${name}: `;
const tmp = mkdtempSync(join(tmpdir(), 'websmlm-segmodel-'));
const { browser, page } = await launchPage({ headless: true, http: true });
page.setDefaultTimeout(15000);

try {
  await page.evaluate(() => {
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
  });
  await page.evaluate(({ f }) => {
    const mk = window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__f = Object.fromEntries(Object.entries(f).map(([k, [name, b]]) => [k, mk(name, b)]));
    // Models that are not Files: R0 by size without reading, and rejections whose value is not an Error.
    Object.assign(window.__f, {
      big: { name: 'big.safetensors', size: 300 * 1048576, arrayBuffer: async () => { throw new Error('must not be read'); } },
      rejStr: { name: 'rej.safetensors', size: 100, arrayBuffer: () => Promise.reject('boom') },
      rejNull: { name: 'null.safetensors', size: 100, arrayBuffer: () => Promise.reject(null) },
      rejRange: { name: 'range.safetensors', size: 100, arrayBuffer: () => Promise.reject(new RangeError('Array buffer allocation failed')) },
    });
    // One analyze() call: the default config is fixture A on a 2-frame movie; a '@name' string is __f[name], null drops a key.
    window.__try = async (spec = {}) => {
      const cfg = { file: __f.movie, segmentationModel: __f.modelA, segmentationSource: __f.source, pxnm: 100, useGpu: false };
      for (const [k, v] of Object.entries(spec)) { if (v === null) delete cfg[k]; else cfg[k] = typeof v === 'string' && v.startsWith('@') ? __f[v.slice(1)] : v; }
      const lines = []; cfg.onLog = m => lines.push(m);
      const n0 = _segForwardCount;
      try {
        const r = await window.webSMLM.analyze(cfg), s = r.segmentation;
        return { ok: true, lines, nLocs: r.locs.length, spt: r.spt, net: _segForwardCount - n0, cellIds: r.locs.map(L => L.cell_id === undefined ? null : L.cell_id),
          seg: s && { ...s, labels: Array.from(s.labels), labelsType: s.labels.constructor.name } };
      } catch (e) { return { ok: false, message: e.message, lines, net: _segForwardCount - n0 }; }
    };
  }, { f: { movie: ['movie.tif', b64(movieBytes)], source: ['source.tif', b64(sourceBytes)], up: ['up.tif', b64(upBytes)], mask: ['mask.tif', b64(maskBytes)],
    modelA: [FILE_A, b64(modelA)], modelB: [FILE_B, b64(modelB)], notModel: ['x.safetensors', b64(notModel)] } });

  // 1. Interactive = headless. The interactive run: Load movie, Apply, Load model, Load source image.
  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movieBytes });
  await page.waitForFunction(() => stack?.w === 33 && stack?.h === 29);
  assert.equal(await page.evaluate(() => paramValue('pxnm')), natA.pxnm, 'the test movie assumes Pixel size = fixture A native');
  await page.evaluate(() => { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); });
  await page.setInputFiles('#segModelFile', { name: FILE_A, mimeType: 'application/octet-stream', buffer: modelA });
  // Two frames: the model segments the frame shown, live (no committed mask); the source image below is segmented once.
  await page.waitForFunction(() => segModels.size === 1 && !segPending);
  await page.setInputFiles('#segSourceFile', { name: 'source.tif', mimeType: 'image/tiff', buffer: sourceBytes });
  await page.waitForFunction(() => segSourceImage?.name === 'source.tif' && segmentedImageLabels?.source === 'model' && !segPending);
  const inter = await page.evaluate(() => ({ key: segSelectedModel().key, labels: Array.from(segmentedImageLabels.arr), nCells: segmentedImageData.length }));
  assert.ok(inter.nCells > 0, 'fixture A finds cells in its native input');

  // The headless run: the same files through the CLI's three hidden inputs, with the interactive state in place.
  await page.setInputFiles('#analyzeFileInput', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movieBytes });
  await page.setInputFiles('#segmentationModelInput', { name: FILE_A, mimeType: 'application/octet-stream', buffer: modelA });
  await page.setInputFiles('#segmentationSourceInput', { name: 'source.tif', mimeType: 'image/tiff', buffer: sourceBytes });
  const head = await page.evaluate(async () => {
    const snap = () => ({ models: segModels.size, labels: segmentedImageLabels, method: $('segMethod').value, cache: segModelMapCache });
    const before = snap(), lines = [];
    const r = await window.webSMLM.analyze({ file: $('analyzeFileInput').files[0], segmentationModel: $('segmentationModelInput').files[0],
      segmentationSource: $('segmentationSourceInput').files[0], pxnm: 100, sptTrack: true, useGpu: false, onLog: m => lines.push(m) });
    const after = snap(), s = r.segmentation;
    return { lines, nLocs: r.locs.length, spt: r.spt, cellIds: r.locs.filter(L => L.cell_id !== undefined).length,
      untouched: before.models === after.models && before.labels === after.labels && before.method === after.method && before.cache === after.cache,
      seg: s && { ...s, labels: Array.from(s.labels), labelsType: s.labels.constructor.name } };
  });
  const s1 = head.seg || { labels: [], model: {}, ood: {} };
  await check('interactive = headless: the labels are identical', () => ({ ok: s1.labels.length === inter.labels.length && s1.labels.every((v, i) => v === inter.labels[i]), detail: json({ a: s1.labels.slice(0, 40), b: inter.labels.slice(0, 40) }) }));
  await check('result.segmentation: method, model {name, version, key, file}, size, nCells, Int32Array labels, resample null',
    () => ({ ok: s1.method === 'model' && s1.model.name === 'Tiny A' && s1.model.version === '1.0.0' && s1.model.key === inter.key && s1.model.file === FILE_A
      && s1.w === 33 && s1.h === 29 && s1.nCells === inter.nCells && s1.labels.length === 33 * 29 && s1.labelsType === 'Int32Array' && s1.resample === null, detail: json({ ...s1, labels: undefined }) }));
  await check('result.segmentation: ood {score, threshold, flagged}, path and the two timings',
    () => ({ ok: Number.isFinite(s1.ood.score) && Number.isFinite(s1.ood.threshold) && typeof s1.ood.flagged === 'boolean' && Object.keys(s1.ood).length === 3
      && ['cpu-workers', 'cpu-main'].includes(s1.path) && s1.msNetwork >= 0 && s1.msPost >= 0, detail: json({ ood: s1.ood, path: s1.path, ms: [s1.msNetwork, s1.msPost] }) }));
  await check('the run line goes to onLog (the interactive wording)', () => {
    const re = new RegExp(`^Segmentation model Tiny A 1\\.0\\.0: ${inter.nCells} cell\\(s\\) in 33×29 px; pixel size 100 nm; network on (CPU workers|main thread) in 1 tile\\(s\\), \\d+ ms; distance-watershed \\(foreground ≥ 0\\.80, seed dynamics 0\\.20\\) \\d+ ms\\.$`);
    return { ok: head.lines.some(l => re.test(l)), detail: json(head.lines) };
  });
  await check('analyze() leaves the interactive registry, mask, method and map cache alone', () => ({ ok: head.untouched, detail: json(head.untouched) }));
  // Static spots at the cells' centroids: the model's mask must give sptCore() the cell ids the identical mask gives as segmentationFile.
  const sums = new Map();
  inter.labels.forEach((v, i) => { if (!v) return; const a = sums.get(v) || [0, 0, 0]; a[0] += i % natA.w; a[1] += Math.floor(i / natA.w); a[2]++; sums.set(v, a); });
  const spotsAt = [...sums.values()].slice(0, 4).map(([sx, sy, n]) => [Math.round(sx / n), Math.round(sy / n)]);
  let seed = 12345; const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const spotFrames = Array.from({ length: 6 }, () => Uint16Array.from({ length: natA.w * natA.h }, (_, i) => {
    const x = i % natA.w, y = Math.floor(i / natA.w);
    return Math.round(100 + 3 * rnd() + spotsAt.reduce((a, [cx, cy]) => a + 3000 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * 1.3 ** 2)), 0));
  }));
  await page.evaluate(({ spots, labelMask }) => { __f.spots = __mk('spots.tif', spots); __f.labelMask = __mk('labels.tif', labelMask); },
    { spots: b64(encodeMultiFrameTiff16(spotFrames, natA.w, natA.h)), labelMask: b64(encodeMultiFrameTiff16([Uint16Array.from(inter.labels)], natA.w, natA.h)) });
  const viaModel = await page.evaluate(() => __try({ file: '@spots', sptTrack: true, segExcludeBorder: false, segAreaMin: 1 }));
  const viaFile = await page.evaluate(() => __try({ file: '@spots', sptTrack: true, segExcludeBorder: false, segAreaMin: 1, segmentationModel: null, segmentationSource: null, segmentationFile: '@labelMask' }));
  await check('with sptTrack the model mask feeds sptCore() as segmentationFile does: the same cell ids on spots in the cells',
    () => ({ ok: viaModel.ok && viaFile.ok && viaModel.nLocs > 0 && !!viaModel.spt && viaModel.cellIds.some(c => c > 0) && json(viaModel.cellIds) === json(viaFile.cellIds),
      detail: json({ spotsAt, model: [viaModel.ok, viaModel.message, viaModel.nLocs, viaModel.cellIds && viaModel.cellIds.slice(0, 12)], file: [viaFile.ok, viaFile.message, viaFile.nLocs, viaFile.cellIds && viaFile.cellIds.slice(0, 12)] }) }));
  const bare = await page.evaluate(() => __try());
  await check('without sptTrack the model still runs and spt stays null', () => ({ ok: bare.ok && bare.net === 1 && bare.seg.nCells > 0 && bare.spt === null, detail: json({ ok: bare.ok, net: bare.net, spt: bare.spt }) }));
  // Invert intensity (segModelInvert): off is the default run; on is the interactive run with the box ticked.
  const invOff = await page.evaluate(() => __try({ segModelInvert: false }));
  const invOn = await page.evaluate(() => __try({ segModelInvert: true }));
  await page.evaluate(() => { $('segModelInvert').checked = true; $('segModelInvert').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => segModelMapCache?.invert === true && !segPending && segmentedImageLabels?.source === 'model');
  const interInv = await page.evaluate(() => Array.from(segmentedImageLabels.arr));
  await page.evaluate(() => { $('segModelInvert').checked = false; $('segModelInvert').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => segModelMapCache?.invert === false && !segPending && segmentedImageLabels?.source === 'model');
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  await check('segModelInvert false = the default run; true = the interactive run with Invert intensity ticked (and not the default labels)',
    () => ({ ok: invOff.ok && invOn.ok && invOff.net === 1 && invOn.net === 1 && same(invOff.seg.labels, bare.seg.labels) && same(invOn.seg.labels, interInv) && !same(interInv, inter.labels),
      detail: json({ off: invOff.ok, on: invOn.ok, offIsDefault: same(invOff.seg.labels, bare.seg.labels), onIsInteractive: same(invOn.seg.labels, interInv), differs: !same(interInv, inter.labels), cells: [inter.nCells, invOn.seg && invOn.seg.nCells] }) }));
  // R14 runs in a segmentation worker, as for Load model: no forward pass on this thread during the whole call (the
  // network runs on the workers too), one network run, and worker 0 has freed its arena afterwards.
  const r14 = await page.evaluate(async () => {
    const orig = segForwardTile; let n = 0;
    segForwardTile = function (...a) { n++; return orig.apply(this, a); };
    let res; try { res = await __try(); } finally { segForwardTile = orig; }
    const pool = await getSegWorkerPool(), st = pool ? await dispatchSegWorker(pool[0], { segStat: 1 }) : null;
    return { ok: res.ok, message: res.message, net: res.net, path: res.seg && res.seg.path, forwards: n, workers: pool ? pool.length : 0, arena: st && st.arena };
  });
  await check('analyze(): R14 runs in a segmentation worker (no forward pass on this thread), one network run, worker 0\'s arena freed',
    () => ({ ok: r14.ok && r14.workers > 0 && r14.path === 'cpu-workers' && r14.forwards === 0 && r14.net === 1 && r14.arena === null, detail: json(r14) }));
  const srcOnly = await page.evaluate(() => __try({ segmentationModel: null }));
  await check('segmentationSource without segmentationModel: the run goes on and says the source is ignored',
    () => ({ ok: srcOnly.ok && !srcOnly.seg && srcOnly.lines.includes('!!! segmentationSource is ignored without segmentationModel — give both.'), detail: json({ ok: srcOnly.ok, message: srcOnly.message, lines: srcOnly.lines.filter(l => l.startsWith('!!!')) }) }));

  // 2. Argument checks and refusals, exact messages.
  const thrown = async (id, spec, expected, before = false) => check(id, async () => {
    const r = await page.evaluate(spec => __try(spec), spec);
    return { ok: !r.ok && (expected instanceof RegExp ? expected.test(r.message) : r.message === expected) && (!before || r.lines.length === 0), detail: json({ message: r.message, net: r.net, lines: r.lines.length }) };
  });
  await thrown('both segmentationFile and segmentationModel', { segmentationFile: '@mask' }, 'analyze(): give segmentationFile or segmentationModel, not both');
  await thrown('a model without a source', { segmentationSource: null }, 'analyze(): segmentationModel needs segmentationSource (the 2D brightfield image to segment)');
  await thrown('R2: a safetensors file that is not a segmentation model', { segmentationModel: '@notModel' },
    'analyze(): segmentationModel x.safetensors: Load model: x.safetensors is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.');
  await thrown('R0 by file size, without reading the file', { segmentationModel: '@big' },
    PREFIX('big.safetensors') + 'Load model: big.safetensors is 300 MB, over the 256 MB limit for model files — use a smaller model.');
  await thrown('a rejection that is a string is carried as its text', { segmentationModel: '@rejStr' }, PREFIX('rej.safetensors') + 'boom');
  await thrown('a null rejection is null-safe', { segmentationModel: '@rejNull' }, PREFIX('null.safetensors') + 'null');
  await thrown('a RangeError reads as its message', { segmentationModel: '@rejRange' }, PREFIX('range.safetensors') + 'Array buffer allocation failed');
  await thrown('a non-positive Pixel size is refused before the movie is localized', { pxnm: -5 },
    PREFIX(FILE_A) + 'Segmentation model: Pixel size (nm) must be a positive number (it is -5) — set Pixel size (nm).', true);
  await thrown('a NaN Pixel size is refused too', { pxnm: NaN }, PREFIX(FILE_A) + 'Segmentation model: Pixel size (nm) must be a positive number (it is NaN) — set Pixel size (nm).', true);
  await check('a source stack is segmented as its projection, with a Caution line', async () => {
    const r = await page.evaluate(async () => { const a = await __try({ segmentationSource: '@movie' }), b = await __try(); return { a, b }; });
    // the movie's two frames are the source image twice: the average is the source image, so the labels are the same
    const caution = r.a.lines.some(l => /^!!! Caution: segmentationSource movie\.tif is a stack of 2 frames — it is segmented as its Data projection \(average of 2 frames\)/.test(l));
    const same = r.a.ok && r.b.ok && json(r.a.seg.labels) === json(r.b.seg.labels) && r.a.seg.nCells > 0;
    return { ok: caution && same, detail: json({ ok: r.a.ok, message: r.a.message, caution, same, nCells: r.a.seg && r.a.seg.nCells }) };
  });
  await check('a source whose pixel count is not w*h is refused before the core', async () => {
    const r = await page.evaluate(async () => {
      const orig = loadTiffFile;
      window.loadTiffFile = async (f, l) => { const s = await orig(f, l); if (f.name !== 'source.tif') return s; const t = Object.create(s); t.getFrames = async () => [new Uint16Array(10)]; return t; };
      try { return await __try(); } finally { window.loadTiffFile = orig; }
    });
    return { ok: !r.ok && r.net === 0 && r.message === PREFIX(FILE_A) + 'Segmentation model: the source image has 10 values for 33×29 px (957 expected) — choose another image.', detail: json({ message: r.message, net: r.net }) };
  });
  await check('a source of another size gives the size warning and its own labels', async () => {
    const r = await page.evaluate(() => __try({ segmentationSource: '@up', pxnm: 250 }));
    return { ok: r.ok && r.lines.includes("!!! Segmentation image size (20×18) doesn't match the loaded movie (33×29) — pixel correspondence will be off.") && r.seg.w === 20 && r.seg.h === 18 && r.seg.labels.length === 360,
      detail: json({ ok: r.ok, message: r.message, lines: r.lines.slice(-4), w: r.seg && r.seg.w }) };
  });
  await check('a resampled run reports {fromNm, toNm, f}', async () => {
    const r = await page.evaluate(() => __try({ segmentationSource: '@up', pxnm: 250 }));
    const rs = r.seg && r.seg.resample;
    return { ok: r.ok && rs && rs.fromNm === 250 && rs.toNm === 160 && Math.abs(rs.f - 250 / 160) < 1e-9 && r.lines.some(l => l.startsWith('Segmentation model: Pixel size 250 nm is outside Tiny A')), detail: json(rs) };
  });

  await check('segModelFgThreshold and segModelHMin reach the core (the run line names them)', async () => {
    const r = await page.evaluate(() => __try({ segModelFgThreshold: 0.95, segModelHMin: 0.5 }));
    return { ok: r.ok && r.lines.some(l => l.includes('distance-watershed (foreground ≥ 0.95, seed dynamics 0.50)')), detail: json(r.lines.filter(l => /distance-watershed/.test(l))) };
  });
  if (await page.evaluate(async () => { const e = await getGpuEngine(); return !!(e && e.available); })) {
    await check('useGpu:true runs the network on the GPU and gives the CPU labels', async () => {
      const r = await page.evaluate(() => __try({ useGpu: true }));
      return { ok: r.ok && r.seg.path === 'gpu' && json(r.seg.labels) === json(s1.labels), detail: json({ ok: r.ok, message: r.message, path: r.seg && r.seg.path }) };
    });
  } else console.log('SKIP useGpu:true through analyze(): no WebGPU adapter');

  // 3. Memory: R13m and R13w fire through analyze() with the run's own budget, less ITS stack and the registry.
  // need: the working memory R13m sizes (the first tile the load's self-test runs); own: the run's own decoded movie.
  const M = await page.evaluate(async ({ bA, bB }) => {
    const parse = async b => parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'p.safetensors');
    const need = m => { const c = m.compiled, e0 = 2 * c.halo + (1 << c.D); return segArenaBytes(c, Math.max(e0, m.selftest.W), Math.max(e0, m.selftest.H), true); };
    const mA = await parse(bA), mB = await parse(bB), pool = await getSegWorkerPool();
    return { needA: need(mA), needB: need(mB), wB: mB.bytes, copies: 1 + (pool ? pool.length : 0),
      own: (await loadTiffFile(__f.movie, () => {})).residentBytes || 0, models: segModelsResidentBytes() };
  }, { bA: b64(modelA), bB: b64(modelB) });
  const GB = 1073741824, R = M.own + M.models;
  await check('R13m fires through analyze() with a tiny memBudgetGB, carrying the prefix', async () => {
    const r = await page.evaluate(() => __try({ memBudgetGB: 0.00001 }));
    const re = new RegExp(`^analyze\\(\\): segmentationModel ${FILE_A.replace(/\./g, '\\.')}: Load model: ${FILE_A.replace(/\./g, '\\.')} needs \\d+ MB of working memory for its smallest tile, over the 0 MB per segmentation worker — use a smaller model\\.$`);
    return { ok: !r.ok && re.test(r.message) && r.net === 0, detail: json({ message: r.message, net: r.net, M }) };
  });
  await check('the budget less the run\'s own stack and the registry decides R13m (need ' + M.needA + ' B, resident ' + R + ' B); the interactive movie is not counted', async () => {
    const run = async (budget, interactiveBytes) => page.evaluate(async ({ budget, interactiveBytes }) => {
      const own = Object.getOwnPropertyDescriptor(stack, 'residentBytes');
      Object.defineProperty(stack, 'residentBytes', { value: interactiveBytes, configurable: true });
      try { return await __try({ memBudgetGB: budget / 1073741824, mag: 1 }); }
      finally { if (own) Object.defineProperty(stack, 'residentBytes', own); else delete stack.residentBytes; }
    }, { budget, interactiveBytes });
    const under = await run(R + M.needA - 2000, 0), over = await run(R + M.needA + 2000, 64 * 1048576);
    const refused = r => !r.ok && /needs \d+ (MB|KB|B) of working memory for its smallest tile/.test(r.message || '') && r.net === 0;
    return { ok: refused(under) && over.net === 1 && !refused(over), detail: json({ under: under.message, over: { ok: over.ok, message: over.message, net: over.net } }) };
  });
  // R13w needs more weight copies than one tile's bytes: a stand-in pool of n references to the first real worker (restored
  // after) sets the copies to 1 + n on any machine; R13w refuses before the self-test, so nothing is posted to it.
  const w13 = await page.evaluate(async () => {
    const m = await parseSegModel(await __f.modelB.arrayBuffer(), 'p.safetensors'), c = m.compiled, e0 = 2 * c.halo + (1 << c.D);
    const need = segArenaBytes(c, Math.max(e0, m.selftest.W), Math.max(e0, m.selftest.H), true), real = await getSegWorkerPool();
    const n = Math.ceil(2 * need / m.bytes), copies = 1 + n, keep = _segPool;
    _segPool = new Array(n).fill(real ? real[0] : {});
    try {
      const R = ((await loadTiffFile(__f.movie, () => {})).residentBytes || 0) + segModelsResidentBytes(), avail = Math.floor((need + m.bytes * copies) / 2);
      return { ...(await __try({ segmentationModel: '@modelB', memBudgetGB: (R + avail) / 1073741824 })), need, w: m.bytes, copies };
    } finally { _segPool = keep; }
  });
  await check(`R13w fires through analyze() (${w13.copies} copies of ${w13.w} B over a budget that holds one ${w13.need} B tile)`, () => {
    const text = `Load model: ${FILE_B} needs ${(w13.w * w13.copies / 1048576).toFixed(0)} MB for its weights (${w13.copies} copies), over the memory budget — free memory or raise Total memory budget.`;
    return { ok: !w13.ok && w13.message === PREFIX(FILE_B) + text && w13.net === 0, detail: json({ message: w13.message, net: w13.net, want: PREFIX(FILE_B) + text }) };
  });

  // segmentation.tif: a mask of more than 65,535 cells is not written (the core is shimmed to report 65,536 cells), while the
  // same run with the real count writes one segtif record.
  const big = await page.evaluate(async () => {
    const run = async () => { const kinds = []; const t = await __try({ onRecord: (k) => kinds.push(k) }); return { ok: t.ok, message: t.message, lines: t.lines, segtif: kinds.filter(k => k === 'segtif').length }; };
    const real = await run(), orig = segmentWithModelCore;
    window.segmentWithModelCore = async (...a) => { const r = await orig(...a); return r.cancelled ? r : { ...r, nCells: 65536 }; };
    try { return { real, shim: await run() }; } finally { window.segmentWithModelCore = orig; }
  });
  await check('more than 65,535 cells: the refusal line and no segtif record (the real count writes one)', () => ({
    ok: big.real.ok && big.real.segtif === 1 && big.shim.ok && big.shim.segtif === 0
      && big.shim.lines.includes('!!! segmentation.tif: 65536 cells do not fit a 16-bit TIFF (at most 65,535) — not written.'),
    detail: json({ real: { ...big.real, lines: undefined }, shim: { ...big.shim, lines: big.shim.lines.filter(l => l.startsWith('!!!')) } }) }));

  // onRecordBlob: a blob over 3 MiB crosses as complete base64 chunks (each a multiple of 4 characters) that reassemble exactly.
  const blob = await page.evaluate(async () => {
    const n = 3 * 1048576 + 1001, u8 = new Uint8Array(n); for (let i = 0; i < n; i++) u8[i] = Math.imul(i, 2654435761) >>> 24;
    const parts = []; await onRecordBlob((kind, a) => parts.push({ kind, s: a[0] }), 'segtif', new Blob([u8]));
    const dec = parts.map(p => Uint8Array.from(atob(p.s), c => c.charCodeAt(0)));
    const all = new Uint8Array(dec.reduce((s, d) => s + d.length, 0)); let o = 0; for (const d of dec) { all.set(d, o); o += d.length; }
    return { n: parts.length, kinds: [...new Set(parts.map(p => p.kind))].join(), lens: parts.map(p => p.s.length), sizes: dec.map(d => d.length), same: all.length === n && all.every((v, i) => v === u8[i]) };
  });
  await check('onRecordBlob: 3 MiB + 1001 B cross as 2 complete base64 chunks (3 MiB, then the rest) that reassemble exactly', () => ({
    ok: blob.n === 2 && blob.kinds === 'segtif' && blob.lens.every(l => l % 4 === 0) && blob.sizes.join() === `${3 * 1048576},1001` && blob.same, detail: json(blob) }));

  record('no unhandled promise rejection in the page', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));

  // 4. The CLI: --segmentationModel and --segmentationSource write segmentation.tif and a summary without labels.
  const movieP = join(tmp, 'movie.tif'), srcP = join(tmp, 'source.tif'), maskP = join(tmp, 'mask.tif'), outDir = join(tmp, 'out');
  writeFileSync(movieP, movieBytes); writeFileSync(srcP, sourceBytes); writeFileSync(maskP, maskBytes);
  const CLI = join(repoRoot, 'tools', 'webSMLM-cli.mjs');
  const cli = args => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 240000, cwd: repoRoot });
  const run = cli(['--file', movieP, '--segmentationModel', FIXTURES.A.model, '--segmentationSource', srcP, '--pxnm', '100', '--useGpu', 'false', '--out', outDir]);
  await check('CLI: exits 0 and reports Done', () => ({ ok: run.status === 0 && /Done:/.test(run.stdout), detail: json({ status: run.status, stderr: (run.stderr || '').slice(-400), stdout: (run.stdout || '').slice(-400) }) }));
  await check('CLI: segmentation.tif decodes to the headless labels', async () => {
    const tifP = join(outDir, 'segmentation.tif');
    if (!existsSync(tifP)) return { ok: false, detail: 'segmentation.tif was not written' };
    const got = await page.evaluate(async b => {
      const f = new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], 'segmentation.tif');
      const t = await loadTiffFile(f, () => {});
      return { n: t.n, w: t.w, h: t.h, arr: Array.from((await t.getFrames(0, 1))[0]) };
    }, b64(readFileSync(tifP)));
    return { ok: got.n === 1 && got.w === 33 && got.h === 29 && got.arr.length === s1.labels.length && got.arr.every((v, i) => v === s1.labels[i]), detail: json({ n: got.n, w: got.w, h: got.h, head: got.arr.slice(0, 30) }) };
  });
  await check('CLI: summary.json has segmentation.nCells and no labels', () => {
    const sum = JSON.parse(readFileSync(join(outDir, 'summary.json'), 'utf8')), s = sum.segmentation;
    return { ok: !!s && s.nCells === s1.nCells && s.method === 'model' && s.model.key === inter.key && !('labels' in s), detail: json(s) };
  });
  const noSource = cli(['--file', movieP, '--segmentationModel', FIXTURES.A.model, '--pxnm', '100', '--useGpu', 'false', '--out', join(tmp, 'out3')]);
  await check('CLI: --segmentationModel without --segmentationSource fails with the analyze() message', () =>
    ({ ok: noSource.status === 1 && /segmentationModel needs segmentationSource/.test(noSource.stderr), detail: json({ status: noSource.status, stderr: noSource.stderr.slice(-300) }) }));
  const conflict = cli(['--file', movieP, '--segmentation', maskP, '--segmentationModel', FIXTURES.A.model, '--segmentationSource', srcP, '--out', join(tmp, 'out2')]);
  await check('CLI: --segmentation with --segmentationModel exits 1 with "not both", before launching a browser', () =>
    ({ ok: conflict.status === 1 && /not both/.test(conflict.stderr) && !/Launching/.test(conflict.stdout) && !existsSync(join(tmp, 'out2')), detail: json({ status: conflict.status, stderr: conflict.stderr, stdout: conflict.stdout }) }));
} finally { await browser.close(); rmSync(tmp, { recursive: true, force: true }); }

writeResults('test-segmodel-headless', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model headless checks passed.');
