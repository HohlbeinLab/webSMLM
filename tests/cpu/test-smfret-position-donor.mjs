#!/usr/bin/env node
// Position donor (smFRET, Via distances and angles) works without ALEX: shown for that pairing method only, usable
// once pairs exist, and choosing the other direction swaps donor and acceptor in the pairs, in the PSF widths
// measured from them and in existing time traces. Known answer: every donor spot (narrow, 900 photons) has its
// acceptor (wide, 500 photons) 12 px to the right.
import { launchPage } from '../lib/launch.mjs';
import assert from 'node:assert/strict';

const { browser, page } = await launchPage({ headless: true });
try {
  const vis = () => page.evaluate(() => ({ row: $('smfretDonorAngleRow').style.display !== 'none', off: $('smfretDonorAngle').disabled, alex: $('alexEnabled').checked }));
  assert.deepEqual(await vis(), { row: true, off: true, alex: false });
  const pick = (id, v) => page.evaluate(([id, v]) => { $(id).value = v; $(id).dispatchEvent(new Event('change')); }, [id, v]);
  await pick('smfretPairMethod', 'channelMatch'); assert.equal((await vis()).row, false);
  await pick('smfretPairMethod', 'distAngle'); assert.equal((await vis()).row, true);

  const state = () => page.evaluate(() => {
    const L = lastResult.locs, med = v => { v = [...v].filter(Number.isFinite).sort((a, b) => a - b); return v[v.length >> 1]; };
    const T = smfretTraces;
    return { pairs: L.length, dx: med(L.map(l => l.x2 - l.x)), dd: lastResult.smfretPsfEst.DD.across, da: lastResult.smfretPsfEst.DA.across,
      traces: T && { sites: T.length, dx: med(T.map(t => t.x2 - t.x)), DD: med(T.map(t => med(t.photonsDD))), DA: med(T.map(t => med(t.photonsDA))) },
      angle: +$('sSmlmAngleCenter').value, sel: [...$('smfretDonorAngle').options].map(o => +o.value) };
  });
  await page.evaluate(async () => {
    const W = 400, H = 300, N = 20, frames = [], rng = mulberry32(5), sites = [];
    // Random places (a grid would add a pair distance of its own), no spot within 14 px of another pair.
    while (sites.length < 40) { const x = 15 + (W - 45) * rng(), y = 15 + (H - 30) * rng();
      if (sites.every(([a, b]) => Math.hypot(Math.max(0, Math.abs(a - x) - 12), b - y) > 14)) sites.push([x, y]); }
    const spot = (g, cx, cy, n, s) => { for (let y = Math.round(cy) - 8; y <= cy + 8; y++) for (let x = Math.round(cx) - 8; x <= cx + 8; x++)
      g[y * W + x] += n / (2 * Math.PI * s * s) * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s)); };
    for (let f = 0; f < N; f++) { const g = new Float32Array(W * H).fill(10);
      for (const [x, y] of sites) { spot(g, x, y, 900, 1.1); spot(g, x + 12, y, 500, 1.6); }
      for (let i = 0; i < g.length; i++) g[i] += Math.sqrt(g[i]) * Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
      frames.push(g); }
    stack = makeStack(W, H, N, 100, i => frames[i]); await presentStack(newEpoch());
    $('useGpu').checked = false; $('smfretAvgFrames').value = N;
    await locateSmfretSOI(); await pairSmfretSites();
  });
  const angleErr = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
  // Pair picks one of the two directions by itself; choose donor -> acceptor = to the right.
  assert.equal((await vis()).off, false, 'usable once pairs exist');
  const toward = async deg => {
    const v = await page.evaluate(d => { const e = a => Math.abs(((a - d + 540) % 360) - 180); return [...$('smfretDonorAngle').options].map(o => o.value).sort((a, b) => e(+a) - e(+b))[0]; }, deg);
    await page.evaluate(async v => { $('smfretDonorAngle').value = v; await applySmfretDonorAngle(); }, v);
  };
  await toward(0);
  await page.evaluate(() => getSmfretTimeTraces());
  const right = await state();
  await toward(180);
  const left = await state();
  console.log('  donor left :', JSON.stringify(right)); console.log('  donor right:', JSON.stringify(left));
  for (const [s, sg] of [[right, 1], [left, -1]]) {
    assert.ok(s.pairs >= 32 && s.pairs <= 42 && s.traces.sites === s.pairs, `nearly all 40 pairs (${s.pairs})`);
    assert.ok(Math.abs(s.dx - 12 * sg) < 0.2 && Math.abs(s.traces.dx - 12 * sg) < 0.2, 'direction');
    assert.ok(angleErr(s.angle, sg > 0 ? 0 : 180) < 5 && s.sel.length === 2, 'Primary angle follows');
    const [nar, wid, hi, lo] = sg > 0 ? [s.dd, s.da, s.traces.DD, s.traces.DA] : [s.da, s.dd, s.traces.DA, s.traces.DD];
    assert.ok(Math.abs(nar - 1.1) < 0.15 && Math.abs(wid - 1.6) < 0.2, `PSF widths follow the direction (${nar}, ${wid})`);
    assert.ok(Math.abs(hi / 900 - 1) < 0.15 && Math.abs(lo / 500 - 1) < 0.15, `traces measured again (${hi}, ${lo})`);
  }
  assert.deepEqual(right.sel, left.sel, 'the two directions stay the ones of the fit');
  await page.evaluate(() => unpairSSmlm()); assert.equal((await vis()).off, true, 'greyed out without pairs');
  console.log('Position donor: PASS');
} finally { await browser.close(); }
