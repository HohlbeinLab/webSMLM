// The single definition of "the real Micro-Manager chain is ready", shared by the test dashboard (Diagnostics), the simulated live experiment
// and live-hardware-checklist.mjs. The chain is: a Micro-Manager 2.x install, running, with the webSMLM_Streaming plugin in its mmplugins
// folder and started (Plugins > webSMLM Streaming > Start), so that something answers a WebSocket handshake on the plugin's port (default 8765).
// A JDK and Maven are only needed to BUILD the plugin. Every item is {id, label, ok, detail, optional: true}; a failing item's detail says in
// plain words what to do. Windows first: the Micro-Manager items say "not checked on this system" elsewhere (ok stays true, notChecked is set).
// Every outside effect goes through `d` (env, files, processes, port, git), so the tests inject fake folders, processes and ports.
// `node tests/lib/mm-real.mjs` prints the items.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

export const REPO = fileURLToPath(new URL('../../', import.meta.url));
export const PLUGIN_DIR = 'tools/micromanager_plugin/webSMLM_Streaming';
export const DEFAULT_PORT = 8765;
export const MM_ITEMS = ['mm-install', 'mm-running', 'mm-plugin', 'mm-plugin-server'];   // the chain; jdk and maven only build the plugin

// --- a minimal zip reader (a jar is a zip): the central directory, and one entry's bytes ------------------------------------------------------
export function zipEntries(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip file');
  const n = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const out = [];
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged zip directory');
    const method = buf.readUInt16LE(p + 10), time = buf.readUInt16LE(p + 12), date = buf.readUInt16LE(p + 14), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const mtime = new Date((date >> 9) + 1980, ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
    out.push({ name: buf.toString('utf8', p + 46, p + 46 + nl), method, csize, off, mtime });
    p += 46 + nl + xl + cl;
  }
  return out;
}
export function zipRead(buf, ent) {
  const s = ent.off + 30 + buf.readUInt16LE(ent.off + 26) + buf.readUInt16LE(ent.off + 28), raw = buf.subarray(s, s + ent.csize);
  return ent.method === 0 ? raw : inflateRawSync(raw);
}

// --- the outside world -----------------------------------------------------------------------------------------------------------------------
// run(cmd, args, opts) -> Promise<{status, stdout}> (never rejects); connect(host, port) -> Promise<{state}>, state: ok | refused | not-websocket | silent | error.
function run(cmd, args = [], { cwd, shell = false, timeout = 8000 } = {}) {
  return new Promise(res => {
    let out = '', done = false, t;
    const fin = status => { if (!done) { done = true; clearTimeout(t); res({ status, stdout: out }); } };
    let c;
    const o = { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
    try { c = shell ? spawn([cmd, ...args].join(' '), { ...o, shell: true }) : spawn(cmd, args, o); } catch { return fin(-1); }   // shell: mvn is mvn.cmd on Windows; fixed arguments only
    c.stdout.on('data', x => { out += x; });
    c.stderr.on('data', x => { out += x; });
    c.on('error', () => fin(-1));
    c.on('close', code => fin(code ?? -1));
    t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } fin(-2); }, timeout);
  });
}
// A WebSocket handshake over a plain socket, closed again at once: it asks nothing of the server but "are you a WebSocket server".
function connect(host, port, ms = 1500) {
  return new Promise(res => {
    const s = net.connect({ host, port });
    let buf = '', done = false;
    const fin = r => { if (!done) { done = true; clearTimeout(t); s.destroy(); res(r); } };
    const t = setTimeout(() => fin({ state: 'silent' }), ms);
    s.on('error', e => fin({ state: e.code === 'ECONNREFUSED' ? 'refused' : 'error', error: e.message }));
    s.on('connect', () => s.write(`GET / HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    s.on('data', x => { buf += x; if (buf.includes('\r\n\r\n')) fin(/^HTTP\/1\.1 101/.test(buf) ? { state: 'ok' } : { state: 'not-websocket', first: buf.split('\r\n')[0] }); });
  });
}
export const realDeps = () => ({ platform: process.platform, env: process.env, exists: existsSync, readdir: readdirSync, stat: statSync, read: readFileSync, run, connect });

// --- the items -------------------------------------------------------------------------------------------------------------------------------
export function installCandidates(d) {
  const e = d.env, out = [];
  if (e.WEBSMLM_MM_DIR) out.push(e.WEBSMLM_MM_DIR);
  const roots = [e.ProgramFiles || 'C:\\Program Files', e['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', e.ProgramW6432, e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'Programs'),
    'C:\\', e.USERPROFILE, e.LOCALAPPDATA && join(e.LOCALAPPDATA, 'pymmcore-plus', 'pymmcore-plus', 'mm')].filter(Boolean);
  for (const r of roots) { try { for (const n of d.readdir(r)) if (/^micro-?manager/i.test(n)) out.push(join(r, n)); } catch { /* no such folder */ } }
  return [...new Set(out)];
}
// -> {dir, exe, mmplugins, version} of the Micro-Manager 2.x install (WEBSMLM_MM_DIR first, then the newest by name), or null.
export function findInstall(d) {
  const valid = dir => d.exists(join(dir, 'plugins', 'Micro-Manager')) && (d.exists(join(dir, 'ImageJ.exe')) || d.exists(join(dir, 'ij.jar')));
  const c = installCandidates(d).filter(valid);
  const dir = c.length && (d.env.WEBSMLM_MM_DIR && c.includes(d.env.WEBSMLM_MM_DIR) ? d.env.WEBSMLM_MM_DIR : c.sort().reverse()[0]);
  if (!dir) return null;
  let version = null;
  try {
    const jar = d.read(join(dir, 'plugins', 'Micro-Manager', 'MMJ_.jar')), ent = zipEntries(jar).find(x => x.name === 'org/micromanager/internal/MMVersion.class');
    const m = ent && /\d+\.\d+\.\d+/.exec(zipRead(jar, ent).toString('latin1'));
    version = m ? m[0] : null;
  } catch { /* no readable MMJ_.jar: the version stays unknown */ }
  return { dir, exe: join(dir, 'ImageJ.exe'), mmplugins: join(dir, 'mmplugins'), version };
}
// -> [{pid, name, since (ISO), cmd}] of the running Micro-Manager processes (ImageJ.exe, or java running ij.ImageJ / MMStudio).
// Windows not answering (PowerShell missing, failed or timed out) THROWS with code 'MM_PROCESS_LIST_UNKNOWN': that is not "no Micro-Manager is running".
export async function listMmProcesses(d) {
  const ps = 'Get-CimInstance Win32_Process -Filter "Name=\'javaw.exe\' OR Name=\'java.exe\' OR Name=\'ImageJ.exe\'" | ForEach-Object { "$($_.ProcessId)|$($_.Name)|$($_.CreationDate.ToString(\'o\'))|$($_.CommandLine)" }';
  const r = await d.run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  if (r.status !== 0) throw Object.assign(new Error(`Windows did not say which programs are running (PowerShell ${r.status === -2 ? 'timed out' : r.status === -1 ? 'did not start' : `ended with exit code ${r.status}`})`), { code: 'MM_PROCESS_LIST_UNKNOWN', status: r.status });
  return r.stdout.split(/\r?\n/).filter(l => /^\d+\|/.test(l)).map(l => { const [pid, name, since, ...c] = l.split('|'); return { pid: +pid, name, since, cmd: c.join('|') }; })
    .filter(p => /^ImageJ\.exe$/i.test(p.name) || /ij\.ImageJ|MMStudio|Micro-Manager/i.test(p.cmd));
}
export function hasPlanBridge(entries) {
  const names = new Set(entries.map(e => e.name));
  return ['Api', 'Auth', 'Bridge', 'Http', 'Json'].every(c => names.has('org/kjamartens/websmlm/streaming/ChatGpt' + c + '.class'));
}
// A release build naturally predates the commit containing it. Match the complete
// package hash first and keep the source date check for developer builds.
export async function pluginJar(d, install) {
  let name;
  try { name = d.readdir(install.mmplugins).find(n => /^webSMLM[_-]?Streaming.*\.jar$/i.test(n)); } catch { return null; }
  if (!name) return null;
  const path = join(install.mmplugins, name), buf = d.read(path);
  let ents = [];
  try { ents = zipEntries(buf); } catch { /* not a zip: classes false below */ }
  const cls = ents.filter(e => e.name.startsWith('org/kjamartens/websmlm/streaming/') && e.name.endsWith('.class'));
  const builtAt = cls.length ? new Date(Math.max(...cls.map(e => +e.mtime))) : d.stat(path).mtime;
  let sourceChanged = null;
  const g = await d.run('git', ['log', '-1', '--format=%cI', '--', `${PLUGIN_DIR}/src`, `${PLUGIN_DIR}/pom.xml`], { cwd: REPO });
  if (g.status === 0 && g.stdout.trim()) sourceChanged = new Date(g.stdout.trim());
  const sha = createHash('sha256').update(buf).digest('hex');
  let pin;
  try { pin = JSON.parse(d.read(d.manifestPath || join(d.repo || REPO, 'tools', 'setup-manifest.json')).toString('utf8')).plugin; }
  catch { /* a source-only checkout can still compare build dates */ }
  const legacy = !!pin?.bundled && !hasPlanBridge(ents);
  const verified = !legacy && pin?.bytes === buf.length && pin?.sha256 === sha ? pin.version : null;
  return { path, name, sha12: sha.slice(0, 12), builtAt, classes: cls.length >= 4, sourceChanged, legacy, verified,
    current: legacy ? false : verified ? true : sourceChanged ? builtAt >= sourceChanged : null };
}
const p2 = n => String(n).padStart(2, '0');   // local time, like the Micro-Manager start time
const day = x => `${x.getFullYear()}-${p2(x.getMonth() + 1)}-${p2(x.getDate())}`, hhmm = x => `${p2(x.getHours())}:${p2(x.getMinutes())}`;
const pluginPort = d => parseInt(d.env.WEBSMLM_MM_PORT, 10) || DEFAULT_PORT;

export async function mmChecks(over = {}) {
  const d = { ...realDeps(), ...over }, win = d.platform === 'win32', port = pluginPort(d);
  const item = (id, label, ok, detail, extra = {}) => ({ id, label, ok, detail, optional: true, ...extra });
  const nc = (id, label) => item(id, label, true, 'not checked on this system (Windows only)', { notChecked: true });
  const javacCmd = async () => {
    for (const c of ['javac', d.env.JAVA_HOME && join(d.env.JAVA_HOME, 'bin', 'javac')].filter(Boolean)) {
      const r = await d.run(c, ['-version']);
      if (r.status === 0) return r.stdout.trim().split(/\r?\n/)[0];
    }
    return null;
  };
  const [javac, mvn] = await Promise.all([javacCmd(), d.run('mvn', ['-v'], { shell: win })]);
  const jdkVer = javac && /(\d+)(?:\.(\d+))?/.exec(javac.replace(/^javac\s*/, ''));
  const jdkMajor = jdkVer ? (jdkVer[1] === '1' ? +jdkVer[2] : +jdkVer[1]) : 0;
  const build = 'only needed to BUILD the plugin (tools/micromanager_plugin/webSMLM_Streaming/README.md), not once webSMLM_Streaming.jar exists';
  const common = [
    item('jdk', 'JDK (javac)', jdkMajor >= 11, !javac ? `not found — ${build}: install a JDK 11 or newer (for example Temurin 17) and put its bin folder on PATH`
      : jdkMajor >= 11 ? javac : `${javac} is older than 11 — ${build}: install a JDK 11 or newer`),
    item('maven', 'Maven', mvn.status === 0, mvn.status === 0 ? mvn.stdout.trim().split(/\r?\n/)[0] : `not found — ${build}: install Maven 3.6 or newer and put its bin folder on PATH`),
  ];
  if (!win) return [nc('mm-install', 'Micro-Manager'), nc('mm-running', 'Micro-Manager running'), nc('mm-plugin', 'webSMLM streaming plugin'), nc('mm-plugin-server', 'Plugin server'), ...common];

  const install = findInstall(d);
  let procs = null, procsWhy = '';
  try { procs = await listMmProcesses(d); } catch (e) { procsWhy = e.message; }          // null = unknown, which is not "not running"
  const jar = install ? await pluginJar(d, install) : null;
  let hs = await d.connect('127.0.0.1', port);
  if (hs.state === 'refused') { const h2 = await d.connect('localhost', port); if (h2.state !== 'refused') hs = h2; }
  const items = [
    install
      ? item('mm-install', 'Micro-Manager', true, `${install.dir} — Micro-Manager ${install.version || '2.x'}`, { dir: install.dir, version: install.version })
      : item('mm-install', 'Micro-Manager', false, 'not found in the usual places — install Micro-Manager 2.0 (micro-manager.org) or set WEBSMLM_MM_DIR to its folder'),
    procs === null
      ? item('mm-running', 'Micro-Manager running', false, `cannot tell whether Micro-Manager is running: ${procsWhy} — open Micro-Manager yourself if it is not open, and run this check again`, { unknown: true })
    : procs.length
      ? item('mm-running', 'Micro-Manager running', true, `running (pid ${procs[0].pid}, since ${procs[0].since.slice(11, 16)})`, { pid: procs[0].pid })
      : item('mm-running', 'Micro-Manager running', false, `not running — please open Micro-Manager${install ? ` (${install.exe})` : ''} before starting the simulated live experiment`),
    !install ? item('mm-plugin', 'webSMLM streaming plugin', false, 'needs the Micro-Manager install first')
      : !jar ? item('mm-plugin', 'webSMLM streaming plugin', false, `the webSMLM_Streaming plugin is not in ${install.mmplugins}. Close Micro-Manager, choose Set up and restart Micro-Manager.`)
        : !jar.classes ? item('mm-plugin', 'webSMLM streaming plugin', false, `${jar.path} is missing the plugin classes. Close Micro-Manager and choose Set up.`, { jar })
        : jar.legacy ? item('mm-plugin', 'webSMLM streaming plugin', false, 'This plugin lacks ChatGPT support. Close Micro-Manager, choose Set up and restart Micro-Manager.', { jar })
        : jar.verified ? item('mm-plugin', 'webSMLM streaming plugin', true, `${jar.name} ${jar.verified} matches the verified package (sha256 ${jar.sha12}).`, { jar })
          : item('mm-plugin', 'webSMLM streaming plugin', jar.current !== false,
            `${jar.name} (sha256 ${jar.sha12}, built ${day(jar.builtAt)} ${hhmm(jar.builtAt)}) ${jar.current === null ? '— cannot tell whether it matches the current source (git not available)'
              : jar.current ? `— built after the last change to the plugin source (${day(jar.sourceChanged)})`
                : `— OLDER than the plugin source (changed ${day(jar.sourceChanged)}): rebuild it with mvn package and replace the jar, then restart Micro-Manager`}`, { jar }),
    hs.state === 'ok' ? item('mm-plugin-server', 'Plugin server', true, `something answers a WebSocket handshake on port ${port} (the plugin is started)`, { port })
      : hs.state === 'refused' ? item('mm-plugin-server', 'Plugin server', false, `nothing listens on port ${port} — in Micro-Manager open Plugins > webSMLM Streaming and click Start${jar ? '' : ' (the plugin is not installed yet)'}`)
        : item('mm-plugin-server', 'Plugin server', false, `port ${port} is taken by something that is not a WebSocket server (${hs.first || hs.state}) — set another port in the plugin window and WEBSMLM_MM_PORT here`),
  ];
  return [...items, ...common];
}

// "Ready" = the four chain items all OK and really checked. todo: what to do next, in plain words, for each one that is not.
export function mmReady(items) {
  const chain = MM_ITEMS.map(id => items.find(i => i.id === id) || { id, ok: false, detail: 'not checked' });
  const bad = chain.filter(i => !i.ok || i.notChecked);
  return { ready: bad.length === 0, todo: bad.map(i => i.detail), missing: bad.map(i => i.id) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const items = await mmChecks();
  for (const i of items) console.log(`${i.ok ? (i.notChecked ? '--' : 'ok') : 'NO'}  ${i.id.padEnd(17)} ${i.detail}`);
  const r = mmReady(items);
  console.log(r.ready ? '\nthe real Micro-Manager chain is ready' : `\nnot ready: ${r.missing.join(', ')}`);
}
