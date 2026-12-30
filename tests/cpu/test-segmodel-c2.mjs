#!/usr/bin/env node
// Contract-2 segmentation model files (webSMLM.html, MODULE: segmodel; design v3 §4.1, §4.5, §4.7; rulings RP1, RP2):
//   1. fixtures A and B relabelled as contract 2 load and run bit for bit as their contract-1 files (forward, feature map,
//      buffer plan); c2-conv's forward matches its own selftest.output; the c2 fixtures with ops this build lacks are refused
//      naming the op (R7)
//   2. the contract-2 header refusals (R3, R6, R7, R7f) by id and offending value; contract 1 still refuses input.frames
//      (R6) and an op's scope (R8)
//   3. the caps that are contract-1 only: op count, parameters, channels, level (contract 2: at most 16), file size
//      (parseSegModel and Load model); a 20,000-op graph compiles in < 2 s
//   4. G2c: an unknown op throws, naming it, in segTileHalo, segForwardTile and, with WebGPU, segGpuCacheFor and
//      segGpuEncodeTile (without an adapter that row is SKIPPED with the remediation, never a plain pass)
//   5. G2d (RP4): the CPU path, the workers and the GPU plan use segTilePlan(N, canonical tile, halo) whatever the target
//      budget; one-tile images = the single-tile forward, a conv-only graph tiled = untiled, bit for bit; the worker count
//      adapts, the tile never does; over the hard budget the run and the load are refused (R13m) before any tile runs
//   6. R14 (RP9): deferred by parseSegModel, run in a segmentation worker by Load model with a progress line, dropped when a
//      newer action started; on this thread without workers and in analyze()
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { FIXTURES, C2_FIXTURES, b64, readSegModel, writeSegModel, cloneSegModel, asContract2, readLogLines } from '../lib/segmodel-fixture.mjs';

const fileA = readFileSync(FIXTURES.A.model), fileB = readFileSync(FIXTURES.B.model);
const A = readSegModel(fileA), B = readSegModel(fileB);
const OLD_OPS = ['conv2d', 'maxpool2d', 'upsample2d', 'concat'];
const HEADS = [{ name: 'foreground', from: 'head', channel: 0, act: 'sigmoid' }, { name: 'distance', from: 'head', channel: 1, act: 'sigmoid' }];
const json = v => JSON.stringify(v);

// A model with fixture A's header and the given graph (every tensor F32; head = the output conv and the OOD feature).
// weight(op, i): the i-th weight of a conv (biases 0). Self-test output defaults to sigmoid(0) = 0.5 (zero head weights).
function synth(contract, { ops, weight = () => 0, D = 0, halo = 2 ** D, tile, W = 32, H = 32, input, output, windowPx }) {
  const P = 2 ** D, m = contract === '2' ? asContract2(A, { canonicalTile: tile ?? 2 * halo + P, halo }) : cloneSegModel(A), md = m.model;
  md.id = 'synth'; md.name = 'Synthetic';
  md.input.pad.multiple = P;
  md.graph = { ops, outputs: HEADS };
  md.ood = { ...md.ood, feature: 'head', window_px: windowPx ?? Math.max(64, P), n_reference: 8 };
  const n = W * H, t = (name, shape, a) => ({ name, dtype: 'F32', shape, bytes: Buffer.from(Float32Array.from(a).buffer) });
  m.tensors = [
    ...ops.filter(o => o.op === 'conv2d').flatMap(o => [
      t(o.id + '.weight', [o.cout, o.cin, o.k, o.k], Array.from({ length: o.cout * o.cin * o.k * o.k }, (_, i) => weight(o, i))),
      t(o.id + '.bias', [o.cout], new Array(o.cout).fill(0))]),
    t('ood.mean', [2], [0, 0]), t('ood.std', [2], [1, 1]), t('ood.reference', [8, 2], new Array(16).fill(0)),
    t('selftest.input', [1, 1, H, W], input ?? new Array(n).fill(0)), t('selftest.output', [1, 2, H, W], output ?? new Array(2 * n).fill(0.5)),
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
  for (const [name, f] of Object.entries(C2_FIXTURES)) {
    if (name === 'c2-conv') continue;
    const o = readSegModel(readFileSync(f.model)).model.graph.ops.find(x => !OLD_OPS.includes(x.op));
    refused(`${name} (needs ${o.op}, which this build does not run yet)`, await parse(readFileSync(f.model)), 'R7', [`"${o.op}"`, o.id, 'conv2d, maxpool2d, upsample2d, concat']);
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
  refused('unknown key in input.frames', await parse(edit2(m => { m.model.input.frames.fps = 10; })), 'R6', ['input.frames.fps', 'is not a contract-2 key']);
  refused('input.frames.interval_s with one frame', await parse(edit2(m => { m.model.input.frames.interval_s = { min: 1, max: 2 }; })), 'R6', ['input.frames.interval_s']);
  refused('input.frames.count 2', await parse(edit2(m => { m.model.input.frames.count = 2; })), 'R7f', ['this build runs one frame per model, not 2']);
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
} finally { await browser.close(); }

writeResults('test-segmodel-c2', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log(`Contract-2 segmentation model checks passed${gpuSkip ? '; the GPU row was SKIPPED, not checked' : ''}.`);
