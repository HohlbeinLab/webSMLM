#!/usr/bin/env node
// Contract-2 segmentation model files (webSMLM.html, MODULE: segmodel; design v3 §4.1, §4.5, §4.7; rulings RP1, RP2):
//   1. fixtures A and B relabelled as contract 2 load and run bit for bit as their contract-1 files (forward, feature map,
//      buffer plan); G2a: every c2 fixture's forward matches the selftest.output PyTorch computed for it
//   2. the contract-2 header refusals (R3, R6, R7) by id and offending value, and a self-test larger than the canonical
//      tile (R11, ruling RP11); contract 1 still refuses input.frames (R6) and an op's scope (R8)
//   3. the caps that are contract-1 only: op count, parameters, channels, level (contract 2: at most 16), file size
//      (parseSegModel and Load model); a 20,000-op graph compiles in < 2 s
//   4. G2c: an unknown op throws, naming it, in segTileHalo, segForwardTile and, with WebGPU, segGpuCacheFor and
//      segGpuEncodeTile (without an adapter that row is SKIPPED with the remediation, never a plain pass)
//   5. G2d (RP4): the CPU path, the workers and the GPU plan use segTilePlan(N, canonical tile, halo) whatever the target
//      budget; one-tile images = the single-tile forward, a conv-only graph tiled = untiled, bit for bit; the worker count
//      adapts, the tile never does; over the hard budget the run and the load are refused (R13m) before any tile runs;
//      tile_seam of c2-mix, canonical tiles against one large tile, is reported
//   6. R14 (RP9): deferred by parseSegModel, run in a segmentation worker by Load model with a progress line, dropped when a
//      newer action started; on this thread without workers and in analyze()
//   7. what the callers of the hard budget pass as worker copies
//   8. segInstanceNorm, segAdd, segMul, segAttn against naive loops written here (odd sizes, 1x1, a constant channel, partial
//      windows, logits far beyond exp's range); the attention scratch; the destination offset of a concat member
//   9. the workers = this thread bit for bit on every c2 fixture; the ping names a helper missing from the worker source;
//      the GPU runs models with instance_norm, add, mul and attn, and leaves an attn whose head dimension is above 128 to the
//      CPU (tests/gpu/test-segmodel-c2-gpu.mjs)
//  10. the compile rules of the five ops: each refusal by id, naming the op, next to a control that loads; the whole R11
//      text, which names the file's own contract and what that accepts for the tensor
//  11. several frames (design v3 §4.4, §4.5; RP3, RP7, RP8): c2-tattn against PyTorch for three availability cases, which frames
//      its output depends on, unavailable frames and slots never read, one frame = the T = 1 model bit for bit, the slots in
//      the buffer plan, clips in the workers, one image through segmentWithModelCore, on the GPU as well; the GPU leaves a tattn
//      whose head dimension is above 128, and a clip of more than 32 frames, to the CPU; a frame, or the one image, of another
//      length than the tile throws; Load model and analyze() say once that such a model runs with the current frame only
//  12. G2e: a model of 33.88 M parameters, above contract 1's cap, loads, self-tests and runs one tile; only with
//      WEBSMLM_C2_BIG=1 (some GB of memory), otherwise its command is printed
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { FIXTURES, C2_FIXTURES, C2_TEMPORAL, b64, gate2a, readSegModel, writeSegModel, cloneSegModel, oneFrameModel, splitKeyValueModel, asContract2, readLogLines } from '../lib/segmodel-fixture.mjs';

const fileA = readFileSync(FIXTURES.A.model), fileB = readFileSync(FIXTURES.B.model);
const A = readSegModel(fileA), B = readSegModel(fileB);
const HEADS = [{ name: 'foreground', from: 'head', channel: 0, act: 'sigmoid' }, { name: 'distance', from: 'head', channel: 1, act: 'sigmoid' }];
const json = v => JSON.stringify(v);

// A model with fixture A's header and the given graph (every tensor F32; head = the output conv and the OOD feature).
// weight(op, i): the i-th weight of a conv (biases 0). Self-test output defaults to sigmoid(0) = 0.5 (zero head weights).
// extra(t): more tensors, t(name, shape, values) making an F32 one. frames: input.frames.count (input: every frame, oldest first).
function synth(contract, { ops, weight = () => 0, D = 0, halo = 2 ** D, tile, W = 32, H = 32, input, output, windowPx, extra = () => [], frames = 1, feature = 'head' }) {
  const P = 2 ** D, m = contract === '2' ? asContract2(A, { canonicalTile: tile ?? Math.max(W, H, 2 * halo + P), halo }) : cloneSegModel(A), md = m.model;
  md.id = 'synth'; md.name = 'Synthetic';
  md.input.pad.multiple = P;
  if (frames > 1) md.input.frames = { count: frames, interval_s: { min: 1, max: 2 } };
  md.graph = { ops, outputs: HEADS };
  md.ood = { ...md.ood, feature, window_px: windowPx ?? Math.max(64, P), n_reference: 8 };
  const n = W * H, t = (name, shape, a) => ({ name, dtype: 'F32', shape, bytes: Buffer.from(Float32Array.from(a).buffer) });
  m.tensors = [
    ...ops.filter(o => o.op === 'conv2d').flatMap(o => [
      t(o.id + '.weight', [o.cout, o.cin, o.k, o.k], Array.from({ length: o.cout * o.cin * o.k * o.k }, (_, i) => weight(o, i))),
      t(o.id + '.bias', [o.cout], new Array(o.cout).fill(0))]),
    t('ood.mean', [2], [0, 0]), t('ood.std', [2], [1, 1]), t('ood.reference', [8, 2], new Array(16).fill(0)),
    t('selftest.input', [frames, 1, H, W], input ?? new Array(frames * n).fill(0)), t('selftest.output', [1, 2, H, W], output ?? new Array(2 * n).fill(0.5)),
    ...extra(t),
  ];
  return writeSegModel(m);
}
const conv = (id, from, cin, cout, act = 'none') => ({ id, op: 'conv2d', in: [from], cin, cout, k: 1, act });
// A chain of n 1x1 one-channel convs, then the head (n + 1 ops).
const chainOps = n => { const ops = []; for (let i = 0; i < n; i++) ops.push(conv('c' + i, i ? 'c' + (i - 1) : 'input', 1, 1)); ops.push(conv('head', 'c' + (n - 1), 1, 2)); return ops; };
// d max-pools then d nearest upsamples between a 1x1 conv and the head: level d, D = d.
const deepOps = d => {
  const ops = [conv('c0', 'input', 1, 1)]; let prev = 'c0';
  for (let l = 1; l <= d; l++) { ops.push({ id: 'p' + l, op: 'maxpool2d', in: [prev] }); prev = 'p' + l; }
  for (let l = d; l >= 1; l--) { ops.push({ id: 'u' + l, op: 'upsample2d', in: [prev], mode: 'nearest' }); prev = 'u' + l; }
  ops.push(conv('head', prev, 1, 2)); return ops;
};

const { browser, page } = await launchPage({ headless: true, http: true });   // Load model's worker self-test needs http
const results = [], failures = [];
let gpuSkip = null;
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const parse = (buf, opts = {}) => page.evaluate(async ({ b, opts }) => {
  try {
    const m = await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'v.safetensors', opts);
    return { ok: true, contract: m.contract, frames: m.frames, tiling: m.tiling, halo: m.compiled.halo, D: m.compiled.D, nOps: m.compiled.ops.length, maxDiff: m.selftest.maxDiff };
  } catch (e) { return { ok: false, code: e.refusal, msg: e.message }; }
}, { b: b64(buf), opts });
// a refusal: its segRefusal id and every given part of its text
const refused = (label, r, code, parts) => record(`${label}: refused ${code}${parts.length ? ' naming ' + parts.map(p => json(p)).join(', ') : ''}`,
  !r.ok && r.code === code && parts.every(p => r.msg.includes(p)), json(r));

try {
  // 1. Contract 2 = contract 1 on the old ops.
  const p1 = { A: await parse(fileA), B: await parse(fileB) };
  const c2 = {}, tiles = {};
  for (const [k, m, file] of [['A', A, fileA], ['B', B, fileB]]) {
    const P = 2 ** p1[k].D, halo = Math.ceil(p1[k].halo / P) * P;
    tiles[k] = k === 'A' ? 64 : 2 * halo + P;
    c2[k] = writeSegModel(asContract2(m, { canonicalTile: tiles[k], halo }));
    const same = await page.evaluate(async ({ b1, b2 }) => {
      const ld = b => parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'v.safetensors');
      const m1 = await ld(b1), m2 = await ld(b2), eq = (a, c) => a.length === c.length && a.every((v, i) => Object.is(v, c[i]));
      const rnd = mulberry32(7), W = 96, H = 80, img = Float32Array.from({ length: W * H }, () => 4 * rnd() - 2);
      const runs = [[m1.selftest.input, m1.selftest.W, m1.selftest.H], [img, W, H]].map(([x, w, h]) => {
        const r1 = segRunSync(segForwardTile(m1.compiled, m1.wts, x, w, h)), r2 = segRunSync(segForwardTile(m2.compiled, m2.wts, x, w, h));
        return eq(r1.out, r2.out) && eq(r1.feat, r2.feat);
      });
      const plan = c => JSON.stringify([c.loc, c.bufs, c.scratchSlots, c.D]);
      return { runs, plan: plan(m1.compiled) === plan(m2.compiled), wts: eq(m1.wts, m2.wts),
        c1: { contract: m1.contract, frames: m1.frames, tiling: m1.tiling }, c2: { contract: m2.contract, frames: m2.frames, tiling: m2.tiling, halo: m2.compiled.halo } };
    }, { b1: b64(file), b2: b64(c2[k]) }).catch(e => ({ err: e.message, runs: [] }));
    record(`fixture ${k} as contract 2 (canonical tile ${tiles[k]}, halo ${halo}): forward and feature map = the contract-1 file's bit for bit (self-test input, 96x80), same weights and buffer plan`,
      same.runs.length === 2 && same.runs.every(Boolean) && same.plan && same.wts, json(same));
    record(`fixture ${k}: model.contract, model.frames, model.tiling, compiled halo = the file's`,
      json(same.c1) === json({ contract: '1', frames: { count: 1, interval: null }, tiling: null })
      && json(same.c2) === json({ contract: '2', frames: { count: 1, interval: null }, tiling: { canonicalTile: tiles[k], halo }, halo }), json(same));
  }
  const conv2 = await page.evaluate(async ({ b }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'c2-conv.safetensors'), s = m.selftest;
    const r = segRunSync(segForwardTile(m.compiled, m.wts, s.input, s.W, s.H));
    let d = 0; for (let i = 0; i < r.out.length; i++) d = Math.max(d, Math.abs(r.out[i] - s.output[i]));
    return { d, n: r.out.length, want: s.output.length, tiling: m.tiling, halo: m.compiled.halo };
  }, { b: b64(readFileSync(C2_FIXTURES['c2-conv'].model)) }).catch(e => ({ err: e.message, d: NaN, tiling: {} }));
  record(`c2-conv: forward = its selftest.output within 1e-4 (max |Δ| ${conv2.d.toExponential(2)}), tiling ${json(conv2.tiling)}`,
    conv2.n === conv2.want && conv2.d <= 1e-4 && conv2.tiling.canonicalTile === 64 && conv2.halo === conv2.tiling.halo, json(conv2));
  // G2a: every fixture's outputs (all sigmoid) against the kit's PyTorch, as one tile.
  for (const [name, f] of Object.entries(C2_FIXTURES)) {
    const r = await page.evaluate(async b => {
      const m = await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'c2.safetensors'), s = m.selftest;
      const t = segRunSync(segForwardTile(m.compiled, m.wts, s.input, s.W, s.H));
      return { out: Array.from(t.out), want: Array.from(s.output), sigmoid: m.compiled.outputs.every(q => q.act === 'sigmoid'), r14: m.selftest.maxDiff };
    }, b64(readFileSync(f.model))).catch(e => ({ err: e.message, out: [], want: [] }));
    const g = r.err ? {} : gate2a(r.out, r.want, { sigmoid: true });
    record(`G2a: ${name} loads (R14) and its forward = PyTorch's selftest.output (max |Δ| ${g.max?.toExponential(2)} ≤ 1e-4, p99 ${g.p99?.toExponential(2)} ≤ 2e-5)`,
      g.pass === true && r.sigmoid && r.want.length > 0 && r.out.length === r.want.length && r.r14 === g.max, json({ err: r.err, ...g, r14: r.r14 }));
  }

  // 2. Header refusals. hA: fixture A's halo; P = 4.
  const hA = c2.A ? readSegModel(c2.A).model.tiling.halo : 0;
  const edit2 = fn => { const m = asContract2(A, { canonicalTile: 64, halo: hA }); fn(m); return writeSegModel(m); };
  const edit1 = fn => { const m = cloneSegModel(A); fn(m); return writeSegModel(m); };
  refused('contract "3"', await parse(edit2(m => { m.metadata.contract = '3'; })), 'R3', ['contract 1 and 2', 'contract 3']);
  refused('schema /1 in a contract-2 file', await parse(edit2(m => { m.model.schema = 'webSMLM-segmodel/1'; })), 'R6', ['(schema:', 'webSMLM-segmodel/2']);
  refused('schema /2 in a contract-1 file', await parse(edit2(m => { m.metadata.contract = '1'; })), 'R6', ['(schema:', 'webSMLM-segmodel/1']);
  refused('tiling missing', await parse(edit2(m => { delete m.model.tiling; })), 'R6', ['(tiling: is missing)']);
  refused('canonical_tile 66, not a multiple of 2^D = 4', await parse(edit2(m => { m.model.tiling.canonical_tile = 66; })), 'R6', ['tiling.canonical_tile', '66']);
  refused(`canonical_tile ${2 * hA} < 2·halo + 2^D`, await parse(edit2(m => { m.model.tiling.canonical_tile = 2 * hA; })), 'R6', ['tiling.canonical_tile', String(2 * hA), String(2 * hA + 4)]);
  refused(`halo ${hA + 1}, not a multiple of 2^D = 4`, await parse(edit2(m => { m.model.tiling.halo = hA + 1; m.model.tiling.canonical_tile = 128; })), 'R6', ['tiling.halo', String(hA + 1)]);
  // RP11: the self-test (A's: 32x32) runs as one tile on every device, so it must fit the canonical tile, in both directions
  const st11 = (tile, W, H) => synth('2', { ops: [conv('head', 'input', 1, 2)], tile, halo: 1, W, H });
  refused('a 32x32 self-test over a canonical tile of 24', await parse(edit2(m => { m.model.tiling = { canonical_tile: 24, halo: 8 }; })), 'R11', ['selftest.input', '[1,1,32,32]', 'canonical tile of 24 px']);
  refused('a self-test 64 px wide over a canonical tile of 32', await parse(st11(32, 64, 32)), 'R11', ['selftest.input', '[1,1,32,64]', 'canonical tile of 32 px']);
  refused('a self-test 64 px high over a canonical tile of 32', await parse(st11(32, 32, 64)), 'R11', ['selftest.input', '[1,1,64,32]', 'canonical tile of 32 px']);
  for (const [label, r] of [['32x32 at a canonical tile of 32', await parse(edit2(m => { m.model.tiling = { canonical_tile: 32, halo: 8 }; }))], ['64x32 at 64', await parse(st11(64, 64, 32))]])
    record(`a self-test that fits the canonical tile loads: ${label}`, r.ok, json(r));
  refused('unknown key in input.frames', await parse(edit2(m => { m.model.input.frames.fps = 10; })), 'R6', ['input.frames.fps', 'is not a contract-2 key']);
  refused('input.frames.interval_s with one frame', await parse(edit2(m => { m.model.input.frames.interval_s = { min: 1, max: 2 }; })), 'R6', ['input.frames.interval_s']);
  // two frames: the older one is a constant 9, so the self-test passes only when the last one is the current frame (RP3)
  const clip2 = (interval_s, fn = () => {}) => edit2(m => { const s = m.tensors.find(t => t.name === 'selftest.input'); m.model.input.frames = { count: 2, interval_s };
    s.shape = [2, 1, 32, 32]; s.bytes = Buffer.concat([Buffer.from(new Float32Array(1024).fill(9).buffer), s.bytes]); fn(m, s); });
  const iv = { min: 0.5, max: 60 }, two2 = await parse(clip2(iv));
  record('input.frames.count 2 with interval_s {min, max}: loads, model.frames = the file\'s', two2.ok && json(two2.frames) === json({ count: 2, interval: iv }), json(two2));
  refused('the same frames newest first', await parse(clip2(iv, (m, s) => { s.bytes = Buffer.concat([s.bytes.subarray(4096), s.bytes.subarray(0, 4096)]); })), 'R14', []);
  refused('input.frames.count 2 without interval_s', await parse(clip2(undefined)), 'R6', ['input.frames.interval_s', 'is missing']);
  refused('input.frames.count 2 with interval_s null', await parse(clip2(null)), 'R6', ['input.frames.interval_s']);
  refused('input.frames.count 0', await parse(edit2(m => { m.model.input.frames.count = 0; })), 'R6', ['input.frames.count']);
  refused('interval_s with min > max', await parse(clip2({ min: 3, max: 2 })), 'R6', ['input.frames.interval_s', 'min']);
  refused('interval_s with min 0', await parse(clip2({ min: 0, max: 2 })), 'R6', ['input.frames.interval_s.min']);
  refused('interval_s without max', await parse(clip2({ min: 1 })), 'R6', ['input.frames.interval_s.max', 'is missing']);
  refused('interval_s with an unknown key', await parse(clip2({ ...iv, fps: 1 })), 'R6', ['input.frames.interval_s.fps', 'is not a contract-2 key']);
  const one1 = m => { const s = m.tensors.find(t => t.name === 'selftest.input'); s.shape = [1, 1, 32, 32]; s.bytes = s.bytes.subarray(4096); };
  refused('two frames with a self-test of one', await parse(clip2(iv, one1)), 'R11', ['selftest.input', '[1,1,32,32]', '[2, 1, h, w]']);
  refused('contract 1 with input.frames', await parse(edit1(m => { m.model.input.frames = { count: 1, interval_s: null }; })), 'R6', ['input.frames', 'is not a contract-1 key']);
  refused('contract 1 with an op scope', await parse(edit1(m => { m.model.graph.ops[0].scope = 'frame'; })), 'R8', ['enc0.conv0', 'scope']);
  refused('contract-2 op "bogus"', await parse(edit2(m => { m.model.graph.ops[3].op = 'bogus'; })), 'R7', ['"bogus"', 'enc1.conv0']);
  refused('contract-2 op scope "later"', await parse(edit2(m => { m.model.graph.ops[0].scope = 'later'; })), 'R6', ['graph.ops[0].scope']);
  const scoped = await parse(edit2(m => { m.model.graph.ops[0].scope = 'frame'; m.model.graph.ops[1].scope = 'clip'; }));
  record('contract 2: op scope frame and clip load', scoped.ok, json(scoped));

  // 3. Caps of contract 1 only.
  const n = 32 * 32, rnd = (s => () => (s = (s * 1103515245 + 12345) >>> 0) / 4294967296)(11);
  const x = Array.from({ length: n }, () => Math.fround(8 * rnd() - 4)), sig = x.map(v => Math.fround(1 / (1 + Math.exp(-v))));
  const chain = c => synth(c, { ops: chainOps(299), weight: () => 1, input: x, output: [...sig, ...sig] });
  const ch2 = await page.evaluate(async ({ b }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'v.safetensors'), s = m.selftest;
    const r = segRunSync(segForwardTile(m.compiled, m.wts, s.input, s.W, s.H));
    let d = 0; for (let i = 0; i < s.W * s.H; i++) d = Math.max(d, Math.abs(r.out[i] - 1 / (1 + Math.exp(-s.input[i]))));
    return { nOps: m.compiled.ops.length, d };
  }, { b: b64(chain('2')) }).catch(e => ({ err: e.message }));
  record(`300 ops, contract 2: loads, foreground = sigmoid(input) within 1e-6 (max |Δ| ${ch2.d?.toExponential(2)})`, ch2.nOps === 300 && ch2.d <= 1e-6, json(ch2));
  refused('300 ops, contract 1', await parse(chain('1')), 'R6', ['graph.ops', '1–256 ops']);
  const mp2 = await parse(c2.A, { maxParams: 100 });
  record('contract 2 with maxParams 100: loads (no R13)', mp2.ok, json(mp2));
  refused('contract 1 with maxParams 100', await parse(fileA, { maxParams: 100 }), 'R13', ['0.01 M parameters']);
  const wide = c => synth(c, { ops: [conv('wide', 'input', 1, 5000, 'relu'), conv('head', 'wide', 5000, 2)] });
  const w2 = await parse(wide('2'));
  record('a conv with cout 5000, contract 2: loads', w2.ok, json(w2));
  refused('a conv with cout 5000, contract 1', await parse(wide('1')), 'R8', ['wide', 'cout=5000']);
  const l8 = await parse(synth('2', { ops: deepOps(8), D: 8, W: 256, H: 256 }));
  record('level 8, contract 2: loads (D 8)', l8.ok && l8.D === 8, json(l8));
  refused('level 8, contract 1', await parse(synth('1', { ops: deepOps(8), D: 8, W: 256, H: 256 })), 'R9', ['level above 6']);
  refused('level 17, contract 2', await parse(synth('2', { ops: deepOps(17), D: 17, windowPx: 1024 })), 'R9', ['p17', 'level 17', 'at most 16']);
  const big = await page.evaluate(() => {
    const N = 20000, ops = [], tensors = {}, one = (id, cout, w) => { tensors[id + '.weight'] = { data: new Float32Array(cout).fill(w), shape: [cout, 1, 1, 1] }; tensors[id + '.bias'] = { data: new Float32Array(cout), shape: [cout] }; };
    for (let i = 0; i < N - 1; i++) { ops.push({ id: 'c' + i, op: 'conv2d', in: [i ? 'c' + (i - 1) : 'input'], cin: 1, cout: 1, k: 1, act: 'none' }); one('c' + i, 1, 1); }
    ops.push({ id: 'head', op: 'conv2d', in: ['c' + (N - 2)], cin: 1, cout: 2, k: 1, act: 'none' }); one('head', 2, 0);
    const desc = { input: { channels: 1, pad: { multiple: 1 } }, ood: { feature: 'head', window_px: 64 }, tiling: { canonical_tile: 64, halo: 1 },
      graph: { ops, outputs: [{ name: 'foreground', from: 'head', channel: 0, act: 'sigmoid' }, { name: 'distance', from: 'head', channel: 1, act: 'sigmoid' }] } };
    const t = performance.now();
    try { const c = segCompileGraph(desc, tensors, '2'); return { ms: performance.now() - t, nOps: c.ops.length, slots: c.scratchSlots, halo: c.halo }; }
    catch (e) { return { ms: performance.now() - t, err: e.message }; }
  });
  record(`a 20,000-op chain compiles as contract 2 in < 2 s (${big.ms?.toFixed(0)} ms, ${big.slots} scratch slots)`, big.nOps === 20000 && big.ms < 2000 && big.slots === 2 && big.halo === 1, json(big));
  const fs2 = await parse(c2.A, { maxFileBytes: 1000 });
  record('contract 2 over maxFileBytes: no R0', fs2.ok, json(fs2));
  refused('contract 1 over maxFileBytes', await parse(fileA, { maxFileBytes: 1000 }), 'R0', ['over the 256 MB limit']);
  // Load model: a file over the contract-1 cap (its size reported as 300 MiB) is read only when its header says contract 2.
  const lm = await page.evaluate(async ({ b1, b2 }) => {
    const big = (b, name) => { const f = new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name); Object.defineProperty(f, 'size', { value: 300 * 1048576 }); return f; };
    const m2 = await loadSegModel(big(b2, 'big2.safetensors')), m1 = await loadSegModel(big(b1, 'big1.safetensors'));
    return { c2: m2 ? m2.contract : null, c1: m1, contracts: [await segFileContract(big(b1, 'x')), await segFileContract(big(b2, 'y')), await segFileContract(new File([new Uint8Array(64)], 'z'))] };
  }, { b1: b64(fileA), b2: b64(c2.A) }).catch(e => ({ err: e.message }));
  const r0Line = (await readLogLines(page)).find(l => l.startsWith('!!! Load model: big1.safetensors '));
  record('Load model, 300 MiB: the contract-2 file loads, the contract-1 file is refused (R0) unread', lm.c2 === '2' && lm.c1 === null
    && !!r0Line && r0Line.includes('300 MB') && r0Line.includes('over the 256 MB limit'), json({ lm, r0Line }));
  record('segFileContract: the header\'s contract, null for a non-model', json(lm.contracts) === json(['1', '2', null]), json(lm.contracts));

  // 4. G2c: an unknown op throws, naming it, wherever ops are walked.
  const g = await page.evaluate(async ({ b }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'a.safetensors'), s = m.selftest;
    const c = { ...m.compiled, ops: m.compiled.ops.map(o => ({ ...o })) };
    c.ops[3].op = 'bogus';
    const msg = f => { try { f(); return null; } catch (e) { return e instanceof Error ? e.message : 'not an Error: ' + e; } };
    const out = { halo: msg(() => segTileHalo(c)), forward: msg(() => segRunSync(segForwardTile(c, m.wts, s.input, s.W, s.H))) };
    const engine = await getGpuEngine();
    if (!engine || !engine.available) return { ...out, gpu: null, why: (engine && engine.reason) || 'no WebGPU adapter or device' };
    const E = Math.max(s.W, s.H), [TX, TY] = engine.wg2D, pipes = await segGpuPipelines(engine, TX, TY), cache = segGpuCacheFor(engine, m, E);
    try {
      out.encode = msg(() => segGpuEncodeTile(engine, cache, pipes, c, s.input, s.W, s.H, TX, TY, 0));
      out.cache = msg(() => segGpuCacheFor(engine, { ...m, key: 'bogus', compiled: c }, E));
    } finally { destroySegGpuCache(); }
    return { ...out, gpu: true };
  }, { b: b64(fileA) }).catch(e => ({ err: e.message, gpu: true }));
  record('G2c: segTileHalo (contract-1 walk) throws naming the op', /bogus/.test(g.halo || ''), json(g));
  record('G2c: segForwardTile throws naming the op', /bogus/.test(g.forward || ''), json(g));
  if (g.gpu) record('G2c: segGpuCacheFor and segGpuEncodeTile throw naming the op', /bogus/.test(g.encode || '') && /bogus/.test(g.cache || ''), json(g));
  else {
    gpuSkip = `${g.why}; use a machine with WebGPU, set WEBSMLM_TEST_WEBGPU=swiftshader (software WebGPU), or on headless Linux WEBSMLM_BROWSER_ARGS="--enable-unsafe-webgpu --enable-features=Vulkan"`;
    results.push({ id: 'G2c: segGpuCacheFor and segGpuEncodeTile throw naming the op', skipped: true, detail: gpuSkip });
    console.log(`  SKIP G2c GPU row NOT checked: ${gpuSkip}`);
  }

  // 5. G2d. Page helpers: __ld parses a file; __eq compares bit for bit; __spy(name, fn) wraps a top-level function while
  // body() runs; __heap(mem, body) runs body with performance.memory replaced (undefined = a browser without it).
  const cc = b64(readFileSync(C2_FIXTURES['c2-conv'].model));
  await page.evaluate(cc => {
    window.__cc = cc;
    window.__file = (b, name) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__ld = (b, opts) => parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'c2.safetensors', opts);
    window.__eq = (a, c) => a.length === c.length && a.every((v, i) => Object.is(v, c[i]));
    window.__spy = async (name, wrap, body) => { const orig = window[name]; window[name] = wrap(orig); try { return await body(); } finally { window[name] = orig; } };
    window.__heap = async (mem, body) => { Object.defineProperty(performance, 'memory', { value: mem, configurable: true }); try { return await body(); } finally { delete performance.memory; } };
    window.__err = p => p.then(() => null, e => e.message);
  }, cc);
  const plan = await page.evaluate(async () => {
    for (const loaded of segModels.values()) await loaded.gpuSelfTest;      // Load model starts it in the background, and it plans tiles too
    const m = await __ld(__cc), c = m.compiled, { canonicalTile: E, halo: h } = m.tiling, P = 1 << c.D, MiB = 1048576, js = JSON.stringify;
    const origPlan = segTilePlan, engine = await getGpuEngine(), gpu = !!(engine && engine.available);
    const limits = { maxStorageBufferBindingSize: 128 * MiB, maxBufferSize: 256 * MiB }, out = { gpu, why: engine && engine.reason, E, h, rows: [] };
    for (const N of [100, 512, 513, 1100]) {
      const Wp = Math.ceil(N / P) * P, Hp = Math.ceil(100 / P) * P, want = { [Wp]: js(origPlan(Wp, E, h)), [Hp]: js(origPlan(Hp, E, h)) };
      const rects = js(origPlan(Hp, E, h).flatMap(ry => origPlan(Wp, E, h).map(rx => [rx.x0, rx.x1, ry.x0, ry.x1].join())).sort());
      // each pixel holds its own index, so a tile's first value and size say which rectangle of the image it is
      const input = Float32Array.from({ length: Wp * Hp }, (_, i) => i), rect = (t, EW, EH) => { const x = t[0] % Wp, y = (t[0] - x) / Wp; return [x, x + EW, y, y + EH].join(); };
      const planned = [], notePlans = f => (...a) => { const r = f(...a); planned.push([a[0], js(r)]); return r; };
      const plansOk = () => planned.length > 0 && planned.every(([n, p]) => p === want[n]);
      for (const MB of [16, 64, 192]) {
        const given = []; planned.length = 0;
        const r = await __spy('segTilePlan', notePlans, () => __spy('dispatchSegWorker', f => (wk, p, tr) => { if (p.segTile) given.push(rect(p.tile, p.EW, p.EH)); return f(wk, p, tr); },
          () => segForwardCpu(m, input, Wp, Hp, { arenaBytes: MB * MiB })));
        out.rows.push({ N, MB, path: r.path, cpu: plansOk(), worker: js(given.sort()) === rects, tiles: r.tiles });
      }
      const Eg = segGpuPlan({ limits }, m, Wp, Hp), row = { N, gpuPlan: !!Eg && [Wp, Hp].every(n => js(origPlan(n, Eg, h)) === want[n] && js(segCanonicalPlan(c, n)) === want[n]) };
      if (gpu) {
        const given = []; planned.length = 0;
        await __spy('segTilePlan', notePlans, () => __spy('segGpuEncodeTile', f => (...a) => { given.push(rect(a[4], a[5], a[6])); return f(...a); }, () => segForwardGpu(engine, m, input, Wp, Hp)));
        row.gpuRun = plansOk() && js(given.sort()) === rects;
      }
      out.rows.push(row);
    }
    return out;
  }).catch(e => ({ err: e.message, rows: [] }));
  const cpuRows = plan.rows.filter(r => r.MB), gpuRows = plan.rows.filter(r => !r.MB);
  record('G2d: the CPU path plans segTilePlan(N, E, h) for 100, 512, 513, 1100 px at 16, 64 and 192 MiB target budgets', cpuRows.length === 12 && cpuRows.every(r => r.cpu), json(plan));
  record('G2d: the workers are given exactly those tiles', cpuRows.length === 12 && cpuRows.every(r => r.path === 'cpu-workers' && r.worker), json(plan));
  record('G2d: segGpuPlan and segCanonicalPlan give the same plan', gpuRows.length === 4 && gpuRows.every(r => r.gpuPlan), json(plan));
  if (plan.gpu || plan.err) record('G2d: a GPU run submits exactly those tiles', gpuRows.length === 4 && gpuRows.every(r => r.gpuRun), json(plan));
  else {
    gpuSkip = gpuSkip || plan.why || 'no WebGPU adapter or device';
    results.push({ id: 'G2d: a GPU run submits exactly those tiles', skipped: true, detail: gpuSkip });
    console.log(`  SKIP G2d GPU run NOT checked: ${gpuSkip}`);
  }

  const exact = await page.evaluate(async () => {
    const m = await __ld(__cc), c = m.compiled, rnd = mulberry32(5), pool = await getSegWorkerPool(), before = pool && pool.tilesRun;
    const run = async (W, H) => {
      const x = Float32Array.from({ length: W * H }, () => 4 * rnd() - 2), one = segRunSync(segForwardTile(c, m.wts, x, W, H)), r = await segForwardCpu(m, x, W, H);
      return { tiles: r.tiles, path: r.path, maps: __eq(r.maps, one.out), feat: __eq(r.feat, one.feat) };
    };
    const r = { full: await run(64, 64), small: await run(48, 40), tiled: await run(104, 104) };
    return { ...r, before, after: pool && pool.tilesRun };
  }).catch(e => ({ err: e.message }));
  record('an image of one canonical tile or less (64x64, 48x40): one tile, the single-tile forward bit for bit',
    [exact.full, exact.small].every(r => r && r.tiles === 1 && r.maps && r.feat), json(exact));
  record('c2-conv, 100 px (padded to 104) in canonical tiles with the halo = the single-tile forward of the whole image bit for bit',
    !!exact.tiled && exact.tiled.tiles > 1 && exact.tiled.maps && exact.tiled.feat, json(exact));
  record(`a contract-2 run uses the worker pool: tilesRun ${exact.before} -> ${exact.after}`,
    Number.isInteger(exact.before) && exact.after > 0 && exact.after - exact.before === exact.full.tiles + exact.small.tiles + exact.tiled.tiles, json(exact));
  // tile_seam (design v3 §4.1): the mean |Δ| of the maps, canonical tiles against one tile that holds the image. A number to
  // report, not to judge: these weights are random. noise: every tile has the same statistics; halves: a dark and a bright half.
  const seam = await page.evaluate(async b => {
    const m = await __ld(b), c = m.compiled, W = 160, H = 128, n = W * H, E = c.tiling.canonicalTile, rnd = mulberry32(9), out = { E, halo: c.halo };
    for (const [name, px] of [['noise', () => 4 * rnd() - 2], ['halves', i => (i % W < W / 2 ? -1 : 1.5) + 0.5 * rnd()]]) {
      const x = Float32Array.from({ length: n }, (_, i) => px(i)), run = canonicalTile => segForwardTiled({ ...c, tiling: { canonicalTile, halo: c.halo } }, x, W, H, 0, (t, EW, EH) => segRunSync(segForwardTile(c, m.wts, t, EW, EH)));
      const a = await run(E), one = await run(Math.max(W, H)), d = k => { let s = 0, max = 0; for (let i = k * n; i < (k + 1) * n; i++) { const v = Math.abs(a.maps[i] - one.maps[i]); s += v; max = Math.max(max, v); } return { mean: s / n, max }; };
      out[name] = { tiles: [a.tiles, one.tiles], fg: d(0), dist: d(1) };
    }
    return out;
  }, b64(readFileSync(C2_FIXTURES['c2-mix'].model))).catch(e => ({ err: e.message }));
  for (const name of ['noise', 'halves']) {
    const s = seam[name] || {}, f = v => (v ? `${v.mean.toExponential(2)} (max ${v.max.toExponential(2)})` : '?');
    record(`G2d: tile_seam of c2-mix, 160x128 ${name}, ${s.tiles?.[0]} tiles of ${seam.E} px (halo ${seam.halo}) against one: mean |Δ| foreground ${f(s.fg)}, distance ${f(s.dist)}`,
      !!s.tiles && s.tiles[0] > 1 && s.tiles[1] === 1 && [s.fg, s.dist].every(v => Number.isFinite(v.mean) && v.mean > 0 && v.max <= 1), json(seam));
  }

  // Budgets. The heap is faked where a number matters: 1000 MiB limit, 300 MiB used (typed arrays included, so the resident
  // bytes are part of it and are not subtracted twice).
  const bud = await page.evaluate(async () => {
    const MiB = 1048576, GiB = 1024 * MiB, m = await __ld(__cc), c = m.compiled, a = segArenaBytes(c, 64, 64, true), pick = (...x) => segPickWorkers(c, 1104, 104, ...x);
    const mem = { jsHeapSizeLimit: 1000 * MiB, usedJSHeapSize: 300 * MiB };
    const big = { ...c, tiling: { canonicalTile: 8192, halo: c.halo } }, lim = { maxStorageBufferBindingSize: 128 * MiB, maxBufferSize: 256 * MiB };
    return {
      absent: await __heap(undefined, () => [segFreeHeapBytes(), segCpuHardBudget(0), segCpuHardBudget(10 * MiB, 1) / MiB]),
      heap: await __heap(mem, () => [segFreeHeapBytes(), segCpuHardBudget(100 * MiB), segCpuHardBudget(600 * MiB), segCpuHardBudget(0, 0.25), segCpuHardBudget(0, 4)].map(v => Math.round(v / MiB))),
      // [used heap (null: not reported), resident, worker copies] in MiB under a 3354 MiB budget
      copies: await Promise.all([[2300, 2500, 1200], [1000, 1600, 1200], [100, 1600, 1200], [null, 1600, 1200]].map(([used, R, W]) =>
        __heap(used === null ? undefined : { jsHeapSizeLimit: 4192 * MiB, usedJSHeapSize: used * MiB }, () => Math.round(segCpuHardBudget(R * MiB, 3354 / 1024, W * MiB) / MiB)))),
      copiesRun: await __heap({ jsHeapSizeLimit: 4192 * MiB, usedJSHeapSize: 2300 * MiB }, () => __err(segForwardCpu(m, new Float32Array(64 * 64), 64, 64, { memBudgetGB: 3354 / 1024, residentBytes: 2500 * MiB, workerCopies: 1200 * MiB }))),
      picks: { all: pick(4, a, () => Infinity), hard: pick(4, a, n => 2.5 * a / n), one: pick(4, a, n => a / n), none: pick(4, a, n => 0.99 * a / n),
        target: pick(4, a / 2, () => Infinity), overTarget: pick(4, a / 100, () => Infinity), whole: segPickWorkers(c, 48, 40, 4, a, () => Infinity) },
      gpu: { hard: SEG_GPU_HARD_ARENA_BYTES === GiB, target: segGpuPlan({ limits: lim }, m, 1104, 104, { arenaBytes: 1024 }), binding: segGpuPlan({ limits: lim }, m, 1104, 104, { limitsOverride: { maxStorageBufferBindingSize: 1024 } }),
        arena: segArenaBytes(big, 8192, 8192, false) > GiB && segGpuPlan({ limits: { maxStorageBufferBindingSize: 64 * GiB, maxBufferSize: 64 * GiB } }, { ...m, compiled: big }, 8192, 8192) },
    };
  }).catch(e => ({ err: e.message, picks: {}, gpu: {} }));
  // null in the JSON is Infinity
  record('segFreeHeapBytes and segCpuHardBudget without performance.memory: Infinity; a set budget less the resident bytes',
    json(bud.absent) === json([Infinity, Infinity, 1014]) && bud.absent[0] === Infinity, json(bud));
  record('with it and no worker copies: the budget (800 MiB of a 1000 MiB heap limit, or as set) less max(used heap, resident), never below 0',
    json(bud.heap) === json([500, 500, 200, 0, 3796]), json(bud));
  record('worker copies: budget - max(used heap, resident - copies) - copies; 1000 MB movie + 1000 MB locs + 300 MB model in 4 workers leaves 0; no heap reading: budget - resident',
    json(bud.copies) === json([0, 1154, 1754, 1754]), json(bud));
  record('segForwardCpu refuses that example (hard limit 0 MB)', /the hard limit here is 0 MB/.test(bud.copiesRun || ''), json(bud));
  const pk = bud.picks, isPick = (p, n) => !!p && p.n === n && p.E === 64;
  record('segPickWorkers, contract 2: the tile stays 64 px while the worker count follows the hard budget (4, 2, 1), and none when one tile is over it',
    isPick(pk.all, 4) && isPick(pk.hard, 2) && isPick(pk.one, 1) && pk.none === null, json(bud));
  record('a tile over the target budget still runs, with fewer workers (2 at half the arena, 1 at a hundredth); never more workers than tiles',
    isPick(pk.target, 2) && isPick(pk.overTarget, 1) && !!pk.whole && pk.whole.n === 1, json(bud));
  record('segGpuPlan, contract 2: 1 GiB hard budget, the target budget does not shrink the tile; null over one binding or over 1 GiB',
    bud.gpu.hard && bud.gpu.target === 64 && bud.gpu.binding === null && bud.gpu.arena === null, json(bud));

  const file512 = b64(writeSegModel(asContract2(A, { canonicalTile: 512, halo: hA })));
  const mem = await page.evaluate(async b => {
    const m = await __ld(b), c = m.compiled, W = 1100, H = 512, x = new Float32Array(W * H), need = segArenaBytes(c, 512, 512, true), pool = await getSegWorkerPool();
    const planOf = () => JSON.stringify([segCanonicalPlan(c, W), segCanonicalPlan(c, H)]), p0 = planOf(), out = { need, needText: fmtBytes(need), plan: p0 === JSON.stringify([segTilePlan(W, 512, c.halo), segTilePlan(H, 512, c.halo)]) };
    const refuse = async memBudgetGB => {
      let tiles = 0; const t0 = pool ? pool.tilesRun : 0, count = f => (...a) => { tiles++; return f(...a); };
      const err = await __spy('dispatchSegWorker', count, () => __spy('segForwardTile', count, () => __err(segForwardCpu(m, x, W, H, { memBudgetGB }))));
      return { err, tiles: tiles + (pool ? pool.tilesRun : 0) - t0, limit: fmtBytes(segCpuHardBudget(0, memBudgetGB)), samePlan: planOf() === p0 };
    };
    out.real = await refuse(0.001);
    out.half = await __heap(undefined, () => refuse(need / 2 / 2 ** 30));
    out.fits = await __heap(undefined, () => segForwardCpu(m, x, W, H, { memBudgetGB: 1.01 * need / 2 ** 30, arenaBytes: 1024 }).then(r => r.tiles));
    // an image smaller than the tile allocates its own size only, so the same budget holds it
    out.small = await __heap(undefined, () => segForwardCpu(m, x.subarray(0, 64 * 64), 64, 64, { memBudgetGB: need / 2 / 2 ** 30 }).then(r => r.tiles));
    const n0 = segModels.size, n1 = logHistory.length;
    out.loadLimit = fmtBytes(segCpuHardBudget((stack && stack.residentBytes || 0) + segModelsResidentBytes(), 0.001, segWorkerCopyBytes()));
    $('memBudgetGB').value = '0.001'; try { out.load = await loadSegModel(__file(b, 'big-tile.safetensors')); } finally { $('memBudgetGB').value = ''; }
    out.loadLines = logHistory.slice(n1).filter(e => e.type === 'log').map(e => e.text).filter(t => t.startsWith('!!!')); out.added = segModels.size - n0;
    return out;
  }, file512).catch(e => ({ err: e.message }));
  const says = (r, t, limit) => t.includes('the canonical tile of 512 px needs ' + r.needText + ' of working memory; the hard limit here is ' + limit);
  for (const [k, label] of [['real', 'memBudgetGB 0.001'], ['half', 'a budget of half the arena, no heap report']]) {
    const r = mem[k] || {};
    record(`${label}: segForwardCpu refuses, naming both numbers (${mem.needText}, ${r.limit}); no tile runs and the plan is the same`,
      typeof r.err === 'string' && r.err.startsWith('!!! Segmentation model: ') && says(mem, r.err, r.limit) && r.tiles === 0 && r.samePlan && mem.plan, json(mem));
  }
  record('a hard budget just over the arena runs in canonical tiles (3) under a 1 KiB target; an image below the tile needs only its own size', mem.fits === 3 && mem.small === 1, json(mem));
  record('Load model refuses the same file (R13m) with the same text and adds nothing', mem.load === null && mem.added === 0 && !!mem.loadLines && mem.loadLines.length === 1
    && mem.loadLines[0].startsWith('!!! Load model: big-tile.safetensors: ') && says(mem, mem.loadLines[0], mem.loadLimit), json(mem));
  refused('cpuHardBudget 1 MiB', await parse(Buffer.from(file512, 'base64'), { cpuHardBudget: 1048576 }), 'R13m', ['the canonical tile of 512 px', 'the hard limit here is 1 MB']);
  const tgt = await parse(Buffer.from(file512, 'base64'), { cpuArenaBudget: 1024 });
  record('the target budget (cpuArenaBudget) does not refuse a contract-2 file', tgt.ok, json(tgt));

  // 6. R14.
  const badOut = readSegModel(readFileSync(C2_FIXTURES['c2-conv'].model)), so = badOut.tensors.find(t => t.name === 'selftest.output');
  so.bytes = Buffer.from(new Float32Array(so.bytes.length / 4).buffer);
  const st = await page.evaluate(async ({ bad, a1 }) => {
    const out = {}, texts = n => logHistory.slice(n).filter(e => e.type === 'log').map(e => e.text);
    const fwd = async body => { let n = 0; const r = await __spy('segForwardTile', f => (...a) => { n++; return f(...a); }, body); return { r, n }; };
    const brief = m => m && { pending: m.selfTest && m.selfTest.pending, feat: !!m.selftest.feat, maxDiff: m.selftest.maxDiff, key: m.key };
    segModels.clear(); syncSegMethodOptions();
    const d = await fwd(() => __ld(__cc, { deferSelfTest: true })), d1 = await fwd(() => __ld(a1, { deferSelfTest: true }));
    out.defer = { ...brief(d.r), forwards: d.n }; out.defer1 = { ...brief(d1.r), forwards: d1.n };
    const load = async (b, name) => { const n = logHistory.length, f = await fwd(() => loadSegModel(__file(b, name))); return { m: brief(f.r), forwards: f.n, size: segModels.size, has: segModels.has(d.r.key), lines: texts(n) }; };
    // a newer action while the worker runs the test
    out.stale = await __spy('segWorkerSelfTest', orig => pool => { const f = orig(pool); return f && ((...a) => { const p = f(...a); newEpoch(); return p; }); }, () => load(__cc, 'stale.safetensors'));
    out.bad = await load(bad, 'bad.safetensors');
    out.ok = await load(__cc, 'ok.safetensors');
    segModels.clear(); syncSegMethodOptions();
    const keep = _segPool; _segPool = null;
    try {
      let ops = 0;
      const bumpAtOp2 = f => function* (...a) { for (const g = f(...a); ;) { const r = g.next(); if (r.done) return r.value; if (++ops === 2) newEpoch(); yield r.value; } };
      out.staleMain = await __spy('segForwardTile', bumpAtOp2, () => load(__cc, 'stale-main.safetensors')); out.staleMain.ops = ops;
      out.main = await load(__cc, 'main.safetensors');
    } finally { _segPool = keep; }
    segModels.clear(); syncSegMethodOptions();
    return out;
  }, { bad: b64(writeSegModel(badOut)), a1: b64(fileA) }).catch(e => ({ err: e.message }));
  const checking = r => r.lines.findIndex(l => l.startsWith('Checking model ')), loaded = r => r.lines.findIndex(l => l.startsWith('Segmentation model loaded: '));
  const ok6 = (id, fn) => { let ok = false; try { ok = !st.err && !!fn(); } catch { /* a missing part fails the row */ } record(id, ok, json(st)); };
  ok6('parseSegModel with deferSelfTest: contract 2 returns selfTest.pending without a forward pass; contract 1 runs its self-test as before',
    () => st.defer.pending === true && !st.defer.feat && st.defer.forwards === 0 && st.defer1.pending === undefined && st.defer1.feat && st.defer1.forwards === 1);
  ok6('Load model, contract 2: the self-test passes in a worker (no forward pass on this thread), after a "Checking model" line; the model is registered',
    () => st.ok.m.pending === false && st.ok.m.feat && st.ok.m.maxDiff <= 1e-4 && st.ok.forwards === 0 && st.ok.has && checking(st.ok) >= 0 && checking(st.ok) < loaded(st.ok));
  ok6('a newer action during the self-test: the model is dropped (no registry entry), and the log says so',
    () => st.stale.m === null && st.stale.size === 0 && loaded(st.stale) < 0 && checking(st.stale) >= 0 && st.stale.lines.some(l => l.startsWith('!!! Load model: stale.safetensors ')));
  ok6('a failed self-test is refused as R14 and nothing is registered',
    () => st.bad.m === null && st.bad.size === 0 && st.bad.lines.some(l => l.startsWith('!!! Load model: bad.safetensors failed its self-test on the CPU')));
  ok6('without workers the self-test runs on this thread, and a newer action stops it before its last op',
    () => st.main.m.pending === false && st.main.m.feat && st.main.forwards === 1 && st.main.has && st.staleMain.m === null && st.staleMain.size === 0 && st.staleMain.ops === 2);

  const px = Uint16Array.from({ length: 48 * 40 }, (_, i) => 100 + (i * 7919) % 400), tif = b64(Buffer.from(encodeMultiFrameTiff16([px], 48, 40)));
  const hl = await page.evaluate(async t => {
    let n = 0; const lines = [];
    const r = await __spy('segForwardTile', f => (...a) => { n++; return f(...a); }, () => window.webSMLM.analyze({ file: __file(t, 'movie.tif'), segmentationModel: __file(__cc, 'c2-conv.safetensors'),
      segmentationSource: __file(t, 'source.tif'), pxnm: 100, useGpu: false, onLog: s => lines.push(s) }));
    return { forwards: n, path: r.segmentation.path, w: r.segmentation.w, registry: segModels.size };
  }, tif).catch(e => ({ err: e.message }));
  record('analyze() with a contract-2 model: the self-test runs on this thread (one forward pass), the network in the workers', hl.forwards === 1 && hl.path === 'cpu-workers' && hl.w === 48 && hl.registry === 0, json(hl));

  // 7. What the four callers of the hard budget pass as worker copies: the selected model's (Load model, the one-shot run on
  // one-frame data, the live run on a movie); in analyze() the selected model's at load, then its own model's for the run,
  // which is not in the registry, so the run's resident bytes trade one for the other.
  const tif2 = b64(Buffer.from(encodeMultiFrameTiff16([px, px], 48, 40)));
  const cp = await page.evaluate(async ({ t1, t2, a2 }) => {
    const calls = [], n = (await getSegWorkerPool()).length, out = { n };
    const until = async (what, f) => { for (let i = 0; i < 200; i++) { if (f()) return; await new Promise(r => setTimeout(r, 50)); } throw new Error('timeout: ' + what); };
    const from = async body => { const k = calls.length; await body(); await until('a hard-budget call', () => calls.length > k); return calls.slice(k); };
    const set = (id, on) => { $(id).checked = on; $(id).dispatchEvent(new Event('change')); };
    set('useGpu', false);
    const first = await loadSegModel(__file(__cc, 'c2-conv.safetensors')); out.first = first.bytes * n;
    await __spy('segCpuHardBudget', f => (resident, gb, copies) => { calls.push([resident, copies]); return f(resident, gb, copies); }, async () => {
      out.load = await from(() => loadSegModel(__file(a2, 'a2.safetensors')));
      out.second = segSelectedModel().bytes * n;
      out.oneShot = await from(async () => { await loadFiles([__file(t1, 'one.tif')]); set('applySegmentation', true); await until('the mask', () => segmentedImageLabels?.source === 'model' && !segPending); });
      set('applySegmentation', false); await loadFiles([__file(t2, 'two.tif')]);
      out.live = await from(() => { set('segLiveEnabled', true); set('applySegmentation', true); });
      out.liveOn = segLiveOn(); set('applySegmentation', false); await until('the live run to end', () => segLive.running === 0);
      out.analyze = await from(() => window.webSMLM.analyze({ file: __file(t1, 'movie.tif'), segmentationModel: __file(__cc, 'c2-conv.safetensors'), segmentationSource: __file(t1, 'source.tif'), pxnm: 100, useGpu: false, onLog: () => {} }));
    });
    return out;
  }, { t1: tif, t2: tif2, a2: b64(c2.A) }).catch(e => ({ err: e.message }));
  const passes = (list, copies) => Array.isArray(list) && list.length > 0 && list.every(([R, W]) => W === copies && R >= W);
  record(`Load model, the one-shot run and the live run pass the selected model's ${cp.n} worker copies, which are part of their resident bytes`,
    cp.first > 0 && cp.second > 0 && cp.first !== cp.second && cp.liveOn === true && passes(cp.load, cp.first) && passes(cp.oneShot, cp.second) && passes(cp.live, cp.second), json(cp));
  record('analyze(): the selected model\'s copies at load, its own model\'s for the run, exchanged in the resident bytes',
    !!cp.analyze && cp.analyze.length === 2 && cp.analyze[0][1] === cp.second && cp.analyze[1][1] === cp.first && cp.analyze[1][0] === cp.analyze[0][0] - cp.second + cp.first, json(cp));

  // 8. The new kernels against naive loops that share no code with them (tools/segmodel/tests/test_ops.py's oracles). Every
  // call reads at offset 3 and writes at offset 5 of a guarded buffer, so a wrong offset or a write outside shows.
  const mic = await page.evaluate(() => {
    const act = (v, a) => (a === 'relu' ? Math.max(v, 0) : a === 'sigmoid' ? 1 / (1 + Math.exp(-v)) : v);
    const logsig = g => (g >= 0 ? -Math.log1p(Math.exp(-g)) : g - Math.log1p(Math.exp(g)));
    const naiveNorm = (x, C, g, b, a) => { const n = x.length / C, y = [];
      for (let c = 0; c < C; c++) { const v = x.slice(c * n, (c + 1) * n), m = v.reduce((s, q) => s + q, 0) / n, s2 = v.reduce((s, q) => s + (q - m) ** 2, 0) / n;
        for (const q of v) y.push(act(g[c] * (q - m) / Math.sqrt(s2 + 1e-5) + b[c], a)); }
      return y; };
    const naiveAttn = (x, C, heads, window, W, H) => {
      const at = (ch, y, xx) => x[(ch * H + y) * W + xx], d = C / heads, ww = window || Math.max(H, W), y = new Array(C * W * H).fill(0);
      for (let y0 = 0; y0 < H; y0 += ww) for (let x0 = 0; x0 < W; x0 += ww) {
        const toks = []; for (let r = y0; r < Math.min(y0 + ww, H); r++) for (let q = x0; q < Math.min(x0 + ww, W); q++) toks.push([r, q]);
        for (let h = 0; h < heads; h++) for (const [qy, qx] of toks) {
          const ch = Array.from({ length: d }, (_, e) => h * d + e);
          const logit = toks.map(([ky, kx]) => ch.reduce((s, c) => s + at(c, qy, qx) * at(C + c, ky, kx), 0) / Math.sqrt(d) + logsig(at(3 * C, ky, kx)));
          const m = Math.max(...logit), e = logit.map(l => Math.exp(l - m)), s = e.reduce((p, q) => p + q, 0);
          toks.forEach(([ky, kx], j) => { for (const c of ch) y[(c * H + qy) * W + qx] += e[j] / s * at(2 * C + c, ky, kx); });
        } }
      return y; };
    const rnd = mulberry32(21), uni = (n, a) => Float32Array.from({ length: n }, () => a * (2 * rnd() - 1)), SIZES = [[5, 7], [1, 1], [6, 9], [33, 17]];
    const pad = a => { const s = new Float32Array(a.length + 6).fill(777); s.set(a, 3); return s; };
    const run = (n, f) => { const d = new Float32Array(n + 9).fill(777); f(d); return { y: d.slice(5, 5 + n), guard: [...d.slice(0, 5), ...d.slice(5 + n)].every(v => v === 777) }; };
    const max = (y, want) => y.reduce((m, v, i) => { const e = Math.abs(v - want[i]); return e <= m || Number.isNaN(m) ? m : e; }, 0);     // a NaN stays
    const out = { norm: [], attn: [], large: [], elem: [], len: [] };
    for (const [W, H] of SIZES) {
      const n = W * H, C = 3, x = uni(C * n, 2); x.fill(0.1, n, 2 * n);                    // channel 1 constant
      const g = uni(C, 1.5), b = uni(C, 1), wts = new Float32Array(12).fill(777); wts.set(g, 2); wts.set(b, 7);
      for (const a of ['none', 'relu', 'sigmoid']) {
        const r = run(C * n, d => segInstanceNorm(pad(x), 3, C, W, H, wts, 2, 7, a, d, 5)), beta = c => Math.fround(act(b[c], a));
        out.norm.push({ W, H, a, d: max(r.y, naiveNorm(Array.from(x), C, g, b, a)), guard: r.guard,
          beta: r.y.slice(n, 2 * n).every(v => v === beta(1)) && (n > 1 || [0, 2].every(c => r.y[c] === beta(c))) });
      }
      const C4 = 4, q = uni((3 * C4 + 1) * n, 2); for (let i = 3 * C4 * n; i < q.length; i++) q[i] *= 5;     // gate logits to ±10
      for (const w of [0, 2, 4, 8]) for (const heads of [1, 2, 4]) {
        const r = run(C4 * n, d => segAttn(pad(q), 3, C4, heads, w, W, H, d, 5, new Float64Array(segAttnScratchLen(C4, heads, w, W, H))));
        out.attn.push({ W, H, w, heads, d: max(r.y, naiveAttn(Array.from(q), C4, heads, w, W, H)), guard: r.guard });
      }
      const p = uni(C * n, 2), one = uni(n, 2), elem = (id, f, want) => { const r = run(C * n, f); out.elem.push({ W, H, id, exact: r.y.every((v, i) => Object.is(v, Math.fround(want(i)))), guard: r.guard }); };
      elem('add', d => segAdd(pad(x), 3, pad(p), 3, C, W, H, 'none', d, 5), i => x[i] + p[i]);
      elem('add relu', d => segAdd(pad(x), 3, pad(p), 3, C, W, H, 'relu', d, 5), i => (x[i] + p[i] > 0 ? x[i] + p[i] : 0));
      elem('mul', d => segMul(pad(x), 3, C, pad(p), 3, C, W, H, d, 5), i => x[i] * p[i]);
      elem('mul by 1 channel', d => segMul(pad(x), 3, C, pad(one), 3, 1, W, H, d, 5), i => x[i] * one[i % n]);
    }
    // |q·k| = 80, then logits of ±1000 (exp(1000) = Infinity, and a sum of exp(-1000) is 0), then all of them -1000
    for (const [id, dot, sign] of [['80', 80, () => (rnd() < 0.5 ? -1 : 1)], ['±1000', 1000 * Math.SQRT2, () => (rnd() < 0.5 ? -1 : 1)], ['-1000', 1000 * Math.SQRT2, i => (i < 4 * 54 ? 1 : -1)]]) {
      const W = 6, H = 9, C = 4, x = uni(13 * 54, 1); for (let i = 0; i < 8 * 54; i++) x[i] = Math.sqrt(dot / 2) * sign(i);
      for (const w of [0, 4]) { const r = run(C * 54, d => segAttn(pad(x), 3, C, 2, w, W, H, d, 5, new Float64Array(segAttnScratchLen(C, 2, w, W, H))));
        out.large.push({ id, w, d: max(r.y, naiveAttn(Array.from(x), C, 2, w, W, H)), finite: r.y.every(Number.isFinite), guard: r.guard }); }
    }
    out.len = [[8, 2, 4, 16, 12], [8, 1, 0, 32, 20], [8, 2, 8, 6, 9], [8, 2, 2 ** 40, 6, 9]].map(a => segAttnScratchLen(...a));
    return out;
  }).catch(e => ({ err: e.message, norm: [], attn: [], large: [], elem: [], len: [] }));
  // segTAttn, called with offsets into guarded buffers: gaps of 777 between the T slots, NaN in the slots of unavailable frames
  const mt = await page.evaluate(() => {
    const logsig = g => (g >= 0 ? -Math.log1p(Math.exp(-g)) : g - Math.log1p(Math.exp(g)));
    const naive = (q, kvg, avail, bias, C, heads, radius, W, H) => {
      const T = kvg.length, d = C / heads, y = new Array(C * W * H).fill(0), at = (a, ch, yy, xx) => a[(ch * H + yy) * W + xx], toks = [];
      for (let t = 0; t < T; t++) for (let ky = 0; ky < H; ky++) for (let kx = 0; kx < W; kx++) if (avail[t]) toks.push([t, ky, kx]);
      for (let h = 0; h < heads; h++) for (let qy = 0; qy < H; qy++) for (let qx = 0; qx < W; qx++) {
        const near = toks.filter(([, ky, kx]) => Math.abs(ky - qy) <= radius && Math.abs(kx - qx) <= radius), ch = Array.from({ length: d }, (_, e) => h * d + e);
        const logit = near.map(([t, ky, kx]) => ch.reduce((s, c) => s + at(q, c, qy, qx) * at(kvg[t], c, ky, kx), 0) / Math.sqrt(d) + logsig(at(kvg[t], 2 * C, ky, kx)) + bias[h * T + (T - 1 - t)]);
        const m = Math.max(...logit), e = logit.map(l => Math.exp(l - m)), s = e.reduce((p, v) => p + v, 0);
        near.forEach(([t, ky, kx], j) => { for (const c of ch) y[(c * H + qy) * W + qx] += e[j] / s * at(kvg[t], C + c, ky, kx); });
      }
      return y; };
    const rnd = mulberry32(77), uni = (n, a) => Float32Array.from({ length: n }, () => a * (2 * rnd() - 1)), rows = [];
    const go = (W, H, radius, heads, avail, amp = 2) => {
      const n = W * H, C = 4, T = avail.length, len = (2 * C + 1) * n, stride = len + 5, q = uni(C * n, amp), bias = uni(heads * T, 2);
      const kvg = avail.map(() => { const a = uni(len, amp); for (let i = 2 * C * n; i < len; i++) a[i] = 10 * (2 * rnd() - 1); return a; });
      const qb = new Float32Array(C * n + 6).fill(777); qb.set(q, 3);
      const kb = new Float32Array(4 + T * stride).fill(777); kvg.forEach((a, t) => kb.set(avail[t] ? a : new Float32Array(len).fill(NaN), 4 + t * stride));
      const wts = new Float32Array(heads * T + 4).fill(777); wts.set(bias, 2);
      const dst = new Float32Array(C * n + 9).fill(777), want = naive(q, kvg, avail, bias, C, heads, radius, W, H);
      segTAttn(qb, 3, kb, stride, 4, avail, C, heads, radius, W, H, T, wts, 2, dst, 5, new Float64Array(T * segAttnScratchLen(C, heads, 2 * radius + 1, W, H)));
      const d = want.reduce((m, v, i) => { const e = Math.abs(dst[5 + i] - v); return e <= m || Number.isNaN(m) ? m : e; }, 0);
      rows.push({ W, H, radius, heads, avail: avail.join(''), amp, d, guard: [...dst.slice(0, 5), ...dst.slice(5 + C * n)].every(v => v === 777) });
    };
    for (const [W, H] of [[5, 7], [1, 1], [6, 9], [9, 2]]) for (const radius of [0, 1, 3]) for (const heads of [1, 2, 4]) for (const a of [[1, 1, 1], [0, 1, 1], [1, 0, 1], [0, 0, 1], [1]]) go(W, H, radius, heads, a);
    go(5, 3, 2 ** 40, 2, [1, 1]);                                                   // a radius past the tile = the whole tile
    const plain = rows.length; for (const radius of [0, 1]) go(6, 5, radius, 2, [1, 1, 1], 40);   // logits in the thousands
    return { rows, plain };
  }).catch(e => ({ err: e.message, rows: [] }));
  const worst = l => Math.max(...l.map(r => (r.d === null ? NaN : r.d))).toExponential(2), near = r => r.d !== null && r.d <= 1e-6 && r.guard;
  record(`segInstanceNorm = the naive loops within 1e-6 at 5x7, 1x1, 6x9, 33x17 with act none, relu, sigmoid (max |Δ| ${worst(mic.norm)})`, mic.norm.length === 12 && mic.norm.every(near), json(mic));
  record('segInstanceNorm: a constant channel, and every channel of a 1x1 tile, gives exactly act(β)', mic.norm.length === 12 && mic.norm.every(r => r.beta), json(mic));
  record(`segAttn = the naive loops within 1e-6 at the same sizes, windows 0, 2, 4, 8 (partial ones included), heads 1, 2, 4 (max |Δ| ${worst(mic.attn)})`, mic.attn.length === 48 && mic.attn.every(near), json(mic));
  record(`segAttn with |q·k| = 80 and with logits of ±1000 stays finite and = the naive loops (max |Δ| ${worst(mic.large)})`, mic.large.length === 6 && mic.large.every(r => near(r) && r.finite), json(mic));
  record(`segTAttn = naive loops within 1e-6 at 5x7, 1x1, 6x9, 9x2, radius 0, 1, 3 and past the tile, heads 1, 2, 4, one and three frames with four availabilities (max |Δ| ${worst(mt.rows.slice(0, mt.plain))})`,
    mt.plain === 181 && mt.rows.slice(0, mt.plain).every(near), json(mt.err || mt.rows.filter(r => !near(r))));
  record(`segTAttn with logits in the thousands stays finite and = naive loops within 1e-5 (max |Δ| ${worst(mt.rows.slice(mt.plain))})`,
    mt.rows.length === 183 && mt.rows.slice(181).every(r => r.d !== null && r.d <= 1e-5 && r.guard), json(mt.err || mt.rows.slice(181)));
  record('segAdd (none, relu) and segMul (equal channels, one broadcast channel) = the f32 of the f64 sum or product', mic.elem.length === 16 && mic.elem.every(r => r.exact && r.guard), json(mic));
  record('segAttnScratchLen: window² or W·H, never more than the tokens of the tile', json(mic.len) === json([16, 640, 48, 54]), json(mic.len));

  const FILES = Object.entries(C2_FIXTURES).map(([name, f]) => [name, b64(readFileSync(f.model))]);
  const TATTN = b64(readFileSync(C2_TEMPORAL['c2-tattn'].model)), ALL = [...FILES, ['c2-tattn', TATTN]];   // c2-tattn on one image: only the current frame available
  const ar = await page.evaluate(async files => {
    const out = {};
    for (const [name, b] of files) { const { compiled: c } = await __ld(b), without = { ...c, ops: c.ops.filter(o => o.op !== 'attn') };
      out[name] = { counted: segArenaBytes(c, 64, 64, true) - segArenaBytes(without, 64, 64, true), gpu: segArenaBytes(c, 64, 64, false) - segArenaBytes(without, 64, 64, false),
        made: 8 * segAllocArena(c, 64, 64).scr.attn.length, attn: c.ops.filter(o => o.op === 'attn').map(o => 8 * (o.window > 0 ? o.window ** 2 : (64 >> o.level) ** 2)) }; }
    return out;
  }, FILES).catch(e => ({ err: e.message }));
  record('segArenaBytes counts 8·(window² or W·H at the op\'s level) bytes of attention scratch for the CPU, none for the GPU, and segAllocArena makes it',
    !ar.err && Object.values(ar).every(r => r.counted === Math.max(0, ...r.attn) && r.made === r.counted && r.gpu === 0) && ar['c2-attn'].counted === 128 && ar['c2-attn-global'].counted === 8192, json(ar));

  // instance_norm, add, mul and attn side by side in one concat, in two orders with the head's weights permuted to match: the
  // same function, unless an op ignores its channel offset in the shared buffer.
  const member = order => synth('2', {
    ops: [conv('c', 'input', 1, 4), conv('g', 'input', 1, 1, 'sigmoid'), conv('q', 'input', 1, 13), { id: 'n', op: 'instance_norm', in: ['c'], act: 'relu' }, { id: 's', op: 'add', in: ['c', 'c'], act: 'relu' },
      { id: 'm', op: 'mul', in: ['c', 'g'] }, { id: 't', op: 'attn', in: ['q'], heads: 2, window: 4 }, { id: 'cat', op: 'concat', in: order }, conv('head', 'cat', 16, 2)],
    weight: (o, i) => (o.id === 'head' ? Math.sin(1 + 'nsmt'.indexOf(order[(i % 16) >> 2]) * 4 + (i % 4) + 16 * (i >> 4)) : Math.cos(1 + i)),
    extra: t => [t('n.weight', [4], [1, -2, 0.5, 1.5]), t('n.bias', [4], [0.1, 0.2, -0.3, 0.4])] });
  const cat = await page.evaluate(async ([a, b]) => {
    const rnd = mulberry32(9), x = Float32Array.from({ length: 36 * 28 }, () => 4 * rnd() - 2), ms = [await __ld(a, { deferSelfTest: true }), await __ld(b, { deferSelfTest: true })];
    const [p, q] = ms.map(m => segRunSync(segForwardTile(m.compiled, m.wts, x, 36, 28)).out);
    return { d: p.reduce((m, v, i) => Math.max(m, Math.abs(v - q[i])), 0), spread: Math.max(...p) - Math.min(...p), off: ms.map(m => m.compiled.ops.filter(o => 'nsmt'.includes(o.id)).map(o => m.compiled.loc[m.compiled.ops.indexOf(o)].ch)) };
  }, [member(['n', 's', 'm', 't']), member(['t', 'm', 's', 'n'])].map(b64)).catch(e => ({ err: e.message }));
  record(`a concat of instance_norm, add, mul and attn outputs: two member orders, the same maps (max |Δ| ${cat.d?.toExponential(2)})`,
    cat.d <= 1e-6 && cat.spread > 0.1 && json(cat.off) === json([[0, 4, 8, 12], [12, 8, 4, 0]]), json(cat));

  // 9. Workers = this thread, the ping, and the GPU.
  const wt = await page.evaluate(async files => {
    const pool = await getSegWorkerPool(), out = {};
    for (const [name, b] of files) {
      // sizes on the 2^D grid, as the callers pad them: below the halo, one tile with odd level-2 grids, several tiles
      const m = await __ld(b), P = 1 << m.compiled.D, up = v => Math.ceil(v / P) * P, rnd = mulberry32(31), rows = out[name] = [];
      for (const [W, H] of [[P, 2 * P], [up(36), up(44)], [up(132), up(100)]]) {
        const x = Float32Array.from({ length: W * H }, () => 4 * rnd() - 2), t0 = pool.tilesRun, a = await segForwardCpu(m, x, W, H), used = pool.tilesRun - t0;
        let d; _segMaxWorkers = 0; try { d = await segForwardCpu(m, x, W, H); } finally { _segMaxWorkers = Infinity; }
        rows.push({ W, H, halo: m.compiled.halo, tiles: a.tiles, used, paths: [a.path, d.path].join(), same: pool.tilesRun === t0 + used, maps: __eq(a.maps, d.maps), feat: __eq(a.feat, d.feat), finite: a.maps.every(Number.isFinite) });
      }
    }
    return out;
  }, ALL).catch(e => ({ err: e.message }));
  for (const [name] of ALL) {
    const r = wt[name] || [];
    record(`${name}: the workers = this thread bit for bit at ${r.map(q => `${q.W}x${q.H}`).join(', ')} (halo ${r[0]?.halo}); tilesRun +${r.map(q => q.used).join(', +')}`,
      r.length === 3 && r.every(q => q.maps && q.feat && q.finite && q.paths === 'cpu-workers,cpu-main' && q.used === q.tiles && q.same) && r[0].W < r[0].halo && r[0].H <= r[0].halo && r[2].tiles > 1, json(wt.err || r));
  }

  const HELPERS = ['segAct', 'segInstanceNorm', 'segAdd', 'segMul', 'segAttn', 'segTAttn', 'segAttnScratchLen', 'segAttnScratchMax', 'segBufLen', 'segAllocArena', 'segTileClip', 'segForwardTile'];
  const pg = await page.evaluate(async names => {
    const src = segWorkerSource(), out = { missing: {} };
    const ping = async s => { const u = URL.createObjectURL(new Blob([s], { type: 'text/javascript' })), w = new Worker(u); try { return await pingWorker(w); } finally { w.terminate(); URL.revokeObjectURL(u); } };
    out.full = await ping(src);
    for (const n of names) { const f = window[n].toString(); out.missing[n] = { had: src.includes(f), ...await ping(src.replace(f, () => '')) }; }
    const keep = _segPool, n0 = logHistory.length; _segPool = undefined;
    try { out.pool = await __spy('segWorkerSource', f => () => f().replace(segAttn.toString(), () => ''), () => getSegWorkerPool()); } finally { _segPool = keep; }
    out.lines = logHistory.slice(n0).filter(e => e.type === 'log').map(e => e.text);
    return out;
  }, HELPERS).catch(e => ({ err: e.message, missing: {} }));
  record('the segmentation worker answers its ping', pg.full?.pong === 1, json(pg));
  record(`a worker source without ${HELPERS.join(', ')}: the ping fails naming the missing one`,
    HELPERS.every(n => pg.missing[n]?.had && pg.missing[n].pong === 0 && pg.missing[n].err.includes(n + ' is not defined')), json(pg));
  record('such a pool does not start, and the log names the helper', pg.pool === null && pg.lines?.some(l => l.includes('segmentation workers unavailable') && l.includes('segAttn is not defined')), json(pg));

  const ld = await page.evaluate(async files => {
    const out = {}; segModels.clear(); syncSegMethodOptions();
    for (const [name, b] of files) { let n = 0; const n0 = logHistory.length, m = await __spy('segForwardTile', f => (...a) => { n++; return f(...a); }, () => loadSegModel(__file(b, name + '.safetensors')));
      out[name] = { loaded: !!m && segModels.has(m.key), pending: m && m.selfTest.pending, maxDiff: m && m.selftest.maxDiff, here: n, says: logHistory.slice(n0).filter(e => e.type === 'log' && /current frame/.test(e.text)).map(e => e.text) }; segModels.clear(); syncSegMethodOptions(); }
    return out;
  }, ALL).catch(e => ({ err: e.message }));
  record('Load model: every c2 fixture, c2-tattn with its three frames included, passes its self-test in the worker (no forward pass on this thread)',
    !ld.err && ALL.every(([k]) => ld[k].loaded && ld[k].pending === false && ld[k].maxDiff <= 1e-4 && ld[k].here === 0), json(ld));

  // C = 130 in one head; its OOD feature is a conv of its own, since the GPU leaves a graph that taps the sigmoid head to the CPU anyway
  const wideHead = readSegModel(synth('2', { ops: [conv('f', 'input', 1, 2), conv('a', 'input', 1, 391), { id: 'x', op: 'attn', in: ['a'], heads: 1, window: 4 }, conv('head', 'x', 130, 2)] }));
  wideHead.model.ood.feature = 'f';
  const gp = await page.evaluate(async files => {
    const engine = await getGpuEngine(), out = {};
    if (!engine || !engine.available) return { skip: (engine && engine.reason) || 'no WebGPU adapter or device' };
    for (const [name, b] of files) { const m = await __ld(b), lines = [], el = await segGpuEligibility(m, segGpuPlan(engine, m, 64, 64), engine, s => lines.push(s));
      out[name] = { el, gpuOk: m.gpuOk, lines, alive: engine.available }; }
    return out;
  }, [...FILES.filter(([k]) => k !== 'c2-conv'), ['wide', b64(writeSegModel(wideHead))]]).catch(e => ({ err: e.message }));
  const gpuRow = (id, names, ok) => {
    if (gp.skip) { gpuSkip = gpuSkip || gp.skip; results.push({ id, skipped: true, detail: gp.skip }); console.log(`  SKIP ${id} NOT checked: ${gp.skip}`); }
    else record(id, !gp.err && Object.keys(gp).length === 6 && names.every(k => gp[k].alive && ok(gp[k])), json(gp));
  };
  gpuRow('the GPU runs models with instance_norm, add, mul and attn (c2-norm, c2-addmul, c2-attn, c2-attn-global, c2-mix): eligible after a passing self-test', ['c2-norm', 'c2-addmul', 'c2-attn', 'c2-attn-global', 'c2-mix'],
    r => r.el === true && r.gpuOk === true && r.lines.length === 1 && r.lines[0].startsWith('Segmentation model: GPU self-test passed for '));
  gpuRow('an attn model of head dimension 130 still falls back to the CPU: unsupported, the reason names the op and both sizes, and no GPU self-test runs', ['wide'],
    r => r.el.eligible === false && r.el.reason === 'unsupported' && ['op x ', '130', '128'].every(s => (r.el.why || '').includes(s)) && r.gpuOk === null && r.lines.length === 0);

  // 10. Compile rules. x is the op under test; two(b) reads a 3-channel and a b-channel conv, one(cin) a cin-channel conv.
  const two = (b, x) => [conv('a', 'input', 1, 3), conv('b', 'input', 1, b), { id: 'x', in: ['a', 'b'], ...x }, conv('head', 'x', 3, 2)];
  const one = (cin, cout, x) => [conv('a', 'input', 1, cin), { id: 'x', in: ['a'], ...x }, conv('head', 'x', cout, 2)];
  const add = { op: 'add', act: 'none' }, mul = { op: 'mul' }, attn = { op: 'attn', heads: 2, window: 4 }, norm = { op: 'instance_norm', act: 'relu' };
  const gb = (g = [3], b = [3]) => t => [t('x.weight', g, new Array(g[0]).fill(1)), t('x.bias', b, new Array(b[0]).fill(0))];
  const typed = (dtype, arr, scale) => t => [{ name: 'x.weight', dtype, shape: [3], bytes: Buffer.from(arr.buffer) }, t('x.bias', [3], [0, 0, 0]), ...(scale ? [t('x.weight_scale', [3], [1, 1, 1])] : [])];
  const xx = Array.from({ length: 1024 }, (_, i) => Math.fround(Math.sin(i))), sq = xx.map(v => 1 / (1 + Math.exp(-3 * v * v)));
  for (const [label, spec] of [
    ['add of 3 + 3 channels', { ops: two(3, add) }], ['add of a tensor with itself', { ops: two(3, { ...add, in: ['a', 'a'] }).filter(o => o.id !== 'b') }],
    ['mul of 3 by 3 channels', { ops: two(3, mul) }], ['mul of 3 by 1 channel', { ops: two(1, mul) }],
    ['mul by the input (the self-test expects 3x²)', { ops: two(3, { ...mul, in: ['a', 'input'] }).filter(o => o.id !== 'b'), weight: () => 1, input: xx, output: [...sq, ...sq] }],
    ['attn of 13 channels, heads 2, window 4', { ops: one(13, 4, attn) }], ['attn, heads 4, window 0', { ops: one(13, 4, { ...attn, heads: 4, window: 0 }) }], ['attn, window 1', { ops: one(13, 4, { ...attn, window: 1 }) }],
    ['instance_norm, F32', { ops: one(3, 3, norm), extra: gb() }], ['instance_norm, act sigmoid, F16 weight', { ops: one(3, 3, { ...norm, act: 'sigmoid' }), extra: typed('F16', Uint16Array.of(0x3c00, 0x3c00, 0x3c00)) }],
  ]) { const r = await parse(synth('2', spec)); record(`control, ${label}: loads`, r.ok, json(r)); }
  const pool2 = [conv('a', 'input', 1, 3), { id: 'p', op: 'maxpool2d', in: ['a'] }, { id: 'x', in: ['a', 'p'], ...add }, conv('head', 'x', 3, 2)];
  for (const [label, spec, code, parts] of [
    ['add of 3 and 2 channels', { ops: two(2, add) }, 'R9', ['node x', 'add', '3', '2']],
    ['add at two levels', { ops: pool2, D: 1 }, 'R9', ['node x', 'add', 'level']],
    ['add with one input', { ops: one(3, 3, add) }, 'R8', ['node x', 'add', 'two inputs']],
    ['add with act sigmoid', { ops: two(3, { ...add, act: 'sigmoid' }) }, 'R8', ['node x', 'act="sigmoid"', 'add']],
    ['add with a heads key', { ops: two(3, { ...add, heads: 2 }) }, 'R8', ['node x', 'heads=2']],
    ['mul of 3 by 2 channels', { ops: two(2, mul) }, 'R9', ['node x', 'mul', '3', '2']],
    ['mul of 1 by 3 channels', { ops: [conv('a', 'input', 1, 3), conv('b', 'input', 1, 1), { id: 'x', ...mul, in: ['b', 'a'] }, conv('head', 'x', 1, 2)] }, 'R9', ['node x', 'mul']],
    ['mul with an act', { ops: two(3, { ...mul, act: 'relu' }) }, 'R8', ['node x', 'act="relu"']],
    ['attn of 3C = 12 channels', { ops: one(12, 4, attn) }, 'R9', ['node x', 'attn', '3C+1', '12']],
    ['attn of 1 channel (C = 0)', { ops: one(1, 1, attn) }, 'R9', ['node x', 'attn', '3C+1']],
    ['attn, C 4 with heads 3', { ops: one(13, 4, { ...attn, heads: 3 }) }, 'R9', ['node x', 'attn', 'heads 3', '4']],
    ['attn, heads 0', { ops: one(13, 4, { ...attn, heads: 0 }) }, 'R8', ['node x', 'heads=0', 'attn']],
    ['attn without window', { ops: one(13, 4, { op: 'attn', heads: 2 }) }, 'R8', ['node x', 'window', 'attn']],
    ['attn, window 3', { ops: one(13, 4, { ...attn, window: 3 }) }, 'R8', ['node x', 'window=3', 'attn']],
    ['attn, window 2^52 + 1', { ops: one(13, 4, { ...attn, window: 2 ** 52 + 1 }) }, 'R8', ['node x', 'window=', 'attn']],
    ['attn, window -2', { ops: one(13, 4, { ...attn, window: -2 }) }, 'R8', ['node x', 'window=-2', 'attn']],
    ['instance_norm with act swish', { ops: one(3, 3, { ...norm, act: 'swish' }), extra: gb() }, 'R8', ['node x', 'act="swish"', 'instance_norm']],
    ['instance_norm without bias', { ops: one(3, 3, norm), extra: t => gb()(t).slice(0, 1) }, 'R11', ['x.bias', 'missing', 'instance_norm']],
    ['instance_norm, 2 weights for 3 channels', { ops: one(3, 3, norm), extra: gb([2]) }, 'R11', ['x.weight', '[2]', '[3]', 'instance_norm']],
    ['instance_norm, 2 biases for 3 channels', { ops: one(3, 3, norm), extra: gb([3], [2]) }, 'R11', ['x.bias', '[2]', '[3]', 'instance_norm']],
    ['instance_norm with an I8 weight and its scale', { ops: one(3, 3, norm), extra: typed('I8', Int8Array.of(1, 2, 3), true) }, 'R11', ['x.weight', 'instance_norm', 'F32 or F16']],
    ['instance_norm with an I8 weight alone', { ops: one(3, 3, norm), extra: typed('I8', Int8Array.of(1, 2, 3)) }, 'R11', ['x.weight', 'instance_norm', 'F32 or F16']],
    ['a weight tensor on an add', { ops: two(3, add), extra: t => [t('x.weight', [3], [1, 1, 1])] }, 'R11', ['x.weight', 'an add op']],
    ['a bias tensor on a mul', { ops: two(3, mul), extra: t => [t('x.bias', [3], [1, 1, 1])] }, 'R11', ['x.bias', 'a mul op']],
    ['a weight tensor on an attn', { ops: one(13, 4, attn), extra: t => [t('x.weight', [3], [1, 1, 1])] }, 'R11', ['x.weight', 'an attn op']],
    ['an op this build does not run', { ops: two(3, { op: 'gelu' }) }, 'R7', ['"gelu"', 'node x', 'conv2d, maxpool2d, upsample2d, concat, instance_norm, add, mul, attn, tattn)']],
    ['a concat of the input', { ops: [conv('a', 'input', 1, 3), { id: 'x', op: 'concat', in: ['a', 'input'] }, conv('head', 'x', 4, 2)] }, 'R9', ['node x', 'concat']],
  ]) refused(label, await parse(synth('2', spec)), code, parts);
  for (const [name, spec] of [['instance_norm', { ops: one(3, 3, norm), extra: gb() }], ['add', { ops: two(3, add) }], ['mul', { ops: two(3, mul) }], ['attn', { ops: one(13, 4, attn) }], ['tattn', { ops: two(7, { op: 'tattn', heads: 1, radius: 0 }) }]])
    refused(`contract 1 with ${name}`, await parse(synth('1', spec)), 'R7', [`"${name}"`, 'node x', 'which contract 1 does not have']);
  const edited = (name, fn) => { const m = readSegModel(readFileSync(C2_FIXTURES[name].model)); fn(m); return writeSegModel(m); };
  refused('ood.feature on an instance_norm', await parse(edited('c2-norm', m => { m.model.ood.feature = 'enc0.norm'; })), 'R9', ['enc0.norm', 'ood.feature', 'conv2d']);
  refused('an output from an add', await parse(edited('c2-addmul', m => { m.model.graph.outputs[0].from = 'dec0.add'; })), 'R9', ['dec0.add', 'conv2d']);
  // tattn and scope, two frames: q (4 channels) and kv (2·4+1), both frame-scope, then x = tattn and the head once
  const fr = o => ({ ...o, scope: 'frame' }), headX = conv('head', 'x', 4, 2), bt = (shape = [2, 2]) => t => [t('x.bias_t', shape, new Array(shape[0] * shape[1]).fill(0))];
  const tops = ({ q = fr(conv('q', 'input', 1, 4)), kv = fr(conv('kv', 'input', 1, 9)), x = {}, rest = [headX] } = {}) =>
    [q, kv, { id: 'x', op: 'tattn', in: ['q', 'kv'], heads: 2, radius: 1, ...x }, ...rest].filter(Boolean);
  const temporal = (g, more = {}) => synth('2', { frames: 2, extra: bt(), ops: tops(g), ...more });
  const kvCat = [fr(conv('k', 'input', 1, 8)), fr(conv('g', 'input', 1, 1)), fr({ id: 'kv', op: 'concat', in: ['k', 'g'] })];
  // clip-scope y and frame-scope r read kv, the tensor tattn reads: both must get the current frame's instance of it
  const readers = [fr(conv('q', 'input', 1, 1)), fr(conv('kv', 'input', 1, 3)), { id: 'x', op: 'tattn', in: ['q', 'kv'], heads: 1, radius: 0 }, conv('y', 'kv', 3, 1), fr(conv('r', 'kv', 3, 1)),
    { id: 's', op: 'add', in: ['x', 'y'], act: 'none' }, { id: 'u', op: 'add', in: ['s', 'r'], act: 'none' }, conv('head', 'u', 1, 2)];
  const f0 = xx, f1 = xx.map((v, i) => Math.fround(Math.cos(3 * i))), mixed = f0.map((v, i) => 1 / (1 + Math.exp(-((v + f1[i]) / 2 + 2 * f1[i]))));
  for (const [label, buf] of [
    ['tattn of a 4-channel and a 9-channel frame-scope conv, heads 2, radius 1', temporal()], ['tattn, heads 4, radius 0', temporal({ x: { heads: 4, radius: 0 } }, { extra: bt([4, 2]) })],
    ['tattn with scope "clip" written out', temporal({ x: { scope: 'clip' } })], ['tattn whose key/value source is a concat', synth('2', { frames: 2, extra: bt(), ops: [...kvCat, ...tops({ kv: null })] })],
    ['a clip-scope and a frame-scope op reading tattn\'s key/value source (the self-test expects mean(f0, f1) + 2·f1)', synth('2', { frames: 2, ops: readers, extra: t => [t('x.bias_t', [1, 2], [0, 0])],
      weight: (o, i) => (o.id === 'q' ? 0 : o.id === 'head' ? 1 : +(i === 1)), input: [...f0, ...f1], output: [...mixed, ...mixed] })],
  ]) { const r = await parse(buf); record(`control, ${label}: loads`, r.ok, json(r)); }
  const setOut = buf => { const m = readSegModel(buf); m.model.graph.outputs[0] = { ...m.model.graph.outputs[0], from: 'kv' }; return writeSegModel(m); };
  const raw = (name, dtype, shape, bytes) => () => [{ name, dtype, shape, bytes: Buffer.alloc(bytes) }];
  for (const [label, buf, code, parts] of [
    ['a frame-scope op reading a clip-scope one', synth('2', { frames: 2, ops: [conv('a', 'input', 1, 3), fr(conv('b', 'a', 3, 3)), conv('head', 'b', 3, 2)] }), 'R9', ['node b', '"a"', 'frame-scope']],
    ['tattn with scope "frame"', temporal({ x: { scope: 'frame' } }), 'R9', ['node x', 'tattn', 'clip']],
    ['tattn with a clip-scope query source', temporal({ q: conv('q', 'input', 1, 4) }), 'R9', ['node x', 'tattn', '"q"', 'frame-scope']],
    ['tattn with a clip-scope key/value source', temporal({ kv: conv('kv', 'input', 1, 9) }), 'R9', ['node x', 'tattn', '"kv"', 'frame-scope']],
    ['tattn reading the input', temporal({ q: null, kv: fr(conv('kv', 'input', 1, 3)), x: { in: ['input', 'kv'], heads: 1 }, rest: [conv('head', 'x', 1, 2)] }), 'R9', ['node x', 'tattn', '"input"', 'frame-scope']],
    ['tattn with one input', temporal({ q: null, x: { in: ['kv'] } }), 'R8', ['node x', 'tattn takes two inputs']],
    ['tattn of 4 and 8 channels', temporal({ kv: fr(conv('kv', 'input', 1, 8)) }), 'R9', ['node x', 'tattn', '2C+1 = 9', '8']],
    ['tattn at two levels', synth('2', { frames: 2, D: 1, extra: bt(), ops: [fr({ id: 'p', op: 'maxpool2d', in: ['input'] }), ...tops({ kv: fr(conv('kv', 'p', 1, 9)) })] }), 'R9', ['node x', 'tattn', 'levels 0 and 1']],
    ['tattn, C 4 with heads 3', temporal({ x: { heads: 3 } }), 'R9', ['node x', 'tattn', 'heads 3', '4']],
    ['tattn, heads 0', temporal({ x: { heads: 0 } }), 'R8', ['node x', 'heads=0', 'tattn']],
    ['tattn, radius -1', temporal({ x: { radius: -1 } }), 'R8', ['node x', 'radius=-1', 'tattn']],
    ['tattn, radius 1.5', temporal({ x: { radius: 1.5 } }), 'R8', ['node x', 'radius=1.5', 'tattn']],
    ['tattn without radius', temporal({ x: { radius: undefined } }), 'R8', ['node x', 'radius', 'tattn']],
    ['tattn with a window key', temporal({ x: { window: 4 } }), 'R8', ['node x', 'window=4']],
    ['tattn without bias_t', temporal({}, { extra: () => [] }), 'R11', ['x.bias_t', 'missing', 'tattn']],
    ['bias_t [2,3] for heads 2 and 2 frames', temporal({}, { extra: bt([2, 3]) }), 'R11', ['x.bias_t', '[2,3]', '[2,2]']],
    ['bias_t in F16', temporal({}, { extra: raw('x.bias_t', 'F16', [2, 2], 8) }), 'R11', ['x.bias_t', 'tattn', 'F32']],
    ['bias_t in I8', temporal({}, { extra: raw('x.bias_t', 'I8', [2, 2], 4) }), 'R11', ['x.bias_t', 'tattn', 'F32']],
    ['a bias_t on a conv2d', temporal({}, { extra: t => [...bt()(t), t('q.bias_t', [2, 2], [0, 0, 0, 0])] }), 'R11', ['q.bias_t']],
    ['a weight tensor on a tattn', temporal({}, { extra: t => [...bt()(t), t('x.weight', [2, 2], [0, 0, 0, 0])] }), 'R11', ['x.weight', 'a tattn op']],
    ['the key/value source of a tattn in a concat', temporal({ rest: [{ id: 'cat', op: 'concat', in: ['x', 'kv'] }, conv('head', 'cat', 13, 2)] }), 'R9', ['node kv', 'tattn x', 'concat']],
    ['the query source of a tattn in a concat', temporal({ rest: [{ id: 'cat', op: 'concat', in: ['x', 'q'] }, conv('head', 'cat', 8, 2)] }), 'R9', ['node q', 'tattn x', 'concat']],
    ['the key/value source of a tattn as ood.feature', temporal({}, { feature: 'kv' }), 'R9', ['node kv', 'tattn x', 'ood.feature']],
    ['the query source of a tattn as ood.feature', temporal({}, { feature: 'q' }), 'R9', ['node q', 'tattn x', 'ood.feature']],
    ['the key/value source of a tattn as an output', setOut(temporal()), 'R9', ['node kv', 'output "foreground"']],
    ['a frame-scope output', synth('2', { frames: 2, ops: [fr(conv('a', 'input', 1, 3)), fr(conv('head', 'a', 3, 2))] }), 'R9', ['node head', 'output "foreground"', 'clip-scope']],
  ]) refused(label, await parse(buf), code, parts);
  // R11, the whole text: a contract-2 file's names contract 2 and what that accepts for the tensor
  const names2 = '<op>.weight and <op>.bias (conv2d, instance_norm), <op>.weight_scale (conv2d) and <op>.bias_t (tattn)', I8S = 'F32, F16, and I8 with <op>.weight_scale';
  const plain = (c, extra) => synth(c, { ops: [conv('a', 'input', 1, 3), conv('head', 'a', 3, 2)], extra });
  const asI8 = (c, name) => { const m = readSegModel(plain(c)), x = m.tensors.find(t => t.name === name); x.dtype = 'I8'; x.bytes = Buffer.alloc(x.bytes.length / 4); return writeSegModel(m); };
  for (const [label, buf, contract, name, why, accepts] of [
    ['a stray bias_t on a conv2d', temporal({}, { extra: t => [...bt()(t), t('q.bias_t', [2, 2], [0, 0, 0, 0])] }), 2, 'q.bias_t', 'is not a contract-2 tensor name', names2],
    ['an unknown tensor name', plain('2', t => [t('a.zero_point', [1], [0])]), 2, 'a.zero_point', 'is not a contract-2 tensor name', names2],
    ['a tensor name of the JavaScript prototype', plain('2', t => [t('constructor', [1], [0])]), 2, 'constructor', 'is not a contract-2 tensor name', names2],
    ['bias_t in F16', temporal({}, { extra: raw('x.bias_t', 'F16', [2, 2], 8) }), 2, 'x.bias_t', 'belongs to a tattn op, so it must be F32', 'F32'],
    ['a weight on a tattn', temporal({}, { extra: t => [...bt()(t), t('x.weight', [2, 2], [0, 0, 0, 0])] }), 2, 'x.weight', 'belongs to a tattn op, which has only a bias_t', names2],
    ['an I8 instance_norm weight', synth('2', { ops: one(3, 3, norm), extra: typed('I8', Int8Array.of(1, 2, 3)) }), 2, 'x.weight', 'belongs to an instance_norm op, so it must be F32 or F16', 'F32 and F16'],
    ['instance_norm without bias', synth('2', { ops: one(3, 3, norm), extra: t => gb()(t).slice(0, 1) }), 2, 'x.bias', 'missing (an instance_norm op needs its weight and bias)', 'F32 and F16'],
    ['an I8 conv weight without its scale', asI8('2', 'a.weight'), 2, 'a.weight', 'I8 needs a.weight_scale', I8S],
    ['an I8 ood.reference', asI8('2', 'ood.reference'), 2, 'ood.reference', 'must be F16 or F32', 'F32 and F16'],
    ['a self-test over the canonical tile', await st11(32, 64, 32), 2, 'selftest.input', 'shape [1,1,32,64] is larger than the canonical tile of 32 px, which the self-test must fit', 'F32'],
    ['a stray bias_t', plain('1', t => [t('a.bias_t', [1], [0])]), 1, 'a.bias_t', 'is not a contract-1 tensor name', I8S],
    ['an unknown tensor name', plain('1', t => [t('a.zero_point', [1], [0])]), 1, 'a.zero_point', 'is not a contract-1 tensor name', I8S],
    ['an I8 conv weight without its scale', asI8('1', 'a.weight'), 1, 'a.weight', 'I8 needs a.weight_scale', I8S],
    ['an I8 ood.reference', asI8('1', 'ood.reference'), 1, 'ood.reference', 'must be F16 or F32', I8S],
  ]) {
    const r = await parse(buf), want = `!!! Load model: v.safetensors tensor ${name}: ${why}; contract ${contract} accepts ${accepts} — re-export it.`;
    record(`R11 text, contract ${contract}, ${label}: "…${why}; contract ${contract} accepts ${accepts} — re-export it."`, !r.ok && r.code === 'R11' && r.msg === want, json({ ...r, want }));
  }

  // 11. Several frames. m1: the same model for one frame (bias_t's column 0, the current frame, the [0,0,1] case as its self-test).
  // cat: its key/value conv split into two convs and a concat. tif: a 48x40 image for analyze().
  const TC = JSON.parse(readFileSync(C2_TEMPORAL['c2-tattn'].cases, 'utf8')), TM = readSegModel(Buffer.from(TATTN, 'base64')), TW = 40, TH = 32;
  const M1 = oneFrameModel(TM, Buffer.from(TC.cases[2].output, 'base64'));
  const MC = splitKeyValueModel(TM), MT = splitKeyValueModel(TM, { tapKv: true });
  // what the GPU's tattn kernel cannot run: 130 channels in one head, 33 frames (its availability mask has 32 bits)
  const beyond = (C, frames) => b64(synth('2', { frames, feature: 'f', extra: t => [t('x.bias_t', [1, frames], new Array(frames).fill(0))],
    ops: [conv('f', 'input', 1, 2), ...tops({ q: fr(conv('q', 'input', 1, C)), kv: fr(conv('kv', 'input', 1, 2 * C + 1)), x: { heads: 1 }, rest: [conv('head', 'x', C, 2)] })] }));
  const tp = await page.evaluate(async ({ b, b1, bc, bt, avails, tif, wide, long }) => {
    const m = await __ld(b), c = m.compiled, { input, W, H } = m.selftest, n = W * H, frames = [0, 1, 2].map(t => input.slice(t * n, (t + 1) * n)), nan = new Float32Array(n).fill(NaN);
    const at = (mm, fr, avail, arena) => segRunSync(segForwardTile(mm.compiled, mm.wts, null, W, H, arena, { frames: fr, avail })), run = (...a) => at(m, ...a);
    const same = (p, q) => __eq(p.out, q.out) && __eq(p.feat, q.feat), thrown = f => { try { f(); return null; } catch (e) { return e.message; } }, id = i => c.ops[i].id, nameOf = b0 => c.ops.map(o => o.id).filter((_, i) => c.loc[i].buf === b0);
    const out = { r14: m.selftest.maxDiff, W, H, sigmoid: c.outputs.every(q => q.act === 'sigmoid') };
    const cur = avails.map(a => run(frames, a)); out.cases = cur.map(r => Array.from(r.out));
    // the unavailable frames NaN, and an arena whose slots are NaN before the run
    const arena = segAllocArena(c, W, H); for (const s of c.tSlotted) arena.bufs[s].fill(NaN);
    out.nan = same(run([nan, nan, frames[2]], [false, false, true], arena), cur[2]);
    out.nanOld = same(run([nan, frames[1], frames[2]], [false, true, true]), cur[1]) && same(run([null, null, frames[2]], [0, 0, 1]), cur[2]);
    out.nanShows = !__eq(run([nan, frames[1], frames[2]], [1, 1, 1]).out, cur[0].out);   // the control: read, it changes the result
    out.single = same(segRunSync(segForwardTile(c, m.wts, frames[2], W, H)), cur[2]);
    out.dep = [[1, 1, 1], [0, 1, 1], [1, 0, 1], [0, 0, 1]].flatMap(a => { const r = run(frames, a);
      return [0, 1, 2].map(t => ({ a: a.join(''), t, avail: !!a[t], changed: !__eq(r.out, run(frames.map((x, i) => (i === t ? x.map((v, k) => v + 0.3 * Math.sin(k)) : x)), a).out) })); });
    out.throws = { avail: thrown(() => run(frames, [1, 1, 0])), short: thrown(() => run(frames.slice(1), [1, 1])), flags: thrown(() => run(frames, [1, 1])) };
    // lengths: a short frame, one frame too many, the whole [T, 1, H, W] tensor as the tile; the arena is larger than the tile, so its buffers would take all of them
    const roomy = segAllocArena(c, 64, 64), cut = frames[1].subarray(1), long3 = Float32Array.from([...frames[0], 0]);
    out.lengths = { n, short: thrown(() => run([frames[0], cut, frames[2]], [1, 1, 1], roomy)), over: thrown(() => run([long3, frames[1], frames[2]], [1, 1, 1], roomy)),
      none: thrown(() => run([null, frames[1], frames[2]], [1, 1, 1], roomy)), tile: thrown(() => segRunSync(segForwardTile(c, m.wts, input, W, H, roomy))),
      unread: same(run([cut, frames[1], frames[2]], [0, 1, 1], roomy), cur[1]), good: same(run(frames, [1, 1, 1], roomy), cur[0]) && same(segRunSync(segForwardTile(c, m.wts, frames[2], W, H, roomy)), cur[2]) };
    // the feature tap is the frame-scope bott: its map is the current frame's
    out.featCur = __eq(cur[0].feat, cur[2].feat) && !__eq(cur[0].feat, run([frames[2], frames[1], frames[0]], [1, 1, 1]).feat);
    const pool = await getSegWorkerPool(), work = segWorkerRunners([pool[0]], m)[0]; out.workers = [];
    for (let i = 0; i < 3; i++) out.workers.push(same(await work(null, W, H, { frames, avail: avails[i] }), cur[i]));
    out.workersKeep = frames.every(f => f.length === n);                             // the caller's frames are copied, not transferred
    out.workerThrows = await __err(work(null, W, H, { frames, avail: [1, 1, 0] }));
    out.workerLengths = { short: await __err(work(null, W, H, { frames: [frames[0], cut, frames[2]], avail: [1, 1, 1] })), tile: await __err(work(input, W, H)),
      good: same(await work(null, W, H, { frames, avail: [1, 1, 1] }), cur[0]) && same(await work(frames[2], W, H), cur[2]) };
    // one frame: the T = 1 file; the split key/value source
    const m1 = await __ld(b1), mc = await __ld(bc);
    out.one = { r14: m1.selftest.maxDiff, frames: m1.frames, same: same(segRunSync(segForwardTile(m1.compiled, m1.wts, frames[2], W, H)), cur[2]) };
    out.split = avails.every((a, i) => same(at(mc, frames, a), cur[i])) && mc.compiled.tSlotted.length === 1;
    // the feature is bott.kv, a member of the slotted concat. The reference: its 1x1 conv applied here to bott's map of that frame
    const mt = await __ld(bt), ct = mt.compiled, kv = ct.ops[ct.featOp], alone = [0, 1, 2].map(t => segRunSync(segForwardTile(c, m.wts, frames[t], W, H)).feat);
    const kvOf = f => { const d = new Float32Array(16 * n / 4); segConv2dCHWNaive(f, 0, 8, W / 2, H / 2, mt.wts, kv.wOff, kv.bOff, 16, 1, 'none', d, 0); return d; }, taps = avails.map(a => at(mt, frames, a));
    out.tap = { feature: kv.id, slots: ct.bufs[ct.loc[ct.featOp].buf].slots, cur: taps.every(r => __eq(r.feat, kvOf(alone[2]))), image: __eq(segRunSync(segForwardTile(ct, mt.wts, frames[2], W, H)).feat, kvOf(alone[2])),
      maps: taps.every((r, i) => __eq(r.out, cur[i].out)), old: kvOf(alone[0]).reduce((d, v, i) => Math.max(d, Math.abs(v - taps[0].feat[i])), 0) };
    // the plan: kvg alone holds T slots; the same graph for one frame is the measure of the growth
    const c1 = m1.compiled, grow = cpu => segArenaBytes(c, 64, 64, cpu) - segArenaBytes(c1, 64, 64, cpu), made = segAllocArena(c, 64, 64);
    out.plan = { T: c.frames.count, frameOps: c.frameOps.map(id), slotted: c.tSlotted.map(nameOf), qOwn: nameOf(c.loc[c.ops.findIndex(o => o.id === 'bott.q')].buf), gpu: grow(false), cpu: grow(true),
      made: made.bufs.reduce((s, x) => s + x.byteLength, 0) + made.scr.pad.byteLength + made.scr.attn.byteLength === segArenaBytes(c, 64, 64, true) };
    const kvBytes = 3 * 4 * 17 * 32 * 32, kvOnly = { ...c, bufs: [c.bufs[c.tSlotted[0]]] }; out.maxBuf = [segPickTile(kvOnly, 64, 64, Infinity, false, kvBytes), segPickTile(kvOnly, 64, 64, Infinity, false, kvBytes - 4)];
    const st = (await __ld(__cc)).compiled; out.static = [st.frames.count, st.tSlotted.length, st.frameOps.length];
    // one image through the core: the network input is the current self-test frame (segNormalise() replaced)
    const core = opts => { const lines = []; return __spy('segNormalise', () => () => frames[2].slice(), () => segmentWithModelCore(m, frames[2], W, H, { pxnm: 100, onLog: s => lines.push(s), ...opts }))
      .then(r => ({ out: Float32Array.from([...r.maps.fg, ...r.maps.dist]), path: r.info.path, lines })); };
    const cpu = await core({}); out.core = Array.from(cpu.out); out.corePath = cpu.path; out.coreSays = cpu.lines.filter(l => /frame/.test(l));
    const engine = await getGpuEngine();
    if (engine && engine.available) { const r1 = await core({ useGpu: true }), r2 = await core({ useGpu: true });
      out.gpu = { gpuOk: m.gpuOk, paths: [r1.path, r2.path], out: Array.from(r1.out), same: __eq(r1.out, r2.out), lines: [...r1.lines, ...r2.lines].filter(l => l.startsWith('!!!') && l.includes('GPU')) };
      out.beyond = {};
      for (const [k, f] of [['wide', wide], ['long', long]]) { const w = await __ld(f), run1 = async o => { const lines = [], r = await segmentWithModelCore(w, frames[2], W, H, { pxnm: 100, onLog: s => lines.push(s), ...o }); return { r, lines }; };
        const g = await run1({ useGpu: true }), d = await run1({ cpuOnly: true });
        out.beyond[k] = { el: await segGpuEligibility(w, segGpuPlan(engine, w, W, H), engine, () => {}), path: g.r.info.path, same: __eq(g.r.maps.fg, d.r.maps.fg) && __eq(g.r.maps.dist, d.r.maps.dist), lines: g.lines.filter(l => l.startsWith('!!!') && l.includes('GPU')), selfTest: w.gpuOk !== null || w.gpuSelfTest !== null }; }
      out.gpu.alive = engine.available;
    } else out.gpuSkip = (engine && engine.reason) || 'no WebGPU adapter or device';
    out.says = {};
    for (const [k, f] of [['c2-tattn', b], ['c2-conv', __cc]]) { const lines = [], an = await window.webSMLM.analyze({ file: __file(tif, 'movie.tif'), segmentationModel: __file(f, k + '.safetensors'), segmentationSource: __file(tif, 'source.tif'), pxnm: 100, useGpu: false, onLog: s => lines.push(s) });
      if (k === 'c2-tattn') out.analyze = [an.segmentation.path, an.segmentation.w];
      out.says[k] = lines.filter(l => /current frame/.test(l)); }
    return out;
  }, { b: TATTN, b1: b64(writeSegModel(M1)), bc: b64(writeSegModel(MC)), bt: b64(writeSegModel(MT)), avails: TC.cases.map(k => k.avail), tif, wide: beyond(130, 2), long: beyond(4, 33) }).catch(e => ({ err: e.message }));
  const kit = TC.cases.map(k => { const u = Uint8Array.from(Buffer.from(k.output, 'base64')); return new Float32Array(u.buffer); });
  const row = (id, fn) => { let ok = false; try { ok = !tp.err && !!fn(); } catch { /* a missing part fails the row */ } record(id, ok, json({ ...tp, cases: undefined, core: undefined, gpu: { ...tp.gpu, out: undefined } })); };
  const gates = tp.err ? [] : tp.cases.map((o, i) => gate2a(o, kit[i], { sigmoid: true })), coreGate = tp.err ? {} : gate2a(tp.core, kit[2], { sigmoid: true });
  row(`c2-tattn loads: R14 runs its three frames against selftest.output (max |Δ| ${tp.r14?.toExponential(2)} ≤ 1e-4)`, () => tp.r14 > 0 && tp.r14 <= 1e-4 && tp.sigmoid && tp.W === TW && tp.H === TH);
  row('the cases file covers all frames, two frames and the current frame alone', () => json(TC.cases.map(k => k.avail)) === '[[1,1,1],[0,1,1],[0,0,1]]' && kit.every(k => k.length === 2 * TW * TH));
  TC.cases.forEach((k, i) => row(`c2-tattn, frames available ${json(k.avail)}: the clip forward = the kit's PyTorch (max |Δ| ${gates[i]?.max.toExponential(2)} ≤ 1e-4, p99 ${gates[i]?.p99.toExponential(2)} ≤ 2e-5)`, () => gates[i].pass));
  row('an unavailable frame and its slot are never read: NaN or no image there, NaN in the arena\'s slots, the same bits', () => tp.nan && tp.nanOld && tp.nanShows);
  row('dependence set: changing a frame changes the output exactly when that frame is available', () => tp.dep.length === 12 && tp.dep.every(d => d.changed === d.avail));
  row('one image without a clip = the clip with only the current frame available, bit for bit', () => tp.single);
  row('a clip without its current frame, or with the wrong number of frames or flags, throws', () => /current/.test(tp.throws.avail) && /3 frames/.test(tp.throws.short) && /3 frames/.test(tp.throws.flags));
  const wrong = (t, i, len) => typeof t === 'string' && t.includes(`frame ${i} `) && t.includes(`${len} values`) && t.includes(`${TW * TH}`);
  row('a frame that is short, too long or absent, or a three-frame tensor given as the one image, throws naming the frame and both lengths; an unavailable one is not looked at, and the right lengths still run',
    () => wrong(tp.lengths.short, 1, TW * TH - 1) && wrong(tp.lengths.over, 0, TW * TH + 1) && wrong(tp.lengths.none, 0, 0) && wrong(tp.lengths.tile, 2, 3 * TW * TH) && tp.lengths.unread && tp.lengths.good);
  row('the same in a worker, which then runs a right clip and a right image as this thread does, bit for bit', () => wrong(tp.workerLengths.short, 1, TW * TH - 1) && wrong(tp.workerLengths.tile, 2, 3 * TW * TH) && tp.workerLengths.good);
  row('the feature map of a frame-scope tap is the current frame\'s', () => tp.featCur);
  row('clips in a worker = this thread bit for bit in the three cases; the frames are copied, a clip without its current frame is an error there too', () => tp.workers.length === 3 && tp.workers.every(Boolean) && tp.workersKeep && /current/.test(tp.workerThrows));
  row('all past frames unavailable = the same model for one frame (count 1, bias_t [heads, 1]), bit for bit', () => tp.one.same && tp.one.r14 <= 1e-4 && tp.one.frames.count === 1);
  row('a key/value source that is a concat of two convs: the same bits in the three cases', () => tp.split);
  row(`a feature that is a member of that concat, whose buffer holds three frames: the map is the current frame's in the three cases and on one image, bit for bit (the oldest frame's is ${tp.tap?.old.toExponential(2)} off)`,
    () => tp.tap.feature === 'bott.kv' && tp.tap.slots === 3 && tp.tap.cur && tp.tap.image && tp.tap.maps && tp.tap.old > 0.1);
  row('T slots for the key/value source only: c.tSlotted is bott.kvg\'s buffer, bott.q has one of its own, c.frameOps = the frame-scope ops in graph order',
    () => tp.plan.T === 3 && json(tp.plan.slotted) === '[["bott.kvg"]]' && json(tp.plan.qOwn) === '["bott.q"]' && json(tp.plan.frameOps) === json(TM.model.graph.ops.filter(o => o.scope === 'frame').map(o => o.id)));
  row('segArenaBytes grows by two slots of 17x32x32 floats over the one-frame model (GPU: and two more 64x64 input buffers; CPU: and 18 token logits), and is what segAllocArena allocates',
    () => tp.plan.gpu === 2 * 4 * (17 * 32 * 32 + 64 * 64) && tp.plan.cpu === 2 * 4 * 17 * 32 * 32 + 8 * 18 && tp.plan.made);
  row('segPickTile holds a buffer with its T slots against the single-buffer limit', () => json(tp.maxBuf) === '[64,null]');
  row('a one-frame model has no slots and no frame-scope ops', () => json(tp.static) === '[1,0,0]');
  row(`segmentWithModelCore on one image = the [0,0,1] case (max |Δ| ${coreGate.max?.toExponential(2)} ≤ 1e-4), in the workers`, () => coreGate.max <= 1e-4 && tp.corePath === 'cpu-workers');
  row('analyze() with c2-tattn segments one image', () => json(tp.analyze) === '["cpu-workers",48]');
  const caveat = l => l.length === 1 && l[0].startsWith('!!! ') && /reads 3 frames/.test(l[0]) && /one image at a time/.test(l[0]) && /current frame only/.test(l[0]);
  row(`analyze() says once that c2-tattn reads 3 frames and runs with the current one only, the core itself does not, a one-frame model has no such line: ${tp.says?.['c2-tattn'][0]}`,
    () => caveat(tp.says['c2-tattn']) && tp.says['c2-conv'].length === 0 && tp.coreSays.length === 0);
  record('Load model says the same once for c2-tattn, and nothing of the kind for the one-frame fixtures', !ld.err && caveat(ld['c2-tattn'].says) && ALL.every(([k]) => k === 'c2-tattn' || ld[k].says.length === 0), json(ld));
  if (tp.gpuSkip) { gpuSkip = gpuSkip || tp.gpuSkip; results.push({ id: 'a tattn model on the GPU, and what the GPU leaves to the CPU', skipped: true, detail: tp.gpuSkip }); console.log(`  SKIP the tattn GPU rows NOT checked: ${tp.gpuSkip}`); }
  else {
    const gg = tp.err ? {} : gate2a(tp.gpu.out, tp.core, { sigmoid: true });
    row(`c2-tattn, two runs on one image with Use GPU acceleration on: both on the GPU without a warning, = the CPU within §4.6 (max |Δ| ${gg.max?.toExponential(2)})`,
      () => tp.gpu.gpuOk === true && json(tp.gpu.paths) === '["gpu","gpu"]' && tp.gpu.same && gg.pass && tp.gpu.lines.length === 0 && tp.gpu.alive);
    for (const [k, label, parts] of [['wide', 'a tattn of head dimension 130', ['op x ', '130', '128']], ['long', 'a tattn over 33 frames', ['33 frames', '32']]])
      row(`${label} still falls back from the GPU to the CPU: unsupported, the CPU's result, one !!! line with the reason, no GPU self-test`, () => { const q = tp.beyond[k], says = t => parts.every(s => t.includes(s));
        return q.el.eligible === false && q.el.reason === 'unsupported' && says(q.el.why) && q.path === 'cpu-workers' && q.same && q.lines.length === 1 && says(q.lines[0]) && !q.selfTest; });
  }

  // 12. G2e, the heavy run (WEBSMLM_C2_BIG=1: a 135 MB file and some GB of memory): a 3x3 conv of 1940 -> 1940 channels between two
  // 1x1 convs, more parameters than contract 1's cap. Every weight is a product and none is 0, so the outputs have a closed form,
  // sigmoid(±gain · (kernel * image)), which is wrong as soon as part of the weights is.
  const bigId = 'G2e: a model of 33.88 M parameters loads, passes its self-test and runs one tile';
  if (process.env.WEBSMLM_C2_BIG !== '1') {
    // not "SKIP": run-suite.mjs would report the whole test as skipped
    console.log('  --   G2e heavy run (33.88 M parameters) not done; to do it: WEBSMLM_C2_BIG=1 node tests/cpu/test-segmodel-c2.mjs');
    results.push({ id: bigId, skipped: true, detail: 'set WEBSMLM_C2_BIG=1' });
  } else {
    const C = 1940, draw = (s => () => (s = (s * 1103515245 + 12345) >>> 0) / 4294967296)(23), K = [0.02, 0.1, 0.05, 0.12, 0.4, 0.08, 0.06, 0.1, 0.07];
    const v = Array.from({ length: C }, () => (draw() < 0.5 ? -1 : 1) * (0.5 + draw())), u = Array.from({ length: C }, () => (draw() < 0.5 ? -1 : 1)), gain = v.reduce((s, a) => s + a * a, 0) / C;
    const weight = (o, i) => (o.id === 'in' ? v[i] : o.id === 'mid' ? u[Math.floor(i / (9 * C))] * v[Math.floor(i / 9) % C] * K[i % 9] / C : (i < C ? 1 : -1) * u[i % C] / C);
    const image = n => Array.from({ length: n * n }, () => Math.fround(4 * draw() - 2));
    const expected = (x, n) => [1, -1].flatMap(sign => x.map((_, i) => {
      let s = 0; for (let k = 0; k < 9; k++) { const yy = Math.floor(i / n) + Math.floor(k / 3) - 1, xx = i % n + k % 3 - 1; if (yy >= 0 && yy < n && xx >= 0 && xx < n) s += K[k] * x[yy * n + xx]; }
      return 1 / (1 + Math.exp(-sign * gain * s));
    }));
    const dir = mkdtempSync(join(tmpdir(), 'webSMLM-c2-big-'));
    try {
      const path = join(dir, 'c2-big.safetensors'), self = image(32), x = image(32);
      const file = synth('2', { ops: [conv('in', 'input', 1, C), { ...conv('mid', 'in', C, C), k: 3 }, conv('head', 'mid', C, 2)], weight, halo: 1, tile: 32, input: self, output: expected(self, 32) });
      writeFileSync(path, file);
      await page.evaluate(async () => { await setRememberSegModels(false); const i = document.createElement('input'); i.type = 'file'; i.id = '__big'; document.body.append(i); });
      await page.locator('#__big').setInputFiles(path);
      const r = await page.evaluate(async x => {
        const n1 = logHistory.length, t0 = performance.now(), m = await loadSegModel(document.getElementById('__big').files[0]), t1 = performance.now();
        if (!m) return { err: logHistory.slice(n1).map(e => e.text).filter(t => t.startsWith('!!!')).join(' | ') };
        const f = await segForwardCpu(m, Float32Array.from(x), 32, 32);
        return { params: m.paramCount, r14: m.selftest.maxDiff, loadS: (t1 - t0) / 1000, runS: (performance.now() - t1) / 1000, tiles: f.tiles, path: f.path, maps: Array.from(f.maps) };
      }, x).catch(e => ({ err: e.message }));
      const g = r.err ? {} : gate2a(r.maps, expected(x, 32), { sigmoid: true });
      record(`${bigId}: ${(file.length / 1e6).toFixed(1)} MB, ${r.params} parameters; load with the self-test ${r.loadS?.toFixed(1)} s (max |Δ| ${r.r14?.toExponential(2)}), one 32 px tile ${r.runS?.toFixed(1)} s (max |Δ| ${g.max?.toExponential(2)} from the closed form)`,
        r.params > 33554432 && r.r14 <= 1e-4 && r.tiles === 1 && g.pass === true, json({ ...r, maps: undefined, ...g }));
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
} finally { await browser.close(); }

writeResults('test-segmodel-c2', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log(`Contract-2 segmentation model checks passed${gpuSkip ? '; the GPU row was SKIPPED, not checked' : ''}.`);
