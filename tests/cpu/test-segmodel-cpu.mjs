#!/usr/bin/env node
// Segmentation model CPU interpreter (webSMLM.html, MODULE: segmodel, spec §4, §5, §6.2, §14): naive and
// register-tiled conv agree bit for bit, the upsample/maxpool known answers, the tile halo against the
// closed formula and against an independent backward computation, the R9 graph rules 8-11, the T-ref buffer
// plan, tiled = untiled on both fixtures, the fixtures' self-tests, and the percentile / resample /
// watershed results the kit stored in the fixtures' .cases.safetensors files. Fixture B goes through the
// same loops as A; nothing here is specific to either. The core section runs segmentWithModelCore end to end
// on every case (gates 2a and 2c, sizes, the network counter and the map cache), then fixture A's refusals,
// memory and source checks, the minimum size, cancellation and the log lines.
// The tile-runner section checks that a skipped or failed tile never yields maps and stops its chain, and the
// bounded tile admission. The worker section (a second page, served over http because a file:// page may get no
// Web Workers) checks the segmentation worker pool against the main thread bit for bit, the model hand-over
// between workers, the per-worker error channel, the worker count under a short memory budget, and the workers'
// arenas (reused for smaller tiles, freed after a run).
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, TREF_SRC, BACK_HALO_SRC, gate2a, gate2c } from '../lib/segmodel-fixture.mjs';

const { browser, page } = await launchPage({ headless: true });
const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const sameArr = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
const json = v => JSON.stringify(v);

try {
  await page.evaluate(src => (0, eval)(src), TREF_SRC);
  await page.evaluate(src => (0, eval)(src), BACK_HALO_SRC);

  // 1. Naive = register-tiled, every element (Object.is), with non-zero offsets and one shared scratch. Each combination
  // runs twice: into Float32Array destinations (the stored values) and into Float64Array ones, where the f64 sums are
  // kept whole, so a different summation order cannot hide behind the f32 rounding.
  const conv = await page.evaluate(() => {
    const scr = { pad: new Float64Array(18 * 18), acc: [0, 1, 2, 3].map(() => new Float64Array(256)) };
    let combos = 0, elems = 0; const bad = [];
    for (const cin of [1, 3, 5]) for (const cout of [1, 4, 6]) for (const k of [1, 3]) for (const act of ['none', 'relu', 'sigmoid'])
      for (const [W, H] of [[7, 5], [16, 16]]) {
        const rnd = mulberry32(1000 + combos), u = () => 2 * rnd() - 1, P = W * H, nw = cout * cin * k * k;
        const src = Float32Array.from({ length: 3 + cin * P }, u), wts = Float32Array.from({ length: 2 + nw + cout }, u);
        for (const Dst of [Float32Array, Float64Array]) {
          const a = new Dst(5 + cout * P), b = new Dst(5 + cout * P);
          segConv2dCHWNaive(src, 3, cin, W, H, wts, 2, 2 + nw, cout, k, act, a, 5);
          segConv2dCHW(src, 3, cin, W, H, wts, 2, 2 + nw, cout, k, act, b, 5, scr);
          let diff = 0; for (let i = 5; i < a.length; i++) if (!Object.is(a[i], b[i])) diff++;
          for (let i = 0; i < 5; i++) if (a[i] !== 0 || b[i] !== 0) diff++;     // nothing written below dOff
          if (diff) bad.push(`${Dst.name} cin${cin} cout${cout} k${k} ${act} ${W}x${H}: ${diff}`);
          elems += cout * P;
        }
        combos++;
      }
    return { combos, elems, bad };
  });
  record(`naive = register-tiled conv, bit-identical into f32 and f64 destinations (${conv.combos} combinations, ${conv.elems} values)`, conv.combos === 108 && conv.bad.length === 0, json(conv.bad.slice(0, 5)));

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
    [[-0.864, -0.854, -0.296, 0.957, 1.998], 67, 0.5560400000000002], [[-0.864, -0.854, -0.296, 0.957, 1.998], 99.5, 1.97718],
    [[-0.609, 0.422, 0.778, 1.748], 42.5, 0.5198999999999999]];      // t = 0.275 < 0.5: the branch from below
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
    // arena: one arena for every tile (sized for the untiled run, so larger than each small tile); used counts the
    // tiles that ran in it rather than in a fresh one (segForwardTile writes the tile into its first buffer).
    const run = async (E, arena) => {
      let calls = 0, used = 0;
      const r = await segForwardTiled(c, input, Wp, Hp, E, (t, w, h) => { calls++; const o = segRunSync(segForwardTile(c, m.wts, t, w, h, arena));
        if (arena && t.every((v, i) => Object.is(v, arena.bufs[0][i]))) used++; return o; });
      return { r, calls, used };
    };
    const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    const E1 = Math.max(Wp, Hp), E2 = 2 * c.halo + (1 << c.D), u = await run(E1), s = await run(E2), l = c.featLevel;
    const big = await run(E2, segAllocArena(c, E1, E1));
    const win = r => segOodWindows(r.feat, c.featCh, Wp >> l, Hp >> l, l, Wp, Hp, m.ood.windowPx), wu = win(u.r), ws = win(s.r);
    const spread = a => { let lo = Infinity, hi = -Infinity; for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo; };
    return { D: c.D, halo: c.halo, E1, E2, callsUntiled: u.calls, callsSmall: s.calls,
      reuse: { calls: big.calls, used: big.used, maps: same(u.r.maps, big.r.maps), feat: same(u.r.feat, big.r.feat) },
      mapsEq: same(u.r.maps, s.r.maps), featEq: same(u.r.feat, s.r.feat), nWin: wu.length,
      winEq: wu.length === ws.length && wu.every((g, i) => same(g, ws[i])), mapSpread: spread(u.r.maps), featSpread: spread(u.r.feat) };
  }, { b: b64(readFileSync(file)), Wp, Hp, seed });
  for (const [name, fx, Wp, Hp] of [['A', FIXTURES.A, 100, 84], ['B', FIXTURES.B, 104, 88]]) {
    const t = await tiledRun(fx.model, Wp, Hp, 7);
    record(`tiled = untiled, fixture ${name} (D ${t.D}, halo ${t.halo}, ${t.callsSmall} tiles at E ${t.E2}, ${t.nWin} OOD windows)`,
      t.callsUntiled === 1 && t.callsSmall > 1 && t.mapsEq && t.featEq && t.winEq && t.nWin >= 1 && t.mapSpread > 0 && t.featSpread > 0, json(t));
    record(`fixture ${name}: one arena of the untiled size serves all ${t.reuse.calls} smaller tiles; maps and feature map = untiled`,
      t.reuse.calls === t.callsSmall && t.reuse.used === t.reuse.calls && t.reuse.maps && t.reuse.feat, json(t.reuse));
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

  // 13. Core: segmentWithModelCore on every case against the kit's stored results. Gate 2a on the maps, the
  // window features and the OOD score (the flag against each case's stored flag: not every case is in range),
  // gate 2c on the labels, the size plan; one network run per call, none for a map-cache call.
  const coreLines = {};
  for (const [name, fx] of Object.entries(FIXTURES)) {
    const cs = readCases(readFileSync(fx.cases));
    const payload = cs.meta.map(c => Array.from(cs.t(c.name + '.input')));
    const core = await page.evaluate(async ({ b, meta, payload }) => {
      const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors');
      const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
      const out = [];
      for (let i = 0; i < meta.length; i++) {
        const c = meta[i], img = Float32Array.from(payload[i]), lines = [], n0 = _segForwardCount;
        const r = await segmentWithModelCore(m, img, c.w, c.h, { pxnm: c.pxnm, useGpu: false, onLog: s => lines.push(s) });
        const n1 = _segForwardCount;
        const r2 = await segmentWithModelCore(m, img, c.w, c.h, { pxnm: c.pxnm, useGpu: false, maps: { fg: r.maps.fg, dist: r.maps.dist, ood: r.ood, info: r.info } });
        out.push({ fg: Array.from(r.maps.fg), dist: Array.from(r.maps.dist), labels: Array.from(r.labels), nCells: r.nCells,
          score: r.ood.score, threshold: r.ood.threshold, flagged: r.ood.flagged, features: r.ood.features.map(g => Array.from(g)),
          info: r.info, lines, ran: n1 - n0, cachedRan: _segForwardCount - n1, cachedSame: same(r2.labels, r.labels) && r2.nCells === r.nCells });
      }
      return { name: m.name, out };
    }, { b: b64(readFileSync(fx.model)), meta: cs.meta, payload });
    coreLines[name] = Object.fromEntries(cs.meta.map((c, i) => [c.name, core.out[i].lines]));
    cs.meta.forEach((c, i) => {
      const g = core.out[i], tag = `core ${name} ${c.name}`;
      const fg = gate2a(g.fg, cs.t(c.name + '.fg'), { sigmoid: true }), dist = gate2a(g.dist, cs.t(c.name + '.dist'), { sigmoid: true });
      record(`${tag}: gate 2a foreground (max ${fg.max.toExponential(2)}, p99 ${fg.p99.toExponential(2)}) and distance (max ${dist.max.toExponential(2)}, p99 ${dist.p99.toExponential(2)})`,
        fg.pass && dist.pass, json({ fg, dist }));
      const wref = cs.t(c.name + '.windows');
      const wins = g.features.map((f, j) => gate2a(f, wref.subarray(j * c.C, (j + 1) * c.C), { sigmoid: false }));
      const rel = Math.abs(g.score - c.ood_score) / c.ood_score, nearT = Math.abs(g.score - g.threshold) <= 0.01 * g.threshold;
      const warn = `!!! Segmentation model: this image looks unlike ${core.name}'s training images (feature distance ${g.score.toFixed(2)}, typical ≤ ${g.threshold.toFixed(2)}) — check the result, the image type and Pixel size (nm); masks may be wrong.`;
      record(`${tag}: gate 2a window features (${wins.length}), OOD score ${g.score.toFixed(3)} (relative ${rel.toExponential(2)}), flagged ${g.flagged} = stored ${c.ood_flagged}, warning logged iff flagged`,
        g.features.length === c.n_windows && wins.every(w => w.pass) && rel <= 1e-3 && (g.flagged === c.ood_flagged || nearT) && g.lines.includes(warn) === g.flagged,
        json({ wins, rel, flagged: g.flagged, want: c.ood_flagged, nearT, lines: g.lines }));
      const l = gate2c(g.labels, cs.t(c.name + '.labels'));
      record(`${tag}: gate 2c labels (${l.nA} cells, ${l.matched}/${l.nRef} matched at IoU >= 0.95)`, l.pass && g.nCells === l.nA, json(l));
      const inf = g.info;
      record(`${tag}: info f ${inf.f}, pT ${inf.pT}, ${inf.W2}x${inf.H2}, resampled ${inf.resampled}, path ${inf.path}`,
        inf.f === c.f && inf.pT === c.pT && inf.W2 === c.W2 && inf.H2 === c.H2 && inf.resampled === c.resampled && ['cpu-main', 'cpu-workers'].includes(inf.path), json(inf));
      record(`${tag}: one network run per call; a map-cache call runs none and gives the same labels`,
        g.ran === 1 && g.cachedRan === 0 && g.cachedSame, json({ ran: g.ran, cachedRan: g.cachedRan, cachedSame: g.cachedSame }));
    });
  }
  const runLine = /^Segmentation model Tiny A 1\.0\.0: \d+ cell\(s\) in 33×29 px; pixel size 100 nm; network on (main thread|CPU workers) in 1 tile\(s\), \d+ ms; distance-watershed \(foreground ≥ \d\.\d\d, seed dynamics 0\.20\) \d+ ms\.$/;
  record('core A native: run log line', coreLines.A.native.some(s => runLine.test(s)), json(coreLines.A.native));
  const upInfo = "Segmentation model: Pixel size 250 nm is outside Tiny A's 65–160 nm range — resampled ×1.5625 to 160 nm (31×28 px).";
  record('core A up: resample info line, and the run line names the resampling',
    coreLines.A.up.includes(upInfo) && coreLines.A.up.some(s => s.includes('; pixel size 250 nm, resampled ×1.5625 to 160 nm (31×28 px); network on ')), json(coreLines.A.up));

  // 14. Core, fixture A: each refusal's exact text (sizes before the source, the source before the network) and
  // their order, the memory refusal and its figure, integer and non-finite sources, the 2^D minimum, cancellation.
  const A = readCases(readFileSync(FIXTURES.A.cases)), nat = A.meta.find(c => c.name === 'native');
  const misc = await page.evaluate(async ({ b, nat, input }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors');
    const run = async (img, w, h, o) => {
      const lines = [];
      try { const r = await segmentWithModelCore(m, img, w, h, { useGpu: false, onLog: s => lines.push(s), ...o }); return { r, lines }; }
      catch (e) { return { err: e.message, lines }; }
    };
    const rnd = mulberry32(11);
    const rod = new Float32Array(1600);
    for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) rod[y * 40 + x] = ((x - 20) / 12) ** 2 + ((y - 20) / 4) ** 2 < 1 ? 200 : 100;
    const nan = Float32Array.from(input); nan[5] = Infinity;   // NaN = a pixel without data (test-seg-bad-edge.mjs)
    const i32 = Int32Array.from(input); i32[0] = 2 ** 25;
    const wide = await run(i32, nat.w, nat.h, { pxnm: nat.pxnm });
    const tiny = await run(Float32Array.from({ length: 16 }, () => Math.floor(1000 * rnd())), 4, 4, { pxnm: 100 });
    const stop = await run(Float32Array.from(input), nat.w, nat.h, { pxnm: nat.pxnm, shouldStop: () => true });
    const stopAtEntry = await run(Float32Array.from(input), nat.w, nat.h, { pxnm: 250, shouldStop: () => true });   // 250 nm would log the resample line first
    let calls = 0;                                // false at entry and while the tile is queued, true when it would start
    const late = await run(Float32Array.from(input), nat.w, nat.h, { pxnm: nat.pxnm, shouldStop: () => ++calls > 2 });
    // The memory refusal names the smallest tile this image needs: a 64x64 image under the v1 topology (2h + 2^D = 240)
    // is one 64x64 tile.
    const v1 = (() => { const { desc, tensors } = trefModel(4, 16, 2, 'bilinear'), c = segCompileGraph(desc, tensors); return { compiled: c, wts: c.wts }; })();
    let v1mem = null;
    try { await segForwardCpu(v1, new Float32Array(v1.compiled.cin * 64 * 64), 64, 64, { memBudgetGB: 1e-6 }); } catch (e) { v1mem = e.message; }
    return {
      late: late.err ?? late.r,
      flat: (await run(new Float32Array(1600).fill(7), 40, 40, { pxnm: 100 })).err,
      rod: (await run(rod, 40, 40, { pxnm: 700 })).err,
      big: (await run(Float32Array.from({ length: 2048 * 2048 }, () => rnd()), 2048, 2048, { pxnm: 640 })).err,
      small: (await run(Float32Array.from({ length: 144 }, () => rnd()), 12, 12, { pxnm: 16.25 })).err,
      nan: (await run(nan, nat.w, nat.h, { pxnm: nat.pxnm })).err,
      mem: (await run(Float32Array.from(input), nat.w, nat.h, { pxnm: nat.pxnm, memBudgetGB: 1e-6 })).err,
      wide: { err: wide.err, lines: wide.lines, n: wide.r && wide.r.labels.length },
      tiny: { err: tiny.err, n: tiny.r && tiny.r.labels.length },
      stop: stop.err ?? stop.r,
      stopAtEntry: { r: stopAtEntry.err ?? stopAtEntry.r, lines: stopAtEntry.lines },
      v1mem, v1want: `!!! Segmentation model: not enough memory for one tile (${fmtBytes(segArenaBytes(v1.compiled, 64, 64, true))} needed, 0 MB available) — free memory or raise Total memory budget.`,
      v1old: fmtBytes(segArenaBytes(v1.compiled, 240, 240, true)),
      flatFar: (await run(new Float32Array(1600).fill(7), 40, 40, { pxnm: 700 })).err,
      nanFar: (await run(nan, nat.w, nat.h, { pxnm: 700 })).err,
    };
  }, { b: b64(readFileSync(FIXTURES.A.model)), nat, input: Array.from(A.t('native.input')) });
  const refusals = {
    flat: '!!! Segmentation model: the source image is flat (no contrast between the 1th and 99th percentiles) — choose another image.',
    rod: "!!! Segmentation model: Pixel size 700 nm is more than 4× outside Tiny A's 65–160 nm range — check Pixel size (nm).",
    big: '!!! Segmentation model: the image is 2048×2048 px (8192×8192 px at 160 nm/px), over the 16.8-megapixel limit — crop the source image.',
    small: '!!! Segmentation model: the image is 3×3 px at 65 nm/px, smaller than the 4-px minimum — use a larger image.',
    nan: '!!! Segmentation model: the source image contains a non-finite pixel — choose another image.',
  };
  for (const [k, want] of Object.entries(refusals)) record(`core A refusal (${k}): exact text`, misc[k] === want, json(misc[k]));
  record('core A refusal (memory budget 1e-6 GB): not enough memory for one tile',
    typeof misc.mem === 'string' && misc.mem.startsWith('!!! Segmentation model: not enough memory for one tile (')
    && misc.mem.endsWith('available) — free memory or raise Total memory budget.'), json(misc.mem));
  record('core A: an Int32 source above 2^24 runs, converted with a log line',
    misc.wide.err === undefined && misc.wide.n === nat.w * nat.h
    && misc.wide.lines.includes('Segmentation model: the source image has integer values above 2^24 — converted to float32 with rounding.'), json(misc.wide));
  record('core A: a 4x4 image at 100 nm (the 2^D minimum) runs', misc.tiny.err === undefined && misc.tiny.n === 16, json(misc.tiny));
  record('core A: shouldStop true gives {cancelled:true}', json(misc.stop) === json({ cancelled: true }), json(misc.stop));
  record('core A: a stop at entry returns {cancelled:true} before any work: no log line (not even the resample line at 250 nm)',
    json(misc.stopAtEntry.r) === json({ cancelled: true }) && misc.stopAtEntry.lines.length === 0, json(misc.stopAtEntry));
  record('core A: a stop after the tile was queued skips it and gives {cancelled:true}', json(misc.late) === json({ cancelled: true }), json(misc.late));
  record(`memory refusal: a 64x64 image under the v1 topology names its one 64x64 tile (${misc.v1want.match(/\((\d+ MB) needed/)[1]}), not a 240x240 one (${misc.v1old})`,
    misc.v1mem === misc.v1want && !misc.v1want.includes(`(${misc.v1old} needed`), json({ got: misc.v1mem, want: misc.v1want }));
  record('refusal order: a flat image and a NaN image at 700 nm get the Pixel size (4×) refusal first',
    misc.flatFar === refusals.rod && misc.nanFar === refusals.rod, json({ flat: misc.flatFar, nan: misc.nanFar }));

  // 15. Tile runners: a tile that resolved to null (skipped) never lets the maps through, even when shouldStop
  // is not monotonic, and every later tile of the chain is skipped too; a tile finishing after a stop reports no
  // progress; a failed tile ends its chain (no later tile starts, no progress is reported) and the error reaches
  // the caller.
  const hard = await page.evaluate(async ({ b }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled;
    const Wp = 100, Hp = 84, E = 2 * c.halo + (1 << c.D), rnd = mulberry32(5);
    const input = Float32Array.from({ length: c.cin * Wp * Hp }, () => rnd());
    const real = (t, w, h) => segRunSync(segForwardTile(c, m.wts, t, w, h));
    const nTiles = segTilePlan(Wp, E, c.halo).length * segTilePlan(Hp, E, c.halo).length;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    let i = 0;
    const direct = await segForwardTiled(c, input, Wp, Hp, E, (t, w, h) => (i++ === 1 ? null : real(t, w, h)), () => false);
    // The chain's stop is true on exactly one call, its check before the second tile (its calls: tile 0's start check,
    // tile 0's progress check, tile 1's start check); segForwardTiled's is always false.
    let n = 0, fired = 0, ran = 0, done = 0;
    const once = () => { const v = ++n === 3; if (v) fired++; return v; };
    const counted = (t, w, h) => { ran++; return real(t, w, h); };
    const chained = await segForwardTiled(c, input, Wp, Hp, E, segChainRunner([counted], once, () => done++), () => false);
    // A stop raised while tile 0 runs: tile 0 finishes after the stop and reports no progress.
    let stopNow = false, late = 0;
    const raising = (t, w, h) => { stopNow = true; return real(t, w, h); };
    const afterStop = await segForwardTiled(c, input, Wp, Hp, E, segChainRunner([raising], () => stopNow, () => late++), () => false);
    const one = { calls: 0, progress: 0, msg: null };
    const bad = async () => { one.calls++; throw new Error('tile failed'); };
    try { await segForwardTiled(c, input, Wp, Hp, E, segChainRunner([bad], () => false, () => one.progress++), () => false); }
    catch (e) { one.msg = e.message; }
    await sleep(30);
    const two = { calls: [0, 0], progress: 0, msg: null };
    const slow = async (t, w, h) => { two.calls[1]++; await sleep(20); return real(t, w, h); };
    const bad0 = async () => { two.calls[0]++; throw new Error('worker 0 failed'); };
    try { await segForwardTiled(c, input, Wp, Hp, E, segChainRunner([bad0, slow], () => false, () => two.progress++), () => false); }
    catch (e) { two.msg = e.message; }
    await sleep(80);
    return { nTiles, direct, chained, fired, ran, done, afterStop, late, one, two };
  }, { b: b64(readFileSync(FIXTURES.A.model)) });
  record('a tile skipped by its runner gives {cancelled:true} even when shouldStop stays false',
    json(hard.direct) === json({ cancelled: true }) && hard.nTiles > 3, json({ keys: Object.keys(hard.direct), nTiles: hard.nTiles }));
  record('the chain\'s stop true for one call only (non-monotonic): that tile and every later one are skipped, {cancelled:true}',
    json(hard.chained) === json({ cancelled: true }) && hard.fired === 1 && hard.ran === 1 && hard.done === 1, json({ keys: Object.keys(hard.chained), fired: hard.fired, ran: hard.ran, done: hard.done, nTiles: hard.nTiles }));
  record('a tile that finishes after a stop reports no progress; the run is cancelled',
    json(hard.afterStop) === json({ cancelled: true }) && hard.late === 0, json({ afterStop: hard.afterStop, late: hard.late }));
  record('a failed tile: the error reaches the caller, the later tiles never run, no progress is reported',
    hard.one.msg === 'tile failed' && hard.one.calls === 1 && hard.one.progress === 0, json(hard.one));
  record('a failed tile on one of two runners stops the other runner\'s later tiles and its progress',
    hard.two.msg === 'worker 0 failed' && hard.two.calls.join() === '1,1' && hard.two.progress === 0, json(hard.two));

  // 15b. Bounded admission: a slow runner never has more than 8 tiles cut and unfinished (maxLive) while the run has
  // many more; the maps still equal the untiled run; a rejected tile rejects the run, no tile is cut after the
  // failure is seen, and no rejection goes unhandled while the loop waits.
  const adm = await page.evaluate(async ({ b }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled;
    const Wp = 100, Hp = 84, E = 2 * c.halo + (1 << c.D), rnd = mulberry32(9);
    const input = Float32Array.from({ length: c.cin * Wp * Hp }, () => -1 + 3 * rnd());
    const real = (t, w, h) => segRunSync(segForwardTile(c, m.wts, t, w, h)), sleep = ms => new Promise(r => setTimeout(r, ms));
    const eq = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    const unhandled = [], onU = e => unhandled.push(String(e.reason && e.reason.message || e.reason));
    addEventListener('unhandledrejection', onU);
    try {
      let live = 0, peak = 0, calls = 0;
      const slow = async (t, w, h) => { calls++; live++; peak = Math.max(peak, live); await sleep(1); live--; return real(t, w, h); };
      const tiled = await segForwardTiled(c, input, Wp, Hp, E, slow), whole = await segForwardTiled(c, input, Wp, Hp, Math.max(Wp, Hp), real);
      let cut = 0, msg = null;
      const failing = (t, w, h) => (cut++ === 1 ? Promise.reject(new Error('tile 1 failed')) : sleep(20).then(() => real(t, w, h)));
      try { await segForwardTiled(c, input, Wp, Hp, E, failing); } catch (e) { msg = e.message; }
      await sleep(60);
      return { calls, peak, tiles: tiled.tiles, maps: eq(tiled.maps, whole.maps), feat: eq(tiled.feat, whole.feat), msg, cut, unhandled };
    } finally { removeEventListener('unhandledrejection', onU); }
  }, { b: b64(readFileSync(FIXTURES.A.model)) });
  record(`bounded admission: at most 8 of ${adm.tiles} tiles cut and unfinished at a time (peak ${adm.peak}); maps and feature map = the untiled run`,
    adm.tiles > 8 && adm.calls === adm.tiles && adm.peak >= 2 && adm.peak <= 8 && adm.maps && adm.feat, json(adm));
  record('bounded admission: a rejected tile rejects the run, no tile is cut after the failure is seen, no unhandled rejection',
    adm.msg === 'tile 1 failed' && adm.cut <= 9 && adm.unhandled.length === 0, json(adm));
} finally { await browser.close(); }

// Worker section: a second page over http, since a file:// page may get no Web Workers.
const wl = await launchPage({ headless: true, http: true });
try {
  const wp = wl.page;
  const bA = b64(readFileSync(FIXTURES.A.model)), bB = b64(readFileSync(FIXTURES.B.model));
  const CA = readCases(readFileSync(FIXTURES.A.cases)), CB = readCases(readFileSync(FIXTURES.B.cases));
  const natA = CA.meta.find(c => c.name === 'native'), natB = CB.meta.find(c => c.name === 'native');

  // 16. The pool: size, its self-test (a pool exists only after the ping passed), the message protocol.
  const pool = await wp.evaluate(async ({ bA }) => {
    const p = await getSegWorkerPool(), again = await getSegWorkerPool();
    const wrong = await dispatchSegWorker(p[0], { segTile: 1, key: 'no-such-key', tile: new Float32Array(4), EW: 2, EH: 2 }).then(() => null, e => e.message);
    const src = segWorkerSource();
    return { n: p && p.length, hc: navigator.hardwareConcurrency, same: p === again, wrong, pingTest: src.includes('conv self-test failed') && src.includes('bilinear 3x3 self-test failed'),
      prelude: SEG_WORKER_PRELUDE, pending: _segChannel.pending.size, max: _segMaxWorkers };
  }, { bA });
  const wantN = Math.max(1, Math.min(4, (pool.hc || 2) - 1));
  record(`segment worker pool: ${pool.n} workers = max(1, min(4, hardwareConcurrency ${pool.hc} - 1)); cached; prelude declares _segNet`,
    pool.n === wantN && pool.same && pool.prelude === 'let _segNet=null;' && pool.max === Infinity, json(pool));
  record('worker source carries the ping self-test; a wrong key replies "model not loaded"; no request is left pending',
    pool.pingTest && pool.wrong === 'model not loaded' && pool.pending === 0, json(pool));

  // 17. Worker = main thread, element for element: fixture A, padded 100x84, many tiles over every worker.
  const same = await wp.evaluate(async ({ bA }) => {
    const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled, pool = await getSegWorkerPool();
    const Wp = 100, Hp = 84, E = 2 * c.halo + (1 << c.D), rnd = mulberry32(7), l = c.featLevel;
    const input = Float32Array.from({ length: c.cin * Wp * Hp }, () => -1 + 3 * rnd());
    const eq = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    const main = await segForwardTiled(c, input, Wp, Hp, E, (t, w, h) => segRunSync(segForwardTile(c, m.wts, t, w, h)));
    const used = pool.map(() => 0), runners = segWorkerRunners(pool, m).map((r, i) => (...a) => { used[i]++; return r(...a); });
    const wk = await segForwardTiled(c, input, Wp, Hp, E, segChainRunner(runners, () => false));
    const win = r => segOodWindows(r.feat, c.featCh, Wp >> l, Hp >> l, l, Wp, Hp, m.ood.windowPx), a = win(main), b = win(wk);
    return { tiles: main.tiles, wtiles: wk.tiles, used, maps: eq(main.maps, wk.maps), feat: eq(main.feat, wk.feat),
      win: a.length === b.length && a.every((g, i) => eq(g, b[i])), nWin: a.length, pending: _segChannel.pending.size };
  }, { bA });
  record(`worker = main thread: maps, feature map and ${same.nWin} window features identical over ${same.tiles} tiles (per worker ${same.used.join('/')})`,
    same.maps && same.feat && same.win && same.tiles === same.wtiles && same.tiles > 3 && same.used.reduce((x, y) => x + y) === same.tiles
    && (same.used.length === 1 || same.used.every(u => u > 0)) && same.pending === 0, json(same));

  // 18. The core: path cpu-workers, and cpu-main with _segMaxWorkers 0, same labels and maps; the progress and
  // the main-thread warning; then fixture B on workers that hold A (re-initialised); a worker that lost its model.
  const coreRun = (b, c, input, extra) => wp.evaluate(async ({ b, c, input, extra }) => {
    const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors');
    const eq = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    const run = async max => {
      _segMaxWorkers = max; const lines = [], prog = [];
      try { const r = await segmentWithModelCore(m, Float32Array.from(input), c.w, c.h, { pxnm: c.pxnm, onLog: s => lines.push(s), onProgress: p => prog.push(p), ...extra }); return { r, lines, prog }; }
      finally { _segMaxWorkers = Infinity; }
    };
    const w = await run(Infinity), mn = await run(0);
    return { wPath: w.r.info.path, mPath: mn.r.info.path, tiles: w.r.info.tiles, mTiles: mn.r.info.tiles, labels: eq(w.r.labels, mn.r.labels), fg: eq(w.r.maps.fg, mn.r.maps.fg),
      dist: eq(w.r.maps.dist, mn.r.maps.dist), nCells: w.r.nCells, wWarn: w.lines.some(s => s.includes('running on the main thread')), mWarn: mn.lines.some(s => s.includes('running on the main thread')),
      wProg: w.prog, mProg: mn.prog, wRunLine: w.lines.find(s => s.includes('network on ')) };
  }, { b, c, input, extra });
  const ca = await coreRun(bA, natA, Array.from(CA.t('native.input')), {});
  record(`core A native: path cpu-workers; _segMaxWorkers 0 gives cpu-main; labels (${ca.nCells} cells) and both maps identical`,
    ca.wPath === 'cpu-workers' && ca.mPath === 'cpu-main' && ca.labels && ca.fg && ca.dist && ca.nCells === natA.n_cells, json(ca));
  record('core A native: the main-thread warning only without workers; the run line names "CPU workers"',
    !ca.wWarn && ca.mWarn && ca.wRunLine.includes('network on CPU workers in 1 tile(s)'), json({ w: ca.wWarn, m: ca.mWarn, line: ca.wRunLine }));
  record('core A native: progress ends at 100 on both paths', ca.wProg.at(-1) === 100 && ca.mProg.at(-1) === 100 && ca.wProg.length === ca.tiles, json({ w: ca.wProg, m: ca.mProg }));
  const big = Array.from({ length: 100 * 84 }, (_, i) => Math.floor(500 + 400 * Math.sin(i * 0.37) + 90 * Math.sin(i * 1.91)));
  const arenaSmall = await wp.evaluate(async ({ bA }) => { const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), e = 2 * m.compiled.halo + 4; return segArenaBytes(m.compiled, e, e, true); }, { bA });
  const cm = await coreRun(bA, { w: 100, h: 84, pxnm: 100 }, big, { arenaBytes: arenaSmall });
  record(`core A, 100x84 in ${cm.tiles} tiles: workers = main thread (labels, maps), one progress report per tile ending at 100`,
    cm.wPath === 'cpu-workers' && cm.mPath === 'cpu-main' && cm.tiles > 3 && cm.tiles === cm.mTiles && cm.labels && cm.fg && cm.dist
    && cm.wProg.length === cm.tiles && cm.wProg.at(-1) === 100 && cm.wProg.every((p, i, a) => i === 0 || p > a[i - 1]), json({ tiles: cm.tiles, wProg: cm.wProg.length, last: cm.wProg.at(-1) }));
  const cap = await wp.evaluate(async ({ bA, big, arenaSmall }) => {
    const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), pool = await getSegWorkerPool(), sent = pool.map(() => 0);
    pool.forEach((w, i) => { const post = w.postMessage.bind(w); w.postMessage = (...a) => { if (a[0] && a[0].segTile) sent[i]++; return post(...a); }; });
    _segMaxWorkers = 2;
    try { const r = await segmentWithModelCore(m, Float32Array.from(big), 100, 84, { pxnm: 100, arenaBytes: arenaSmall }); return { sent, tiles: r.info.tiles, path: r.info.path, n: pool.length }; }
    finally { _segMaxWorkers = Infinity; pool.forEach(w => { delete w.postMessage; }); }
  }, { bA, big, arenaSmall });
  record(`_segMaxWorkers 2 of ${cap.n}: only the first two workers get tiles (${cap.sent.join('/')} of ${cap.tiles})`,
    cap.path === 'cpu-workers' && cap.sent.slice(0, 2).reduce((x, y) => x + y) === cap.tiles && cap.sent.slice(2).every(x => x === 0)
    && cap.sent[0] > 0 && (cap.n < 2 || cap.sent[1] > 0), json(cap));
  const cb = await coreRun(bB, natB, Array.from(CB.t('native.input')), {});
  record(`core B native after A (workers re-initialised): path cpu-workers, labels (${cb.nCells} cells) = the main-thread run`,
    cb.wPath === 'cpu-workers' && cb.mPath === 'cpu-main' && cb.labels && cb.fg && cb.dist && cb.nCells === natB.n_cells, json(cb));
  const lost = await wp.evaluate(async ({ bA, bB }) => {
    const mA = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'a.safetensors'), mB = await parseSegModel(Uint8Array.from(atob(bB), ch => ch.charCodeAt(0)).buffer, 'b.safetensors');
    const pool = await getSegWorkerPool(), wk = pool[0], cB = mB.compiled, rnd = mulberry32(3);
    const EW = 2 * cB.halo + (1 << cB.D), tile = Float32Array.from({ length: cB.cin * EW * EW }, () => rnd());
    const want = segRunSync(segForwardTile(cB, mB.wts, tile, EW, EW));
    await segWorkerRunners([wk], mA)[0](Float32Array.from({ length: mA.compiled.cin * 16 * 16 }, () => rnd()), 16, 16);   // the worker holds A
    wk._segKey = mB.key;                                                                                              // the page believes it holds B
    const got = await segWorkerRunners([wk], mB)[0](tile, EW, EW);
    const eq = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
    return { out: eq(want.out, got.out), feat: eq(want.feat, got.feat), key: wk._segKey === mB.key, distinct: mA.key !== mB.key, kept: tile.byteLength };
  }, { bA, bB });
  record('a worker that lost its model ("model not loaded"): re-initialised once, the tile (kept by the caller) gives the main-thread result',
    lost.out && lost.feat && lost.key && lost.distinct && lost.kept > 0, json(lost));

  // 19. The error channel: a worker's onerror rejects only the requests posted to that worker.
  const chan = await wp.evaluate(async () => {
    const ch = makeSeqChannel('test worker'), fake = () => ({ sent: [], postMessage(m) { this.sent.push(m); } }), w1 = fake(), w2 = fake();
    ch.wire(w1); ch.wire(w2);
    const settle = p => p.then(v => ({ ok: v }), e => ({ err: e.message }));
    const p1 = settle(ch.dispatch(w1, { a: 1 })), p2 = settle(ch.dispatch(w2, { a: 2 })), p3 = settle(ch.dispatch(w2, { a: 3 }));
    w1.onerror({ message: 'boom' });
    const r1 = await p1, pendingAfter = ch.pending.size;
    w2.onmessage({ data: { seq: w2.sent[0].seq, v: 'two' } });
    w2.onmessage({ data: { seq: w2.sent[1].seq, err: 'bad tile' } });
    const r2 = await p2, r3 = await p3;
    const q = settle(ch.dispatch(w1, {})); w1.onerror({}); const r4 = await q;
    return { r1, pendingAfter, r2: r2.ok && r2.ok.v, r3, seqs: [w1.sent[0].seq, w2.sent[0].seq, w2.sent[1].seq], r4, left: ch.pending.size };
  });
  record('seq channel: onerror rejects only that worker\'s requests (default text names the family); replies resolve or reject by seq',
    chan.r1.err === 'boom' && chan.pendingAfter === 2 && chan.r2 === 'two' && chan.r3.err === 'bad tile' && chan.seqs.join() === '1,2,3'
    && chan.r4.err === 'test worker error' && chan.left === 0, json(chan));

  // 20. Worker count under a memory budget (R = 0, nothing loaded): fixture A native pads to 36x32, one tile.
  const bud = await wp.evaluate(async ({ bA, input }) => {
    const empty = stack === null && segModels.size === 0;
    const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled;
    const E = segPickTile(c, 36, 32, Infinity, true), need = segArenaBytes(c, E, E, true), GB = 2 ** 30;
    const run = async gb => {
      try { const r = await segmentWithModelCore(m, Float32Array.from(input), 33, 29, { pxnm: 100, memBudgetGB: gb }); return { path: r.info.path, tiles: r.info.tiles }; }
      catch (e) { return { err: e.message }; }
    };
    // segPickWorkers(c, Wp, Hp, maxN, capBytes, budgetFor) on a 100x84 padded image (halo 28): the cap budget
    // picks the tile (E 80 here, several tiles), budgetFor(n) the per-worker budget with n workers.
    const arena = e => segArenaBytes(c, e, e, true), eMin = 2 * c.halo + (1 << c.D), cap = arena(80);
    const pick = (maxN, capBytes, budgetFor) => segPickWorkers(c, 100, 84, maxN, capBytes, budgetFor);
    return { empty, E, need, fits: await run(need * 1.5 / GB), refuse: await run(1e-6), eMin,
      many: pick(4, cap, () => cap), fewer: pick(4, cap, n => 2.5 * cap / n), thenE: pick(4, cap, n => 1.5 * arena(eMin) / n),
      none: pick(4, cap, () => 0.5 * arena(eMin)), one: pick(1, cap, () => cap), whole: pick(4, 2 ** 40, () => 2 ** 40) };
  }, { bA, input: Array.from(CA.t('native.input')) });
  record(`worker budget: native 36x32 (E ${bud.E}, need ${bud.need} B) at 1.5x need succeeds on cpu-workers; at 1e-6 GB it is refused`,
    bud.empty && bud.E === 36 && bud.fits.path === 'cpu-workers' && typeof bud.refuse.err === 'string'
    && bud.refuse.err.startsWith('!!! Segmentation model: not enough memory for one tile ('), json(bud));
  record('segPickWorkers: all workers when the cap tile fits each; fewer workers before a smaller tile; then a smaller tile; none when one tile does not fit; never more workers than tiles',
    bud.many.E === 80 && bud.many.n === 4 && bud.fewer.E === 80 && bud.fewer.n === 2
    && bud.thenE.n === 1 && bud.thenE.E < 80 && bud.thenE.E > bud.eMin && bud.none === null && bud.one.n === 1 && bud.one.E === 80
    && bud.whole.E === 100 && bud.whole.n === 1, json(bud));

  // 21. A pool whose self-test fails is not used: getSegWorkerPool() gives null with the logged reason, and the
  // core falls back to the main thread (a broken upsample is built into the worker source, then restored).
  const broken = await wp.evaluate(async ({ bA, input, c }) => {
    const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), lines = [];
    const good = segUpsample2, was = { pool: _segPool };
    (0, eval)('segUpsample2 = function segUpsample2(src, so, C, w, h, bilinear, dst, dOff) { dst.fill(0); }');
    _segPool = undefined;
    try {
      const p = await getSegWorkerPool();
      const r = await segmentWithModelCore(m, Float32Array.from(input), c.w, c.h, { pxnm: c.pxnm, onLog: s => lines.push(s) });
      return { pool: p, path: r.info.path, warn: lines.some(s => s.includes('running on the main thread (no workers)')),
        log: document.getElementById('logText').textContent.replace(/\s*\n\/\/\s*/g, ' ') };
    } finally { (0, eval)('segUpsample2 = ' + good.toString()); _segPool = was.pool; }
  }, { bA, input: Array.from(CA.t('native.input')), c: natA });
  record('a pool whose self-test fails: null with the logged reason; the core runs on the main thread with the warning',
    broken.pool === null && broken.path === 'cpu-main' && broken.warn
    && broken.log.includes('(segmentation workers unavailable — bilinear 2x2 self-test failed; models will run on the main thread)'), json(broken));

  // 22. A memory-constrained device (the smaller viewport side at most 860 px) gets one worker.
  const small = await wl.browser.newPage({ viewport: { width: 700, height: 600 } });
  try {
    await small.goto(wl.url);
    await small.waitForFunction(() => window.webSMLM && window.webSMLM.analyze);
    const one = await small.evaluate(async () => ({ constrained: isMemoryConstrainedDevice(), n: (await getSegWorkerPool()).length }));
    record('a memory-constrained device (700x600 viewport): one segmentation worker', one.constrained && one.n === 1, json(one));
  } finally { await small.close(); }

  // 23. Worker arenas: a worker reuses its arena for a smaller tile (same result as this thread), every pool worker
  // frees its arena after a core run and after a load's self-test (the model stays), and the registry's resident
  // bytes count each model's self-test feature map and the workers' copies.
  const ar = await wp.evaluate(async ({ bA, input }) => {
    const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled, pool = await getSegWorkerPool();
    const stat = () => Promise.all(pool.map(wk => dispatchSegWorker(wk, { segStat: 1 }).then(r => ({ key: r.key, arena: r.arena }))));
    const eq = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i])), rnd = mulberry32(13);
    const tile = (w, h) => Float32Array.from({ length: c.cin * w * h }, () => rnd());
    const e0 = 2 * c.halo + (1 << c.D), big = tile(e0 + 8, e0 + 4), small = tile(e0, e0), run = segWorkerRunners([pool[0]], m)[0];
    await run(big, e0 + 8, e0 + 4);
    const got = await run(small, e0, e0), afterSmall = (await stat())[0];
    const want = segRunSync(segForwardTile(c, m.wts, small, e0, e0));
    const r = await segmentWithModelCore(m, Float32Array.from(input), 33, 29, { pxnm: 100 }), afterRun = await stat();
    const m2 = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm2.safetensors', { runSelfTest: segWorkerSelfTest(pool) });
    const afterLoad = (await stat())[0];
    const keep = new Map(segModels); segModels.clear(); segModels.set(m2.key, m2);
    const resident = segModelsResidentBytes(), sel = segSelectedModel();
    segModels.clear(); for (const [k, v] of keep) segModels.set(k, v);
    return { n: pool.length, bigDims: [e0 + 8, e0 + 4].join(), afterSmall, same: eq(got.out, want.out) && eq(got.feat, want.feat), path: r.info.path, afterRun, afterLoad, key: m2.key,
      feat: m2.selftest.feat ? m2.selftest.feat.byteLength : 0, bytes: m2.bytes, resident, sel: sel && sel.key };
  }, { bA, input: Array.from(CA.t('native.input')) });
  record('a worker keeps its larger arena for a smaller tile, with the same result as this thread',
    !!ar.afterSmall.arena && ar.afterSmall.arena.join() === ar.bigDims && ar.same, json(ar));
  record(`after a core run (${ar.path}) all ${ar.n} workers have freed their arenas`, ar.path === 'cpu-workers' && ar.afterRun.every(s => s.arena === null), json(ar.afterRun));
  record('after a load\'s self-test on worker 0 its arena is freed and the model stays', ar.afterLoad.arena === null && ar.afterLoad.key === ar.key, json(ar.afterLoad));
  record('the registry\'s resident bytes count the self-test feature map and every copy a worker holds', ar.feat > 0 && ar.sel === null && ar.resident === (1 + ar.n) * ar.bytes + ar.feat, json(ar));

  // 24. The workers let go of a model that is no longer selected (segWorkersRelease()), a later run gets it back, and the
  // Mem readout counts the tile arenas while a run is going and the copies the workers still hold.
  const rel = await wp.evaluate(async ({ bA, input }) => {
    const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), pool = await getSegWorkerPool(), W = 160;
    const keys = async () => (await Promise.all(pool.map(wk => dispatchSegWorker(wk, { segStat: 1 })))).map(r => r.key);
    const img = Float32Array.from({ length: m.compiled.cin * W * W }, (_, i) => (i * 7919 % 101) / 101), E = 2 * m.compiled.halo + (1 << m.compiled.D), seen = [];
    const run = () => segForwardCpu(m, img, W, W, { arenaBytes: segArenaBytes(m.compiled, E, E, true), onProgress: () => { updateMemReadout(); seen.push([_segArenasNow, /the segmentation running now/.test($('memReadout').title)]); } });
    const a = await run(), held = await keys(), withCopies = segModelsResidentBytes();
    segWorkersRelease(); const after = await keys(), without = segModelsResidentBytes(), during = seen[0];
    const b = await run(); updateMemReadout();
    return { path: a.path, tiles: a.tiles, held: held.filter(k => k === m.key).length, after, copies: (withCopies - without) / m.bytes, during, end: [_segArenasNow, /running now/.test($('memReadout').title)], same: a.maps.every((v, i) => v === b.maps[i]) };
  }, { bA, input: null });
  record('segWorkersRelease() frees the workers\' copies of a model that is not selected; the next run gets it back with the same result',
    rel.path === 'cpu-workers' && rel.held >= 1 && rel.after.every(k => k === null) && rel.copies === rel.held && rel.same, json(rel));
  record('the Mem readout counts the tile arenas while a run is going, and none after it', rel.during[0] > 0 && rel.during[1] && rel.end[0] === 0 && !rel.end[1], json(rel));

  // 19. Use GPU acceleration on but no GPU: the run says so, with the reason, before the CPU network starts, and still segments;
  // with it off there is no such line. initGpuEngine() names why it is unavailable. The busy panel shows only for a slow run.
  const noGpu = await wp.evaluate(async ({ bA, input }) => {
    const m = await parseSegModel(Uint8Array.from(atob(bA), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), keep = _gpuEngine;
    const run = async useGpu => {
      const lines = [], paths = [], r = await segmentWithModelCore(m, Float32Array.from(input), 33, 29, { pxnm: 100, useGpu, onLog: s => lines.push(s), onPath: t => paths.push(t) });
      return { path: r.info.path, lines, paths };
    };
    let on, off;
    try { _gpuEngine = { available: false, reason: 'this browser has no WebGPU (use a current Chrome or Edge)' }; on = await run(true); off = await run(false); }
    finally { _gpuEngine = keep; }
    const why = async gpu => { Object.defineProperty(navigator, 'gpu', { value: gpu, configurable: true }); try { return (await initGpuEngine()).reason; } finally { delete navigator.gpu; } };
    return { on, off, noApi: await why(undefined), noAdapter: await why({ requestAdapter: async () => null }) };
  }, { bA, input: Array.from(CA.t('native.input')) });
  const warnIdx = noGpu.on.lines.findIndex(s => s.startsWith('!!! Segmentation model: Use GPU acceleration is on, but this browser has no WebGPU (use a current Chrome or Edge) — segmenting on the CPU'));
  const runIdx = noGpu.on.lines.findIndex(s => s.includes('network on '));
  record('useGpu on without a GPU: the CPU warning names the reason and comes before the run line; the run still segments on the CPU',
    warnIdx >= 0 && runIdx > warnIdx && noGpu.on.path.startsWith('cpu') && noGpu.on.paths.length === 1 && noGpu.on.paths[0].startsWith('CPU'), json(noGpu.on));
  record('useGpu off: no GPU warning, the path text is plain CPU', !noGpu.off.lines.some(s => s.includes('Use GPU acceleration')) && noGpu.off.paths.join() === 'CPU', json(noGpu.off));
  record('initGpuEngine() says why it is unavailable (no WebGPU API, no adapter)', /no WebGPU/.test(noGpu.noApi) && /no usable GPU/.test(noGpu.noAdapter), json({ a: noGpu.noApi, b: noGpu.noAdapter }));
  const busy = await wp.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), el = $('segBusy'), out = { start: el.hidden };
    const fast = segBusyStart('Segmenting with M'); await wait(50); fast.end(); await wait(SEG_BUSY_DELAY_MS + 150);
    out.fast = el.hidden;
    const slow = segBusyStart('Segmenting with M'); slow.path('CPU — no WebGPU'); slow.progress(40); await wait(SEG_BUSY_DELAY_MS + 150);
    out.slow = !el.hidden; out.text = $('segBusyText').textContent; slow.end(); out.end = el.hidden; slow.end();
    return out;
  });
  record('busy panel: hidden at start and for a fast run; shown with model, path and percent for a slow one; hidden again at the end',
    busy.start && busy.fast && busy.slow && busy.end && busy.text === 'Segmenting with M — CPU — no WebGPU · 40%', json(busy));
} finally { await wl.browser.close(); }

writeResults('test-segmodel-cpu', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model CPU checks passed.');
