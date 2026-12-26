// Spot-detection kernels of webSMLM (MODULE: detect), AssemblyScript with SIMD; build.mjs compiles and embeds them.
// They return exactly what the JavaScript filters in webSMLM.html return, bit for bit (tests/cpu/test-detect-wasm.mjs):
// samples are f32, every sum and product is f64 in the JavaScript's order. Speed comes from SIMD and from working in a
// few rows at a time (ring buffers in `scr`) instead of whole frames.
// Memory is laid out by the caller, wasmDetect(): img and out are w·h f32 with 64 spare bytes after them, scr as noted
// per function. Rows are written in blocks of 4 samples, so a row may spill up to 3 samples into the next one: always
// one that is still to be written, or whose input was already read. The caller guarantees w,h ≥ 2·radius + 4.

@inline function lo(v: v128): v128 { return f64x2.promote_low_f32x4(v); }
@inline function hi(v: v128): v128 { return f64x2.promote_low_f32x4(i64x2.shuffle(v, v, 1, 1)); }
@inline function pack(a: v128, b: v128): v128 { return i64x2.shuffle(f32x4.demote_f64x2_zero(a), f32x4.demote_f64x2_zero(b), 0, 2); }
@inline function mirror(v: i32, n: i32): i32 { return v < 0 ? -v : v >= n ? 2 * n - 2 - v : v; }
@inline function row(base: usize, i: i32, rs: usize): usize { return base + <usize>i * rs; }

// dst[x] = K0·p[0][x] + Σ_i Ki·(p[2i−1][x] + p[2i][x]), x < w; tbl holds the row pointers p, K the f64 weights.
function taps(tbl: usize, dst: usize, w: i32, K: usize, rad: i32): void {
  const m = <usize>w << 2, c = load<usize>(tbl), k0 = v128.load64_splat(K);
  for (let x: usize = 0; x < m; x += 16) {
    const v = v128.load(c + x);
    let a = f64x2.mul(k0, lo(v)), b = f64x2.mul(k0, hi(v));
    for (let i = 1; i <= rad; i++) {
      const t = tbl + (<usize>i << 3), p = v128.load(load<usize>(t - 4) + x), q = v128.load(load<usize>(t) + x), k = v128.load64_splat(K + (<usize>i << 3));
      a = f64x2.add(a, f64x2.mul(k, f64x2.add(lo(p), lo(q))));
      b = f64x2.add(b, f64x2.mul(k, f64x2.add(hi(p), hi(q))));
    }
    v128.store(dst + x, pack(a, b));
  }
}
// One row convolved along x with taps `step` samples apart: src is copied to `line` with its edges mirrored.
function rowConv(src: usize, dst: usize, w: i32, K: usize, rad: i32, step: i32, line: usize, tbl: usize): void {
  const p = rad * step, o = line + (<usize>p << 2), e = o + (<usize>(w - 1) << 2), s = src + (<usize>(w - 1) << 2);
  memory.copy(o, src, <usize>w << 2);
  for (let i: usize = 4, n = <usize>p << 2; i <= n; i += 4) { store<f32>(o - i, load<f32>(src + i)); store<f32>(e + i, load<f32>(s - i)); }
  store<usize>(tbl, o);
  for (let i = 1; i <= rad; i++) { const d = <usize>(i * step) << 2, t = tbl + (<usize>i << 3); store<usize>(t - 4, o - d); store<usize>(t, o + d); }
  taps(tbl, dst, w, K, rad);
}
// Row y convolved along y, from rows held in a ring of `ring` rows.
function colConv(buf: usize, ring: i32, rs: usize, y: i32, h: i32, dst: usize, w: i32, K: usize, rad: i32, step: i32, tbl: usize): void {
  store<usize>(tbl, row(buf, y % ring, rs));
  for (let i = 1; i <= rad; i++) {
    const t = tbl + (<usize>i << 3);
    store<usize>(t - 4, row(buf, mirror(y - i * step, h) % ring, rs)); store<usize>(t, row(buf, mirror(y + i * step, h) % ring, rs));
  }
  taps(tbl, dst, w, K, rad);
}

// Separable symmetric convolution (blurInto()), radius rad, weights K. dst may be src.
// scr: (2·rad+1)·4 + (2·rad+2)·rs + rs + 8·rad bytes, rs = 4·w rounded up to 16.
export function conv(src: usize, dst: usize, w: i32, h: i32, K: usize, rad: i32, scr: usize): void {
  const rs = <usize>((w + 3) & ~3) << 2, ring = 2 * rad + 1, tbl = scr, buf = tbl + <usize>((ring + 3) & ~3) * 4, line = buf + <usize>ring * rs, ws = <usize>w << 2;
  for (let y = 0, n = 0; y < h; y++) {
    for (const t = min(y + rad, h - 1); n <= t; n++) rowConv(row(src, n, ws), row(buf, n % ring, rs), w, K, rad, 1, line, tbl);
    colConv(buf, ring, rs, y, h, row(dst, y, ws), w, K, rad, 1, tbl);
  }
}
// À trous wavelet plane V1 − V2 (waveletBP()): V1 = img smoothed with K (rad 2), V2 = V1 smoothed with K at twice the
// spacing. scr: 25 rows of rs bytes + 128.
export function wavelet(img: usize, out: usize, w: i32, h: i32, K: usize, scr: usize): void {
  const rs = <usize>((w + 3) & ~3) << 2, ws = <usize>w << 2, tbl = scr, A = tbl + 32, V1 = A + 5 * rs, B = V1 + 9 * rs, V2 = B + 9 * rs, line = V2 + rs;
  for (let y = 0, a = 0, b = 0; y < h; y++) {
    for (const t = min(y + 4, h - 1); b <= t; b++) {
      for (const u = min(b + 2, h - 1); a <= u; a++) rowConv(row(img, a, ws), row(A, a % 5, rs), w, K, 2, 1, line, tbl);
      const v = row(V1, b % 9, rs);
      colConv(A, 5, rs, b, h, v, w, K, 2, 1, tbl);
      rowConv(v, row(B, b % 9, rs), w, K, 2, 2, line, tbl);
    }
    colConv(B, 9, rs, y, h, V2, w, K, 2, 2, tbl);
    const v = row(V1, y % 9, rs), o = row(out, y, ws);
    for (let x: usize = 0; x < ws; x += 16) v128.store(o + x, f32x4.sub(v128.load(v + x), v128.load(V2 + x)));
  }
}

// Running-sum mean of 2r+1 samples along x (boxH()), one row or four at once (four independent sums keep the adder busy).
@inline function boxRow(s: usize, d: usize, w: i32, r: i32, nm: f64): void {
  let a: f64 = 0;
  for (let i = -r; i <= r; i++) a += <f64>load<f32>(s + (<usize>mirror(i, w) << 2));
  store<f32>(d, <f32>(a * nm));
  for (let x = 1; x < w; x++) {
    a += <f64>load<f32>(s + (<usize>mirror(x + r, w) << 2)) - <f64>load<f32>(s + (<usize>mirror(x - r - 1, w) << 2));
    store<f32>(d + (<usize>x << 2), <f32>(a * nm));
  }
}
function boxRows4(s: usize, ss: usize, d0: usize, d1: usize, d2: usize, d3: usize, w: i32, r: i32, nm: f64): void {
  const s1 = s + ss, s2 = s1 + ss, s3 = s2 + ss, k = f64x2.splat(nm);
  let a = f64x2.splat(0), b = a;
  for (let i = -r; i <= r; i++) {
    const p = <usize>mirror(i, w) << 2;
    a = f64x2.add(a, f64x2.promote_low_f32x4(v128.load32_lane(s1 + p, v128.load32_zero(s + p), 1)));
    b = f64x2.add(b, f64x2.promote_low_f32x4(v128.load32_lane(s3 + p, v128.load32_zero(s2 + p), 1)));
  }
  for (let x = 0; ; ) {
    const o = <usize>x << 2, v = pack(f64x2.mul(a, k), f64x2.mul(b, k));
    v128.store32_lane(d0 + o, v, 0); v128.store32_lane(d1 + o, v, 1); v128.store32_lane(d2 + o, v, 2); v128.store32_lane(d3 + o, v, 3);
    if (++x >= w) break;
    const p = <usize>mirror(x + r, w) << 2, q = <usize>mirror(x - r - 1, w) << 2;
    a = f64x2.add(a, f64x2.sub(f64x2.promote_low_f32x4(v128.load32_lane(s1 + p, v128.load32_zero(s + p), 1)), f64x2.promote_low_f32x4(v128.load32_lane(s1 + q, v128.load32_zero(s + q), 1))));
    b = f64x2.add(b, f64x2.sub(f64x2.promote_low_f32x4(v128.load32_lane(s3 + p, v128.load32_zero(s2 + p), 1)), f64x2.promote_low_f32x4(v128.load32_lane(s3 + q, v128.load32_zero(s2 + q), 1))));
  }
}
// Box mean of (2r+1)² samples, r ≥ 1 (boxH() then boxV()). dst may be src. scr: (2r+5) rows of rs bytes + 2·rs (the
// column sums, f64).
export function box(src: usize, dst: usize, w: i32, h: i32, r: i32, scr: usize): void {
  const rs = <usize>((w + 3) & ~3) << 2, ws = <usize>w << 2, ring = 2 * r + 5, sum = scr, buf = sum + 2 * rs, nm = 1.0 / <f64>(2 * r + 1), k = f64x2.splat(nm);
  memory.fill(sum, 0, 2 * rs);
  for (let y = 0, n = 0; y < h; y++) {
    while (n <= min(y + r, h - 1)) {
      const s = row(src, n, ws);
      if (n + 4 <= h) { boxRows4(s, ws, row(buf, n % ring, rs), row(buf, (n + 1) % ring, rs), row(buf, (n + 2) % ring, rs), row(buf, (n + 3) % ring, rs), w, r, nm); n += 4; }
      else { boxRow(s, row(buf, n % ring, rs), w, r, nm); n++; }
    }
    const o = row(dst, y, ws);
    if (y == 0) {
      for (let i = -r; i <= r; i++) {
        const p = row(buf, mirror(i, h) % ring, rs);
        for (let x: usize = 0; x < ws; x += 8) { const t = sum + 2 * x; v128.store(t, f64x2.add(v128.load(t), f64x2.promote_low_f32x4(v128.load64_zero(p + x)))); }
      }
      for (let x: usize = 0; x < ws; x += 16) v128.store(o + x, pack(f64x2.mul(v128.load(sum + 2 * x), k), f64x2.mul(v128.load(sum + 2 * x, 16), k)));
    } else {
      const p = row(buf, mirror(y + r, h) % ring, rs), q = row(buf, mirror(y - r - 1, h) % ring, rs);
      for (let x: usize = 0; x < ws; x += 16) {
        const t = sum + 2 * x, u = v128.load(p + x), v = v128.load(q + x);
        const a = f64x2.add(v128.load(t), f64x2.sub(lo(u), lo(v))), b = f64x2.add(v128.load(t, 16), f64x2.sub(hi(u), hi(v)));
        v128.store(t, a); v128.store(t, b, 16);
        v128.store(o + x, pack(f64x2.mul(a, k), f64x2.mul(b, k)));
      }
    }
  }
}
// a −= b over n samples.
export function sub(a: usize, b: usize, n: i32): void {
  for (let i: usize = 0, m = <usize>n << 2; i < m; i += 16) v128.store(a + i, f32x4.sub(v128.load(a + i), v128.load(b + i)));
}

// Local maxima of f, no sample within r greater, nor equal and before it in reading order (isLocalMax()), as pixel indices in list (at most w·h); returns their number.
// stat = 1: threshold mean + k·σ, samples ≥ it pass (findMaxima()); 0: k itself, samples > it pass (findMaximaUniform()).
export function maxima(f: usize, w: i32, h: i32, k: f64, stat: i32, border: i32, r: i32, list: usize): i32 {
  const n = w * h, rs = <usize>w << 2;
  let thr = k;
  if (stat) {
    let s = f64x2.splat(0), t = s, p = s, q = s; const m = n & ~3;
    for (let i: usize = 0, e = <usize>m << 2; i < e; i += 16) {
      const v = v128.load(f + i), a = lo(v), b = hi(v);
      s = f64x2.add(s, a); t = f64x2.add(t, b); p = f64x2.add(p, f64x2.mul(a, a)); q = f64x2.add(q, f64x2.mul(b, b));
    }
    s = f64x2.add(s, t); p = f64x2.add(p, q);
    let sum = f64x2.extract_lane(s, 0) + f64x2.extract_lane(s, 1), sq = f64x2.extract_lane(p, 0) + f64x2.extract_lane(p, 1);
    for (let i = m; i < n; i++) { const v = <f64>load<f32>(f + (<usize>i << 2)); sum += v; sq += v * v; }
    const mean = sum / n, varr = max<f64>(0, sq / n - mean * mean);
    if (varr == 0) return 0;
    thr = mean + k * sqrt(varr);
  }
  const T = f64x2.splat(thr); let c = 0;
  for (let y = max(border, 0); y < h - border; y++) {
    for (let x = max(border, 0); x < w - border; x += 4) {
      const i = y * w + x, v = v128.load(f + (<usize>i << 2)), a = lo(v), b = hi(v);
      let bits = stat ? i64x2.bitmask(f64x2.lt(a, T)) | (i64x2.bitmask(f64x2.lt(b, T)) << 2) : ~(i64x2.bitmask(f64x2.gt(a, T)) | (i64x2.bitmask(f64x2.gt(b, T)) << 2));
      bits = ~bits & ((1 << min(4, w - border - x)) - 1);
      for (; bits; bits &= bits - 1) {
        const j = ctz(bits);
        if (isMax(f, rs, w, h, x + j, y, r)) { store<i32>(list + (<usize>c << 2), i + j); c++; }
      }
    }
  }
  return c;
}
function isMax(f: usize, rs: usize, w: i32, h: i32, x: i32, y: i32, r: i32): bool {
  const g = load<f32>(f + <usize>y * rs + (<usize>x << 2)), x0 = max(x - r, 0), x1 = min(x + r, w - 1);
  // nearest rows first: a sample that is not a maximum nearly always has a greater one next to it
  for (let d = 0; d <= r; d++) for (let s = d ? -1 : 1; s <= 1; s += 2) {
    const v = y + s * d; if (v < 0 || v >= h) continue;
    const p = f + <usize>v * rs;
    for (let u = x0; u <= x1; u++) { const q = load<f32>(p + (<usize>u << 2)); if (q > g || (q == g && (v < y || (v == y && u < x)))) return false; }
  }
  return true;
}
