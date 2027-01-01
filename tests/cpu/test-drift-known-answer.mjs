#!/usr/bin/env node
// Drift correction by AIM and by cross correlation with a known drift, merging repeats with a known answer, and what is shown
// after Correct drift: filters, merged repeats and tracks (webSMLM.html, MODULE: drift and table). CPU only.
// WEBSMLM_APP_HTML=<file> tests another copy of the app.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id} — ${JSON.stringify(got)}`); };
const appHtml = process.env.WEBSMLM_APP_HTML;
const { browser, page } = await launchPage({ headless: true, http: true, ...(appHtml ? { html: appHtml } : {}) });
const part = async (name, fn, judge) => { try { const r = await page.evaluate(fn); check(name, judge(r), r); } catch (e) { check(name, false, String(e).split('\n')[0]); } };
try {
  await page.evaluate(() => {
    window._set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    window._wait = async f => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 25)); return f(); };
    window._gauss = r => () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    // nm at the relative frame u (0..1): a slow run with a swing on it.
    window._truth = { x: u => 400 * u + 60 * Math.sin(7 * u), y: u => -250 * u * u + 40 * Math.sin(11 * u) };
    window._sample = ({ n = 6000, first = 0, perFrame = 6, px = 100, err = 12 }) => { const r = mulberry32(9), g = _gauss(r), sites = Array.from({ length: 400 }, () => [20000 * r(), 20000 * r()]), L = [];
      for (let f = 0; f < n; f++) for (let i = 0; i < perFrame; i++) { const s = sites[Math.floor(400 * r())];
        L.push({ x: (s[0] + _truth.x(f / n) + err * g()) / px, y: (s[1] + _truth.y(f / n) + err * g()) / px, frame: first + f, photons: 900, bg: 5, bgstd: 2, sigma: 1.3, lpx: err / px, lpy: err / px }); } return L; };
    // RMS (nm) of estimated minus true drift, a constant offset aside; and at the last frames alone.
    window._rms = (d, n, px) => { const e = { x: [], y: [] }; for (const k of ['x', 'y']) { for (let f = 0; f < n; f++) e[k].push(-d['fd' + k][f] * px - _truth[k](f / n)); const m = e[k].reduce((a, b) => a + b, 0) / n; e[k] = e[k].map(v => v - m); }
      const q = a => +Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length).toFixed(1); return { x: q(e.x), y: q(e.y), endX: q(e.x.slice(-100)), endY: q(e.y.slice(-100)) }; };
    window._quiet = { onLog() {}, onProgress() {} };
  });

  await part('AIM: RMS below 6 nm', async () => { const L = _sample({}), r = await driftCore(L, 100, { driftMethod: 'aim', driftSeg: 200, driftRoi: 200, driftZ: false }, _quiet); return _rms(r.drift, 6000, 100); },
    r => r.x < 6 && r.y < 6 && r.endX < 12);
  await part('AIM: recording that starts at frame 5,000, last segment nearly empty, other pixel size', async () => {
    const L = _sample({ n: 6070, first: 5000, px: 160 }), r = await driftCore(L, 160, { driftMethod: 'aim', driftSeg: 300, driftRoi: 200, driftZ: false }, _quiet); return { frame0: r.frame0, ..._rms(r.drift, 6070, 160) };
  }, r => r.frame0 === 5000 && r.x < 7 && r.y < 7 && r.endX < 20 && r.endY < 20);
  await part('AIM twice gives the same; positions are the raw ones plus the correction', async () => {
    const L = _sample({ n: 3000 }), raw = L.map(l => [l.x, l.y]), c = { driftMethod: 'aim', driftSeg: 200, driftRoi: 200, driftZ: false };
    await driftCore(L, 100, c, _quiet); const a = L.map(l => l.x), r = await driftCore(L, 100, c, _quiet); let worst = 0, off = 0;
    L.forEach((l, i) => { worst = Math.max(worst, Math.abs(l.x - a[i])); off = Math.max(off, Math.abs(l.x - raw[i][0] - r.drift.fdx[l.frame]), Math.abs(l.y - raw[i][1] - r.drift.fdy[l.frame])); }); return { worst, off };
  }, r => r.worst === 0 && r.off < 1e-9);
  await part('cross correlation of a movie that is not square: RMS below 0.1 px', async () => {
    const w = 90, h = 70, n = 420, r = mulberry32(3), g = _gauss(r), sites = Array.from({ length: 40 }, () => [5 + (w - 10) * r(), 5 + (h - 10) * r()]), F = [], L = [];
    for (let f = 0; f < n; f++) { const a = new Float32Array(w * h); for (let i = 0; i < a.length; i++) a[i] = 100 + 5 * g();
      for (const s of sites) { const x = s[0] + _truth.x(f / n) / 100, y = s[1] + _truth.y(f / n) / 100; for (let j = -5; j <= 5; j++) for (let i = -5; i <= 5; i++) { const X = Math.round(x) + i, Y = Math.round(y) + j; if (X >= 0 && Y >= 0 && X < w && Y < h) a[Y * w + X] += 60 * Math.exp(-((X - x) ** 2 + (Y - y) ** 2) / 3.4); } } F.push(a); L.push({ x: 1, y: 1, frame: f }); }
    const q = await driftCore(L, 100, { driftMethod: 'correlation', driftSeg: 20, stack: { w, h, n, getFrames: async (a, b) => F.slice(a, b) } }, _quiet); return { ..._rms(q.drift, n, 100), atFirst: +(q.drift.fdx[0] * 100).toFixed(1) };
  }, r => r.x < 10 && r.y < 10 && Math.abs(r.atFirst) < 10);

  await part('merging repeats: one event per blink, photons, position, precision, gaps', async () => {
    const L = [], r = mulberry32(5), g = _gauss(r), px = 100, want = [];
    for (let m = 0; m < 300; m++) { const X = 5 + 8 * (m % 20), Y = 5 + 8 * Math.floor(m / 20), n = 1 + m % 6, f0 = m % 37; let sw = 0, sx = 0, ph = 0, iv = 0;
      for (let k = 0; k < n; k++) { const p = 200 + 800 * r(), x = X + 0.1 * g(), y = Y + 0.1 * g(), lp = 1 / Math.sqrt(p); L.push({ x, y, frame: f0 + k + (k > 2 ? 1 : 0), photons: p, bg: 5, bgstd: 1, sigma: 1.3, lpx: lp, lpy: lp }); sw += p; sx += x * p; ph += p; iv += 1 / lp ** 2; }
      want.push({ X, Y, n, x: sx / sw, ph, lp: 1 / Math.sqrt(iv), f0 }); }
    const E = clusterEvents(L.sort((a, b) => a.frame - b.frame), 100, 0, px, 1); let bad = 0;
    for (const q of want) { const e = E.filter(v => Math.hypot(v.x - q.X, v.y - q.Y) < 2); if (e.length !== 1 || e[0].nMerged !== q.n || Math.abs(e[0].x - q.x) > 1e-9 || Math.abs(e[0].photons / q.ph - 1) > 1e-9 || Math.abs(e[0].lpx / q.lp - 1) > 1e-9 || e[0].frame !== q.f0) bad++; }
    return { events: E.length, bad, strict: clusterEvents(L, 100, 0, px, 0).length };
  }, r => r.events === 300 && r.bad === 0 && r.strict === 450);

  await page.evaluate(async () => {
    window._open = async L => { const csv = '"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n' + L.map((l, i) => [i + 1, l.frame + 1, (l.x * 100).toFixed(2), (l.y * 100).toFixed(2), 130, 900, 5, 2, 12].join()).join('\n');
      await loadFiles([new File([csv], 't.csv')]); await _wait(() => srFull && !_busy.length); };
    window._filter = async s => { openTable(); $('tableFilter').value = s; commitFilter(); $('tableModal').classList.remove('open'); await new Promise(r => setTimeout(r, 200)); };
    _set('useGpu', false); _set('pxnm', 100); _set('driftMethod', 'aim'); _set('driftSeg', 200); _set('driftRoi', 200);
  });
  await part('Correct drift with repeats merged: the merged events follow', async () => {
    await _open(_sample({ n: 3000 })); await _filter('tempClusteringXY < 60'); await correctDrift(); await _wait(() => !_busy.length);
    const E = clusterEvents(lastResult.locs, 60, 0, 100, 0); let worst = 0; if (E.length === renderLocs.length) E.forEach((e, i) => { worst = Math.max(worst, 100 * Math.abs(e.x - renderLocs[i].x)); }); return { shown: renderLocs.length, want: E.length, worstNm: +worst.toFixed(1) };
  }, r => r.shown === r.want && r.worstNm < 0.01);
  await part('Correct drift with a filter on x: applied to the corrected positions', async () => {
    await _open(_sample({ n: 3000 })); await _filter('x < 10000'); await correctDrift(); await _wait(() => !_busy.length);
    const inside = l => (l.x + 0.5) * 100 < 10000; return { shown: renderLocs.length, want: lastResult.locs.filter(inside).length, outside: renderLocs.filter(l => !inside(l)).length };
  }, r => r.shown === r.want && r.outside === 0);
  await part('Correct drift after Track: D belongs to the corrected positions', async () => {
    const L = [], r = mulberry32(2), g = _gauss(r); for (const l of _sample({ n: 3000 })) L.push(l);   // the structure, plus molecules that do not move and are seen all the time
    for (let m = 0; m < 12; m++) for (let f = 0; f < 3000; f++) L.push({ x: 20 + 14 * m + (_truth.x(f / 3000) * 8 + g()) / 100, y: 205 + (_truth.y(f / 3000) + g()) / 100, frame: f });
    await _open(L); _set('sptLocError', 0); _set('sptSearchRange', 100); _set('sptTrackLenMin', 50); _set('frametime', 0.01); await runSptTrack(); const before = lastSpt.meanD;
    await correctDrift(); await _wait(() => !_busy.length); const shown = lastSpt ? lastSpt.meanD : null, loc = lastResult.locs.find(l => isFinite(l.D_coeff));
    const d = lastSpt ? await trackDiffusionCoeffs(lastResult.locs, 100, { sptTrackLenMin: 50, sptMemory: 0, frametime: 0.01, sptLocError: 0 }) : null, m = d ? d.diffCoeffs.reduce((a, b) => a + b, 0) / d.diffCoeffs.length : null;
    return { before, shown, want: m, loc: loc ? loc.D_coeff : null, tracks: lastSpt ? lastSpt.nTracks : 0 };
  }, r => r.shown === null ? r.loc === null : Math.abs(r.shown / r.want - 1) < 1e-9);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-drift-known-answer', { results });
if (failures.length) { console.error(`Drift, known answer: ${failures.length} FAILED`); process.exit(1); }
console.log('Drift, known answer: PASS');
