// The segmentation model files of this checkout, for the simulated live experiment and the dashboard's model dropdown. No Playwright
// import (the dashboard server loads this), only fs. The model files are private and git-ignored, under temp/segmodel*/runs/*/export.
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The exported models, newest version first (then newest file): [{path (absolute), rel (from the repo root, forward slashes), version, run}].
export function findModels(root = repoRootDir) {
  const temp = join(root, 'temp'), found = [];
  if (!existsSync(temp)) return found;
  for (const d of readdirSync(temp).filter(n => n.startsWith('segmodel'))) {
    const runs = join(temp, d, 'runs');
    if (!existsSync(runs)) continue;
    for (const run of readdirSync(runs)) {
      const exp = join(runs, run, 'export');
      if (!existsSync(exp)) continue;
      for (const f of readdirSync(exp)) {
        const m = /^rod-bf-unet16-(\d+)\.(\d+)\.(\d+)\.safetensors$/.exec(f);   // parity-cases.safetensors is a developer file, not a model
        if (!m) continue;
        const path = join(exp, f);
        found.push({ path, rel: relative(root, path).split('\\').join('/'), version: `${m[1]}.${m[2]}.${m[3]}`, run, key: [+m[1], +m[2], +m[3]], mtime: statSync(path).mtimeMs });
      }
    }
  }
  return found.sort((a, b) => b.key[0] - a.key[0] || b.key[1] - a.key[1] || b.key[2] - a.key[2] || b.mtime - a.mtime)
    .map(({ path, rel, version, run }) => ({ path, rel, version, run }));
}

// The first 8 hex of the model's own sha256 (its header's model_sha256), which tells two files of the same version apart; '' when absent.
const _sha = new Map();
export function modelSha8(path) {
  const key = `${path}|${statSync(path).mtimeMs}`;
  if (!_sha.has(key)) {
    let v = '';
    try {
      const fd = openSync(path, 'r');
      try {
        const head = Buffer.alloc(8);
        readSync(fd, head, 0, 8, 0);
        const n = Number(head.readBigUInt64LE(0)), buf = Buffer.alloc(n);
        readSync(fd, buf, 0, n, 8);
        v = String(((JSON.parse(buf.toString('utf8')).__metadata__) || {}).model_sha256 || '').slice(0, 8);
      } finally { closeSync(fd); }
    } catch { /* an unreadable header: no tag */ }
    _sha.set(key, v);
  }
  return _sha.get(key);
}

// The numbers a model file records about itself (its header): {name, version, synthF1, synthMAP, fgThreshold, hMin}; nulls when absent.
export function readModelInfo(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(8);
    readSync(fd, head, 0, 8, 0);
    const n = Number(head.readBigUInt64LE(0)), buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, 8);
    const meta = JSON.parse(buf.toString('utf8')).__metadata__ || {};
    for (const v of Object.values(meta)) {
      let j; try { j = JSON.parse(v); } catch { continue; }
      if (j && typeof j === 'object' && j.metrics) {
        const s = (j.metrics.sets || []).find(x => x.name === 'synth-test') || {};
        const sets = Object.fromEntries((j.metrics.sets || []).map(x => [x.name, { F1_50: x.F1_50 ?? null, mAP: x.mAP ?? null }]));
        return { name: j.name ?? null, version: j.version ?? null, synthF1: s.F1_50 ?? null, synthMAP: s.mAP ?? null, sets,
          fgThreshold: j.metrics.post_params?.fg_threshold ?? null, hMin: j.metrics.post_params?.h_min ?? null };
      }
    }
  } finally { closeSync(fd); }
  return { name: null, version: null, synthF1: null, synthMAP: null, fgThreshold: null, hMin: null };
}
