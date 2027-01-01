#!/usr/bin/env node
// File dialogs (webSMLM.html, openFileDialog()/saveFileDialog()): every dialog, Load or Save-As, starts in the folder of the
// data loaded last, whether it was picked or dropped; settings, calibrations and models don't change that folder, and their Load
// buttons return to their own. Falls back to the plain file input and
// to a save dialog without a folder. The system dialogs are replaced; the dropped file's handle is the browser's own (Chrome).
import { launchPage } from '../lib/launch.mjs';
import { encodeSingleFrameTiff16, makeSyntheticFrame } from '../lib/mini-tiff.mjs';
import { writeResults } from '../lib/report.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [], failures = [];
const check = (id, ok, got) => { results.push({ id, ok: !!ok, got }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${ok ? '' : ` — ${JSON.stringify(got)}`}`); };
const dir = mkdtempSync(join(tmpdir(), 'websmlm-dialogs-')), tif = join(dir, 'dropped.tif');
writeFileSync(tif, Buffer.from(encodeSingleFrameTiff16(makeSyntheticFrame(64, 48, 3), 64, 48)));

const { browser, page } = await launchPage({ headless: true, http: true });
try {
  const real = await page.evaluate(() => !!window.showOpenFilePicker);
  await page.evaluate(b64 => {
    window._tif = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    window._csv = '"id","frame","x [nm]","y [nm]","sigma [nm]","intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"\n1,1,500,600,130,900,5,2,5\n2,2,900,700,130,900,5,2,5\n';
    // Stand-ins: the open dialog returns what _pick holds, the save dialog records its options.
    window._handle = (name, body) => ({ kind: 'file', name, getFile: async () => new File([body], name) });
    window._asked = []; window._open = []; window._clicked = [];
    window._setPickers = () => {
      window.showOpenFilePicker = async o => { _open.push(o); if (!_pick) throw new DOMException('', 'AbortError'); if (_pick instanceof Error) throw _pick; return _pick; };
      window.showSaveFilePicker = async o => { _asked.push({ start: o.startIn ? o.startIn.name : null, name: o.suggestedName }); if (window._noFolder && o.startIn) throw new TypeError('no folder'); throw new DOMException('', 'AbortError'); };
    };
    HTMLInputElement.prototype.click = function () { _clicked.push(this.id); };
    window._save = async () => { _asked.length = 0; await saveSettingsJson(); await pickLocSaveTarget('csv', 'x'); return _asked.map(a => a.start); };
    window._until = async f => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 25)); return f(); };
  }, Buffer.from(encodeSingleFrameTiff16(makeSyntheticFrame(64, 48, 1), 64, 48)).toString('base64'));

  if (real) {   // the browser itself accepts the options: a TypeError would come before any dialog
    const types = await page.evaluate(async () => { const out = {}, open = window.showOpenFilePicker;
      for (const id of ['file', 'segFile', 'segSourceFile', 'segModelFile', 'setFile', 'calFile', 'gtFileInput']) { let o; window.showOpenFilePicker = async q => { o = q; throw new DOMException('', 'AbortError'); }; await openFileDialog(id);
        window.showOpenFilePicker = open;   // ends without a file (no click, headless), but only after the options were checked
        out[id] = await open.call(window, o).then(() => 'opened', e => e.name); } return out; });
    check('the browser accepts the options of every Load button', Object.values(types).every(n => n !== 'TypeError'), types);
    // A real drop of a file on disk: its handle is the browser's own.
    const cdp = await page.context().newCDPSession(page), b = await page.locator('#loadBtn').boundingBox(), at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    const data = { items: [], files: [tif], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, ...at, data });
    const d = await page.evaluate(async () => { await _until(() => stack && stack.w === 64); const h = await fileHandles.get(dataFile); return { file: dataFile && dataFile.name, handle: h && h.constructor.name, name: h && h.name }; });
    check('dropped movie: its own file handle is kept', d.file === 'dropped.tif' && d.handle === 'FileSystemFileHandle' && d.name === 'dropped.tif', d);
    const startIn = await page.evaluate(async () => { const h = await fileHandles.get(dataFile); return window.showSaveFilePicker({ suggestedName: 'a.csv', startIn: h }).then(() => 'opened', e => e.name); });
    check('the browser accepts that handle as the start of a save dialog', startIn === 'SecurityError' || startIn === 'AbortError', startIn);
    const openIn = await page.evaluate(async () => { const h = await fileHandles.get(dataFile), open = window.showOpenFilePicker; let o; window.showOpenFilePicker = async q => { o = q; throw new DOMException('', 'AbortError'); };
      await openFileDialog('segSourceFile'); window.showOpenFilePicker = open; return { same: o.startIn === h, end: await open.call(window, o).then(() => 'opened', e => e.name) }; });
    check('Load source image after the drop starts there, and the browser accepts it', openIn.same && openIn.end !== 'TypeError', openIn);
    await page.evaluate(() => _setPickers());
    check('saving after the drop starts there', (await page.evaluate(() => _save())).every(n => n === 'dropped.tif'), '');
  } else await page.evaluate(() => _setPickers());

  const picked = await page.evaluate(async () => { window._pick = [_handle('movie.tif', _tif)]; await openFileDialog('file'); await _until(() => dataFile && dataFile.name === 'movie.tif');
    return { saves: await _save(), open: _open.at(-1) }; });
  check('picked movie: every save dialog starts in its folder', JSON.stringify(picked.saves) === '["movie.tif","movie.tif"]', picked);
  check('the open dialog offers the file types of the input, several files for Load data', picked.open.multiple === true && picked.open.types[0].accept['application/x-websmlm'].includes('.nd2') && picked.open.id === 'load', picked.open);
  const csv = await page.evaluate(async () => { window._pick = [_handle('locs.csv', _csv)]; await openFileDialog('file'); await _until(() => lastResult && lastResult.locs.length === 2); return _save(); });
  check('a localization file after it: the folder follows', csv.every(n => n === 'locs.csv'), csv);
  const other = await page.evaluate(async () => { window._pick = [_handle('s.json', JSON.stringify({ format: 'webSMLM-settings', values: { gain: 0.5 } }))]; await openFileDialog('setFile'); await _until(() => paramValue('gain') === 0.5);
    const a = [paramValue('gain'), ...await _save()]; await openFileDialog('file'); await new Promise(r => setTimeout(r, 200)); return [...a, ...await _save()]; });
  check('settings are loaded and leave the folder alone', JSON.stringify(other) === '[0.5,"locs.csv","locs.csv","locs.csv","locs.csv"]', other);
  const starts = await page.evaluate(async () => { window._pick = null; const out = {}; for (const id of ['file', 'segFile', 'segSourceFile', 'gtFileInput', 'calFile', 'segModelFile', 'setFile']) { await openFileDialog(id); out[id] = _open.at(-1).startIn?.name; } return out; });
  check('Load buttons start at the data, settings where they were last', Object.entries(starts).every(([id, n]) => n === (id === 'setFile' ? 's.json' : 'locs.csv')), starts);
  const openRetry = await page.evaluate(async () => { const show = window.showOpenFilePicker, asked = []; _clicked.length = 0; window.showOpenFilePicker = async o => { asked.push(!!o.startIn); if (o.startIn) throw new TypeError('no folder'); throw new DOMException('', 'AbortError'); };
    await openFileDialog('segSourceFile'); window.showOpenFilePicker = show; return { asked, clicked: [..._clicked] }; });
  check('a folder the open dialog refuses: it opens without one', JSON.stringify(openRetry) === '{"asked":[true,false],"clicked":[]}', openRetry);
  const bad = await page.evaluate(async () => { window._pick = [_handle('broken.tif', new Uint8Array([1, 2, 3, 4]))]; await openFileDialog('file'); await _until(() => logHistory.some(e => /broken\.tif|Load data failed/.test(e.text || ''))); await new Promise(r => setTimeout(r, 200)); return _save(); });
  check('a file that cannot be read changes nothing', bad.every(n => n === 'locs.csv'), bad);
  const none = await page.evaluate(async () => { await loadFiles([new File([_csv], 'nohandle.csv')]); return _save(); });
  check('data without a handle: the browser chooses the folder', none.every(n => n === null), none);

  const fall = await page.evaluate(async () => { _clicked.length = 0; window._pick = null; await openFileDialog('file'); const cancelled = [..._clicked];
    window._pick = new DOMException('blocked', 'SecurityError'); await openFileDialog('calFile'); const refused = [..._clicked];
    delete window.showOpenFilePicker; Object.defineProperty(window, 'showOpenFilePicker', { configurable: true, writable: true, value: undefined }); await openFileDialog('segFile'); return { cancelled, refused, without: [..._clicked] }; });
  check('cancelled: nothing more; refused or missing: the plain file input', JSON.stringify(fall) === '{"cancelled":[],"refused":["calFile"],"without":["calFile","segFile"]}', fall);
  const retry = await page.evaluate(async () => { _setPickers(); window._pick = [_handle('locs.csv', _csv)]; await openFileDialog('file'); await _until(() => dataFile.name === 'locs.csv'); window._noFolder = true; return _save(); });
  check('a folder the dialog refuses: it opens without one', JSON.stringify(retry) === '["locs.csv",null,"locs.csv",null]', retry);
} catch (err) { check('the checks ran', false, String(err?.stack || err)); } finally { await browser.close(); rmSync(dir, { recursive: true, force: true }); }

writeResults('test-file-dialogs', { results });
if (failures.length) { console.error(`File dialogs: ${failures.length} FAILED`); process.exit(1); }
console.log('File dialogs: PASS');
