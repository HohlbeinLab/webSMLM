#!/usr/bin/env node
// Preview PSF follows the PSF settings while it is shown: a change rebuilds the kernel at the same z with the same zoom; the scale
// bar is in kernel samples; several changes in a row end on the last setting; other settings and a hidden preview start no build; the Gaussian model closes it.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };

const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(async () => {
    const wait = ms => new Promise(f => setTimeout(f, ms)), out = {};
    const set = (id, v) => { $(id).value = v; $(id).dispatchEvent(new Event('change')); };
    const settle = async old => { for (let i = 0; i < 300 && psfPreviewStack === old; i++) await wait(50); for (let i = 0; i < 300 && (_psfRefreshBusy || _psfRefreshAgain); i++) await wait(50); await wait(300); };
    const zNow = () => Math.round((psfPreviewIndex - psfPreviewStack.focusIndex) * psfPreviewStack.zStepNm);
    set('simulation_psfZRange', 400); set('simulation_psfZStep', 50); set('simulation_psfZernikePreset', 'none');
    const before = psfPreviewStack; await wait(400); out.hidden = psfPreviewStack === before;
    await previewPsf();
    showPsfSlice(psfPreviewStack.focusIndex + 4); rawView.zoom *= 2; const zoom = rawView.zoom;
    let old = psfPreviewStack, img = rawPixelData.arr.slice();
    set('simulation_psfZernikePreset', 'astigStrong'); await settle(old);
    out.changed = psfPreviewStack !== old && rawPixelData.arr.some((v, i) => Math.abs(v - img[i]) > 1e-3 * old.globalMax);
    out.z = zNow(); out.zoomKept = rawView.zoom === zoom;
    const bar = drawScaleBar; let nm = 0; drawScaleBar = (c, w, h, v) => { nm = v * rawView.zoom; }; drawRawView(); drawScaleBar = bar; out.bar = nm;
    old = psfPreviewStack; set('simulation_psfZStep', 25); await settle(old);
    out.zStep = [zNow(), psfPreviewStack.nz, +$('psfScrub').max, +$('psfScrub').value === psfPreviewIndex];
    old = psfPreviewStack; set('simulation_psfNA', 1.2); await wait(170); set('simulation_psfNA', 1.3); await wait(20); set('simulation_psfNA', 1.35); await settle(old);
    out.last = psfPreviewStack === await getOrBuildPsfKernelStack(readPsfConfigFromUI()) && paramValue('simulation_psfNA') === 1.35;
    old = psfPreviewStack; set('dens', 0.3); await wait(400); out.other = psfPreviewStack === old && !_psfRefreshBusy;
    set('simulation_psfModel', 'gaussian'); await wait(400); out.closed = !rawPsfView && $('psfPreviewBtn').textContent === 'Preview PSF';
    return out;
  });
  record('hidden preview: a change builds nothing', r.hidden);
  record('a change of the aberration preset is shown', r.changed);
  record('same z and zoom afterwards', r.z === 200 && r.zoomKept, `z ${r.z} nm`);
  record('scale bar uses the kernel sample size', Math.abs(r.bar - 25) < 1e-6, `${r.bar} nm per sample`);
  record('another z step keeps the z in nm and updates the slider', r.zStep[0] === 200 && r.zStep[1] === 33 && r.zStep[2] === 32 && r.zStep[3], JSON.stringify(r.zStep));
  record('quick changes end on the last value', r.last);
  record('a setting outside the PSF builds nothing', r.other);
  record('the Gaussian model closes the preview', r.closed);
  console.log(`\nResults: ${writeResults('test-psf-preview', { results })}`);
} finally { await browser.close(); }
if (failures.length) { console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`); process.exitCode = 1; }
else console.log('\nAll PSF preview checks passed.');
