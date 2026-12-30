#!/usr/bin/env node
// Contrast "Auto" on the FTM-corrected view: the range comes from the corrected frame on screen (background removed, floored
// at Camera offset), not from the raw movie; switching between the raw and the corrected view sets each view's own range.
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

// 32×32, 21 frames: background 1000 ADU with a ±20 gradient, a 4×4 spot of +600 on frame 0 only (the temporal median removes the
// background, keeps the spot).
const W = 32, H = 32, N = 21, BG = 1000, SPOT = 600, OFFSET = 100;
const frames = Array.from({ length: N }, (_, f) => {
  const a = new Uint16Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a[y * W + x] = BG + Math.round(20 * (x / (W - 1) - 0.5));
  if (f === 0) for (let y = 14; y < 18; y++) for (let x = 14; x < 18; x++) a[y * W + x] += SPOT;
  return a;
});
const movie = Buffer.from(encodeMultiFrameTiff16(frames, W, H));

const { browser, page } = await launchPage({ headless: true });
try {
  await page.evaluate(o => { $('camoffset').value = String(o); $('camoffset').dispatchEvent(new Event('change')); }, OFFSET);
  await page.setInputFiles('#file', { name: 'ftm.tif', mimeType: 'image/tiff', buffer: movie });
  await page.waitForFunction(() => stack?.n === 21 && !$('runBtn').disabled);
  const range = () => page.evaluate(() => ({ black: rawBlack, white: rawWhite, max: rawContrastMax, shownMin: Math.min(...rawPixelData.arr), shownMax: Math.max(...rawPixelData.arr) }));
  const raw = await range();
  record('raw view: Black/White at the raw frame 1 min/max', raw.black >= BG - 20 && raw.white >= BG + SPOT - 20, json(raw));

  await page.evaluate(() => { $('ftmEnabled').checked = true; $('ftmEnabled').dispatchEvent(new Event('change')); $('ftmWindow').value = '11'; $('ftmWindow').dispatchEvent(new Event('change')); });
  await page.evaluate(() => toggleRawFtmView());
  const ftm = await range();
  record('switching to Show FTM corrected sets the corrected frame\'s own range (Black near Camera offset, not the raw background)',
    ftm.black === ftm.shownMin && ftm.white === ftm.shownMax && ftm.black < BG / 2 && ftm.white > ftm.black + SPOT / 2, json(ftm));

  await page.evaluate(() => { rawBlack = 900; rawWhite = 1100; syncRawContrastUI(); redrawRawContrast(); });
  await page.evaluate(() => autoRawContrast());
  const auto = await range();
  record('Auto on the FTM-corrected view restores the corrected frame\'s range', auto.black === auto.shownMin && auto.white === auto.shownMax && auto.white <= auto.max, json(auto));

  await page.evaluate(() => toggleRawFtmView());
  const back = await range();
  record('back to Show raw: the raw range again', back.black >= BG - 20 && back.white >= BG + SPOT - 20, json(back));
} finally { await browser.close(); }

writeResults('test-ftm-contrast', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
if (failures.length) { console.error('FTM contrast checks failed.'); process.exit(1); }
console.log('FTM contrast checks passed.');
