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
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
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
} finally { await browser.close(); }

writeResults('test-segmodel-c2', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log(`Contract-2 segmentation model checks passed${gpuSkip ? '; the GPU row was SKIPPED, not checked' : ''}.`);
