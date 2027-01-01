#!/usr/bin/env node
// Empty image panels (webSMLM.html, drawEmptyPanel()): the theme's panel colour and a line saying what to do next, at the start, with
// localizations only, after closing a PSF preview and in autorun; they follow theme and size and can't be saved. Images keep black.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — ${JSON.stringify(got)}`}`); };
const START = 'Load data, or press Simulate movie.', NONE = 'No reconstruction yet.', LOCS = 'No movie loaded, only localisations.';
const CSV = '"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n1,1,500,600,130,900,5,2,5\n2,2,2900,2700,130,900,5,2,5\n';

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  // Per canvas: the text written since the last fill of the whole canvas.
  await page.addInitScript(() => {
    window._txt = {}; const P = CanvasRenderingContext2D.prototype, fr = P.fillRect, ft = P.fillText;
    P.fillRect = function (x, y, w, h) { if (x === 0 && y === 0 && w >= this.canvas.clientWidth - 1) _txt[this.canvas.id] = []; return fr.apply(this, arguments); };
    P.fillText = function (t) { (_txt[this.canvas.id] ??= []).push(t); return ft.apply(this, arguments); };
    window._look = id => { const c = $(id), q = document.createElement('canvas'); q.width = q.height = 1; const g = q.getContext('2d'); g.fillStyle = plotColors().bg; g.fillRect(0, 0, 1, 1);
      const bg = [...g.getImageData(0, 0, 1, 1).data].join(), at = [...c.getContext('2d').getImageData(4, 4, 1, 1).data].join(); return { text: (_txt[id] || []).join(' '), grey: at === bg, at, css: getComputedStyle(c).backgroundColor }; };
    window._both = () => ({ raw: _look('raw'), sr: _look('sr'), save: $('saveImgBtn').disabled });
    window._until = async f => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 25)); return !!f(); };
  });
  const empty = (b, raw, sr) => b.raw.grey && b.sr.grey && b.raw.text === raw && b.sr.text === sr && b.save;
  const both = async (ms = 300) => { await page.waitForTimeout(ms); return page.evaluate(() => _both()); };
  const start = async (theme, query = '') => { await page.evaluate(t => localStorage.setItem('webSMLM_theme', t), theme); await page.goto(page.url().split('?')[0] + query); await page.waitForFunction(() => window.webSMLM?.analyze); return both(); };

  for (const theme of ['light', 'dark']) { const b = await start(theme); check(`start, ${theme} theme`, empty(b, START, NONE), b); }
  await page.evaluate(() => applyTheme('light'));
  const themed = await both(0); check('another theme: drawn again', empty(themed, START, NONE) && themed.raw.at !== '0,0,0,255', themed);
  const size = page.viewportSize(); await page.setViewportSize({ width: 390, height: 1200 });
  const small = await both(600); check('another size: drawn again', empty(small, START, NONE), small); await page.setViewportSize(size); await page.waitForTimeout(300);

  const busy = await page.evaluate(() => { const t = busyStart('Test'); refreshEmptyPanels(); const during = _both(); busyEnd(t); return { during, after: _both() }; });
  check('no text while something is calculated, back at its end', busy.during.raw.text === '' && busy.during.sr.text === '' && empty(busy.after, START, NONE), busy);

  await page.evaluate(async () => { $('simulation_psfModel').value = 'zernike'; await previewPsf(); }); await page.waitForTimeout(300);
  const psf = await page.evaluate(() => { const on = rawPsfView; closePsfPreview(); return { on, ..._both() }; });
  check('Preview PSF closed without a movie', psf.on && empty(psf, START, NONE), psf);

  const csv = await page.evaluate(async csv => { await loadFiles([new File([csv], 'a.csv')]); await _until(() => srFull); return _both(); }, CSV);
  check('a localization file: text in the left panel, the image on black', csv.raw.grey && csv.raw.text === LOCS && csv.sr.at === '0,0,0,255' && !csv.save, csv);

  const sim = await page.evaluate(async () => { const set = (k, v) => { $(k).value = v; }; set('simulation_structureType', 'uniform3D'); set('frames', 50); set('simulation_fov', 48); set('simulation_psfModel', 'gaussian');
    await runSimulation(); await _until(() => rawFull && srFull); return _both(); });
  check('Simulate movie: both panels show an image', !sim.raw.text.includes('Load data') && !sim.sr.text.includes('Press') && !sim.raw.grey, sim);
  const ran = await page.evaluate(async () => { const seen = new Set(); let on = true; (async () => { while (on) { for (const id of ['raw', 'sr']) for (const t of _txt[id] || []) if (/^(Press|Load data|No )/.test(t)) seen.add(t); await new Promise(r => setTimeout(r, 5)); } })();
    await run(); await _until(() => lastResult && srFull); await new Promise(r => setTimeout(r, 200)); on = false; return { n: lastResult.locs.length, seen: [...seen], ..._both() }; });
  check('Localize: no such text during or after it, the reconstruction on black', ran.n > 0 && !ran.seen.length && ran.sr.at === '0,0,0,255', ran);

  const headless = await page.evaluate(async csv => { const r = await analyze({ file: new File([csv], 'b.csv') }); applyHeadlessResultToSession(r); await _until(() => srFull); await new Promise(r => setTimeout(r, 200)); return _both(); }, CSV);
  check('a result of analyze() from a localization file', headless.raw.grey && headless.raw.text === LOCS, headless);

  const auto = await start('dark', '?autorun=1');
  check('autorun: its note in both panels', auto.raw.grey && auto.sr.grey && ['raw', 'sr'].every(k => auto[k].text.startsWith('autorun mode — no image output here')), auto);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); }

writeResults('test-empty-panels', { results });
if (failures.length) { console.error(`Empty panels: ${failures.length} FAILED`); process.exit(1); }
console.log('Empty panels: PASS');
