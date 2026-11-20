#!/usr/bin/env node
// Segmentation model on the GPU (webSMLM.html, MODULE: gpu, spec §4.4, §4.6, §7.6): segForwardGpu against the
// CPU interpreter on fixtures A and B at 64×48 and 512×512 (gate 2a on every output plane, the feature map and
// the OOD window features), GPU tiled = untiled bit for bit under small test limits, the 8×8 workgroup
// variant, cancellation from the per-tile hook, and the conv kernel's workgroup-memory budget. Fixture B (an
// act-none aux output, I8 weights) goes through the same loops as A. Needs WebGPU; prints SKIP without it.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, gate2a, p99 } from '../lib/segmodel-fixture.mjs';

const { browser, page } = await launchPage();
const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);
// Test-only lower limits: 4 MiB per binding, 8 MiB per buffer, a 16 MiB arena (forces several tiles at 512²).
const SMALL = { limitsOverride: { maxStorageBufferBindingSize: 4 * 1048576, maxBufferSize: 8 * 1048576 }, arenaBytes: 16 * 1048576 };
let skip = null, env = null;

try {
  const gpu = await checkGpu(page);
  if (!gpu.available) skip = await page.evaluate(() => navigator.gpu ? 'no adapter or device; see the page log' : 'navigator.gpu is undefined');
  else {
    // The gate runs in the page (the maps are 0.5–0.8 M values): the same source as tests/lib.
    await page.evaluate(src => (0, eval)(src), `window.p99 = ${p99.toString()}; window.gate2a = ${gate2a.toString()};`);
    env = await page.evaluate(async () => {
      const e = await getGpuEngine(), i = e.adapterInfo || {};
      return { adapter: [i.vendor, i.architecture, i.device, i.description].filter(Boolean).join(' / ') || '(not reported)',
        limits: e.limits, wg2D: e.wg2D, wg1D: e.wg1D };
    });
    console.log(`  adapter: ${env.adapter}; wg2D ${env.wg2D.join('x')}, wg1D ${env.wg1D}; limits ${json(env.limits)}`);

    // 1-3. GPU vs CPU (default and 8×8 workgroups); GPU tiled = untiled on A 512².
    const runCase = (file, Wp, Hp, seed, tiledCheck) => page.evaluate(async ({ b, Wp, Hp, seed, SMALL, tiledCheck }) => {
      const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled, l = c.featLevel, n = Wp * Hp;
      const rnd = mulberry32(seed), x = Float32Array.from({ length: c.cin * Wp * Hp }, () => -1 + 3 * rnd());
      const engine = await getGpuEngine();
      const cpu = await segForwardTiled(c, x, Wp, Hp, Math.max(Wp, Hp), (t, w, h) => segRunSync(segForwardTile(c, m.wts, t, w, h)));
      const win = r => segOodWindows(r.feat, c.featCh, Wp >> l, Hp >> l, l, Wp, Hp, m.ood.windowPx), cw = win(cpu);
      // relative error over the values with |cpu| ≥ 1e-3 (below that only the absolute error means anything)
      const rel = (a, ref) => { let r = 0; for (let i = 0; i < ref.length; i++) if (Math.abs(ref[i]) >= 1e-3) r = Math.max(r, Math.abs(a[i] - ref[i]) / Math.abs(ref[i])); return r; };
      const vsCpu = g => {
        if (!g.maps) return { error: json(g) };
        const gw = win(g), ws = gw.map((v, i) => gate2a(v, cw[i], { sigmoid: false }));
        return { tiles: g.tiles,
          outputs: c.outputs.map((q, k) => { const a = g.maps.subarray(k * n, (k + 1) * n), r = cpu.maps.subarray(k * n, (k + 1) * n);
            return { name: q.name, act: q.act, ...gate2a(a, r, { sigmoid: q.act === 'sigmoid' }), rel: rel(a, r) }; }),
          feat: { ...gate2a(g.feat, cpu.feat, { sigmoid: false }), rel: rel(g.feat, cpu.feat) },
          windows: { n: gw.length, pass: gw.length === cw.length && ws.every(r => r.pass), max: Math.max(...ws.map(r => r.max)) } };
      };
      function json(v) { return JSON.stringify(v); }
      const g1 = await segForwardGpu(engine, m, x, Wp, Hp), g8 = await segForwardGpu(engine, m, x, Wp, Hp, { wg2D: [8, 8] });
      const out = { D: c.D, halo: c.halo, nOut: c.outputs.length, def: vsCpu(g1), wg8: vsCpu(g8) };
      if (tiledCheck) {
        const gs = await segForwardGpu(engine, m, x, Wp, Hp, SMALL), w1 = win(g1), ws = gs.maps ? win(gs) : [];
        const same = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
        out.tiled = { E: segGpuPlan(engine, m, Wp, Hp, SMALL), tiles: gs.tiles, mapsEq: same(g1.maps, gs.maps), featEq: same(g1.feat, gs.feat),
          winEq: w1.length === ws.length && w1.every((v, i) => same(v, ws[i])) };
      }
      return out;
    }, { b: b64(readFileSync(file)), Wp, Hp, seed, SMALL, tiledCheck });

    const passes = r => !r.error && r.outputs.every(o => o.pass) && r.feat.pass && r.windows.pass;
    const summary = r => r.error || r.outputs.map(o => `${o.name}(${o.act}) max ${o.max.toExponential(2)} p99 ${o.p99.toExponential(2)} rel ${o.rel.toExponential(2)}`).join(', ')
      + `; feat max ${r.feat.max.toExponential(2)} rel ${r.feat.rel.toExponential(2)}; ${r.windows.n} window(s) max ${r.windows.max.toExponential(2)}; ${r.tiles} tile(s)`;
    const cases = [['A', FIXTURES.A, 64, 48, 11], ['A', FIXTURES.A, 512, 512, 12], ['B', FIXTURES.B, 64, 48, 13], ['B', FIXTURES.B, 512, 512, 14]];
    const measured = {};
    for (const [name, fx, Wp, Hp, seed] of cases) {
      const tiledCheck = name === 'A' && Wp === 512;
      const r = await runCase(fx.model, Wp, Hp, seed, tiledCheck), tag = `fixture ${name} ${Wp}x${Hp}`;
      measured[`${name} ${Wp}x${Hp}`] = { default: r.def, wg8: r.wg8 };
      record(`GPU = CPU within gate 2a, ${tag}: ${summary(r.def)}`, passes(r.def), json(r.def));
      record(`GPU 8x8 workgroups = CPU within gate 2a, ${tag}: ${summary(r.wg8)}`, passes(r.wg8), json(r.wg8));
      if (tiledCheck) {
        const t = r.tiled;
        record(`GPU tiled = untiled bit for bit, ${tag} (E ${t.E}, ${t.tiles} tiles)`, t.tiles >= 4 && t.mapsEq && t.featEq && t.winEq, json(t));
      }
    }

    // 4. Cancel: the hook raises the stop flag before tile 1; the run resolves {cancelled:true}, and the next
    // run on the same cache completes.
    const cancel = await page.evaluate(async ({ b, SMALL }) => {
      const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors'), c = m.compiled, Wp = 512, Hp = 512;
      const rnd = mulberry32(5), x = Float32Array.from({ length: c.cin * Wp * Hp }, () => -1 + 3 * rnd());
      const engine = await getGpuEngine(); let stop = false; const seen = [];
      _segGpuTileHook = k => { seen.push(k); if (k === 1) stop = true; };
      let r;
      try { r = await segForwardGpu(engine, m, x, Wp, Hp, { ...SMALL, shouldStop: () => stop }); }
      finally { _segGpuTileHook = null; }
      const again = await segForwardGpu(engine, m, x, Wp, Hp, SMALL);
      return { cancelled: r.cancelled === true, hasMaps: !!r.maps, seen: seen.slice(0, 3), hookReset: _segGpuTileHook === null, againTiles: again.tiles, againMaps: !!again.maps };
    }, { b: b64(readFileSync(FIXTURES.A.model)), SMALL });
    record('cancel: the tile hook stops the run before tile 1 -> {cancelled:true}; the next run completes',
      cancel.cancelled && !cancel.hasMaps && cancel.seen[0] === 0 && cancel.seen[1] === 1 && cancel.hookReset && cancel.againMaps && cancel.againTiles >= 4, json(cancel));

    // 5. Kernel budget: the 3x3 / 8 out / 8 in / 16x16 kernel needs 12,672 B of workgroup memory and compiles.
    const kb = await page.evaluate(async () => {
      const engine = await getGpuEngine(), L = segGpuLayouts(engine);
      const tryGen = wg => { try { wgslSegConv(3, 8, 8, 16, 16, wg); return null; } catch (e) { return e.message; } };
      let compiled = false, err = null;
      try { compiled = !!(await engine.compilePipeline('test:seg-conv-k3-co8-ci8-16x16', wgslSegConv(3, 8, 8, 16, 16), 'main', undefined, L.conv.layout)); }
      catch (e) { err = String(e && e.message || e); }
      return { compiled, err, at12672: tryGen(12672), at12671: tryGen(12671) };
    });
    record('kernel budget: wgslSegConv(3,8,8,16,16) compiles; 12,672 B of workgroup memory fits a 12,672 B limit, not 12,671',
      kb.compiled && kb.at12672 === null && typeof kb.at12671 === 'string' && kb.at12671.includes('12672 B'), json(kb));
    writeResults('test-segmodel-gpu', { env, results, measured });
  }
} finally { await browser.close(); }

if (skip) { console.log('SKIP: no WebGPU (' + skip + ')'); process.exit(0); }
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model GPU checks passed.');
