#!/usr/bin/env node
// Tracking with a known answer (webSMLM.html, MODULE: spt): the links against every possible assignment (a track without a link
// costs search range²), simulated diffusion with known identity, D, localization error and gaps, the MSD plot's fit, cells one
// by one, and D after a change of Pixel size. CPU only. WEBSMLM_APP_HTML=<file> tests another copy of the app.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id} — ${JSON.stringify(got)}`); };
const near = (v, want, rel) => Math.abs(v / want - 1) <= rel;

const appHtml = process.env.WEBSMLM_APP_HTML;
const { browser, page } = await launchPage({ headless: true, http: true, ...(appHtml ? { html: appHtml } : {}) });
try {
  await page.evaluate(() => {
    window._set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    window._said = n => logHistory.slice(-(n || 1e9)).map(e => e.text || '').join('\n');
    window._cfg = o => ({ sptSearchRange: 800, sptMemory: 0, sptTrackLenMin: 5, frametime: 0.01, sptLocError: 0, ...o });
    const gauss = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    // N particles at a time in a box (nm) that diffuse, are missed in a share `miss` of the frames, and are replaced by a new
    // one elsewhere after about `life` frames or at the box's edge. truth = which particle a localization belongs to.
    window._diffuse = ({ seed = 1, N, box = 20000, D = 1, dt = 0.01, sig = 0, frames = 400, miss = 0, life = 15, px = 100 }) => {
      const r = mulberry32(seed), L = [], s = Math.sqrt(2 * D * dt) * 1000, P = []; let id = 0;
      const born = () => ({ id: id++, x: r() * box, y: r() * box });
      for (let i = 0; i < N; i++) P.push(born());
      for (let f = 0; f < frames; f++) for (let i = 0; i < N; i++) { const p = P[i];
        if (r() >= miss) L.push({ x: (p.x + sig * gauss(r)) / px, y: (p.y + sig * gauss(r)) / px, frame: f, truth: p.id });
        p.x += s * gauss(r); p.y += s * gauss(r);
        if (r() < 1 / life || p.x < 0 || p.y < 0 || p.x > box || p.y > box) P[i] = born(); }
      return L;
    };
    // Links made, how many join two different particles or skip one of its localizations, and how many of the true ones are there.
    window._links = R => { const last = new Map(), seen = new Map(); let links = 0, good = 0, want = 0;
      for (const l of [...R].sort((a, b) => a.frame - b.frame)) { const a = last.get(l.track_id), b = seen.get(l.truth);
        if (a) { links++; if (a === b) good++; } if (b) want++; last.set(l.track_id, l); seen.set(l.truth, l); }
      return { links, wrongPct: +(100 * (links - good) / links).toFixed(2), foundPct: +(100 * good / want).toFixed(2) }; };
    window._meanD = async (R, px, cfg) => { const d = await trackDiffusionCoeffs(R, px, cfg); let s = 0, n = 0; const len = new Map();
      for (const l of R) len.set(l.track_id, (len.get(l.track_id) || 0) + 1);
      d.trackIds.forEach((t, i) => { const w = len.get(t) - 1; s += w * d.diffCoeffs[i]; n += w; }); return +(s / n).toFixed(4); };   // by number of steps
  });

  const a = await page.evaluate(async () => {
    const r = mulberry32(5), R = 300, px = 100; let n = 0, worse = 0, example = null, competing = 0;
    for (let t = 0; t < 400; t++) {
      const nT = 1 + Math.floor(5 * r()), nC = 1 + Math.floor(5 * r()), A = [], B = [];
      for (let i = 0; i < nT; i++) A.push({ x: 8 * r(), y: 8 * r(), frame: 3 });
      for (let i = 0; i < nC; i++) B.push({ x: 8 * r(), y: 8 * r(), frame: 4 });
      const d2 = (p, q) => ((p.x - q.x) ** 2 + (p.y - q.y) ** 2) * px * px;
      let best = Infinity, most = 0;   // every assignment: each track takes a free localization within reach, or none
      const go = (i, used, cost, k) => { if (i === nT) { if (cost < best) { best = cost; most = k; } return; }
        go(i + 1, used, cost + R * R, k); for (let j = 0; j < nC; j++) if (!(used >> j & 1) && d2(A[i], B[j]) <= R * R) go(i + 1, used | 1 << j, cost + d2(A[i], B[j]), k + 1); };
      go(0, 0, 0, 0);
      const T = await linkTracks([...A, ...B], px, _cfg({ sptSearchRange: R })); let cost = 0, k = 0, bad = false;
      for (let i = 0; i < nT; i++) { const to = T.slice(nT).filter(l => l.track_id === T[i].track_id); if (to.length > 1) bad = true;
        if (to.length) { cost += d2(T[i], to[0]); k++; if (d2(T[i], to[0]) > R * R) bad = true; } else cost += R * R; }
      n++; if (most > 1) competing++; if (bad || cost > best * (1 + 1e-9)) { worse++; example ??= { nT, nC, cost: +(cost / R / R).toFixed(3), best: +(best / R / R).toFixed(3), links: k, bestLinks: most }; }
    }
    return { n, competing, worse, example };
  });
  check('two frames: the cheapest of all possible assignments', a.worse === 0 && a.competing > 100, a);

  const b = await page.evaluate(async () => {
    const px = 100, at = frames => frames.map(f => ({ x: 10 + 0.5 * f, y: 10, frame: f })), out = {};
    for (const gap of [0, 1, 2, 3]) for (const memory of [0, 1, 2, 3]) {
      const T = await linkTracks(at([0, 1, 2 + gap, 3 + gap]), px, _cfg({ sptMemory: memory })); out[`${gap}/${memory}`] = new Set(T.map(l => l.track_id)).size;
    }
    const edge = [800, 801].map(d => [{ x: 10, y: 10, frame: 0 }, { x: 10 + d / 100, y: 10, frame: 1 }]), e = [];
    for (const s of edge) e.push(new Set((await linkTracks(s, px, _cfg())).map(l => l.track_id)).size);
    return { bridged: Object.entries(out).every(([k, n]) => { const [g, m] = k.split('/').map(Number); return n === (g <= m ? 1 : 2); }), out, atRange: e[0], beyond: e[1] };
  });
  check('a gap is bridged by a Memory of at least its frames, a step of Search range is linked, a longer one not', b.bridged && b.atRange === 1 && b.beyond === 2, b);

  const c = await page.evaluate(async () => {
    const run = async (o, cfg) => { const L = _diffuse(o), T = await linkTracks(L, o.px || 100, _cfg(cfg)); return { ..._links(T), D: await _meanD(T, o.px || 100, _cfg(cfg)) }; };
    return {
      sparse: await run({ N: 5, box: 40000, frames: 4000 }, {}),
      fast: await run({ N: 5, box: 40000, D: 4, dt: 0.005, px: 160, frames: 4000 }, { frametime: 0.005, sptSearchRange: 1000 }),
      blurred: await run({ N: 5, box: 40000, D: 0.2, sig: 35, frames: 8000 }, { sptLocError: 35, sptSearchRange: 500 }),
      gaps: await run({ N: 5, box: 40000, miss: 0.2, frames: 4000 }, { sptMemory: 2, sptSearchRange: 1000 }),
      still: await run({ N: 5, box: 40000, D: 0, sig: 30, miss: 0.4, life: 60, frames: 4000 }, { sptMemory: 3, sptLocError: 30, sptSearchRange: 500 }),
      slow: await run({ N: 5, box: 40000, D: 0.1, sig: 30, miss: 0.4, life: 60, frames: 8000 }, { sptMemory: 3, sptLocError: 30, sptSearchRange: 500 }),
      crowded: await run({ N: 200, sig: 25, miss: 0.1, frames: 200 }, { sptMemory: 1, sptSearchRange: 1200 }),
    };
  });
  check('far apart: right links and D (1 µm²/s)', c.sparse.wrongPct < 0.3 && c.sparse.foundPct > 99.5 && near(c.sparse.D, 1, 0.04), c.sparse);
  check('another frame time and pixel size: D 4 µm²/s', c.fast.wrongPct < 0.3 && near(c.fast.D, 4, 0.04), c.fast);
  check('localization error taken off: D 0.2 µm²/s', near(c.blurred.D, 0.2, 0.05), c.blurred);
  check('a fifth of the localizations missing: right links and D', c.gaps.wrongPct < 0.5 && c.gaps.foundPct > 99 && near(c.gaps.D, 1, 0.04), c.gaps);
  check('localization error 30 nm and many gaps: D 0 and 0.1 µm²/s', Math.abs(c.still.D) < 0.002 && near(c.slow.D, 0.1, 0.06), [c.still, c.slow]);
  check('crowded, wide search range: 89 % of the links right', c.crowded.wrongPct < 11.5 && c.crowded.foundPct > 90.5, c.crowded);

  const d = await page.evaluate(async () => {
    const L = _diffuse({ N: 60, miss: 0.1, frames: 100 }), r = mulberry32(3), cfg = _cfg({ sptMemory: 1 });
    const mixed = L.map(l => [r(), l]).sort((p, q) => p[0] - q[0]).map(p => p[1]), key = T => { const m = new Map();
      for (const l of [...T].sort((p, q) => p.frame - q.frame || p.truth - q.truth)) { if (!m.has(l.track_id)) m.set(l.track_id, []); m.get(l.track_id).push(l.frame + ':' + l.truth); } return [...m.values()].map(v => v.join()).sort().join(';'); };
    const T = await linkTracks(L, 100, cfg), once = new Set(T.map(l => l.track_id + ':' + l.frame)).size;
    return { same: key(T) === key(await linkTracks(mixed, 100, cfg)), once: once === L.length, kept: T.length === L.length && L.every(l => l.track_id === undefined) };
  });
  check('the order of the rows does not matter; one localization per track and frame', d.same && d.once && d.kept, d);

  const g = await page.evaluate(async () => {   // more than HUNGARIAN_MAX particles in one cluster: 15 × 15, 300 nm apart
    const L = []; for (const f of [0, 1]) for (let i = 0; i < 225; i++) L.push({ x: 10 + 3 * (i % 15) + 0.4 * f, y: 10 + 3 * Math.floor(i / 15), frame: f, truth: i });
    return { ..._links(await linkTracks(L, 100, _cfg({ sptSearchRange: 310 }))), said: _said().includes('exact-assignment size limit') };
  });
  check('a cluster too large for the exact solution: nearest first, and the log says so', g.wrongPct === 0 && g.foundPct === 100 && g.said, g);

  const e = await page.evaluate(async () => {
    const px = 100, line = (id, gaps) => Array.from({ length: 40 }, (_, f) => ({ x: 10 + 0.3 * f, y: 20, frame: f, track_id: id })).filter(l => !gaps.includes(l.frame));
    const p = computeEnsembleMsd([...line(0, []), ...line(1, [7, 8, 20])], px, 5).points;
    const T = await linkTracks(_diffuse({ N: 5, box: 40000, D: 0.5, sig: 40, life: 60, frames: 15000 }), px, _cfg({ sptSearchRange: 700 }));
    const fit = fitMsdLine(computeEnsembleMsd(T, px, 20).points, 0.01);
    return { straight: p.every(q => Math.abs(q.mean / (0.03 * q.lag) ** 2 - 1) < 1e-9) && p.length === 10, lags: p.length, D: +(fit.slope / 4).toFixed(3), errNm: +(1000 * Math.sqrt(fit.intercept / 4)).toFixed(1) };
  });
  check('MSD: exact for a constant step, gaps or not', e.straight, e);
  check('MSD fit: slope/4 is D (0.5 µm²/s), the intercept 4 × error² (40 nm)', near(e.D, 0.5, 0.05) && near(e.errNm, 40, 0.25), e)   // the error² of one such set scatters by 30 %;

  const h = await page.evaluate(async () => {   // two cells of 90 px that touch, and the background right of them
    const w = 200, arr = new Int32Array(w * w); for (let y = 5; y < 195; y++) for (let x = 5; x < 185; x++) arr[y * w + x] = x < 95 ? 1 : 2;
    const L = _diffuse({ N: 60, miss: 0.1, frames: 150 }), cfg = _cfg({ sptMemory: 1 });
    const cellOf = l => { const x = Math.floor(l.x + 0.5), y = Math.floor(l.y + 0.5); return x >= 0 && y >= 0 && x < w && y < w ? arr[y * w + x] : 0; };
    const T = await linkTracksPerCell(L, 100, cfg, { arr, w, h: w }, 0, Infinity), cells = new Map(); let wrongCell = 0, outside = 0;
    for (const l of T) { if (l.cell_id !== (cellOf(l) || -1)) wrongCell++; if (!cellOf(l)) { outside++; if (l.track_id !== -1) wrongCell++; }
      else (cells.get(l.track_id) || cells.set(l.track_id, new Set()).get(l.track_id)).add(cellOf(l)); }
    let n = 0; for (const c of [1, 2]) n += new Set((await linkTracks(L.filter(l => cellOf(l) === c), 100, cfg)).map(l => l.track_id)).size;
    const whole = tracksAcrossCells(await linkTracks(L, 100, cfg), { arr, w, h: w });
    return { rows: T.length === L.length, wrongCell, outside, crossing: [...cells.values()].filter(s => s.size > 1).length, tracks: cells.size, oneByOne: n, wholeFieldCrossing: whole.n };
  });
  check('per cell: every cell as if tracked alone, no track in two cells', h.rows && h.wrongCell === 0 && h.outside > 0 && h.crossing === 0 && h.tracks === h.oneByOne && h.wholeFieldCrossing > 0, h);

  // Pixel size after Track. Positions of a movie's localizations are in pixels, so D goes with its square; those of a CSV are
  // in nm and D stays.
  const p = await page.evaluate(async () => {
    _set('useGpu', false); _set('pxnm', 100); _set('frametime', 0.01); _set('sptLocError', 20); _set('sptSearchRange', 800); _set('sptMemory', 0); _set('sptTrackLenMin', 5);
    const L = _diffuse({ N: 5, box: 20000, sig: 20, frames: 200 });
    const csv = '"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n' + L.map((l, i) => [i + 1, l.frame + 1, (l.x * 100).toFixed(3), (l.y * 100).toFixed(3), 130, 900, 5, 2, 5].join()).join('\n');
    const open = async () => { await loadFiles([new File([csv], 't.csv')]); while (!srFull) await new Promise(r => setTimeout(r, 50)); };
    const D = () => lastResult.locs.filter(l => isFinite(l.D_coeff)).map(l => l.D_coeff), ratio = (q, s) => { const v = q.map((x, i) => x / s[i]); return [Math.min(...v), Math.max(...v)].map(x => +x.toFixed(4)); };
    await open(); await runSptTrack(); const d0 = D();
    _set('pxnm', 200); const csvPx = ratio(D(), d0), csvMsd = sptMsdData.fit.slope / 4; _set('frametime', 0.02); const csvTime = ratio(D(), d0);
    _set('pxnm', 100); _set('frametime', 0.01);
    // As a movie's result: positions in pixels.
    await open(); lastResult.fromCsv = false; _set('sptLocError', 0); await runSptTrack(); const m0 = D(), s0 = sptMsdData.fit.slope, h0 = lastSpt.meanD;
    _set('pxnm', 200); const moviePx = ratio(D(), m0), movieMsd = +(sptMsdData.fit.slope / s0).toFixed(4), mean = +(lastSpt.meanD / h0).toFixed(4), said = _said(12);
    _set('frametime', 0.02); const movieTime = ratio(D(), m0); _set('frametime', 0.01);
    _set('pxnm', 100); const back = ratio(D(), m0);
    return { csvPx, csvTime, csvD: +csvMsd.toFixed(2), moviePx, movieMsd, mean, movieTime, back, said: /Track[^\n]*again/.test(said) };
  });
  const is = (r, v) => Math.abs(r[0] - v) < 1e-3 && Math.abs(r[1] - v) < 1e-3;
  check('another Pixel size: D from a CSV stays', is(p.csvPx, 1) && is(p.csvTime, 0.5), p);
  check('another Pixel size: D from a movie and its MSD plot go with its square', is(p.moviePx, 4) && is(p.movieTime, 2) && is(p.back, 1) && Math.abs(p.movieMsd - 4) < 1e-3 && Math.abs(p.mean - 4) < 1e-3 && p.said, p);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-track-known-answer', { results });
if (failures.length) { console.error(`Tracking, known answer: ${failures.length} FAILED`); process.exit(1); }
console.log('Tracking, known answer: PASS');
