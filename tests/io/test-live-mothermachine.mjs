#!/usr/bin/env node
// Live per-frame segmentation on a real movie: the owner's mother-machine set (CTC train/02, private: 175 per-frame
// LZW-compressed RGB TIFFs, 39×337 px, read only; nothing is copied into the repo and no pixel is written to the
// results). Rows: (1) the load through the real #file input and the RGB-to-one-channel claim, checked on sampled
// frames; (2) a narrow-frame sweep with the committed tiny fixture model, CPU and, when WebGPU exists, GPU, the two
// label maps compared element by element; (3) the shipped model R_v1 live over every 5th frame, a measurement plus
// the log/status/long-task contract; (4) R_v1's live labels bit-identical to a direct segmentWithModelCore() call.
// The shipped model is a trained model on a set it was not trained for (unknown Pixel size, phase contrast): nothing
// here judges cell counts or accuracy, and nothing is tuned to the set.
// Absent data or model: the affected rows print `SKIP <row>: <reason + remediation>`, are counted as skipped in the
// results JSON, and the script exits 0 (a skip is never a pass). A folder that exists but holds no t###.tif frames
// (the parent `train`, the ground-truth folder, a file) is a wrong setting, not an absent set: it fails (exit 1), and
// so does a model file that exists but is not a segmentation model; an explicit `--model` that does not exist exits 2.
// The page is served over http, so the segmentation workers exist and rows 2 (CPU pass), 3 and 4 assert the
// `cpu-workers` path (a harness without workers fails them, row 2 first); log texts are read unwrapped from
// logHistory. Run the WebGPU part of row 2 under the gpu lock: a GPU the model refuses is a named skip, a sweep that
// starts on the GPU and falls back to the CPU is a failure.
// Usage: node tests/io/test-live-mothermachine.mjs [--model <abs>]
// Inputs: WEBSMLM_MOTHER_MACHINE_DIR (the set's folder; the default is the owner's usual checkout location under the
// home folder), --model or WEBSMLM_SEGMODEL_FILE (R_v1; the default is its run export under temp/ in this repo).
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { launchPage, checkGpu, repoRoot } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readSegModel, readLogLines } from '../lib/segmodel-fixture.mjs';

const USAGE = 'usage: node tests/io/test-live-mothermachine.mjs [--model <abs>]';
const argv = process.argv.slice(2), mi = argv.indexOf('--model');
if (argv.some((a, i) => a !== '--model' && !(mi >= 0 && i === mi + 1))) { console.error(USAGE); process.exit(2); }
if (mi >= 0 && (!argv[mi + 1] || argv[mi + 1].startsWith('--'))) { console.error('--model needs a file\n' + USAGE); process.exit(2); }

const DEFAULT_DIR = join(homedir(), 'projects', 'bacterial_segmentation_dataset', 'CTC', 'CTC', 'train', '02');
const DEFAULT_MODEL = join(repoRoot, 'temp', 'segmodel', 'runs', '20261127-0410-f-wgap0-s3', 'export', 'rod-bf-unet16-1.0.0.safetensors');
const DIR = resolve(process.env.WEBSMLM_MOTHER_MACHINE_DIR || DEFAULT_DIR);
const MODEL = resolve(mi >= 0 ? argv[mi + 1] : process.env.WEBSMLM_SEGMODEL_FILE || DEFAULT_MODEL);
if (mi >= 0 && !existsSync(MODEL)) { console.error(`--model ${MODEL} not found\n${USAGE}`); process.exit(2); }
const N = 175, W = 39, H = 337;

const results = [], failures = [], skips = [], measurements = {};
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const skip = (id, reason) => { results.push({ id, skipped: true, detail: reason }); skips.push(id); console.log(`  SKIP ${id}: ${reason}`); };
const json = v => JSON.stringify(v);
const R1 = 'row 1 load', R2 = 'row 2 narrow frames, fixture model', R3 = 'row 3 R_v1 live sweep', R4 = 'row 4 bit identity on real data';
// A row that throws (a wait that never held, a page error) is recorded as a failed row and the next row still runs.
const guard = async (id, fn) => { try { await fn(); } catch (e) { record(id, false, 'threw: ' + String((e && e.message) || e).split('\n')[0]); } };

// The set is absent when the folder does not exist (rows skip); a path that exists but is not the folder of frames is
// a wrong setting (a typo for the parent, the ground-truth folder or a file) and fails.
const dirExists = existsSync(DIR), isDir = dirExists && statSync(DIR).isDirectory();
const entries = isDir ? readdirSync(DIR) : [];
const frameFiles = entries.filter(n => /^t\d{3}\.tif$/i.test(n)).sort();
const setReason = dirExists ? null : `mother-machine set: ${DIR} not found (set WEBSMLM_MOTHER_MACHINE_DIR to the CTC train/02 folder)`;
const wrongDir = dirExists && !frameFiles.length
  ? `${DIR} exists but ${isDir ? `holds no t###.tif frames (found ${entries.length ? entries.slice(0, 5).join(', ') + (entries.length > 5 ? ', …' : '') : 'nothing'})` : 'is not a folder'}; `
    + 'expected the CTC train/02 folder with t000.tif … t174.tif (set WEBSMLM_MOTHER_MACHINE_DIR)' : null;
const modelReason = existsSync(MODEL) ? null
  : `shipped model R_v1: ${MODEL} not found (pass --model <abs> or set WEBSMLM_SEGMODEL_FILE to the trained rod-bf-unet16 .safetensors from the training kit's export folder)`;
const oodPrefix = name => `!!! Segmentation model: this image looks unlike ${name}'s training images (feature distance `;
const NOTE = '(later frames out of range are flagged in the status line only)';
const OOD_SUFFIX = ' · out of range — see log';
const firstDiff = (a, b) => {
  if (a.length !== b.length) return `length ${a.length} vs ${b.length}`;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return `first difference at pixel ${i} (x ${i % W}, y ${Math.floor(i / W)}): ${a[i]} vs ${b[i]}`;
  return null;
};
// Row 2's GPU half from the paths the frames took: every frame on the GPU compares with the CPU, none on it means the
// GPU was refused (a named skip), a mix is a mid-sweep fallback (a GPU fault, not an absent GPU: a failure).
const gpuVerdict = paths => paths.every(p => p === 'gpu') ? 'compare' : paths.some(p => p === 'gpu') ? 'fail' : 'skip';
const cellsOf = a => a.reduce((m, v) => (v > m ? v : m), 0);
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };

if (setReason) for (const r of [R1, R2, R3, R4]) skip(r, setReason);
else if (wrongDir) record(`${R1}: WEBSMLM_MOTHER_MACHINE_DIR is not the mother-machine set (no row can run)`, false, wrongDir);
else {
  if (modelReason) for (const r of [R3, R4]) skip(r, modelReason);
  const { browser, page } = await launchPage({ headless: true, http: true });
  try {
    await page.evaluate(() => {
      window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
      window.__unhandled = [];
      addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
      $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
      $('liveUpdate').checked = false; $('liveUpdate').dispatchEvent(new Event('change'));   // no detection boxes over the frame
    });
    const lines = () => readLogLines(page);
    const tickApply = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
    const info = () => page.evaluate(() => segLiveInfo());
    const line2 = () => page.evaluate(() => $('segModelInfo').textContent.split('\n')[1] || '');
    const scrub = f => page.evaluate(f => showFrame(f), f);
    // State waits only: the requested frame is the shown one, computed (not a stale neighbour), nothing pending.
    const waitShown = f => page.waitForFunction(f => { const s = segLive.shown; return !!s && s.frame === f && !s.stale && !segLiveInfo().pending; }, f, { timeout: 60000 });
    const shownNow = () => page.evaluate(() => { const s = segLive.shown; return { w: s.w, h: s.h, labels: Array.from(s.labels) }; });
    const coreLabels = f => page.evaluate(async f => {
      const img = (await stack.getFrames(f, f + 1))[0];
      const r = await segmentWithModelCore(segSelectedModel(), img, stack.w, stack.h, { pxnm: paramValue('pxnm'), useGpu: paramValue('useGpu'),
        fgThreshold: paramValue('segModelFgThreshold'), hMin: paramValue('segModelHMin') });
      return { labels: Array.from(r.labels), path: r.info.path };
    }, f);
    const cacheHas = f => page.evaluate(f => segLive.cache.map.has(segLiveKey(segSelectedModel(), f, paramValue('pxnm'), segLive.rev)), f);
    const dropCache = () => page.evaluate(() => segLiveCacheDrop(segLive.cache));
    const setGpu = on => page.evaluate(on => { $('useGpu').checked = on; $('useGpu').dispatchEvent(new Event('change')); }, on);

    // ---- Row 1. Load through the real #file input; decode check on five frames. ----
    await guard(R1, async () => {
      const before = (await lines()).length;
      await page.setInputFiles('#file', frameFiles.map(n => join(DIR, n)));
      await page.waitForFunction(() => stack && stack.n > 0 && !$('runBtn').disabled, null, { timeout: 180000 });
      const added = (await lines()).slice(before), dims = await page.evaluate(() => ({ n: stack.n, w: stack.w, h: stack.h, pxnm: paramValue('pxnm') }));
      measurements.load = dims;
      record(`${R1}: ${frameFiles.length} files give a movie of n=${N}, ${W}×${H}`, frameFiles.length === N && dims.n === N && dims.w === W && dims.h === H, json({ files: frameFiles.length, ...dims }));
      const folder = added.find(s => s.startsWith('Folder selection: '));
      record(`${R1}: the sequence path logged "Folder selection: ${N} single-frame TIFFs · ${W}×${H}" and the first/last names, no chunk-mode line`,
        !!folder && folder.startsWith(`Folder selection: ${N} single-frame TIFFs · ${W}×${H}`) && added.includes(`${frameFiles[0]} … ${frameFiles.at(-1)}`)
        && !added.some(s => s.startsWith('Multi-file stack:')), json({ folder, added: added.slice(0, 4) }));
      for (const i of [0, 1, 2, Math.floor((N - 1) / 2), N - 1]) {
        const r = await page.evaluate(async ({ b, i }) => {
          const buf = Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer;
          const ifd = UTIF.decode(buf)[0]; UTIF.decodeImage(buf, ifd);
          const w = ifd.width, h = ifd.height, d = ifd.data, spp = ifd.t277 ? ifd.t277[0] : 1;
          const out = { comp: ifd.t259 && ifd.t259[0], bps: ifd.t258 && Array.from(ifd.t258), spp, planar: ifd.t284 ? ifd.t284[0] : 1,
            photometric: ifd.t262 && ifd.t262[0], predictor: ifd.t317 ? ifd.t317[0] : 1, w, h, len: d.length, diffRGB: null, diffFrame: null };
          const fr = (await stack.getFrames(i, i + 1))[0];
          if (fr.length !== w * h) out.diffFrame = `frame length ${fr.length} vs ${w * h}`;
          for (let p = 0; p < w * h && out.len === w * h * 3; p++) {
            if (out.diffRGB === null && (d[3 * p] !== d[3 * p + 1] || d[3 * p] !== d[3 * p + 2])) out.diffRGB = `pixel ${p}: samples ${d[3 * p]}, ${d[3 * p + 1]}, ${d[3 * p + 2]}`;
            if (out.diffFrame === null && fr[p] !== d[3 * p]) out.diffFrame = `pixel ${p}: stack ${fr[p]} vs sample 0 ${d[3 * p]}`;
          }
          return out;
        }, { b: b64(readFileSync(join(DIR, frameFiles[i]))), i });
        record(`${R1}: frame ${i + 1} (${frameFiles[i]}) is LZW (t259=5), 3 samples of 8 bits, identical on every pixel, and getFrames(${i},${i + 1})[0] = sample 0 pixel for pixel`,
          r.comp === 5 && r.spp === 3 && json(r.bps) === '[8,8,8]' && r.planar === 1 && r.len === r.w * r.h * 3 && r.w === W && r.h === H && r.diffRGB === null && r.diffFrame === null, json(r));
      }
      // Observation only: what the loader does when the three samples of an RGB file differ.
      measurements.rgbSamplesDiffer = await page.evaluate(() => {
        const d = new Uint8Array(12); for (let p = 0; p < 4; p++) { d[3 * p] = 10 + p; d[3 * p + 1] = 100 + p; d[3 * p + 2] = 200 + p; }
        return { readBack: Array.from(ifdToFloat({ t258: [8, 8, 8], t277: [3], data: d }, 2, 2)), sample0: [10, 11, 12, 13] };
      });
      console.log(`  note: when the three RGB samples differ the loader silently reads sample 0 (ifdToFloat on a synthetic RGB IFD: ${json(measurements.rgbSamplesDiffer)}); not changed`);
    });

    // ---- Row 2. Narrow frames with the fixture model (tiny D=2): CPU, and GPU when WebGPU exists. ----
    await guard(R2, async () => {
      const pA = readSegModel(readFileSync(FIXTURES.A.model)), nameA = pA.model.name, bA = b64(readFileSync(FIXTURES.A.model));
      await page.evaluate(async ({ b, name }) => { await loadSegModel(__mk(name, b)); }, { b: bA, name: 'tiny-d2-bilinear-f16-1.0.0.safetensors' });
      assert.equal(await page.evaluate(() => segSelectedModel() && segSelectedModel().name), nameA, 'the fixture model is selected');
      await page.evaluate(() => selectSegSource('frame'));            // the source first, so Apply starts live mode with no one-shot run
      const FRAMES = [0, 1, 25, 50, 75, 87, 100, 125, 150, 174];
      const sweep = async (tag, wantPath) => {
        const out = {};
        for (const f of FRAMES) {
          const before = (await info()).cachedFrames, mark = (await lines()).length;
          await scrub(f); await waitShown(f);
          const i = await info(), added = (await lines()).slice(mark), status = await line2(), sh = await shownNow();
          const bad = added.filter(s => s.startsWith('!!!') && !s.startsWith(oodPrefix(nameA)));
          const stored = await cacheHas(f), path = await page.evaluate(() => segLive.shown.path);   // the frame just shown is in the cache (prefetch may add others; the count is information)
          out[f] = { labels: sh.labels, path };
          record(`${R2}, ${tag}, frame ${f + 1}: ${sh.w}×${sh.h} labels (${cellsOf(sh.labels)} cells), no unexpected !!! line, the frame is cached, status line current`,
            sh.w === W && sh.h === H && sh.labels.length === W * H && bad.length === 0 && stored && status.startsWith(`Live: frame ${f + 1}/${N} `) && (!wantPath || path === wantPath),
            json({ w: sh.w, h: sh.h, bad, stored, cachedBefore: before, cachedAfter: i.cachedFrames, status, path }));
        }
        return out;
      };
      try {
        await tickApply(true); await waitShown(await page.evaluate(() => +$('scrub').value));
        const cpu = await sweep('CPU', 'cpu-workers');
        measurements.fixtureCpuCells = FRAMES.map(f => cellsOf(cpu[f].labels));
        const gpu = await checkGpu(page);
        if (!gpu.available) skip(`${R2}, GPU: labels equal the CPU's frame by frame`, await page.evaluate(() => navigator.gpu ? 'no WebGPU adapter or device' : 'navigator.gpu is undefined'));
        else {
          await tickApply(false); await setGpu(true); await dropCache(); await tickApply(true);
          await waitShown(await page.evaluate(() => +$('scrub').value));
          const g = await sweep('Use GPU ticked', null);
          const paths = FRAMES.map(f => g[f].path), verdict = gpuVerdict(paths);
          if (verdict === 'skip') skip(`${R2}, GPU: labels equal the CPU's frame by frame`, `the GPU path was not taken (paths ${json(paths)}; the model's GPU self-test or limits refused it)`);
          else if (verdict === 'fail') record(`${R2}, Use GPU ticked: every frame stayed on the GPU path`, false, `the live path changed engine mid-sweep (paths ${json(paths)}); the CPU-vs-GPU comparison cannot interpret it`);
          else for (const f of FRAMES) {
            const d = firstDiff(cpu[f].labels, g[f].labels);
            record(`${R2}, frame ${f + 1}: GPU labels = CPU labels element by element`, !d, d || '');
          }
        }
      } finally { await tickApply(false); await setGpu(false); }   // rows 3 and 4 start from the same state whatever happened here
    });

    // ---- Row 3. The shipped model on the set: a live sweep over every 5th frame (CPU). ----
    let nameR = null;
    if (!modelReason) await guard(R3, async () => {
      nameR = readSegModel(readFileSync(MODEL)).model.name;
      await page.setInputFiles('#segModelFile', MODEL);
      await page.waitForFunction(n => { const m = segSelectedModel(); return !!m && m.name === n; }, nameR, { timeout: 180000 });
      await scrub(0);
      await page.evaluate(() => selectSegSource('frame'));          // before Apply: no one-shot run on the Data projection, so the only out-of-range line is the live one
      const mark = (await lines()).length;
      await tickApply(true); await waitShown(0);
      await page.evaluate(() => { window.__lt = []; window.__po = new PerformanceObserver(l => { for (const e of l.getEntries()) __lt.push(e.duration); }); __po.observe({ type: 'longtask' }); });
      // Positive control: the observer (it reports tasks of 50 ms and more) sees a deliberate 120 ms task, so a sweep reading of 0 means none.
      const control = await page.evaluate(async () => {
        await new Promise(r => setTimeout(() => { const t = performance.now(); while (performance.now() - t < 120); r(); }, 0));
        for (let k = 0; k < 20 && !__lt.length; k++) { await new Promise(r => requestAnimationFrame(() => r())); __po.takeRecords().forEach(e => __lt.push(e.duration)); }
        const seen = Math.round(Math.max(0, ...__lt)); __lt.length = 0; return seen;
      });
      const SWEEP = Array.from({ length: Math.ceil(N / 5) }, (_, k) => 5 * k), frames = [];
      for (const f of SWEEP) {
        await scrub(f); await waitShown(f);
        frames.push(await page.evaluate(() => { const s = segLive.shown; return { frame: s.frame, cells: s.nCells, flagged: s.ood.flagged, score: s.ood.score, threshold: s.ood.threshold,
          path: s.path, msNetwork: s.msNetwork, msPost: s.msPost, status: $('segModelInfo').textContent.split('\n')[1] || '' }; }));
      }
      // Drain over as many frames as the control may need (up to 20), so a long task ending right at the end of the sweep is read.
      const longest = await page.evaluate(async () => {
        for (let k = 0; k < 20; k++) { await new Promise(r => requestAnimationFrame(() => r())); __po.takeRecords().forEach(e => __lt.push(e.duration)); }
        __po.disconnect(); return Math.round(Math.max(0, ...__lt));
      });
      const added = (await lines()).slice(mark), unhandled = await page.evaluate(() => window.__unhandled);
      const cells = frames.map(r => r.cells), flagged = frames.filter(r => r.flagged), paths = [...new Set(frames.map(r => r.path))];
      const ood = added.filter(s => s.startsWith('!!! Segmentation model: this image looks unlike ')), notes = added.filter(s => s === NOTE);
      measurements.sweep = { model: nameR, frames: SWEEP.length, pxnm: await page.evaluate(() => paramValue('pxnm')), cells: { min: Math.min(...cells), median: median(cells), max: Math.max(...cells) },
        flaggedFrames: flagged.length, featureDistance: { min: +Math.min(...frames.map(r => r.score)).toFixed(2), max: +Math.max(...frames.map(r => r.score)).toFixed(2), threshold: +frames[0].threshold.toFixed(2) },
        paths, msNetworkMedian: Math.round(median(frames.map(r => r.msNetwork))), msPostMax: Math.round(Math.max(...frames.map(r => r.msPost))), longestTaskMs: longest,
        oodLogLines: ood.length, noteLogLines: notes.length, lastStatus: frames.at(-1).status, flaggedStatus: flagged.length ? flagged[0].status : null };
      console.log(`  row 3 measurement (${nameR}, Pixel size ${measurements.sweep.pxnm} nm, ${SWEEP.length} frames: ${SWEEP[0]}, ${SWEEP[1]} … ${SWEEP.at(-1)}):`);
      console.log(`    cells per frame min/median/max: ${cells.length ? `${measurements.sweep.cells.min}/${measurements.sweep.cells.median}/${measurements.sweep.cells.max}` : 'n/a'}`);
      console.log(`    frames flagged out of range: ${flagged.length} of ${frames.length} (feature distance ${measurements.sweep.featureDistance.min}–${measurements.sweep.featureDistance.max}, typical ≤ ${measurements.sweep.featureDistance.threshold})`);
      const longestText = longest ? `${longest} ms` : 'none of 50 ms or more';
      console.log(`    live path: ${paths.join(', ')}; network ms (median) ${measurements.sweep.msNetworkMedian}, watershed ms (max) ${measurements.sweep.msPostMax}; longest main-thread task ${longestText}`);
      console.log(`    status line, last frame: ${frames.at(-1).status}`);
      if (flagged.length) console.log(`    status line, a flagged frame: ${flagged[0].status}`);
      record(`${R3}: live mode started directly (one live line, no one-shot run on the Data projection)`,
        added.filter(s => s.startsWith('Segmentation: live — ')).length === 1 && !added.some(s => s.startsWith('Segmented image:')), json(added.slice(0, 6)));
      record(`${R3}: ${SWEEP.length} frames each shown computed, on the CPU workers`, frames.length === SWEEP.length && paths.length === 1 && paths[0] === 'cpu-workers', json({ frames: frames.length, paths }));
      const at = ood.length ? added.indexOf(ood[0]) : -1;
      record(`${R3} (a): ${flagged.length ? `${flagged.length} frames flagged: the out-of-range line once, then the note once, directly after` : 'no frame flagged: no out-of-range line and no note'}`,
        flagged.length ? ood.length === 1 && ood[0].startsWith(oodPrefix(nameR)) && notes.length === 1 && added[at + 1] === NOTE : ood.length === 0 && notes.length === 0, json({ ood, notes: notes.length, next: added[at + 1] }));
      record(`${R3} (a): the status line ends with "out of range — see log" exactly on the flagged frames`, frames.every(r => r.status.endsWith(OOD_SUFFIX) === r.flagged),
        json(frames.filter(r => r.status.endsWith(OOD_SUFFIX) !== r.flagged).map(r => [r.frame, r.flagged, r.status])));
      record(`${R3} (b): at most one out-of-range line for the live key during the sweep`, ood.length <= 1, `${ood.length} lines`);
      record(`${R3} (c): no frame errors (no !!! line other than the out-of-range one, no unhandled rejection)`,
        added.filter(s => s.startsWith('!!!') && !s.startsWith(oodPrefix(nameR))).length === 0 && unhandled.length === 0, json({ bad: added.filter(s => s.startsWith('!!!') && !s.startsWith(oodPrefix(nameR))), unhandled }));
      record(`${R3} (d): the long-task observer sees a deliberate 120 ms task (positive control, ${control} ms)`, control >= 100, `${control} ms`);
      record(`${R3} (d): the longest main-thread task during the sweep (${longestText}) is under 150 ms`, longest < 150, `${longest} ms`);
    });

    // ---- Row 4. Bit identity on real data: R_v1's live labels = a direct core call, computed and from the cache. ----
    if (!modelReason) await guard(R4, async () => {
      assert.equal(await page.evaluate(() => segSelectedModel().name), nameR, 'R_v1 is selected');
      assert.ok(await page.evaluate(() => segLiveInfo().live), 'live mode is on');
      await dropCache();                                              // every frame below is a fresh network run first
      for (const f of [0, 87, N - 1]) {
        await scrub(f); await waitShown(f);
        const live = (await shownNow()).labels, path = await page.evaluate(() => segLive.shown.path), core = await coreLabels(f);
        const other = f === 0 ? 1 : f - 1;
        await scrub(other); await waitShown(other);
        const cached = await cacheHas(f);
        await scrub(f); await waitShown(f);
        const again = (await shownNow()).labels;
        const d1 = firstDiff(live, core.labels), d2 = firstDiff(again, core.labels);
        record(`${R4}, frame ${f + 1}: live labels (computed, then from the cache) = segmentWithModelCore() on the same pixels (${cellsOf(live)} cells)`,
          !d1 && !d2 && cached && path === 'cpu-workers' && core.path === 'cpu-workers', json({ computed: d1, fromCache: d2, cached, live: path, core: core.path }));
      }
    });

    record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
  } finally { await browser.close(); }
}

const passed = results.filter(r => r.ok).length;
writeResults('test-live-mothermachine', { summary: { passed, failed: failures.length, skipped: skips.length }, measurements, results });
console.log(`  ${passed} passed, ${failures.length} failed, ${skips.length} skipped`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log(passed ? 'Live segmentation on the mother-machine set: checks passed.' : 'No check ran: every row was skipped.');
