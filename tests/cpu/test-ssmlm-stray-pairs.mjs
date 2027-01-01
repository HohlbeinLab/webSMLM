#!/usr/bin/env node
// Stray-pair filter of sSMLM pairing (Remove stray pairs / Neighbour distance, pairNeighbourFilter()). Known answer:
// emitters on lines, blinking many times, each with its 1st order ~2500 nm to the right, among localizations spread at
// random, which make chance pairs. The filter equals a brute-force count, keeps nearly all pairs on the lines and drops
// nearly all chance pairs; 0 changes nothing; smFRET's pairing never uses it.
import { launchPage } from '../lib/launch.mjs';
import assert from 'node:assert/strict';

const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(async () => {
    const px = 100, F = 1500, W = 400, rng = mulberry32(11), nrm = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng()), locs = [], real = new Set();
    const add = (frame, x, y) => { const L = { frame, x, y, sigma: 1.3, photons: 1000, bg: 10, bgstd: 3, lpx: 0.1, lpy: 0.1 }; locs.push(L); return L; };
    for (let f = 0; f < F; f++) {
      for (let k = 0; k < 3; k++) { const line = Math.floor(3 * rng()), y = 80 + 120 * line, x = 40 + 300 * rng(), y0 = y + 0.15 * x;
        real.add(add(f, x + 0.1 * nrm(), y0 + 0.1 * nrm())); add(f, x + 25 + 0.8 * nrm(), y0 + 0.1 * nrm()); }
      for (let k = 0; k < 40; k++) add(f, W * rng(), W * rng());
    }
    const key = L => L.frame + '|' + L.x, isReal = new Set([...real].map(key)), lines = [], hooks = { onLog: s => lines.push(s), onProgress() {} };
    const cfg = { sSmlmDistMin: 2200, sSmlmDistMax: 2800, sSmlmAngleCenter: 0, sSmlmAngleTol: 5 };
    const pair = async o => { lines.length = 0; const p = await pairCore(locs, px, { ...cfg, ...o }, hooks); const n = p.locs.filter(L => isReal.has(key(L))).length; return { n: p.nPairs, real: n, chance: p.nPairs - n, stray: p.nStray, log: lines.join('\n'), locs: p.locs }; };
    const off = await pair({}), zero = await pair({ sSmlmMinNeighbours: 0, sSmlmNeighbourDist: 100 }), table = {};
    for (const [n, d] of [[3, 100], [7, 100], [3, 200], [7, 200]]) { const q = await pair({ sSmlmMinNeighbours: n, sSmlmNeighbourDist: d }); table[`${n}/${d}`] = [q.real, q.chance]; }
    const on = await pair({ sSmlmMinNeighbours: 3, sSmlmNeighbourDist: 200 }), none = await pair({ sSmlmMinNeighbours: 1000, sSmlmNeighbourDist: 10 });
    const brute = (P, n, d) => P.filter(a => { let c = 0; for (const b of P) if (b !== a && Math.hypot(a.x - b.x, a.y - b.y) * px <= d) c++; return c >= n; });
    const same = [[1, 50], [3, 200], [7, 100], [20, 1500], [2, 30000]].map(([n, d]) => { const a = brute(off.locs, n, d), b = pairNeighbourFilter(off.locs, px, n, d); return a.length === b.length && a.every((L, i) => L === b[i]) && b.length; });
    // The page: Pair & plot sSMLM uses the fields, smFRET's re-pairing doesn't, nothing is replaced when no pair is left.
    lastResult = { locs, w: W, h: W, px, nFrames: F }; $('pxnm').value = px;
    for (const [k, v] of Object.entries({ ...cfg, sSmlmMinNeighbours: 3, sSmlmNeighbourDist: 200 })) $(k).value = v;
    await runSSmlmPair(); const gui = lastResult.locs.length;
    sSmlmPairContext = 'smfret'; lastResult.smfretPairMethodUsed = 'distAngle'; await refreshSmfretPairingLive(); const smfret = lastResult.locs.length;
    sSmlmPairContext = 'sSmlm'; unpairSSmlm(); $('sSmlmMinNeighbours').value = 1000; $('sSmlmNeighbourDist').value = 10;
    const l0 = logHistory.length; await runSSmlmPair(); const said = logHistory.slice(l0).map(l => l.text || '').join('\n');
    return { off: [off.n, off.real, off.chance], zero: zero.n, table, on: { real: on.real, chance: on.chance, stray: on.stray, log: on.log }, none: [none.n, none.stray], same, gui, smfret, kept: lastResult.locs.length === locs.length, said };
  });
  console.log(`  no filter: ${r.off[1]} true pairs, ${r.off[2]} chance pairs`);
  for (const [k, [a, b]] of Object.entries(r.table)) console.log(`  ${k.split('/')[0]} neighbours within ${k.split('/')[1]} nm: ${(100 * a / r.off[1]).toFixed(1)}% of true, ${(100 * b / r.off[2]).toFixed(1)}% of chance pairs kept`);
  assert.ok(r.same.every(v => v !== false), 'equals brute force ' + JSON.stringify(r.same));
  assert.ok(r.off[1] > 3000 && r.off[2] > 200, JSON.stringify(r.off)); assert.equal(r.zero, r.off[0]);
  assert.ok(r.on.real / r.off[1] > 0.97, 'true pairs stay'); assert.ok(r.on.chance / r.off[2] < 0.1, 'chance pairs go');
  assert.equal(r.on.stray, r.off[0] - r.on.real - r.on.chance);
  assert.match(r.on.log, /Stray-pair filter: [\d,]+ pair\(s\) kept \(\d+\.\d%\), each with at least 3 other pair\(s\) within 200 nm — mean distance 2\d{3}/);
  assert.equal(r.none[0], 0); assert.equal(r.none[1], r.off[0]);
  assert.equal(r.gui, r.on.real + r.on.chance, 'Pair & plot sSMLM filters'); assert.equal(r.smfret, r.off[0], 'smFRET pairs are never filtered');
  assert.ok(r.kept && /!!! Stray-pair filter: none of the/.test(r.said) && !/no pairs found/.test(r.said), 'no pair left: said once, data unchanged');
  console.log('Stray pairs: PASS');
} finally { await browser.close(); }
