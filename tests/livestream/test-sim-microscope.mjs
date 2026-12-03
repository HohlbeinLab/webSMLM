#!/usr/bin/env node
// The simulated microscope (tests/lib/sim-microscope.mjs): a synthetic sample with a known pattern for the geometry (stage signs and distances, focus, exposure,
// gain, lamp, binning, ROI, the biology clock, the ground truth), a small real movie made by the kit with --flux for the identity check (at the reference
// settings the microscope gives the kit's own frame byte for byte), the render server, and the Java client of Micro-Manager's processor against it.
// SKIP, with the remedy, when the kit's tools or the built jar are missing.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAMERA_FUNCTIONS, DEFAULT_HTML, loadApp } from '../../tools/segmodel/node/websmlm-bridge.mjs';
import { repoRoot } from '../lib/launch.mjs';
import { Microscope, binSum, extract, gaussBlur, loadSample, parseRequest, startMicroscopeServer } from '../lib/sim-microscope.mjs';
import { SimSkip, ensureMovie, frameHash, readTiff } from '../lib/sim-movie.mjs';
import { findPlayerRuntime } from '../lib/sim-real-mm-stub.mjs';
import { javaHash } from '../lib/sim-real-mm.mjs';
let passed = 0, skipped = 0;
const ok = name => { passed++; console.log(`  ok   ${name}`); };
const skip = (name, why) => { skipped++; console.log(`  SKIP ${name}: ${why}`); };
const app = loadApp(DEFAULT_HTML, CAMERA_FUNCTIONS, []);

// A sample with a pattern every pixel of which is different, 200 x 200 at 100 nm: flux(t)[x, y] = base + (7x + 13y) mod 500 + 10000 t; label = 1 + cell of 8 x 8.
const SC = { type: 'scmos', bits: 16, offset: 100, offset_std: 2, prnu_pct: 0.5, read_noise_e: 1.5, gain_e_per_adu: 1.0, noise_seed: 77 };
function synth({ W = 200, H = 200, n = 5, pixelNm = 100, dtMin = 2, camera = SC } = {}) {
  const flux = t => Float32Array.from({ length: W * H }, (_, i) => 100 + ((7 * (i % W) + 13 * Math.floor(i / W)) % 500) + 10000 * t);
  const labels = t => Uint16Array.from({ length: W * H }, (_, i) => 1 + (i % W >> 3) + (Math.floor(i / W) >> 3) * 100 + t);
  return { W, H, n, pixelNm, dtMin, camera, background: 50, hdr: {}, flux, labels };
}
const scope = (o = {}, s = synth()) => new Microscope(s, { app, sensorW: 64, sensorH: 64, ...o });
const eq = (a, b, msg) => assert.ok(a.length === b.length && a.every((v, i) => v === b[i]), msg);
const sub = (a, w, x, y, cw, ch) => { const o = new Float32Array(cw * ch); for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) o[j * cw + i] = a[(y + j) * w + x + i]; return o; };

// --- the stage -----------------------------------------------------------------------------------------------------------------------------
{
  const m = scope(), r0 = m.renderLam({}, 0).lam, w = 64;
  const x10 = m.renderLam({ x: 1.0 }, 0).lam;                              // +1 um = 10 px: the content moves right by 10
  eq(sub(x10, w, 10, 0, 54, 64), sub(r0, w, 0, 0, 54, 64), '+X moves the content right by stage / pixel size');
  const y5 = m.renderLam({ y: 0.5 }, 0).lam;
  eq(sub(y5, w, 0, 5, 64, 59), sub(r0, w, 0, 0, 64, 59), '+Y moves the content down');
  eq(m.renderLam({ x: 0.04 }, 0).lam, r0, 'a move under half a pixel does nothing');
  assert.notDeepEqual([...m.renderLam({ x: 0.06 }, 0).lam], [...r0], '0.06 um is one pixel');
  const m2 = scope({ sensorW: 64, sensorH: 64 }, synth({ W: 200, H: 200, pixelNm: 50 })), a = m2.renderLam({}, 0).lam, b = m2.renderLam({ x: 1.0 }, 0).lam;   // 50 nm px: 1 um = 20 px
  eq(sub(b, w, 20, 0, 44, 64), sub(a, w, 0, 0, 44, 64), 'the distance in pixels follows the pixel size');
  ok('stage: +X/+Y move the content right/down by stage / pixel size, in whole pixels, for any pixel size');
  const far = m.renderLam({ x: 500 }, 0).lam;
  assert.ok(far.every(v => v === 50), 'far past the field the view is empty medium');
  const edge = m.renderLam({ x: -7.4 }, 0).lam;                              // the window moves +x by 74 px: x 68 + 74 = 142 .. 206, so the last 6 columns are outside
  assert.deepEqual([edge[0], edge[57], edge[58], edge[63]], [m.s.flux(0)[68 * 200 + 142], m.s.flux(0)[68 * 200 + 199], 50, 50]);   // row 0 of the view is field row 68
  ok('stage: past the generated field the view is empty medium, at the edge only the missing part');
  const mo = scope({ originX: 10000, originY: -50 });
  eq(mo.renderLam({ x: 10001.0, y: -50 }, 0).lam, m.renderLam({ x: 1.0 }, 0).lam, 'positions are relative to the origin (where the stage stood at start)');
  ok('stage: the position at start is the centre; a move is measured from it');
}
// --- focus ---------------------------------------------------------------------------------------------------------------------------------
{
  const m = scope(), sharp = m.renderLam({ z: 0 }, 0).lam;
  const lapVar = a => { let s = 0, s2 = 0, n = 0; for (let j = 1; j < 63; j++) for (let i = 1; i < 63; i++) { const v = a[j * 64 + i - 1] + a[j * 64 + i + 1] + a[(j - 1) * 64 + i] + a[(j + 1) * 64 + i] - 4 * a[j * 64 + i]; s += v; s2 += v * v; n++; } return s2 / n - (s / n) ** 2; };
  const v = [0, 0.1, 0.3, 0.6].map(z => lapVar(m.renderLam({ z }, 0).lam));
  assert.ok(v[0] > v[1] && v[1] > v[2] && v[2] > v[3], `sharpness falls as focus moves away: ${v.map(x => x.toFixed(0))}`);
  eq(m.renderLam({ z: 0.3 }, 0).lam, m.renderLam({ z: -0.3 }, 0).lam, 'defocus is symmetric');
  const sum = a => a.reduce((s, x) => s + x, 0);
  assert.ok(Math.abs(sum(m.renderLam({ z: 0.3 }, 0).lam) / sum(sharp) - 1) < 1e-3, 'blurring conserves the light');
  assert.equal(m.sigmaPx(0), 0); assert.ok(Math.abs(m.sigmaPx(0.3) - 2.53) < 0.02 && m.sigmaPx(5) === 25, 'sigma grows with defocus and is capped');
  const blurred = gaussBlur(Float32Array.from({ length: 31 * 31 }, (_, i) => (i === 15 * 31 + 15 ? 1 : 0)), 31, 31, 1.5), c = 15 * 31 + 15;
  assert.ok(Math.abs(sum(blurred) - 1) < 1e-5 && blurred[c] > blurred[c + 1] && blurred[c + 1] > blurred[c + 2] && Math.abs(blurred[c + 1] - blurred[c - 1]) < 1e-9, 'the kernel is a normalised, symmetric Gaussian');
  ok('focus: the image blurs with |z - best focus| (symmetric, light conserved, capped), sharp at best focus');
}
// --- exposure, lamp, gain, binning, ROI -----------------------------------------------------------------------------------------------------
{
  const m = scope(), r = m.renderLam({ exp: 10 }, 0).lam;
  const r2 = m.renderLam({ exp: 25 }, 0).lam, lamp9 = m.renderLam({ exp: 10, lamp: 9 }, 0).lam, lamp4 = m.renderLam({ exp: 10, lamp: 4 }, 0).lam, both = m.renderLam({ exp: 20, lamp: 9 }, 0).lam;
  assert.ok(r2.every((v, i) => Math.abs(v - 2.5 * r[i]) < 1e-3 * v), 'electrons scale linearly with the exposure time');
  assert.ok(lamp9.every((v, i) => Math.abs(v - 2 * r[i]) < 1e-3 * v), 'lamp step 9 of 10 is twice the nominal step 4');
  eq(lamp4, r, 'the nominal lamp step changes nothing'); assert.ok(both.every((v, i) => Math.abs(v - 4 * r[i]) < 1e-3 * v));
  eq(m.renderLam({}, 0).lam, r, 'no exposure given = the reference exposure');
  const full = m.renderLam({ exp: 10 }, 0).lam, bin2 = m.renderLam({ exp: 10, bin: 2 }, 0);
  assert.deepEqual([bin2.g.rw, bin2.g.rh, bin2.lam.length], [32, 32, 1024]);
  eq(bin2.lam, binSum(extract(m.s.flux(0), 200, 200, 68, 68, 64, 64, 50), 64, 64, 2), 'binning sums b x b fine pixels');
  const roi = m.renderLam({ exp: 10, rx: 10, ry: 20, rw: 30, rh: 12 }, 0);
  eq(roi.lam, sub(full, 64, 10, 20, 30, 12), 'the ROI delivers that part of the sensor');
  assert.deepEqual([roi.g.rw, roi.g.rh], [30, 12]);
  const bx = m.renderLam({ exp: 10, bin: 2, x: 1.0 }, 0).lam;                // 10 fine px = 5 binned px
  eq(sub(bx, 32, 5, 0, 27, 32), sub(bin2.lam, 32, 0, 0, 27, 32), 'a stage move is half as many pixels at binning 2');
  ok('exposure and lamp scale the light linearly; binning sums, ROI crops, stage distances follow the binned pixel');
}
// --- the camera: gain, saturation, noise ----------------------------------------------------------------------------------------------------
{
  const m = scope(), meanOf = a => a.reduce((s, x) => s + x, 0) / a.length;
  const f = req => m.render({ exp: 10, ...req });
  const base = f({}), lam0 = m.renderLam({ exp: 10 }).lam;
  assert.ok(Math.abs(meanOf(base.pixels) - (SC.offset + meanOf(lam0) / SC.gain_e_per_adu)) < 0.02 * meanOf(base.pixels), 'ADU = offset + electrons / gain');
  const dbl = f({ exp: 20 }), g4 = f({ gain: 2 });
  assert.ok(Math.abs((meanOf(dbl.pixels) - SC.offset) / (meanOf(base.pixels) - SC.offset) - 2) < 0.04, 'twice the exposure = twice the signal above the offset');
  assert.ok(Math.abs((meanOf(g4.pixels) - SC.offset) / (meanOf(base.pixels) - SC.offset) - 2) < 0.04, 'Gain +2 doubles the counts per electron');
  const sat = f({ exp: 50000 });
  assert.deepEqual([Math.max(...sat.pixels), sat.entry.satFrac > 0.99], [65535, true]);
  const m12 = scope({}, synth({ camera: { ...SC, bits: 12 } })), s12 = m12.render({ exp: 50000 });
  assert.equal(Math.max(...s12.pixels), 4095, 'a 12-bit camera clips at 4095');
  assert.notEqual(f({}).hash, f({}).hash, 'every frame has its own noise');
  ok('camera: counts follow offset + electrons / gain, exposure and gain scale them, saturation at 2^bits - 1, new noise every frame');
}
// --- time and the ground truth --------------------------------------------------------------------------------------------------------------
{
  let clock = 1000;
  const m = scope({ now: () => clock, bioMinPerSec: 2 }, synth({ n: 5, dtMin: 2 }));
  const idx = ms => { clock = 1000 + ms; return m.frameIndex(); };
  assert.deepEqual([idx(0), idx(999), idx(1000), idx(3500), idx(8000), idx(1e7)], [0, 0, 1, 3, 4, 4]);
  m.o.bioMinPerSec = 4; clock = 1000 + 1000; assert.equal(m.frameIndex(), 2, 'the speed setting scales biology time');
  ok('time: the frame shown follows the wall clock times the speed, the last frame stays when the movie is over');
  m.o.bioMinPerSec = 2; clock = 1000 + 3000;
  const r = m.render({ exp: 10, x: 1.0, y: -0.5 }), e = r.entry;
  assert.deepEqual([e.frameIdx, e.stage, e.bin, e.w, e.h, e.hash], [3, { x: 1, y: -0.5, z: 0 }, 1, 64, 64, r.hash]);
  assert.equal(m.entryFor(r.hash), e); assert.equal(m.entryFor('nope'), null);
  const lab = m.labelsFor(e), L = m.s.labels(3), want = new Uint16Array(64 * 64);
  for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) { const fx = e.ox + i, fy = e.oy + j; if (fx >= 0 && fx < 200 && fy >= 0 && fy < 200) want[j * 64 + i] = L[fy * 200 + fx]; }
  assert.deepEqual([...lab], [...want]); assert.deepEqual([e.ox, e.oy], [68 - 10, 68 + 5]);
  const rb = m.render({ exp: 10, bin: 2 }), lb = m.labelsFor(rb.entry);
  assert.equal(lb.length, 32 * 32); assert.equal(lb[0], L[(68 + 1) * 200 + 68 + 1], 'a binned pixel takes the label at its centre pixel');
  const mm = scope({ now: () => clock, logMax: 5 });
  for (let k = 0; k < 9; k++) mm.render({ exp: 10 });
  assert.equal(mm.recent.size, 5); assert.equal(mm.count, 9);
  ok('ground truth: every frame is logged with its stage, time and geometry, found by its pixels\' hash; labels are cut like the image (binned: centre pixel); the log is bounded');
}
// --- the request and the server -------------------------------------------------------------------------------------------------------------
{
  assert.deepEqual(parseRequest('?x=1.5&y=-2&exp=10&bin=2&junk=zzz&lamp=4'), { x: 1.5, y: -2, exp: 10, bin: 2, lamp: 4 });
  assert.throws(() => parseRequest('x=abc'), /not a number/);
  const m = scope();
  let last = null;
  const orig = m.render.bind(m);
  m.render = req => (last = orig(req));
  const frames = [];
  const srv = await startMicroscopeServer(m, { port: 0, onFrame: e => frames.push(e) });
  try {
    const res = await fetch(`${srv.url}/frame?x=0.5&y=0&z=0.1&exp=12&gain=1&bin=1&rx=0&ry=0&rw=64&rh=64&w=64&h=64&lamp=4`);
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([+res.headers.get('x-width'), +res.headers.get('x-height'), buf.length], [64, 64, 64 * 64 * 2]);
    const px = new Uint16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
    assert.equal(res.headers.get('x-hash'), frameHash(px)); eq(px, last.pixels, 'the bytes are the rendered pixels, little endian');
    assert.equal(frames.length, 1); assert.equal(frames[0].stage.x, 0.5);
    assert.equal((await fetch(`${srv.url}/frame?x=abc`)).status, 500);
    assert.equal((await fetch(`${srv.url}/nope`)).status, 404);
    assert.equal((await (await fetch(`${srv.url}/state`)).json()).of, 5);
    ok('server: GET /frame answers the rendered pixels (little endian, width, height, hash), a bad request is an error, /state answers');
    // Micro-Manager's Java client against it, with the built jar and Micro-Manager's own Java (what the processor calls)
    const jar = join(repoRoot, 'tools', 'micromanager_plugin', 'webSMLM_Streaming', 'target', 'webSMLM_Streaming.jar'), rt = findPlayerRuntime();
    if (!existsSync(jar)) skip('Java client against the server', `${jar} is not built: cd tools/micromanager_plugin/webSMLM_Streaming && mvn package -Dmm.install.dir=<Micro-Manager folder>`);
    else if (rt.skip) skip('Java client against the server', rt.skip);
    else {
      // asynchronous: the server is in this process, and a synchronous child would stop it from answering
      const out = await new Promise(res => { let so = '', se = ''; const c = spawn(rt.javaExe, ['-cp', jar, 'org.kjamartens.websmlm.sim.SimMicroscopeClient', srv.url, 'x=0&y=0&z=0&exp=10&gain=0&bin=1&rx=0&ry=0&rw=64&rh=64&w=64&h=64&lamp=-1']); c.stdout.on('data', d => { so += d; }); c.stderr.on('data', d => { se += d; }); c.on('close', code => res({ status: code, stdout: so, stderr: se })); });
      assert.equal(out.status, 0, out.stderr);
      const [w, h, jh] = out.stdout.trim().split(' ').map(Number);
      assert.deepEqual([w, h, jh], [64, 64, javaHash(last.pixels)]);
      ok('Java client (the one Micro-Manager\'s processor uses): the pixels it receives are the ones the server rendered, hash for hash');
    }
  } finally { await srv.close(); }
}
// --- the kit's own frame, byte for byte --------------------------------------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), 'sim-microscope-'));
  try {
    let dir = null;
    try { dir = await ensureMovie({ seed: 424245, frames: 3, doublingMin: 8, workers: 2, out: join(tmp, 'm'), extraArgs: ['--set', 'synth.size_px=64', '--set', 'synth.margin_px=16', '--flux'] }); }
    catch (e) { if (!(e instanceof SimSkip)) throw e; skip('the kit\'s frame reproduced', e.message); }
    if (dir) {
      const sample = loadSample(dir);
      assert.deepEqual([sample.W, sample.H, sample.n], [64, 64, 3]);
      let clock = 0;
      const m = new Microscope(sample, { app, sensorW: 64, sensorH: 64, now: () => clock, bioMinPerSec: 1, noiseFrame: idx => 3 + idx });
      for (let t = 0; t < 3; t++) {
        clock = t * sample.dtMin * 1000;                                     // 1 biology minute per second: frame t at t x dt seconds
        const r = m.render({ exp: 10 }), kit = readTiff(readFileSync(join(dir, 'image', `${String(t).padStart(5, '0')}.tif`))).data;
        assert.equal(r.entry.frameIdx, t);
        eq(r.pixels, kit, `frame ${t}: the microscope at the reference settings gives the kit's frame byte for byte`);
        eq(m.labelsFor(r.entry), readTiff(readFileSync(join(dir, 'labels', `${String(t).padStart(5, '0')}.tif`))).data, `frame ${t}: its labels are the kit's`);
      }
      const off = m.render({ exp: 10, x: 0.2 }).pixels;
      assert.notDeepEqual([...off], [...readTiff(readFileSync(join(dir, 'image', '00002.tif'))).data]);
      ok('identity: at the reference settings the microscope reproduces the kit\'s image and labels of every frame byte for byte (the whole chain: flux, camera model, noise stream)');
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
console.log(`\n${passed} checks passed${skipped ? `, ${skipped} skipped` : ''}.`);
process.exit(0);
