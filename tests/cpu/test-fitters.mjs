#!/usr/bin/env node
// The CPU fitters against their definition rather than against another implementation: on simulated Poisson spots
//   1. every accepted MLE fit (spherical, elliptical, rotated with fixed/free/pinned angle, fixed background) sits at a maximum
//      of the Poisson likelihood of its own model, and the reported CRLB is the inverse of the numerically built Fisher matrix;
//   2. every accepted least-squares fit sits at a minimum of the squared residuals;
//   3. the phasor fit equals a direct Fourier sum, and its aperture photometry a plain loop, also where the annulus leaves the image;
//   4. a fit does not depend on the fits before it (the fitters share scratch arrays, resized with the window);
//   5. a spot on a dark background, where the fitted background ends at 0, is fitted like any other;
//   6. least squares follows a wide PSF beyond 4 px.
import { launchPage } from '../lib/launch.mjs';
import { writeResults } from '../lib/report.mjs';

const results = [], failures = [];
const record = (id, ok, detail = '') => { results.push({ id, ok, detail }); if (!ok) failures.push(id); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };

const { browser, page } = await launchPage({ headless: true });
try {
  const r = await page.evaluate(() => {
    const rnd = mulberry32(11), W = 240, H = 200, OFF = 100, GAIN = 0.5, SEED = 1.3;
    const pois = m => { if (m > 40) return Math.max(0, Math.round(m + Math.sqrt(m) * Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd())));
      const L = Math.exp(-m); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };
    // the models, written out per pixel
    const sep = (x, y, t) => t[2] * mleGInt(x, t[0], t[4]) * mleGInt(y, t[1], t.length > 5 ? t[5] : t[4]) + t[3];
    const rot = ang => (x, y, t) => { const a0 = ang ?? t[6], c = Math.cos(a0), s = Math.sin(a0), dx = x - t[0], dy = y - t[1], a = dx * c - dy * s, b = dx * s + dy * c;
      return t[2] * Math.exp(-0.5 * (a * a / t[4] ** 2 + b * b / t[5] ** 2)) + t[3]; };
    const gauss = (x, y, t) => t[2] * Math.exp(-((x - t[0]) ** 2 + (y - t[1]) ** 2) / (2 * t[4] ** 2)) + t[3];
    const img = new Float32Array(W * H), at = [];
    for (let y = 10; y < H - 10; y += 14) for (let x = 10; x < W - 10; x += 14) {
      const t = [x + rnd() - 0.5, y + rnd() - 0.5, 400 + 2000 * rnd(), 0, 1.15 + 0.5 * rnd(), 1.15 + 0.5 * rnd()]; at.push([x, y]);
      for (let j = -7; j < 7; j++) for (let i = -7; i < 7; i++) img[(y + j) * W + x + i] = sep(x + i, y + j, t);
    }
    for (let i = 0; i < img.length; i++) img[i] = pois(img[i] + 6) / GAIN + OFF;
    const data = (x, y) => (img[y * W + x] - OFF) * GAIN;
    // Newton step still left at the solution, in units of each parameter's CRLB, from numerical derivatives; and that CRLB
    const check = (model, t, held, cx, cy, win, lsq) => {
      const free = t.map((_, i) => i).filter(i => !held.includes(i)), n = free.length, F = Array.from({ length: n }, () => Array(n).fill(0)), g = Array(n).fill(0), rad = (win - 1) / 2;
      for (let y = cy - rad; y <= cy + rad; y++) for (let x = cx - rad; x <= cx + rad; x++) {
        const mu = model(x, y, t), wgt = lsq ? 1 : 1 / mu;
        const J = free.map(i => { const h = 1e-5 * Math.max(1, Math.abs(t[i])), a = t.slice(), b = t.slice(); a[i] += h; b[i] -= h; return (model(x, y, a) - model(x, y, b)) / (2 * h); });
        J.forEach((u, i) => { g[i] += u * (data(x, y) - mu) * wgt; J.forEach((v, k) => { F[i][k] += u * v * wgt; }); });
      }
      const step = solveLin(F.map(q => q.slice()), g), crlb = free.map((_, i) => Math.sqrt(solveLin(F.map(q => q.slice()), free.map((_, k) => +(k === i)))[i]));
      return { step: Math.max(...step.map((v, i) => Math.abs(v) / crlb[i])), crlb: Object.fromEntries(free.map((p, i) => [p, crlb[i]])) };
    };
    const out = {}, EPS = 1e-4;
    const run = (name, fit, theta, model, held, sds, lsq = false) => {
      let n = 0, step = 0, sd = 0;
      for (const win of [7, 9, 11]) for (const [cx, cy] of at) {
        const L = fit(cx, cy, win); if (!L) continue; n++;
        const c = check(model, theta(L), held, cx, cy, win, lsq); step = Math.max(step, c.step);
        for (const [p, key] of Object.entries(sds)) sd = Math.max(sd, Math.abs(L[key] / c.crlb[p] - 1));
      }
      out[name] = { n, of: 3 * at.length, step, sd };
    };
    const lat = { 0: 'lpx', 1: 'lpy' }, wid = { ...lat, 4: 'lpsx', 5: 'lpsy' };
    run('MLE spherical', (x, y, w) => gaussianMLEspheric(img, W, H, x, y, w, SEED, GAIN, OFF, EPS), L => [L.x, L.y, L.photons, L.bg, L.sigma], sep, [], lat);
    run('MLE spherical, fixed background', (x, y, w) => gaussianMLEsphericFixedBg(img, W, H, x, y, w, SEED, 6, GAIN, OFF, EPS), L => [L.x, L.y, L.photons, L.bg, L.sigma], sep, [3], lat);
    run('MLE elliptical', (x, y, w) => gaussianMLEelliptic(img, W, H, x, y, w, SEED, GAIN, OFF, EPS), L => [L.x, L.y, L.photons, L.bg, L.sx, L.sy], sep, [], wid);
    const e6 = L => [L.x, L.y, L.amp, L.bg, L.sx, L.sy], e7 = L => [...e6(L), L.angle];
    run('MLE rotated, fixed angle', (x, y, w) => gaussianMLEellipticangled(img, W, H, x, y, w, SEED, GAIN, OFF, EPS, 0.3), e6, rot(0.3), [], wid);
    run('MLE rotated, free angle', (x, y, w) => gaussianMLEellipticangled(img, W, H, x, y, w, SEED, GAIN, OFF, EPS), e7, rot(), [], { ...wid, 6: 'lpangle' });
    run('MLE rotated, fixed background', (x, y, w) => gaussianMLEellipticangled(img, W, H, x, y, w, SEED, GAIN, OFF, EPS, null, 6), e7, rot(), [3], { ...wid, 6: 'lpangle' });
    run('MLE rotated, pinned angle and background', (x, y, w) => gaussianMLEellipticangled(img, W, H, x, y, w, SEED, GAIN, OFF, EPS, null, 6, 0.3), e7, rot(), [3, 6], wid);
    run('least squares', (x, y, w) => gaussianFit(img, W, H, x, y, w, SEED, GAIN, OFF), L => [L.x, L.y, L.photons / (2 * Math.PI * L.sigma ** 2), L.bg, L.sigma], gauss, [], {}, true);

    // 3. phasor, up to the image edge
    let dPh = 0, dAp = 0, nPh = 0;
    for (const win of [7, 9]) for (const [cx, cy] of [...at, [4, 4], [W - 5, 5], [5, H - 5], [W - 5, H - 5], [100, 4]]) {
      const L = phasorFit(img, W, H, cx, cy, win, GAIN, OFF), rad = (win - 1) / 2, f = { x: [0, 0], y: [0, 0] }, sig = [], bg = []; nPh++;
      for (let j = 0; j < win; j++) for (let i = 0; i < win; i++) { const v = data(cx - rad + i, cy - rad + j);
        for (const [k, q] of [['x', i], ['y', j]]) { f[k][0] += v * Math.cos(2 * Math.PI * q / win); f[k][1] += v * Math.sin(2 * Math.PI * q / win); } }
      const pos = k => { const a = Math.atan2(f[k][1], f[k][0]); return (a < 0 ? a + 2 * Math.PI : a) * win / (2 * Math.PI); };
      dPh = Math.max(dPh, Math.abs(L.x - (cx - rad + pos('x'))), Math.abs(L.y - (cy - rad + pos('y'))));
      let nSig = 0;
      for (let j = -12; j <= 12; j++) for (let i = -12; i <= 12; i++) { const d = Math.hypot(i, j), inside = cx + i >= 0 && cx + i < W && cy + j >= 0 && cy + j < H;
        if (d <= rad) { nSig++; if (inside) sig.push(data(cx + i, cy + j)); } else if (d <= rad + 2.5 && inside) bg.push(data(cx + i, cy + j)); }
      const b = percentile(bg.slice().sort((p, q) => p - q), 0.56), m = bg.reduce((p, q) => p + q, 0) / bg.length;
      const want = { photons: Math.max(0, sig.reduce((p, q) => p + q, 0) - b * nSig), bg: b, bgstd: Math.sqrt(bg.reduce((p, q) => p + (q - m) ** 2, 0) / bg.length) };
      for (const k in want) dAp = Math.max(dAp, Math.abs(L[k] - want[k]) / Math.max(1, Math.abs(want[k])));
    }
    out.phasor = { n: nPh, position: dPh, photometry: dAp };

    // 4. the same fits in another order, window sizes and methods interleaved
    const jobs = []; for (const win of [7, 9, 11]) for (const [x, y] of at.slice(0, 40)) jobs.push(
      () => gaussianMLEspheric(img, W, H, x, y, win, SEED, GAIN, OFF), () => gaussianMLEelliptic(img, W, H, x, y, win, SEED, GAIN, OFF),
      () => gaussianMLEellipticangled(img, W, H, x, y, win, SEED, GAIN, OFF), () => gaussianMLEsphericFixedBg(img, W, H, x, y, win, SEED, 6, GAIN, OFF),
      () => gaussianFit(img, W, H, x, y, win, SEED, GAIN, OFF), () => phasorFit(img, W, H, x, y, win, GAIN, OFF));
    const first = jobs.map(f => JSON.stringify(f())), again = Array(jobs.length);
    for (let i = 0; i < jobs.length; i++) { const k = (i * 379) % jobs.length; again[k] = JSON.stringify(jobs[k]()); }
    // 5. dark background
    const w5 = 21, one = (N, bg, s) => { const x = 10 + rnd() - 0.5, y = 10 + rnd() - 0.5, a = new Float32Array(w5 * w5); for (let j = 0; j < w5; j++) for (let i = 0; i < w5; i++) a[j * w5 + i] = pois(sep(i, j, [x, y, N, bg, s])); return { a, x }; };
    const mle = { spherical: s => gaussianMLEspheric(s.a, w5, w5, 10, 10, 7, SEED), elliptical: s => gaussianMLEelliptic(s.a, w5, w5, 10, 10, 7, SEED), 'rotated, fixed angle': s => gaussianMLEellipticangled(s.a, w5, w5, 10, 10, 7, SEED, 1, 0, 0.001, 0.3) };
    out.dark = [];
    for (const [name, fit] of Object.entries(mle)) for (const N of [300, 3000]) for (const bg of [0, 0.1, 1]) { let n = 0, z2 = 0, at0 = 0; const T = 500;
      for (let t = 0; t < T; t++) { const s = one(N, bg, 1.3), L = fit(s); if (!L) continue; n++; z2 += ((L.x - s.x) / L.lpx) ** 2; if (L.bg === 0) at0++; }
      out.dark.push({ name, N, bg, kept: n / T, errOverCrlb: +Math.sqrt(z2 / n).toFixed(2), at0 }); }
    // 6. wide PSF
    { const w6 = 61, a = new Float32Array(w6 * w6); for (let j = 0; j < w6; j++) for (let i = 0; i < w6; i++) a[j * w6 + i] = 20000 * mleGInt(i, 30.2, 4.6) * mleGInt(j, 29.9, 4.6) + 10; const L = gaussianFit(a, w6, w6, 30, 30, 31, 4); out.wide = { sigma: L.sigma, photons: L.photons / 20000 }; }
    out.order = { n: jobs.length, same: first.every((v, i) => v === again[i]) };
    return out;
  });
  for (const [name, v] of Object.entries(r)) {
    if (name === 'order') record(`${v.n} fits give the same result in any order`, v.same);
    else if (name === 'dark') { const bad = v.filter(q => !(q.kept > 0.95 && q.errOverCrlb > 0.85 && q.errOverCrlb < 1.2)); record('spots on a dark background are fitted, with the precision reported', !bad.length && v.some(q => q.at0 > 100), JSON.stringify(bad.length ? bad : v.slice(0, 2))); }
    else if (name === 'wide') record('least squares fits a 4.6 px wide PSF', Math.abs(v.sigma - 4.6) < 0.05 && Math.abs(v.photons - 1) < 0.02, JSON.stringify(v));
    else if (name === 'phasor') record('phasor = direct Fourier sum and plain aperture loop', v.position < 1e-9 && v.photometry < 1e-9, JSON.stringify(v));
    // The Newton loop stops at a decrement λ² < MLE_CONV_DECREMENT_TOL (0.05), so no parameter may be left more than λ = 0.22 of its
    // CRLB from the optimum; the CRLB is compared to 1e-3 (numerical derivatives).
    else record(`${name}: at the optimum, CRLB as computed numerically`, v.n > 0.8 * v.of && v.step < Math.sqrt(0.05) && v.sd < 1e-3,
      `${v.n}/${v.of} fits, largest remaining step ${v.step.toExponential(1)} CRLB, CRLB within ${v.sd.toExponential(1)}`);
  }
} catch (e) { record('run completed', false, e.message); }
finally { await browser.close(); }

writeResults('test-fitters', { results });
console.log(`  ${results.filter(q => q.ok).length} passed, ${failures.length} failed`);
if (failures.length) { console.error('Fitter checks failed.'); process.exit(1); }
console.log('Fitter checks passed.');
