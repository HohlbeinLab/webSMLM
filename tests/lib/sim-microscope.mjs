// The simulated microscope: a sample larger than one frame (the kit's time-lapse made with --flux: the expected electrons of every frame before the
// camera's noise, and the cells' labels) seen through a camera, an XY stage, a focus drive and a lamp. render() is what a frame of this instrument looks
// like for the state of its devices at that moment, so what a person (or the harness) does in Micro-Manager changes the next frames the way it would on a
// real microscope; the Java processor in Micro-Manager's Live pipeline (tools/micromanager_plugin/.../sim/SimMicroscopePlugin.java) asks this server
// once per frame. Every frame rendered is logged with its ground truth (labelsFor(entry)), found again by the hash of its pixels.
//
// What the settings do (signs and units are documented here once):
//   stage      the stage position at start (originX, originY) is the sample's centre. +X / +Y (um) move the sample's CONTENT toward +x (right) / +y (down) in the image: the view window moves -x / -y on the field. Distance in
//              pixels = stage move / (fine pixel size). Whole fine pixels (the move is rounded): a move under half a pixel does nothing. Past the
//              generated field the view is empty medium (the field's background level), so cells enter and leave at the field's edge too.
//   focus      best focus is at bestFocusUm. Off focus the flux is blurred by a Gaussian of sigma = 0.5 x |dz| x tan(asin(NA/n)) (the geometric defocus disc),
//              capped at blurMaxPx; the image keeps its sharp content at best focus (the kit's optics are rendered at one focus). NOT modelled: the
//              contrast change through focus of phase-contrast brightfield.
//   exposure   electrons scale with exposureMs / refExposureMs, so brightness is linear until the camera clips at 2^bits - 1 (the app's camera model).
//   gain       the camera's Gain property g: ADU per electron x 2^(g/2) (the demo camera itself does nothing with it).
//   lamp       the lamp device's state step s of lampSteps: brightness x (s + 1) / (lampNominalStep + 1); -1 (no lamp device) = 1.
//   binning    b x b fine pixels are SUMMED before the camera (charge binning: read noise once per binned pixel); the pixel is b x larger.
//   ROI        the camera's ROI (binned pixels) selects the part of the sensor that is delivered.
//   time       biology time = startBioMin + wall clock x bioMinPerSec; the field shown is the movie's frame floor(bio / dt) (the last one stays once the
//              movie is over): the cells grow and divide whether or not anyone looks. NOT modelled: the stage or focus moving over the time of one frame.
//   noise      the SAME camera model as the training scenes (webSMLM's applySimCameraNoise, the movie's camera draw: offset, fixed-pattern maps, gain,
//              read noise), a new noise stream for every frame; the fixed pattern follows the output pixel index.
// Not modelled at all: fluorescence (use the inSiliScope adapter for that), the objective turret (pixel size stays), shutter timing.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAMERA_FUNCTIONS, DEFAULT_HTML, camera as appCamera, loadApp } from '../../tools/segmodel/node/websmlm-bridge.mjs';
import { frameHash, readTiff } from './sim-movie.mjs';

export const DEFAULTS = { sensorW: 512, sensorH: 512, refExposureMs: 10, bioMinPerSec: 2, startBioMin: 0, originX: 0, originY: 0, bestFocusUm: 0, naOverN: 0.86, blurMaxPx: 25,
  lampSteps: 10, lampNominalStep: 4, noiseBase: 1003, logMax: 600 };
const pad5 = t => String(t).padStart(5, '0');

// A movie folder made with `timelapse --flux` -> {hdr, W, H, n, pixelNm, dtMin, camera, background, flux(t), labels(t)} (a few frames of each kept in memory).
export function loadSample(dir) {
  const hdr = JSON.parse(readFileSync(join(dir, 'timelapse.json'), 'utf8'));
  if (!hdr.complete) throw new Error(`${dir} is not a complete movie`);
  if (!hdr.params.flux) throw new Error(`${dir} has no flux files: make the movie with timelapse --flux (the simulated microscope's sample)`);
  const W = hdr.size_px, H = hdr.size_py, cache = new Map();
  const lru = (key, make) => { if (!cache.has(key)) { cache.set(key, make()); while (cache.size > 4) cache.delete(cache.keys().next().value); } return cache.get(key); };
  const s = { hdr, dir, W, H, n: hdr.frames, pixelNm: hdr.pixel_size_nm, dtMin: hdr.dt_min, camera: hdr.camera, background: 0,
    flux: t => lru('f' + t, () => { const b = readFileSync(join(dir, 'flux', `${pad5(t)}.f32`)); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); }),
    labels: t => lru('l' + t, () => readTiff(readFileSync(join(dir, 'labels', `${pad5(t)}.tif`))).data) };
  const f0 = s.flux(0), step = Math.max(1, Math.floor(f0.length / 4001)), probe = [];
  for (let i = 0; i < f0.length; i += step) probe.push(f0[i]);
  probe.sort((a, b) => a - b);
  s.background = probe[probe.length >> 1];          // the medium: the median of the field
  return s;
}

// The fine-pixel window of the field at (x0, y0), w x h, empty medium (fill) outside the field.
export function extract(field, W, H, x0, y0, w, h, fill) {
  const out = new Float32Array(w * h), xs = Math.max(0, -x0), xe = Math.min(w, W - x0);
  for (let j = 0; j < h; j++) {
    const fy = y0 + j, row = j * w;
    if (fy < 0 || fy >= H || xe <= xs) { out.fill(fill, row, row + w); continue; }
    if (xs > 0) out.fill(fill, row, row + xs);
    out.set(field.subarray(fy * W + x0 + xs, fy * W + x0 + xe), row + xs);
    if (xe < w) out.fill(fill, row + xe, row + w);
  }
  return out;
}
// Gaussian blur, separable, edge pixels repeated; the kernel sums to 1 so the flux is conserved away from the edges.
export function gaussBlur(a, w, h, sigma) {
  const r = Math.ceil(3 * sigma), k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(a.length), out = new Float32Array(a.length);
  for (let j = 0; j < h; j++) {
    const row = j * w;
    for (let i = 0; i < w; i++) { let s = 0; for (let d = -r; d <= r; d++) s += k[d + r] * a[row + Math.min(w - 1, Math.max(0, i + d))]; tmp[row + i] = s; }
  }
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) { let s = 0; for (let d = -r; d <= r; d++) s += k[d + r] * tmp[Math.min(h - 1, Math.max(0, j + d)) * w + i]; out[j * w + i] = s; }
  }
  return out;
}
export function binSum(a, w, h, b) {
  if (b === 1) return a;
  const ow = w / b, oh = h / b, out = new Float32Array(ow * oh);
  for (let j = 0; j < h; j++) { const orow = Math.floor(j / b) * ow, row = j * w; for (let i = 0; i < w; i++) out[orow + Math.floor(i / b)] += a[row + i]; }
  return out;
}

export class Microscope {
  constructor(sample, opts = {}) {
    this.s = sample;
    this.o = { ...DEFAULTS, ...opts };
    this.now = opts.now || Date.now;
    this.t0 = this.now();
    this.app = opts.app || loadApp(DEFAULT_HTML, CAMERA_FUNCTIONS, []);
    this.count = 0;
    this.recent = new Map();                      // hash -> entry, the newest logMax
    this.noiseFrame = opts.noiseFrame || (() => this.o.noiseBase + this.count);   // test: (frameIdx) => 3 + frameIdx reproduces the kit's frame
  }
  // Biology time: the wall clock times bioMinPerSec (a person at the microscope), or, with bioPerFrame set, the number of frames rendered since restart() times that
  // step (a scored run: the same frames whatever the machine's speed, so accuracy is repeatable and only timing varies).
  bioMin(at = this.now()) { const o = this.o; return o.bioPerFrame != null ? o.startBioMin + this.count * o.bioPerFrame : o.startBioMin + (at - this.t0) / 1000 * o.bioMinPerSec; }
  setSpeed(minPerSec, at = this.now()) { this.o.startBioMin = this.bioMin(at); this.t0 = at; this.o.bioMinPerSec = minPerSec; this.o.bioPerFrame = null; }   // continuous: no jump in biology time
  jump(min, at = this.now()) { this.o.startBioMin = this.bioMin(at) + min; this.t0 = at; if (this.o.bioPerFrame != null) { this.o.startBioMin -= this.count * this.o.bioPerFrame; } }
  // Starts the biology clock again at startBioMin; with bioPerFrame, frame k of the run is at startBioMin + k x bioPerFrame. The frame counter (and with it the noise stream) starts again, so
  // the same row twice shows the same noise.
  restart({ startBioMin = 0, bioPerFrame = null } = {}) { this.o.startBioMin = startBioMin; this.o.bioPerFrame = bioPerFrame; this.t0 = this.now(); this.count = 0; }
  frameIndex(bio = this.bioMin()) { return Math.max(0, Math.min(this.s.n - 1, Math.floor(bio / this.s.dtMin + 1e-9))); }
  sigmaPx(zUm) {                                  // fine pixels
    const dz = Math.abs(zUm - this.o.bestFocusUm), r = this.o.naOverN, tan = r / Math.sqrt(1 - r * r);
    return Math.min(this.o.blurMaxPx, 0.5 * dz * tan * 1000 / this.s.pixelNm);
  }
  lampFactor(step) { return step < 0 ? 1 : (step + 1) / (this.o.lampNominalStep + 1); }
  // Where the view is: -> {b, rx, ry, rw, rh, fx0, fy0 (fine sensor corner on the field), wf, hf, ox, oy (fine window corner)}
  geometry(req) {
    const o = this.o, b = Math.max(1, Math.round(req.bin || 1)), sw = Math.floor(o.sensorW / b), sh = Math.floor(o.sensorH / b);
    let rw = req.rw > 0 ? req.rw : sw, rh = req.rh > 0 ? req.rh : sh, rx = req.rx || 0, ry = req.ry || 0;
    rw = Math.min(rw, sw - rx); rh = Math.min(rh, sh - ry);
    const fx0 = Math.round(this.s.W / 2 - o.sensorW / 2 - ((req.x || 0) - o.originX) * 1000 / this.s.pixelNm), fy0 = Math.round(this.s.H / 2 - o.sensorH / 2 - ((req.y || 0) - o.originY) * 1000 / this.s.pixelNm);
    return { b, rx, ry, rw, rh, fx0, fy0, wf: rw * b, hf: rh * b, ox: fx0 + rx * b, oy: fy0 + ry * b };
  }
  // The expected electrons of the view (Float32Array rw x rh) before the camera: sample window, focus blur, binning, exposure, lamp.
  renderLam(req, frameIdx = this.frameIndex()) {
    const g = this.geometry(req), s = this.s;
    let fine = extract(s.flux(frameIdx), s.W, s.H, g.ox, g.oy, g.wf, g.hf, s.background);
    const sigma = this.sigmaPx(req.z || 0);
    if (sigma > 0.3) fine = gaussBlur(fine, g.wf, g.hf, sigma);
    const lam = binSum(fine, g.wf, g.hf, g.b), k = (req.exp > 0 ? req.exp : this.o.refExposureMs) / this.o.refExposureMs * this.lampFactor(req.lamp ?? -1);
    const out = lam === fine ? Float32Array.from(lam) : lam;
    if (k !== 1) for (let i = 0; i < out.length; i++) out[i] *= k;
    return { lam: out, g, sigma, frameIdx };
  }
  // One frame: {pixels (Uint16Array rw x rh), w, h, hash, entry}.
  render(req) {
    const t = performance.now(), at = this.now(), bio = this.bioMin(at), idx = this.frameIndex(bio), c = this.s.camera;
    const { lam, g, sigma } = this.renderLam(req, idx);
    const cam = { type: c.type, bitDepth: c.bits };
    if (c.type === 'emccd') Object.assign(cam, { qe: c.qe, emGain: c.em_gain, cic: c.cic });
    const gainFactor = 2 ** ((req.gain || 0) / 2);
    const adu = appCamera(this.app.fns, { lam, offset: c.offset, offset_std: c.offset_std, prnu: c.prnu_pct / 100, gain: c.gain_e_per_adu / gainFactor,
      read_noise: c.read_noise_e, seed: c.noise_seed, cam, frame: this.noiseFrame(idx) });
    const top = 2 ** c.bits - 1, pixels = new Uint16Array(adu.length);
    let sat = 0;
    for (let i = 0; i < adu.length; i++) { const v = Math.min(65535, Math.max(0, Math.round(adu[i]))); pixels[i] = v; if (v >= top) sat++; }
    const hash = frameHash(pixels);
    const entry = { n: ++this.count, hash, at, bioMin: bio, frameIdx: idx, stage: { x: req.x || 0, y: req.y || 0, z: req.z || 0 }, exposureMs: req.exp, gain: req.gain || 0, lamp: req.lamp ?? -1,
      bin: g.b, roi: { x: g.rx, y: g.ry, w: g.rw, h: g.rh }, w: g.rw, h: g.rh, ox: g.ox, oy: g.oy, sigmaPx: sigma, satFrac: sat / pixels.length, renderMs: performance.now() - t };
    this.recent.set(hash, entry);
    while (this.recent.size > this.o.logMax) this.recent.delete(this.recent.keys().next().value);
    return { pixels, w: g.rw, h: g.rh, hash, entry };
  }
  // The ground truth of a frame that was rendered: the field's labels at the frame's biology time, cut the way the image was (nearest fine pixel at the
  // centre of each binned pixel; 0 outside the field). -> Uint16Array w x h. The labels are those of the sharp cells (focus blur does not move them).
  labelsFor(entry) {
    const s = this.s, lab = s.labels(entry.frameIdx), b = entry.bin, out = new Uint16Array(entry.w * entry.h), half = b >> 1;
    for (let j = 0; j < entry.h; j++) {
      const fy = entry.oy + j * b + half;
      if (fy < 0 || fy >= s.H) continue;
      for (let i = 0; i < entry.w; i++) { const fx = entry.ox + i * b + half; if (fx >= 0 && fx < s.W) out[j * entry.w + i] = lab[fy * s.W + fx]; }
    }
    return out;
  }
  entryFor(hash) { return this.recent.get(hash) || null; }
  status() { return { frames: this.count, bioMin: this.bioMin(), frameIdx: this.frameIndex(), of: this.s.n, pixelNm: this.s.pixelNm, field: [this.s.W, this.s.H], sensor: [this.o.sensorW, this.o.sensorH] }; }
}

// "x=1.5&y=0&exp=10..." -> the request render() takes (numbers only; anything else is refused).
export function parseRequest(search) {
  const req = {};
  for (const [k, v] of new URLSearchParams(search)) {
    if (!['x', 'y', 'z', 'exp', 'gain', 'bin', 'rx', 'ry', 'rw', 'rh', 'w', 'h', 'lamp'].includes(k)) continue;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${k}=${v} is not a number`);
    req[k] = n;
  }
  return req;
}

// The render server the Java processor calls (GET /frame?x=..&y=..&z=..&exp=..&gain=..&bin=..&rx=..&ry=..&rw=..&rh=..&w=..&h=..&lamp=..): raw uint16 little-endian
// pixels, X-Width / X-Height / X-Hash headers. Local only. onFrame(entry) runs after every frame.
// fps > 0 paces the camera: a frame is answered no sooner than 1 / fps after the one before (setFps() changes it, 0 = as fast as Micro-Manager asks). listen(fn) calls fn(entry)
// after every frame and returns the function that stops it.
export function startMicroscopeServer(scope, { port = 8766, host = '127.0.0.1', onFrame = () => {}, fps = 0 } = {}) {
  const listeners = new Set([onFrame]);
  let period = fps > 0 ? 1000 / fps : 0, nextAt = 0;
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/frame') {
      try {
        if (period) { const now = Date.now(), at = Math.max(now, nextAt); nextAt = at + period; if (at > now) await new Promise(r => setTimeout(r, at - now)); }
        const r = scope.render(parseRequest(u.search));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Width': r.w, 'X-Height': r.h, 'X-Hash': r.hash, 'Cache-Control': 'no-store' });
        res.end(Buffer.from(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength));
        for (const f of listeners) { try { f(r.entry); } catch { /* a listener must never break the camera */ } }
      } catch (e) { res.writeHead(500); res.end(String(e.message || e)); }
      return;
    }
    if (u.pathname === '/state') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(scope.status())); return; }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ port: server.address().port, url: `http://${host}:${server.address().port}`, close: () => new Promise(r => { server.close(r); server.closeAllConnections && server.closeAllConnections(); }),
      setFps: v => { period = v > 0 ? 1000 / v : 0; nextAt = 0; }, listen: fn => { listeners.add(fn); return () => listeners.delete(fn); } }));
  });
}
