#!/usr/bin/env node
// Live per-frame segmentation (webSMLM.html, MODULE: segmodel and spt; spec §8.6). Part 1: the per-frame map cache
// (key, byte-budgeted LRU, nearest entry, budget). Part 2: live mode on a 24-frame movie, started by the automatic
// source rule (a model, a movie of several frames, no source image; there is no control): what ends it, labels
// bit-identical to the one-shot path (CPU, and GPU when WebGPU exists),
// thresholds from the cache, prefetch, cancellation while scrubbing, eviction, the OOD and failure log lines, the
// raw-panel mask (only over the frame showFrame() drew), retries after a stop by another action, the progress
// bar, live streaming, the Mem readout, new data, and a smoke check of the longest main-thread task. The page is
// served over http so the segmentation workers exist. Log texts are read unwrapped from logHistory, never from the
// 80-column #logText.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage, checkGpu } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, readSegModel, writeSegModel, readLogLines } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [], skips = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const skip = (id, reason) => { results.push({ id, skipped: true, detail: reason }); skips.push(id); console.log(`  SKIP ${id}: ${reason}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const FILE_A = 'tiny-d2-bilinear-f16-1.0.0.safetensors';
const bA = b64(readFileSync(FIXTURES.A.model));
const variant = (name, edit = () => {}) => { const p = readSegModel(readFileSync(FIXTURES.A.model)); p.model.name = name; edit(p.model); return b64(writeSegModel(p)); };

// The movie: 24 frames of fixture A's native input (33×29, values 554–1062), each flipped, rolled and given a
// seeded ±8 noise term, so every frame differs and keeps its contrast.
const W = natA.w, H = natA.h, NF = 24, nat = Uint16Array.from(A.t('native.input'));
function frameAt(f) {
  let s = (Math.imul(f + 1, 2654435761) >>> 0);
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const out = new Uint16Array(W * H), dx = (3 * f) % W, dy = (2 * f) % H;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let sx = (x + dx) % W, sy = (y + dy) % H;
    if (f & 1) sx = W - 1 - sx;
    if (f & 2) sy = H - 1 - sy;
    out[y * W + x] = Math.max(0, nat[sy * W + sx] + Math.round((rnd() - 0.5) * 16));
  }
  return out;
}
const FRAMES = Array.from({ length: NF }, (_, f) => frameAt(f));
const movieBytes = Buffer.from(encodeMultiFrameTiff16(FRAMES, W, H));
const frameTiff = f => Buffer.from(encodeMultiFrameTiff16([FRAMES[f]], W, H));
const maskTiff = (() => { const m = new Uint16Array(W * H); m[5 * W + 5] = 1; return Buffer.from(encodeMultiFrameTiff16([m], W, H)); })();
const firstDiff = (a, b) => {
  if (a.length !== b.length) return `length ${a.length} vs ${b.length}`;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return `first difference at pixel ${i} (x ${i % W}, y ${Math.floor(i / W)}): ${a[i]} vs ${b[i]}`;
  return null;
};
const cells = a => a.reduce((m, v) => (v > m ? v : m), 0);
const TEXT = {
  NOIMG: '!!! Segmentation model: no image to segment — load a movie or image, or click Load source image.',
  BACK_SRC: 'Segmentation: live per-frame segmentation is off (a source image was loaded; the model segments it once).',
  BACK_MASK: 'Segmentation: live per-frame segmentation is off (a segmentation mask was loaded).',
  NOTE: '(later frames out of range are flagged in the Live: log line only)',
  SRCINFO: 'Segmenting: the frame shown, live (movie of 24 frames)',
  OOD: "!!! Segmentation model: this image looks unlike Tiny OOD's training images (feature distance ",
};
const LIVE_LINE = /^Segmentation: live — the current frame is segmented with Tiny A 1\.0\.0 as you move the Frame slider \(cache up to \d+ MB; prefetching neighbouring frames\)\.$/;
const STATUS = /^Live: frame (\d+)\/24 · (\d+) of (\d+) segmented cells kept · (CPU workers|GPU(?: \([^)]+\))?|main thread) \d+ ms · cell splitting \d+ ms · cached (\d+) frames \(\d+\.\d MB\)( · out of range — see log)?$/;

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
    $('segAreaMin').value = 0;   // the default of 50 px would hide the fixture's small cells; section 2n2 tests the gate
    $('segExcludeBorder').checked = false;   // the small fixtures' cells touch the border (test-seg-border-cells.mjs)
  });
  const keyA = await page.evaluate(async ({ b, name }) => (await loadSegModel(__mk(name, b))).key, { b: bA, name: FILE_A });

  // ---- 1. Key sensitivity: model key, frame, pixel size, normalisation and revision each change the key. ----
  const k = await page.evaluate(() => {
    const m = (key, norm) => ({ key, desc: { input: { normalisation: norm } } });
    const n0 = { kind: 'percentile', lo: 1, hi: 99, clip: [-1, 2], invert: false };
    const base = segLiveKey(m('aaa', n0), 3, 100, 0);
    return {
      same: base === segLiveKey(m('aaa', { ...n0 }), 3, 100, 0),
      model: base !== segLiveKey(m('bbb', n0), 3, 100, 0),
      frame: base !== segLiveKey(m('aaa', n0), 4, 100, 0),
      pxnm: base !== segLiveKey(m('aaa', n0), 3, 101, 0),
      norm: base !== segLiveKey(m('aaa', { ...n0, hi: 99.5 }), 3, 100, 0),
      invert: base !== segLiveKey(m('aaa', { ...n0, invert: true }), 3, 100, 0),
      rev: base !== segLiveKey(m('aaa', n0), 3, 100, 1),
      frame13: segLiveKey(m('aaa', n0), 1, 100, 3) !== segLiveKey(m('aaa', n0), 13, 100, 0),
      arity: segLiveKey.length,
    };
  });
  record('key: equal for equal inputs; model key, frame, pixel size, normalisation, invert and revision each change it',
    k.same && k.model && k.frame && k.pxnm && k.norm && k.invert && k.rev && k.frame13, json(k));
  record('key: thresholds are not an argument (segLiveKey(model, frame, pxnm, rev))', k.arity === 4, json(k.arity));

  // ---- 2. LRU: order, byte accounting, the budget is never exceeded, oversize and no-evict puts. ----
  const lru = await page.evaluate(() => {
    const e = (frame, bytes, modelKey = 'm') => ({ frame, modelKey, bytes });
    const c = makeSegLiveCache(), out = {};
    for (let f = 0; f < 3; f++) segLiveCachePut(c, 'k' + f, e(f, 100), 350);
    out.three = [...c.map.keys()].join(',') + ' ' + c.bytes;
    out.getHit = segLiveCacheGet(c, 'k0')?.frame; out.getMiss = segLiveCacheGet(c, 'zz');
    out.order = [...c.map.keys()].join(',');
    segLiveCachePut(c, 'k3', e(3, 100), 350);                  // evicts k1, the least recently used
    out.evict = [...c.map.keys()].join(',') + ' ' + c.bytes;
    out.big = segLiveCachePut(c, 'kb', e(9, 351), 350); out.afterBig = [...c.map.keys()].join(',') + ' ' + c.bytes;
    out.noEvictFull = segLiveCachePut(c, 'k4', e(4, 100), 350, true); out.afterNoEvict = [...c.map.keys()].join(',') + ' ' + c.bytes;
    out.noEvictFits = segLiveCachePut(c, 'k5', e(5, 50), 350, true); out.afterFits = [...c.map.keys()].join(',') + ' ' + c.bytes;
    out.replace = segLiveCachePut(c, 'k5', e(5, 20), 350); out.afterReplace = [...c.map.keys()].join(',') + ' ' + c.bytes;
    // A seeded random sequence of gets and puts (sizes 1..120, budget 400, a third of them no-evict).
    const rnd = mulberry32(7), d = makeSegLiveCache(); let maxBytes = 0, sumOk = true, budgetOk = true;
    for (let i = 0; i < 3000; i++) {
      const key = 'r' + Math.floor(rnd() * 25);
      if (rnd() < 0.4) segLiveCacheGet(d, key);
      else segLiveCachePut(d, key, e(i, 1 + Math.floor(rnd() * 120), rnd() < 0.5 ? 'a' : 'b'), 400, rnd() < 0.33);
      let s = 0; for (const v of d.map.values()) s += v.bytes;
      if (s !== d.bytes) sumOk = false;
      if (d.bytes > 400) budgetOk = false;
      maxBytes = Math.max(maxBytes, d.bytes);
    }
    out.random = { sumOk, budgetOk, maxBytes };
    const nb = [...d.map.values()].filter(v => v.modelKey === 'b').length;
    segLiveCacheDrop(d, v => v.modelKey === 'a');
    let s2 = 0; for (const v of d.map.values()) s2 += v.bytes;
    out.dropModel = { left: d.map.size, nb, onlyB: [...d.map.values()].every(v => v.modelKey === 'b'), sum: s2 === d.bytes };
    segLiveCacheDrop(d); out.cleared = d.map.size + ' ' + d.bytes;
    return out;
  });
  record('LRU: three 100-byte entries fit 350 bytes; get() hits and refreshes recency, a miss is null',
    lru.three === 'k0,k1,k2 300' && lru.getHit === 0 && lru.getMiss === null && lru.order === 'k1,k2,k0', json(lru));
  record('LRU: a put that would exceed the budget evicts the least recently used', lru.evict === 'k2,k0,k3 300', json(lru.evict));
  record('LRU: an entry larger than the budget is not stored and evicts nothing', lru.big === false && lru.afterBig === 'k2,k0,k3 300', json(lru));
  record('LRU: a no-evict put (prefetch) is refused when it would evict, stored when it fits',
    lru.noEvictFull === false && lru.afterNoEvict === 'k2,k0,k3 300' && lru.noEvictFits === true && lru.afterFits === 'k2,k0,k3,k5 350', json(lru));
  record('LRU: a put under an existing key replaces it and its bytes', lru.replace === true && lru.afterReplace === 'k2,k0,k3,k5 320', json(lru));
  record('LRU: 3000 seeded gets/puts keep bytes equal to the sum of the entries and never above the budget',
    lru.random.sumOk && lru.random.budgetOk && lru.random.maxBytes > 300, json(lru.random));
  record('LRU: dropping a model\'s entries keeps the others and the byte sum; dropping all empties it',
    lru.dropModel.onlyB && lru.dropModel.left === lru.dropModel.nb && lru.dropModel.sum && lru.cleared === '0 0', json(lru));

  // ---- 3. Nearest entry of the same family within the stale range. ----
  const near = await page.evaluate(() => {
    const m = { key: 'mk', desc: { input: { normalisation: { lo: 1 } } } }, c = makeSegLiveCache();
    const put = (f, px = 100, rev = 0) => segLiveCachePut(c, segLiveKey(m, f, px, rev), { frame: f, bytes: 1 }, 1e9);
    put(3); put(8); put(20, 120); put(30, 100, 1);
    const at = (f, maxD = 10, n = 40, px = 100, rev = 0) => segLiveCacheNearest(c, m, f, px, rev, maxD, n)?.frame ?? null;
    const before = [...c.map.keys()].join(',');
    const r = { f5: at(5), f6: at(6), f7: at(7), self3: at(3), far: at(19), maxD5: at(13, 5), maxD4: at(13, 4), px: at(22), pxOther: at(22, 10, 40, 120),
      rev: at(31), revOther: at(31, 10, 40, 100, 1), outOfRange: at(9, 10, 8) };
    r.noRefresh = [...c.map.keys()].join(',') === before;
    const t = makeSegLiveCache();
    for (const f of [8, 12]) segLiveCachePut(t, segLiveKey(m, f, 100, 0), { frame: f, bytes: 1 }, 1e9);
    r.tie = segLiveCacheNearest(t, m, 10, 100, 0, 10, 40)?.frame;
    return r;
  });
  record('nearest: the closest other cached frame of the family (earlier on a tie, never the frame itself), at most maxD away',
    near.f5 === 3 && near.f6 === 8 && near.f7 === 8 && near.self3 === 8 && near.far === null && near.maxD5 === 8 && near.maxD4 === null && near.tie === 8, json(near));
  record('nearest: another pixel size or revision is not the family; frames outside the movie are not probed',
    near.px === null && near.pxOther === 20 && near.rev === null && near.revOther === 30 && near.outOfRange === 3, json(near));
  record('nearest: a lookup does not refresh recency', near.noRefresh, json(near));

  // ---- 4. An entry from a real network run: lossless maps, OOD without features, info, bytes. ----
  const ent = await page.evaluate(async ({ px, w, h }) => {
    const m = segSelectedModel(), img = Float32Array.from(px);
    const r = await segmentWithModelCore(m, img, w, h, { pxnm: 100, useGpu: false });
    const e = segLiveEntry(5, m.key, w, h, r);
    return { keys: Object.keys(e).sort().join(','), oodKeys: Object.keys(e.ood).sort().join(','), sameFg: e.fg === r.maps.fg, sameDist: e.dist === r.maps.dist,
      f32: e.fg instanceof Float32Array && e.dist instanceof Float32Array, len: e.fg.length, bytes: e.bytes, expBytes: 8 * w * h + SEG_LIVE_ENTRY_OVERHEAD,
      hadFeatures: !!r.ood.features, frame: e.frame, modelKey: e.modelKey === m.key, w: e.w, h: e.h, info: e.info === r.info };
  }, { px: Array.from(A.t('native.input')), w: natA.w, h: natA.h });
  record('entry: frame, model key, size, the core\'s own Float32 fg/dist (lossless), ood {score, threshold, flagged, windows}, info',
    ent.keys === 'bytes,dist,fg,frame,h,info,modelKey,ood,w' && ent.oodKeys === 'flagged,score,threshold,windows' && ent.sameFg && ent.sameDist && ent.f32
    && ent.len === natA.w * natA.h && ent.frame === 5 && ent.modelKey && ent.w === natA.w && ent.h === natA.h && ent.info, json(ent));
  record('entry: the OOD feature windows of the run are not kept (the core returned them)', ent.hadFeatures && !ent.oodKeys.includes('features'), json(ent));
  record('entry: bytes = 8·w·h + SEG_LIVE_ENTRY_OVERHEAD', ent.bytes === ent.expBytes, json(ent));
  // The maps-only run prefetch uses: the network's maps, OOD and info, no labels and no post-processing.
  const mo = await page.evaluate(async ({ px, w, h }) => {
    const m = segSelectedModel(), img = Float32Array.from(px), orig = segPostDistanceWatershed; let n = 0;
    window.segPostDistanceWatershed = (...a) => { n++; return orig(...a); };
    try {
      const a = await segmentWithModelCore(m, img, w, h, { pxnm: 100, useGpu: false, postProcess: false }); const nA = n;
      const b = await segmentWithModelCore(m, img, w, h, { pxnm: 100, useGpu: false });
      return { labels: 'labels' in a, nCells: 'nCells' in a, nA, nB: n - nA, fgEq: a.maps.fg.every((v, i) => v === b.maps.fg[i]), distEq: a.maps.dist.every((v, i) => v === b.maps.dist[i]),
        ood: a.ood.score === b.ood.score && a.ood.flagged === b.ood.flagged, msPost: a.info.msPost, path: a.info.path };
    } finally { window.segPostDistanceWatershed = orig; }
  }, { px: Array.from(A.t('native.input')), w: natA.w, h: natA.h });
  record('core postProcess:false: the same maps and OOD as a default run, no labels, no post-processing (the default run post-processes once)',
    !mo.labels && !mo.nCells && mo.nA === 0 && mo.nB === 1 && mo.fgEq && mo.distEq && mo.ood && mo.msPost === 0 && mo.path === 'cpu-workers', json(mo));

  // ---- 5. Budget: min(cap, ¼ · max(0, B − R)); the cap is 512 MiB (64 MiB on a memory-constrained device). ----
  const bud = await page.evaluate(() => ({
    cap: SEG_LIVE_CACHE_MAX_BYTES, inf: segLiveCacheBudgetBytes(Infinity, 0), oneGB: segLiveCacheBudgetBytes(1, 0),
    infExp: Math.min(512 * 1048576, 0.25 * effectiveMemBudgetBytes(Infinity).bytes),   // unset budget: the heap-limit fallback (or Infinity)
    oneGBres: segLiveCacheBudgetBytes(1, 512 * 1048576), over: segLiveCacheBudgetBytes(1, 2 * 1073741824), big: segLiveCacheBudgetBytes(16, 0),
    constrained: isMemoryConstrainedDevice() }));
  record('budget: 512 MiB cap; ¼ of B − R below it; 0 when R ≥ B (on this desktop-sized page)',
    bud.cap === 512 * 1048576 && !bud.constrained && bud.inf === bud.infExp && bud.oneGB === 268435456
    && bud.oneGBres === 134217728 && bud.over === 0 && bud.big === bud.cap, json(bud));

  // ================= Part 2. The control, the scheduler and the raw-panel mask. =================
  const lines = () => readLogLines(page);
  const cmds = () => page.evaluate(() => logHistory.filter(e => e.type === 'cmd').map(e => e.jsOverride || jsCommandFor(e.config)));
  const after = async action => { const before = (await lines()).length; const r = await action(); return { r, added: (await lines()).slice(before) }; };
  const tickApply = on => page.evaluate(on => { $('applySegmentation').checked = on; $('applySegmentation').dispatchEvent(new Event('change')); }, on);
  // New data resets the segmentation (Apply unticked, no source image, empty cache); Apply then starts live mode again. A load keeps a
  // loaded source image (segLoadCarry()), so the helper clears the segmentation first, keeping the method.
  const reloadMovie = async () => {
    await page.evaluate(() => { const m = $('segMethod').value; clearSegmentationForNewData(); selectSegMethod(m); window._oldStack = stack; });
    await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movieBytes });
    await page.waitForFunction(() => stack !== window._oldStack && stack?.n === 24 && stack.w === 33 && !$('runBtn').disabled);   // the previous movie looks the same
  };
  const freshLive = async () => { await reloadMovie(); await tickApply(true); await waitShown(0); await waitIdle(); };
  const fire = (id, value, ev = 'change') => page.evaluate(({ id, value, ev }) => { $(id).value = value; $(id).dispatchEvent(new Event(ev)); }, { id, value, ev });
  const info = () => page.evaluate(() => segLiveInfo());
  const line2 = () => page.evaluate(() => segModelInfoText().split('\n')[1] || '');
  const scrub = f => page.evaluate(f => showFrame(f), f);
  const waitShown = f => page.waitForFunction(f => { const s = segLive.shown; return !!s && s.frame === f && !s.stale && !segLiveInfo().pending; }, f, { timeout: 60000 });
  const waitNotPending = () => page.waitForFunction(() => !segLiveInfo().pending, null, { timeout: 60000 });
  // Until the live path has nothing in flight or scheduled (no run, debounce timer or prefetch callback).
  const waitIdle = () => page.waitForFunction(() => segLiveInfo().busy === false, null, { timeout: 60000 });
  // A state wait that reports instead of throwing: → true when fn held within ms.
  const until = (fn, arg, ms = 10000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);
  const shownLabels = () => page.evaluate(() => Array.from(segLive.shown.labels));
  const coreLabels = (f, extra = {}) => page.evaluate(async ({ f, extra }) => {
    const img = (await stack.getFrames(f, f + 1))[0];
    const r = await segmentWithModelCore(segSelectedModel(), img, stack.w, stack.h, { pxnm: paramValue('pxnm'), useGpu: paramValue('useGpu'),
      fgThreshold: paramValue('segModelFgThreshold'), hMin: paramValue('segModelHMin'), ...extra });
    return { labels: Array.from(r.labels), path: r.info.path };
  }, { f, extra });
  const colourPx = () => page.evaluate(() => {
    const cv = $('raw'), d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - d[i + 1]) > 30 || Math.abs(d[i + 1] - d[i + 2]) > 30) n++;
    return n;
  });
  const cacheHas = f => page.evaluate(f => segLive.cache.map.has(segLiveKey(segSelectedModel(), f, paramValue('pxnm'), segLive.rev)), f);
  const dropCache = () => page.evaluate(() => segLiveCacheDrop(segLive.cache));
  const setBudget = v => page.evaluate(v => { _segLiveBudgetOverride = v === 'bytes' ? segLive.cache.bytes : v; }, v);
  const ENTRY = 8 * W * H + await page.evaluate(() => SEG_LIVE_ENTRY_OVERHEAD);

  await page.evaluate(() => {
    window.__getPoolCalls = 0;
    const orig = getPool; window.getPool = (...a) => { window.__getPoolCalls++; return orig(...a); };
    $('liveUpdate').checked = false; $('liveUpdate').dispatchEvent(new Event('change'));   // no detection boxes: the frame is pure grey
  });

  // ---- 2a. The Segmentation source control is gone (the source is automatic). ----
  const gone = await page.evaluate(() => ({ param: PARAMS.segSourceMode, el: $('segSource'), row: $('segSourceRow'), inCommon: [...SEG_ROWS_WATERSHED, ...SEG_ROWS_MODEL].includes('segSourceRow'), css: /segSourceRow/.test([...document.styleSheets].map(ss => [...ss.cssRules].map(r => r.cssText).join()).join()) }));
  record('the Segmentation source control is gone: no PARAMS entry, no select, no row, nothing in the row lists or the CSS',
    gone.param === undefined && gone.el === null && gone.row === null && !gone.inCommon && !gone.css, json(gone));

  // ---- 2b. No movie and no source image: the model run's refusal, no live mode, no network. ----
  const n0 = await page.evaluate(() => _segForwardCount);
  const ref1 = await after(async () => { await tickApply(true); return info(); });
  record('model selected, Apply ticked, nothing loaded: the existing "no image to segment" text, no live run, no network run',
    ref1.added.includes(TEXT.NOIMG) && !ref1.r.live && await page.evaluate(n => _segForwardCount === n, n0), json(ref1));
  await tickApply(false);

  // The movie.
  await page.setInputFiles('#file', { name: 'movie.tif', mimeType: 'image/tiff', buffer: movieBytes });
  await page.waitForFunction(() => stack?.n === 24 && stack.w === 33 && !$('runBtn').disabled);
  assert.equal(await page.evaluate(() => paramValue('pxnm')), natA.pxnm, 'the movie assumes Pixel size = fixture A native');
  await page.evaluate(() => { window.__fp = new Map(); window.__fpOf = a => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * (i % 97 + 1); return s; }; });
  await page.evaluate(async () => { for (let f = 0; f < stack.n; f++) __fp.set(__fpOf((await stack.getFrames(f, f + 1))[0]), f); });
  record('fixture: 24 distinct frames', await page.evaluate(() => __fp.size) === 24);

  // A live-streaming session is a live source too (the newest streamed frame; tests/livestream/test-live-stream-segmentation.mjs runs it
  // for real): with no frame in it yet, Apply starts live mode on the stream and runs nothing.
  const n4 = await page.evaluate(() => _segForwardCount);
  const ref4 = await after(async () => {
    await page.evaluate(() => { liveStreamState = { active: true, rawFrames: [], rawFrameBaseIdx: 0, frameOffset: 0, w: 33, h: 29 }; });
    await tickApply(true);
    const r = await info();
    await page.evaluate(() => { liveStreamState = null; });
    return r;
  });
  record('a live-streaming session is active: Apply starts live mode on the stream (no frame yet, so no run)',
    ref4.r.live === true && ref4.r.stream === true && await page.evaluate(n => _segForwardCount === n, n4), json(ref4));
  await tickApply(false);

  // ---- 2c. Live starts: commands, the live line, the source line, the status line, the mask on the raw panel. ----
  const st = await after(async () => { await tickApply(true); await waitShown(0); });
  const c = await cmds();
  record('start (Apply ticked with a model on a 24-frame movie, no control): one runnable command (Invert intensity and thresholds, selectSegMethod), and no selectSegSource command',
    c.at(-1) === `$('segModelInvert').checked=false; $('segModelFgThreshold').value=0; $('segModelHMin').value=0;\nselectSegMethod('model:${keyA}')` && !c.some(x => /selectSegSource/.test(x)), json(c.slice(-2)));
  record('start: the live line once, the source line, no per-frame info line and no committed mask',
    st.added.filter(s => LIVE_LINE.test(s)).length === 1 && await page.evaluate(() => segSourceText()) === TEXT.SRCINFO
    && !st.added.some(s => s.startsWith('Segmentation model Tiny A 1.0.0:') || s.startsWith('Segmented image:'))
    && await page.evaluate(() => segmentedImageLabels === null && !rawSegView && $('rawTitle').textContent === 'Raw frame'), json(st.added));
  const s0 = await line2(), i0 = await info();
  record('status line 2: Live: frame 1/24 · <k> of <m> segmented cells kept · CPU workers <ms> ms · cell splitting <ms> ms · cached <c> frames (<MB> MB)',
    STATUS.test(s0) && s0.startsWith('Live: frame 1/24 ') && s0.includes(' CPU workers ') && i0.live && i0.shown.frame === 0 && !i0.shown.stale, json({ s0, i0 }));
  record('the mask is drawn over the frame on the raw panel', await colourPx() > 20, String(await colourPx()));
  const term = await page.evaluate(() => runTerminalStatement('segLiveInfo()'));
  record('terminal: segLiveInfo() answers {live, frame, cachedFrames, bytes, budget, seq, rev, shown}',
    term.live === true && term.frame === 0 && term.cachedFrames >= 1 && term.bytes >= ENTRY && term.budget > 0 && Number.isInteger(term.seq) && Number.isInteger(term.rev)
    && term.shown.frame === 0 && term.shown.cells === cells(await shownLabels()) && term.shown.stale === false, json(term));
  const bad = await after(() => page.evaluate(() => { const seq = segLive.seq; selectSegSource('frame'); selectSegSource('bogus'); return [segLiveInfo().live, segLive.seq === seq]; }));
  record('selectSegSource(...) (a recalled command of an earlier build) only logs that the source is automatic now, once per call; live mode and the state stay',
    bad.added.length === 2 && bad.added.every(s => s.startsWith('Segmentation source: selectSegSource(') && s.includes('does nothing in this build')) && bad.r[0] === true && bad.r[1] === true, json(bad));

  // The mask only over the frame showFrame() drew: another frame drawn without the slider (a Run or calibration
  // preview) shows none, showFrame() brings it back, a Contrast redraw keeps it; a plot on the panel shows none.
  await page.evaluate(async () => { const img = (await stack.getFrames(5, 6))[0]; drawRaw(img, stack.w, stack.h, null, null); });
  const pxOther = await colourPx();
  await scrub(0); const pxBack0 = await colourPx();
  await page.evaluate(() => redrawRawContrast()); const pxContrast = await colourPx();
  record('a frame drawn without showFrame() (Run or calibration preview) shows no live mask; showFrame() brings it back; a Contrast redraw keeps it',
    pxOther === 0 && pxBack0 > 20 && pxContrast === pxBack0, json({ pxOther, pxBack0, pxContrast }));
  const offscreen = () => page.evaluate(() => {
    const cv = document.createElement('canvas'); cv.width = 200; cv.height = 200; const ctx = cv.getContext('2d');
    drawSegLiveOverlay(ctx, 200, 200);
    const d = ctx.getImageData(0, 0, 200, 200).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
    return n;
  });
  const ovFrame = await offscreen();
  await page.evaluate(() => { computeHist('test', [1, 2, 3, 4], 'px'); drawHistogram(); });
  const ovPlot = await offscreen(), plotState = await page.evaluate(() => [rawIsPlot, rawShownFrame]);
  record('a plot on the raw panel: the live overlay draws nothing (it does over the frame)', ovFrame > 0 && ovPlot === 0 && plotState[0] === true && plotState[1] === null,
    json({ ovFrame, ovPlot, plotState }));
  await scrub(0);
  // ---- 2d. Bit identity (requirement d): live labels = one-shot single-image path = a direct core call. ----
  const oneShot = async (name, f) => {
    await page.evaluate(() => { window.__prevMask = segmentedImageLabels; });
    await page.setInputFiles('#segSourceFile', { name, mimeType: 'image/tiff', buffer: frameTiff(f) });
    await page.waitForFunction(n => segSourceImage?.name === n && !segPending && segmentedImageLabels && segmentedImageLabels !== window.__prevMask
      && segmentedImageLabels.source === 'model', name, { timeout: 60000 });
    return page.evaluate(() => ({ labels: Array.from(segmentedImageLabels.arr), lastRun: segSelectedModel().lastRun }));
  };
  const bitIdentity = async tag => {
    const live = {}, core = {}, one = {}, livePath = {};
    for (const f of [0, 11, 23]) { await scrub(f); await waitShown(f); live[f] = await shownLabels(); livePath[f] = await page.evaluate(() => segLive.shown.path); }
    for (const f of [0, 11, 23]) core[f] = await coreLabels(f);
    const back = await after(async () => { for (const f of [0, 11, 23]) one[f] = await oneShot(`${tag}-frame${f}.tif`, f); });
    return { live, core, one, livePath, back };
  };
  const cpu = await bitIdentity('cpu');
  for (const f of [0, 11, 23]) {
    const d1 = firstDiff(cpu.live[f], cpu.one[f].labels), d2 = firstDiff(cpu.live[f], cpu.core[f].labels);
    record(`bit identity CPU, frame ${f + 1}: live labels = Load source image of the frame (one-shot) = segmentWithModelCore() (${cells(cpu.live[f])} cells)`,
      !d1 && !d2 && cpu.livePath[f] === 'cpu-workers' && cpu.core[f].path === 'cpu-workers', json({ oneShot: d1, core: d2, live: cpu.livePath[f], core: cpu.core[f].path }));
  }
  record('the test frames have cells (the identity is not of empty masks)', [0, 11, 23].every(f => cells(cpu.live[f]) > 0), json([0, 11, 23].map(f => cells(cpu.live[f]))));
  const srcNow = await page.evaluate(() => [segLiveInfo().live, segLiveInfo().shown, segSourceImage && segSourceImage.name]);
  record('Load source image while live mode is on: live mode ends with one info line, the model segments that image once (rule 2)',
    cpu.back.added.filter(s => s === TEXT.BACK_SRC).length === 1 && srcNow[0] === false && srcNow[1] === null && srcNow[2] === 'cpu-frame23.tif', json({ srcNow, added: cpu.back.added.filter(s => s.startsWith('Segmentation:')) }));

  // GPU rows (the gpu lock is taken by whoever runs this test).
  const gpu = await checkGpu(page);
  if (!gpu.available) skip('bit identity GPU (frames 1, 12, 24)', await page.evaluate(() => navigator.gpu ? 'no WebGPU adapter or device' : 'navigator.gpu is undefined'));
  else {
    await page.evaluate(() => { $('useGpu').checked = true; $('useGpu').dispatchEvent(new Event('change')); segLiveCacheDrop(segLive.cache); });
    await reloadMovie(); await tickApply(true); await scrub(23); await waitShown(23);
    const gpuName = await page.evaluate(async () => gpuAdapterLabel(await getGpuEngine())), gpuStatus = await line2();
    record('the live status line names the GPU adapter ("GPU (vendor architecture)"; plain "GPU" when the browser exposes neither)',
      gpuStatus.includes(gpuName ? ` · GPU (${gpuName}) ` : ' · GPU ') && /\d+ ms/.test(gpuStatus), json({ gpuName, gpuStatus }));
    const g = await bitIdentity('gpu');
    if (![0, 11, 23].every(f => g.livePath[f] === 'gpu')) skip('bit identity GPU (frames 1, 12, 24)', `the GPU path was not taken (paths ${json(g.livePath)}; the model's GPU self-test or limits refused it)`);
    else for (const f of [0, 11, 23]) {
      const d1 = firstDiff(g.live[f], g.one[f].labels), d2 = firstDiff(g.live[f], g.core[f].labels);
      record(`bit identity GPU, frame ${f + 1}: live labels = one-shot = segmentWithModelCore() (${cells(g.live[f])} cells)`,
        !d1 && !d2 && g.core[f].path === 'gpu' && / GPU(?: \([^)]+\))? \d+ ms/.test(g.one[f].lastRun), json({ oneShot: d1, core: d2, core: g.core[f].path, lastRun: g.one[f].lastRun }));
    }
    await page.evaluate(() => { $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change')); });
  }

  // Live mode again on a fresh movie, started with a plot on the raw panel; the cache keeps no GPU maps for the CPU rows below.
  await reloadMovie();
  await page.evaluate(() => { $('scrub').value = 23; computeHist('test', [1, 2, 3, 4], 'px'); drawHistogram(); });
  const back2 = await after(async () => { await tickApply(true); await waitShown(23); });
  record('Apply ticked with a plot on the raw panel starts live mode (the live line once)', back2.added.filter(s => LIVE_LINE.test(s)).length === 1 && (await info()).live, json(back2.added));
  const keepPlot = await page.evaluate(() => ({ plot: rawIsPlot, title: $('rawTitle').textContent, cached: segLive.cache.map.has(segLiveKey(segSelectedModel(), 23, paramValue('pxnm'), segLive.rev)) }));
  await scrub(23);
  const pxAfterScrub = await colourPx();
  record('starting live mode with a plot on the raw panel leaves the plot, computes the slider frame; the mask appears once showFrame() draws the frame',
    keepPlot.plot === true && keepPlot.title === 'Histogram: test' && keepPlot.cached && pxAfterScrub > 20, json({ keepPlot, pxAfterScrub }));

  // ---- 2e. Thresholds from the cache: no network run, equal to a fresh run at the new value. ----
  await scrub(5); await waitShown(5); await waitIdle();
  const base5 = await shownLabels();
  for (const [id, v, what] of [['segModelFgThreshold', '0.6', 'Foreground threshold 0.6'], ['segModelHMin', '0.05', 'Seed dynamics 0.05']]) {
    const nA = await page.evaluate(() => _segForwardCount);
    await fire(id, v);
    await page.waitForFunction(({ id, v }) => segLive.shown && segLive.shown.frame === 5 && !segLive.shown.stale && segLive.shown[id === 'segModelHMin' ? 'hV' : 'fgV'] === +v, { id, v });
    const nB = await page.evaluate(() => _segForwardCount), got = await shownLabels(), fresh = await coreLabels(5);
    const d = firstDiff(got, fresh.labels);
    record(`${what} from the cached maps: no network run, labels = a fresh network run at the new value (the mask ${firstDiff(got, base5) ? 'changed' : 'did not change'})`,
      nB === nA && !d, json({ ran: nB - nA, diff: d }));
  }
  await fire('segModelFgThreshold', ''); await fire('segModelHMin', '');
  await page.waitForFunction(() => segLive.shown && segLive.shown.fgV === 0 && segLive.shown.hV === 0 && !segLive.shown.stale);

  // ---- 2f. Scrubbing back to a cached frame adds no network run (prefetch held off by a full budget). ----
  await waitIdle();
  const has7 = await cacheHas(7);
  await setBudget('bytes');
  const nC = await page.evaluate(() => _segForwardCount);
  await scrub(7); await waitShown(7); await scrub(5); await waitShown(5);
  record('scrubbing to cached frames 8 and back to 6: no network run', has7 && await page.evaluate(n => _segForwardCount === n, nC), json({ has7, ran: await page.evaluate(n => _segForwardCount - n, nC) }));
  await setBudget(null);

  // ---- 2g. Prefetch fills the neighbours on idle; a prefetched frame equals the same frame computed on demand. ----
  await dropCache();
  // The distance-watershed runs in the post-processing worker (segPostRun()), so its jobs are counted at the dispatch.
  await page.evaluate(() => { window.__origDispatch = dispatchSegWorker; window.__nPost = 0; window.dispatchSegWorker = (wk, payload, tr) => { if (payload.segPost) __nPost++; return __origDispatch(wk, payload, tr); }; });
  await scrub(12); await waitShown(12); await waitIdle();
  const nPost = await page.evaluate(() => { window.dispatchSegWorker = __origDispatch; return __nPost; });
  const filled = [];
  for (let f = 6; f <= 18; f++) filled.push(await cacheHas(f));
  record('prefetch: frames 9–17 (±4 around 13) are cached after idle, 7 and 19 are not',
    filled.slice(2, 11).every(Boolean) && !filled[1] && !filled[11], json(filled));
  const pmaps = await page.evaluate(async () => {
    const e = segLive.cache.map.get(segLiveKey(segSelectedModel(), 13, paramValue('pxnm'), segLive.rev)), img = (await stack.getFrames(13, 14))[0];
    const r = await segmentWithModelCore(segSelectedModel(), img, stack.w, stack.h, { pxnm: paramValue('pxnm'), useGpu: paramValue('useGpu') });
    return { fg: e.fg.every((v, i) => v === r.maps.fg[i]), dist: e.dist.every((v, i) => v === r.maps.dist[i]), ood: e.ood.score === r.ood.score };
  });
  record('prefetch runs no post-processing (one watershed: the shown frame\'s); a prefetched entry\'s maps equal an on-demand run\'s',
    nPost === 1 && pmaps.fg && pmaps.dist && pmaps.ood, json({ nPost, pmaps }));
  await scrub(14); await waitShown(14); await waitIdle();   // its own prefetch (frames 17, 18) ends before the count below
  const pre14 = await shownLabels();
  await page.evaluate(() => segLiveCacheDrop(segLive.cache, e => e.frame === 14));
  await setBudget('bytes');
  const nD = await page.evaluate(() => _segForwardCount);
  await scrub(13); await waitShown(13); await scrub(14); await waitShown(14);
  const dem14 = await shownLabels(), ranD = await page.evaluate(n => _segForwardCount - n, nD);
  record('a frame computed as prefetch equals the same frame computed on demand', ranD === 1 && !firstDiff(pre14, dem14), json({ ranD, diff: firstDiff(pre14, dem14) }));
  await setBudget(null);

  // ---- 2h. Rapid scrubbing over uncached frames: one network run (the last frame's) plus prefetch; never a wrong mask. ----
  await dropCache(); await waitIdle();
  await page.evaluate(() => {
    window.__calls = []; window.__viol = []; window.__samp = true;
    window.__origCore = segmentWithModelCore;
    window.segmentWithModelCore = (m, img, w, h, o) => { if (!o.maps) __calls.push(__fp.get(__fpOf(img))); return __origCore(m, img, w, h, o); };
    const tickS = () => {
      const s = segLive.shown;
      if (s && !s.stale) {
        if (s.srcFrame !== s.frame) __viol.push('not stale but another frame\'s mask');
        const shownF = rawPixelData ? __fp.get(__fpOf(rawPixelData.arr)) : undefined;
        if (s.frame === rawShownFrame && shownF !== s.frame) __viol.push(`mask of ${s.frame} over frame ${shownF}`);
      }
      if (__samp) requestAnimationFrame(tickS);
    };
    requestAnimationFrame(tickS);
  });
  await page.evaluate(async () => { for (let f = 2; f <= 10; f++) { $('scrub').value = f; await showFrame(f); } });   // each step once its frame is drawn: far inside the debounce
  await waitShown(10); await waitIdle();
  const rapid = await page.evaluate(() => { __samp = false; window.segmentWithModelCore = __origCore; return { calls: __calls, viol: __viol.slice(0, 5), nViol: __viol.length }; });
  record('rapid scrub over frames 3–11: the first network run is frame 11\'s, once; the rest are its prefetch neighbours (7–15)',
    rapid.calls[0] === 10 && rapid.calls.filter(f => f === 10).length === 1 && rapid.calls.every(f => f >= 6 && f <= 14) && rapid.calls.length <= 9, json(rapid));
  record('rapid scrub: a mask shown as current always belongs to the frame on the raw panel', rapid.nViol === 0, json(rapid));

  // ---- 2i. An evicted frame recomputed equals its first labels; the budget is never exceeded. ----
  await dropCache(); await setBudget(2 * ENTRY);
  await scrub(3); await waitShown(3); const first3 = await shownLabels(); await waitIdle();
  await scrub(20); await waitShown(20); await waitIdle();
  const evicted = !(await cacheHas(3)), within = await page.evaluate(() => segLive.cache.bytes <= _segLiveBudgetOverride && segLive.cache.map.size <= 2);
  await scrub(3); await waitShown(3);
  const again3 = await shownLabels();
  record('eviction: frame 4 left a two-entry budget, its recomputed labels equal its first labels, the budget held',
    evicted && within && !firstDiff(first3, again3) && await page.evaluate(() => segLive.cache.bytes <= _segLiveBudgetOverride), json({ evicted, within, diff: firstDiff(first3, again3) }));
  await setBudget(null);

  // ---- 2j. A stale mask while the frame computes: marked in the status line, replaced by the frame's own. ----
  await page.evaluate(() => {
    window.__origCore = segmentWithModelCore; let release; window.__gate = new Promise(r => { release = r; }); window.__release = release;
    window.segmentWithModelCore = async (m, img, w, h, o) => { if (!o.maps) await __gate; return __origCore(m, img, w, h, o); };
  });
  await scrub(5);
  await page.waitForFunction(() => segLive.shown && segLive.shown.frame === 5 && segLive.shown.stale);
  const stale = { st: await line2(), i: await info(), px: await colourPx() };
  await page.evaluate(() => __release());
  await waitShown(5);
  const fresh5 = await line2();
  await page.evaluate(() => { window.segmentWithModelCore = __origCore; });
  record('stale mask: frame 4\'s mask shown for frame 6 while it computes, status "· computing…" and "· showing frame 4\'s mask"',
    stale.i.shown.stale && stale.i.shown.srcFrame === 3 && stale.st.includes(' · computing…') && stale.st.includes(" · showing frame 4's mask") && stale.px > 20, json(stale));
  record('the frame\'s own mask replaces it and the status line drops both notes', STATUS.test(fresh5) && fresh5.startsWith('Live: frame 6/24 '), fresh5);

  // ---- 2k. A failure is logged once per distinct message; live mode stays on. ----
  await waitIdle(); await dropCache();
  await page.evaluate(() => {
    window.__origCore = segmentWithModelCore;
    window.segmentWithModelCore = async (m, img, w, h, o) => { if (!o.maps) throw new Error('test failure'); return __origCore(m, img, w, h, o); };
  });
  const fl = await after(async () => { await scrub(15); await waitNotPending(); await scrub(16); await waitNotPending(); return info(); });
  await page.evaluate(() => { window.segmentWithModelCore = __origCore; });
  record('failure: "!!! Segmentation model failed: test failure" once over two frames, live mode stays on',
    fl.added.filter(s => s === '!!! Segmentation model failed: test failure').length === 1 && fl.r.live, json(fl));
  await scrub(17); await waitShown(17);
  record('after a failure the next frame is segmented', (await info()).shown.frame === 17);

  // ---- 2k2. A run stopped by another action (a new session epoch, as Localize or drift start one) while its
  // request is still current is run again; a stop that repeats ends after one retry. ----
  await waitIdle(); await dropCache();
  await page.evaluate(() => {
    window.__origCore = segmentWithModelCore; window.__nGate = 0;
    let release; window.__gate = new Promise(r => { release = r; }); window.__release = release;
    window.segmentWithModelCore = async (m, img, w, h, o) => { if (!o.maps) { __nGate++; await __gate; } return __origCore(m, img, w, h, o); };
  });
  await scrub(19);
  await until(() => __nGate >= 1);
  await page.evaluate(() => { newEpoch(); __release(); });
  const reDemand = await until(() => segLive.shown && segLive.shown.frame === 19 && !segLive.shown.stale && !segLiveInfo().pending);
  const stRe = await line2();
  await page.evaluate(() => { window.segmentWithModelCore = __origCore; });
  record('a demand run stopped by a new session epoch is run again: the frame gets its own mask, "computing…" ends',
    reDemand && !stRe.includes('computing'), json({ reDemand, stRe, info: await info() }));
  await waitIdle(); await dropCache();
  await page.evaluate(() => {
    window.__nPre = 0; let release; window.__gate = new Promise(r => { release = r; }); window.__release = release;
    window.segmentWithModelCore = async (m, img, w, h, o) => { if (!o.maps && ++__nPre === 2) await __gate; return __origCore(m, img, w, h, o); };   // holds the first prefetch run
  });
  await scrub(18); await waitShown(18);   // another frame than the one shown, so a demand run starts
  const held = await until(() => __nPre >= 2);
  await page.evaluate(() => { newEpoch(); __release(); });
  await until(() => segLiveInfo().busy === false, null, 30000);
  const reFilled = [];
  for (let f = 14; f <= 22; f++) reFilled.push(await cacheHas(f));
  await page.evaluate(() => { window.segmentWithModelCore = __origCore; });
  record('a prefetch run stopped by a new session epoch: the chain goes on and caches frames 15–23', held && reFilled.every(Boolean), json({ held, reFilled }));
  await waitIdle(); await dropCache();
  await page.evaluate(() => { window.__nStop = 0; window.segmentWithModelCore = async (m, img, w, h, o) => { if (!o.maps) { __nStop++; newEpoch(); } return __origCore(m, img, w, h, o); }; });
  await scrub(9);
  const gaveUp = await until(() => !segLiveInfo().pending && segLiveInfo().busy === false);
  const stStop = await line2(), nStop = await page.evaluate(() => __nStop);
  await page.evaluate(() => { window.segmentWithModelCore = __origCore; });
  record('a stop that repeats: one retry, then the frame waits for the next request ("computing…" ends, no loop)',
    gaveUp && nStop === 2 && !stStop.includes('computing'), json({ gaveUp, nStop, stStop }));
  await scrub(10); await waitShown(10);
  record('the next request segments the frame again', (await info()).shown.frame === 10);
  await scrub(17); await waitShown(17); await waitIdle();   // back to the frame the groups below start from

  // ---- 2l. Out of range: the core's line once per live key plus the note once; every flagged frame in the status. ----
  const bOod = variant('Tiny OOD', m => { m.ood.threshold = 1e-9; });
  const o1 = await after(async () => { await page.evaluate(async b => { await loadSegModel(__mk('tiny-ood.safetensors', b)); }, bOod); await waitShown(17); await waitIdle(); });
  const so1 = await line2();
  const o2 = await after(async () => { await scrub(18); await waitShown(18); await scrub(23); await waitShown(23); });
  const so2 = await line2();
  record('OOD: the !!! line once and the note once for the live key (frames and their prefetch)',
    o1.added.filter(s => s.startsWith(TEXT.OOD)).length === 1 && o1.added.filter(s => s === TEXT.NOTE).length === 1 && o1.added.indexOf(TEXT.NOTE) === o1.added.findIndex(s => s.startsWith(TEXT.OOD)) + 1, json(o1.added));
  record('OOD: later flagged frames add no line; the status line flags each shown frame',
    !o2.added.some(s => s.startsWith(TEXT.OOD) || s === TEXT.NOTE) && so1.endsWith(' · out of range — see log') && so2.endsWith(' · out of range — see log'), json({ so1, so2, added: o2.added }));
  const o3 = await after(async () => {
    await fire('pxnm', '110');
    await page.waitForFunction(() => segLive.shown && !segLive.shown.stale && segLive.shown.key === segLiveKey(segSelectedModel(), 23, 110, segLive.rev));
  });
  record('OOD: a new live key (Pixel size 110 nm) logs the line and the note again, once',
    o3.added.filter(s => s.startsWith(TEXT.OOD)).length === 1 && o3.added.filter(s => s === TEXT.NOTE).length === 1, json(o3.added));
  await fire('pxnm', '100');
  const oodKey = await page.evaluate(() => segSelectedModel().key);

  // ---- 2m. Model eviction drops the evicted model's entries. ----
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await waitShown(23); await waitIdle();
  const beforeEv = await page.evaluate(k => [...segLive.cache.map.values()].filter(e => e.modelKey === k).length, oodKey);
  for (const n of ['V1', 'V2', 'V3']) { await page.evaluate(async ({ b, n }) => { await loadSegModel(__mk(n + '.safetensors', b)); }, { b: variant(n), n }); await waitIdle(); }
  const ev = await page.evaluate(({ k, a }) => ({ loaded: segModels.has(k), ood: [...segLive.cache.map.values()].filter(e => e.modelKey === k).length,
    a: [...segLive.cache.map.values()].filter(e => e.modelKey === a).length, bytes: segLive.cache.bytes, sum: [...segLive.cache.map.values()].reduce((s, e) => s + e.bytes, 0) }), { k: oodKey, a: keyA });
  record('eviction of a model drops its cached frames and keeps the others', beforeEv > 0 && !ev.loaded && ev.ood === 0 && ev.a > 0 && ev.bytes === ev.sum, json({ beforeEv, ev }));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA);
  await waitShown(23); await waitIdle();

  // ---- 2n. Opacity repaints the mask; the Mem readout counts the cache. ----
  const pxOn = await colourPx();
  await fire('segOpacity', '0', 'input'); const pxOff = await colourPx();
  await fire('segOpacity', '50', 'input'); const pxBack = await colourPx();
  record('Segmentation opacity repaints the live mask (0 % hides it)', pxOn > 20 && pxOff === 0 && pxBack === pxOn, json({ pxOn, pxOff, pxBack }));
  const mem = await page.evaluate(() => { updateMemReadout(); return { title: $('memReadout').title, bytes: segLive.cache.bytes, fmt: fmtBytes(segLive.cache.bytes) }; });
  record('Mem readout: the estimate includes the live cache', mem.bytes > 0 && mem.title.includes(`~${mem.fmt} (live segmentation cache)`), json(mem));

  // ---- 2n2. Min./Max. cell area: the live mask shows what Track tracks; a limits change repaints and recounts from the
  // label areas held (no network, no new labels), and the cells shown are the cells linkTracksPerCell() keeps. ----
  await waitShown(23); await waitIdle();
  const gate = await page.evaluate(async () => {
    const s = segLive.shown, labels = s.labels, w = s.w, h = s.h;
    const areas = new Map(), first = new Map();
    for (let i = 0; i < labels.length; i++) { const v = labels[i]; if (v > 0) { areas.set(v, (areas.get(v) || 0) + 1); if (!first.has(v)) first.set(v, i); } }
    const sorted = [...areas.values()].sort((a, b) => a - b), mid = sorted[sorted.length >> 1];
    const nets0 = _segForwardCount, status = () => segModelInfoText().split('\n')[1];
    const set = (lo, hi) => { $('segAreaMin').value = lo; $('segAreaMax').value = hi; $('segAreaMax').dispatchEvent(new Event('change')); };
    const overlayPx = () => { const cv = document.createElement('canvas'); cv.width = 200; cv.height = 200; const ctx = cv.getContext('2d'); drawSegLiveOverlay(ctx, 200, 200);
      const d = ctx.getImageData(0, 0, 200, 200).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; };
    // One loc in every cell; the ids that linkTracksPerCell() keeps are the tracked ones.
    const locs = [...first].map(([id, i]) => ({ x: i % w, y: Math.floor(i / w), frame: 0, id }));
    const cfg = { sptSearchRange: 800, sptMemory: 0 };
    const tracked = async (lo, hi) => new Set((await linkTracksPerCell(locs, 100, cfg, { arr: labels, w, h }, lo, hi)).filter(L => L.cell_id > 0).map(L => L.cell_id));
    const out = { nCells: areas.size, sorted, mid, rows: [] };
    for (const [lo, hi] of [[0, ''], [mid, ''], [0, mid], [mid, mid], [sorted.at(-1) + 1, ''], [mid + 1, mid], [sorted[0], sorted[0]]]) {
      set(lo, hi);
      const g = segAreaGate(), want = [...areas].filter(([, a]) => segAreaPasses(a, g.lo, g.hi)).map(([id]) => id).sort((a, b) => a - b);
      const shown = [...segLiveShownIds(s)].sort((a, b) => a - b), trk = [...await tracked(g.lo, g.hi)].sort((a, b) => a - b);
      out.rows.push({ lo, hi, want, shown, trk, text: status(), px: overlayPx(), sameLabels: segLive.shown.labels === labels, sameShown: segLive.shown === s });
    }
    out.nets = _segForwardCount - nets0;
    set(0, '');
    return out;
  });
  const gateOk = gate.rows.every(r => json(r.shown) === json(r.want) && json(r.trk) === json(r.want) && r.sameLabels && r.sameShown
    && r.text.includes(` · ${r.want.length} of ${gate.nCells} segmented cells kept · `));
  record('Min./Max. cell area: the live cells shown = the cells linkTracksPerCell() keeps = those inside the inclusive limits (7 limit pairs); the status line counts them',
    gate.nCells > 2 && gateOk && gate.rows[0].want.length === gate.nCells && gate.rows[4].want.length === 0 && gate.rows[5].want.length === 0, json(gate));
  record('Min./Max. cell area: the overlay has pixels when cells pass and none when none do; a limits change runs no network and keeps the labels',
    gate.rows[0].px > 20 && gate.rows[4].px === 0 && gate.rows[5].px === 0 && gate.rows[1].px < gate.rows[0].px + 1 && gate.nets === 0, json({ px: gate.rows.map(r => r.px), nets: gate.nets }));
  record('Min./Max. cell area: the default Min. of 50 px hides a cell under 50 px (tooltip says so)', await page.evaluate(() => PARAMS.segAreaMin.default === 50 && /hidden and not tracked/.test($('segAreaMinRow').title)
    && /default of 50/.test($('segAreaMinRow').title)));

  // ---- 2n3. Invert intensity: the setting is in the cache key, so a flip drops the old mask (another polarity is never
  // "nearby"), computes the frame again, and flipping back is a cache hit with the first labels. ----
  await scrub(23); await waitShown(23); await waitIdle();
  const base23 = await shownLabels();
  await page.evaluate(() => {
    window.__origCore = segmentWithModelCore; window.__calls = [];
    window.segmentWithModelCore = (m, img, w, h, o) => { if (!o.maps) __calls.push({ f: __fp.get(__fpOf(img)), inv: !!o.invert }); return __origCore(m, img, w, h, o); };
  });
  const flip = on => page.evaluate(on => { $('segModelInvert').checked = on; $('segModelInvert').dispatchEvent(new Event('change')); return segLiveInfo().shown; }, on);
  const afterOn = await flip(true);                                // synchronously: the old polarity's mask is gone
  await waitShown(23);
  const inv23 = await shownLabels(), coreInv = await coreLabels(23, { invert: true }), callsOn = await page.evaluate(() => __calls.slice());
  record('Invert intensity ticked: the old mask is dropped at once, frame 24 is computed with invert, its labels = a core run with invert true',
    afterOn === null && callsOn.some(c => c.f === 23 && c.inv === true) && !firstDiff(inv23, coreInv.labels), json({ afterOn, callsOn, diff: firstDiff(inv23, coreInv.labels) }));
  const hasBoth = await page.evaluate(() => { const m = segSelectedModel(), px = paramValue('pxnm'), r = segLive.rev;
    return [segLive.cache.map.has(segLiveKey(m, 23, px, r, false)), segLive.cache.map.has(segLiveKey(m, 23, px, r, true))]; });
  await waitIdle();
  await page.evaluate(() => { __calls.length = 0; });
  const afterOff = await flip(false);
  await waitShown(23);
  const back23 = await shownLabels(), callsOff = await page.evaluate(() => __calls.slice());
  await page.evaluate(() => { window.segmentWithModelCore = __origCore; });
  record('Invert intensity unticked: both polarities of the frame are cached, flipping back is a cache hit (no run for frame 24) with the first labels bit for bit',
    json(hasBoth) === '[true,true]' && !callsOff.some(c => c.f === 23) && !firstDiff(back23, base23), json({ hasBoth, callsOff, afterOff, diff: firstDiff(back23, base23) }));
  record('the setting is off again and the live mask is the original', await page.evaluate(() => !$('segModelInvert').checked && segLive.shown.key === segLiveKey(segSelectedModel(), 23, paramValue('pxnm'), segLive.rev, false)));
  await waitIdle();

  // ---- 2o. A loaded mask ends live mode; any control change starts it again over the mask; a source image replaces it. ----
  const mk = await after(async () => {
    await page.setInputFiles('#segFile', { name: 'mask.tif', mimeType: 'image/tiff', buffer: maskTiff });
    await page.waitForFunction(() => segmentedImageLabels?.source === 'imported' && !segPending);
    return (await info()).live;
  });
  record('Load segm. image while live mode is on: live mode ends with one info line, the mask is committed', mk.added.filter(s => s === TEXT.BACK_MASK).length === 1 && mk.r === false, json(mk));
  await fire('segModelFgThreshold', ''); await waitShown(23);
  record('a model control change starts live mode again over the imported mask (it stays committed)', await page.evaluate(() => segLiveInfo().live && segmentedImageLabels.source === 'imported'));
  const rep2 = await after(async () => {
    await page.setInputFiles('#segSourceFile', { name: 'one.tif', mimeType: 'image/tiff', buffer: frameTiff(23) });
    await page.waitForFunction(() => segSourceImage?.name === 'one.tif' && !segPending && segmentedImageLabels?.source === 'model', null, { timeout: 60000 });
    return page.evaluate(() => ({ live: segLiveInfo().live, shown: segLiveInfo().shown, labels: segmentedImageLabels.source }));
  });
  record('a source image loaded over live mode and an imported mask: one info line, live off, the one-shot model mask replaces the imported one',
    rep2.added.filter(s => s === TEXT.BACK_SRC).length === 1 && !rep2.r.live && rep2.r.shown === null && rep2.r.labels === 'model', json(rep2));
  // A one-shot run that has moved the progress bar when live mode becomes wanted (made unwanted for the test by overriding the rule):
  // live mode clears the bar and segPending.
  await freshLive(); await scrub(23); await waitShown(23); await waitIdle();
  await page.evaluate(() => {
    window.__origCore = segmentWithModelCore; let release; window.__gate = new Promise(r => { release = r; }); window.__release = release;
    window.segmentWithModelCore = async (m, img, w, h, o) => { if (!o.maps && o.onProgress) { o.onProgress(40); await __gate; } return __origCore(m, img, w, h, o); };
    window.__origWanted = segLiveWanted; window.segLiveWanted = () => false;
    _segBypassMapCache = true; runAutoSegmentation();
  });
  const barMoved = await until(() => parseFloat($('prog').style.width) === 40 && segPending);
  await page.evaluate(() => { window.segLiveWanted = __origWanted; runAutoSegmentation(); });
  const bar = await page.evaluate(() => ({ width: $('prog').style.width, segPending, live: segLiveInfo().live }));
  await page.evaluate(() => { __release(); window.segmentWithModelCore = __origCore; _segBypassMapCache = false; });
  record('live mode becoming wanted while a one-shot run has moved the progress bar clears the bar and segPending',
    barMoved && parseFloat(bar.width) === 0 && bar.segPending === false && bar.live === true, json({ barMoved, bar }));

  // ---- 2p. Apply unticked ends live mode; Watershed ends it quietly and commits its own mask, which live mode clears. ----
  await scrub(23); await waitShown(23);
  await tickApply(false);
  const offA = { i: await info(), px: await colourPx() };
  record('Apply segmentation unticked: live mode off, the mask cleared from the raw panel', !offA.i.live && offA.i.shown === null && offA.px === 0, json(offA));
  await tickApply(true); await waitShown(23);
  const ws = await after(async () => { await page.evaluate(() => selectSegMethod('watershed')); await page.waitForFunction(() => segmentedImageLabels?.source === 'watershed' && !segPending); return { i: await info() }; });
  record('Segmentation method Watershed: live mode ends without a refusal line, the Watershed commits its mask (Data projection)',
    !ws.added.some(x => x.startsWith('!!!')) && !ws.r.i.live && ws.r.i.shown === null, json(ws));
  await page.evaluate(k => selectSegMethod('model:' + k), keyA); await waitShown(23); await waitIdle();
  record('a model selected again: live mode starts and clears the Watershed\'s committed mask (an imported mask would stay)',
    await page.evaluate(() => segLiveInfo().live && segmentedImageLabels === null && !rawSegView && $('rawTitle').textContent === 'Raw frame'));

  // ---- 2q. Smoke check: the longest main-thread task during a 24-frame scrub sweep (120 ms per frame, every frame
  // computed). At 33×29 post-processing takes under 1 ms, so this cannot show a blocked page at real frame sizes. ----
  await dropCache();
  const perf = await page.evaluate(async () => {
    const tasks = [], po = new PerformanceObserver(l => { for (const e of l.getEntries()) tasks.push(e.duration); });
    po.observe({ type: 'longtask' });
    const gaps = []; let last = performance.now(), on = true;
    const raf = t => { gaps.push(t - last); last = t; if (on) requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
    for (let f = 0; f < 24; f++) { $('scrub').value = f; $('scrub').dispatchEvent(new Event('input')); await new Promise(r => setTimeout(r, 120)); }
    const t0 = performance.now();
    while ((segLiveInfo().pending || segLive.shown?.frame !== 23) && performance.now() - t0 < 30000) await new Promise(r => setTimeout(r, 25));
    on = false; po.disconnect();
    return { longestTaskMs: Math.round(Math.max(0, ...tasks)), longTasks: tasks.length, framesOver50ms: gaps.filter(g => g > 50).length,
      maxFrameGapMs: Math.round(Math.max(...gaps)), frames: gaps.length };
  });
  console.log(`  scrub sweep smoke check (24 frames, 120 ms each, fixture A 33×29, CPU workers): ${json(perf)}`);
  record('scrub sweep smoke check (33×29 frames): the longest main-thread task stays under 150 ms', perf.longestTaskMs < 150, json(perf));

  // ---- 2r. The detect/fit pool was never created by any of this. ----
  record('the detect/fit worker pool was never requested or created', await page.evaluate(() => window.__getPoolCalls === 0 && _pool === undefined),
    json(await page.evaluate(() => [window.__getPoolCalls, String(_pool)])));

  // ---- 2s. New data (rotation, crop, load) bumps the revision and clears the cache and the shown mask. ----
  const nd = async (what, action, restarts = false) => {
    if (!(await page.evaluate(() => $('applySegmentation').checked))) await tickApply(true);
    await page.waitForFunction(() => segLiveInfo().cachedFrames > 0 && segLive.shown);
    const r0 = (await info()).rev;
    await action();
    const i = await info();
    // A crop keeps Apply ticked and the segmentation runs again on the cropped frames (live restarts); the others end live mode.
    record(`${what}: revision +1, cache and shown mask cleared, live mode ${restarts ? 'restarts on the new frames' : 'off'}`, i.rev === r0 + 1 && i.cachedFrames === 0 && i.bytes === 0 && i.shown === null && i.live === restarts, json({ r0, i }));
  };
  await nd('rotation', () => page.evaluate(async () => { $('rotateMovie').value = '90'; await applyMovieRotation(); }));
  await page.evaluate(async () => { $('rotateMovie').value = '0'; await applyMovieRotation(); });
  await nd('crop', () => page.evaluate(() => applyCropToRaw(0, 0, 20, 20)), true);
  await nd('a new movie load', async () => {
    await page.setInputFiles('#file', { name: 'movie2.tif', mimeType: 'image/tiff', buffer: movieBytes });
    await page.waitForFunction(() => stack?.n === 24 && stack.w === 33 && !$('runBtn').disabled);
  });

  // ---- 2t. Arming a live-streaming session moves live mode to the stream: the movie's mask and cache go, one line, no run
  //          (last: the page stays in streaming state). ----
  await tickApply(true); await waitShown(0); await waitIdle();   // its prefetch has ended before the count
  const nArm = await page.evaluate(() => _segForwardCount);
  const arm = await after(() => page.evaluate(() => { startLiveStreamingSession();
    const i = segLiveInfo();
    return { on: segLive.on, shown: segLive.shown, src: segSourceText(), live: i.live, stream: i.stream, cached: i.cachedFrames, segPending }; }));
  const ARM_LINE = /^Segmentation: live — the newest streamed frame is segmented with Tiny A 1\.0\.0 as the chunks arrive \(a frame that a newer one overtakes is skipped; cache up to \d+ MB\)\.$/;
  record('arming a live-streaming session moves live mode to the stream: the movie\'s mask and cache are gone, the info line follows the session, one line, no run',
    arm.r.on === true && arm.r.shown === null && arm.r.live === true && arm.r.stream === true && arm.r.cached === 0 && arm.r.src === 'Segmenting: the newest streamed frame, live (no frames yet)'
    && arm.added.filter(s => ARM_LINE.test(s)).length === 1 && !arm.r.segPending && await page.evaluate(n => _segForwardCount === n, nArm), json(arm));
  const again = await after(() => page.evaluate(() => { runAutoSegmentation(); return segLiveInfo().live; }));
  record('during the session a model run keeps live mode on the stream', again.r === true, json(again));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-segmodel-live', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed, ${skips.length} skipped`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Live segmentation checks passed.');
