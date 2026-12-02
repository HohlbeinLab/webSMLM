#!/usr/bin/env node
// Simulated live experiment: a movie of growing and dividing rod cells (made from a seed by the kit's `timelapse` command, with the
// training pipeline's optics and camera) is streamed into webSMLM THROUGH THE REAL MICRO-MANAGER and its webSMLM_Streaming plugin, while a
// segmentation model segments it. Frames reach Micro-Manager by a small BeanShell player script that you run once in its Script Panel
// (tests/lib/mm-player.bsh; sim-real-mm.mjs). Only with --mock does a test double play Micro-Manager's role, and then every window and the first
// line of the report say "MOCK Micro-Manager, not the real one". If the real chain is not ready the run says in plain words what is missing, asks
// (terminal and control window), waits up to --chain-wait-s seconds (default 300) and then SKIPs; it never falls back to the mock by itself.
//
//   node tests/livestream/sim-experiment.mjs --mode watch --seed 424242 --model <file.safetensors>
//   node tests/livestream/sim-experiment.mjs --mode auto  --seed 424242            (the dashboard's live:sim-experiment)
//   add --mock for the test double; --no-start-mm to stop it opening Micro-Manager when that is not running (it is never closed by this run)
//
//   --mode watch   A visible webSMLM window plus a small "Frame player for Micro-Manager" window: pause, resume, speed, skip frames, perturb the
//                  frames (noise, brightness drift and flicker, defocus blur) or set a wrong pixel size, and change any webSMLM parameter by
//                  hand. Nothing is scored; a status line runs in the terminal. After the last frame the stop is sent and FINISHED is shown
//                  (windows stay open); the run ends when you close any window, press Finish, or press Ctrl+C.
//   --mode auto    No human: a fixed plan of rows (the model's defaults, thresholds, Invert, GPU on/off, pixel size +-20 %, slow and fast frame
//                  rates, perturbations that move the data away from the training distribution), every row on a fresh page. Per frame
//                  scores against the ground truth (instance F1@0.5, mAP, foreground IoU, count error), and latency (frame sent to mask
//                  shown), skipped frames, queue depth, GPU adapter and heap. JSON plus an HTML report in tests/results/. Accuracy is
//                  deterministic for a seed; timing is not: they are reported apart. The bands (sim-experiment-bands.json) were written
//                  before the first run; they are readings, never pass/fail.
//
// Seeds: do NOT use 20261110 or 20261111. The models' training and validation scenes were made from the first and their test scenes from
// the second, so a movie made with either can repeat a scene the model saw and flatter the score (the generator prints a warning). Any
// other number is fine; the default is 424242.
//
// Two clocks: the movie's biology time (--dt-min minutes per frame at generation, --stride movie frames per streamed frame) and the
// playback rate (--fps, streamed frames per second). Two routes (--route live|source|both; auto compares both, watch uses live):
//   live    the app segments the newest streamed frame itself, as the chunks arrive (live mode of a streaming session: the newest wins,
//           a frame a newer one overtakes is skipped); this is what a real Micro-Manager stream gets.
//   source  every streamed frame is also pushed as a source image through window.webSMLM.liveStream.pushSourceImage and segmented once
//           (a source overtaken by a newer one is skipped). A source image cannot travel over the real WebSocket protocol, which carries
//           only TIFF chunks and a stop command, so only this harness (Playwright) can use it; it is kept to compare the two.
//
// Honest limits: with the real chain, acks and queue depth are between the plugin and the page and are not reported, perturbations act about
// 4 frames later (they are written ahead of the player), and the movie is played from files, not by a camera. The mock tests webSMLM's side of the
// protocol only, not Micro-Manager or the Java plugin. A model scored on images made like its training data shows self-consistency, not
// real-world quality: the perturbed rows move the data away from that, and --movie <folder> streams real frames (a folder with image/
// and, for scores, labels/; a missing folder is a SKIP).
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoRoot } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';
import { NO_PERTURB, SimSkip, describePerturb, ensureDeepbacs, ensureMovie, loadMovie, mothermachineDir } from '../lib/sim-movie.mjs';
import { mmChecks } from '../lib/mm-real.mjs';
import { startMockMM } from '../lib/sim-mock-mm.mjs';
import { DEFAULT_ROOT, ensureRealChain, startDetached, startRealMM } from '../lib/sim-real-mm.mjs';
import { appStatus, connectStream, decodeMask, drainArrivals, drainLive, findModels, installArrivalHook, installLiveHook, openApp, prepareApp, pushSource, readModelInfo, setControls, waitLiveIdle, waitStreamOpen } from '../lib/sim-page.mjs';
import { simReportWriter } from '../lib/sim-report.mjs';
import { quantile, scoreFrame, summarise } from '../lib/sim-score.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const BANDS = JSON.parse(readFileSync(join(HERE, 'sim-experiment-bands.json'), 'utf8'));
export const CIRCULARITY = 'The models were trained on images made like these (the same renderer, camera and rod shapes), so a good score here shows that the model '
  + 'agrees with its own training distribution, not that it works on a real microscope. The noise, blur, brightness and flicker rows move the data away from that '
  + 'distribution, and --movie <folder> streams real frames; read those, not the baseline row, for robustness.';

// --- arguments -------------------------------------------------------------------------------------------------------------------

export const CIRCULARITY_REAL = 'These are real frames (not made by the training pipeline), so this is not a check of the model against its own training data. They are few and '
  + 'not a time series (or, for the mother-machine set, have no usable ground truth: then only timing and counts are measured); read the accuracy against the number '
  + 'the model file records for the same kind of frames, not as a general score.';
const FLAGS = { seed: 'int', mode: 'str', route: 'str', fps: 'num', frames: 'int', stride: 'int', 'movie-frames': 'int', model: 'str', movie: 'str', real: 'str', html: 'str',
  gpu: 'str', 'px-nm': 'num', 'dt-min': 'num', 'doubling-min': 'num', workers: 'int', rows: 'str', 'high-perf-gpu': 'bool', localise: 'bool',
  'list-rows': 'bool', help: 'bool', 'no-autostart': 'bool', headless: 'bool', mock: 'bool', 'no-start-mm': 'bool', 'chain-wait-s': 'int' };

export function parseArgs(argv) {
  // The dashboard's inputs arrive as WEBSMLM_SIM_SEED and WEBSMLM_SIM_MODEL (a flag on the command line beats them).
  const envSeed = process.env.WEBSMLM_SIM_SEED, o = { seed: /^\d+$/.test(envSeed || '') ? parseInt(envSeed, 10) : 424242, mode: 'auto', route: null, fps: 2, movieFrames: 120, frames: null, stride: null, model: process.env.WEBSMLM_SIM_MODEL || null, movie: null, html: null, gpu: 'on',
    pxNm: null, dtMin: null, doublingMin: null, workers: 8, rows: null, highPerf: false, localise: false, listRows: false, help: false, autostart: true, headless: false, mock: false, startMm: true, chainWaitS: 300 };
  for (let i = 0; i < argv.length; i++) {
    let [k, v] = argv[i].startsWith('--') ? argv[i].slice(2).split(/=(.*)/s) : [null];
    if (!(k in FLAGS)) throw new Error(`unknown argument ${argv[i]} (see --help)`);
    if (FLAGS[k] === 'bool') v = 'true'; else if (v === undefined) v = argv[++i];
    if (v === undefined) throw new Error(`--${k} needs a value`);
    const val = FLAGS[k] === 'int' ? parseInt(v, 10) : FLAGS[k] === 'num' ? Number(v) : v;
    if ((FLAGS[k] === 'int' || FLAGS[k] === 'num') && !Number.isFinite(val)) throw new Error(`--${k} needs a number, got "${v}"`);
    const key = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (k === 'no-autostart') o.autostart = false; else if (k === 'no-start-mm') o.startMm = false; else if (k === 'high-perf-gpu') o.highPerf = true; else o[key] = val;
  }
  if (!['watch', 'auto'].includes(o.mode)) throw new Error('--mode is watch or auto');
  if (o.real !== undefined && !['deepbacs', 'deepbacs-px79', 'mothermachine'].includes(o.real)) throw new Error('--real is deepbacs, deepbacs-px79 or mothermachine');
  if (o.real !== undefined && o.movie) throw new Error('--real and --movie are alternatives: choose one');
  if (o.route !== null && !['live', 'source', 'both'].includes(o.route)) throw new Error('--route is live, source or both');
  if (o.route === null) o.route = o.mode === 'watch' ? 'live' : 'both';       // auto compares both; watch follows the real path
  if (o.mode === 'watch' && o.route === 'both') o.route = 'live';
  if (!['on', 'off'].includes(o.gpu)) throw new Error('--gpu is on or off');
  return o;
}

// The frames streamed: movie frames start, start + stride, ... (frames of them, as many as the movie has).
export function frameIndices(n, frames, stride) {
  const out = [];
  for (let k = 0; k < frames && k * stride < n; k++) out.push(k * stride);
  return out;
}

// --- the plan of auto mode ------------------------------------------------------------------------------------------------------------

// One row = one fresh page and one pass of the stream. kind: baseline | setting | rate | domain-shift. Fields: settings (webSMLM controls by id),
// pxnmFactor (the Pixel size field is the movie's times this: a wrong pixel size), fps, perturb (laid on the frames before they are sent; noise in
// counts as a fraction of the camera's full scale).
export function buildPlan(movie) {
  const fs = 2 ** (movie.meta.bits || 16) - 1;
  const row = (id, description, kind, spec = {}) => ({ id, description, kind, ...spec });
  return [
    row('baseline', 'the model at its own defaults', 'baseline'),
    row('fg-low', 'Model foreground threshold 0.35', 'setting', { settings: { segModelFgThreshold: 0.35 } }),
    row('fg-high', 'Model foreground threshold 0.65', 'setting', { settings: { segModelFgThreshold: 0.65 } }),
    row('hmin-low', 'Model seed dynamics 0.3', 'setting', { settings: { segModelHMin: 0.3 } }),
    row('hmin-high', 'Model seed dynamics 0.7', 'setting', { settings: { segModelHMin: 0.7 } }),
    row('invert', 'Invert intensity on', 'setting', { settings: { segModelInvert: true } }),
    row('gpu-off', 'Use GPU acceleration off (CPU workers)', 'setting', { settings: { useGpu: false } }),
    row('px-minus20', 'Pixel size -20 % (a wrong pixel size)', 'setting', { pxnmFactor: 0.8 }),
    row('px-plus20', 'Pixel size +20 % (a wrong pixel size)', 'setting', { pxnmFactor: 1.2 }),
    // Inside the model's trained range (65-160 nm/px) a different Pixel size changes nothing: the network is not told the scale, it is only
    // resampled when the size lies outside the range. These two leave it (movie at about 102 nm/px).
    row('px-minus50', 'Pixel size -50 % (outside the trained range: the image is resampled)', 'setting', { pxnmFactor: 0.5 }),
    row('px-plus70', 'Pixel size +70 % (outside the trained range: the image is resampled)', 'setting', { pxnmFactor: 1.7 }),
    row('fps-slow', 'slow acquisition, 0.5 frames/s', 'rate', { fps: 0.5 }),
    row('fps-fast', 'fast acquisition, 10 frames/s', 'rate', { fps: 10 }),
    row('noise-low', 'added noise, sd 0.3 % of full scale', 'domain-shift', { perturb: { noiseSd: 0.003 * fs } }),
    row('noise-high', 'added noise, sd 1 % of full scale', 'domain-shift', { perturb: { noiseSd: 0.01 * fs } }),
    row('brightness-drift', 'brightness drifting +40 % over the movie', 'domain-shift', { perturb: { brightnessDriftPct: 40 } }),
    row('flicker', 'brightness flicker, sd 10 % per frame', 'domain-shift', { perturb: { flickerPct: 10 } }),
    row('blur-1.5', 'defocus blur, sigma 1.5 px', 'domain-shift', { perturb: { blurSigmaPx: 1.5 } }),
    row('blur-3', 'defocus blur, sigma 3 px', 'domain-shift', { perturb: { blurSigmaPx: 3 } }),
  ];
}

// --- one row -------------------------------------------------------------------------------------------------------------------------

const wait = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out waiting for ${what}`)), ms))]);
const stats = v => ({ n: v.length, p50: quantile(v, 0.5), p95: quantile(v, 0.95), max: v.length ? Math.max(...v) : null });

// --- the stream source: the REAL Micro-Manager (the default) or, only with --mock, a test double --------------------------------------------------------

export const MOCK_LABEL = 'MOCK Micro-Manager, not the real one';
const needSource = ctx => { if (ctx.source !== 'real' && ctx.source !== 'mock') throw new Error('ctx.source must be "real" or "mock": nothing here falls back to the mock by itself'); return ctx.source; };
export async function startSource(ctx, opts) {
  const { movie, indices } = ctx;
  return needSource(ctx) === 'mock' ? startMockMM({ movie, indices, ...opts }) : startRealMM({ movie, indices, root: ctx.mmRoot || DEFAULT_ROOT, ...(ctx.pluginUrl ? { url: ctx.pluginUrl } : {}), ...opts });   // pluginUrl: a test's plugin double
}
// Connects the page to the source and waits until it is open: the mock sees the page connect; the real plugin does not tell this side, so the page is asked.
export async function connectSource(ctx, page, src) {
  await connectStream(page, src.url);
  if (needSource(ctx) === 'mock') await src.waitConnected(); else await waitStreamOpen(page);
}
// Once per run: says which source is used, and for the real one brings the chain to ready (opens Micro-Manager when it is not running, asks for what only the
// owner can do, waits a bounded time) or throws a SimSkip naming what is missing. -> {kind, label, ...} for the report and the control window.
export async function ensureChain(ctx, log, ask = () => {}) {
  if (needSource(ctx) === 'mock') { log(`${MOCK_LABEL} (--mock): a test double, the real chain is not used`); return { kind: 'mock', label: MOCK_LABEL }; }
  const args = ctx.args, root = ctx.mmRoot || DEFAULT_ROOT;
  if (args.startMm !== false && process.platform === 'win32') {
    const items = await mmChecks(ctx.chainDeps), inst = items.find(i => i.id === 'mm-install'), run = items.find(i => i.id === 'mm-running');
    if (inst && inst.ok && run && !run.ok) {
      startDetached(join(inst.dir, 'ImageJ.exe'), [], inst.dir);
      const t = 'Micro-Manager was not running, so I opened it (it stays open when this run ends; I never close it). If it shows a start-up dialog (hardware configuration), please click OK there.';
      log(t); ask(t);
    }
  }
  const waitS = args.chainWaitS ?? 300, r = await ensureRealChain({ log, ask, waitMs: waitS * 1000, root, deps: ctx.chainDeps });   // chainDeps: a test's fake machine
  if (!r.ready) throw new SimSkip(`the real Micro-Manager chain is not ready after ${waitS} s: ${r.problems.join(' | ')} — do that, or run with --mock (a labelled test double, not the real one)`);
  const get = id => r.items.find(i => i.id === id), jar = get('mm-plugin').jar;
  return { kind: 'real', label: `real Micro-Manager ${get('mm-install').version || '2.x'} + plugin ${jar ? jar.sha12 : '?'}`, mmVersion: get('mm-install').version, pluginSha12: jar ? jar.sha12 : null, player: r.player };
}

// Pairs each frame that was sent with the arrival that has the same pixels (the hash), so a lost or reordered frame cannot shift the others; a frame without a
// hash (it cannot be decoded here) is paired by order. -> rec => arrival | null
export function matchArrival(arrivals) {
  const byHash = new Map(arrivals.filter(a => a.hash).map(a => [a.hash, a]));
  return rec => (rec.hash ? byHash.get(rec.hash) : arrivals[rec.i]) || null;
}

// Streams the movie once into a fresh page and returns the row's accuracy and timing. ctx: {movie, indices, args, modelPath, headless}.
// route: `live` (the app segments each streamed frame itself: the newest wins; a frame is "skipped" when a newer one overtook it before its mask
// was shown) or `source` (every streamed frame is also pushed as a source image, segmented once; a source overtaken by a newer one is skipped).
export async function runRow(ctx, row, log = () => {}, route = ctx.args.route === 'both' ? 'live' : ctx.args.route) {
  const { movie, indices, args, modelPath } = ctx;
  const fps = row.fps ?? args.fps, perturb = { ...NO_PERTURB, ...(row.perturb || {}) };
  const { browser, page } = await openApp({ html: args.html || undefined, headless: ctx.headless, highPerfGpu: args.highPerf || undefined });
  const pending = [], heap = [], liveEvents = [], arrivals = [];
  let src = null, sampler = null;
  try {
    const px = (movie.meta.pixelNm ?? args.pxNm ?? 100) * (row.pxnmFactor ?? 1);
    await prepareApp(page, { modelPath, localise: args.localise, settings: { pxnm: Math.round(px * 100) / 100, useGpu: args.gpu === 'on', ...(row.settings || {}) } });
    if (route === 'live') await installLiveHook(page);
    await installArrivalHook(page);
    if (ctx.pageSetup) await ctx.pageSetup(page);       // a test's hook into the page (e.g. to slow the network down)
    src = await startSource(ctx, { fps, perturb, onSend: rec => {
      if (route === 'source') pending.push({ rec, p: pushSource(page, rec.name, rec.bytes).then(r => ({ r, doneAt: performance.now() }), error => ({ error, doneAt: performance.now() })) });
    } });
    await connectSource(ctx, page, src);
    const sample = () => page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null).then(h => heap.push(h), () => {});
    await sample();
    sampler = setInterval(() => { sample(); drainArrivals(page).then(a => arrivals.push(...a), () => {}); if (route === 'live') drainLive(page).then(e => liveEvents.push(...e), () => {}); }, 1000);
    const t0 = performance.now();
    src.start();
    await withTimeout(src.done, (indices.length / fps + 60) * 1000, 'the movie to finish streaming');
    // Every frame sent has arrived (its record appears once the page has handled the chunk and made the frame's hash, and the request for its mask follows the
    // handling) or is lost (the real chain can lose frames, the mock cannot): only then does "idle" mean the last mask is shown or overtaken.
    for (let i = 0; i < 600; i++) { arrivals.push(...await drainArrivals(page)); if (arrivals.length >= src.sent.length) break; await wait(100); }
    let results = [];
    if (route === 'source') results = await withTimeout(Promise.all(pending.map(x => x.p)), 10 * 60 * 1000, 'the last masks');
    else { await waitLiveIdle(page); await wait(100); liveEvents.push(...await drainLive(page)); }
    const seconds = (performance.now() - t0) / 1000;
    await src.stop(15000);
    clearInterval(sampler);
    const st = await appStatus(page);
    // One outcome per streamed frame, whichever route: its latency (frame sent -> mask shown, ms) and mask, or neither when it was skipped.
    // A received frame is matched to its movie frame by its pixels (the hash), never by arrival order; a frame that cannot be decoded here has no hash (compressed
    // real frames, mock only) and is matched by order.
    const byFrame = new Map(liveEvents.map(e => [e.frame, e])), arrFor = matchArrival(arrivals);
    const outcomes = src.sent.map((rec, k) => {
      const arrival = arrFor(rec);
      if (route === 'live') { const e = arrival && byFrame.get(arrival.frame); return { rec, arrival, latency: e ? e.at - rec.sentEpoch : null, mask: e ? e.mask : null }; }
      const res = results[k];
      if (res.error) { log(`  ! frame ${rec.frame}: ${res.error.message}`); return { rec, arrival, latency: null, mask: null }; }
      return res.r.mine ? { rec, arrival, latency: res.doneAt - rec.sentAt, mask: res.r.mask } : { rec, arrival, latency: null, mask: null };   // not mine: overtaken by a newer source
    });
    const perFrame = [], scored = [], lat = [], latPerFrame = [], ack = [], arr = [];
    let skipped = 0, lost = 0;
    for (const { rec, arrival, latency, mask } of outcomes) {
      if (rec.ackAt !== null) ack.push(rec.ackAt - rec.sentAt);
      if (arrival) arr.push(arrival.at - rec.sentEpoch); else lost++;
      latPerFrame.push(latency);
      if (latency === null) { skipped++; continue; }
      lat.push(latency);
      if (mask && rec.labels) {
        const s = scoreFrame(rec.labels, decodeMask(mask));
        scored.push(s);
        perFrame.push({ frame: rec.frame, nGt: s.nGt, nPred: s.nPred, f1_50: s.f1_50, mAP: s.mAP, fgIou: s.fgIou, countError: s.countError });
      }
    }
    const queue = src.sent.map(r => r.queue).filter(q => q !== null);   // the real chain's queue is the plugin's and the page's: not readable from here
    const first = src.sent[0]?.sentAt, last = src.sent[src.sent.length - 1]?.sentAt;
    return {
      status: 'ok', id: row.id, description: row.description, kind: row.kind, route, source: ctx.source,
      settings: { ...(row.settings || {}), pxnm: px, fps, perturb: describePerturb(perturb) },
      accuracy: { summary: summarise(scored), perFrame },
      timing: { fps, latencyMs: stats(lat), arrivalMs: stats(arr), ackMs: stats(ack), latencyPerFrameMs: latPerFrame, received: arrivals.length, lost, sent: src.sent.length, scored: perFrame.length, skipped,
        queueMax: queue.length ? Math.max(...queue) : (ctx.source === 'real' ? null : 0), queueMean: queue.length ? queue.reduce((a, b) => a + b, 0) / queue.length : null, adapter: st.adapter, useGpu: st.useGpu,
        heapMB: { start: heap[0] ?? null, peak: Math.max(...heap.filter(x => x !== null), 0), end: heap[heap.length - 1] ?? null }, durationS: seconds,
        achievedFps: first !== undefined && last > first ? (src.sent.length - 1) / ((last - first) / 1000) : null, segInfo: st.segInfo },
    };
  } finally {
    if (sampler) clearInterval(sampler);
    if (src) src.close();
    await browser.close().catch(() => {});
  }
}

// --- readings against the bands -----------------------------------------------------------------------------------------------------

export function computeReadings(rows, modelInfo, bands = BANDS, refSet = 'synth-test') {
  // The numbers the model file records for the matching set: its synthetic test scenes for a simulated movie, its DeepBacs test frames for those.
  const ref = (modelInfo.sets && modelInfo.sets[refSet]) || { F1_50: modelInfo.synthF1 ?? null, mAP: modelInfo.synthMAP ?? null };
  modelInfo = { ...modelInfo, synthF1: ref.F1_50, synthMAP: ref.mAP };
  const ok = rows.filter(r => r.status === 'ok');
  const add = (r, name, value, band, within) => (r.readings ||= []).push({ name, value, band, status: value === null || value === undefined || Number.isNaN(value) ? 'n/a' : within ? 'within' : 'outside' });
  for (const r of ok) {
    r.readings = [];
    const base = ok.find(b => b.kind === 'baseline' && b.route === r.route);     // a row is read against the baseline of its own route
    const s = r.accuracy.summary, t = r.timing, period = 1000 / t.fps, B = bands.accuracy;
    if (r === base) {
      // One-sided on purpose: a higher score than the recorded one is within (a sparse early movie is an easier case than the 330-cell synthetic scenes).
      if (modelInfo.synthF1 !== null) add(r, 'F1@0.5 against the model\'s own synth-test number', s.pooled.F1_50, `>= ${(modelInfo.synthF1 - B.baseline.F1_50_within_of_model_synth_test).toFixed(3)} (recorded ${modelInfo.synthF1.toFixed(3)} - ${B.baseline.F1_50_within_of_model_synth_test}; higher is within)`, s.pooled.F1_50 >= modelInfo.synthF1 - B.baseline.F1_50_within_of_model_synth_test);
      if (modelInfo.synthMAP !== null) add(r, 'mAP against the model\'s own synth-test number', s.pooled.mAP, `>= ${(modelInfo.synthMAP - B.baseline.mAP_within_of_model_synth_test).toFixed(3)} (recorded ${modelInfo.synthMAP.toFixed(3)} - ${B.baseline.mAP_within_of_model_synth_test}; higher is within)`, s.pooled.mAP >= modelInfo.synthMAP - B.baseline.mAP_within_of_model_synth_test);
      add(r, 'foreground IoU', s.perFrameMean.fgIou, `>= ${B.baseline.fgIou_min}`, s.perFrameMean.fgIou >= B.baseline.fgIou_min);
      add(r, '|count error|', s.perFrameMean.absCountError, `<= ${B.baseline.absCountError_max}`, s.perFrameMean.absCountError <= B.baseline.absCountError_max);
    } else if (base) {
      const drop = base.accuracy.summary.pooled.F1_50 === null || s.pooled.F1_50 === null ? null : base.accuracy.summary.pooled.F1_50 - s.pooled.F1_50;
      add(r, 'F1@0.5 drop from the baseline row', drop, `<= ${B.otherRows.F1_50_drop_from_baseline_max}`, drop <= B.otherRows.F1_50_drop_from_baseline_max);
    }
    add(r, 'latency p95 / frame period', t.latencyMs.p95 === null ? null : t.latencyMs.p95 / period, `<= ${bands.timing.latencyP95_max_frame_periods}`, t.latencyMs.p95 / period <= bands.timing.latencyP95_max_frame_periods);
    add(r, 'skipped fraction', t.sent ? t.skipped / t.sent : null, `<= ${bands.timing.skippedFraction_max}`, t.skipped / t.sent <= bands.timing.skippedFraction_max);
    add(r, 'queue depth max', t.queueMax, `<= ${bands.timing.queueMax_max}`, t.queueMax <= bands.timing.queueMax_max);
  }
  return rows;
}

// --- auto mode -------------------------------------------------------------------------------------------------------------------------

export async function auto(ctx, log) {
  const chain = await ensureChain(ctx, log);       // a SimSkip here (the real chain is not ready) is the run's SKIP, with what to do
  const t0 = performance.now(), all = buildPlan(ctx.movie).filter(r => ctx.movie.meta.decodable || !r.perturb);   // frames that cannot be decoded cannot be perturbed
  if (!ctx.movie.meta.decodable) log('(these frames are compressed or colour TIFFs: the perturbation rows are left out)');
  const plan = ctx.args.rows ? all.filter(r => ctx.args.rows.split(',').includes(r.id)) : all;
  if (!plan.length) throw new Error(`--rows matches no row; the rows are ${all.map(r => r.id).join(', ')}`);
  const rows = [], both = ctx.args.route === 'both';
  // `both`: every row runs on the live route (the app segments the streamed frames itself); the baseline and the two rate rows also run on the
  // source route (each frame pushed as a source image) so the two ways to segment a stream are compared where it matters.
  const todo = plan.flatMap(row => both
    ? [[row, 'live'], ...(row.kind === 'baseline' || row.kind === 'rate' ? [[{ ...row, id: `${row.id} (source)` }, 'source']] : [])]
    : [[row, ctx.args.route]]);
  for (const [row, route] of todo) {
    log(`row ${row.id}${both || ctx.args.route !== 'live' ? ` [${route}]` : ''}: ${row.description}`);
    try { rows.push(await runRow(ctx, row, log, route)); } catch (e) {
      if (e instanceof SimSkip) throw e;
      rows.push({ status: 'error', id: row.id, description: row.description, kind: row.kind, route, error: e.message });
      log(`  ! ${row.id} failed: ${e.message}`);
    }
    const r = rows[rows.length - 1];
    if (r.status === 'ok') log(`  F1@0.5 ${r.accuracy.summary.pooled.F1_50 === null ? 'n/a (no ground truth)' : r.accuracy.summary.pooled.F1_50.toFixed(3)}  mAP ${r.accuracy.summary.pooled.mAP === null ? 'n/a' : r.accuracy.summary.pooled.mAP.toFixed(3)}  latency p50 ${Math.round(r.timing.latencyMs.p50)} ms  p95 ${Math.round(r.timing.latencyMs.p95)} ms  skipped ${r.timing.skipped}/${r.timing.sent}  adapter ${r.timing.adapter}`);
  }
  computeReadings(rows, ctx.modelInfo, BANDS, ctx.movie.meta.refSet || 'synth-test');
  // A stream the segmentation cannot follow (most often the CPU) leaves few scored frames: say so next to the numbers.
  const lagging = rows.filter(r => r.status === 'ok' && r.timing.sent && r.timing.skipped / r.timing.sent > 0.5)
    .map(r => `Row ${r.id} [${r.route}]: ${r.timing.skipped} of ${r.timing.sent} frames were skipped (the newest wins): the segmentation (${r.timing.adapter}) cannot follow ${r.timing.fps} frames/s, so its accuracy covers only the ${r.timing.scored} frames that were segmented; give such a row a lower rate, for example --rows ${r.id.replace(/ \(source\)$/, '')} --fps 0.2.`);
  const h = ctx.movie.header, cells = h ? h.frame_records.map(x => x.n_cells) : [];
  const data = {
    kind: 'sim-experiment', startedAt: new Date().toISOString(), mode: 'auto', source: chain, seed: ctx.movie.meta.seed ?? ctx.args.seed, fps: ctx.args.fps, stride: ctx.stride, framesStreamed: ctx.indices.length,
    route: ctx.args.route, movie: { dir: basename(ctx.movie.dir), frames: ctx.movie.n, pixelNm: ctx.movie.meta.pixelNm, dtMin: ctx.movie.meta.dtMin, hash: ctx.movie.meta.hash ?? null, simulated: ctx.movie.meta.simulated, cellsFirst: cells[0] ?? null, cellsLast: cells[cells.length - 1] ?? null },
    model: { file: basename(ctx.modelPath), ...ctx.modelInfo }, realSet: ctx.movie.meta.simulated ? null : { label: ctx.movie.meta.label, hasTruth: ctx.movie.hasTruth, refSet: ctx.movie.meta.refSet }, app: { html: ctx.args.html ? basename(ctx.args.html) : 'webSMLM.html (working tree)' },
    circularity: ctx.movie.meta.simulated ? CIRCULARITY : CIRCULARITY_REAL, bands: BANDS, rows,
    gpu: { seconds: rows.filter(r => r.status === 'ok' && r.timing.useGpu && !/CPU|none/.test(r.timing.adapter)).reduce((s, r) => s + r.timing.durationS, 0), adapters: [...new Set(rows.filter(r => r.status === 'ok').map(r => r.timing.adapter))] },
    notes: [...lagging, 'Localisation of the streamed brightfield frames is switched off (uniform box filter at its maximum threshold) unless --localise is given, so the segmentation is measured on its own.',
      'Lineage consistency is not scored: the app has no tracker across frames, so its labels carry no identity from frame to frame.',
      'A frame is counted as skipped when a newer one overtook it before its mask was shown (live route) or when its source image was overtaken by a newer one (source route): the newest wins in both; neither the plugin nor the mock slows down for the page.',
      ...(chain.kind === 'mock' ? [`${MOCK_LABEL}: a WebSocket server playing the plugin's role. It tests webSMLM's side of the protocol only, not Micro-Manager or the Java plugin; run without --mock for the real chain.`,
        'Latency is the wall-clock time from the frame being sent over the WebSocket to its mask being set in the page (live) or to the source-image call returning (source).']
        : ['Source: the REAL Micro-Manager chain. The frame player script (tests/lib/mm-player.bsh) put each frame into a Micro-Manager datastore and display at the playback rate and the real webSMLM_Streaming plugin streamed it: the plugin looks for NEW displays twice a second and then sends every frame at once, so frames faster than 2 per second are not held back by that polling, but frames put in before it found the display would be lost (the player waits 1.5 s).',
          'Latency starts when the player put the frame into Micro-Manager (the player\'s clock), so it includes Micro-Manager, the plugin\'s TIFF encoding and the WebSocket; arrivalMs is the part up to the page receiving the frame. Frames are matched to the movie by their pixels (a hash), so a frame lost on the way is counted as lost, not mistaken for another.',
          'Acks and queue depth are between the plugin and the page and cannot be read from outside: they are not reported for the real chain. The plugin\'s TIFF carries no pixel size: the Pixel size field was set by the harness.',
          'Perturbations are made by the harness and written about 4 frames ahead of the player, so a row\'s perturbation (set before the stream starts) covers every frame.']),
      ...(ctx.movie.meta.simulated ? [] : ['Real frames: ground truth only where the folder has labels/.'])],
  };
  const out = writeResults('sim-experiment', data, { reportWriter: simReportWriter, durationMs: performance.now() - t0 });
  log(`results: ${out}`);
  return { data, bad: rows.every(r => r.status !== 'ok') };
}

// --- watch mode -------------------------------------------------------------------------------------------------------------------------

// The control window. Real source: "Frame player for Micro-Manager" (it controls the player that feeds the real Micro-Manager); mock: it says so in its title and
// its heading. #ask shows what the owner is asked to do (open Micro-Manager, click Run on the player, ...) and is hidden when there is nothing to ask.
const controlPage = mock => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${mock ? 'MOCK Micro-Manager (not the real one)' : 'Frame player for Micro-Manager'}</title>
<style>:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1b;--line:#bbb;--ask:#fff3cd}@media(prefers-color-scheme:dark){:root{--bg:#161616;--fg:#e8e8e8;--line:#444;--ask:#4a3b00}}
body{background:var(--bg);color:var(--fg);font:14px system-ui,sans-serif;margin:0;padding:16px;max-width:520px}h1{font-size:18px}fieldset{border:1px solid var(--line);margin:10px 0;padding:8px 12px}
label{display:flex;justify-content:space-between;gap:10px;margin:5px 0}input[type=number]{width:90px}button{margin:2px 4px 2px 0;padding:4px 10px}#st{font-family:ui-monospace,monospace;white-space:pre-wrap;border:1px solid var(--line);padding:8px}
#ask{display:none;white-space:pre-wrap;background:var(--ask);border:2px solid #c90;padding:8px;margin:8px 0;font-weight:600}</style></head><body>
<h1>${mock ? 'MOCK Micro-Manager, not the real one' : 'Frame player for Micro-Manager'}</h1><div id="ask"></div><div id="st">…</div>
<fieldset><legend>Stream</legend><button onclick="go('pause')">Pause</button><button onclick="go('resume')">Resume</button>
<label>Frames per second <input id="fps" type="number" step="0.1" min="0.05" value="2"><button onclick="go('fps',+fps.value)">Set</button></label>
<label>Skip frames <input id="skip" type="number" min="1" value="10"><button onclick="go('skip',+skip.value)">Skip</button></label></fieldset>
<fieldset><legend>Perturb the frames (new frames only${mock ? '' : ', a few frames later'})</legend>
<label>Noise, sd in % of full scale <input id="noise" type="number" step="0.1" min="0" value="0"></label>
<label>Brightness drift over the movie, % <input id="drift" type="number" step="5" value="0"></label>
<label>Flicker, sd % per frame <input id="flick" type="number" step="1" min="0" value="0"></label>
<label>Defocus blur, sigma px <input id="blur" type="number" step="0.5" min="0" value="0"></label>
<button onclick="go('perturb',{noise:+noise.value,drift:+drift.value,flick:+flick.value,blur:+blur.value})">Apply</button></fieldset>
<fieldset><legend>webSMLM</legend><label>Pixel size, times the true one <input id="pxf" type="number" step="0.05" min="0.2" value="1"><button onclick="go('pxnm',+pxf.value)">Set</button></label></fieldset>
<fieldset><legend>Run</legend><button onclick="go('finish')">Finish</button> ends the run and closes these windows (so does closing any window); Micro-Manager stays open</fieldset>
<script>
async function go(cmd,arg){await fetch('/cmd',{method:'POST',body:JSON.stringify({cmd,arg})});}
async function tick(){try{const s=await (await fetch('/state')).json();document.getElementById('st').textContent=s.text;const a=document.getElementById('ask');a.textContent=s.ask?'PLEASE:\\n'+s.ask:'';a.style.display=s.ask?'block':'none'}catch(e){}}
setInterval(tick,500);tick();
</script></body></html>`;

// How a watch run ends. The movie plays to its last frame; the run then FINISHES: the stop is sent as the plugin sends it (the mock does; the real plugin sends
// its own when Stop is pressed in its window, which this run does not do), and the control window and the terminal say so with numbers. The windows stay open
// to look at. The run itself ENDS only when the owner says so (closing ANY window, Finish in the control window, Ctrl+C) or the dashboard's Stop kills the
// process tree: every one of them closes the browser and returns, so no browser outlives the run and the dashboard row does not stay "running". Micro-Manager,
// which this run may have opened, is never closed.
// hooks (for tests): onReady({browser, page, ctl, mock (the source), controlUrl, end}) once the stream is connected, before it starts; onFinished(summary).
const finishedText = f => `FINISHED: ${f.sent} frames sent, ${f.received} received by webSMLM (${f.lost} lost on the way), ${f.shown} masks shown, ${f.overtaken} masks overtaken (a newer frame came first), last mask `
  + `${f.lastMs === null ? '–' : Math.round(f.lastMs) + ' ms after its frame was sent'}. `
  + (f.real ? 'No stop was sent: the real plugin sends it when Stop is pressed in its window. ' : `The stop was sent and the page ${f.stopAck ? 'answered stopAck' : 'did not answer'}. `)
  + 'The windows stay open: close any window or press Finish to end this run.';
export async function watch(ctx, log, hooks = {}) {
  const { movie, indices, args, modelPath } = ctx;
  const { browser, page } = await openApp({ html: args.html || undefined, headless: !!args.headless, highPerfGpu: args.highPerf || undefined });
  let over = null, finished = null, src = null, server = null, ctl = null, poll = null, ticker = null, endRun, askText = '', chain = null;
  const ended = new Promise(r => { endRun = r; });
  const end = why => { if (!over) { over = why; endRun(why); } };
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK'], onSignal = s => end(s === 'SIGINT' ? 'Ctrl+C' : s);   // SIGBREAK: Windows only
  for (const s of signals) process.once(s, onSignal);
  browser.on('disconnected', () => end('the browser closed'));
  page.on('close', () => end('the webSMLM window was closed'));
  // What the page received and showed. A received frame is tied to its movie frame by its pixels (hash), a mask to the frame it was made for; an event whose
  // frame has not been matched yet waits for the next drain.
  const shown = new Set(), received = new Set(), last = { ms: null, name: null }, sentRecs = [], recByHash = new Map(), frameRec = new Map(), pendingEv = [], pending = [];
  const drain = async () => {
    for (const a of await drainArrivals(page).catch(() => [])) { received.add(a.frame); const r = a.hash ? recByHash.get(a.hash) : sentRecs[a.frame]; if (r) frameRec.set(a.frame, r); }
    pendingEv.push(...await drainLive(page).catch(() => []));
    const keep = [];
    for (const e of pendingEv) { const r = frameRec.get(e.frame); if (r) { shown.add(e.frame); last.ms = e.at - r.sentEpoch; last.name = `frame ${e.frame + 1}`; } else keep.push(e); }
    pendingEv.length = 0; pendingEv.push(...keep);
  };
  const quiet = p => Promise.race([Promise.resolve(p).catch(() => {}), wait(1500)]);   // closing never takes the run hostage
  const finish = async () => {
    if (!over) over = 'an error';
    clearInterval(poll); clearInterval(ticker); for (const s of signals) process.off(s, onSignal);
    if (src) { if (!finished) await quiet(src.stop(1000)); src.close(); }
    server && server.close();
    await quiet(browser.close());
  };
  try {
    const px = movie.meta.pixelNm ?? args.pxNm ?? 100, mock = ctx.source === 'mock';
    const fs = 2 ** (movie.meta.bits || 16) - 1;
    server = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/cmd') {
        let body = ''; for await (const c of req) body += c;
        const { cmd, arg } = JSON.parse(body || '{}');
        if (cmd === 'finish') end('Finish was pressed in the control window');
        else if (cmd === 'pxnm') await setControls(page, { pxnm: Math.round(px * arg * 100) / 100 });
        else if (src) {
          if (cmd === 'pause') src.pause(); else if (cmd === 'resume') src.resume(); else if (cmd === 'fps') src.setFps(arg); else if (cmd === 'skip') src.skip(arg);
          else if (cmd === 'perturb') src.setPerturb({ noiseSd: arg.noise / 100 * fs, brightnessDriftPct: arg.drift, flickerPct: arg.flick, blurSigmaPx: arg.blur, seed: 1 });
        }
        res.writeHead(204); res.end(); return;
      }
      if (req.url === '/state') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: statusText(), ask: askText })); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(controlPage(mock));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const n = v => (v === null || v === undefined ? 'n/a' : v);
    const body = () => {
      if (!src) return ['starting: opening webSMLM and checking Micro-Manager …'];
      const s = src.state();
      return [`frame ${s.sent}/${s.n} (movie frame ${s.frame}${s.bioMin === null ? '' : `, ${s.bioMin.toFixed(0)} min of biology`})`,
        `streaming ${s.paused ? 'PAUSED' : `at ${s.fps} frames/s`} · acked ${n(s.acked)} · queue ${n(s.queue)} · skipped by you ${s.skipped}`,
        `received ${received.size} · masks shown ${shown.size} of ${s.sent} frames sent · last mask ${last.ms === null ? '–' : Math.round(last.ms) + ' ms after its frame was sent'}`,
        `perturbation: ${describePerturb(s.perturb)}`];
    };
    const statusText = () => `source: ${chain ? chain.label : mock ? MOCK_LABEL : 'real Micro-Manager (checking …)'}\n` + (finished ? `${finishedText(finished)}\n` : '') + body().join('\n');
    ctl = await (await browser.newContext({ viewport: { width: 560, height: 760 } })).newPage();
    ctl.on('close', () => end('the control window was closed'));
    const controlUrl = `http://127.0.0.1:${server.address().port}/`;
    await ctl.goto(controlUrl);
    // The real chain: opens Micro-Manager if it is not running, asks (here and in the terminal) for what only the owner can do, waits a bounded time; a SimSkip ends
    // the run with what is missing. The mock says what it is, in its window and in the first terminal line.
    chain = await ensureChain(ctx, log, t => { askText = t; });
    askText = '';
    await prepareApp(page, { modelPath, localise: args.localise, settings: { pxnm: Math.round(px * 100) / 100, useGpu: args.gpu === 'on' } });
    // route live: the app segments each streamed frame itself (nothing to do here); route source: each frame is also pushed as a source image.
    await installArrivalHook(page);
    if (args.route === 'live') await installLiveHook(page);
    poll = setInterval(drain, 500);
    src = await startSource(ctx, { fps: args.fps, onSend: rec => {
      sentRecs.push(rec); if (rec.hash) recByHash.set(rec.hash, rec);
      if (args.route === 'source') pending.push(pushSource(page, rec.name, rec.bytes).then(r => { last.ms = performance.now() - rec.sentAt; last.name = rec.name; if (r.mine) shown.add(rec.i); }, () => {}));
    } });
    await page.bringToFront();
    await connectSource(ctx, page, src);
    log(`${mock ? MOCK_LABEL : chain.label}: ${indices.length} frames at ${args.fps} frames/s (stride ${ctx.stride}); control window ${controlUrl}; close any window, press Finish or Ctrl+C to end the run`);
    if (hooks.onReady) hooks.onReady({ browser, page, ctl, mock: src, controlUrl, end });
    // The end of the movie: every frame sent has arrived or is lost (60 s at most), the last mask shown or overtaken (30 s at most), then the stop (mock only).
    const play = async () => {
      await src.done;
      if (over) return;
      const t0 = performance.now(), left = () => Math.max(1, 30000 - (performance.now() - t0));
      for (let i = 0; i < 600 && !over && received.size < src.sent.length; i++) { await drain(); await wait(100); }
      if (args.route === 'live') await waitLiveIdle(page, left()).catch(() => {}); else await Promise.race([Promise.all(pending), wait(left())]);
      await wait(100); await drain();
      if (over) return;
      const stopAck = await src.stop(5000);
      if (over) return;
      const sent = src.sent.length, lost = Math.max(0, sent - received.size);
      finished = { sent, received: received.size, lost, shown: shown.size, overtaken: args.route === 'live' ? Math.max(0, received.size - shown.size) : sent - shown.size, lastMs: last.ms, lastName: last.name, stopAck: !!stopAck, real: !mock, skippedByYou: src.skipped.length };
      log(`\n${finishedText(finished)}`);
      if (hooks.onFinished) hooks.onFinished(finished);
    };
    if (args.autostart) src.start();
    play().catch(e => log(`\n!!! the end of the stream failed: ${e.message}`));
    let lastLine = '';
    ticker = setInterval(() => { const b = body(), line = `${b[0]} | ${b[1] || ''}`; if (!finished && line !== lastLine) { process.stdout.write(`\r${line.padEnd(120)}`); lastLine = line; } }, 1000);
    const why = await ended;
    log(`\nthe run ends: ${why}; closing the windows`);
  } finally { await finish(); }
}

// --- main ----------------------------------------------------------------------------------------------------------------------------

const HELP = `usage: node tests/livestream/sim-experiment.mjs [--mode watch|auto] [--route live|source|both] [--seed N] [--model FILE] [--fps R] [--frames N] [--stride K]
  [--movie-frames N] [--px-nm P] [--dt-min M] [--doubling-min M] [--movie DIR] [--html FILE] [--gpu on|off] [--high-perf-gpu]
  [--localise] [--rows id,id] [--list-rows] [--no-autostart] [--mock] [--no-start-mm] [--chain-wait-s N]
The stream comes from the REAL Micro-Manager (its webSMLM_Streaming plugin, frames put in by tests/lib/mm-player.bsh, which you run once in its Script Panel); --mock uses a labelled test
double instead, --no-start-mm keeps this run from opening Micro-Manager, --chain-wait-s is how long it waits for you (default 300) before it SKIPs.
Do NOT use seeds 20261110 or 20261111: the models' training and validation scenes were made from the first and their test scenes from the second,
so a movie made with either can repeat a scene the model saw and flatter the score. Any other number is fine (default 424242).`;

export async function prepare(args, log) {
  const models = findModels();
  const modelPath = args.model || (models[0] && models[0].path);
  if (!modelPath || !existsSync(modelPath)) throw new SimSkip(`no segmentation model ${args.model ? `at ${args.model}` : 'found in temp/segmodel*/runs/*/export'} — pass --model <rod-bf-unet16-*.safetensors> (the model files are private and git-ignored)`);
  let dir = args.movie;
  if (args.real === 'deepbacs' || args.real === 'deepbacs-px79') dir = ensureDeepbacs(args.real === 'deepbacs' ? 'px158' : 'px79');
  else if (args.real === 'mothermachine') dir = mothermachineDir();
  if (dir) { if (!existsSync(dir)) throw new SimSkip(`the movie folder ${dir} does not exist — pass --movie <folder with image/ and labels/>`); }
  else dir = await ensureMovie({ seed: args.seed, frames: args.movieFrames, pixelNm: args.pxNm, dtMin: args.dtMin, doublingMin: args.doublingMin, workers: args.workers, log });
  const movie = loadMovie(dir);
  if (!movie.meta.simulated && movie.meta.pixelNm === null && args.pxNm === null) log(`(the Pixel size of ${dir} is not known: 100 nm is used; pass --px-nm P)`);
  const frames = args.frames ?? (args.mode === 'auto' ? Math.min(60, movie.n) : movie.n);
  const stride = args.stride ?? Math.max(1, Math.floor(movie.n / frames));
  const source = args.mock ? 'mock' : 'real';
  if (source === 'real' && !movie.meta.decodable) throw new SimSkip(`the frames of ${dir || 'this movie'} are compressed or colour TIFFs, which the real Micro-Manager frame player cannot put in (it needs uncompressed single-channel frames) — run with --mock for them (a labelled test double, not the real Micro-Manager)`);
  return { movie, modelPath, modelInfo: readModelInfo(modelPath), stride, indices: frameIndices(movie.n, frames, stride), args, headless: true, source, mmRoot: DEFAULT_ROOT };
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { console.log(HELP); return 0; }
  const log = (...a) => console.log(...a);
  try {
    if (args.listRows) { for (const r of buildPlan({ meta: { bits: 16 } })) console.log(`${r.id.padEnd(18)} ${r.kind.padEnd(13)} ${r.description}`); return 0; }
    const ctx = await prepare(args, log);
    log(`movie ${ctx.movie.dir} (${ctx.movie.n} frames, ${ctx.movie.w}x${ctx.movie.h}, ${ctx.movie.meta.pixelNm ?? '?'} nm/px), model ${basename(ctx.modelPath)}, ${ctx.indices.length} frames streamed (stride ${ctx.stride}) at ${args.fps} frames/s`);
    if (args.mode === 'watch') { await watch(ctx, log); return 0; }
    const { bad } = await auto(ctx, log);
    return bad ? 1 : 0;
  } catch (e) {
    if (e instanceof SimSkip) { console.log(`SKIP sim-experiment: ${e.message}`); return 0; }
    console.error(`sim-experiment failed: ${e.stack || e.message}`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) process.exit(await main(process.argv.slice(2)));
