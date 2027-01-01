#!/usr/bin/env node
// Pairing (sSMLM and smFRET) against known answers: which spot is the 0th order for a given Primary angle, what an
// automatic fit may set, and that pairs, sites and time traces always belong together. Every check runs; the failures
// are listed at the end. WEBSMLM_APP_HTML=<file> tests another copy of webSMLM.html.
import { launchPage } from '../lib/launch.mjs';

const { browser, page } = await launchPage({ headless: true, html: process.env.WEBSMLM_APP_HTML || null });
const failed = [];
const check = (name, ok, got) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' — got ' + JSON.stringify(got)}`); if (!ok) failed.push(name); };
const part = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, e.message.split('\n')[0]); } };
try {
  await page.evaluate(() => {
    window.errs = []; window.addEventListener('error', e => errs.push(e.message)); window.addEventListener('unhandledrejection', e => errs.push(String(e.reason)));
    window.settle = async () => { for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 25)); if (i > 3 && !_busy.length && !scrubBusy) break; } };
    window.pick = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    // sites: [x, y, photons, sigma, which] with which 'D' (donor-excitation frames), 'A' (acceptor-excitation), 'all'.
    window.movie = async (W, H, N, sites) => {
      const rng = mulberry32(5), frames = [];
      for (let f = 0; f < N; f++) { const g = new Float32Array(W * H).fill(10);
        for (const [cx, cy, n, s, which] of sites) { if (which !== 'all' && (f % 2 === 0) !== (which === 'D')) continue;
          for (let y = Math.round(cy) - 8; y <= cy + 8; y++) for (let x = Math.round(cx) - 8; x <= cx + 8; x++) if (x >= 0 && y >= 0 && x < W && y < H)
            g[y * W + x] += n / (2 * Math.PI * s * s) * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s)); }
        for (let i = 0; i < g.length; i++) g[i] += Math.sqrt(g[i]) * Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
        frames.push(g); }
      clearAnalysisOutputs(); stack = makeStack(W, H, N, 100, i => frames[i]); await presentStack(newEpoch());
      $('useGpu').checked = false; $('smfretAvgFrames').value = N; $('smfretFretEnabled').checked = true;
    };
    window.scatter = (n, W, H, gap, room) => { const rng = mulberry32(11), out = [];
      while (out.length < n) { const x = 15 + (W - 30 - room) * rng(), y = 15 + (H - 30) * rng();
        if (out.every(([a, b]) => Math.hypot(Math.max(0, Math.abs(a - x) - room), b - y) > gap)) out.push([x, y]); }
      return out; };
  });

  await part('1 direction', async () => {
    const r = await page.evaluate(async () => {
      const cfg = { sSmlmDistMin: 500, sSmlmDistMax: 1500, sSmlmAngleCenter: 90, sSmlmAngleTol: 10 }, hooks = { onLog() {}, onProgress() {} };
      // 0th order at y = 20, 1st order above it in the image (y = 10): counter-clockwise +90 degrees.
      const a = await pairCore([{ frame: 0, x: 20, y: 20, sigma: 1 }, { frame: 0, x: 20, y: 10, sigma: 2 }], 100, cfg, hooks);
      // A spot elongated along the direction to the upper right; the fit with its angle fixed at Primary angle = the
      // angle the pairing reports must find the long axis as sigma x.
      const d = 10 / Math.SQRT2, b = await pairCore([{ frame: 0, x: 20, y: 20 }, { frame: 0, x: 20 + d, y: 20 - d }], 100, { ...cfg, sSmlmAngleCenter: 45 }, hooks);
      const W = 21, img = new Float32Array(W * W); for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) { const u = ((x - 10) - (y - 10)) / Math.SQRT2, v = ((x - 10) + (y - 10)) / Math.SQRT2; img[y * W + x] = 5 + 300 * Math.exp(-u * u / 8 - v * v / 2); }
      const f = gaussianMLEellipticangled(img, W, W, 10, 10, 11, 1.4, 1, 0, 1e-4, 45 * Math.PI / 180);
      return { y0: a.locs.map(l => l.y), ang: a.locs.map(l => l.pairAngle), n: b.nPairs, x0: b.locs.map(l => l.x), ang2: b.locs.map(l => l.pairAngle), sx: f && f.sx, sy: f && f.sy };
    });
    check('1 Primary angle +90 = first order above the 0th', r.y0[0] === 20 && Math.abs(r.ang[0] - 90) < 1e-9, r);
    check('1 Primary angle 45 = the axis of the fixed-angle fit', r.n === 1 && r.x0[0] === 20 && Math.abs(r.ang2[0] - 45) < 1e-6 && Math.abs(r.sx - 2) < 0.05 && Math.abs(r.sy - 1) < 0.05, r);
  });

  await part('2 drift before and after pairing', async () => {
    const r = await page.evaluate(async () => {
      // Every molecule is on in every frame; the whole image drifts by 3 px. Cross correlation reads that from the movie,
      // so a second correction finds the same curve again and must start from the same raw positions.
      const pts = scatter(40, 160, 160, 9, 12), locs = [], N = 120, W = 160, drift = f => 3 * f / N, frames = [];
      for (let f = 0; f < N; f++) { const g = new Float32Array(W * W).fill(5);
        for (const [x0, y0] of pts) for (const [dx, s] of [[0, 1.1], [10, 1.6]]) { const x = x0 + dx + drift(f), y = y0 - drift(f) / 2;
          locs.push({ frame: f, x, y, sigma: s, photons: 500, bg: 1, lpx: 0.05, lpy: 0.05 });
          for (let j = Math.round(y) - 6; j <= y + 6; j++) for (let i = Math.round(x) - 6; i <= x + 6; i++) if (i >= 0 && j >= 0 && i < W && j < W) g[j * W + i] += 80 * Math.exp(-((i - x) ** 2 + (j - y) ** 2) / (2 * s * s)); }
        frames.push(g); }
      const quiet = { onLog() {}, onProgress() {} }, cfg = { driftMethod: 'correlation', driftSeg: 20, driftRoi: 100, driftZ: false, samplePct: 100, stack: makeStack(W, W, N, 100, i => frames[i]) };
      await driftCore(locs, 100, cfg, quiet);
      const p = (await pairCore(locs, 100, { sSmlmDistMin: 800, sSmlmDistMax: 1200, sSmlmAngleCenter: 0, sSmlmAngleTol: 5 }, quiet)).locs;
      // Largest spread of one molecule's position over the movie (px).
      const spread = f => Math.max(...pts.map(([x, y]) => { const v = p.filter(l => Math.hypot(l.x - x, l.y - y) < 4).map(f); return Math.max(...v) - Math.min(...v); }));
      const once = spread(l => l.x);
      await driftCore(p, 100, cfg, quiet);
      return { n: p.length, once, x: spread(l => l.x), x2: spread(l => l.x2), dx2: Math.max(...p.map(l => Math.abs(l.x2 - l.x - 10))) };
    });
    check('2 drift correction after Pair starts from the raw positions', r.n > 4000 && r.once < 0.6 && Math.abs(r.x - r.once) < 1e-9, r);
    check('2 … and moves the 1st order with its 0th order', r.x2 < 0.6 && r.dx2 < 1e-9, r);
  });

  await part('3 flat angle histogram', async () => {
    const r = await page.evaluate(() => {
      const cands = []; for (let a = -179; a < 181; a += 2) cands.push({ dist: 1000, rawAngle: a, angle: (a + 180) % 180 });
      const f = fitSSmlmAngleFromCands(cands); return { tol: f.tol, max: PARAMS.sSmlmAngleTol.max };
    });
    check('3 the fitted tolerance stays within its limit', r.tol <= r.max, r);
  });

  await part('3b no peak in the distances', async () => {
    // Random localizations, with partners 2500 nm to the right, without any (a chance peak: warning), or at no set distance (the typed distances stay).
    const r = await page.evaluate(async () => {
      const run = async (pairs, sp = 1) => { const rng = mulberry32(4), g = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng()), locs = [];
        for (let f = 0; f < 1500; f++) for (let i = 0; i < 6; i++) { const x = 130 * rng(), y = 90 * rng(); locs.push({ frame: f, x, y, sigma: 1, photons: 500 }); if (pairs) locs.push({ frame: f, x: x + 25 + sp * g(), y: y + 0.2 * sp * g(), sigma: 1.5, photons: 400 }); }
        lastResult = { locs, w: 160, h: 160, px: 100, mag: 5 }; sSmlmOriginalLocs = null; $('sSmlmDistMin').value = 2200; $('sSmlmDistMax').value = 2800; const n = logHistory.length;
        await previewSSmlmPairs(); return { min: +$('sSmlmDistMin').value, max: +$('sSmlmDistMax').value, said: logHistory.slice(n).some(e => /No clear peak in the pair distances/.test(e.text || '')), weak: logHistory.slice(n).some(e => /pair distances is weak/.test(e.text || '')) }; };
      return { none: await run(false), pairs: await run(true), wide: await run(true, 30) };
    });
    check('3b random localizations: the log warns', r.none.said || r.none.weak, r);
    check('3b no set distance: the distances stay, and the log says so', r.wide.min === 2200 && r.wide.max === 2800 && r.wide.said, r);
    check('3b with pairs: their window', r.pairs.min > 1900 && r.pairs.min < 2300 && r.pairs.max > 2700 && r.pairs.max < 3100 && !r.pairs.said && !r.pairs.weak, r);
  });
  await part('4 superseded scan', async () => {
    const r = await page.evaluate(async () => {
      const mk = (n, d) => { const rng = mulberry32(n), o = []; for (let i = 0; i < n; i++) { const x = 300 * rng(), y = 300 * rng(); o.push({ frame: 0, x, y, sigma: 1 }, { frame: 0, x: x + d, y, sigma: 1 }); } return o; };
      const many = []; for (let f = 0; f < 150; f++) for (const l of mk(250, 10)) many.push({ ...l, frame: f });
      clearPairingState(); lastResult = { locs: many, w: 300, h: 300, px: 100, mag: 5, det: null };
      const p = previewSSmlmPairs(); await new Promise(r => setTimeout(r, 90));
      const running = !sSmlmLastCands;
      newEpoch(); clearPairingState(); lastResult = { locs: mk(20, 30), w: 300, h: 300, px: 100, mag: 5, det: null }; $('sSmlmDistMin').value = 1; $('rawTitle').textContent = 'other';
      await p; const r = { running, cands: sSmlmLastCands && sSmlmLastCands.length, min: $('sSmlmDistMin').value, title: $('rawTitle').textContent };
      lastResult = null; clearPairingState(); return r;
    });
    check('4 a superseded Preview pairs leaves nothing behind', r.running && r.cands === null && r.min === '1' && r.title === 'other', r);
  });

  // ALEX movie, donor left and acceptor 12 px to the right of it.
  const alexMovie = () => page.evaluate(async () => {
    const S = scatter(40, 400, 300, 14, 12), sites = []; for (const [x, y] of S) sites.push([x, y, 900, 1.2, 'D'], [x + 12, y, 500, 1.4, 'D'], [x + 12, y, 800, 1.3, 'A']);
    await movie(400, 300, 12, sites); pick('smfretPairMethod', 'distAngle'); $('alexFirstFrame').value = 'dirDonorExc'; pick('alexEnabled', true); alexProjChannel = 'dirDonorExc';
    await locateSmfretSOI(); await pairSmfretSites(); await getSmfretTimeTraces();
  });
  const st = () => page.evaluate(() => ({ paired: smfretHasDDDAPairing(), n: lastResult && lastResult.locs.length, soi: smfretSOI && smfretSOI.length, traces: smfretTraces && smfretTraces.length,
    est: !!(lastResult && lastResult.smfretPsfEst), method: lastResult && lastResult.smfretPairMethodUsed, title: $('srTitle').textContent, raw: rawIsPlot ? $('rawTitle').textContent : 'frame', errs }));
  const match = () => page.evaluate(() => !!smfretTraces && smfretTraces.length === lastResult.locs.length && smfretTraces.every((t, i) => t.x === lastResult.locs[i].x && t.x2 === lastResult.locs[i].x2));

  await part('5 First ALEX frame', async () => {
    await alexMovie(); const a = await st();
    check('5 set-up: paired sites with traces', a.paired && a.n >= 30 && a.traces === a.n && a.est, a);
    await page.evaluate(async () => { await locateSmfretSOI(true); pick('alexFirstFrame', 'dirAcceptorExc'); await settle(); });
    const b = await st();
    check('5 another first excitation drops pairs and traces', !b.paired && b.traces === null, b);
  });
  await part('5b First ALEX frame behind the histogram', async () => {
    await alexMovie(); const a = await st();
    await page.evaluate(async () => { pick('alexFirstFrame', 'dirAcceptorExc'); await settle(); });
    const b = await st();
    check('5 … also while the E/S histogram is shown', /E\/S/.test(a.title) && !b.paired && b.traces === null && b.title === 'SOI composite', { a, b });
  });

  await part('6 traces follow the pairs', async () => {
    await alexMovie();
    await page.evaluate(async () => { const L = lastResult.locs.map(l => l.dist).sort((a, b) => a - b); $('sSmlmDistMin').value = L[L.length >> 1]; pick('sSmlmDistMax', $('sSmlmDistMax').value); await _smfretRepairing; await settle(); });
    const a = await st();
    check('6 a narrower window: no traces of the old pairs', a.paired && a.n < 35 && (a.traces === null || await match()), a);
    check('6 … and no histogram of them', a.traces !== null || !/histogram/.test(a.title), a);
    await alexMovie(); await page.evaluate(async () => { pick('sSmlmDistMax', +$('sSmlmDistMax').value + 0.5); await _smfretRepairing; await settle(); });
    const s = await st(); check('6 the same pairs keep their traces', s.traces === s.n, s);
    await page.evaluate(async () => { unpairSSmlm(); await settle(); });
    const b = await st(); check('6 Unpair drops the traces of the pairs', !b.paired && b.traces === null, b);
  });

  await part('6b pairs from Pair & plot sSMLM', async () => {
    await alexMovie();
    await page.evaluate(async () => { const L = lastResult.locs.map(l => l.dist).sort((a, b) => a - b); unpairSSmlm(); $('sSmlmDistMin').value = L[L.length >> 1]; await settle(); await getSmfretTimeTraces(); await runSSmlmPair(); await settle(); });
    const a = await st(); check('6 Pair & plot sSMLM on the sites: no traces or PSF widths of other pairs', a.paired && a.traces === null && !a.est, a);
    await page.evaluate(async () => { await getSmfretTimeTraces(); await locateSmfretSOI(true); await settle(); });
    const b = await st(); check('6 … and looking at the composite keeps pairs and traces', b.paired && b.traces === b.n, b);
  });

  await part('7 empty window', async () => {
    await alexMovie();
    await page.evaluate(async () => { window.win = [$('sSmlmDistMin').value, $('sSmlmDistMax').value]; $('sSmlmDistMin').value = 5000; pick('sSmlmDistMax', 5001); await _smfretRepairing; await settle(); });
    const a = await st(); check('7 an empty window leaves no pairs, PSF estimate or traces', !a.paired && !a.est && a.traces === null && a.n === a.soi, a);
    await page.evaluate(async () => { $('sSmlmDistMin').value = win[0]; pick('sSmlmDistMax', win[1]); await _smfretRepairing; await settle(); });
    const b = await st(); check('7 … and the old window pairs them again', b.paired && b.n >= 30 && b.est, b);
  });

  // Two channels side by side: donor left half, acceptor right half, 200 px apart.
  const dual = (pairs, extra = [], alex = false) => page.evaluate(async ([pairs, extra, alex]) => {
    const sites = []; for (const [x, y] of pairs) { sites.push([x, y, 900, 1.2, alex ? 'D' : 'all'], [x + 200, y, 700, 1.3, alex ? 'D' : 'all']); if (alex) sites.push([x + 200, y, 800, 1.3, 'A']); }
    await movie(400, 200, 12, sites.concat(extra)); pick('alexEnabled', alex); pick('smfretPairMethod', 'channelMatch'); $('smfretAlignTolPx').value = 2; alexProjChannel = 'dirDonorExc';
  }, [pairs, extra, alex]);
  const grid = []; for (let i = 0; i < 20; i++) grid.push([25 + 37 * (i % 5) + (i * 7) % 5, 20 + 50 * Math.floor(i / 5) + (i * 3) % 7]);

  await part('8 channel matching from the AA view', async () => {
    // Half of the donors have no acceptor; an acceptor-only molecule in the left half must not become a donor.
    await dual(grid, [[60, 45, 900, 1.3, 'A'], [100, 95, 900, 1.3, 'A']], true);
    await page.evaluate(async () => { await locateSmfretSOI(); toggleAlexProjChannel(); await settle(); await pairSmfretSites(); await settle(); });
    const a = await st(), donors = await page.evaluate(() => (lastResult.locs || []).filter(l => isFinite(l.dist)).length);
    check('8 Pair DD + DA needs the donor-excitation sites', !a.paired && donors === 0, a);
    await page.evaluate(async () => { toggleAlexProjChannel(); await settle(); await pairSmfretSites(); await settle(); });
    const b = await st(); check('8 … and pairs from those', b.paired && b.n === 20, b);
    await page.evaluate(async () => { await locateSmfretSOI(true); toggleAlexProjChannel(); await settle(); await pairSmfretSites(); await settle(); });
    const c = await st(); check('8 … and again after looking at AA', c.paired && c.n === 20, c);
  });

  await part('9 one acceptor, one donor', async () => {
    const near = [[40, 180], [46.2, 180]];                                    // two donors, only the first has an acceptor
    await dual(grid.slice(0, 15), [[40, 180, 900, 1.1, 'all'], [46.2, 180, 900, 1.1, 'all'], [240, 180, 700, 1.1, 'all']]);
    const r = await page.evaluate(async () => { $('smfretAlignTolPx').value = 10; await locateSmfretSOI(); await pairSmfretSites(); await settle();
      const T = lastResult.locs.map(l => l.x2 + '|' + l.y2), at = lastResult.locs.filter(l => Math.hypot(l.x2 - 240, l.y2 - 180) < 1).map(l => l.x); return { n: T.length, distinct: new Set(T).size, at }; });
    check('9 no acceptor is used twice', r.n === r.distinct && r.at.length === 1 && Math.abs(r.at[0] - near[0][0]) < 1, r);
  });

  await part('10 tolerance with few pairs', async () => {
    await dual([[50, 50], [120, 140]]);
    const r = await page.evaluate(async () => { await movie(400, 200, 12, [[50, 50, 900, 1.2, 'all'], [120, 140, 900, 1.2, 'all'], [250, 50, 700, 1.3, 'all'], [335, 140, 700, 1.3, 'all']]);
      $('smfretAlignTolPx').value = 2; await locateSmfretSOI(); await pairSmfretSites(); await settle();
      // The two displacements (200 and 215 px) differ by 15 px: one common shift cannot bring both within 2 px.
      return { soi: smfretSOI.length, d: (lastResult.locs || []).filter(l => isFinite(l.dist)).map(l => l.x2 - l.x) }; });
    check('10 the match tolerance also holds for two pairs', r.soi === 4 && r.d.length <= 1, r);
  });

  await part('11 window change after channel matching', async () => {
    await dual(grid);
    await page.evaluate(async () => { await locateSmfretSOI(); await pairSmfretSites(); await settle(); window.before = lastResult.locs; $('sSmlmAngleCenter').value = 0; $('sSmlmAngleTol').value = 10; $('sSmlmDistMin').value = 19000; pick('sSmlmDistMax', 21000); await _smfretRepairing; await settle(); });
    const a = await st(), same = await page.evaluate(() => lastResult.locs === before);
    check('11 a Distance field does not replace a channel matching', a.paired && a.method === 'channelMatch' && same, { ...a, same });
  });
  await part('12 registration', async () => {
    // Random donors, acceptors 262 px further, rotated by 1 degree and scaled by 1 %, half of them missing. Few sites leave
    // gaps everywhere (where is the split?); many are closer together than the search tolerance (which shift is right?).
    for (const n of [12, 100, 300]) {
      const r = await page.evaluate(n => (async () => { let want = 0, found = 0, wrong = 0;
        for (let seed = 1; seed <= 3; seed++) { const rng = mulberry32(seed * 100 + n), g = () => .15 * Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng()), D = [], locs = [], truth = new Map(), c = 1.01 * Math.cos(Math.PI / 180), s = 1.01 * Math.sin(Math.PI / 180);
          while (D.length < n) { const x = 15 + 215 * rng(), y = 15 + 480 * rng(); if (D.every(q => Math.hypot(q[0] - x, q[1] - y) > 6)) D.push([x, y]); }
          const spot = (x, y) => { const L = { frame: 0, x: x + g(), y: y + g(), sx: 1.2, sy: 1.2, sigma: 1.2 }; locs.push(L); return L; };
          for (const [x, y] of D) { const d = spot(x, y), x2 = 390 + c * (x - 128) - s * (y - 256), y2 = 251 + s * (x - 128) + c * (y - 256); if (rng() < 0.5 && x2 < 504 && y2 > 8 && y2 < 504) truth.set(d.x, spot(x2, y2).x); }
          clearAnalysisOutputs(); clearSmfretState(); stack = { n: 1, w: 512, h: 512 }; smfretSOI = locs; $('alexEnabled').checked = false; $('smfretAlignTolPx').value = 2;
          lastResult = { locs, w: 512, h: 512, px: 100, mag: 5, det: null, fromSmfretSOI: true }; await alignSmfretChannels();
          want += truth.size; for (const l of lastResult.locs) if (isFinite(l.dist)) truth.get(l.x) === l.x2 ? found++ : wrong++; }
        stack = null; return { want, found, wrong }; })(), n);
      check(`12 channel matching finds the true pairs of ${n} sites`, r.found >= 0.97 * r.want && r.wrong <= 0.02 * r.want, r);
    }
  });
  const errs = await page.evaluate(() => errs); check('no page errors', !errs.length, errs);
} finally { await browser.close(); }
console.log(failed.length ? `\npairing rules: ${failed.length} FAILED` : '\npairing rules: PASS');
process.exit(failed.length ? 1 : 0);
