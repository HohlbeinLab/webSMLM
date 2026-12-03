#!/usr/bin/env node
// Segmentation model CPU kernels against their oracles, bit for bit (webSMLM.html, MODULE: segmodel; spec §4.6, §7.4):
// segConv2dCHW (register-tiled) = segConv2dCHWNaive for every conv shape of the model, at the model's own tile sizes
// (the CPU tile segPickWorkers picks for 4 workers at 2048x2048, and the one tile of a 244x242 field) and at odd sizes
// that take the remainder and edge paths; every f32 output compared by its bits, and the 256 tile and the odd sizes also
// into f64 destinations, where the sums are kept whole. Each conv runs once without scratch and once with a NaN-filled
// scratch of the tile's arena size (segConvScratchLen), so stale scratch content cannot reach an output, and writes
// nothing outside its destination. segUpsample2 = the per-pixel reference formula (bilinear and nearest) at the model's
// upsample shapes and odd sizes. The arena: at the CPU tile the model's conv scratch is the §4.5 formula's
// ((E+2)^2 + 4 E^2 values, unchanged bytes for the v1 topology at E 608), and a synthetic model whose convs need more
// gets a larger arena, so segForwardTile allocates no scratch of its own (a counted Float64Array constructor; an arena
// with the formula's scratch alone is the control, where the conv must allocate).
// The shapes come from the model file given with --model (its header, through the page's parseSegModel), else from the
// v1 topology (T-ref with D 4, c0 16, n 2, bilinear: the shipped model's graph). Weights and inputs are seeded random.
//
// Usage: node tests/cpu/test-segmodel-conv-exact.mjs [--model <abs>]
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { b64, TREF_SRC } from '../lib/segmodel-fixture.mjs';

const USAGE = 'usage: node tests/cpu/test-segmodel-conv-exact.mjs [--model <abs>]';
const argv = process.argv.slice(2), mi = argv.indexOf('--model');
if (argv.some((a, i) => a !== '--model' && !(mi >= 0 && i === mi + 1))) { console.error(USAGE); process.exit(2); }
if (mi >= 0 && (!argv[mi + 1] || argv[mi + 1].startsWith('--'))) { console.error('--model needs a file\n' + USAGE); process.exit(2); }
const MODEL = mi >= 0 ? resolve(argv[mi + 1]) : null;
if (MODEL && !existsSync(MODEL)) { console.error(`--model ${MODEL} not found`); process.exit(2); }

const { browser, page } = await launchPage({ headless: true });
const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
let info;
try {
  await page.evaluate(src => (0, eval)(src), TREF_SRC);
  info = await page.evaluate(async b => {
    const c = b ? (await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors')).compiled
      : segCompileGraph(trefModel(4, 16, 2, 'bilinear').desc, trefModel(4, 16, 2, 'bilinear').tensors);
    window._exactC = c;
    const pick = segPickWorkers(c, 2048, 2048, 4, SEG_CPU_ARENA_BYTES, () => SEG_CPU_ARENA_BYTES);
    return { E: pick.E, D: c.D, convs: c.ops.filter(o => o.op === 'conv2d').map(o => `${o.id} ${o.cin}->${o.ch} k${o.k} L${o.level}`),
      ups: c.ops.filter(o => o.op === 'upsample2d').map(o => `${o.id} ${o.ch}ch ${o.bilinear ? 'bilinear' : 'nearest'} L${o.level}`) };
  }, MODEL ? b64(readFileSync(MODEL)) : null);
  console.log(`shapes from ${MODEL || 'the v1 topology (T-ref D 4, c0 16, n 2, bilinear)'}: ${info.convs.length} convs, ${info.ups.length} upsamples; CPU tile at 2048x2048 with 4 workers: E ${info.E}`);

  // One case: every conv of the model at tile EW x EH (each at its level), or one shape at w x h; acts and f64
  // destinations as given. Returns the number of values compared and the first mismatches.
  const convCase = (tile, acts, f64, seed) => page.evaluate(({ tile, acts, f64, seed }) => {
    const c = window._exactC, rnd = mulberry32(seed), u = () => 2 * rnd() - 1;
    const [EW, EH] = tile, scrLen = segConvScratchLen(c, EW, EH);          // segAllocArena's conv scratch for this tile
    let values = 0; const bad = [];
    for (const o of c.ops) {
      if (o.op !== 'conv2d') continue;
      const W = Math.max(1, EW >> o.level), H = Math.max(1, EH >> o.level), P = W * H, nw = o.ch * o.cin * o.k * o.k;
      const src = Float32Array.from({ length: 3 + o.cin * P }, () => (rnd() < 0.2 ? 0 : u()));
      const wts = Float32Array.from({ length: 2 + nw + o.ch }, () => 0.25 * u());
      for (const act of acts.length ? acts : [o.act]) for (const Dst of f64 ? [Float32Array, Float64Array] : [Float32Array]) {
        const want = new Dst(5 + o.ch * P + 4);
        segConv2dCHWNaive(src, 3, o.cin, W, H, wts, 2, 2 + nw, o.ch, o.k, act, want, 5);
        for (const scr of [null, { pad: new Float64Array(scrLen).fill(NaN) }]) {
          const got = new Dst(want.length);
          segConv2dCHW(src, 3, o.cin, W, H, wts, 2, 2 + nw, o.ch, o.k, act, got, 5, scr);
          const A = new Uint32Array(want.buffer), B = new Uint32Array(got.buffer);
          let diff = 0; for (let i = 0; i < A.length; i++) if (A[i] !== B[i]) diff++;
          if (diff) bad.push(`${o.id} ${W}x${H} ${act} ${Dst.name} scratch ${scr ? 'NaN-filled' : 'none'}: ${diff} words differ`);
          values += o.ch * P;
        }
      }
    }
    return { values, bad };
  }, { tile, acts, f64, seed });

  for (const [label, tile, acts, f64] of [
    [`the CPU tile ${info.E}x${info.E} (2048x2048, 4 workers)`, [info.E, info.E], [], false],
    ['the one tile of a 244x242 field (256x256), f32 and f64 destinations', [256, 256], [], true],
    ['odd 37x23 (remainder columns), all acts, f32 and f64 destinations', [37, 23], ['none', 'relu', 'sigmoid'], true],
    ['tiny 1x1, 2x3, 5x4 (edges only), all acts, f32 and f64 destinations', null, ['none', 'relu', 'sigmoid'], true]]) {
    const tiles = tile ? [tile] : [[1, 1], [2, 3], [5, 4]];
    let values = 0; const bad = [];
    for (const [k, t] of tiles.entries()) { const r = await convCase(t, acts, f64, 1000 + 17 * k + t[0]); values += r.values; bad.push(...r.bad); }
    record(`conv = oracle bit for bit at ${label}: every conv shape of the model, ${values} values`, values > 0 && bad.length === 0, JSON.stringify(bad.slice(0, 5)));
  }

  // Odd channel counts (the unpaired last channel) at every kernel size, into f32 and f64.
  const odd = await page.evaluate(() => {
    const rnd = mulberry32(77), u = () => 2 * rnd() - 1, bad = []; let values = 0;
    for (const [cin, cout] of [[1, 1], [3, 5], [5, 7], [2, 9]]) for (const k of [1, 3]) for (const Dst of [Float32Array, Float64Array]) {
      const W = 9, H = 7, P = W * H, nw = cout * cin * k * k, src = Float32Array.from({ length: cin * P }, u), wts = Float32Array.from({ length: nw + cout }, u);
      const want = new Dst(cout * P), got = new Dst(cout * P);
      segConv2dCHWNaive(src, 0, cin, W, H, wts, 0, nw, cout, k, 'relu', want, 0);
      segConv2dCHW(src, 0, cin, W, H, wts, 0, nw, cout, k, 'relu', got, 0, { pad: new Float64Array(4096).fill(NaN) });
      if (!want.every((v, i) => Object.is(v, got[i]))) bad.push(`cin ${cin} cout ${cout} k ${k} ${Dst.name}`);
      values += cout * P;
    }
    return { values, bad };
  });
  record(`conv = oracle bit for bit for odd channel counts (k 1 and 3, f32 and f64, ${odd.values} values)`, odd.bad.length === 0, JSON.stringify(odd.bad));

  // Upsample: the per-pixel reference formula (PyTorch align_corners=False) at the model's shapes and odd sizes.
  const up = await page.evaluate(E => {
    const c = window._exactC, rnd = mulberry32(5), bad = []; let values = 0;
    const ref = (src, so, C, w, h, bilinear, dst, dOff) => {
      const W = 2 * w, H = 2 * h;
      const axis = (d, n) => { const s = Math.max((d + 0.5) * 0.5 - 0.5, 0), i0 = Math.min(Math.floor(s), n - 1);
        const l1 = Math.min(Math.max(s - i0, 0), 1); return [i0, i0 + (i0 < n - 1 ? 1 : 0), l1]; };
      for (let ch = 0; ch < C; ch++) { const s = so + ch * w * h, d = dOff + ch * W * H;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          if (!bilinear) { dst[d + y * W + x] = src[s + (y >> 1) * w + (x >> 1)]; continue; }
          const [x0, x1, lx] = axis(x, w), [y0, y1, ly] = axis(y, h);
          dst[d + y * W + x] = (1 - ly) * ((1 - lx) * src[s + y0 * w + x0] + lx * src[s + y0 * w + x1]) + ly * ((1 - lx) * src[s + y1 * w + x0] + lx * src[s + y1 * w + x1]);
        } }
    };
    const shapes = [...c.ops.filter(o => o.op === 'upsample2d').map(o => [o.ch, E >> (o.level + 1), E >> (o.level + 1)]), [3, 1, 1], [3, 1, 3], [3, 3, 2], [3, 5, 7], [3, 19, 19]];
    for (const [C, w, h] of shapes) for (const bil of [true, false]) for (const Dst of [Float32Array, Float64Array]) {
      const src = Float32Array.from({ length: 2 + C * w * h }, () => 8 * rnd() - 4), want = new Dst(1 + 4 * C * w * h + 3), got = new Dst(want.length);
      ref(src, 2, C, w, h, bil, want, 1); segUpsample2(src, 2, C, w, h, bil, got, 1);
      if (!want.every((v, i) => Object.is(v, got[i]))) bad.push(`${C}ch ${w}x${h} ${bil ? 'bilinear' : 'nearest'} ${Dst.name}`);
      values += 4 * C * w * h;
    }
    return { values, bad };
  }, info.E);
  record(`upsample = per-pixel reference bit for bit at the model's upsample shapes and odd sizes (${up.values} values)`, up.bad.length === 0, JSON.stringify(up.bad.slice(0, 5)));

  // Arena at the CPU tile: the §4.5 formula's bytes, and the largest conv's scratch need fits in it.
  const ar = await page.evaluate(E => {
    const c = window._exactC, gpu = segArenaBytes(c, E, E, false), cpu = segArenaBytes(c, E, E, true);
    const need = Math.max(...c.ops.filter(o => o.op === 'conv2d').map(o => segConvScratchNeed(o.cin, o.ch, o.k, E >> o.level)));
    return { E, cpu, formula: gpu + 32 * E * E + 8 * (E + 2) * (E + 2), need, len: segConvScratchLen(c, E, E) };
  }, info.E);
  console.log(`  arena at E ${ar.E}: segArenaBytes ${ar.cpu} B, buffers + 32 E^2 + 8 (E+2)^2 = ${ar.formula} B; largest conv need ${ar.need} of ${ar.len} scratch values`);
  record(`arena at the CPU tile E ${ar.E}: ${ar.cpu} B = the formula (buffers + 32 E^2 + 8 (E+2)^2); the largest conv's need (${ar.need} values) fits in its scratch`,
    ar.cpu === ar.formula && ar.need <= ar.len, JSON.stringify(ar));

  // A model whose convs need more scratch than the formula gives: the arena grows by exactly that, and a forward pass
  // on it constructs no scratch array of its own (Float64Array constructions longer than the tile edge are counted;
  // the control arena has the formula's scratch only, where the conv must allocate). Both give the same maps.
  const wide = await page.evaluate(() => {
    const { desc, tensors } = trefModel(1, 128, 1, 'nearest'), rnd = mulberry32(9), E = 32;
    for (const t of Object.values(tensors)) for (let i = 0; i < t.data.length; i++) t.data[i] = 0.1 * (2 * rnd() - 1);
    const c = segCompileGraph(desc, tensors), legacy = (E + 2) ** 2 + 4 * E * E, len = segConvScratchLen(c, E, E);
    const need = Math.max(...c.ops.filter(o => o.op === 'conv2d').map(o => segConvScratchNeed(o.cin, o.ch, o.k, E >> o.level)));
    const tile = Float32Array.from({ length: c.cin * E * E }, () => rnd());
    const run = arena => {
      const Orig = Float64Array; let n = 0;
      globalThis.Float64Array = new Proxy(Orig, { construct(t, a) { if (typeof a[0] === 'number' && a[0] > E) n++; return Reflect.construct(t, a); } });
      try { const r = segRunSync(segForwardTile(c, c.wts, tile, E, E, arena)); return { n, r }; } finally { globalThis.Float64Array = Orig; }
    };
    const arena = segAllocArena(c, E, E), control = { ...segAllocArena(c, E, E), scr: { pad: new Float64Array(legacy) } };
    const a = run(arena), b = run(control);
    return { E, legacy, len, need, grow: segArenaBytes(c, E, E, true) - segArenaBytes(c, E, E, false), scr: arena.scr.pad.length,
      fresh: a.n, freshControl: b.n, same: a.r.out.every((v, i) => Object.is(v, b.r.out[i])) && a.r.feat.every((v, i) => Object.is(v, b.r.feat[i])) };
  });
  record(`a wider model (T-ref D 1, c0 128) at E ${wide.E}: scratch ${wide.len} values = its largest conv's need (the formula gives ${wide.legacy}), counted by segArenaBytes; segForwardTile allocates no scratch (${wide.fresh} arrays; ${wide.freshControl} with the formula's scratch alone), same maps`,
    wide.len === wide.need && wide.need > wide.legacy && wide.grow === 8 * wide.len && wide.scr === wide.len && wide.fresh === 0 && wide.freshControl > 0 && wide.same, JSON.stringify(wide));
} finally { await browser.close(); }

writeResults('test-segmodel-conv-exact', { model: MODEL || 'v1 topology (T-ref)', tileE: info && info.E, convs: info && info.convs, upsamples: info && info.ups, results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model CPU kernels match their oracles bit for bit.');
