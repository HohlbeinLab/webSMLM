#!/usr/bin/env node
// Live per-frame segmentation (webSMLM.html, MODULE: segmodel and spt; spec §8.6): the per-frame map cache (key,
// byte-budgeted LRU, nearest entry, budget). The page is served over http so the segmentation workers exist.
// Log texts are read unwrapped from logHistory, never from the 80-column #logText.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const FILE_A = 'tiny-d2-bilinear-f16-1.0.0.safetensors';
const bA = b64(readFileSync(FIXTURES.A.model));

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));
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

  // ---- 5. Budget: min(cap, ¼ · max(0, B − R)); the cap is 512 MiB (64 MiB on a memory-constrained device). ----
  const bud = await page.evaluate(() => ({
    cap: SEG_LIVE_CACHE_MAX_BYTES, inf: segLiveCacheBudgetBytes(Infinity, 0), oneGB: segLiveCacheBudgetBytes(1, 0),
    infExp: Math.min(512 * 1048576, 0.25 * effectiveMemBudgetBytes(Infinity).bytes),   // unset budget: the heap-limit fallback (or Infinity)
    oneGBres: segLiveCacheBudgetBytes(1, 512 * 1048576), over: segLiveCacheBudgetBytes(1, 2 * 1073741824), big: segLiveCacheBudgetBytes(16, 0),
    constrained: isMemoryConstrainedDevice() }));
  record('budget: 512 MiB cap; ¼ of B − R below it; 0 when R ≥ B (on this desktop-sized page)',
    bud.cap === 512 * 1048576 && !bud.constrained && bud.inf === bud.infExp && bud.oneGB === 268435456
    && bud.oneGBres === 134217728 && bud.over === 0 && bud.big === bud.cap, json(bud));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-segmodel-live', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Live segmentation checks passed.');
