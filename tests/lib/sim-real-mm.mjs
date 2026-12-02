// The REAL Micro-Manager as the stream source of the simulated live experiment. The chain: this harness writes the movie's frames into a spool
// folder a few frames ahead; a BeanShell player (tests/lib/mm-player.bsh, run once in Micro-Manager's Script Panel) puts them into a Micro-Manager
// datastore and display at the playback rate; the real webSMLM_Streaming plugin finds the display and streams every frame over its WebSocket
// server; webSMLM (the page) connects to it like it does to a camera. Nothing here plays the plugin's role: that is tests/lib/sim-mock-mm.mjs,
// used only with --mock.
//
// startRealMM() has the same shape as startMockMM() so the harness runs either: the same record per frame sent
// ({i, frame, name, bytes, image, labels, sentAt, sentEpoch, perturb, hash}), the same pause/resume/skip/setFps/setPerturb/state/done.
// Differences, all honest limits of a real chain:
//   - sentEpoch is when the player put the frame into Micro-Manager (the player's own clock, read back from played.log), not when a socket
//     send happened; the plugin's send follows within milliseconds, but that is not measured here.
//   - Perturbations (noise, brightness, flicker, blur) are made here and spooled `ahead` frames before the player reads them, so a change acts
//     about `ahead` frames later; pause, speed and skip reach the player within ~50 ms.
//   - acks and queue depth belong to the plugin and the page and cannot be read from outside: state().acked and queue are null.
//   - nothing here can send the plugin's {"cmd":"stop"}: stop() is a no-op that returns null (the plugin sends it when Stop is pressed in its window).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { mmChecks, mmReady } from './mm-real.mjs';
import { repoRoot } from './launch.mjs';
import { encodeSingleFrameTiff16 } from './mini-tiff.mjs';
import { frameHash, perturbFrame } from './sim-movie.mjs';

export const DEFAULT_ROOT = join(repoRoot, 'temp', 'sim-mm');      // temp/ is git-ignored; never commit anything under it
export const PLUGIN_URL = 'ws://127.0.0.1:8765';
const TEMPLATE = join(repoRoot, 'tests', 'lib', 'mm-player.bsh');
const sleep = ms => new Promise(r => setTimeout(r, ms));

export { frameHash };
// java.util.Arrays.hashCode(short[]) of the same pixels (what the stand-in datastore logs).
export function javaHash(u16) { let h = 1; for (let i = 0; i < u16.length; i++) h = (Math.imul(31, h) + ((u16[i] << 16) >> 16)) | 0; return h; }

// Writes root/player.bsh (the template with ROOT filled in) and returns its path. The file is the same every time for one checkout, so Micro-Manager's
// Script Panel keeps showing it.
export function writePlayer(root = DEFAULT_ROOT) {
  mkdirSync(root, { recursive: true });
  const path = join(root, 'player.bsh');
  const text = readFileSync(TEMPLATE, 'utf8').replace('@@ROOT@@', root.replace(/\\/g, '/'));
  if (!existsSync(path) || readFileSync(path, 'utf8') !== text) writeFileSync(path, text);
  return path;
}
// The player's state.txt as {alive, job, phase, played, msg, version} (numbers where numbers), or null when missing or half written.
export function readState(root = DEFAULT_ROOT) {
  let t;
  try { t = readFileSync(join(root, 'state.txt'), 'utf8'); } catch { return null; }
  if (!/^end=1$/m.test(t)) return null;
  const o = Object.fromEntries(t.split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { alive: +o.alive, job: +o.job, phase: o.phase, played: +o.played, msg: o.msg || '', version: +o.version };
}
export const playerAlive = (root = DEFAULT_ROOT, maxAgeMs = 3000, now = Date.now()) => { const s = readState(root); return s && now - s.alive <= maxAgeMs && s.phase !== 'stopped' ? s : null; };

// opts: {movie, indices, fps, perturb, onSend, root, ahead, frameWaitMs, url}. Resolves once the job is written; start() lets it play.
export async function startRealMM({ movie, indices, fps = 2, perturb = {}, onSend = () => {}, root = DEFAULT_ROOT, ahead = 4, frameWaitMs = 15000, url = PLUGIN_URL } = {}) {
  mkdirSync(root, { recursive: true });
  let job = 1;
  try { const m = /^last=(\d+)/m.exec(readFileSync(join(root, 'control.txt'), 'utf8')); if (m) job = +m[1] + 1; } catch { /* the first job */ }   // `last` survives job=0 (abandoned)
  const dir = join(root, `job-${job}`);
  mkdirSync(dir, { recursive: true });
  const count = indices.length, spooled = [], sent = [], seenIdx = new Set();
  let p = { ...perturb }, rate = fps, paused = true, started = false, closed = false, skipReq = 0, playedMax = -1, skipSeen = 0, error = null;
  let logOffset = 0, doneResolve, timer;
  try { logOffset = statSync(join(root, 'played.log')).size; } catch { /* no log yet */ }
  const done = new Promise(r => { doneResolve = r; });
  const writeControl = (extra = {}) => writeFileSync(join(root, 'control.txt'), Object.entries({ last: job, job, count, fps: rate, paused: paused ? 1 : 0, skip: skipReq, waitMs: frameWaitMs, quit: 0, ...extra }).map(([k, v]) => `${k}=${v}`).join('\n') + '\nend=1\n');
  const bioMin = () => (movie.meta.dtMin == null ? null : (indices[Math.min(playedMax + 1, count) - 1] ?? 0) * movie.meta.dtMin);

  // One frame into the spool: the movie frame as it is now (or perturbed with the perturbation of this moment), written whole then renamed.
  function spool(i) {
    const idx = indices[i], f = movie.frame(idx);
    if (f.image === null && (p.noiseSd || p.brightnessDriftPct || p.flickerPct || p.blurSigmaPx)) throw new Error('a frame can only be perturbed when it is an uncompressed single-channel TIFF (this movie\'s frames are not)');
    const image = f.image === null ? null : perturbFrame(f.image, movie.w, movie.h, p, { frameIdx: idx, nFrames: movie.n, offset: movie.meta.offset, bits: movie.meta.bits });
    const bytes = image === f.image && (movie.meta.bits || 16) === 16 ? f.tiff : Buffer.from(encodeSingleFrameTiff16(image, movie.w, movie.h));   // the player puts in 16-bit frames only
    const part = join(dir, `${String(i).padStart(5, '0')}.part`);
    writeFileSync(part, bytes);
    renameSync(part, join(dir, `${String(i).padStart(5, '0')}.tif`));
    spooled[i] = { frame: idx, name: f.name, bytes, image, labels: f.labels, perturb: { ...p }, hash: image ? frameHash(image) : null };
  }
  function topUp() {
    const want = Math.min(count - 1, playedMax + 1 + Math.max(0, skipReq - skipSeen) + ahead);
    for (let i = spooled.length; i <= want; i++) spool(i);
  }
  function readLog() {
    let buf;
    try { buf = readFileSync(join(root, 'played.log')); } catch { return; }
    if (buf.length <= logOffset) return;
    const text = buf.subarray(logOffset).toString('utf8'), end = text.lastIndexOf('\n');
    if (end < 0) return;
    logOffset += Buffer.byteLength(text.slice(0, end + 1));
    for (const l of text.slice(0, end).split('\n')) {
      const [j, i, at] = l.trim().split(/\s+/).map(Number);
      if (j !== job || seenIdx.has(i) || !spooled[i]) continue;
      seenIdx.add(i);
      if (i > playedMax + 1) skipSeen += i - playedMax - 1;
      playedMax = Math.max(playedMax, i);
      const rec = { ...spooled[i], i, sentEpoch: at, sentAt: performance.now() - (Date.now() - at), queue: null, ackAt: null, ack: null };
      sent.push(rec);
      onSend(rec);
    }
  }
  const finish = () => { closed = true; clearInterval(timer); doneResolve({ sent: sent.length, skipped: count - sent.length, error }); };
  function tick() {
    if (closed) return;
    try {
      readLog();
      topUp();
      const s = readState(root);
      if (s && s.job === job && (s.phase === 'finished' || s.phase === 'error')) {
        readLog();
        if (s.phase === 'error') error = s.msg;
        finish();
      }
    } catch (e) { error = e.message; finish(); }
  }
  for (let i = 0; i <= Math.min(count - 1, ahead); i++) spool(i);
  writeControl();
  timer = setInterval(tick, 50);

  const api = {
    url, root, job, sent, done,
    // movie frames the player did not play although later ones were (skipped by the owner, or lost), and all unplayed ones once the job is over
    get skipped() { const upto = closed ? count - 1 : playedMax, out = []; for (let i = 0; i <= upto; i++) if (!seenIdx.has(i)) out.push(indices[i]); return out; },
    start() { if (started) return; started = true; paused = false; writeControl(); },
    pause() { paused = true; writeControl(); },
    resume() { if (!started) return api.start(); if (!paused) return; paused = false; writeControl(); },
    setFps(x) { rate = Math.max(0.01, +x); writeControl(); },
    skip(n) { const k = Math.max(0, Math.min(n | 0, count - (playedMax + 1) - Math.max(0, skipReq - skipSeen))); skipReq += k; writeControl(); },
    setPerturb(q) { p = { ...q }; },
    state: () => ({ i: playedMax + 1, n: count, paused, fps: rate, sent: sent.length, acked: null, queue: null, skipped: skipReq, perturb: { ...p }, bioMin: bioMin(), frame: indices[Math.min(playedMax + 1, count - 1)], player: (readState(root) || {}).phase }),
    async stop() { return null; },
    // Abandons the job (the player stays up for the next one) and removes its spool.
    close() { closed = true; clearInterval(timer); try { writeControl({ job: 0 }); } catch { /* gone */ } try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } },
  };
  return api;
}

// Starts a program that outlives this run and is NOT in its process tree (Stop in the dashboard and Ctrl+C end a run with taskkill /t, which also
// takes down every child): `cmd /c start` makes the program a child of a cmd.exe that exits at once, so nothing links it to this run any more.
// Used to open the owner's Micro-Manager when it is not running; this harness never closes it. Elsewhere: a plain detached spawn.
export function startDetached(exe, args = [], cwd = process.cwd()) {
  if (process.platform !== 'win32') { spawn(exe, args, { cwd, detached: true, stdio: 'ignore' }).unref(); return; }
  const q = x => `"${x}"`;
  spawn('cmd.exe', ['/d', '/s', '/c', `"start "" /D ${q(cwd)} ${q(exe)} ${args.map(q).join(' ')}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
}

// Brings the chain to "ready" or says exactly what is missing; never falls back to the mock by itself. `ask(text)` shows the request wherever the
// owner looks (the harness puts it in the control window and the terminal); the loop notices by itself when the thing asked for is done.
// -> {ready: true, player, items} or {ready: false, problems, items, player} after waitMs.
export async function ensureRealChain({ log = () => {}, ask = () => {}, waitMs = 300000, root = DEFAULT_ROOT, deps } = {}) {
  const player = writePlayer(root);
  const t0 = Date.now();
  let last = '';
  for (;;) {
    const items = await mmChecks(deps);
    const r = mmReady(items), alive = playerAlive(root);
    const problems = [...r.todo];
    if (!r.missing.includes('mm-running') && !alive) problems.push(`the frame player is not running: in Micro-Manager open Tools > Script Panel, open ${player} and click Run (once per Micro-Manager session)`);
    else if (r.missing.includes('mm-running')) problems.push(`then run the frame player: Tools > Script Panel > open ${player} > Run`);
    if (!problems.length) return { ready: true, player, items };
    const text = problems.map((x, i) => `${i + 1}. ${x}`).join('\n');
    if (text !== last) { last = text; log(`\nMicro-Manager is not ready yet. Please:\n${text}\n(this notices by itself when each is done; waiting up to ${Math.round(waitMs / 1000)} s)`); ask(text); }
    if (Date.now() - t0 >= waitMs) return { ready: false, problems, items, player };
    await sleep(2000);
  }
}
