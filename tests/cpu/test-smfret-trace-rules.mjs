#!/usr/bin/env node
// smFRET time traces: where the windows sit on a drifting movie, how many frames the GPU path keeps, and that traces
// keep their own unit, pixel size and excitation through a save and load. Every check runs; the failures are listed
// at the end. WEBSMLM_APP_HTML=<file> tests another copy of webSMLM.html.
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
    window.pts = []; { const rng = mulberry32(7); while (pts.length < 30) { const x = 20 + 210 * rng(), y = 20 + 160 * rng(); if (pts.every(([a, b]) => Math.hypot(a - x, b - y) > 16)) pts.push([x, y]); } }
    // drift(f) = [dx, dy] of the image in frame f (px).
    window.movie = async (N, drift, avg) => { const W = 250, H = 200, rng = mulberry32(5), frames = [];
      for (let f = 0; f < N; f++) { const g = new Float32Array(W * H).fill(10), [ox, oy] = drift(f);
        for (const [x0, y0] of pts) { const cx = x0 + ox, cy = y0 + oy; for (let y = Math.round(cy) - 7; y <= cy + 7; y++) for (let x = Math.round(cx) - 7; x <= cx + 7; x++) g[y * W + x] += 900 / (2 * Math.PI * 1.44) * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 2.88); }
        for (let i = 0; i < g.length; i++) g[i] += Math.sqrt(g[i]) * Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
        frames.push(g); }
      clearAnalysisOutputs(); stack = makeStack(W, H, N, 100, i => frames[i]); await presentStack(newEpoch()); $('useGpu').checked = false; $('smfretAvgFrames').value = avg; };
    // Time traces made by hand: n frames, values per channel.
    window.site = (n, o) => ({ x: 50, y: 50, x2: 62, y2: 50, photonsDD: null, photonsDA: null, photonsAA: null, sigmaDD: null, sigmaDA: null, sigmaAA: null, ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'function' ? Float64Array.from({ length: n }, (_, f) => v(f)) : v])) });
    window.file = o => new File([JSON.stringify({ format: 'webSMLM-smfret-traces', version: 1, n_frames: 6, ...o })], 't.json', { type: 'application/json' });
    window.saved = null; window.saveBlob = async b => { saved = JSON.parse(await b.text()); return 'x.json'; };
  });

  await part('1 kept frames', async () => {
    // A stand-in for the GPU: it only counts how many frames were read since the last batch.
    const r = await page.evaluate(async () => {
      const real = fitBatchGpuFlat, W = 1024, img = new Float32Array(W * W).fill(20); let read = 0, most = 0, rows = 0, batches = 0;
      fitBatchGpuFlat = async (e, a, b, c, d, n) => { rows += n; batches++; most = Math.max(most, read); read = 0; return []; };
      const n = 400, sites = [{ x: 500, y: 500 }], traces = [{ photonsDD: new Float64Array(n), sigmaDD: new Float64Array(n), bearing: null }];
      await smfretExtractTracesGpu({ stack: { getFrames: async () => { read++; return [img]; } }, w: W, h: W, n, sites, traces, alex: false, donorParity: 0, showAA: false, paired: false, drift: null,
        win: 9, sigma: 1.3, gain: 1, camoffset: 0, useElliptical: false, engine: { available: true }, myEpoch: newEpoch(), onProgress() {} });
      fitBatchGpuFlat = real; return { rows, batches, mostMB: most * img.byteLength / 2 ** 20 };
    });
    check('1 few sites: at most 260 MB of frames wait for a GPU batch', r.rows === 400 && r.mostMB <= 260, r);
  });

  await part('2 drift and the composite', async () => {
    const r = await page.evaluate(async () => {
      const N = 200, d = f => [8 * f / N, -4 * f / N];
      await movie(N, d, 50); pick('driftMethod', 'correlation'); $('driftSeg').value = 20; $('smfretApplyDrift').checked = true;
      await locateSmfretSOI();
      const real = smfretExtractIntensity, ex = [], ey = []; let call = 0; const ns = smfretSOI.length;
      smfretExtractIntensity = (img, w, h, cx, cy, ...a) => { const f = Math.floor(call / ns), s = smfretSOI[call % ns]; call++;
        const [dx, dy] = d(f), [m, k] = d(24.5), p = pts.reduce((b, q) => Math.hypot(q[0] + m - s.x, q[1] + k - s.y) < Math.hypot(b[0] + m - s.x, b[1] + k - s.y) ? q : b);
        ex.push(cx - (p[0] + dx)); ey.push(cy - (p[1] + dy)); return real(img, w, h, cx, cy, ...a); };
      await getSmfretTimeTraces(); smfretExtractIntensity = real; $('smfretApplyDrift').checked = false;
      const mean = v => v.reduce((a, b) => a + b, 0) / v.length; return { sites: ns, calls: call, ex: mean(ex), ey: mean(ey) };
    });
    check('2 windows centred on the molecules (px)', r.sites >= 25 && r.calls === r.sites * 200 && Math.abs(r.ex) < 0.2 && Math.abs(r.ey) < 0.2, r);
  });

  const five = { site: 1, x: 50, y: 50, photonsDD: [1, 2, 3, 4, 5, 6], sigmaDD: [1.3, 1.3, 1.3, 1.3, 1.3, 1.3] };
  await part('3 pixel size', async () => {
    const r = await page.evaluate(async five => {
      clearAnalysisOutputs(); clearSmfretState(); $('pxnm').value = 130; smfretTraces = [site(6, { photonsDD: f => f, sigmaDD: () => 1.3 })]; smfretTraces.gain = 1; await exportSmfretTraces(); const f = saved;
      pick('pxnm', 100); const top = []; const real = niceTicks; niceTicks = (a, b, n) => { if (n === 3) top.push(a + (b - a) / 2); return real(a, b, n); };
      await loadSmfretTraces(file(f)); const loaded = top.at(-1); await exportSmfretTraces(); const again = saved.pixel_size_nm;
      pick('pxnm', 110); const typed = top.at(-1); pick('pxnm', 100); await loadSmfretTraces(file({ sites: [five] })); const old = top.at(-1); niceTicks = real;
      return { loaded, again, typed, old, field: +$('pxnm').value };
    }, five);
    check('3 widths in nm survive a save and load', Math.abs(r.loaded - 169) < 2 && r.again === 130, r);
    check('3 … a Pixel size typed later counts, older files use the field', Math.abs(r.typed - 143) < 2 && Math.abs(r.old - 130) < 2 && r.field === 100, r);
  });

  await part('4 unknown gain', async () => {
    const r = await page.evaluate(async five => { clearAnalysisOutputs(); clearSmfretState(); await loadSmfretTraces(file({ sites: [five] })); const a = smfretTraceUnit(smfretTraces); await exportSmfretTraces(); await loadSmfretTraces(file(saved)); return [a, smfretTraceUnit(smfretTraces), saved.gain_photons_per_adu, smfretTraces.gain === undefined]; }, five);
    check('4 an unknown gain stays unknown', r[0] === '' && r[1] === '' && r[2] === null, r);
  });

  const alexFile = { alex_enabled: true, alex_first_frame: 'dirAcceptorExc', gain_photons_per_adu: 0.5, camera_offset_adu: 100, extraction_method: 'aperture_photometry', source_file: 'other.tif',
    sites: [{ site: 1, x: 50, y: 50, x2: 62, y2: 50, photonsDD: [null, 100, null, 100, null, 100], photonsDA: [null, 50, null, 50, null, 50], photonsAA: [90, null, 90, null, 90, null] }] };
  await part('5 load over the composite', async () => {
    const r = await page.evaluate(async F => {
      await movie(12, () => [0, 0], 12); await locateSmfretSOI(); const n = smfretSOI.length, t0 = $('srTitle').textContent, l0 = logHistory.length;
      // Counts the points of each curve: donor-excitation frames are 2, 4, 6 in this file.
      const pts = {}, P = CanvasRenderingContext2D.prototype, mv = P.moveTo, ln = P.lineTo, st = P.stroke; let k = 0; P.moveTo = function (...a) { k = 1; return mv.apply(this, a); }; P.lineTo = function (...a) { k++; return ln.apply(this, a); }; P.stroke = function () { pts[this.strokeStyle] = k; k = 0; return st.call(this); };
      await loadSmfretTraces(file(F)); await settle(); P.moveTo = mv; P.lineTo = ln; P.stroke = st;
      await exportSmfretTraces();
      return { n, soi: smfretSOI && smfretSOI.length, t0, t: $('srTitle').textContent, traces: smfretTraces && smfretTraces.length, E: pts['#e0821e'], S: pts['#00acc1'], saved: { ...saved, sites: 0 }, bad: logHistory.slice(l0).map(x => x.text || x).filter(x => /!!!/.test(x)) };
    }, alexFile);
    check('5 the traces load and the composite stays', r.traces === 1 && r.soi === r.n && r.t === r.t0 && !r.bad.length, r);
    check('5 … drawn with the excitation of their file', r.E === 3 && r.S === 3, r);
    check('5 … and saved with it, and with their method and source', r.saved.alex_enabled === true && r.saved.alex_first_frame === 'dirAcceptorExc' && r.saved.extraction_method === 'aperture_photometry' && r.saved.source_file === 'other.tif', r.saved);
  });
  await part('5b load without a movie', async () => {
    const r = await page.evaluate(async F => { clearAnalysisOutputs(); clearSmfretState(); stack = null; $('alexFirstFrame').value = 'dirDonorExc'; pick('alexEnabled', false); await loadSmfretTraces(file(F)); return [$('alexEnabled').checked, $('alexFirstFrame').value, $('alexFirstFrameRow').style.display]; }, alexFile);
    check('5 without sites of interest the ALEX settings follow the file', r[0] && r[1] === 'dirAcceptorExc' && r[2] === '', r);
  });

  await part('6 histogram range', async () => {
    const r = await page.evaluate(async () => { const out = []; $('smfretMinDex').value = 0; for (const [d, a] of [[3, -2], [-2, 3], [3, 1]]) { smfretTraces = [site(6, { photonsDD: () => d, photonsDA: () => a })]; smfretTraces.signedIntensities = true;
      const real = niceTicks; niceTicks = (lo, hi, n) => { if (n === 6) out.push([lo, hi]); return real(lo, hi, n); }; pick('alexEnabled', false); drawSmfretEHist(); niceTicks = real; } return out; });
    check('6 E values outside the shown range leave a valid axis', r.length === 3 && r.every(([a, b]) => b > a && a >= -0.5 && b <= 1.5), r);
  });

  await part('7 panel owner', async () => {
    const r = await page.evaluate(async () => {
      await movie(12, () => [0, 0], 12); await locateSmfretSOI(); await getSmfretTimeTraces(); const a = $('rawTitle').textContent, ft = $('frametime').value;
      computeHist('photons', [1, 2, 3, 4], ''); drawHistogram(); $('rawTitle').textContent = 'other plot'; pick('frametime', 0.2); await settle(); const b = [$('rawTitle').textContent, rawPlotName];
      plotSmfretTraces(); pick('frametime', 0.1); await settle(); const c = rawPlotName;
      pick('shapeTest', !$('shapeTest').checked); await settle(); const d = { plot: rawIsPlot, btn: $('smfretTraceModeBtn').textContent, frame: $('scrubRow').style.display, site: $('smfretTraceScrubRow').style.display };
      pick('shapeTest', !$('shapeTest').checked); await settle(); if (smfretShowRawFrame) toggleSmfretTraceMode(); const e = [rawIsPlot && rawPlotName, $('smfretTraceModeBtn').textContent, $('scrubRow').style.display]; pick('frametime', ft); return { a, b, c, d, e };
    });
    check('7 Frame time leaves another plot alone', r.a === 'Time trace' && r.b[0] === 'other plot' && r.b[1] === 'histogram' && r.c === 'smfretTrace', r);
    check('7 a frame drawn over the traces brings its own slider', r.d.plot ? r.d.btn === 'Show raw frame' : r.d.btn === 'Show time trace' && r.d.frame !== 'none' && r.d.site === 'none', r);
    check('7 … and the trace comes back', r.e[0] === 'smfretTrace' && r.e[1] === 'Show raw frame' && r.e[2] === 'none', r);
  });

  await part('8 no acceptor signal', async () => {
    const r = await page.evaluate(async () => {
      smfretTraces = [site(6, { photonsDD: f => f % 2 ? NaN : 100, photonsDA: f => f % 2 ? NaN : 100, photonsAA: f => f % 2 ? 0 : NaN })]; Object.assign(smfretTraces, { alex: true, donorParity: 0 });
      $('alexFirstFrame').value = 'dirDonorExc'; $('alexEnabled').checked = true; $('smfretMinAA').value = 0; const hist = smfretPoolES(0, Infinity, 0, Infinity).S;
      let k = 0, n = 0; const P = CanvasRenderingContext2D.prototype, mv = P.moveTo, ln = P.lineTo, st = P.stroke; P.moveTo = function (...a) { k = 1; return mv.apply(this, a); }; P.lineTo = function (...a) { k++; return ln.apply(this, a); }; P.stroke = function () { if (this.strokeStyle === '#00acc1') n = k; k = 0; return st.call(this); };
      drawSmfretTrace(0); P.moveTo = mv; P.lineTo = ln; P.stroke = st; $('alexEnabled').checked = false; return { hist: [...hist], n };
    });
    check('8 AA = 0 gives S = 1 in the trace as in the histogram', r.hist.length === 3 && r.hist.every(v => v === 1) && r.n === 3, r);
  });

  await part('9 thumbnails of a dropped movie', async () => {
    const r = await page.evaluate(async five => {
      let give; clearAnalysisOutputs(); clearSmfretState(); stack = { n: 4, w: 100, h: 100, getFrames: () => new Promise(r => { give = () => r([new Float32Array(1e4).fill(9)]); }) };
      smfretTraces = [site(4, { photonsDD: f => f })]; drawSmfretTrace(0); const waiting = !!give;
      stack = null; await loadSmfretTraces(file({ sites: [five] }));
      let drawn = 0; const P = CanvasRenderingContext2D.prototype, di = P.drawImage; P.drawImage = function (im, ...a) { if (this.canvas === $('raw')) drawn++; return di.call(this, im, ...a); };
      give(); await new Promise(r => setTimeout(r, 60)); P.drawImage = di; return { waiting, drawn };
    }, five);
    check('9 a late frame of the old movie is not drawn', r.waiting && r.drawn === 0, r);
  });
  const errs = await page.evaluate(() => errs); check('no page errors', !errs.length, errs);
} finally { await browser.close(); }
console.log(failed.length ? `\nsmFRET trace rules: ${failed.length} FAILED` : '\nsmFRET trace rules: PASS');
process.exit(failed.length ? 1 : 0);
