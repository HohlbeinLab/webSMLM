#!/usr/bin/env node
// Segmentation model files (contract 1): the sniff is disjoint from the movie formats, both fixtures
// parse with a passing CPU self-test, and every load-time refusal R0-R14 and R13c (spec §3.9) gives its exact
// text when built from fixture A or B by tests/lib/segmodel-fixture.mjs. Also: a tensor read at a misaligned
// offset, the F16 table against Float16Array, the I8 dequantisation, a page without crypto.subtle, and the
// compiled operation count (macPerPx) that R13c bounds. R0, R13 and R13c have contract-2 twins: those caps are contract 1's
// only (the rest of contract 2 is tests/cpu/test-segmodel-c2.mjs).
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, TREF_SRC, b64, readSegModel, writeSegModel, asContract2 } from '../lib/segmodel-fixture.mjs';

const fileA = readFileSync(FIXTURES.A.model), fileB = readFileSync(FIXTURES.B.model);
const A = readSegModel(fileA), B = readSegModel(fileB);
const clone = m => ({ metadata: { ...m.metadata }, model: structuredClone(m.model), tensors: m.tensors.map(t => ({ ...t, bytes: Buffer.from(t.bytes) })) });
const withModel = (base, edit, opts) => { const m = clone(base); edit(m.model); return writeSegModel(m, opts); };
const withMeta = (base, edit, opts) => { const m = clone(base); edit(m.metadata); return writeSegModel(m, opts); };
const withTensors = (base, edit, opts) => { const m = clone(base); m.tensors = edit(m.tensors) || m.tensors; return writeSegModel(m, opts); };
const f32 = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeFloatLE(x, 4 * i)); return b; };
const op = (m, id) => m.graph.ops.find(o => o.id === id);
const F = 'v.safetensors', REFUSED = '!!! Load model: ' + F + ' ';
const TAIL = {
  R5: '— download or export the file again.', R6: '— re-export it with tools/segmodel.',
  R11: '; contract 1 accepts F32, F16, and I8 with <op>.weight_scale — re-export it.',
};

const { browser, page } = await launchPage({ headless: true });
const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const parse = (buf, opts = {}, withWts = false) => page.evaluate(async ({ b, name, opts, withWts }) => {
  const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0));
  try {
    const m = await parseSegModel(bytes.buffer, name, opts);
    return { ok: true, key: m.key, D: m.compiled.D, halo: m.compiled.halo, mac: m.compiled.macPerPx, maxDiff: m.selftest.maxDiff, wts: withWts ? Array.from(m.wts) : null };
  } catch (e) { return { ok: false, msg: e.message }; }
}, { b: b64(buf), name: F, opts, withWts });
try {
  // 1. The sniff: no movie/table format reads as a safetensors file; a fixture does.
  const heads = {
    'TIFF LE': [0x49, 0x49, 0x2A, 0, 8, 0, 0, 0, 0], 'TIFF BE': [0x4D, 0x4D, 0, 0x2A, 0, 0, 0, 8, 0],
    BigTIFF: [0x49, 0x49, 0x2B, 0, 8, 0, 0, 0, 0x10], ND2: [0xDA, 0xCE, 0xBE, 0x0A, 0, 0, 0, 0, 0],
    FITS: [...Buffer.from('SIMPLE  =')], JSON: [...Buffer.from('{"a": 1} ')], CSV: [...Buffer.from('id,frame,')],
  };
  const sniff = await page.evaluate(({ heads, a, size }) => {
    const o = {}; for (const [k, h] of Object.entries(heads)) o[k] = stSniff(new Uint8Array(h), 4096);
    o.fixtureA = stSniff(new Uint8Array(a), size); return o;
  }, { heads, a: [...fileA.subarray(0, 9)], size: fileA.length });
  for (const k of Object.keys(heads)) record(`sniff ${k} is not a model`, sniff[k] === false, JSON.stringify(sniff[k]));
  record('sniff fixture A is a model', sniff.fixtureA === true, JSON.stringify(sniff.fixtureA));

  // 2. Both fixtures parse and pass their own CPU self-test.
  const pa = await parse(fileA), pb = await parse(fileB);
  record(`fixture A parses (key ${pa.key}, D ${pa.D}, self-test max difference ${pa.maxDiff?.toExponential(2)})`, pa.ok && /^[0-9a-f]{12}$/.test(pa.key) && pa.D === 2 && pa.maxDiff <= 1e-4, JSON.stringify(pa).slice(0, 300));
  record(`fixture B parses (key ${pb.key}, D ${pb.D}, self-test max difference ${pb.maxDiff?.toExponential(2)})`, pb.ok && /^[0-9a-f]{12}$/.test(pb.key) && pb.D === 3 && pb.maxDiff <= 1e-4, JSON.stringify(pb).slice(0, 300));
  const rewritten = await parse(writeSegModel(clone(A)));
  record('fixture A rewritten by the test writer parses', rewritten.ok, JSON.stringify(rewritten).slice(0, 300));

  // 3. Every refusal. exact: the whole message; starts/ends/contains: parts of it; match: a RegExp.
  const R6 = (path, why) => ({ exact: `${REFUSED}has an invalid model description (${path}: ${why}) ${TAIL.R6}` });
  const R11 = (name, why) => ({ exact: `${REFUSED}tensor ${name}: ${why}${TAIL.R11}` });
  const R5 = what => ({ exact: `${REFUSED}is damaged (${what} does not match) ${TAIL.R5}` });
  const variants = [
    ['R0', fileA, { maxFileBytes: 1000 }, { starts: REFUSED + 'is ', ends: ', over the 256 MB limit for model files — use a smaller model.' }],
    ['R1a', Buffer.concat([Buffer.from([0x49, 0x49, 0x2A, 0, 8, 0, 0, 0, 0]), Buffer.alloc(4087)]), {},
      { exact: REFUSED + 'is not a safetensors file (bad header length or no "{") — choose a .safetensors file written by tools/segmodel.' }],
    ['R1b', fileA.subarray(0, fileA.length - 1), {}, { starts: REFUSED + 'is not a safetensors file (the data buffer is' }],
    // a dtype is looked up among the table's own keys: inherited names are unknown dtypes, not a NaN size
    ['R1c dtype constructor', writeSegModel(clone(A), { mutateHeader: h => { h['head.bias'].dtype = 'constructor'; } }), {},
      { exact: REFUSED + 'is not a safetensors file (tensor head.bias: unknown dtype constructor) — choose a .safetensors file written by tools/segmodel.' }],
    ['R1d dtype __proto__', writeSegModel(clone(A), { mutateHeader: h => { h['head.bias'].dtype = '__proto__'; } }), {},
      { exact: REFUSED + 'is not a safetensors file (tensor head.bias: unknown dtype __proto__) — choose a .safetensors file written by tools/segmodel.' }],
    ['R2', withMeta(A, m => { m.format = 'other'; }), {},
      { exact: REFUSED + 'is a safetensors file but not a webSMLM segmentation model — export it with tools/segmodel.' }],
    ['R3', withMeta(A, m => { m.contract = '3'; }), {},
      { exact: REFUSED + 'is contract 3; this build reads contract 1 and 2 models — update webSMLM, or re-export the model for contract 1 or 2.' }],
    ['R4', writeSegModel(clone(A), { modelText: '{not json' }), {},
      { starts: REFUSED + 'has an invalid model description (', contains: 'JSON', ends: ') — re-export it with tools/segmodel.' }],
    ['R5a', withModel(A, m => { m.name = 'Changed'; }, { rehash: false }), {}, R5('model_sha256')],
    ['R5b', withTensors(A, ts => { const t = ts[ts.length - 1]; t.bytes[t.bytes.length - 1] ^= 1; }, { rehash: false, modelText: A.modelText }), {}, R5('data_sha256')],
    ['R5c', writeSegModel(clone(A), { mutateHeader: h => {
      const x = h['enc0.conv1.weight'], y = h['dec0.conv1.weight']; [x.data_offsets, y.data_offsets] = [y.data_offsets, x.data_offsets]; } }), {}, R5('tensor table')],
    ['R6a', withModel(A, m => { m.name = 'a!!!b'; }), {}, R6('name', 'contains "!!!"')],
    ['R6b', withModel(A, m => { m.description = 'bell\u0007'; }), {}, R6('description', 'contains a control character')],
    ['R6c', withModel(A, m => { m.input.pixel_size_nm.min = 5; }), {}, R6('input.pixel_size_nm.min', 'must be a number from 10 to 1000')],
    ['R6d', withModel(A, m => { m.input.extra = 1; }), {}, R6('input.extra', 'is not a contract-1 key')],
    ['R7', withModel(A, m => { m.graph.ops[0].op = 'conv_transpose2d'; }), {},
      { exact: REFUSED + 'uses op "conv_transpose2d" (node enc0.conv0), which contract 1 does not have — export with conv2d, maxpool2d, upsample2d and concat only.' }],
    ['R8', withModel(A, m => { op(m, 'dec1.up').align_corners = true; }), {},
      { exact: REFUSED + "node dec1.up: align_corners=true is not supported — export with nn.Upsample(mode='bilinear', align_corners=False)" }],
    ['R9', withModel(A, m => { m.graph.outputs[0].from = 'dec0.conv1'; }), {},
      { exact: REFUSED + 'has an invalid graph (node dec0.conv1: output "foreground" must come from a conv2d that no other op reads) — re-export it with tools/segmodel.' }],
    ['R10a', withModel(A, m => { m.postprocess.id = 'flow-euler'; }), {},
      { exact: REFUSED + 'asks for post-processing "flow-euler", which this build does not have (known: distance-watershed, flow-tracking) — update webSMLM.' }],
    // a header value equal to R6's own phrase is header text all the same: its "!!!" is spread out
    ['R10 bangs', withModel(A, m => { m.postprocess.id = 'contains "!!!"'; }), {},
      { exact: REFUSED + 'asks for post-processing "contains "! ! !"", which this build does not have (known: distance-watershed, flow-tracking) — update webSMLM.' }],
    ['R10b', withModel(A, m => { m.postprocess.params.extra = 1; }), {},
      { exact: REFUSED + 'post-processing parameter "extra" is not known for distance-watershed — re-export it with tools/segmodel.' }],
    ['R11a', withTensors(A, ts => ts.map(t => t.name === 'head.bias' ? { name: t.name, dtype: 'BF16', shape: [2], bytes: Buffer.alloc(4) } : t)), {},
      { exact: `${REFUSED}tensor head.bias: dtype BF16 is not allowed${TAIL.R11}` }],
    ['R11b', withTensors(A, ts => [...ts, { name: 'head.weight_zero_point', dtype: 'F32', shape: [2], bytes: Buffer.alloc(8) }]), {},
      { starts: REFUSED + 'tensor head.weight_zero_point: is not a contract-1 tensor name;' }],
    ['R11c', withTensors(B, ts => ts.filter(t => t.name !== 'enc0.conv0.weight_scale')), {},
      { starts: REFUSED + 'tensor enc0.conv0.weight: I8 needs enc0.conv0.weight_scale;' }],
    ['R11d', withTensors(A, ts => [...ts, { name: 'enc0.conv0.weight_scale', dtype: 'F32', shape: [4], bytes: Buffer.alloc(16) }]), {},
      { starts: REFUSED + 'tensor enc0.conv0.weight_scale: is only allowed with an I8 weight;' }],
    ['R12', withTensors(A, ts => ts.map(t => t.name === 'head.bias' ? { ...t, bytes: f32(NaN, 0) } : t)), {},
      { exact: REFUSED + 'contains non-finite values in head.bias — re-export it.' }],
    ['R13a', fileA, { maxParams: 100 }, { exact: REFUSED + 'has 0.01 M parameters, over the 33.5 M limit of this runtime — use a smaller model.' }],
    ['R13m', fileA, { cpuArenaBudget: 1024 },
      { starts: REFUSED + 'needs ', ends: 'of working memory for its smallest tile, over the 0 MB per segmentation worker — use a smaller model.' }],
    ['R13w', fileA, { availBytes: 1000, copies: 3 },
      { starts: REFUSED + 'needs ', ends: 'for its weights (3 copies), over the memory budget — free memory or raise Total memory budget.' }],
    ['R14', withTensors(A, ts => { const t = ts.find(x => x.name === 'selftest.output'); t.bytes.writeFloatLE(t.bytes.readFloatLE(0) + 1, 0); }), {},
      { match: /^!!! Load model: v\.safetensors failed its self-test on the CPU \(max difference [0-9.e+-]+, allowed 1\.00e-4\) — this build computes the model differently; report it with the file\.$/ }],
    // paths the table above does not reach: missing keys, compile-time R6, header text as a log injection, shapes
    ['R3b', writeSegModel(clone(A), { mutateHeader: h => { delete h.__metadata__.contract; } }), {},
      { exact: REFUSED + 'is contract (none); this build reads contract 1 and 2 models — update webSMLM, or re-export the model for contract 1 or 2.' }],
    ['R4b', writeSegModel(clone(A), { mutateHeader: h => { delete h.__metadata__.model; } }), {},
      { starts: REFUSED + 'has an invalid model description (', contains: 'JSON', ends: ') — re-export it with tools/segmodel.' }],
    ['R6e', withModel(A, m => { delete m.version; }), {}, R6('version', 'is missing')],
    ['R6f', withModel(A, m => { m.graph.ops[1].id = 'enc0.conv0'; }), {}, R6('graph.ops[1].id', '"enc0.conv0" is used twice')],
    // header text in a refusal: control characters blanked, runs of 3+ "!" spread out, values cut at 120 characters
    ['R6g', withModel(A, m => { m.input['x\n!!!'] = 1; }), {}, R6('input.x ! ! !', 'is not a contract-1 key')],
    ['R6i defuse', withModel(A, m => { m.input['a!!b!!!c'] = 1; }), {}, R6('input.a!!b! ! !c', 'is not a contract-1 key')],
    ['R6j truncate', withModel(A, m => { m.input['k'.repeat(200)] = 1; }), {}, R6('input.' + 'k'.repeat(114) + '…', 'is not a contract-1 key')],
    ['R11j truncate', withTensors(A, ts => [...ts, { name: 'z'.repeat(150), dtype: 'F32', shape: [2], bytes: Buffer.alloc(8) }]), {},
      { starts: REFUSED + 'tensor ' + 'z'.repeat(120) + '…: is not a contract-1 tensor name;' }],
    ['R6h', withModel(A, m => { m.ood.window_px = 66; }), {}, R6('ood.window_px', '66 is not a multiple of 2^D = 4')],
    ['R10c', withModel(A, m => { delete m.postprocess.params.h_min; }), {}, R6('postprocess.params.h_min', 'is missing')],
    ['R10d', withModel(A, m => { m.postprocess.params.fg_threshold = 0.99; }), {}, R6('postprocess.params.fg_threshold', 'must be a number from 0.05 to 0.95')],
    ['R10e', withModel(A, m => { m.graph.outputs[1].name = 'dist'; }), {}, R6('graph.outputs', 'distance-watershed needs outputs named foreground and distance')],
    ['R11e', withTensors(A, ts => [...ts, { name: 'enc0.pool.weight', dtype: 'F32', shape: [1], bytes: f32(1) }]), {},
      { starts: REFUSED + 'tensor enc0.pool.weight: belongs to a maxpool2d op, which has no weights;' }],
    ['R11f', withTensors(A, ts => ts.map(t => t.name === 'ood.std' ? { ...t, bytes: Buffer.alloc(t.bytes.length) } : t)), {},
      { starts: REFUSED + 'tensor ood.std: values must be > 0;' }],
    ['R11g', withTensors(A, ts => ts.map(t => t.name === 'selftest.input' ? { ...t, shape: [1, 1, 30, 32], bytes: Buffer.alloc(3840) } : t)), {},
      { starts: REFUSED + 'tensor selftest.input: shape [1,1,30,32] should be [1, 1, h, w] with h and w multiples of 4 from 32 to 256;' }],
    ['R11h', withTensors(B, ts => ts.map(t => t.name === 'enc0.conv0.weight_scale' ? { ...t, shape: [3], bytes: Buffer.alloc(12) } : t)), {},
      { starts: REFUSED + 'tensor enc0.conv0.weight_scale: shape [3] should be [6];' }],
    ['R11i', withTensors(A, ts => ts.filter(t => t.name !== 'ood.std')), {}, { starts: REFUSED + 'tensor ood.std: missing;' }],
  ];
  for (const [id, buf, opts, want] of variants) {
    const r = await parse(buf, opts), msg = r.ok ? '(parsed)' : r.msg;
    const ok = !r.ok && (want.exact === undefined || msg === want.exact) && (want.starts === undefined || msg.startsWith(want.starts))
      && (want.ends === undefined || msg.endsWith(want.ends)) && (want.contains === undefined || msg.includes(want.contains))
      && (want.match === undefined || want.match.test(msg));
    record(`refusal ${id}`, ok, msg);
  }

  // 4. A tensor at an offset that is not a multiple of its element size is copied, not mis-read.
  const first = B.tensors.find(t => t.name === 'enc0.conv0.weight');
  const rest = [...B.tensors.filter(t => t !== first)].sort((a, b) => ({ F32: 4, I8: 1 }[b.dtype] - { F32: 4, I8: 1 }[a.dtype]) || (a.name < b.name ? -1 : 1));
  const shifted = writeSegModel({ ...clone(B), tensors: [first, ...rest].map(t => ({ ...t, bytes: Buffer.from(t.bytes) })) }, { order: 'given' });
  const [m0, m1] = [await parse(fileB, {}, true), await parse(shifted, {}, true)];
  record('misaligned F32 tensors read correctly', m1.ok && m0.ok && m1.wts.length === m0.wts.length && m1.wts.every((v, i) => v === m0.wts[i]), JSON.stringify(m1).slice(0, 200));

  // 4b. R14's forward pass can run elsewhere (runSelfTest), and segRunAsync can be stopped.
  const hooks = await page.evaluate(async ({ b }) => {
    const buf = Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer;
    const viaHook = await parseSegModel(buf, 'v.safetensors', { runSelfTest: async (m, input, W, H) => { const out = m.selftest.output.slice(); return out; } });
    let msg = null;
    try { await parseSegModel(buf, 'v.safetensors', { runSelfTest: async (m) => new Float32Array(m.selftest.output.length) }); } catch (e) { msg = e.message; }
    const gen = () => (function* () { yield 1; yield 2; return 5; })();
    // R14 on this thread keeps its feature map for the GPU self-test; a hook that returns only the outputs leaves it unset
    const here = await parseSegModel(buf, 'h.safetensors'), s = here.selftest, l = here.compiled.featLevel;
    const ref = segRunSync(segForwardTile(here.compiled, here.wts, s.input, s.W, s.H)).feat;
    const feat = { len: s.feat ? s.feat.length : -1, want: here.compiled.featCh * (s.W >> l) * (s.H >> l),
      same: s.feat instanceof Float32Array && s.feat.length === ref.length && s.feat.every((v, i) => Object.is(v, ref[i])), hook: viaHook.selftest.feat == null };
    return { hookDiff: viaHook.selftest.maxDiff, badHook: msg, done: await segRunAsync(gen()), stopped: await segRunAsync(gen(), () => true), feat };
  }, { b: b64(fileA) });
  record('runSelfTest hook: its output is what R14 compares', hooks.hookDiff === 0 && /failed its self-test on the CPU/.test(hooks.badHook), JSON.stringify(hooks));
  record(`R14 on this thread keeps its feature map (selftest.feat, ${hooks.feat.len} values = a fresh forward's, bit for bit); a runSelfTest hook leaves it unset`,
    hooks.feat.len === hooks.feat.want && hooks.feat.same && hooks.feat.hook, JSON.stringify(hooks.feat));
  record('segRunAsync: returns the generator value, or null once stopped', hooks.done === 5 && hooks.stopped === null, JSON.stringify(hooks));

  // 4c. R13's working-memory check sizes the larger of the smallest tile and the self-test's own W x H: a valid
  // D=0 file (halo 0, so smallest tile 1 x 1) whose self-test runs a 4096-channel op at 256 x 256 is refused
  // as R13m before any tile is allocated (R14 would allocate about 1 GiB).
  const px = 256 * 256;
  const hostile = (() => {
    const m = clone(A), md = m.model;
    md.id = 'hostile-d0'; md.name = 'Hostile D0'; md.input.pad.multiple = 1;
    md.graph = { ops: [{ id: 'wide', op: 'conv2d', in: ['input'], cin: 1, cout: 4096, k: 1, act: 'relu' },
                       { id: 'head', op: 'conv2d', in: ['wide'], cin: 4096, cout: 2, k: 1, act: 'none' }],
      outputs: [{ name: 'foreground', from: 'head', channel: 0, act: 'sigmoid' }, { name: 'distance', from: 'head', channel: 1, act: 'sigmoid' }] };
    md.ood = { feature: 'head', window_px: 64, k: 3, metric: 'rms-standardised', threshold: 1, margin: 1.1, n_reference: 8, n_calibration: 0 };
    const zeros = n => Buffer.alloc(n), f32s = (n, v) => Buffer.from(new Float32Array(n).fill(v).buffer);
    m.tensors = [
      { name: 'wide.weight', dtype: 'F16', shape: [4096, 1, 1, 1], bytes: zeros(2 * 4096) }, { name: 'wide.bias', dtype: 'F32', shape: [4096], bytes: zeros(4 * 4096) },
      { name: 'head.weight', dtype: 'F16', shape: [2, 4096, 1, 1], bytes: zeros(2 * 2 * 4096) }, { name: 'head.bias', dtype: 'F32', shape: [2], bytes: zeros(8) },
      { name: 'ood.mean', dtype: 'F32', shape: [2], bytes: zeros(8) }, { name: 'ood.std', dtype: 'F32', shape: [2], bytes: f32s(2, 1) },
      { name: 'ood.reference', dtype: 'F32', shape: [8, 2], bytes: zeros(64) },
      { name: 'selftest.input', dtype: 'F32', shape: [1, 1, 256, 256], bytes: zeros(4 * px) },
      { name: 'selftest.output', dtype: 'F32', shape: [1, 2, 256, 256], bytes: f32s(2 * px, 0.5) },   // zero weights and biases: sigmoid(0)
    ];
    return writeSegModel(m);
  })();
  // segArenaBytes for this graph at 256 x 256: IN 1 channel + the head's output buffer 2 channels + one scratch
  // slot for the 4096-channel op, 4 bytes each, plus the CPU conv scratch (32 B per pixel + 8 B per padded pixel).
  const arena = 4 * 1 * px + 4 * 2 * px + 4 * 4096 * px, need = arena + 32 * px + 8 * (256 + 2) * (256 + 2), budget = 64 * 1048576;
  const gb = x => (x / 1073741824).toFixed(2) + ' GB';
  const t0 = await page.evaluate(async ({ b, budget }) => {
    const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0)), Orig = Float32Array;
    let maxElems = 0;
    globalThis.Float32Array = new Proxy(Orig, { construct(t, args) { if (typeof args[0] === 'number') maxElems = Math.max(maxElems, args[0]); return Reflect.construct(t, args); } });
    const t = performance.now();
    try { await parseSegModel(bytes.buffer, 'v.safetensors', { cpuArenaBudget: budget }); return { ok: true, ms: performance.now() - t, maxElems }; }
    catch (e) { return { ok: false, msg: e.message, ms: performance.now() - t, maxElems }; }
    finally { globalThis.Float32Array = Orig; }
  }, { b: b64(hostile), budget });
  record('R13m sizes the self-test tile: hostile D=0 file refused as R13m',
    !t0.ok && t0.msg === `${REFUSED}needs ${gb(need)} of working memory for its smallest tile, over the 64 MB per segmentation worker — use a smaller model.` && need > budget,
    JSON.stringify(t0));
  record('R13m refusal allocates no tile (largest Float32Array < 8 MiB)', !t0.ok && t0.maxElems * 4 < 8 * 1048576, `${Math.round(t0.ms)} ms, largest Float32Array ${t0.maxElems * 4} bytes (arena would be ${need})`);
  // 4c-bis. R13c bounds the operations per input pixel (SEG_MAX_MAC_PER_PX), so the self-test (up to 256 x 256) cannot
  // run for hours. macWalk() is the independent sum over convs of cin*cout*k^2*4^-level, the level of a conv's input
  // plane walked from the description (input 0, maxpool +1, upsample -1), not from the compiler's own bookkeeping.
  const macWalk = desc => {
    const lvl = { input: 0 }; let sum = 0;
    for (const o of desc.graph.ops) {
      const l = lvl[o.in[0]];
      lvl[o.id] = o.op === 'maxpool2d' ? l + 1 : o.op === 'upsample2d' ? l - 1 : l;
      if (o.op === 'conv2d') sum += o.cin * o.cout * o.k * o.k / 4 ** l;
    }
    return sum;
  };
  await page.evaluate(src => (0, eval)(src), TREF_SRC);
  const v1 = await page.evaluate(() => { const { desc, tensors } = trefModel(4, 16, 2, 'bilinear'); return { desc, mac: segCompileGraph(desc, tensors).macPerPx }; });
  const macCap = await page.evaluate(() => typeof SEG_MAX_MAC_PER_PX === 'number' ? SEG_MAX_MAC_PER_PX : null);
  record(`compiled macPerPx = the independent sum: fixture A ${pa.mac}, fixture B ${pb.mac}, v1 topology trefModel(4,16,2) ${v1.mac} (${(v1.mac / 1e6).toFixed(3)} M)`,
    Math.abs(pa.mac - macWalk(A.model)) < 1e-6 && Math.abs(pb.mac - macWalk(B.model)) < 1e-6 && Math.abs(v1.mac - macWalk(v1.desc)) < 1e-6
    && v1.mac > 0.05e6 && v1.mac < 0.056e6, JSON.stringify({ A: [pa.mac, macWalk(A.model)], B: [pb.mac, macWalk(B.model)], v1: [v1.mac, macWalk(v1.desc)] }));
  record('R13c cap is 1 M MAC per pixel and the v1 topology is far below it', macCap === 1e6 && v1.mac * 10 < macCap, `cap ${macCap}, v1 ${v1.mac}`);
  // a valid D=0 chain of nine 3x3 convs of 128 channels (about 1.18 M parameters, so well inside R13) needs about
  // 1.18 M MAC per pixel; its 256 x 256 self-test would be 77 G MAC and 33 MB scratch tiles.
  const macHostile = (() => {
    const m = clone(A), md = m.model;
    md.id = 'hostile-mac'; md.name = 'Hostile MAC'; md.input.pad.multiple = 1;
    const ops = [{ id: 'conv0', op: 'conv2d', in: ['input'], cin: 1, cout: 128, k: 3, act: 'relu' }];
    for (let i = 1; i <= 8; i++) ops.push({ id: 'conv' + i, op: 'conv2d', in: ['conv' + (i - 1)], cin: 128, cout: 128, k: 3, act: 'relu' });
    ops.push({ id: 'head', op: 'conv2d', in: ['conv8'], cin: 128, cout: 2, k: 1, act: 'none' });
    md.graph = { ops, outputs: [{ name: 'foreground', from: 'head', channel: 0, act: 'sigmoid' }, { name: 'distance', from: 'head', channel: 1, act: 'sigmoid' }] };
    md.ood = { feature: 'head', window_px: 64, k: 3, metric: 'rms-standardised', threshold: 1, margin: 1.1, n_reference: 8, n_calibration: 0 };
    const zeros = n => Buffer.alloc(n), f32s = (n, v) => Buffer.from(new Float32Array(n).fill(v).buffer);
    m.tensors = [
      ...ops.flatMap(o => [{ name: o.id + '.weight', dtype: 'F16', shape: [o.cout, o.cin, o.k, o.k], bytes: zeros(2 * o.cout * o.cin * o.k * o.k) },
                           { name: o.id + '.bias', dtype: 'F32', shape: [o.cout], bytes: zeros(4 * o.cout) }]),
      { name: 'ood.mean', dtype: 'F32', shape: [2], bytes: zeros(8) }, { name: 'ood.std', dtype: 'F32', shape: [2], bytes: f32s(2, 1) },
      { name: 'ood.reference', dtype: 'F32', shape: [8, 2], bytes: zeros(64) },
      { name: 'selftest.input', dtype: 'F32', shape: [1, 1, 256, 256], bytes: zeros(4 * px) },
      { name: 'selftest.output', dtype: 'F32', shape: [1, 2, 256, 256], bytes: f32s(2 * px, 0.5) },   // zero weights and biases: sigmoid(0)
    ];
    return { file: writeSegModel(m), desc: md, m };
  })();
  const macSum = macWalk(macHostile.desc);
  // A runSelfTest hook that records its call stands for R14, which must never start. With a 16 MiB working-memory budget
  // R13m would also refuse this file (its arena is 67 MB at 256 x 256): R13c comes first.
  const hostileMac = (budget, file = macHostile.file) => page.evaluate(async ({ b, budget }) => {
    const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0)), Orig = Float32Array;
    let maxElems = 0, selfTestRan = false;
    globalThis.Float32Array = new Proxy(Orig, { construct(t, args) { if (typeof args[0] === 'number') maxElems = Math.max(maxElems, args[0]); return Reflect.construct(t, args); } });
    try { await parseSegModel(bytes.buffer, 'v.safetensors', { cpuArenaBudget: budget ?? Infinity, runSelfTest: async m => { selfTestRan = true; return m.selftest.output.slice(); } }); return { ok: true, maxElems, selfTestRan }; }
    catch (e) { return { ok: false, msg: e.message, maxElems, selfTestRan }; }
    finally { globalThis.Float32Array = Orig; }
  }, { b: b64(file), budget });
  const [tc, tn] = [await hostileMac(16 * 1048576), await hostileMac()];
  const wantMac = `${REFUSED}needs ${(macSum / 1e6).toFixed(2)} M operations per pixel, over the 1 M limit of this runtime — use a smaller model.`;
  record(`R13c: a valid file needing ${(macSum / 1e6).toFixed(2)} M operations per pixel is refused with its exact text`, !tn.ok && macSum > macCap && tn.msg === wantMac, JSON.stringify(tn));
  record('R13c comes before R13m: the same file under a 16 MiB working-memory budget gives the R13c text', !tc.ok && tc.msg === wantMac, JSON.stringify(tc));
  record('R13c refusal starts no self-test and allocates no tile (largest Float32Array < 8 MiB)', !tn.ok && !tn.selfTestRan && tn.maxElems * 4 < 8 * 1048576 && !tc.selfTestRan,
    `self-test ran ${tn.selfTestRan}, largest Float32Array ${tn.maxElems * 4} bytes`);
  // Contract-2 twins (design v3 §4.7, ruling RP1): R0, R13 and R13c bound contract-1 files only. The R13c file as contract 2
  // reaches its (hooked) self-test, whose 256 x 256 image must fit the canonical tile.
  const c2A = writeSegModel(asContract2(A, { canonicalTile: 64, halo: pa.halo }));
  for (const [id, opts] of [['R0', { maxFileBytes: 1000 }], ['R13a', { maxParams: 100 }]]) {
    const r = await parse(c2A, opts); record(`contract 2: no ${id} (fixture A as contract 2 with ${JSON.stringify(opts)} loads)`, r.ok, JSON.stringify(r).slice(0, 300));
  }
  const t2 = await hostileMac(undefined, writeSegModel(asContract2(macHostile.m, { canonicalTile: 256, halo: 9 })));
  record('contract 2: no R13c (the same 1.18 M MAC per pixel file as contract 2 loads; its self-test runs)', t2.ok && t2.selfTestRan, JSON.stringify(t2));
  // 4c'. An oversized fixed tensor (an F16 ood.reference of 1025 x 512 values, over 1024 x 512) is refused by R11
  // before anything is decoded.
  const bigRef = withTensors(A, ts => ts.map(t => t.name === 'ood.reference' ? { name: t.name, dtype: 'F16', shape: [1025, 512], bytes: Buffer.alloc(2 * 1025 * 512) } : t));
  const tr = await page.evaluate(async ({ b }) => {
    const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0)), Orig = Float32Array;
    let maxElems = 0;
    globalThis.Float32Array = new Proxy(Orig, { construct(t, args) { if (typeof args[0] === 'number') maxElems = Math.max(maxElems, args[0]); return Reflect.construct(t, args); } });
    try { await parseSegModel(bytes.buffer, 'v.safetensors'); return { ok: true, maxElems }; }
    catch (e) { return { ok: false, msg: e.message, maxElems }; }
    finally { globalThis.Float32Array = Orig; }
  }, { b: b64(bigRef) });
  record('R11 caps a fixed tensor before decoding: an F16 ood.reference of 1025 x 512 is refused, no Float32Array of its size',
    !tr.ok && tr.msg === `${REFUSED}tensor ood.reference: has 524800 values, more than the 524288 allowed${TAIL.R11}` && tr.maxElems < 1025 * 512, JSON.stringify(tr));
  const prod = await page.evaluate(() => SEG_CPU_ARENA_BYTES);
  for (const [label, buf, d] of [['A', fileA, 2], ['B', fileB, 3]])
    for (const [bl, opts] of [['default options', {}], [`production budget ${prod}`, { cpuArenaBudget: prod }], ['64 MiB budget', { cpuArenaBudget: budget }]]) {
      const r = await parse(buf, opts); record(`fixture ${label} loads with ${bl}`, r.ok && r.D === d, JSON.stringify(r).slice(0, 200));
    }

  // 4d. segRefusal on a substituted value: cut at 120 characters (an exact 120 stays), "!!!" runs spread out, and
  // R6's problem text (its second value, the app's own, which may be the phrase that contains "!!!") is left alone;
  // the same phrase in any other position is header text.
  const sr = await page.evaluate(() => ({
    long: segRefusal('R12', 'v.safetensors', 'a'.repeat(121)), exact: segRefusal('R12', 'v.safetensors', 'a'.repeat(120)),
    file: segRefusal('R12', 'f'.repeat(130), 't'), bangs: segRefusal('R12', 'v.safetensors', 'p!!!!!!q!!r'),
    fixed: segRefusal('R6', 'v.safetensors', 'name', 'contains "!!!"'),
    path: segRefusal('R6', 'v.safetensors', 'contains "!!!"', 'is not a contract-1 key'),
  }));
  record('segRefusal: values cut at 120 characters, exact 120 kept, the file name too',
    sr.long === `${REFUSED}contains non-finite values in ${'a'.repeat(120)}… — re-export it.` && sr.exact === `${REFUSED}contains non-finite values in ${'a'.repeat(120)} — re-export it.`
    && sr.file === `!!! Load model: ${'f'.repeat(120)}… contains non-finite values in t — re-export it.`, JSON.stringify(sr));
  record('segRefusal: !!! runs spread out, "!!" kept, the fixed R6 phrase untouched only as R6\'s problem text',
    sr.bangs === `${REFUSED}contains non-finite values in p! ! ! ! ! !q!!r — re-export it.` && sr.fixed.includes('(name: contains "!!!")')
    && sr.path.includes('(contains "! ! !": is not a contract-1 key)'), JSON.stringify(sr));

  // 5. The 65,536-entry F16 table is bit-exact against the browser's own Float16Array.
  const f16 = await page.evaluate(() => {
    if (typeof Float16Array !== 'function') return { skip: true };
    const u16 = new Uint16Array(65536); for (let i = 0; i < 65536; i++) u16[i] = i;
    const d = decodeF16(u16); let bad = 0;
    for (let i = 0; i < 65536; i++) { const e = f16ToF32(i); if (!(Object.is(d[i], e) || (Number.isNaN(d[i]) && Number.isNaN(e)))) bad++; }
    return { skip: false, bad };
  });
  if (f16.skip) console.log('SKIP F16 table check: this browser has no Float16Array');
  else record('F16 table equals the Float16Array path (65,536 codes)', f16.bad === 0, `${f16.bad} mismatches`);

  // 6. I8 weight = fround(q * scale[out channel]).
  const i8 = await page.evaluate(async ({ b }) => {
    const buf = Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, m = await parseSegModel(buf, 'v.safetensors');
    const st = parseSafetensors(buf), o = m.compiled.ops.find(x => x.id === 'enc0.conv0');
    const q = stTypedView(st.tensors['enc0.conv0.weight'], Int8Array), s = stTypedView(st.tensors['enc0.conv0.weight_scale'], Float32Array);
    let bad = 0; for (let i = 0; i < q.length; i++) if (m.wts[o.wOff + i] !== Math.fround(q[i] * s[Math.floor(i / 9)])) bad++;
    return { n: q.length, bad };
  }, { b: b64(fileB) });
  record('I8 weights dequantise to fround(q*scale)', i8.n === 54 && i8.bad === 0, JSON.stringify(i8));

  // 7. Without crypto.subtle the file still loads, unverified, with the warning.
  const nosub = await page.evaluate(async ({ b }) => {
    const buf = Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, lines = [];
    Object.defineProperty(crypto, 'subtle', { value: undefined, configurable: true });
    try { const m = await parseSegModel(buf, 'v.safetensors', { onLog: s => lines.push(s) }); return { ok: true, verified: m.verified, lines }; }
    catch (e) { return { ok: false, msg: e.message, lines }; }
    finally { delete crypto.subtle; }
  }, { b: b64(fileA) });
  const warn = '!!! Load model: checksums not verified (this page is not in a secure context) — open webSMLM from a file or over https to verify model files.';
  record('no crypto.subtle: loads unverified with the warning', nosub.ok && nosub.verified === false && nosub.lines.length === 1 && nosub.lines[0] === warn, JSON.stringify(nosub).slice(0, 300));
  const verifiedA = await page.evaluate(async ({ b }) => (await parseSegModel(Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer, 'v.safetensors')).verified, { b: b64(fileA) });
  record('with crypto.subtle: verified', verifiedA === true, String(verifiedA));
} finally { await browser.close(); }

writeResults('test-segmodel-format', { results });
assert.equal(failures.length, 0, `failed: ${failures.join(', ')}`);
console.log('Segmentation model format checks passed.');
