#!/usr/bin/env node
// Colour tracks/graphs by mean D and Colour map (tracking) (webSMLM.html, sptDColors()): one log scale over D plot min/max for the
// tracks on the reconstruction, the bars of the D histogram and the dots of the MSD plot. The histogram's axis is labelled in µm²/s.
// Tracks of three known D; CPU only.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — ${JSON.stringify(got)}`}`); };

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(async () => {
    window._set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    window._svg = fn => { const d = new DOMParser().parseFromString(renderPlotBothFormats(fn).svgText, 'image/svg+xml'), fills = s => [...d.querySelectorAll(s)].map(q => q.getAttribute('fill')).filter(f => /^rgb\(/.test(f));
      return { text: [...d.querySelectorAll('text')].map(t => t.textContent), bars: new Set(fills('rect')).size, dots: new Set(fills('circle')).size }; };
    const rnd = mulberry32(4), g = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd()), rows = [];
    for (let t = 0; t < 300; t++) { const s = Math.sqrt(2 * [0.03, 0.3, 3][t % 3] * 0.01) * 1000; let x = 500 + 19000 * rnd(), y = 500 + 19000 * rnd(); const f0 = 1 + 20 * t;
      for (let k = 0; k < 14; k++) { rows.push([rows.length + 1, f0 + k, x + 5 * g(), y + 5 * g(), 130, 900, 5, 2, 5].join()); x += s * g(); y += s * g(); } }
    _set('pxnm', 100); _set('frametime', 0.01); _set('sptLocError', 5); _set('sptSearchRange', 900); _set('useGpu', false);
    await loadFiles([new File(['"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n' + rows.join('\n')], 't.csv')]);
    while (!srFull) await new Promise(r => setTimeout(r, 50));
    await runSptTrack();
  });
  const sc = await page.evaluate(() => { const at = D => sptDColors().color(D), l = getLUT(paramValue('sptLut')), c = i => `rgb(${l[i * 3]},${l[i * 3 + 1]},${l[i * 3 + 2]})`;
    const out = [at(0.004) === c(0), at(-1) === c(0), at(10) === c(255), at(500) === c(255), at(0.3) === c(Math.round(255 * (Math.log10(0.3) - Math.log10(0.004)) / (1 - Math.log10(0.004))))]; return out; });
  check('log scale over D plot min/max, both ends held', sc.every(Boolean), sc);
  const on = await page.evaluate(() => ({ d: _svg(drawSptDHist), m: _svg(() => { computeSptMsd(); drawSptMsdPlot(); }), row: $('sptLutRow').style.display }));
  check('D histogram: labels 0.1, 1 and the unit µm²/s', ['0.1', '1', 'D (µm²/s)'].every(t => on.d.text.includes(t)) && !on.d.text.some(t => /log10|^-/.test(t)), on.d.text);
  check('coloured by default: D histogram bars and MSD dots, with the scale in the MSD plot', on.d.bars > 10 && on.m.dots > 50 && on.m.text.includes('D 0.004') && on.m.text.includes('10 µm²/s') && on.row !== 'none', on);
  const zoom = await page.evaluate(() => { drawSptDHist(); histView = { x0: -1, x1: 0 }; return renderPlotBothFormats(drawHistogram).svgText; });
  check('D histogram zoomed in: 2 and 5 labelled', ['>0.2<', '>0.5<'].every(t => zoom.includes(t)), '');
  const live = await page.evaluate(async () => { const px = () => { const d = $('raw').getContext('2d').getImageData(0, 0, $('raw').width, $('raw').height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 2] > d[i] + 90 && d[i + 1] > 40) n++; return n; };   // blue to cyan
    drawSptDHist(); const fire = px(); _set('sptLut', 'turbo'); const turbo = px(); computeSptMsd(); drawSptMsdPlot(); const t2 = px(); _set('sptLut', 'fire'); return { fire, turbo, msdTurbo: t2, msdFire: px() }; });
  check('another colour map repaints the plot on screen', live.turbo > 500 && live.fire < live.turbo / 10 && live.msdTurbo > 20 && live.msdFire < live.msdTurbo / 5, live);
  const over = await page.evaluate(async () => { _set('sptShowTracksPct', 100); $('sptShowTracksBtn').click(); await rerender(true);
    const seen = () => { const cv = $('sr'), set = new Set(), P = CanvasRenderingContext2D.prototype, s = P.stroke; P.stroke = function () { if (this.canvas === cv) set.add(this.strokeStyle); return s.apply(this, arguments); }; drawView(); P.stroke = s; return set.size; };
    const by = seen(), lut = $('lut').value; _set('sptTracksColorByD', false); return { by, plain: seen(), lut, row: $('sptLutRow').style.display }; });
  check('tracks: many colours, one when it is off; the image keeps its own colour map (Grey)', over.by > 30 && over.plain < 6 && over.lut === 'grey' && over.row === 'none', over);
  const off = await page.evaluate(() => ({ d: _svg(drawSptDHist), m: _svg(drawSptMsdPlot) }));
  check('off: plain bars and red dots', off.d.bars === 0 && off.m.dots === 0 && !off.m.text.includes('D 0.004'), off);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-track-colors', { results });
if (failures.length) { console.error(`Track colours: ${failures.length} FAILED`); process.exit(1); }
console.log('Track colours: PASS');
