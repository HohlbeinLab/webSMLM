// Set up what the simulated microscope needs on a user's machine, after asking: Python 3.12 (user-level, from python.org, pinned), the kit's Python
// environment, the inSiliScope module the movie generator uses, the sample movie (made HERE: movies are never downloaded or bundled) and the
// streaming plugin jar (a local build, or a release asset pinned in tools/setup-manifest.json), which is handed to ensureJar() of
// sim-microscope-run.mjs so there is one record and one undo.
//
//   planSetup(deps, {ids})  -> {steps, digest}: what is still missing, each step in plain words (what, from where, size, sha256, where it goes, undo)
//   applySetup(deps, {ids, confirm, log, digest})   asks (confirm(plan)) BEFORE anything is written, then does the steps and says what it did
//   undoSetup(deps, {confirm, log})                 takes back what this put outside the repo (Python, plugin jar, profile)
//   setupStatus(deps)       -> Diagnostics rows
// Everything outside world goes through `deps` (fetch, run, spawnLong, fs paths), so tests need no network and install nothing.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { REPO, PLUGIN_DIR, findInstall, hasPlanBridge, listMmProcesses, realDeps, zipEntries } from './mm-real.mjs';

export const MANIFEST_PATH = join(REPO, 'tools', 'setup-manifest.json');
export class SetupError extends Error {}

// --- the outside world ---------------------------------------------------------------------------------------------------------------------
export function defaultStateDir(env, platform) {
  const base = platform === 'win32' ? (env.LOCALAPPDATA || join(env.USERPROFILE || '', 'AppData', 'Local')) : (env.XDG_DATA_HOME || join(env.HOME || '', '.local', 'share'));
  return join(base, 'webSMLM', 'setup');
}
// spawnLong(cmd, args, {cwd, env, log}) -> Promise<{status}>; every output line goes to log. Never rejects.
export function spawnLong(cmd, args, { cwd, env, log = () => {} } = {}) {
  return new Promise(res => {
    let c;
    try { c = spawn(cmd, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return res({ status: -1, error: e.message }); }
    let rest = '';
    const feed = d => { rest += d; const parts = rest.split(/\r?\n|\r/); rest = parts.pop(); for (const l of parts) if (l.trim()) log('  ' + l); };
    c.stdout.on('data', feed); c.stderr.on('data', feed);
    c.on('error', e => res({ status: -1, error: e.message }));
    c.on('close', code => { if (rest.trim()) log('  ' + rest); res({ status: code ?? -1 }); });
  });
}
export function setupDeps(over = {}) {
  const d = { ...realDeps(), arch: process.arch, repo: REPO, manifestPath: MANIFEST_PATH, fetchImpl: (...a) => fetch(...a), spawnLong, now: () => new Date(), ...over };
  d.stateDir = over.stateDir || defaultStateDir(d.env, d.platform);
  return d;
}

// --- the manifest and the secure download --------------------------------------------------------------------------------------------------
const HEX64 = /^[0-9a-f]{64}$/;
// Who is trusted lives here, in code that is reviewed, and not in the manifest: the manifest can change a hash or a version, never widen the hosts, the signer or the repository.
export const RELEASE_REPO = 'HohlbeinLab/webSMLM';
export const TRUST = {
  pythonHosts: ['www.python.org'],
  pythonSigner: 'Python Software Foundation',
  pluginHosts: ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
  pluginUrlPrefix: `https://github.com/${RELEASE_REPO}/releases/download/`,
};
// The file name of a download address, which becomes a file name on disk: plain characters only, never a path.
export function safeFileName(urlStr, what, ext) {
  let n;
  try { n = decodeURIComponent(new URL(urlStr).pathname.split('/').pop()); } catch { n = ''; }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n) || !n.toLowerCase().endsWith(ext)) throw new SetupError(`${what}: "${n}" is not a plain ${ext} file name`);
  return n;
}
export function loadManifest(path = MANIFEST_PATH) {
  const m = JSON.parse(readFileSync(path, 'utf8'));
  if (m.schema !== 1) throw new SetupError(`${path}: unknown schema ${m.schema}`);
  const entry = (what, e, hosts, ext) => {
    if (!e || !HEX64.test(e.sha256 || '') || !Number.isInteger(e.bytes) || e.bytes <= 0) throw new SetupError(`${path}: ${what} needs sha256 and bytes`);
    assertAllowed(e.url, hosts, `${path}: ${what}`);
    safeFileName(e.url, `${path}: ${what}`, ext);
  };
  for (const [arch, e] of Object.entries((m.python || {}).installers || {})) entry(`python ${arch}`, e, TRUST.pythonHosts, '.exe');
  if (m.plugin?.bundled) {
    const p = m.plugin;
    if (p.available || p.url || !/^\d+\.\d+\.\d+$/.test(p.version) || !HEX64.test(p.sha256) || !Number.isSafeInteger(p.bytes) || p.bytes <= 0)
      throw new SetupError(`${path}: the bundled plugin needs a version, sha256 and bytes, without a release URL`);
  }
  if (m.plugin && m.plugin.available) {
    entry('plugin', m.plugin, TRUST.pluginHosts, '.jar');
    if (!String(m.plugin.url).startsWith(TRUST.pluginUrlPrefix)) throw new SetupError(`${path}: plugin: the address must be a release asset of ${RELEASE_REPO} (${TRUST.pluginUrlPrefix}...)`);
  }
  return m;
}
// https only, no credentials, the standard port, a host from the list.
export function assertAllowed(urlStr, hosts, what = 'the download') {
  let u;
  try { u = new URL(urlStr); } catch { throw new SetupError(`${what}: ${urlStr} is not an address`); }
  if (u.protocol !== 'https:') throw new SetupError(`${what}: ${u.protocol}//${u.hostname} is refused: only https is allowed`);
  if (u.username || u.password) throw new SetupError(`${what}: an address with a user name or password is refused`);
  if (u.port && u.port !== '443') throw new SetupError(`${what}: port ${u.port} is refused`);
  if (!hosts.includes(u.hostname.toLowerCase())) throw new SetupError(`${what}: ${u.hostname} is not an allowed download host (${hosts.join(', ')})`);
}
export function hashFile(path) {
  return new Promise((res, rej) => { const h = createHash('sha256'); createReadStream(path).on('data', c => h.update(c)).on('error', rej).on('end', () => res(h.digest('hex'))); });
}
const mb = n => `${(n / 1048576).toFixed(1)} MB`;
// Downloads url to dest only if it is exactly what the manifest says (host list at every redirect, size, sha256); a file that does not match is removed.
export async function secureDownload({ url, sha256, bytes, dest, hosts, fetchImpl, log = () => {}, maxRedirects = 5, idleMs = 60000 }) {
  mkdirSync(dirname(dest), { recursive: true });
  const part = dest + '.part';
  rmSync(part, { force: true });
  if (existsSync(dest)) {
    if (statSync(dest).size === bytes && await hashFile(dest) === sha256) { log(`already downloaded and verified: ${dest}`); return { path: dest, bytes, sha256, reused: true }; }
    rmSync(dest, { force: true });
  }
  let current = url, res;
  const ac = new AbortController();
  for (let hop = 0; ; hop++) {
    assertAllowed(current, hosts, hop ? `redirect ${hop}` : 'the download');
    res = await fetchImpl(current, { redirect: 'manual', signal: ac.signal });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new SetupError(`${current} answered ${res.status} without a place to go`);
      if (hop >= maxRedirects) throw new SetupError(`more than ${maxRedirects} redirects from ${url}`);
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch { /* gone */ }
      current = new URL(loc, current).href; continue;
    }
    if (!res.ok) throw new SetupError(`${new URL(current).hostname} answered ${res.status} for the file`);
    break;
  }
  const len = res.headers.get('content-length');
  if (len !== null && len !== undefined && Number(len) !== bytes) throw new SetupError(`the server says the file is ${len} bytes, the manifest says ${bytes}: refused`);
  const out = createWriteStream(part), h = createHash('sha256');
  let got = 0, next = 0.1, outErr = null;
  out.on('error', e => { outErr = e; });
  const closeOut = () => new Promise(r => { if (out.closed) return r(); out.once('close', r); if (!out.destroyed) out.destroy(); });   // Windows will not delete a file that is still open
  const fail = async e => { await closeOut(); rmSync(part, { force: true }); throw e; };
  const drained = () => new Promise(r => { const done = () => { out.off('drain', done); out.off('error', done); out.off('close', done); r(); }; out.on('drain', done); out.on('error', done); out.on('close', done); });   // a failed write never drains
  const it = res.body[Symbol.asyncIterator]();
  const pull = () => new Promise((resolve, reject) => {      // one chunk, or a stop when the server goes quiet
    const t = setTimeout(() => { ac.abort(); reject(new SetupError(`no data for ${idleMs / 1000} s from ${new URL(current).hostname}: the download was stopped and removed`)); }, idleMs);
    it.next().then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
  try {
    for (;;) {
      const { value: chunk, done } = await pull();
      if (done) break;
      got += chunk.length;
      if (got > bytes) { ac.abort(); await fail(new SetupError(`the server sent more than the ${bytes} bytes the manifest allows: stopped and removed`)); }
      if (outErr) await fail(outErr);
      h.update(chunk);
      if (!out.write(chunk)) { await drained(); if (outErr) await fail(outErr); }
      if (got / bytes >= next) { log(`  downloaded ${Math.round(100 * got / bytes)}% of ${mb(bytes)}`); next += 0.1; }
    }
    await new Promise((r, j) => out.end(e => e ? j(e) : r()));
    if (outErr) await fail(outErr);
  } catch (e) { await fail(e); }                    // fail() closes the file, removes the .part and rethrows e (also a stop of ours)
  const digest = h.digest('hex');
  if (got !== bytes) { rmSync(part, { force: true }); throw new SetupError(`the download is ${got} bytes, the manifest says ${bytes}: removed`); }
  if (digest !== sha256) { rmSync(part, { force: true }); throw new SetupError(`sha256 of the download is ${digest}, the manifest requires ${sha256}: refused and removed`); }
  renameSync(part, dest);
  return { path: dest, bytes, sha256: digest };
}

// The Windows code signature of a file (Authenticode, through PowerShell): ok only when it is valid AND the signer is the one we expect. Fails closed: no answer is not ok.
// A certificate subject ("CN=..., O=...") as [[type, value], ...]: a value may be in double quotes ("" is a quote) and then may hold commas.
export function parseDn(s) {
  const out = []; let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === ',') i++;
    const eq = s.indexOf('=', i);
    if (eq < 0) break;
    const type = s.slice(i, eq).trim().toUpperCase(); let val = ''; i = eq + 1;
    if (s[i] === '"') {
      for (i++; i < s.length; i++) { if (s[i] === '"') { if (s[i + 1] === '"') { val += '"'; i++; } else { i++; break; } } else val += s[i]; }
      while (i < s.length && s[i] !== ',') i++;
    } else {
      for (; i < s.length && s[i] !== ','; i++) { if (s[i] === '\\' && i + 1 < s.length) i++; val += s[i]; }
      val = val.trim();
    }
    out.push([type, val]);
  }
  return out;
}
export async function verifySignature(d, file, signer) {
  // The script travels encoded, so no quoting of the path (an apostrophe, a space) can change what PowerShell runs.
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; [string]$s.Status + '|' + [string]$s.SignerCertificate.Subject`;
  const r = await d.run('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeout: 60000 });
  const line = r.stdout.trim().split(/\r?\n/).pop() || '', bar = line.indexOf('|');
  const status = bar < 0 ? line : line.slice(0, bar), subject = bar < 0 ? '' : line.slice(bar + 1);
  return { ok: status === 'Valid' && parseDn(subject).some(([t, v]) => t === 'O' && v === signer), status, subject };   // the organisation field itself, not a name that merely contains it
}
// A jar is a zip that holds the plugin's classes and nothing that would write outside its own folder. -> {ok, reason}
export function checkJar(buf, { requirePlan = false } = {}) {
  let ents;
  try { ents = zipEntries(buf); } catch (e) { return { ok: false, reason: `not a readable zip (${e.message})` }; }
  if (!ents || !ents.length) return { ok: false, reason: 'the archive is empty' };
  for (const { name } of ents) if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..')) return { ok: false, reason: `an entry would write outside the archive: ${name}` };
  for (const p of ['org/kjamartens/websmlm/streaming/', 'org/kjamartens/websmlm/sim/']) if (!ents.some(e => e.name.startsWith(p) && e.name.endsWith('.class'))) return { ok: false, reason: `the plugin classes ${p}... are missing: this is not the webSMLM streaming plugin` };
  if (requirePlan && !hasPlanBridge(ents)) return { ok: false, reason: 'the plugin lacks ChatGPT support' };
  return { ok: true };
}

// --- the record of what this put on the machine --------------------------------------------------------------------------------------------
const recordPath = d => join(d.stateDir, 'installed.json');
// No file = nothing recorded yet. A file that cannot be read or is not a record is an error that says so: carrying on with an empty one would overwrite what it holds.
export function readRecord(d) {
  let text;
  try { text = readFileSync(recordPath(d), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { schema: 1, entries: [] }; throw new SetupError(`cannot read ${recordPath(d)} (${e.message})`); }
  let rec;
  try { rec = JSON.parse(text); } catch { throw new SetupError(`${recordPath(d)} is not valid JSON: fix it or move it away (it says what Set up installed, so undo needs it)`); }
  if (!rec || rec.schema !== 1 || !Array.isArray(rec.entries) || rec.entries.some(e => !e || typeof e.id !== 'string')) throw new SetupError(`${recordPath(d)} is not a Set up record: fix it or move it away (it says what Set up installed, so undo needs it)`);
  return rec;
}
function writeRecord(d, rec) { mkdirSync(d.stateDir, { recursive: true }); const tmp = recordPath(d) + '.new'; writeFileSync(tmp, JSON.stringify(rec, null, 2)); renameSync(tmp, recordPath(d)); }
const inside = (parent, child) => { const r = relative(resolve(parent), resolve(child)); return !!r && !r.startsWith('..') && !isAbsolute(r); };
const downloadsDir = d => join(d.stateDir, 'downloads');
const pythonDir = d => join(dirname(d.stateDir), 'python312');

// --- Python 3.12 and the kit ---------------------------------------------------------------------------------------------------------------
export async function findPython312(d) {
  const rec = readRecord(d).entries.find(e => e.id === 'python');
  const cands = [];
  if (rec && typeof rec.python === 'string' && inside(pythonDir(d), rec.python) && d.exists(rec.python)) cands.push([rec.python, []]);   // only a file in the folder Set up installed into
  if (d.env.WEBSMLM_PYTHON) cands.push([d.env.WEBSMLM_PYTHON, []]);
  cands.push(['python', []], ['python3', []]);
  if (d.platform === 'win32') cands.push(['py', ['-3.12']]);
  // As the kit finds one (env.py): python3.12 on the PATH (a bare name with a dot cannot be started on Windows, so it is resolved first), then uv's.
  const where = await d.run(d.platform === 'win32' ? 'where' : 'which', ['python3.12']);
  if (where.status === 0) { const p = where.stdout.split(/\r?\n/).find(l => l.trim()); if (p) cands.push([p.trim(), []]); }
  const uv = await d.run('uv', ['python', 'find', '--system', '3.12']);
  if (uv.status === 0 && uv.stdout.trim()) cands.push([uv.stdout.trim().split(/\r?\n/)[0], []]);
  for (const [cmd, pre] of cands) {
    const r = await d.run(cmd, [...pre, '-c', 'import sys; print(sys.version_info[0], sys.version_info[1]); print(sys.executable)']);
    const m = r.status === 0 && /^3 12\s*\r?\n(.+)/.exec(r.stdout.trim());
    if (m) return { path: m[1].trim(), version: '3.12', via: [cmd, ...pre].join(' ') };
  }
  return null;
}
const exeDir = d => (d.platform === 'win32' ? 'Scripts' : 'bin'), exeName = d => (d.platform === 'win32' ? 'python.exe' : 'python');
const venvDir = d => d.env.WEBSMLM_SEGMODEL_VENV || join(dirname(dirname(d.stateDir)), 'webSMLM', 'segmodel', 'venv-train');
const venvPython = d => join(venvDir(d), exeDir(d), exeName(d));
const kitCli = d => join(d.repo, 'tools', 'segmodel', 'segmodel.py');
const vendorModule = d => join(d.repo, 'temp', 'segmodel', 'vendor', 'insiliscope_module.js');
const sha256Sync = p => createHash('sha256').update(readFileSync(p)).digest('hex');
// The simulator and Set up must select the same JAR. A leftover target/ build must
// never silently replace the checked package just installed by the dashboard.
export function localPlugin(d = setupDeps(), plugin = loadManifest(d.manifestPath).plugin) {
  const dir = join(d.repo, PLUGIN_DIR), name = 'webSMLM_Streaming.jar';
  const packaged = join(dir, 'dist', name);
  if (plugin?.bundled && d.exists(packaged)) {
    const { bytes, sha256: sha } = plugin;
    if (statSync(packaged).size !== bytes || sha256Sync(packaged) !== sha)
      throw new SetupError(`The packaged plugin failed verification: ${packaged}. Restore the matching webSMLM package and try again.`);
    return { kind: 'bundled', path: packaged, sha, bytes };
  }
  const versioned = plugin?.bundled && join(dir, 'target', plugin.version, name);
  const path = versioned && d.exists(versioned) ? versioned : join(dir, 'target', name);
  if (!d.exists(path)) return null;
  if (plugin?.bundled) {
    const check = checkJar(readFileSync(path), { requirePlan: true });
    if (!check.ok) throw new SetupError(`The local build failed verification: ${check.reason}. Restore the packaged plugin or rebuild it from current source.`);
  }
  return { kind: 'local', path, sha: sha256Sync(path), bytes: statSync(path).size };
}
const kitEnv = d => ({ ...d.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' });
// The kit's own record of a source (datasets.toml): url, size, sha256, licence.
export function kitSource(tomlText, name) {
  const i = tomlText.indexOf(`name = "${name}"`);
  if (i < 0) return null;
  const end = tomlText.indexOf('[[source]]', i), block = tomlText.slice(i, end < 0 ? tomlText.length : end);
  const get = k => (new RegExp(`^${k} = "?([^"\\r\\n]+)"?`, 'm').exec(block) || [])[1];
  return { url: get('url'), sha256: get('sha256'), size: Number(get('size_bytes')) || null, licence: get('licence'), licenceUrl: get('licence_url') };
}
async function lazy(d, key, load) { return d[key] || (d[key] = await load()); }
const findSampleDefault = async d => (await lazy(d, '_sim', () => import('./sim-microscope-run.mjs'))).findSample();
const archKey = d => (d.arch === 'arm64' ? 'arm64' : 'x64');
const pyLabel = ctx => (ctx.python ? ctx.python.path : 'the Python 3.12 installed in the first step');   // which interpreter runs the kit, said in the plan

async function mmClosed(d) {
  let procs;
  try { procs = await (d.listMmProcesses || listMmProcesses)(d); }
  catch (e) { if (e.code === 'MM_PROCESS_LIST_UNKNOWN') throw new SetupError(`I cannot tell whether Micro-Manager is open (${e.message}). Close it (File > Exit) and try again. Nothing was changed.`); throw e; }
  if (procs.length) throw new SetupError('Micro-Manager is open: close it (File > Exit) and press Set up again. I never close it myself. Nothing was changed.');
}

// --- the steps -----------------------------------------------------------------------------------------------------------------------------
// check(ctx) -> {needed, blocked?, reason?, detail?}; describe(ctx) -> {lines, download?, undo}; apply(ctx, log) -> {summary, ...record}
const STEPS = [
  {
    id: 'python', title: 'Install Python 3.12 for your user', label: 'Python 3.12 (for the sample movie)',
    async check(ctx) {
      ctx.python = await findPython312(ctx.d);
      if (ctx.python) return { needed: false, detail: `${ctx.python.path} (${ctx.python.via})` };
      if (ctx.d.platform !== 'win32') return { needed: true, blocked: true, reason: 'install Python 3.12 with your package manager (or uv python install 3.12); the automatic install is for Windows only' };
      if (!ctx.manifest.python.installers[archKey(ctx.d)]) return { needed: true, blocked: true, reason: `there is no pinned Python installer for ${ctx.d.arch}` };
      return { needed: true, reason: 'Python 3.12 was not found' };
    },
    describe(ctx) {
      const p = ctx.manifest.python, inst = p.installers[archKey(ctx.d)], dir = pythonDir(ctx.d);
      return {
        lines: [
          `Install Python ${p.version} for your user only: no administrator rights, your PATH and file associations are not changed.`,
          `Download: ${inst.url} (${mb(inst.bytes)}). Required sha256: ${inst.sha256}.`,
          `The installer's Windows code signature must also be valid and name "${TRUST.pythonSigner}"; otherwise nothing is run.`,
          `It goes into ${dir}. webSMLM's setup and scripts use this copy.`,
        ],
        download: { url: inst.url, bytes: inst.bytes, sha256: inst.sha256 },
        undo: "npm --prefix tools run setup:mm -- undo runs the installer's own uninstall.",
      };
    },
    async apply(ctx, log) {
      const d = ctx.d, p = ctx.manifest.python, inst = p.installers[archKey(d)], dir = pythonDir(d);
      const exe = join(downloadsDir(d), safeFileName(inst.url, 'the Python installer', '.exe'));
      await secureDownload({ ...inst, dest: exe, hosts: TRUST.pythonHosts, fetchImpl: d.fetchImpl, log });
      log("  checking the installer's code signature ...");
      const sig = await verifySignature(d, exe, TRUST.pythonSigner);
      if (!sig.ok) { rmSync(exe, { force: true }); throw new SetupError(`the installer's code signature is not valid or not from ${TRUST.pythonSigner} (${sig.status || 'no answer'}): it was not run and was removed`); }
      log(`  signature valid: ${sig.subject.split(',')[0]}`);
      if (await hashFile(exe) !== inst.sha256) { rmSync(exe, { force: true }); throw new SetupError('the installer file changed after it was checked: it was not run and was removed'); }   // the file that was checked is the file that runs
      log(`  installing into ${dir} (about a minute) ...`);
      const r = await d.spawnLong(exe, ['/quiet', 'InstallAllUsers=0', 'PrependPath=0', 'Include_launcher=0', 'InstallLauncherAllUsers=0', 'Include_test=0', 'Include_doc=0', 'Shortcuts=0', 'AssociateFiles=0', `TargetDir=${dir}`], { log });
      const py = join(dir, 'python.exe'), v = await d.run(py, ['--version']);
      if (r.status !== 0 || v.status !== 0 || !/Python 3\.12\./.test(v.stdout)) throw new SetupError(`the Python installer ended with code ${r.status} and ${py} does not start as Python 3.12: nothing else was changed`);
      ctx.python = { path: py, version: '3.12', via: 'installed by Set up' };
      return { summary: `${v.stdout.trim()} installed in ${dir}`, python: py, dir, installer: exe, installerSha256: inst.sha256 };
    },
  },
  {
    id: 'kit-env', title: "Make the kit's Python environment", label: 'Kit environment (PyTorch, NumPy, SciPy)',
    async check(ctx) { const v = venvPython(ctx.d); return ctx.d.exists(v) ? { needed: false, detail: v } : { needed: true, reason: "the kit's environment does not exist" }; },
    describe(ctx) {
      return {
        lines: [
          `Make the kit's Python environment with: ${pyLabel(ctx)} tools/segmodel/segmodel.py setup --torch cpu.`,
          'It downloads packages from PyPI through the kit (the default PyTorch build alone is about 2.5 GB; the CPU build used here is smaller and is enough to make the sample movie), needs 20 GB of free disk space and takes some minutes.',
          `It goes into ${venvDir(ctx.d)}. Training on a graphics card later needs "setup --recreate".`,
        ],
        undo: `delete the folder ${venvDir(ctx.d)} (not deleted automatically: it is large).`,
      };
    },
    async apply(ctx, log) {
      const d = ctx.d, py = ctx.python && ctx.python.path;
      if (!py) throw new SetupError('there is no Python 3.12 to start the kit with');
      const r = await d.spawnLong(py, [kitCli(d), 'setup', '--torch', 'cpu'], { cwd: d.repo, env: kitEnv(d), log });
      if (r.status !== 0 || !d.exists(venvPython(d))) throw new SetupError(`the kit's setup ended with code ${r.status}; read its last lines above (tools/segmodel/README.md lists the usual causes)`);
      return { summary: `kit environment ready at ${venvDir(d)}` };
    },
  },
  {
    id: 'kit-module', title: 'Fetch the inSiliScope module', label: 'inSiliScope module (movie generator)',
    async check(ctx) {
      const f = vendorModule(ctx.d), src = kitSource(readFileSync(join(ctx.d.repo, 'tools', 'segmodel', 'datasets.toml'), 'utf8'), 'insiliscope-viewer-module');
      ctx.module = src;
      return ctx.d.exists(f) && (!src || !src.size || statSync(f).size === src.size) ? { needed: false, detail: f } : { needed: true, reason: 'the module is not downloaded' };
    },
    describe(ctx) {
      const s = ctx.module || {};
      return {
        lines: [
          `Fetch the inSiliScope viewer module the movie generator uses${s.size ? ` (${mb(s.size)})` : ''} from ${s.url ? new URL(s.url).hostname : 'GitHub'}; the kit checks it against sha256 ${s.sha256 || '(its own record)'} and refuses a different file.`,
          `Saying yes accepts its licence: ${s.licence || 'see the kit'} (${s.licenceUrl || 'tools/segmodel/datasets.toml'}).`,
          `It goes into ${vendorModule(ctx.d)} in this repository; the kit is started with ${pyLabel(ctx)}.`,
        ],
        download: s.url ? { url: s.url, bytes: s.size, sha256: s.sha256 } : null,
        undo: `delete ${vendorModule(ctx.d)}.`,
      };
    },
    async apply(ctx, log) {
      const d = ctx.d, py = ctx.python && ctx.python.path;
      if (!py) throw new SetupError('there is no Python 3.12 to start the kit with');
      const r = await d.spawnLong(py, [kitCli(d), 'download', '--only', 'insiliscope-viewer-module', '--accept-licences'], { cwd: d.repo, env: kitEnv(d), log });
      if (r.status !== 0 || !d.exists(vendorModule(d))) throw new SetupError(`the kit's download ended with code ${r.status}; read its last lines above`);
      return { summary: `module saved in ${vendorModule(d)}` };
    },
  },
  {
    id: 'sample', title: 'Make the sample movie on this computer', label: 'Simulated-microscope sample movie',
    async check(ctx) { const s = await (ctx.d.findSample || findSampleDefault)(ctx.d); return s ? { needed: false, detail: s } : { needed: true, reason: 'no sample movie larger than the sensor was made yet' }; },
    describe(ctx) {
      return {
        lines: [
          `Make the simulated microscope's sample here, with the kit (started with ${pyLabel(ctx)}): 150 frames of growing and dividing rod cells, seed 424242, a field of 1280 px.`,
          'Nothing is downloaded for this step: it is computed on this computer, as the first time anyone runs it. It takes about 20 minutes (more on a slow computer) and about 2.4 GB of disk space under temp/segmodel/data/timelapse/.',
        ],
        undo: 'delete the folder under temp/segmodel/data/timelapse/ (not deleted automatically: it is large).',
      };
    },
    async apply(ctx, log) {
      const d = ctx.d, py = ctx.python && ctx.python.path;
      if (!py) throw new SetupError('there is no Python 3.12 to start the kit with');
      const before = process.env.WEBSMLM_PYTHON;
      process.env.WEBSMLM_PYTHON = py;
      try {
        const ensure = d.ensureSample || (await lazy(d, '_sim', () => import('./sim-microscope-run.mjs'))).ensureSample;
        const dir = await ensure({ log: l => log('  ' + l) });
        return { summary: `sample movie ready: ${dir}` };
      } finally { if (before === undefined) delete process.env.WEBSMLM_PYTHON; else process.env.WEBSMLM_PYTHON = before; }
    },
  },
  {
    id: 'plugin', title: 'Install the streaming plugin into Micro-Manager', label: 'Streaming plugin in Micro-Manager',
    async check(ctx) {
      const d = ctx.d, install = findInstall(d);
      if (!install) return { needed: true, blocked: true, reason: 'Micro-Manager 2.x was not found: install it from micro-manager.org (or set WEBSMLM_MM_DIR to its folder), then set up again' };
      ctx.install = install;
      const rel = ctx.manifest.plugin;
      const cand = localPlugin(d, rel) || (rel?.available ? { kind: 'release', sha: rel.sha256, bytes: rel.bytes } : null);
      if (!cand && rel?.bundled) return { needed: true, blocked: true, reason: 'Missing webSMLM Streaming ' + rel.version + '. Restore the plugin from the project’s dist folder.' };
      if (!cand) return { needed: true, blocked: true, reason: 'there is no plugin to install yet: no release asset is published and none is built here (build it with a JDK 11+ and Maven, see the plugin README, or wait for a release)' };
      ctx.cand = cand;
      ctx.dst = join(install.mmplugins, 'webSMLM_Streaming.jar');
      const have = d.exists(ctx.dst) ? sha256Sync(ctx.dst) : null;
      return have === cand.sha ? { needed: false, detail: `${ctx.dst} is up to date` } : { needed: true, reason: have ? 'the installed plugin differs' : 'the plugin is not installed' };
    },
    describe(ctx) {
      const c = ctx.cand, rel = ctx.manifest.plugin, replaces = ctx.d.exists(ctx.dst);
      return {
        lines: [
          c.kind === 'bundled'
            ? `Install webSMLM Streaming ${rel.version} with ChatGPT support from ${c.path} (${c.bytes} bytes, verified sha256 ${c.sha}) in ${ctx.install.mmplugins}. No download or build required.`
            : c.kind === 'local'
              ? `Copy the plugin you built (${c.path}, ${c.bytes} bytes, sha256 ${c.sha}) into Micro-Manager's plugin folder ${ctx.install.mmplugins}. It is a file of your own build, so nothing pins it: check that you built it.`
              : `Download ${rel.url} ${rel.version || ''} (${mb(rel.bytes)}); required sha256 ${rel.sha256}; its contents are checked (the plugin classes are there); then copy it into ${ctx.install.mmplugins}.`,
          replaces ? 'It replaces the plugin jar there now; the first time, a copy of that one is kept and undo puts it back.' : 'There is no plugin jar there now.',
          "When the simulation starts it also adds the webSMLM-simulation profile to Micro-Manager's user profiles (a copy of Index.json is kept first); the same undo takes it back.",
          'Micro-Manager must be closed (I never close it). It takes effect the next time Micro-Manager starts. If Windows refuses to write to that folder, I say so and change nothing.',
        ],
        download: c.kind === 'release' ? { url: rel.url, bytes: rel.bytes, sha256: rel.sha256 } : null,
        needsMmClosed: true,
        undo: 'npm --prefix tools run live:microscope:uninstall restores the jar that was there before.',
      };
    },
    preflight: ctx => mmClosed(ctx.d),       // before anything is made: a 20-minute sample first and "Micro-Manager is open" after would waste the wait
    async apply(ctx, log) {
      const d = ctx.d;
      await mmClosed(d);
      let jar = ctx.cand.path;
      if (!jar) {
        const rel = ctx.manifest.plugin;
        jar = join(downloadsDir(d), safeFileName(rel.url, 'the plugin', '.jar'));
        await secureDownload({ url: rel.url, bytes: rel.bytes, sha256: rel.sha256, dest: jar, hosts: TRUST.pluginHosts, fetchImpl: d.fetchImpl, log });
      }
      const buf = readFileSync(jar);
      if (createHash('sha256').update(buf).digest('hex') !== ctx.cand.sha) throw new SetupError('the jar changed after the plan was made: look at the plan again');
      const chk = checkJar(buf, { requirePlan: ctx.manifest.plugin?.bundled });
      if (!chk.ok) throw new SetupError(`the plugin jar failed its check and was not installed: ${chk.reason}`);
      log('  the jar passed its check');
      const ensure = d.ensureJar || (async (install, p) => { const sim = await lazy(d, '_sim', () => import('./sim-microscope-run.mjs')), ch = await lazy(d, '_chain', () => import('./sim-mm-chain.mjs')); return sim.ensureJar(install, p, undefined, ch.MICROSCOPE_ROOT); });
      const r = await ensure(ctx.install, jar);
      return { summary: r === 'same' ? `${ctx.dst} is already this plugin` : `plugin copied to ${ctx.dst}; it loads the next time Micro-Manager starts` };
    },
  },
];
const BY_ID = Object.fromEntries(STEPS.map(s => [s.id, s]));
export const STEP_IDS = STEPS.map(s => s.id);
const DEPENDS = { 'kit-env': ['python'], 'kit-module': ['kit-env'], sample: ['kit-module'] };
function expand(ids) {
  const want = new Set();
  const add = id => { if (!BY_ID[id]) throw new SetupError(`unknown setup step "${id}" (known: ${STEP_IDS.join(', ')})`); (DEPENDS[id] || []).forEach(add); want.add(id); };
  (ids && ids.length ? ids : STEP_IDS).forEach(add);
  return STEP_IDS.filter(id => want.has(id));
}

/// --- plan, apply, undo ---------------------------------------------------------------------------------------------------------------------
// The plan and the context its checks filled (python, install, candidates), from one pass: what apply runs is exactly what was checked.
async function buildPlan(d, ids) {
  const ctx = { d, manifest: loadManifest(d.manifestPath) }, steps = [], blockedIds = new Set();
  for (const id of expand(ids)) {
    const s = BY_ID[id], st = await s.check(ctx);
    if (!st.needed) continue;
    const dep = (DEPENDS[id] || []).find(x => blockedIds.has(x));
    if (dep || st.blocked) {                      // a step that needs a blocked one is blocked too (it would otherwise be offered and then fail)
      blockedIds.add(id);
      steps.push({ id, title: s.title, blocked: true, reason: dep ? `it needs "${BY_ID[dep].title}" first, which cannot be done now` : st.reason, lines: [], undo: null });
    } else steps.push({ id, title: s.title, blocked: false, reason: st.reason, ...s.describe(ctx) });
  }
  const digest = createHash('sha256').update(JSON.stringify(steps.map(s => [s.id, s.blocked, s.lines, s.download || null]))).digest('hex').slice(0, 16);
  return { plan: { steps, digest }, ctx };
}
export async function planSetup(d, { ids = null } = {}) { return (await buildPlan(d, ids)).plan; }
export function formatPlan(plan) {
  if (!plan.steps.length) return 'Nothing is missing: everything the simulated microscope needs is in place.';
  const out = [];
  plan.steps.forEach((s, i) => {
    out.push(`${i + 1}. ${s.title}${s.blocked ? '  (cannot be done now)' : ''}`);
    if (s.blocked) out.push(`   ${s.reason}`); else for (const l of s.lines) out.push(`   - ${l}`);
    if (!s.blocked && s.undo) out.push(`   Undo: ${s.undo}`);
  });
  return out.join('\n');
}
export async function applySetup(d, { ids = null, confirm, log = () => {}, digest = null } = {}) {
  const { plan } = await buildPlan(d, ids);
  if (digest && plan.digest !== digest) throw new SetupError('The plan changed since you looked at it (something was installed or removed meanwhile). Look at it again.');
  const todo = plan.steps.filter(s => !s.blocked), blocked = plan.steps.filter(s => s.blocked);
  for (const s of blocked) log(`Cannot do now: ${s.title}: ${s.reason}`);
  if (!todo.length) { log(plan.steps.length ? 'Nothing can be done now.' : 'Nothing is missing.'); return { done: [], blocked }; }
  if (!(await confirm(plan))) { log('Declined: nothing was changed.'); return { declined: true, done: [], blocked }; }
  // A question can wait for hours: look again, and run only what was shown.
  const again = await buildPlan(d, ids), ctx = again.ctx, done = [];
  if (again.plan.digest !== plan.digest) throw new SetupError('The plan changed while you were deciding (something was installed, removed or rebuilt meanwhile). Nothing was changed: look at it again.');
  for (const s of todo) if (BY_ID[s.id].preflight) await BY_ID[s.id].preflight(ctx);
  for (const [i, s] of todo.entries()) {
    log(`Step ${i + 1} of ${todo.length}: ${s.title}`);
    const r = await BY_ID[s.id].apply(ctx, log);
    log(`  done: ${r.summary}`);
    const rec = readRecord(d); rec.entries.push({ id: s.id, at: d.now().toISOString(), ...r }); writeRecord(d, rec);
    done.push({ id: s.id, summary: r.summary });
  }
  log(`All ${done.length} step(s) done. The record is ${recordPath(d)}.`);
  return { done, blocked };
}
// -> {declined} or {python?, chain?, problems: [..]}: a problem is something that is still installed and that the person has to take care of.
export async function undoSetup(d, { confirm, log = () => {} } = {}) {
  const rec = readRecord(d), py = rec.entries.find(e => e.id === 'python'), lines = [];
  if (py) lines.push(`Uninstall the Python that Set up installed (${py.dir}).`);
  lines.push('Take back the streaming plugin jar and the webSMLM-simulation profile (Micro-Manager must be closed): npm --prefix tools run live:microscope:uninstall.');
  lines.push('Not removed (large, yours to delete): the kit environment, the inSiliScope module and the sample movie.');
  if (!(await confirm({ lines }))) { log('Declined: nothing was changed.'); return { declined: true }; }
  const out = { problems: [] };
  if (py) {
    // The record is a file anyone with this account can edit: it only gets to run the installer Set up itself downloaded and checked, byte for byte.
    const inst = py.installer;
    if (typeof inst !== 'string' || !inside(downloadsDir(d), inst)) out.python = 'the record does not point at the installer Set up downloaded: nothing was run; remove "Python 3.12" in Windows Settings > Apps';
    else if (!d.exists(inst)) out.python = 'the installer is gone: remove "Python 3.12" in Windows Settings > Apps';
    else if (!HEX64.test(py.installerSha256 || '') || await hashFile(inst) !== py.installerSha256) out.python = 'the installer file is not the one that was checked (or its checksum was not recorded): it was not run; remove "Python 3.12" in Windows Settings > Apps';
    else { const r = await d.spawnLong(inst, ['/uninstall', '/quiet'], { log }); out.python = r.status === 0 ? 'uninstalled' : `the uninstaller ended with code ${r.status}`; }
    log(`Python: ${out.python}`);
    if (out.python === 'uninstalled') { rec.entries = rec.entries.filter(e => e.id !== 'python'); writeRecord(d, rec); } else out.problems.push(`Python: ${out.python}`);
  }
  try { const sim = await lazy(d, '_sim', () => import('./sim-microscope-run.mjs')); out.chain = await sim.uninstallChain({ deps: d, log }); }
  catch (e) { out.chain = { error: e.message }; out.problems.push(`Plugin and profile: ${e.message}`); log(`Plugin and profile: ${e.message}`); }
  return out;
}

// The exit code of the command line: 0 = what was asked for is done, or the person said no at the prompt; 1 = it could not be asked (no terminal) or something could not be done.
export function exitCodeFor(cmd, r, tty) {
  if (r.declined) return tty ? 0 : 1;
  if (cmd === 'apply') return r.blocked && r.blocked.length ? 1 : 0;
  if (cmd === 'undo') return r.problems && r.problems.length ? 1 : 0;
  return 0;
}

// Asks y/N in a terminal. false when there is none.
export async function askYesNo(question, { input = process.stdin, output = process.stdout } = {}) {
  if (!input || !input.isTTY) return false;
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input, output });
  try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()); } finally { rl.close(); }
}
// For the simulation scripts: when something they need is missing, say what and ask once. In a terminal it asks y/N (or --yes / WEBSMLM_SETUP_YES=1 accepts for an unattended
// run); without a terminal (the dashboard runs scripts that way) it only says where the Set up button is and changes nothing. -> {missing, applied, ...}
export async function offerSetup(d, { ids = null, yes = false, log = () => {}, input = process.stdin, ask = askYesNo } = {}) {
  const plan = await planSetup(d, { ids });
  if (!plan.steps.length) return { missing: false, applied: false };
  log(`Something the simulation needs is missing:\n${formatPlan(plan)}`);
  if (!plan.steps.some(s => !s.blocked)) return { missing: true, applied: false };
  const unattended = yes || d.env.WEBSMLM_SETUP_YES === '1';
  if (!unattended && !(input && input.isTTY) && ask === askYesNo) {
    log('There is no terminal to ask you in. Open the dashboard (npm --prefix tools run dashboard) and press Set up in Diagnostics, or run: npm --prefix tools run setup:mm -- apply');
    return { missing: true, applied: false };
  }
  const r = await applySetup(d, { ids, log, confirm: async () => unattended || ask('Do this now?') });
  return { missing: true, applied: !r.declined && r.done.length > 0, ...r };
}

// Diagnostics rows for the steps that can be set up (the plugin row is the existing mm-plugin one, which the dashboard marks fixable).
export async function setupStatus(d) {
  const ctx = { d, manifest: loadManifest(d.manifestPath) }, rows = [];
  for (const s of STEPS.filter(x => x.id !== 'plugin')) {
    let st; try { st = await s.check(ctx); } catch (e) { st = { needed: true, reason: `could not check: ${e.message}` }; }
    rows.push({ id: s.id === 'python' ? 'python312' : s.id, label: s.label, ok: !st.needed, optional: true, fix: st.needed && !st.blocked ? s.id : undefined, detail: st.needed ? `missing: ${st.reason}` : st.detail || 'present' });
  }
  return rows;
}
