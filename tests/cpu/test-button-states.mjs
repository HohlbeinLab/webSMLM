#!/usr/bin/env node
// Which buttons can be used in which state (BUTTON_RULES, busyStart()/busyEnd(), syncButtons()): nothing loaded, a
// movie, a running Localize, localizations, a localization file, a failed load; and the reason a greyed-out button's
// tooltip starts with.
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16, makeSyntheticFrame } from '../lib/mini-tiff.mjs';
import assert from 'node:assert/strict';

const W = 64, H = 48;
const movie = Buffer.from(encodeMultiFrameTiff16([0, 1, 2].map(i => makeSyntheticFrame(W, H, i + 3)), W, H)).toString('base64');
const { browser, page } = await launchPage({ headless: true });
const errors = []; page.on('pageerror', e => errors.push(e.message));
const on = () => page.evaluate(() => [...Object.keys(BUTTON_RULES), 'stopBtn'].filter(id => !$(id).disabled).sort());
const title = id => page.evaluate(id => $(id).title, id);
const has = (list, ids, want, what) => { for (const id of ids.split(' ')) assert.equal(list.includes(id), want, `${what}: ${id} should be ${want ? 'usable' : 'greyed out'}`); };
const LOAD = 'loadBtn loadSetBtn loadCalBtn segSourceBtn segLoadBtn';
const MOVIE = 'runBtn pcfoBtn gainOffsetFromPcfoBtn calBtn smfretLocateBtn segApplyBtn rawCropBtn rawPlayBtn gtLoadBtn saveImgBtn';
const LOCS = 'saveBtn tableBtn driftBtn nenaBtn frcBtn sptLocErrorFromNenaBtn sSmlmPreviewBtn sSmlmPairBtn sptTrackBtn';
const LATER = 'driftShowBtn sSmlmHistBtn sSmlmUnpairBtn calSaveBtn smfretPairingBtn smfretTimeTracesBtn smfretPlotTracesBtn smfretExportTracesBtn segShowBtn sptHistBtn sptShowTracksBtn sptShowTrackDataBtn sptSaveBtn liveStreamClearBtn';
const GT = 'viewGtBtn gtSaveBtn simShowBtn simSaveBtn';
try {
  assert.deepEqual(await page.evaluate(() => Object.keys(BUTTON_RULES).filter(id => !$(id))), [], 'every rule names a button');

  let s = await on();
  assert.deepEqual(s, `${LOAD} genBtn genCalBtn liveStreamConnectBtn psfPreviewBtn`.split(' ').sort(), 'nothing loaded');
  assert.match(await title('runBtn'), /^Needs a movie: Load data or Simulate movie\.\n\n\S/);
  assert.match(await title('nenaBtn'), /^Needs localizations: .*localization file\.\n\nEmpirical/);
  assert.match(await title('stopBtn'), /^Nothing is running\./);

  await page.evaluate(async () => { $('frames').value = 60; await runSimulation(); });
  s = await on();
  has(s, `${LOAD} ${MOVIE} ${GT} genBtn`, true, 'simulated movie'); has(s, `${LOCS} ${LATER} truthBtn stopBtn`, false, 'simulated movie');
  const own = await title('runBtn');
  assert.ok(!/^Needs/.test(own), 'a usable button shows its own tooltip only');

  // Localize running: Stop and the few read-only buttons.
  const during = await page.evaluate(async () => {
    const p = run(); await new Promise(r => setTimeout(r, 0));
    const o = { on: [...Object.keys(BUTTON_RULES), 'stopBtn'].filter(id => !$(id).disabled).sort(), title: $('pcfoBtn').title };
    await p; return o;
  });
  assert.ok(during.on.every(id => ['stopBtn', 'saveImgBtn', 'measureBtn'].includes(id)) && during.on.includes('stopBtn'), `during Localize: ${during.on}`);
  assert.match(during.title, /^Wait until Localize has finished, or press Stop\.\n\n/);

  s = await on();
  has(s, `${LOAD} ${MOVIE} ${GT} ${LOCS} truthBtn cropBtn measureBtn genBtn`, true, 'localized'); has(s, `${LATER} stopBtn`, false, 'localized');
  assert.equal(await title('runBtn'), own, 'the tooltip comes back unchanged');

  // Stop: greyed out at once, everything back afterwards.
  const stopped = await page.evaluate(async () => {
    const p = run(); await new Promise(r => setTimeout(r, 0)); requestStop();
    const o = { stop: $('stopBtn').disabled, title: $('stopBtn').title }; await p; o.run = $('runBtn').disabled; return o;
  });
  assert.ok(stopped.stop && /^Stopping\./.test(stopped.title) && !stopped.run, JSON.stringify(stopped));
  await page.evaluate(() => run());

  // A plot in the left window: no crop or playback there; its results switch their Show button on.
  await page.evaluate(() => correctDrift());
  s = await on(); has(s, 'driftShowBtn runBtn', true, 'after Correct drift'); has(s, 'rawCropBtn rawPlayBtn stopBtn', false, 'after Correct drift');
  await page.evaluate(() => showFrame(0));
  has(await on(), 'rawCropBtn rawPlayBtn', true, 'back on a frame');

  // Tracks and candidate pairs switch their own buttons on; a new Localize drops them.
  await page.evaluate(async () => { await runSptTrack(); await previewSSmlmPairs(); });
  has(await on(), 'sptHistBtn sptShowTracksBtn sptShowTrackDataBtn sptSaveBtn sSmlmHistBtn', true, 'after Track and Preview pairs');
  await page.evaluate(() => run());
  has(await on(), 'sptHistBtn sptSaveBtn sSmlmHistBtn driftShowBtn', false, 'after a new Localize');

  // An unreadable file leaves movie, localizations, ground truth and segmentation source alone.
  const n = await page.evaluate(() => lastResult.locs.length), before = await on();
  await page.evaluate(() => loadFiles([new File([new Uint8Array(4000).fill(7)], 'broken.tif')]));
  assert.deepEqual(await page.evaluate(() => [lastResult && lastResult.locs.length, stack.n, !!groundTruthEvents, !!simMovie, stackName]), [n, 60, true, true, 'webSMLM_simulated']);
  assert.deepEqual(await on(), before, 'an unreadable movie changes no button');
  await page.evaluate(() => loadFiles([new File(['a,b\n1,2\n'], 'broken.csv')]));
  assert.equal(await page.evaluate(() => lastResult.locs.length), n);
  assert.equal(await page.evaluate(() => logHistory.filter(e => /Load data failed: .* — the data loaded before is unchanged/.test(e.text)).length), 2);

  // While a movie is read Load data stays usable: a newer load replaces the one still reading.
  const loading = await page.evaluate(async b64 => {
    const f = name => new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], name);
    const a = loadMovieFiles([f('first.tif')]), o = { load: $('loadBtn').disabled, run: $('runBtn').disabled, kept: !!lastResult };
    await Promise.all([a, loadMovieFiles([f('second.tif')])]);
    return { ...o, name: stackName, runAfter: $('runBtn').disabled, busy: _busy.length };
  }, movie);
  assert.deepEqual(loading, { load: false, run: true, kept: true, name: 'second.tif', runAfter: false, busy: 0 });
  s = await on();
  has(s, `${LOAD} ${MOVIE}`, true, 'loaded movie'); has(s, `${LOCS} ${LATER} ${GT} truthBtn cropBtn`, false, 'loaded movie');

  // Sites of interest can be paired, listed and saved, but are not localizations of the frames.
  await page.evaluate(async () => { $('frames').value = 60; await runSimulation(); await locateSmfretSOI(); });
  s = await on();
  has(s, 'smfretTimeTracesBtn smfretPairingBtn tableBtn saveBtn sSmlmPreviewBtn sSmlmPairBtn', true, 'sites of interest');
  has(s, 'driftBtn nenaBtn frcBtn sptTrackBtn truthBtn smfretPlotTracesBtn', false, 'sites of interest');
  assert.match(await title('driftBtn'), /sites of interest/);
  await page.evaluate(async () => { $('smfretFretEnabled').checked = false; $('smfretFretEnabled').dispatchEvent(new Event('change')); await getSmfretTimeTraces(); });
  s = await on(); has(s, 'smfretPlotTracesBtn smfretExportTracesBtn', true, 'time traces'); has(s, 'smfretPairingBtn', false, 'Analyse FRET unticked');

  // Localizations without a movie.
  await page.evaluate(() => loadFiles([new File(['"id","frame","x [nm]","y [nm]","intensity [photon]"\n1,1,500,600,900\n2,1,900,900,800\n3,2,505,602,700\n'], 'locs.csv')]));
  s = await on();
  has(s, LOCS, true, 'localization file'); has(s, 'runBtn pcfoBtn calBtn smfretLocateBtn segApplyBtn rawCropBtn rawPlayBtn truthBtn gtLoadBtn', false, 'localization file');

  // Live streaming: the result can be inspected while it grows, what replaces it waits for Stop.
  await page.evaluate(async b64 => {
    const f = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'chunk.tif');
    $('detection_wavelet_thr').value = 1; await liveStreamPushChunkFile(f);
    if (!lastResult.locs.length) throw new Error('the streamed chunk has no localizations');
  }, movie);
  s = await on();
  has(s, 'stopBtn liveStreamClearBtn tableBtn driftBtn nenaBtn frcBtn loadBtn', true, 'streaming');
  has(s, 'saveBtn genBtn runBtn sSmlmPairBtn sptTrackBtn cropBtn', false, 'streaming');
  assert.match(await title('saveBtn'), /^Live streaming is running: press Stop/);
  await page.evaluate(() => requestStop());
  s = await on(); has(s, 'saveBtn genBtn sSmlmPairBtn sptTrackBtn', true, 'stream ended'); has(s, 'stopBtn', false, 'stream ended');

  assert.deepEqual(errors, []);
  console.log('Button states: PASS');
} finally { await browser.close(); }
