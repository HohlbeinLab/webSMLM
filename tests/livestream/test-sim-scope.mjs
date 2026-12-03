#!/usr/bin/env node
// The simulated microscope as the stream source of the simulated live experiment (tests/lib/sim-scope-source.mjs, the clock and the paced render server in sim-microscope.mjs, the plan
// buildScopePlan() and the stop helper), WITHOUT Micro-Manager: tests/lib/sim-scope-stub.mjs plays Micro-Manager's side (its command loop, its devices, Live asking the render server for every
// frame, the plugin's WebSocket). What it proves is the harness and the render server; the Java code is run by test-sim-microscope.mjs and the real Micro-Manager by a person.
//   A the biology clock   B the paced render server   C the source against the double: devices before and during a row, frames, hashes, ground truth, the devices restored
//   D a scored row through the real page (CPU, the tiny fixture model)   E the plan   F the stop request   G a watch run: Stop keeps the data
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAMERA_FUNCTIONS, DEFAULT_HTML, loadApp } from '../../tools/segmodel/node/websmlm-bridge.mjs';
import { FIXTURES } from '../lib/segmodel-fixture.mjs';
import { MmControl } from '../lib/sim-mm-chain.mjs';
import { Microscope, startMicroscopeServer } from '../lib/sim-microscope.mjs';
import { startScopeSource } from '../lib/sim-scope-source.mjs';
import { startFakeMicroManager } from '../lib/sim-scope-stub.mjs';
import { findModels } from '../lib/sim-page.mjs';
import { onStopRequest, stopRequested } from '../lib/stop-request.mjs';
import { isGraceful } from '../dashboard-server.mjs';
import { buildScopePlan, frameIndices, liveWord, runRow, watchScope } from './sim-experiment.mjs';

let passed = 0, skipped = 0;
const ok = name => { passed++; console.log(`  ok   ${name}`); };
const skip = (name, why) => { skipped++; console.log(`  SKIP ${name}: ${why}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = mkdtempSync(join(tmpdir(), 'sim-scope-test-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
const app = loadApp(DEFAULT_HTML, CAMERA_FUNCTIONS, []);

// A sample whose every pixel differs: flux(t)[x, y] = base + (7x + 13y) mod 500 + 1000 t (far below the camera's clipping, so every frame's noise shows); label = 1 + the 8 x 8 block the pixel is in (+ t).
const SC = { type: 'scmos', bits: 16, offset: 100, offset_std: 2, prnu_pct: 0.5, read_noise_e: 1.5, gain_e_per_adu: 1.0, noise_seed: 77 };
function synth({ W = 256, H = 256, n = 20, pixelNm = 100, dtMin = 2, camera = SC } = {}) {
  const flux = t => Float32Array.from({ length: W * H }, (_, i) => 100 + ((7 * (i % W) + 13 * Math.floor(i / W)) % 500) + 1000 * t);
  const labels = t => Uint16Array.from({ length: W * H }, (_, i) => 1 + (i % W >> 3) + (Math.floor(i / W) >> 3) * 100 + t);
  return { W, H, n, pixelNm, dtMin, camera, background: 50, hdr: {}, dir: 'synthetic', flux, labels };
}

// --- A: the biology clock ----------------------------------------------------------------------------------------------------------------
{
  let t = 1000;
  const m = new Microscope(synth(), { app, sensorW: 64, sensorH: 64, now: () => t, bioMinPerSec: 2 });
  assert.equal(m.bioMin(1000 + 5000), 10, 'the wall clock times the speed');
  t = 6000; m.setSpeed(0.5);
  assert.equal(m.bioMin(6000), 10, 'a new speed does not jump the biology');
  assert.equal(m.bioMin(6000 + 10000), 15);
  m.setSpeed(0, 16000); assert.equal(m.bioMin(99999), 15, 'speed 0 freezes the cells');
  m.jump(30, 20000); assert.equal(m.bioMin(20000), 45, 'a jump moves the biology forward');
  m.restart({ startBioMin: 0, bioPerFrame: 4 });
  assert.equal(m.bioMin(), 0);
  const h0 = m.render({}).hash; for (let k = 1; k < 3; k++) m.render({});
  assert.equal(m.bioMin(), 12, 'frame mode: the biology is the number of frames rendered times the step, whatever the wall clock does');
  assert.deepEqual([...m.recent.values()].map(e => e.bioMin).slice(-3), [0, 4, 8]);
  const idx = [...m.recent.values()].map(e => e.frameIdx).slice(-3);
  assert.deepEqual(idx, [0, 2, 4], 'frame k of a scored row is movie frame k x step / dt');
  m.jump(8); assert.equal(m.bioMin(), 20, 'frame mode: a jump moves the start');
  m.restart({ startBioMin: 0, bioPerFrame: 4 });
  assert.equal(m.render({}).hash, h0, 'restart starts the frame counter (and the noise stream) again: the same row twice shows the same noise');
  ok('the biology clock: wall time times speed, speed changes and jumps without a jump in time, freezing, and the frame-driven clock of a scored row');
}

// --- B: the paced render server ---------------------------------------------------------------------------------------------------------
{
  const m = new Microscope(synth(), { app, sensorW: 32, sensorH: 32 }), seen = [];
  const srv = await startMicroscopeServer(m, { port: 0, fps: 20 });
  const stop = srv.listen(e => seen.push(e));
  srv.listen(() => { throw new Error('a listener must never break the camera'); });
  const get = async () => (await fetch(`${srv.url}/frame?x=0&y=0&z=0&exp=10&gain=0&bin=1&lamp=-1`)).status;
  const t0 = Date.now();
  const st = []; for (let i = 0; i < 6; i++) st.push(await get());
  const slow = Date.now() - t0;
  assert.deepEqual(st, [200, 200, 200, 200, 200, 200]);
  assert.ok(slow >= 230, `6 frames at 20 per second take at least 250 ms, took ${slow}`);
  assert.equal(seen.length, 6, 'a listener sees every frame');
  srv.setFps(0);
  const t1 = Date.now(); for (let i = 0; i < 6; i++) await get();
  assert.ok(Date.now() - t1 < slow, 'fps 0 is as fast as it is asked');
  stop(); const before = seen.length; await get(); assert.equal(seen.length, before, 'a stopped listener sees nothing more');
  await srv.close();
  ok('the render server: a frame rate limit paces the camera, setFps changes it, listeners see every frame, a throwing listener breaks nothing');
}

// --- C: the source against the double ---------------------------------------------------------------------------------------------------
async function rig({ sensor = 64, liveMs = 15 } = {}) {
  const sample = synth(), scope = new Microscope(sample, { app, sensorW: sensor, sensorH: sensor });
  const server = await startMicroscopeServer(scope, { port: 0 });
  const root = mkdtempSync(join(tmp, 'mm-')).replace(/\\/g, '/');
  const fake = await startFakeMicroManager({ root, simUrl: server.url, sensor: [sensor, sensor], liveMs });
  const control = new MmControl(root, { timeoutMs: 8000 });
  const micro = { scope, control, sample, server, listen: server.listen, setFps: server.setFps, install: {}, attached: true, stop: async () => { fake.close(); await server.close(); } };
  return { micro, fake, scope, sample, server, control, root, done: async () => { fake.close(); await server.close(); } };
}
{
  const r = await rig();
  try {
    const src = startScopeSource({ micro: r.micro, fps: 50, total: 8, mode: 'frames', bioPerFrame: 2, setup: [{ cmd: 'z', args: m => [m.scope.o.bestFocusUm + 0.3] }, { cmd: 'exposure', args: [20] }],
      actions: [{ at: 2, cmd: 'xy', args: m => [m.scope.o.originX + 1.0, m.scope.o.originY] }] });
    src.start();
    await Promise.race([src.done, sleep(15000).then(() => { throw new Error('the source did not finish'); })]);
    assert.equal(src.sent.length, 8, 'exactly total frames are recorded');
    const first = src.sent[0], last = src.sent[7];
    assert.equal(first.entry.stage.z, 0.3, 'the setup was applied before the first frame');
    assert.equal(first.entry.exposureMs, 20);
    assert.ok(src.sent.slice(5).every(x => x.entry.stage.x === 1), 'after the action at frame 2 the stage is where it was sent (a few frames of delay)');
    assert.ok(src.sent.slice(0, 2).every(x => x.entry.stage.x === 0), 'before it, it was at the origin');
    assert.deepEqual(src.sent.map(x => x.entry.bioMin), [0, 2, 4, 6, 8, 10, 12, 14], 'the biology is frame driven');
    assert.equal(first.labels.length, first.entry.w * first.entry.h, 'ground truth has the frame size');
    assert.deepEqual(first.labels, r.scope.labelsFor(first.entry), 'ground truth is the microscope\'s labelsFor');
    assert.equal(new Set(src.sent.map(x => x.hash)).size, 8, 'every frame has its own hash (noise differs per frame)');
    assert.ok(last.sentEpoch >= first.sentEpoch && last.sentAt > first.sentAt && last.ackAt === null && last.queue === null);
    assert.equal(src.state().n, 8);
    // the devices were put back for the next row, Live is off
    await sleep(100);
    assert.deepEqual([r.fake.dev.x, r.fake.dev.y, r.fake.dev.z, r.fake.dev.exp, r.fake.dev.bin, r.fake.dev.lamp, r.fake.dev.live], [0, 0, 0, 10, 1, 4, false], 'the devices are back at the reference and Live is off');
    const order = r.fake.log.map(c => c[0]);
    assert.ok(order.indexOf('z') < order.indexOf('live') && order.indexOf('exposure') < order.indexOf('live'), 'setup before Live on');
    assert.ok(order.lastIndexOf('live') < order.lastIndexOf('config'), 'the restore comes after Live off');
    ok('the source: setup before Live, an action at a frame number, frames recorded with hash and ground truth, a frame-driven biology clock, the devices restored and Live off at the end');
  } finally { await r.done(); }
}
{
  const r = await rig();
  try {
    const src = startScopeSource({ micro: r.micro, fps: 50, mode: 'wall' });
    src.start(); await sleep(400);
    const n1 = src.sent.length; assert.ok(n1 > 2, `frames arrive (${n1})`);
    await src.pause(); await sleep(200); const n2 = src.sent.length; await sleep(300);
    assert.ok(src.sent.length - n2 <= 1, 'Live off: no new frames');
    await r.control.moveXY(3, 0);
    await src.resume(); await sleep(400);
    assert.ok(src.sent.length > n2 + 2, 'Live on again: frames continue');
    assert.equal(r.fake.dev.x, 3, 'a wall-mode source leaves the devices where the person put them');
    await src.stop(3000);
    assert.equal(r.fake.dev.x, 3, 'and stopping does not restore them');
    assert.equal(r.fake.dev.live, false);
    ok('wall mode: pause and resume are Live off and on, the person\'s devices are never moved back');
  } finally { await r.done(); }
}

// --- D: a scored row through the real page -------------------------------------------------------------------------------------------------
{
  const model = findModels()[0], mdl = model ? model.path : FIXTURES.A.model;
  const r = await rig({ sensor: 128 });
  try {
    const movie = { n: r.sample.n, dir: 'synthetic', meta: { pixelNm: 100, dtMin: 2, bits: 16, decodable: true } };
    const ctx = { source: 'scope', micro: r.micro, movie, indices: frameIndices(movie.n, 5, 1), stride: 1, modelPath: mdl, headless: true, pluginUrl: r.fake.url,
      args: { fps: 25, gpu: 'off', route: 'live', html: null, highPerf: false, localise: false, pxNm: null } };
    const base = await runRow(ctx, { id: 'baseline', kind: 'baseline', description: 'test' }, () => {}, 'live');
    assert.deepEqual([base.source, base.route, base.timing.sent, base.timing.received, base.timing.lost], ['scope', 'live', 5, 5, 0], JSON.stringify(base.timing));
    assert.equal(base.accuracy.perFrame.length + base.timing.skipped, 5, 'every frame is scored or counted skipped');
    assert.ok(base.accuracy.perFrame.length >= 1 && base.timing.latencyMs.p50 > 0, 'at least the last frame is scored, with a latency');
    assert.equal(base.timing.queueMax, null, 'a queue depth is not readable through Micro-Manager');
    const walked = await runRow(ctx, { id: 'walk', kind: 'microscope', description: 'stage', actions: [{ at: 1, cmd: 'xy', args: m => [m.scope.o.originX + 2, m.scope.o.originY] }] }, () => {}, 'live');
    assert.deepEqual([walked.timing.sent, walked.timing.received, walked.timing.lost], [5, 5, 0]);
    assert.ok(r.fake.log.some(c => c[0] === 'xy' && Number(c[1]) === 2), 'the row moved the stage through the command loop');
    assert.ok(walked.accuracy.perFrame.every(f => f.nGt > 0), 'ground truth exists for every scored frame, also after the stage moved');
    ok('a scored row through the real page: frames from the double reach webSMLM, are found by their hash, scored against the labels of exactly that view; a row that moves the stage keeps its ground truth');
  } catch (e) { if (/executable|chromium|browser/i.test(e.message)) skip('a scored row through the real page', `no browser: ${e.message.split('\n')[0]}`); else throw e; }
  finally { await r.done(); }
}

// --- E: the plan -----------------------------------------------------------------------------------------------------------------------------------
{
  const plan = buildScopePlan({ meta: { bits: 16 } }), ids = plan.map(p => p.id);
  assert.ok(!plan.some(p => p.perturb), 'no perturbation made by the harness: what changes the frames is the microscope\'s own settings');
  for (const id of ['baseline', 'gpu-off', 'px-minus20', 'fps-slow', 'fps-fast', 'defocus-0.3', 'exposure-quarter', 'lamp-dim', 'binning-2', 'stage-walk', 'focus-sweep']) assert.ok(ids.includes(id), id);
  assert.equal(new Set(ids).size, ids.length, 'unique ids');
  const fake = { scope: { o: { originX: 5, originY: -2, bestFocusUm: 1.5, refExposureMs: 10 } } };
  const known = new Set(['xy', 'z', 'exposure', 'binning', 'roi', 'property', 'config', 'live']);
  for (const p of plan) for (const c of [...(p.setup || []), ...(p.actions || [])]) {
    assert.ok(known.has(c.cmd), `${p.id}: ${c.cmd} is a command of the loop`);
    const a = typeof c.args === 'function' ? c.args(fake) : c.args;
    assert.ok(Array.isArray(a) && a.every(v => typeof v === 'string' || Number.isFinite(v)), `${p.id}: arguments are numbers or names`);
  }
  assert.deepEqual(plan.find(p => p.id === 'defocus-0.3').setup[0].args(fake), [1.8]);
  assert.deepEqual(plan.find(p => p.id === 'stage-walk').actions.map(a => [a.at, ...a.args(fake)]), [[15, 15, -2], [30, 25, -2], [45, 35, -2]]);
  assert.equal(plan.find(p => p.id === 'binning-2').pxnmFactor, 2, 'with 2 x 2 binning the true pixel is twice as large');
  ok('the plan: the harness\'s own perturbations are gone, the microscope rows use Micro-Manager\'s commands with arguments taken from the sample\'s origin, best focus and reference exposure');
}

// --- F: the stop request -------------------------------------------------------------------------------------------------------------------------
{
  const f = join(tmp, 'stop.flag'), env = { WEBSMLM_STOP_FILE: f };
  assert.equal(stopRequested(env), false); assert.equal(stopRequested({}), false, 'no file named: never a stop');
  let fired = 0; const cancel = onStopRequest(() => fired++, { ms: 20, env });
  await sleep(100); assert.equal(fired, 0);
  writeFileSync(f, 'stop'); await sleep(150);
  assert.equal(fired, 1, 'fires once when the file appears'); await sleep(100); assert.equal(fired, 1);
  cancel();
  assert.equal(isGraceful('live:microscope') && isGraceful('live:sim-experiment:watch') && isGraceful('live:sim-experiment'), true);
  assert.equal(isGraceful('gpu:all') || isGraceful('harness:test') || isGraceful(undefined), false, 'only the live scripts are asked to stop gracefully; every other script is ended at once');
  ok('the stop request: the file the dashboard creates ends a script gracefully, once; only live scripts get one');
}

// --- G: a watch run ------------------------------------------------------------------------------------------------------------------------------
{
  const model = findModels()[0], mdl = model ? model.path : FIXTURES.A.model;
  const r = await rig({ sensor: 128 });
  const notes = {};
  try {
    const movie = { n: r.sample.n, dir: 'synthetic', meta: { pixelNm: 100, dtMin: 2, bits: 16, decodable: true } };
    const ctx = { source: 'scope', micro: r.micro, chain: { kind: 'scope', label: 'test double', sample: { field: [256, 256], pixelNm: 100, sensor: [128, 128], frames: 20, dtMin: 2 } }, movie, indices: [], stride: 1, modelPath: mdl, headless: true, pluginUrl: r.fake.url,
      args: { fps: 25, fpsSet: true, speed: 2, autostart: true, gpu: 'off', route: 'live', html: null, highPerf: false, localise: false, startMm: false, headless: true } };
    let ended = false;
    const STOP_FLAG = join(tmp, 'watch-stop.flag'); process.env.WEBSMLM_STOP_FILE = STOP_FLAG;
    const post = (url, cmd, arg) => fetch(url + 'cmd', { method: 'POST', body: JSON.stringify({ cmd, arg }) });
    const job = async h => {
      try {
        await h.page.waitForFunction(() => typeof liveStreamState !== 'undefined' && liveStreamState && liveStreamState.frameOffset >= 5, null, { timeout: 60000 });
        // the control window's commands reach the microscope
        const sc = r.micro.scope;
        await post(h.controlUrl, 'speed', 3); notes.speed = sc.o.bioMinPerSec;
        await post(h.controlUrl, 'bioPause'); notes.paused = sc.o.bioMinPerSec;
        await post(h.controlUrl, 'bioResume'); notes.resumed = sc.o.bioMinPerSec;
        const b = sc.bioMin(); await post(h.controlUrl, 'jump', 30); notes.jumped = sc.bioMin() - b;
        await post(h.controlUrl, 'liveOff'); await sleep(200); notes.liveOff = r.fake.dev.live;
        await post(h.controlUrl, 'liveOn'); await sleep(300); notes.liveOn = r.fake.dev.live;
        notes.state = await (await fetch(h.controlUrl + 'state')).json();
        await post(h.controlUrl, 'jump', 1000); await sleep(150); notes.ended = (await (await fetch(h.controlUrl + 'state')).json()).text;     // past the last frame of the sample
        await post(h.controlUrl, 'restart'); await sleep(150); notes.restarted = (await (await fetch(h.controlUrl + 'state')).json()).text;
        // the first Stop: Live off, webSMLM keeps its frames and masks, the run goes on
        notes.before = await h.page.evaluate(() => liveStreamState.frameOffset);
        writeFileSync(STOP_FLAG, 'stop');            // what the dashboard's first Stop does: the run turns Live off and ends the stream, nothing is killed
        for (let i = 0; i < 100 && r.fake.dev.live; i++) await sleep(50);
        await sleep(600);
        notes.after = await h.page.evaluate(() => ({ active: liveStreamState.active, frames: liveStreamState.frameOffset, kept: liveStreamState.rawFrames.length, live: segLiveInfo().live, keptRule: liveStreamKept(), stopDisabled: document.getElementById('stopBtn').disabled }));
        notes.deviceLive = r.fake.dev.live; notes.stillRunning = !ended;
        await post(h.controlUrl, 'stop');            // a second Stop in the window changes nothing
        h.end('the test is done');
      } catch (e) { notes.error = e.message; h.end('the test failed'); }
    };
    const logs = [];
    await watchScope(ctx, m => logs.push(m), { onReady: h => { job(h); } });
    ended = true;
    assert.equal(notes.error, undefined, notes.error);
    assert.deepEqual([notes.speed, notes.paused, notes.resumed], [3, 0, 3], 'speed, freeze and let them grow');
    assert.ok(Math.abs(notes.jumped - 30) < 1, `a jump of 30 min moved the biology by ${notes.jumped}`);
    assert.deepEqual([notes.liveOff, notes.liveOn], [false, true], 'Live off and on from the window');
    assert.match(notes.state.text, /biology .* min of .*\n.*Live ON.*\n.*stage x .* exposure .* binning/s, notes.state.text);
    assert.match(notes.ended, /biology 40\.0 min of 40\.0 .*THE MOVIE HAS ENDED/, 'past the last frame the counter stops at the end and says so: ' + notes.ended);
    assert.doesNotMatch(notes.restarted, /THE MOVIE HAS ENDED/, 'Start again from the first frame plays it again');
    assert.ok(notes.after.frames >= notes.before, 'no frame lost at Stop');
    assert.equal(notes.after.active, false, 'the webSMLM session has ended');
    assert.equal(notes.after.kept, notes.after.frames, 'and keeps every frame');
    assert.equal(notes.after.live && notes.after.keptRule, true, 'and the masks (live segmentation of the retained frames goes on)');
    assert.equal(notes.deviceLive, false, 'Micro-Manager Live is off');
    assert.equal(notes.stillRunning, true, 'the run did not end at the first Stop: the windows stay');
    assert.ok(logs.join('\n').includes('STOPPED:'), 'the terminal says so');
    ok('a watch run: the control window buttons (speed, freeze, jump, Live) reach the microscope; the dashboard Stop (the stop file) turns Live off, ends the stream in webSMLM, keeps every frame and its masks, and the run goes on until it is ended');
  } catch (e) { if (/executable|chromium|browser/i.test(e.message)) skip('a watch run', `no browser: ${e.message.split('\n')[0]}`); else throw e; }
  finally { delete process.env.WEBSMLM_STOP_FILE; await r.done(); }
}

// --- H: what the status line says about Live --------------------------------------------------------------------------------------------------------
{
  const w = o => liveWord({ stopped: false, alive: true, paused: false, live: true, sent: 10, measuredFps: 5, ...o });
  assert.equal(w({}), 'ON');
  assert.equal(w({ measuredFps: null }), 'ON, but no new frames');
  assert.match(w({ alive: false }), /^NO ANSWER: Micro-Manager is closed or not responding/, 'a closed Micro-Manager is never "starting"');
  assert.match(w({ alive: false, sent: 0 }), /^starting/, 'before the first frame it is starting');
  assert.match(w({ live: false }), /^OFF in Micro-Manager/, 'Live stopped in Micro-Manager itself');
  assert.equal(w({ live: false, sent: 0 }), 'starting');
  assert.equal(w({ paused: true }), 'OFF');
  assert.equal(w({ stopped: true, alive: false }), 'STOPPED', 'our own Stop wins');
  ok('the Live word: ON, ON without new frames, OFF, STOPPED, and NO ANSWER for a Micro-Manager that is closed (never "starting")');
}

console.log(`\n${passed} checks passed${skipped ? `, ${skipped} skipped` : ''}.`);
process.exit(0);
