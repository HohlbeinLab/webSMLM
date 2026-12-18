#!/usr/bin/env node
// Runs webSMLM's own pure functions for tools/segmodel, so the kit never ports them to Python
// (one source of truth: the watershed, the camera noise chain and the model pre/post-processing
// stay in webSMLM.html). Functions are sliced out of webSMLM.html by name; the allow-list below
// is the contract, and the kit tests fail loudly when a name stops resolving.
//
// Protocol (stdin -> stdout, one request at a time), both directions framed the same way:
//   u32 LE n, n bytes of UTF-8 JSON header, then for every header.arrays[k]:
//   u32 LE byteLength, the raw little-endian bytes.
// A typed array inside header.args/result is written as {"$a": k}.
// Requests: {op:"ping"} | {op:"call", fn, args, out:[argIndex...]} | {op:"echo", args} (returns args: the
// framing test) | {op:"camera", args} (camera() below). Replies: {ok, result} or {ok:false, error}. serve() is
// the one implementation of this protocol; isc-bridge.mjs imports it.
// ping also returns sliced_sha256: the SHA-256 of the sliced camera functions (CAMERA_FUNCTIONS, joined by
// "\n", CRLF read as LF), which keys the synthetic data (spec 13.9.2) where html_sha256 would change with any
// unrelated app edit.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HTML = path.resolve(HERE, '../../../webSMLM.html');

export const APP_FUNCTIONS = [
  'hWatershedLabels',
  'pcg4dInto', 'makeSimNoiseRng', 'simNoiseGauss', 'simNoisePoisson', 'simNoiseGamma', 'applySimCameraNoise',
  'segSelect', 'segPercentile', 'segNormalise', 'segResampleTaps', 'segResample', 'segPadReflect', 'segSizePlan', 'segMinAreaPx',
  'segPostDistanceWatershed', 'segPostFlowTracking', 'segOodWindows', 'segOodScore',
];
// Single-line top-level constants the functions above read.
export const APP_CONSTANTS = ['SEG_DW_SCALE', 'SEG_FLOW_SCALE'];
// The camera chain the synthetic generator runs, in this order (sliced_sha256).
export const CAMERA_FUNCTIONS = ['pcg4dInto', 'makeSimNoiseRng', 'simNoiseGauss', 'simNoisePoisson', 'simNoiseGamma',
  'applySimCameraNoise'];

const DTYPES = { f32: Float32Array, f64: Float64Array, i32: Int32Array, u32: Uint32Array,
                 i16: Int16Array, u16: Uint16Array, i8: Int8Array, u8: Uint8Array };
const DTYPE_OF = new Map(Object.entries(DTYPES).map(([k, C]) => [C, k]));

// A top-level function starts at column 0 with `function name(`; it ends at the first line
// (the start line itself for a one-liner, else a column-0 `}`) where the slice parses on its own.
export function sliceFunction(lines, name) {
  const re = new RegExp('^(async\\s+)?function\\s*\\*?\\s*' + name + '\\s*\\(');
  const i = lines.findIndex(l => re.test(l));
  if (i < 0) throw new Error(`webSMLM.html has no top-level function ${name}()`);
  for (let j = i; j < lines.length; j++) {
    if (j > i && !lines[j].startsWith('}')) continue;
    const src = lines.slice(i, j + 1).join('\n');
    try { new Function(src); return src; } catch { /* not closed yet */ }
  }
  throw new Error(`could not find the end of ${name}() in webSMLM.html`);
}

export function sliceConst(lines, name) {
  const line = lines.find(l => new RegExp('^const\\s+' + name + '\\s*=').test(l));
  if (!line) throw new Error(`webSMLM.html has no top-level single-line const ${name}`);
  return line;
}

export function loadApp(htmlPath = DEFAULT_HTML, names = APP_FUNCTIONS, consts = APP_CONSTANTS) {
  const text = fs.readFileSync(htmlPath, 'utf8');
  const lines = text.replace(/\r\n/g, '\n').split('\n');   // a CRLF and an LF checkout slice alike
  const srcs = [...consts.map(n => sliceConst(lines, n)), ...names.map(n => sliceFunction(lines, n))];
  const fns = new Function(srcs.join('\n') + `\nreturn {${names.join(',')}};`)();
  const m = text.match(/build (\d{4}-\d{2}-\d{2}[a-z]+)/);
  const sha = s => crypto.createHash('sha256').update(s).digest('hex');
  return { fns, sha256: sha(text), build: m ? m[1] : null,
           slicedSha256: sha(CAMERA_FUNCTIONS.map(n => sliceFunction(lines, n)).join('\n')) };
}

function pack(value, arrays) {
  if (ArrayBuffer.isView(value)) {
    const dt = DTYPE_OF.get(value.constructor);
    if (!dt) throw new Error('cannot return a ' + value.constructor.name);
    arrays.push({ dt, shape: [value.length], bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength) });
    return { $a: arrays.length - 1 };
  }
  if (Array.isArray(value)) return value.map(v => pack(v, arrays));
  if (value && typeof value === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(value)) if (typeof v !== 'function') o[k] = pack(v, arrays);
    return o;
  }
  return value === undefined ? null : value;
}

export function unpack(value, arrays) {
  if (Array.isArray(value)) return value.map(v => unpack(v, arrays));
  if (value && typeof value === 'object') {
    if (Object.keys(value).length === 1 && Number.isInteger(value.$a)) return arrays[value.$a];
    const o = {};
    for (const [k, v] of Object.entries(value)) o[k] = unpack(v, arrays);
    return o;
  }
  return value;
}

// The synthetic generator's camera (spec 13.9.3 step 6), composed from the sliced functions so the kit never
// ports them: with noise seed s, offset map = offset + offset_std * simNoiseGauss (frame 1), PRNU map =
// 1 + prnu * simNoiseGauss (frame 2) multiplied into lam (expected electrons, or photons for an EMCCD), then
// applySimCameraNoise at frame a.frame (default 0; a time-lapse uses 3 and up, so its frames never share a stream with
// the two maps, and its fixed pattern stays the same in every frame). Each map pixel draws from its own counter stream
// (u.pixel(i)), as the image does.
// args {lam: f32, offset, offset_std, prnu (a fraction), gain (e-/ADU), read_noise (e-), seed, cam[, frame]} -> ADU (f32).
export function camera(fns, a) {
  const { makeSimNoiseRng, simNoiseGauss, applySimCameraNoise } = fns;
  const img = a.lam, n = img.length, off = new Float32Array(n);
  const u1 = makeSimNoiseRng(a.seed, 1), u2 = makeSimNoiseRng(a.seed, 2);
  for (let i = 0; i < n; i++) {
    u1.pixel(i); off[i] = a.offset + a.offset_std * simNoiseGauss(u1);
    u2.pixel(i); img[i] *= 1 + a.prnu * simNoiseGauss(u2);
  }
  applySimCameraNoise(img, off, a.gain, a.read_noise, a.seed, a.frame ?? 0, a.cam);
  return img;
}

export function handle(app, header, arrays) {
  if (header.op === 'ping') return { html_sha256: app.sha256, build: app.build, functions: Object.keys(app.fns),
                                     sliced_sha256: app.slicedSha256 };
  if (header.op === 'camera') {
    const a = unpack(header.args, arrays);
    if (!(a.lam instanceof Float32Array)) throw new Error('camera: lam must be a float32 array');
    return camera(app.fns, a);
  }
  if (header.op === 'call') {
    const fn = app.fns[header.fn];
    if (!fn) throw new Error(`function ${header.fn} is not on the bridge allow-list`);
    const args = unpack(header.args || [], arrays);
    const ret = fn(...args);
    return { ret, out: (header.out || []).map(k => args[k]) };
  }
  throw new Error('unknown op ' + header.op);
}

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; }

function encodeFrame(header, arrays) {
  const h = Buffer.from(JSON.stringify({ ...header, arrays: arrays.map(a => ({ dtype: a.dt, shape: a.shape })) }), 'utf8');
  const parts = [u32(h.length), h];
  for (const a of arrays) parts.push(u32(a.bytes.byteLength), Buffer.from(a.bytes.buffer, a.bytes.byteOffset, a.bytes.byteLength));
  return Buffer.concat(parts);
}

// The framing loop: handler(header, arrays) answers every op but "echo"; it may be async.
export async function serve(handler) {
  let buf = Buffer.alloc(0), pending = [], pendingLen = 0;
  const take = n => { const out = buf.subarray(0, n); buf = buf.subarray(n); return out; };
  const flush = () => { buf = Buffer.concat([buf, ...pending]); pending = []; pendingLen = 0; };
  // True when a whole unit (u32 n, then n bytes) starts buf. Chunks are joined only once a unit is complete, so a
  // large array costs one copy, not one per 64 KiB chunk.
  const unit = () => {
    if (buf.length < 4) flush();
    if (buf.length < 4) return false;
    const end = 4 + buf.readUInt32LE(0);
    if (buf.length >= end) return true;
    if (buf.length + pendingLen < end) return false;
    flush();
    return true;
  };
  let want = null;   // {header, arrays, specs} while a frame is being assembled
  for await (const chunk of process.stdin) {
    pending.push(chunk); pendingLen += chunk.length;
    for (;;) {
      if (!want) {
        if (!unit()) break;
        const n = buf.readUInt32LE(0); take(4);
        const header = JSON.parse(take(n).toString('utf8'));
        want = { header, arrays: [], specs: header.arrays || [] };
      }
      if (want.arrays.length < want.specs.length) {
        if (!unit()) break;
        const n = buf.readUInt32LE(0); take(4);
        const C = DTYPES[want.specs[want.arrays.length].dtype];
        const copy = new Uint8Array(n); copy.set(take(n));   // aligned copy for the typed view
        want.arrays.push(C ? new C(copy.buffer) : null);
        continue;
      }
      const { header, arrays } = want; want = null;
      let reply, outArrays = [];
      try {
        if (arrays.includes(null)) throw new Error('unknown dtype in request');
        const result = header.op === 'echo' ? unpack(header.args ?? null, arrays) : await handler(header, arrays);
        reply = { id: header.id, ok: true, result: pack(result, outArrays) };
      } catch (e) {
        reply = { id: header.id, ok: false, error: String((e && e.stack) || e) };
        outArrays = [];
      }
      process.stdout.write(encodeFrame(reply, outArrays));
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--html');
  const app = loadApp(i > 0 ? process.argv[i + 1] : DEFAULT_HTML);
  serve((header, arrays) => handle(app, header, arrays)).catch(e => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exit(1); });
}
