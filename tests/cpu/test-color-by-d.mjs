#!/usr/bin/env node
// Colour image by mean D (webSMLM.html, srDColor()/toggleColorByD()): localizations coloured by log10(D) of their track over D plot
// min/max, D ≤ 0 at the low end, D above the range at the high end, localizations without a D not drawn; the same in the
// bitmap, the point cloud and the tilted view, and on the GPU where there is one. Switching it off brings back what was there.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — ${JSON.stringify(got)}`}`); };
// One spot per case, 30 localizations each at (x, 1000) nm: D of its track, '' = none.
const spots = [[1000, 0.01], [2000, 1], [3000, -0.02], [4000, 500], [5000, '']];
const csv = Buffer.from('"id","frame","x [nm]","y [nm]","z [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]","track_id","D_coeff [um^2/s]"\n' +
  spots.flatMap(([x, D], s) => Array.from({ length: 30 }, (_, i) => `${s * 30 + i + 1},${i + 1},${x},1000,${100 * s},130,900,5,2,10,${D === '' ? -1 : s},${D}`)).join('\n') + '\n');

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => { $('pxnm').value = '100'; $('useGpu').checked = false; $('zcolor').checked = false; });
  await page.setInputFiles('#file', { name: 'd.csv', mimeType: 'text/csv', buffer: csv });
  await page.waitForFunction(() => lastResult?.locs.length === 150 && srFull);
  await page.evaluate(() => {
    // Colour at each spot as the nearest turbo entry (0..1), null where it is black.
    window._t = async () => { await rerender(true); const cv = srFull.getContext ? srFull : null, mag = lastResult.mag, lut = getLUT('turbo'), out = [];
      for (const x of [10, 20, 30, 40, 50]) { const d = cv.getContext('2d').getImageData(Math.round(x * mag), Math.round(10 * mag), 1, 1).data, m = Math.max(d[0], d[1], d[2]);
        if (m < 20) { out.push(null); continue; }
        let best = 0, bd = 1e9; for (let i = 0; i < 256; i++) { const M = Math.max(lut[i * 3], lut[i * 3 + 1], lut[i * 3 + 2]); let e = 0; for (let k = 0; k < 3; k++) e += (d[k] / m - lut[i * 3 + k] / M) ** 2; if (e < bd) { bd = e; best = i; } }
        out.push(+(best / 255).toFixed(3)); }
      return out; };
    window._set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
  });
  const pos = (D, lo, hi) => (Math.log10(D) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo));
  const fits = (got, lo, hi) => got.every((v, i) => i === 4 ? v === null : v !== null && Math.abs(v - Math.min(1, Math.max(0, spots[i][1] > 0 ? pos(spots[i][1], lo, hi) : 0))) < 0.04);
  check('the row shows for localizations with a D, off by default', await page.evaluate(() => $('dcolorRow').style.display === 'flex' && !$('dcolor').checked));
  const before = await page.evaluate(() => [$('lut').value, $('zcolor').checked]);
  const a = await page.evaluate(async () => { _set('dcolor', true); return { t: await _t(), z: $('zcolor').checked, range: $('zrangeRow').style.display, lut: $('lut').value, info: $('srInfo').textContent }; });
  check('log scale over D plot min/max, both ends held, none without a D', fits(a.t, 0.004, 10), a);
  check('replaces the colour by depth', !a.z && a.range === 'none' && a.lut === 'turbo' && /mean D/.test(a.info), a);
  const b = await page.evaluate(async () => { _set('sptDPlotMin', 0.001); _set('sptDPlotMax', 100); return _t(); });
  check('a new D plot range is used', fits(b, 0.001, 100), b);
  const modes = await page.evaluate(async () => { const out = {}; _set('renderMode', 'precision'); out.precision = await _t(); _set('renderMode', 'fixed');
    const cv = { z: null }; const d = srDColor(0.001, 100), ref = [], G = pcPackLocs(lastResult.locs, lastResult.w, lastResult.h, d.field), col = srColorGetter(d.field);
    for (let i = 0; i < G.n; i++) ref.push(G.c[i] >= d.lo); out.pcDrawn = ref.filter(Boolean).length; return out; });
  check('render mode Localization precision', fits(modes.precision, 0.001, 100), modes.precision);
  check('point cloud: the 120 localizations with a D are in range', modes.pcDrawn === 120, modes.pcDrawn);
  const gpu = await page.evaluate(async () => { const e = await (_set('useGpu', true), getGpuEngine()); if (!e || !e.available) return null; const d = srDColor(0.001, 100), r = lastResult, args = [r.locs, r.w, r.h, r.mag, 10, 'turbo', 99.9, true, d.lo, d.hi, r.locs, d.field];
    const A = await renderSuperRes(...args), B = await renderSuperResGpu(e, ...args, 'fixed'); $('useGpu').checked = false;
    const x = A.getContext('2d').getImageData(0, 0, A.width, A.height).data, y = B.getContext('2d').getImageData(0, 0, B.width, B.height).data; let m = 0; for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - y[i])); return m; });
  if (gpu === null) console.log('  GPU: skipped (no WebGPU here)'); else check('the GPU draws the same image', gpu <= 3, gpu);
  const tilt = await page.evaluate(async () => { const c = view3dColorRange(); return { field: c.field, byD: c.byD }; });
  check('the tilted view colours by D too', tilt.byD && tilt.field === 'logD:0.001:100', tilt);
  const head = await page.evaluate(async t => { const f = new File([t], 'd.csv'), n = async dcolor => { const r = await window.webSMLM.analyze({ file: f, pxnm: 100, dcolor, zcolor: false, lut: 'turbo', useGpu: false, onLog: () => {} }), bm = await createImageBitmap(await (await fetch(r.reconstructionPng)).blob()), cv = new OffscreenCanvas(bm.width, bm.height); cv.getContext('2d').drawImage(bm, 0, 0);
      return [10, 50].map(x => Math.max(...cv.getContext('2d').getImageData(Math.round(x * 10), 100, 1, 1).data.slice(0, 3)) > 20); }; return [await n(false), await n(true)]; }, csv.toString());
  check('analyze({dcolor:true}): only localizations with a D are drawn', JSON.stringify(head) === '[[true,true],[true,false]]', head);
  // The D histogram: axis labelled in µm²/s at the decades; bars in the image's colours while it is coloured by D.
  const hist = await page.evaluate(async () => { const keep = lastSpt; _set('sptDPlotMin', 0.004); _set('sptDPlotMax', 10);
    lastSpt = { diffCoeffs: Array.from({ length: 400 }, (_, i) => 0.005 * 1.018 ** i), trackLengths: [] };
    const plot = () => { const doc = new DOMParser().parseFromString(renderPlotBothFormats(drawSptDHist).svgText, 'image/svg+xml');
      return { text: [...doc.querySelectorAll('text')].map(t => t.textContent), fills: new Set([...doc.querySelectorAll('rect')].map(q => q.getAttribute('fill')).filter(f => /^rgb\(/.test(f))).size }; };
    const on = plot(); drawSptDHist(); const title = $('rawTitle').textContent; _set('dcolor', false); const off = plot(); histView = { x0: -1, x1: 0 }; const zoom = renderPlotBothFormats(drawHistogram).svgText; _set('dcolor', true); lastSpt = keep;
    return { on, off, title, zoom: ['>0.2<', '>0.5<'].every(t => zoom.includes(t)) }; });
  const tr = await page.evaluate(() => { const keep = lastSpt; lastSpt = { diffCoeffs: Array.from({ length: 400 }, (_, i) => 0.005 * 1.018 ** i), trackLengths: [30, 30, 30, 30], nTracks: 4 }; $('dcolor').checked = false; drawSptDHist(); syncButtons(); const lut = $('lut').value;
    const at = () => { const d = $('raw').getContext('2d').getImageData(0, 0, $('raw').width, $('raw').height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 2] < 60) n++; return n; };   // red to yellow
    const plain = at(); $('sptShowTracksBtn').click(); const on = at(); _set('sptTracksColorByD', false); const magenta = at(); _set('sptTracksColorByD', true); $('srTracksOverlayBtn').click(); const hidden = at();
    $('dcolor').checked = true; $('lut').value = lut; lastSpt = keep; syncButtons(); return { plain, on, magenta, hidden }; });
  check('D histogram: bars in the track colours while tracks are shown by D', tr.on > 1000 && !tr.plain && !tr.magenta && !tr.hidden, tr);
  check('D histogram: labels 0.01, 0.1, 1, 10 and the unit µm²/s', ['0.01', '0.1', '1', '10', 'D (µm²/s)'].every(t => hist.on.text.includes(t)) && !hist.on.text.some(t => /log10|^-/.test(t)), hist.on.text);
  check('D histogram: bars in the image colours only while coloured by D', hist.on.fills > 10 && hist.off.fills === 0, [hist.on.fills, hist.off.fills]);
  check('D histogram: 2 and 5 labelled when zoomed in', hist.zoom, hist.title);
  const off = await page.evaluate(async () => { _set('dcolor', false); await _t(); return [$('lut').value, $('zcolor').checked]; });
  check('switching it off brings back the colour map and depth setting', JSON.stringify(off) === JSON.stringify(before), { off, before });
  const swap = await page.evaluate(async () => { _set('dcolor', true); _set('zcolor', true); await _t(); return [$('dcolor').checked, $('zrangeRow').style.display]; });
  check('Colour by depth ends it', swap[0] === false && swap[1] === 'block', swap);
  const gone = await page.evaluate(async () => { _set('dcolor', true); for (const L of lastResult.locs) L.D_coeff = undefined; clearDerivedSptState(); await _t(); return [$('dcolorRow').style.display, !!srFull._byD]; });
  check('tracks dropped: the row goes and the image is drawn without D', gone[0] === 'none' && !gone[1], gone);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-color-by-d', { results });
if (failures.length) { console.error(`Colour image by mean D: ${failures.length} FAILED`); process.exit(1); }
console.log('Colour image by mean D: PASS');
