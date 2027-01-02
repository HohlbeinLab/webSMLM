#!/usr/bin/env node
// The Set up flow (tests/lib/mm-setup.mjs): the secure download, the jar check, the plan, the question BEFORE anything is written, the steps, the undo.
// No network and nothing installed: fetch, processes and Micro-Manager are doubles, every file lives in a temporary folder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { SetupError, TRUST, applySetup, assertAllowed, checkJar, exitCodeFor, findPython312, formatPlan, kitSource, loadManifest, offerSetup, parseDn, planSetup, readRecord, safeFileName, secureDownload, setupStatus, undoSetup, verifySignature, MANIFEST_PATH } from '../lib/mm-setup.mjs';
import http from 'node:http';
import { startDashboardServer } from '../dashboard-server.mjs';
import { parseArgs, pluginBlock, pomVersion, release, shellUnsafe, writeManifestPlugin } from '../../tools/plugin-release.mjs';
import { PLUGIN_DIR, REPO, findInstall, pluginJar } from '../lib/mm-real.mjs';

let passed = 0, failed = 0;
const check = async (name, fn) => { try { await fn(); passed++; console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n       ')}`); } };
const sha = b => createHash('sha256').update(b).digest('hex');
const root = mkdtempSync(join(tmpdir(), 'websmlm-setup-test-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const put = (p, data = '') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); return p; };

// --- a stored zip (a jar) --------------------------------------------------------------------------------------------------------------------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xFFFFFFFF; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function zip(entries) {
  const locals = [], cds = []; let off = 0;
  for (const [name, text] of entries) {
    const nb = Buffer.from(name), data = Buffer.from(text), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, data); cds.push(ch, nb); off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(cds), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
const GOOD_ENTRIES = [['META-INF/MANIFEST.MF', 'Manifest-Version: 1.0'], ['org/kjamartens/websmlm/streaming/Plugin.class', 'x'], ['org/kjamartens/websmlm/sim/SimMicroscopePlugin.class', 'y']];
const goodJar = zip(GOOD_ENTRIES);

// --- a fetch double ---------------------------------------------------------------------------------------------------------------------------
const resp = (status, { headers = {}, chunks = [] } = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: k => headers[k.toLowerCase()] ?? null }, body: (async function* () { for (const c of chunks) yield Buffer.from(c); })() });
const fetcher = routes => { const f = async url => { f.calls.push(url); const r = routes[url]; if (!r) return resp(404); return typeof r === 'function' ? r() : r; }; f.calls = []; return f; };

console.log('The secure download and the jar check');
await check('addresses: https from a listed host only; http, credentials, another port, another host and look-alike hosts are refused', () => {
  assertAllowed('https://www.python.org/ftp/x.exe', ['www.python.org']);
  for (const bad of ['http://www.python.org/x', 'https://u:p@www.python.org/x', 'https://www.python.org:8443/x', 'https://evil.example/x', 'https://www.python.org.evil.example/x', 'https://python.org/x', 'not an address'])
    assert.throws(() => assertAllowed(bad, ['www.python.org']), SetupError, bad);
});
const payload = Buffer.from('the pretend installer '.repeat(500)), PSHA = sha(payload);
const dl = (url, over = {}) => ({ url, sha256: PSHA, bytes: payload.length, hosts: ['www.python.org'], ...over });
await check('a file that is exactly what the manifest says is saved; progress is reported', async () => {
  const dest = join(root, 'dl1', 'a.exe'), lines = [];
  const f = fetcher({ 'https://www.python.org/a.exe': resp(200, { headers: { 'content-length': String(payload.length) }, chunks: [payload.subarray(0, 3000), payload.subarray(3000)] }) });
  const r = await secureDownload({ ...dl('https://www.python.org/a.exe'), dest, fetchImpl: f, log: l => lines.push(l) });
  assert.equal(r.sha256, PSHA); assert.deepEqual(readFileSync(dest), payload); assert.ok(!existsSync(dest + '.part')); assert.ok(lines.some(l => /downloaded \d+%/.test(l)));
});
await check('a wrong sha256 is refused and nothing stays on disk (no file, no .part)', async () => {
  const dest = join(root, 'dl2', 'a.exe'), f = fetcher({ 'https://www.python.org/a.exe': resp(200, { chunks: [Buffer.alloc(payload.length, 1)] }) });
  await assert.rejects(secureDownload({ ...dl('https://www.python.org/a.exe'), dest, fetchImpl: f }), /sha256 of the download is .* the manifest requires/);
  assert.ok(!existsSync(dest) && !existsSync(dest + '.part'));
});
await check('a server that sends more than the manifest allows is stopped and removed; so is one that says another size or sends less', async () => {
  for (const [name, route, re] of [
    ['more', resp(200, { chunks: [payload, Buffer.from('extra')] }), /more than the \d+ bytes/],
    ['header', resp(200, { headers: { 'content-length': String(payload.length + 5) }, chunks: [payload] }), /the server says the file is/],
    ['less', resp(200, { chunks: [payload.subarray(0, 100)] }), /the download is 100 bytes/]]) {
    const dest = join(root, 'dl3-' + name, 'a.exe');
    await assert.rejects(secureDownload({ ...dl('https://www.python.org/a.exe'), dest, fetchImpl: fetcher({ 'https://www.python.org/a.exe': route }) }), re, name);
    assert.ok(!existsSync(dest) && !existsSync(dest + '.part'), name);
  }
});
await check('redirects are followed only to listed hosts (every hop is checked); a redirect to another host, to http, a loop and an error status are refused', async () => {
  const ok = resp(200, { chunks: [payload] }), dest = join(root, 'dl4', 'a.exe'), hosts = ['github.com', 'objects.githubusercontent.com'];
  const f1 = fetcher({ 'https://github.com/a': resp(302, { headers: { location: 'https://objects.githubusercontent.com/b' } }), 'https://objects.githubusercontent.com/b': ok });
  await secureDownload({ ...dl('https://github.com/a', { hosts }), dest, fetchImpl: f1 });
  assert.deepEqual(f1.calls, ['https://github.com/a', 'https://objects.githubusercontent.com/b']);
  const f2 = fetcher({ 'https://github.com/a': resp(302, { headers: { location: 'https://evil.example/b' } }) });
  await assert.rejects(secureDownload({ ...dl('https://github.com/a', { hosts }), dest: join(root, 'dl4b', 'a'), fetchImpl: f2 }), /evil\.example is not an allowed download host/);
  assert.deepEqual(f2.calls, ['https://github.com/a'], 'the second host was never contacted');
  const f3 = fetcher({ 'https://github.com/a': resp(302, { headers: { location: 'http://github.com/b' } }) });
  await assert.rejects(secureDownload({ ...dl('https://github.com/a', { hosts }), dest: join(root, 'dl4c', 'a'), fetchImpl: f3 }), /only https is allowed/);
  const f4 = fetcher({ 'https://github.com/a': () => resp(302, { headers: { location: 'https://github.com/a' } }) });
  await assert.rejects(secureDownload({ ...dl('https://github.com/a', { hosts }), dest: join(root, 'dl4d', 'a'), fetchImpl: f4, maxRedirects: 3 }), /more than 3 redirects/);
  await assert.rejects(secureDownload({ ...dl('https://github.com/a', { hosts }), dest: join(root, 'dl4e', 'a'), fetchImpl: fetcher({}) }), /answered 404/);
});
await check('a file already downloaded and verified is reused without asking the server; a damaged one is fetched again', async () => {
  const dest = put(join(root, 'dl5', 'a.exe'), payload), f = fetcher({});
  const r = await secureDownload({ ...dl('https://www.python.org/a.exe'), dest, fetchImpl: f });
  assert.ok(r.reused); assert.equal(f.calls.length, 0);
  writeFileSync(dest, 'damaged');
  const f2 = fetcher({ 'https://www.python.org/a.exe': resp(200, { chunks: [payload] }) });
  await secureDownload({ ...dl('https://www.python.org/a.exe'), dest, fetchImpl: f2 });
  assert.equal(f2.calls.length, 1); assert.deepEqual(readFileSync(dest), payload);
});
await check('the jar check: the plugin jar passes; a missing package, a path that escapes (../, absolute, backslash, drive), an empty zip and a non-zip fail', () => {
  assert.equal(checkJar(goodJar).ok, true);
  assert.match(checkJar(zip(GOOD_ENTRIES.slice(0, 2))).reason, /websmlm\/sim\/.*missing/);
  assert.match(checkJar(zip([GOOD_ENTRIES[2]])).reason, /websmlm\/streaming\/.*missing/);
  for (const bad of ['../evil.class', '/abs/evil.class', 'a\\b.class', 'C:/evil.class', 'org/../../evil.class'])
    assert.match(checkJar(zip([...GOOD_ENTRIES, [bad, 'z']])).reason, /outside the archive/, bad);
  assert.match(checkJar(Buffer.from('this is not a zip file at all, just text')).reason, /not a readable zip/);
  assert.equal(checkJar(zip([])).ok, false);
});

console.log('The manifest');
await check('the real manifest loads: pinned Python installers and packaged or published plugin, no movie anywhere', () => {
  const m = loadManifest(MANIFEST_PATH);
  for (const arch of ['x64', 'arm64']) { const e = m.python.installers[arch]; assert.match(e.sha256, /^[0-9a-f]{64}$/); assert.ok(e.bytes > 1e6); assert.equal(new URL(e.url).hostname, 'www.python.org'); }
  assert.match(m.plugin.sha256, /^[0-9a-f]{64}$/); assert.ok(m.plugin.bytes > 1e5);
  if (m.plugin.bundled) {
    const bytes = readFileSync(join(REPO, PLUGIN_DIR, 'dist', 'webSMLM_Streaming.jar'));
    assert.equal(m.plugin.version, pomVersion(readFileSync(join(REPO, PLUGIN_DIR, 'pom.xml'), 'utf8')));
    assert.equal(bytes.length, m.plugin.bytes);
    assert.equal(sha(bytes), m.plugin.sha256);
  } else {
    assert.equal(m.plugin.available, true);
    assert.equal(m.plugin.url, `https://github.com/HohlbeinLab/webSMLM/releases/download/${m.plugin.tag}/webSMLM_Streaming.jar`);
  }
  for (const u of JSON.stringify(m).match(/"url":\s*"[^"]+"/g)) assert.doesNotMatch(u, /timelapse|\.tif|movie|sample/i, u);
});
await check('a manifest that is not safe is refused: http address, another host, a bad sha256, a missing size, an unknown schema, a plugin without a hash', () => {
  const real = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const tryManifest = mut => { const m = structuredClone(real); mut(m); const p = put(join(root, 'bad-manifest.json'), JSON.stringify(m)); return () => loadManifest(p); };
  assert.throws(tryManifest(m => { m.python.installers.x64.url = m.python.installers.x64.url.replace('https', 'http'); }), /only https/);
  assert.throws(tryManifest(m => { m.python.installers.x64.url = 'https://evil.example/p.exe'; }), /not an allowed download host/);
  assert.throws(tryManifest(m => { m.python.installers.x64.sha256 = 'abc'; }), /needs sha256 and bytes/);
  assert.throws(tryManifest(m => { delete m.python.installers.arm64.bytes; }), /needs sha256 and bytes/);
  assert.throws(tryManifest(m => { m.schema = 2; }), /unknown schema/);
  assert.throws(tryManifest(m => { m.plugin = { bundled: true, version: '../bad', bytes: 42, sha256: 'a'.repeat(64) }; }), /bundled plugin needs/);
  assert.throws(tryManifest(m => { m.plugin = { available: true, url: 'https://github.com/x/y.jar', bytes: 5, sha256: 'z', hosts: ['github.com'] }; }), /needs sha256 and bytes/);
});
await check('who is trusted is in the code, not the manifest: a manifest that lists its own hosts or signer widens nothing; the plugin must be a release asset of this repository; file names are plain', () => {
  const real = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const tryManifest = mut => { const m = structuredClone(real); mut(m); const p = put(join(root, 'bad-manifest2.json'), JSON.stringify(m)); return () => loadManifest(p); };
  const plugin = url => m => { m.plugin = { available: true, url, bytes: 5, sha256: 'a'.repeat(64) }; };
  assert.throws(tryManifest(m => { m.python.hosts = ['evil.example']; m.python.signer = 'Evil'; m.python.installers.x64.url = 'https://evil.example/python.exe'; }), /not an allowed download host/);
  assert.throws(tryManifest(plugin('https://evil.example/HohlbeinLab/webSMLM/releases/download/v1/webSMLM_Streaming.jar')), /not an allowed download host/);
  assert.throws(tryManifest(plugin('https://github.com/Someone/else/releases/download/v1/webSMLM_Streaming.jar')), /release asset of HohlbeinLab\/webSMLM/);
  assert.throws(tryManifest(plugin('https://github.com/HohlbeinLab/webSMLM-fork/releases/download/v1/webSMLM_Streaming.jar')), /release asset of HohlbeinLab\/webSMLM/);
  assert.doesNotThrow(tryManifest(plugin(`${TRUST.pluginUrlPrefix}v1.0.0/webSMLM_Streaming.jar`)));
  for (const bad of ['https://www.python.org/ftp/%2e%2e%5cevil.exe', 'https://www.python.org/ftp/a%2Fb.exe', 'https://www.python.org/ftp/.hidden.exe', 'https://www.python.org/ftp/p.msi', 'https://www.python.org/ftp/'])
    assert.throws(() => safeFileName(bad, 'x', '.exe'), SetupError, bad);
  assert.throws(tryManifest(m => { m.python.installers.x64.url = 'https://www.python.org/ftp/..%5Cevil.exe'; }), /plain \.exe file name/);
  assert.equal(safeFileName('https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe', 'x', '.exe'), 'python-3.12.10-amd64.exe');
});
await check("the kit's own record of the inSiliScope module (size, sha256, licence) is read from datasets.toml", () => {
  const s = kitSource(readFileSync(join(dirname(MANIFEST_PATH), 'segmodel', 'datasets.toml'), 'utf8'), 'insiliscope-viewer-module');
  assert.match(s.sha256, /^[0-9a-f]{64}$/); assert.ok(s.size > 1e6); assert.match(s.licence, /BSD-3-Clause/); assert.match(s.url, /^https:\/\/raw\.githubusercontent\.com\//);
});

// --- a fake machine ----------------------------------------------------------------------------------------------------------------------------
const TOML = `[[source]]\nname = "insiliscope-viewer-module"\nurl = "https://raw.githubusercontent.com/x/y/z/m.js"\nsha256 = "${'a'.repeat(64)}"\nsize_bytes = 1234\nlicence = "BSD-3-Clause; test"\nlicence_url = "https://example.test/licence"\n`;
let n = 0;
function machine(opts = {}) {
  const home = join(root, `m${++n}`), pf = join(home, 'PF'), repo = join(home, 'repo'), local = join(home, 'Local');
  const state = join(local, 'webSMLM', 'setup'), mm = join(pf, 'Micro-Manager-2.0');
  put(join(repo, 'tools', 'segmodel', 'datasets.toml'), TOML);
  const manifestObj = structuredClone(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
  manifestObj.python.installers.x64 = { url: 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe', bytes: payload.length, sha256: PSHA };
  manifestObj.plugin = opts.plugin || { available: false };   // a machine gets only what its test asks for
  if (opts.release) manifestObj.plugin = { available: true, version: '0.2.0', tag: 'v0.2.0', url: 'https://github.com/HohlbeinLab/webSMLM/releases/download/v0.2.0/webSMLM_Streaming.jar', bytes: opts.release.length, sha256: sha(opts.release) };
  const manifestPath = put(join(home, 'manifest.json'), JSON.stringify(manifestObj));
  if (opts.mm !== false) { put(join(mm, 'ImageJ.exe')); mkdirSync(join(mm, 'plugins', 'Micro-Manager'), { recursive: true }); mkdirSync(join(mm, 'mmplugins'), { recursive: true }); }
  if (opts.oldJar) put(join(mm, 'mmplugins', 'webSMLM_Streaming.jar'), 'an older plugin');
  if (opts.localJar) put(join(repo, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'target', 'webSMLM_Streaming.jar'), opts.localJar);
  const sampleDir = join(repo, 'temp', 'segmodel', 'data', 'timelapse', 's1');
  const calls = { spawn: [], run: [], ensureSample: 0, ensureJar: [], uninstallChain: 0, envDuringSample: null };
  const pyDir = join(local, 'webSMLM', 'python312'), venv = join(local, 'webSMLM', 'segmodel', 'venv-train'), pyExe = join(pyDir, 'python.exe');
  const inHome = p => String(p).startsWith(home);
  const d = {
    platform: 'win32', arch: 'x64', env: { LOCALAPPDATA: local, ProgramFiles: pf, USERPROFILE: home }, repo, manifestPath, stateDir: state,
    exists: p => inHome(p) && existsSync(p), readdir: p => (inHome(p) ? readdirSync(p) : []), read: readFileSync, now: () => new Date('2026-12-02T12:00:00Z'),   // nothing of the real machine is visible
    fetchImpl: opts.fetch || fetcher({ 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe': resp(200, { chunks: [payload] }) }),
    async run(cmd, args) {
      calls.run.push([cmd, ...args]);
      if (cmd === pyExe) return existsSync(cmd) ? { status: 0, stdout: args.includes('--version') ? 'Python 3.12.10' : `3 12\r\n${cmd}` } : { status: -1, stdout: '' };
      if (opts.python312 && cmd === 'python') return { status: 0, stdout: '3 12\r\nC:\\Py312\\python.exe' };
      if (opts.python311 && cmd === 'python') return { status: 0, stdout: '3 11\r\nC:\\Py311\\python.exe' };
      if (cmd === 'powershell') { if (opts.onPowershell) opts.onPowershell(args); return { status: 0, stdout: opts.signature ?? 'Valid|CN=Python Software Foundation, O=Python Software Foundation, L=Beaverton, S=Oregon, C=US' }; }
      return { status: 1, stdout: '' };
    },
    async spawnLong(cmd, args, o) {
      calls.spawn.push({ cmd, args, cwd: o && o.cwd, env: o && o.env });
      if (opts.failSpawn && opts.failSpawn(cmd, args)) return { status: 3 };
      if (/python-3\.12\.10-amd64\.exe$/.test(cmd) && args[0] === '/quiet') put(pyExe, 'python');
      if (args.includes('setup')) put(join(venv, 'Scripts', 'python.exe'), 'venv');
      if (args.includes('download')) put(join(repo, 'temp', 'segmodel', 'vendor', 'insiliscope_module.js'), 'm'.repeat(1234));
      return { status: 0 };
    },
    findSample: async () => (existsSync(sampleDir) ? sampleDir : null),
    ensureSample: async () => { calls.ensureSample++; calls.envDuringSample = process.env.WEBSMLM_PYTHON; if (opts.duringSample) opts.duringSample(); mkdirSync(sampleDir, { recursive: true }); return sampleDir; },
    listMmProcesses: opts.listMm || (async () => []),
    ensureJar: opts.ensureJar || (async (install, jar) => { calls.ensureJar.push(jar); copyFileSync(jar, join(install.mmplugins, 'webSMLM_Streaming.jar')); return 'updated'; }),
    _sim: { uninstallChain: async () => { calls.uninstallChain++; return { profile: true, jar: 'restored' }; } },
  };
  return { d, calls, home, repo, state, mm, pyDir, pyExe, venv, sampleDir };
}
const always = async () => true, never = async () => false;
const filesUnder = dir => { const out = []; const walk = p => { if (!existsSync(p)) return; for (const e of readdirSync(p, { withFileTypes: true })) e.isDirectory() ? walk(join(p, e.name)) : out.push(join(p, e.name)); }; walk(dir); return out; };

console.log('Finding Python 3.12');
await check('a 3.12 is found by its own answer: 3.11 is not accepted; nothing found is null; the recorded one comes first', async () => {
  assert.equal((await findPython312(machine({ python312: true }).d)).path, 'C:\\Py312\\python.exe');
  assert.equal(await findPython312(machine({ python311: true }).d), null);
  assert.equal(await findPython312(machine({}).d), null);
  const m = machine({}); const py = put(join(m.pyDir, 'python.exe'));
  put(join(m.state, 'installed.json'), JSON.stringify({ schema: 1, entries: [{ id: 'python', python: py }] }));
  m.d.run = async cmd => (cmd === py ? { status: 0, stdout: '3 12\nC:\\rec\\python.exe' } : { status: 1, stdout: '' });
  assert.equal((await findPython312(m.d)).path, 'C:\\rec\\python.exe');
  const away = machine({}), other = put(join(away.home, 'elsewhere', 'python.exe')), started = [];     // a record that points outside the folder Set up installed into is not started
  put(join(away.state, 'installed.json'), JSON.stringify({ schema: 1, entries: [{ id: 'python', python: other }] }));
  away.d.run = async cmd => { started.push(cmd); return { status: 1, stdout: '' }; };
  assert.equal(await findPython312(away.d), null); assert.ok(!started.includes(other), 'the file named by the record was never run');
});

console.log('The plan: what is missing, in words, and nothing written');
await check('on an empty machine the plan lists python, kit environment, module, sample and plugin, in that order, each with sizes, hashes, places and an undo; nothing is written', async () => {
  const m = machine({ localJar: goodJar }), plan = await planSetup(m.d);
  assert.deepEqual(plan.steps.map(s => s.id), ['python', 'kit-env', 'kit-module', 'sample', 'plugin']);
  const text = formatPlan(plan);
  assert.match(text, new RegExp(PSHA)); assert.match(text, /www\.python\.org/); assert.match(text, /Python Software Foundation/);
  assert.match(text, /no administrator rights/); assert.match(text, /--torch cpu/); assert.match(text, /BSD-3-Clause; test/); assert.match(text, /Nothing is downloaded for this step/);
  assert.match(text, /Micro-Manager must be closed/); assert.match(text, /Undo:/);
  assert.match(text, /https:\/\/www\.python\.org\/ftp\/python\/3\.12\.10\/python-3\.12\.10-amd64\.exe/, 'the whole address, not a host alone');
  assert.match(text, /the Python 3\.12 installed in the first step/, 'which interpreter runs the kit'); assert.match(text, new RegExp(`sha256 ${sha(goodJar)}`), 'the local jar is named by its hash');
  assert.match((await planSetup(machine({ python312: true }).d, { ids: ['kit-env'] })).steps[0].lines.join('\n'), /C:\\Py312\\python\.exe tools\/segmodel\/segmodel\.py setup/);
  assert.match(plan.digest, /^[0-9a-f]{16}$/);
  assert.equal(filesUnder(m.state).length, 0, 'planning wrote nothing');
  assert.equal(m.calls.spawn.length, 0); assert.equal(m.d.fetchImpl.calls.length, 0);
});
await check('only what is missing is listed; the digest follows the state; asking for the sample pulls in what it needs; a movie is never a download', async () => {
  const full = machine({ python312: true, localJar: goodJar }), plan = await planSetup(full.d);
  assert.deepEqual(plan.steps.map(s => s.id), ['kit-env', 'kit-module', 'sample', 'plugin']);
  put(join(full.venv, 'Scripts', 'python.exe'));
  const plan2 = await planSetup(full.d);
  assert.deepEqual(plan2.steps.map(s => s.id), ['kit-module', 'sample', 'plugin']); assert.notEqual(plan.digest, plan2.digest);
  assert.equal((await planSetup(full.d)).digest, plan2.digest, 'the digest is stable for the same state');
  const only = await planSetup(machine({}).d, { ids: ['sample'] });
  assert.deepEqual(only.steps.map(s => s.id), ['python', 'kit-env', 'kit-module', 'sample']);
  assert.ok(only.steps.every(s => !s.download || !/movie|timelapse|\.tif/i.test(s.download.url)));
  await assert.rejects(planSetup(full.d, { ids: ['nope'] }), /unknown setup step/);
});
await check('a step that cannot be done now says why instead of failing: no Micro-Manager; no plugin built and none released', async () => {
  const noMm = await planSetup(machine({ mm: false, python312: true }).d, { ids: ['plugin'] });
  assert.equal(noMm.steps[0].blocked, true); assert.match(noMm.steps[0].reason, /Micro-Manager 2\.x was not found/);
  const none = await planSetup(machine({ python312: true }).d, { ids: ['plugin'] });
  assert.equal(none.steps[0].blocked, true); assert.match(none.steps[0].reason, /no release asset is published and none is built/);
  assert.match(formatPlan(none), /cannot be done now/);
});
await check('Diagnostics rows: one per step that can be set up, ok when present, fix = the step when it can be done', async () => {
  const rows = await setupStatus(machine({ python312: true }).d);
  assert.deepEqual(rows.map(r => r.id), ['python312', 'kit-env', 'kit-module', 'sample']);   // not 'python': the dashboard has that row for Picasso
  assert.equal(rows[0].ok, true); assert.equal(rows[1].ok, false); assert.equal(rows[1].fix, 'kit-env'); assert.ok(rows.every(r => r.optional));
});

console.log('Apply: asked first, then done, then told');
await check('saying no changes nothing: no download, no process, no record, no folder of the user', async () => {
  const m = machine({ localJar: goodJar }), lines = [];
  const r = await applySetup(m.d, { confirm: never, log: l => lines.push(l) });
  assert.equal(r.declined, true); assert.equal(m.calls.spawn.length, 0); assert.equal(m.d.fetchImpl.calls.length, 0);
  assert.ok(!existsSync(join(m.home, 'Local')), 'nothing was created under the user\'s folders');
  assert.ok(lines.some(l => /Declined: nothing was changed/.test(l)));
});
await check('the question carries the whole plan: what the user accepts is what is shown', async () => {
  const m = machine({ localJar: goodJar }); let seen;
  await applySetup(m.d, { confirm: async plan => { seen = plan; return false; } });
  assert.deepEqual(seen.steps.map(s => s.id), ['python', 'kit-env', 'kit-module', 'sample', 'plugin']);
  assert.ok(seen.steps.every(s => s.lines.length));
});
await check('a plan that changed since it was shown is refused, nothing runs', async () => {
  const m = machine({ python312: true });
  await assert.rejects(applySetup(m.d, { digest: '0123456789abcdef', confirm: always }), /plan changed/);
  assert.equal(m.calls.spawn.length, 0);
});
await check('yes on an empty machine: python (verified, user-level, own folder), the kit with that python, the module with the licence accepted, the sample here, the plugin through ensureJar; each step said and recorded', async () => {
  const m = machine({ localJar: goodJar }), lines = [], envBefore = process.env.WEBSMLM_PYTHON;
  const r = await applySetup(m.d, { confirm: always, log: l => lines.push(l) });
  assert.deepEqual(r.done.map(x => x.id), ['python', 'kit-env', 'kit-module', 'sample', 'plugin']);
  const installer = m.calls.spawn[0];
  assert.match(installer.cmd, /python-3\.12\.10-amd64\.exe$/); assert.ok(installer.cmd.startsWith(m.state), 'the installer is kept under the state folder');
  assert.ok(installer.args.includes('/quiet') && installer.args.includes('InstallAllUsers=0') && installer.args.includes('PrependPath=0'));
  assert.ok(installer.args.includes(`TargetDir=${m.pyDir}`) && !m.pyDir.includes('Program Files'), 'a folder of the user, not Program Files');
  const [, setup, download] = m.calls.spawn;
  assert.equal(setup.cmd, m.pyExe); assert.deepEqual(setup.args.slice(1), ['setup', '--torch', 'cpu']); assert.equal(setup.env.PYTHONUNBUFFERED, '1');
  assert.equal(download.cmd, m.pyExe); assert.deepEqual(download.args.slice(1), ['download', '--only', 'insiliscope-viewer-module', '--accept-licences']);
  assert.equal(m.calls.ensureSample, 1); assert.equal(m.calls.envDuringSample, m.pyExe, 'the sample is made with that python');
  assert.equal(process.env.WEBSMLM_PYTHON, envBefore, 'the variable is put back');
  assert.equal(m.calls.ensureJar.length, 1); assert.ok(m.calls.ensureJar[0].endsWith('webSMLM_Streaming.jar'));
  assert.ok(lines.some(l => /^Step 1 of 5: Install Python/.test(l))); assert.ok(lines.some(l => /^Step 5 of 5/.test(l))); assert.equal(lines.filter(l => /^  done:/.test(l)).length, 5);
  const rec = readRecord(m.d); assert.deepEqual(rec.entries.map(e => e.id), ['python', 'kit-env', 'kit-module', 'sample', 'plugin']); assert.equal(rec.entries[0].python, m.pyExe);
  assert.equal((await planSetup(m.d)).steps.length, 0, 'afterwards nothing is missing');
});
await check('the Python installer is not run when its code signature is not valid, is from someone else, or Windows gives no answer; the file is removed', async () => {
  for (const [name, sig] of [['invalid', 'HashMismatch|CN=Python Software Foundation, O=Python Software Foundation'], ['other signer', 'Valid|CN=Somebody Else, O=Somebody Else'], ['no answer', '']]) {
    const m = machine({ signature: sig });
    await assert.rejects(applySetup(m.d, { ids: ['python'], confirm: always }), /code signature is not valid or not from Python Software Foundation/, name);
    assert.equal(m.calls.spawn.length, 0, name); assert.equal(filesUnder(join(m.state, 'downloads')).length, 0, name);
    assert.equal(readRecord(m.d).entries.length, 0, name);
  }
});
await check('a tampered Python download (wrong bytes) never reaches the signature check or the installer', async () => {
  const m = machine({ fetch: fetcher({ 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe': resp(200, { chunks: [Buffer.alloc(payload.length, 7)] }) }) });
  await assert.rejects(applySetup(m.d, { ids: ['python'], confirm: always }), /refused and removed/);
  assert.equal(m.calls.spawn.length, 0); assert.ok(!m.calls.run.some(c => c[0] === 'powershell'));
});
await check('a failing step stops the rest and says so; what was done before it stays recorded', async () => {
  const m = machine({ failSpawn: (cmd, args) => args.includes('setup') });
  await assert.rejects(applySetup(m.d, { ids: ['kit-env'], confirm: always }), /the kit's setup ended with code 3/);
  assert.deepEqual(readRecord(m.d).entries.map(e => e.id), ['python']);
  assert.equal(m.calls.ensureSample, 0);
});

console.log('Apply: what runs is what was shown and checked');
await check('a plan that changes while the question is open is refused after the answer, nothing runs', async () => {
  const m = machine({ python312: true });
  await assert.rejects(applySetup(m.d, { ids: ['kit-env'], confirm: async () => { put(join(m.venv, 'Scripts', 'python.exe')); return true; } }), /plan changed while you were deciding/);
  assert.equal(m.calls.spawn.length, 0);
});
await check('a step that needs a blocked step is blocked too, with the reason, instead of being offered and then failing; the command line then exits 1', async () => {
  const m = machine({}); m.d.platform = 'linux';          // no Python 3.12 and no automatic install here: the first step cannot be done
  const plan = await planSetup(m.d, { ids: ['sample'] });
  assert.deepEqual(plan.steps.map(s => [s.id, s.blocked]), [['python', true], ['kit-env', true], ['kit-module', true], ['sample', true]]);
  assert.match(plan.steps[1].reason, /it needs "Install Python 3\.12 for your user" first, which cannot be done now/); assert.match(plan.steps[3].reason, /it needs "Fetch the inSiliScope module" first/);
  const r = await applySetup(m.d, { ids: ['sample'], confirm: async () => assert.fail('asked about something that cannot be done') });
  assert.equal(r.done.length, 0); assert.equal(exitCodeFor('apply', r, true), 1); assert.equal(m.calls.spawn.length, 0);
});
await check('exit codes: done = 0, something blocked or a problem = 1, said no = 0 at a terminal and 1 without one', () => {
  assert.equal(exitCodeFor('apply', { done: [{}], blocked: [] }, false), 0); assert.equal(exitCodeFor('apply', { done: [], blocked: [{}] }, true), 1);
  assert.equal(exitCodeFor('undo', { problems: [] }, false), 0); assert.equal(exitCodeFor('undo', { problems: ['x'] }, true), 1);
  assert.equal(exitCodeFor('apply', { declined: true }, true), 0); assert.equal(exitCodeFor('undo', { declined: true }, false), 1);
});
await check('Micro-Manager being open is noticed before the first step: no installer, no kit, no sample is made first', async () => {
  const m = machine({ localJar: goodJar, python312: true, listMm: async () => [{ pid: 1 }] });
  await assert.rejects(applySetup(m.d, { confirm: always }), /Micro-Manager is open/);
  assert.equal(m.calls.spawn.length, 0); assert.equal(m.calls.ensureSample, 0); assert.equal(m.d.fetchImpl.calls.length, 0);
});
await check('an installer file that changes after its checks is not run and is removed', async () => {
  const m = machine({ onPowershell: () => writeFileSync(join(m.state, 'downloads', 'python-3.12.10-amd64.exe'), 'swapped after the signature check') });
  await assert.rejects(applySetup(m.d, { ids: ['python'], confirm: always }), /changed after it was checked/);
  assert.equal(m.calls.spawn.length, 0); assert.equal(filesUnder(join(m.state, 'downloads')).length, 0);
});
await check('a jar you built that changes after the plan was made (while the sample was made) is not installed', async () => {
  const m = machine({ localJar: goodJar, python312: true, duringSample: () => put(join(m.repo, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'target', 'webSMLM_Streaming.jar'), 'rebuilt meanwhile') });
  await assert.rejects(applySetup(m.d, { confirm: always }), /changed after the plan was made/);
  assert.equal(m.calls.ensureJar.length, 0);
});
await check('the record: a file that cannot be read is an error naming it and is never overwritten; a missing one is empty; a run writes it whole', async () => {
  const m = machine({ python312: true }), rp = join(m.state, 'installed.json');
  for (const [name, text, re] of [['not json', '{oops', /not valid JSON/], ['entries not a list', '{"schema":1,"entries":"x"}', /not a Set up record/], ['an entry without an id', '{"schema":1,"entries":[5]}', /not a Set up record/], ['other schema', '{"schema":2,"entries":[]}', /not a Set up record/]]) {
    put(rp, text);
    assert.throws(() => readRecord(m.d), re, name);
    await assert.rejects(applySetup(m.d, { ids: ['kit-env'], confirm: always }), re, name);
    assert.equal(readFileSync(rp, 'utf8'), text, `${name}: left as it was`); assert.equal(m.calls.spawn.length, 0, name);
  }
  rmSync(rp); assert.deepEqual(readRecord(m.d), { schema: 1, entries: [] });
  await applySetup(m.d, { ids: ['kit-env'], confirm: always });
  assert.deepEqual(readRecord(m.d).entries.map(e => e.id), ['kit-env']); assert.ok(!existsSync(`${rp}.new`), 'no half-written file is left');
});
await check('a server that goes quiet is stopped and its partial file removed', async () => {
  const dest = join(root, 'dl-stall', 'a.exe');
  const stall = { status: 200, ok: true, headers: { get: () => null }, body: (async function* () { yield payload.subarray(0, 100); await new Promise(() => {}); })() };
  await assert.rejects(secureDownload({ ...dl('https://www.python.org/a.exe'), dest, idleMs: 80, fetchImpl: fetcher({ 'https://www.python.org/a.exe': stall }) }), /no data for 0\.08 s from www\.python\.org: the download was stopped and removed/);
  assert.ok(!existsSync(dest) && !existsSync(`${dest}.part`));
});

console.log('The plugin step');
await check('the verified package wins over a stale local build, installs after approval and stays current across commits', async () => {
  const file = 'webSMLM_Streaming.jar', bytes = readFileSync(join(REPO, PLUGIN_DIR, 'dist', file));
  const plugin = { bundled: true, version: pomVersion(readFileSync(join(REPO, PLUGIN_DIR, 'pom.xml'), 'utf8')), bytes: bytes.length, sha256: sha(bytes) };
  const m = machine({ plugin, localJar: goodJar, oldJar: true });
  const deps = { ...m.d, run: async () => ({ status: 0, stdout: '2099-01-01T00:00:00Z' }) };
  put(join(m.mm, 'mmplugins', file), goodJar);
  const previous = await pluginJar(deps, findInstall(deps));
  assert.equal(previous.legacy, true);
  assert.equal(previous.current, false);
  const path = put(join(m.repo, PLUGIN_DIR, 'dist', file), bytes);
  const options = { ids: ['plugin'] }, plan = await planSetup(m.d, options);
  assert.ok(formatPlan(plan).includes(plugin.version + ' with ChatGPT support'));
  assert.equal(plan.steps[0].download, null);
  await applySetup(m.d, { ...options, confirm: never });
  assert.deepEqual(m.calls.ensureJar, []);
  await applySetup(m.d, { ...options, confirm: always, digest: plan.digest });
  assert.deepEqual(m.calls.ensureJar, [path]);
  assert.equal((await planSetup(m.d, options)).steps.length, 0);
  const info = await pluginJar(deps, findInstall(deps));
  assert.equal(info.verified, plugin.version);
  assert.equal(info.current, true);
  put(path, goodJar);
  await assert.rejects(applySetup(m.d, { ...options, confirm: always }), /failed verification/);
  assert.deepEqual(m.calls.ensureJar, [path]);
  rmSync(path);
  await assert.rejects(planSetup(m.d, options), /lacks ChatGPT support/);
  put(join(m.repo, PLUGIN_DIR, 'target', plugin.version, file), bytes);
  assert.equal((await planSetup(m.d, options)).steps.length, 0);
});
await check('Micro-Manager open, or not answerable: the plugin is not touched and the message says what to do', async () => {
  const open = machine({ localJar: goodJar, python312: true, listMm: async () => [{ pid: 1 }] });
  await assert.rejects(applySetup(open.d, { ids: ['plugin'], confirm: always }), /Micro-Manager is open: close it/);
  assert.equal(open.calls.ensureJar.length, 0);
  const unknown = machine({ localJar: goodJar, python312: true, listMm: async () => { throw Object.assign(new Error('PowerShell timed out'), { code: 'MM_PROCESS_LIST_UNKNOWN' }); } });
  await assert.rejects(applySetup(unknown.d, { ids: ['plugin'], confirm: always }), /cannot tell whether Micro-Manager is open/);
  assert.equal(unknown.calls.ensureJar.length, 0);
});
await check('a copy that Windows refuses is reported with its reason and is not recorded as done', async () => {
  const m = machine({ localJar: goodJar, python312: true, ensureJar: async () => { throw new Error('could not copy the plugin jar (EPERM). Nothing was changed there.'); } });
  await assert.rejects(applySetup(m.d, { ids: ['plugin'], confirm: always }), /EPERM/);
  assert.equal(readRecord(m.d).entries.length, 0);
});
const releaseJar = zip([...GOOD_ENTRIES, ['extra.txt', 'released build']]);
const RELEASE_URL = 'https://github.com/HohlbeinLab/webSMLM/releases/download/v0.2.0/webSMLM_Streaming.jar';
await check('a release asset is downloaded through its redirect, verified against the manifest, checked inside, then handed to the installer', async () => {
  const f = fetcher({ [RELEASE_URL]: resp(302, { headers: { location: 'https://objects.githubusercontent.com/x/asset' } }), 'https://objects.githubusercontent.com/x/asset': resp(200, { chunks: [releaseJar] }) });
  const m = machine({ release: releaseJar, python312: true, fetch: f }), plan = await planSetup(m.d, { ids: ['plugin'] });
  assert.match(formatPlan(plan), new RegExp(sha(releaseJar))); assert.match(formatPlan(plan), /github\.com/);
  await applySetup(m.d, { ids: ['plugin'], confirm: always });
  assert.equal(m.calls.ensureJar.length, 1); assert.deepEqual(readFileSync(m.calls.ensureJar[0]), releaseJar); assert.ok(m.calls.ensureJar[0].startsWith(m.state));
});
await check('a swapped release asset is refused (hash), and a correctly hashed jar that is not the plugin is refused (contents): nothing is installed', async () => {
  const swapped = machine({ release: releaseJar, python312: true, fetch: fetcher({ [RELEASE_URL]: resp(200, { chunks: [Buffer.concat([releaseJar.subarray(0, releaseJar.length - 1), Buffer.from('X')])] }) }) });
  await assert.rejects(applySetup(swapped.d, { ids: ['plugin'], confirm: always }), /refused and removed/);
  assert.equal(swapped.calls.ensureJar.length, 0);
  const fake = zip([['hello.txt', 'hi']]);
  const wrong = machine({ release: fake, python312: true, fetch: fetcher({ [RELEASE_URL]: resp(200, { chunks: [fake] }) }) });
  await assert.rejects(applySetup(wrong.d, { ids: ['plugin'], confirm: always }), /failed its check and was not installed.*not the webSMLM streaming plugin/);
  assert.equal(wrong.calls.ensureJar.length, 0);
});
await check('a plugin that is already installed (the same file) needs nothing', async () => {
  const m = machine({ localJar: goodJar, python312: true });
  copyFileSync(join(m.repo, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'target', 'webSMLM_Streaming.jar'), join(m.mm, 'mmplugins', 'webSMLM_Streaming.jar'));
  assert.equal((await planSetup(m.d, { ids: ['plugin'] })).steps.length, 0);
});

console.log('The simulation scripts offer the plan when something is missing');
const stage = m => { put(join(m.venv, 'Scripts', 'python.exe')); put(join(m.repo, 'temp', 'segmodel', 'vendor', 'insiliscope_module.js'), 'm'.repeat(1234)); mkdirSync(m.sampleDir, { recursive: true }); };
await check('nothing missing: nothing is said and nothing is asked', async () => {
  const m = machine({ python312: true, localJar: goodJar }); stage(m);
  copyFileSync(join(m.repo, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'target', 'webSMLM_Streaming.jar'), join(m.mm, 'mmplugins', 'webSMLM_Streaming.jar'));
  const lines = [], r = await offerSetup(m.d, { ids: ['sample', 'plugin'], log: l => lines.push(l), input: { isTTY: true }, ask: async () => assert.fail('asked although nothing is missing') });
  assert.equal(r.missing, false); assert.equal(lines.length, 0);
});
await check('missing and no terminal (the dashboard runs scripts so): the plan is shown, the Set up button is named, nothing is done', async () => {
  const m = machine({ python312: true }), lines = [];
  const r = await offerSetup(m.d, { ids: ['sample'], log: l => lines.push(l), input: { isTTY: false } });
  assert.deepEqual([r.missing, r.applied], [true, false]);
  assert.match(lines.join('\n'), /Something the simulation needs is missing/); assert.match(lines.join('\n'), /Make the sample movie on this computer/); assert.match(lines.join('\n'), /press Set up in Diagnostics/);
  assert.equal(m.calls.spawn.length, 0); assert.equal(m.calls.ensureSample, 0);
});
await check('missing and a terminal: saying no changes nothing; saying yes does it; --yes / WEBSMLM_SETUP_YES=1 accept without asking', async () => {
  const no = machine({ python312: true });
  const rn = await offerSetup(no.d, { ids: ['sample'], input: { isTTY: true }, ask: async () => false });
  assert.deepEqual([rn.applied, rn.declined], [false, true]); assert.equal(no.calls.spawn.length, 0); assert.equal(no.calls.ensureSample, 0);
  const yes = machine({ python312: true });
  const ry = await offerSetup(yes.d, { ids: ['sample'], input: { isTTY: true }, ask: async () => true });
  assert.equal(ry.applied, true); assert.equal(yes.calls.ensureSample, 1);
  let asked = 0; const flag = machine({ python312: true });
  assert.equal((await offerSetup(flag.d, { ids: ['sample'], yes: true, input: { isTTY: false }, ask: async () => { asked++; return false; } })).applied, true);
  const env = machine({ python312: true }); env.d.env.WEBSMLM_SETUP_YES = '1';
  assert.equal((await offerSetup(env.d, { ids: ['sample'], input: { isTTY: false }, ask: async () => { asked++; return false; } })).applied, true);
  assert.equal(asked, 0, 'an unattended run never asks');
});
await check('only steps that cannot be done now (no Micro-Manager): the plan and the reason are shown, nothing is asked or done', async () => {
  const m = machine({ python312: true, mm: false }); stage(m);
  const lines = [], r = await offerSetup(m.d, { ids: ['plugin'], log: l => lines.push(l), input: { isTTY: true }, ask: async () => assert.fail('asked about something that cannot be done') });
  assert.deepEqual([r.missing, r.applied], [true, false]); assert.match(lines.join('\n'), /Micro-Manager 2\.x was not found/);
});

await check('the signature check passes only for a Valid signature by the expected signer and fails closed on every other answer (also with an apostrophe in the path)', async () => {
  const d = (stdout, status = 0) => ({ run: async () => ({ status, stdout }) }), PSF = 'Python Software Foundation';
  assert.equal((await verifySignature(d(`Valid|CN=${PSF}, O=${PSF}, C=US`), 'C:\\x\\a b\'c.exe', PSF)).ok, true);
  for (const out of ['NotSigned|', 'Valid|CN=Other, O=Other', `HashMismatch|CN=${PSF}, O=${PSF}`, `UnknownError|O=${PSF}`, '']) assert.equal((await verifySignature(d(out), 'x', PSF)).ok, false, out);
  assert.equal((await verifySignature(d('', -1), 'x', PSF)).ok, false);
  assert.equal((await verifySignature({ run: async () => ({ status: 0, stdout: `Valid|CN=Evil, O=Evil ${PSF}x` }) }, 'x', 'Evil')).ok, false, 'the signer is matched as O=<name>');
});
await check('the certificate subject is read as a distinguished name (quotes, escapes): only the organisation field equal to the signer counts; the script is passed encoded, whatever the path holds', async () => {
  const PSF = 'Python Software Foundation';
  assert.deepEqual(parseDn('CN=A, O="B, Inc.", C=US'), [['CN', 'A'], ['O', 'B, Inc.'], ['C', 'US']]);
  assert.deepEqual(parseDn('CN="He said ""hi""", O=X'), [['CN', 'He said "hi"'], ['O', 'X']]);
  assert.deepEqual(parseDn('O=A\\, B, C=US'), [['O', 'A, B'], ['C', 'US']]);
  assert.deepEqual(parseDn(''), []);
  const d = out => ({ run: async () => ({ status: 0, stdout: out }) });
  assert.equal((await verifySignature(d(`Valid|CN="Evil, O=${PSF}", O=Evil`), 'x', PSF)).ok, false, 'an O= inside a quoted CN is not the organisation');
  assert.equal((await verifySignature(d(`Valid|CN=x, O="${PSF}", C=US`), 'x', PSF)).ok, true, 'a quoted organisation equal to the signer counts');
  assert.equal((await verifySignature(d(`Valid|CN=${PSF}`), 'x', PSF)).ok, false, 'the common name alone is not the organisation');
  let seen; const file = 'C:\\a b\\it\'s "q" $(x).exe';
  await verifySignature({ run: async (cmd, args) => { seen = args; return { status: 0, stdout: 'Valid|O=X' }; } }, file, 'X');
  assert.ok(seen.includes('-EncodedCommand') && !seen.includes('-Command'));
  const script = Buffer.from(seen[seen.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.ok(script.includes(`-LiteralPath 'C:\\a b\\it''s "q" $(x).exe'`), script);
});

console.log('The release script (plugin:release): gh, mvn and the network are doubles');
function releaseMachine(opts = {}) {
  const m = machine({ python312: true, localJar: opts.noJar ? undefined : (opts.jar || goodJar), fetch: opts.fetch });
  put(join(m.repo, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'pom.xml'), '<project><groupId>x</groupId><artifactId>webSMLM_Streaming</artifactId><version>0.2.0</version></project>');
  const jarPath = join(m.repo, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'target', 'webSMLM_Streaming.jar'), base = m.d.run, log = [], gh = [], mvn = [];
  m.d.run = async (cmd, args, o) => {
    if (cmd === 'mvn') { mvn.push({ args, o }); if (opts.mvnFails) return { status: 1, stdout: 'BUILD FAILURE' }; put(jarPath, opts.jar || goodJar); return { status: 0, stdout: '' }; }
    if (cmd === 'gh') {
      gh.push(args);
      if (args[1] === 'view') return opts.noRelease ? { status: 1, stdout: 'release not found' } : { status: 0, stdout: JSON.stringify({ tagName: opts.tagName || 'v0.2.0', isDraft: !!opts.draft, assets: opts.assets || [] }) };
      if (args[1] === 'upload') return { status: opts.uploadStatus ?? 0, stdout: '' };
      assert.fail(`unexpected gh call: ${args.join(' ')}`);                  // a release or a tag is never created
    }
    return base(cmd, args, o);
  };
  const manifest = () => readFileSync(m.d.manifestPath, 'utf8');
  return { m, gh, mvn, log, jarPath, manifest, say: l => log.push(l) };
}
const REL_URL = 'https://github.com/HohlbeinLab/webSMLM/releases/download/v0.2.0/webSMLM_Streaming.jar';
await check('a tag that is not vX.Y.Z, a release that does not exist, one that has the asset already (without --replace) and a jar that fails its check are all refused before anything is uploaded; no release or tag is ever created', async () => {
  const base = { dryRun: false, yes: true, build: false, replace: false, verify: false, repo: 'HohlbeinLab/webSMLM' };
  const a = releaseMachine({});
  await assert.rejects(release({ ...base, tag: '0.2.0' }, a.m.d), /--tag vX\.Y\.Z/);
  const none = releaseMachine({ noRelease: true });
  await assert.rejects(release({ ...base, tag: 'v0.2.0' }, none.m.d), /release v0\.2\.0 was not found .*never creates a release or a tag/);
  const has = releaseMachine({ assets: [{ name: 'webSMLM_Streaming.jar' }] });
  await assert.rejects(release({ ...base, tag: 'v0.2.0' }, has.m.d), /already has webSMLM_Streaming\.jar: use --replace/);
  const bad = releaseMachine({ jar: zip([['hello.txt', 'hi']]) });
  await assert.rejects(release({ ...base, tag: 'v0.2.0' }, bad.m.d), /failed its check and will not be published/);
  const draft = releaseMachine({ draft: true });
  await assert.rejects(release({ ...base, tag: 'v0.2.0' }, draft.m.d), /still a draft: nobody can download its assets/);
  const other = releaseMachine({ tagName: 'v9.9.9' });
  await assert.rejects(release({ ...base, tag: 'v0.2.0' }, other.m.d), /answered for release "v9\.9\.9" and not v0\.2\.0/);
  for (const r of [a, none, has, bad, draft, other]) assert.ok(!r.gh.some(g => g[1] === 'upload' || g[1] === 'create'), 'nothing uploaded or created');
});
await check('the build refuses a Micro-Manager folder whose name could change the shell command, and the repository is not an option', () => {
  for (const bad of ['C:/PF/MM" & calc & "', 'C:/%PATH%/MM', 'C:/a|b', 'C:/a<b', 'C:/a^b']) assert.equal(shellUnsafe(bad), true, bad);
  assert.equal(shellUnsafe('C:/Program Files/Micro-Manager-2.0'), false);
  assert.throws(() => parseArgs(['--tag', 'v1.2.3', '--repo', 'Someone/else']), /unknown option --repo/);
});
await check('a dry run builds and shows the plan, then stops: nothing uploaded, manifest untouched; so does saying no', async () => {
  const r = releaseMachine({ noJar: true }), before = r.manifest();
  const out = await release({ tag: 'v0.2.0', repo: 'HohlbeinLab/webSMLM', dryRun: true, build: true, yes: false, replace: false, verify: true }, r.m.d, { log: r.say });
  assert.equal(out.dryRun, true); assert.equal(r.mvn.length, 1); assert.ok(!r.gh.some(g => g[1] === 'upload')); assert.equal(r.manifest(), before);
  assert.match(r.log.join('\n'), new RegExp(sha(goodJar))); assert.match(r.log.join('\n'), /no release or tag is created/);
  assert.match(r.mvn[0].args.at(-1), /^-Dmm\.install\.dir=".*Micro-Manager-2\.0"$/, 'the install folder has a space, so it is quoted for the shell');
  const no = releaseMachine({}), nb = no.manifest();
  const d = await release({ tag: 'v0.2.0', repo: 'HohlbeinLab/webSMLM', dryRun: false, build: false, yes: false, replace: false, verify: false }, no.m.d, { log: no.say, ask: async () => false });
  assert.equal(d.declined, true); assert.ok(!no.gh.some(g => g[1] === 'upload')); assert.equal(no.manifest(), nb);
});
await check('a full run: build, upload, download the asset back, compare, then pin it in the manifest; the Set up plan then downloads exactly that file', async () => {
  const r = releaseMachine({ noJar: true, fetch: fetcher({ [REL_URL]: resp(200, { chunks: [goodJar] }) }) });
  const out = await release({ tag: 'v0.2.0', repo: 'HohlbeinLab/webSMLM', dryRun: false, build: true, yes: true, replace: false, verify: true }, r.m.d, { log: r.say });
  const up = r.gh.find(g => g[1] === 'upload'); assert.deepEqual(up.slice(0, 4), ['release', 'upload', 'v0.2.0', r.jarPath]); assert.ok(!up.includes('--clobber'));
  assert.equal(r.m.d.fetchImpl.calls[0], REL_URL); assert.match(r.log.join('\n'), /downloads back identical/);
  const m = JSON.parse(r.manifest());
  assert.deepEqual([m.plugin.available, m.plugin.tag, m.plugin.version, m.plugin.url, m.plugin.bytes, m.plugin.sha256], [true, 'v0.2.0', '0.2.0', REL_URL, goodJar.length, sha(goodJar)]);
  assert.ok(m.python.installers.x64.sha256, 'the python block is kept'); assert.equal(out.block.sha256, sha(goodJar));
  rmSync(r.jarPath);                                                                              // a user's machine has no local build: the plan comes from the manifest
  const plan = await planSetup(r.m.d, { ids: ['plugin'] });
  assert.match(formatPlan(plan), new RegExp(sha(goodJar))); assert.match(formatPlan(plan), /Download https:\/\/github\.com\/HohlbeinLab\/webSMLM\/releases\/download\/v0\.2\.0\/webSMLM_Streaming\.jar 0\.2\.0/);
});
await check('--replace replaces with --clobber; an asset that downloads back different, or an upload that fails, leaves the manifest unchanged and says so', async () => {
  const rp = releaseMachine({ assets: [{ name: 'webSMLM_Streaming.jar' }], fetch: fetcher({ [REL_URL]: resp(200, { chunks: [goodJar] }) }) });
  await release({ tag: 'v0.2.0', repo: 'HohlbeinLab/webSMLM', dryRun: false, build: false, yes: true, replace: true, verify: true }, rp.m.d, { log: rp.say });
  assert.ok(rp.gh.find(g => g[1] === 'upload').includes('--clobber'));
  const diff = releaseMachine({ fetch: fetcher({ [REL_URL]: resp(200, { chunks: [Buffer.concat([goodJar.subarray(1), Buffer.from('Z')])] }) }) }), before = diff.manifest();
  await assert.rejects(release({ tag: 'v0.2.0', repo: 'HohlbeinLab/webSMLM', dryRun: false, build: false, yes: true, replace: false, verify: true }, diff.m.d, { log: diff.say }), /downloading it back did not give the same file.*manifest was NOT changed/);
  assert.equal(diff.manifest(), before);
  const fail = releaseMachine({ uploadStatus: 1 }), fb = fail.manifest();
  await assert.rejects(release({ tag: 'v0.2.0', repo: 'HohlbeinLab/webSMLM', dryRun: false, build: false, yes: true, replace: false, verify: false }, fail.m.d), /gh release upload ended with 1/);
  assert.equal(fail.manifest(), fb);
  const mvnBad = releaseMachine({ noJar: true, mvnFails: true });
  await assert.rejects(release({ tag: 'v0.2.0', repo: 'HohlbeinLab/webSMLM', dryRun: false, build: true, yes: true, replace: false, verify: false }, mvnBad.m.d), /mvn package ended with 1: BUILD FAILURE/);
});
await check('the manifest writer keeps the rest, refuses a block that would not load and then leaves the file exactly as it was (no leftover file); helpers read the pom and make the block', () => {
  const mp = put(join(root, 'wm', 'manifest.json'), readFileSync(MANIFEST_PATH, 'utf8')), before = readFileSync(mp, 'utf8');
  assert.throws(() => writeManifestPlugin(mp, { available: true, url: 'http://github.com/x.jar', bytes: 5, sha256: 'a'.repeat(64), hosts: ['github.com'] }), /only https/);
  assert.throws(() => writeManifestPlugin(mp, { available: true, url: 'https://github.com/x.jar', bytes: 5, sha256: 'nope', hosts: ['github.com'] }), /needs sha256 and bytes/);
  assert.equal(readFileSync(mp, 'utf8'), before); assert.ok(!existsSync(mp + '.new'));
  const block = pluginBlock({ buf: goodJar, tag: 'v1.2.3', version: '9.9', builtAgainst: 'Micro-Manager 2.0.3' });
  assert.ok(!('hosts' in block), 'who may serve the file is not the manifest\'s to say');
  assert.throws(() => writeManifestPlugin(mp, { ...block, url: 'https://github.com/A/B/releases/download/v1.2.3/webSMLM_Streaming.jar' }), /release asset of HohlbeinLab\/webSMLM/);
  assert.equal(readFileSync(mp, 'utf8'), before);
  writeManifestPlugin(mp, block);
  const m = loadManifest(mp); assert.equal(m.plugin.url, 'https://github.com/HohlbeinLab/webSMLM/releases/download/v1.2.3/webSMLM_Streaming.jar'); assert.ok(m.python.installers.arm64);
  assert.equal(pomVersion('<artifactId>webSMLM_Streaming</artifactId>\n  <version>0.1.0</version>'), '0.1.0');
  assert.equal(pomVersion(readFileSync(join(dirname(MANIFEST_PATH), 'micromanager_plugin', 'webSMLM_Streaming', 'pom.xml'), 'utf8')) !== null, true);
  assert.deepEqual(parseArgs(['--tag', 'v1.2.3', '--dry-run', '--no-build']), { tag: 'v1.2.3', repo: 'HohlbeinLab/webSMLM', dryRun: true, yes: false, build: false, replace: false, verify: true });
  assert.throws(() => parseArgs(['--tag', 'v1.2.3', '--force']), /unknown option --force/);
});

console.log('Undo');
await check('undo asks first; then uninstalls the Python it installed (its own installer), forgets it, and hands plugin and profile to the chain undo; the large things are named, not deleted', async () => {
  const m = machine({ localJar: goodJar }); await applySetup(m.d, { confirm: always });
  let shown; const declined = await undoSetup(m.d, { confirm: async p => { shown = p; return false; } });
  assert.equal(declined.declined, true); assert.equal(m.calls.uninstallChain, 0); assert.match(shown.lines.join('\n'), /Not removed \(large, yours to delete\)/);
  assert.ok(existsSync(m.pyExe));
  const before = m.calls.spawn.length, out = await undoSetup(m.d, { confirm: always });
  const un = m.calls.spawn[before]; assert.deepEqual(un.args, ['/uninstall', '/quiet']); assert.match(un.cmd, /python-3\.12\.10-amd64\.exe$/);
  assert.equal(out.python, 'uninstalled'); assert.equal(m.calls.uninstallChain, 1);
  assert.ok(!readRecord(m.d).entries.some(e => e.id === 'python')); assert.ok(readRecord(m.d).entries.some(e => e.id === 'kit-env'), 'the rest of the record stays');
  assert.deepEqual(out.problems, []);
});
await check('the record names the installer by its hash; undo runs only that file, from the downloads folder: an edited record, a changed file or a missing checksum runs nothing, keeps the entry and reports a problem', async () => {
  const installed = async () => { const m = machine({ localJar: goodJar }); await applySetup(m.d, { ids: ['python'], confirm: always }); return m; };
  const first = await installed(); assert.equal(readRecord(first.d).entries[0].installerSha256, PSHA);
  const exe = m => join(m.state, 'downloads', 'python-3.12.10-amd64.exe');
  const edit = (m, f) => { const rec = readRecord(m.d); f(rec.entries.find(e => e.id === 'python')); put(join(m.state, 'installed.json'), JSON.stringify(rec)); };
  for (const [name, change, re] of [
    ['a record pointing outside the downloads folder', m => edit(m, e => { e.installer = put(join(m.home, 'evil.exe'), 'evil'); e.installerSha256 = sha('evil'); }), /does not point at the installer Set up downloaded/],
    ['a record pointing at ..', m => edit(m, e => { e.installer = join(m.state, 'downloads', '..', '..', 'evil.exe'); put(e.installer, 'evil'); e.installerSha256 = sha('evil'); }), /does not point at the installer Set up downloaded/],
    ['an installer that is gone', m => rmSync(exe(m)), /the installer is gone/],
    ['an installer that changed', m => writeFileSync(exe(m), 'swapped'), /not the one that was checked/],
    ['no recorded checksum', m => edit(m, e => { delete e.installerSha256; }), /not the one that was checked/]]) {
    const m = await installed(); change(m);
    const before = m.calls.spawn.length, out = await undoSetup(m.d, { confirm: always });
    assert.equal(m.calls.spawn.length, before, `${name}: nothing was run`); assert.match(out.python, re, name);
    assert.equal(out.problems.length, 1, name); assert.match(out.problems[0], /^Python: /, name);
    assert.ok(readRecord(m.d).entries.some(e => e.id === 'python'), `${name}: the entry stays so undo can be tried again`);
    assert.equal(m.calls.uninstallChain, 1, `${name}: the plugin and profile are still taken back`);
  }
  const bad = machine({ localJar: goodJar }); await applySetup(bad.d, { ids: ['python'], confirm: always });
  bad.d._sim = { uninstallChain: async () => { throw new Error('Micro-Manager is open: close it.'); } };
  const out = await undoSetup(bad.d, { confirm: always });
  assert.equal(out.python, 'uninstalled'); assert.deepEqual(out.problems, ['Plugin and profile: Micro-Manager is open: close it.']);
});

console.log('The dashboard (a fake machine behind the Set up routes; nothing is installed)');
{
  let current = machine({ python312: true, localJar: goodJar });
  const dash = await startDashboardServer({ port: 0, open: false, setupDepsFactory: () => current.d });
  const token = /const TOKEN = '([^']+)'/.exec(await (await fetch(`${dash.url}/`)).text())[1];
  const get = (p, withToken = true) => fetch(`${dash.url}${p}`, { headers: withToken ? { 'x-dashboard-token': token } : {} });
  const post = (p, body, withToken = true) => fetch(`${dash.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(withToken ? { 'x-dashboard-token': token } : {}) }, body: JSON.stringify(body) });
  let browser;
  try {
    await check('the plan is served only with the session token; unknown steps are refused; asking for the sample shows what it needs', async () => {
      assert.equal((await get('/api/setup-plan', false)).status, 403);
      assert.equal((await get('/api/setup-plan?ids=nope')).status, 400);
      const r = await get('/api/setup-plan?ids=sample'); assert.equal(r.status, 200);
      const plan = await r.json();
      assert.deepEqual(plan.steps.map(s => s.id), ['kit-env', 'kit-module', 'sample']);
      assert.match(plan.digest, /^[0-9a-f]{16}$/); assert.match(plan.text, /Make the sample movie on this computer/);
      assert.equal(current.calls.spawn.length, 0); assert.equal(current.d.fetchImpl.calls.length, 0);
    });
    await check('Accept is refused without the token, without the plan it was shown, with a stale plan, with an unknown step, and when nothing can be done; nothing runs', async () => {
      assert.equal((await post('/api/setup-apply', { ids: ['sample'], digest: '0123456789abcdef' }, false)).status, 403);
      assert.equal((await post('/api/setup-apply', { ids: ['sample'] })).status, 400);
      assert.equal((await post('/api/setup-apply', { ids: ['sample'], digest: 'zz' })).status, 400);
      assert.equal((await post('/api/setup-apply', { ids: ['nope'], digest: '0123456789abcdef' })).status, 400);
      const stale = await post('/api/setup-apply', { ids: ['sample'], digest: '0123456789abcdef' });
      assert.equal(stale.status, 409); assert.match((await stale.json()).error, /plan changed/);
      put(join(current.venv, 'Scripts', 'python.exe')); put(join(current.repo, 'temp', 'segmodel', 'vendor', 'insiliscope_module.js'), 'm'.repeat(1234)); mkdirSync(current.sampleDir, { recursive: true });
      const empty = await (await get('/api/setup-plan?ids=sample')).json(); assert.equal(empty.steps.length, 0);
      const none = await post('/api/setup-apply', { ids: ['sample'], digest: empty.digest });     // the digest is current, so this is not "plan changed": it is "nothing to do"
      assert.equal(none.status, 409); assert.match((await none.json()).error, /Nothing can be set up/);
      assert.equal((await post('/api/setup-undo', {}, false)).status, 403);
      assert.equal(current.calls.spawn.length, 0);
    });
    await check("requests must come from the dashboard's own address: another Host (DNS rebinding) and a foreign Origin on a POST are refused on every route, even with the token; the page cannot be framed", async () => {
      const port = new URL(dash.url).port;
      const raw = (path, { method = 'GET', headers = {} } = {}) => new Promise((res, rej) => {
        const r = http.request({ host: '127.0.0.1', port, path, method, headers }, x => { let body = ''; x.on('data', c => { body += c; }); x.on('end', () => res({ status: x.statusCode, headers: x.headers, body })); });
        r.on('error', rej); r.end(method === 'POST' ? '{}' : undefined);
      });
      for (const host of ['evil.example', `evil.example:${port}`, 'rebind.example:80', `127.0.0.1.evil.example:${port}`, `127.0.0.1:${Number(port) + 1}`])
        for (const path of ['/', '/api/state', '/api/setup-plan?ids=sample']) assert.equal((await raw(path, { headers: { host, 'x-dashboard-token': token } })).status, 403, `${path} with Host "${host}"`);
      const page = await raw('/', { headers: { host: `127.0.0.1:${port}` } });
      assert.equal(page.status, 200); assert.equal(page.headers['x-frame-options'], 'DENY'); assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
      assert.equal((await raw('/', { headers: { host: `localhost:${port}` } })).status, 200);
      const post = origin => raw('/api/setup-apply', { method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'x-dashboard-token': token, ...(origin === undefined ? {} : { origin }) } });
      for (const bad of ['http://evil.example', 'null', `http://127.0.0.1.evil.example:${port}`, 'https://127.0.0.1:' + port]) assert.equal((await post(bad)).status, 403, `Origin ${bad}`);
      assert.equal((await post(`http://127.0.0.1:${port}`)).status, 400, 'the dashboard\'s own Origin reaches the route (which wants a digest)');
      assert.equal((await post(`http://localhost:${port}`)).status, 400); assert.equal((await post(undefined)).status, 400, 'no Origin (a script, curl) reaches the route');
      assert.equal(current.calls.spawn.length, 0);
    });
    await check('the page: Set up opens a dialog with the plan in words; Cancel sends nothing; Accept sends exactly the plan it showed (ids and digest); a plan that cannot be done cannot be accepted', async () => {
      const { chromium } = createRequire(pathToFileURL(join(dirname(MANIFEST_PATH), 'package.json')))('playwright');
      try { browser = await chromium.launch({ channel: 'chrome', headless: true }); } catch { browser = await chromium.launch({ headless: true }); }
      const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } }), applies = [], plans = [], pageErrors = [];
      page.on('pageerror', e => pageErrors.push(e.message));
      await page.route('**/api/setup-apply', route => { applies.push(JSON.parse(route.request().postData() || '{}')); route.fulfill({ status: 202, contentType: 'application/json', body: '{"ok":true}' }); });
      page.on('request', r => { if (r.url().includes('/api/setup-plan')) plans.push(new URL(r.url()).search); });
      await page.goto(dash.url);
      await page.waitForSelector('#setup-all');
      current = machine({ python312: true, localJar: goodJar });                                  // a fresh machine: kit environment, module, sample and plugin are missing
      await page.click('#setup-all');
      await page.waitForSelector('#setup-dialog[open]');
      const text = await page.locator('#setup-body').innerText();
      assert.match(text, /Make the kit's Python environment/); assert.match(text, /--torch cpu/); assert.match(text, /BSD-3-Clause; test/); assert.match(text, /Nothing is downloaded for this step/); assert.match(text, /Undo:/);
      assert.equal(await page.locator('.mmsetup-step').count(), 4);
      assert.equal(await page.locator('#setup-accept').isEnabled(), true);
      await page.click('#setup-cancel');
      assert.equal(await page.locator('#setup-dialog').evaluate(d => d.open), false); assert.equal(applies.length, 0, 'Cancel sends nothing');
      await page.click('#setup-all'); await page.waitForSelector('#setup-dialog[open]');
      const shown = await (await get('/api/setup-plan')).json();
      await page.click('#setup-accept');
      for (let i = 0; i < 50 && !applies.length; i++) await new Promise(r => setTimeout(r, 100));
      assert.equal(applies.length, 1); assert.equal(applies[0].ids, null); assert.equal(applies[0].digest, shown.digest, 'the digest of the plan that was shown');
      assert.equal(await page.locator('#setup-dialog').evaluate(d => d.open), false);
      // a row's button asks for its own step only
      await page.evaluate(() => {       // one step: the page's live state update would otherwise redraw the list between the row and the click
        state.diagnostics.items.push({ id: 'sample', label: 'Simulated-microscope sample movie', ok: false, optional: true, fix: 'sample', detail: 'missing: test' });
        renderDiagnostics(); document.querySelector('[data-fix="sample"]').click();
      });
      await page.waitForSelector('#setup-dialog[open]');
      assert.ok(plans.some(s => s === '?ids=sample'), `asked for ${JSON.stringify(plans)}`);
      await page.click('#setup-cancel');
      // only blocked steps left: the plan is shown, with the reason, and Accept is disabled
      current = machine({ python312: true, mm: false });
      put(join(current.venv, 'Scripts', 'python.exe')); put(join(current.repo, 'temp', 'segmodel', 'vendor', 'insiliscope_module.js'), 'm'.repeat(1234)); mkdirSync(current.sampleDir, { recursive: true });
      await page.click('#setup-all'); await page.waitForSelector('#setup-dialog[open]');
      assert.match(await page.locator('#setup-body').innerText(), /cannot be done now[\s\S]*Micro-Manager 2\.x was not found/);
      assert.equal(await page.locator('#setup-accept').isEnabled(), false);
      assert.deepEqual(pageErrors, [], 'the page raised no script error (a button looked up before it exists stops the whole page script)');
    });
  } finally { if (browser) await browser.close(); await dash.close(); }
}

if (failed) { console.log(`\n${failed} FAILED, ${passed} passed.`); process.exit(1); }
console.log(`\n${passed} checks passed.`);
