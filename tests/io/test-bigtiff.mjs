#!/usr/bin/env node
// BigTIFF loading (magic 43) through loadTiffFile() -> loadMultiIfdStreaming():
// little- and big-endian, single- and multi-strip frames, a multi-file
// selection of single-frame BigTIFFs, and a clear error for compression.
// Frames are compared pixel for pixel with what was written.
import { launchPage } from '../lib/launch.mjs';
import { encodeBigTiff16, encodeMultiFrameTiff16, makeSyntheticFrame } from '../lib/mini-tiff.mjs';
import assert from 'node:assert/strict';

const W = 37, H = 23, NF = 5;
const frames = Array.from({ length: NF }, (_, i) => makeSyntheticFrame(W, H, 11 + i));
const cases = [
  { name: 'LE, one strip', bytes: encodeBigTiff16(frames, W, H) },
  { name: 'LE, 4-row strips', bytes: encodeBigTiff16(frames, W, H, { stripRows: 4 }) },
  { name: 'BE, 3-row strips', bytes: encodeBigTiff16(frames, W, H, { littleEndian: false, stripRows: 3 }) },
];
const b64 = buf => Buffer.from(buf).toString('base64');
const { browser, page } = await launchPage({ headless: true });
try {
  const expect = frames.map(f => Array.from(f));
  for (const c of cases) {
    const got = await page.evaluate(async ({ data }) => {
      const f = new File([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], 'x.tif');
      const st = await loadTiffFile(f, () => {});
      const fr = await st.getFrames(0, st.n);
      return { n: st.n, w: st.w, h: st.h, frames: fr.map(g => Array.from(g)), isTiff: await isTiffFile(f) };
    }, { data: b64(c.bytes) });
    assert.equal(got.n, NF, c.name); assert.equal(got.w, W); assert.equal(got.h, H); assert.ok(got.isTiff);
    assert.deepEqual(got.frames, expect, `${c.name}: pixels`);
    console.log(`  ${c.name}: ${NF} frames match`);
  }
  // Multi-file selection of single-frame BigTIFFs -> one stack.
  const multi = await page.evaluate(async ({ list }) => {
    const files = list.map((d, i) => new File([Uint8Array.from(atob(d), ch => ch.charCodeAt(0))], `f${i}.tif`));
    const st = await loadMovieFilesAuto(files, () => {});
    return { n: st.n, frames: (await st.getFrames(0, st.n)).map(g => Array.from(g)) };
  }, { list: frames.map(f => b64(encodeBigTiff16([f], W, H))) });
  assert.equal(multi.n, NF); assert.deepEqual(multi.frames, expect, 'multi-file pixels');
  console.log(`  multi-file (${NF} single-frame BigTIFFs): match`);
  // Compressed BigTIFF: clear error.
  const err = await page.evaluate(async ({ data }) => {
    try { await loadTiffFile(new File([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], 'c.tif'), () => {}); return null; }
    catch (e) { return e.message; }
  }, { data: b64(encodeBigTiff16(frames, W, H, { compression: 8 })) });
  assert.match(err || '', /compressed/i); console.log(`  compressed: "${err}"`);
  // Classic multi-IFD TIFF through the same streamed reader (Budget raw movies 0).
  const classic = await page.evaluate(async ({ data }) => {
    $('memgb').value = 0;
    const st = await loadTiffFile(new File([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], 'k.tif'), () => {});
    return { sliced: !!st.sliced, frames: (await st.getFrames(0, st.n)).map(g => Array.from(g)) };
  }, { data: b64(encodeMultiFrameTiff16(frames, W, H)) });
  assert.ok(classic.sliced); assert.deepEqual(classic.frames, expect, 'classic streamed pixels');
  console.log('  classic TIFF via the streamed reader: match');
  // The one uncompressed-frame decoder: every bit depth, byte order, sample count and alignment.
  const dec = await page.evaluate(() => {
    const w = 7, h = 5, n = w * h; let checked = 0;
    for (const [bps, fmt, get, set, size] of [[8, 1, 'getUint8', 'setUint8', 255], [16, 1, 'getUint16', 'setUint16', 65535],
                                              [32, 1, 'getUint32', 'setUint32', 4294967295], [32, 3, 'getFloat32', 'setFloat32', 1000]])
      for (const isLE of [true, false]) for (const spp of [1, 3]) for (const off of [0, 5, 8]) {
        const step = (bps >> 3) * spp, buf = new ArrayBuffer(off + n * step + 3), d = new DataView(buf), rnd = mulberry32(3);
        for (let i = 0; i < n * spp; i++) d[set](off + i * (bps >> 3), fmt === 3 ? rnd() * size : Math.floor(rnd() * size), isLE);
        const g = makeFrameDecoder({ w, h, bps, spp, fmt, isLE })(buf, off, new Float32Array(n));
        for (let i = 0; i < n; i++) if (g[i] !== Math.fround(d[get](off + i * step, isLE))) return `${bps}-bit fmt ${fmt} LE ${isLE} spp ${spp} offset ${off}: pixel ${i}`;
        checked++;
      }
    try { makeFrameDecoder({ w, h, bps: 12, spp: 1, fmt: 1, isLE: true })(new ArrayBuffer(99), 0, new Float32Array(n)); return '12-bit accepted'; } catch (e) { if (!/unsupported bit depth 12/.test(e.message)) return e.message; }
    return checked;
  });
  assert.equal(dec, 48, `frame decoder: ${dec}`); console.log(`  frame decoder: ${dec} layouts match`);
  console.log('BigTIFF loading: PASS');
} finally { await browser.close(); }
