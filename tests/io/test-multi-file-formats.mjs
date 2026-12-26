#!/usr/bin/env node
// Several ND2 or FITS files picked together load as one movie (loadMovieFilesAuto()): natural-sorted by name, the
// same frames as the files one by one, also across a file boundary; formats are never mixed. The ND2 files are
// minimal ones written here (loadNd2File()'s chunks: attributes, then the frames).
import { launchPage } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16, makeSyntheticFrame } from '../lib/mini-tiff.mjs';
import assert from 'node:assert/strict';

const W = 7, H = 5;
const frame = k => Uint16Array.from({ length: W * H }, (_, i) => 1000 * k + i);

function nd2(ids, w = W, h = H) {
  const chunk = (name, payload) => {
    const nm = Buffer.from(name, 'latin1'), head = Buffer.alloc(16);
    head.writeUInt32LE(0x0abeceda, 0); head.writeUInt32LE(16 + nm.length, 4); head.writeUInt32LE(payload.length, 8);
    const b = Buffer.concat([head, nm, payload]);
    return Buffer.concat([b, Buffer.alloc(Math.ceil(b.length / 4096) * 4096 - b.length)]);
  };
  const lvName = s => Buffer.concat([Buffer.from([s.length + 1]), Buffer.from(s + '\0', 'utf16le')]);
  const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const attrs = { uiWidth: w, uiHeight: h, uiComp: 1, uiBpcInMemory: 16, uiSequenceCount: ids.length };
  const fields = Object.entries(attrs).map(([k, v]) => Buffer.concat([Buffer.from([3]), lvName(k), u32(v)]));
  const lv = Buffer.concat([Buffer.alloc(16), Buffer.from([0x0b]), lvName('SLxImageAttributes'), u32(fields.length), Buffer.alloc(8), ...fields]);
  return Buffer.concat([chunk('ND2 FILE SIGNATURE CHUNK NAME01!', Buffer.from('Ver3.0')),
    ...ids.map((k, i) => chunk(`ImageDataSeq|${i}!`, Buffer.concat([Buffer.alloc(24), Buffer.from(frame(k).buffer)]))),
    chunk('ImageAttributesLV!', lv)]);
}
// FITS: big-endian 16-bit, bottom row first.
function fits(ids) {
  const card = (k, v) => `${k.padEnd(8)}= ${String(v).padStart(20)}`.padEnd(80);
  const head = [card('SIMPLE', 'T'), card('BITPIX', 16), card('NAXIS', 3), card('NAXIS1', W), card('NAXIS2', H), card('NAXIS3', ids.length), 'END'.padEnd(80)].join('');
  const px = Buffer.alloc(ids.length * W * H * 2);
  ids.forEach((k, f) => frame(k).forEach((v, i) => px.writeInt16BE(v, 2 * (f * W * H + (H - 1 - Math.floor(i / W)) * W + i % W))));
  return Buffer.concat([Buffer.from(head.padEnd(2880), 'latin1'), px]);
}
const up = (name, buffer) => ({ name, mimeType: '', buffer: Buffer.from(buffer) });

const { browser, page } = await launchPage({ headless: true });
try {
  // Loads through the Load data input; returns each frame's first value / 1000 (its number), whether every frame is
  // exact, and what was logged.
  const load = async files => {
    await page.evaluate(() => { window._n0 = logHistory.length; });
    await page.setInputFiles('#file', files);
    await page.waitForFunction(() => logHistory.slice(_n0).some(l => /Ready to localize|Load data failed/.test(l.text || '')), null, { timeout: 20000 });
    return page.evaluate(async () => {
      const out = { n: stack.n, w: stack.w, h: stack.h, log: logHistory.slice(_n0).map(l => l.text || '').join('\n') };
      const all = await stack.getFrames(0, stack.n);
      out.ids = all.map(f => f[0] / 1000);
      out.exact = all.every(f => f.every((v, i) => v === f[0] + i));
      out.middle = (await stack.getFrames(2, 5)).map(f => f[0] / 1000);
      return out;
    });
  };
  for (const [ext, make] of [['nd2', nd2], ['fits', fits]]) {
    // Picked out of order: "movie_10" comes after "movie_2".
    const r = await load([up(`movie_10.${ext}`, make([7, 8])), up(`movie_2.${ext}`, make([4, 5, 6])), up(`movie_1.${ext}`, make([1, 2, 3]))]);
    assert.deepEqual([r.w, r.h, r.ids, r.middle, r.exact], [W, H, [1, 2, 3, 4, 5, 6, 7, 8], [3, 4, 5], true], ext + ' ' + r.log);
    assert.match(r.log, /3 files → 8 frames total \(3\+3\+2\)/);
    console.log(`  ${ext}: 3 files -> ${r.n} frames in order, exact, also across a file boundary`);
    const one = await load([3, 1, 2].map(k => up(`f${k}.${ext}`, make([k]))));
    assert.deepEqual([one.ids, one.exact], [[1, 2, 3], true]);
    assert.match(one.log, /one frame per file/);
    assert.ok(!/File 2\/3/.test(one.log), 'one frame per file: only the first file is described');
  }
  // A foreign file in the selection is skipped and named.
  const skip = await load([up('a.nd2', nd2([1])), up('b.nd2', nd2([2])), up('notes.txt', 'hello world')]);
  assert.deepEqual(skip.ids, [1, 2]); assert.match(skip.log, /1 file\(s\) that are not TIFF, ND2 or FITS were skipped/);
  // Refused selections leave the movie as it was.
  const tif = encodeMultiFrameTiff16([makeSyntheticFrame(W, H, 1), makeSyntheticFrame(W, H, 2)], W, H);
  const mixed = await load([up('a.nd2', nd2([1])), up('b.tif', tif)]);
  assert.match(mixed.log, /Load data failed: the selection mixes ND2 and TIFF files — pick one type at a time/); assert.deepEqual(mixed.ids, [1, 2]);
  const size = await load([up('a.nd2', nd2([1, 2])), up('b.nd2', nd2([1], H, W))]);
  assert.match(size.log, /doesn't match/); assert.deepEqual(size.ids, [1, 2]);
  // Headless takes the same path.
  const head = await page.evaluate(async bs => { const st = await loadMovieFilesAuto(bs.map((b, i) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], `p${i}.nd2`)), () => {}); return [st.n, st.residentBytes]; },
    [nd2([1, 2]), nd2([3])].map(b => b.toString('base64')));
  assert.deepEqual(head, [3, 0]);
  console.log('  other files skipped; mixed formats and different frame sizes refused, movie unchanged');
  console.log('Multi-file formats: PASS');
} finally { await browser.close(); }
