// Browser capability fallbacks: no Save-As picker (Firefox/Safari) downloads directly, a missing WebGPU stays
// silent, a worker failure shows a dismissible notice, and Save plot/image asks for window and file type in the page.
import assert from 'node:assert/strict';
import { launchPage } from '../lib/launch.mjs';

const { browser, page } = await launchPage({ headless: true });
try {
  const noPicker = () => page.evaluate(() => Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined }));
  const noticeShown = () => page.locator('#compatNotice').isVisible();

  await noPicker();
  const download = page.waitForEvent('download');
  await page.evaluate(() => saveBlob(new Blob(['ok'], { type: 'text/plain' }), 'fallback.txt', 'Text', 'text/plain', '.txt'));
  assert.equal((await download).suggestedFilename(), 'fallback.txt');
  assert.equal(await noticeShown(), false, 'a missing save picker is normal: no banner');
  assert.doesNotMatch(await page.locator('#logText').textContent(), /need http\(s\)/i);

  // Save localisations (CSV/.smlm/.hdf5) shares the same no-picker path: a download target, no handle
  const locTarget = await page.evaluate(async () => { const t = await pickLocSaveTarget('csv', 'x_locs'); return { name: t.name, handle: t.handle }; });
  assert.deepEqual(locTarget, { name: 'x_locs.csv', handle: null });
  const locDownload = page.waitForEvent('download');
  await page.evaluate(() => writeLocSave({ handle: null, name: 'x_locs.csv' }, new Blob(['a,b'])));
  assert.equal((await locDownload).suggestedFilename(), 'x_locs.csv');

  await page.evaluate(() => Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => { throw new Error('permission denied'); } }));
  const rejected = page.waitForEvent('download');
  await page.evaluate(() => saveBlob(new Blob(['ok']), 'rejected.txt', 'Text', 'text/plain', '.txt'));
  assert.equal((await rejected).suggestedFilename(), 'rejected.txt');
  assert.match(await page.locator('#logText').textContent(), /permission denied/i);

  const gpu = await page.evaluate(async () => {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: undefined });
    return (await getGpuEngine()).available;
  });
  assert.equal(gpu, false);
  assert.equal(await noticeShown(), false, 'no WebGPU is normal: CPU path, no banner');

  const worker = await page.evaluate(async () => {
    Object.defineProperty(window, 'Worker', { configurable: true, value: undefined });
    return await getPool();
  });
  assert.equal(worker, null);
  assert.equal(await noticeShown(), true);
  const workerNotice = await page.locator('#compatNotice').textContent();
  assert.match(workerNotice, /localization worker/i);
  assert.match(workerNotice, /single.threaded/i);
  await page.locator('#compatNoticeClose').click();
  assert.equal(await noticeShown(), false, 'the notice can be dismissed');

  assert.equal(await page.evaluate(() => getRenderWorker()), null);
  assert.match(await page.locator('#compatNotice').textContent(), /reconstruction worker.*main thread/i);
  // On a fresh page: the checks above switched GPU and workers off.
  await page.reload(); await page.waitForFunction(() => typeof _buttonsReady !== 'undefined' && _buttonsReady); await noPicker();
  const names = [];
  page.on('download', d => names.push(d.suggestedFilename()));
  // Save plot/image: the page asks for window and file type, and one click saves exactly that one file.
  const rows = () => page.evaluate(() => { $('saveImgBtn').click(); const m = $('saveImgModal').classList.contains('open');
    return { m, btns: [...$('saveImgRows').children].map(e => e.tagName === 'BUTTON' ? e.textContent : `[${e.firstChild.textContent}: ${e.lastChild.textContent}]`).join(' ') }; });
  const pick = i => page.evaluate(i => $('saveImgRows').querySelectorAll('button')[i].click(), i);
  const wait = () => page.waitForTimeout(900);
  const took = async () => { await wait(); return names.splice(0).sort(); };
  await page.evaluate(async () => { $('frames').value = 20; await runSimulation(); await run(); await correctDrift(); });
  names.length = 0;
  const plotAndImage = await rows();
  assert.ok(plotAndImage.m && /^\[Left window: [^\]]+\] PNG SVG \[Right window: SMLM reconstruction\] PNG \[Both windows: two files\] PNG SVG \+ PNG$/.test(plotAndImage.btns), JSON.stringify(plotAndImage));
  await pick(1); assert.deepEqual(await took(), ['webSMLM_simulated_drift.svg']);
  await rows(); await pick(0); assert.deepEqual(await took(), ['webSMLM_simulated_drift.png']);
  await rows(); await pick(4); assert.deepEqual(await took(), ['webSMLM_simulated_SMLM.png', 'webSMLM_simulated_drift.svg']);
  assert.ok(await page.evaluate(() => rawIsPlot && !_plotExportMode && !_plotTarget), 'the plot is back in the screen theme');
  console.log('PASS browser capability fallbacks');
} finally {
  await browser.close();
}
