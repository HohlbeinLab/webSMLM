// The movie side of the simulated live experiment (tests/livestream/sim-experiment.mjs): making or finding the movie
// (tools/segmodel's `timelapse` command, which prints "timelapse: ready <folder>" last), reading it (uncompressed
// classic TIFFs as the kit writes them), and the perturbations a run can lay on a frame (noise, brightness drift and
// flicker, defocus blur) so the data can leave the distribution the models were trained on.
//
// A movie folder is <dir>/image/NNNNN.tif (uint16 camera counts), optionally <dir>/labels/NNNNN.tif (instance ground
// truth) and, for a simulated one, timelapse.json (pixel size, biology minutes per frame, camera, lineage). A folder of
// real frames needs only image/ and, when it has it, labels/ and a movie.json {pixel_size_nm, dt_min}.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { repoRoot } from './launch.mjs';

// The hash that decides which movie frame a received frame is: SHA-1 of the uint16 pixels (little endian), first 16 hex digits. The page computes the same
// over a frame it received (sim-page.mjs installArrivalHook), so a frame is identified by its pixels, never by when it arrived.
export const frameHash = a => { const u = a instanceof Uint16Array ? a : Uint16Array.from(a); return createHash('sha1').update(Buffer.from(u.buffer, u.byteOffset, u.byteLength)).digest('hex').slice(0, 16); };   // an 8-bit frame is hashed as 16-bit, as the page does

// A missing dataset, tool or model: the caller prints SKIP with this reason and the remedy, never a success.
export class SimSkip extends Error {}

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 16: 8 };

// One image of a classic little-endian TIFF: uncompressed, one sample per pixel, strips in any layout.
// Returns {w, h, bits, data} with data a Uint8Array, Uint16Array, Uint32Array or Float32Array.
function ifdTags(b) {
  const le = b.length >= 8 && b[0] === 0x49 && b[1] === 0x49, be = b.length >= 8 && b[0] === 0x4d && b[1] === 0x4d;
  if (!le && !be) throw new Error('readTiff: not a TIFF file');
  const r16 = o => (le ? b.readUInt16LE(o) : b.readUInt16BE(o)), r32 = o => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  if (r16(2) !== 42) throw new Error('readTiff: only classic TIFF (not BigTIFF) is supported');
  const ifd = r32(4), n = r16(ifd), tags = {};
  for (let i = 0; i < n; i++) {
    const o = ifd + 2 + i * 12, tag = r16(o), type = r16(o + 2), count = r32(o + 4);
    const size = TYPE_SIZE[type] * count, at = size <= 4 ? o + 8 : r32(o + 8);
    const values = [];
    for (let k = 0; k < count; k++) values.push(type === 3 ? r16(at + 2 * k) : type === 4 ? r32(at + 4 * k) : b[at + k]);
    tags[tag] = values;
  }
  return { tags, le };
}

// Size and layout of a TIFF's first image without decoding it: {w, h, bits, compression, samples, decodable} (decodable: readTiff() reads it).
export function tiffInfo(buf) {
  const { tags: t } = ifdTags(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)), one = (tag, d) => (t[tag] ? t[tag][0] : d);
  const info = { w: one(256), h: one(257), bits: one(258, 8), compression: one(259, 1), samples: one(277, 1) };
  return { ...info, decodable: info.compression === 1 && info.samples === 1 };
}

export function readTiff(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const { tags, le } = ifdTags(b);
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
  if (!le && bits > 8) for (let i = 0; i + bits / 8 <= total; i += bits / 8) bytes.subarray(i, i + bits / 8).reverse();   // big-endian samples to the host's order
  const data = bits === 8 ? bytes : bits === 16 ? new Uint16Array(ab) : format === 3 ? new Float32Array(ab) : new Uint32Array(ab);
  return { w, h, bits, data };
}

// A movie folder. frame(t) -> {name, tiff (the file's own bytes: what a camera chunk carries), image (null for a TIFF readTiff() cannot
// decode: compressed or colour; such frames can be streamed and segmented but not perturbed), labels (or null)}.
// A folder without image/ whose .tif files lie directly in it (the owner's mother-machine set: t000.tif ...) is read in place.
export function loadMovie(dir) {
  const imgDir = existsSync(join(dir, 'image')) ? join(dir, 'image') : dir;
  if (!existsSync(dir)) throw new SimSkip(`${dir} does not exist`);
  const files = readdirSync(imgDir).filter(f => f.toLowerCase().endsWith('.tif')).sort();
  if (!files.length) throw new SimSkip(`${imgDir} holds no .tif frames — pass a movie made by "python tools/segmodel/segmodel.py timelapse" or a folder of frames (image/NNNNN.tif)`);
  const readJson = f => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), 'utf8')) : null);
  const header = readJson('timelapse.json'), extra = readJson('movie.json');
  const first = tiffInfo(readFileSync(join(imgDir, files[0])));
  const meta = header
    ? { simulated: true, seed: header.seed, pixelNm: header.pixel_size_nm, dtMin: header.dt_min, offset: header.camera.offset,
        bits: header.camera.bits, hash: header.movie_sha256, decodable: true }
    : { simulated: false, pixelNm: extra?.pixel_size_nm ?? null, dtMin: extra?.dt_min ?? null, offset: 0, bits: first.bits, decodable: first.decodable,
        refSet: extra?.ref_set ?? null, label: extra?.label ?? null };
  const hasTruth = existsSync(join(dir, 'labels')) && readdirSync(join(dir, 'labels')).length >= files.length;
  return {
    dir, n: files.length, w: first.w, h: first.h, meta, header, hasTruth,
    frame(t) {
      const tiff = readFileSync(join(imgDir, files[t]));
      const labels = hasTruth ? readTiff(readFileSync(join(dir, 'labels', files[t]))).data : null;
      return { name: files[t], tiff, image: meta.decodable ? readTiff(tiff).data : null, labels };
    },
  };
}

// --- real frames ---------------------------------------------------------------------------------------------------------------------

// The 15 held-out DeepBacs E. coli brightfield test frames (human instance masks, 8-bit), written as a movie folder (image/, labels/, movie.json)
// under temp/sim-real/ from the dataset zip the kit already downloaded and from the kit's own split file. Two presentations, as the kit has them:
// `px158` (the default: every second pixel of each axis, 512x512 at 158 nm/px, the raw sampling and what the model file's recorded DeepBacs number
// is for) and `px79` (as given, 1024x1024 at 79 nm/px: a 2x enlargement of the raw frames that looks unlike any native 79 nm/px image, which the
// app and the kit both find hard). They are not a time series: the folder lists them by field and frame. SKIP when the zip is absent
// (python tools/segmodel/segmodel.py download fetches it) or when numpy and tifffile (the kit's training environment) are not at hand.
export function ensureDeepbacs(presentation = 'px158') {
  if (!['px158', 'px79'].includes(presentation)) throw new Error(`unknown DeepBacs presentation ${presentation}`);
  const zip = join(repoRoot, 'temp', 'segmodel', 'data', 'raw', 'deepbacs-ecoli-bf', 'DeepBacs_Data_Segmentation_E.coli_Brightfield_dataset.zip');
  const split = join(repoRoot, 'tools', 'segmodel', 'deepbacs-ecoli-bf-split.json');
  const out = join(repoRoot, 'temp', 'sim-real', `deepbacs-test-${presentation}`);
  if (existsSync(join(out, 'movie.json')) && existsSync(join(out, 'image'))) return out;
  if (!existsSync(zip) || !existsSync(split)) throw new SimSkip(`the DeepBacs zip ${zip} is not there — run python tools/segmodel/segmodel.py download (it is a public dataset, 555 MB)`);
  const venv = process.env.WEBSMLM_SEGMODEL_VENV || join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'webSMLM', 'segmodel', 'venv-train');
  const venvPy = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const python = process.env.WEBSMLM_PYTHON || (existsSync(venvPy) ? venvPy : process.platform === 'win32' ? 'python' : 'python3');
  const code = `import io, json, sys, zipfile, pathlib\nimport numpy as np, tifffile\n`
    + `d = json.load(open(sys.argv[1], encoding='utf-8')); z = zipfile.ZipFile(sys.argv[2]); out = pathlib.Path(sys.argv[3]); step = 2 if sys.argv[4] == 'px158' else 1\n`
    + `fr = sorted((f for f in d['frames'] if f['role'] == 'test'), key=lambda f: (f['field'], f['frame']))\n`
    + `(out / 'image').mkdir(parents=True, exist_ok=True); (out / 'labels').mkdir(exist_ok=True)\n`
    + `for k, f in enumerate(fr):\n    for member, sub in ((f['image_member'], 'image'), (f['labels_member'], 'labels')):\n`
    + `        a = tifffile.imread(io.BytesIO(z.read(member)))[::step, ::step]\n        tifffile.imwrite(out / sub / f'{k:05d}.tif', np.ascontiguousarray(a))\n`
    + `(out / 'movie.json').write_text(json.dumps({'pixel_size_nm': d['native_pixel_size_nm'] * step, 'dt_min': None, 'ref_set': 'deepbacs-ecoli-bf-test',\n`
    + `  'label': 'DeepBacs E. coli brightfield, the held-out test frames, ' + sys.argv[4], 'frames': [f['id'] for f in fr]}), encoding='utf-8')\nprint(len(fr))`;
  const r = spawnSync(python, ['-I', '-c', code, split, zip, out, presentation], { encoding: 'utf8' });
  if (r.error) throw new SimSkip(`${python} was not found — install Python 3.12, or set WEBSMLM_PYTHON`);
  if (r.status !== 0) {
    const msg = (r.stderr || '').trim().split('\n').pop();
    throw /No module named/.test(msg) ? new SimSkip(`the DeepBacs frames need numpy and tifffile (the kit's training environment): ${msg} — run python tools/segmodel/segmodel.py setup`) : new Error(`extracting the DeepBacs test frames failed: ${msg}`);
  }
  return out;
}

// The owner's mother-machine set (CTC train/02: t000.tif ... t174.tif, LZW RGB, 39x337 px), read in place; nothing is copied. No ground truth is
// used (the set's masks are sparse), so a run measures timing and counts only. SKIP when the folder is absent.
export function mothermachineDir() {
  const dir = process.env.WEBSMLM_MOTHER_MACHINE_DIR || join(homedir(), 'projects', 'bacterial_segmentation_dataset', 'CTC', 'CTC', 'train', '02');
  if (!existsSync(dir)) throw new SimSkip(`the mother-machine set ${dir} is not there — set WEBSMLM_MOTHER_MACHINE_DIR to the CTC train/02 folder (a private set)`);
  return dir;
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
  const max = 2 ** (ctx.bits || 16) - 1, out = new Uint16Array(w * h);      // an 8-bit movie is clipped to 0-255 and sent as 16-bit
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
