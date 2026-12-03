// Test doubles for everything the real chain has that a test cannot have: the frame player runs under Micro-Manager's own Java and BeanShell (its jre\ and bsh
// jar, its ij.jar for ImageJ's TIFF reader) with a stand-in for the `mm` object (mm-player-stub.bsh), and a plugin double stands where the webSMLM_Streaming plugin
// is: a WebSocket server that sends each frame the player has put in, optionally leaving some out. NOT used by the real run; only by tests.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './launch.mjs';
import { findInstall, realDeps } from './mm-real.mjs';
import { startMiniWsServer } from './mini-ws-server.mjs';
import { playerAlive, writePlayer } from './sim-real-mm.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// -> {javaExe, classpath, install} or {skip: why (with the remedy)}
export function findPlayerRuntime() {
  const install = findInstall(realDeps());
  if (!install) return { skip: 'no Micro-Manager 2.x install found — install Micro-Manager 2.0 or set WEBSMLM_MM_DIR to its folder' };
  const javaExe = join(install.dir, 'jre', 'bin', 'java.exe'), mmDir = join(install.dir, 'plugins', 'Micro-Manager');
  const bsh = existsSync(mmDir) && readdirSync(mmDir).find(n => /^bsh-.*\.jar$/.test(n));
  if (!existsSync(javaExe) || !bsh || !existsSync(join(install.dir, 'ij.jar'))) return { skip: `${install.dir} has no jre\\bin\\java.exe, bsh jar or ij.jar — install Micro-Manager 2.0 or set WEBSMLM_MM_DIR to a complete install` };
  return { javaExe, classpath: `${join(mmDir, bsh)};${join(install.dir, 'ij.jar')}`, install };
}

// Starts the player under BeanShell with the stand-in `mm`, in `root` (forward slashes), and waits until it is alive. -> {jvm, out(), putLog(), events(), stop()}
export async function startStubPlayer(root, runtime = findPlayerRuntime()) {
  const player = writePlayer(root);
  writeFileSync(join(root, 'run.bsh'), `String STUBROOT = "${root}";\nsource("${repoRoot.replace(/\\/g, '/')}/tests/lib/mm-player-stub.bsh");\nsource("${player.replace(/\\/g, '/')}");\n`);
  const jvm = spawn(runtime.javaExe, ['-Djava.awt.headless=true', '-cp', runtime.classpath, 'bsh.Interpreter', join(root, 'run.bsh')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  jvm.stdout.on('data', d => { out += d; }); jvm.stderr.on('data', d => { out += d; });
  const lines = f => { try { return readFileSync(join(root, f), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  for (let i = 0; i < 300 && !playerAlive(root) && jvm.exitCode === null; i++) await sleep(100);   // 30 s: the first start of Java after a pause can be slow
  if (!playerAlive(root)) { const code = jvm.exitCode; jvm.kill(); throw new Error(`the player never came up under BeanShell (java ${code === null ? 'still running' : `exited with ${code}`}): ${out.slice(0, 600)}`); }
  return {
    jvm, out: () => out, putLog: () => lines('put.log').map(l => l.split(' ')), events: () => lines('events.log'),
    async stop() { writeFileSync(join(root, 'control.txt'), 'job=0\nquit=1\nend=1\n'); await sleep(500); if (jvm.exitCode === null) jvm.kill(); },
  };
}

// A stand-in for the plugin: a WebSocket server (the page connects to it as to the plugin) that sends the spooled TIFF of every frame the player has put in
// (played.log), except the indices in `drop`. Like the plugin it sends to no one while no client is connected. -> {url, sent, close()}
export async function startFakePlugin({ root, drop = [] }) {
  let conn = null, offset = 0;
  const sent = [];
  const server = await startMiniWsServer({ onConnection: c => { conn = c; c.onMessage(() => {}); } });
  const timer = setInterval(() => {
    let buf; try { buf = readFileSync(join(root, 'played.log')); } catch { return; }
    if (buf.length <= offset) return;
    const text = buf.subarray(offset).toString('utf8'), end = text.lastIndexOf('\n');
    if (end < 0) return;
    offset += Buffer.byteLength(text.slice(0, end + 1));
    for (const l of text.slice(0, end).split('\n')) {
      const [job, i] = l.trim().split(/\s+/).map(Number);
      if (drop.includes(i) || !conn) continue;
      try { conn.sendBinary(readFileSync(join(root, `job-${job}`, `${String(i).padStart(5, '0')}.tif`))); sent.push(i); } catch { /* the spool is gone */ }
    }
  }, 20);
  return { url: `ws://127.0.0.1:${server.port}`, sent, close() { clearInterval(timer); try { conn && conn.close(); } catch { /* gone */ } server.close(); } };
}
