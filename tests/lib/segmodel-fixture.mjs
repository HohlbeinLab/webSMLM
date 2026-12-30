// Segmentation-model fixtures for the browser tests: paths, and a Node reader/writer that builds the
// R0-R14 refusal variants (spec §14) with node:crypto SHA-256.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { repoRoot } from './launch.mjs';

export const FIXTURE_DIR = join(repoRoot, 'tests', 'fixtures', 'segmodel');
export const FIXTURES = {
  A: { model: join(FIXTURE_DIR, 'tiny-d2-bilinear-f16-1.0.0.safetensors'), cases: join(FIXTURE_DIR, 'tiny-d2-bilinear-f16-1.0.0.cases.safetensors') },
  B: { model: join(FIXTURE_DIR, 'tiny-d3-nearest-i8-1.0.0.safetensors'), cases: join(FIXTURE_DIR, 'tiny-d3-nearest-i8-1.0.0.cases.safetensors') },
};
// Four heads (foreground, distance, flow_y, flow_x) and postprocess flow-tracking; kept out of FIXTURES, whose loops run
// the distance-watershed.
export const FLOW_FIXTURE = { model: join(FIXTURE_DIR, 'tiny-flow-d2-1.0.0.safetensors'), cases: join(FIXTURE_DIR, 'tiny-flow-d2-1.0.0.cases.safetensors') };
// Random-weight contract-2 models of the static ops (kit: segmodel.py fixtures --contract2). No cases file: the file's own
// selftest.input/output (the kit's run_graph) is the oracle.
export const C2_FIXTURES = {
  'c2-conv': { model: join(FIXTURE_DIR, 'c2-conv.safetensors') },
  'c2-norm': { model: join(FIXTURE_DIR, 'c2-norm.safetensors') },
  'c2-addmul': { model: join(FIXTURE_DIR, 'c2-addmul.safetensors') },
  'c2-attn': { model: join(FIXTURE_DIR, 'c2-attn.safetensors') },
  'c2-attn-global': { model: join(FIXTURE_DIR, 'c2-attn-global.safetensors') },
  'c2-mix': { model: join(FIXTURE_DIR, 'c2-mix.safetensors') },
};
// The contract-2 model with a tattn op (3 frames, selftest.input [3,1,H,W] oldest first), kept out of C2_FIXTURES, whose loops
// run one-frame models. cases: JSON {format, contract, model_sha256, shape: [1,2,H,W], cases: [{avail: [1,1,1] | [0,1,1] |
// [0,0,1], output: base64 of little-endian float32}]}, the kit's run_graph on selftest.input with those frames available.
export const C2_TEMPORAL = {
  'c2-tattn': { model: join(FIXTURE_DIR, 'c2-tattn.safetensors'), cases: join(FIXTURE_DIR, 'c2-tattn.cases.json') },
};
export const BENCH_MODEL = join(repoRoot, 'temp', 'segmodel', 'bench', 'rod-bf-unet16-seeded-0.0.0.safetensors');
export const b64 = buf => Buffer.from(buf).toString('base64');
const sha = b => createHash('sha256').update(b).digest('hex');
const SIZE = { F64: 8, I64: 8, F32: 4, I32: 4, F16: 2, BF16: 2, I8: 1, U8: 1 };

// The page's log lines as the app stored them (unwrapped text of every 'log' entry); #logText is wrapped
// at 80 columns, so exact-string checks read this instead.
export const readLogLines = page => page.evaluate(() => logHistory.filter(e => e.type === 'log').map(e => e.text));

// -> {metadata, model, modelText, tensors:[{name, dtype, shape, bytes(Buffer)}] in file order}
export function readSegModel(buf) {
  buf = Buffer.from(buf);
  const n = Number(buf.readBigUInt64LE(0)), header = JSON.parse(buf.subarray(8, 8 + n).toString('utf8'));
  const metadata = header.__metadata__ || {}; delete header.__metadata__;
  const tensors = Object.entries(header).map(([name, v]) => ({ name, dtype: v.dtype, shape: v.shape,
    bytes: Buffer.from(buf.subarray(8 + n + v.data_offsets[0], 8 + n + v.data_offsets[1])) }))
    .sort((a, b) => header[a.name].data_offsets[0] - header[b.name].data_offsets[0]);
  const modelText = metadata.model;
  return { metadata, model: JSON.parse(modelText), modelText, tensors };
}

// The fixtures' companion files (<model>.cases.safetensors): -> {meta:[case ...], t:name => typed array}.
// meta is the file's `cases` metadata; t() copies a tensor out aligned (F32/F64/I32); has() says whether it exists.
export function readCases(buf) {
  buf = Buffer.from(buf);
  const n = Number(buf.readBigUInt64LE(0)), header = JSON.parse(buf.subarray(8, 8 + n).toString('utf8'));
  const TA = { F32: Float32Array, F64: Float64Array, I32: Int32Array };
  return {
    meta: JSON.parse(header.__metadata__.cases),
    has: name => Object.hasOwn(header, name) && name !== '__metadata__',
    t(name) {
      const v = header[name];
      if (!v) throw new Error('readCases: no tensor ' + name);
      const raw = Uint8Array.from(buf.subarray(8 + n + v.data_offsets[0], 8 + n + v.data_offsets[1]));
      return new TA[v.dtype](raw.buffer);
    },
  };
}

// Parity gates of spec §4.6. p99: the value at index floor(0.99 (n − 1)) of the ascending absolute differences.
export const p99 = d => { const s = Float64Array.from(d).sort(); return s.length ? s[Math.floor(0.99 * (s.length - 1))] : 0; };
// Gate 2a: sigmoid maps max ≤ 1e-4 and p99 ≤ 2e-5; other values |Δ| ≤ 1e-4 + 1e-3·|ref|.
export function gate2a(a, ref, { sigmoid }) {
  const d = Array.from(ref, (r, i) => Math.abs(a[i] - r));
  const max = d.reduce((m, v) => (v > m || Number.isNaN(v) ? v : m), 0);
  const pass = sigmoid ? max <= 1e-4 && p99(d) <= 2e-5 : d.every((v, i) => v <= 1e-4 + 1e-3 * Math.abs(ref[i]));
  return { pass, max, p99: p99(d) };
}
// Gate 2c: |nA − nRef| ≤ m and ≥ nRef − m reference cells matched one-to-one at IoU ≥ 0.95 (IoU > 0.5 is
// one-to-one by construction), m = max(1, ⌊0.01·nRef⌋).
export function gate2c(a, ref) {
  const area = new Map(), areaR = new Map(), inter = new Map();
  for (let i = 0; i < ref.length; i++) {
    const x = a[i], y = ref[i];
    if (x) area.set(x, (area.get(x) || 0) + 1);
    if (y) areaR.set(y, (areaR.get(y) || 0) + 1);
    if (x && y) inter.set(x + ',' + y, (inter.get(x + ',' + y) || 0) + 1);
  }
  let matched = 0;
  for (const [k, n] of inter) { const [x, y] = k.split(',').map(Number); if (n / (area.get(x) + areaR.get(y) - n) >= 0.95) matched++; }
  const nA = area.size, nRef = areaR.size, m = Math.max(1, Math.floor(0.01 * nRef));
  return { pass: Math.abs(nA - nRef) <= m && matched >= nRef - m, nA, nRef, matched, m };
}

// Page-side source (eval it with page.evaluate(src => (0,eval)(src), TREF_SRC)): the reference U-Net T-ref of
// spec §1 "Terms" with zero weights and the §3.4 op ids. trefModel(D, c0, n, mode, {nOut, featCout}) ->
// {desc, tensors} for segCompileGraph(desc, tensors). featCout replaces the last bottleneck conv's cout
// (the OOD feature) and flows into the first decoder concat and conv.
export const TREF_SRC = String.raw`
window.trefModel = function trefModel(D, c0, n, mode, {nOut = 2, featCout} = {}) {
  const ops = [], tensors = {}, ch = l => c0 * 2 ** l;
  const conv = (id, from, cin, cout, k, act) => {
    ops.push({ id, op: 'conv2d', in: [from], cin, cout, k, act });
    tensors[id + '.weight'] = { data: new Float32Array(cout * cin * k * k), shape: [cout, cin, k, k] };
    tensors[id + '.bias'] = { data: new Float32Array(cout), shape: [cout] };
    return id;
  };
  let prev = 'input', prevCh = 1;
  for (let l = 0; l < D; l++) {
    for (let i = 0; i < n; i++) { prev = conv('enc' + l + '.conv' + i, prev, prevCh, ch(l), 3, 'relu'); prevCh = ch(l); }
    ops.push({ id: 'enc' + l + '.pool', op: 'maxpool2d', in: [prev] }); prev = 'enc' + l + '.pool';
  }
  let bCh = ch(D);
  for (let i = 0; i < n; i++) {
    const cout = i === n - 1 && featCout !== undefined ? featCout : ch(D);
    prev = conv('bott.conv' + i, prev, prevCh, cout, 3, 'relu'); prevCh = cout; bCh = cout;
  }
  let upCh = bCh;
  for (let l = D - 1; l >= 0; l--) {
    const up = { id: 'dec' + l + '.up', op: 'upsample2d', in: [prev], mode };
    if (mode === 'bilinear') up.align_corners = false;
    ops.push(up);
    ops.push({ id: 'dec' + l + '.cat', op: 'concat', in: ['enc' + l + '.conv' + (n - 1), 'dec' + l + '.up'] });
    prev = 'dec' + l + '.cat'; prevCh = ch(l) + upCh;
    for (let i = 0; i < n; i++) { prev = conv('dec' + l + '.conv' + i, prev, prevCh, ch(l), 3, 'relu'); prevCh = ch(l); }
    upCh = ch(l);
  }
  conv('head', prev, prevCh, nOut, 1, 'none');
  const desc = {
    input: { channels: 1, pad: { multiple: 2 ** D } },
    graph: { ops, outputs: [{ name: 'foreground', from: 'head', channel: 0, act: 'sigmoid' }, { name: 'distance', from: 'head', channel: 1, act: 'sigmoid' }] },
    ood: { feature: 'bott.conv' + (n - 1), window_px: 16 * 2 ** D },
  };
  return { desc, tensors };
};
`;

// Page-side source: backHalo(c), the tile halo of spec §4.4.1 computed backwards (an output pixel's input
// interval, via the rules in the spec) instead of by the forward propagation segTileHalo uses. c is a
// compiled graph; the probe core edge sits at X = 64 * 2^D.
export const BACK_HALO_SRC = String.raw`
window.backInterval = function backInterval(c, j, a, b){
  if(j<0) return [a,b];
  const o=c.ops[j];
  if(o.op==='conv2d'){ const r=(o.k-1)>>1; return backInterval(c,o.ins[0],a-r,b+r); }
  if(o.op==='maxpool2d') return backInterval(c,o.ins[0],2*a,2*b+1);
  if(o.op==='upsample2d') return o.bilinear ? backInterval(c,o.ins[0],Math.floor((a-1)/2),Math.floor((b+1)/2))
                                           : backInterval(c,o.ins[0],Math.floor(a/2),Math.floor(b/2));
  let lo=Infinity, hi=-Infinity;
  for(const k of o.ins){ const [l,h]=backInterval(c,k,a,b); lo=Math.min(lo,l); hi=Math.max(hi,h); }
  return [lo,hi];
};
window.backHalo = function(c){
  const P=1<<c.D, X=64*P; let need=0;
  for(const j of [...c.outputs.map(q=>q.op), c.featOp]){
    const l=c.ops[j].level, per=P>>l;
    for(let r=0;r<per;r++){
      need=Math.max(need, X-backInterval(c,j,(X>>l)+r,(X>>l)+r)[0]);
      need=Math.max(need, backInterval(c,j,(X>>l)-1-r,(X>>l)-1-r)[1]-(X-1));
    }
  }
  return Math.ceil(need/P)*P;
};
`;

// A deep copy of a readSegModel() result, to edit and write with writeSegModel().
export const cloneSegModel = m => ({ metadata: { ...m.metadata }, model: structuredClone(m.model), tensors: m.tensors.map(t => ({ ...t, bytes: Buffer.from(t.bytes) })) });
// The same model as a contract-2 file (design v3 §4.1): schema /2, meta.contract "2", one frame, and the tiling section.
export function asContract2(m, { canonicalTile, halo }) {
  const c = cloneSegModel(m);
  c.metadata.contract = '2';
  c.model.schema = 'webSMLM-segmodel/2';
  c.model.input.frames = { count: 1, interval_s: null };
  c.model.tiling = { canonical_tile: canonicalTile, halo };
  return c;
}

// A several-frame model as a one-frame one: bias_t's column 0 (the current frame), the clip's last frame as selftest.input and
// output (bytes: the kit's result with only the current frame available) as selftest.output.
export function oneFrameModel(m, output) {
  const c = cloneSegModel(m), T = c.model.input.frames.count;
  c.model.input.frames = { count: 1, interval_s: null };
  for (const t of c.tensors) {
    if (t.name.endsWith('.bias_t')) { t.bytes = Buffer.concat(Array.from({ length: t.shape[0] }, (_, h) => t.bytes.subarray(4 * h * T, 4 * h * T + 4))); t.shape = [t.shape[0], 1]; }
    if (t.name === 'selftest.input') { t.bytes = t.bytes.subarray((T - 1) * t.bytes.length / T); t.shape = [1, ...t.shape.slice(1)]; }
    if (t.name === 'selftest.output') t.bytes = Buffer.from(output);
  }
  return c;
}

// c2-tattn with its key/value conv split into two, bott.kv (k and v) and bott.g (the gate), joined by a concat: the same maps.
// tapKv: bott.kv, a member of that concat, is the OOD feature instead of bott.
export function splitKeyValueModel(m, { tapKv = false } = {}) {
  const c = cloneSegModel(m), ops = c.model.graph.ops, of = name => c.tensors.find(t => t.name === name), w = of('bott.kvg.weight'), b = of('bott.kvg.bias');
  const conv = (id, cout) => ({ id, op: 'conv2d', in: ['bott'], cin: 8, cout, k: 1, act: 'none', scope: 'frame' });
  ops.splice(ops.findIndex(o => o.id === 'bott.kvg'), 1, conv('bott.kv', 16), conv('bott.g', 1), { id: 'bott.kvg', op: 'concat', in: ['bott.kv', 'bott.g'], scope: 'frame' });
  c.tensors = c.tensors.filter(t => t !== w && t !== b).concat([['bott.kv', 0, 16], ['bott.g', 16, 17]].flatMap(([id, a, z]) => [
    { name: id + '.weight', dtype: 'F16', shape: [z - a, 8, 1, 1], bytes: w.bytes.subarray(16 * a, 16 * z) }, { name: id + '.bias', dtype: 'F32', shape: [z - a], bytes: b.bytes.subarray(4 * a, 4 * z) }]));
  if (tapKv) {
    const F = 16, n = c.model.ood.n_reference;
    c.model.ood.feature = 'bott.kv';
    for (const [name, shape, v] of [['ood.mean', [F], 0], ['ood.std', [F], 1], ['ood.reference', [n, F], 0]]) Object.assign(of(name), { dtype: 'F32', shape, bytes: Buffer.from(new Float32Array(shape.reduce((a, d) => a * d)).fill(v).buffer) });
  }
  return c;
}

// rehash: sync model.tensors with the new layout and recompute both hashes. rehash=false keeps the old
// hashes. The stored model text is opts.modelText when given (written as is; hashed when rehash), else
// JSON.stringify of the (possibly edited) model. order 'width' (writer order: wider dtypes first, then
// name) or 'given'. mutateHeader(header) runs last.
export function writeSegModel({ metadata, model, tensors }, { rehash = true, order = 'width', mutateHeader = null, modelText } = {}) {
  const list = order === 'given' ? tensors : [...tensors].sort((a, b) => (SIZE[b.dtype] - SIZE[a.dtype]) || (a.name < b.name ? -1 : 1));
  const entries = {}; let pos = 0;
  for (const t of list) { entries[t.name] = { dtype: t.dtype, shape: t.shape, data_offsets: [pos, pos + t.bytes.length] }; pos += t.bytes.length; }
  const data = Buffer.concat(list.map(t => t.bytes));
  const meta = { ...metadata };
  if (rehash) {
    const m = { ...model, tensors: JSON.parse(JSON.stringify(entries)) };
    meta.model = modelText ?? JSON.stringify(m);
    meta.model_sha256 = sha(Buffer.from(meta.model, 'utf8'));
    meta.data_sha256 = sha(data);
  } else meta.model = modelText ?? JSON.stringify(model);
  const header = { __metadata__: meta, ...entries };
  if (mutateHeader) mutateHeader(header);
  let h = Buffer.from(JSON.stringify(header), 'utf8');
  h = Buffer.concat([h, Buffer.alloc((8 - ((8 + h.length) % 8)) % 8, 0x20)]);
  const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(h.length));
  return Buffer.concat([n, h, data]);
}
