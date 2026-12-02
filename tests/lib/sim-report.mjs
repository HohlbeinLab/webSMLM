// The standalone HTML report of tests/livestream/sim-experiment.mjs (auto mode): accuracy (deterministic for a seed) and timing
// (varies with the machine) in separate tables, the readings beside their informational bands, and two charts of the
// first (baseline) row. renderSimReport(data) is pure; simReportWriter() has the shape tests/lib/report.mjs writeResults() wants.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './launch.mjs';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const f = (x, d = 3) => (x === null || x === undefined || Number.isNaN(x) ? '–' : Number(x).toFixed(d));
const ms = x => (x === null || x === undefined ? '–' : x >= 1000 ? `${(x / 1000).toFixed(2)} s` : `${Math.round(x)} ms`);

function chart(title, series, w = 440, h = 150) {
  const all = series.flatMap(s => s.y.filter(v => v !== null && Number.isFinite(v)));
  if (!all.length) return '';
  const lo = Math.min(0, ...all), hi = Math.max(...all, lo + 1e-9), n = Math.max(...series.map(s => s.y.length), 2);
  const X = i => 36 + (w - 44) * i / (n - 1), Y = v => h - 18 - (h - 30) * (v - lo) / (hi - lo);
  const lines = series.map(s => `<polyline fill="none" stroke="${s.color}" stroke-width="1.6" points="${s.y.map((v, i) => (v === null ? '' : `${X(i).toFixed(1)},${Y(v).toFixed(1)}`)).filter(Boolean).join(' ')}"/>`).join('');
  const key = series.map((s, i) => `<text x="${40 + i * 120}" y="12" fill="${s.color}" font-size="11">${esc(s.name)}</text>`).join('');
  return `<figure><svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(title)}"><rect width="${w}" height="${h}" fill="none" stroke="currentColor" opacity=".2"/>${key}${lines}<text x="2" y="${Y(hi) + 4}" font-size="10" fill="currentColor">${f(hi, 2)}</text><text x="2" y="${Y(lo) + 4}" font-size="10" fill="currentColor">${f(lo, 2)}</text></svg><figcaption>${esc(title)}</figcaption></figure>`;
}

export function renderSimReport(d) {
  const rows = d.rows || [], base = rows.find(r => r.status === 'ok');
  const acc = rows.map(r => r.status !== 'ok' ? `<tr><td>${esc(r.id)}</td><td colspan="8">${esc(r.status)}: ${esc(r.error || r.reason || '')}</td></tr>` : `<tr><td>${esc(r.id)}</td><td>${esc(r.route)}</td><td>${esc(r.description)}</td><td>${f(r.accuracy.summary.pooled.F1_50)}</td><td>${f(r.accuracy.summary.pooled.mAP)}</td><td>${f(r.accuracy.summary.perFrameMean.fgIou)}</td><td>${f(r.accuracy.summary.perFrameMean.countError)}</td><td>${f(r.accuracy.summary.perFrameMean.absCountError)}</td><td>${r.accuracy.summary.frames}</td></tr>`).join('');
  // Both routes ran on the same frames: the rows that exist under each, side by side ("baseline" and "baseline (source)").
  const pairs = rows.filter(r => r.status === 'ok' && r.route === 'live').map(l => [l, rows.find(s => s.status === 'ok' && s.route === 'source' && s.id === `${l.id} (source)`)]).filter(([, s]) => s);
  const cmp = pairs.length ? `<h2>The two routes on the same frames</h2><p class="note">live = the app segments the newest streamed frame itself; source = each frame is also pushed as a source image and segmented once.</p><table><tr><th>row</th><th>route</th><th>F1@0.5</th><th>mAP</th><th>latency p50</th><th>p95</th><th>skipped / sent</th></tr>${pairs.flatMap(([l, s]) => [l, s].map(r => `<tr><td>${esc(l.id)}</td><td>${esc(r.route)}</td><td>${f(r.accuracy.summary.pooled.F1_50)}</td><td>${f(r.accuracy.summary.pooled.mAP)}</td><td>${ms(r.timing.latencyMs.p50)}</td><td>${ms(r.timing.latencyMs.p95)}</td><td>${r.timing.skipped} / ${r.timing.sent}</td></tr>`)).join('')}</table>` : '';
  const tim = rows.filter(r => r.status === 'ok').map(r => `<tr><td>${esc(r.id)}</td><td>${esc(r.route)}</td><td>${f(r.timing.fps, 2)}</td><td>${ms(r.timing.latencyMs.p50)}</td><td>${ms(r.timing.latencyMs.p95)}</td><td>${ms(r.timing.latencyMs.max)}</td><td>${ms(r.timing.arrivalMs && r.timing.arrivalMs.p50)}</td><td>${r.timing.lost ?? '–'}</td><td>${r.timing.skipped} / ${r.timing.sent}</td><td>${r.timing.queueMax ?? 'n/a'}</td><td>${esc(r.timing.adapter)}</td><td>${f(r.timing.heapMB.peak, 0)} MB</td></tr>`).join('');
  const bands = rows.flatMap(r => (r.readings || []).map(x => `<tr class="${x.status}"><td>${esc(r.id)}</td><td>${esc(x.name)}</td><td>${f(x.value)}</td><td>${esc(x.band)}</td><td>${esc(x.status)}</td></tr>`)).join('');
  const charts = base ? chart('cell count per frame, first row', [
    { name: 'ground truth', color: '#2a7', y: base.accuracy.perFrame.map(p => p.nGt) }, { name: 'segmented', color: '#c52', y: base.accuracy.perFrame.map(p => p.nPred) }])
    + chart('F1@0.5 per frame, first row', [{ name: 'F1@0.5', color: '#46c', y: base.accuracy.perFrame.map(p => p.f1_50) }])
    + chart('latency (s) per frame, first row', [{ name: 'frame sent to mask', color: '#a4a', y: (base.timing.latencyPerFrameMs || []).map(v => (v === null ? null : v / 1000)) }]) : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Simulated live experiment</title>
<style>:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1b;--mut:#666;--line:#ccc;--ok:#2a7;--no:#c52}@media(prefers-color-scheme:dark){:root{--bg:#161616;--fg:#e8e8e8;--mut:#9a9a9a;--line:#3a3a3a}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif;margin:0;padding:16px;max-width:1200px}h1{font-size:20px}h2{font-size:16px;margin-top:26px}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border:1px solid var(--line);padding:3px 7px;text-align:left}th{font-weight:600}tr.within td:last-child{color:var(--ok)}tr.outside td:last-child{color:var(--no)}.note{color:var(--mut)}p.src{border:1px solid var(--line);padding:4px 8px;display:inline-block}p.src.mock{border:2px solid var(--no);color:var(--no)}figure{display:inline-block;margin:6px 10px 6px 0}figcaption{font-size:12px;color:var(--mut)}</style></head><body>
<h1>Simulated live experiment</h1>
<p class="src${d.source && d.source.kind === 'mock' ? ' mock' : ''}"><b>Stream source: ${esc(d.source ? d.source.label : 'not recorded (a result from before the source was named)')}</b></p>
<p class="note">${esc(d.startedAt)} · seed ${esc(d.seed)} · ${esc(d.movie.frames)} movie frames (${esc(f(d.movie.pixelNm, 1))} nm/px, ${esc(d.movie.dtMin)} min per frame, ${esc(d.movie.cellsFirst)} to ${esc(d.movie.cellsLast)} cells) · streamed ${esc(d.framesStreamed)} frames with stride ${esc(d.stride)} at ${esc(d.fps)} fps · model ${esc(d.model.name)} ${esc(d.model.version)} (${esc(d.model.file)}) · app ${esc(d.app.html)}</p>
<p><b>Read this first.</b> ${esc(d.circularity)}</p>
<h2>Accuracy — deterministic for a seed, model and settings</h2>
<table><tr><th>row</th><th>route</th><th>what changed</th><th>F1@0.5 (pooled)</th><th>mAP (pooled)</th><th>foreground IoU</th><th>count error (signed)</th><th>count error (abs)</th><th>frames scored</th></tr>${acc}</table>
<h2>Timing — varies with the machine, the GPU and the load</h2>
<table><tr><th>row</th><th>route</th><th>fps</th><th>latency p50</th><th>p95</th><th>max</th><th>sent to page p50</th><th>lost</th><th>skipped / sent</th><th>queue max</th><th>adapter</th><th>heap peak</th></tr>${tim}</table>
${cmp}
<h2>Readings against the informational bands</h2><p class="note">${esc(d.bands._note)}</p>
<table><tr><th>row</th><th>reading</th><th>value</th><th>band</th><th></th></tr>${bands}</table>
<h2>First row, frame by frame</h2>${charts}
${(d.notes || []).length ? `<h2>Notes</h2><ul>${d.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
</body></html>`;
}

export function simReportWriter({ resultFiles }) {
  const data = JSON.parse(readFileSync(resultFiles[0], 'utf8'));
  const reportPath = join(repoRoot, 'tests', 'results', 'sim-experiment-report.html');
  writeFileSync(reportPath, renderSimReport(data));
  return { reportPath };
}
