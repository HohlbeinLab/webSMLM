#!/usr/bin/env node
// Segmentation models whose post-processing is flow-tracking (webSMLM.html, MODULE: segmodel; segmodel v3 design §5.2-§5.3):
// the four-head fixture tiny-flow-d2 loads and passes its self-test; an unknown id gets R10 listing both ids, a flow-tracking
// header without flow_y or flow_x is refused naming the output, flow parameters are checked (unknown, range, integer), and a
// distance-watershed header refuses them. segmentWithModelCore on the fixture's cases: maps (flows too) within gate 2a of
// the kit's, segPostFlowTracking on the kit's own maps = the kit's labels (gate 2b), end-to-end labels within gate 2c, the
// run line names flow-tracking, a map-cache call runs no network. The post-processing worker's labels equal the main
// thread's bit for bit (and the worker itself ran them). In the page, a Foreground threshold, Seed dynamics or in-range
// Pixel size edit re-runs only the post-processing, from segModelMapCache's four maps; a live cache entry counts all four,
// and live prefetch starts no run whose four-map entry the cache could not store (a two-map model's prefetch unchanged).
// The page is served over http so the workers exist (a file:// page may get none). CPU only.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, FLOW_FIXTURE, b64, gate2a, gate2c, readCases, readLogLines, readSegModel, writeSegModel } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);
const sameArr = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

const fileF = readFileSync(FLOW_FIXTURE.model), F = readSegModel(fileF), CS = readCases(readFileSync(FLOW_FIXTURE.cases));
const bF = b64(fileF), nat = CS.meta.find(c => c.name === 'native');
const withModel = edit => { const m = { metadata: { ...F.metadata }, model: structuredClone(F.model), tensors: F.tensors.map(t => ({ ...t, bytes: Buffer.from(t.bytes) })) }; edit(m.model); return writeSegModel(m); };
const REFUSED = '!!! Load model: v.safetensors ';
const R6 = (path, why) => `${REFUSED}has an invalid model description (${path}: ${why}) — re-export it with tools/segmodel.`;

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__model = b => parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'v.safetensors');
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
  });

  // 1. The fixture loads and passes its CPU self-test.
  const p = await page.evaluate(async b => {
    try { const m = await __model(b); return { ok: true, maxDiff: m.selftest.maxDiff, id: m.desc.postprocess.id, outputs: m.compiled.outputs.map(q => q.name) }; }
    catch (e) { return { ok: false, msg: e.message }; }
  }, bF);
  record(`tiny-flow-d2 loads (self-test max difference ${p.maxDiff?.toExponential(2)} <= 1e-4), postprocess flow-tracking, four named outputs`,
    p.ok && p.maxDiff <= 1e-4 && p.id === 'flow-tracking' && json(p.outputs) === json(['foreground', 'distance', 'flow_y', 'flow_x']), json(p));

  // 2. Refusals, each with its exact text.
  const variants = [
    ['an unknown id gives R10, which lists both known ids', m => { m.postprocess.id = 'flow-euler'; },
      REFUSED + 'asks for post-processing "flow-euler", which this build does not have (known: distance-watershed, flow-tracking) — update webSMLM.'],
    ['flow-tracking without flow_x names it', m => { m.graph.outputs = m.graph.outputs.filter(q => q.name !== 'flow_x'); },
      REFUSED + 'has no output named "flow_x", which post-processing flow-tracking needs — re-export it with tools/segmodel.'],
    ['flow-tracking without flow_y names it', m => { m.graph.outputs = m.graph.outputs.filter(q => q.name !== 'flow_y'); },
      REFUSED + 'has no output named "flow_y", which post-processing flow-tracking needs — re-export it with tools/segmodel.'],
    ['an unknown flow-tracking parameter', m => { m.postprocess.params.extra = 1; },
      REFUSED + 'post-processing parameter "extra" is not known for flow-tracking — re-export it with tools/segmodel.'],
    ['distance-watershed refuses the flow parameters', m => { m.postprocess.id = 'distance-watershed'; },
      REFUSED + 'post-processing parameter "iters" is not known for distance-watershed — re-export it with tools/segmodel.'],
    ['iters must be an integer', m => { m.postprocess.params.iters = 1.5; }, R6('postprocess.params.iters', 'must be an integer from 1 to 2000')],
    ['iters at most 2000', m => { m.postprocess.params.iters = 2001; }, R6('postprocess.params.iters', 'must be an integer from 1 to 2000')],
    ['min_sink_count at most 10000', m => { m.postprocess.params.min_sink_count = 10001; }, R6('postprocess.params.min_sink_count', 'must be an integer from 1 to 10000')],
    ['sink_dist_min at most 1', m => { m.postprocess.params.sink_dist_min = 1.5; }, R6('postprocess.params.sink_dist_min', 'must be a number from 0 to 1')],
    ['sink_dist_min is required', m => { delete m.postprocess.params.sink_dist_min; }, R6('postprocess.params.sink_dist_min', 'is missing')],
  ];
  for (const [label, edit, want] of variants) {
    const msg = await page.evaluate(async b => { try { await __model(b); return 'loaded'; } catch (e) { return e.message; } }, b64(withModel(edit)));
    record(`refusal: ${label}`, msg === want, json({ msg, want }));
  }

  // 3. The core on every case against the kit's stored results.
  const kit = CS.meta.map(c => ({ input: Array.from(CS.t(c.name + '.input')), fg: Array.from(CS.t(c.name + '.fg')), dist: Array.from(CS.t(c.name + '.dist')),
    fy: Array.from(CS.t(c.name + '.flow_y')), fx: Array.from(CS.t(c.name + '.flow_x')) }));
  const core = await page.evaluate(async ({ b, meta, kit }) => {
    const m = await __model(b), pp = m.desc.postprocess.params, out = [];
    const same = (a, c) => a.length === c.length && a.every((v, i) => Object.is(v, c[i]));
    for (let i = 0; i < meta.length; i++) {
      const c = meta[i], k = kit[i], lines = [], n0 = _segForwardCount;
      const r = await segmentWithModelCore(m, Float32Array.from(k.input), c.w, c.h, { pxnm: c.pxnm, useGpu: false, onLog: s => lines.push(s) });
      const n1 = _segForwardCount;
      const o = { hMin: pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, c.pxnm), iters: pp.iters, minSinkCount: pp.min_sink_count, sinkDistMin: pp.sink_dist_min };
      const r2 = await segmentWithModelCore(m, null, c.w, c.h, { pxnm: c.pxnm, fgThreshold: 0.6, maps: { ...r.maps, ood: r.ood, info: r.info } });
      const at06 = segPostFlowTracking(r.maps.fg, r.maps.dist, r.maps.flowY, r.maps.flowX, c.w, c.h, { ...o, fgThreshold: 0.6 });
      const g2b = segPostFlowTracking(Float32Array.from(k.fg), Float32Array.from(k.dist), Float32Array.from(k.fy), Float32Array.from(k.fx), c.w, c.h,
        { ...o, fgThreshold: c.fg_threshold, hMin: c.h_min });
      out.push({ fg: Array.from(r.maps.fg), dist: Array.from(r.maps.dist), fy: Array.from(r.maps.flowY), fx: Array.from(r.maps.flowX), keys: Object.keys(r.maps),
        labels: Array.from(r.labels), nCells: r.nCells, lines, ran: n1 - n0, cachedRan: _segForwardCount - n1, cached: same(r2.labels, at06),
        minArea: o.minAreaPx, g2b: Array.from(g2b), info: r.info });
    }
    return out;
  }, { b: bF, meta: CS.meta, kit });
  CS.meta.forEach((c, i) => {
    const g = core[i], tag = `core ${c.name} (${c.w}x${c.h}, ${c.pxnm} nm${c.resampled ? ', resampled' : ''})`;
    const gates = { fg: gate2a(g.fg, CS.t(c.name + '.fg'), { sigmoid: true }), dist: gate2a(g.dist, CS.t(c.name + '.dist'), { sigmoid: true }),
      flowY: gate2a(g.fy, CS.t(c.name + '.flow_y'), { sigmoid: false }), flowX: gate2a(g.fx, CS.t(c.name + '.flow_x'), { sigmoid: false }) };
    record(`${tag}: gate 2a on foreground, distance, flow_y and flow_x (max ${Object.values(gates).map(x => x.max.toExponential(1)).join(', ')})`,
      Object.values(gates).every(x => x.pass) && json(g.keys) === json(['fg', 'dist', 'flowY', 'flowX']), json({ gates, keys: g.keys }));
    const want = Array.from(CS.t(c.name + '.labels'));
    record(`${tag}: gate 2b, segPostFlowTracking on the kit's maps = the kit's labels (${c.n_cells} cells), min area ${g.minArea} px`,
      g.minArea === c.min_area_px && sameArr(g.g2b, want) && Math.max(...want) === c.n_cells, json({ minArea: g.minArea, want: c.min_area_px, cells: Math.max(...g.g2b) }));
    const l = gate2c(g.labels, CS.t(c.name + '.labels'));
    record(`${tag}: gate 2c labels (${l.nA} cells, ${l.matched}/${l.nRef} matched at IoU >= 0.95)`, l.pass && g.nCells === l.nA, json(l));
    record(`${tag}: one network run; the map cache at foreground 0.6 runs none and = segPostFlowTracking on the four maps`,
      g.ran === 1 && g.cachedRan === 0 && g.cached, json({ ran: g.ran, cachedRan: g.cachedRan, cached: g.cached }));
  });
  const runLine = /^Segmentation model Tiny Flow 1\.0\.0: \d+ cell\(s\) in 33×29 px; pixel size 100 nm; network on (CPU workers|main thread) in 1 tile\(s\), \d+ ms; flow-tracking \(foreground ≥ 0\.39, seed dynamics 0\.20\) \d+ ms\.$/;
  record('core native: the run line names flow-tracking and its thresholds', core[0].lines.some(s => runLine.test(s)), json(core[0].lines));

  // 4. The post-processing worker = the main thread, bit for bit: the fixture network's maps and 300 analytic discs
  // (flows toward each centre) on 512x512; the worker itself computes (a direct segFlow message), one job per run.
  const eq = await page.evaluate(async ({ b, input, w, h, pxnm }) => {
    const m = await __model(b), pp = m.desc.postprocess.params, r = await segmentWithModelCore(m, Float32Array.from(input), w, h, { pxnm, useGpu: false });
    const same = (a, c) => a.length === c.length && a.every((v, i) => v === c[i]);
    const discs = () => {
      const W = 512, H = 512, rnd = mulberry32(17), fg = new Float32Array(W * H), dist = new Float32Array(W * H), flowY = new Float32Array(W * H), flowX = new Float32Array(W * H);
      for (let k = 0; k < 300; k++) {
        const R = 6 + 4 * rnd(), cy = R + rnd() * (H - 2 * R), cx = R + rnd() * (W - 2 * R);
        for (let y = Math.floor(cy - R); y <= Math.ceil(cy + R); y++) for (let x = Math.floor(cx - R); x <= Math.ceil(cx + R); x++) {
          const d = Math.hypot(y - cy, x - cx), i = y * W + x; if (d > R || fg[i]) continue;   // the first disc wins an overlap
          const n = d || 1; fg[i] = 0.95; dist[i] = 1 - d / R; flowY[i] = -5 * (y - cy) / n; flowX[i] = -5 * (x - cx) / n;
        }
      }
      return { w: W, h: H, fg, dist, flowY, flowX };
    };
    const opts = { fgThreshold: pp.fg_threshold, hMin: pp.h_min, minAreaPx: 5, iters: pp.iters, minSinkCount: pp.min_sink_count, sinkDistMin: pp.sink_dist_min };
    let jobs = 0; const orig = dispatchSegWorker; window.dispatchSegWorker = (wk, payload, tr) => { if (payload.segFlow) jobs++; return orig(wk, payload, tr); };
    const out = {};
    try {
      for (const [name, mp] of [['network maps', { ...r.maps, w, h }], ['512 discs', discs()]]) {
        const q = { ...mp, ...opts }, loc = segPostLocal('post', q), n0 = jobs, viaRun = await segPostRun('post', q, 'eq');
        const wk = await getSegPostWorker(), direct = await orig(wk, { segFlow: 1, fg: q.fg.slice(), dist: q.dist.slice(), flowY: q.flowY.slice(), flowX: q.flowX.slice(),
          w: q.w, h: q.h, ...opts });
        out[name] = { run: same(loc.labels, viaRun.labels) && same(loc.areas, viaRun.areas), direct: same(loc.labels, direct.labels) && same(loc.areas, direct.areas),
          cells: loc.areas.length - 1, jobs: jobs - n0, types: [viaRun.labels.constructor.name, viaRun.areas.constructor.name].join(), kept: q.flowY.length === mp.w * mp.h };
      }
      const viaCore = await segmentWithModelCore(m, null, w, h, { pxnm, maps: { ...r.maps, ood: r.ood, info: r.info }, postRunner: q => segPostRun('post', q, 'core') });
      out.core = same(viaCore.labels, r.labels) && same(viaCore.areas, r.areas) && viaCore.nCells === r.nCells;
    } finally { window.dispatchSegWorker = orig; }
    out.workerUsed = !!_segPostWorker;
    return out;
  }, { b: bF, input: kit[0].input, w: nat.w, h: nat.h, pxnm: nat.pxnm });
  const n = eq['network maps'], d = eq['512 discs'];
  record(`worker = main thread, bit for bit (labels and areas): the network's maps (${n.cells} cells) and 300 analytic discs (${d.cells} cells)`,
    eq.workerUsed && n.run && n.direct && d.run && d.direct && n.cells > 0 && d.cells > 250 && d.types === 'Int32Array,Int32Array', json(eq));
  record('segPostRun sends one segFlow job per run and the maps stay with the caller (copied, not detached)', n.jobs === 1 && d.jobs === 1 && n.kept && d.kept, json(eq));
  record('the core with the post-processing worker gives the labels, areas and cell count of the main thread', eq.core, json(eq));

  // 5. The page: Load model, Apply segmentation, a source image; then threshold, seed dynamics and Pixel size edits.
  const caseTiff = name => { const c = CS.meta.find(m => m.name === name); return Buffer.from(encodeMultiFrameTiff16([Uint16Array.from(CS.t(name + '.input'))], c.w, c.h)); };
  const settle = () => page.waitForFunction(() => !segPending);
  const fire = (id, value) => page.evaluate(({ id, value }) => { $(id).value = value; $(id).dispatchEvent(new Event('change')); }, { id, value });
  const postOnly = async (id, value) => {
    await page.evaluate(() => { window.__prev = segmentedImageLabels; window.__n = _segForwardCount; });
    await fire(id, value); await settle();
    return page.evaluate(() => ({ fresh: !!segmentedImageLabels && segmentedImageLabels !== window.__prev, source: segmentedImageLabels && segmentedImageLabels.source, net: _segForwardCount - window.__n }));
  };
  // The committed mask = segPostFlowTracking on the cached maps at these settings (0 = the model's value).
  const matches = (fgT, hMin, pxnm) => page.evaluate(({ fgT, hMin, pxnm }) => {
    const c = segModelMapCache, pp = segSelectedModel().desc.postprocess.params;
    if (!c || !segmentedImageLabels || !c.flowY || !c.flowX) return false;
    const exp = segPostFlowTracking(c.fg, c.dist, c.flowY, c.flowX, c.w, c.h, { fgThreshold: fgT || pp.fg_threshold, hMin: hMin || pp.h_min,
      minAreaPx: segMinAreaPx(pp.min_area_um2, pxnm), iters: pp.iters, minSinkCount: pp.min_sink_count, sinkDistMin: pp.sink_dist_min });
    const got = segmentedImageLabels.arr;
    return exp.length === got.length && exp.every((v, i) => v === got[i]);
  }, { fgT, hMin, pxnm });
  const loaded = await page.evaluate(async b => { const m = await loadSegModel(__mk('tiny-flow-d2-1.0.0.safetensors', b)); return { key: m && m.key, sel: segSelectedModel()?.key }; }, bF);
  await fire('pxnm', String(nat.pxnm));
  await page.evaluate(() => { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); });
  await settle();
  const before = (await readLogLines(page)).length;
  await page.setInputFiles('#segSourceFile', { name: 'native.tif', mimeType: 'image/tiff', buffer: caseTiff('native') });
  await page.waitForFunction(() => segSourceImage?.name === 'native.tif' && !segPending && segmentedImageLabels?.source === 'model');
  const run = await page.evaluate(() => { const c = segModelMapCache;
    return { cache: !!c && ['fg', 'dist', 'flowY', 'flowX'].every(k => c[k] instanceof Float32Array && c[k].length === c.w * c.h), cells: segmentedImageData.length,
      ph: [$('segModelFgThreshold').placeholder, $('segModelHMin').placeholder], line2: segModelInfoText().split('\n')[1] || '' }; });
  const added = (await readLogLines(page)).slice(before);
  record('Load model selects the flow model; a source image runs it and commits a model mask', loaded.key && loaded.sel === loaded.key && run.cells > 0, json({ loaded, run }));
  record('segModelMapCache holds the four native-grid maps; the mask = segPostFlowTracking on them at the model\'s values', run.cache && await matches(0, 0, nat.pxnm), json(run));
  record('placeholders show the flow model\'s fg_threshold and h_min; status line 2 says "cell splitting"',
    json(run.ph) === json(['0.39', '0.20']) && /^Last run: \d+ of \d+ segmented cells kept · (CPU workers|main thread) \d+ ms · cell splitting \d+ ms$/.test(run.line2), json(run));
  record('the page logs the flow-tracking run line', added.some(s => /; flow-tracking \(foreground ≥ 0\.39, seed dynamics 0\.20\) \d+ ms\.$/.test(s)), json(added));
  const t1 = await postOnly('segModelFgThreshold', '0.6');
  const differs = await page.evaluate(() => { const c = segModelMapCache, pp = segSelectedModel().desc.postprocess.params;
    const o = { hMin: pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, 100), iters: pp.iters, minSinkCount: pp.min_sink_count, sinkDistMin: pp.sink_dist_min };
    const a = segPostFlowTracking(c.fg, c.dist, c.flowY, c.flowX, c.w, c.h, { ...o, fgThreshold: 0.6 }), b = segPostFlowTracking(c.fg, c.dist, c.flowY, c.flowX, c.w, c.h, { ...o, fgThreshold: pp.fg_threshold });
    return a.some((v, i) => v !== b[i]); });
  record('Foreground threshold re-runs only the post-processing, at the new threshold (which changes the mask)',
    t1.fresh && t1.source === 'model' && t1.net === 0 && await matches(0.6, 0, nat.pxnm) && differs, json({ t1, differs }));
  const h1 = await postOnly('segModelHMin', '0.5');
  record('Seed dynamics re-runs only the post-processing, at the new value', h1.fresh && h1.net === 0 && await matches(0.6, 0.5, nat.pxnm), json(h1));
  const p1 = await postOnly('pxnm', '110');
  record('an in-range Pixel size change re-runs only the post-processing (min. area at the new size)', p1.fresh && p1.net === 0 && await matches(0.6, 0.5, 110), json(p1));

  // 6. A live cache entry counts every map it keeps.
  const entry = await page.evaluate(async ({ b, input, w, h, pxnm }) => {
    const m = await __model(b), r = await segmentWithModelCore(m, Float32Array.from(input), w, h, { pxnm, useGpu: false });
    const e = segLiveEntry(0, m.key, w, h, r), two = segLiveEntry(0, m.key, w, h, { ...r, maps: { fg: r.maps.fg, dist: r.maps.dist } });
    return { keys: ['fg', 'dist', 'flowY', 'flowX'].every(k => e[k] === r.maps[k]), bytes: e.bytes, want: 16 * w * h + SEG_LIVE_ENTRY_OVERHEAD,
      twoBytes: two.bytes, twoWant: 8 * w * h + SEG_LIVE_ENTRY_OVERHEAD, twoFlow: 'flowY' in two };
  }, { b: bF, input: kit[0].input, w: nat.w, h: nat.h, pxnm: nat.pxnm });
  record('a live cache entry keeps and counts the four maps (16 B/px); a two-map entry is unchanged (8 B/px)',
    entry.keys && entry.bytes === entry.want && entry.twoBytes === entry.twoWant && !entry.twoFlow, json(entry));

  // 7. Live prefetch sizes the next entry by the selected model: with room left for two maps only, a flow model starts
  // no prefetch run (its four-map entry could not be stored); with room for four it runs and stores. A
  // distance-watershed model (fixture A) still prefetches into room for its two maps.
  const frames = Array.from({ length: 3 }, () => Uint16Array.from(CS.t('native.input')));
  // A load keeps a loaded source image (segLoadCarry()), and live mode needs none: clear the segmentation first, keeping the method.
  await page.evaluate(() => { const m = $('segMethod').value; clearSegmentationForNewData(); selectSegMethod(m); });
  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: Buffer.from(encodeMultiFrameTiff16(frames, nat.w, nat.h)) });
  await page.waitForFunction(() => stack?.n === 3 && stack.w === 33 && !$('runBtn').disabled);
  await page.evaluate(() => { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); });
  const liveIdle = () => page.waitForFunction(() => { const s = segLive.shown;
    return segLiveInfo().live && segLive.modelKey === segSelectedModel()?.key && !!s && s.frame === 0 && !s.stale && segLiveInfo().busy === false; }, null, { timeout: 60000 });
  await liveIdle();
  // Keeps only frame 0's entry, sets the budget to the cache plus `maps` maps of the frame and the overhead, asks for a
  // prefetch and waits until the live path is idle again: prefetch runs started, network runs, entries cached.
  const edge = maps => page.evaluate(async maps => {
    const m = segSelectedModel(); segLiveCacheDrop(segLive.cache, e => e.frame !== 0 || e.modelKey !== m.key);
    _segLiveBudgetOverride = segLive.cache.bytes + maps * 4 * stack.w * stack.h + SEG_LIVE_ENTRY_OVERHEAD;
    let runs = 0; const orig = segLiveCompute, n0 = _segForwardCount;
    window.segLiveCompute = (o, prefetch) => { if (prefetch) runs++; return orig(o, prefetch); };
    try { segLivePrefetch(0, segLive.seq); const t0 = performance.now(); while (segLiveInfo().busy && performance.now() - t0 < 30000) await new Promise(r => setTimeout(r, 20)); }
    finally { window.segLiveCompute = orig; _segLiveBudgetOverride = null; }
    return { id: m.desc.postprocess.id, runs, nets: _segForwardCount - n0, cached: segLive.cache.map.size };
  }, maps);
  const f2 = await edge(2), f4 = await edge(4);
  record('live prefetch, flow model: room for two maps starts no run; room for four runs once and stores the entry',
    f2.id === 'flow-tracking' && f2.runs === 0 && f2.nets === 0 && f2.cached === 1 && f4.runs === 1 && f4.nets === 1 && f4.cached === 2, json({ f2, f4 }));
  const keyA = await page.evaluate(async b => { const m = await loadSegModel(__mk('tiny-d2-bilinear-f16-1.0.0.safetensors', b)); selectSegMethod('model:' + m.key); return m.key; },
    b64(readFileSync(FIXTURES.A.model)));
  await liveIdle();
  const a2 = await edge(2);
  record('live prefetch, distance-watershed model: room for two maps runs once and stores the entry, as before',
    a2.id === 'distance-watershed' && a2.runs === 1 && a2.nets === 1 && a2.cached === 2 && !!keyA, json(a2));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-segmodel-flow-model', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Flow-tracking model checks passed.');
