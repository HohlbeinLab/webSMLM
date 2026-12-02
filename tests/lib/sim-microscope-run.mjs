// Starts the whole simulated microscope in the real Micro-Manager, with no click: the sample (the kit's --flux movie), the microscope model and its render server, our
// hardware configuration and dedicated profile, the current plugin jar in mmplugins, and Micro-Manager itself (opened detached, never closed by this code). When it
// returns, Micro-Manager's command loop answers, the streaming server is up, and Live is on: the frames the viewer shows are the simulated microscope's.
//   node tests/lib/sim-microscope-run.mjs [--seed N] [--sample DIR] [--speed MIN_PER_S] [--no-launch]     (npm --prefix tools run live:microscope; the dashboard's Seed box is WEBSMLM_SIM_SEED)
//   node tests/lib/sim-microscope-run.mjs --uninstall     (npm --prefix tools run live:microscope:uninstall): takes back what a run put outside the repo; Micro-Manager closed
// Things only the user can do are asked for in plain words (ask) and waited for, a bounded time: closing a Micro-Manager that was opened with another
// configuration (it is never closed from here), and nothing else.
// What a run puts OUTSIDE the repo, only while Micro-Manager is closed: the profile (its file and one Index.json entry, with a copy of Index.json) and the plugin jar in
// mmplugins. temp/sim-microscope/installed.json records the jar (and a copy of a jar that was there before), and uninstallChain() undoes all of it.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findInstall, listMmProcesses, realDeps } from './mm-real.mjs';
import { repoRoot } from './launch.mjs';
import { Microscope, loadSample, startMicroscopeServer } from './sim-microscope.mjs';
import { MICROSCOPE_ROOT, MmControl, PROFILE_NAME, SIM_PORT, installProfile, launchMicroManager, removeProfile, writeChainFiles } from './sim-mm-chain.mjs';
import { SimSkip, ensureMovie } from './sim-movie.mjs';
import { onStopRequest } from './stop-request.mjs';
import { offerSetup, setupDeps } from './mm-setup.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
// The sample every scored and watched run uses unless --movie says otherwise: the kit's growing-cell movie with the electrons before the camera (--flux), a field of 1280 px
// (the sensor is 512 px, so the stage has somewhere to go), 24 founder cells. About 20 minutes the first time (3 GB under temp/), then it is found again by its hash.
export const SAMPLE_OPTS = { frames: 150, dtMin: 1, doublingMin: 30, extraArgs: ['--founders', '24', '--flux', '--set', 'synth.size_px=1280'] };
export const ensureSample = ({ seed = 424242, workers = 8, log = () => {}, frames } = {}) => ensureMovie({ seed, workers, log, ...SAMPLE_OPTS, frames: frames ?? SAMPLE_OPTS.frames });
export const SAMPLE_REMEDY = 'python tools/segmodel/segmodel.py timelapse --seed 424242 --frames 150 --dt-min 1 --doubling-min 30 --founders 24 --flux --set synth.size_px=1280   (about 20 minutes, 3 GB under temp/; the scripts make it themselves from their seed)';
export const JAR = join(repoRoot, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'target', 'webSMLM_Streaming.jar');
const sha = f => createHash('sha256').update(readFileSync(f)).digest('hex');

// The newest complete flux movie under temp/segmodel/data/timelapse (or `dir`): -> its folder, or null.
export function findSample(dir = join(repoRoot, 'temp', 'segmodel', 'data', 'timelapse'), fs = { existsSync, readFileSync, readdirSync, statSync }) {
  if (!fs.existsSync(dir)) return null;
  if (fs.existsSync(join(dir, 'timelapse.json'))) return dir;
  let best = null;
  for (const d of fs.readdirSync(dir)) {
    const p = join(dir, d), h = join(p, 'timelapse.json');
    if (!fs.existsSync(h)) continue;
    let j; try { j = JSON.parse(fs.readFileSync(h, 'utf8')); } catch { continue; }
    if (!j.complete || !j.params || !j.params.flux || !j.size_px || j.size_px <= 512) continue;          // a field larger than the 512 px sensor
    const t = fs.statSync(h).mtimeMs;
    if (!best || t > best.t) best = { p, t };
  }
  return best && best.p;
}

export const UNDO_COMMAND = 'npm --prefix tools run live:microscope:uninstall';
const sleep0 = ms => new Promise(r => setTimeout(r, ms));
const profilesDirOf = deps => join(deps.env.LOCALAPPDATA || '', 'Micro-Manager', 'UserProfiles');
const recordPath = root => join(root, 'installed.json');
const readRecord = root => { try { return JSON.parse(readFileSync(recordPath(root), 'utf8')); } catch { return {}; } };
const writeRecord = (root, rec) => { mkdirSync(root, { recursive: true }); writeFileSync(recordPath(root), JSON.stringify(rec, null, 2)); };

// Copies the built jar over the installed one when they differ (only while Micro-Manager is closed: it holds the file open). -> 'same' | 'updated' | 'not built'.
// A copy that fails THROWS with the error text and what to do (EPERM under Program Files, EBUSY while Micro-Manager holds the jar): going on with an old or missing jar
// would only show up minutes later as "the start-up script did not run". With `root`, the jar's hash is recorded in root/installed.json, with a copy of the jar that was
// there before (the first time only: it is not recorded as ours), which is what uninstallChain() goes by.
export function ensureJar(install, jar = JAR, copy = copyFileSync, root = null) {
  const dst = join(install.mmplugins, 'webSMLM_Streaming.jar');
  if (!existsSync(jar)) return 'not built';
  if (existsSync(dst) && sha(dst) === sha(jar)) return 'same';
  try {
    const rec = root ? readRecord(root) : null;
    if (rec && !rec.jar) {
      rec.jar = { dst, existed: existsSync(dst) };
      if (rec.jar.existed) { rec.jar.backup = join(root, 'jar-backup', basename(dst)); mkdirSync(dirname(rec.jar.backup), { recursive: true }); copyFileSync(dst, rec.jar.backup); }
    }
    copy(jar, dst);
    if (rec) { rec.jar.sha = sha(jar); writeRecord(root, rec); }
  } catch (e) {
    const fix = e.code === 'EBUSY' ? 'Micro-Manager holds the jar open: close Micro-Manager (File > Exit) and run again.'
      : e.code === 'EPERM' || e.code === 'EACCES' ? `${install.mmplugins} is not writable for this user (it is under Program Files): give your user write access to that folder once (folder Properties > Security > Edit), or copy ${jar} there by hand while Micro-Manager is closed, then run again.`
        : `check that ${install.mmplugins} exists and can be written, or copy ${jar} there by hand while Micro-Manager is closed, then run again.`;
    throw new Error(`could not copy the plugin jar into Micro-Manager's mmplugins folder (${e.message}). Nothing was changed there. ${fix}`);
  }
  return 'updated';
}

// -> the running Micro-Manager processes. A Windows that does not answer is NOT "none is running" (the profile install and a second launch would happen over an open
// Micro-Manager): the query is repeated; a fresh state.txt from our own start-up is proof that it is open; otherwise it is a question to the user, who answers it by closing
// Micro-Manager and running again (or, knowing it is closed, WEBSMLM_MM_CLOSED=1).
export async function openMicroManagers(deps, control, { retries = 3, pauseMs = 1000 } = {}) {
  let why = '';
  for (let i = 0; i < retries; i++) {
    try { return await listMmProcesses(deps); } catch (e) { if (e.code !== 'MM_PROCESS_LIST_UNKNOWN') throw e; why = e.message; if (i < retries - 1) await sleep0(pauseMs); }
  }
  if (control && control.alive()) return [{ pid: 0, name: 'MMStudio', since: '', cmd: 'answers in state.txt' }];
  if ((deps.env || {}).WEBSMLM_MM_CLOSED === '1') return [];
  throw new SimSkip(`I cannot tell whether Micro-Manager is open: ${why}. Nothing was changed. Close Micro-Manager if it is open (File > Exit) and run again; if Windows keeps not answering and you know it is closed, run with WEBSMLM_MM_CLOSED=1.`);
}

// The one command that takes back what this chain put outside the repo: the profile file, its Index.json entry and the copy of Index.json, and the plugin jar when this
// script is the one that put it there (a jar of the user's own that it replaced is put back; a jar that changed since, or was never recorded, is left and named).
// Refuses while Micro-Manager runs or cannot be asked: it rewrites Index.json when it ends and would bring the entry back. temp/sim-microscope (inside the repo,
// git-ignored) stays. -> {profile: bool, jar: 'removed' | 'restored' | 'changed' | 'unrecorded' | 'none'}
export async function uninstallChain({ deps = realDeps(), root = MICROSCOPE_ROOT, profilesDir, mmplugins, log = () => {} } = {}) {
  let procs;
  try { procs = await openMicroManagers(deps, new MmControl(root)); } catch (e) { throw e instanceof SimSkip ? new Error(e.message) : e; }
  if (procs.length) throw new Error('Micro-Manager is open: close it (File > Exit) and run this again. I never close it myself, and it would bring the profile back when it ends. Nothing was changed.');
  profilesDir = profilesDir || profilesDirOf(deps);
  mmplugins = mmplugins || (findInstall(deps) || {}).mmplugins;
  const profile = removeProfile({ profilesDir }).removed;
  log(profile ? `profile "${PROFILE_NAME}" removed from ${profilesDir} (its file, its Index.json entry and the copy of Index.json)` : `no profile "${PROFILE_NAME}" in ${profilesDir}: nothing to remove`);
  const rec = readRecord(root), j = rec.jar, dst = mmplugins && join(mmplugins, 'webSMLM_Streaming.jar'), there = !!dst && existsSync(dst);
  let jar = 'none';
  if (there && !j) { jar = 'unrecorded'; log(`the jar ${dst} was not put there by a recorded run of this script (it may be your own install of the streaming plugin): left in place; delete it by hand if you do not use Plugins > webSMLM Streaming`); }
  else if (there && sha(dst) !== j.sha) { jar = 'changed'; log(`the jar ${dst} is no longer the one this script copied (it was replaced since): left in place`); }
  else if (there && j.existed && j.backup && existsSync(j.backup)) { copyFileSync(j.backup, dst); jar = 'restored'; log(`the jar ${dst} is the one that was there before this script copied its own (put back from ${j.backup})`); }
  else if (there) { unlinkSync(dst); jar = 'removed'; log(`the jar ${dst}, which this script copied, is removed`); }
  else log(`no plugin jar at ${dst || 'the mmplugins folder (Micro-Manager is not found)'}: nothing to remove`);
  if (j && jar !== 'changed') {                                                  // the record is spent unless the jar is still there and still ours to decide about
    delete rec.jar; rmSync(join(root, 'jar-backup'), { recursive: true, force: true });
    if (Object.keys(rec).length) writeRecord(root, rec); else rmSync(recordPath(root), { force: true });
  }
  log(`done; ${root} inside the repo is git-ignored and stays (delete it by hand if you want it gone)`);
  return { profile, jar };
}

// opts: {sampleDir, root, speed (biology minutes per second), launch (false: Micro-Manager is opened by hand), log, ask, waitMs}
export async function startMicroscope({ sampleDir, root = MICROSCOPE_ROOT, speed = 2, launch = true, live = true, fps = 0, log = () => {}, ask = () => {}, waitMs = 300000, port = SIM_PORT, deps = realDeps() } = {}) {
  const dir = sampleDir || findSample();
  if (!dir) throw new SimSkip(`no sample for the simulated microscope (a kit movie larger than the 512 px sensor, made with --flux) — make it: ${SAMPLE_REMEDY}`);
  const sample = loadSample(dir), scope = new Microscope(sample, { bioMinPerSec: speed });
  log(`sample ${dir}: field ${sample.W} x ${sample.H} px at ${sample.pixelNm.toFixed(1)} nm/px (${(sample.W * sample.pixelNm / 1000).toFixed(0)} um), ${sample.n} frames of ${sample.dtMin} min, speed ${speed} min of biology per second`);
  const install = findInstall(deps);
  if (!install) throw new SimSkip('Micro-Manager 2.x is not installed (or set WEBSMLM_MM_DIR to its folder) — install Micro-Manager 2.0');
  const server = await startMicroscopeServer(scope, { port, fps });
  const files = writeChainFiles({ root, pixelUm: sample.pixelNm / 1000, simUrl: server.url, autoLive: false });
  const control = new MmControl(root);
  const stop = async () => { await server.close(); };
  try {
    let procs = await openMicroManagers(deps, control);          // an unknown answer from Windows ends the run here with a question, it never counts as "closed"
    if (procs.length && !control.alive()) {            // Micro-Manager is open, but not with our start-up script (or with an older copy of it)
      const t = 'Micro-Manager is open, but not with the simulated microscope (another configuration, or an older start). Please close it (File > Exit); I never close it myself. I then open it with the simulated microscope.';
      log(t); ask(t);
      for (let i = 0; i < waitMs / 2000 && procs.length; i++) { await sleep(2000); procs = await openMicroManagers(deps, control); }
      if (procs.length) throw new SimSkip(`Micro-Manager was still open with another configuration after ${waitMs / 1000} s — close it (File > Exit) and run again`);
      ask('');
    }
    if (!procs.length) {
      const jar = ensureJar(install, JAR, copyFileSync, root);
      if (jar === 'not built') throw new SimSkip(`the plugin jar is not built (${JAR}) — cd tools/micromanager_plugin/webSMLM_Streaming && mvn package -Dmm.install.dir="${install.dir}"`);
      if (jar === 'updated') log(`the plugin jar in ${install.mmplugins} is now the current build`);
      const profilesDir = profilesDirOf(deps), r = installProfile({ profilesDir, cfgPath: files.cfgPath, startupScript: files.startupScript });
      log(`profile "${PROFILE_NAME}" ${r.added ? 'added to' : 'already in'} ${profilesDir} (a copy of Index.json is ${r.indexBackup})`);
      log(`to take all of it back (the profile, its Index.json entry, the copy of Index.json and the plugin jar), with Micro-Manager closed: ${UNDO_COMMAND}`);
      rmSync(join(root, 'state.txt'), { force: true });            // the state or start-up error of an earlier start must not be read as this one's
      if (launch) { launchMicroManager(install); log('Micro-Manager is opening with the simulated microscope (it stays open when this ends; I never close it) ...'); }
      else { const t = 'Please open Micro-Manager with the profile webSMLM-simulation (I do not open it: --no-launch).'; log(t); ask(t); }
    }
    // A start-up that failed (the streaming port taken, a device error) writes startup_error to state.txt and never reports in: stop at once instead of after waitMs.
    const failed = () => { const e = control.startupError(); return e ? new Error(`Micro-Manager's start-up of the simulated microscope failed: ${e} (the newest file in ${join(install.dir, 'CoreLogs')} has the details)`) : null; };
    for (let i = 0; i < waitMs / 500 && !control.alive(); i++) { const f = failed(); if (f) { ask(''); throw f; } await sleep(500); }
    ask('');
    if (!control.alive()) { const f = failed(); if (f) throw f; throw new SimSkip(`Micro-Manager did not report in within ${waitMs / 1000} s: its start-up script did not run (see ${join(root, 'state.txt')} and the newest file in ${join(install.dir, 'CoreLogs')})`); }
    const s = control.state();
    if (![s.x, s.y, s.z].every(v => Number.isFinite(Number(v)))) throw new Error(`the state file ${join(root, 'state.txt')} has no stage position: it is not the simulated microscope's (x=${s.x} y=${s.y} z=${s.z})`);
    // The stage and focus where they stand now are the sample's centre and best focus; only then does Live start.
    scope.o.originX = Number(s.x); scope.o.originY = Number(s.y); scope.o.bestFocusUm = Number(s.z);
    log(`${procs.length ? 'attached to the open Micro-Manager (its simulated microscope was already running)' : 'Micro-Manager started'}: stage at (${s.x}, ${s.y}) um is the sample's centre, focus at ${s.z} um is best focus; exposure ${s.exposureMs} ms, binning ${s.binning}`);
    if (live) { await control.live(true); log('Live is on: the picture in Micro-Manager is the simulated microscope\'s'); }
    else await control.live(false);                    // the caller starts Live when it is ready (a Live left on by an earlier run would stream before the page is connected)
    return { scope, sample, server, control, install, files, stop, attached: procs.length > 0, listen: server.listen, setFps: server.setFps };
  } catch (e) { await stop(); throw e; }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const a = process.argv.slice(2), get = k => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  try {
    if (a.includes('--uninstall')) {
      let r;
      try { r = await uninstallChain({ log: console.log }); } catch (e) { console.error(`!!! ${e.message}`); process.exit(1); }       // a refusal is a plain line, not a stack
      console.log(r.profile || r.jar !== 'none' ? '\nTaken back. The next run puts the profile (and the jar) there again.' : '\nNothing of this chain was found outside the repo.');
      process.exit(0);
    }
    // The sample comes from the seed (the dashboard's Seed box reaches this as WEBSMLM_SIM_SEED), made the first time and found again by its hash: the same number gives the same
    // cells here and in tests/livestream/sim-experiment.mjs (watch and auto), which ask ensureSample() the same way.
    const seedText = get('--seed') ?? (/^\d+$/.test(process.env.WEBSMLM_SIM_SEED || '') ? process.env.WEBSMLM_SIM_SEED : '424242'), seed = Number(seedText);
    if (!/^\d+$/.test(seedText) || !Number.isSafeInteger(seed)) throw new Error(`--seed needs a whole number, got "${seedText}"`);
    // What the run needs and is missing (Python, the kit, the sample, the plugin) is offered here with its plan, before anything starts (tests/lib/mm-setup.mjs). This file's own
    // functions are handed over: a lazy import of the entry file from inside its own top-level await would wait for itself.
    if (!get('--sample')) await offerSetup(setupDeps({ _sim: { findSample, ensureSample, ensureJar, uninstallChain } }), { ids: ['sample', 'plugin'], yes: a.includes('--yes'), log: console.log });
    let sampleDir = get('--sample');
    if (!sampleDir) { console.log(`sample for seed ${seed} (made now when it is not there yet: about 20 minutes the first time):`); sampleDir = await ensureSample({ seed, log: console.log }); }
    const m = await startMicroscope({ sampleDir, speed: Number(get('--speed') || 1), launch: !a.includes('--no-launch'), log: console.log, ask: t => t && console.log(`\nPLEASE: ${t}\n`) });
    console.log('\nThe simulated microscope runs. Move the stage, change focus, exposure, binning or the lamp in Micro-Manager and watch the picture. Stop (or Ctrl+C) turns Live off and ends the render server; Micro-Manager stays open.');
    await new Promise(r => { onStopRequest(r); process.once('SIGINT', r); process.once('SIGTERM', r); });
    await m.control.live(false).catch(() => {});       // Stop stops the live: without the render server the picture would fall back to the demo camera and keep running
    console.log('Live is off in Micro-Manager; the render server is stopped. Micro-Manager stays open.');
    await m.stop();
  } catch (e) {
    if (e instanceof SimSkip) { console.log(`SKIP simulated microscope: ${e.message}`); process.exit(0); }
    console.error(e.stack || e.message); process.exit(1);
  }
  process.exit(0);
}
