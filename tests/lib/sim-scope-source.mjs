// The stream source of the simulated microscope in the REAL Micro-Manager, with the same shape as the mock and the frame player (tests/lib/sim-mock-mm.mjs, sim-real-mm.mjs):
// sent[] (one record per frame, found again in the page by the hash of its pixels), start / pause / resume / setFps / skip / state / stop / close and a `done` promise.
// The frames are not played from files: Micro-Manager's Live asks the render server (tests/lib/sim-microscope.mjs) for every frame, with the stage, focus, exposure, binning,
// ROI and lamp as they are in Micro-Manager's core at that moment. This source only watches what the server rendered (its ground truth is labelsFor(entry)) and, for a scored
// row, does what a person would do in Micro-Manager's windows through the same core: device settings before the row (setup) and at a frame number during it (actions).
//   mode 'frames' (scored runs): biology time = frame number x bioPerFrame from startBioMin, so every row shows the same frames whatever the machine's speed.
//   mode 'wall'   (a person watching): the wall clock times the speed, the cells grow whether or not anyone looks.
// A command is {cmd, args} (cmd: xy | z | exposure | binning | roi | property | config | live), args an array or a function of the microscope handle.
import { performance } from 'node:perf_hooks';
import { NO_PERTURB } from './sim-movie.mjs';

export const PLUGIN_WS = 'ws://127.0.0.1:8765';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const argsOf = (c, micro) => (typeof c.args === 'function' ? c.args(micro) : c.args || []);

// Every device back to where the sample's centre, best focus and the reference exposure are: the next row starts from the same microscope.
export async function restoreDevices(micro) {
  const o = micro.scope.o, c = micro.control;
  await c.binning(1); await c.roiReset(); await c.moveXY(o.originX, o.originY); await c.moveZ(o.bestFocusUm); await c.exposure(o.refExposureMs); await c.config('Lamp', 'Normal');
}

// opts: {micro (startMicroscope()'s handle), fps, total (frames to stream, Infinity = until stopped), mode, bioPerFrame, startBioMin, setup [], actions [{at, cmd, args}], onSend, url}
export function startScopeSource({ micro, fps = 2, total = Infinity, mode = 'frames', bioPerFrame = null, startBioMin = 0, setup = [], actions = [], onSend = () => {}, url = PLUGIN_WS } = {}) {
  const { scope, control } = micro, sent = [], errors = [], pendingCmds = [];
  let unlisten = null, started = false, finished = false, paused = false, fpsNow = fps, resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  done.catch(() => {});                                              // a failure is also reported to whoever awaits done; never an unhandled rejection
  const run = c => control.command(c.cmd, ...argsOf(c, micro)).catch(e => { errors.push(`${c.cmd} ${argsOf(c, micro).join(' ')}: ${e.message}`); });
  const record = entry => {
    if (finished || sent.length >= total) return;
    const k = sent.length, rec = { i: k, frame: entry.frameIdx, name: `frame-${String(k).padStart(5, '0')}.tif`, hash: entry.hash, sentAt: performance.now(), sentEpoch: entry.at, ackAt: null, queue: null,
      labels: scope.labelsFor(entry), bytes: null, entry, bioMin: entry.bioMin };
    sent.push(rec); onSend(rec);
    for (const a of actions) if (a.at === k) pendingCmds.push(run(a));
    if (sent.length >= total) finish();
  };
  async function finish() {
    if (finished) return; finished = true;
    try {
      if (unlisten) unlisten();
      await Promise.all(pendingCmds); await control.live(false);
      if (mode === 'frames') await restoreDevices(micro);          // a person's devices are left where they put them
      resolveDone();
    } catch (e) { rejectDone(e); }
  }
  const state = () => {
    const s = control.state() || {}, last = sent[sent.length - 1], recent = sent.filter(r => r.sentAt > performance.now() - 3000);
    return { sent: sent.length, n: Number.isFinite(total) ? total : null, frame: last ? last.frame : null, bioMin: last ? last.bioMin : scope.bioMin(), paused, fps: fpsNow, acked: null, queue: null, skipped: 0, perturb: NO_PERTURB,
      measuredFps: recent.length > 1 ? (recent.length - 1) / ((recent[recent.length - 1].sentAt - recent[0].sentAt) / 1000) : null,
      stage: s.x === undefined ? null : { x: Number(s.x), y: Number(s.y), z: Number(s.z) }, exposureMs: s.exposureMs === undefined ? null : Number(s.exposureMs), binning: s.binning === undefined ? null : Number(s.binning), roi: s.roi || null,
      live: s.live === 'true', alive: control.alive(5000), passedThrough: s.passedThrough === undefined ? null : Number(s.passedThrough), errors };
  };
  return {
    url, sent, skipped: [], done, state, errors,
    // Applies the row's device settings, restarts the biology clock, then Live on. Failures reach `done`.
    start() {
      if (started) return; started = true;
      (async () => {
        micro.setFps(fpsNow);
        for (const c of setup) await control.command(c.cmd, ...argsOf(c, micro));
        if (mode === 'frames') scope.restart({ startBioMin, bioPerFrame });
        unlisten = micro.listen(record);
        await control.live(true);
      })().catch(e => { finished = true; rejectDone(e); });
    },
    pause() { paused = true; return control.live(false).catch(e => errors.push(e.message)); },
    resume() { paused = false; return control.live(true).catch(e => errors.push(e.message)); },
    setFps(v) { fpsNow = v; micro.setFps(v); },
    skip(n) { scope.jump(n * (mode === 'frames' && bioPerFrame ? bioPerFrame : scope.s.dtMin)); },
    setPerturb() {},                                                  // frames are not touched here: the microscope's own settings are what changes them
    async stop(ms = 15000) { await Promise.race([finish(), sleep(ms)]); return null; },     // Live off and the devices back; the plugin sends no stop of its own for Live
    close() { if (unlisten) unlisten(); },
  };
}
