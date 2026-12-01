#!/usr/bin/env node
// Live streaming and segmentation models (webSMLM.html, MODULE: liveStreaming; spec §10): a source image pushed
// with window.webSMLM.liveStream.pushSourceImage() is segmented once with the selected model, never per chunk;
// the newest source wins; a source whose size differs from the streamed frames is refused with the logged text,
// at push time once frames are known, else at the first chunk. The page is served over http so the segmentation
// workers exist; log texts are read unwrapped from logHistory, never from the 80-column #logText.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeSingleFrameTiff16, makeSyntheticFrame } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, readLogLines } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

// Fixture A: native is the 33x29 frame size of the stream; ood (24x20) is the mismatching source.
const A = readCases(readFileSync(FIXTURES.A.cases));
const natA = A.meta.find(c => c.name === 'native'), oodA = A.meta.find(c => c.name === 'ood');
const W = natA.w, H = natA.h;
assert.deepEqual([W, H, oodA.w, oodA.h], [33, 29, 24, 20], 'fixture A native and ood sizes (the size checks below rely on them differing)');
const natPx = Uint16Array.from(A.t('native.input')), oodPx = Uint16Array.from(A.t('ood.input'));
const mirrorPx = natPx.map((_, i) => natPx[(Math.floor(i / W) + 1) * W - 1 - (i % W)]);   // a second 33x29 source with another mask
const tiff = (px, w, h) => Buffer.from(encodeSingleFrameTiff16(px, w, h));
const SRC = { a: tiff(natPx, W, H), b: tiff(mirrorPx, W, H), ood: tiff(oodPx, oodA.w, oodA.h) };
const chunk = i => tiff(makeSyntheticFrame(W, H, 20260914 + i), W, H);
const FILE_A = 'tiny-d2-bilinear-f16-1.0.0.safetensors', bA = b64(readFileSync(FIXTURES.A.model));
const MISMATCH = `!!! Load source image failed: image is ${oodA.w}×${oodA.h}, but the live stream is ${W}×${H}. Use an image of the same pixel dimensions.`;

const pageErrors = [];
const setup = async () => {
  const s = await launchPage({ headless: true, http: true });
  s.page.on('pageerror', e => pageErrors.push(e.message));
  await s.page.evaluate(async b => {
    window.__mk = (name, b64s) => new File([Uint8Array.from(atob(b64s), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));   // counters and paths below are the CPU's
    _segBypassMapCache = true;                                                      // every source runs the network
    await loadSegModel(__mk('tiny-d2-bilinear-f16-1.0.0.safetensors', b));
    $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change'));
  }, bA);
  assert.equal(await s.page.evaluate(() => paramValue('pxnm')), natA.pxnm, 'the sources assume Pixel size = fixture A native');
  return s;
};
const unhandled = page => page.evaluate(() => window.__unhandled);

// The bridge's own conduits: a file placed with setInputFiles(), then the no-argument call.
const pushChunk = async (page, i) => {
  await page.setInputFiles('#liveStreamChunkInput', { name: `chunk${i}.tif`, mimeType: 'image/tiff', buffer: chunk(i) });
  return page.evaluate(() => window.webSMLM.liveStream.pushChunk());
};
const pushSourceViaInput = async (page, name, buffer) => {
  await page.setInputFiles('#liveStreamSourceInput', { name, mimeType: 'image/tiff', buffer });
  return page.evaluate(() => window.webSMLM.liveStream.pushSourceImage());
};
// A core run on the encoded source (the app's own loader and settings), for comparison with the committed mask.
const coreLabels = (page, name, buf) => page.evaluate(async ({ name, b }) => {
  const st = await loadTiffFile(__mk(name, b), () => {}), img = (await st.getFrames(0, 1))[0];
  const r = await segmentWithModelCore(segSelectedModel(), img, st.w, st.h, { pxnm: paramValue('pxnm'), useGpu: false,
    fgThreshold: paramValue('segModelFgThreshold'), hMin: paramValue('segModelHMin'), memBudgetGB: paramValue('memBudgetGB') });
  return Array.from(r.labels);
}, { name, b: b64(buf) });
const maskNow = page => page.evaluate(() => segmentedImageLabels ? { source: segmentedImageLabels.source, w: segmentedImageLabels.w, h: segmentedImageLabels.h, arr: Array.from(segmentedImageLabels.arr) } : null);
const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
const count = page => page.evaluate(() => _segForwardCount);

let { browser, page } = await setup();
try {
  // 1. With a source image loaded, chunks never segment: one network run per pushed source. (Without one the session's newest
  //    streamed frame is segmented live: tests/livestream/test-live-stream-segmentation.mjs.)
  const n1 = await count(page);
  const r1 = await pushSourceViaInput(page, 'source.tif', SRC.a);
  await pushChunk(page, 0);
  const m1 = await page.evaluate(() => { window.__m1 = segmentedImageLabels; return { source: segmentedImageLabels && segmentedImageLabels.source, name: segSourceImage && segSourceImage.name, active: webSMLM.liveStream.isActive() }; });
  record('a pushed source is segmented once with the model, through the bridge conduit',
    (await count(page)) === n1 + 1 && m1.source === 'model' && m1.name === 'source.tif' && m1.active && r1.name === 'source.tif' && r1.w === W && r1.h === H && r1.cells > 0, json({ n1, now: await count(page), m1, r1 }));
  record('a successful push reports accepted: true', r1.accepted === true, json(r1));
  await pushChunk(page, 1); await pushChunk(page, 2);
  const c1 = await page.evaluate(() => ({ n: _segForwardCount, same: segmentedImageLabels === window.__m1, frames: liveStreamState.frameOffset }));
  record('two further chunks run no network and leave the mask alone', c1.n === n1 + 1 && c1.same && c1.frames === 3, json(c1));

  // 2. The newest source wins: both pushed back to back, then the older one pushed first and cancelled mid-run.
  const n2 = await count(page);
  const rs2 = await page.evaluate(([a, b]) => Promise.all([webSMLM.liveStream.pushSourceImage(__mk('a.tif', a)), webSMLM.liveStream.pushSourceImage(__mk('b.tif', b))]), [b64(SRC.a), b64(SRC.b)]);
  const ran2 = (await count(page)) - n2, mk2 = await maskNow(page);
  const name2 = await page.evaluate(() => segSourceImage.name), pending2 = await page.evaluate(() => segPending);
  const refA = await coreLabels(page, 'a.tif', SRC.a), refB = await coreLabels(page, 'b.tif', SRC.b);
  record('two sources back to back: the newest is the source and its mask is the core run on it',
    name2 === 'b.tif' && ran2 === 1 && !pending2 && mk2.source === 'model' && same(mk2.arr, refB) && !same(refA, refB), json({ name2, ran2, pending2, source: mk2.source, eqB: same(mk2.arr, refB), eqA: same(mk2.arr, refA) }));
  record('back to back: both calls resolve (the superseded one does not throw) and the newest reports accepted: true',
    Array.isArray(rs2) && rs2.length === 2 && rs2[0].name === 'a.tif' && rs2[1].name === 'b.tif' && rs2[1].accepted === true, json(rs2));
  const L2 = await readLogLines(page), before2b = L2.length, n2b = await count(page);
  await page.evaluate(async ([a, b]) => {
    const orig = segmentWithModelCore; let started; const go = new Promise(r => { started = r; });
    window.segmentWithModelCore = (...x) => { started(); return orig(...x); };
    try {
      const p1 = webSMLM.liveStream.pushSourceImage(__mk('a.tif', a));
      await go;                                                          // a's network run is under way
      const p2 = webSMLM.liveStream.pushSourceImage(__mk('b.tif', b));
      await Promise.all([p1, p2]);
    } finally { window.segmentWithModelCore = orig; }
  }, [b64(SRC.a), b64(SRC.b)]);
  const mk2b = await maskNow(page), L2b = (await readLogLines(page)).slice(before2b), ran2b = (await count(page)) - n2b;
  record('a source pushed while the older one runs the network: the older run is cancelled silently (one network run counted), the newest mask commits',
    (await page.evaluate(() => segSourceImage.name)) === 'b.tif' && mk2b.source === 'model' && same(mk2b.arr, refB) && !L2b.some(s => /failed/.test(s)) && ran2b === 1,
    json({ source: mk2b.source, eqB: same(mk2b.arr, refB), ran2b, L2b }));
  record('no unhandled rejection or page error through the back-to-back pushes', json(await unhandled(page)) === '[]' && pageErrors.length === 0, json({ unhandled: await unhandled(page), pageErrors }));

  // 3. A source of another size during a session: refused with the text, the previous source and mask stay.
  await page.evaluate(() => { window.__keep = { src: segSourceImage, labels: segmentedImageLabels, n: _segForwardCount }; });
  const L3a = (await readLogLines(page)).filter(s => s === MISMATCH).length;
  const r3 = await page.evaluate(b => webSMLM.liveStream.pushSourceImage(__mk('ood.tif', b)), b64(SRC.ood));
  const k3 = await page.evaluate(() => ({ sameSrc: segSourceImage === __keep.src, name: segSourceImage.name, sameLabels: segmentedImageLabels === __keep.labels, ran: _segForwardCount - __keep.n, pending: segPending }));
  record('a source of another size during a session: the logged text, the previous source and mask stay',
    (await readLogLines(page)).filter(s => s === MISMATCH).length === L3a + 1 && k3.sameSrc && k3.name === 'b.tif' && k3.sameLabels && k3.ran === 0 && !k3.pending, json({ k3, L3a }));
  record('the refused push resolves with accepted: false (an external driver can tell)', r3.accepted === false && r3.name === 'ood.tif', json(r3));

  // 5. A Blob without a name is called live-source.tif.
  const r5 = await page.evaluate(b => webSMLM.liveStream.pushSourceImage(new Blob([Uint8Array.from(atob(b), c => c.charCodeAt(0))])), b64(SRC.a));
  record('a Blob without a name becomes live-source.tif', r5.name === 'live-source.tif' && (await page.evaluate(() => segSourceImage.name)) === 'live-source.tif', json(r5));
  await page.setInputFiles('#liveStreamSourceInput', []);
  const noFile = await page.evaluate(() => webSMLM.liveStream.pushSourceImage().then(() => null, e => e.message));
  record('without an argument and with the input empty the call says what to do', /^webSMLM\.liveStream\.pushSourceImage\(\): no file/.test(noFile || ''), json(noFile));
  record('no unhandled rejection or page error on the first page', json(await unhandled(page)) === '[]' && pageErrors.length === 0, json({ unhandled: await unhandled(page), pageErrors }));
  await page.evaluate(() => webSMLM.liveStream.end());
  await browser.close();

  // 4. A source pushed before any chunk is checked against the first chunk, on a fresh page.
  ({ browser, page } = await setup());
  const r4 = await page.evaluate(b => webSMLM.liveStream.pushSourceImage(__mk('ood.tif', b)), b64(SRC.ood));
  const pre = await page.evaluate(() => ({ name: segSourceImage && segSourceImage.name, session: liveStreamState, source: segmentedImageLabels && segmentedImageLabels.source }));
  record('before any chunk the source is accepted whatever its size and segmented', pre.name === 'ood.tif' && pre.session === null && pre.source === 'model' && r4.w === oodA.w && r4.accepted === true, json({ pre, r4 }));
  const l4 = (await readLogLines(page)).length;
  await pushChunk(page, 0);
  const post = await page.evaluate(() => ({ src: segSourceImage, labels: segmentedImageLabels, w: liveStreamState.w, h: liveStreamState.h, pending: segPending, info: $('segSourceInfo').textContent }));
  const L4 = (await readLogLines(page)).slice(l4);
  record('the first chunk logs the mismatch and drops the source and its mask',
    L4.filter(s => s === MISMATCH).length === 1 && post.src === null && post.labels === null && post.w === W && post.h === H && !post.pending
    && post.info.startsWith('Segmenting: the newest streamed frame, live'), json({ post, L4 }));
  record('no unhandled rejection or page error on the second page', json(await unhandled(page)) === '[]' && pageErrors.length === 0, json({ unhandled: await unhandled(page), pageErrors }));
  await page.evaluate(() => webSMLM.liveStream.end());
} finally { await browser.close(); }

writeResults('test-segmodel-livestream', { results });
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Segmentation model live-stream checks passed.');
