#!/usr/bin/env node
// tests/lib/sim-mm-chain.mjs without a Micro-Manager: the hardware configuration text, the dedicated profile (what is in it, that installing it adds exactly one entry
// to a copy of a real-shaped Index.json and keeps a backup, that removing it restores the other profiles untouched), the start-up script, the files written, and
// MmControl against a fake command loop (ok, error, timeout, ids that continue across runs, the state file).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureJar, findSample, openMicroManagers, uninstallChain } from '../lib/sim-microscope-run.mjs';
import { listMmProcesses } from '../lib/mm-real.mjs';
import { SimSkip } from '../lib/sim-movie.mjs';
import { MmControl, PROFILE_FILE, PROFILE_NAME, PROFILE_UUID, STARTUP_KEY, buildConfig, installProfile, microManagerCommand, profileMap, removeProfile, startupScriptText, writeChainFiles } from '../lib/sim-mm-chain.mjs';
let passed = 0;
const ok = name => { passed++; console.log(`  ok   ${name}`); };
const tmp = mkdtempSync(join(tmpdir(), 'sim-mm-chain-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

// --- the configuration ---------------------------------------------------------------------------------------------------------------------
{
  const cfg = buildConfig({ pixelUm: 0.0676 }), lines = cfg.split('\n');
  for (const want of ['Device,Camera,DemoCamera,DCam', 'Device,XY,DemoCamera,DXYStage', 'Device,Z,DemoCamera,DStage', 'Device,White Light Shutter,DemoCamera,DShutter', 'Device,Lamp,DemoCamera,DStateDevice',
    'Property,Lamp,Number of positions,10', 'Property,Core,Camera,Camera', 'Property,Core,Focus,Z', 'Property,Camera,PixelType,16bit', 'Property,Camera,OnCameraCCDXSize,512',
    'ConfigGroup,Camera,MedRes,Camera,Binning,2', 'ConfigGroup,Lamp,Normal,Lamp,State,4', 'ConfigGroup,Lamp,Bright,Lamp,State,9', 'ConfigGroup,Channel,BF,Core,Shutter,White Light Shutter']) assert.ok(lines.includes(want), want);
  const initAt = lines.indexOf('Property,Core,Initialize,1');
  assert.ok(lines.indexOf('Property,Core,Initialize,0') === 1 && initAt > lines.indexOf('Property,Lamp,Number of positions,10'), 'pre-init settings come before Initialize');
  assert.ok(lines.indexOf('Property,Camera,PixelType,16bit') > initAt, 'post-init settings come after it');
  assert.ok(lines.includes('PixelSize_um,Res1,0.0676') && lines.includes('PixelSize_um,Res2,0.135200') && lines.includes('PixelSize_um,Res4,0.270400'), 'the pixel size follows the binning');
  assert.ok(lines.every(l => l === '' || l.startsWith('#') || /^(Property|Device|Parent|FocusDirection|ConfigGroup|ConfigPixelSize|PixelSize_um),/.test(l)), 'only lines Micro-Manager\'s config reader knows');
  ok('configuration: the demo devices named like a bench microscope, pre-init before Initialize, camera 16 bit 512 x 512, Binning/Lamp/Channel presets, pixel size follows binning');
}
// --- the profile ---------------------------------------------------------------------------------------------------------------------------
const index0 = { encoding: 'UTF-8', format: 'Micro-Manager Property Map', major_version: 2, minor_version: 0, map: { Format: { type: 'STRING', scalar: 'ProfileIndex' },
  Profiles: { type: 'PROPERTY_MAP', array: [{ File: { type: 'STRING', scalar: 'Default_User-00000000-0000-0000-0000-000000000000.json' }, Name: { type: 'STRING', scalar: 'Default User' }, UUID: { type: 'UUID', scalar: '00000000-0000-0000-0000-000000000000' } }] } } };
{
  const m = profileMap({ cfgPath: 'C:\\x\\sim.cfg', startupScript: 'C:\\x\\startup.bsh', port: 8765 }), p = m.map.Preferences.scalar;
  assert.equal(m.map.Format.scalar, 'UserProfile'); assert.equal(m.format, 'Micro-Manager Property Map');
  assert.deepEqual(p['org.micromanager.internal.StartupSettings'].scalar, { SKIP_PROFILE_SELECTION_AT_STARTUP: { type: 'BOOLEAN', scalar: true }, SKIP_CONFIG_SELECTION_AT_STARTUP: { type: 'BOOLEAN', scalar: true } });
  assert.deepEqual(p['org.micromanager.profile.internal.gui.HardwareConfigurationManager'].scalar.RECENTLY_USED.array, ['C:\\x\\sim.cfg']);
  assert.equal(p['org.micromanager.internal.script.ScriptPanel'].scalar[STARTUP_KEY].scalar, 'C:\\x\\startup.bsh');
  assert.deepEqual([p['org.kjamartens.websmlm.streaming.StreamingConfigDialog'].scalar.host.scalar, p['org.kjamartens.websmlm.streaming.StreamingConfigDialog'].scalar.port.scalar], ['localhost', 8765]);
  const dir = join(tmp, 'profiles'); mkdirSync(dir);
  writeFileSync(join(dir, 'Index.json'), JSON.stringify(index0, null, 2));
  const before = readFileSync(join(dir, 'Index.json'), 'utf8');
  const r = installProfile({ profilesDir: dir, cfgPath: 'C:\\x\\sim.cfg', startupScript: 'C:\\x\\startup.bsh' });
  assert.equal(r.added, true); assert.ok(existsSync(r.profileFile) && existsSync(r.indexBackup));
  assert.equal(readFileSync(r.indexBackup, 'utf8'), before, 'the backup is the Index.json as it was');
  const idx = JSON.parse(readFileSync(join(dir, 'Index.json'), 'utf8')).map.Profiles.array;
  assert.deepEqual(idx.map(e => e.Name.scalar), ['Default User', PROFILE_NAME]);
  assert.deepEqual(idx[0], index0.map.Profiles.array[0], 'the user\'s own profile entry is unchanged');
  assert.equal(idx[1].File.scalar, PROFILE_FILE); assert.equal(idx[1].UUID.scalar, PROFILE_UUID);
  assert.equal(JSON.parse(readFileSync(r.profileFile, 'utf8')).map.Format.scalar, 'UserProfile');
  const again = installProfile({ profilesDir: dir, cfgPath: 'C:\\y\\sim.cfg', startupScript: 'C:\\y\\startup.bsh' });
  assert.equal(again.added, false); assert.equal(JSON.parse(readFileSync(join(dir, 'Index.json'), 'utf8')).map.Profiles.array.length, 2, 'installing twice adds one entry');
  assert.equal(readFileSync(r.indexBackup, 'utf8'), before, 'the backup keeps the original, not the second state');
  assert.ok(JSON.parse(readFileSync(r.profileFile, 'utf8')).map.Preferences.scalar['org.micromanager.profile.internal.gui.HardwareConfigurationManager'].scalar.RECENTLY_USED.array[0].startsWith('C:\\y'), 'the profile file is rewritten');
  const un = removeProfile({ profilesDir: dir });
  assert.equal(un.removed, true); assert.ok(!existsSync(r.profileFile));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'Index.json'), 'utf8')), index0, 'removing restores the index as it was (the other profiles untouched)');
  assert.equal(removeProfile({ profilesDir: dir }).removed, false, 'removing twice is harmless');
  assert.throws(() => installProfile({ profilesDir: join(tmp, 'nowhere'), cfgPath: 'x', startupScript: 'y' }), /does not exist: Micro-Manager has not made a profile/);
  ok('profile: skip flags, our config as the recent one, the start-up script and the plugin settings; install adds ONE entry after a backup, twice adds none, remove restores the index; no index = a plain message');
}
// --- the files, the start-up script ---------------------------------------------------------------------------------------------------------
{
  const root = join(tmp, 'root'), w = writeChainFiles({ root, pixelUm: 0.07, simUrl: 'http://127.0.0.1:9999', port: 8765, autoLive: false });
  assert.ok(readFileSync(w.cfgPath, 'utf8').includes('PixelSize_um,Res1,0.07'));
  const props = Object.fromEntries(readFileSync(w.chainProperties, 'utf8').trim().split('\n').map(l => l.split('=')));
  assert.deepEqual(props, { simUrl: 'http://127.0.0.1:9999', host: 'localhost', port: '8765', batch: '1', autoLive: 'false', serve: 'true' });
  const bs = readFileSync(w.startupScript, 'utf8');
  assert.match(bs, /org\.kjamartens\.websmlm\.sim\.SimMicroscopeStartup\.run\(mm, "[^"\\]+"\);/); assert.ok(!bs.includes(String.fromCharCode(92)), 'forward slashes only, so BeanShell reads the path');
  assert.ok(startupScriptText('C:\\a\\b').includes('"C:/a/b"'));
  ok('files: the config, chain.properties (the render server, the streaming port, Live on or off) and a start-up script of one call with a BeanShell-safe path');
}
// --- MmControl against a fake command loop -------------------------------------------------------------------------------------------------
{
  const root = join(tmp, 'ctl'); mkdirSync(root);
  const done = new Set();
  const loop = setInterval(() => {                                      // what SimMicroscopeStartup.Executor does: each new line once, answered in commands.ack
    let t = ''; try { t = readFileSync(join(root, 'commands.txt'), 'utf8'); } catch { return; }
    for (const l of t.split('\n').filter(Boolean)) {
      const [id, cmd, ...a] = l.split('\t');
      if (done.has(id)) continue;
      done.add(id);
      if (cmd === 'never') continue;
      appendFileSync(join(root, 'commands.ack'), cmd === 'bad' ? `${id} error java.lang.IllegalArgumentException: no such device\n` : `${id} ok\n`);
      if (cmd === 'xy') writeFileSync(join(root, 'state.txt'), `alive=${Date.now()}\nx=${a[0]}\ny=${a[1]}\nz=0\nlive=false\nend=1\n`);
    }
  }, 10);
  try {
    const c = new MmControl(root);
    assert.equal(c.state(), null); assert.equal(c.alive(), false);
    assert.equal(await c.moveXY(12.5, -3), true);
    assert.deepEqual(readFileSync(join(root, 'commands.txt'), 'utf8').trim().split('\n'), ['1\txy\t12.5\t-3']);
    assert.deepEqual([c.state().x, c.state().y], ['12.5', '-3']); assert.equal(c.alive(), true);
    writeFileSync(join(root, 'state.txt'), `alive=${Date.now()}\njob=2\nphase=idle\nplayed=3\nversion=1\nmsg=\nend=1\n`);   // the frame player's state.txt: the same alive= and end=1 lines
    assert.equal(c.state(), null, 'the frame player state is not a microscope state'); assert.equal(c.alive(), false);
    writeFileSync(join(root, 'state.txt'), `alive=${Date.now()}\nx=12.5\ny=-3\nz=0\nlive=false\nend=1\n`);
    assert.equal(c.alive(), true); assert.equal(c.alive(3000, Date.now() + 10000), false, 'a stale state means Micro-Manager is not there');
    await c.moveZ(100); await c.exposure(20); await c.binning(2); await c.roi(0, 0, 100, 100); await c.roiReset(); await c.property('White Light Shutter', 'State', 1); await c.config('Lamp', 'Bright'); await c.live(true); await c.snap();
    const lines = readFileSync(join(root, 'commands.txt'), 'utf8').trim().split('\n').map(l => l.split('\t'));
    assert.deepEqual(lines.map(l => l[1]), ['xy', 'z', 'exposure', 'binning', 'roi', 'roi', 'property', 'config', 'live', 'snap']);
    assert.deepEqual(lines[6], ['7', 'property', 'White Light Shutter', 'State', '1'], 'names with spaces travel in tab-separated fields');
    await assert.rejects(c.command('bad'), /Micro-Manager refused "bad": java\.lang\.IllegalArgumentException: no such device/);
    const c2 = new MmControl(root);
    assert.equal(c2.id, 11, 'ids continue after a restart of the harness'); await c2.command('xy', 1, 1);
    const slow = new MmControl(root, { timeoutMs: 400 }), t0 = Date.now();
    await assert.rejects(slow.command('never'), /did not answer "never" within 0\.4 s \(is its start-up script running\? see state\.txt\)/);
    assert.ok(Date.now() - t0 >= 390);
    ok('MmControl: the calls reach the command file tab-separated, ok / error answers, ids continue, the state file tells whether Micro-Manager is there, a silent Micro-Manager is a plain error');
  } finally { clearInterval(loop); }
}
// --- the launch command ------------------------------------------------------------------------------------------------------------------------
{
  const dir = join('C:', 'Program Files', 'Micro-Manager-2.0'), c = microManagerCommand({ dir });
  assert.equal(c.exe, join(dir, 'jre', 'bin', 'javaw.exe')); assert.equal(c.cwd, dir);
  assert.equal(c.args[c.args.indexOf('-cp') + 1], 'ij.jar;plugins/Micro-Manager/*');
  assert.deepEqual(c.args.slice(-3), ['org.micromanager.internal.MMStudio', '-profile', PROFILE_NAME]);
  assert.ok(!c.args.some(x => /ImageJ|-eval/.test(x)), 'not through ImageJ.exe: its start-up macro already starts one Studio, and a second one fails');
  ok('launch: the Studio main class runs once, in Micro-Manager\'s own Java, with -profile (no ImageJ.exe -eval, which starts a second Studio and fails)');
}
// --- the sample and the jar ---------------------------------------------------------------------------------------------------------------
{
  const tl = join(tmp, 'timelapse'); mkdirSync(tl);
  const mk = (name, j, age) => { const d = join(tl, name); mkdirSync(d); writeFileSync(join(d, 'timelapse.json'), JSON.stringify(j)); const t = new Date(Date.now() - age * 1000); utimesSync(join(d, 'timelapse.json'), t, t); };
  mk('old-flux', { complete: true, params: { flux: true }, size_px: 1536 }, 500);
  mk('new-flux', { complete: true, params: { flux: true }, size_px: 1024 }, 100);
  mk('incomplete', { complete: false, params: { flux: true }, size_px: 1536 }, 10);
  mk('no-flux', { complete: true, params: {}, size_px: 1536 }, 5);
  mk('small', { complete: true, params: { flux: true }, size_px: 512 }, 1);
  assert.equal(findSample(tl), join(tl, 'new-flux'), 'the newest complete movie with flux files and a field larger than the sensor');
  assert.equal(findSample(join(tl, 'old-flux')), join(tl, 'old-flux'), 'a movie folder given directly is taken as it is');
  assert.equal(findSample(join(tmp, 'nowhere')), null);
  const plugins = join(tmp, 'mmplugins'); mkdirSync(plugins);
  const built = join(tmp, 'built.jar'); writeFileSync(built, 'jar one');
  assert.equal(ensureJar({ mmplugins: plugins }, join(tmp, 'missing.jar')), 'not built');
  assert.equal(ensureJar({ mmplugins: plugins }, built), 'updated'); assert.equal(readFileSync(join(plugins, 'webSMLM_Streaming.jar'), 'utf8'), 'jar one');
  assert.equal(ensureJar({ mmplugins: plugins }, built), 'same');
  ok('sample and jar: the newest complete flux movie larger than the sensor is found (not an incomplete, flux-less or small one); the installed jar is replaced only when it differs');
}
// --- finding 2: a jar that cannot be copied stops the run with the error and the remedy ---------------------------------------------------------
{
  const plugins = join(tmp, 'mmplugins2'); mkdirSync(plugins);
  const built = join(tmp, 'built2.jar'); writeFileSync(built, 'jar one'); writeFileSync(join(plugins, 'webSMLM_Streaming.jar'), 'an older jar');
  const eperm = () => { throw Object.assign(new Error("EPERM: operation not permitted, copyfile 'x' -> 'y'"), { code: 'EPERM' }); };
  assert.throws(() => ensureJar({ mmplugins: plugins }, built, eperm), e => /could not copy the plugin jar/.test(e.message) && /EPERM: operation not permitted/.test(e.message) && e.message.includes(plugins) && /write access|by hand/.test(e.message),
    'the error text and the remedy, not a quiet "locked"');
  assert.equal(readFileSync(join(plugins, 'webSMLM_Streaming.jar'), 'utf8'), 'an older jar', 'nothing was changed');
  assert.throws(() => ensureJar({ mmplugins: plugins }, built, () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); }), /EBUSY[\s\S]*close Micro-Manager/);
  ok('jar: a copy that fails (EPERM under Program Files, EBUSY while Micro-Manager holds the jar) throws at once with the error text and what to do, and changes nothing');
}
// --- finding 1: one undo for everything outside the repo ------------------------------------------------------------------------------------------
{
  const root = join(tmp, 'undo-root'), profiles = join(tmp, 'undo-profiles'), plugins = join(tmp, 'undo-plugins'); for (const d of [root, profiles, plugins]) mkdirSync(d);
  writeFileSync(join(profiles, 'Index.json'), JSON.stringify(index0, null, 2)); const index = readFileSync(join(profiles, 'Index.json'), 'utf8');
  const built = join(tmp, 'undo-built.jar'); writeFileSync(built, 'our jar');
  const running = { run: async () => ({ status: 0, stdout: '41428|javaw.exe|2026-12-02T11:00:26.1234567+01:00|javaw.exe -cp ij.jar org.micromanager.internal.MMStudio' }) };
  const closed = { run: async () => ({ status: 0, stdout: '' }) };
  const install = () => { ensureJar({ mmplugins: plugins }, built, undefined, root); installProfile({ profilesDir: profiles, cfgPath: 'C:\\x\\sim.cfg', startupScript: 'C:\\x\\startup.bsh' }); };
  // (a) a jar that was not there before: the undo deletes it, the profile and its entry, and the Index.json copy
  install();
  assert.ok(existsSync(join(plugins, 'webSMLM_Streaming.jar')) && existsSync(join(profiles, PROFILE_FILE)));
  writeFileSync(join(profiles, `${PROFILE_FILE}~`), 'Micro-Manager\'s own copy of the profile file');
  await assert.rejects(uninstallChain({ deps: running, root, profilesDir: profiles, mmplugins: plugins }), /Micro-Manager is open[\s\S]*close it/, 'refuses while Micro-Manager runs');
  assert.ok(existsSync(join(plugins, 'webSMLM_Streaming.jar')) && existsSync(join(profiles, PROFILE_FILE)), 'a refusal changes nothing');
  await assert.rejects(uninstallChain({ deps: { run: async () => ({ status: -2, stdout: '' }) }, root, profilesDir: profiles, mmplugins: plugins }), /cannot tell whether Micro-Manager is open/, 'an unknown answer is a refusal too');
  const lines = []; const r = await uninstallChain({ deps: closed, root, profilesDir: profiles, mmplugins: plugins, log: l => lines.push(l) });
  assert.ok(!existsSync(join(plugins, 'webSMLM_Streaming.jar')) && !existsSync(join(profiles, PROFILE_FILE)) && !existsSync(join(profiles, `${PROFILE_FILE}~`)) && !existsSync(join(profiles, 'Index.json.webSMLM-backup')), 'jar, profile file (and Micro-Manager\'s ~ copy of it) and the Index.json copy are gone');
  assert.equal(readFileSync(join(profiles, 'Index.json'), 'utf8'), index, 'Index.json is as it was');
  assert.deepEqual([r.profile, r.jar], [true, 'removed']);
  assert.ok(lines.some(l => /profile/.test(l)) && lines.some(l => /jar/.test(l)), 'it says what it did');
  const again = await uninstallChain({ deps: closed, root, profilesDir: profiles, mmplugins: plugins }); assert.deepEqual([again.profile, again.jar], [false, 'none'], 'twice is harmless');
  // (b) a jar of the user's own that we replaced: the undo puts it back
  writeFileSync(join(plugins, 'webSMLM_Streaming.jar'), "the user's own jar"); install();
  assert.equal(readFileSync(join(plugins, 'webSMLM_Streaming.jar'), 'utf8'), 'our jar');
  assert.equal((await uninstallChain({ deps: closed, root, profilesDir: profiles, mmplugins: plugins })).jar, 'restored');
  assert.equal(readFileSync(join(plugins, 'webSMLM_Streaming.jar'), 'utf8'), "the user's own jar");
  // (c) a jar that is no longer the one we copied, or one we never recorded: left alone, and said so
  rmSync(join(plugins, 'webSMLM_Streaming.jar')); install(); writeFileSync(join(plugins, 'webSMLM_Streaming.jar'), 'replaced since');
  assert.equal((await uninstallChain({ deps: closed, root, profilesDir: profiles, mmplugins: plugins })).jar, 'changed'); assert.equal(readFileSync(join(plugins, 'webSMLM_Streaming.jar'), 'utf8'), 'replaced since');
  const root2 = join(tmp, 'undo-root2'); mkdirSync(root2);
  assert.equal((await uninstallChain({ deps: closed, root: root2, profilesDir: profiles, mmplugins: plugins })).jar, 'unrecorded'); assert.ok(existsSync(join(plugins, 'webSMLM_Streaming.jar')));
  ok('undo: refuses while Micro-Manager runs (or cannot be asked); removes the profile file, its Index.json entry, the Index.json copy and a jar we put there; puts back a jar of the user\'s own; leaves a changed or unrecorded jar and says so');
}
// --- finding 3: ids never go back, whatever the files say -------------------------------------------------------------------------------------------
{
  const root = join(tmp, 'ids'); mkdirSync(root);
  writeFileSync(join(root, 'commands.ack'), '1 ok\n2 ok\n7 ok\n');                                   // commands.txt is gone, the answers of an earlier session remain
  const c = new MmControl(root); assert.equal(c.id, 7, 'the next id is above every answer already in commands.ack: an old "1 ok" never reads as success');
  appendFileSync(join(root, 'commands.txt'), '9\txy\t1\t2\n');
  assert.equal(new MmControl(root).id, 9, 'and above every command in commands.txt');
  ok('MmControl: ids start above the highest id in commands.txt and in commands.ack, so a stale answer is never taken for a new one');
}
// --- finding 5: a start-up that failed says so ----------------------------------------------------------------------------------------------------
{
  const root = join(tmp, 'su'); mkdirSync(root);
  const c = new MmControl(root); assert.equal(c.startupError(), null);
  writeFileSync(join(root, 'state.txt'), 'startup_error=java.io.IOException: the webSMLM streaming server did not start on localhost:8765 (Address already in use)\nend=1\n');
  assert.equal(c.state(), null, 'it is not a state'); assert.match(c.startupError(), /did not start on localhost:8765/);
  writeFileSync(join(root, 'state.txt'), `alive=${Date.now()}\nx=1\ny=2\nz=0\nlive=false\nend=1\n`); assert.equal(c.startupError(), null);
  ok('MmControl: the start-up error Micro-Manager wrote is read back (the harness stops at once instead of waiting for a state that never comes)');
}
// --- finding 4: "I cannot ask Windows" is not "closed" --------------------------------------------------------------------------------------------------
{
  const bad = status => ({ run: async () => ({ status, stdout: '' }), env: {} });
  for (const s of [-1, -2, 1]) await assert.rejects(listMmProcesses(bad(s)), e => e.code === 'MM_PROCESS_LIST_UNKNOWN', `status ${s} is an unknown answer`);
  assert.deepEqual(await listMmProcesses({ run: async () => ({ status: 0, stdout: '' }) }), [], 'an answer with no Micro-Manager in it is "closed"');
  const never = new MmControl(join(tmp, 'no-state-here'));
  const quick = { retries: 2, pauseMs: 1 };
  await assert.rejects(openMicroManagers(bad(-2), never, quick), e => e instanceof SimSkip && /cannot tell whether Micro-Manager is open/.test(e.message) && /WEBSMLM_MM_CLOSED=1/.test(e.message));
  assert.deepEqual(await openMicroManagers({ ...bad(-2), env: { WEBSMLM_MM_CLOSED: '1' } }, never, quick), [], 'the user said it is closed');
  const live = join(tmp, 'alive-root'); mkdirSync(live); writeFileSync(join(live, 'state.txt'), `alive=${Date.now()}\nx=1\ny=2\nz=0\nlive=false\nend=1\n`);
  assert.equal((await openMicroManagers(bad(-2), new MmControl(live), quick)).length, 1, 'a fresh state file is proof that it is open, whatever Windows says');
  let calls = 0; const flaky = { run: async () => (++calls < 2 ? { status: -2, stdout: '' } : { status: 0, stdout: '' }), env: {} };
  assert.deepEqual(await openMicroManagers(flaky, never, quick), [], 'a second try that answers is believed'); assert.equal(calls, 2);
  ok('processes: a failed or timed-out Windows query is an unknown answer (retried, then a plain question with the way to answer it), never "closed"; a fresh state file proves it is open');
}
console.log(`\n${passed} checks passed.`);
process.exit(0);
