#!/usr/bin/env node
// End to end for a four-head flow model (segmodel v3 P1; gate G1c): the kit trains a v2-architecture model with the flow heads
// for 200 steps on 24 tiny synthetic scenes (CPU or CUDA, about 90 s), exports a contract-1 file whose post-processing is
// flow-tracking, and the page loads and runs it. A model trained this little segments badly: this test checks the PLUMBING
// (the file loads, every map is finite and varies, the post-processing really runs through flow-tracking, nothing is NaN, the
// workers agree with the main thread), never the quality of the masks.
//   1. the kit's parity check (tests/cpu/test-segmodel-parity.mjs --model --cases): gate 2 against the kit's own maps and labels
//   2. Load model in the page: no refusal, self-test passed, four named outputs; a source image with Apply segmentation commits a mask
//   3. G1c on the trained model's real maps, three image sizes: the post-processing worker and the segmentation workers equal the
//      main thread bit for bit in three repeated runs; the maps are finite and not constant; the labels are those of segPostFlowTracking
//      on the same maps; a sweep of iters and the other parameters, and non-finite flows, leave valid, repeatable labels
//   4. the contract-1 regression oracle (tests/cpu/test-segmodel-regression.mjs)
// The model: --model <abs> --cases <abs> (a flow-tracking export), else WEBSMLM_FLOW_E2E_DIR (default <tmp>/webSMLM-flow-e2e)/work/
// runs/*/export, else it is trained there from the kit's smoke config (needs the training environment and the inSiliScope module,
// `python tools/segmodel/segmodel.py setup` and `download`); without them the test prints SKIP and the command, never a plain pass.
// The model is never committed. --retrain deletes the kit's work folder <dir>/work first.
// Usage: node tests/cpu/test-segmodel-flow-e2e.mjs [--model <abs> --cases <abs>] [--retrain]
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchPage, repoRoot } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { b64, readCases, readLogLines } from '../lib/segmodel-fixture.mjs';

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
const modelArg = opt('--model'), casesArg = opt('--cases');
if (!modelArg !== !casesArg) { console.error('usage: --model <abs> and --cases <abs> go together'); process.exit(2); }
const DIR = process.env.WEBSMLM_FLOW_E2E_DIR || join(tmpdir(), 'webSMLM-flow-e2e'), WORK = join(DIR, 'work');
const MODEL_FILE = 'p1-flow-smoke-0.0.0.safetensors', CASES_FILE = 'parity-cases.safetensors';
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const KIT = join(repoRoot, 'tools', 'segmodel', 'segmodel.py'), VENDOR = join(repoRoot, 'temp', 'segmodel', 'vendor', 'insiliscope_module.js');
const TRAIN = ['all', '--config', 'config/smoke.toml', '--from', 'download', '--offline', '--no-baseline', '--to', 'export', '--work-dir', WORK,
  '--set', 'run.name=flow-e2e', '--set', 'run.device=auto', '--set', 'train.steps=200', '--set', 'model.heads=fg-dist-flow',
  '--set', 'postprocess.id=flow-tracking', '--set', 'model.id=p1-flow-smoke', '--set', 'model.name=P1 flow smoke', '--set', 'model.version=0.0.0'];
const quote = a => (/[\s"]/.test(a) ? JSON.stringify(a) : a);

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);
const skip = (id, why) => { results.push({ id, skipped: true, detail: why }); console.log(`  SKIP ${id}: ${why}`); writeResults('test-segmodel-flow-e2e', { results }); console.log('Flow end-to-end test SKIPPED, nothing was checked.'); process.exit(0); };

// The newest export of a flow-e2e run under WORK, or null.
const findExport = () => {
  const runs = join(WORK, 'runs');
  if (!existsSync(runs)) return null;
  for (const r of readdirSync(runs).filter(n => n.endsWith('-flow-e2e')).sort().reverse()) {
    const model = join(runs, r, 'export', MODEL_FILE), cases = join(runs, r, 'export', CASES_FILE);
    if (existsSync(model) && existsSync(cases)) return { model, cases };
  }
  return null;
};
const child = (script, args) => spawnSync(process.execPath, [join(repoRoot, 'tests', 'cpu', script), ...args], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 30 * 60e3 });
const tail = r => (r.stdout + r.stderr).trim().split('\n').slice(-6).join(' | ');

console.log('Plumbing test: a model trained for 200 steps segments badly. This checks that the chain kit -> file -> page -> flow-tracking runs, is finite and repeatable, not the quality of the masks.');

// ---- the model ----
let files = modelArg ? { model: modelArg, cases: casesArg } : null;
if (!files) {
  if (argv.includes('--retrain')) rmSync(WORK, { recursive: true, force: true });
  files = findExport();
}
if (!files) {
  const remedy = `mkdir "${join(WORK, 'vendor')}" && ${process.platform === 'win32' ? 'copy' : 'cp'} "${VENDOR}" "${join(WORK, 'vendor')}" && ${PYTHON} tools/segmodel/segmodel.py ${TRAIN.map(quote).join(' ')}`;
  if (!existsSync(VENDOR)) skip('train the smoke model', `the inSiliScope module is missing (${VENDOR}); run: ${PYTHON} tools/segmodel/segmodel.py download --only insiliscope-viewer-module --accept-licences — then this test trains the model itself. By hand: ${remedy}`);
  mkdirSync(join(WORK, 'vendor'), { recursive: true });
  copyFileSync(VENDOR, join(WORK, 'vendor', 'insiliscope_module.js'));
  console.log(`  training the smoke model in ${WORK} ...`);
  const t0 = Date.now(), r = spawnSync(PYTHON, [KIT, ...TRAIN], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 20 * 60e3 });
  if (r.error && r.error.code === 'ENOENT') skip('train the smoke model', `${PYTHON} was not found (set PYTHON); by hand: ${remedy}`);
  const out = (r.stdout || '') + (r.stderr || '');
  // The launcher (segmodel.py) exits 1 with "no training environment at <venv>" when `setup` has not been run: a missing prerequisite, a SKIP.
  const noEnv = out.match(/no training environment at [^\r\n]*/);
  if (r.status !== 0 && noEnv) skip('train the smoke model', `${noEnv[0].split(' — ')[0]}; run: ${PYTHON} tools/segmodel/segmodel.py setup — then rerun this test, which trains the model itself. By hand: ${remedy}`);
  record('the kit trains and exports the four-head flow-tracking model', r.status === 0, `exit ${r.status}; by hand: ${remedy}\n${out.slice(-1500)}`);
  if (r.status !== 0) { writeResults('test-segmodel-flow-e2e', { results }); console.log('Flow end-to-end test FAILED: the kit run did not finish.'); process.exit(1); }
  console.log(`  trained and exported in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  files = findExport();
  if (!files) { record('the export holds the model and its parity cases', false, WORK); writeResults('test-segmodel-flow-e2e', { results }); process.exit(1); }
}
const fileM = readFileSync(files.model), CS = readCases(readFileSync(files.cases)), bM = b64(fileM);
console.log(`  model ${files.model} (${(fileM.length / 1e6).toFixed(1)} MB)`);

// ---- 1. the kit's parity check ----
const par = child('test-segmodel-parity.mjs', ['--model', files.model, '--cases', files.cases, '--headless']);
record(`kit parity: gate 2 against the kit's maps, flow maps and labels on ${CS.meta.length} cases (tests/cpu/test-segmodel-parity.mjs)`, par.status === 0, tail(par));

// ---- 2. 3. in the page ----
const nat = n => CS.meta.find(c => c.name === n);
const tiff = name => { const c = nat(name); return Buffer.from(encodeMultiFrameTiff16([Uint16Array.from(CS.t(name + '.input'), v => Math.max(0, Math.min(65535, Math.round(v))))], c.w, c.h)); };
const missing = ['synth-0', 'large'].filter(n => !nat(n));
if (missing.length) { record(`the cases file has the cases ${missing.join(', ')} (a flow-tracking export of the kit has them)`, false, json(CS.meta.map(c => c.name))); process.exit(1); }
const { browser, page } = await launchPage({ headless: true, http: true });   // the workers need http
try {
  await page.evaluate(() => {
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
  });

  // 2. Load model, then Apply segmentation on a source image.
  const before = (await readLogLines(page)).length;
  const loaded = await page.evaluate(async b => {
    const f = new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], 'flow-e2e-model.safetensors'), m = await loadSegModel(f);
    return { key: m && m.key, sel: segSelectedModel()?.key, id: m && m.desc.postprocess.id, outputs: m && m.compiled.outputs.map(q => q.name), maxDiff: m && m.selftest.maxDiff,
      params: m && m.desc.postprocess.params, name: m && m.desc.name };
  }, bM);
  const loadLog = (await readLogLines(page)).slice(before);
  record(`Load model: no refusal, self-test difference ${loaded.maxDiff?.toExponential(2)} (<= 1e-4), post-processing flow-tracking, outputs foreground/distance/flow_y/flow_x`,
    !!loaded.key && loaded.sel === loaded.key && loaded.id === 'flow-tracking' && loaded.maxDiff <= 1e-4 && json(loaded.outputs) === json(['foreground', 'distance', 'flow_y', 'flow_x'])
    && !loadLog.some(s => s.startsWith('!!!')), json({ loaded, loadLog }));
  const big = nat('large');
  await page.evaluate(px => { $('pxnm').value = px; $('pxnm').dispatchEvent(new Event('change')); $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); }, String(big.pxnm));
  await page.waitForFunction(() => !segPending);
  await page.setInputFiles('#segSourceFile', { name: 'large.tif', mimeType: 'image/tiff', buffer: tiff('large') });
  await page.waitForFunction(() => segSourceImage?.name === 'large.tif' && !segPending && segmentedImageLabels?.source === 'model');
  const ui = await page.evaluate(() => {
    const c = segModelMapCache, pp = segSelectedModel().desc.postprocess.params, got = segmentedImageLabels.arr;
    const exp = segPostFlowTracking(c.fg, c.dist, c.flowY, c.flowX, c.w, c.h, { fgThreshold: pp.fg_threshold, hMin: pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, +$('pxnm').value),
      iters: pp.iters, minSinkCount: pp.min_sink_count, sinkDistMin: pp.sink_dist_min });
    let max = 0; for (let i = 0; i < got.length; i++) if (got[i] > max) max = got[i];
    return { cells: max, equal: exp.length === got.length && exp.every((v, i) => v === got[i]), maps: ['fg', 'dist', 'flowY', 'flowX'].every(k => c[k] instanceof Float32Array && c[k].length === c.w * c.h) };
  });
  record(`a source image with Apply segmentation commits a model mask (${ui.cells} cells) = segPostFlowTracking on the four cached maps`, ui.cells > 0 && ui.equal && ui.maps, json(ui));

  // 3. G1c on the trained model's maps: 128x128 (a kit scene), 384x256, and the 384x256 image tiled 2x2 (768x512, many tiles).
  const sizes = [{ name: 'synth-0', w: 128, h: 128, tile: 1 }, { name: 'large', w: 384, h: 256, tile: 1 }, { name: 'large', w: 768, h: 512, tile: 2 }]
    .map(s => ({ ...s, label: `${s.w}x${s.h}`, pxnm: nat(s.name).pxnm, src: nat(s.name).w, srcH: nat(s.name).h, input: Array.from(CS.t(s.name + '.input')) }));
  const g1c = await page.evaluate(async ({ key, sizes }) => {
    const m = segModels.get(key), pp = m.desc.postprocess.params, out = [];
    const same = (a, c) => a.length === c.length && a.every((v, i) => Object.is(v, c[i]));
    const stats = a => { let lo = Infinity, hi = -Infinity, bad = 0; for (let i = 0; i < a.length; i++) { const v = a[i]; if (!Number.isFinite(v)) bad++; else { if (v < lo) lo = v; if (v > hi) hi = v; } } return { lo, hi, bad }; };
    let jobs = 0; const orig = dispatchSegWorker; window.dispatchSegWorker = (wk, payload, tr) => { if (payload.segFlow) jobs++; return orig(wk, payload, tr); };
    try {
      for (const s of sizes) {
        const img = new Float32Array(s.w * s.h);
        for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) img[y * s.w + x] = s.input[(y % s.srcH) * s.src + (x % s.src)];
        const run = async (maxWorkers, viaWorker) => {
          const lines = [], before = jobs; _segMaxWorkers = maxWorkers;
          try {
            const r = await segmentWithModelCore(m, img, s.w, s.h, { pxnm: s.pxnm, useGpu: false, onLog: t => lines.push(t), ...(viaWorker ? { postRunner: q => segPostRun('post', q, 'e2e') } : {}) });
            return { r, lines, jobs: jobs - before };
          } finally { _segMaxWorkers = Infinity; }
        };
        const ref = await run(0, false), mp = ref.r.maps, o = { hMin: pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, s.pxnm), iters: pp.iters, minSinkCount: pp.min_sink_count, sinkDistMin: pp.sink_dist_min };
        const direct = segPostFlowTracking(mp.fg, mp.dist, mp.flowY, mp.flowX, s.w, s.h, { ...o, fgThreshold: pp.fg_threshold });
        const row = { label: s.label, cells: ref.r.nCells, path: ref.r.info.path, tiles: ref.r.info.tiles, keys: Object.keys(mp).join(), runLine: ref.lines.some(t => /; flow-tracking \(foreground ≥ [\d.]+, seed dynamics [\d.]+\) \d+ ms\.$/.test(t)),
          stats: Object.fromEntries(Object.entries(mp).map(([k, a]) => [k, stats(a)])), isFlowTracking: same(direct, ref.r.labels), reps: [] };
        for (let k = 0; k < 3; k++) {
          const w = await run(Infinity, true);
          row.reps.push({ path: w.r.info.path, jobs: w.jobs, maps: ['fg', 'dist', 'flowY', 'flowX'].every(n => same(w.r.maps[n], mp[n])), labels: same(w.r.labels, ref.r.labels), areas: same(w.r.areas, ref.r.areas), cells: w.r.nCells === ref.r.nCells });
        }
        const wk = await getSegPostWorker(), d = await orig(wk, { segFlow: 1, fg: mp.fg.slice(), dist: mp.dist.slice(), flowY: mp.flowY.slice(), flowX: mp.flowX.slice(), w: s.w, h: s.h, ...o, fgThreshold: pp.fg_threshold });
        row.direct = same(d.labels, ref.r.labels) && same(d.areas, ref.r.areas);
        out.push(row);
      }
    } finally { window.dispatchSegWorker = orig; }
    return out;
  }, { key: loaded.key, sizes });
  const ALL4 = ['fg', 'dist', 'flowY', 'flowX'];
  for (const g of g1c) {
    const s = g.stats, varies = ALL4.every(k => s[k].hi > s[k].lo), finite = ALL4.every(k => s[k].bad === 0), unit = s.fg.lo >= 0 && s.fg.hi <= 1 && s.dist.lo >= 0 && s.dist.hi <= 1;
    record(`${g.label}: network on ${g.path} in ${g.tiles} tile(s); four maps finite (no NaN), not constant, foreground and distance in [0,1]`,
      g.path === 'cpu-main' && finite && varies && unit && g.keys === ALL4.join(), json({ path: g.path, keys: g.keys, stats: s }));
    record(`${g.label}: ${g.cells} cells; the run line names flow-tracking and the labels = segPostFlowTracking on the maps`, g.cells > 0 && g.runLine && g.isFlowTracking, json({ cells: g.cells, runLine: g.runLine, isFlowTracking: g.isFlowTracking }));
    record(`${g.label}: 3 repeated runs through the segmentation workers and the post-processing worker = the main thread bit for bit (maps, labels, areas, cell count), one segFlow job each; a direct segFlow message too`,
      g.reps.length === 3 && g.reps.every(r => r.path === 'cpu-workers' && r.jobs === 1 && r.maps && r.labels && r.areas && r.cells) && g.direct, json(g));
  }

  // The parameter sweep and non-finite flows, on the 128x128 maps: valid labels (Int32, integers 0..N, every id used), repeatable, = the worker's.
  const sweep = await page.evaluate(async ({ key, s }) => {
    const m = segModels.get(key), pp = m.desc.postprocess.params, img = Float32Array.from(s.input);
    const r = await segmentWithModelCore(m, img, s.w, s.h, { pxnm: s.pxnm, useGpu: false }), mp = r.maps;
    const base = { fgThreshold: pp.fg_threshold, hMin: pp.h_min, minAreaPx: segMinAreaPx(pp.min_area_um2, s.pxnm), iters: pp.iters, minSinkCount: pp.min_sink_count, sinkDistMin: pp.sink_dist_min };
    const variants = [['iters', [1, 2, 20, 200, 2000]], ['minSinkCount', [1, 10, 10000]], ['sinkDistMin', [0, 0.1, 1]], ['hMin', [0, 0.5, 1]], ['fgThreshold', [0.05, 0.5, 0.95]], ['minAreaPx', [0, 1000000]]];
    const same = (a, c) => a.length === c.length && a.every((v, i) => Object.is(v, c[i]));
    const valid = L => { if (!(L instanceof Int32Array)) return false; const a = segLabelAreas(L); for (let i = 0; i < L.length; i++) if (!Number.isInteger(L[i]) || L[i] < 0) return false; for (let i = 1; i < a.length; i++) if (!a[i]) return false; return true; };
    const nanFlow = k => { const y = mp.flowY.slice(), x = mp.flowX.slice(); for (let i = 0; i < y.length; i += k) { y[i] = NaN; x[i + 1 < x.length ? i + 1 : i] = NaN; } return { y, x }; };
    const cases = [['model defaults', {}, null], ...variants.flatMap(([k, vs]) => vs.map(v => [`${k}=${v}`, { [k]: v }, null])), ['non-finite flows (every 37th)', {}, nanFlow(37)], ['non-finite flows (every 3rd)', {}, nanFlow(3)]];
    const bad = [];
    for (const [label, set, nan] of cases) {
      const q = { fg: mp.fg, dist: mp.dist, flowY: nan ? nan.y : mp.flowY, flowX: nan ? nan.x : mp.flowX, w: s.w, h: s.h, ...base, ...set };
      const a = segPostFlowTracking(q.fg, q.dist, q.flowY, q.flowX, s.w, s.h, q), b = segPostFlowTracking(q.fg, q.dist, q.flowY, q.flowX, s.w, s.h, q);
      const viaWorker = await segPostRun('post', { ...q, flowY: q.flowY.slice(), flowX: q.flowX.slice() }, 'sweep');
      const ok = valid(a) && same(a, b) && !!viaWorker && same(a, viaWorker.labels) && viaWorker.areas.every(Number.isInteger);
            if (!ok) bad.push(label);
    }
    return { n: cases.length, bad };
  }, { key: loaded.key, s: sizes[0] });
  record(`parameter sweep and non-finite flows (${sweep.n} settings on 128x128: iters 1-2000, min_sink_count, sink_dist_min, h_min, fg_threshold, min area, NaN flows): valid labels, repeatable, = the worker's`, sweep.bad.length === 0, json(sweep));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

// ---- 4. the contract-1 regression oracle ----
const reg = child('test-segmodel-regression.mjs', []);
record(`contract-1 regression oracle (tests/cpu/test-segmodel-regression.mjs)${/SKIPPED/.test(reg.stdout) ? ' — GPU rows were SKIPPED there' : ''}`, reg.status === 0, tail(reg));

writeResults('test-segmodel-flow-e2e', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Flow end-to-end checks passed (plumbing only: the model is barely trained).');
