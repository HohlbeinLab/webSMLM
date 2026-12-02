#!/usr/bin/env node
// Segmentation model latency (webSMLM.html, MODULE: segmodel; spec §12, Phase 1 gate 7): a source load through the page's own
// Load model / Load source image controls, timed in the page from the source input's change event to the first
// requestAnimationFrame after the mask is drawn, with the map cache bypassed so every run is a network run. 244x242: after one
// warm-up run, the median of 5 alternating sources; 2048x2048 (--full): one cold run. Network and post-processing time are
// reported separately (segModelMapCache.info), against the §12 targets. A row that could not be measured as its mode (no
// WebGPU, or the run fell back to another path) prints a SKIP line.
// Modes: gpu, cpu-4 (4 workers), cpu-1 (1 worker), main (main thread). The model is the seeded v1-topology file
// (`python tools/segmodel/segmodel.py fixtures --bench`; latency does not depend on the weights), or the file given with
// --model (gate 7 is measured on the shipped topology).
//
// The GPU mode runs on the high-performance adapter (--force_high_performance_gpu: the discrete GPU on a laptop with two,
// which the §12 "discrete GPU" column assumes) and then on Chrome's default adapter (the integrated one there, the
// "integrated GPU" column); the CPU modes run once, on the first page. A measured value above its target is flagged
// `missed` and reported, never an error (exit 0).
//
// Usage: node tests/gpu/bench-segmodel.mjs [--full] [--model <abs>] [--only <mode>[,<mode>]]
//   --full adds one 2048x2048 run per mode (targets: discrete GPU 2 s, CPU 4 workers 3 min, CPU 1 worker informational;
//   post-processing at 4 MP 2 s). It takes many minutes: the CPU modes run the whole image through the interpreter.
//   --model <abs> measures that model file instead of BENCH_MODEL.
//   --only runs just the named modes (gpu, cpu-4, cpu-1, main), so the heavy rows can be run one at a time; without
//   a gpu mode the page opens no WebGPU device (Use GPU acceleration is unticked before the model loads).
//   --model and --only also take the --name=value form; any other argument is a usage error (exit 2).
import os from 'node:os';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { encodeSingleFrameTiff16, makeSyntheticFrame } from '../lib/mini-tiff.mjs';
import { printTable, writeResults } from '../lib/report.mjs';
import { BENCH_MODEL, readLogLines } from '../lib/segmodel-fixture.mjs';

const USAGE = 'usage: node tests/gpu/bench-segmodel.mjs [--full] [--model <abs>] [--only <mode>[,<mode>]]';
const usage = msg => { console.error(`${msg}\n${USAGE}`); process.exit(2); };
const argv = process.argv.slice(2), opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i], eq = a.indexOf('='), name = eq > 0 ? a.slice(0, eq) : a;
  if (a === '--full') opt.full = true;
  else if (name === '--model' || name === '--only') {
    const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (!v || v.startsWith('--')) usage(`${name} needs ${name === '--model' ? 'a file' : 'a mode list'}`);
    opt[name.slice(2)] = v;
  } else usage(`unknown argument ${a}`);
}
const MODES = [{ id: 'gpu', gpu: true, workers: null, path: 'gpu' }, { id: 'cpu-4', gpu: false, workers: 4, path: 'cpu-workers' },
  { id: 'cpu-1', gpu: false, workers: 1, path: 'cpu-workers' }, { id: 'main', gpu: false, workers: 0, path: 'cpu-main' }];
const ONLY = opt.only ? opt.only.split(',') : null, unknown = ONLY ? ONLY.filter(id => !MODES.some(m => m.id === id)) : [];
if (unknown.length) usage(`--only: unknown mode ${unknown.join(', ')} (modes: ${MODES.map(m => m.id).join(', ')})`);
const RUN_MODES = ONLY ? MODES.filter(m => ONLY.includes(m.id)) : MODES, ANY_GPU = RUN_MODES.some(m => m.gpu);
const MODEL = opt.model ? resolve(opt.model) : BENCH_MODEL;
if (!existsSync(MODEL)) {
  if (opt.model) usage(`--model ${MODEL} not found`);
  console.log('SKIP: ' + BENCH_MODEL + ' not found — run "python tools/segmodel/segmodel.py fixtures --bench" first.');
  process.exit(0);
}

const full = !!opt.full;
const PXNM = 119;                                             // the reference fields: inside v1's range, so native size
const SIZES = [{ id: '244x242', w: 244, h: 242, timed: 5, warm: 1, timeoutMs: 180000 },
  ...(full ? [{ id: '2048x2048', w: 2048, h: 2048, timed: 1, warm: 0, timeoutMs: 3600000 }] : [])];
// §12 totals in ms; no entry = informational. gpu is keyed by the adapter selection ('high' = discrete, 'default' = integrated).
const TARGET = { '244x242': { high: 60, default: 150, 'cpu-4': 4000, 'cpu-1': 4000 }, '2048x2048': { high: 2000, default: 8000, 'cpu-4': 180000 } };
const POST_4MP_MS = 2000;

const med = a => [...a].sort((x, y) => x - y)[a.length >> 1];
// Sparse blobs over a flat background, as many per pixel as the 40-blob 244x242 field, so the 1st-99th percentile stretch
// is never flat at any size.
const source = (w, h, seed) => Buffer.from(encodeSingleFrameTiff16(makeSyntheticFrame(w, h, seed, Math.round(40 * w * h / (244 * 242))), w, h));
const sources = Object.fromEntries(SIZES.map(s => [s.id, [source(s.w, s.h, 1), source(s.w, s.h, 2)]]));
const withTimeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what}: no result within ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(t)); };

// Page side, once per page: a capturing change listener on the source input stamps t0; benchArm() starts a requestAnimationFrame
// loop that ends at the first frame after the run finished (the mask drawn and segPending false), or with null when the run
// ended without a new mask. The loop runs in the page, so no Node round trip or polling interval enters the number.
const INSTALL = () => {
  document.getElementById('segSourceFile').addEventListener('change', () => { window._benchT0 = performance.now(); }, true);
  window.benchArm = () => {
    const prev = segmentedImageLabels; window._benchT0 = null;
    window._benchDone = new Promise(resolve => {
      const tick = () => {
        if (window._benchT0 !== null && !segPending) resolve(segmentedImageLabels && segmentedImageLabels !== prev ? performance.now() - window._benchT0 : null);
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  };
};

async function timedRun(page, label, buf, timeoutMs) {
  await page.evaluate(() => benchArm());
  const n0 = await page.evaluate(() => _segForwardCount);
  await page.setInputFiles('#segSourceFile', { name: label, mimeType: 'image/tiff', buffer: buf });
  const total = await withTimeout(page.evaluate(() => window._benchDone), timeoutMs, label);
  if (total === null) throw new Error(`${label}: the run ended without a mask: ${(await readLogLines(page)).filter(s => s.startsWith('!!!')).slice(-3).join(' | ')}`);
  const r = await page.evaluate(n0 => { const i = segModelMapCache && segModelMapCache.info || {};
    return { network: _segForwardCount - n0, path: i.path, tiles: i.tiles, f: i.f, msNetwork: i.msNetwork, msPost: i.msPost }; }, n0);
  return { total, ...r };
}

// One page on one adapter selection: loads the model, then times `modes` at every size. skipSameAs: a device name already
// measured; a page that turns out to be that device is closed unmeasured.
async function measurePage(selection, modes, skipSameAs) {
  const { browser, page } = await launchPage({ http: true, highPerfGpu: selection === 'high' });
  try {
    const gpu = ANY_GPU ? await checkGpu(page) : { available: false, limits: null };
    const info = gpu.available ? await page.evaluate(async () => { const e = await getGpuEngine(), i = e.adapterInfo || {};
      return { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description, features: e.features }; }) : null;
    const name = info ? [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' / ') || '(not reported)' : null;
    const adapter = { selection, name, limits: gpu.limits, info };
    console.log(`adapter ${selection}: ${name || (ANY_GPU ? 'no WebGPU' : 'not probed (no gpu mode selected)')}`);
    if (!ANY_GPU) await page.evaluate(() => { $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change')); });   // no GPU warm-up at Load model
    if (skipSameAs && name === skipSameAs) { console.log(`  the ${selection} adapter is the same device as the one measured: not measured separately`); return { adapter, rows: [], skipped: 'same device' }; }
    const hardware = { cpu: os.cpus()[0].model.trim(), logicalCores: os.cpus().length, hardwareConcurrency: await page.evaluate(() => navigator.hardwareConcurrency),
      ramGiB: +(os.totalmem() / 2 ** 30).toFixed(1), os: `${os.type()} ${os.release()}`, chrome: browser.version() };

    await page.setInputFiles('#segModelFile', MODEL);                        // the page's real Load model path
    try { await page.waitForFunction(() => segModels.size > 0, null, { timeout: 300000 }); }
    catch (e) { throw new Error(`Load model did not add the bench model: ${(await readLogLines(page)).filter(s => s.startsWith('!!!')).slice(-3).join(' | ') || e.message}`); }
    const model = await page.evaluate(() => { const m = segSelectedModel(); return { name: m.name, version: m.version, key: m.key, parameters: m.paramCount, dtypes: m.dtypes, range: m.desc.input.pixel_size_nm }; });
    await page.evaluate(px => {
      $('pxnm').value = px; $('pxnm').dispatchEvent(new Event('change'));
      $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change'));
      _segBypassMapCache = true;
    }, String(PXNM));
    await page.evaluate(INSTALL);
    const workers = await page.evaluate(async () => { const p = await getSegWorkerPool(); return p ? p.length : 0; });

    const rows = [];
    for (const mode of modes) {
      const base = { adapter: selection, adapterName: name, mode: mode.id };
      if (mode.gpu && !gpu.available) { for (const s of SIZES) rows.push({ ...base, size: s.id, valid: false, note: 'no WebGPU: not measured' }); continue; }
      await page.evaluate(({ gpu, workers }) => { _segMaxWorkers = workers === null ? Infinity : workers; $('useGpu').checked = gpu; $('useGpu').dispatchEvent(new Event('change')); }, { gpu: mode.gpu, workers: mode.workers });
      for (const s of SIZES) {
        const runs = []; let warmupMs = null;
        for (let k = 0; k < s.warm + s.timed; k++) {
          const r = await timedRun(page, `bench-${s.id}-${k % 2 + 1}.tif`, sources[s.id][k % 2], s.timeoutMs);
          if (k < s.warm) warmupMs = r.total; else runs.push(r);
        }
        const paths = [...new Set(runs.map(r => r.path))], networkOk = runs.every(r => r.network === 1), valid = paths.length === 1 && paths[0] === mode.path && networkOk;
        const target = mode.gpu ? TARGET[s.id][selection] : TARGET[s.id][mode.id];
        const total = med(runs.map(r => r.total)), network = med(runs.map(r => r.msNetwork)), post = med(runs.map(r => r.msPost));
        rows.push({ ...base, size: s.id, valid, path: paths.join('+'), tiles: runs[0].tiles, resampled: runs[0].f !== 1, workers: mode.workers === null ? 0 : Math.min(mode.workers, workers),
          totalMs: total, networkMs: network, postMs: post, warmupMs, target: target ?? null, missed: valid && target != null ? total > target : null,
          postTarget: s.id === '2048x2048' ? POST_4MP_MS : null, postMissed: s.id === '2048x2048' ? post > POST_4MP_MS : null,
          runs: runs.map(r => ({ total: r.total, network: r.msNetwork, post: r.msPost })),
          ...(valid ? {} : { note: `ran on ${paths.join('+')}, ${runs.map(r => r.network).join('/')} network run(s) per call: not a ${mode.id} measurement` }) });
        const last = rows.at(-1);
        console.log(`  ${selection} ${mode.id} ${s.id}: ${last.valid ? '' : 'INVALID '}total ${total.toFixed(0)} ms (network ${network.toFixed(0)}, post ${post.toFixed(0)}) on ${last.path}${mode.gpu ? ` [${name}]` : ''}`);
      }
    }
    return { adapter, rows, model, hardware, poolWorkers: workers };
  } finally { await browser.close(); }
}

const first = await measurePage('high', RUN_MODES);
const second = ANY_GPU ? await measurePage('default', RUN_MODES.filter(m => m.gpu), first.adapter.name) : null;
const rows = [...first.rows, ...(second ? second.rows : [])], adapters = second ? [first.adapter, second.adapter] : [first.adapter];

console.log(`\nHardware: ${first.hardware.cpu}, ${first.hardware.logicalCores} logical cores, ${first.hardware.ramGiB} GiB RAM, ${first.hardware.os}; Chrome ${first.hardware.chrome}; model file ${MODEL}`);
if (ONLY) console.log(`Modes: ${RUN_MODES.map(m => m.id).join(', ')} (--only)`);
for (const a of adapters) console.log(`GPU (${a.selection} adapter): ${a.name || (ANY_GPU ? 'none' : 'not probed')}${a.limits ? `; storage binding ${(a.limits.maxStorageBufferBindingSize / 2 ** 20).toFixed(0)} MiB` : ''}`);
console.log(`Model: ${first.model.name} ${first.model.version} (${first.model.key}), ${(first.model.parameters / 1e6).toFixed(2)} M parameters, ${first.model.dtypes}; ${PXNM} nm/px; ${first.poolWorkers} segmentation workers in the pool`);
console.log('The "high" adapter is taken as the discrete GPU of the §12 table and "default" as the integrated one: check the adapter lines above.\n');
const ms = v => (v == null ? '' : v < 100 ? v.toFixed(1) : v.toFixed(0));
printTable(rows.map(r => ({ ...r, device: r.mode === 'gpu' ? r.adapterName || '' : 'CPU', flag: !r.valid ? 'NOT MEASURED' : r.missed === null ? 'info' : r.missed ? 'MISSED' : 'ok' })), [
  { key: 'adapter', label: 'Adapter', width: 7 }, { key: 'device', label: 'Device', width: 18 }, { key: 'size', label: 'Size', width: 9 }, { key: 'mode', label: 'Mode', width: 5 }, { key: 'path', label: 'Ran on', width: 11 },
  { key: 'totalMs', label: 'Total ms', width: 9, fmt: ms }, { key: 'networkMs', label: 'Network', width: 9, fmt: ms }, { key: 'postMs', label: 'Post', width: 8, fmt: ms },
  { key: 'warmupMs', label: 'Warm-up', width: 9, fmt: ms }, { key: 'target', label: 'Target', width: 8, fmt: ms }, { key: 'flag', label: 'Target met', width: 12 }]);
for (const r of rows.filter(r => r.postMissed != null)) console.log(`post-processing at 4 MP, ${r.adapter} ${r.mode}: ${r.postMs.toFixed(0)} ms (target ${POST_4MP_MS} ms): ${r.postMissed ? 'MISSED' : 'ok'}`);
for (const r of rows.filter(r => r.note)) console.log(`note: ${r.adapter} ${r.mode} ${r.size}: ${r.note}`);
const missed = rows.filter(r => r.missed || r.postMissed), unmeasured = rows.filter(r => !r.valid);
console.log(`\n${missed.length ? `Missed targets: ${missed.map(r => `${r.adapter} ${r.mode} ${r.size}`).join(', ')}.` : 'No target missed.'}${unmeasured.length ? ` Not measured: ${unmeasured.map(r => `${r.adapter} ${r.mode} ${r.size}`).join(', ')}.` : ''}`);
// Missing data is a skip, never a measurement: one SKIP line per row that was not measured as its mode.
for (const r of unmeasured) console.log(`SKIP: ${r.adapter} ${r.mode} ${r.size} not measured (${r.note})`);

const CAVEAT = (MODEL === BENCH_MODEL ? 'The bench model is seeded, not trained: its maps are near-uniform, so the post-processing times (above all at 4 MP) '
  + 'are not those of a trained model; the network times do not depend on the weights. ' : '') + '2048x2048 rows are single cold runs.';
writeResults('bench-segmodel', { full, only: ONLY, pxnm: PXNM, timing: 'in-page rAF loop', caveat: CAVEAT, hardware: first.hardware, adapters,
  model: { ...first.model, file: MODEL }, targets: TARGET, post4mpTargetMs: POST_4MP_MS, rows });
