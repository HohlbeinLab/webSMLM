// Instance-segmentation scores of one frame against its ground truth, with the definitions of the kit's
// tools/segmodel/segmodel/eval/metrics.py (image_metrics() and summarise()): labels are relabelled 1..n in order of first
// appearance, an instance matches at IoU >= t one to one (greedy by descending IoU, ties: lower ground-truth id, then
// lower prediction id), AP = TP / (TP + FP + FN), F1 = 2 TP / (2 TP + FP + FN), both 1 when there is nothing to find or
// predict, mAP = the mean AP over t = 0.50 .. 0.95. tests/livestream/test-sim-experiment.mjs checks this file against
// the kit's Python on real label images, so a change on either side that drifts fails there.
export const THRESHOLDS = Array.from({ length: 10 }, (_, i) => Math.round((0.5 + 0.05 * i) * 100) / 100);

// Labels 1..n in order of first appearance in raster order (0 stays 0); {labels: Int32Array, n}.
export function relabel(lab) {
  const out = new Int32Array(lab.length), map = new Map();
  for (let i = 0; i < lab.length; i++) {
    const v = lab[i];
    if (v === 0) continue;
    let k = map.get(v);
    if (k === undefined) { k = map.size + 1; map.set(v, k); }
    out[i] = k;
  }
  return { labels: out, n: map.size };
}

const ap = (tp, fp, fn) => (tp + fp + fn === 0 ? 1 : tp / (tp + fp + fn));
const f1 = (tp, fp, fn) => (2 * tp + fp + fn === 0 ? 1 : 2 * tp / (2 * tp + fp + fn));

// One frame: gt and pred are label images of the same length (0 = background). Returns
// {nGt, nPred, tp[], fp[], fn[] (per threshold), f1_50, ap50, mAP, fgIou, countError (null without ground truth)}.
export function scoreFrame(gt, pred, thresholds = THRESHOLDS) {
  if (gt.length !== pred.length) throw new Error(`scoreFrame: ${gt.length} ground-truth pixels against ${pred.length} predicted`);
  const g = relabel(gt), p = relabel(pred), ng = g.n, np = p.n;
  const areaG = new Float64Array(ng + 1), areaP = new Float64Array(np + 1), inter = new Map();
  let fgBoth = 0, fgEither = 0;
  for (let i = 0; i < g.labels.length; i++) {
    const a = g.labels[i], b = p.labels[i];
    areaG[a]++; areaP[b]++;
    if (a > 0 || b > 0) fgEither++;
    if (a > 0 && b > 0) { fgBoth++; const key = a * (np + 1) + b; inter.set(key, (inter.get(key) || 0) + 1); }
  }
  const pairs = [];
  for (const [key, n] of inter) {
    const a = Math.floor(key / (np + 1)), b = key % (np + 1);
    pairs.push({ a, b, iou: n / (areaG[a] + areaP[b] - n) });
  }
  pairs.sort((x, y) => y.iou - x.iou || x.a - y.a || x.b - y.b);
  const tp = thresholds.map(t => {
    const usedG = new Set(), usedP = new Set();
    let n = 0;
    for (const q of pairs) {
      if (q.iou < t) break;
      if (!usedG.has(q.a) && !usedP.has(q.b)) { usedG.add(q.a); usedP.add(q.b); n++; }
    }
    return n;
  });
  const fp = tp.map(x => np - x), fn = tp.map(x => ng - x), i50 = thresholds.indexOf(0.5);
  return { nGt: ng, nPred: np, tp, fp, fn, f1_50: f1(tp[i50], fp[i50], fn[i50]), ap50: ap(tp[i50], fp[i50], fn[i50]),
    mAP: thresholds.reduce((s, _, i) => s + ap(tp[i], fp[i], fn[i]), 0) / thresholds.length,
    fgIou: fgEither === 0 ? 1 : fgBoth / fgEither, countError: ng === 0 ? null : (np - ng) / ng };
}

const mean = v => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : null);
export function quantile(v, q) {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b), x = (s.length - 1) * q, lo = Math.floor(x);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (x - lo);
}

// The headline numbers of many frames (rows of scoreFrame()): pooled as the kit does (TP, FP, FN summed over the frames
// per threshold, then AP and F1) beside the per-frame means; frames without ground truth leave countError out.
export function summarise(rows, thresholds = THRESHOLDS) {
  const i50 = thresholds.indexOf(0.5), T = thresholds.length;
  const tp = Array.from({ length: T }, (_, i) => rows.reduce((s, r) => s + r.tp[i], 0));
  const fp = Array.from({ length: T }, (_, i) => rows.reduce((s, r) => s + r.fp[i], 0));
  const fn = Array.from({ length: T }, (_, i) => rows.reduce((s, r) => s + r.fn[i], 0));
  const counts = rows.map(r => r.countError).filter(x => x !== null);
  return {
    frames: rows.length,
    pooled: { F1_50: rows.length ? f1(tp[i50], fp[i50], fn[i50]) : null,
      mAP: rows.length ? mean(tp.map((_, i) => ap(tp[i], fp[i], fn[i]))) : null },
    perFrameMean: { F1_50: mean(rows.map(r => r.f1_50)), mAP: mean(rows.map(r => r.mAP)), fgIou: mean(rows.map(r => r.fgIou)),
      countError: mean(counts), absCountError: mean(counts.map(Math.abs)) },
  };
}
