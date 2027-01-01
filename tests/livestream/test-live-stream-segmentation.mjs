#!/usr/bin/env node
// Live segmentation of a live-streaming session (webSMLM.html, MODULE: segmodel + liveStreaming): with Apply segmentation ticked and a
// model selected, the NEWEST streamed frame is segmented as the chunks arrive (no source image needed). Frames come through the page's own
// bridge conduit (#liveStreamChunkInput + webSMLM.liveStream.pushChunk(), the path the WebSocket handler also takes). Checked on the tiny
// fixture model, CPU only (no WebGPU): the live mask is the one-shot core's on that frame bit for bit; a chunk of several frames segments
// its newest one; frames that a newer one overtakes are skipped (the newest wins); the status lines; thresholds re-post-process from the
// cache; scrubbing back to a retained frame; a frame that has left the ring; Apply unticked and ticked again; a pushed source image
// still ends live mode and is segmented once, never per chunk; a stopped session, a new one and Clear start from an empty cache.
// The page is served over http so the segmentation workers exist; log texts are read unwrapped from logHistory.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { FIXTURES, b64, readCases, readLogLines } from '../lib/segmodel-fixture.mjs';

const results = [], failures = [];
const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ' — ' + detail}`); };
const json = v => JSON.stringify(v);

const A = readCases(readFileSync(FIXTURES.A.cases)), natA = A.meta.find(c => c.name === 'native');
const FILE_A = 'tiny-d2-bilinear-f16-1.0.0.safetensors', bA = b64(readFileSync(FIXTURES.A.model));
const W = natA.w, H = natA.h, NF = 24, nat = Uint16Array.from(A.t('native.input'));
function frameAt(f) {                                   // fixture A's native input, flipped, rolled and given seeded +-8 noise: every frame differs
  let s = (Math.imul(f + 1, 2654435761) >>> 0);
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const out = new Uint16Array(W * H), dx = (3 * f) % W, dy = (2 * f) % H;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let sx = (x + dx) % W, sy = (y + dy) % H;
    if (f & 1) sx = W - 1 - sx;
    if (f & 2) sy = H - 1 - sy;
    out[y * W + x] = Math.max(0, nat[sy * W + sx] + Math.round((rnd() - 0.5) * 16));
  }
  return out;
}
const FRAMES = Array.from({ length: NF }, (_, f) => frameAt(f));
const tiff = idx => Buffer.from(encodeMultiFrameTiff16(idx.map(i => FRAMES[i]), W, H));
const LIVE_LINE = /^Segmentation: live — the newest streamed frame is segmented with Tiny A 1\.0\.0 as the chunks arrive \(a frame that a newer one overtakes is skipped; cache up to \d+ MB\)\.$/;
const STATUS = /^Live \(stream\): frame (\d+)\/(\d+) · (\d+) of (\d+) segmented cells kept · (CPU workers|main thread) \d+ ms · cell splitting \d+ ms · cached (\d+) frames \(\d+\.\d MB\)/;
const SRC_LINE = 'Segmentation: live per-frame segmentation is off (a source image was loaded; the model segments it once).';

const pageErrors = [];
async function setup(extra = async () => {}) {
  const s = await launchPage({ headless: true, http: true });
  s.page.on('pageerror', e => pageErrors.push(e.message));
  await s.page.evaluate(() => {
    window.__mk = (name, b) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], name);
    window.__unhandled = [];
    addEventListener('unhandledrejection', e => window.__unhandled.push(String(e.reason && e.reason.message || e.reason)));
    $('useGpu').checked = false; $('useGpu').dispatchEvent(new Event('change'));      // CPU only: no WebGPU in this test
    _segBypassMapCache = true;                                                         // every live run goes through the network
  });
  await extra(s.page);
  await s.page.evaluate(async ([file, b]) => {
    await loadSegModel(__mk(file, b));
    $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change'));
  }, [FILE_A, bA]);
  assert.equal(await s.page.evaluate(() => paramValue('pxnm')), natA.pxnm, 'the frames assume Pixel size = fixture A native');
  return s;
}
const push = async (page, idx, name = `chunk-${idx.join('-')}.tif`) => {
  await page.setInputFiles('#liveStreamChunkInput', { name, mimeType: 'image/tiff', buffer: tiff(idx) });
  return page.evaluate(() => window.webSMLM.liveStream.pushChunk());
};
const shown = (page, f) => page.waitForFunction(f => { const i = segLiveInfo(); return !!(i.shown && i.shown.frame === f && !i.shown.stale && !i.pending); }, f, { timeout: 60000 });
const info = page => page.evaluate(() => segLiveInfo());
const runs = page => page.evaluate(() => _segForwardCount);
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const liveLabels = page => page.evaluate(() => Array.from(segLive.shown.labels));
// The core's one-shot run on a retained streamed frame, at the live settings, for comparison with the live mask.
const coreLabels = (page, f) => page.evaluate(async f => {
  const img = liveStreamState.rawFrames[f - liveStreamState.rawFrameBaseIdx];
  const r = await segmentWithModelCore(segSelectedModel(), img, liveStreamState.w, liveStreamState.h, { pxnm: paramValue('pxnm'), useGpu: false,
    fgThreshold: paramValue('segModelFgThreshold'), hMin: paramValue('segModelHMin'), memBudgetGB: paramValue('memBudgetGB') });
  return Array.from(r.labels);
}, f);
const logs = async (page, from = 0) => (await readLogLines(page)).slice(from);
const unhandled = page => page.evaluate(() => window.__unhandled);
const hold = page => page.evaluate(() => {              // holds the next network run until release()
  window.__orig = segmentWithModelCore; let go, started;
  window.__gate = new Promise(r => { go = r; }); window.__started = new Promise(r => { started = r; });
  window.__release = go; window.__held = false;
  window.segmentWithModelCore = async (...x) => { if (!window.__held && !x[4].maps) { window.__held = true; started(); await window.__gate; } return window.__orig(...x); };
});
const release = page => page.evaluate(() => { __release(); window.segmentWithModelCore = __orig; });

let { browser, page } = await setup();
try {
  // 1. The first chunk's frame.
  const l0 = (await readLogLines(page)).length, tStart = Date.now();
  await push(page, [0]);
  await shown(page, 0);
  const i1 = await info(page), st1 = await page.evaluate(() => ({ status: segModelInfoText().split('\n')[1], src: segSourceText(), n: _segForwardCount, base: liveStreamState.rawFrameBaseIdx }));
  const L1 = await logs(page, l0);
  record('a session with Apply and a model: the first chunk\'s frame is segmented live, one network run, stream mode, no source image',
    i1.live && i1.stream && i1.shown.frame === 0 && !i1.shown.stale && st1.n === 1 && i1.cachedFrames === 1 && await page.evaluate(() => segSourceImage === null), json({ i1, st1 }));
  record('its mask is the core\'s one-shot run on that frame, bit for bit', same(await liveLabels(page), await coreLabels(page, 0)), 'labels differ');
  const r0 = await runs(page);                            // the reference run above counts as one
  const m1 = STATUS.exec(st1.status);
  record('the status line says Live (stream), the frame, the cells and the cache; the info line says what is segmented; the live line is logged once',
    !!m1 && m1[1] === '1' && m1[2] === '1' && m1[6] === '1' && st1.src === 'Segmenting: the newest streamed frame, live (stream of 1 frame so far)' && L1.filter(s => LIVE_LINE.test(s)).length === 1, json({ st1, L1 }));

  // 2. Frames keep coming; nothing is prefetched; a chunk of several frames segments only its newest.
  await push(page, [1]); await shown(page, 1);
  await push(page, [2]); await shown(page, 2);
  const i2 = await info(page);
  record('every newest frame is segmented, none ahead (no prefetch): 2 more frames, 2 more runs, 3 cached', (await runs(page)) === r0 + 2 && i2.cachedFrames === 3 && i2.shown.frame === 2, json({ r0, runs: await runs(page), i2 }));
  await push(page, [3, 4, 5]); await shown(page, 5);
  const i3 = await info(page);
  record('a chunk of three frames: only its newest (frame 6) is segmented, the two before it are not', (await runs(page)) === r0 + 3 && i3.cachedFrames === 4 && i3.shown.frame === 5
    && await page.evaluate(() => !segLive.cache.map.has(segLiveKey(segSelectedModel(), 3, paramValue('pxnm'), segLive.rev, false)) && !segLive.cache.map.has(segLiveKey(segSelectedModel(), 4, paramValue('pxnm'), segLive.rev, false))), json({ runs: await runs(page), i3 }));

  // 3. The newest wins: frames that arrive while a run is under way are overtaken.
  await hold(page);
  await push(page, [6]);
  await page.evaluate(() => __started);
  const stale = await page.evaluate(() => { const i = segLiveInfo(); return { shown: i.shown, pending: i.pending, status: segModelInfoText().split('\n')[1] }; });
  record('while the newest frame computes, the nearest older mask shows as stale and the status line says so',
    stale.shown && stale.shown.stale === true && stale.shown.frame === 6 && stale.shown.srcFrame === 5 && stale.pending && /computing…/.test(stale.status) && /showing frame 6's mask/.test(stale.status), json(stale));
  await push(page, [7]); await push(page, [8]);
  await release(page);
  await shown(page, 8);
  const i4 = await info(page);
  record('frames 8 and 9 arrived while frame 7 ran: the newest (frame 9) is shown, frame 8 was skipped (never cached)',
    i4.shown.frame === 8 && await page.evaluate(() => !segLive.cache.map.has(segLiveKey(segSelectedModel(), 7, paramValue('pxnm'), segLive.rev, false))), json(i4));

  // The stream's status goes to the log at most once per 10 s, never once per mask.
  const liveLines = (await logs(page, l0)).filter(s => /^Live \(stream\): frame /.test(s)).length, secs = (Date.now() - tStart) / 1000;
  record('a stream logs its live frame line at most once per 10 s, not once per mask', liveLines >= 1 && liveLines <= 1 + Math.floor(secs / 10) && (await runs(page)) > liveLines, json({ liveLines, secs, runs: await runs(page) }));

  // 4. Thresholds re-post-process from the cache, no network.
  const n5 = await runs(page);
  await page.evaluate(() => { $('segModelFgThreshold').value = '0.4'; $('segModelFgThreshold').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => { const i = segLiveInfo(); return i.shown && i.shown.frame === 8 && !i.pending && segLive.shown.fgV === 0.4; });
  record('a threshold change re-posts the cached maps of the newest frame: no network run', (await runs(page)) === n5, json({ n5, now: await runs(page) }));
  await page.evaluate(() => { $('segModelFgThreshold').value = ''; $('segModelFgThreshold').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => { const i = segLiveInfo(); return i.shown && i.shown.frame === 8 && !i.pending && segLive.shown.fgV === 0; });

  // 5. Scrubbing back through the streaming scrubber.
  const scrubTo = f => page.evaluate(f => { const el = $('liveStreamScrub'); el.value = String(f); el.dispatchEvent(new Event('input', { bubbles: true })); }, f);
  const n6 = await runs(page);
  await scrubTo(1); await shown(page, 1);
  record('scrubbing back to a cached retained frame shows its mask at once: no run, and the stream stops following', (await runs(page)) === n6 && await page.evaluate(() => liveStreamState.followLive === false), json({ n6, now: await runs(page) }));
  await scrubTo(4); await shown(page, 4);
  record('scrubbing back to a retained frame that was never segmented computes it', (await runs(page)) === n6 + 1 && same(await liveLabels(page), await coreLabels(page, 4)), json({ n6, now: await runs(page) }));
  await push(page, [9]);
  const stay = await page.evaluate(() => ({ shown: segLiveInfo().shown.frame, frames: liveStreamState.frameOffset }));
  record('a new chunk while scrubbed back is retained and cached nothing: the view stays on the frame being inspected', stay.shown === 4 && stay.frames === 10, json(stay));
  await scrubTo(9); await shown(page, 9);

  // 6. Apply unticked and ticked again.
  const n7 = await runs(page);
  await page.evaluate(() => { $('applySegmentation').checked = false; $('applySegmentation').dispatchEvent(new Event('change')); });
  const off = await page.evaluate(() => ({ live: segLiveInfo().live, shown: segLiveInfo().shown, src: segSourceText() }));
  await push(page, [10]);
  record('Apply unticked: live mode off, the mask gone, the info line says what it would segment, a chunk runs nothing',
    off.live === false && off.shown === null && off.src === 'Not segmented yet — Apply segmentation would segment the newest streamed frame, live (stream of 10 frames so far)' && (await runs(page)) === n7, json({ off, runs: await runs(page) }));
  await page.evaluate(() => { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); });
  await shown(page, 10);
  record('Apply ticked again: the newest frame (frame 11) is segmented', (await runs(page)) === n7 + 1, json({ n7, now: await runs(page) }));

  // 7. The Watershed has no live mode in a session.
  await page.evaluate(() => selectSegMethod('watershed'));
  const ws = await page.evaluate(() => ({ live: segLiveInfo().live, src: segSourceText() }));
  record('the Watershed selected: no live mode, the info line says what to do',
    ws.live === false && ws.src === 'Segmenting: nothing while live streaming runs with the Watershed — choose a model, or load a source image to segment it', json(ws));
  await page.evaluate(() => selectSegMethod('model:' + [...segModels.keys()][0]));
  await shown(page, 10);

  // 8. A pushed source image: still segmented once, live mode ends with one line, chunks never segment.
  const l8 = (await readLogLines(page)).length;
  const src = await page.evaluate(b => webSMLM.liveStream.pushSourceImage(__mk('source.tif', b)), b64(tiff([12])));
  const n8 = await runs(page), L8 = await logs(page, l8);
  await push(page, [11]);
  record('a source image pushed into the session: live mode ends with its one line, the model segments the source once, a chunk after it runs nothing',
    src.accepted === true && L8.filter(s => s === SRC_LINE).length === 1 && (await info(page)).live === false && await page.evaluate(() => segmentedImageLabels.source === 'model' && segSourceImage.name === 'source.tif')
    && (await runs(page)) === n8, json({ src, L8, n8, now: await runs(page) }));
  record('no unhandled rejection or page error on the first page', json(await unhandled(page)) === '[]' && pageErrors.length === 0, json({ unhandled: await unhandled(page), pageErrors }));

  // 9. Stop keeps the retained frames: their masks stay, live mode goes on for them while they are scrubbed. A new session starts with an empty cache and
  // numbers its frames from 0; Clear does the same.
  await page.evaluate(() => { segSourceImage = null; segmentedImageLabels = null; segModelMapCache = null; segLiveStart(); });   // the source image belonged to the session; without one the newest frame is segmented live
  await shown(page, 11);
  const before = await page.evaluate(() => ({ rev: segLive.rev, cached: segLiveInfo().cachedFrames }));
  await page.evaluate(() => webSMLM.liveStream.end());
  const ended = await page.evaluate(() => ({ live: segLiveInfo().live, stream: segLiveInfo().stream, cached: segLiveInfo().cachedFrames, shown: segLiveInfo().shown && segLiveInfo().shown.frame, rev: segLive.rev, src: segSourceText(), kept: liveStreamKept() }));
  record('Stop keeps the retained frames\' masks: live mode stays on for them, the newest frame\'s mask stays shown, the info line says the stream is stopped',
    ended.live && ended.stream && ended.kept && ended.cached === before.cached && ended.shown === 11 && ended.rev === before.rev && /^Segmenting: the frame shown of the stopped stream, live as you scrub \(\d+ of 12 frames kept\)$/.test(ended.src), json({ before, ended }));
  const nStop = await runs(page);
  await scrubTo(3); await shown(page, 3);
  const nComputed = await runs(page), same3 = same(await liveLabels(page), await coreLabels(page, 3)), n3 = await runs(page);   // the reference run counts as one
  record('after Stop, scrubbing to a retained frame that was never segmented computes it, and its mask is the core run, bit for bit', nComputed === nStop + 1 && same3, json({ nStop, nComputed, same3 }));
  await scrubTo(11); await shown(page, 11);
  record('after Stop, scrubbing back to a cached frame shows its mask at once: no run', (await runs(page)) === n3, json({ n3, now: await runs(page) }));
  await page.evaluate(() => { $('segModelFgThreshold').value = '0.4'; $('segModelFgThreshold').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => { const i = segLiveInfo(); return i.shown && i.shown.frame === 11 && !i.pending && segLive.shown.fgV === 0.4; });
  record('after Stop, a threshold change re-posts the retained frame from its cached maps: no network run', (await runs(page)) === n3, json({ n3, now: await runs(page) }));
  await page.evaluate(() => { $('segModelFgThreshold').value = ''; $('segModelFgThreshold').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => { const i = segLiveInfo(); return i.shown && i.shown.frame === 11 && !i.pending && segLive.shown.fgV === 0; });
  await push(page, [13]);
  await shown(page, 0);
  const again = await page.evaluate(() => ({ rev: segLive.rev, cached: segLiveInfo().cachedFrames, frame: segLiveInfo().shown.frame, offset: liveStreamState.frameOffset }));
  record('a new session: the revision moved on, one cached frame, the first frame is number 1 again', again.rev > ended.rev && again.cached === 1 && again.frame === 0 && again.offset === 1, json({ ended, again }));
  await push(page, [14]); await shown(page, 1);
  await page.evaluate(() => document.getElementById('liveStreamClearBtn').click());
  const cleared = await page.evaluate(() => ({ cached: segLiveInfo().cachedFrames, offset: liveStreamState.frameOffset, live: segLiveInfo().live, stream: segLiveInfo().stream }));
  await push(page, [15]); await shown(page, 0);
  record('Clear: frame numbers and the cache start again, live mode goes on with the next chunk', cleared.cached === 0 && cleared.offset === 0 && cleared.live && cleared.stream && (await info(page)).shown.frame === 0, json({ cleared, now: await info(page) }));
  record('no unhandled rejection or page error through the session changes', json(await unhandled(page)) === '[]' && pageErrors.length === 0, json({ unhandled: await unhandled(page), pageErrors }));
  // 9b. A fresh load ends the stopped session's hold: from then on the movie's frames are segmented, not the stream's.
  await page.evaluate(() => webSMLM.liveStream.end());
  const heldAtEnd = await page.evaluate(() => liveStreamKept());
  await page.evaluate(async b => { await loadFiles([__mk('movie.tif', b)]); }, b64(tiff([0, 1, 2])));
  const fresh = await page.evaluate(() => ({ kept: liveStreamKept(), live: segLiveInfo().live, apply: $('applySegmentation').checked }));
  await page.evaluate(() => { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => { const i = segLiveInfo(); return i.live && !i.stream && i.shown && i.shown.frame === 0 && !i.shown.stale && !i.pending; }, null, { timeout: 60000 });
  record('a fresh load ends the stopped session\'s hold: its frames no longer own the live mask, and Apply ticked again segments the loaded movie, not the stream',
    heldAtEnd === true && fresh.kept === false && fresh.live === false && fresh.apply === false && await page.evaluate(() => segLiveSrc().stream === false && segLiveSrc().n === 3), json({ heldAtEnd, fresh }));
  await browser.close();

  // 9c. A CSV load replaces the data without going through initScrub(): it ends the hold too.
  ({ browser, page } = await setup(p => Promise.resolve()));
  await push(page, [16]); await shown(page, 0);
  await page.evaluate(() => webSMLM.liveStream.end());
  const heldAgain = await page.evaluate(() => liveStreamKept());
  const csv = ['frame,x [nm],y [nm],intensity [photon]', '1,100,100,500', '2,200,200,500'].join(String.fromCharCode(10));
  await page.evaluate(async b => { await loadFiles([__mk('locs.csv', b)]); }, b64(Buffer.from(csv)));
  const afterCsv = await page.evaluate(() => liveStreamKept());
  await page.evaluate(() => { $('applySegmentation').checked = true; $('applySegmentation').dispatchEvent(new Event('change')); });
  await page.waitForTimeout(600);
  const ticked = await page.evaluate(() => ({ live: segLiveInfo().live, wanted: segLiveWanted() }));
  record('a CSV load ends the hold of a stopped session too: ticking Apply afterwards does not start live mode on the retained stream frames',
    heldAgain === true && afterCsv === false && ticked.live === false && ticked.wanted === false, json({ heldAgain, afterCsv, ticked }));
  await browser.close();

  // 10. A frame that has left the ring: Budget raw movies 0 keeps one frame.
  ({ browser, page } = await setup(p => p.evaluate(() => { $('memgb').value = '0'; $('memgb').dispatchEvent(new Event('change')); })));
  await push(page, [0]); await shown(page, 0);
  await push(page, [1]); await shown(page, 1);
  const ring = await page.evaluate(() => ({ kept: liveStreamState.rawFrames.length, base: liveStreamState.rawFrameBaseIdx, frames: liveStreamState.frameOffset }));
  // The scrubber never goes below the ring's first frame, so ask for frame 1 (number 0) directly, as a stale request could.
  const nRing = await runs(page);
  await page.evaluate(() => { segLiveRequest(0); });
  await page.waitForFunction(() => !segLiveInfo().busy && !segLiveInfo().pending, null, { timeout: 10000 });
  const gone = await page.evaluate(() => ({ shown: segLiveInfo().shown && segLiveInfo().shown.frame, pending: segLiveInfo().pending, cached: segLiveInfo().cachedFrames }));
  record('a frame that has left the ring is asked for and skipped: no run, nothing cached, the live state stays sane, no error',
    ring.kept === 1 && ring.base === 1 && (await runs(page)) === nRing && gone.pending === false && gone.cached === 2 && json(await unhandled(page)) === '[]' && pageErrors.length === 0, json({ ring, gone, nRing }));
  await page.evaluate(() => webSMLM.liveStream.end());
} finally { await browser.close(); }

writeResults('test-live-stream-segmentation', { results });
console.log(`  ${results.filter(r => r.ok).length} passed, ${failures.length} failed`);
assert.equal(failures.length, 0, `failed: ${failures.join('; ')}`);
console.log('Live segmentation of a streaming session checks passed.');
