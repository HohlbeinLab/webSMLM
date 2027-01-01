#!/usr/bin/env node
// What is shown and saved after Track follows the settings and the filters (webSMLM.html, MODULE: spt): a setting changed while
// Track runs, filters on D when D is rescaled, the reconstruction when Track clears the filters, plots without any track, the
// fitted MSD line, the log of analyze(), and running time and memory with many particles per frame. CPU only.
// WEBSMLM_APP_HTML=<file> tests another copy of the app.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id} — ${JSON.stringify(got)}`); };
const appHtml = process.env.WEBSMLM_APP_HTML;
const { browser, page } = await launchPage({ headless: true, http: true, ...(appHtml ? { html: appHtml } : {}) });
const part = async (name, fn, judge) => { try { const r = await page.evaluate(fn); check(name, judge(r), r); } catch (e) { check(name, false, String(e).split('\n')[0]); } };
try {
  await page.evaluate(async () => {
    window._set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    window._said = n => logHistory.slice(-n).map(e => e.text || '').join('\n');
    window._wait = async f => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 25)); return f(); };
    window._shown = () => parseInt($('srInfo').textContent.replace(/,/g, '')) || 0;   // localizations in the reconstruction; 0 while it renders
    window._still = async () => { await new Promise(r => setTimeout(r, 150)); await _wait(() => !_busy.length); await new Promise(r => setTimeout(r, 150)); };
    const r = mulberry32(4), g = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()), rows = [];
    for (let t = 0; t < 120; t++) { let x = 1000 + 18000 * r(), y = 1000 + 18000 * r(); const s = t % 2 ? 40 : 120;
      for (let k = 0; k < 12; k++) { rows.push([rows.length + 1, 1 + 20 * t + k, x.toFixed(2), y.toFixed(2), 130, 900, 5, 2, 5].join()); x += s * g(); y += s * g(); } }
    window._csv = '"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n' + rows.join('\n');
    window._open = async () => { await loadFiles([new File([_csv], 't.csv')]); await _wait(() => srFull && lastResult); await _still(); };
    _set('useGpu', false); _set('pxnm', 100); _set('frametime', 0.01); _set('sptLocError', 0); _set('sptSearchRange', 800); _set('sptMemory', 0); _set('sptTrackLenMin', 5);
    await _open();
  });

  await part('Frame time changed while Track runs: D belongs to the new one', async () => {
    await runSptTrack(); const a = lastSpt.meanD;
    const core = sptCore; sptCore = async (...v) => { const q = await core(...v); _set('frametime', 0.02); return q; };   // the change lands before the result does
    try { await runSptTrack(); } finally { sptCore = core; }
    const r = { ratio: +(lastSpt.meanD / a).toFixed(4), rows: +(lastResult.locs.find(l => isFinite(l.D_coeff)).D_coeff / lastSpt.diffCoeffs[0]).toFixed(4) };
    _set('frametime', 0.01); return r;
  }, r => r.ratio === 0.5);

  await part('a filter on D is applied again when D is rescaled', async () => {
    await runSptTrack(); const med = lastSpt.medianD;
    openTable(); $('tableFilter').value = `D_coeff > ${med}`; commitFilter(); $('tableModal').classList.remove('open'); await _still();
    openTrackTable(); $('trackTableFilter').value = `D_coeff > ${med}`; commitTrackTableFilter();
    const n0 = renderLocs.length, t0 = _trackTableFiltered.length, want = f => lastResult.locs.filter(l => l.D_coeff > med).length;
    _set('frametime', 0.02); await _still(); await _wait(() => _shown() === want());
    const r = { n0, t0, now: renderLocs.length, want: want(), stale: renderLocs.filter(l => !(l.D_coeff > med)).length + renderLocs.filter(l => !lastResult.locs.includes(l)).length,
      tracksNow: _trackTableFiltered.length, tracksWant: sptTrackSummary(lastResult.locs, lastResult.px).filter(t => t.D_coeff > med).length, shown: _shown() };
    $('trackTableModal').classList.remove('open'); _set('frametime', 0.01); return r;
  }, r => r.now === r.want && r.stale === 0 && r.now < r.n0 && r.tracksNow === r.tracksWant && r.tracksNow < r.t0 && r.shown === r.want);

  await part('Track clears the filters, and the reconstruction shows all localizations again', async () => {
    await _open(); openTable(); $('tableFilter').value = 'x < 10000'; commitFilter(); $('tableModal').classList.remove('open'); await _still(); await _wait(() => renderLocs && _shown() === renderLocs.length);
    const num = () => $('srInfo').textContent.split(' locs')[0], lit = () => { const w = srFull.width >> 1, d = srFull.getContext('2d').getImageData(w + 20, 0, w - 20, srFull.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 60) n++; return n; };   // pixels with something, right half
    const before = num(), s0 = lit(); await runSptTrack(); await _still(); await _wait(() => _shown() === lastResult.locs.length);
    return { before, after: num(), all: lastResult.locs.length, filter: renderLocs ? renderLocs.length : null, rightBefore: s0, rightAfter: lit() };
  }, r => r.filter === null && r.before.includes('filtered') && !r.after.includes('filtered') && r.rightBefore < 50 && r.rightAfter > 500);

  const look = () => { const c = $('raw'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i + 1] - d[i]) > 40) n++; return n; };   // pixels of the coloured dots and the green line
  await page.evaluate(`window._look=${look}`);
  await part('Min track length above every track: no old curve, and it comes back', async () => {
    await runSptTrack(); drawSptMsdPlot(); const a = _look(); _set('sptTrackLenMin', 500); const b = _look(), info = $('rawInfo').textContent; const hover = !!_plotHover.raw; _set('sptTrackLenMin', 5); return { a, b, back: _look(), info, hover };
  }, r => r.a > 100 && r.b === 0 && Math.abs(r.back / r.a - 1) < 0.05 && !/per-track/.test(r.info) && !r.hover);
  await part('a Track that finds no track at all: no old curve, diffusion and track length neither', async () => {
    await runSptTrack(); const a = _look();
    const M = new Int32Array(300 * 300); M[5 * 300 + 5] = 1;   // one cell of one pixel without localizations
    segmentedImageLabels = { arr: M, w: 300, h: 300 }; segmentedImageData = computeSegmentedImageData(M, 300, 300); _set('segAreaMin', '0');
    const f = segFiltersTracks; segFiltersTracks = () => true; try { await runSptTrack(); } finally { segFiltersTracks = f; }
    const r = { a, tracks: lastSpt.nTracks, msd: _look(), said: _said(6) }; for (const m of ['D', 'length']) { sptHistMode = m; drawSptHist(); r[m] = _look(); }
    segmentedImageLabels = null; segmentedImageData = []; return r;
  }, r => r.a > 100 && r.tracks === 0 && r.msd === 0 && r.D === 0 && r.length === 0);

  await part('the fitted MSD line is drawn with its own slope when it starts below 0', async () => {
    await _open(); await runSptTrack(); sptMsdData.fit = { slope: 2 * sptMsdData.ymaxFull / sptMsdData.xmaxFull, intercept: -sptMsdData.ymaxFull };
    const seen = [], P = CanvasRenderingContext2D.prototype, lt = P.lineTo, mt = P.moveTo; let m;
    P.moveTo = function (x, y) { m = [x, y]; return mt.call(this, x, y); }; P.lineTo = function (x, y) { if (m && Math.abs(x - m[0]) > 100) seen.push([...m, x, y]); return lt.call(this, x, y); };
    try { drawSptMsdPlot(); } finally { P.lineTo = lt; P.moveTo = mt; }
    const L = seen.filter(s => Math.abs(s[1] - s[3]) > 1)[0], ph = _plotHover.raw.ph; return { rise: +((L[1] - L[3]) / ph).toFixed(3) };   // 2 × the height of the plot
  }, r => Math.abs(r.rise - 2) < 0.01);

  await part('analyze(): the caller is told of a cluster too large for the exact solution, every time, once', async () => {
    const rows = []; for (const f of [1, 2, 3, 4]) for (let i = 0; i < 400; i++) rows.push([rows.length + 1, f, 1000 + 300 * (i % 20) + 40 * f, 1000 + 300 * Math.floor(i / 20), 130, 900, 5, 2, 5].join());
    const file = new File([_csv.split('\n')[0] + '\n' + rows.join('\n')], 'grid.csv'), n = [];
    for (let k = 0; k < 2; k++) { const said = []; await window.webSMLM.analyze({ file, sptTrack: true, sptSearchRange: 320, pxnm: 100, useGpu: false, onLog: m => said.push(m) }); n.push(said.filter(m => /exact-assignment/.test(m)).length); }
    return n;
  }, r => r[0] === 1 && r[1] === 1);

  await part('10,000 particles per frame: under 50 ms a frame, and the page stays usable', async () => {
    const r = mulberry32(2), N = 10000, L = []; for (let f = 0; f < 20; f++) for (let i = 0; i < N; i++) L.push({ x: (i % 100) * 20 + 3 * r(), y: Math.floor(i / 100) * 20 + 3 * r(), frame: f, truth: i });
    let gap = 0, last = performance.now(), on = true; const beat = () => { const t = performance.now(); gap = Math.max(gap, t - last); last = t; if (on) setTimeout(beat, 0); }; beat();
    const t0 = performance.now(), T = await linkTracks(L, 100, { sptSearchRange: 800, sptMemory: 0 }); on = false;
    return { msPerFrame: +((performance.now() - t0) / 20).toFixed(1), tracks: new Set(T.map(l => l.track_id)).size, longestBlock: Math.round(gap) };
  }, r => r.tracks === 10000 && r.msPerFrame < 50 && r.longestBlock < 400);
  await part('one cluster of 15,000 particles: linked, nearest first', async () => {   // a full table of costs would take 1.8 GB
    const n = 15000, w = 125, L = []; for (const f of [0, 1]) for (let i = 0; i < n; i++) L.push({ x: 3 * (i % w) + 0.4 * f, y: 3 * Math.floor(i / w), frame: f, truth: i });
    const t0 = performance.now(), T = await linkTracks(L, 100, { sptSearchRange: 310, sptMemory: 0 }, () => {}, () => {}); let ok = 0; for (let i = 0; i < n; i++) if (T[i].track_id === T[n + i].track_id) ok++;
    return { right: ok / n, s: +((performance.now() - t0) / 1000).toFixed(1) };
  }, r => r.right === 1 && r.s < 2);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-track-follows', { results });
if (failures.length) { console.error(`Tracking, what follows: ${failures.length} FAILED`); process.exit(1); }
console.log('Tracking, what follows: PASS');
