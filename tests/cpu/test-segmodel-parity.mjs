#!/usr/bin/env node
// Segmentation model parity (webSMLM.html, MODULE: segmodel; spec §4.6 gate 2 and §13.15 `check`): a model file and
// its cases file (the kit's reference results) are loaded through the page's own Load model control, and every
// case runs through segmentWithModelCore on the CPU and, when WebGPU exists, on the GPU:
//   gate 2a  maps (sigmoid, the flow maps of a flow-tracking model, window features), OOD score, OOD flag against the case's stored flag
//   gate 2b  the model's post-processing (segPostDistanceWatershed or segPostFlowTracking) on the case's own maps = the case labels
//   gate 2c  the end-to-end labels against the case labels
// With a WebGPU adapter present a gpu row must actually run on the GPU (info.path 'gpu'): a silent CPU fallback
// would otherwise compare the CPU with itself.
//
// Usage: node tests/cpu/test-segmodel-parity.mjs [--model <abs> --cases <abs>] [--json <path>] [--headless]
//                                                 [--adapter default|high|both] [--no-gpu]
// Without --model it runs fixtures A and B and the flow-tracking fixture. --adapter picks the WebGPU adapter of the GPU rows: `default` is Chrome's
// own choice (the integrated GPU on a laptop with two), `high` adds --force_high_performance_gpu (the discrete GPU),
// `both` runs the GPU rows on each in turn (the CPU rows once). The table records the adapter name and limits.
// --no-gpu runs the CPU rows only and the page opens no WebGPU device (the kit's `check` with [check] gpu = "off").
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { printTable, writeResults } from '../lib/report.mjs';
import { FIXTURES, FLOW_FIXTURE, gate2a, gate2c, readCases, readLogLines } from '../lib/segmodel-fixture.mjs';

const argv = process.argv.slice(2);
// A flag given without a value (last, or followed by another flag) is a usage error, never its default.
const opt = name => {
  const i = argv.findIndex(a => a === name || a.startsWith(name + '='));
  if (i < 0) return null;
  const v = argv[i].includes('=') ? argv[i].slice(name.length + 1) : argv[i + 1];
  if (v === undefined || v === '' || v.startsWith('--')) usage(`${name} needs a value`);
  return v;
};
const usage = msg => { console.error(`${msg}\nusage: node tests/cpu/test-segmodel-parity.mjs [--model <abs> --cases <abs>] [--json <path>] [--headless] [--adapter default|high|both] [--no-gpu]`); process.exit(2); };
const adapterArg = opt('--adapter') ?? 'default', modelArg = opt('--model'), casesArg = opt('--cases'), jsonArg = opt('--json');
if (!['default', 'high', 'both'].includes(adapterArg)) usage(`--adapter must be default, high or both (got ${adapterArg})`);
if (!modelArg !== !casesArg) usage('--model and --cases go together');
const headless = argv.includes('--headless'), noGpu = argv.includes('--no-gpu');
if (noGpu && adapterArg !== 'default') usage('--no-gpu runs no GPU rows: drop --adapter');
const pairs = modelArg ? [{ label: basename(modelArg), model: modelArg, cases: casesArg }]
  : [...Object.entries(FIXTURES), ['F', FLOW_FIXTURE]].map(([k, fx]) => ({ label: `fixture ${k}`, ...fx }));

const rows = [], adapters = [];
const e3 = v => (Number.isFinite(v) ? v.toExponential(2) : String(v));
const sameArr = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

// Runs one case on one path in the page; the arrays come back as plain numbers (float32 -> double is exact).
const runCase = (page, key, c, input, path) => page.evaluate(async ({ key, c, input, path }) => {
  const m = segModels.get(key), lines = [], st = {};
  const r = await segmentWithModelCore(m, Float32Array.from(input), c.w, c.h, { pxnm: c.pxnm, useGpu: path === 'gpu', cpuOnly: path === 'cpu', onLog: s => lines.push(s), stageTimings: st });
  if (r.cancelled) return { cancelled: true, lines };
  return { fg: Array.from(r.maps.fg), dist: Array.from(r.maps.dist), labels: Array.from(r.labels), nCells: r.nCells, info: r.info,
    fy: r.maps.flowY ? Array.from(r.maps.flowY) : null, fx: r.maps.flowX ? Array.from(r.maps.flowX) : null,
    ood: { score: r.ood.score, threshold: r.ood.threshold, flagged: r.ood.flagged, features: r.ood.features.map(f => Array.from(f)) },
    reasons: st.segModel && st.segModel.reasons, gpuOk: m.gpuOk, lines };
}, { key, c, input, path });

// Gate 2b: the model's post-processing alone, on the case's own float32 maps (fy, fx: its flow maps, for flow-tracking).
const runPost = (page, key, c, fg, dist, fy, fx) => page.evaluate(({ key, c, fg, dist, fy, fx }) => {
  const pp = segModels.get(key).desc.postprocess, minAreaPx = segMinAreaPx(pp.params.min_area_um2, c.pxnm), f32 = a => Float32Array.from(a);
  const o = { fgThreshold: c.fg_threshold, hMin: c.h_min, minAreaPx };
  const labels = pp.id === 'flow-tracking'
    ? segPostFlowTracking(f32(fg), f32(dist), f32(fy), f32(fx), c.w, c.h, { ...o, iters: pp.params.iters, minSinkCount: pp.params.min_sink_count, sinkDistMin: pp.params.sink_dist_min })
    : segPostDistanceWatershed(f32(fg), f32(dist), c.w, c.h, o);
  return { minAreaPx, labels: Array.from(labels) };
}, { key, c, fg, dist, fy, fx });

async function runModel(page, pair, paths, env) {
  const cs = readCases(readFileSync(pair.cases)), n0 = await page.evaluate(() => segModels.size);
  await page.setInputFiles('#segModelFile', pair.model);                    // the page's real Load model path
  try { await page.waitForFunction(n => segModels.size > n, n0, { timeout: 120000 }); }
  catch (e) { throw new Error(`Load model did not add ${pair.label}: ${(await readLogLines(page)).filter(s => s.startsWith('!!!')).slice(-3).join(' | ') || e.message}`); }
  const key = await page.evaluate(() => $('segMethod').value.slice(6));
  if (!await page.evaluate(k => segModels.has(k), key)) throw new Error(`Load model: selected method "${key}" is not a loaded model`);
  const out = [];
  for (const c of cs.meta) {
    const input = Array.from(cs.t(c.name + '.input')), ref = { fg: cs.t(c.name + '.fg'), dist: cs.t(c.name + '.dist'), labels: cs.t(c.name + '.labels'), windows: cs.t(c.name + '.windows') };
    const opt = name => (cs.has(c.name + name) ? cs.t(c.name + name) : null);
    ref.fy = opt('.flow_y'); ref.fx = opt('.flow_x');
    const post = await runPost(page, key, c, Array.from(ref.fg), Array.from(ref.dist), ref.fy && Array.from(ref.fy), ref.fx && Array.from(ref.fx));
    const g2b = { pass: post.minAreaPx === c.min_area_px && sameArr(post.labels, Array.from(ref.labels)), minAreaPx: post.minAreaPx, want: c.min_area_px };
    for (const path of paths) {
      const got = await runCase(page, key, c, input, path);
      const row = { adapter: env.selection, adapterName: env.name, limits: env.limits, model: pair.label, case: c.name, path, g2b };
      if (got.cancelled) { rows.push({ ...row, pass: false, why: 'cancelled', lines: got.lines }); continue; }
      const lenOk = got.fg.length === ref.fg.length && got.dist.length === ref.dist.length && got.labels.length === ref.labels.length;
      const fg = gate2a(got.fg, ref.fg, { sigmoid: true }), dist = gate2a(got.dist, ref.dist, { sigmoid: true });
      // A flow-tracking model returns its flow maps; its cases must hold them (a missing one fails the row).
      const flows = got.fy ? [gate2a(got.fy, ref.fy || [], { sigmoid: false }), gate2a(got.fx, ref.fx || [], { sigmoid: false })] : [];
      const flow = { max: Math.max(0, ...flows.map(g => g.max)), pass: flows.every(g => g.pass) && (!got.fy || (ref.fy?.length === got.fy.length && ref.fx?.length === got.fx.length)) };
      const wins = got.ood.features.map((f, j) => gate2a(f, ref.windows.subarray(j * c.C, (j + 1) * c.C), { sigmoid: false }));
      const win = { n: wins.length, max: Math.max(0, ...wins.map(w => w.max)), pass: wins.length === c.n_windows && wins.every(w => w.pass) };
      // The flag is compared with the case's own stored flag (not every in-range case is unflagged); it may differ only
      // when the score is within 1 % of the threshold.
      const { score, threshold, flagged } = got.ood, rel = Math.abs(score - c.ood_score) / c.ood_score, near = Math.abs(score - threshold) <= 0.01 * threshold;
      const ood = { score, rel, flagged, stored: c.ood_flagged, near, pass: rel <= 1e-3 && (flagged === c.ood_flagged || near) };
      const l = gate2c(got.labels, ref.labels), g2c = { ...l, pass: l.pass && got.nCells === l.nA };
      const onGpu = path === 'gpu' ? got.info.path === 'gpu' : got.info.path.startsWith('cpu');
      rows.push({ ...row, infoPath: got.info.path, onPath: onGpu, tiles: got.info.tiles, fg, dist, flow, win, ood, g2c, lenOk,
        pass: lenOk && onGpu && fg.pass && dist.pass && flow.pass && win.pass && ood.pass && g2b.pass && g2c.pass,
        ...(onGpu ? {} : { why: `ran on ${got.info.path}; reasons ${JSON.stringify(got.reasons)}; gpuOk ${got.gpuOk}`, lines: got.lines }) });
    }
  }
}

// One browser per adapter selection. The CPU rows run on the first page only.
async function runAdapter(selection, withCpu) {
  const { browser, page } = await launchPage({ headless, highPerfGpu: selection === 'high' });
  try {
    // --no-gpu never probes the adapter and unticks Use GPU before Load model, so the load-time GPU self-test does not
    // run either: the page opens no WebGPU device (checked at the end through the engine singleton).
    const gpu = noGpu ? { available: false, limits: null } : await checkGpu(page);
    if (noGpu) await page.evaluate(() => { $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change')); });
    const name = gpu.available ? await page.evaluate(async () => { const i = (await getGpuEngine()).adapterInfo || {}; return [i.vendor, i.architecture, i.device, i.description].filter(Boolean).join(' / ') || '(not reported)'; }) : null;
    adapters.push({ selection, name, limits: gpu.limits });
    if (noGpu) console.log('SKIP: GPU rows (--no-gpu: no WebGPU device opened)');
    else if (!gpu.available) console.log(`SKIP: GPU rows on the ${selection} adapter (${await page.evaluate(() => navigator.gpu ? 'no adapter or device' : 'navigator.gpu is undefined')})`);
    else console.log(`adapter ${selection}: ${name}; limits ${JSON.stringify(gpu.limits)}`);
    const paths = [...(withCpu ? ['cpu'] : []), ...(gpu.available && !noGpu ? ['gpu'] : [])];
    for (const pair of pairs) await runModel(page, pair, paths, { selection, name, limits: gpu.limits });
    if (noGpu && await page.evaluate(() => _gpuEngine !== undefined)) throw new Error('--no-gpu: the page probed WebGPU anyway');
  } finally { await browser.close(); }
}

const selections = adapterArg === 'both' ? ['default', 'high'] : [adapterArg];
for (const [i, s] of selections.entries()) await runAdapter(s, i === 0);

printTable(rows.map(r => ({ adapter: r.adapter, model: r.model, case: r.case, path: r.path, ran: r.infoPath ?? '-',
    fg: r.fg && e3(r.fg.max), dist: r.dist && e3(r.dist.max), flow: r.flow && r.flow.max ? e3(r.flow.max) : '-', win: r.win && e3(r.win.max), oodRel: r.ood && e3(r.ood.rel),
    flag: r.ood ? `${r.ood.flagged}${r.ood.flagged === r.ood.stored ? '' : r.ood.near ? '~' : '!'}` : '-', g2b: r.g2b.pass ? 'ok' : 'FAIL',
    g2c: r.g2c ? `${r.g2c.matched}/${r.g2c.nRef}${r.g2c.pass ? '' : ' FAIL'}` : '-', result: r.pass ? 'ok' : 'FAIL' })), [
  { key: 'adapter', label: 'Adapter', width: 7 }, { key: 'model', label: 'Model', width: 9 }, { key: 'case', label: 'Case', width: 6 },
  { key: 'path', label: 'Path', width: 4 }, { key: 'ran', label: 'Ran on', width: 11 }, { key: 'fg', label: 'fg max', width: 9 },
  { key: 'dist', label: 'dist max', width: 9 }, { key: 'flow', label: 'flow max', width: 9 }, { key: 'win', label: 'win max', width: 9 }, { key: 'oodRel', label: 'OOD rel', width: 9 },
  { key: 'flag', label: 'flag', width: 6 }, { key: 'g2b', label: '2b', width: 4 }, { key: 'g2c', label: '2c', width: 7 }, { key: 'result', label: 'Result', width: 6 }]);
console.log('flag: the OOD flag as measured; "~" differs from the stored flag within 1 % of the threshold (allowed), "!" differs beyond it.');

const failures = rows.filter(r => !r.pass), out = { pass: failures.length === 0, args: { adapter: adapterArg, model: modelArg, cases: casesArg, noGpu }, adapters, rows };
writeResults('test-segmodel-parity', out);
if (jsonArg) { mkdirSync(dirname(jsonArg), { recursive: true }); writeFileSync(jsonArg, JSON.stringify(out, null, 2)); }
if (failures.length) {
  for (const r of failures) console.error(`FAIL ${r.adapter} ${r.model} ${r.case} ${r.path}: ${JSON.stringify({ ...r, limits: undefined, adapterName: undefined })}`);
  process.exit(1);
}
console.log('Segmentation model parity checks passed.');
