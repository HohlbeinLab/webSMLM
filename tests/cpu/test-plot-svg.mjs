#!/usr/bin/env node
// Plots that use more of the canvas API than lines and labels export as SVG: every view of Compare to GT, and FRC
// with its 3D curves. The SVG recorder implements only a part of that API, so a missing method shows only on export.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(async () => {
    const out = {}, draw = (name, fn) => { try { const { svgText, pngDataUrl } = renderPlotBothFormats(fn); out[name] = { bytes: svgText.length, bad: /NaN|undefined|Infinity/.test(svgText), xml: !new DOMParser().parseFromString(svgText, 'image/svg+xml').querySelector('parsererror'), png: pngDataUrl.length, svgText }; } catch (e) { out[name] = { error: e.message }; } };
    const rnd = mulberry32(5), locs = [], events = [];
    for (let i = 0; i < 4000; i++) { const x = 5 + 50 * rnd(), y = 5 + 50 * rnd(), z = 800 * rnd() - 400, e = () => 0.15 * (rnd() + rnd() + rnd() - 1.5);
      for (let k = 0; k < 6; k++) locs.push({ x: x + e(), y: y + e(), z: z + 250 * e(), frame: (rnd() * 5000) | 0, photons: 1000, lpx: 0.08, lpy: 0.08, sigma: 1.3, bgstd: 1 }); }
    const frc = await frcResolution(locs, 100, 10, () => {}, () => {}, 'blocks', true); out.has3d = !!(frc.z3 && !frc.z3.err);
    draw('FRC 3D', () => drawFrcPlot(frc));
    $('simulation_structureType').value = 'uniform3D'; $('frames').value = 80; $('simulation_fov').value = 64; paramOverrides.simulation_seed = 7;
    await runSimulation(); await run(); await computeTruthScore();
    if (lastTruthScore) for (const m of truthPlotModes(lastTruthScore)) { truthPlotMode = m; draw('Compare to GT: ' + m, () => drawTruthScorePlot(lastTruthScore)); }
    return out;
  });
  const { has3d, ...plots } = r;
  const record = (id, ok, detail) => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id} — ${detail}`); };
  record('FRC has axial and shell curves', has3d, String(has3d));
  record('Compare to GT has several views', Object.keys(plots).length > 2, `${Object.keys(plots).length - 1}`);
  for (const [name, p] of Object.entries(plots)) record(name, !p.error && p.xml && !p.bad && p.bytes > 2000 && p.png > 5000, p.error || `${p.bytes} bytes`);
  if (process.env.PLOT_SVG_DIR) { const { writeFileSync } = await import('node:fs'); for (const [n, p] of Object.entries(plots)) if (p.svgText) writeFileSync(`${process.env.PLOT_SVG_DIR}/${n.replace(/\W+/g, '_')}.svg`, p.svgText); }
  console.log(`\nResults: ${writeResults('test-plot-svg', { results })}`);
} finally { await browser.close(); }
if (failures.length) { console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`); process.exitCode = 1; }
else console.log('\nAll plot export checks passed.');
