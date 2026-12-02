#!/usr/bin/env node
// Simulated live experiment: a movie of growing and dividing rod cells (made from a seed by the kit's `timelapse` command with --flux, with the training pipeline's optics and
// camera) is shown live in the REAL Micro-Manager as a SIMULATED MICROSCOPE (tests/lib/sim-microscope.mjs: a sample larger than the sensor, an XY stage, a focus drive, exposure, gain,
// binning, ROI, a lamp) and streamed into webSMLM by Micro-Manager's own plugin, while a segmentation model segments it. Nothing to click: the run makes the sample when it is not
// cached, opens Micro-Manager with the simulated microscope (sim-microscope-run.mjs; it never closes Micro-Manager, and a Micro-Manager open with another configuration is only asked to
// be closed) and connects webSMLM. Older routes, only when asked: --player (frames put in by a BeanShell player script you run once in Micro-Manager's Script Panel, tests/lib/mm-player.bsh)
// and --mock (a test double, every window and the first line of the report say "MOCK Micro-Manager, not the real one"); --real and a --movie without flux files use the player. If the real
// chain is not ready the run says in plain words what is missing, asks (terminal and control window), waits up to --chain-wait-s seconds (default 300) and then SKIPs; it never falls
// back to the mock by itself.
//
//   node tests/livestream/sim-experiment.mjs --mode watch --seed 424242 --model <file.safetensors>
//   node tests/livestream/sim-experiment.mjs --mode auto  --seed 424242            (the dashboard's live:sim-experiment)
//   --speed M (minutes of biology per second in watch, default 1)   --no-start-mm (do not open Micro-Manager when it is not running)   --player / --mock (the older routes)
//
//   --mode watch   A visible webSMLM window plus a control window. Move the stage in x and y, change the focus (z), exposure, gain, binning, ROI or lamp in Micro-Manager's own windows: the
//                  frames change as on a real microscope. The control window sets the speed of the cells' biology, freezes or restarts it, limits the frame rate, switches Live on and off and sets
//                  webSMLM's Pixel size. Micro-Manager's contrast and brightness sliders change only the display, never the data. Nothing is scored. Stop (the control window's button, or the
//                  dashboard's first Stop) turns Live off and ends the stream in webSMLM, which keeps every frame and its mask; the windows stay open until you close one, press Finish or Ctrl+C.
//                  (The older routes: a "Frame player" window with pause, speed, skip and perturbations; after the last frame FINISHED is shown.)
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
import { ensureSample, startMicroscope } from '../lib/sim-microscope-run.mjs';
import { offerSetup, setupDeps } from '../lib/mm-setup.mjs';
import { PLUGIN_WS, startScopeSource } from '../lib/sim-scope-source.mjs';
import { onStopRequest, stopRequested } from '../lib/stop-request.mjs';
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
  'list-rows': 'bool', help: 'bool', 'no-autostart': 'bool', headless: 'bool', mock: 'bool', player: 'bool', speed: 'num', 'no-start-mm': 'bool', 'chain-wait-s': 'int' };

export function parseArgs(argv) {
  // The dashboard's inputs arrive as WEBSMLM_SIM_SEED and WEBSMLM_SIM_MODEL (a flag on the command line beats them).
  const envSeed = process.env.WEBSMLM_SIM_SEED, o = { seed: /^\d+$/.test(envSeed || '') ? parseInt(envSeed, 10) : 424242, mode: 'auto', route: null, fps: 2, movieFrames: null, frames: null, stride: null, model: process.env.WEBSMLM_SIM_MODEL || null, movie: null, html: null, gpu: 'on',
    pxNm: null, dtMin: null, doublingMin: null, workers: 8, rows: null, highPerf: false, localise: false, listRows: false, help: false, autostart: true, headless: false, mock: false, player: false, speed: 1, startMm: true, chainWaitS: 300 };
  for (let i = 0; i < argv.length; i++) {
    let [k, v] = argv[i].startsWith('--') ? argv[i].slice(2).split(/=(.*)/s) : [null];
    if (!(k in FLAGS)) throw new Error(`unknown argument ${argv[i]} (see --help)`);
    if (FLAGS[k] === 'bool') v = 'true'; else if (v === undefined) v = argv[++i];
    if (v === undefined) throw new Error(`--${k} needs a value`);
    const val = FLAGS[k] === 'int' ? parseInt(v, 10) : FLAGS[k] === 'num' ? Number(v) : v;
    if ((FLAGS[k] === 'int' || FLAGS[k] === 'num') && !Number.isFinite(val)) throw new Error(`--${k} needs a number, got "${v}"`);
    const key = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (k === 'fps') o.fpsSet = true;
    if (k === 'no-autostart') o.autostart = false; else if (k === 'no-start-mm') o.startMm = false; else if (k === 'high-perf-gpu') o.highPerf = true; else o[key] = val;
  }
  if (!['watch', 'auto'].includes(o.mode)) throw new Error('--mode is watch or auto');
  if (o.real !== undefined && !['deepbacs', 'deepbacs-px79', 'mothermachine'].includes(o.real)) throw new Error('--real is deepbacs, deepbacs-px79 or mothermachine');
  if (o.real !== undefined && o.movie) throw new Error('--real and --movie are alternatives: choose one');
  if (o.mock && o.player) throw new Error('--mock and --player are alternatives: choose one');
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

// The plan through the simulated microscope: the setting, pixel-size and rate rows of buildPlan(), and, in place of the perturbations the harness laid on frames, what a person
// changes at a microscope, done through Micro-Manager's own core: focus, exposure, binning and lamp before the row (setup), the stage and the focus moving during it (actions at a
// frame number). Every frame is scored against the labels the microscope model cut for exactly that view (labelsFor), so a moved stage or a defocus never makes the ground truth wrong.
export function buildScopePlan(movie) {
  const row = (id, description, kind, spec = {}) => ({ id, description, kind, ...spec });
  const o = m => m.scope.o;
  const z = dz => ({ cmd: 'z', args: m => [o(m).bestFocusUm + dz] });
  const walk = (at, dx, dy) => ({ at, cmd: 'xy', args: m => [o(m).originX + dx, o(m).originY + dy] });
  const sweep = (at, dz) => ({ at, cmd: 'z', args: m => [o(m).bestFocusUm + dz] });
  return [
    ...buildPlan(movie).filter(r => !r.perturb),
    row('defocus-0.15', 'focus 0.15 um off best focus (Micro-Manager\'s Z stage)', 'microscope', { setup: [z(0.15)] }),
    row('defocus-0.3', 'focus 0.3 um off best focus', 'microscope', { setup: [z(0.3)] }),
    row('defocus-0.6', 'focus 0.6 um off best focus', 'microscope', { setup: [z(0.6)] }),
    row('exposure-quarter', 'exposure 0.25 x the reference (a darker image, more noise relative to the signal)', 'microscope', { setup: [{ cmd: 'exposure', args: m => [o(m).refExposureMs / 4] }] }),
    row('exposure-double', 'exposure 2 x the reference (a brighter image)', 'microscope', { setup: [{ cmd: 'exposure', args: m => [o(m).refExposureMs * 2] }] }),
    row('lamp-dim', 'lamp preset Dim (less light)', 'microscope', { setup: [{ cmd: 'config', args: ['Lamp', 'Dim'] }] }),
    row('binning-2', '2 x 2 binning (a 256 px frame, a pixel twice as large: Pixel size is set to that)', 'microscope', { setup: [{ cmd: 'binning', args: [2] }], pxnmFactor: 2 }),
    row('stage-walk', 'the stage moves +10 um in x every 15 frames (cells enter and leave the view)', 'microscope', { actions: [walk(15, 10, 0), walk(30, 20, 0), walk(45, 30, 0)] }),
    row('focus-sweep', 'the focus steps 0.1 um every 10 frames (sharp to blurred)', 'microscope', { actions: [10, 20, 30, 40, 50].map((k, j) => sweep(k, 0.1 * (j + 1))) }),
  ];
}

// --- one row -------------------------------------------------------------------------------------------------------------------------

const wait = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out waiting for ${what}`)), ms))]);
const stats = v => ({ n: v.length, p50: quantile(v, 0.5), p95: quantile(v, 0.95), max: v.length ? Math.max(...v) : null });

// --- the stream source: the REAL Micro-Manager (the default) or, only with --mock, a test double --------------------------------------------------------

export const MOCK_LABEL = 'MOCK Micro-Manager, not the real one';
const needSource = ctx => { if (!['scope', 'real', 'mock'].includes(ctx.source)) throw new Error('ctx.source must be "scope" (the simulated microscope in the real Micro-Manager), "real" (its frame player) or "mock": nothing here falls back to the mock by itself'); return ctx.source; };
export async function startSource(ctx, opts) {
  const { movie, indices } = ctx;
  if (needSource(ctx) === 'scope') {      // Micro-Manager's Live asks the microscope model for every frame; a scored row's biology time advances one streamed frame per frame
    const row = opts.row || {};
    return startScopeSource({ micro: ctx.micro, fps: opts.fps, total: indices.length, mode: 'frames', bioPerFrame: ctx.stride * (movie.meta.dtMin || 1), startBioMin: 0, setup: row.setup || [], actions: row.actions || [], onSend: opts.onSend, url: ctx.pluginUrl || PLUGIN_WS });
  }
  return needSource(ctx) === 'mock' ? startMockMM({ movie, indices, ...opts }) : startRealMM({ movie, indices, root: ctx.mmRoot || DEFAULT_ROOT, ...(ctx.pluginUrl ? { url: ctx.pluginUrl } : {}), ...opts });   // pluginUrl: a test's plugin double
}
// Connects the page to the source and waits until it is open: the mock sees the page connect; the real plugin does not tell this side, so the page is asked.
export async function connectSource(ctx, page, src) {
  await connectStream(page, src.url);
  if (needSource(ctx) === 'mock') await src.waitConnected(); else await waitStreamOpen(page);
}
// Once per run: says which source is used, and for the real one brings the chain to ready (opens Micro-Manager when it is not running, asks for what only the
// user can do, waits a bounded time) or throws a SimSkip naming what is missing. -> {kind, label, ...} for the report and the control window.
export async function ensureChain(ctx, log, ask = () => {}) {
  if (needSource(ctx) === 'scope') {
    if (ctx.chain) return ctx.chain;                 // once per run: the rows and the watch window share one Micro-Manager and one render server
    const args = ctx.args, waitS = args.chainWaitS ?? 300;
    ctx.micro = await startMicroscope({ sampleDir: ctx.movie.dir, speed: args.speed, launch: args.startMm !== false, live: false, log, ask, waitMs: waitS * 1000, deps: ctx.chainDeps });
    const v = ctx.micro.install.version || '2.x';
    ctx.chain = { kind: 'scope', label: `simulated microscope in the real Micro-Manager ${v} (${ctx.micro.attached ? 'attached to the open one' : 'opened by this run'})`, mmVersion: v, attached: ctx.micro.attached,
      sample: { dir: basename(ctx.micro.sample.dir), field: [ctx.micro.sample.W, ctx.micro.sample.H], pixelNm: ctx.micro.sample.pixelNm, frames: ctx.micro.sample.n, dtMin: ctx.micro.sample.dtMin, sensor: [ctx.micro.scope.o.sensorW, ctx.micro.scope.o.sensorH] } };
    return ctx.chain;
  }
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
// Ends the render server of a scope run (Micro-Manager itself is never closed by this code).
export async function stopChain(ctx) { if (ctx.micro) { const m = ctx.micro; ctx.micro = null; ctx.chain = null; await m.stop().catch(() => {}); } }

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
    src = await startSource(ctx, { fps, perturb, row, onSend: rec => {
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
        queueMax: queue.length ? Math.max(...queue) : (ctx.source === 'mock' ? 0 : null), queueMean: queue.length ? queue.reduce((a, b) => a + b, 0) / queue.length : null, adapter: st.adapter, useGpu: st.useGpu,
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

// What the report says about the simulated microscope as the source (the notes of an auto run through it).
const scopeNotes = chain => [`Source: ${chain.label}. Micro-Manager's Live asked the microscope model (tests/lib/sim-microscope.mjs) for every frame through its Java processor: the sample is the kit's growing-cell movie as electrons before the camera (field ${chain.sample.field.join(' x ')} px at ${chain.sample.pixelNm.toFixed(1)} nm/px, ${chain.sample.frames} frames of ${chain.sample.dtMin} min), seen through a ${chain.sample.sensor.join(' x ')} px sensor with the training pipeline's camera model (a new noise stream per frame).`,
  `Every scored row sets Micro-Manager's own devices through its core (stage, focus, exposure, binning, lamp preset) before or during the stream, and puts them back afterwards. Ground truth is cut from the same view as the image (the labels of the frame the stage and binning showed), so a moved stage or a defocus never makes it wrong. Biology time advances one streamed frame per frame (the same frames in every row, whatever the machine's speed); accuracy is repeatable, timing is not.`,
  `Latency starts when the render server answered Micro-Manager (the frame leaves the microscope model), so it includes the processor, Live, the plugin's TIFF encoding and the WebSocket; arrivalMs is the part up to the page receiving the frame. Frames are matched to the microscope's log by their pixels (a hash), so a frame lost on the way is counted as lost.`,
  `Acks and queue depth are between the plugin and the page and cannot be read from outside: they are not reported. The plugin's TIFF carries no pixel size: the Pixel size field was set by the harness (with 2 x 2 binning, twice the sample's pixel). Not modelled: fluorescence, the objective turret, motion during a frame, the contrast change of phase-contrast brightfield through focus.`];

// --- auto mode -------------------------------------------------------------------------------------------------------------------------

export async function auto(ctx, log) {
  const chain = await ensureChain(ctx, log);       // a SimSkip here (the real chain is not ready) is the run's SKIP, with what to do
  try { return await autoRows(ctx, log, chain); } finally { await stopChain(ctx); }
}
async function autoRows(ctx, log, chain) {
  const t0 = performance.now(), all = (ctx.source === 'scope' ? buildScopePlan(ctx.movie) : buildPlan(ctx.movie)).filter(r => ctx.movie.meta.decodable || !r.perturb);   // frames that cannot be decoded cannot be perturbed
  if (!ctx.movie.meta.decodable) log('(these frames are compressed or colour TIFFs: the perturbation rows are left out)');
  const plan = ctx.args.rows ? all.filter(r => ctx.args.rows.split(',').includes(r.id)) : all;
  if (!plan.length) throw new Error(`--rows matches no row; the rows are ${all.map(r => r.id).join(', ')}`);
  const rows = [], both = ctx.args.route === 'both';
  // `both`: every row runs on the live route (the app segments the streamed frames itself); the baseline and the two rate rows also run on the
  // source route (each frame pushed as a source image) so the two ways to segment a stream are compared where it matters.
  const todo = plan.flatMap(row => both
    ? [[row, 'live'], ...(row.kind === 'baseline' || row.kind === 'rate' ? [[{ ...row, id: `${row.id} (source)` }, 'source']] : [])]
    : [[row, ctx.args.route]]);
  let stoppedAt = null;
  for (const [row, route] of todo) {
    if (stopRequested()) { stoppedAt = row.id; log(`\nStop: the rows from ${row.id} on are not run; the report is written from the ${rows.length} done`); break; }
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
        : chain.kind === 'scope' ? scopeNotes(chain) : ['Source: the REAL Micro-Manager chain. The frame player script (tests/lib/mm-player.bsh) put each frame into a Micro-Manager datastore and display at the playback rate and the real webSMLM_Streaming plugin streamed it: the plugin looks for NEW displays twice a second and then sends every frame at once, so frames faster than 2 per second are not held back by that polling, but frames put in before it found the display would be lost (the player waits 1.5 s).',
          'Latency starts when the player put the frame into Micro-Manager (the player\'s clock), so it includes Micro-Manager, the plugin\'s TIFF encoding and the WebSocket; arrivalMs is the part up to the page receiving the frame. Frames are matched to the movie by their pixels (a hash), so a frame lost on the way is counted as lost, not mistaken for another.',
          'Acks and queue depth are between the plugin and the page and cannot be read from outside: they are not reported for the real chain. The plugin\'s TIFF carries no pixel size: the Pixel size field was set by the harness.',
          'Perturbations are made by the harness and written about 4 frames ahead of the player, so a row\'s perturbation (set before the stream starts) covers every frame.']),
      ...(ctx.movie.meta.simulated ? [] : ['Real frames: ground truth only where the folder has labels/.']), ...(stoppedAt ? [`Stopped by you before row ${stoppedAt}: the rows from there on were not run.`] : [])],
  };
  const out = writeResults('sim-experiment', data, { reportWriter: simReportWriter, durationMs: performance.now() - t0 });
  log(`results: ${out}`);
  return { data, bad: rows.length > 0 && rows.every(r => r.status !== 'ok') };
}

// --- watch mode -------------------------------------------------------------------------------------------------------------------------

// The control window. Real source: "Frame player for Micro-Manager" (it controls the player that feeds the real Micro-Manager); mock: it says so in its title and
// its heading. #ask shows what the user is asked to do (open Micro-Manager, click Run on the player, ...) and is hidden when there is nothing to ask.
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
// to look at. The run itself ENDS only when the user says so (closing ANY window, Finish in the control window, Ctrl+C) or the dashboard's Stop kills the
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
    // The real chain: opens Micro-Manager if it is not running, asks (here and in the terminal) for what only the user can do, waits a bounded time; a SimSkip ends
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

// --- watch mode through the simulated microscope ---------------------------------------------------------------------------------------

// What the status line says about Live, from what Micro-Manager's own state file says: a Micro-Manager that is closed or not answering is never described as "starting".
export function liveWord({ stopped, alive, paused, live, sent, measuredFps }) {
  if (stopped) return 'STOPPED';
  if (!alive) return sent ? 'NO ANSWER: Micro-Manager is closed or not responding (no more frames will come)' : 'starting (waiting for Micro-Manager)';
  if (paused) return 'OFF';
  if (live) return sent && measuredFps === null ? 'ON, but no new frames' : 'ON';
  return sent ? 'OFF in Micro-Manager (someone stopped Live there)' : 'starting';
}

// The control window of the microscope route. Micro-Manager's own windows are where the microscope is operated (stage, focus, exposure, binning, ROI, lamp); this window holds what
// is not a device: the speed of the cells' biology, restart, the frame-rate limit, Live on/off, webSMLM's Pixel size, Stop (the live ends, the webSMLM window keeps its data) and Finish.
const controlPageScope = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Simulated microscope in Micro-Manager</title>
<style>:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1b;--line:#bbb;--ask:#fff3cd}@media(prefers-color-scheme:dark){:root{--bg:#161616;--fg:#e8e8e8;--line:#444;--ask:#4a3b00}}
body{background:var(--bg);color:var(--fg);font:14px system-ui,sans-serif;margin:0;padding:16px;max-width:560px}h1{font-size:18px}fieldset{border:1px solid var(--line);margin:10px 0;padding:8px 12px}
label{display:flex;justify-content:space-between;gap:10px;margin:5px 0}input[type=number]{width:90px}button{margin:2px 4px 2px 0;padding:4px 10px}#st{font-family:ui-monospace,monospace;white-space:pre-wrap;border:1px solid var(--line);padding:8px}
#ask{display:none;white-space:pre-wrap;background:var(--ask);border:2px solid #c90;padding:8px;margin:8px 0;font-weight:600}p.note{margin:6px 0;font-size:13px}</style></head><body>
<h1>Simulated microscope in Micro-Manager</h1><div id="ask"></div><div id="st">…</div>
<fieldset><legend>Do these in Micro-Manager</legend><p class="note">Move the stage in x and y, change the focus (z), the exposure, the camera gain, the binning, the ROI or the lamp in Micro-Manager's own windows: the next frames change the way they would on a real microscope, and webSMLM segments them as they arrive.</p>
<p class="note"><b>Contrast and brightness sliders</b> in Micro-Manager's viewer only change how the picture is shown, never the data webSMLM receives; to change the data, change the exposure, the gain or the lamp.</p></fieldset>
<fieldset><legend>The cells (biology time)</legend>
<label>Minutes of biology per second <input id="spd" type="number" step="0.1" min="0" value="1"><button onclick="go('speed',+spd.value)">Set</button></label>
<button onclick="go('bioPause')">Freeze the cells</button><button onclick="go('bioResume')">Let them grow</button><button onclick="go('restart')">Start again from the first frame</button>
<label>Jump forward, minutes <input id="jmp" type="number" step="5" value="30"><button onclick="go('jump',+jmp.value)">Jump</button></label></fieldset>
<fieldset><legend>Live</legend><button onclick="go('liveOn')">Live on</button><button onclick="go('liveOff')">Live off</button>
<label>Frame rate limit, frames per second (0 = as fast as possible) <input id="fps" type="number" step="1" min="0" value="5"><button onclick="go('fps',+fps.value)">Set</button></label></fieldset>
<fieldset><legend>webSMLM</legend><label>Pixel size, times the true one <input id="pxf" type="number" step="0.05" min="0.2" value="1"><button onclick="go('pxnm',+pxf.value)">Set</button></label></fieldset>
<fieldset><legend>Run</legend><button onclick="go('stop')">Stop the live</button> turns Live off and ends the stream in webSMLM; the webSMLM window keeps every frame and its mask (scrub back through them). <br><button onclick="go('finish')">Finish</button> ends the run and closes these windows (so does closing any window); Micro-Manager stays open</fieldset>
<script>
async function go(cmd,arg){await fetch('/cmd',{method:'POST',body:JSON.stringify({cmd,arg})});}
async function tick(){try{const s=await (await fetch('/state')).json();document.getElementById('st').textContent=s.text;const a=document.getElementById('ask');a.textContent=s.ask?'PLEASE:'+String.fromCharCode(10)+s.ask:'';a.style.display=s.ask?'block':'none'}catch(e){}}
setInterval(tick,500);tick();
</script></body></html>`;

// A watch run through the simulated microscope: webSMLM in a visible window connected to the REAL plugin in the REAL Micro-Manager, whose Live shows the sample. Nothing is scored; the
// user moves the stage and changes the devices in Micro-Manager. It ends when the user says so (a closed window, Finish, Ctrl+C, a second dashboard Stop); the first Stop (a button here
// or the dashboard's) only stops the LIVE: Micro-Manager's Live goes off, webSMLM's session ends with its frames and masks kept, and the windows stay. Micro-Manager is never closed.
export async function watchScope(ctx, log, hooks = {}) {
  const { movie, args, modelPath } = ctx;
  const { browser, page } = await openApp({ html: args.html || undefined, headless: !!args.headless, highPerfGpu: args.highPerf || undefined });
  let over = null, stopped = null, src = null, server = null, ctl = null, poll = null, ticker = null, endRun, askText = '', chain = null, cancelStop = null, savedSpeed = args.speed;
  const ended = new Promise(r => { endRun = r; });
  const end = why => { if (!over) { over = why; endRun(why); } };
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK'], onSignal = s => end(s === 'SIGINT' ? 'Ctrl+C' : s);
  for (const s of signals) process.once(s, onSignal);
  browser.on('disconnected', () => end('the browser closed'));
  page.on('close', () => end('the webSMLM window was closed'));
  const shown = new Set(), received = new Set(), last = { ms: null }, sentRecs = [], recByHash = new Map(), frameRec = new Map(), pendingEv = [];
  const drain = async () => {
    for (const a of await drainArrivals(page).catch(() => [])) { received.add(a.frame); const r = a.hash ? recByHash.get(a.hash) : sentRecs[a.frame]; if (r) frameRec.set(a.frame, r); }
    pendingEv.push(...await drainLive(page).catch(() => []));
    const keep = [];
    for (const e of pendingEv) { const r = frameRec.get(e.frame); if (r) { shown.add(e.frame); last.ms = e.at - r.sentEpoch; } else keep.push(e); }
    pendingEv.length = 0; pendingEv.push(...keep);
  };
  const quiet = p => Promise.race([Promise.resolve(p).catch(() => {}), wait(1500)]);
  // The first Stop: Live off (the devices stay where the person put them), the page's own Stop (closes the socket, ends the session, keeps frames, masks and the reconstruction).
  const stopLive = async why => {
    if (stopped || over) return;
    stopped = { why, frames: src ? src.sent.length : 0 };
    log(`\nStop (${why}): turning Live off and ending the stream in webSMLM ...`);
    if (src) await quiet(src.stop(5000));
    await quiet(page.evaluate(() => { const b = document.getElementById('stopBtn'); if (b && !b.disabled) b.click(); }));
    await wait(300); await drain();
    log(`STOPPED: ${received.size} frames received by webSMLM, ${shown.size} masks shown. Live is off in Micro-Manager. The webSMLM window keeps every frame and its mask: scrub back through them. Close any window, press Finish, or press Stop again in the dashboard to end this run.`);
    if (hooks.onStopped) hooks.onStopped(stopped);
  };
  const finish = async () => {
    if (!over) over = 'an error';
    clearInterval(poll); clearInterval(ticker); for (const s of signals) process.off(s, onSignal);
    if (cancelStop) cancelStop();
    if (src) { if (!stopped) await quiet(src.stop(3000)); src.close(); }          // the run is over: the Live it started goes off (Micro-Manager stays open)
    server && server.close();
    await stopChain(ctx);
    await quiet(browser.close());
  };
  try {
    const px = movie.meta.pixelNm ?? args.pxNm ?? 100;
    server = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/cmd') {
        let body = ''; for await (const c of req) body += c;
        const { cmd, arg } = JSON.parse(body || '{}'), sc = ctx.micro && ctx.micro.scope;
        try {
          if (cmd === 'finish') end('Finish was pressed in the control window');
          else if (cmd === 'stop') await stopLive('Stop in the control window');
          else if (cmd === 'pxnm') await setControls(page, { pxnm: Math.round(px * arg * 100) / 100 });
          else if (sc && cmd === 'speed') { savedSpeed = arg; sc.setSpeed(arg); }
          else if (sc && cmd === 'bioPause') { if (sc.o.bioMinPerSec > 0) savedSpeed = sc.o.bioMinPerSec; sc.setSpeed(0); }
          else if (sc && cmd === 'bioResume') sc.setSpeed(savedSpeed > 0 ? savedSpeed : 1);
          else if (sc && cmd === 'restart') sc.restart({ startBioMin: 0 });
          else if (sc && cmd === 'jump') sc.jump(arg);
          else if (src && cmd === 'liveOn') await src.resume();
          else if (src && cmd === 'liveOff') await src.pause();
          else if (src && cmd === 'fps') src.setFps(arg);
        } catch (e) { log(`\n!!! control window: ${cmd} failed: ${e.message}`); }
        res.writeHead(204); res.end(); return;
      }
      if (req.url === '/state') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ text: statusText(), ask: askText })); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(controlPageScope());
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const f1 = v => (v === null || v === undefined || Number.isNaN(v) ? 'n/a' : Number(v).toFixed(1));
    // The sample has a last frame (n frames of dtMin): once the biology clock has reached it the picture stays as in that frame, so the counter stops there and says so.
    const movieEnded = () => !!(src && ctx.micro && ctx.micro.scope.o.bioMinPerSec > 0 && ctx.micro.scope.bioMin() >= (ctx.micro.sample.n - 1) * ctx.micro.sample.dtMin);
    const ENDED_TEXT = 'THE MOVIE HAS ENDED: the cells stay as in its last frame (the sample has no more); press "Start again from the first frame" in the control window to play it again';
    const body = () => {
      if (!src) return ['starting: opening webSMLM, making sure Micro-Manager has the simulated microscope ...'];
      const s = src.state(), sc = ctx.micro.scope, sm = ctx.micro.sample, st = s.stage;
      return [`biology ${f1(Math.min(sc.bioMin(), sm.n * sm.dtMin))} min of ${f1(sm.n * sm.dtMin)} (movie frame ${sc.frameIndex() + 1} of ${sm.n}) at ${f1(sc.o.bioMinPerSec)} min/s${sc.o.bioMinPerSec === 0 ? ' (FROZEN)' : ''}${movieEnded() ? ` - ${ENDED_TEXT}` : ''}`,
        `Live ${liveWord({ stopped: !!stopped, alive: s.alive, paused: s.paused, live: s.live, sent: s.sent, measuredFps: s.measuredFps })} · ${f1(s.measuredFps)} frames/s · ${s.sent} frames rendered${s.passedThrough ? ` · ${s.passedThrough} passed through unchanged (render server not reached)` : ''}`,
        `stage x ${f1(st && st.x)} y ${f1(st && st.y)} um · focus z ${f1(st && st.z)} um (best ${f1(sc.o.bestFocusUm)}) · exposure ${f1(s.exposureMs)} ms · binning ${s.binning ?? 'n/a'} · ROI ${s.roi || 'n/a'}`,
        `webSMLM received ${received.size} · masks shown ${shown.size} of ${s.sent} frames rendered · last mask ${last.ms === null ? '–' : Math.round(last.ms) + ' ms after its frame was rendered'}`];
    };
    const statusText = () => `source: ${chain ? chain.label : 'simulated microscope in the real Micro-Manager (checking ...)'}\n`
      + (chain && chain.sample ? `sample: field ${chain.sample.field.join(' x ')} px at ${chain.sample.pixelNm.toFixed(1)} nm/px, sensor ${chain.sample.sensor.join(' x ')} px, ${chain.sample.frames} frames of ${chain.sample.dtMin} min\n` : '')
      + (stopped ? `STOPPED (${stopped.why}): Live is off; webSMLM keeps its frames and masks. Close a window or press Finish to end the run.\n` : '') + body().join('\n');
    ctl = await (await browser.newContext({ viewport: { width: 600, height: 860 } })).newPage();
    ctl.on('close', () => end('the control window was closed'));
    const controlUrl = `http://127.0.0.1:${server.address().port}/`;
    await ctl.goto(controlUrl);
    chain = await ensureChain(ctx, log, t => { askText = t; });
    askText = '';
    await prepareApp(page, { modelPath, localise: args.localise, settings: { pxnm: Math.round(px * 100) / 100, useGpu: args.gpu === 'on' } });
    await installArrivalHook(page); await installLiveHook(page);
    poll = setInterval(drain, 500);
    const fps = args.fpsSet ? args.fps : 5;
    await ctl.evaluate(v => { document.getElementById('fps').value = v; }, fps).catch(() => {});
    ctx.micro.scope.restart({ startBioMin: 0 }); ctx.micro.scope.setSpeed(args.speed);
    await ctl.evaluate(v => { document.getElementById('spd').value = v; }, args.speed).catch(() => {});
    src = startScopeSource({ micro: ctx.micro, fps, total: Infinity, mode: 'wall', url: ctx.pluginUrl || PLUGIN_WS, onSend: rec => { sentRecs.push(rec); if (rec.hash) recByHash.set(rec.hash, rec); } });
    await page.bringToFront();
    await connectSource(ctx, page, src);
    cancelStop = onStopRequest(() => stopLive('the dashboard\'s Stop'));
    log(`${chain.label}: webSMLM is connected to the plugin; Live starts now. Move the stage and change focus, exposure, gain, binning, ROI or lamp in Micro-Manager. Control window ${controlUrl}; Stop turns Live off and keeps the data, Finish or a closed window ends the run`);
    if (hooks.onReady) hooks.onReady({ browser, page, ctl, src, controlUrl, end, stopLive, micro: ctx.micro });
    if (args.autostart) src.start();
    let lastLine = '';
    let endedSaid = false, downSaid = false;
    ticker = setInterval(() => {
      const b = body(), line = `${b[0]} | ${b[1] || ''}`;
      if (line !== lastLine) { process.stdout.write(`\r${line.padEnd(130)}`); lastLine = line; }
      const st = src && src.state();
      if (st && !st.alive && st.sent > 0 && !stopped && !downSaid) { downSaid = true; log('\n!!! Micro-Manager has stopped answering (closed?): no more frames will come. webSMLM keeps what it has; press Stop in webSMLM or Finish here to end the run.'); } else if (st && st.alive) downSaid = false;
      if (movieEnded() && !endedSaid) { endedSaid = true; log(`\n${ENDED_TEXT}.`); } else if (!movieEnded()) endedSaid = false;
    }, 1000);
    const why = await ended;
    log(`\nthe run ends: ${why}; closing the windows`);
  } finally { await finish(); }
}

// --- main ----------------------------------------------------------------------------------------------------------------------------

const HELP = `usage: node tests/livestream/sim-experiment.mjs [--mode watch|auto] [--route live|source|both] [--seed N] [--model FILE] [--fps R] [--frames N] [--stride K]
  [--movie-frames N] [--px-nm P] [--dt-min M] [--doubling-min M] [--movie DIR] [--html FILE] [--gpu on|off] [--high-perf-gpu]
  [--localise] [--rows id,id] [--list-rows] [--no-autostart] [--speed M] [--player] [--mock] [--no-start-mm] [--chain-wait-s N]
The stream comes from the REAL Micro-Manager showing the sample as a simulated microscope (its webSMLM_Streaming plugin streams the frames; the run opens Micro-Manager itself and
never closes it). --speed is the minutes of biology per second in watch mode (default 1). --player uses the older BeanShell frame player (run once in the Script Panel), --mock a labelled
test double, --no-start-mm keeps this run from opening Micro-Manager, --chain-wait-s is how long it waits for you (default 300) before it SKIPs.
Do NOT use seeds 20261110 or 20261111: the models' training and validation scenes were made from the first and their test scenes from the second,
so a movie made with either can repeat a scene the model saw and flatter the score. Any other number is fine (default 424242).`;

export async function prepare(args, log) {
  const models = findModels();
  const modelPath = args.model || (models[0] && models[0].path);
  if (!modelPath || !existsSync(modelPath)) throw new SimSkip(`no segmentation model ${args.model ? `at ${args.model}` : 'found in temp/segmodel*/runs/*/export'} — pass --model <rod-bf-unet16-*.safetensors> (the model files are private and git-ignored)`);
  let dir = args.movie;
  const useScope = !args.mock && !args.player && args.real === undefined && (!dir || existsSync(join(dir, 'flux')));      // real frames and a movie without flux files cannot go through the microscope model
  if (useScope && !dir) await offerSetup(setupDeps(), { ids: ['sample', 'plugin'], log });   // what is missing (Python, the kit, the sample, the plugin) is offered with its plan before anything is made
  if (args.real === 'deepbacs' || args.real === 'deepbacs-px79') dir = ensureDeepbacs(args.real === 'deepbacs' ? 'px158' : 'px79');
  else if (args.real === 'mothermachine') dir = mothermachineDir();
  if (dir) { if (!existsSync(dir)) throw new SimSkip(`the movie folder ${dir} does not exist — pass --movie <folder with image/ and labels/>`); }
  // The default: the sample of the simulated microscope (the kit's movie with the electrons before the camera, a field larger than the sensor), made here when it is not cached yet
  // (about 20 minutes the first time), streamed through the REAL Micro-Manager. --player (its BeanShell frame player), --mock, --real and a --movie without flux files keep the older routes.
  else if (useScope) dir = await ensureSample({ seed: args.seed, workers: args.workers, log, frames: args.movieFrames ?? undefined });
  else dir = await ensureMovie({ seed: args.seed, frames: args.movieFrames ?? 120, pixelNm: args.pxNm, dtMin: args.dtMin, doublingMin: args.doublingMin, workers: args.workers, log });
  const movie = loadMovie(dir);
  if (!movie.meta.simulated && movie.meta.pixelNm === null && args.pxNm === null) log(`(the Pixel size of ${dir} is not known: 100 nm is used; pass --px-nm P)`);
  const frames = args.frames ?? (args.mode === 'auto' ? Math.min(60, movie.n) : movie.n);
  const stride = args.stride ?? Math.max(1, Math.floor(movie.n / frames));
  const source = args.mock ? 'mock' : useScope ? 'scope' : 'real';
  if (source === 'scope' && args.route !== 'live') { log('(through Micro-Manager only the live route exists: a source image would have to be pushed from here, the real plugin carries only chunks)'); args.route = 'live'; }
  if (source === 'real' && !movie.meta.decodable) throw new SimSkip(`the frames of ${dir || 'this movie'} are compressed or colour TIFFs, which the real Micro-Manager frame player cannot put in (it needs uncompressed single-channel frames) — run with --mock for them (a labelled test double, not the real Micro-Manager)`);
  return { movie, modelPath, modelInfo: readModelInfo(modelPath), stride, indices: frameIndices(movie.n, frames, stride), args, headless: true, source, mmRoot: DEFAULT_ROOT };
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { console.log(HELP); return 0; }
  const log = (...a) => console.log(...a);
  try {
    if (args.listRows) { for (const r of (args.mock || args.player || args.real !== undefined ? buildPlan : buildScopePlan)({ meta: { bits: 16 } })) console.log(`${r.id.padEnd(18)} ${r.kind.padEnd(13)} ${r.description}`); return 0; }
    const ctx = await prepare(args, log);
    log(`movie ${ctx.movie.dir} (${ctx.movie.n} frames, ${ctx.movie.w}x${ctx.movie.h}, ${ctx.movie.meta.pixelNm ?? '?'} nm/px), model ${basename(ctx.modelPath)}, ${ctx.indices.length} frames streamed (stride ${ctx.stride}) at ${args.fps} frames/s`);
    if (args.mode === 'watch') { await (ctx.source === 'scope' ? watchScope : watch)(ctx, log); return 0; }
    const { bad } = await auto(ctx, log);
    return bad ? 1 : 0;
  } catch (e) {
    if (e instanceof SimSkip) { console.log(`SKIP sim-experiment: ${e.message}`); return 0; }
    console.error(`sim-experiment failed: ${e.stack || e.message}`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) process.exit(await main(process.argv.slice(2)));
