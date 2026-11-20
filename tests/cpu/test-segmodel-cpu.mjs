#!/usr/bin/env node
// Segmentation model CPU interpreter (webSMLM.html, MODULE: segmodel, spec §4, §5, §6.2, §14): naive and
// row-streaming conv agree bit for bit, the upsample/maxpool known answers, the tile halo against the
// closed formula and against an independent backward computation, the R9 graph rules 8-11, the T-ref buffer
// plan, tiled = untiled on both fixtures, the fixtures' self-tests, and the percentile / resample /
// watershed results the kit stored in the fixtures' .cases.safetensors files. Fixture B goes through the
// same loops as A; nothing here is specific to either.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, TREF_SRC, BACK_HALO_SRC } from '../lib/segmodel-fixture.mjs';

const { browser, page } = await launchPage({ headless: true });
const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const sameArr = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
const json = v => JSON.stringify(v);

try {
  await page.evaluate(src => (0, eval)(src), TREF_SRC);
  await page.evaluate(src => (0, eval)(src), BACK_HALO_SRC);

  // 1. Naive = row-streaming, every element (Object.is), with non-zero offsets and one shared scratch.
  const conv = await page.evaluate(() => {
    const scr = { pad: new Float64Array(18 * 18), acc: [0, 1, 2, 3].map(() => new Float64Array(256)) };
    let combos = 0, elems = 0; const bad = [];
    for (const cin of [1, 3, 5]) for (const cout of [1, 4, 6]) for (const k of [1, 3]) for (const act of ['none', 'relu', 'sigmoid'])
      for (const [W, H] of [[7, 5], [16, 16]]) {
        const rnd = mulberry32(1000 + combos), u = () => 2 * rnd() - 1, P = W * H, nw = cout * cin * k * k;
        const src = Float32Array.from({ length: 3 + cin * P }, u), wts = Float32Array.from({ length: 2 + nw + cout }, u);
        const a = new Float32Array(5 + cout * P), b = new Float32Array(5 + cout * P);
        segConv2dCHWNaive(src, 3, cin, W, H, wts, 2, 2 + nw, cout, k, act, a, 5);
        segConv2dCHW(src, 3, cin, W, H, wts, 2, 2 + nw, cout, k, act, b, 5, scr);
        let diff = 0; for (let i = 5; i < a.length; i++) if (!Object.is(a[i], b[i])) diff++;
        for (let i = 0; i < 5; i++) if (a[i] !== 0 || b[i] !== 0) diff++;     // nothing written below dOff
        if (diff) bad.push(`cin${cin} cout${cout} k${k} ${act} ${W}x${H}: ${diff}`);
        combos++; elems += cout * P;
      }
    return { combos, elems, bad };
  });
  record(`naive = row-streaming conv, bit-identical (${conv.combos} combinations, ${conv.elems} values)`, conv.combos === 108 && conv.bad.length === 0, json(conv.bad.slice(0, 5)));

  // 2. Upsample known answers (the docstring examples) and 3. maxpool.
  const ups = await page.evaluate(() => {
    const up = (src, w, h, bil) => { const d = new Float32Array(4 * w * h); segUpsample2(Float32Array.from(src), 0, 1, w, h, bil, d, 0); return Array.from(d); };
    const mp = new Float32Array(4); segMaxPool2(Float32Array.from({ length: 16 }, (_, i) => i), 0, 1, 4, 4, mp, 0);
    return { b22: up([1, 2, 3, 4], 2, 2, true), b33: up([1, 2, 0, 3, 4, 0, 0, 0, 0], 3, 3, true), n22: up([1, 2, 3, 4], 2, 2, false), mp: Array.from(mp) };
  });
  record('upsample bilinear 2x2 known answer', sameArr(ups.b22, [1, 1.25, 1.75, 2, 1.5, 1.75, 2.25, 2.5, 2.5, 2.75, 3.25, 3.5, 3, 3.25, 3.75, 4]), json(ups.b22));
  record('upsample bilinear 3x3 known answer', sameArr(ups.b33, [1, 1.25, 1.75, 1.5, 0.5, 0, 1.5, 1.75, 2.25, 1.875, 0.625, 0, 2.5, 2.75, 3.25, 2.625, 0.875, 0, 2.25, 2.4375, 2.8125, 2.25, 0.75, 0, 0.75, 0.8125, 0.9375, 0.75, 0.25, 0, 0, 0, 0, 0, 0, 0]), json(ups.b33));
  record('upsample nearest 2x2 known answer', sameArr(ups.n22, [1, 1, 2, 2, 1, 1, 2, 2, 3, 3, 4, 4, 3, 3, 4, 4]), json(ups.n22));
  record('maxpool 4x4 0..15 -> [5,7,13,15]', sameArr(ups.mp, [5, 7, 13, 15]), json(ups.mp));

  // numpy 2.5.4 np.percentile on float64 arrays where numpy's two lerp branches (t < 0.5 from below, else from
  // above) round differently; the fixture percentiles alone do not tell them apart.
  const pctRef = [[[-0.838, -0.143, 0.15, 0.225], 33, -0.14995], [[-0.838, -0.143, 0.15, 0.225], 99, 0.22274999999999998],
    [[-0.864, -0.854, -0.296, 0.957, 1.998], 67, 0.5560400000000002], [[-0.864, -0.854, -0.296, 0.957, 1.998], 99.5, 1.97718]];
  const pctGot = await page.evaluate(refs => refs.map(([x, p]) => segPercentile(x.slice().reverse(), [p])[0]), pctRef);
  record('percentile = numpy where the two lerp branches differ', sameArr(pctGot, pctRef.map(r => r[2])), json({ got: pctGot, want: pctRef.map(r => r[2]) }));

  // 4-5. The tile halo of T-ref against the closed formula (D >= 3) and the backward computation (D >= 2).
  const halos = await page.evaluate(() => {
    const rows = [];
    for (const D of [2, 3, 4, 5]) for (const n of [1, 2, 3]) for (const mode of ['bilinear', 'nearest']) {
      const { desc, tensors } = trefModel(D, 1, n, mode), c = segCompileGraph(desc, tensors);
      rows.push({ D, n, mode, halo: c.halo, back: backHalo(c) });
    }
    return rows;
  });
  const formula = r => (3 * r.n + (r.mode === 'bilinear' ? 1 : 0)) * 2 ** r.D;
  const hf = halos.filter(r => r.D >= 3), hb = halos;
  record(`halo = (3n + [bilinear]) 2^D for D 3..5, n 1..3, both modes (${hf.length} graphs)`,
    hf.length === 18 && hf.every(r => r.halo === formula(r)), json(hf.filter(r => r.halo !== formula(r))));
  const pick = (D, n, mode) => halos.find(r => r.D === D && r.n === n && r.mode === mode);
  record('halo: D 4 n 2 is 112 (bilinear) / 96 (nearest); D 3 n 2 is 56 / 48',
    [pick(4, 2, 'bilinear').halo, pick(4, 2, 'nearest').halo, pick(3, 2, 'bilinear').halo, pick(3, 2, 'nearest').halo].join() === '112,96,56,48', json(pick(4, 2, 'bilinear')));
  record(`halo = the backward interval computation for D 2..5, n 1..3, both modes (${hb.length} graphs)`,
    hb.length === 24 && hb.every(r => r.back === r.halo), json(hb.filter(r => r.back !== r.halo)));
  record('halo: D 2, n 3, bilinear is 36 (the formula gives 40 there)', pick(2, 3, 'bilinear').halo === 36 && pick(2, 3, 'bilinear').back === 36, json(pick(2, 3, 'bilinear')));

  // 6 + 8. The v1 topology (D 4, c0 16, n 2, bilinear): feature-op halo, buffer plan, arena, tile pick.
  const v1 = await page.evaluate(() => {
    const { desc, tensors } = trefModel(4, 16, 2, 'bilinear'), c = segCompileGraph(desc, tensors), E = 608;
    const kinds = k => c.bufs.filter(b => b.kind === k).length;
    return {
      halo: c.halo, featHalo: segTileHalo({ ...c, outputs: [] }), slots: c.scratchSlots, feat: kinds('feat'), out: kinds('out'), concat: kinds('concat'),
      arenaGpu: segArenaBytes(c, E, E, false), arenaCpu: segArenaBytes(c, E, E, true),
      pickCpu: segPickTile(c, 4096, 4096, 192 * 1048576, true), pickGpu: segPickTile(c, 4096, 4096, 256 * 1048576, false, 128 * 1048576),
    };
  });
  const E = 608;
  record('v1 halo: feature op alone 64 px, all outputs 112 px', v1.featHalo === 64 && v1.halo === 112, json({ featHalo: v1.featHalo, halo: v1.halo }));
  record('v1 buffer plan: 2 scratch slots, 1 feat, 1 out, 4 concat', v1.slots === 2 && v1.feat === 1 && v1.out === 1 && v1.concat === 4, json(v1));
  record('v1 arena(608) = 504 E^2 on the GPU; the CPU adds 32 E^2 + 8 (E+2)^2',
    v1.arenaGpu === 504 * E * E && v1.arenaCpu - v1.arenaGpu === 32 * E * E + 8 * (E + 2) * (E + 2), json(v1));
  record('v1 tile pick: 608 at 192 MiB on the CPU, 720 at 256 MiB / 128 MiB buffers on the GPU', v1.pickCpu === 608 && v1.pickGpu === 720, json(v1));

  // 7. R9 rules 8-11: each variant reaches its own rule and names it.
  const rules = [
    ['rule 8 (output from a conv read by another op)', 'r8', 'must come from a conv2d that no other op reads'],
    ['rule 9 (sigmoid output on a conv with an activation)', 'r9', 'has act sigmoid, so its conv must have act none'],
    ['rule 10 (output channel not below min(cout, 32))', 'r10', 'is not below min(cout, 32)'],
    ['rule 11 (OOD feature over 512 channels)', 'r11', 'ood.feature has more than 512 channels'],
  ];
  for (const [label, v, text] of rules) {
    const r = await page.evaluate(v => {
      const m = v === 'r11' ? trefModel(1, 4, 1, 'nearest', { featCout: 513 }) : trefModel(2, 4, 2, 'bilinear'), g = m.desc.graph;
      if (v === 'r8') g.outputs[0].from = 'dec0.conv1';
      if (v === 'r9') g.ops.find(o => o.id === 'head').act = 'relu';
      if (v === 'r10') g.outputs[1].channel = 2;
      try { segCompileGraph(m.desc, m.tensors); return { threw: false }; }
      catch (e) { return { threw: true, code: e.segCode, args: e.segArgs || null, msg: e.message }; }
    }, v);
    record(`R9 ${label}`, r.threw && r.code === 'R9' && typeof r.args?.[1] === 'string' && r.args[1].includes(text), json(r));
  }

  // 9. Tiled = untiled on both fixtures (maps, feature map, window features, element for element).
  const tiledRun = (file, Wp, Hp, seed) => page.evaluate(async ({ b, Wp, Hp, seed }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled;
    const rnd = mulberry32(seed), input = Float32Array.from({ length: c.cin * Wp * Hp }, () => -1 + 3 * rnd());
    const run = async E => {
      let calls = 0;
      const r = await segForwardTiled(c, input, Wp, Hp, E, (t, w, h) => { calls++; return segRunSync(segForwardTile(c, m.wts, t, w, h)); });
      return { r, calls };
    };
    const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    const E1 = Math.max(Wp, Hp), E2 = 2 * c.halo + (1 << c.D), u = await run(E1), s = await run(E2), l = c.featLevel;
    const win = r => segOodWindows(r.feat, c.featCh, Wp >> l, Hp >> l, l, Wp, Hp, m.ood.windowPx), wu = win(u.r), ws = win(s.r);
    const spread = a => { let lo = Infinity, hi = -Infinity; for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo; };
    return { D: c.D, halo: c.halo, E1, E2, callsUntiled: u.calls, callsSmall: s.calls,
      mapsEq: same(u.r.maps, s.r.maps), featEq: same(u.r.feat, s.r.feat), nWin: wu.length,
      winEq: wu.length === ws.length && wu.every((g, i) => same(g, ws[i])), mapSpread: spread(u.r.maps), featSpread: spread(u.r.feat) };
  }, { b: b64(readFileSync(file)), Wp, Hp, seed });
  for (const [name, fx, Wp, Hp] of [['A', FIXTURES.A, 100, 84], ['B', FIXTURES.B, 104, 88]]) {
    const t = await tiledRun(fx.model, Wp, Hp, 7);
    record(`tiled = untiled, fixture ${name} (D ${t.D}, halo ${t.halo}, ${t.callsSmall} tiles at E ${t.E2}, ${t.nWin} OOD windows)`,
      t.callsUntiled === 1 && t.callsSmall > 1 && t.mapsEq && t.featEq && t.winEq && t.nWin >= 1 && t.mapSpread > 0 && t.featSpread > 0, json(t));
  }

  // 10. The fixtures' self-tests, 11. percentiles and resample, 12. Gate 2b: the watershed on the stored maps.
  for (const [name, fx] of Object.entries(FIXTURES)) {
    const cs = readCases(readFileSync(fx.cases));
    const payload = cs.meta.map(c => ({ name: c.name, input: Array.from(cs.t(c.name + '.input')), fg: Array.from(cs.t(c.name + '.fg')), dist: Array.from(cs.t(c.name + '.dist')) }));
    const got = await page.evaluate(async ({ b, meta, payload }) => {
      const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors');
      const nz = m.desc.input.normalisation, areaUm2 = m.desc.postprocess.params.min_area_um2;
      return { maxDiff: m.selftest.maxDiff, cases: meta.map((c, i) => {
        const p = payload[i], img = Float32Array.from(p.input), [lo, hi] = segPercentile(img, [nz.lo, nz.hi]);
        const norm = segNormalise(img, lo, hi, nz);
        const minArea = segMinAreaPx(areaUm2, c.pxnm);
        const labels = segPostDistanceWatershed(Float32Array.from(p.fg), Float32Array.from(p.dist), c.w, c.h,
          { fgThreshold: c.fg_threshold, hMin: c.h_min, minAreaPx: minArea });
        return { pct: [lo, hi], resampled: c.resampled ? Array.from(segResample(norm, c.w, c.h, c.W2, c.H2)) : null, minArea, labels: Array.from(labels) };
      }) };
    }, { b: b64(readFileSync(fx.model)), meta: cs.meta, payload });
    record(`fixture ${name} self-test max difference ${got.maxDiff.toExponential(2)} <= 1e-4`, got.maxDiff <= 1e-4, String(got.maxDiff));
    cs.meta.forEach((c, i) => {
      const g = got.cases[i], tag = `fixture ${name} ${c.name}`;
      record(`${tag}: percentiles = numpy float64 values`, sameArr(g.pct, Array.from(cs.t(c.name + '.pct'))), json({ got: g.pct, want: Array.from(cs.t(c.name + '.pct')) }));
      if (c.resampled) {
        const want = cs.t(c.name + '.norm_resampled'); let md = Infinity;
        if (g.resampled.length === want.length) { md = 0; g.resampled.forEach((v, j) => { md = Math.max(md, Math.abs(v - want[j])); }); }
        record(`${tag}: resample ${c.w}x${c.h} -> ${c.W2}x${c.H2} within 1e-6 of torch (max ${md.toExponential(2)})`, md <= 1e-6, `max difference ${md}, lengths ${g.resampled.length}/${want.length}`);
      }
      const want = Array.from(cs.t(c.name + '.labels'));
      record(`${tag}: min area ${g.minArea} px = the kit's; watershed labels (${c.n_cells} cells) identical`,
        g.minArea === c.min_area_px && sameArr(g.labels, want) && Math.max(...want) === c.n_cells, json({ minArea: g.minArea, want: c.min_area_px, maxLabel: Math.max(...g.labels), cells: c.n_cells }));
    });
  }
} finally { await browser.close(); }

writeResults('test-segmodel-cpu', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model CPU checks passed.');
