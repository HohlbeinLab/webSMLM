#!/usr/bin/env node
// Segmentation model on the GPU (webSMLM.html, MODULE: gpu, spec §4.4, §4.6, §7.6): segForwardGpu against the
// CPU interpreter on fixtures A and B at 64×48 and 512×512 (gate 2a on every output plane, the feature map and
// the OOD window features), GPU tiled = untiled bit for bit under small test limits, the 8×8 workgroup
// variant, cancellation from the per-tile hook, and the conv kernel's workgroup-memory budget. Fixture B (an
// act-none aux output, I8 weights) goes through the same loops as A. Part 2: the network as runStage's
// segModel stage in segmentWithModelCore (GPU = cpuOnly within gate 2a on every case, the self-test, limits
// and graph-shape refusals, the load-time GPU self-test, a device lost between tiles in a page of its own).
// Needs WebGPU; prints SKIP without it.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, gate2a, p99, readCases, readLogLines, readSegModel, writeSegModel } from '../lib/segmodel-fixture.mjs';

const { browser, page, url } = await launchPage();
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
      const out = { D: c.D, halo: c.halo, nOut: c.outputs.length, def: vsCpu(g1), wg8: vsCpu(g8), untiled: g1.tiles };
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
        record(`GPU tiled = untiled bit for bit, ${tag} (E ${t.E}, ${t.tiles} tiles; the baseline ${r.untiled} tile)`, r.untiled === 1 && t.tiles >= 4 && t.mapsEq && t.featEq && t.winEq, json({ ...t, untiled: r.untiled }));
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

    // ---- Part 2: segmentWithModelCore's network through runStage('segModel', …) ----
    const HELPERS = String.raw`
      window.__parse = b => parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors');
      window.__core = async (m, c, o) => { const lines = [];
        const r = await segmentWithModelCore(m, Float32Array.from(c.input), c.w, c.h, { pxnm: c.pxnm, onLog: s => lines.push(s), ...o });
        return { r, lines }; };
      window.__same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));`;
    await page.evaluate(src => (0, eval)(src), HELPERS);
    const casesOf = fx => { const cs = readCases(readFileSync(fx.cases)); return cs.meta.map(c => ({ name: c.name, w: c.w, h: c.h, pxnm: c.pxnm, input: Array.from(cs.t(c.name + '.input')) })); };
    const bA = b64(readFileSync(FIXTURES.A.model)), bB = b64(readFileSync(FIXTURES.B.model));
    const natA = casesOf(FIXTURES.A).find(c => c.name === 'native'), natB = casesOf(FIXTURES.B).find(c => c.name === 'native');

    // P2.1 Every case of A and B with useGpu: the first run awaits the GPU self-test (its line goes to onLog),
    // the network runs on the GPU, and the maps, window features and OOD score pass gate 2a against cpuOnly.
    for (const [fname, b] of [['A', bA], ['B', bB]]) {
      const got = await page.evaluate(async ({ b, cases }) => {
        const m = await __parse(b), out = [];
        for (const c of cases) {
          const st = {}, g = await __core(m, c, { useGpu: true, stageTimings: st }), cpu = await __core(m, c, { cpuOnly: true });
          const wins = g.r.ood.features.map((f, i) => gate2a(f, cpu.r.ood.features[i], { sigmoid: false }));
          out.push({ name: c.name, path: g.r.info.path, cpuPath: cpu.r.info.path, gpuOk: m.gpuOk, stage: st.segModel, lines: g.lines,
            fg: gate2a(g.r.maps.fg, cpu.r.maps.fg, { sigmoid: true }), dist: gate2a(g.r.maps.dist, cpu.r.maps.dist, { sigmoid: true }),
            wins: g.r.ood.features.length === cpu.r.ood.features.length && wins.every(w => w.pass),
            scoreRel: Math.abs(g.r.ood.score - cpu.r.ood.score) / Math.max(cpu.r.ood.score, 1e-30) });
        }
        return { name: m.name, out };
      }, { b, cases: casesOf(FIXTURES[fname]) });
      const passLine = `Segmentation model: GPU self-test passed for ${got.name} (max difference `;
      record(`P2.1 fixture ${fname}: the first useGpu run logs "${passLine}…" to onLog`, got.out[0].lines.some(s => s.startsWith(passLine)), json(got.out[0].lines));
      for (const o of got.out)
        record(`P2.1 core ${fname} ${o.name} useGpu: path gpu, gpuOk true, stage on the GPU; gate 2a vs cpuOnly (${o.cpuPath}): fg max ${o.fg.max.toExponential(2)}, dist max ${o.dist.max.toExponential(2)}, windows, OOD score rel ${o.scoreRel.toExponential(2)}`,
          o.path === 'gpu' && o.gpuOk === true && o.stage && o.stage.path === 'gpu' && o.cpuPath !== 'gpu' && o.fg.pass && o.dist.pass && o.wins && o.scoreRel <= 1e-3,
          json({ ...o, lines: undefined }));
    }

    // P2.2 A failed self-test (gpuOk false) keeps the network on the CPU with reason 'self-test'; P2.3 (gpuOk
    // restored) a 1 KiB binding limit fits no tile: reason 'limits'.
    const el = await page.evaluate(async ({ b, c }) => {
      const m = await __parse(b), st2 = {}, st3 = {};
      m.gpuOk = false; const r2 = await __core(m, c, { useGpu: true, stageTimings: st2 });
      m.gpuOk = true; const r3 = await __core(m, c, { useGpu: true, stageTimings: st3, limitsOverride: { maxStorageBufferBindingSize: 1024 } });
      return { selfTest: { path: r2.r.info.path, reasons: st2.segModel && st2.segModel.reasons }, limits: { path: r3.r.info.path, reasons: st3.segModel && st3.segModel.reasons } };
    }, { b: bA, c: natA });
    record(`P2.2 gpuOk false: path ${el.selfTest.path}, stage reasons include 'self-test'`, el.selfTest.path !== 'gpu' && (el.selfTest.reasons || []).includes('self-test'), json(el.selfTest));
    record(`P2.3 maxStorageBufferBindingSize 1024: path ${el.limits.path}, stage reasons include 'limits'`, el.limits.path !== 'gpu' && (el.limits.reasons || []).includes('limits'), json(el.limits));

    // P2.6/P2.7 Graph shapes the GPU computes differently (it applies an output's sigmoid in place in the conv's
    // buffer): (a) fixture A with the OOD feature on the output conv 'head'; (b) fixture B with a second output
    // reading aux's channel with act sigmoid. Both load (R14 passes on the CPU); the core stays on the CPU with
    // reason 'unsupported', runs no GPU self-test, logs why, and gives cpuOnly's maps.
    const f32 = a => Buffer.from(Float32Array.from(a).buffer);
    const featOnHead = (() => {
      const p = readSegModel(readFileSync(FIXTURES.A.model)), C = 2;
      p.model.ood.feature = 'head';
      const ood = { 'ood.mean': [[C], new Array(C).fill(0)], 'ood.std': [[C], new Array(C).fill(1)], 'ood.reference': [[8, C], new Array(8 * C).fill(0)] };
      p.tensors = p.tensors.map(t => ood[t.name] ? { name: t.name, dtype: 'F32', shape: ood[t.name][0], bytes: f32(ood[t.name][1]) } : t);
      return b64(writeSegModel(p));
    })();
    const bothActs = (() => {
      const p = readSegModel(readFileSync(FIXTURES.B.model)), so = p.tensors.find(t => t.name === 'selftest.output');
      p.model.graph.outputs.push({ name: 'aux_p', from: 'head', channel: 2, act: 'sigmoid' });
      const v = new Float32Array(Uint8Array.from(so.bytes).buffer), n = v.length / 3, ext = new Float32Array(4 * n);
      ext.set(v); for (let i = 0; i < n; i++) ext[3 * n + i] = 1 / (1 + Math.exp(-v[2 * n + i]));
      so.shape = [1, 4, so.shape[2], so.shape[3]]; so.bytes = Buffer.from(ext.buffer);
      return b64(writeSegModel(p));
    })();
    const shapes = { 'P2.6': 'its OOD feature (head) is the conv of a sigmoid output', 'P2.7': 'channel 2 of head is an output both with and without a sigmoid' };
    for (const [id, b, c] of [['P2.6 OOD feature on a sigmoid output conv', featOnHead, natA], ['P2.7 one output channel read with and without the sigmoid', bothActs, natB]]) {
      const r = await page.evaluate(async ({ b, c, shape }) => {
        let m; try { m = await __parse(b); } catch (e) { return { loadError: e.message }; }
        const st = {}, g = await __core(m, c, { useGpu: true, stageTimings: st }), cpu = await __core(m, c, { cpuOnly: true });
        const want = `Segmentation model: ${m.name} runs on the CPU — ${shape}, which the GPU path does not support.`, again = await __core(m, c, { useGpu: true });
        const out = { path: g.r.info.path, reasons: st.segModel && st.segModel.reasons, gpuOk: m.gpuOk, selfTest: m.gpuSelfTest !== null, lines: g.lines,
          said: g.lines.filter(s => s === want).length, saidAgain: again.lines.filter(s => s === want).length, want,
          mapsEq: __same(g.r.maps.fg, cpu.r.maps.fg) && __same(g.r.maps.dist, cpu.r.maps.dist) && __same(g.r.labels, cpu.r.labels) };
        // the self-test, run anyway, sees the in-place sigmoid: (a) only in the feature map, (b) in aux's output
        const stLines = []; await segGpuSelfTest(m, await getGpuEngine(), s => stLines.push(s));
        return { ...out, direct: { gpuOk: m.gpuOk, lines: stLines } };
      }, { b, c, shape: shapes[id.slice(0, 4)] });
      record(`${id}: loads; path ${r.path}, reasons include 'unsupported', no GPU self-test, its own reason logged once (not on the next run), maps = cpuOnly`,
        !r.loadError && r.path !== 'gpu' && (r.reasons || []).includes('unsupported') && r.gpuOk === null && !r.selfTest
          && r.said === 1 && r.saidAgain === 0 && r.mapsEq, json(r));
      record(`${id}: segGpuSelfTest called directly fails it: ${r.direct && r.direct.lines[0]}`,
        !r.loadError && r.direct.gpuOk === false && /^!!! Segmentation model: the GPU path failed .*'s self-test \(max difference \d\.\d\de[+-]\d+\) — using the CPU for this model\.$/.test(r.direct.lines[0] || ''), json(r.direct));
    }

    // P2.8 The GPU self-test compares with R14's own feature map (selftest.feat): no CPU forward on this thread
    // during it (segForwardTile spied only around the call; the worker pool exists already, so no worker source
    // is built from the spy), for A and B parsed here (R14 on this thread) and B loaded by loadSegModel (R14 in
    // a worker). With selftest.feat gone it falls back to one forward here and still passes.
    const r8 = await page.evaluate(async ({ bA, bB }) => {
      const engine = await getGpuEngine(), orig = segForwardTile, workers = !!(await getSegWorkerPool());
      const spied = async m => { const lines = []; let n = 0;
        segForwardTile = function (...a) { n++; return orig.apply(this, a); };
        try { await segGpuSelfTest(m, engine, s => lines.push(s)); } finally { segForwardTile = orig; }
        return { name: m.name, forwards: n, gpuOk: m.gpuOk, lines }; };
      const out = { workers, A: await spied(await __parse(bA)), B: await spied(await __parse(bB)) };
      const wasGpu = $('useGpu').checked;
      $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));     // no warm-up: the spy times the call below only
      const loaded = await loadSegModel(new File([Uint8Array.from(atob(bB), ch => ch.charCodeAt(0))], 'tiny-b.safetensors'));
      $('useGpu').checked = wasGpu; $('useGpu').dispatchEvent(new Event('change'));
      out.loadedHasFeat = !!(loaded && loaded.selftest.feat instanceof Float32Array);
      out.loaded = loaded ? await spied(loaded) : null;
      const mF = await __parse(bA); mF.selftest.feat = undefined;
      out.fallback = await spied(mF);
      return out;
    }, { bA, bB });
    const passed = r => !!r && r.gpuOk === true && r.lines.length === 1 && r.lines[0].startsWith(`Segmentation model: GPU self-test passed for ${r.name} (max difference `)
      && /\(max difference \d\.\d\de[+-]\d+\)\.$/.test(r.lines[0]);
    for (const k of ['A', 'B'])
      record(`P2.8 fixture ${k} parsed here: the GPU self-test passes with no CPU forward (${r8[k].forwards})`, r8[k].forwards === 0 && passed(r8[k]), json(r8[k]));
    record(`P2.8 fixture B via loadSegModel (R14 in a worker: ${r8.workers}): selftest.feat kept; the GPU self-test passes with no CPU forward (${r8.loaded && r8.loaded.forwards})`,
      r8.workers && r8.loadedHasFeat && r8.loaded.forwards === 0 && passed(r8.loaded), json({ workers: r8.workers, hasFeat: r8.loadedHasFeat, loaded: r8.loaded }));
    record(`P2.8 selftest.feat undefined: the self-test falls back to ${r8.fallback.forwards} forward on this thread and passes`, r8.fallback.forwards === 1 && passed(r8.fallback), json(r8.fallback));

    // P2.4 Load model with Use GPU acceleration ticked warms up the GPU: its self-test line follows the load.
    await page.evaluate(() => { $('useGpu').checked = true; $('useGpu').dispatchEvent(new Event('change')); });
    const t4 = Date.now(), wantLoad = 'Segmentation model: GPU self-test passed for Tiny A (max difference ';
    await page.evaluate(async b => { await loadSegModel(new File([Uint8Array.from(atob(b), ch => ch.charCodeAt(0))], 'tiny-a.safetensors')); }, bA);
    let loadLines = [];
    while (Date.now() - t4 < 10000) { loadLines = await readLogLines(page); if (loadLines.some(s => s.startsWith(wantLoad))) break; await new Promise(r => setTimeout(r, 100)); }
    record(`P2.4 loadSegModel with useGpu: "${wantLoad}…" logged within 10 s (${Date.now() - t4} ms)`, loadLines.some(s => s.startsWith(wantLoad)), json(loadLines.slice(-6)));

    // P2.5 Last, in a page of its own (the engine stays disabled there): after a passing GPU self-test, the
    // tile hook marks the device lost before tile 0; runStage logs its fallback line and the CPU result is
    // cpuOnly's, bit for bit.
    const p2 = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    await p2.goto(url);
    await p2.waitForFunction(() => window.webSMLM && window.webSMLM.analyze);
    await p2.evaluate(src => (0, eval)(src), HELPERS);
    const loss = await p2.evaluate(async ({ b, c }) => {
      const m = await __parse(b), engine = await getGpuEngine(), st = {};
      await segGpuSelfTest(m, engine, () => {});
      const gpuOkBefore = m.gpuOk;
      _segGpuTileHook = (k, e) => { if (k === 0) e.available = false; };
      let g; try { g = await __core(m, c, { useGpu: true, stageTimings: st }); } finally { _segGpuTileHook = null; }
      const cpu = await __core(m, c, { cpuOnly: true });
      return { gpuOkBefore, available: engine.available, path: g.r.info.path, stage: st.segModel, lines: g.lines,
        labelsEq: __same(g.r.labels, cpu.r.labels), fgEq: __same(g.r.maps.fg, cpu.r.maps.fg), distEq: __same(g.r.maps.dist, cpu.r.maps.dist) };
    }, { b: bA, c: natA });
    const lossLine = '!!! GPU Segmentation model failed (GPU device lost during segmentation) — falling back to CPU for this stage.';
    record(`P2.5 device lost before tile 0 (after a passing self-test): path ${loss.path}, fallback line logged, labels and maps = cpuOnly`,
      loss.gpuOkBefore === true && loss.available === false && loss.path !== 'gpu' && loss.stage && loss.stage.gpuFailed === true
        && loss.lines.includes(lossLine) && loss.labelsEq && loss.fgEq && loss.distEq, json(loss));
    writeResults('test-segmodel-gpu', { env, results, measured });
  }
} finally { await browser.close(); }

if (skip) { console.log('SKIP: no WebGPU (' + skip + ')'); process.exit(0); }
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model GPU checks passed.');
