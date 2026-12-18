#!/usr/bin/env node
// Post-processing `flow-tracking` (webSMLM.html, MODULE: segmodel, segPostFlowTracking; spec §5.3 of
// docs/superpowers/specs/2026-12-11-segmodel-v3-design.md, which follows Cellpose 4.2.1.1 get_masks_torch). The pure
// function is sliced out of the page by the kit's bridge (loadApp, the allow-list APP_FUNCTIONS/APP_CONSTANTS), so this
// test also proves the registration. Analytic scenes (discs whose flow points at their centre, scaled by 5) and
// hand-built "walker" scenes where every end point is known, so each Cellpose sink rule is pinned by what it changes:
//   end points truncated (not rounded) . a sink needs H > minSinkCount (strictly) . regions grow over H > 2 only .
//   where two regions compete the seed with more end points wins, ties to the lower sink index
// plus the distance guard (sinkDistMin, hMin merging, and the merge bookkeeping on three-cell strips), the NaN guard, the edge rule, the area filter, determinism and
// the main-thread time on a 2048x2048 image. A last check runs the function inside the segmentation worker's own source.
// Usage: node tests/cpu/test-segmodel-flow-tracking.mjs
import assert from 'node:assert/strict';
import { loadApp } from '../../tools/segmodel/node/websmlm-bridge.mjs';
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const flow = loadApp().fns.segPostFlowTracking;
const OPT = { fgThreshold: 0.5, hMin: 0.05, minAreaPx: 20, iters: 200, minSinkCount: 10, sinkDistMin: 0.1 };
const PERF_LIMIT_MS = 12000;

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const check = (id, fn) => { try { const d = fn(); record(id, true, d); } catch (e) { record(id, false, e.message); } };

// Discs (cy, cx, r, id), first wins on overlap: fg 1, dist = 1 - d/r, flow = 5 x the unit vector at the disc centre.
function scene(w, h, discs) {
  const n = w * h, s = { w, h, fg: new Float32Array(n), dist: new Float32Array(n), fy: new Float32Array(n), fx: new Float32Array(n), truth: new Int32Array(n) };
  for (const [cy, cx, r, id] of discs)
    for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, Math.floor(cy + r)); y++)
      for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, Math.floor(cx + r)); x++) {
        const i = y * w + x, d = Math.hypot(y - cy, x - cx);
        if (d > r || s.truth[i]) continue;
        const m = d || 1;
        s.truth[i] = id; s.fg[i] = 1; s.dist[i] = 1 - d / r; s.fy[i] = -5 * (y - cy) / m; s.fx[i] = -5 * (x - cx) / m;
      }
  return s;
}
const run = (s, o = {}) => flow(s.fg, s.dist, s.fy, s.fx, s.w, s.h, { ...OPT, ...o });

// IoU of every truth id against the label that overlaps it most.
function ious(truth, lab) {
  const area = new Map(), inter = new Map(), tArea = new Map();
  for (let i = 0; i < lab.length; i++) {
    if (lab[i]) area.set(lab[i], (area.get(lab[i]) || 0) + 1);
    if (!truth[i]) continue;
    tArea.set(truth[i], (tArea.get(truth[i]) || 0) + 1);
    if (lab[i]) { const k = truth[i] + ':' + lab[i]; inter.set(k, (inter.get(k) || 0) + 1); }
  }
  const out = new Map();
  for (const [t, ta] of tArea) {
    let best = 0;
    for (const [k, v] of inter) { const [tt, l] = k.split(':').map(Number); if (tt === t) best = Math.max(best, v / (ta + area.get(l) - v)); }
    out.set(t, best);
  }
  return out;
}
const distinct = lab => new Set(lab.filter(v => v)).size;

// Isolated single-pixel walkers (3 px apart, x < 33): walker k's flow lands it on its group's target [ty, tx] in one step,
// where the zero flow around freezes it, so trunc(target) collects the group's count. Targets sit at x >= 40.
function walkers(groups, w = 64, h = 40) {
  const n = w * h, s = { w, h, fg: new Float32Array(n), dist: new Float32Array(n), fy: new Float32Array(n), fx: new Float32Array(n), idx: [] };
  let k = 0;
  for (const [ty, tx, count] of groups) {
    const g = [];
    for (let c = 0; c < count; c++, k++) {
      const y = 2 + 3 * (k % 13), x = 2 + 3 * Math.floor(k / 13), i = y * w + x;
      s.fg[i] = 1; s.dist[i] = 1; s.fy[i] = 5 * (ty - y); s.fx[i] = 5 * (tx - x); g.push(i);
    }
    s.idx.push(g);
  }
  return s;
}
const walkerOpts = { minAreaPx: 1 };
const labelsOf = (s, lab, g) => s.idx[g].map(i => lab[i]);
const same = a => a.every(v => v === a[0]);

// ---- analytic discs ----
check('a: two touching discs (r 10, centres 18 px apart) give 2 labels, each disc IoU >= 0.98', () => {
  const s = scene(60, 40, [[20, 14, 10, 1], [20, 32, 10, 2]]), lab = run(s), q = ious(s.truth, lab);
  assert.equal(lab.constructor, Int32Array); assert.equal(distinct(lab), 2);
  for (const [id, v] of q) assert.ok(v >= 0.98, `disc ${id} IoU ${v.toFixed(4)}`);
  return `IoU ${[...q.values()].map(v => v.toFixed(3)).join(', ')}`;
});
check('a2: a lone disc is one label covering it (IoU >= 0.98)', () => {
  const s = scene(40, 40, [[20, 20, 10, 1]]), lab = run(s);
  assert.equal(distinct(lab), 1); assert.ok(ious(s.truth, lab).get(1) >= 0.98);
});
check('b: a disc split into two sinks by a wrong flow field, with one distance ridge, merges (dynamics <= hMin)', () => {
  const s = scene(48, 48, [[20, 20, 14, 1]]);
  for (let y = 0; y < 48; y++) for (let x = 0; x < 48; x++) {       // left half flows to (20,13), right half to (20,27)
    const i = y * 48 + x; if (!s.truth[i]) continue;
    const ty = 20, tx = x < 20 ? 13 : 27, d = Math.hypot(y - ty, x - tx), m = d || 1;
    s.fy[i] = -5 * (y - ty) / m; s.fx[i] = -5 * (x - tx) / m;
  }
  assert.equal(distinct(run(s, { hMin: -1 })), 2, 'control: with merging off the wrong field really gives two cells');
  const lab = run(s); assert.equal(distinct(lab), 1); assert.ok(ious(s.truth, lab).get(1) >= 0.98);
});
check('b2: merging goes by dynamics: touching discs (cone peaks 1, saddle ~0.1) stay apart until hMin passes 0.8', () => {
  const s = scene(60, 40, [[20, 14, 10, 1], [20, 32, 10, 2]]);
  assert.equal(distinct(run(s, { hMin: 0.5 })), 2); assert.equal(distinct(run(s, { hMin: 0.95 })), 1);
});
// Cells of 11 px in a row (every pixel converging on the cell's middle pixel: sinks 1, 2, ... left to right). dist ramps from the
// cell's left-edge value up to its peak at the sink and down to its right-edge value, so the saddle of a neighbouring pair is the
// edge value they share. The merge order and every dynamics are set by the peaks and saddles.
function strip(peaks, saddles) {
  const cells = peaks.length, n = 11 * cells, s = { w: n, h: 1, fg: new Float32Array(n).fill(1), dist: new Float32Array(n), fy: new Float32Array(n), fx: new Float32Array(n) };
  peaks.forEach((peak, c) => {
    const left = c ? saddles[c - 1] : 0.2, right = c < cells - 1 ? saddles[c] : 0.2;
    for (let k = 0; k < 11; k++) {
      const e = k <= 5 ? left : right, t = k <= 5 ? k / 5 : (10 - k) / 5;
      s.dist[11 * c + k] = e + (peak - e) * t; s.fx[11 * c + k] = k < 5 ? 5 : k > 5 ? -5 : 0;
    }
  });
  return s;
}
const cellLabels = (peaks, saddles, o = {}) => { const lab = run(strip(peaks, saddles), { minAreaPx: 1, ...o }); return peaks.map((_, c) => lab[11 * c + 5]); };
check('b3: merge bookkeeping, A-B merge first and C joins through the carried (B,C) saddle (flat strip: one label)', () => {
  const peaks = [0.8, 0.8, 0.8], saddles = [0.78, 0.77];                 // dynamics A-B 0.02, B-C 0.03, both <= hMin 0.05
  assert.deepEqual(cellLabels(peaks, saddles, { hMin: -1 }), [1, 2, 3], 'control: merging off leaves three cells');
  assert.deepEqual(cellLabels(peaks, saddles), [1, 1, 1]);
});
check('b4: merge bookkeeping, a low bump B absorbed into tall A leaves tall C apart (the merged peak is the max, not B alone)', () => {
  const peaks = [0.9, 0.4, 0.9], saddles = [0.38, 0.37];                 // A-B 0.02 merges first; (A+B, C) is 0.9 - 0.37 > hMin, B alone would be 0.03
  assert.deepEqual(cellLabels(peaks, saddles, { hMin: -1 }), [1, 2, 3], 'control: merging off leaves three cells');
  assert.deepEqual(cellLabels(peaks, saddles), [1, 1, 2]);
});
check('b5: merge bookkeeping, a low A absorbs a taller B and C stays apart (the merged peak is the taller B, not A alone)', () => {
  const peaks = [0.5, 0.9, 0.95], saddles = [0.47, 0.5];                 // A-B 0.03 merges; (A+B, C) is 0.9 - 0.5 > hMin, A's own peak would give 0
  assert.deepEqual(cellLabels(peaks, saddles, { hMin: -1 }), [1, 2, 3], 'control: merging off leaves three cells');
  assert.deepEqual(cellLabels(peaks, saddles), [1, 1, 2]);
});
check('b6: merge bookkeeping, when B joins A the contact with C that both have keeps the larger saddle (0.78, not 0.5)', () => {
  const top = strip([0.8, 0.8], [0.79]), w = 22, n = 2 * w;              // A, B side by side above C: saddles A-B 0.79, A-C 0.78, B-C 0.5
  const s = { w, h: 2, fg: new Float32Array(n).fill(1), dist: new Float32Array(n), fy: new Float32Array(n), fx: new Float32Array(n) };
  s.dist.set(top.dist); s.fx.set(top.fx);
  for (let x = 0; x < w; x++) { s.dist[w + x] = x === 0 ? 0.95 : x <= 10 ? 0.78 : 0.5; s.fx[w + x] = x < 11 ? 5 : x > 11 ? -5 : 0; }
  assert.equal(distinct(run(s, { minAreaPx: 1, hMin: -1 })), 3, 'control: merging off leaves three cells');
  assert.equal(distinct(run(s, { minAreaPx: 1 })), 1, 'one cell: (A+B, C) has dynamics 0.8 - 0.78 = 0.02 <= hMin; the weaker saddle 0.5 would leave C apart');
});
check('c: a sink whose distance peak < sinkDistMin is dropped (its pixels stay 0), the other cell survives', () => {
  const s = scene(80, 40, [[20, 20, 10, 1], [20, 60, 10, 2]]);
  for (let i = 0; i < s.dist.length; i++) if (s.truth[i] === 2) s.dist[i] *= 0.05;
  const lab = run(s), q = ious(s.truth, lab);
  assert.equal(distinct(lab), 1); assert.ok(q.get(1) >= 0.98 && q.get(2) === 0);
  for (let i = 0; i < lab.length; i++) if (s.truth[i] === 2) assert.equal(lab[i], 0);
  assert.equal(distinct(run(s, { sinkDistMin: 0.04 })), 2, 'control: the same field with a lower sinkDistMin keeps both');
});
check('d: foreground all below the threshold gives all zeros without an exception', () => {
  const s = scene(40, 40, [[20, 20, 10, 1]]), lab = run(s, { fgThreshold: 1.5 });
  assert.equal(lab.constructor, Int32Array); assert.equal(lab.length, 1600); assert.ok(lab.every(v => v === 0));
});
check('e: all-zero and all-NaN flow maps return an Int32Array with no NaN; NaN flows label nothing', () => {
  const s = scene(40, 40, [[20, 20, 10, 1]]), n = 1600;
  const z = flow(s.fg, s.dist, new Float32Array(n), new Float32Array(n), 40, 40, OPT);
  const nan = flow(s.fg, s.dist, new Float32Array(n).fill(NaN), new Float32Array(n).fill(NaN), 40, 40, OPT);
  for (const l of [z, nan]) { assert.equal(l.constructor, Int32Array); assert.ok(l.every(v => Number.isInteger(v) && v === 0)); }
});
check('e2: NaN flow at a few pixels inside a disc freezes those pixels; the edge rule gives them the disc label', () => {
  const s = scene(40, 40, [[20, 20, 10, 1]]);
  const bad = [20 * 40 + 20, 18 * 40 + 22, 23 * 40 + 17];
  for (const i of bad) { s.fy[i] = NaN; s.fx[i] = NaN; }
  const lab = run(s);
  assert.ok(lab.every(v => Number.isInteger(v))); assert.equal(distinct(lab), 1);
  for (const i of bad) assert.equal(lab[i], 1);
  assert.ok(ious(s.truth, lab).get(1) >= 0.98);
});
check('f: the same call twice is byte-identical', () => {
  const s = scene(60, 40, [[20, 14, 10, 1], [20, 32, 10, 2]]), a = run(s), b = run(s);
  assert.ok(Buffer.from(a.buffer).equals(Buffer.from(b.buffer)));
});
check('g: minAreaPx larger than a disc removes it; the rest are renumbered 1..N by first pixel in raster order', () => {
  const s = scene(100, 40, [[20, 15, 10, 1], [12, 45, 5, 2], [14, 75, 10, 3]]);   // top rows 10, 7, 4: ids 3, 2, 1 in raster order
  const all = run(s, { minAreaPx: 1 });
  assert.equal(distinct(all), 3); assert.equal(all[4 * 100 + 75], 1); assert.equal(all[7 * 100 + 45], 2); assert.equal(all[10 * 100 + 15], 3);
  const lab = run(s, { minAreaPx: 150 });
  assert.deepEqual([...new Set(lab)].sort(), [0, 1, 2]);
  assert.equal(lab[4 * 100 + 75], 1); assert.equal(lab[10 * 100 + 15], 2); assert.equal(lab[7 * 100 + 45], 0);
});
check('edge rule: unlabelled mask pixels take a neighbour label within 2 px (two passes), no further', () => {
  const s = scene(48, 40, [[20, 20, 8, 1]]);
  for (const x of [29, 30, 31]) { const i = 20 * 48 + x; s.fg[i] = 1; s.dist[i] = 0.5; }   // 3-px tail, zero flow, on the disc's right edge (x = 28)
  const lab = run(s);
  assert.equal(lab[20 * 48 + 29], 1); assert.equal(lab[20 * 48 + 30], 1); assert.equal(lab[20 * 48 + 31], 0);
});

check('i: image borders: a 15 x 1 and a 1 x 15 line converging on their middle pixel are one label each (interpolation clamps at the edge)', () => {
  for (const [w, h] of [[15, 1], [1, 15]]) {
    const n = 15, s = { w, h, fg: new Float32Array(n).fill(1), dist: new Float32Array(n).fill(1), fy: new Float32Array(n), fx: new Float32Array(n) };
    for (let k = 0; k < n; k++) (w > 1 ? s.fx : s.fy)[k] = k < 7 ? 5 : k > 7 ? -5 : 0;
    assert.ok(run(s, { minAreaPx: 1 }).every(v => v === 1), `${w} x ${h}`);
  }
});

check('j: a flow aimed outside the image stops at the border (11 walkers aimed 8 px above it collect on row 0 and are a sink)', () => {
  const s = walkers([[-8, 40, 11]]), lab = flow(s.fg, s.dist, s.fy, s.fx, s.w, s.h, { ...OPT, ...walkerOpts });
  assert.ok(labelsOf(s, lab, 0).every(v => v === 1));
});

// ---- the four Cellpose sink rules, on walker scenes where every end point is known ----
check('rule 1: end points are truncated, not rounded (6 at x=40.5 and 6 at x=41 count in pixels 40 and 41, no sink above 10)', () => {
  const s = walkers([[20, 40.5, 6], [20, 41, 6]]), lab = flow(s.fg, s.dist, s.fy, s.fx, s.w, s.h, { ...OPT, ...walkerOpts });
  assert.ok(lab.every(v => v === 0), 'rounding would put all 12 in pixel 41, a sink');
  const t = walkers([[20, 40.5, 11]]), l2 = flow(t.fg, t.dist, t.fy, t.fx, t.w, t.h, { ...OPT, ...walkerOpts });
  assert.ok(same(labelsOf(t, l2, 0)) && l2[t.idx[0][0]] === 1, 'control: 11 at x=40.5 collect in pixel 40 and are a sink');
});
check('rule 2: a sink needs H > minSinkCount strictly (10 end points are not a sink at 10, 11 are; 10 are at 9)', () => {
  const lab = (n, m) => { const s = walkers([[20, 40, n]]); return labelsOf(s, flow(s.fg, s.dist, s.fy, s.fx, s.w, s.h, { ...OPT, ...walkerOpts, minSinkCount: m }), 0); };
  assert.ok(lab(10, 10).every(v => v === 0)); assert.ok(lab(11, 10).every(v => v === 1)); assert.ok(lab(10, 9).every(v => v === 1));
});
check('rule 3: regions grow over H > 2 only (a neighbour pixel with 2 end points is not taken, with 3 it is)', () => {
  const lab = k => { const s = walkers([[20, 40, 12], [20, 41, k]]); const l = flow(s.fg, s.dist, s.fy, s.fx, s.w, s.h, { ...OPT, ...walkerOpts }); return { seed: labelsOf(s, l, 0), near: labelsOf(s, l, 1) }; };
  const two = lab(2), three = lab(3);
  assert.ok(two.seed.every(v => v === 1)); assert.ok(two.near.every(v => v === 0));
  assert.ok(three.seed.every(v => v === 1)); assert.ok(three.near.every(v => v === 1));
});
check('rule 4: where two regions compete for a pixel the seed with more end points wins', () => {
  // seeds at x=40 (12) and x=44 (15); a, P, b (3 each) at 41..43. a and b join their seeds in round 1, P is contested in round 2.
  const s = walkers([[20, 40, 12], [20, 41, 3], [20, 42, 3], [20, 43, 3], [20, 44, 15]]);
  const lab = flow(s.fg, s.dist, s.fy, s.fx, s.w, s.h, { ...OPT, ...walkerOpts }), g = i => labelsOf(s, lab, i);
  assert.ok(same(g(0)) && same(g(1)) && g(0)[0] === g(1)[0]); assert.ok(same(g(3)) && same(g(4)) && g(3)[0] === g(4)[0]);
  assert.notEqual(g(0)[0], g(4)[0]); assert.ok(g(0)[0] > 0 && g(4)[0] > 0);
  assert.ok(same(g(2)) && g(2)[0] === g(4)[0], `P took label ${g(2)[0]}, the 15-end-point seed has ${g(4)[0]}`);
});
check('rule 4b: equal end-point counts go to the lower sink index (the left seed, first in raster order)', () => {
  const s = walkers([[20, 40, 12], [20, 41, 3], [20, 42, 3], [20, 43, 3], [20, 44, 12]]);
  const lab = flow(s.fg, s.dist, s.fy, s.fx, s.w, s.h, { ...OPT, ...walkerOpts }), g = i => labelsOf(s, lab, i);
  assert.ok(g(2)[0] === g(0)[0] && g(0)[0] !== g(4)[0] && g(4)[0] > 0);
  const t = walkers([[18, 40, 12], [19, 40, 3], [20, 40, 3], [21, 40, 3], [22, 40, 12]]);   // the same, stacked: the upper seed is the lower index
  const l2 = flow(t.fg, t.dist, t.fy, t.fx, t.w, t.h, { ...OPT, ...walkerOpts }), h = i => labelsOf(t, l2, i);
  assert.ok(h(2)[0] === h(0)[0] && h(0)[0] !== h(4)[0] && h(4)[0] > 0);
});

// ---- time on a 2048 x 2048 image, ~600 discs ----
let perfMs = null;
check(`h: 2048 x 2048 with ~600 discs (r 6-9) runs in <= ${PERF_LIMIT_MS / 1000} s on the main thread`, () => {
  let a = 20260611; const rnd = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const W = 2048, discs = [];
  for (let k = 1; k <= 600; k++) { const r = 6 + 3 * rnd(); discs.push([r + 1 + rnd() * (W - 2 * r - 2), r + 1 + rnd() * (W - 2 * r - 2), r, k]); }
  const s = scene(W, W, discs), t0 = performance.now(), lab = run(s, { minAreaPx: 30 });
  perfMs = performance.now() - t0;
  const n = distinct(lab);
  console.log(`       ${n} labels for ${discs.length} discs in ${perfMs.toFixed(0)} ms`);
  assert.ok(perfMs <= PERF_LIMIT_MS, `${perfMs.toFixed(0)} ms`);
  assert.ok(n >= 540 && n <= 660, `${n} labels for 600 discs`);
  return `${perfMs.toFixed(0)} ms, ${n} labels`;
});

// ---- the page's worker source carries the function and the constant, and the stringified function runs there ----
const { browser, page } = await launchPage({ headless: true, http: true });
try {
  const r = await page.evaluate(async () => {
    const L = 15, fg = new Float32Array(L).fill(1), dist = new Float32Array(L).fill(1), fy = new Float32Array(L), fx = new Float32Array(L);
    for (let x = 0; x < L; x++) fx[x] = x < 7 ? 5 : x > 7 ? -5 : 0;                // a 1 x 15 line converging on pixel 7
    const o = { fgThreshold: 0.5, hMin: 0.05, minAreaPx: 1, iters: 200, minSinkCount: 10, sinkDistMin: 0.1 };
    const arr = a => '[' + Array.from(a).join(',') + ']';
    const probe = `\n;postMessage({probe:1, type:typeof segPostFlowTracking, scale:SEG_FLOW_SCALE, labels:Array.from(segPostFlowTracking(Float32Array.from(${arr(fg)}), Float32Array.from(${arr(dist)}), Float32Array.from(${arr(fy)}), Float32Array.from(${arr(fx)}), ${L}, 1, ${JSON.stringify(o)}))});`;
    const w = new Worker(URL.createObjectURL(new Blob([segWorkerSource() + probe])));
    const msg = await new Promise((res, rej) => { w.onmessage = e => res(e.data); w.onerror = e => rej(new Error(e.message)); });
    w.terminate();
    return { msg, main: Array.from(segPostFlowTracking(fg, dist, fy, fx, L, 1, o)) };
  });
  record('worker source: segPostFlowTracking and SEG_FLOW_SCALE=5 exist in the worker scope and give the main thread\'s labels',
    r.msg.type === 'function' && r.msg.scale === 5 && r.main.every(v => v === 1) && JSON.stringify(r.msg.labels) === JSON.stringify(r.main), JSON.stringify(r));
} finally { await browser.close(); }

writeResults('test-segmodel-flow-tracking', { results, perfMs });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('segPostFlowTracking passed.');
