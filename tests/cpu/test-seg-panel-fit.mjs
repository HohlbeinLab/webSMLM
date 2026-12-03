#!/usr/bin/env node
// The two image panels are capped to the visible viewer height (webSMLM.html, MODULE: pipeline updatePanelMaxHeight(), CSS
// canvas#raw/#sr max-height:var(--panel-max-h)): a tall or cropped image is FITTED inside a panel-wide, capped canvas (centred,
// black bars) instead of making the canvas, and the page, several screens tall. Real mouse on synthetic tall (39×337, 209×1800),
// wide (2048×200, stacked layout), square and 1024×768 images at 1600×1000 and 1894×1000, plus a short window and a phone width:
// the panels end inside the viewport, both canvases have the same height, the whole image is visible at fit, the canvas backing
// buffer is the CSS size × dpr (no multi-megapixel strip), a wheel zoom and a drag pan keep every pixel under the cursor on the
// right native pixel (read back from the drawn canvas, in the image and in the bars), a two-click crop on the tall image gives the
// region clicked, a plot keeps its own minimum, and a window resize re-caps and re-fits. CPU only.
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

// A checkerboard of 16×16 blocks (bright = 600 above a base of about 250), so the pixel drawn under the cursor says which block it is.
const BLOCK = 16, bright = (x, y) => (((x >> 4) + (y >> 4)) & 1) === 1;
const make = (W, H) => { const a = new Uint16Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a[y * W + x] = 200 + ((x * 7 + y * 3) % 50) + (bright(x, y) ? 600 : 0); return Buffer.from(encodeMultiFrameTiff16([a], W, H)); };
const SHAPES = [['tall 39×337', 39, 337], ['tall 209×1800', 209, 1800], ['wide 2048×200', 2048, 200], ['square 512×512', 512, 512], ['1024×768', 1024, 768]];

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  await page.evaluate(() => { window.__unhandled = []; addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason))); $('liveUpdate').checked = false; $('liveUpdate').dispatchEvent(new Event('change')); });
  const load = async (W, H) => {
    await page.evaluate(() => { window.__old = stack; });
    await page.setInputFiles('#file', { name: 'img.tif', mimeType: 'image/tiff', buffer: make(W, H) });
    await page.waitForFunction(([W, H]) => stack && stack !== window.__old && stack.w === W && stack.h === H && !$('runBtn').disabled, [W, H], { timeout: 60000 });
    await page.waitForFunction(() => srFull && rawFull, null, { timeout: 30000 });
    await page.waitForTimeout(500);   // the debounced refit
  };
  const geom = () => page.evaluate(() => {
    const box = id => { const c = $(id), r = c.getBoundingClientRect(), h4 = c.parentElement.querySelector('h4'); return { w: r.width, h: r.height, top: r.top, bottom: r.bottom, titleBottom: h4 ? h4.getBoundingClientRect().bottom : null, bw: c.width, bh: c.height, cw: c.clientWidth, ch: c.clientHeight }; };
    return { raw: box('raw'), sr: box('sr'), ih: innerHeight, iw: innerWidth, scrollY: scrollY, dpr: Math.min(2, devicePixelRatio || 1), stacked: $('canvases').classList.contains('stacked'),
      rawFit: rawView.atFit, srFit: view.atFit, rawFull: rawFull ? [rawFull.width, rawFull.height] : null, rawVisible: rawFull ? [rawFull.width * rawView.zoom, rawFull.height * rawView.zoom] : null, cap: getComputedStyle(document.documentElement).getPropertyValue('--panel-max-h').trim(),
      scrollH: document.documentElement.scrollHeight };
  });
  const near = (a, b, t = 1.01) => Math.abs(a - b) <= t;

  // ---- 1. The geometry of each shape at two viewports. ----
  for (const [vw, vh] of [[1600, 1000], [1894, 1000]]) {
    await page.setViewportSize({ width: vw, height: vh });
    for (const [name, W, H] of SHAPES) {
      await load(W, H);
      const g = await geom();
      const inside = g.stacked ? g.raw.titleBottom <= g.ih : g.raw.titleBottom <= g.ih && g.sr.titleBottom <= g.ih;
      record(`${vw}×${vh} ${name}: the panel ends inside the viewport${g.stacked ? ' (stacked: the first panel; the second is below by design)' : ''}`, inside, json({ ih: g.ih, rawTitle: g.raw.titleBottom, srTitle: g.sr.titleBottom, rawH: g.raw.h, cap: g.cap }));
      record(`${vw}×${vh} ${name}: both canvases have the same size, and the whole image is visible at fit (atFit)`,
        near(g.raw.h, g.sr.h) && near(g.raw.w, g.sr.w) && g.rawFit && g.srFit && g.rawVisible[0] <= g.raw.cw + 1 && g.rawVisible[1] <= g.raw.ch + 1 && (near(g.rawVisible[0], g.raw.cw, 2) || near(g.rawVisible[1], g.raw.ch, 2)), json(g));
      record(`${vw}×${vh} ${name}: the backing buffer is the CSS size × dpr (no oversized strip)`, g.raw.bw === Math.round(g.raw.cw * g.dpr) && g.raw.bh === Math.round(g.raw.ch * g.dpr) && g.raw.bw * g.raw.bh < 3e6, json({ bw: g.raw.bw, bh: g.raw.bh, cw: g.raw.cw, ch: g.raw.ch }));
      if (name.startsWith('square') || name.startsWith('1024')) record(`${vw}×${vh} ${name}: an image that already fits keeps its natural panel (height = width / aspect, no cap)`, near(g.raw.h, g.raw.w * H / W, 1.5), json({ h: g.raw.h, want: g.raw.w * H / W }));
    }
  }

  // ---- 2. The pixel under the cursor, in the image and in the bars, before and after a wheel zoom and a drag pan. ----
  await page.setViewportSize({ width: 1600, height: 1000 });
  const probe = async (W, H, tag) => {
    await page.mouse.move(5, 5); await page.waitForTimeout(200);   // no pointer over the canvas: its hover readout would cover pixels
    const out = await page.evaluate(({ W, H }) => {
      const cv = $('raw'), r = cv.getBoundingClientRect(), cw = cv.clientWidth, ch = cv.clientHeight, dpr = cv.width / cw, ctx = cv.getContext('2d');
      const native = (x, y) => rawClickToNative({ clientX: x, clientY: y });
      const bad = [], sw = cw / rawView.zoom, sh = ch / rawView.zoom, rnd = mulberry32(3);
      let tested = 0, inImage = 0, inBars = 0;
      for (let i = 0; i < 1500; i++) {
        const cx = r.left + 4 + rnd() * (r.width - 8), cy = r.top + 4 + rnd() * (r.height - 8), n = native(cx, cy);
        if (cx > r.right - 150 && cy > r.bottom - 50) continue;   // the scale bar's corner
        const fx = n.nx - Math.floor(n.nx), fy = n.ny - Math.floor(n.ny), px = rawView.zoom;
        // away from block and image borders (by at least 2 screen px) so one drawn pixel is unambiguous
        const nearEdge = v => { const m = v % 16; return Math.min(m, 16 - m) * px < 2.5; };
        const inside = n.nx >= 0 && n.nx < W && n.ny >= 0 && n.ny < H;
        if (inside && (nearEdge(n.nx) || nearEdge(n.ny) || n.nx < 2 / px || n.nx > W - 2 / px || n.ny < 2 / px || n.ny > H - 2 / px)) continue;
        if (!inside && ((n.nx > -2 / px && n.nx < W + 2 / px && n.ny > -2 / px && n.ny < H + 2 / px))) continue;
        const d = ctx.getImageData(Math.round((cx - r.left) / r.width * cw * dpr), Math.round((cy - r.top) / r.height * ch * dpr), 1, 1).data, lum = (d[0] + d[1] + d[2]) / 3;
        const want = inside ? ((((Math.floor(n.nx) >> 4) + (Math.floor(n.ny) >> 4)) & 1) === 1 ? 'bright' : 'dark') : 'black';
        const got = lum > 170 ? 'bright' : lum < 85 ? 'dark' : 'mid';
        tested++; inside ? inImage++ : inBars++;
        if (want === 'black' ? lum > 10 : want !== got) bad.push({ cx: Math.round(cx), cy: Math.round(cy), n: [+n.nx.toFixed(2), +n.ny.toFixed(2)], want, got, lum: Math.round(lum) });
      }
      return { tested, inImage, inBars, bad: bad.slice(0, 4), nBad: bad.length, zoom: rawView.zoom, view: [rawView.cx, rawView.cy] };
    }, { W, H });
    record(`${tag}: every sampled pixel on the drawn canvas is the native pixel the click mapping names (${out.inImage} in the image, ${out.inBars} in the bars)`, out.nBad === 0 && out.inImage >= 8 && out.inBars >= 0, json(out));
    return out;
  };
  const wheelAt = async (fx, fy, dy) => { const r = await page.evaluate(() => { const b = $('raw').getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; }); await page.mouse.move(r[0] + fx * r[2], r[1] + fy * r[3]); await page.mouse.wheel(0, dy); await page.waitForTimeout(250); };
  for (const [name, W, H] of [SHAPES[0], SHAPES[1], SHAPES[3]]) {
    await load(W, H);
    await probe(W, H, `${name} at fit`);
    const before = await page.evaluate(() => { const b = $('raw').getBoundingClientRect(), cx = b.left + b.width * 0.5, cy = b.top + b.height * 0.4; return { n: rawClickToNative({ clientX: cx, clientY: cy }), zoom: rawView.zoom }; });
    await wheelAt(0.5, 0.4, -400);
    const zoomed = await page.evaluate(() => { const b = $('raw').getBoundingClientRect(), cx = b.left + b.width * 0.5, cy = b.top + b.height * 0.4; return { n: rawClickToNative({ clientX: cx, clientY: cy }), zoom: rawView.zoom, atFit: rawView.atFit }; });
    record(`${name}: a wheel zoom keeps the pixel under the cursor (zoom ${before.zoom.toFixed(2)} → ${zoomed.zoom.toFixed(2)}, native ${before.n.nx.toFixed(1)},${before.n.ny.toFixed(1)} → ${zoomed.n.nx.toFixed(1)},${zoomed.n.ny.toFixed(1)})`,
      zoomed.zoom > before.zoom * 1.2 && !zoomed.atFit && Math.abs(zoomed.n.nx - before.n.nx) < 0.75 && Math.abs(zoomed.n.ny - before.n.ny) < 0.75, json({ before, zoomed }));
    await probe(W, H, `${name} after the wheel zoom`);
    // a drag pan of (60, 90) screen px moves the view by that many px / zoom
    const p0 = await page.evaluate(() => ({ cx: rawView.cx, cy: rawView.cy, zoom: rawView.zoom, rect: (() => { const b = $('raw').getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })() }));
    await page.mouse.move(p0.rect[0] + p0.rect[2] * 0.5, p0.rect[1] + p0.rect[3] * 0.5); await page.mouse.down(); await page.mouse.move(p0.rect[0] + p0.rect[2] * 0.5 - 60, p0.rect[1] + p0.rect[3] * 0.5 - 90, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(200);
    const p1 = await page.evaluate(() => ({ cx: rawView.cx, cy: rawView.cy }));
    const axisOk = (d0, d1, drag, size, extent) => size * p0.zoom <= extent + 0.5 ? d1 === d0 : (Math.abs((d1 - d0) - drag / p0.zoom) < 0.5 || (d1 !== d0 && Math.abs(d1 - d0) < drag / p0.zoom));
    const ext = await page.evaluate(() => [$('raw').clientWidth, $('raw').clientHeight]);
    record(`${name}: a drag pan moves the view by the drag / zoom on an axis the image overflows, leaves a narrower axis centred, and is clamped at the image ends`,
      axisOk(p0.cx, p1.cx, 60, W, ext[0]) && axisOk(p0.cy, p1.cy, 90, H, ext[1]), json({ p0, p1, ext }));
    await probe(W, H, `${name} after the pan`);
  }

  // ---- 3. A two-click crop on the tall image gives the region clicked. ----
  await load(209, 1800);
  const inv = ([nx, ny]) => page.evaluate(([nx, ny]) => { const cv = $('raw'), r = cv.getBoundingClientRect(), cw = cv.clientWidth, ch = cv.clientHeight, sw = cw / rawView.zoom, sh = ch / rawView.zoom;
    return [r.left + ((nx - rawView.cx) / sw + 0.5) * r.width, r.top + ((ny - rawView.cy) / sh + 0.5) * r.height]; }, [nx, ny]);
  const fitZoomOfTall = await page.evaluate(() => rawView.zoom);
  await page.click('#rawCropBtn');
  const a = await inv([40.5, 900.5]), b = await inv([120.5, 1400.5]);
  await page.mouse.click(a[0], a[1]); await page.mouse.click(b[0], b[1]);
  await page.waitForFunction(() => originalStack && stack.w < 209, null, { timeout: 30000 });
  await page.waitForTimeout(500);
  const crop = await page.evaluate(async () => ({ zoom: 0, x0: stack.cropX0, y0: stack.cropY0, x1: stack.cropX1, y1: stack.cropY1, w: stack.w, h: stack.h, first: (await stack.getFrames(0, 1))[0][0], orig: (await originalStack.getFrames(0, 1))[0] }));
  // The mouse reports whole CSS pixels, one of which is 1/zoom native pixels on the shrunk tall image: the region is the clicked one to that tolerance.
  const tol = Math.ceil(1 / fitZoomOfTall) + 1;
  record(`a two-click crop on the tall image gives the clicked region (x 40–121, y 900–1401, within ${tol} px: one screen px is ${(1 / fitZoomOfTall).toFixed(1)} native px) and its first pixel is the original one`,
    Math.abs(crop.x0 - 40) <= tol && Math.abs(crop.y0 - 900) <= tol && Math.abs(crop.x1 - 121) <= tol && Math.abs(crop.y1 - 1401) <= tol && crop.first === crop.orig[crop.y0 * 209 + crop.x0], json({ x0: crop.x0, y0: crop.y0, x1: crop.x1, y1: crop.y1, tol }));
  const gc = await geom();
  record('the cropped 81×501 image is fitted inside the capped panels too (inside the viewport, equal heights, atFit)', gc.raw.titleBottom <= gc.ih && near(gc.raw.h, gc.sr.h) && gc.rawFit && gc.srFit, json({ ih: gc.ih, title: gc.raw.titleBottom, h: [gc.raw.h, gc.sr.h] }));
  await page.click('#rawCropBtn'); await page.waitForFunction(() => !originalStack, null, { timeout: 30000 }); await page.waitForTimeout(400);

  // ---- 4. A plot keeps its own minimum; a short window and a phone width re-cap and re-fit. ----
  await page.evaluate(() => { computeHist('test', [1, 2, 3, 4, 5], 'px'); drawHistogram(); });
  const gp = await geom();
  record('a plot on the tall image\'s panel: the canvas keeps at least 320 px and stays inside the viewport', gp.raw.h >= 320 && gp.raw.titleBottom <= gp.ih, json({ h: gp.raw.h, title: gp.raw.titleBottom }));
  await page.evaluate(() => showFrame(0));
  await page.setViewportSize({ width: 1600, height: 700 }); await page.waitForTimeout(600);
  const gs = await geom();
  record('a shorter window (1600×700) re-caps the panels and re-fits the image', gs.raw.titleBottom <= gs.ih && near(gs.raw.h, gs.sr.h) && gs.rawFit && gs.srFit && gs.raw.h < 867, json({ ih: gs.ih, title: gs.raw.titleBottom, h: gs.raw.h, fit: gs.rawFit }));
  await page.setViewportSize({ width: 800, height: 900 }); await page.waitForTimeout(700);
  const gm = await geom();
  record('a phone-width window (800×900, one column): both canvases equal, at least 320 px, capped by the viewport, the image fitted', near(gm.raw.h, gm.sr.h) && gm.raw.h >= 320 && gm.raw.h <= gm.ih && gm.rawFit && gm.raw.bw * gm.raw.bh < 3e6, json({ h: [gm.raw.h, gm.sr.h], ih: gm.ih, fit: gm.rawFit }));
  await page.setViewportSize({ width: 1600, height: 1000 }); await page.waitForTimeout(500);
  const gb = await geom();
  record('back at 1600×1000 the cap follows the window again', gb.raw.titleBottom <= gb.ih && gb.raw.h > gs.raw.h, json({ before: gs.raw.h, now: gb.raw.h }));

  record('no unhandled promise rejection', json(await page.evaluate(() => window.__unhandled)) === '[]', json(await page.evaluate(() => window.__unhandled)));
} finally { await browser.close(); }

writeResults('test-seg-panel-fit', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Panel fit checks passed.');
