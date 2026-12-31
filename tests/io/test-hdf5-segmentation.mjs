#!/usr/bin/env node
// The segmentation in a Picasso .hdf5 (Save data: segForFile(), buildPicassoBlob(); Load data: hdf5Segmentation(),
// segRestoreFromFile()), for tracking programs and for loading it back.
//   1. Localizations, source image, mask, Track per cell, Save data: h5py reads /segmentation and /segmentation_source with
//      the shape and orientation they were made with (not square, not symmetric), all cells and all localizations are in the
//      file, every cell_id > 0 is the mask's number at (floor(x+0.5), floor(y+0.5)), and the metadata says how the tracks
//      were linked, not what the settings are now.
//   2. Load data restores mask, source image, limits, cell and track numbers; saving again gives the same file content.
//   3. Without a mask the file has no trace of it; a file without a mask drops the mask of the file before.
//   4. Track over the whole field while a mask is there warns, with the number of tracks between cells.
//   5. Crop and Rotate movie: movie → Watershed → Localize → Save data; the same position rule holds. analyze() too.
//   6. Foreign files (h5py): other number types are read, a chunked mask or a newer layout loads the localizations only.
//   7. Picasso opens the file (PICASSO_PYTHON, or python3 with picassosr).
//   8. The sample file for other tools' tests, tests/fixtures/hdf5/tracks-mask-source.hdf5, is what step 1 writes (--write-fixture
//      writes it again). TRACK_APP_HTML=<path of a page with readHdf5Tracks()>: that page opens it too.
// Needs python3 with h5py and numpy; skips otherwise.
import { launchPage, repoRoot } from '../lib/launch.mjs';
import { encodeMultiFrameTiff16 } from '../lib/mini-tiff.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const python = process.env.PYTHON || 'python3';
try { execFileSync(python, ['-c', 'import h5py, numpy'], { stdio: 'ignore' }); }
catch { console.log('Skipping — python3 with h5py/numpy not found (set PYTHON=<path> to a Python that has them).'); process.exit(0); }
const picassoPython = process.env.PICASSO_PYTHON || python;
let havePicasso = true; try { execFileSync(picassoPython, ['-c', 'import picasso.io'], { stdio: 'ignore' }); } catch { havePicasso = false; }
const dir = mkdtempSync(join(tmpdir(), 'websmlm-h5seg-')), FIXTURE = join(repoRoot, 'tests', 'fixtures', 'hdf5', 'tracks-mask-source.hdf5');
const py = (exe, code, ...args) => execFileSync(exe, ['-I', '-c', code, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });

// ---- The sample: 96 × 64 px, 100 nm/px. Cells as rods {id, centre, half length, radius, angle}; the numbers have a gap.
// 1 and 2 touch, 5 is cut by the left border, 9 is below the area limit.
const W = 96, H = 64, PX = 100, AREA_MIN = 40;
const cells = [[1, 30, 14, 12, 5, 0.2], [2, 31, 25.2, 12, 5, 0.2], [3, 70, 20, 9, 6, 1.1], [5, 3, 48, 8, 4, 0], [7, 60, 50, 15, 5, -0.35], [9, 88, 58, 1, 2.2, 0]];
const inCell = (x, y, [, cx, cy, hl, r, a]) => { const c = Math.cos(a), s = Math.sin(a), u = (x - cx) * c + (y - cy) * s, v = -(x - cx) * s + (y - cy) * c, t = Math.max(-hl, Math.min(hl, u)); return (u - t) ** 2 + v ** 2 <= r * r; };
const mask = new Uint16Array(W * H), source = new Uint16Array(W * H);
let seed = 20261231; const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { for (const c of cells) if (!mask[y * W + x] && inCell(x, y, c)) mask[y * W + x] = c[0];
  source[y * W + x] = Math.round(3000 + 6 * x + 2 * y - (mask[y * W + x] ? 900 : 0) + 25 * gauss()); }
// Tracks: random walks held inside their cell (half of them slow), and localizations in the background.
const rows = []; const T = 0.01;
for (const c of cells) for (let k = 0; k < 24; k++) {
  const D = k % 2 ? 0.05 : 0.8, step = Math.sqrt(2 * D * T) * 1000 / PX, n = 4 + Math.floor(rnd() * 12), f0 = 1 + k * 16 + Math.floor(rnd() * 12);
  let x, y; do { x = rnd() * (W - 1); y = rnd() * (H - 1); } while (!inCell(x, y, c));
  for (let i = 0; i < n; i++) { rows.push([f0 + i, x + 0.2 * gauss(), y + 0.2 * gauss()]);
    let a, b, t = 0; do { a = x + step * gauss(); b = y + step * gauss(); } while (!inCell(a, b, c) && ++t < 50); if (t < 50) { x = a; y = b; } }
}
for (let i = 0; i < 60; i++) rows.push([1 + Math.floor(rnd() * 390), rnd() * (W - 1), rnd() * (H - 1)]);
const locs = rows.filter(([, x, y]) => x > -0.5 && y > -0.5 && x < W - 0.5 && y < H - 0.5).sort((a, b) => a[0] - b[0]);
const csv = '"id [webSMLM]","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n' +
  locs.map(([f, x, y], i) => `${i + 1},${f},${((x + 0.5) * PX).toFixed(3)},${((y + 0.5) * PX).toFixed(3)},130,${800 + (i * 37) % 900},4,2,20`).join('\n') + '\n';

// What h5py sees: names, shapes, types, the arrays, the metadata, and the position rule checked in Python.
const inspect = path => JSON.parse(py(python, `
import h5py, json, sys, numpy as np
f = h5py.File(sys.argv[1], 'r'); a = f['locs'][()]; meta = json.loads(f['metadata'][()])
o = {'names': sorted(f.keys()), 'order': list(f.keys()), 'meta': meta, 'n': len(a), 'cols': list(a.dtype.names)}
if 'segmentation' in f:
    m = f['segmentation'][()]; o['mask'] = m.ravel().tolist(); o['shape'] = list(m.shape); o['dtype'] = str(m.dtype); o['chunks'] = f['segmentation'].chunks; o['compression'] = f['segmentation'].compression
    x = np.floor(a['x'].astype('f8') + .5).astype(int); y = np.floor(a['y'].astype('f8') + .5).astype(int); c = a['cell_id']
    o['inCell'] = int((c > 0).sum()); o['wrong'] = int((m[y[c > 0], x[c > 0]] != c[c > 0]).sum()); o['shown'] = sorted(set(c[c > 0].tolist()))
    o['missed'] = int((np.isin(m[y.clip(0, m.shape[0]-1), x.clip(0, m.shape[1]-1)], o['shown']) & (c < 0)).sum())
if 'segmentation_source' in f:
    s = f['segmentation_source'][()]; o['source'] = [None if v != v else v for v in s.ravel().astype('f8').tolist()]; o['sshape'] = list(s.shape); o['sdtype'] = str(s.dtype)
for k in ('track_id', 'cell_id'): o[k] = a[k].tolist() if k in a.dtype.names else None
o['x'] = a['x'].astype('f8').tolist()
print(json.dumps(o))`, path));

const { browser, page } = await launchPage({ headless: true, http: true });
const b64 = buf => Buffer.from(buf).toString('base64');
try {
  await page.evaluate(files => {
    window.showSaveFilePicker = undefined;
    window.__file = (k, name) => new File([Uint8Array.from(atob(files[k]), c => c.charCodeAt(0))], name);
    window.__set = (id, v) => { const e = $(id); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change')); };
    window.__log = () => logHistory.filter(e => e.type !== 'cmd' && e.type !== 'term').map(e => e.text).join('\n');
    __set('useGpu', false); __set('pxnm', 100); __set('frametime', 0.01); __set('gain', 0.5);
  }, { csv: b64(Buffer.from(csv)), mask: b64(encodeMultiFrameTiff16([mask], W, H)), source: b64(encodeMultiFrameTiff16([source], W, H)) });
  const save = async (path, call = () => exportPicasso()) => { const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(call)]); await dl.saveAs(path); return path; };
  const load = async path => { await page.evaluate(() => { lastResult = null; logHistory.length = 0; }); await page.setInputFiles('#file', path); await page.waitForFunction(() => (lastResult && srFull && !$('loadBtn').disabled) || /Load data failed/.test(__log()), null, { timeout: 60000 }); return page.evaluate(() => __log()); };

  // ---- 1. The full chain
  const first = await page.evaluate(async min => {
    await loadFiles([__file('csv', 'fixture.csv')]); stackName = 'tracks-mask-source.csv';
    await loadSegmentationSource(__file('source', 'brightfield.tif')); await loadSegmentedImage(__file('mask', 'mask.tif'));
    __set('segAreaMin', min); __set('sptSearchRange', 600); __set('sptMemory', 1); __set('sptTrackLenMin', 4);
    logHistory.length = 0; __set('segFilterTracks', false); await runSptTrack(); const whole = __log(), crossing = tracksAcrossCells(lastResult.locs, segmentedImageLabels);
    logHistory.length = 0; __set('segFilterTracks', true); await runSptTrack(); const cellwise = __log();
    // changed after Track: the file describes the tracks, not these
    __set('sptSearchRange', 200); __set('sptMemory', 5); __set('segFilterTracks', false);
    return { whole, crossing, cellwise, n: lastResult.locs.length };
  }, AREA_MIN);
  const f1 = await save(join(dir, 'a.hdf5')), h = inspect(f1);
  assert.deepEqual(h.names, ['locs', 'metadata', 'segmentation', 'segmentation_source']);
  assert.deepEqual([h.shape, h.dtype, h.sshape, h.sdtype, h.chunks, h.compression], [[H, W], 'int32', [H, W], 'float32', null, null]);
  assert.deepEqual(h.mask, Array.from(mask), 'the mask, row by row from the top, with every cell');
  assert.deepEqual(h.source, Array.from(source), 'the source image');
  assert.equal(h.n, locs.length); assert.equal(first.n, locs.length, 'all localizations, also those without a track');
  assert.ok(h.track_id.includes(-1) && h.cell_id.includes(-1));
  assert.deepEqual([h.wrong, h.missed, h.shown], [0, 0, [1, 2, 3, 7]], 'cell_id = the mask at the position rule; the border cell 5 and the small cell 9 are in the mask only');
  assert.deepEqual(h.meta.length, 1); const { webSMLM, ...rest } = h.meta[0];
  const nPx = Array.from(mask).reduce((m, v) => (m[v] = (m[v] || 0) + 1, m), {}), largest = Math.max(...Object.entries(nPx).filter(([k]) => +k).map(([, v]) => v));
  assert.deepEqual(webSMLM, { layout: 1, segmentation: { method: 'imported', min_cell_area_px: AREA_MIN, max_cell_area_px: largest, exclude_border_cells: true },
    tracking: { search_range_nm: 600, memory_frames: 1, min_track_length: 4, per_cell: true } });
  assert.deepEqual(Object.keys(rest), ['Generated by', 'Byte Order', 'File', 'Frames', 'Height', 'Width', 'Pixelsize', 'Frame time (s)']); assert.deepEqual([rest.Width, rest.Height], [W, H]);
  console.log(`  saved: mask and source ${W}×${H} equal in h5py, ${h.inCell} of ${h.n} localizations in a cell, all in the mask cell of their number; metadata = how the tracks were linked`);
  // ---- 4. The warning
  assert.ok(first.crossing.n > 0 && first.crossing.n < first.crossing.of);
  assert.match(first.whole, new RegExp(`!!! Track: there is a segmentation mask, but Apply segmentation to filter tracks is off.*\\(${first.crossing.n} of ${first.crossing.of} tracks`));
  assert.ok(!/there is a segmentation mask, but/.test(first.cellwise));
  console.log(`  Track over the whole field with a mask: warned (${first.crossing.n} of ${first.crossing.of} tracks between cells); per cell: no warning`);

  // ---- 2. Load data, and save again
  await page.evaluate(() => { __set('segAreaMin', 3); __set('segAreaMax', 77); __set('segExcludeBorder', false); __set('segFilterTracks', false); });
  const log = await load(f1);
  const back = await page.evaluate(() => ({ mask: Array.from(segmentedImageLabels.arr), w: segmentedImageLabels.w, h: segmentedImageLabels.h, src: Array.from(segSourceImage.img), apply: $('applySegmentation').checked,
    lim: [paramValue('segAreaMin'), paramValue('segAreaMax'), paramValue('segExcludeBorder')], field: [lastResult.w, lastResult.h], ids: lastResult.locs.map(L => [L.track_id, L.cell_id]), title: $('rawTitle').textContent,
    synced: (syncCellIds(), lastResult.locs.map(L => L.cell_id)), overlay: srSourceOverlayPossible(), pending: segPending, shown: [...segCommittedShown()] }));
  assert.deepEqual([back.w, back.h, back.apply, back.pending, back.title, back.overlay], [W, H, true, false, 'Segmented image', true]);
  assert.deepEqual(back.mask, h.mask); assert.deepEqual(back.src, h.source); assert.deepEqual(back.lim, [AREA_MIN, largest, true]); assert.deepEqual(back.field, [W, H]); assert.deepEqual(back.shown, [1, 2, 3, 7]);
  assert.deepEqual(back.ids, h.track_id.map((t, i) => [t, h.cell_id[i]])); assert.deepEqual(back.synced, h.cell_id);
  assert.match(log, /Segmentation from the file: 6 cells \(imported\) and its source image.*search range 600 nm, memory 1 frame\(s\), linked per cell/);
  await page.evaluate(() => { stackName = 'tracks-mask-source.csv'; });
  const again = inspect(await save(join(dir, 'b.hdf5')));
  assert.deepEqual({ ...again, meta: null, cols: null }, { ...h, meta: null, cols: null }); assert.deepEqual(again.meta[0].webSMLM, webSMLM);
  // cycling the raw panel's view keeps the mask, its numbers and the tracks
  const cyc = await page.evaluate(async () => { const L = segmentedImageLabels; for (let i = 0; i < 3; i++) await cycleSegShowMode(); syncCellIds(); return [L === segmentedImageLabels, lastResult.locs.map(L => L.cell_id)]; });
  assert.deepEqual(cyc, [true, h.cell_id]);
  // another mask: the per-cell tracks go, as after a Track on this page, and so does their description
  const other = await page.evaluate(async () => { await loadSegmentedImage(__file('mask', 'mask.tif')); return [lastResult.locs.some(L => L.track_id !== undefined), lastResult.tracking, segForFile().tracking]; });
  assert.deepEqual(other, [false, null, null]);
  console.log('  loaded: mask, source image, limits, cell and track numbers as in the file; saved again: the same content');

  // ---- 3. Without a mask
  await load(f1);
  const f3 = await save(join(dir, 'c.hdf5'), async () => { const locs = lastResult.locs, r = { ...lastResult }; clearSegmentationForNewData(); lastResult = r; await exportPicasso(); }), none = inspect(f3);
  assert.deepEqual(none.names, ['locs', 'metadata']); assert.ok(!('webSMLM' in none.meta[0])); assert.equal(none.n, h.n);
  await load(f1); await load(f3);
  assert.deepEqual(await page.evaluate(() => [segmentedImageLabels, segSourceImage, $('applySegmentation').checked, lastResult.locs.map(L => L.cell_id)]), [null, null, false, h.cell_id], 'the mask of the file before went with its localizations');
  console.log('  without a mask: /locs and /metadata only; loading it drops the mask of the file before and keeps the file\'s own numbers');

  // ---- 5. Crop and Rotate movie, from pixels to file. Emitters sit in the cells; every frame has a cell-shaped glow.
  const nf = 40, movie = Array.from({ length: nf }, () => { const a = new Float32Array(W * H); for (let i = 0; i < a.length; i++) a[i] = 100 + (mask[i] ? 60 : 0) + 6 * gauss();
    for (const c of cells) for (let k = 0; k < 1; k++) { let x, y; do { x = 3 + rnd() * (W - 7); y = 3 + rnd() * (H - 7); } while (!inCell(x, y, c) && c[0] !== 9 && c[0] !== 5);
      for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) { const u = Math.round(x) + i, v = Math.round(y) + j; if (u >= 0 && v >= 0 && u < W && v < H) a[v * W + u] += 900 * Math.exp(-((u - x) ** 2 + (v - y) ** 2) / (2 * 1.3 ** 2)); } }
    return Uint16Array.from(a, v => Math.max(0, Math.round(v))); });
  const chain = async (name, setup) => {
    await page.evaluate(async ({ m, name, setup }) => {
      __set('segMethod', 'watershed'); __set('segAreaMin', 5); $('segAreaMax').value = ''; __set('segExcludeBorder', false); __set('rotateMovie', String(setup.rot || 0));
      await loadFiles([new File([Uint8Array.from(atob(m), c => c.charCodeAt(0))], name + '.tif')]);
      if (setup.crop) await applyCropToRaw(...setup.crop);
      await run(); if (!lastResult || lastResult.locs.length < 60) throw new Error('too few localizations: ' + (lastResult && lastResult.locs.length));
      $('applySegmentation').checked = true; await runAutoSegmentation(); __set('segHMin', '4'); await runAutoSegmentation();
    }, { m: b64(encodeMultiFrameTiff16(movie, W, H)), name, setup });
    const f = await save(join(dir, name + '.hdf5')), o = inspect(f), size = await page.evaluate(() => [stack.h, stack.w]);
    assert.deepEqual([o.shape, o.sshape], [size, size], name); assert.equal(o.wrong, 0, name); assert.ok(o.inCell > 0.5 * o.n, `${name}: ${o.inCell}/${o.n} in cells`);
    assert.equal(o.meta[0].webSMLM.segmentation.method, 'watershed'); assert.ok(!('tracking' in o.meta[0].webSMLM), 'no tracks: no tracking');
    await load(f); const m = await page.evaluate(() => [Array.from(segmentedImageLabels.arr), Array.from(segSourceImage.img), lastResult.locs.map(L => L.cell_id), segForFile().method]);
    assert.deepEqual(m[0], o.mask, name); assert.deepEqual(m[2], o.cell_id); assert.equal(m[3], 'watershed');
    console.log(`  ${name}: mask ${o.shape[1]}×${o.shape[0]}, ${o.inCell}/${o.n} localizations in cells, all matching`);
    return o;
  };
  const full = await chain('full', {}), crop = await chain('crop', { crop: [10, 4, 74, 60] }), rot = await chain('rot90', { rot: 90 });
  assert.deepEqual([full.shape, crop.shape, rot.shape], [[64, 96], [56, 64], [96, 64]]);
  // 90° clockwise: pixel (x, y) of the turned source is (y, H−1−x) of the recorded one
  let off = 0; for (let y = 0; y < W; y++) for (let x = 0; x < H; x++) if (Math.abs(rot.source[y * H + x] - full.source[(H - 1 - x) * W + y]) > 1e-3) off++;
  assert.equal(off, 0, 'the turned source image is the turned recording');
  await page.evaluate(() => __set('rotateMovie', '0'));
  // A mask made from a cropped source image doesn't stay on the next, uncropped movie.
  const cut = await page.evaluate(async m => {
    const F = n => new File([Uint8Array.from(atob(m), c => c.charCodeAt(0))], n), size = o => o && [o.w, o.h];
    await loadFiles([F('m.tif')]); await loadSegmentationSource(__file('source', 'bf.tif')); $('applySegmentation').checked = true; await runAutoSegmentation(); await applyCropToRaw(10, 4, 74, 60);
    const a = size(segmentedImageLabels); logHistory.length = 0; await loadFiles([F('m2.tif')]);
    return [a, size(segmentedImageLabels), size(segSourceImage), $('applySegmentation').checked, /covered only the crop and was dropped/.test(__log())];
  }, b64(encodeMultiFrameTiff16(movie, W, H)));
  assert.deepEqual(cut, [[64, 56], null, [W, H], false, true]);
  // Rounding to float32 never moves a localization into the next pixel.
  assert.ok(await page.evaluate(() => [10.499999999, 0.4999999999, 511.4999999999, 10.5, 3.2, -0.2, -0.50000000001].every(x => { const f = f32SamePixel(x); return f === Math.fround(f) && Math.floor(f + 0.5) === Math.floor(x + 0.5) && Math.abs(f - x) < 1e-4; })));
  // analyze(): the same content from the command line's side
  const head = await page.evaluate(async min => { const r = await window.webSMLM.analyze({ file: __file('csv', 'l.csv'), segmentationFile: __file('mask', 'mask.tif'), pxnm: 100, segAreaMin: min, sptTrack: true, sptSearchRange: 700, useGpu: false, exportLocFormats: ['hdf5'], onLog: () => {} });
    const u8 = new Uint8Array(await r.locFiles.hdf5.arrayBuffer()); let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); }, AREA_MIN);
  writeFileSync(join(dir, 'head.hdf5'), Buffer.from(head, 'base64')); const hd = inspect(join(dir, 'head.hdf5'));
  assert.deepEqual(hd.mask, h.mask); assert.deepEqual([hd.names, hd.wrong], [['locs', 'metadata', 'segmentation'], 0]);
  assert.deepEqual(hd.meta[0].webSMLM, { layout: 1, segmentation: { method: 'imported', min_cell_area_px: AREA_MIN, max_cell_area_px: null, exclude_border_cells: true }, tracking: { search_range_nm: 700, memory_frames: 0, min_track_length: 5, per_cell: true } });
  console.log('  analyze({segmentationFile, sptTrack, exportLocFormats}): mask, numbers and metadata in result.hdf5');

  // ---- 6. Foreign files
  py(python, `
import h5py, json, sys, numpy as np
src = h5py.File(sys.argv[1], 'r'); a = src['locs'][()]; meta = json.loads(src['metadata'][()]); m = src['segmentation'][()]; s = src['segmentation_source'][()]
def w(name, mask, source=None, md=meta, **kw):
    with h5py.File(sys.argv[2] + '/' + name, 'w') as f:
        f.create_dataset('locs', data=a); f.create_dataset('metadata', data=json.dumps(md)); f.create_dataset('segmentation', data=mask, **kw)
        if source is not None: f.create_dataset('segmentation_source', data=source)
w('i8.hdf5', m.astype('i8'), s.astype('f8')); w('u1.hdf5', m.astype('u1'), s.astype('u2')); w('chunked.hdf5', m, compression='gzip')
w('size.hdf5', m, s[:-1]); w('rank.hdf5', m.ravel())
n = json.loads(json.dumps(meta)); n[0]['webSMLM']['layout'] = 2; w('newer.hdf5', m, s, n)
k = json.loads(json.dumps(meta)); del k[0]['webSMLM']; w('nometa.hdf5', m, s, k)
`, f1, dir);
  const state = () => page.evaluate(() => ({ mask: segmentedImageLabels && Array.from(segmentedImageLabels.arr), src: segSourceImage && Array.from(segSourceImage.img), n: lastResult && lastResult.locs.length, ids: lastResult.locs.map(L => L.cell_id) }));
  for (const n of ['i8', 'u1', 'nometa']) { await load(join(dir, n + '.hdf5')); const o = await state(); assert.deepEqual(o.mask, h.mask, n); assert.deepEqual(o.src, h.source, n); assert.deepEqual(o.ids, h.cell_id, n); }
  for (const [n, re] of [['chunked', /can't be read \((chunked|compressed)/], ['rank', /can't be read \(not a two-dimensional/], ['newer', /has layout 2, which is newer/]]) {
    const l = await load(join(dir, n + '.hdf5')), o = await state(); assert.match(l, re, n); assert.deepEqual([o.mask, o.n], [null, h.n], n); }
  { const l = await load(join(dir, 'size.hdf5')), o = await state(); assert.match(l, /source image in this file can't be used \(it is 96×63, the mask 96×64\)/); assert.deepEqual(o.mask, h.mask); assert.equal(o.src, null); }
  console.log('  written by h5py: int64, uint8 and float64 read; a chunked mask, a flat one and a newer layout: localizations only, with the reason');

  // ---- 7. Picasso
  if (havePicasso) {
    const p = JSON.parse(py(picassoPython, `
import sys, json
from picasso import io
locs, info = io.load_locs(sys.argv[1]); io.save_locs(sys.argv[2], locs, info)
l2, i2 = io.load_locs(sys.argv[2])
print(json.dumps({'n': len(locs), 'n2': len(l2), 'v': getattr(io, 'FORMAT_VERSION', 'before 1.0'), 'cols': list(locs.columns), 'layout': i2[0].get('webSMLM', {}).get('layout')}))`, f1, join(dir, 'picasso.hdf5')).trim().split('\n').pop());
    const x = inspect(f1).x, neg = locs.filter(([, a, b]) => a < 0 || b < 0).length;
    assert.ok(p.n >= x.length - neg && p.n <= x.length && p.n2 === p.n && p.cols.includes('track_id') && p.cols.includes('cell_id'), JSON.stringify(p));
    const l = await load(join(dir, 'picasso.hdf5')), o = await state(); assert.equal(o.mask, null); assert.equal(o.n, p.n); assert.ok(!/Segmentation from the file/.test(l));
    console.log(`  Picasso (format ${p.v}) opens it: ${p.n} rows; the file Picasso saves has no mask and loads without one`);
  } else console.log('  Picasso not installed: set PICASSO_PYTHON to check with io.load_locs()');

  // ---- 8. The sample file for other tools
  if (process.argv.includes('--write-fixture')) { mkdirSync(dirname(FIXTURE), { recursive: true }); writeFileSync(FIXTURE, readFileSync(f1)); console.log(`  wrote ${FIXTURE}`); }
  assert.ok(existsSync(FIXTURE) && readFileSync(FIXTURE).equals(readFileSync(f1)), `${FIXTURE} differs from what Save data writes — run this test with --write-fixture`);
  console.log(`  tests/fixtures/hdf5/tracks-mask-source.hdf5 is what Save data writes (${(readFileSync(FIXTURE).length / 1024).toFixed(0)} KB)`);
  if (process.env.TRACK_APP_HTML) {
    const p2 = await browser.newPage(); await p2.goto(pathToFileURL(process.env.TRACK_APP_HTML).href); await p2.setInputFiles('#fileInput', FIXTURE); await p2.waitForFunction(() => dataset, null, { timeout: 30000 });
    const o = await p2.evaluate(async f => { const src = await readHdf5Tracks(new File([Uint8Array.from(atob(f), c => c.charCodeAt(0))], 'f.hdf5')); return { n: src.x.length, track: src.track, cell: src.cell, v: VERSION() }; }, b64(readFileSync(FIXTURE)));
    assert.equal(o.n, h.n); assert.deepEqual(Array.from(o.track), h.track_id); assert.deepEqual(Array.from(o.cell), h.cell_id); console.log(`  ${o.v} opens it: ${o.n} localizations with their track and cell numbers`);
  } else console.log('  no other page checked: set TRACK_APP_HTML=<path>');
  console.log('Segmentation in the Picasso .hdf5: PASS');
} finally { await browser.close(); }
