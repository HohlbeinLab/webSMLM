#!/usr/bin/env node
// The start-up of the simulated microscope in the REAL Micro-Manager (tests/lib/sim-microscope-run.mjs: the profile, the plugin jar, Micro-Manager's own start-up script, then
// SimMicroscopeStartup.java), the two things only a real start shows:
//   replay  commands of an earlier start that sit in commands.txt / commands.ack are NOT run again, and the pipeline has exactly one step of ours
//   bind    a streaming port that is taken (here: by this script, on 127.0.0.1:8765) is reported at once as the start-up's error, not as a start that went well
// Needs Micro-Manager 2.x installed, the plugin jar built, the sample of seed 424242 made, and Micro-Manager CLOSED at the start of each scenario: it is opened here with the
// profile webSMLM-simulation and left open (never closed from here); `bind` asks you to close it again after `replay` and waits. SKIP, with the remedy, when something is missing.
// It opens a Micro-Manager window and writes temp/sim-microscope/commands.txt: run it by hand (npm --prefix tools run livestream:test:sim-mm-start), it is not in the suite.
//   node tests/livestream/test-sim-mm-start.mjs [replay|bind]     (default: both)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { findInstall, realDeps } from '../lib/mm-real.mjs';
import { MICROSCOPE_ROOT, MmControl } from '../lib/sim-mm-chain.mjs';
import { SAMPLE_REMEDY, findSample, openMicroManagers, startMicroscope } from '../lib/sim-microscope-run.mjs';

const want = process.argv[2] || 'both';
if (!['both', 'replay', 'bind'].includes(want)) { console.error('usage: test-sim-mm-start.mjs [replay|bind]'); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const deps = realDeps(), root = MICROSCOPE_ROOT, say = t => t && console.log(`\nPLEASE: ${t}\n`);
let passed = 0, skipped = 0, failed = 0;
const skip = (name, why) => { skipped++; console.log(`  SKIP ${name}: ${why}`); };
const verdict = (name, problems, good) => { if (problems.length) { failed++; console.log(`  FAIL ${name}`); for (const p of problems) console.log(`       - ${p}`); } else { passed++; console.log(`  ok   ${name}: ${good}`); } };

// -> null when Micro-Manager is closed (waits for you to close it), else why the scenario cannot run.
async function needClosed(name, waitMs = 300000) {
  const control = new MmControl(root);
  let procs = await openMicroManagers(deps, control);
  if (procs.length) say(`Micro-Manager is open. Close it (File > Exit) so ${name} can start it again with the simulated microscope. I never close it myself.`);
  for (let i = 0; i < waitMs / 2000 && procs.length; i++) { await sleep(2000); procs = await openMicroManagers(deps, control); }
  return procs.length ? `Micro-Manager was still open after ${waitMs / 1000} s: close it (File > Exit) and run again` : null;
}

async function replay(sampleDir) {
  const why = await needClosed('the replay check');
  if (why) return skip('replay', why);
  mkdirSync(root, { recursive: true });
  // What an earlier start leaves behind: commands that move the stage, switch Live on, change the exposure and take a snapshot, and their answers.
  writeFileSync(join(root, 'commands.txt'), ['1\txy\t111\t222', '2\tlive\ton', '3\texposure\t77', '4\tsnap'].join('\n') + '\n');
  writeFileSync(join(root, 'commands.ack'), '1 ok\n2 ok\n3 ok\n4 ok\n');
  const m = await startMicroscope({ sampleDir, live: false, log: console.log, ask: say, waitMs: 180000 });
  const problems = [];
  try {
    const s = m.control.state(), ack = readFileSync(join(root, 'commands.ack'), 'utf8').split('\n').filter(Boolean);
    if (Number(s.x) === 111 || Number(s.y) === 222) problems.push(`the stage is at (${s.x}, ${s.y}): the old "xy 111 222" was run again`);
    if (Number(s.exposureMs) === 77) problems.push('the exposure is 77 ms: the old "exposure 77" was run again');
    if (!ack.every(l => parseInt(l, 10) > 4)) problems.push(`commands.ack answers old commands: ${ack.join(' | ')}`);
    if (s.simSteps !== '1') problems.push(`the pipeline has ${s.simSteps === undefined ? 'no reported count of' : s.simSteps} step(s) of ours, expected exactly 1 (pipelineSteps=${s.pipelineSteps})`);
    await m.control.exposure(Number(s.exposureMs));                      // a new command is carried out and answered under its own id
  } catch (e) { problems.push(`${e.message}`); } finally { await m.stop(); }
  verdict('replay', problems, 'the commands of the earlier start were not run again, commands.ack holds only this start\'s answers, one pipeline step of ours');
}

async function bind(sampleDir) {
  const why = await needClosed('the port check');
  if (why) return skip('bind', why);
  const hold = net.createServer();
  try { await new Promise((res, rej) => { hold.once('error', rej); hold.listen(8765, '127.0.0.1', res); }); } catch (e) { return skip('bind', `port 8765 is already in use here (${e.code}); stop what uses it and run again`); }
  const problems = [], t0 = Date.now();
  try {
    let m = null, err = null;
    try { m = await startMicroscope({ sampleDir, live: false, log: console.log, ask: say, waitMs: 180000 }); } catch (e) { err = e; }
    if (m) { problems.push('the start-up reported success while port 8765 was taken'); await m.stop(); }
    else if (!/start-up of the simulated microscope failed.*did not start on localhost:8765/s.test(err.message)) problems.push(`the error does not name the streaming port: ${err.message}`);
    if (Date.now() - t0 > 150000) problems.push(`it took ${Math.round((Date.now() - t0) / 1000)} s to say so`);
  } finally { hold.close(); }
  verdict('bind', problems, `a taken streaming port was reported as the start-up's error after ${Math.round((Date.now() - t0) / 1000)} s (Micro-Manager stays open without the microscope: close it)`);
}

const install = findInstall(deps);
const sampleDir = findSample();
if (!install) skip('real start', 'Micro-Manager 2.x is not installed (or set WEBSMLM_MM_DIR to its folder) — install Micro-Manager 2.0');
else if (!sampleDir) skip('real start', `no sample for the simulated microscope — make it: ${SAMPLE_REMEDY}`);
else {
  if (want !== 'bind') await replay(sampleDir);
  if (want !== 'replay') await bind(sampleDir);
}
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped.`);
process.exit(failed ? 1 : 0);
