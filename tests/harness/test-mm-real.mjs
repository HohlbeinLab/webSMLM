#!/usr/bin/env node
// tests/lib/mm-real.mjs: the single definition of "the real Micro-Manager chain is ready" (install, running, plugin jar, plugin server) and the
// dashboard's Diagnostics items made from it. Everything runs against FAKE folders, processes, ports and git answers injected into mmChecks();
// the real WebSocket probe is tried against local servers. No real Micro-Manager is needed (what this PC has is in the report, not asserted here).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net from 'node:net';
import { deflateRawSync } from 'node:zlib';
import { startDashboardServer } from '../dashboard-server.mjs';
import { startMiniWsServer } from '../lib/mini-ws-server.mjs';
import { MM_ITEMS, findInstall, installCandidates, listMmProcesses, mmChecks, mmReady, pluginJar, realDeps, zipEntries, zipRead } from '../lib/mm-real.mjs';
let passed = 0;
const ok = name => { passed++; console.log(`  ok   ${name}`); };

// A zip writer for the fakes: entries [{name, data, date (local Date), deflate}].
function makeZip(entries) {
  const parts = [], cd = [];
  let off = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data), body = e.deflate ? deflateRawSync(data) : data, name = Buffer.from(e.name), d = e.date || new Date(2026, 9, 3, 12, 0, 0);
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(e.deflate ? 8 : 0, 8); lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(e.deflate ? 8 : 0, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, name, body); cd.push(ch, name);
    off += 30 + name.length + body.length;
  }
  const cdBuf = Buffer.concat(cd), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
const PLUGIN_CLASSES = ['ImageJTiffChunkEncoder', 'StreamingAckTracker', 'StreamingConfigDialog', 'StreamingController', 'StreamingWebSocketServer', 'WebSMLMStreamingPlugin']
  .map(n => ({ name: `org/kjamartens/websmlm/streaming/${n}.class`, data: 'class ' + n, deflate: true, date: new Date(2026, 11, 1, 10, 22, 0) }));
const MM = 'C:\\Program Files\\Micro-Manager-2.0';
const mmjar = makeZip([{ name: 'org/micromanager/internal/MMVersion.class', data: Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0]), Buffer.from('VERSION_STRING 2.0.3 MMStudio')]), deflate: true }]);

// A fake machine: files = {path: Buffer | null (a folder)}, procs = output lines, ports = {port: state}, git = ISO time | null, javac/mvn = their output | null.
function machine({ files = {}, procs = [], ports = {}, git = '2026-10-03T09:00:00+00:00', javac = null, mvn = null, platform = 'win32', env = {} } = {}) {
  const dirs = new Set(Object.keys(files).flatMap(p => { const a = p.split('\\'); return a.map((_, i) => a.slice(0, i + 1).join('\\')); }));
  return {
    platform, env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', ...env },
    exists: p => dirs.has(p), readdir: p => { if (!dirs.has(p)) throw new Error('ENOENT'); return [...dirs].filter(x => x.startsWith(p + '\\') && !x.slice(p.length + 1).includes('\\')).map(x => x.slice(p.length + 1)); },
    read: p => { if (!(files[p] instanceof Buffer)) throw new Error('ENOENT'); return files[p]; }, stat: () => ({ mtime: new Date(2026, 11, 1) }),
    run: async cmd => {
      if (cmd === 'powershell') return { status: 0, stdout: procs.join('\r\n') };
      if (cmd === 'git') return git ? { status: 0, stdout: git + '\n' } : { status: 1, stdout: '' };
      if (cmd === 'javac') return javac ? { status: 0, stdout: javac } : { status: -1, stdout: '' };
      if (cmd === 'mvn') return mvn ? { status: 0, stdout: mvn } : { status: -1, stdout: '' };
      return { status: -1, stdout: '' };
    },
    connect: async (host, port) => ({ state: ports[port] || 'refused', first: ports[port] === 'not-websocket' ? 'HTTP/1.1 200 OK' : undefined }),
  };
}
const JAR = `${MM}\\mmplugins\\webSMLM_Streaming.jar`;
const installed = (extra = {}) => ({ [`${MM}\\ImageJ.exe`]: Buffer.from('x'), [`${MM}\\plugins\\Micro-Manager\\MMJ_.jar`]: mmjar, [`${MM}\\mmplugins`]: null, ...extra });
const jarFile = makeZip(PLUGIN_CLASSES);
const byId = items => Object.fromEntries(items.map(i => [i.id, i]));
const RUNNING = `41428|javaw.exe|2026-12-02T11:00:26.1234567+01:00|"${MM}\\jre\\bin\\javaw.exe" -Xmx2000m -cp ij.jar ij.ImageJ`;

// --- the zip reader -----------------------------------------------------------------------------------------------------------------------
{
  const z = makeZip([{ name: 'a.txt', data: 'stored text' }, { name: 'dir/b.bin', data: Buffer.alloc(5000, 7), deflate: true, date: new Date(2026, 11, 2, 13, 14, 30) }]);
  const e = zipEntries(z);
  assert.deepEqual(e.map(x => x.name), ['a.txt', 'dir/b.bin']);
  assert.equal(zipRead(z, e[0]).toString(), 'stored text');
  assert.deepEqual([...zipRead(z, e[1])], [...Buffer.alloc(5000, 7)]);
  assert.deepEqual([e[1].mtime.getFullYear(), e[1].mtime.getMonth(), e[1].mtime.getDate(), e[1].mtime.getHours(), e[1].mtime.getMinutes(), e[1].mtime.getSeconds()], [2026, 11, 2, 13, 14, 30]);
  assert.throws(() => zipEntries(Buffer.from('not a zip at all, just text of some length........')), /not a zip/);
  ok('zip reader: stored and deflated entries, names, times; text is refused');
}
// The install search is Windows-only (Program Files, ImageJ.exe) and its fakes are Windows paths, which node:path
// joins only on Windows.
if (process.platform === 'win32') {
// --- the install --------------------------------------------------------------------------------------------------------------------------
{
  const i = findInstall(machine({ files: installed() }));
  assert.deepEqual([i.dir, i.exe, i.mmplugins, i.version], [MM, `${MM}\\ImageJ.exe`, `${MM}\\mmplugins`, '2.0.3']);
  ok('install: found in Program Files, version 2.0.3 read from MMJ_.jar');
  assert.equal(findInstall(machine({ files: { 'C:\\Program Files\\Micro-Manager-2.0': null } })), null, 'a folder without ImageJ.exe and plugins is no install');
  assert.equal(findInstall(machine({})), null);
  ok('install: a folder that only has the right name is not an install; nothing found = null');
  const other = 'D:\\tools\\mm';
  const d2 = machine({ files: { ...installed(), [`${other}\\ij.jar`]: Buffer.from('x'), [`${other}\\plugins\\Micro-Manager`]: null }, env: { WEBSMLM_MM_DIR: other } });
  assert.equal(installCandidates(d2)[0], other);
  assert.equal(findInstall(d2).dir, other, 'WEBSMLM_MM_DIR beats the standard place');
  ok('install: WEBSMLM_MM_DIR is looked at first');
  const old = 'C:\\Program Files\\Micro-Manager-1.4';
  assert.equal(findInstall(machine({ files: { ...installed(), [`${old}\\ImageJ.exe`]: Buffer.from('x'), [`${old}\\plugins\\Micro-Manager`]: null } })).dir, MM, 'of several, the newest name');
  ok('install: of several, the newest by name');
}
// --- processes ----------------------------------------------------------------------------------------------------------------------------
{
  const p = await listMmProcesses(machine({ procs: [RUNNING, '777|javaw.exe|2026-12-02T09:00:00.0000000+01:00|javaw.exe -jar some-other-app.jar', '12|ImageJ.exe|2026-12-02T08:00:00.0000000+01:00|"C:\\x\\ImageJ.exe"', 'noise line'] }));
  assert.deepEqual(p.map(x => x.pid), [41428, 12]);
  assert.equal((await listMmProcesses(machine({ procs: ['777|javaw.exe|2026-12-02T09:00:00.0000000+01:00|javaw.exe -jar other.jar'] }))).length, 0);
  ok('processes: java running ij.ImageJ and the ImageJ.exe launcher count; another java program does not');
}
// --- the plugin jar -----------------------------------------------------------------------------------------------------------------------
{
  const inst = findInstall(machine({ files: installed() }));
  const withJar = (jar, extra = {}) => machine({ files: installed({ [JAR]: jar }), ...extra });
  const a = await pluginJar(withJar(jarFile), inst);
  assert.deepEqual([a.name, a.sha12.length, a.classes, a.current], ['webSMLM_Streaming.jar', 12, true, true]);
  assert.equal(a.builtAt.getFullYear() * 100 + a.builtAt.getMonth(), 202611, 'the build time is the newest class entry (2026-12-01)');
  ok('plugin: the jar is found with its sha256 and build time, and is current when built after the last source change');
  assert.equal((await pluginJar(withJar(jarFile, { git: '2026-12-02T09:00:00+00:00' }), inst)).current, false);
  assert.equal((await pluginJar(withJar(jarFile, { git: null }), inst)).current, null);
  assert.equal((await pluginJar(withJar(makeZip([{ name: 'x.class', data: 'x' }])), inst)).classes, false);
  assert.equal(await pluginJar(machine({ files: installed() }), inst), null);
  ok('plugin: older than the source = not current; git missing = cannot tell; a jar without the plugin classes; no jar = null');
}
// --- the items, whole scenarios ---------------------------------------------------------------------------------------------------------
{
  let items = await mmChecks(machine({}));
  let m = byId(items);
  assert.deepEqual(items.map(i => i.id), [...MM_ITEMS, 'jdk', 'maven']);
  assert.ok(items.every(i => i.optional === true && i.label && i.detail), 'every item is optional and says something');
  assert.deepEqual(MM_ITEMS.map(id => m[id].ok), [false, false, false, false]);
  assert.match(m['mm-install'].detail, /install Micro-Manager 2\.0 .*WEBSMLM_MM_DIR/);
  assert.match(m['mm-running'].detail, /please open Micro-Manager/);
  assert.match(m['mm-plugin'].detail, /needs the Micro-Manager install first/);
  assert.match(m['mm-plugin-server'].detail, /nothing listens on port 8765 .*Plugins > webSMLM Streaming and click Start/);
  assert.match(m.jdk.detail, /BUILD the plugin.*JDK 11 or newer/); assert.match(m.maven.detail, /BUILD the plugin.*Maven 3\.6/);
  const r = mmReady(items);
  assert.deepEqual([r.ready, r.missing], [false, MM_ITEMS]); assert.equal(r.todo.length, 4);
  ok('nothing there: every item fails with a plain instruction and none is a bare "failed"; not ready');
  m = byId(await mmChecks(machine({ files: installed(), procs: [RUNNING] })));
  assert.deepEqual([m['mm-install'].ok, m['mm-running'].ok, m['mm-plugin'].ok, m['mm-plugin-server'].ok], [true, true, false, false]);
  assert.match(m['mm-install'].detail, /Program Files.*2\.0\.3/); assert.match(m['mm-running'].detail, /pid 41428, since 11:00/);
  assert.match(m['mm-plugin'].detail, /not in C:\\Program Files\\Micro-Manager-2\.0\\mmplugins.*JDK and Maven.*restart Micro-Manager/);
  ok('what this PC looks like today (installed, running, no jar, no server): the plugin item names the folder and what to do');
  const mute = machine({ files: installed(), procs: [RUNNING] }), run0 = mute.run;                       // Windows does not answer the process question
  mute.run = async (c, a, o) => (c === 'powershell' ? { status: -2, stdout: '' } : run0(c, a, o));
  m = byId(await mmChecks(mute));
  assert.deepEqual([m['mm-running'].ok, m['mm-running'].unknown], [false, true]); assert.match(m['mm-running'].detail, /cannot tell whether Micro-Manager is running: Windows did not say which programs are running \(PowerShell timed out\)/);
  assert.equal(mmReady(Object.values(m)).ready, false);
  ok('Windows not answering the process question: "cannot tell whether Micro-Manager is running" (not ready), never "not running"');
  m = byId(await mmChecks(machine({ files: installed({ [JAR]: jarFile }), procs: [RUNNING] })));
  assert.equal(m['mm-plugin'].ok, true); assert.match(m['mm-plugin'].detail, /sha256 [0-9a-f]{12}, built 2026-12-01 .* built after the last change to the plugin source \(2026-10-03\)/);
  assert.equal(m['mm-plugin-server'].ok, false); assert.match(m['mm-plugin-server'].detail, /nothing listens on port 8765/); assert.doesNotMatch(m['mm-plugin-server'].detail, /not installed yet/);
  m = byId(await mmChecks(machine({ files: installed({ [JAR]: jarFile }), procs: [RUNNING], ports: { 8765: 'ok' }, javac: 'javac 17.0.9', mvn: 'Apache Maven 3.9.6 (abc)' })));
  assert.deepEqual(mmReady(Object.values(m)), { ready: true, todo: [], missing: [] });
  assert.deepEqual([m.jdk.ok, m.jdk.detail, m.maven.ok, m.maven.detail], [true, 'javac 17.0.9', true, 'Apache Maven 3.9.6 (abc)']);
  assert.match(m['mm-plugin-server'].detail, /answers a WebSocket handshake on port 8765/);
  ok('everything there: ready; the jar item carries sha256 and build time, the server item answers; jdk and maven report their versions');
  m = byId(await mmChecks(machine({ files: installed({ [JAR]: jarFile }), procs: [RUNNING], ports: { 8765: 'ok' }, git: '2026-12-02T09:00:00+00:00' })));
  assert.equal(m['mm-plugin'].ok, false); assert.match(m['mm-plugin'].detail, /OLDER than the plugin source \(changed 2026-12-02\).*rebuild it with mvn package/);
  assert.equal(mmReady(Object.values(m)).ready, false);
  ok('a jar older than the plugin source fails the plugin item and says to rebuild');
  m = byId(await mmChecks(machine({ files: installed(), procs: [RUNNING], ports: { 8765: 'not-websocket' } })));
  assert.match(m['mm-plugin-server'].detail, /port 8765 is taken by something that is not a WebSocket server \(HTTP\/1\.1 200 OK\)/);
  m = byId(await mmChecks(machine({ files: installed(), procs: [RUNNING], ports: { 9000: 'ok' }, env: { WEBSMLM_MM_PORT: '9000' } })));
  assert.equal(m['mm-plugin-server'].ok, true); assert.match(m['mm-plugin-server'].detail, /port 9000/);
  ok('port: a non-WebSocket listener is named; WEBSMLM_MM_PORT moves the check');
  m = byId(await mmChecks(machine({ javac: 'javac 1.8.0_402', mvn: 'Apache Maven 3.8.1' })));
  assert.equal(m.jdk.ok, false); assert.match(m.jdk.detail, /javac 1\.8\.0_402 is older than 11/); assert.equal(m.maven.ok, true);
  assert.equal(byId(await mmChecks(machine({ javac: 'javac 11.0.27' }))).jdk.ok, true);
  ok('jdk: 1.8 is too old, 11 is enough');
  items = await mmChecks(machine({ platform: 'linux', files: installed(), procs: [RUNNING], ports: { 8765: 'ok' } }));
  m = byId(items);
  assert.ok(MM_ITEMS.every(id => m[id].ok === true && m[id].notChecked === true && /not checked on this system/.test(m[id].detail)), 'never fails elsewhere');
  assert.equal(mmReady(items).ready, false, 'but it is not "ready" either');
  ok('Mac and Linux: the four Micro-Manager items say "not checked on this system", never fail, and are not "ready"');
}
} else console.log('  SKIP install, processes, plugin jar and item scenarios: they fake a Windows Micro-Manager install (Windows paths); run on Windows');
// --- the real probe against local servers -------------------------------------------------------------------------------------------------
{
  const { connect } = realDeps();
  const ws = await startMiniWsServer({ onConnection: c => c.onMessage(() => {}) });
  assert.deepEqual(await connect('127.0.0.1', ws.port), { state: 'ok' });
  ws.close();
  const http = createServer((req, res) => { res.writeHead(200); res.end('hello'); });
  await new Promise(r => http.listen(0, '127.0.0.1', r));
  const hr = await connect('127.0.0.1', http.address().port);
  assert.equal(hr.state, 'not-websocket'); assert.match(hr.first, /^HTTP\/1\.1 200/);
  http.close();
  const mute = net.createServer(() => {});
  await new Promise(r => mute.listen(0, '127.0.0.1', r));
  assert.equal((await connect('127.0.0.1', mute.address().port, 200)).state, 'silent');
  mute.close();
  const free = net.createServer(); await new Promise(r => free.listen(0, '127.0.0.1', r)); const closed = free.address().port; await new Promise(r => free.close(r));
  assert.equal((await connect('127.0.0.1', closed)).state, 'refused');
  ok('WebSocket probe: a WebSocket server answers ok; a plain HTTP server, a silent socket and a closed port are told apart');
}
// --- the dashboard's Diagnostics -------------------------------------------------------------------------------------------------------
{
  const dashboard = await startDashboardServer({ port: 0, open: false });
  try {
    let s;
    for (let i = 0; i < 60; i++) { s = await (await fetch(`${dashboard.url}/api/state`)).json(); if (!s.diagnostics.busy && s.diagnostics.items.length) break; await new Promise(r => setTimeout(r, 500)); }
    const items = s.diagnostics.items, ids = items.map(i => i.id);
    for (const id of [...MM_ITEMS, 'jdk', 'maven']) { const it = items.find(i => i.id === id); assert.ok(it, `${id} is in the Diagnostics`); assert.equal(it.optional, true, `${id} is optional`); assert.ok(it.detail, `${id} says something`); }
    assert.ok(ids.indexOf('node') < ids.indexOf('mm-install'), 'after the existing items');
    ok('the dashboard Diagnostics list the Micro-Manager, plugin, plugin server, JDK and Maven items, all optional, each with a detail');
  } finally { dashboard.close?.(); }
}
console.log(`\n${passed} checks passed.`);
process.exit(0);
