#!/usr/bin/env node
// The real-Micro-Manager frame source (tests/lib/sim-real-mm.mjs, tests/lib/mm-player.bsh) WITHOUT a running Micro-Manager: the player script runs under
// Micro-Manager's own Java and BeanShell (the installed jre\ and bsh jar) and its own ImageJ (ij.jar) reads the spooled TIFFs, with a stand-in for
// Micro-Manager's `mm` object (tests/lib/mm-player-stub.bsh) that logs what the datastore receives. What this proves: the file protocol, the pacing,
// pause / speed / skip, perturbations a few frames ahead, abandoning and starting the next job, the pixels that arrive (through the real ImageJ reader),
// and the readiness check. What it cannot prove: that Micro-Manager's real datastore, display and the plugin accept the frames (that is the live
// check with the owner, in the report). SKIP, with the remedy, when Micro-Manager's Java or jars are not found.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoRoot } from '../lib/launch.mjs';
import { findInstall, realDeps } from '../lib/mm-real.mjs';
import { encodeSingleFrameTiff16 } from '../lib/mini-tiff.mjs';
import { ensureRealChain, frameHash, javaHash, playerAlive, readState, startRealMM, writePlayer } from '../lib/sim-real-mm.mjs';
let passed = 0, skipped = 0;
const ok = name => { passed++; console.log(`  ok   ${name}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const within = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${what} did not happen within ${ms} ms`); })]);
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// A movie of 64x64 frames whose pixels are different in every frame.
const W = 64, H = 64;
const fake = n => ({ n, w: W, h: H, meta: { dtMin: 2, offset: 0, bits: 16 },
  frame: t => { const image = Uint16Array.from({ length: W * H }, (_, i) => 500 + ((t * 977 + i * 31) % 40000)); return { name: `${String(t).padStart(5, '0')}.tif`, tiff: Buffer.from(encodeSingleFrameTiff16(image, W, H)), image, labels: null }; } });

// --- pure ---------------------------------------------------------------------------------------------------------------------------------
{
  const a = Uint16Array.from([1, 2, 65535, 32768]), b = Uint16Array.from([1, 2, 65535, 32769]);
  assert.equal(frameHash(a), frameHash(Uint16Array.from(a))); assert.notEqual(frameHash(a), frameHash(b)); assert.equal(frameHash(a).length, 16);
  assert.equal(frameHash(new Uint16Array(a.buffer.slice(0))), frameHash(a), 'the hash follows the pixels, not the buffer');
  // Arrays.hashCode(short[]) of {1, 2, -1 (65535), -32768 (32768)}: ((((31+1)*31+2)*31-1)*31-32768)
  assert.equal(javaHash(a), ((((31 + 1) * 31 + 2) * 31 - 1) * 31 - 32768) | 0);
  ok('frame hash follows the pixels; the Java hash matches Arrays.hashCode(short[]) including 16-bit values above 32767');
  const root = mkdtempSync(join(tmpdir(), 'sim-real-mm-pure-'));
  try {
    const p = writePlayer(root), text = readFileSync(p, 'utf8'), m1 = statSync(p).mtimeMs;
    assert.ok(!text.includes('@@ROOT@@') && text.includes(`String ROOT = "${root.replace(/\\/g, '/')}";`));
    await sleep(20); writePlayer(root);
    assert.equal(statSync(p).mtimeMs, m1, 'the same file is not rewritten (Micro-Manager keeps showing it)');
    assert.equal(readState(root), null);
    writeFileSync(join(root, 'state.txt'), 'alive=1\njob=2\nphase=playing\nplayed=3\nversion=1\nmsg=\n');
    assert.equal(readState(root), null, 'a half-written state (no end=1) is ignored');
    writeFileSync(join(root, 'state.txt'), `alive=${Date.now()}\njob=2\nphase=playing\nplayed=3\nversion=1\nmsg=hi\nend=1\n`);
    assert.deepEqual([readState(root).job, readState(root).phase, readState(root).played, readState(root).msg], [2, 'playing', 3, 'hi']);
    assert.ok(playerAlive(root)); assert.equal(playerAlive(root, 3000, Date.now() + 10000), null, 'a state older than 3 s means the player is not running');
    ok('player file: the template with ROOT filled in, not rewritten when unchanged; the state file is read only when complete; "alive" needs a fresh heartbeat');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// --- the readiness check (no Micro-Manager needed: mmChecks gets fake answers) ----------------------------------------------------------------
{
  const root = mkdtempSync(join(tmpdir(), 'sim-real-mm-ready-'));
  try {
    const none = { platform: 'win32', env: {}, exists: () => false, readdir: () => { throw new Error('x'); }, read: () => { throw new Error('x'); }, stat: () => ({ mtime: new Date() }), run: async () => ({ status: -1, stdout: '' }), connect: async () => ({ state: 'refused' }) };
    const asked = [], logs = [];
    const r = await ensureRealChain({ log: m => logs.push(m), ask: t => asked.push(t), waitMs: 300, root, deps: none });
    assert.equal(r.ready, false);
    assert.ok(r.problems.length >= 3 && r.problems.every(x => x.length > 30));
    assert.equal(asked.length, 1, 'the request is made once, not every poll');
    assert.match(asked[0], /^1\. .*\n2\. /); assert.match(logs.join('\n'), /Micro-Manager is not ready yet. Please:/); assert.ok(r.player.endsWith('player.bsh'));
    ok('readiness: nothing there -> ready false after the wait, each problem in plain words, asked once (terminal and control window get the same text), never a silent fallback');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
// --- the player under Micro-Manager's own Java ----------------------------------------------------------------------------------------------
const install = findInstall(realDeps());
const javaExe = install && join(install.dir, 'jre', 'bin', 'java.exe');
const bshJar = install && existsSync(join(install.dir, 'plugins', 'Micro-Manager')) && readdirSync(join(install.dir, 'plugins', 'Micro-Manager')).find(n => /^bsh-.*\.jar$/.test(n));
if (!install || !existsSync(javaExe) || !bshJar || !existsSync(join(install.dir, 'ij.jar'))) {
  skipped++;
  console.log(`  SKIP the player under Micro-Manager's own Java and BeanShell: ${install ? `${install.dir} has no jre\\bin\\java.exe, bsh jar or ij.jar` : 'no Micro-Manager 2.x install found'} — install Micro-Manager 2.0 or set WEBSMLM_MM_DIR to its folder`);
} else {
  const root = mkdtempSync(join(tmpdir(), 'sim-real-mm-')).replace(/\\/g, '/');
  const player = writePlayer(root);
  writeFileSync(join(root, 'run.bsh'), `String STUBROOT = "${root}";\nsource("${repoRoot.replace(/\\/g, '/')}/tests/lib/mm-player-stub.bsh");\nsource("${player.replace(/\\/g, '/')}");\n`);
  const jvm = spawn(javaExe, ['-Djava.awt.headless=true', '-cp', `${join(install.dir, 'plugins', 'Micro-Manager', bshJar)};${join(install.dir, 'ij.jar')}`, 'bsh.Interpreter', join(root, 'run.bsh')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let jvmOut = '';
  jvm.stdout.on('data', d => { jvmOut += d; }); jvm.stderr.on('data', d => { jvmOut += d; });
  const putLog = () => { try { return readFileSync(join(root, 'put.log'), 'utf8').split('\n').filter(Boolean).map(l => l.split(' ')); } catch { return []; } };
  const events = () => { try { return readFileSync(join(root, 'events.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  const waitAlive = async () => { for (let i = 0; i < 100; i++) { if (playerAlive(root)) return; await sleep(100); } throw new Error(`the player never came up under BeanShell: ${jvmOut.slice(0, 600)}`); };
  try {
    await waitAlive();
    // 1: a job plays, in order, at the rate, with the pixels the datastore receives equal to the movie's
    {
      const movie = fake(6), got = [];
      const mm = await startRealMM({ movie, indices: [0, 1, 2, 3, 4, 5], fps: 20, root, onSend: r => got.push(r.i) });
      mm.start();
      const d = await within(mm.done, 30000, 'the job to finish');
      assert.deepEqual([d.sent, d.skipped, d.error], [6, 0, null]);
      assert.deepEqual(mm.sent.map(r => r.frame), [0, 1, 2, 3, 4, 5]); assert.deepEqual(got, [0, 1, 2, 3, 4, 5], 'onSend ran once per frame, in order');
      const puts = putLog(); assert.equal(puts.length, 6);
      puts.forEach((p, k) => { assert.equal(+p[1], k, 'coords time = index'); assert.equal(+p[2], javaHash(movie.frame(k).image), `frame ${k}: the pixels ImageJ read from the spool TIFF are the movie frame's`); assert.deepEqual([+p[3], +p[4]], [W, H]); });
      const gaps = mm.sent.slice(1).map((r, k) => r.sentEpoch - mm.sent[k].sentEpoch);
      assert.ok(median(gaps) >= 40 && median(gaps) <= 70, `median gap ${median(gaps)} ms for 20 frames/s`);
      assert.deepEqual(events().filter(e => /created/.test(e)), ['datastore created', 'display created'], 'one datastore and one display per job');
      assert.ok(mm.sent.every(r => r.hash === frameHash(movie.frame(r.frame).image)));
      mm.close();
      ok('real player: a job plays in order at the playback rate, one datastore and display, the datastore receives exactly the movie\'s pixels (through ImageJ)');
    }
    // 2: pause holds, resume continues, speed changes the gap
    {
      const mm = await startRealMM({ movie: fake(14), indices: [...Array(14).keys()], fps: 20, root });
      mm.start();
      while (mm.sent.length < 3) await sleep(20);
      mm.pause(); await sleep(150);
      const n = mm.sent.length; await sleep(500);
      assert.ok(mm.sent.length <= n + 1, `paused: ${n} then ${mm.sent.length}`);
      mm.setFps(5); mm.resume();
      while (mm.sent.length < n + 4) await sleep(20);
      const tail = mm.sent.slice(-3).map(r => r.sentEpoch), gap = median(tail.slice(1).map((x, k) => x - tail[k]));
      assert.ok(gap >= 150 && gap <= 260, `at 5 frames/s the gap is ${gap} ms`);
      mm.close();
      ok('real player: pause holds the stream, resume continues, the speed change shows in the gaps');
    }
    // 3: skip drops frames and the spool follows
    {
      const mm = await startRealMM({ movie: fake(14), indices: [...Array(14).keys()], fps: 10, root });
      mm.start();
      while (mm.sent.length < 2) await sleep(20);
      mm.skip(6);
      const d = await within(mm.done, 30000, 'the job to finish');
      assert.equal(d.error, null);
      const played = mm.sent.map(r => r.i);
      assert.ok(played.length < 14 && played.length >= 7, `played ${played}`);
      assert.equal(mm.skipped.length, 14 - played.length); assert.ok(mm.skipped.length >= 6, 'six frames were skipped');
      assert.deepEqual(played, [...played].sort((a, b) => a - b)); assert.equal(played[played.length - 1], 13, 'the last frame is still played');
      mm.close();
      ok('real player: skip(6) drops six frames, the rest play in order to the last one (the spool kept up with the jump)');
    }
    // 4: a perturbation set now acts a few frames later, and what is put is the perturbed frame
    {
      const movie = fake(12), mm = await startRealMM({ movie, indices: [...Array(12).keys()], fps: 10, root, ahead: 3 });
      mm.start();
      while (mm.sent.length < 2) await sleep(20);
      mm.setPerturb({ noiseSd: 300, brightnessDriftPct: 0, flickerPct: 0, blurSigmaPx: 0, seed: 1 });
      await within(mm.done, 30000, 'the job to finish');
      const first = mm.sent.findIndex(r => r.perturb.noiseSd === 300);
      assert.ok(first >= 3 && first <= 2 + 3 + 2, `the first perturbed frame is ${first}: it acts about ahead (3) frames later`);
      assert.ok(mm.sent.slice(0, first).every(r => !r.perturb.noiseSd));
      const puts = putLog().slice(-12);
      mm.sent.forEach((r, k) => assert.equal(+puts[k][2], javaHash(r.image), `frame ${k}`));
      assert.notDeepEqual([...mm.sent[first].image], [...movie.frame(first).image], 'the perturbed frame differs from the movie frame');
      mm.close();
      ok(`real player: a perturbation acts about 'ahead' frames later (first perturbed frame ${first} of 12), and the datastore receives the perturbed pixels`);
    }
    // 5: a frame that never comes ends the job with a message
    {
      const mm = await startRealMM({ movie: fake(6), indices: [0, 1, 2, 3, 4, 5], fps: 20, root, ahead: 10, frameWaitMs: 600 });
      rmSync(join(root, `job-${mm.job}`, '00003.tif'));
      mm.start();
      const d = await within(mm.done, 30000, 'the job to end');
      assert.equal(mm.sent.length, 3); assert.match(d.error, /frame file missing: .*00003\.tif/);
      mm.close();
      ok('real player: a frame file that never comes ends the job with "frame file missing" after the wait, the frames before it were played');
    }
    // 6: abandoning a job returns the player to idle; the next job runs on the same player and the old display is closed
    {
      const before = events().length;
      const a = await startRealMM({ movie: fake(30), indices: [...Array(30).keys()], fps: 10, root });
      a.start();
      while (a.sent.length < 2) await sleep(20);
      a.close();
      for (let i = 0; i < 40 && (readState(root) || {}).phase === 'playing'; i++) await sleep(50);
      assert.equal(readState(root).phase, 'idle', 'abandoned = idle, ready for the next job');
      const b = await startRealMM({ movie: fake(4), indices: [0, 1, 2, 3], fps: 20, root });
      b.start();
      const d = await within(b.done, 30000, 'the second job');
      assert.equal(d.sent, 4); assert.ok(b.job > a.job);
      const ev = events().slice(before);
      // every job's start closes the previous job's display and datastore first: test 5's, then a's when b starts
      assert.deepEqual(ev.filter(e => /created|closed/.test(e)), ['display closed', 'store closed', 'datastore created', 'display created', 'display closed', 'store closed', 'datastore created', 'display created'], 'the old display and store are closed when the next job starts');
      b.close();
      ok('real player: an abandoned job leaves the player idle; the next job runs on the same player and the previous display and datastore are closed');
    }
  } finally {
    writeFileSync(join(root, 'control.txt'), 'job=0\nquit=1\nend=1\n');
    await sleep(500);
    if (jvm.exitCode === null) jvm.kill();
    rmSync(root, { recursive: true, force: true });
  }
}
console.log(`\n${passed} checks passed${skipped ? `, ${skipped} skipped` : ''}.`);
process.exit(0);
