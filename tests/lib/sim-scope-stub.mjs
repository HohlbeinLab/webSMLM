// A test double for Micro-Manager's side of the simulated microscope, so the harness can be tested without Micro-Manager: the command loop of SimMicroscopeStartup.java (commands.txt in,
// commands.ack and state.txt out, the same lines), the devices it keeps (stage, focus, exposure, binning, ROI, lamp), Live as the processor in the pipeline does it (one request to the
// render server per frame, with the devices as they are), and the plugin's WebSocket (each frame as a TIFF chunk to the connected page). It is NOT Micro-Manager: it tests the harness and the
// render server, not the Java code (tests/livestream/test-sim-microscope.mjs runs the real Java client against the server).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMiniWsServer } from './mini-ws-server.mjs';
import { encodeSingleFrameTiff16 } from './mini-tiff.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const LAMP = { Dim: 1, Normal: 4, Bright: 9 };

// opts: {root (the folder of the command files), simUrl (the render server), sensor [w, h], liveMs (pause between frames)}
export async function startFakeMicroManager({ root, simUrl, sensor = [512, 512], liveMs = 15 }) {
  mkdirSync(root, { recursive: true });
  const dev = { x: 0, y: 0, z: 0, exp: 10, bin: 1, roi: null, lamp: 4, live: false };
  let conn = null, processed = 0, closed = false, lastId = 0;
  const log = [];                                           // every command applied: [cmd, ...args]
  const server = await startMiniWsServer({ onConnection: c => { conn = c; c.onMessage(() => {}); } });
  const size = () => [Math.floor(sensor[0] / dev.bin), Math.floor(sensor[1] / dev.bin)];
  const roi = () => dev.roi || [0, 0, ...size()];
  async function frame() {
    const [rx, ry, rw, rh] = roi(), q = new URLSearchParams({ x: dev.x, y: dev.y, z: dev.z, exp: dev.exp, gain: 0, bin: dev.bin, rx, ry, rw, rh, lamp: dev.lamp });
    const r = await fetch(`${simUrl}/frame?${q}`);
    if (!r.ok) throw new Error(`render server answered ${r.status}`);
    const w = Number(r.headers.get('x-width')), h = Number(r.headers.get('x-height')), buf = Buffer.from(await r.arrayBuffer());
    const px = new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
    processed++;
    if (conn) conn.sendBinary(encodeSingleFrameTiff16(Uint16Array.from(px), w, h));
  }
  const apply = (cmd, a) => {
    log.push([cmd, ...a]);
    const n = a.map(Number);
    if (cmd === 'xy') { dev.x = n[0]; dev.y = n[1]; }
    else if (cmd === 'z') dev.z = n[0];
    else if (cmd === 'exposure') dev.exp = n[0];
    else if (cmd === 'binning') { dev.bin = n[0]; dev.roi = null; }
    else if (cmd === 'roi') dev.roi = a[0] === 'reset' ? null : n;
    else if (cmd === 'config') { if (a[0] === 'Lamp') dev.lamp = LAMP[a[1]] ?? dev.lamp; }
    else if (cmd === 'live') dev.live = a[0] === 'on';
    else if (cmd === 'snap') return frame();
    else if (cmd !== 'property') throw new Error(`unknown command ${cmd}`);
    return null;
  };
  const poll = setInterval(async () => {
    let text = ''; try { text = readFileSync(join(root, 'commands.txt'), 'utf8'); } catch { return; }
    for (const l of text.split('\n')) {
      const [id, cmd, ...a] = l.split('\t'), k = parseInt(id, 10);
      if (!Number.isFinite(k) || k <= lastId) continue;
      lastId = k;
      try { await apply(cmd, a); appendFileSync(join(root, 'commands.ack'), `${k} ok\n`); }
      catch (e) { appendFileSync(join(root, 'commands.ack'), `${k} error ${e.message}\n`); }
    }
  }, 10);
  const stateTimer = setInterval(() => {
    const [rx, ry, rw, rh] = roi();
    try { writeFileSync(join(root, 'state.txt'), `alive=${Date.now()}\nx=${dev.x}\ny=${dev.y}\nz=${dev.z}\nexposureMs=${dev.exp}\nbinning=${dev.bin}\nroi=${rx} ${ry} ${rw} ${rh}\nlive=${dev.live}\nclients=${conn ? 1 : 0}\nprocessed=${processed}\npassedThrough=0\nlastError=\nend=1\n`); } catch { /* a reader has it */ }
  }, 50);
  (async () => { while (!closed) { if (dev.live) { try { await frame(); } catch { /* the server is gone */ } } await sleep(liveMs); } })();
  return { url: `ws://127.0.0.1:${server.port}`, dev, log, get processed() { return processed; }, close() { closed = true; clearInterval(poll); clearInterval(stateTimer); try { conn && conn.close(); } catch { /* gone */ } server.close(); } };
}
