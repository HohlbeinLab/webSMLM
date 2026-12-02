#!/usr/bin/env node
// Tests of the simulated live experiment (tests/livestream/sim-experiment.mjs and tests/lib/sim-*.mjs):
//   A  pure: the scorer on hand-made cases, the TIFF reader, the perturbations, arguments, the plan and the readings;
//   B  the movie: a tiny movie made by the kit's `timelapse` command is read back, and the scorer is checked against the kit's own
//      Python metrics (segmodel.eval.metrics.image_metrics) on real label images; SKIP without Python, Node and the pinned inSiliScope module;
//   C  the mock Micro-Manager over the real WebSocket framing (Node's own WebSocket client): pace, acks and queue depth, pause, skip, speed,
//      perturbation, stop and stopAck;
//   D  the real page (CPU only, no WebGPU): one row streamed into webSMLM with a model, scores deterministic run to run; SKIP without a model.
// A missing dataset, tool or model prints SKIP with the reason; nothing is silently skipped.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { repoRoot } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { encodeSingleFrameTiff16 } from '../lib/mini-tiff.mjs';
import { NO_PERTURB, SimSkip, ensureDeepbacs, ensureMovie, loadMovie, perturbFrame, readTiff, tiffInfo } from '../lib/sim-movie.mjs';
import { startMockMM } from '../lib/sim-mock-mm.mjs';
import { findModels, readModelInfo } from '../lib/sim-page.mjs';
import { renderSimReport } from '../lib/sim-report.mjs';
import { THRESHOLDS, quantile, relabel, scoreFrame, summarise } from '../lib/sim-score.mjs';
import { FIXTURES } from '../lib/segmodel-fixture.mjs';
import { MOCK_LABEL, BANDS, buildPlan, computeReadings, ensureChain, frameIndices, matchArrival, parseArgs, runRow, startSource, watch } from './sim-experiment.mjs';
import { startDetached } from '../lib/sim-real-mm.mjs';
import { findPlayerRuntime, startFakePlugin, startStubPlayer } from '../lib/sim-real-mm-stub.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const check = async (id, fn) => { try { await fn(); record(id, true); } catch (e) { record(id, false, e.message.split('\n')[0]); } };
const skip = (id, why) => { results.push({ id, ok: true, skipped: why }); console.log(`  SKIP ${id}: ${why}`); };
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
const tmp = mkdtempSync(join(tmpdir(), 'sim-experiment-test-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

// --- A: pure --------------------------------------------------------------------------------------------------------------------------
console.log('A. pure');
const img = (w, h, boxes) => { const a = new Uint16Array(w * h); for (const [id, x0, y0, x1, y1] of boxes) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) a[y * w + x] = id; return a; };
await check('scorer: identical masks score 1 everywhere, ids need not be consecutive', () => {
  const g = img(20, 20, [[7, 2, 2, 8, 8], [900, 10, 10, 18, 18]]), s = scoreFrame(g, g);
  assert.deepEqual([s.nGt, s.nPred, s.f1_50, s.mAP, s.fgIou, s.countError], [2, 2, 1, 1, 1, 0]);
  assert.deepEqual(s.tp, THRESHOLDS.map(() => 2));
});
await check('scorer: nothing predicted, nothing to find, and one missing cell', () => {
  const g = img(20, 20, [[1, 2, 2, 8, 8], [2, 10, 10, 18, 18]]), none = new Int32Array(400);
  const a = scoreFrame(g, none);
  assert.deepEqual([a.tp[0], a.fn[0], a.f1_50, a.fgIou, a.countError], [0, 2, 0, 0, -1]);
  const b = scoreFrame(none, none);
  assert.deepEqual([b.f1_50, b.mAP, b.fgIou, b.countError], [1, 1, 1, null]);
  const c = scoreFrame(g, img(20, 20, [[5, 2, 2, 8, 8]]));
  assert.deepEqual([c.tp[0], c.fp[0], c.fn[0], c.countError], [1, 0, 1, -0.5]);
  near(c.f1_50, 2 / 3);
});
await check('scorer: IoU thresholds, a split cell and one-to-one matching', () => {
  const g = img(20, 20, [[1, 0, 0, 10, 10]]);                        // 100 px
  const p = img(20, 20, [[1, 0, 0, 10, 5], [2, 0, 5, 10, 10]]);      // two halves, IoU 0.5 each
  const s = scoreFrame(g, p);
  assert.deepEqual([s.tp[0], s.tp[1]], [1, 0], 'matches at 0.50 only, once');
  assert.deepEqual([s.fp[0], s.fn[0], s.nPred], [1, 0, 2]);
  const q = scoreFrame(g, img(20, 20, [[1, 0, 0, 10, 8]]));         // IoU 0.8: matches up to 0.80
  assert.deepEqual(q.tp, THRESHOLDS.map(t => (t <= 0.8 ? 1 : 0)));
  near(q.mAP, THRESHOLDS.reduce((a, t) => a + (t <= 0.8 ? 1 : 0), 0) / 10);
});
await check('scorer: relabel numbers by first appearance and summarise pools like the kit', () => {
  assert.deepEqual([...relabel(Uint16Array.from([0, 9, 9, 3, 0, 9])).labels], [0, 1, 1, 2, 0, 1]);
  const a = scoreFrame(img(10, 10, [[1, 0, 0, 5, 5]]), img(10, 10, [[1, 0, 0, 5, 5]])), b = scoreFrame(img(10, 10, [[1, 0, 0, 5, 5], [2, 6, 6, 9, 9]]), img(10, 10, [[1, 0, 0, 5, 5]]));
  const s = summarise([a, b]);
  near(s.pooled.F1_50, 2 * 2 / (2 * 2 + 0 + 1));                // tp 2, fp 0, fn 1
  near(s.perFrameMean.F1_50, (1 + 2 / 3) / 2);
  assert.throws(() => scoreFrame(new Uint16Array(4), new Uint16Array(5)), /pixels against/);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
});
await check('TIFF reader: round trip of the mini encoder, and refusals say why', () => {
  const px = Uint16Array.from({ length: 12 }, (_, i) => i * 5000), t = readTiff(Buffer.from(encodeSingleFrameTiff16(px, 4, 3)));
  assert.deepEqual([t.w, t.h, t.bits, [...t.data]], [4, 3, 16, [...px]]);
  assert.throws(() => readTiff(Buffer.from('this is not a tiff file')), /not a TIFF file/);
  const be = Buffer.from([77, 77, 0, 42, 0, 0, 0, 8, 0, 9, 1, 0, 0, 3, 0, 0, 0, 1, 0, 2, 0, 0, 1, 1, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0, 1, 2, 0, 3, 0, 0, 0, 1, 0, 16, 0, 0, 1, 3, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0,
    1, 6, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0, 1, 17, 0, 4, 0, 0, 0, 1, 0, 0, 0, 122, 1, 21, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0, 1, 22, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0, 1, 23, 0, 4, 0, 0, 0, 1, 0, 0, 0, 4, 0, 0, 0, 0, 1, 2, 3, 4]);   // 2x1, 16-bit, samples 0x0102 and 0x0304
  assert.deepEqual([...readTiff(be).data], [0x0102, 0x0304], 'a big-endian 16-bit TIFF (2x1) reads in the host\'s order');
});
await check('perturbations: none = the same array, deterministic, noise zero-mean with the asked sd, drift scales around the offset, blur keeps the mean', () => {
  const w = 64, h = 64, base = Uint16Array.from({ length: w * h }, (_, i) => 1000 + (i % w) * 3), ctx = { frameIdx: 4, nFrames: 10, offset: 100, bits: 16 };
  assert.equal(perturbFrame(base, w, h, NO_PERTURB, ctx), base);
  const n1 = perturbFrame(base, w, h, { noiseSd: 50 }, ctx), n2 = perturbFrame(base, w, h, { noiseSd: 50 }, ctx);
  assert.deepEqual([...n1], [...n2]);
  const d = Float64Array.from(n1, (v, i) => v - base[i]), m = d.reduce((a, b) => a + b, 0) / d.length, sd = Math.sqrt(d.reduce((a, b) => a + (b - m) ** 2, 0) / d.length);
  assert.ok(Math.abs(m) < 4 && Math.abs(sd - 50) < 4, `mean ${m} sd ${sd}`);
  assert.notDeepEqual([...perturbFrame(base, w, h, { noiseSd: 50 }, { ...ctx, frameIdx: 5 })], [...n1], 'another frame, another noise');
  const up = perturbFrame(base, w, h, { brightnessDriftPct: 90 }, { frameIdx: 9, nFrames: 10, offset: 100, bits: 16 });   // gain 1.9 at the last frame
  assert.equal(up[0], Math.round(100 + (1000 - 100) * 1.9));
  const bl = perturbFrame(base, w, h, { blurSigmaPx: 2 }, ctx);
  assert.ok(Math.abs(bl.reduce((a, b) => a + b, 0) / bl.length - base.reduce((a, b) => a + b, 0) / base.length) < 5);
  const hi = perturbFrame(Uint16Array.from({ length: 16 }, () => 65000), 4, 4, { brightnessDriftPct: 50 }, { frameIdx: 1, nFrames: 2, offset: 0, bits: 16 });
  assert.equal(hi[0], 65535, 'clipped to the camera range');
});
await check('arguments, frame indices, the plan and the readings', () => {
  const a = parseArgs(['--mode', 'watch', '--seed=7', '--fps', '0.5', '--high-perf-gpu', '--no-autostart']);
  assert.deepEqual([a.mode, a.seed, a.fps, a.highPerf, a.autostart, a.route, a.gpu], ['watch', 7, 0.5, true, false, 'live', 'on']);
  assert.equal(parseArgs([]).route, 'both', 'auto compares the two routes');
  assert.equal(parseArgs(['--mode', 'watch', '--route', 'both']).route, 'live', 'watch follows one route');
  assert.equal(parseArgs(['--route', 'source']).route, 'source');
  const was = [process.env.WEBSMLM_SIM_SEED, process.env.WEBSMLM_SIM_MODEL];
  process.env.WEBSMLM_SIM_SEED = '777'; process.env.WEBSMLM_SIM_MODEL = 'm.safetensors';
  try {
    const e = parseArgs([]), f = parseArgs(['--seed', '5', '--model', 'x.safetensors']);
    assert.deepEqual([e.seed, e.model, f.seed, f.model], [777, 'm.safetensors', 5, 'x.safetensors'], 'the dashboard\'s environment fills the defaults, a flag beats it');
    process.env.WEBSMLM_SIM_SEED = 'abc';
    assert.equal(parseArgs([]).seed, 424242, 'a seed that is not a number is ignored');
  } finally { for (const [k, v] of [['WEBSMLM_SIM_SEED', was[0]], ['WEBSMLM_SIM_MODEL', was[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  assert.throws(() => parseArgs(['--route', 'nope']), /live, source or both/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--fps', 'x']), /needs a number/);
  assert.throws(() => parseArgs(['--mode', 'fast']), /watch or auto/);
  assert.deepEqual(frameIndices(10, 4, 3), [0, 3, 6, 9]);
  assert.deepEqual(frameIndices(5, 10, 2), [0, 2, 4]);
  const plan = buildPlan({ meta: { bits: 12 } }), ids = plan.map(r => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids.slice(0, 1), ['baseline']);
  for (const need of ['fg-low', 'hmin-high', 'invert', 'gpu-off', 'px-minus20', 'px-plus20', 'fps-slow', 'fps-fast', 'noise-high', 'blur-3']) assert.ok(ids.includes(need), need);
  near(plan.find(r => r.id === 'noise-high').perturb.noiseSd, 0.01 * 4095);
  const row = (kind, f1, p95 = 10) => ({ status: 'ok', kind, accuracy: { summary: { pooled: { F1_50: f1, mAP: 0.6 }, perFrameMean: { fgIou: 0.9, absCountError: 0.05 } } }, timing: { fps: 2, latencyMs: { p95 }, sent: 10, skipped: 0, queueMax: 0 } });
  const rows = computeReadings([row('baseline', 0.9), row('domain-shift', 0.6, 900)], { synthF1: 0.92, synthMAP: 0.7 });
  const st = (r, name) => r.readings.find(x => x.name.startsWith(name)).status;
  assert.equal(st(rows[0], 'F1@0.5 against'), 'within');
  assert.equal(st(rows[1], 'F1@0.5 drop'), 'outside');
  assert.equal(st(rows[1], 'latency p95'), 'outside');
  assert.ok(BANDS._note.includes('BEFORE its first run'));
});
await check('the report renders every row and escapes text', () => {
  const ok = (id, route) => ({ status: 'ok', id, route, kind: 'baseline', description: 'd', accuracy: { summary: { pooled: { F1_50: 0.9, mAP: 0.7 }, perFrameMean: { fgIou: 0.9, countError: 0, absCountError: 0 }, frames: 2 }, perFrame: [{ nGt: 1, nPred: 1, f1_50: 1 }, { nGt: 2, nPred: 2, f1_50: 0.9 }] },
    timing: { fps: 2, latencyMs: { p50: 50, p95: 90, max: 100 }, sent: 2, skipped: 0, queueMax: 0, adapter: 'x', heapMB: { peak: 10 }, latencyPerFrameMs: [50, 60] } });
  const html = renderSimReport({ startedAt: 'now', seed: 1, movie: { frames: 5, pixelNm: 100, dtMin: 2, cellsFirst: 4, cellsLast: 9 }, framesStreamed: 5, stride: 1, fps: 2, model: { name: 'M<b>', version: '1', file: 'f' },
    app: { html: 'webSMLM.html' }, circularity: 'c', bands: BANDS, notes: ['n <x>'], rows: [{ status: 'error', id: 'r1', error: 'boom <i>' }, ok('baseline', 'live'), ok('baseline (source)', 'source')] });
  assert.ok(html.includes('boom &lt;i&gt;') && html.includes('M&lt;b&gt;') && !html.includes('<i>'));
  assert.ok(html.includes('The two routes on the same frames'), 'the report puts the two routes side by side');
});

// --- A2: real frames ------------------------------------------------------------------------------------------------------------------------
console.log('A2. real frames');
const patchTag = (buf, tag, value) => {                   // sets a SHORT tag of the first IFD in place
  const b = Buffer.from(buf), ifd = b.readUInt32LE(4), n = b.readUInt16LE(ifd);
  for (let i = 0; i < n; i++) { const o = ifd + 2 + i * 12; if (b.readUInt16LE(o) === tag) { b.writeUInt16LE(value, o + 8); return b; } }
  throw new Error(`no tag ${tag}`);
};
await check('real frames: a flat folder of t###.tif is read in place; a compressed or colour TIFF is sized but not decoded and cannot be perturbed', () => {
  const dir = join(tmp, 'flat'), plain = Buffer.from(encodeSingleFrameTiff16(Uint16Array.from({ length: 12 }, (_, i) => i * 100), 4, 3));
  mkdirSync(dir);
  for (let t = 0; t < 3; t++) writeFileSync(join(dir, `t${String(t).padStart(3, '0')}.tif`), plain);
  const m = loadMovie(dir);
  assert.deepEqual([m.n, m.w, m.h, m.meta.decodable, m.hasTruth, m.meta.simulated, m.meta.pixelNm], [3, 4, 3, true, false, false, null]);
  assert.deepEqual([...m.frame(1).image], [...Uint16Array.from({ length: 12 }, (_, i) => i * 100)]);
  const lzw = patchTag(plain, 259, 5), info = tiffInfo(lzw);
  assert.deepEqual([info.w, info.h, info.compression, info.decodable], [4, 3, 5, false]);
  assert.throws(() => readTiff(lzw), /compressed TIFF is not supported/);
  const dir2 = join(tmp, 'lzw'); mkdirSync(dir2); writeFileSync(join(dir2, 't000.tif'), lzw);
  const m2 = loadMovie(dir2);
  assert.deepEqual([m2.meta.decodable, m2.frame(0).image, m2.frame(0).tiff.length], [false, null, lzw.length]);
  assert.throws(() => loadMovie(join(tmp, 'nothing-here')), SimSkip);
});
await check('real frames: the readings use the numbers the model file records for the same kind of frames, and a row without ground truth reads n/a, never "within"', () => {
  const row = (id, kind, f1) => ({ status: 'ok', id, kind, route: 'live', accuracy: { summary: { pooled: { F1_50: f1, mAP: f1 === null ? null : 0.5 }, perFrameMean: { fgIou: f1 === null ? null : 0.9, absCountError: f1 === null ? null : 0.1 }, frames: f1 === null ? 0 : 2 } },
    timing: { fps: 2, latencyMs: { p95: 100 }, sent: 4, skipped: 0, queueMax: 0 } });
  const info = { synthF1: 0.95, synthMAP: 0.8, sets: { 'synth-test': { F1_50: 0.95, mAP: 0.8 }, 'deepbacs-ecoli-bf-test': { F1_50: 0.82, mAP: 0.5 } } };
  const real = computeReadings([row('baseline', 'baseline', 0.75)], info, BANDS, 'deepbacs-ecoli-bf-test')[0].readings.find(x => x.name.startsWith('F1@0.5 against'));
  assert.match(real.band, /recorded 0\.820/);
  assert.equal(real.status, 'within', '0.75 is within 0.15 of the DeepBacs number 0.82');
  const synth = computeReadings([row('baseline', 'baseline', 0.75)], info)[0].readings.find(x => x.name.startsWith('F1@0.5 against'));
  assert.equal(synth.status, 'outside');
  const none = computeReadings([row('baseline', 'baseline', null), row('blur', 'domain-shift', null)], info, BANDS, 'deepbacs-ecoli-bf-test');
  assert.ok(none[0].readings.filter(x => /F1|mAP|IoU|count/.test(x.name)).every(x => x.status === 'n/a'), 'no ground truth: n/a');
  assert.equal(none[1].readings.find(x => x.name.startsWith('F1@0.5 drop')).status, 'n/a');
  assert.throws(() => parseArgs(['--real', 'nope']), /deepbacs, deepbacs-px79 or mothermachine/);
  assert.equal(parseArgs(['--real', 'deepbacs-px79']).real, 'deepbacs-px79');
  assert.throws(() => parseArgs(['--real', 'deepbacs', '--movie', 'x']), /alternatives/);
  assert.equal(parseArgs(['--real', 'deepbacs']).real, 'deepbacs');
});
const deepbacsZip = join(repoRoot, 'temp', 'segmodel', 'data', 'raw', 'deepbacs-ecoli-bf');
if (!existsSync(deepbacsZip)) skip('real frames: the DeepBacs test frames as a movie folder', 'the DeepBacs zip is not in temp/segmodel/data/raw/deepbacs-ecoli-bf (python tools/segmodel/segmodel.py download fetches it)');
else await check('real frames: the 15 held-out DeepBacs test frames are written as a movie folder with their human masks, as px158 (every second pixel, 512x512, 158 nm/px, the default) and as px79 (as given, 1024x1024, 79 nm/px)', () => {
  const a = loadMovie(ensureDeepbacs('px158'));
  assert.deepEqual([a.n, a.w, a.h, a.hasTruth, a.meta.pixelNm, a.meta.refSet, a.meta.bits], [15, 512, 512, true, 158, 'deepbacs-ecoli-bf-test', 8]);
  for (const k of [0, 14]) {                                                               // px158 = the px79 frame's even rows and columns, masks the same
    const lo = a.frame(k), hi = loadMovie(ensureDeepbacs('px79')).frame(k);
    for (const [x, y] of [[0, 0], [100, 37], [511, 511], [300, 200]]) { assert.equal(lo.image[y * 512 + x], hi.image[2 * y * 1024 + 2 * x]); assert.equal(lo.labels[y * 512 + x], hi.labels[2 * y * 1024 + 2 * x]); }
  }
  const dir = ensureDeepbacs('px79'), m = loadMovie(dir);
  assert.deepEqual([m.n, m.w, m.h, m.hasTruth, m.meta.pixelNm, m.meta.refSet, m.meta.simulated, m.meta.bits], [15, 1024, 1024, true, 79, 'deepbacs-ecoli-bf-test', false, 8]);
  const split = JSON.parse(readFileSync(join(repoRoot, 'tools', 'segmodel', 'deepbacs-ecoli-bf-split.json'), 'utf8')).frames.filter(f => f.role === 'test').sort((a, b) => (a.field < b.field ? -1 : a.field > b.field ? 1 : a.frame - b.frame));
  assert.equal(split.length, 15);
  for (const k of [0, 7, 14]) {
    const f = m.frame(k), labels = f.labels;
    const top = a => a.reduce((m, v) => (v > m ? v : m), 0);
    assert.equal(top(labels), split[k].n_cells, `frame ${k} (${split[k].id}): the masks have the cells the split file counts`);
    assert.ok(f.image.length === 1024 * 1024 && top(f.image) > 0);
  }
  assert.equal(ensureDeepbacs('px79'), dir, 'made once, found afterwards');
});

await check('arguments: the real Micro-Manager is the default; --mock, --no-start-mm and --chain-wait-s are explicit', () => {
  const d = parseArgs(['--mode', 'watch']);
  assert.deepEqual([!!d.mock, d.startMm, d.chainWaitS, !!d.headless], [false, true, 300, false]);
  const m = parseArgs(['--mock', '--no-start-mm', '--chain-wait-s', '20']);
  assert.deepEqual([!!m.mock, m.startMm, m.chainWaitS], [true, false, 20]);
  assert.throws(() => parseArgs(['--chain-wait-s', 'x']), /needs a number/);
});
await check('matching: a received frame is tied to its movie frame by its pixels; a lost or reordered frame shifts nothing; a frame without a hash goes by order', () => {
  const recs = [{ i: 0, hash: 'aa' }, { i: 1, hash: 'bb' }, { i: 2, hash: 'cc' }, { i: 3, hash: 'dd' }];
  const arr = [{ frame: 0, hash: 'aa', at: 1 }, { frame: 1, hash: 'dd', at: 2 }, { frame: 2, hash: 'bb', at: 3 }];    // cc was lost; dd arrived before bb
  const m = matchArrival(arr);
  assert.deepEqual(recs.map(r => (m(r) ? m(r).frame : null)), [0, 2, null, 1]);
  const byOrder = matchArrival([{ frame: 0, hash: null }, { frame: 1, hash: null }]);
  assert.deepEqual([byOrder({ i: 1, hash: null }).frame, byOrder({ i: 5, hash: null })], [1, null]);
});
// --- B: the movie and the scorer against the kit's Python -------------------------------------------------------------------------------
console.log('B. movie');
let movie = null;
try {
  const dir = await ensureMovie({ seed: 424242, frames: 5, doublingMin: 8, workers: 2, out: join(tmp, 'movie'), extraArgs: ['--set', 'synth.size_px=64', '--set', 'synth.margin_px=16'] });
  movie = loadMovie(dir);
} catch (e) { if (!(e instanceof SimSkip)) throw e; skip('movie: made by the kit, read back, scored against the kit', e.message); }
if (movie) {
  await check('movie: size, pixel size, biology clock, ground truth and the file bytes a chunk carries', () => {
    assert.deepEqual([movie.n, movie.w, movie.h, movie.hasTruth, movie.meta.simulated], [5, 64, 64, true, true]);
    assert.ok(movie.meta.pixelNm >= 65 && movie.meta.pixelNm <= 160 && movie.meta.dtMin === 2 && movie.meta.seed === 424242);
    for (let t = 0; t < 5; t++) {
      const f = movie.frame(t);
      assert.equal(f.image.length, 64 * 64);
      assert.equal(Math.max(...f.labels), movie.header.frame_records[t].n_cells);
      assert.deepEqual([...readTiff(f.tiff).data], [...f.image], 'the chunk is the file');
    }
    assert.ok(movie.frame(4).labels.some(v => v) && movie.header.frame_records[4].n_cells >= movie.header.frame_records[0].n_cells);
  });
  const py = process.env.WEBSMLM_SEGMODEL_VENV ? join(process.env.WEBSMLM_SEGMODEL_VENV, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    : process.platform === 'win32' ? join(process.env.LOCALAPPDATA || '', 'webSMLM/segmodel/venv-train/Scripts/python.exe') : null;
  if (!py || !existsSync(py)) skip('scorer = the kit\'s image_metrics on real label images', 'the kit\'s training venv is not set up (python tools/segmodel/segmodel.py setup) or WEBSMLM_SEGMODEL_VENV is not set');
  else await check('scorer = the kit\'s image_metrics (tp, fp, fn per threshold, foreground IoU, count error) on real label images with a shifted, merged and missing cell', () => {
    for (let t = 0; t < 5; t++) {
      const gt = movie.frame(t).labels, pred = new Int32Array(64 * 64);
      for (let y = 0; y < 64; y++) for (let x = 2; x < 64; x++) pred[y * 64 + x] = gt[y * 64 + x - 2];       // shifted 2 px right
      for (let i = 0; i < pred.length; i++) { if (pred[i] === 1) pred[i] = 0; else if (pred[i] === 2) pred[i] = 3; }
      writeFileSync(join(tmp, 'gt.raw'), Buffer.from(gt.buffer, gt.byteOffset, gt.byteLength));
      writeFileSync(join(tmp, 'pred.raw'), Buffer.from(pred.buffer));
      const code = `import sys, json, numpy as np\nsys.path.insert(0, r'${join(repoRoot, 'tools', 'segmodel')}')\nfrom segmodel.eval import metrics\n`
        + `g = np.fromfile(r'${join(tmp, 'gt.raw')}', np.uint16).reshape(64, 64).astype(np.int64)\np = np.fromfile(r'${join(tmp, 'pred.raw')}', np.int32).reshape(64, 64).astype(np.int64)\n`
        + `r = metrics.image_metrics(g, p)\nprint(json.dumps({'n_gt': r['n_gt'], 'n_pred': r['n_pred'], 'tp': r['tp'], 'fp': r['fp'], 'fn': r['fn'], 'fg': r['foreground_iou'], 'ce': r['count_error']}))`;
      const run = spawnSync(py, ['-I', '-c', code], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const k = JSON.parse(run.stdout), s = scoreFrame(gt, pred);
      assert.deepEqual([s.nGt, s.nPred, s.tp, s.fp, s.fn], [k.n_gt, k.n_pred, k.tp, k.fp, k.fn], `frame ${t}`);
      near(s.fgIou, k.fg, 1e-12); near(s.countError, k.ce, 1e-12);
    }
  });
}

// --- C: the mock Micro-Manager ------------------------------------------------------------------------------------------------------------
console.log('C. mock Micro-Manager');
const fake = { n: 12, w: 8, h: 8, meta: { dtMin: 2, offset: 0, bits: 16 },
  frame: t => { const image = Uint16Array.from({ length: 64 }, (_, i) => 1000 + t * 10 + i); return { name: `${String(t).padStart(5, '0')}.tif`, tiff: Buffer.from(encodeSingleFrameTiff16(image, 8, 8)), image, labels: null }; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function client(mm, { ack = true } = {}) {
  const ws = new WebSocket(mm.url), got = { frames: [], texts: [] };
  ws.binaryType = 'arraybuffer';
  ws.onmessage = ev => {
    if (typeof ev.data === 'string') { got.texts.push(ev.data); if (JSON.parse(ev.data).cmd === 'stop') ws.send(JSON.stringify({ cmd: 'stopAck', framesReceived: got.frames.length, chunkCount: got.frames.length })); return; }
    got.frames.push({ at: performance.now(), bytes: Buffer.from(ev.data) });
    if (ack) ws.send(JSON.stringify({ cmd: 'ack', framesReceived: got.frames.length, chunkCount: got.frames.length, ok: true }));
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('websocket error')); });
  await mm.waitConnected(5000);
  return { ws, got };
}
await check('mock: frames at the playback rate, in order, acked, queue depth recorded, stop gets its stopAck', async () => {
  const mm = await startMockMM({ movie: fake, indices: [0, 1, 2, 3, 4, 5], fps: 10 }), c = await client(mm);
  mm.start();
  await mm.done; await sleep(100);
  const gaps = c.got.frames.slice(1).map((f, i) => f.at - c.got.frames[i].at);
  assert.equal(c.got.frames.length, 6);
  assert.ok(Math.abs(quantile(gaps, 0.5) - 100) < 35, `median gap ${quantile(gaps, 0.5)} ms for 10 frames/s`);
  assert.deepEqual(mm.sent.map(r => r.frame), [0, 1, 2, 3, 4, 5]);
  assert.ok(mm.sent.every(r => r.ackAt !== null && r.ack.framesReceived === r.i + 1));
  assert.ok(mm.sent.every(r => r.queue <= 1), 'a client that acks at once keeps the queue near empty');
  assert.deepEqual(readTiff(c.got.frames[3].bytes).data, fake.frame(3).image, 'the chunk is the frame as a TIFF');
  const ack = await mm.stop();
  assert.equal(ack.cmd, 'stopAck'); assert.equal(ack.framesReceived, 6);
  c.ws.close(); mm.close();
});
await check('mock: queue depth grows when the page does not ack, and the two clocks stay apart (biology minutes follow the movie, not the rate)', async () => {
  const mm = await startMockMM({ movie: fake, indices: [0, 2, 4, 6, 8], fps: 20 }), c = await client(mm, { ack: false });
  mm.start(); await mm.done; await sleep(50);
  assert.deepEqual(mm.sent.map(r => r.queue), [0, 1, 2, 3, 4]);
  assert.equal(mm.state().bioMin, 8 * 2, 'movie frame 8 is 16 biology minutes in, whatever the frames per second');
  c.ws.close(); mm.close();
});
await check('mock: pause holds the stream, resume continues, skip drops frames, speed changes the gap, perturbation reaches the bytes', async () => {
  const mm = await startMockMM({ movie: fake, indices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], fps: 20 }), c = await client(mm);
  mm.start(); await sleep(130);
  mm.pause(); const n = c.got.frames.length; await sleep(300);
  assert.equal(c.got.frames.length, n, 'nothing is sent while paused');
  mm.skip(2); mm.setFps(50); mm.setPerturb({ noiseSd: 200, seed: 3 }); mm.resume();
  await mm.done; await sleep(100);
  const sent = mm.sent.map(r => r.frame);
  assert.equal(mm.skipped.length, 2);
  assert.ok(!sent.includes(mm.skipped[0]) && !sent.includes(mm.skipped[1]) && sent.length === 8, `sent ${sent}`);
  const last = mm.sent[mm.sent.length - 1];
  assert.notDeepEqual([...readTiff(last.bytes).data], [...fake.frame(last.frame).image], 'the perturbed frame differs');
  assert.deepEqual(last.perturb.noiseSd, 200);
  const tail = c.got.frames.slice(-3).map(f => f.at), gap = quantile(tail.slice(1).map((x, i) => x - tail[i]), 0.5);
  assert.ok(gap < 45, `at 50 frames/s the gap is ${gap} ms`);
  c.ws.close(); mm.close();
});

await check('mock: Resume starts a stream that was never started (watch mode with --no-autostart)', async () => {
  const mm = await startMockMM({ movie: fake, indices: [0, 1, 2], fps: 20 }), c = await client(mm);
  mm.resume();
  await mm.done; await sleep(100);
  assert.equal(c.got.frames.length, 3);
  c.ws.close(); mm.close();
});
// --- D: the real page, CPU only ----------------------------------------------------------------------------------------------------------------
console.log('D. page');
const model = findModels()[0];
if (!movie) skip('page: one row streamed into webSMLM with a model', 'no movie (see B)');
else if (!model) skip('page: one row streamed into webSMLM with a model', 'no segmentation model in temp/segmodel*/runs/*/export (the model files are private and git-ignored)');
else {
  const ctx = { movie, indices: frameIndices(movie.n, 5, 1), modelPath: model.path, headless: true, source: 'mock', args: { fps: 5, gpu: 'off', route: 'source', html: null, highPerf: false, localise: false, pxNm: null } };
  const row = { id: 'baseline', kind: 'baseline', description: 'test' };
  let a = null, b = null;
  await check('page: five frames stream into webSMLM over the WebSocket, every one is segmented, scored and timed (CPU, no WebGPU)', async () => {
    a = await runRow(ctx, row);
    assert.equal(a.status, 'ok');
    assert.deepEqual([a.timing.sent, a.timing.scored, a.timing.skipped], [5, 5, 0]);
    assert.deepEqual([a.source, a.timing.received, a.timing.lost], ['mock', 5, 0], 'every frame sent was received and matched by its pixels');
    assert.ok(a.accuracy.summary.pooled.F1_50 > 0.6, `F1@0.5 ${a.accuracy.summary.pooled.F1_50}`);
    assert.ok(a.timing.latencyMs.p50 > 0 && a.timing.latencyMs.p95 >= a.timing.latencyMs.p50 && a.timing.latencyMs.n === 5);
    assert.equal(a.timing.adapter, 'off (CPU)');
    assert.ok(a.timing.heapMB.peak > 0 && a.timing.queueMax <= 3 && a.timing.ackMs.n === 5);
  });
  await check('page: the accuracy numbers are the same on a second run (same movie, model and settings); a defocus row changes them', async () => {
    b = await runRow(ctx, row);
    assert.deepEqual(b.accuracy, a.accuracy, 'accuracy is deterministic');
    const blur = await runRow(ctx, { id: 'blur-3', kind: 'domain-shift', description: 'blur', perturb: { blurSigmaPx: 3 } });
    assert.notDeepEqual(blur.accuracy.perFrame.map(p => p.f1_50), a.accuracy.perFrame.map(p => p.f1_50));
  });
  await check('page: the live route (the app segments the streamed frames itself, no source image pushed) scores the same frames with the same masks as the source route', async () => {
    const live = await runRow(ctx, row, () => {}, 'live');
    assert.equal(live.status, 'ok');
    assert.equal(live.route, 'live');
    assert.equal(a.route, 'source');
    assert.deepEqual([live.timing.sent, live.timing.scored, live.timing.skipped], [5, 5, 0]);
    assert.deepEqual(live.accuracy.perFrame, a.accuracy.perFrame, 'live and one-shot source masks give the same scores frame by frame');
    assert.ok(live.timing.latencyMs.n === 5 && live.timing.latencyMs.p50 > 0 && live.timing.latencyMs.p95 >= live.timing.latencyMs.p50);
    assert.equal(live.timing.adapter, 'off (CPU)');
  });
  await check('page: at a rate the segmentation cannot follow, every frame that IS scored carries its own mask on both routes (same scores as in the slow run), the rest are skipped', async () => {
    const fast = { ...ctx, args: { ...ctx.args, fps: 30 } };
    const slow = new Map(a.accuracy.perFrame.map(p => [p.frame, p]));
    for (const route of ['source', 'live']) {
      const r = await runRow(fast, { ...row, fps: 30 }, () => {}, route);
      assert.equal(r.status, 'ok');
      assert.ok(r.accuracy.perFrame.length >= 1, `${route}: at least one frame was segmented`);
      for (const p of r.accuracy.perFrame) assert.deepEqual([p.nPred, p.f1_50, p.mAP], [slow.get(p.frame).nPred, slow.get(p.frame).f1_50, slow.get(p.frame).mAP], `${route}: frame ${p.frame} carries another frame's mask`);
      assert.equal(r.timing.scored + r.timing.skipped, r.timing.sent, `${route}: every frame is scored or skipped`);
    }
  });
  await check('page: frames spaced wider than the compute are never skipped, the LAST one included (a network run of 700 ms behind frames 1.0 s apart)', async () => {
    const slowCtx = { ...ctx, indices: frameIndices(movie.n, 3, 1), args: { ...ctx.args, fps: 1 },
      pageSetup: page => page.evaluate(() => { const orig = segmentWithModelCore; window.segmentWithModelCore = async (...x) => { await new Promise(r => setTimeout(r, 700)); return orig(...x); }; }) };
    for (const route of ['live', 'source']) {
      const r = await runRow(slowCtx, { ...row, fps: 1 }, () => {}, route);
      assert.deepEqual([r.timing.sent, r.timing.scored, r.timing.skipped], [3, 3, 0], `${route}: nothing can be overtaken, so nothing is skipped`);
      assert.ok(r.timing.latencyMs.p50 >= 700, `${route}: the latency includes the slowed run (${r.timing.latencyMs.p50} ms)`);
    }
  });
  const info = readModelInfo(model.path);
  await check('page: the model file records its own numbers the bands refer to', () => assert.ok(info.synthF1 > 0.5 && info.synthMAP > 0.3, JSON.stringify(info)));
}

// --- E: how a watch run ends -------------------------------------------------------------------------------------------------------------
// The mock stays the test double here; the tiny committed fixture model segments 64 px frames on the CPU. The windows are HEADLESS pages
// (--headless / args.headless): Playwright closes a headless page with the same 'close' event a click on a headed window's X raises,
// but nobody clicks a real X here, so that last step is the owner's. The browser left behind is looked for by process list (Windows).
console.log('E. the end of a watch run');
let movie8 = null;
try { movie8 = loadMovie(await ensureMovie({ seed: 424243, frames: 8, doublingMin: 8, workers: 2, out: join(tmp, 'movie8'), extraArgs: ['--set', 'synth.size_px=64', '--set', 'synth.margin_px=16'] })); }
catch (e) { if (!(e instanceof SimSkip)) throw e; skip('watch run: the end of a run', e.message); }
if (movie8) {
  // Playwright's browsers: chrome.exe processes with a playwright profile, as {pid, ppid, profile}. null off Windows.
  const browsers = () => {
    if (process.platform !== 'win32') return null;
    const r = spawnSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | Where-Object { $_.CommandLine -like \'*playwright_chromiumdev_profile*\' } | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)|$($_.CommandLine)" }'], { encoding: 'utf8' });
    return r.stdout.split(/\r?\n/).filter(Boolean).map(l => { const [pid, ppid, ...c] = l.split('|'), m = /--user-data-dir=("[^"]+"|\S+)/.exec(c.join('|')); return { pid: +pid, ppid: +ppid, profile: m ? m[1].replace(/"/g, '') : '' }; });
  };
  const profileOf = ppid => { const b = browsers(); const p = b && b.find(x => x.ppid === ppid && x.profile); return p ? p.profile : null; };
  const leftBehind = profile => (profile && browsers() ? browsers().filter(x => x.profile === profile).length : 0);
  const watchArgs = extra => ({ fps: 20, gpu: 'off', route: 'live', html: null, highPerf: false, localise: false, pxNm: null, headless: true, autostart: true, ...extra });
  const startWatch = async (extra) => {
    const logs = [];
    let ready, fin;
    const R = new Promise(r => { ready = r; }), F = new Promise(r => { fin = r; });
    const run = watch({ movie: movie8, indices: frameIndices(movie8.n, 8, 1), modelPath: FIXTURES.A.model, stride: 1, source: 'mock', args: watchArgs(extra) }, m => logs.push(String(m)), { onReady: ready, onFinished: fin });
    run.catch(() => {});
    const h = await R;
    return { run, h, F, logs, profile: profileOf(process.pid) };
  };
  const within = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${what} did not happen within ${ms} ms`); })]);
  const endedIn = async (w, ms) => { const t0 = performance.now(); await within(w.run, ms, 'the end of the run'); return performance.now() - t0; };
  await check('watch run: after the last frame the stop is sent and FINISHED shows with numbers (terminal and control window); the windows stay open; closing the control window ends the run', async () => {
    const w = await startWatch();
    const f = await within(w.F, 90000, 'FINISHED');
    assert.deepEqual([f.sent, f.shown + f.overtaken, f.stopAck], [8, 8, true]);
    assert.ok(f.shown >= 1, 'at least one mask was shown');
    assert.ok(w.logs.join('\n').includes(`FINISHED: 8 frames sent, 8 received by webSMLM (0 lost on the way), ${f.shown} masks shown, ${f.overtaken} masks overtaken`), 'the terminal says FINISHED with the numbers');
    await w.h.ctl.waitForFunction(() => /FINISHED: 8 frames sent/.test(document.getElementById('st').textContent) && /MOCK Micro-Manager, not the real one/.test(document.getElementById('st').textContent), null, { timeout: 5000 });
    assert.ok(!w.h.page.isClosed() && !w.h.ctl.isClosed(), 'the windows stay open after FINISHED');
    assert.equal(await Promise.race([w.run.then(() => 'ended'), sleep(1500).then(() => 'open')]), 'open', 'FINISHED does not end the run by itself');
    if (process.platform === 'win32') assert.ok(leftBehind(w.profile) >= 1, 'the process list does see the run\'s browser while it is open (else "no browser left" proves nothing)');
    await w.h.ctl.close();
    const ms = await endedIn(w, 5000);
    assert.equal(leftBehind(w.profile), 0, 'a browser process is left behind');
    console.log(`       (closing the control window ended the run in ${Math.round(ms)} ms${w.profile ? '' : '; browser processes not checked on this system'})`);
  });
  await check('watch run: closing the webSMLM window in the middle of the stream ends the run and leaves no browser', async () => {
    const w = await startWatch({ fps: 4 });
    while (w.h.mock.state().sent < 2) await sleep(50);
    await w.h.page.close();
    const ms = await endedIn(w, 5000);
    assert.ok(w.h.mock.state().sent < 8, 'the stream was cut short');
    assert.equal(leftBehind(w.profile), 0, 'a browser process is left behind');
    console.log(`       (closing the webSMLM window ended the run in ${Math.round(ms)} ms)`);
  });
  await check('watch run: the Finish button of the control window ends the run and leaves no browser', async () => {
    const w = await startWatch({ fps: 4 });
    while (w.h.mock.state().sent < 2) await sleep(50);
    await w.h.ctl.getByRole('button', { name: 'Finish' }).click();
    const ms = await endedIn(w, 5000);
    assert.equal(leftBehind(w.profile), 0, 'a browser process is left behind');
    console.log(`       (Finish ended the run in ${Math.round(ms)} ms)`);
  });
  // Ctrl+C itself cannot be sent from a test on Windows (Node's kill() ends the process without running handlers; CTRL_C is ignored in a new
  // process group). Ctrl+Break (SIGBREAK) is handled by the same function as SIGINT, so a real child process gets that one, through Python's
  // os.kill(CTRL_BREAK_EVENT), which needs a console to send it through.
  const kitPy = process.env.WEBSMLM_SEGMODEL_VENV ? join(process.env.WEBSMLM_SEGMODEL_VENV, 'Scripts/python.exe') : join(process.env.LOCALAPPDATA || '', 'webSMLM/segmodel/venv-train/Scripts/python.exe');
  if (process.platform !== 'win32') skip('watch run: Ctrl+Break ends a real child process in 3 s with exit code 0', 'Windows only (not checked on this system)');
  else if (!existsSync(kitPy)) skip('watch run: Ctrl+Break ends a real child process in 3 s with exit code 0', `the kit's python ${kitPy} is missing: run python tools/segmodel/segmodel.py setup`);
  else {
    const cmd =[process.execPath, join(repoRoot, 'tests', 'livestream', 'sim-experiment.mjs'), '--mode', 'watch', '--headless', '--movie', movie8.dir, '--model', FIXTURES.A.model, '--fps', '20', '--frames', '8', '--gpu', 'off', '--mock'];
    const code = ['import subprocess, sys, time, threading, queue, signal, os, json',
      'p = subprocess.Popen(json.loads(sys.argv[1]), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)',
      'q = queue.Queue()',
      'def rd():',
      '    for l in p.stdout: q.put(l)',
      '    q.put(None)',
      'threading.Thread(target=rd, daemon=True).start()',
      'out = []; seen = False; end = time.time() + 120',
      'while time.time() < end:',
      '    try: l = q.get(timeout=1)',
      '    except queue.Empty: continue',
      '    if l is None: break',
      '    out.append(l)',
      '    if "FINISHED:" in l: seen = True; break',
      'print("READY", p.pid, flush=True)',
      'sys.stdin.readline()',
      't0 = time.time(); sent = True',
      'try: os.kill(p.pid, signal.CTRL_BREAK_EVENT)',
      'except OSError as e: sent = str(e)',
      'try: rc = p.wait(timeout=20)',
      'except subprocess.TimeoutExpired: p.kill(); rc = "timeout"',
      'print(json.dumps({"rc": rc, "seconds": time.time() - t0, "finished": seen, "sent": sent, "tail": "".join(out)[-500:]}))'].join('\n');
    const py = spawn(kitPy, ['-I', '-c', code, JSON.stringify(cmd)], { stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '', profile = null;
    py.stdout.on('data', d => { buf += d; const m = /READY (\d+)/.exec(buf); if (m && profile === null) { profile = profileOf(+m[1]) || ''; py.stdin.write('go\n'); } });
    await within(new Promise(r => py.on('close', r)), 150000, 'the child process');
    const res = JSON.parse(buf.trim().split(/\r?\n/).pop());
    if (res.sent !== true) skip('watch run: Ctrl+Break ends a real child process in 3 s with exit code 0', `no console to send Ctrl+Break through (${res.sent}): run this test from a terminal`);
    else await check('watch run: Ctrl+Break ends a real child process (the CLI) within 3 s with exit code 0 and leaves no browser', () => {
      assert.ok(res.finished, `the run never reached FINISHED: ${res.tail}`);
      assert.ok(profile && leftBehind(profile) === 0, `the child's browser (profile ${profile}) was found while it ran and is gone now`);
      assert.equal(res.rc, 0, `exit code ${res.rc}: ${res.tail}`);
      assert.ok(res.seconds < 3, `ended in ${res.seconds.toFixed(1)} s`);
      assert.equal(leftBehind(profile), 0, 'a browser process is left behind');
      console.log(`       (Ctrl+Break ended the child process in ${res.seconds.toFixed(2)} s, exit code 0)`);
    });
  }
}
// --- F: the real route, harness side: no Micro-Manager, but the real player under Micro-Manager's own Java, a plugin double and the real page ----------------------
console.log('F. the real route, harness side');
await check('source: it must be named; the mock says what it is; the real chain with nothing there is a SKIP that says what to do and how to run the mock instead', async () => {
  await assert.rejects(startSource({}, {}), /ctx.source must be "scope".*"real".*or "mock"/);
  const logs = [], c = await ensureChain({ source: 'mock', args: {} }, m => logs.push(m));
  assert.equal(c.label, MOCK_LABEL); assert.ok(logs.join('').includes(MOCK_LABEL));
  const none = { platform: 'win32', env: {}, exists: () => false, readdir: () => { throw new Error('x'); }, read: () => { throw new Error('x'); }, stat: () => ({ mtime: new Date() }), run: async () => ({ status: -1, stdout: '' }), connect: async () => ({ state: 'refused' }) };
  const asked = [];
  await assert.rejects(ensureChain({ source: 'real', mmRoot: join(tmp, 'mm-none'), chainDeps: none, args: { startMm: false, chainWaitS: 0.3 } }, () => {}, t => asked.push(t)),
    e => e instanceof SimSkip && /not ready after 0\.3 s/.test(e.message) && /Tools > Script Panel/.test(e.message) && /--mock/.test(e.message) && /not the real one/.test(e.message));
  assert.equal(asked.length, 1);
});
if (process.platform !== 'win32') skip('startDetached: Micro-Manager outside the run\'s process tree', 'Windows only (not checked on this system)');
else await check('startDetached: a program started that way is not in the starting process\'s tree: killing that tree (what the dashboard Stop and Ctrl+C do) leaves it running', async () => {
  const marker = join(tmp, 'detached.pid'), child = join(tmp, 'detached-child.cjs'), parent = join(tmp, 'detached-parent.mjs');
  writeFileSync(child, `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setTimeout(() => {}, 60000);`);
  writeFileSync(parent, `import { startDetached } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'tests', 'lib', 'sim-real-mm.mjs')).href)}; startDetached(${JSON.stringify(process.execPath)}, [${JSON.stringify(child)}], ${JSON.stringify(tmp)}); setTimeout(() => {}, 60000);`);
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const p = spawn(process.execPath, [parent], { stdio: 'ignore' });
  for (let i = 0; i < 100 && !existsSync(marker); i++) await sleep(100);
  const pid = +readFileSync(marker, 'utf8');
  try {
    assert.ok(alive(pid) && alive(p.pid), 'both are running');
    spawnSync('taskkill.exe', ['/pid', String(p.pid), '/t', '/f']);
    await sleep(1000);
    assert.ok(!alive(p.pid), 'the starting process is gone');
    assert.ok(alive(pid), 'the detached program is still running');
  } finally { spawnSync('taskkill.exe', ['/pid', String(pid), '/f']); }
  await sleep(300);
  assert.ok(!alive(pid), 'the test cleaned up its own program');
});
{
  const rt = findPlayerRuntime();
  if (!movie) skip('real route: runRow against the real player and a plugin double', 'no movie (see B)');
  else if (rt.skip) skip('real route: runRow against the real player and a plugin double', rt.skip);
  else {
    const root = mkdtempSync(join(tmpdir(), 'sim-real-route-')).replace(/\\/g, '/'), stub = await startStubPlayer(root, rt);
    const mdl = model ? model.path : FIXTURES.A.model, row = { id: 'baseline', kind: 'baseline', description: 'test' };
    const base = { movie, indices: frameIndices(movie.n, 5, 1), modelPath: mdl, headless: true, args: { fps: 5, gpu: 'off', route: 'live', html: null, highPerf: false, localise: false, pxNm: null } };
    try {
      const viaMock = await runRow({ ...base, source: 'mock' }, row, () => {}, 'live');
      await check('real route: through the real player and a plugin double, the same frames give the same masks and scores as the mock; nothing lost; no queue or acks (they are not readable)', async () => {
        const plugin = await startFakePlugin({ root });
        const r = await runRow({ ...base, source: 'real', mmRoot: root, pluginUrl: plugin.url }, row, () => {}, 'live');
        plugin.close();
        assert.deepEqual([r.source, r.timing.sent, r.timing.received, r.timing.lost, r.timing.scored], ['real', 5, 5, 0, 5]);
        assert.deepEqual(r.accuracy.perFrame, viaMock.accuracy.perFrame, 'the real route scores the same frames the same');
        assert.ok(r.timing.latencyMs.p50 > 0 && r.timing.arrivalMs.p50 > 0 && r.timing.arrivalMs.p50 <= r.timing.latencyMs.p50, 'arrival comes before the mask');
        assert.deepEqual([r.timing.queueMax, r.timing.ackMs.n], [null, 0]);
      });
      await check('real route: a frame lost on the way is counted as lost and shifts no other frame: matching is by pixels, not by order', async () => {
        const plugin = await startFakePlugin({ root, drop: [2] });
        const r = await runRow({ ...base, source: 'real', mmRoot: root, pluginUrl: plugin.url }, row, () => {}, 'live');
        plugin.close();
        assert.deepEqual([r.timing.sent, r.timing.received, r.timing.lost], [5, 4, 1]);
        assert.deepEqual(r.accuracy.perFrame, viaMock.accuracy.perFrame.filter(p => p.frame !== 2), 'frames 3 and 4 keep their own masks although frame 2 never arrived');
        assert.equal(r.timing.latencyMs.n, 4);
      });
    } finally { await stub.stop(); rmSync(root, { recursive: true, force: true }); }
  }
}
const out = writeResults('test-sim-experiment', { results }, { reportWriter: () => ({ reportPath: '' }) });
console.log(`\n${results.filter(r => r.ok && !r.skipped).length} ok, ${results.filter(r => r.skipped).length} skipped, ${failures.length} failed — ${out}`);
process.exit(failures.length ? 1 : 0);
