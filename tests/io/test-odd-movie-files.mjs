#!/usr/bin/env node
// Movie files off the beaten track, written here with known pixel values: every
// one either reads correctly or is refused with a reason, never read wrongly.
//   TIFF: signed and 32-bit integers, old-style deflate, LZW filling its code
//   table, a compressed frame above the 16 MB probe, pages of different size or
//   depth, previews, strips out of order or apart, metadata after the pixels,
//   file selections mixing one and several frames, floats without a value (NaN).
//   ND2 with padded rows. FITS
//   with D exponents and BLANK. ImageJ frame intervals in scientific notation.
// Each TIFF is read whole and streamed (Budget raw movies 0).
//   --html=FILE  test another copy of the app (to see the checks fail there)
import { launchPage } from '../lib/launch.mjs';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';

const html = process.argv.find(a => a.startsWith('--html='))?.slice(7) || null;
const W = 16, H = 16, N = W * H;
const ramp = (k, n = N) => Array.from({ length: n }, (_, i) => i + 1000 * k + 1);
const bytesOf = (v, bps, fmt = 1) => { const b = Buffer.alloc(v.length * bps / 8);
  v.forEach((x, i) => { if (bps === 8) fmt === 2 ? b.writeInt8(x, i) : b.writeUInt8(x, i); else if (bps === 16) fmt === 2 ? b.writeInt16LE(x, i * 2) : b.writeUInt16LE(x, i * 2);
    else fmt === 2 ? b.writeInt32LE(x, i * 4) : b.writeUInt32LE(x, i * 4); }); return b; };
// TIFF writer. page: {strips:[Buffer], order (physical), gap, w, h, bps, fmt, cmpr, sub, desc}
function tiff(pages, tail = Buffer.alloc(0)) {
  const out = [Buffer.from([0x49, 0x49, 42, 0, 0, 0, 0, 0])]; let len = 8; const links = [4];
  const add = b => { out.push(b); len += b.length; }, ifds = [];
  for (const p of pages) {
    const n = p.strips.length, off = Array(n);
    for (const i of p.order || p.strips.keys()) { if (p.gap) add(Buffer.alloc(p.gap, 0xff)); off[i] = len; add(p.strips[i]); }
    const u32s = v => { const at = len, b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeUInt32LE(x, 4 * i)); add(b); return at; };
    const cnt = p.strips.map(s => s.length), at273 = n > 1 ? u32s(off) : off[0], at279 = n > 1 ? u32s(cnt) : cnt[0];
    let at270 = 0; if (p.desc) { at270 = len; add(Buffer.from(p.desc + '\0')); }
    const h = p.h || H, e = [[254, 4, 1, p.sub || 0], [256, 4, 1, p.w || W], [257, 4, 1, h], [258, 3, 1, p.bps || 16], [259, 3, 1, p.cmpr || 1], [262, 3, 1, 1],
      ...(p.desc ? [[270, 2, p.desc.length + 1, at270]] : []), [273, 4, n, at273], [277, 3, 1, 1], [278, 4, 1, Math.ceil(h / n)], [279, 4, n, at279], [339, 3, 1, p.fmt || 1]];
    const b = Buffer.alloc(2 + 12 * e.length + 4); b.writeUInt16LE(e.length, 0);
    e.forEach(([t, y, c, v], i) => { const o = 2 + 12 * i; b.writeUInt16LE(t, o); b.writeUInt16LE(y, o + 2); b.writeUInt32LE(c, o + 4); b.writeUInt32LE(v, o + 8); });
    ifds.push(len); links.push(len + b.length - 4); add(b);
  }
  add(tail);
  const f = Buffer.concat(out); ifds.forEach((o, i) => f.writeUInt32LE(o, links[i])); return f;
}
const pg = (k, o = {}) => ({ strips: [bytesOf(ramp(k, (o.w || W) * (o.h || H)), 16)], ...o });
const pg2 = (k, o) => { const b = bytesOf(ramp(k), 16); return { strips: [b.subarray(0, N), b.subarray(N)], ...o }; };
// Three frames whose pixels lie in reverse order in front of the page list.
function reversed() {
  const f = tiff([0, 1, 2].map(k => pg(k))), body = Buffer.concat([2, 1, 0].map(k => pg(k).strips[0])), out = Buffer.concat([f, body]);
  let ifd = f.readUInt32LE(4); for (let k = 0; k < 3; k++) { const n = out.readUInt16LE(ifd); for (let i = 0; i < n; i++) { const o = ifd + 2 + 12 * i; if (out.readUInt16LE(o) === 273) out.writeUInt32LE(f.length + (2 - k) * N * 2, o + 8); } ifd = out.readUInt32LE(ifd + 2 + 12 * n); }
  return out;
}
// A one-page, one-strip TIFF with its page list in front of the pixels.
function listFirst(f) {
  const ifd = f.readUInt32LE(4), n = f.readUInt16LE(ifd), size = 2 + 12 * n + 4, head = Buffer.from(f.subarray(0, 8)), dir = Buffer.from(f.subarray(ifd, ifd + size));
  head.writeUInt32LE(8, 4); for (let i = 0; i < n; i++) if (dir.readUInt16LE(2 + 12 * i) === 273) dir.writeUInt32LE(8 + size, 10 + 12 * i);
  return Buffer.concat([head, dir, f.subarray(8, ifd)]);
}
// TIFF LZW that uses the whole 4096-entry code table before clearing it.
function lzw(src) {
  const out = []; let acc = 0, nb = 0, bits = 9, next = 258, tab = new Map();
  const put = c => { acc = acc * 2 ** bits + c; nb += bits; while (nb >= 8) { nb -= 8; const d = 2 ** nb; out.push(Math.floor(acc / d)); acc %= d; } };
  put(256); let cur = src[0];
  for (let i = 1; i < src.length; i++) { const c = src[i], key = cur * 256 + c;
    if (tab.has(key)) { cur = tab.get(key); continue; }
    put(cur); tab.set(key, next++); if (next === 2 ** bits && bits < 12) bits++;   // TIFF switches one code early
    if (next === 4096) { put(256); tab = new Map(); next = 258; bits = 9; }
    cur = c; }
  put(cur); put(257); if (nb) out.push(acc * 2 ** (8 - nb)); return Buffer.from(out);
}
function nd2(w, h, rowBytes) {
  const lv = (t, name, val) => Buffer.concat([Buffer.from([t, name.length + 1]), Buffer.from(name + '\0', 'utf16le'), val]);
  const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const chunk = (name, pay) => { const nl = Math.ceil((16 + name.length + 1 + pay.length) / 4096) * 4096 - 16 - pay.length, hd = Buffer.alloc(16 + nl);
    hd.writeUInt32LE(0x0abeceda, 0); hd.writeUInt32LE(nl, 4); hd.writeUInt32LE(pay.length, 8); hd.write(name + '!', 16, 'latin1'); return Buffer.concat([hd, pay]); };
  const kids = Object.entries({ uiWidth: w, uiWidthBytes: rowBytes, uiHeight: h, uiComp: 1, uiBpcInMemory: 16, uiSequenceCount: 2 }).map(([k, v]) => lv(3, k, u32(v)));
  const frames = [0, 1].map(k => { const b = Buffer.alloc(8 + h * rowBytes, 0xee); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.writeUInt16LE(100 * k + 10 * y + x, 8 + y * rowBytes + 2 * x); return chunk(`ImageDataSeq|${k}`, b); });
  return Buffer.concat([chunk('ND2 FILE SIGNATURE CHUNK NAME01', Buffer.alloc(64)), ...frames, chunk('ImageAttributesLV', Buffer.concat([lv(0x0b, 'SLxImageAttributes', Buffer.concat([u32(kids.length), Buffer.alloc(8), ...kids])), Buffer.alloc(32)]))]);
}
function fits(extra, vals) {
  const card = (k, v) => (k.padEnd(8) + '= ' + v.padStart(20)).padEnd(80), pad = b => Buffer.concat([b, Buffer.alloc((2880 - b.length % 2880) % 2880, 0)]);
  const head = [['SIMPLE', 'T'], ['BITPIX', '16'], ['NAXIS', '2'], ['NAXIS1', '4'], ['NAXIS2', '1'], ...extra].map(c => card(...c)).join('') + 'END'.padEnd(80);
  const d = Buffer.alloc(8); vals.forEach((v, i) => d.writeInt16BE(v, 2 * i)); return Buffer.concat([Buffer.from(head.padEnd(2880)), pad(d)]);
}

const { browser, page } = await launchPage({ headless: true, html });
let failed = 0;
// Loads files (whole or streamed) -> {w, h, n, frames, log} or {err}.
const load = (files, stream = false) => page.evaluate(async ({ files, stream }) => {
  const F = files.map(([n, b]) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], n)), log = [], old = $('memgb').value;
  if (stream) $('memgb').value = '0';
  try { const s = F.length > 1 ? await loadMovieFilesAuto(F, m => log.push(m)) : await loadTiffFile(F[0], m => log.push(m));
    return { w: s.w, h: s.h, n: s.n, frames: s.w * s.h > 1e6 ? (await s.getFrames(0, 1)).map(f => Array.from(f.slice(0, 1000))) : (await s.getFrames(0, s.n)).map(f => Array.from(f)), log: log.join('\n') }; }
  catch (e) { return { err: String(e.message || e) }; } finally { $('memgb').value = old; }
}, { files: files.map(([n, b]) => [n, b.toString('base64')]), stream });
const check = async (what, fn) => { try { await fn(); console.log(`  ok  ${what}`); } catch (e) { failed++; console.log(`  FAIL ${what}: ${e.message.split('\n').slice(0, 3).join(' ').slice(0, 220)}`); } };
const same = (r, want) => { assert.equal(r.err, undefined); assert.equal(r.frames.length, want.length, 'number of frames'); want.forEach((f, k) => assert.ok(f.every((v, i) => v === r.frames[k][i]), `frame ${k + 1} differs (starts ${r.frames[k].slice(0, 3)}, expected ${f.slice(0, 3)})`)); };
const both = async (what, file, fn) => { await check(what + ', whole', async () => fn(await load([['m.tif', file]]))); await check(what + ', streamed', async () => fn(await load([['m.tif', file]], true))); };

try {
  for (const [bps, fmt, a, b] of [[8, 2, -100, 100], [16, 2, -30000, 30000], [32, 2, -100000, 90000], [32, 1, 70000, 5], [16, 1, 65535, 3], [8, 1, 255, 3]]) {
    const v = ramp(0).map((x, i) => i % 2 ? a : b);
    await both(`${bps}-bit ${fmt === 2 ? 'signed' : 'unsigned'} integers`, tiff([{ strips: [bytesOf(v, bps, fmt)], bps, fmt }, { strips: [bytesOf(v, bps, fmt)], bps, fmt }]), r => same(r, [v, v]));
  }
  const F32 = v => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeFloatLE(x, 4 * i)); return b; }, holes = k => ramp(k).map((v, i) => i === 40 + k ? NaN : i === 90 ? Infinity : v);
  const filled = k => { const ok = holes(k).filter(Number.isFinite), m = ok[ok.length >> 1]; return holes(k).map(v => Number.isFinite(v) ? v : m); }, says = /!!! Pixels without a value .*\(2 in the first/;
  for (const c of [1, 8]) await both(`floats with NaN and infinite pixels${c > 1 ? ', deflate' : ''}`, tiff([0, 1].map(k => ({ strips: [c > 1 ? zlib.deflateSync(F32(holes(k))) : F32(holes(k))], bps: 32, fmt: 3, cmpr: c }))),
    r => { if (c > 1 && r.err) return assert.match(r.err, /compress/i); same(r, [filled(0), filled(1)]); assert.match(r.log, says); assert.equal(r.log.split('without a value').length, 2); });
  await check('32-bit label mask', async () => {
    const m = Array(N).fill(0); m[17] = m[18] = 1; m[100] = 2;
    const n = await page.evaluate(async b => { await loadSegmentedImage(new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], 'mask.tif')); return segmentedImageData?.length; }, tiff([{ strips: [bytesOf(m, 32)], bps: 32 }]).toString('base64'));
    assert.equal(n, 2, 'cells in the mask');
  });
  const raw = bytesOf(ramp(0), 16);
  for (const c of [8, 32946]) await check(`deflate (compression ${c})`, async () => same(await load([['z.tif', tiff([{ strips: [zlib.deflateSync(raw)], cmpr: c }])]]), [ramp(0)]));
  let seed = 7; const noise = Array.from({ length: 128 * 128 }, () => (seed = (seed * 48271) % 2147483647) % 4000);
  await check('LZW filling its code table', async () => same(await load([['l.tif', tiff([{ strips: [lzw(bytesOf(noise, 16))], cmpr: 5, w: 128, h: 128 }])]]), [noise]));
  await check('compression webSMLM cannot read is refused', async () => assert.match((await load([['s.tif', tiff([{ strips: [raw], cmpr: 50000 }])]])).err, /Zstandard.*not supported/));
  await check('one compressed frame above 16 MB', async () => {
    const big = Buffer.alloc(3000 * 3000 * 2); for (let i = 0; i < big.length; i++) big[i] = (seed = (seed * 48271) % 2147483647) >> 8;
    const f = listFirst(tiff([{ strips: [zlib.deflateSync(big, { level: 1 })], cmpr: 8, w: 3000, h: 3000 }])); assert.ok(f.length > 1 << 24);
    const r = await load([['b.tif', f]]); assert.equal(r.err, undefined); assert.deepEqual(r.frames[0].slice(0, 50), Array.from({ length: 50 }, (_, i) => big.readUInt16LE(2 * i)));
  });
  await both('pages of different size are refused', tiff([pg(0), pg(1, { w: 24, h: 32 }), pg(2)]), r => assert.match(r.err || 'loaded', /page 2 is 24×32 px, page 1 is 16×16 px/));
  await both('a reduced-size preview page is left out', tiff([pg(0), pg(9, { w: 8, h: 8, sub: 1 }), pg(1)]), r => same(r, [ramp(0), ramp(1)]));
  const v8 = Array.from({ length: N }, (_, i) => i % 200), depth = tiff([pg(0), { strips: [bytesOf(v8, 8)], bps: 8 }, pg(2)]);
  await check('an 8-bit page among 16-bit ones, whole', async () => same(await load([['d.tif', depth]]), [ramp(0), v8, ramp(2)]));
  await check('an 8-bit page among 16-bit ones, streamed: refused', async () => assert.match((await load([['d.tif', depth]], true)).err || 'loaded', /page 2 is stored differently/));
  const three = r => same(r, [ramp(0), ramp(1), ramp(2)]);
  await both('strips apart in one frame', tiff([pg(0), pg2(1, { gap: 64 }), pg(2)]), three);
  await both('strips in reverse order in one frame', tiff([pg(0), pg2(1, { order: [1, 0] }), pg(2)]), three);
  await both('frames stored last to first', reversed(), three);
  await both('metadata after a single frame', tiff([pg(0)], Buffer.from('<x>metadata</x>'.repeat(300))), r => same(r, [ramp(0)]));
  await check('frames after a single page without images=', async () => same(await load([['f.tif', Buffer.concat([listFirst(tiff([pg(0)])), ...[1, 2, 3].map(k => bytesOf(ramp(k), 16))])]]), [0, 1, 2, 3].map(k => ramp(k))));
  await check('a truncated file says so (streamed)', async () => { const f = tiff([pg(0), pg(1)]), far = Buffer.from(f); let ifd = far.readUInt32LE(4); ifd = far.readUInt32LE(ifd + 2 + 12 * far.readUInt16LE(ifd));
    for (let i = 0; i < far.readUInt16LE(ifd); i++) if (far.readUInt16LE(ifd + 2 + 12 * i) === 273) far.writeUInt32LE(f.length + 9, ifd + 10 + 12 * i);
    const r = await load([['t.tif', far]], true); same(r, [ramp(0)]); assert.match(r.log, /!!! 1 page\(s\) skipped/); });
  await check('selection: one frame, then three', async () => same(await load([['a.tif', tiff([pg(0)])], ['b.tif', tiff([pg(1), pg(2), pg(3)])]]), [0, 1, 2, 3].map(k => ramp(k))));
  await check('selection: one frame each', async () => same(await load([['a.tif', tiff([pg(0)])], ['b.tif', tiff([pg(1)])]]), [ramp(0), ramp(1)]));
  for (const [t, ms] of [['1.0E-4', '0.1'], ['0.05', '50.0']]) await check(`finterval=${t}`, async () => assert.match((await load([['i.tif', tiff([pg(0, { desc: `ImageJ=1.53\nimages=1\nfinterval=${t}\n` })])]])).log, new RegExp(`frame interval ${ms} ms`)));
  for (const [w, rb] of [[6, 12], [5, 12]]) await check(`ND2, ${w} px wide, ${rb}-byte rows`, async () => same(await load([['n.nd2', nd2(w, 4, rb)]]), [0, 1].map(k => Array.from({ length: 4 * w }, (_, i) => 100 * k + 10 * Math.floor(i / w) + i % w))));
  await check('FITS D exponents', async () => same(await load([['e.fits', fits([['BZERO', '3.2768D+04'], ['BSCALE', '2.0D+00']], [0, 1, 2, 3])]]), [[32768, 32770, 32772, 32774]]));
  await check('FITS BLANK', async () => { const r = await load([['b.fits', fits([['BLANK', '-32768']], [7, -32768, 9, 8])]]); same(r, [[7, 8, 9, 8]]); assert.match(r.log, /!!! Pixels without a value/); });
  await check('a cropped movie counts its memory', async () => assert.deepEqual(await page.evaluate(() => { const s = { w: 9, h: 9, n: 1, residentBytes: 80 }, c = makeCroppedStack(s, 0, 0, 4, 4), a = c.residentBytes; s.residentBytes = 40; return [a, c.residentBytes]; }), [80, 40]));
} finally { await browser.close(); }
if (failed) { console.log(`${failed} check(s) FAILED`); process.exit(1); }
console.log('PASS');
