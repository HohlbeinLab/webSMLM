#!/usr/bin/env node
// Runs inSiliScope's brightfield engine (the pinned viewer module web/insiliscope_module.js, C ABI 20) for
// tools/segmodel, so the kit never re-implements the optics (spec 13.9.1). The module is evaluated only after
// its sha256 equals the one given on the command line (datasets.toml's); a mismatch exits 1 naming both.
//   node isc-bridge.mjs --module PATH --sha256 HEX
// Protocol: websmlm-bridge.mjs's (serve()). Every op but ping reads its arguments from header.args:
//   {op:"ping"}                        -> {module_sha256, abi, world_version}
//   {op:"pcg4d", args:{a,b,c,d}}       -> Uint32Array(4), isc_pcg4d
//   {op:"grid", args:{spec, upscale}}  -> {nx, ny, slices, z_top_um, object_z_um, sources, upscale, x0, y0}: the
//                                         engine's optics grid for spec with specimen=Slide (no cells: slices,
//                                         z_top_um and object_z_um are the Slide's constant 1, 1.0, 0.5; a scene
//                                         takes its slices from its own rule). spec must give bf-margin-um. upscale
//                                         (optional) is the one the caller expects; without it, the engine's rule
//   {op:"bf", args:{spec, slices, z_top_um, object_z_um, phase, atten}}
//                                      -> {t: Float32Array(w*h), w, h}: isc_bf_begin_phase on the caller's screens,
//                                         then the mean of isc_bf_source_image over all sources in source order
//                                         (empty field = 1)
//   {op:"bf-world", args:{spec}}       -> {t, w, h}: the same mean for spec's own world (the default CellField)
// Screen layout (bf): phase[k*nx*ny + y*nx + x], x fastest, k = 0 the lowest slice, at height object_z_um, the
// next ones dz = z_top_um/slices higher; atten the amplitude factor per element, null = 1; no taper on this path.
// The camera field covers cells [x0, x0 + w*upscale) x [y0, y0 + h*upscale) of the nx x ny screens: the margin
// on the low side of each axis, the FFT padding on the high side (test_bridge pins slice order, layout and origin).
// spec is a flat object of the engine's option names (isc_scope_options: modality, size, pixel-nm, na, z,
// bf-quality, bf-upscale, bf-margin-um, bf-condenser-na, bf-wavelength-nm, bf-n-medium, bf-aberrations, seed, ...).
// The C ABI (inSiliScope cli/scope_wasm.cpp at the pinned commit):
//   isc_bf_begin(spec, defer, err, errLen): defer != 0 leaves the per-source propagation to helper workers (the
//     viewer's movie split); 0, as here, keeps it in this session, which then answers isc_bf_source_image itself;
//   isc_bf_begin_phase(spec, slices, zTopUm f64, objectZUm f64, phase f32*, atten f32* | 0, n, err, errLen): the
//     scene from caller screens, no world; both return a handle > 0, or -1 with the reason in err;
//   isc_bf_info(h, i32[9] {w, h, frames, sources, slices, nx, ny, hasAtten, imageCached}, f64[2] {zTop, objectZ})
//     -> 0 | -1;
//   isc_bf_source_image(h, source, f32[w*h]) -> 0 | -1; isc_bf_end(h);
//   isc_pcg4d(a, b, c, d, u32[4]); isc_abi_version(); isc_world_version() -> char*.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, unpack } from './websmlm-bridge.mjs';

const ERR_LEN = 1024;

export async function loadModule(file, want) {
  const bytes = fs.readFileSync(file);
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (got !== want) throw new Error(`isc-bridge: ${file} has sha256 ${got}, datasets.toml pins ${want}`);
  // The file sets self.ISC_MODULE_SRC; that text defines createInsiliscope (inSiliScope's own Node loading).
  const scope = {};
  new Function('self', bytes.toString('utf8'))(scope);
  const M = await new Function(scope.ISC_MODULE_SRC + '\nreturn createInsiliscope;')()({});
  return { M, sha256: got, options: optionDefaults(M) };
}

// isc_scope_options: one line per option, "name<TAB>default<TAB>description...".
function optionDefaults(M) {
  const n = 1 << 20, p = M._malloc(n) >>> 0;
  try {
    M._isc_scope_options(p, n);
    return new Map(M.UTF8ToString(p).split('\n').filter(Boolean).map(l => l.split('\t')).map(f => [f[0], f[1]]));
  } finally { M._free(p); }
}

function specText(spec, extra = {}) {
  return Object.entries({ ...spec, ...extra }).map(([k, v]) => {
    if (!/^[a-z][a-z0-9.-]*$/.test(k)) throw new Error(`spec: bad option name ${JSON.stringify(k)}`);
    const t = typeof v === 'number' && Number.isFinite(v) ? String(v)
      : typeof v === 'string' && /^[A-Za-z0-9_.+-]+$/.test(v) ? v : null;
    if (t === null) throw new Error(`spec: bad value for ${k}: ${JSON.stringify(v)}`);
    return `${k}=${t}`;
  }).join(' ');
}

// The engine's FFT size, FastSize(n, 2): the smallest even 2^a 3^b 5^c >= n.
function fastSize(n) {
  for (let m = n + (n & 1); ; m += 2) {
    let k = m;
    for (const p of [2, 3, 5]) while (k % p === 0) k /= p;
    if (k === 1) return m;
  }
}

export function makeHandler({ M, sha256, options }) {
  const malloc = n => M._malloc(n) >>> 0;
  const cstr = (alloc, s) => { const n = M.lengthBytesUTF8(s) + 1, p = alloc(n); M.stringToUTF8(s, p, n); return p; };
  const num = (spec, k) => Number(spec[k] ?? options.get(k));

  // Runs fn(alloc) and frees every allocation and the begun handle afterwards, also on an error.
  function withHeap(fn) {
    const ptrs = [], hs = [];
    const alloc = n => { const p = malloc(n); ptrs.push(p); return p; };
    try { return fn(alloc, h => { hs.push(h); return h; }); }
    finally { hs.forEach(h => M._isc_bf_end(h)); ptrs.forEach(p => M._free(p)); }
  }
  function begin(name, call, err) {
    M.HEAPU8[err] = 0;
    const h = call();
    if (h <= 0) throw new Error(`${name}: ${M.UTF8ToString(err) || 'failed'}`);
    return h;
  }
  function info(h, alloc) {
    const ip = alloc(4 * 9), dp = alloc(16);
    if (M._isc_bf_info(h, ip, dp) !== 0) throw new Error('isc_bf_info failed');
    const [w, hgt, , sources, slices, nx, ny] = M.HEAP32.subarray(ip >>> 2, (ip >>> 2) + 8);
    const [zTop, objectZ] = M.HEAPF64.subarray(dp >>> 3, (dp >>> 3) + 2);
    return { w, hgt, sources, slices, nx, ny, zTop, objectZ };
  }
  // The mean over all sources, summed in float64 in source order.
  function meanImage(h, alloc) {
    const g = info(h, alloc), n = g.w * g.hgt, img = alloc(4 * n), acc = new Float64Array(n);
    for (let s = 0; s < g.sources; s++) {
      if (M._isc_bf_source_image(h, s, img) !== 0) throw new Error(`isc_bf_source_image failed for source ${s}`);
      const a = M.HEAPF32.subarray(img >>> 2, (img >>> 2) + n);
      for (let i = 0; i < n; i++) acc[i] += a[i];
    }
    const t = new Float32Array(n);
    for (let i = 0; i < n; i++) t[i] = acc[i] / g.sources;
    return { t, w: g.w, h: g.hgt };
  }

  return function handle(header, arrays) {
    const a = unpack(header.args ?? {}, arrays);
    switch (header.op) {
      case 'ping':
        return { module_sha256: sha256, abi: M._isc_abi_version(), world_version: M.UTF8ToString(M._isc_world_version()) };
      case 'pcg4d': return withHeap(alloc => {
        const p = alloc(16);
        M._isc_pcg4d(a.a, a.b, a.c, a.d, p);
        return M.HEAPU32.slice(p >>> 2, (p >>> 2) + 4);
      });
      case 'grid': return withHeap((alloc, own) => {
        const margin = Number(a.spec['bf-margin-um']);
        if (!(margin > 0)) throw new Error('grid: spec must give bf-margin-um > 0 (the engine does not report the margin it takes from bf-quality)');
        const err = alloc(ERR_LEN);
        const h = own(begin('isc_bf_begin', () => M._isc_bf_begin(cstr(alloc, specText(a.spec, { specimen: 'Slide' })), 0, err, ERR_LEN), err));
        const g = info(h, alloc);
        // The engine reports neither the upscale nor the field origin, so both come from its rules (option text;
        // research-e section 2): bf-upscale (0 = 1) raised while the pitch exceeds lambda / (4 n_medium); a margin of
        // ceil(margin / pitch) cells on the low side of each axis (1e-9 absorbs the rounding of an exact quotient);
        // n = fastSize(size * up + 2 * margin cells). The grid the engine chose must equal that on both axes.
        const px = num(a.spec, 'pixel-nm'), lim = num(a.spec, 'bf-wavelength-nm') / (4 * num(a.spec, 'bf-n-medium'));
        let up = a.upscale;
        if (up == null) {
          up = Math.max(1, num(a.spec, 'bf-upscale') || 1);
          while (px / up > lim) up++;
        }
        const m = Math.ceil(margin * 1000 * up / px - 1e-9), nx = fastSize(g.w * up + 2 * m), ny = fastSize(g.hgt * up + 2 * m);
        if (g.nx !== nx || g.ny !== ny)
          throw new Error(`grid: the engine chose ${g.nx} x ${g.ny} cells; upscale ${up} with a ${m}-cell margin gives ${nx} x ${ny}`);
        return { nx, ny, slices: g.slices, z_top_um: g.zTop, object_z_um: g.objectZ, sources: g.sources, upscale: up, x0: m, y0: m };
      });
      case 'bf': return withHeap((alloc, own) => {
        const { phase, atten } = a;
        if (!(phase instanceof Float32Array)) throw new Error('bf: phase must be a float32 array');
        if (atten != null && !(atten instanceof Float32Array && atten.length === phase.length))
          throw new Error(`bf: atten must be null or a float32 array as long as phase (${phase.length})`);
        const err = alloc(ERR_LEN), spec = cstr(alloc, specText(a.spec));
        const pp = alloc(4 * phase.length); M.HEAPF32.set(phase, pp >>> 2);
        let ap = 0;
        if (atten != null) { ap = alloc(4 * atten.length); M.HEAPF32.set(atten, ap >>> 2); }
        const h = own(begin('isc_bf_begin_phase', () => M._isc_bf_begin_phase(spec, a.slices, a.z_top_um, a.object_z_um,
          pp, ap, phase.length, err, ERR_LEN), err));
        return meanImage(h, alloc);
      });
      case 'bf-world': return withHeap((alloc, own) => {
        const err = alloc(ERR_LEN);
        const h = own(begin('isc_bf_begin', () => M._isc_bf_begin(cstr(alloc, specText(a.spec)), 0, err, ERR_LEN), err));
        return meanImage(h, alloc);
      });
    }
    throw new Error('unknown op ' + header.op);
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const fail = e => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exit(1); };
  if (!arg('--module') || !arg('--sha256')) fail('usage: node isc-bridge.mjs --module PATH --sha256 HEX');
  loadModule(arg('--module'), arg('--sha256')).then(mod => serve(makeHandler(mod))).catch(fail);
}
