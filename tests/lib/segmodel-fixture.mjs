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
