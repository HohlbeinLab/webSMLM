// The real Micro-Manager with the simulated microscope in it, without a click: our hardware configuration, a dedicated Micro-Manager user profile (the user's
// Default User profile is never touched) that loads it and runs a start-up script, the start-up script itself (one call into SimMicroscopeStartup.java: the webSMLM
// streaming server, the simulated-microscope processor in the Live pipeline, Live on, and a command loop), and MmControl: the calls a person makes in Micro-Manager's
// windows (stage, focus, exposure, binning, ROI, presets, Live, Snap) sent to that command loop, so the harness can do them too.
//
// Files in the root folder (temp/sim-microscope, never the frame player's temp/sim-mm: both write a state.txt): sim-microscope.cfg, chain.properties, startup.bsh (written here); commands.txt (appended here, lines
// "id TAB command TAB argument ..."), commands.ack ("id ok" | "id error message", written by Micro-Manager), state.txt (written by Micro-Manager every 500 ms).
// Outside the repo (only after the user's yes, only while Micro-Manager is closed): ONE profile file and ONE entry in Index.json of
// %LOCALAPPDATA%/Micro-Manager/UserProfiles; installProfile() keeps a copy of Index.json first and removeProfile() undoes it.
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './launch.mjs';
import { startDetached } from './sim-real-mm.mjs';

export const MICROSCOPE_ROOT = join(repoRoot, 'temp', 'sim-microscope');   // temp/ is git-ignored

export const PROFILE_NAME = 'webSMLM-simulation';
export const PROFILE_UUID = '5a7c3e21-8d4b-4f60-9b1e-0c2d6a91f347';
export const PROFILE_FILE = `webSMLM_simulation-${PROFILE_UUID}.json`;
export const STARTUP_KEY = 'path to the Beanshell script to run when the program starts up';   // the Script Panel's startup-script setting (Tools > Options > Startup Script)
export const SIM_PORT = 8766;
const fwd = p => String(p).split(String.fromCharCode(92)).join('/');
const nowText = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + ' +0000';

// The hardware configuration: Micro-Manager's demo devices (camera, XY stage, focus drive, shutter, a lamp with ten steps) named like a bench microscope, a camera
// of 512 x 512, 16 bit, the Binning / Lamp / Channel presets, and a pixel size that follows the binning. The camera's own picture is replaced (the processor).
export function buildConfig({ pixelUm = 0.0676 } = {}) {
  const L = [];
  const add = (...a) => a.forEach(x => L.push(x));
  add('# webSMLM simulated microscope: Micro-Manager\'s demo devices with the camera picture replaced by the simulated sample (tests/lib/sim-mm-chain.mjs writes this file).',
    'Property,Core,Initialize,0',
    '# Devices', 'Device,DHub,DemoCamera,DHub', 'Device,Camera,DemoCamera,DCam', 'Device,Z,DemoCamera,DStage', 'Device,XY,DemoCamera,DXYStage',
    'Device,White Light Shutter,DemoCamera,DShutter', 'Device,Lamp,DemoCamera,DStateDevice',
    '# Pre-init settings for devices', 'Property,Lamp,Number of positions,10', 'Property,Camera,MaximumExposureMs,10000.0',
    '# Hub (parent) references', 'Parent,Camera,DHub', 'Parent,Z,DHub', 'Parent,XY,DHub', 'Parent,White Light Shutter,DHub', 'Parent,Lamp,DHub',
    '# Initialize', 'Property,Core,Initialize,1',
    '# Roles', 'Property,Core,Camera,Camera', 'Property,Core,Shutter,White Light Shutter', 'Property,Core,Focus,Z', 'Property,Core,AutoShutter,1',
    'FocusDirection,Z,0',
    '# Camera: 16 bit, 512 x 512, 10 ms', 'Property,Camera,PixelType,16bit', 'Property,Camera,OnCameraCCDXSize,512', 'Property,Camera,OnCameraCCDYSize,512', 'Property,Camera,Exposure,10',
    '# Configuration presets',
    '# Group: Camera', 'ConfigGroup,Camera,HighRes,Camera,Binning,1', 'ConfigGroup,Camera,MedRes,Camera,Binning,2', 'ConfigGroup,Camera,LowRes,Camera,Binning,4',
    '# Group: Lamp (the lamp step is the brightness: Normal is the reference)', 'ConfigGroup,Lamp,Dim,Lamp,State,1', 'ConfigGroup,Lamp,Normal,Lamp,State,4', 'ConfigGroup,Lamp,Bright,Lamp,State,9',
    '# Group: Channel (brightfield is the only channel this sample has)', 'ConfigGroup,Channel,BF,Core,Shutter,White Light Shutter',
    '# Group: System', 'ConfigGroup,System,Startup,Camera,BitDepth,16', 'ConfigGroup,System,Startup,Camera,Binning,1', 'ConfigGroup,System,Startup,Lamp,State,4', 'ConfigGroup,System,Startup,Core,ChannelGroup,Channel',
    '# PixelSize settings (the sample\'s pixel size; it follows the binning)',
    'ConfigPixelSize,Res1,Camera,Binning,1', `PixelSize_um,Res1,${pixelUm}`, 'ConfigPixelSize,Res2,Camera,Binning,2', `PixelSize_um,Res2,${(pixelUm * 2).toFixed(6)}`, 'ConfigPixelSize,Res4,Camera,Binning,4', `PixelSize_um,Res4,${(pixelUm * 4).toFixed(6)}`);
  return L.join('\n') + '\n';
}

// The profile (a Micro-Manager "property map" file): skip the config dialog, our configuration as the most recent one, the start-up script, and the streaming plugin's
// own saved settings (the same as its dialog's defaults).
export function profileMap({ cfgPath, startupScript, host = 'localhost', port = 8765, batch = 1 }) {
  const str = s => ({ type: 'STRING', scalar: s }), int = n => ({ type: 'INTEGER', scalar: n }), map = o => ({ type: 'PROPERTY_MAP', scalar: o });
  return { encoding: 'UTF-8', format: 'Micro-Manager Property Map', major_version: 2, minor_version: 0, map: {
    Format: str('UserProfile'), LastSaved: str(nowText()),
    Preferences: map({
      'org.micromanager.internal.StartupSettings': map({ SKIP_PROFILE_SELECTION_AT_STARTUP: { type: 'BOOLEAN', scalar: true }, SKIP_CONFIG_SELECTION_AT_STARTUP: { type: 'BOOLEAN', scalar: true } }),
      'org.micromanager.profile.internal.gui.HardwareConfigurationManager': map({ RECENTLY_USED: { type: 'STRING', array: [cfgPath] } }),
      'org.micromanager.internal.utils.FileDialogs': map({ MM_CONFIG_FILE: str(cfgPath) }),
      'org.micromanager.internal.script.ScriptPanel': map({ [STARTUP_KEY]: str(startupScript) }),
      'org.kjamartens.websmlm.streaming.StreamingConfigDialog': map({ host: str(host), port: int(port), batchSize: int(batch) }),
    }) } };
}

// Adds our profile to Index.json (keeping a copy of it first, once) and writes the profile file. The user's other profiles are left as they are.
// -> {profileFile, indexBackup, added}. Micro-Manager must be closed (it rewrites Index.json when it ends).
export function installProfile({ profilesDir, cfgPath, startupScript, host, port, batch }) {
  const indexPath = join(profilesDir, 'Index.json');
  if (!existsSync(indexPath)) throw new Error(`${indexPath} does not exist: Micro-Manager has not made a profile on this PC yet (start it once)`);
  const index = JSON.parse(readFileSync(indexPath, 'utf8')), list = index.map.Profiles.array;
  const backup = `${indexPath}.webSMLM-backup`;
  if (!existsSync(backup)) copyFileSync(indexPath, backup);
  let added = false;
  if (!list.some(p => p.UUID && p.UUID.scalar === PROFILE_UUID)) {
    list.push({ File: { type: 'STRING', scalar: PROFILE_FILE }, Name: { type: 'STRING', scalar: PROFILE_NAME }, UUID: { type: 'UUID', scalar: PROFILE_UUID } });
    added = true;
  }
  writeFileSync(indexPath, JSON.stringify(index, null, 2));
  const profileFile = join(profilesDir, PROFILE_FILE);
  writeFileSync(profileFile, JSON.stringify(profileMap({ cfgPath, startupScript, host, port, batch }), null, 2));
  return { profileFile, indexBackup: backup, added };
}
// The undo: our entry out of Index.json, our file and the Index.json copy deleted. Nothing else is touched. Only while Micro-Manager is closed (it rewrites Index.json when
// it ends and would bring the entry back): uninstallChain() in sim-microscope-run.mjs checks that first, it is the one command that calls this.
export function removeProfile({ profilesDir }) {
  const indexPath = join(profilesDir, 'Index.json');
  let removed = false;
  if (existsSync(indexPath)) {
    const index = JSON.parse(readFileSync(indexPath, 'utf8')), list = index.map.Profiles.array, keep = list.filter(p => !(p.UUID && p.UUID.scalar === PROFILE_UUID));
    if (keep.length !== list.length) { index.map.Profiles.array = keep; writeFileSync(indexPath, JSON.stringify(index, null, 2)); removed = true; }
  }
  for (const f of [join(profilesDir, PROFILE_FILE), join(profilesDir, `${PROFILE_FILE}~`), `${indexPath}.webSMLM-backup`]) if (existsSync(f)) { unlinkSync(f); removed = true; }   // "~": Micro-Manager's own copy of a profile file it saved
  return { removed };
}

// The start-up script Micro-Manager runs after the configuration is loaded: one call into the jar.
export const startupScriptText = root => `// webSMLM simulated microscope: written by tests/lib/sim-mm-chain.mjs. Starts the streaming server, the simulated-microscope processor in the Live pipeline,
// Live mode and the command loop (SimMicroscopeStartup.java in webSMLM_Streaming.jar); root holds chain.properties, commands.txt, commands.ack and state.txt.
org.kjamartens.websmlm.sim.SimMicroscopeStartup.run(mm, "${fwd(root)}");
`;

// Everything in the root folder the chain reads: -> {cfgPath, startupScript, chainProperties}
export function writeChainFiles({ root, pixelUm, simUrl = `http://127.0.0.1:${SIM_PORT}`, host = 'localhost', port = 8765, batch = 1, autoLive = true, serve = true }) {
  mkdirSync(root, { recursive: true });
  const cfgPath = join(root, 'sim-microscope.cfg'), startupScript = join(root, 'startup.bsh'), chainProperties = join(root, 'chain.properties');
  writeFileSync(cfgPath, buildConfig({ pixelUm }));
  writeFileSync(startupScript, startupScriptText(root));
  writeFileSync(chainProperties, Object.entries({ simUrl, host, port, batch, autoLive, serve }).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  return { cfgPath, startupScript, chainProperties };
}

// The command that opens Micro-Manager's Studio ONCE with our profile: Micro-Manager's own Java and the main class of MMJ_.jar (its manifest names it), not ImageJ.exe:
// ImageJ's StartupMacros already runs "Micro-Manager Studio" at launch, so adding -eval to ImageJ.exe starts a second Studio, which fails ("MMCoreJ_wrap.dll already loaded
// in another classloader") and blocks the first one's start-up with an error box. -profile <name> is MMStudio's own start-up argument (no profile prompt).
export function microManagerCommand(install, profileName = PROFILE_NAME) {
  return { exe: join(install.dir, 'jre', 'bin', 'javaw.exe'), cwd: install.dir,
    args: ['-Xmx2000m', '-XX:MaxDirectMemorySize=1000g', '-XX:+UseG1GC', '-cp', 'ij.jar;plugins/Micro-Manager/*', 'org.micromanager.internal.MMStudio', '-profile', profileName] };
}
// Opens it outside this run's process tree (a Stop or Ctrl+C of the run does not close it; nothing here ever closes it).
export function launchMicroManager(install, profileName = PROFILE_NAME) {
  const c = microManagerCommand(install, profileName);
  startDetached(c.exe, c.args, c.cwd);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// The calls a person makes in Micro-Manager's windows, sent to the command loop in Micro-Manager. Each resolves when Micro-Manager answered "ok", rejects on
// "error ..." or after timeoutMs. state() is the latest state.txt (null when missing or half written).
export class MmControl {
  // Ids continue above the highest one in commands.txt AND in commands.ack: with commands.txt deleted and the answers kept, a new "1" would read an old "1 ok" as success.
  constructor(root, { timeoutMs = null } = {}) {
    this.root = root; this.timeoutMs = timeoutMs;
    const highest = f => { try { return readFileSync(join(root, f), 'utf8').split('\n').reduce((m, l) => { const n = parseInt(l, 10); return Number.isFinite(n) && n > m ? n : m; }, 0); } catch { return 0; } };   // no spread: the file can be long
    this.id = Math.max(highest('commands.txt'), highest('commands.ack'));
  }
  // The text Micro-Manager's start-up wrote when it failed (state.txt then has no live= line, so state() is null): null when there is none.
  startupError() {
    let t; try { t = readFileSync(join(this.root, 'state.txt'), 'utf8'); } catch { return null; }
    const m = /^startup_error=(.*)$/m.exec(t);
    return m ? m[1].trim() : null;
  }
  state() {
    let t;
    try { t = readFileSync(join(this.root, 'state.txt'), 'utf8'); } catch { return null; }
    if (!/^end=1$/m.test(t)) return null;
    if (!/^live=/m.test(t)) return null;           // the frame player's state.txt has the same alive= and end=1 lines; only the microscope's carries live=
    return Object.fromEntries(t.split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  }
  alive(maxAgeMs = 3000, now = Date.now()) { const s = this.state(); return !!s && now - Number(s.alive) <= maxAgeMs; }
  async command(cmd, ...args) {
    const id = ++this.id, timeoutMs = this.timeoutMs ?? (cmd === 'snap' || cmd === 'live' ? 15000 : 30000);
    appendFileSync(join(this.root, 'commands.txt'), [id, cmd, ...args].join('\t') + '\n');
    const t0 = Date.now();
    for (;;) {
      let ack = '';
      try { ack = readFileSync(join(this.root, 'commands.ack'), 'utf8'); } catch { /* none yet */ }
      const line = ack.split('\n').find(l => l.startsWith(`${id} `));
      if (line) { if (line === `${id} ok`) return true; throw new Error(`Micro-Manager refused "${[cmd, ...args].join(' ')}": ${line.slice(String(id).length + 7)}`); }
      if (Date.now() - t0 > timeoutMs) throw new Error(`Micro-Manager did not answer "${cmd}" within ${timeoutMs / 1000} s (is its start-up script running? see state.txt)`);
      await sleep(25);
    }
  }
  moveXY(x, y) { return this.command('xy', x, y); }
  moveZ(z) { return this.command('z', z); }
  exposure(ms) { return this.command('exposure', ms); }
  binning(n) { return this.command('binning', n); }
  roi(x, y, w, h) { return this.command('roi', x, y, w, h); }
  roiReset() { return this.command('roi', 'reset'); }
  property(device, name, value) { return this.command('property', device, name, value); }
  config(group, preset) { return this.command('config', group, preset); }
  live(on) { return this.command('live', on ? 'on' : 'off'); }
  snap() { return this.command('snap'); }
}
