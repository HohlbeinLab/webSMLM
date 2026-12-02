#!/usr/bin/env node
// Publishes the webSMLM streaming plugin jar as an asset of an EXISTING, published GitHub release of HohlbeinLab/webSMLM (RELEASE_REPO in mm-setup.mjs) and pins it in tools/setup-manifest.json, which is what the Set up button
// (tests/lib/mm-setup.mjs) downloads from. It never creates a release or a tag, asks before it uploads, checks the jar inside, verifies the uploaded asset by
// downloading it again, and writes the manifest only after that.
//
//   npm --prefix tools run plugin:release -- --tag v0.13.7 [--dry-run] [--yes] [--no-build] [--replace] [--no-verify]
//   --dry-run   everything up to the question, then stops (nothing uploaded, manifest untouched)
//   --no-build  use the jar that is already in target/ instead of running mvn package
//   --replace   the release already has this asset: replace it
// Then commit tools/setup-manifest.json: the manifest in the commit is what makes a swapped asset fail its hash.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findInstall } from '../tests/lib/mm-real.mjs';
import { RELEASE_REPO, SetupError, TRUST, askYesNo, checkJar, loadManifest, secureDownload, setupDeps } from '../tests/lib/mm-setup.mjs';

export const ASSET = 'webSMLM_Streaming.jar';
const pluginDir = d => join(d.repo, 'tools', 'micromanager_plugin', 'webSMLM_Streaming');

export function parseArgs(argv) {
  const a = { tag: null, repo: RELEASE_REPO, dryRun: false, yes: false, build: true, replace: false, verify: true };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--tag') a.tag = argv[++i];
    else if (x === '--dry-run') a.dryRun = true; else if (x === '--yes') a.yes = true; else if (x === '--no-build') a.build = false;
    else if (x === '--replace') a.replace = true; else if (x === '--no-verify') a.verify = false;
    else throw new SetupError(`unknown option ${x} (see the top of tools/plugin-release.mjs)`);
  }
  return a;
}
// mvn runs through the shell (mvn.cmd), so a folder name that holds a shell metacharacter is refused.
export const shellUnsafe = dir => /["%&|<>^]/.test(dir);
export const pomVersion = pom => (/<artifactId>webSMLM_Streaming<\/artifactId>\s*<version>([^<]+)<\/version>/.exec(pom) || [])[1] || null;
export function pluginBlock({ buf, tag, version, builtAgainst }) {
  return { available: true, version, tag, url: `${TRUST.pluginUrlPrefix}${tag}/${ASSET}`, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), builtAgainst };
}
// Sets the plugin block of the manifest, keeping the rest, and refuses (leaving the file as it was) when the result would not load.
export function writeManifestPlugin(manifestPath, block) {
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  m.plugin = block;
  const tmp = `${manifestPath}.new`;
  writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n');
  try { loadManifest(tmp); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  renameSync(tmp, manifestPath);
}

// d: setupDeps() (run, fetchImpl, repo, manifestPath, ...); ask(question) -> Promise<boolean>.
export async function release(args, d, { log = () => {}, ask = askYesNo } = {}) {
  if (!/^v\d+\.\d+\.\d+$/.test(args.tag || '')) throw new SetupError('give the release as --tag vX.Y.Z (it must already exist on GitHub: this script never creates a release or a tag)');
  const dir = pluginDir(d), jar = join(dir, 'target', ASSET), install = findInstall(d);
  if (args.build) {
    if (!install) throw new SetupError('building needs a Micro-Manager 2.x install for its jars (the pom reads them): install it, or set WEBSMLM_MM_DIR, or pass --no-build to use the jar already in target/');
    if (shellUnsafe(install.dir)) throw new SetupError(`the Micro-Manager folder ${install.dir} holds a character that cannot be passed to mvn safely (one of " % & | < > ^): build by hand and use --no-build`);   // mvn is run through the shell (mvn.cmd)
    log(`Building the plugin against ${install.dir} ...`);
    const r = await d.run('mvn', ['-q', 'package', `-Dmm.install.dir="${install.dir}"`], { cwd: dir, shell: true, timeout: 600000 });   // shell: the path has a space, so it is quoted
    if (r.status !== 0) throw new SetupError(`mvn package ended with ${r.status}: ${r.stdout.trim().split(/\r?\n/).slice(-6).join(' | ')}`);
  }
  if (!d.exists(jar)) throw new SetupError(`there is no ${jar}: build it (JDK 11+ and Maven, see the plugin README) or drop --no-build`);
  const buf = readFileSync(jar), chk = checkJar(buf);
  if (!chk.ok) throw new SetupError(`the jar failed its check and will not be published: ${chk.reason}`);
  const view = await d.run('gh', ['release', 'view', args.tag, '--repo', args.repo, '--json', 'assets,tagName,isDraft'], { timeout: 60000 });
  if (view.status !== 0) throw new SetupError(`release ${args.tag} was not found in ${args.repo} (${view.stdout.trim().split(/\r?\n/).pop() || 'gh did not answer'}): create it first; this script never creates a release or a tag`);
  let info;
  try { info = JSON.parse(view.stdout); } catch { throw new SetupError(`gh answered something unexpected: ${view.stdout.trim().slice(0, 200)}`); }
  if (info.isDraft) throw new SetupError(`release ${args.tag} is still a draft: nobody can download its assets until it is published. Publish the release first, then run this again.`);
  if (info.tagName !== args.tag) throw new SetupError(`gh answered for release "${info.tagName}" and not ${args.tag}: nothing was uploaded`);
  const assets = info.assets || [];
  const have = assets.some(x => x.name === ASSET);
  if (have && !args.replace) throw new SetupError(`release ${args.tag} already has ${ASSET}: use --replace to replace it`);
  const block = pluginBlock({ buf, tag: args.tag, version: pomVersion(readFileSync(join(dir, 'pom.xml'), 'utf8')), builtAgainst: install && install.version ? `Micro-Manager ${install.version}` : 'unknown' });
  log([`Plan:`, `  - upload ${jar} (${block.bytes} bytes, sha256 ${block.sha256}) to release ${args.tag} of ${args.repo} as ${ASSET}${have ? ' (replacing the one there)' : ''}`,
    `  - download it again and compare, then write the plugin block of ${d.manifestPath}: ${block.url}`,
    `  - nothing else: no release or tag is created, nothing is committed (you commit the manifest)`].join('\n'));
  if (args.dryRun) { log('Dry run: nothing was uploaded and the manifest was not changed.'); return { dryRun: true, block }; }
  if (!(args.yes || await ask('Upload now?'))) { log('Declined: nothing was uploaded.'); return { declined: true }; }
  const up = await d.run('gh', ['release', 'upload', args.tag, jar, '--repo', args.repo, ...(have ? ['--clobber'] : [])], { timeout: 600000 });
  if (up.status !== 0) throw new SetupError(`gh release upload ended with ${up.status}: ${up.stdout.trim().split(/\r?\n/).slice(-4).join(' | ')}`);
  log('Uploaded.');
  if (args.verify) {
    const tmp = mkdtempSync(join(tmpdir(), 'websmlm-plugin-verify-'));       // a fresh folder nobody else can have prepared
    try { await secureDownload({ url: block.url, sha256: block.sha256, bytes: block.bytes, dest: join(tmp, ASSET), hosts: TRUST.pluginHosts, fetchImpl: d.fetchImpl, log }); }
    catch (e) { throw new SetupError(`the asset was uploaded but downloading it back did not give the same file (${e.message}); the manifest was NOT changed. Fix or --replace it and run again.`); }
    finally { rmSync(tmp, { recursive: true, force: true }); }
    log('The uploaded asset downloads back identical.');
  }
  writeManifestPlugin(d.manifestPath, block);
  log(`Wrote the plugin block of ${d.manifestPath}. Commit it: it is what pins this file for every user.`);
  return { block };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await release(parseArgs(process.argv.slice(2)), setupDeps(), { log: console.log }); }
  catch (e) { console.error(e instanceof SetupError ? `plugin:release stopped: ${e.message}` : e.stack || e.message); process.exitCode = 1; }
}
