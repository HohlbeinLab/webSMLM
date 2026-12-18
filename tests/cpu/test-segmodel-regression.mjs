#!/usr/bin/env node
// Regression oracle for contract-1 segmentation models (segmodel v3 gate G0): the bundled 2.0.0 model and the two
// tiny fixtures (webSMLM.html, MODULE: segmodel) segment three synthetic images through segmentWithModelCore, and
// the SHA-256 of the foreground map, the distance map and the labels is pinned in
// tests/fixtures/segmodel/regression-oracle.json. Any change to the page that moves a contract-1 model's output by
// one bit fails here.
//   CPU main thread  (workers off, GPU off)  must equal the oracle
//   CPU worker pool  must equal the main thread bit for bit
//   WebGPU           (when an adapter exists) maps within 1e-4 of the CPU maps, labels within gate 2c; else a skipped row in
//                    the results naming the remediation (the run then ends "GPU rows were SKIPPED", never a plain pass)
// The images are generated here (seeded noise, Gaussian blobs, rods; integer counts): no files, no Python.
// No v1.0.0 rod model is in the repo (the kit's runs under temp/ are not), so the oracle covers 2.0.0 and the fixtures.
// Usage: node tests/cpu/test-segmodel-regression.mjs [--record] [--no-gpu]   (--record rewrites the oracle from the current
// page; --no-gpu skips the GPU rows on purpose)
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import assert from 'node:assert/strict';
import { launchPage, checkGpu, repoRoot } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, FIXTURE_DIR, b64, gate2c } from '../lib/segmodel-fixture.mjs';

const RECORD = process.argv.includes('--record'), NO_GPU = process.argv.includes('--no-gpu');
const ORACLE = join(FIXTURE_DIR, 'regression-oracle.json');
const MODELS = [join(repoRoot, 'models', 'segmentation', 'rod-bf-unet16-2.0.0.safetensors'), FIXTURES.A.model, FIXTURES.B.model];
const SIZES = [['256x256', 256, 256, 101], ['640x512', 640, 512, 102], ['1100x900', 1100, 900, 103]];   // one tile, one tile on the CPU, several tiles
const PXNM = 100, GPU_MAX_DELTA = 1e-4;
const rel = f => relative(repoRoot, f).split('\\').join('/');

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const { browser, page } = await launchPage({ headless: true, http: true });   // workers need http; WebGPU works headless
const oracle = RECORD ? { models: [] } : JSON.parse(readFileSync(ORACLE, 'utf8'));
let skipGpu = null;
try {
  let why = NO_GPU ? 'turned off with --no-gpu (drop it to check the GPU)' : null;
  if (!NO_GPU && !(await checkGpu(page)).available) {
    why = await page.evaluate(async () => (await window.getGpuEngine()).reason || 'no WebGPU adapter or device');
    why += '; use a machine with WebGPU, set WEBSMLM_TEST_WEBGPU=swiftshader (software WebGPU), or on headless Linux WEBSMLM_BROWSER_ARGS="--enable-unsafe-webgpu --enable-features=Vulkan"';
  }
  if (why) { skipGpu = why; results.push({ id: 'GPU rows (max |Δ| 1e-4 and gate 2c against the CPU maps)', skipped: true, detail: why }); console.log(`  SKIP GPU rows NOT checked: ${why}`); }
  await page.evaluate(src => (0, eval)(src), `window.gate2c = ${gate2c.toString()};`);

  for (const file of MODELS) {
    const label = rel(file);
    const rows = await page.evaluate(async ({ b, sizes, pxnm, useGpu }) => {
      const m = await parseSegModel(Uint8Array.from(atob(b), ch => ch.charCodeAt(0)).buffer, 'm.safetensors');
      const sha = async ta => [...new Uint8Array(await crypto.subtle.digest('SHA-256', ta.buffer.slice(ta.byteOffset, ta.byteOffset + ta.byteLength)))].map(v => v.toString(16).padStart(2, '0')).join('');
      const same = (a, c) => a.length === c.length && a.every((v, i) => Object.is(v, c[i]));
      const maxDiff = (a, c) => { let d = 0; for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - c[i])); return d; };
      // Seeded brightfield-like scene in integer counts: flat background with noise, bright blobs, dark rods with a bright rim.
      const synth = (w, h, seed) => {
        const rnd = mulberry32(seed), img = new Float32Array(w * h);
        for (let i = 0; i < img.length; i++) img[i] = 1000 + 40 * (rnd() + rnd() + rnd() - 1.5);
        for (let k = 0, n = Math.round(w * h / 15000); k < n; k++) {
          const cx = rnd() * w, cy = rnd() * h, s = 3 + 3 * rnd(), a = 150 + 250 * rnd(), r = Math.ceil(3 * s);
          for (let y = Math.max(0, Math.floor(cy) - r); y <= Math.min(h - 1, Math.floor(cy) + r); y++)
            for (let x = Math.max(0, Math.floor(cx) - r); x <= Math.min(w - 1, Math.floor(cx) + r); x++)
              img[y * w + x] += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s));
        }
        for (let k = 0, n = Math.round(w * h / 9000); k < n; k++) {
          const cx = rnd() * w, cy = rnd() * h, th = Math.PI * rnd(), hl = 8 + 12 * rnd(), hw = 3 + 2 * rnd(), c = Math.cos(th), s = Math.sin(th), r = Math.ceil(hl + hw + 3);
          for (let y = Math.max(0, Math.floor(cy) - r); y <= Math.min(h - 1, Math.floor(cy) + r); y++)
            for (let x = Math.max(0, Math.floor(cx) - r); x <= Math.min(w - 1, Math.floor(cx) + r); x++) {
              const u = (x - cx) * c + (y - cy) * s, v = -(x - cx) * s + (y - cy) * c, du = Math.max(0, Math.abs(u) - hl), d = Math.sqrt(du * du + v * v);   // distance to the rod's axis segment
              img[y * w + x] += d < hw ? -300 * (1 - (d / hw) ** 2) : 120 * Math.exp(-((d - hw) ** 2) / 2);
            }
        }
        for (let i = 0; i < img.length; i++) img[i] = Math.round(img[i]);
        return img;
      };
      const out = [];
      for (const [name, w, h, seed] of sizes) {
        const img = synth(w, h, seed), run = async (max, gpu) => {
          _segMaxWorkers = max;
          try { return await segmentWithModelCore(m, img, w, h, { pxnm, useGpu: gpu }); } finally { _segMaxWorkers = Infinity; }
        };
        const a = await run(0, false), wk = await run(Infinity, false);
        const row = { name, w, h, seed, nCells: a.nCells, path: a.info.path, wPath: wk.info.path, tiles: a.info.tiles,
          mapSha256: { foreground: await sha(a.maps.fg), distance: await sha(a.maps.dist) }, labelsSha256: await sha(a.labels),
          workers: { maps: same(a.maps.fg, wk.maps.fg) && same(a.maps.dist, wk.maps.dist), labels: same(a.labels, wk.labels), nCells: wk.nCells } };
        if (useGpu) {
          const g = await run(Infinity, true), l = window.gate2c(g.labels, a.labels);
          row.gpu = { path: g.info.path, fg: maxDiff(g.maps.fg, a.maps.fg), dist: maxDiff(g.maps.dist, a.maps.dist), labels: l };
        }
        out.push(row);
      }
      return out;
    }, { b: b64(readFileSync(file)), sizes: SIZES, pxnm: PXNM, useGpu: !skipGpu });

    const entry = { model: label, cases: rows.map(r => ({ name: r.name, w: r.w, h: r.h, seed: r.seed, mapSha256: r.mapSha256, labelsSha256: r.labelsSha256, nCells: r.nCells })) };
    if (RECORD) oracle.models.push(entry);
    const want = RECORD ? null : oracle.models.find(o => o.model === label);
    if (!RECORD) record(`${label}: oracle entry present`, !!want, `no entry in ${rel(ORACLE)}`);
    for (const r of rows) {
      const tag = `${label} ${r.name}`;
      record(`${tag}: main thread ran on cpu-main in ${r.tiles} tile(s), ${r.nCells} cell(s)`, r.path === 'cpu-main' && r.nCells > 0, json(r));
      record(`${tag}: CPU worker pool = main thread bit for bit (maps, labels, cell count)`,
        r.wPath === 'cpu-workers' && r.workers.maps && r.workers.labels && r.workers.nCells === r.nCells, json({ wPath: r.wPath, ...r.workers }));
      const o = want && want.cases.find(c => c.name === r.name), mine = entry.cases.find(c => c.name === r.name);
      if (!RECORD) record(`${tag}: foreground, distance and labels SHA-256 and cell count = the oracle`,
        !!o && o.w === r.w && o.h === r.h && o.seed === r.seed && json(o) === json(mine), json({ got: mine, want: o }));
      if (r.gpu) {
        const g = r.gpu;
        record(`${tag}: GPU on ${g.path}, max |Δ| foreground ${g.fg.toExponential(2)}, distance ${g.dist.toExponential(2)} (≤ ${GPU_MAX_DELTA}); labels ${g.labels.nA} vs ${g.labels.nRef} cells, ${g.labels.matched} matched (gate 2c)`,
          g.path === 'gpu' && g.fg <= GPU_MAX_DELTA && g.dist <= GPU_MAX_DELTA && g.labels.pass, json(g));
      }
    }
  }
} finally { await browser.close(); }

if (RECORD) {
  assert.equal(failures.length, 0, `failed while recording, oracle not written: ${failures.join('; ')}`);
  writeFileSync(ORACLE, JSON.stringify(oracle, null, 2) + '\n');
  console.log(`Recorded ${oracle.models.length} models x ${SIZES.length} cases to ${rel(ORACLE)}.`);
} else {
  writeResults('test-segmodel-regression', { results });
  assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
  console.log(`Segmentation model regression oracle passed${skipGpu ? ' on the CPU; the GPU rows were SKIPPED, not checked' : ''}.`);
}
