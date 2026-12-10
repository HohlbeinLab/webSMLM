#!/usr/bin/env node
// Drag-and-drop loading: files dragged over the page light up the Load buttons that can take them, the
// one nearest the cursor expands into #dropPad, and a drop is delivered through that button's own hidden
// input (same handler as the picker). Synthetic DragEvents, so no OS drag is needed.
import { launchPage } from '../lib/launch.mjs';
import { encodeSingleFrameTiff16, makeSyntheticFrame } from '../lib/mini-tiff.mjs';
import assert from 'node:assert/strict';

const W = 64, H = 48;
const tiff = seed => Buffer.from(encodeSingleFrameTiff16(makeSyntheticFrame(W, H, seed), W, H)).toString('base64');
const { browser, page } = await launchPage({ headless: true });
try {
  // One drag event at (x, y). files: [{name, b64?}]; text:true = a text drag (no Files).
  const fire = (type, x, y, files = [], text = false) => page.evaluate(({ type, x, y, files, text }) => {
    const dt = new DataTransfer();
    // A constructed DataTransfer ignores dropEffect assignments (a real drag keeps them): record the handler's own.
    let effect = 'none';
    Object.defineProperty(dt, 'dropEffect', { get: () => effect, set: v => { effect = v; } });
    if (text) dt.setData('text/plain', 'hello');
    for (const f of files) dt.items.add(new File([f.b64 ? Uint8Array.from(atob(f.b64), c => c.charCodeAt(0)) : new Uint8Array([1, 2, 3])], f.name));
    const ev = new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt });
    (document.elementFromPoint(x, y) || document.body).dispatchEvent(ev);
    return { prevented: ev.defaultPrevented, effect: dt.dropEffect };
  }, { type, x, y, files, text });
  const centre = id => page.evaluate(id => { const r = $(id).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, l: r.left, r: r.right, t: r.top, b: r.bottom }; }, id);
  const state = () => page.evaluate(() => ({
    on: document.body.classList.contains('dnd-on'),
    lit: DROP_TARGETS.filter(t => $(t.btn).classList.contains('dnd-target')).map(t => t.btn),
    pad: $('dropPad').style.display, title: $('dropPadTitle').textContent, hint: $('dropPadHint').textContent,
    // the pad's own target geometry (style values: the rect is mid-transition for 120 ms)
    pl: parseFloat($('dropPad').style.left), pt: parseFloat($('dropPad').style.top),
    pw: parseFloat($('dropPad').style.width), ph: parseFloat($('dropPad').style.height) }));
  const logText = () => page.evaluate(() => $('logText').textContent.replace(/\s+/g, ' '));
  const live = () => page.evaluate(() => dndLiveTargets().map(c => c.t.btn));
  const A = [{ name: 'a.tif' }];

  // 1. A text drag is none of our business.
  let r = await fire('dragenter', 400, 300, [], true);
  assert.equal(r.prevented, false);
  assert.equal((await state()).on, false);

  // 2. A file drag lights up the live targets only (not disabled, closed or hidden ones).
  const load = await centre('loadBtn'), setb = await centre('loadSetBtn');
  r = await fire('dragenter', load.x, load.y, A);
  let s = await state();
  assert.ok(s.on && r.prevented);
  assert.ok(s.lit.includes('loadBtn') && s.lit.includes('loadSetBtn'), JSON.stringify(s.lit));
  for (const id of ['gtLoadBtn', 'segSourceBtn', 'segModelBtn', 'segLoadBtn', 'loadCalBtn'])
    assert.ok(!s.lit.includes(id), `${id} must not light up: ${JSON.stringify(s.lit)}`);
  console.log(`  lit: ${s.lit.join(', ')}`);

  // 3. Over Load data: the pad grows out of the button and says "several files OK".
  r = await fire('dragover', load.x, load.y, A);
  s = await state();
  assert.equal(r.effect, 'copy'); assert.equal(s.pad, 'flex'); assert.equal(s.title, 'Drop to Load data');
  assert.ok(/several files OK/.test(s.hint), s.hint);
  assert.ok(s.pl <= load.l && s.pl + s.pw >= load.r && s.pt <= load.t && s.pt + s.ph >= load.b, 'pad must cover the button');
  assert.ok(s.pw > load.r - load.l && s.ph > load.b - load.t, 'pad is larger than the button');

  // 4. The pad follows the cursor to the next button; a single-file target has no "several files".
  await fire('dragover', setb.x, setb.y, A);
  s = await state();
  assert.equal(s.title, 'Drop to Load settings'); assert.ok(!/several/.test(s.hint), s.hint);

  // 5. In the gap between two buttons the hot one stays (both directions).
  assert.ok(setb.t > load.b, 'Load settings sits below Load data');
  const mid = { x: setb.x, y: (load.b + setb.t) / 2 };
  await fire('dragover', mid.x, mid.y, A);
  assert.equal((await state()).title, 'Drop to Load settings');
  await fire('dragover', load.x, load.y, A);
  await fire('dragover', mid.x, mid.y, A);
  assert.equal((await state()).title, 'Drop to Load data');

  // 6. Away from every button the pad closes, the cursor says "no drop", the drag is still cancelled.
  const raw = await centre('raw');
  r = await fire('dragover', raw.x, raw.y, A);
  s = await state();
  assert.equal(r.effect, 'none'); assert.ok(r.prevented, 'a stray drag must be cancelled so the browser never opens the file');
  assert.equal(s.pad, 'none'); assert.ok(s.on, 'targets stay lit while dragging');
  await fire('dragover', load.x, load.y, A);          // and it comes back where the user hovers
  assert.equal((await state()).title, 'Drop to Load data');

  // 7. Leaving the window clears everything.
  await fire('dragleave', 0, 0, A);
  s = await state();
  assert.ok(!s.on && s.lit.length === 0 && s.pad === 'none', JSON.stringify(s));
  console.log('  highlight, expand, follow, hold in the gap, collapse, leave: ok');

  // 8. A closed section's button is not a target; opening it makes it one.
  await page.evaluate(() => { $('segModelBtn').disabled = false; $('segModelBtn').closest('details').open = false; });
  assert.ok(!(await live()).includes('segModelBtn'), 'closed section');
  await page.evaluate(() => { $('segModelBtn').closest('details').open = true; $('segModelBtn').scrollIntoView({ block: 'center' }); });
  assert.ok((await live()).includes('segModelBtn'), 'open section');

  // 9. Delivery: one file on a single-file target reaches the picker's own handler.
  const seg = await centre('segModelBtn');
  await page.evaluate(() => { window.__got = []; window.loadSegModel = async f => { window.__got.push(f.name); }; });
  await fire('dragenter', seg.x, seg.y, [{ name: 'm.safetensors' }]);
  await fire('dragover', seg.x, seg.y, [{ name: 'm.safetensors' }]);
  assert.equal((await state()).title, 'Drop to Load model');
  r = await fire('drop', seg.x, seg.y, [{ name: 'm.safetensors' }]);
  assert.ok(r.prevented);
  await page.waitForFunction(() => window.__got.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__got), ['m.safetensors']);
  assert.ok(!(await state()).on, 'drop ends the drag state');
  await page.evaluate(() => { $('segModelBtn').disabled = true; $('segModelBtn').closest('details').open = false; window.scrollTo(0, 0); });
  assert.ok((await live()).includes('loadBtn'), 'scrolled back: Load data is a target again');

  // 10. Several files on a single-file target: the first loads, the rest are refused with a line in the Log.
  const set = await centre('loadSetBtn');
  await page.evaluate(() => { window.__got = []; window.loadSettingsJson = async f => { window.__got.push(f.name); }; });
  await fire('dragenter', set.x, set.y, A);
  await fire('dragover', set.x, set.y, A);
  await fire('drop', set.x, set.y, [{ name: 'a.json' }, { name: 'b.json' }]);
  await page.waitForFunction(() => window.__got.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__got), ['a.json']);
  assert.ok(/Load settings: 2 files dropped — loading only a\.json/.test(await logText()), await logText());

  // 11. Several files on Load data: all of them arrive (two single-frame TIFFs become one 2-frame movie).
  const ld = await centre('loadBtn');
  const two = [{ name: 'f1.tif', b64: tiff(1) }, { name: 'f2.tif', b64: tiff(2) }];
  await fire('dragenter', ld.x, ld.y, two);
  await fire('dragover', ld.x, ld.y, two);
  await fire('drop', ld.x, ld.y, two);
  await page.waitForFunction(() => typeof stack !== 'undefined' && stack && stack.n === 2, null, { timeout: 15000 });
  console.log('  drop of 2 files on Load data -> a 2-frame movie; single-file targets load the first and say so');

  // 12. A drop on no button loads nothing and says why; the movie stays.
  const before = await page.evaluate(() => stack.n);
  await fire('dragenter', raw.x, raw.y, two);
  await fire('dragover', raw.x, raw.y, two);
  r = await fire('drop', raw.x, raw.y, [{ name: 'x.tif', b64: tiff(9) }]);
  assert.ok(r.prevented);
  assert.ok(/Nothing loaded/.test(await logText()));
  assert.equal(await page.evaluate(() => stack.n), before);

  // 13. A cancelled drag (no leave, no drop) ends by itself.
  await fire('dragenter', ld.x, ld.y, two);
  assert.ok((await state()).on);
  await page.waitForFunction(() => !document.body.classList.contains('dnd-on'), null, { timeout: 4000 });

  console.log('Drag and drop: PASS');
} finally { await browser.close(); }
