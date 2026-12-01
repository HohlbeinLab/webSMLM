// The movie side of the simulated live experiment (tests/livestream/sim-experiment.mjs): making or finding the movie
// (tools/segmodel's `timelapse` command, which prints "timelapse: ready <folder>" last), reading it (uncompressed
// classic TIFFs as the kit writes them), and the perturbations a run can lay on a frame (noise, brightness drift and
// flicker, defocus blur) so the data can leave the distribution the models were trained on.
//
// A movie folder is <dir>/image/NNNNN.tif (uint16 camera counts), optionally <dir>/labels/NNNNN.tif (instance ground
// truth) and, for a simulated one, timelapse.json (pixel size, biology minutes per frame, camera, lineage). A folder of
// real frames needs only image/ and, when it has it, labels/ and a movie.json {pixel_size_nm, dt_min}.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './launch.mjs';

// A missing dataset, tool or model: the caller prints SKIP with this reason and the remedy, never a success.
export class SimSkip extends Error {}

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 16: 8 };

// One image of a classic little-endian TIFF: uncompressed, one sample per pixel, strips in any layout.
// Returns {w, h, bits, data} with data a Uint8Array, Uint16Array, Uint32Array or Float32Array.
export function readTiff(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < 8 || b[0] !== 0x49 || b[1] !== 0x49) throw new Error('readTiff: only little-endian TIFF files are supported');
  if (b.readUInt16LE(2) !== 42) throw new Error('readTiff: only classic TIFF (not BigTIFF) is supported');
  const ifd = b.readUInt32LE(4), n = b.readUInt16LE(ifd), tags = {};
  for (let i = 0; i < n; i++) {
    const o = ifd + 2 + i * 12, tag = b.readUInt16LE(o), type = b.readUInt16LE(o + 2), count = b.readUInt32LE(o + 4);
    const size = TYPE_SIZE[type] * count, at = size <= 4 ? o + 8 : b.readUInt32LE(o + 8);
    const values = [];
    for (let k = 0; k < count; k++) {
      values.push(type === 3 ? b.readUInt16LE(at + 2 * k) : type === 4 ? b.readUInt32LE(at + 4 * k) : b[at + k]);
    }
    tags[tag] = values;
  }
  const one = (tag, dflt) => (tags[tag] ? tags[tag][0] : dflt);
  if (one(259, 1) !== 1) throw new Error('readTiff: compressed TIFF is not supported');
  if (one(277, 1) !== 1) throw new Error('readTiff: only one sample per pixel is supported');
  const w = one(256), h = one(257), bits = one(258, 8), format = one(339, 1);
  const offsets = tags[273], counts = tags[279];
  const total = counts.reduce((s, c) => s + c, 0);
  const ab = new ArrayBuffer(total), bytes = new Uint8Array(ab);
  let at = 0;
  for (let i = 0; i < offsets.length; i++) { bytes.set(b.subarray(offsets[i], offsets[i] + counts[i]), at); at += counts[i]; }
  if (total !== w * h * bits / 8) throw new Error(`readTiff: ${total} data bytes for ${w}x${h} at ${bits} bits`);
  const data = bits === 8 ? bytes : bits === 16 ? new Uint16Array(ab) : format === 3 ? new Float32Array(ab) : new Uint32Array(ab);
  return { w, h, bits, data };
}

// A movie folder. frame(t) -> {name, tiff (the file's own bytes: what a camera chunk carries), image, labels (or null)}.
export function loadMovie(dir) {
  const imgDir = join(dir, 'image');
  if (!existsSync(imgDir)) throw new SimSkip(`${dir} has no image/ folder — pass a movie made by "python tools/segmodel/segmodel.py timelapse" or a folder of frames`);
  const files = readdirSync(imgDir).filter(f => f.toLowerCase().endsWith('.tif')).sort();
  if (!files.length) throw new SimSkip(`${imgDir} holds no .tif frames`);
  const readJson = f => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), 'utf8')) : null);
  const header = readJson('timelapse.json'), extra = readJson('movie.json');
  const first = readTiff(readFileSync(join(imgDir, files[0])));
  const meta = header
    ? { simulated: true, seed: header.seed, pixelNm: header.pixel_size_nm, dtMin: header.dt_min, offset: header.camera.offset,
        bits: header.camera.bits, hash: header.movie_sha256 }
    : { simulated: false, pixelNm: extra?.pixel_size_nm ?? null, dtMin: extra?.dt_min ?? null, offset: 0, bits: first.bits };
  const hasTruth = existsSync(join(dir, 'labels')) && readdirSync(join(dir, 'labels')).length >= files.length;
  return {
    dir, n: files.length, w: first.w, h: first.h, meta, header, hasTruth,
    frame(t) {
      const tiff = readFileSync(join(imgDir, files[t]));
      const labels = hasTruth ? readTiff(readFileSync(join(dir, 'labels', files[t]))).data : null;
      return { name: files[t], tiff, image: readTiff(tiff).data, labels };
    },
  };
}

// --- making the movie --------------------------------------------------------------------------------------------------

const MISSING = /no training environment|needs Node\.js|inSiliScope module|run download first|does not match the sha256|needs Python/;
// Runs the kit's timelapse command (cached: a finished movie is found, not remade) and returns its folder.
// opts: {seed, frames, pixelNm, dtMin, doublingMin, workers, out, log}. Throws SimSkip when Python, Node, the kit's
// training environment or the pinned inSiliScope module is missing, naming what to do.
export function ensureMovie(opts) {
  const python = process.env.WEBSMLM_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const args = [join(repoRoot, 'tools', 'segmodel', 'segmodel.py'), 'timelapse', '--seed', String(opts.seed)];
  for (const [flag, v] of [['--frames', opts.frames], ['--pixel-nm', opts.pixelNm], ['--dt-min', opts.dtMin],
    ['--doubling-min', opts.doublingMin], ['--workers', opts.workers], ['--out', opts.out]]) if (v !== undefined && v !== null) args.push(flag, String(v));
  args.push(...(opts.extraArgs || []));       // e.g. ['--set', 'synth.size_px=64'] (the kit's own options)
  const log = opts.log || (() => {});
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { cwd: repoRoot, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; for (const l of String(d).split(/\r?\n/)) if (l.trim()) log(l); });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => reject(e.code === 'ENOENT'
      ? new SimSkip(`${python} was not found — install Python 3.12 (python.org), or set WEBSMLM_PYTHON to its path`) : e));
    child.on('close', code => {
      const ready = /timelapse: ready (.+?)\s*$/m.exec(out);
      if (code === 0 && ready) return resolve(ready[1]);
      const text = (err || out).trim().split(/\r?\n/).slice(-3).join(' ');
      reject(MISSING.test(err + out)
        ? new SimSkip(`the movie cannot be made: ${text} (see tools/segmodel/README.md: python tools/segmodel/segmodel.py setup, then download)`)
        : new Error(`timelapse failed (exit ${code}): ${text}`));
    });
  });
}

// --- perturbations -----------------------------------------------------------------------------------------------------

export const NO_PERTURB = Object.freeze({ noiseSd: 0, brightnessDriftPct: 0, flickerPct: 0, blurSigmaPx: 0, seed: 1 });

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = u => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());

function blur(src, w, h, sigma) {
  const r = Math.max(1, Math.ceil(3 * sigma)), k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-0.5 * (i / sigma) ** 2); s += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0;
    for (let i = -r; i <= r; i++) a += k[i + r] * src[y * w + Math.min(w - 1, Math.max(0, x + i))];
    tmp[y * w + x] = a;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0;
    for (let i = -r; i <= r; i++) a += k[i + r] * tmp[Math.min(h - 1, Math.max(0, y + i)) * w + x];
    out[y * w + x] = a;
  }
  return out;
}

// The perturbed copy of a uint16 frame (the input itself when p changes nothing). ctx {frameIdx, nFrames, offset, bits}.
// Order is the physical one: defocus blur (optics), then the illumination gain around the camera offset (a linear
// drift over the movie plus a random per-frame flicker, both in per cent), then Gaussian noise (sd in counts), clipped to
// the camera's range. Deterministic: the noise of frame t comes from p.seed and t only.
export function perturbFrame(image, w, h, p, ctx) {
  p = { ...NO_PERTURB, ...p };
  if (!p.noiseSd && !p.brightnessDriftPct && !p.flickerPct && !p.blurSigmaPx) return image;
  const u = mulberry32((p.seed | 0) * 7919 + ctx.frameIdx * 104729);
  let a = p.blurSigmaPx > 0 ? blur(image, w, h, p.blurSigmaPx) : Float32Array.from(image);
  const frac = ctx.nFrames > 1 ? ctx.frameIdx / (ctx.nFrames - 1) : 0;
  const gain = 1 + (p.brightnessDriftPct / 100) * frac + (p.flickerPct / 100) * gauss(u), off = ctx.offset || 0;
  const max = 2 ** (ctx.bits || 16) - 1, out = new Uint16Array(w * h);
  for (let i = 0; i < a.length; i++) {
    const v = off + (a[i] - off) * gain + (p.noiseSd ? p.noiseSd * gauss(u) : 0);
    out[i] = v < 0 ? 0 : v > max ? max : Math.round(v);
  }
  return out;
}

export const describePerturb = p => {
  const q = { ...NO_PERTURB, ...p }, parts = [];
  if (q.noiseSd) parts.push(`noise sd ${q.noiseSd}`);
  if (q.brightnessDriftPct) parts.push(`brightness drift ${q.brightnessDriftPct}%`);
  if (q.flickerPct) parts.push(`flicker ${q.flickerPct}%`);
  if (q.blurSigmaPx) parts.push(`blur sigma ${q.blurSigmaPx} px`);
  return parts.length ? parts.join(', ') : 'none';
};
