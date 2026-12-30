#!/usr/bin/env node
// Contract-2 segmentation models on the GPU (webSMLM.html, MODULE: gpu; design v3 §4.2, §4.6, gates G2b, G2c; ruling RP5):
//   1. GPU = CPU within gate 2a (outputs, feature map) for the static fixtures, on their self-test input (there also against
//      PyTorch's selftest.output), a 33x47 image padded as the core pads it and a 132x100 one in canonical tiles; the same for a
//      synthetic graph whose instance_norm, add and mul ops read and write at channel offsets of shared concat buffers
//   2. weights in chunks: segGpuWeightPlan's chunks hold whole ops, at most one binding each; the chunked run = the one-chunk
//      run bit for bit; the model stays eligible and the log says nothing; one chunk at the device's own limits, contract 1 too
//   3. an op whose weights alone are over the limit: reason 'limits', one line naming the op, its size and the limit; no GPU
//      self-test (at load neither); the CPU's result
//   4. instance_norm on constant channels (exactly act(β)), 1x1 and 7x5 images, and 512x512 channels where a plain f32 sum
//      drifts (large level, flat fields)
//   5. attn: windows 0, 1, 2, 4, 8 on 1x1, 5x7, 6x9, 9x6 and 33x17 images (partial windows, a global one over 561 tokens),
//      logits of ±80 and ±1000, a new largest logit at every token, gate logits of ±240, 4,096 and 16,384 tokens in one window, a
//      dispatch in two dimensions; a head dimension of 128 runs on the GPU, one of 130 (ruling RP6) on the CPU: reason
//      'unsupported', one line naming the op, no GPU self-test (at load neither)
//   6. G2c: segGpuCacheFor and segGpuEncodeTile throw on an op they do not know and on one whose pipeline is absent; the core
//      runs a model with every static op (c2-mix) on the GPU without a warning
// Needs WebGPU; prints SKIP with the remediation without it.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, C2_FIXTURES, asContract2, b64, gate2a, p99, readSegModel, writeSegModel } from '../lib/segmodel-fixture.mjs';

const json = v => JSON.stringify(v), exp = v => (typeof v === 'number' ? v.toExponential(2) : String(v));
const out = (name, from, channel, act) => ({ name, from, channel, act });
const HEADS = [out('foreground', 'head', 0, 'sigmoid'), out('distance', 'head', 1, 'sigmoid')];
const conv = (id, from, cin, cout, k = 1, act = 'none') => ({ id, op: 'conv2d', in: [from], cin, cout, k, act });
const norm = (id, from, act = 'none') => ({ id, op: 'instance_norm', in: [from], act });
const add = (id, a, b, act = 'none') => ({ id, op: 'add', in: [a, b], act });
const mul = (id, a, b) => ({ id, op: 'mul', in: [a, b] });
const attn = (id, from, heads, window) => ({ id, op: 'attn', in: [from], heads, window });

// A contract-2 file of the given graph with seeded random weights (set: tensors by name instead). Its self-test is a 32x32
// random image; real() writes the CPU interpreter's output for it into the file. feature: a conv that is no sigmoid output (the
// GPU leaves such a graph to the CPU).
function build({ ops, outputs = HEADS, feature, D = 0, halo = 2 ** D, tile = 64, set = {} }) {
  const m = asContract2(readSegModel(readFileSync(FIXTURES.A.model)), { canonicalTile: tile, halo }), md = m.model, ch = { input: 1 };
  let s = 7; const rnd = a => a * (2 * ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296) - 1), fill = (n, a) => Array.from({ length: n }, () => rnd(a));
  const t = (name, shape, a) => ({ name, dtype: 'F32', shape, bytes: Buffer.from(Float32Array.from(set[name] || a).buffer) });
  const weights = ops.flatMap(o => {
    ch[o.id] = o.op === 'conv2d' ? o.cout : o.op === 'concat' ? o.in.reduce((n, i) => n + ch[i], 0) : o.op === 'attn' ? (ch[o.in[0]] - 1) / 3 : ch[o.in[0]];
    const C = ch[o.id], n = o.op === 'conv2d' ? o.cin * o.k * o.k : 0;
    return o.op === 'conv2d' ? [t(o.id + '.weight', [C, o.cin, o.k, o.k], fill(C * n, 1.5 / Math.sqrt(n))), t(o.id + '.bias', [C], fill(C, 0.3))]
      : o.op === 'instance_norm' ? [t(o.id + '.weight', [C], fill(C, 1.5)), t(o.id + '.bias', [C], fill(C, 1))] : [];
  });
  const F = ch[feature];
  md.id = 'synth'; md.name = 'Synthetic'; md.input.pad.multiple = 2 ** D;
  md.graph = { ops, outputs };
  md.ood = { ...md.ood, feature, window_px: 64, n_reference: 8 };
  m.tensors = [...weights, t('ood.mean', [F], new Array(F).fill(0)), t('ood.std', [F], new Array(F).fill(1)), t('ood.reference', [8, F], new Array(8 * F).fill(0)),
    t('selftest.input', [1, 1, 32, 32], fill(1024, 2)), t('selftest.output', [1, outputs.length, 32, 32], new Array(outputs.length * 1024).fill(0))];
  return writeSegModel(m);
}
// instance_norm, add and mul as members of concats (non-zero destination offsets) and reading single members of one (non-zero
// source offsets), a one-channel second factor, two levels, and outputs with and without a sigmoid.
const BUSY = { D: 1, halo: 8, feature: 'k', outputs: [...HEADS, out('pa', 'head', 2, 'none'), out('pb', 'head', 3, 'none')], ops: [
  conv('c', 'input', 1, 6, 3), conv('e', 'input', 1, 6, 3, 'relu'), conv('g', 'input', 1, 1, 1, 'sigmoid'),
  norm('n', 'c', 'relu'), add('s', 'c', 'e', 'relu'), mul('m', 'c', 'e'), mul('b', 'e', 'g'), mul('o', 'g', 'g'),
  { id: 'cat', op: 'concat', in: ['n', 's', 'm', 'b', 'o'] },
  add('ra', 's', 'm'), norm('rb', 'b', 'sigmoid'), mul('rc', 'm', 'o'),
  { id: 'p', op: 'maxpool2d', in: ['cat'] }, conv('k', 'p', 25, 8, 3), norm('kn', 'k'), { id: 'u', op: 'upsample2d', in: ['kn'], mode: 'nearest' },
  { id: 'cat2', op: 'concat', in: ['ra', 'rb', 'rc', 'u'] }, conv('d', 'cat2', 26, 8, 3, 'relu'), conv('head', 'd', 8, 4)] };
// Twelve 16-channel 3x3 convs, each with its instance_norm and a residual add: 9,408 bytes of weights a layer.
const DEEP = { halo: 14, feature: 'c11', ops: [conv('a', 'input', 1, 16), ...Array.from({ length: 12 }, (_, i) => { const from = i ? 's' + (i - 1) : 'a';
  return [conv('c' + i, from, 16, 16, 3), norm('n' + i, 'c' + i, 'relu'), add('s' + i, from, 'n' + i)]; }).flat(), conv('head', 's11', 16, 2)] };
const OVER = { halo: 2, feature: 'a', ops: [conv('a', 'input', 1, 16, 3, 'relu'), conv('big', 'a', 16, 16, 3, 'relu'), conv('head', 'big', 16, 2)] };
// instance_norm between two exact 1x1 convs: channel 0 is the input, 1 and 3 are constant (0.1, 1000.1), 2 is -2 times the input;
// outputs pa..pd are the norm's own channels.
const normGraph = (act, tile = 64) => ({ tile, feature: 'a', outputs: [...HEADS, ...['pa', 'pb', 'pc', 'pd'].map((n, i) => out(n, 'probe', i, 'none'))],
  ops: [conv('a', 'input', 1, 4), norm('n', 'a', act), conv('probe', 'n', 4, 4), conv('head', 'n', 4, 2)],
  set: { 'a.weight': [1, 0, -2, 0], 'a.bias': [0, 0.1, 0, 1000.1], 'n.weight': [1.5, -2, 0.75, 1.25], 'n.bias': [0.3, -0.4, 0.2, 0.7],
    'probe.weight': Array.from({ length: 16 }, (_, i) => (i % 5 ? 0 : 1)), 'probe.bias': [0, 0, 0, 0] } });
// Two attn ops of head dimensions 2 and 4 at two levels, reading and writing at channel offsets of shared concat buffers.
const BUSY_ATTN = { D: 1, halo: 8, feature: 'k', ops: [
  conv('e', 'input', 1, 4, 3), conv('qa', 'input', 1, 19, 3), { id: 'cat1', op: 'concat', in: ['e', 'qa'] },
  conv('c', 'input', 1, 4, 3, 'relu'), attn('t', 'qa', 3, 4), { id: 'cat2', op: 'concat', in: ['c', 't'] }, { id: 'p', op: 'maxpool2d', in: ['cat2'] },
  conv('k', 'p', 10, 13, 3), conv('m', 'p', 10, 4, 3, 'relu'), attn('u', 'k', 1, 0), { id: 'cat3', op: 'concat', in: ['m', 'u'] }, { id: 'up', op: 'upsample2d', in: ['cat3'], mode: 'nearest' },
  conv('d', 'cat1', 23, 4, 3, 'relu'), { id: 'cat4', op: 'concat', in: ['d', 'up'] }, conv('head', 'cat4', 12, 2)] };
// One attn of C channels at level 0, so an image of any size is a legal tile. q, k, v and g come from a 3x3 conv's 8 features, or
// with set (the weights of that 1x1 conv) straight from the input. The probe's 6 outputs mix the op's C channels.
const attnGraph = (C, heads, window, set) => ({ halo: 1, feature: 'a', set, outputs: [...HEADS, ...['pa', 'pb', 'pc', 'pd', 'pe', 'pf'].map((n, i) => out(n, 'probe', i, 'none'))],
  ops: [conv('a', 'input', 1, 8, 3), conv('qkv', set ? 'input' : 'a', set ? 1 : 8, 3 * C + 1), attn('t', 'qkv', heads, window), conv('probe', 't', C, 6), conv('head', 't', C, 2)] });
// Logits of L·x_i·x_j in head 0 and -L·x_i·x_j in head 1 (C = 4: q = ±αx, k = αx with 2α²/√2 = L), plus log σ(G·x_j).
const logitGraph = (L, window, G = 3) => { const a = Math.sqrt(L / Math.SQRT2);
  return attnGraph(4, 2, window, { 'qkv.weight': [a, a, -a, -a, a, a, a, a, 1, -0.5, 0.7, 2, G],'qkv.bias': [0, 0, 0, 0, 0, 0, 0, 0, 0.1, 0.2, -0.3, 0.4, 0] }); };

const { browser, page } = await launchPage();
const results = [], failures = [], measured = {};
const record = (id, ok, detail) => { results.push({ id, ok: !!ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + String(detail).slice(0, 1500)}`); };
const run = (fn, arg) => page.evaluate(fn, arg).catch(e => ({ err: e.message.split('\n')[0] }));
let skip = null, env = null;

try {
  const gpu = await checkGpu(page);
  if (!gpu.available) skip = await page.evaluate(() => navigator.gpu ? 'no adapter or device; see the page log' : 'navigator.gpu is undefined');
  else {
    await page.evaluate(src => (0, eval)(src), `window.p99 = ${p99.toString()}; window.gate2a = ${gate2a.toString()};` + String.raw`
      window.__buf = b => Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer;
      window.__ld = (b, opts) => parseSegModel(__buf(b), 'c2.safetensors', opts);
      window.__eq = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
      window.__rnd = (n, seed, a = 2) => { const r = mulberry32(seed); return Float32Array.from({ length: n }, () => a * (2 * r() - 1)); };
      window.__cpu = (m, x, W, H) => segForwardTiled(m.compiled, x, W, H, Math.max(W, H), (t, w, h) => segRunSync(segForwardTile(m.compiled, m.wts, t, w, h)));
      window.__cmp = (m, a, ref) => { const outs = m.compiled.outputs, n = ref.maps.length / outs.length;
        const g = outs.map((q, k) => gate2a(a.maps.subarray(k * n, (k + 1) * n), ref.maps.subarray(k * n, (k + 1) * n), { sigmoid: q.act === 'sigmoid' })), f = gate2a(a.feat, ref.feat, { sigmoid: false });
        return { pass: g.every(r => r.pass) && f.pass, max: Math.max(...g.map(r => r.max)), p99: Math.max(...g.map(r => r.p99)), feat: f.max, tiles: a.tiles, outs: g }; };
      window.__core = async (m, img, w, h, o) => { const lines = [], st = {}, d = m.desc.input.pixel_size_nm;
        const r = await segmentWithModelCore(m, img, w, h, { pxnm: d.nominal ?? (d.min + d.max) / 2, onLog: s => lines.push(s), stageTimings: st, ...o });
        // warn: the warnings about the GPU (random weights also draw the out-of-range one)
        return { r, lines, warn: lines.filter(s => s.startsWith('!!!') && s.includes('GPU')), path: r.info.path, reasons: st.segModel && st.segModel.reasons }; };`);
    env = await page.evaluate(async () => { const e = await getGpuEngine(), i = e.adapterInfo || {};
      return { adapter: [i.vendor, i.architecture, i.device, i.description].filter(Boolean).join(' / ') || '(not reported)', limits: e.limits, wg2D: e.wg2D, wg1D: e.wg1D }; });
    console.log(`  adapter: ${env.adapter}; wg2D ${env.wg2D.join('x')}, wg1D ${env.wg1D}`);
    const real = async spec => {
      const buf = build(spec), o = await page.evaluate(async b => { const m = await __ld(b, { deferSelfTest: true }), s = m.selftest; return Array.from(segRunSync(segForwardTile(m.compiled, m.wts, s.input, s.W, s.H)).out); }, b64(buf));
      const m = readSegModel(buf); m.tensors.find(t => t.name === 'selftest.output').bytes = Buffer.from(Float32Array.from(o).buffer);
      return b64(writeSegModel(m));
    };
    const fx = k => b64(readFileSync(C2_FIXTURES[k].model));
    const busy = await real(BUSY), deep = await real(DEEP), over = await real(OVER);

    // 1. GPU = CPU.
    for (const [name, b, torch] of [...['c2-conv', 'c2-norm', 'c2-addmul', 'c2-attn', 'c2-attn-global', 'c2-mix'].map(k => [k, fx(k), true]),
      ['the synthetic graph', busy], ['12 residual layers', deep], ['two attn ops at concat offsets', await real(BUSY_ATTN)]]) {
      const r = await run(async b => {
        const engine = await getGpuEngine(), m = await __ld(b), s = m.selftest, P = 1 << m.compiled.D, up = v => Math.ceil(v / P) * P, res = {};
        const one = async (id, x, W, H) => { const g = await segForwardGpu(engine, m, x, W, H); res[id] = __cmp(m, g, await __cpu(m, x, W, H)); return g; };
        const g = await one('self-test', s.input, s.W, s.H);
        res.torch = __cmp(m, { maps: g.maps, feat: g.feat }, { maps: s.output, feat: g.feat });
        await one('33x47', segPadReflect(__rnd(33 * 47, 3), 33, 47, up(33), up(47)), up(33), up(47));
        await one('132x100', __rnd(up(132) * up(100), 4), up(132), up(100));
        return res;
      }, b);
      const sizes = ['self-test', '33x47', '132x100'].map(k => [k, r[k] || {}]);
      measured[name] = r;
      record(`${name}: GPU = CPU within gate 2a, ${sizes.map(([k, q]) => `${k} max ${exp(q.max)} p99 ${exp(q.p99)} feat ${exp(q.feat)} (${q.tiles} tiles)`).join('; ')}`,
        !r.err && sizes.every(([, q]) => q.pass) && r['33x47'].tiles === 1 && r['132x100'].tiles > 1, json(r));
      if (torch) record(`${name}: GPU = PyTorch's selftest.output within gate 2a (max ${exp(r.torch?.max)})`, r.torch?.pass, json(r));
    }

    // 2. Weight chunks. The limit bounds the arena's buffers too, so the images are as small as it makes them.
    for (const [name, b, limit, size, atLeast] of [['c2-addmul', fx('c2-addmul'), 4096, 10, 3], ['the synthetic graph', busy, 7600, 8, 3], ['12 residual layers', deep, 16384, 16, 12]]) {
      const r = await run(async ({ b, limit, size }) => {
        const engine = await getGpuEngine(), m = await __ld(b), c = m.compiled, o = { limitsOverride: { maxStorageBufferBindingSize: limit, maxBufferSize: 1 << 20 } };
        const plan = segGpuWeightPlan(m, segGpuLimits(engine, o.limitsOverride)), x = __rnd(size * size, 6), problems = [];
        // each op's weights, counted from its shape, sit in one chunk at the place the packed array gives them
        c.ops.forEach((op, i) => {
          const n = op.op === 'conv2d' ? op.cin * op.ch * op.k * op.k + op.ch : op.op === 'instance_norm' ? 2 * op.ch : 0, k = plan.opChunk[i], l = plan.opLocalOff[i], key = op.op === 'conv2d' ? 'wOff' : 'gOff';
          if (!n) { if (k !== -1 || l !== null) problems.push(op.id + ' has no weights'); return; }
          const q = plan.chunks[k];
          if (!q || l[key] < 0 || 4 * (l[key] + n) > q.byteLength || q.byteOffset / 4 + l[key] !== op[key] || q.byteOffset / 4 + l.bOff !== op.bOff) problems.push(op.id);
        });
        let at = 0; for (const q of plan.chunks) { if (q.byteOffset !== at || q.byteLength > limit) problems.push('chunk at ' + q.byteOffset); at += q.byteLength; }
        if (at !== m.wts.byteLength) problems.push('total ' + at);
        const lines = [], E = segGpuPlan(engine, m, size, size, o), el = await segGpuEligibility(m, E, engine, s => lines.push(s), o);
        const made = [], mk = engine.mkBuf; let gone = 0;
        engine.mkBuf = (...a) => { const q = mk(...a), d = q.destroy.bind(q); made.push(a[2]); q.destroy = () => { gone++; d(); }; return q; };
        let many; try { destroySegGpuCache(); many = await segForwardGpu(engine, m, x, size, size, o); destroySegGpuCache(); } finally { engine.mkBuf = mk; }
        const one = await segForwardGpu(engine, m, x, size, size), again = await segForwardGpu(engine, m, x, size, size, o);
        const core = await __core(m, x, size, size, { useGpu: true, ...o });
        return { chunks: plan.chunks.map(q => q.byteLength), normsLater: c.ops.some((op, i) => op.op === 'instance_norm' && plan.opChunk[i] > 0), problems, E, el, lines, made, gone,
          eq: __eq(many.maps, one.maps) && __eq(many.feat, one.feat) && __eq(again.maps, one.maps), cpu: __cmp(m, many, await __cpu(m, x, size, size)), core: { path: core.path, warn: core.warn } };
      }, { b, limit, size });
      const ok = !r.err;
      record(`${name}, ${limit} bytes per binding: ${r.chunks?.length} weight chunks (${r.chunks?.join(', ')}) of whole ops`, ok && r.chunks.length >= atLeast && r.problems.length === 0 && (name === 'c2-addmul' || r.normsLater), json(r));
      record(`${name}: eligible, and the core runs it on the GPU without a "Use GPU acceleration is on, but" line`, ok && r.E !== null && r.el === true && r.core.path === 'gpu' && r.core.warn.length === 0, json(r));
      record(`${name}: chunked = one chunk bit for bit; = CPU within gate 2a (max ${exp(r.cpu?.max)})`, ok && r.eq && r.cpu.pass, json(r));
      record(`${name}: one weight buffer per chunk, every buffer destroyed with the cache`, ok && r.made.filter(l => l.startsWith('seg:weights')).length === r.chunks.length && r.gone === r.made.length, json(r));
    }
    const single = await run(async files => {
      const engine = await getGpuEngine(), res = {};
      for (const [name, b] of files) { const m = await __ld(b), p = segGpuWeightPlan(m, segGpuLimits(engine));
        res[name] = p.chunks.length === 1 && p.chunks[0].byteOffset === 0 && p.chunks[0].byteLength === m.wts.byteLength
          && m.compiled.ops.every((o, i) => (o.op === 'conv2d' ? p.opLocalOff[i].wOff === o.wOff && p.opLocalOff[i].bOff === o.bOff && p.opChunk[i] === 0 : true)); }
      return res;
    }, [['A', b64(readFileSync(FIXTURES.A.model))], ['B', b64(readFileSync(FIXTURES.B.model))], ['c2-norm', fx('c2-norm')], ['deep', deep]]);
    record('at the device\'s own limits: one chunk with the packed offsets, contract 1 (A, B) and contract 2', json(single) === json({ A: true, B: true, 'c2-norm': true, deep: true }), json(single));

    // 3. One op alone over the limit: 16·16·9 weights and 16 biases = 9,280 bytes.
    const alone = await run(async b => {
      const engine = await getGpuEngine(), m = await __ld(b), img = __rnd(40 * 40, 8), lim = v => ({ limitsOverride: { maxStorageBufferBindingSize: v } });
      const lines = [], E = segGpuPlan(engine, m, 8, 8, lim(8192)), el = await segGpuEligibility(m, E, engine, s => lines.push(s), lim(8192)), res = { E, el, lines, gpuOk: m.gpuOk, plan: segGpuWeightPlan(m, segGpuLimits(engine, { maxBufferSize: 9279 })) };
      res.fits = !!segGpuWeightPlan(m, segGpuLimits(engine, { maxBufferSize: 9280 }));
      const g = await __core(m, img, 40, 40, { useGpu: true, ...lim(256) }), cpu = await __core(m, img, 40, 40, { cpuOnly: true });
      res.core = { path: g.path, reasons: g.reasons, warn: g.warn, eq: __eq(g.r.maps.fg, cpu.r.maps.fg) && __eq(g.r.maps.dist, cpu.r.maps.dist) && __eq(g.r.labels, cpu.r.labels), selfTest: m.gpuSelfTest !== null };
      res.want = ['op big', (9280).toLocaleString() + ' bytes', '256 bytes'];
      // Load model starts no GPU self-test it could only fail
      const keep = engine.limits.maxStorageBufferBindingSize, n = logHistory.length; engine.limits.maxStorageBufferBindingSize = 8192;
      try { $('useGpu').checked = true; const l = await loadSegModel(new File([__buf(b)], 'over.safetensors')); await new Promise(r => setTimeout(r, 300));
        res.load = { loaded: !!l, selfTest: !!l && l.gpuSelfTest !== null, warn: logHistory.slice(n).filter(e => e.type === 'log' && e.text.startsWith('!!!')).map(e => e.text) }; }
      finally { engine.limits.maxStorageBufferBindingSize = keep; }
      return res;
    }, over);
    record('an op of 9,280 bytes over a limit of 8,192 while a tile fits: no plan, not eligible (limits), no GPU self-test, no line of its own; a limit of exactly 9,280 fits',
      !alone.err && alone.E === 8 && alone.plan === null && alone.fits && alone.el.eligible === false && alone.el.reason === 'limits' && alone.gpuOk === null && alone.lines.length === 0, json(alone));
    record(`over a limit of 256 the core runs on the CPU (reason limits, the CPU's result) after one line: ${alone.core?.warn[0]}`,
      !alone.err && alone.core.path !== 'gpu' && json(alone.core.reasons) === json(['limits']) && alone.core.eq && !alone.core.selfTest && alone.core.warn.length === 1
        && alone.core.warn[0].includes('Use GPU acceleration is on, but ') && alone.want.every(t => alone.core.warn[0].includes(t)), json(alone));
    record('Load model with such an op: loaded, no GPU self-test started, no warning', !alone.err && alone.load.loaded && !alone.load.selfTest && alone.load.warn.length === 0, json(alone));

    // 4. instance_norm.
    for (const act of ['none', 'relu', 'sigmoid']) {
      const r = await run(async ({ b, act }) => {
        const engine = await getGpuEngine(), m = await __ld(b), c = m.compiled, op = c.ops.find(o => o.id === 'n'), rows = [];
        const f = v => Math.fround(act === 'relu' ? Math.max(v, 0) : act === 'sigmoid' ? 1 / (1 + Math.exp(-v)) : v), beta = Array.from(m.wts.subarray(op.bOff, op.bOff + 4), f);
        for (const [W, H] of [[1, 1], [7, 5], [33, 17], [64, 64]]) for (const flat of [true, false]) {
          const n = W * H, x = flat ? new Float32Array(n).fill(0.7) : __rnd(n, 9), g = await segForwardGpu(engine, m, x, W, H);
          // a constant channel: β on every pixel, exactly (its sigmoid within an f32 rounding or two)
          const isBeta = k => g.maps.subarray((2 + k) * n, (3 + k) * n).every(v => (act === 'sigmoid' ? Math.abs(v - beta[k]) <= 2e-7 : v === beta[k]));
          rows.push({ W, H, flat, ...__cmp(m, g, await __cpu(m, x, W, H)), beta: [0, 1, 2, 3].filter(k => flat || n === 1 || k % 2).every(isBeta) });
        }
        return { rows };
      }, { b: await real(normGraph(act)), act });
      record(`instance_norm, act ${act}: constant channels and 1x1 images give act(β); 1x1, 7x5, 33x17, 64x64 = CPU within gate 2a (max ${exp(r.rows && Math.max(...r.rows.map(q => q.max)))})`,
        !r.err && r.rows.length === 8 && r.rows.every(q => q.pass && q.beta), json(r));
    }
    const large = await run(async b => {
      const engine = await getGpuEngine(), m = await __ld(b), N = 512, n = N * N, r = mulberry32(10), res = {};
      for (const [id, f] of [['two flat halves', i => (i < n / 2 ? 0.1 : 0.7)], ['a flat field with 1 % spots', () => (r() < 0.01 ? 5.3 : 0.1)], ['1000.1 plus noise of 0.3', () => 1000.1 + 0.3 * r()], ['noise', () => 4 * r() - 2]]) {
        const x = Float32Array.from({ length: n }, (_, i) => f(i)); res[id] = __cmp(m, await segForwardGpu(engine, m, x, N, N), await __cpu(m, x, N, N)); }
      return res;
    }, await real(normGraph('none', 512)));
    measured['instance_norm 512x512'] = large;
    for (const id of ['two flat halves', 'a flat field with 1 % spots', '1000.1 plus noise of 0.3', 'noise'])
      record(`instance_norm on a 512x512 tile, ${id}: = CPU within gate 2a (max ${exp(large[id]?.max)})`, large[id]?.pass, json(large));
    const flat = Math.max(large['two flat halves']?.max, large['a flat field with 1 % spots']?.max);
    record(`instance_norm's sums are compensated: the two flat 512x512 fields within 5e-6 of the CPU (${exp(flat)}; a plain f32 sum gives 1.5e-5 and 2.8e-5)`, flat <= 5e-6, json(large));

    // 5. attn.
    const small = [[1, 1], [5, 7], [6, 9], [9, 6], [33, 17]];
    for (const window of [0, 1, 2, 4, 8]) {
      const r = await run(async ({ b, global, small }) => {
        const engine = await getGpuEngine(), m = await __ld(b), g = await __ld(global), res = {};
        for (const [W, H] of small) { const x = __rnd(W * H, 13), cpu = await __cpu(m, x, W, H), all = await __cpu(g, x, W, H);
          res[W + 'x' + H] = { ...__cmp(m, await segForwardGpu(engine, m, x, W, H), cpu), notGlobal: cpu.maps.reduce((d, v, i) => Math.max(d, Math.abs(v - all.maps[i])), 0) }; }
        return res;
      }, { b: await real(attnGraph(6, 3, window)), global: await real(attnGraph(6, 3, 0)), small });
      const rows = small.map(([W, H]) => [W + 'x' + H, r[W + 'x' + H] || {}]);
      measured['attn window ' + window] = r;
      // window 4 on 6x9: 4x4, 2x4, 4x1 and 2x1 windows
      record(`attn, window ${window}${window ? '' : ' (the whole tile)'}: = CPU within gate 2a, ${rows.map(([k, q]) => `${k} max ${exp(q.max)}`).join(', ')}`,
        !r.err && rows.every(([, q]) => q.pass) && (!window || r['6x9'].notGlobal > 1e-3), json(r));
    }
    for (const [L, window] of [[80, 0], [80, 4], [1000, 0], [1000, 4]]) {
      const r = await run(async ({ b, L }) => {
        const engine = await getGpuEngine(), m = await __ld(b), W = 33, H = 17, n = W * H, u = __rnd(n, 14, 1), res = {};
        // signs: logits of both signs (±1000 exact ties); rising, falling: a new largest logit at every token of one head
        const f = { signs: i => Math.sign(u[i]) * (L > 100 ? 1 : 1 - 0.1 * Math.abs(u[i])), rising: i => 0.1 + 0.9 * i / n, falling: i => 1 - 0.9 * i / n };
        for (const k in f) { const x = Float32Array.from({ length: n }, (_, i) => f[k](i)), g = await segForwardGpu(engine, m, x, W, H);
          res[k] = { ...__cmp(m, g, await __cpu(m, x, W, H)), finite: g.maps.every(Number.isFinite) }; }
        return res;
      }, { b: await real(logitGraph(L, window)), L });
      measured[`attn logits ±${L} window ${window}`] = r;
      const rows = ['signs', 'rising', 'falling'].map(k => [k, r[k] || {}]);
      record(`attn, logits up to ±${L}, window ${window}: no NaN or Inf, = CPU within gate 2a (${rows.map(([k, q]) => `${k} max ${exp(q.max)}`).join(', ')})`, !r.err && rows.every(([, q]) => q.pass && q.finite), json(r));
    }
    // Every key suppressed (g from -120 to -240, where 1 + exp(-g) is Infinity in f32), or none (g to 240).
    const gated = await run(async b => {
      const engine = await getGpuEngine(), m = await __ld(b), n = 6 * 9, res = {};
      for (const s of [-1, 1]) { const x = __rnd(n, 18, 1).map(v => s * (1.5 + 0.5 * v)), g = await segForwardGpu(engine, m, x, 6, 9);
        res[s < 0 ? 'suppressed' : 'open'] = { ...__cmp(m, g, await __cpu(m, x, 6, 9)), finite: g.maps.every(Number.isFinite) }; }
      return res;
    }, await real(logitGraph(0.5, 4, 120)));
    measured['attn gates of ±240'] = gated;
    record(`attn, every gate logit between -120 and -240, or between 120 and 240: no NaN or Inf, = CPU within gate 2a (max ${exp(gated.suppressed?.max)}, ${exp(gated.open?.max)})`,
      !gated.err && [gated.suppressed, gated.open].every(q => q.pass && q.finite), json(gated));
    // 3 heads x 33x17 pixels = 27 workgroups of 64: at 6 per dimension they take 5 rows.
    const rowsOf = await run(async b => {
      const engine = await getGpuEngine(), m = await __ld(b), x = __rnd(33 * 17, 19), L = engine.limits, keep = L.maxComputeWorkgroupsPerDimension, one = await segForwardGpu(engine, m, x, 33, 17);
      const max = Math.ceil(Math.sqrt(3 * 33 * 17 / engine.wg1D)) + 1; let many;
      destroySegGpuCache();          // fresh buffers: a pixel the second run leaves out must not keep the first run's value
      try { L.maxComputeWorkgroupsPerDimension = max; many = await segForwardGpu(engine, m, x, 33, 17); } finally { L.maxComputeWorkgroupsPerDimension = keep; }
      return { max, groups: Math.ceil(3 * 33 * 17 / engine.wg1D), eq: __eq(one.maps, many.maps) };
    }, await real(attnGraph(6, 3, 4)));
    record(`attn dispatched in two dimensions (${rowsOf.groups} workgroups, ${rowsOf.max} per dimension) = in one, bit for bit`, !rowsOf.err && rowsOf.groups > rowsOf.max && rowsOf.eq, json(rowsOf));
    const long = await run(async b => {
      const engine = await getGpuEngine(), m = await __ld(b), N = 64, x = __rnd(N * N, 15), res = __cmp(m, await segForwardGpu(engine, m, x, N, N), await __cpu(m, x, N, N));
      const t0 = performance.now(); await segForwardGpu(engine, m, x, N, N); res.ms = performance.now() - t0;
      return res;
    }, await real(attnGraph(8, 2, 0)));
    measured['attn, one window of 4,096 tokens'] = long;
    record(`attn, one window of 4,096 tokens (64x64 noise, 8 channels, 2 heads): = CPU within gate 2a (max ${exp(long.max)}); the whole graph takes ${long.ms?.toFixed(0)} ms on the GPU`, long.pass, json(long));
    // 16,384 tokens of two pixel values in equal numbers attend like a 2-pixel image of them, which is the CPU's reference here
    // (its own run takes a minute). A plain f32 running sum is over the gate on each of the three.
    const huge = await run(async b => {
      const engine = await getGpuEngine(), m = await __ld(b), N = 128, n = N * N, res = {};
      for (const [id, pair, at] of [['two flat halves', [0.1, 0.7], i => (i < n / 2 ? 0 : 1)], ['stripes', [0.1, 0.7], i => i & 1], ['a flat field', [0.7, 0.7], i => i & 1]]) {
        const two = await __cpu(m, Float32Array.from(pair), 2, 1), t0 = performance.now(), g = await segForwardGpu(engine, m, Float32Array.from({ length: n }, (_, i) => pair[at(i)]), N, N), ms = performance.now() - t0;
        const outs = m.compiled.outputs.map((q, k) => gate2a(g.maps.subarray(k * n, (k + 1) * n), Float32Array.from({ length: n }, (_, i) => two.maps[2 * k + at(i)]), { sigmoid: q.act === 'sigmoid' }));
        res[id] = { pass: outs.every(q => q.pass), max: Math.max(...outs.map(q => q.max)), tiles: g.tiles, ms }; }
      return res;
    }, await real({ ...logitGraph(4, 0), tile: 128 }));
    measured['attn, one window of 16,384 tokens'] = huge;
    const kinds = ['two flat halves', 'stripes', 'a flat field'];
    record(`attn, one window of 16,384 tokens (128x128): = the same tokens' 2-pixel image on the CPU within gate 2a (${kinds.map(k => `${k} max ${exp(huge[k]?.max)}`).join(', ')}; ${huge['a flat field']?.ms.toFixed(0)} ms on the GPU)`,
      !huge.err && kinds.every(k => huge[k].pass && huge[k].tiles === 1), json(huge));

    // The private accumulator holds 128 channels of one head (RP6): the head dimension counts, not C.
    for (const [C, heads] of [[128, 1], [256, 2]]) {
      const r = await run(async b => {
        const engine = await getGpuEngine(), m = await __ld(b), lines = [], x = __rnd(33 * 17, 16), el = await segGpuEligibility(m, segGpuPlan(engine, m, 33, 17), engine, s => lines.push(s));
        const cmp = __cmp(m, await segForwardGpu(engine, m, x, 33, 17), await __cpu(m, x, 33, 17)), g = await __core(m, x, 33, 17, { useGpu: true });
        return { el, lines, cmp, path: g.path, warn: g.warn };
      }, await real(attnGraph(C, heads, 4)));
      measured[`attn C ${C} heads ${heads}`] = r;
      record(`attn, ${C} channels in ${heads} head${heads > 1 ? 's' : ''} (head dimension 128): runs on the GPU without a warning, = CPU within gate 2a (max ${exp(r.cmp?.max)})`,
        !r.err && r.el === true && r.path === 'gpu' && r.warn.length === 0 && r.cmp.pass, json(r));
    }
    const wide = await run(async b => {
      const engine = await getGpuEngine(), m = await __ld(b), img = __rnd(40 * 40, 17), lines = [], res = { lines, alive: true };
      res.el = await segGpuEligibility(m, segGpuPlan(engine, m, 40, 40), engine, s => lines.push(s));
      res.direct = await segForwardGpu(engine, m, img, 40, 40).then(() => null, e => e.message);
      const g = await __core(m, img, 40, 40, { useGpu: true }), cpu = await __core(m, img, 40, 40, { cpuOnly: true });
      res.core = { path: g.path, reasons: g.reasons, warn: g.warn, eq: __eq(g.r.maps.fg, cpu.r.maps.fg) && __eq(g.r.maps.dist, cpu.r.maps.dist) && __eq(g.r.labels, cpu.r.labels) };
      res.selfTest = m.gpuSelfTest !== null || m.gpuOk !== null; res.alive = engine.available;
      const n = logHistory.length; $('useGpu').checked = true;
      const l = await loadSegModel(new File([__buf(b)], 'wide.safetensors')); await new Promise(r => setTimeout(r, 300));
      res.load = { loaded: !!l, selfTest: !!l && l.gpuSelfTest !== null, warn: logHistory.slice(n).filter(e => e.type === 'log' && e.text.startsWith('!!!')).map(e => e.text) };
      return res;
    }, await real(attnGraph(130, 1, 4)));
    const says = t => ['op t ', '130', '128'].every(s => (t || '').includes(s));
    record('attn of head dimension 130: not eligible (unsupported), the reason names the op and both sizes, no GPU self-test; segForwardGpu throws it too',
      !wide.err && wide.el.eligible === false && wide.el.reason === 'unsupported' && says(wide.el.why) && wide.lines.length === 0 && !wide.selfTest && says(wide.direct) && wide.alive, json(wide));
    record(`head dimension 130: the core runs on the CPU (the CPU's result) after one line: ${wide.core?.warn[0]}`,
      !wide.err && wide.core.path !== 'gpu' && json(wide.core.reasons) === json(['unsupported']) && wide.core.eq && wide.core.warn.length === 1 && says(wide.core.warn[0]), json(wide));
    record('Load model with head dimension 130: loaded, no GPU self-test started, no warning', !wide.err && wide.load.loaded && !wide.load.selfTest && wide.load.warn.length === 0, json(wide));

    // 6. G2c.
    const g2c = await run(async ({ b, mix }) => {
      const engine = await getGpuEngine(), m = await __ld(b), s = m.selftest, E = Math.max(s.W, s.H), [TX, TY] = engine.wg2D, res = { absent: {} };
      const msg = f => { try { f(); return null; } catch (e) { return e.message; } };
      const pipes = await segGpuPipelines(engine, TX, TY, m.compiled), cache = segGpuCacheFor(engine, m, E), c1 = await segGpuPipelines(engine, TX, TY);
      const enc = (c, p) => msg(() => segGpuEncodeTile(engine, cache, p, c, s.input, s.W, s.H, TX, TY, 0));
      const at = m.compiled.ops.findIndex(o => o.op === 'instance_norm'), ops = m.compiled.ops.map((o, i) => (i === at ? { ...o, op: 'bogus' } : o));
      try {
        res.control = enc(m.compiled, pipes);
        await engine.device.queue.onSubmittedWorkDone();
        res.unknown = enc({ ...m.compiled, ops }, pipes);
        for (const [op, key] of [['instance_norm', 'inorm'], ['add', 'add'], ['mul', 'mul'], ['conv2d', 'k3']]) res.absent[op] = !!pipes[key] && enc(m.compiled, { ...pipes, [key]: undefined });
        res.cache = msg(() => segGpuCacheFor(engine, { ...m, key: 'bogus', compiled: { ...m.compiled, ops } }, E));
        res.c1 = Object.keys(c1).filter(k => c1[k]).sort();
      } finally { destroySegGpuCache(); }
      const mx = await __ld(mix), img = __rnd(40 * 40, 12), q = mx.selftest;
      const g = await __core(mx, img, 40, 40, { useGpu: true }), cpu = await __core(mx, img, 40, 40, { cpuOnly: true }), sg = { sigmoid: true };
      res.mix = { path: g.path, reasons: g.reasons, warn: g.warn, fg: gate2a(g.r.maps.fg, cpu.r.maps.fg, sg), dist: gate2a(g.r.maps.dist, cpu.r.maps.dist, sg), alive: engine.available };
      try { const p = await segGpuPipelines(engine, TX, TY, mx.compiled), k = segGpuCacheFor(engine, mx, Math.max(q.W, q.H));
        res.absent.attn = !!p.attn && msg(() => segGpuEncodeTile(engine, k, { ...p, attn: undefined }, mx.compiled, q.input, q.W, q.H, TX, TY, 0)); }
      catch (e) { res.absent.attn = e.message; } finally { destroySegGpuCache(); }
      return res;
    }, { b: busy, mix: fx('c2-mix') });
    record('G2c: an unknown op throws, naming it, in segGpuEncodeTile and segGpuCacheFor; the unchanged graph encodes', !g2c.err && g2c.control === null && /unknown op bogus/.test(g2c.unknown || '') && /unknown op bogus/.test(g2c.cache || ''), json(g2c));
    record('G2c: an op whose pipeline is absent throws, naming it (instance_norm, add, mul, conv2d, attn)', !g2c.err && Object.keys(g2c.absent).length === 5 && Object.entries(g2c.absent).every(([op, t]) => typeof t === 'string' && t.startsWith('segGpuEncodeTile: ') && t.includes('no pipeline for op ' + op)), json(g2c));
    record('a contract-1 run compiles the five contract-1 pipelines only', !g2c.err && json(g2c.c1) === json(['k1', 'k3', 'k3c1', 'pool', 'up']), json(g2c));
    record(`c2-mix (every static op, attn included): the core runs it on the GPU without a warning, = the CPU's maps within gate 2a (max ${exp(g2c.mix?.fg.max)}, ${exp(g2c.mix?.dist.max)})`,
      !g2c.err && g2c.mix.path === 'gpu' && g2c.mix.warn.length === 0 && g2c.mix.fg.pass && g2c.mix.dist.pass && g2c.mix.alive, json(g2c));
    writeResults('test-segmodel-c2-gpu', { env, results, measured });
  }
} finally { await browser.close(); }

if (skip) {
  console.log(`SKIP: no WebGPU (${skip}); use a machine with WebGPU, set WEBSMLM_TEST_WEBGPU=swiftshader (software WebGPU), or on headless Linux WEBSMLM_BROWSER_ARGS="--enable-unsafe-webgpu --enable-features=Vulkan"`);
  process.exit(0);
}
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Contract-2 segmentation model GPU checks passed.');
