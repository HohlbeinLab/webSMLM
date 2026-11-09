# Research D: model file format (safetensors) and WGSL / CPU inference design

Date 2026-11-03. Scope: Part 1 the on-disk model format, Part 2 the WebGPU (WGSL) and CPU inference
design for a small U-Net, Part 3 latency estimates.

Conventions:
- `webSMLM.html:N` is a code fact in this checkout (`feat/live-segmentation` @ d85d7c2, per the SDD ledger).
- External facts carry a URL. Source line numbers are from the `main` branch as fetched on 2026-11-03.
- **[verified]** means I reproduced the claim in this session with a throwaway experiment. Appendix A lists
  them. The scripts live in the session scratchpad and are not committed.
- **D** is the number of 2×2 max-pool steps, so the network has resolutions 0..D. Level l has 2^-l of the
  input size and c_l = c0·2^l channels. **n** is the number of 3×3 convs per block (here n = 2). c0 is the
  base channel count: 16, 24 or 32.
- I read the brief's "4-level U-Net" as **D = 4**: tiles are multiples of 2^4 = 16, and base 16 gives
  channels [16,32,64,128,256], which is research-c's filter list. D = 3 figures sit alongside in case
  "4-level" means four resolutions.
- **T-ref** is the reference topology used for every number below:
  - Encoder levels 0..D-1: two conv3×3+ReLU per level, then maxpool2×2.
  - Bottleneck: two conv3×3+ReLU at level D.
  - Decoder levels D-1..0: upsample×2, then concat[skip, up], then two conv3×3+ReLU.
  - Head: conv1×1 to n_out = 2 channels, with a sigmoid on the channels flagged in the model description.

## 0. Proposed binding decisions (summary)

1. **File format.** The file is plain safetensors. Everything webSMLM-specific lives in `__metadata__`
   string values: `format`, `contract`, `model` (JSON text), `model_sha256` and `data_sha256`. There are no
   extra top-level keys, because the reference Python/Rust reader rejects them [verified].
2. **Detection.** A 9-byte sniff (u64 header length and the byte `{`) runs first, then a JSON check of
   `__metadata__.format`. It is disjoint from the TIFF, BigTIFF, ND2 and FITS magic numbers by construction
   [verified].
3. **Weights and dtypes.**
   - Contract 1 accepts F32, F16 and BF16 weights, plus I8 with a per-output-channel symmetric
     `<id>.weight_scale` (F32).
   - All weights are decoded once at load into one f32 buffer. The GPU path is f32 only.
4. **GPU layout and kernels.**
   - Tensors are stored CHW in f32.
   - One templated direct-convolution kernel handles 16×16 pixels × 8 output channels per workgroup. It
     loads input channels 8 at a time into shared-memory tiles with a 1-pixel halo and fuses bias and
     activation.
   - Max-pool and upsample run as separate elementwise kernels.
   - A concat is a write at a channel offset into one buffer per level, so it costs no copy.
   - Two ping-pong scratch buffers hold the temporaries.
5. **Tiling.**
   - Large images are split into tiles; each tile runs the whole network.
   - The halo is exact: **h = (3n + [bilinear])·2^D**. For T-ref with D = 4 that is 112 px (bilinear) or
     96 px (nearest); with D = 3 it is 56 or 48 px.
   - Tile origins and extents are multiples of 2^D.
   - Tiled output is **bit-identical** to an untiled run [verified on WebGPU].
6. **Upsampling.** Only nearest and bilinear with `align_corners=False` are accepted. `align_corners=True`
   (and `nn.UpsamplingBilinear2d`) is refused because it is not tile-invariant.
7. **Parity against PyTorch.**
   - Sigmoid outputs: an absolute tolerance of 1e-4 is safe, with about 3× margin (worst observed
     3.4e-5).
   - Unbounded linear outputs: use atol 1e-4 + rtol 1e-3. An absolute 1e-4 alone is not safe (observed
     3.1e-4).
   - Thresholded labels are never compared bit-exactly.
   - The file carries a `selftest.input`/`selftest.output` pair, checked at load time.
8. **CPU path.**
   - Same layout and op order as the GPU, with f64 accumulation and f32 storage.
   - It runs in a dedicated worker family (not the detect/fit pool), parallelised by tile.
   - Measured single-thread speed: 0.55 GFLOP/s with naive loops, about 2 GFLOP/s with blocked loops.
9. **Latency (order of magnitude), D = 4, base 16.**

   | Image | FLOPs | Integrated laptop GPU | Mid-range discrete laptop GPU | Single JS thread |
   |---|---|---|---|---|
   | 244×242 (padded to 256×256) | 7 GFLOP | 20–45 ms | 5–11 ms | 2–3.5 s (blocked loops) |
   | 2048×2048 (with tiling overhead) | 446 GFLOP (785 effective) | 2–5 s | 0.3–0.9 s | about 3–7 min |

   Part 3 has the details.

## Part 1. Model file format

### 1.1 The safetensors format, exactly

Sources: README "Format" section,
<https://github.com/huggingface/safetensors/blob/main/README.md#format> (lines 74–104 and 166–175). Rust
implementation, which is also what the Python package uses:
<https://github.com/huggingface/safetensors/blob/main/safetensors/src/tensor.rs>. Behaviour was probed with
`safetensors` 0.8.0 from PyPI (Python 3.13, numpy 2.5.4).

| # | Rule | Source | Probed behaviour |
|---|---|---|---|
| 1 | Layout: 8 bytes `N` (unsigned little-endian u64), then N bytes of UTF-8 JSON header, then the rest of the file as the byte buffer. | README L76–84 | — |
| 2 | The header "MUST begin with a `{` (0x7B)" and "MAY be trailing padded with whitespace (0x20)". | README L78–79 | The writer pads the header to a multiple of 8 with spaces (`next_multiple_of(N_LEN)`, tensor.rs L253–255), so the byte buffer starts 8-aligned in the file. The reader is lenient: a header with a leading space, and an unpadded header, both load [verified]. |
| 3 | Header size cap: `MAX_HEADER_SIZE = 100_000_000` bytes ("100MB", README L170–172). | tensor.rs L10, L402 | — |
| 4 | A tensor entry is `{"dtype": S, "shape": [u,…], "data_offsets": [BEGIN, END]}`. Offsets are relative to the start of the byte buffer (file offset 8+N), END is exclusive, and END−BEGIN must equal numel × bitsize/8 (the bit count must be a multiple of 8). | README L80–82; `validate()` tensor.rs L627–664 | — |
| 5 | Tensors with a 0 in the shape, and rank-0 scalars (`shape: []`), are allowed. | README L93–98 | An F64 scalar round-trips [verified]. |
| 6 | Coverage: sorted by offset, the entries must tile [0, total) with no gaps or overlaps (`s != start` → `InvalidOffset`), and `8 + N + total == file length` (no trailing bytes, which prevents polyglot files). | README L99–100; tensor.rs L420–421, L631–638 | A 4-byte hole and 3 trailing bytes are both rejected [verified]. |
| 7 | Key order in the JSON does not matter: the reader sorts by `data_offsets` (tensor.rs L552–557). The writer sorts by dtype descending (the enum order is alignment order), then by name (tensor.rs L227–232), so with N % 8 == 0 every tensor is naturally aligned. | tensor.rs | Writer output order: F64, F32 (by name), F16, I8 [verified]. A hand-made file with an F32 tensor at byte offset 1 is accepted by the Rust reader [verified], so a JS reader must copy a misaligned tensor instead of creating a typed-array view. |
| 8 | dtype strings are case-sensitive: `BOOL F4 F6_E2M3 F6_E3M2 U8 I8 F8_E5M2 F8_E4M3 F8_E8M0 F8_E4M3FNUZ F8_E5M2FNUZ I16 U16 F16 BF16 I32 U32 F32 C64 F64 I64 U64`. | `enum Dtype` tensor.rs L808–862; `bitsize()` follows | `"f32"` is rejected (`unknown variant`) [verified]. |
| 9 | Data is little-endian, C (row-major) order, with no strides. | README L101–103, L160–163 | — |
| 10 | `__metadata__` is optional: a "free form string-to-string map. Arbitrary JSON is not allowed, all values must be strings". | README L83; `HashMetadata` tensor.rs L540–546 | The Python writer raises `TypeError` for an int value. The reader rejects a nested object ("expected a string") [verified]. |
| 11 | Key order inside `__metadata__` is not deterministic: it is a Rust `HashMap`, and the writer serialises `__metadata__` first and then the tensors. | tensor.rs L584–592 | Observed order: `model`, `format`, `contract`. Never rely on key order or on a byte-prefix match. |
| 12 | **Extra top-level keys are not allowed in practice.** Every key other than `__metadata__` is deserialised as a `TensorInfo` (`#[serde(flatten)] tensors: HashMap<String, TensorInfo>`). | tensor.rs L540–546 | A top-level `"format":"x"` and a top-level `"model":{…}` both make `safe_open` fail [verified]. Unknown fields *inside* a tensor entry are ignored by serde [verified], but they are outside the spec, so never write them. |
| 13 | "Duplicate keys are disallowed. Not all parsers may respect this." | README L87 | The Rust reader silently accepted a duplicated tensor key [verified]. JS `JSON.parse` keeps the last one. |
| 14 | Tensor values are not checked; NaN and ±Inf may appear. | README L91–92 | The webSMLM loader must check that every weight is finite. |
| 15 | Non-ASCII characters in the header are written as raw UTF-8, not as `\u` escapes. | serde_json | `"µm ✓"` is written as raw UTF-8 bytes [verified]. Decode with `TextDecoder('utf-8',{fatal:true})`. |

### 1.2 Carrying the rich model description

The safe carrier is `__metadata__` with string values. Proposed keys (all values are strings):

| key | value | rule |
|---|---|---|
| `format` | `"webSMLM-segmodel"` | Exact match. Any other value means "a safetensors file, but not a webSMLM segmentation model". |
| `contract` | `"1"` | Decimal integer. The reader refuses a contract it does not implement and logs a `!!!` refusal naming the expected contract. |
| `model` | JSON text of the model description (below) | Must be strict JSON. Write it with `json.dumps(m, ensure_ascii=False, separators=(",",":"), allow_nan=False)`: Python's default `allow_nan=True` emits `NaN`, which `JSON.parse` rejects [verified that `allow_nan=False` raises instead]. |
| `model_sha256` | 64 lowercase hex characters | SHA-256 of the UTF-8 bytes of the `model` string exactly as stored (Python `model_text.encode("utf-8")`, JS `new TextEncoder().encode(meta.model)`). These are the same bytes, because the JSON string round-trip is lossless [verified]. |
| `data_sha256` | 64 lowercase hex characters | SHA-256 of the byte buffer, i.e. bytes [8+N, EOF). |
| `producer` | optional free text | For example `"webSMLM-train 0.1; safetensors 0.8.0"`. Logged only. |

Model JSON (`model`): the top-level keys are listed here. The detail of each key belongs to the spec and to
the research-c targets.

```json
{
  "schema": "webSMLM-segmodel/1",
  "name": "...", "version": "...", "created": "2026-..",
  "licence": {"spdx": "...", "text": "..."}, "citation": [{"text": "...", "doi": "..."}], "authors": ["..."],
  "input":  {"channels": 1, "layout": "CHW", "size_multiple": 16, "pad": "reflect",
             "normalisation": {"kind": "percentile", "lo": 1.0, "hi": 99.8}, "pixel_size_nm": {"train": 119, "rel_tol": 0.2}},
  "graph":  {"ops": [
               {"id": "enc0.conv0", "op": "conv2d", "in": ["input"], "k": 3, "act": "relu"},
               {"id": "enc0.pool",  "op": "maxpool2d", "in": ["enc0.conv1"]},
               {"id": "up3",        "op": "upsample2d", "in": ["bott.conv1"], "mode": "bilinear", "align_corners": false},
               {"id": "cat3",       "op": "concat", "in": ["enc3.conv1", "up3"]},
               {"id": "head",       "op": "conv2d", "in": ["dec0.conv1"], "k": 1, "act": "none"}],
             "outputs": [{"name": "foreground", "from": "head", "channel": 0, "act": "sigmoid"},
                         {"name": "distance",   "from": "head", "channel": 1, "act": "sigmoid"}]},
  "postprocess": {"...": "..."}, "metrics": {"...": "..."}, "ood": {"...": "..."},
  "parity":  {"selftest_input": "selftest.input", "selftest_output": "selftest.output", "atol": 1e-4, "rtol": 1e-3},
  "tensors": {"enc0.conv0.weight": {"dtype": "F16", "shape": [16,1,3,3], "data_offsets": [0, 288]}}
}
```

Rules for the model JSON:
- **Tensor naming.** Tensors are named `<op id>.weight`, `<op id>.bias` and, for int8, `<op id>.weight_scale`.
- **Self-test tensors.** `selftest.input` is F32 `[1,cin,h,w]` and `selftest.output` is F32 `[1,nout,h,w]`,
  produced by PyTorch CPU f32 eval after output activations. h and w are multiples of 2^D; 64×64 costs
  16 KiB + 32 KiB.
  - The loader runs the self-test on the path it will use (GPU and/or CPU) before accepting the model. This
    mirrors the worker `ping` self-tests (`webSMLM.html:11094`, `webSMLM.html:11559`).
- **Tensor manifest.** `tensors` repeats the header entries exactly. It lets `model_sha256` cover the tensor
  table. Without it, two same-shape tensors that exchanged `data_offsets` (e.g. `enc1.conv1.weight` and
  `dec1.conv1.weight`, both `[32,32,3,3]`) would pass `data_sha256`.
  - The JS loader requires `JSON.stringify(manifest[k]) === JSON.stringify(header[k])` for every tensor, and
    the same key set.
- **Why one JSON string rather than many metadata keys.** Types and nesting survive, there is one parse, and
  size is not an issue: a 5 MB metadata string round-trips [verified].
- **Sigmoid distance output.** Research-c proposes a normalised distance in [0,1] with a sigmoid head. That
  makes both T-ref outputs sigmoid; the tolerance discussion in §2.9 covers both cases.

Python writer (tested end-to-end with the JS verifier in Appendix A, item 6). The data offsets depend only
on tensor names, dtypes and sizes, not on the metadata. So a first in-memory pass yields the offsets and the
data hash, and a second pass writes them.

```python
import json, hashlib, struct
from safetensors.numpy import save, save_file          # safetensors.torch.save/save_file work the same way
def write_segmodel(path, tensors, model):              # tensors: dict[str, C-contiguous little-endian ndarray]
    meta = {"format": "webSMLM-segmodel", "contract": "1"}
    probe = save(tensors, metadata=meta)               # pass 1
    n = struct.unpack("<Q", probe[:8])[0]
    hdr = json.loads(probe[8:8+n])
    model = dict(model, tensors={k: v for k, v in hdr.items() if k != "__metadata__"})
    text = json.dumps(model, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    meta.update(model=text, model_sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
                data_sha256=hashlib.sha256(probe[8+n:]).hexdigest())
    save_file(tensors, path, metadata=meta)            # pass 2: same offsets, same data bytes (asserted on re-read)
```

### 1.3 Detecting the format in webSMLM

webSMLM's loaders sniff content, not extensions:
- ND2: `isNd2File` checks u32 LE `0x0ABECEDA` (`webSMLM.html:6286–6294`).
- FITS: `isFitsFile` checks `"SIMPLE"` (`webSMLM.html:6424–6428`).
- TIFF: `isTiffFile` checks `II*\0` / `MM\0*` (`webSMLM.html:6700–6704`).
- BigTIFF: `isBigTiffFile` checks magic 43 (`webSMLM.html:6706–6710`).
- Dispatch happens in `loadTiffFile()` (`webSMLM.html:6582`). `loadFiles()` routes `.json` and CSV by name
  and everything else to `loadMovieFiles()` (`webSMLM.html:24781–24808`).

Proposed detection, in three stages:

1. **Sniff, 9 bytes plus file size, no parse** (`stSniff`, §1.4). All four conditions must hold:
   - u64 LE `N` has a zero high word;
   - 2 ≤ N ≤ 100,000,000;
   - 8 + N ≤ file size;
   - byte 8 is `{`.
2. **Parse the header.** Read only bytes [8, 8+N) (typically < 2 KB, or a few hundred KB with a large
   `model`). Then run `JSON.parse` and check `__metadata__.format === 'webSMLM-segmodel'`.
3. **Full read and validation** (§1.4), then the checksums (§1.7), then the self-test.

Why the sniff cannot fire on the other formats (all [verified] with `stSniff` on their real magic bytes):

| File | First bytes | As u64 LE `N` | Rejected by |
|---|---|---|---|
| TIFF LE | `49 49 2A 00` + IFD offset (normally 8) | low word 0x002A4949 (2.77 M), high word = IFD offset ≥ 8 | high word ≠ 0. Also, byte 8 is the IFD entry count's low byte, not `{`. |
| BigTIFF LE | `49 49 2B 00 08 00 00 00` | high word 8 | high word ≠ 0 |
| TIFF BE | `4D 4D 00 2A` | low word 0x2A004D4D (704 M) | N > 1e8 |
| ND2 | `DA CE BE 0A` | low word 0x0ABECEDA (180 M) | N > 1e8 |
| FITS | `53 49 4D 50 4C 45 20 20` | > 1e8 | N > 1e8 |
| JSON / CSV text | printable ASCII | > 1e8 | N > 1e8 |

Hook. In `loadFiles()`, before the movie branch, route any non-CSV/JSON file that passes the sniff to a
`loadSegModelFile(f)`. Keep the sniff out of `loadTiffFile()`, so a model can never be treated as a movie.
Also wire a dedicated "Load model" control in the segmentation section (research-a §12 proposes
`isSafetensorsFile`/`parseSafetensors` next to the other sniffers). A safetensors file that is not a webSMLM
model gets: `!!! Load data: <name> is a safetensors file but not a webSMLM segmentation model — export it
with the webSMLM exporter.`

### 1.4 Reference JS reader (tested)

This code was tested against `safetensors` 0.8.0 output and the 13 hand-made edge cases (Appendix A,
items 1–2). It is plain, DOM-free and worker-stringifiable. It is about 60 lines and accepts the same files
as the Rust reader, except that it is stricter about the leading `{` (spec MUST).

```js
const ST_DTYPES={F64:[8,Float64Array],F32:[4,Float32Array],I32:[4,Int32Array],U32:[4,Uint32Array],
  F16:[2,null],BF16:[2,null],I16:[2,Int16Array],U16:[2,Uint16Array],I8:[1,Int8Array],U8:[1,Uint8Array],BOOL:[1,Uint8Array]};
const ST_MAX_HEADER=100000000;               // the Rust reader's MAX_HEADER_SIZE
function stSniff(head, fileSize){            // head: first >= 9 bytes as Uint8Array
  if(head.byteLength<9 || fileSize<10) return false;
  const dv=new DataView(head.buffer, head.byteOffset, head.byteLength);
  const lo=dv.getUint32(0,true), hi=dv.getUint32(4,true);
  if(hi!==0 || lo<2 || lo>ST_MAX_HEADER || 8+lo>fileSize) return false;
  return head[8]===0x7B;                      // '{'
}
function f16ToF32(h){ const s=(h&0x8000)?-1:1, e=(h>>>10)&0x1f, f=h&0x3ff;
  if(e===0) return s*f*5.960464477539063e-8;  // 2^-24: subnormals and signed zero
  if(e===31) return f?NaN:s*Infinity;
  return s*(1+f/1024)*Math.pow(2,e-15); }
let _f16Table=null;
function decodeF16(u16){ const out=new Float32Array(u16.length);
  if(typeof Float16Array==='function'){ out.set(new Float16Array(u16.buffer,u16.byteOffset,u16.length)); return out; }
  if(!_f16Table){ _f16Table=new Float32Array(65536); for(let i=0;i<65536;i++) _f16Table[i]=f16ToF32(i); }
  for(let i=0;i<u16.length;i++) out[i]=_f16Table[u16[i]]; return out; }
function decodeBF16(u16){ const out=new Float32Array(u16.length), b=new Uint32Array(out.buffer);
  for(let i=0;i<u16.length;i++) b[i]=u16[i]<<16; return out; }
function parseSafetensors(buf){              // buf: ArrayBuffer of the whole file
  if(new Uint8Array(new Uint16Array([1]).buffer)[0]!==1) throw new Error('big-endian platform: unsupported');
  const u8=new Uint8Array(buf);
  if(!stSniff(u8.subarray(0,9), buf.byteLength)) throw new Error('not a safetensors file (bad header length or no "{")');
  const n=new DataView(buf).getUint32(0,true), base=8+n;
  let hdr; try{ hdr=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(u8.subarray(8,base))); }
  catch(e){ throw new Error('header is not UTF-8 JSON: '+e.message); }
  if(!hdr || typeof hdr!=='object' || Array.isArray(hdr)) throw new Error('header is not a JSON object');
  let metadata={}; const list=[];
  for(const [k,v] of Object.entries(hdr)){
    if(k==='__metadata__'){
      if(!v || typeof v!=='object' || Array.isArray(v)) throw new Error('__metadata__ must be an object');
      for(const [mk,mv] of Object.entries(v)) if(typeof mv!=='string') throw new Error(`__metadata__.${mk} is not a string`);
      metadata=v; continue; }
    const dt=v&&ST_DTYPES[v.dtype];
    if(!dt) throw new Error(`tensor ${k}: unsupported dtype ${v&&v.dtype}`);
    if(!Array.isArray(v.shape) || !v.shape.every(d=>Number.isSafeInteger(d)&&d>=0)) throw new Error(`tensor ${k}: bad shape`);
    const o=v.data_offsets;
    if(!Array.isArray(o) || o.length!==2 || !o.every(x=>Number.isSafeInteger(x)&&x>=0) || o[1]<o[0]) throw new Error(`tensor ${k}: bad data_offsets`);
    const numel=v.shape.reduce((a,b)=>a*b,1);
    if(o[1]-o[0]!==numel*dt[0]) throw new Error(`tensor ${k}: byte size ${o[1]-o[0]} != ${numel}x${dt[0]}`);
    list.push({name:k,dtype:v.dtype,shape:v.shape,begin:o[0],end:o[1]});
  }
  list.sort((a,b)=>a.begin-b.begin||a.end-b.end);
  let pos=0; for(const t of list){ if(t.begin!==pos) throw new Error(`tensor ${t.name}: hole or overlap at byte ${pos}`); pos=t.end; }
  if(base+pos!==buf.byteLength) throw new Error(`data buffer is ${buf.byteLength-base} bytes but tensors cover ${pos}`);
  const tensors={};
  for(const t of list){
    const [sz,Ctor]=ST_DTYPES[t.dtype], off=base+t.begin, len=(t.end-t.begin)/sz;
    const raw = off%sz===0 ? buf : buf.slice(off, off+len*sz), ro = off%sz===0 ? off : 0;   // copy only if misaligned
    const data = t.dtype==='F16' ? decodeF16(new Uint16Array(raw,ro,len))
               : t.dtype==='BF16' ? decodeBF16(new Uint16Array(raw,ro,len)) : new Ctor(raw,ro,len);
    tensors[t.name]={dtype:t.dtype,shape:t.shape,data};
  }
  return {metadata,tensors,headerBytes:n,dataOffset:base};
}
```

Notes for the spec:
- The reader decodes `N` from the low u32 only. The sniff has already required the high word to be 0 and
  N ≤ 1e8.
- Models are at most about 32 MB (§1.6), so `await file.arrayBuffer()` of the whole file is fine.
- The loader then applies the contract 1 dtype whitelist (F32/F16/BF16 for weights and biases, I8 only with
  a `weight_scale`, F32 for the self-test tensors). It also checks that every weight is finite.
- `_f16Table` is a module-level cache. When the reader is stringified into a worker, it must be declared in
  that worker's prelude, which the `_`-name guard checks (`webSMLM.html:11221–11226`).

### 1.5 fp16 decode

- **Float16Array support** (MDN browser-compat-data,
  <https://github.com/mdn/browser-compat-data/blob/main/javascript/builtins/Float16Array.json>):
  - Chrome 135, Firefox 129, Safari 18.2.
  - Edge, Chrome Android and Safari iOS mirror those.
  - Node 24.0.
  - `DataView.prototype.getFloat16` shipped in the same versions
    (<https://github.com/mdn/browser-compat-data/blob/main/javascript/builtins/DataView.json>).
  - In 2026 every evergreen browser has it. **Node 22, the version in this container and used by the repo's
    `node -e` syntax checks and CPU tests, does not** [verified `typeof Float16Array === 'undefined'`]. So the
    fallback is not optional for the test suite.
  - Chrome 153 has both [verified].
- **Portable fallback.** `f16ToF32` (above) builds a 65,536-entry Float32Array table (256 KiB) once.
  - Bit-exact against numpy's float16 → float32 conversion for all 63,490 non-NaN codes; the 2,046 NaN codes
    map to NaN [verified].
  - Every half value, including subnormals, is exactly representable in f32 and f64, so there is no
    rounding issue.
- **BF16** is `u16 << 16` into f32 bits.
- **Decode policy.** Decode once at load to f32. Keep the WGSL f32-only:
  - `shader-f16` is an optional WebGPU feature, and the SwiftShader adapter here does not offer it
    [verified feature list].
  - f16 weights halve the download size, not the runtime memory.

### 1.6 int8 per-channel quantisation

- **Storage.**
  - `<id>.weight`: I8 `[Cout,Cin,kh,kw]`, values in [−127, 127]. −128 is not used, so the quantisation is
    symmetric.
  - `<id>.weight_scale`: F32 (F16 allowed) `[Cout]`.
  - Dequantisation: `w[co,ci,ky,kx] = q[co,ci,ky,kx] · s[co]`.
  - The bias stays F32, unquantised.
- **Naming.** This follows the compressed-tensors convention, where a module registers `f"{base_name}_scale"`
  and `f"{base_name}_zero_point"`:
  <https://github.com/vllm-project/compressed-tensors/blob/main/src/compressed_tensors/quantization/lifecycle/initialize.py#L274-L283>.
  So the state-dict key is `enc1.conv0.weight_scale`. Contract 1 refuses `weight_zero_point`, because
  asymmetric quantisation is not supported.
- **Policy.** Dequantise at load on the CPU into the single f32 weight buffer. GPU-side int8 is not worth it
  at ≤ 30 MiB.
- **Parity.** Parity is defined against the PyTorch model evaluated with the *same* dequantised (and, for
  F16, rounded) weights. Quantisation loss is a model-quality metric reported in `metrics`, not a runtime
  tolerance.
- **Sizes for T-ref** (computed): weight file sizes for each storage dtype.

  | D | base | params | f32 | f16 | ≈ int8 |
  |---|---|---|---|---|---|
  | 4 | 16 | 1.96 M | 7.5 MiB | 3.7 MiB | 1.9 MiB |
  | 4 | 24 | 4.41 M | 16.8 MiB | 8.4 MiB | 4.2 MiB |
  | 4 | 32 | 7.85 M | 29.9 MiB | 15.0 MiB | 7.5 MiB |
  | 3 | 16 | 0.49 M | 1.9 MiB | 0.9 MiB | 0.5 MiB |
  | 3 | 24 | 1.10 M | 4.2 MiB | 2.1 MiB | 1.0 MiB |
  | 3 | 32 | 1.95 M | 7.4 MiB | 3.7 MiB | 1.9 MiB |

  The D = 4 base-16 count matches research-c's 1.94 M for the same filter list.

### 1.7 Checksum fields

- **Algorithm.** SHA-256 via `crypto.subtle.digest('SHA-256', bytes)`.
  - Supported since Chrome 41, Firefox 34 and Safari 7
    (<https://github.com/mdn/browser-compat-data/blob/main/api/SubtleCrypto.json>).
  - Only available in secure contexts. `file:` URLs count as secure contexts
    (<https://github.com/mdn/content/blob/main/files/en-us/web/security/defenses/secure_contexts/index.md>,
    lines 40 and 86), and so does GitHub Pages over https.
  - On `file://` in Chrome 153: `isSecureContext === true`, and `digest('abc')` gives the FIPS 180-2 vector
    `ba7816bf…15ad` [verified].
- **Fallback.** For a non-secure `http://` origin (e.g. a lab LAN server), use a hand-written SHA-256 (about
  50 lines, no third-party code), or skip verification with a `!!!` warning. Hashing a 30 MB model natively
  takes tens of milliseconds.
- **Why not CRC32.** CRC32 already exists (`webSMLM.html:14415–14416`) and is fine for corruption, but
  SHA-256 is the identity model hubs publish, and it doubles as the model ID in logs (first 12 hex of
  `data_sha256`).
- **Coverage.** Together with the manifest (§1.2), the two hashes cover everything:
  - `data_sha256` covers the tensor bytes.
  - `model_sha256` covers the description and the tensor table.
  - Structural validation covers the header framing.
- **Caveat.** Re-saving the file with another tool may reorder tensors and break `data_sha256`. Only the
  webSMLM exporter (§1.2 recipe) writes these files.

## Part 2. WGSL inference design

### 2.0 The limits actually in force in webSMLM

`initGpuEngine()` calls `adapter.requestDevice(...)` with `requiredFeatures` only, and no `requiredLimits`
(`webSMLM.html:11921`). The WebGPU spec then gives the device *the default limits*: "Let limits be a new
supported limits object with the default limits…", raised only by `requiredLimits`
(<https://github.com/gpuweb/gpuweb/blob/main/spec/index.bs>, lines 1425–1429).

Verified in Chrome 153 with SwiftShader:
- The adapter offers 1 GiB / 1 GiB / 32 KiB / 10 SSBO.
- Yet `getGpuEngine()` on `webSMLM.html` reports `engine.limits`: maxStorageBufferBindingSize 134217728,
  maxBufferSize 268435456, maxComputeWorkgroupStorageSize 16384, maxComputeInvocationsPerWorkgroup 256,
  maxComputeWorkgroupsPerDimension 65535, maxStorageBuffersPerShaderStage 8.
- `wg2D` is `[16,16]`, and `wg1D` tuned to 64.

Consequences:
- The "SSBO 1 GiB, 10 SSBO/stage, 32 KiB" in the SDD ledger, and research-a's "10 SSBO/stage", are adapter
  figures that kernels in this engine cannot use.
- The comment "Real adapter limits, never the spec minimums" (`webSMLM.html:11928–11929`) overstates.
  `engine.limits` are the spec defaults on every conforming browser.
- The design below is sized for the defaults but reads `engine.limits`, so it scales automatically if the
  engine ever requests higher limits (as TVM's WebGPU runtime does:
  <https://apache.googlesource.com/tvm/+/HEAD/web/src/webgpu.ts>).

| Default (index.bs L1663 table) | Value | How the design respects it |
|---|---|---|
| maxStorageBufferBindingSize (L1817) | 128 MiB | The largest binding is the level-0 concat buffer, 3·c0·E²·4 bytes. That caps the tile side E at 836 / 682 / 591 px for c0 = 16 / 24 / 32. The weight buffer is ≤ 30 MiB. |
| maxBufferSize (L1851) | 256 MiB | Each buffer separately. The arena is a set of buffers; its total is a webSMLM policy cap (proposed 256 MiB), not a spec limit. |
| maxComputeWorkgroupStorageSize (L1890) | 16 KiB | The conv kernel uses 4·[(TX+2)(TY+2)·CIB + COB·CIB·9] = 12,672 B at (16,16,8,8). The generator checks this against the limit. |
| maxComputeInvocationsPerWorkgroup (L1896) | 256 (128 in compatibility mode) | TX×TY = `engine.wg2D` (16×16; 8×8 in compatibility mode, `webSMLM.html:11952–11955`). |
| maxComputeWorkgroupsPerDimension (L1920) | 65535 | Conv dispatch is (⌈W/16⌉, ⌈H/16⌉, ⌈Cout/8⌉) ≤ (89, 89, 64) for E ≤ 1424 and Cout ≤ 512. Elementwise kernels flatten through `gpuDispatch2D()` (`webSMLM.html:13758`). |
| maxStorageBuffersPerShaderStage (L1753) | 8 | Conv uses 3 (src, weights, dst). Pool and upsample use 2. The free-angle fit's ≥ 7 requirement does not arise. |
| maxUniformBufferBindingSize / minUniformBufferOffsetAlignment | 64 KiB / 256 B | One 64 B uniform per op, either one buffer per op or 256 B-aligned slices of one buffer. |

### 2.1 Op set and exact semantics (contract 1)

| op | parameters | semantics |
|---|---|---|
| `conv2d` | k ∈ {1, 3}; stride 1; dilation 1; groups 1; bias required; `act` ∈ {none, relu, sigmoid} | Zero padding (k−1)/2, as PyTorch `Conv2d(padding=1, padding_mode='zeros')`. The weight is `[Cout][Cin][k][k]` in PyTorch layout, used as is. BatchNorm must be folded into weight/bias at export (eval mode), and dropout removed. |
| `maxpool2d` | kernel 2, stride 2, padding 0 | `MaxPool2d(2)` in floor mode. Sizes are multiples of 2^D, so floor mode never drops a row or column. |
| `upsample2d` `nearest` | ×2 | `src = dst >> 1`. PyTorch special-cases output == 2·input as `output_index >> 1` (<https://github.com/pytorch/pytorch/blob/main/aten/src/ATen/native/UpSample.h#L341-L360>, L355). `nearest-exact` gives the same result for ×2. |
| `upsample2d` `bilinear`, `align_corners=False` | ×2 | Per axis: `s = max((d+0.5)·0.5 − 0.5, 0)`; `i0 = min(floor(s), n−1)`; `λ1 = clamp(s − i0, 0, 1)`; `i1 = i0 + (i0 < n−1 ? 1 : 0)`; `out = λ0·x[i0] + λ1·x[i1]`, separable (UpSample.h L291–316 source index incl. the clamp at 0, L444–480 index/lambda guard). Known answers: both `nn.Upsample(scale_factor=2, mode='bilinear')` docstring examples (2×2 and 3×3 inputs, <https://github.com/pytorch/pytorch/blob/main/torch/nn/modules/upsampling.py#L88-L123>) are reproduced exactly by the JS reference [verified]. |
| `upsample2d` `bilinear`, `align_corners=True` | — | **Refused.** The ratio is (in−1)/(out−1) (UpSample.h L281). It depends on the tensor size, so a tile would sample different positions than the whole image. `nn.UpsamplingBilinear2d` *is* `align_corners=True` (upsampling.py L250, L298), so the exporter must use `nn.Upsample(..., align_corners=False)`. |
| `concat` | channel axis; inputs in declared order (`[skip, up]`) | The input order defines the input-channel order of the next conv's weight. |
| activations | relu; sigmoid | Fused into the producing conv. On the head, sigmoid is applied per channel via a bitmask. |

Anything else is refused at load with a `!!!` message naming the op. That includes ConvTranspose,
BatchNorm, non-×2 resampling, and the 2×2 'same' conv in DeLTA's up path (research-c §2; use a 3×3 conv or
drop it).

### 2.2 Tensor layout: CHW (N = 1)

CHW is recommended over HWC:
1. **Concat is a contiguous channel range.** Writing the skip into channels [0, c_l) and the upsampled
   tensor into [c_l, c_l+c_{l+1}) of one buffer is zero-copy, and the consuming conv sees Cin contiguous
   planes.
2. **Weights need no repacking.** safetensors/PyTorch weights are `[Cout][Cin][kh][kw]`.
3. **Tile loads are coalesced.** Each channel's (TX+2)×(TY+2) window is a set of row-contiguous reads.
4. **The CPU reference matches.** It streams rows per channel and is about 2× faster than per-pixel loops
   (§2.10).
5. **Outputs need no de-interleave.** An output channel plane is directly a probability or distance map for
   `hWatershedLabels(src,w,h,…)` (`webSMLM.html:20710`).

HWC would allow vec4 channel loads, but makes concat strided and complicates the halo load; it is not worth
it at ≤ 512 channels.

### 2.3 Direct-convolution kernel

This kernel compiles under Chrome 153 / Tint at the default limits and was tested for correctness on WebGPU
(SwiftShader) against the JS reference: max |Δ| ≤ 4.8e-6 on O(1) outputs [verified].

```js
// K = 3 or 1; COB output channels and CIB input channels per workgroup; TX×TY = engine.wg2D.
function wgslSegConv(K, COB, CIB, TX=16, TY=16){
  const R=(K-1)/2, SX=TX+2*R, SY=TY+2*R, KK=K*K;
  return `
struct P { W:u32, H:u32, cin:u32, cout:u32, inOff:u32, outOff:u32, wOff:u32, bOff:u32,
           act:u32, sigMask:u32, ox:i32, oy:i32, iw:i32, ih:i32, p0:u32, p1:u32 }
@group(0) @binding(0) var<uniform> p:P;
@group(0) @binding(1) var<storage,read> src:array<f32>;
@group(0) @binding(2) var<storage,read> wts:array<f32>;
@group(0) @binding(3) var<storage,read_write> dst:array<f32>;
const TX=${TX}u; const TY=${TY}u; const COB=${COB}u; const CIB=${CIB}u;
const SX=${SX}u; const SY=${SY}u; const R=${R}; const K=${K}u; const KK=${KK}u;
var<workgroup> tin:array<f32, ${SX*SY*CIB}>;
var<workgroup> tw:array<f32, ${COB*CIB*KK}>;
@compute @workgroup_size(${TX},${TY},1)
fn main(@builtin(workgroup_id) wg:vec3u, @builtin(local_invocation_id) lid:vec3u, @builtin(local_invocation_index) li:u32){
  let x0=i32(wg.x*TX)-R; let y0=i32(wg.y*TY)-R; let co0=wg.z*COB; let plane=p.W*p.H;
  var acc:array<f32,COB>;
  for(var c=0u;c<COB;c++){ acc[c]=0.0; }
  for(var ci0=0u; ci0<p.cin; ci0+=CIB){
    for(var i=li; i<SX*SY*CIB; i+=TX*TY){
      let c=i/(SX*SY); let r=i-c*(SX*SY); let ty=r/SX; let tx=r-ty*SX;
      let gx=x0+i32(tx); let gy=y0+i32(ty); let ci=ci0+c;
      var v=0.0;
      if(ci<p.cin && gx>=0 && gy>=0 && gx<i32(p.W) && gy<i32(p.H) &&
         gx+p.ox>=0 && gy+p.oy>=0 && gx+p.ox<p.iw && gy+p.oy<p.ih){
        v=src[p.inOff+ci*plane+u32(gy)*p.W+u32(gx)];
      }
      tin[i]=v;
    }
    for(var i=li; i<COB*CIB*KK; i+=TX*TY){
      let co=i/(CIB*KK); let r=i-co*(CIB*KK); let c=r/KK; let k=r-c*KK;
      var w=0.0;
      if(co0+co<p.cout && ci0+c<p.cin){ w=wts[p.wOff+((co0+co)*p.cin+ci0+c)*KK+k]; }
      tw[i]=w;
    }
    workgroupBarrier();
    for(var c=0u;c<CIB;c++){
      let tb=c*SX*SY+lid.y*SX+lid.x;
      for(var ky=0u;ky<K;ky++){ for(var kx=0u;kx<K;kx++){
        let v=tin[tb+ky*SX+kx]; let wb=c*KK+ky*K+kx;
        for(var co=0u;co<COB;co++){ acc[co]=acc[co]+v*tw[co*CIB*KK+wb]; }
      }}
    }
    workgroupBarrier();
  }
  let ox=wg.x*TX+lid.x; let oy=wg.y*TY+lid.y;
  if(ox>=p.W || oy>=p.H){ return; }
  for(var co=0u;co<COB;co++){
    let o=co0+co; if(o>=p.cout){ break; }
    var y=acc[co]+wts[p.bOff+o];
    if(p.act==1u){ y=max(y,0.0); }
    else if(p.act==2u && ((p.sigMask>>o)&1u)==1u){ y=1.0/(1.0+exp(-y)); }
    dst[p.outOff+o*plane+oy*p.W+ox]=y;
  }
}`;}
```

Design points:
- **Work split.** One workgroup computes a TX×TY = 16×16 output pixel tile for COB = 8 output channels.
  Each invocation owns one pixel and keeps 8 accumulators in registers.
- **Input loop.** The kernel loops over input channels in chunks of CIB = 8. Each chunk cooperatively loads
  an (18×18×8) input tile with a 1-pixel halo, plus the 8×8×9 weight block, into workgroup memory
  (10,368 + 2,304 = 12,672 B ≤ 16,384). COB = 16 also fits (14,976 B).
- **Dispatch.** `dispatchWorkgroups(⌈W/TX⌉, ⌈H/TY⌉, ⌈Cout/COB⌉)`, with output-channel blocks on z.
- **Zero padding.** The loader returns 0 for any position outside the tensor *or* outside the global image
  rectangle at this level (`ox, oy` = the tensor's origin in level-l image coordinates, `iw, ih` = level-l
  image size). That is exactly PyTorch's zero padding at the true border.
  - With tiles clipped to the image (§2.7), the image test is redundant but harmless.
  - The test is what makes a fixed-size tile that overhangs the image edge exact too, if the spec prefers
    constant tile shapes.
- **Fused epilogue.** Bias, then ReLU or masked sigmoid, then one store.
- **Concat.** `outOff`/`inOff` are element offsets (`channelOffset·plane`) into whole-buffer bindings. Concat
  needs no binding offsets, so the 256-byte `minStorageBufferOffsetAlignment` never matters.
- **Weights.** `wOff`/`bOff` index one packed f32 weight buffer for the whole net: one binding, uploaded
  once.
- **Templated, not `override`d.**
  - WGSL allows override-sized arrays only in `var<workgroup>`; the per-invocation `acc` array needs a
    constant size.
  - This follows the existing template precedent: `wgslFitSpherical(fixBg)` (`webSMLM.html:12790`) and
    `wgslFitRotFree(...)` (`webSMLM.html:13486`).
  - `gpuCompilePipeline()` caches by key only, not by code (`webSMLM.html:12069–12083`). So the key must
    encode every template parameter, e.g. `seg-conv-k3-co8-ci8-16x16`.
- **Variants.** Three variants compile per session:
  - k3/CIB 8 for the general case;
  - k3/CIB 1 for Cin < 8, i.e. the first layer, so the shared tile is not 7/8 zeros;
  - k1/CIB 8 for the head.
- **Comments in kernel strings.** No backticks and no `${` in comments inside the WGSL strings
  (CLAUDE.md, gpu module). No atomics are used, so Safari 27's `atomicCompareExchangeWeak` problem does not
  arise.
- **Performance character.** Each FMA needs about 1 + 1/COB shared-memory reads (the weight is a
  broadcast), so the kernel is shared-memory bound. Expect 10–25% of FP32 peak.
  - Later options, not v1: 2×2 pixels per invocation (register blocking: 32×32-pixel tiles with
    CIB = 2 → 9.2 KB + weights), vec4 accumulators, unrolled loops, and a one-time per-device tuning of
    (COB, CIB, pixels/invocation).
  - Such tuning would be separate from `tuneGpuWorkgroup()` (`webSMLM.html:12109`), which tunes `wg1D` on
    the spherical fit kernel only, with the same `GPU_TUNE_BUDGET_MS` style budget (`webSMLM.html:12107`).
- **Dispatch ordering and buffer usage.**
  - All dispatches of a tile go in **one compute pass**. Each dispatch is its own usage scope, and the
    implementation orders them (index.bs L1202–1205, L1236–1239).
  - Within one dispatch, a buffer may not be both read-only and writable storage ("compatible usage list",
    index.bs L1131–1146). The arena (§2.5) never reads and writes one buffer in the same dispatch.

### 2.4 Max-pool and upsample kernels (tested)

Both are 1D-flattened elementwise kernels with `override WG` and the `strideX` trick from
`gpuDispatch2D()`, the same shape as `WGSL_PSF_ROWS` (`webSMLM.html:13919–13937`). The upsample writes
straight into the concat buffer at channel offset `c_l·W·H`. Its global-coordinate uniforms reproduce
PyTorch's clamp at the true image border, not at the tile border.

```wgsl
// WGSL_SEG_POOL: W,H = OUTPUT size (input is 2W x 2H), C channels.
struct P { W:u32, H:u32, C:u32, inOff:u32, outOff:u32, strideX:u32, p0:u32, p1:u32 }
@group(0) @binding(0) var<uniform> p:P;
@group(0) @binding(1) var<storage,read> src:array<f32>;
@group(0) @binding(2) var<storage,read_write> dst:array<f32>;
override WG:u32=64u;
@compute @workgroup_size(WG)
fn main(@builtin(global_invocation_id) id:vec3u){
  let g=id.x+id.y*p.strideX; let plane=p.W*p.H; if(g>=p.C*plane){ return; }
  let c=g/plane; let r=g-c*plane; let y=r/p.W; let x=r-y*p.W; let IW=2u*p.W;
  let b=p.inOff+c*plane*4u+(2u*y)*IW+2u*x;
  dst[p.outOff+g]=max(max(src[b],src[b+1u]),max(src[b+IW],src[b+IW+1u]));
}
```

```wgsl
// WGSL_SEG_UP: output W x H (tile-local, level l); input (W/2) x (H/2) at level l+1.
// ox,oy = tile origin at level l; iw,ih = level-(l+1) IMAGE size (for the true-border clamp).
struct P { W:u32, H:u32, C:u32, inOff:u32, outOff:u32, strideX:u32, bilinear:u32, p0:u32,
           ox:i32, oy:i32, iw:i32, ih:i32 }
@group(0) @binding(0) var<uniform> p:P;
@group(0) @binding(1) var<storage,read> src:array<f32>;
@group(0) @binding(2) var<storage,read_write> dst:array<f32>;
override WG:u32=64u;
fn axis(X:i32, n:i32, o:i32, w:i32) -> vec3f {   // (local i0, local i1, lambda1)
  let s=max((f32(X)+0.5)*0.5-0.5, 0.0);
  let i0=min(i32(floor(s)), n-1);
  let l1=clamp(s-f32(i0), 0.0, 1.0);
  let i1=i0+select(0,1,i0<n-1);
  return vec3f(f32(clamp(i0-o,0,w-1)), f32(clamp(i1-o,0,w-1)), l1);
}
@compute @workgroup_size(WG)
fn main(@builtin(global_invocation_id) id:vec3u){
  let g=id.x+id.y*p.strideX; let plane=p.W*p.H; if(g>=p.C*plane){ return; }
  let c=g/plane; let r=g-c*plane; let y=r/p.W; let x=r-y*p.W;
  let w=i32(p.W/2u); let h=i32(p.H/2u); let ib=p.inOff+c*u32(w*h);
  if(p.bilinear==0u){
    let sx=clamp(((i32(x)+p.ox)>>1u)-p.ox/2,0,w-1); let sy=clamp(((i32(y)+p.oy)>>1u)-p.oy/2,0,h-1);
    dst[p.outOff+g]=src[ib+u32(sy*w+sx)]; return;
  }
  let ax=axis(i32(x)+p.ox, p.iw, p.ox/2, w); let ay=axis(i32(y)+p.oy, p.ih, p.oy/2, h);
  let x0=u32(ax.x); let x1=u32(ax.y); let y0=u32(ay.x); let y1=u32(ay.y);
  let wx1=ax.z; let wx0=1.0-wx1; let wy1=ay.z; let wy0=1.0-wy1;
  let W2=u32(w);
  dst[p.outOff+g]=wy0*(wx0*src[ib+y0*W2+x0]+wx1*src[ib+y0*W2+x1]) + wy1*(wx0*src[ib+y1*W2+x0]+wx1*src[ib+y1*W2+x1]);
}
```

The `(X+0.5)·0.5 − 0.5` arithmetic is exact in f32 for X < 2^23, and the weights are 0, 0.25, 0.75 or 1.
Halo-zone outputs may read clamped garbage; the clamps only keep memory accesses in range, and those outputs
are discarded (§2.7).

### 2.5 Arena (buffer) plan, zero-copy concat

Per tile of extent E_W×E_H (both multiples of 2^D), level-l planes have size P_l = (E_W·E_H)/4^l. The plan
uses these buffers:

| buffer | size (floats) | role |
|---|---|---|
| `IN` | c_in·P_0 | input tile |
| `SA`, `SB` | c0·P_0 each | ping-pong temporaries. The largest temporary at level l is c_l·P_l = c0·P_0/2^l, so level 0 dominates. |
| `K_l` (l = 0..D−1) | 3·c_l·P_l = (c_l + c_{l+1})·P_l | concat buffer: skip in channels [0, c_l), upsampled tensor in [c_l, 3c_l) |
| `OUT` | n_out·P_0 | head output; `copyBufferToBuffer` copies it to a `MAP_READ` staging buffer |
| `W` | all weights + biases, f32 | uploaded once per model, outside the arena |

Op sequence (D = 4; 19 convs + 4 pools + 4 upsamples = 27 dispatches per tile). In every dispatch the
source and destination are different buffers:

| # | op | src → dst |
|---|---|---|
| 1–2 | enc0.conv0, enc0.conv1 | IN → SB → K_0[0:c0) (the skip) |
| 3 | pool0 | K_0[0:c0) → SA (level 1) |
| 4–6, 7–9, 10–12 | enc1–enc3: conv0, conv1, pool | SA → SB → K_l[0:c_l) → SA |
| 13–14 | bottleneck conv0, conv1 | SA → SB → SA (level 4) |
| 15 | up3 | SA → K_3[c3:3c3) |
| 16–17 | dec3.conv0 (Cin = 3c3), dec3.conv1 | K_3 → SB → SA |
| 18–26 | up/dec2..dec0, as 15–17 | SA → K_l[c_l:3c_l), then K_l → SB → SA |
| 27 | head conv1×1 + sigmoid mask | SA → OUT |

- **Arena size (v1).** 4·P_0·(c_in + n_out + 2c0 + 6c0·(1 − 2^−D)) bytes. That is about 7.6·c0 floats per
  input pixel for D = 4. The largest single buffer is K_0 = 12·c0·P_0 bytes.
- **Bind groups.** They are built once per arena (one per op, about 27), because buffer identities never
  change. For each tile only the 64 B uniforms (W, H, origin) and the input upload change.
  `queue.writeBuffer` calls issued after tile k's `submit` cannot affect tile k (queue order). So one
  uniform set suffices, as long as each tile's writes come after the previous tile's submit.
- **Overlap.** Use two staging buffers to overlap tile k's readback with tile k+1's compute. This is the
  existing "batch k+1 submitted before batch k is read back" pattern (`webSMLM.html:13802–13803`,
  `13840–13873`).
- **v2 option (not needed for correctness): virtual concat.** Fuse the upsample into the decoder conv0's
  tile loader (two source bindings: skip at full resolution, low-resolution tensor interpolated on load).
  K_l then shrinks to c_l·P_l, the arena to 4·P_0·(c_in + n_out + 2c0 + 2c0(1−2^−D)) bytes (about half),
  and the largest buffer to c0·P_0. It costs a second conv variant with two inputs and 4 fewer dispatches.

### 2.6 Activation memory (computed, f32, n_out = 2, c_in = 1)

| D | base | image | FLOPs | every layer output kept | arena v1 (largest buffer) | arena v2 (largest buffer) |
|---|---|---|---|---|---|---|
| 4 | 16 | 256² (244×242 padded) | 7.0 G | 48 MiB | 31 MiB (12) | 16 MiB (4) |
| 4 | 16 | 512² | 27.9 G | 192 MiB | **125 MiB (48)** | 65 MiB (16) |
| 4 | 16 | 2048² | 446 G | 3080 MiB | 2000 MiB (768) | 1040 MiB (256) |
| 4 | 24 | 256² | 15.7 G | 72 MiB | 46 MiB (18) | 24 MiB (6) |
| 4 | 24 | 512² | 62.7 G | 287 MiB | **186 MiB (72)** | 96 MiB (24) |
| 4 | 24 | 2048² | 1002 G | 4596 MiB | 2976 MiB (1152) | 1536 MiB (384) |
| 4 | 32 | 256² | 27.8 G | 96 MiB | 62 MiB (24) | 32 MiB (8) |
| 4 | 32 | 512² | 111.3 G | 382 MiB | **247 MiB (96)** | 127 MiB (32) |
| 4 | 32 | 2048² | 1781 G | 6112 MiB | 3952 MiB (1536) | 2032 MiB (512) |
| 3 | 16 | 248² (244×242 padded) | 5.0 G | 43 MiB | 28 MiB (11) | 15 MiB (4) |
| 3 | 16 | 512² | 21.2 G | 182 MiB | 119 MiB (48) | 63 MiB (16) |
| 3 | 16 | 2048² | 340 G | 2912 MiB | 1904 MiB (768) | 1008 MiB (256) |
| 3 | 32 | 512² | 84.7 G | 361 MiB | 235 MiB (96) | 123 MiB (32) |
| 3 | 32 | 2048² | 1356 G | 5776 MiB | 3760 MiB (1536) | 1968 MiB (512) |

How to read the table:
- **512².** The whole image fits as one tile within a 256 MiB arena, with every buffer ≤ 128 MiB, for all
  three bases.
- **2048².** It never fits untiled: a single level-0 tensor at base 16 is already 256 MiB, and the v1
  concat buffer is 768 MiB.
- **Where the FLOPs go.** Per-layer share at D = 4: the four decoder conv0 layers (Cin = 3·c_l) carry
  4 × 13.0% = 52% of all FLOPs. Every other 3×3 conv is 2.2–4.3%, the first layer 0.3%, and the head 0.1%.

### 2.7 Whole-image tiling with an exact receptive-field halo

**Why tile origins, tile extents and the halo must be multiples of 2^D:**
1. **Pool grouping.** MaxPool 2×2 / stride 2 groups pixels {2i, 2i+1}. A tile whose origin is odd at any
   level 0..D−1 would pool different pairs than the whole-image network, i.e. compute a different function.
   An even origin at every level means origin ≡ 0 (mod 2^D) at level 0.
2. **Concat sizes.** Every level's extent must be an integer, and the upsampled tensor must have exactly the
   skip's size for concat. That requires extent ≡ 0 (mod 2^D). Otherwise PyTorch's floor mode would
   silently drop a row.
3. **Upsample phase.** Both upsample rules depend on the parity of the *global* coordinate (`X>>1`;
   `X/2 − 0.25`). Local coordinates preserve it only if the level-l origin is even.
4. **The halo itself.** The halo is the distance between a core edge and its extended edge, so condition 1
   applies to it too.

The image itself is padded to a multiple of 2^D before the network (`input.pad`, e.g. reflect, as
research-c recommends) and cropped afterwards. The Python reference used for parity pads the same way.

**Halo formula.** Propagate a dependency interval backwards through the graph:
- conv k: [a−(k−1)/2, b+(k−1)/2];
- maxpool: [2a, 2b+1];
- upsample nearest: [⌊a/2⌋, ⌊b/2⌋];
- upsample bilinear: [⌊(a−1)/2⌋, ⌊(b+1)/2⌋];
- concat: hull of its inputs.

For T-ref:
- The **theoretical receptive radius** is R = n(3·2^D − 2) + (2^D − 1) + [bilinear](2^D − 1). With n = 2
  and D = 4 that is 107 (nearest) / 122 (bilinear); with D = 3 it is 51 / 58. Checked for n = 1..3 and
  D = 2..5.
- Core edges always sit on the 2^D grid, so what matters is the context needed *across a core edge*. That is
  `need = max over phases r of (left(r) − r, right(2^D−1−r) − r)`, which equals (3n + [bilinear])·2^D − n
  for D ≥ 3.
- Rounding `need` up to a multiple of 2^D gives the **binding halo h = (3n + [bilinear])·2^D**:

| D | n | nearest h | bilinear h | (theoretical R, nearest / bilinear) |
|---|---|---|---|---|
| 3 | 2 | 48 | 56 | 51 / 58 |
| 4 | 2 | 96 | 112 | 107 / 122 |
| 5 | 2 | 192 | 224 | 219 / 250 |

The runtime should compute h from the declared graph rather than from the formula, which then serves as a
test cross-check. That keeps it right for any contract 1 topology, e.g. an extra conv after upsampling.
Tested code:

```js
function segInputInterval(ops, id, a, b){          // ops: Map id -> {op, in:[ids], k, mode}
  const o=ops.get(id);
  switch(o.op){
    case 'input': return [a,b];
    case 'conv2d': { const r=(o.k-1)>>1; return segInputInterval(ops,o.in[0],a-r,b+r); }
    case 'maxpool2d': return segInputInterval(ops,o.in[0],2*a,2*b+1);
    case 'upsample2d': return o.mode==='nearest' ? segInputInterval(ops,o.in[0],a>>1,b>>1)
                                                 : segInputInterval(ops,o.in[0],(a-1)>>1,(b+1)>>1);
    case 'concat': { let lo=Infinity,hi=-Infinity;
      for(const s of o.in){ const [l,h]=segInputInterval(ops,s,a,b); lo=Math.min(lo,l); hi=Math.max(hi,h); }
      return [lo,hi]; }
    default: throw new Error('op '+o.op+' not in contract 1');
  }
}
function segTileHalo(ops, outId, D){               // returns 96/112 (D=4), 48/56 (D=3) for T-ref
  const P=1<<D, x0=1000*P; let need=0;
  for(let r=0;r<P;r++){
    const [lo]=segInputInterval(ops,outId,x0+r,x0+r);
    const [,hi]=segInputInterval(ops,outId,x0+P-1-r,x0+P-1-r);
    need=Math.max(need,(x0+r-lo)-r,(hi-(x0+P-1-r))-r);
  }
  return Math.ceil(need/P)*P;
}
```

The recursion is linear for a U-Net, where each concat has one branch that descends further. For general
DAGs it should be memoised on (id, a, b).

**Exactness [verified on WebGPU, SwiftShader, Chrome 153].** A D = 2/3, base 8/16 U-Net was run whole and
tiled (2–8 tiles):
- With halo h, the tiled output is **bit-identical** to the whole-image output: 0 differing values, for both
  upsampling modes.
- With h − 2^D, outputs differ by up to 2.7e-4 to 1.2e-2.
- Why it is exact: every core pixel performs the same operations, in the same order, on the same values. The
  loader's zero-fill reproduces PyTorch padding at true borders only, and halo-zone outputs are discarded.
- It is therefore legitimate to test "tiled = untiled" with exact equality.
- One caveat for tests: a too-small halo can still give 0 differences on a particular image, because ReLUs
  zero some paths. Tests cannot prove the halo; it must come from the interval computation.

**Tile plan (per axis).** Cores are [b, e) with b, e on the 2^D grid. The extended range is
[max(0, b−h), min(N, e+h)), i.e. clipped at the image, so a border tile has no halo on its border side. The
first core spans E−h, interior cores E−2h, and the last core whatever remains. Choose E as the largest
multiple of 2^D such that:
- (a) arena(E) ≤ the arena budget (proposed `SEG_GPU_ARENA_BYTES` = 256 MiB);
- (b) the largest buffer ≤ min(`engine.limits.maxStorageBufferBindingSize`, `maxBufferSize`);
- (c) E ≤ the padded image size.

If the padded image fits, there is **one tile and no halo**: the 244×242 frame becomes a single 256×256
tile.

Compute overhead (sum of extended tile areas ÷ image area) for 2048², halo h as above:

| D | upsample | base | 256 MiB, v1 | 256 MiB, v2 | 512 MiB, v1 | 512 MiB, v2 |
|---|---|---|---|---|---|---|
| 4 | bilinear (h = 112) | 16 | E 720, 4×4 tiles, ×1.76 | E 1008, 3×3, ×1.49 | E 832, 3×3, ×1.49 | E 1424, 2×2, ×1.23 |
| 4 | bilinear | 24 | E 592, 5×5, ×2.07 | E 832, 3×3, ×1.49 | E 672, 5×5, ×2.07 | E 1168, 2×2, ×1.23 |
| 4 | bilinear | 32 | E 512, 7×7, ×2.74 | E 720, 4×4, ×1.76 | E 576, 6×6, ×2.39 | E 1024, 3×3, ×1.49 |
| 4 | nearest (h = 96) | 16 | E 720, 4×4, ×1.64 | E 1008, 3×3, ×1.41 | E 832, 3×3, ×1.41 | E 1424, 2×2, ×1.20 |
| 3 | bilinear (h = 56) | 16 | E 744, 4×4, ×1.36 | E 1032, 3×3, ×1.23 | E 832, 3×3, ×1.23 | E 1448, 2×2, ×1.11 |
| 3 | bilinear | 32 | E 528, 5×5, ×1.49 | E 736, 4×4, ×1.36 | E 584, 5×5, ×1.49 | E 1024, 3×3, ×1.23 |

The v1 E values at 512 MiB are capped by rule (b): the 3·c0 concat buffer must stay ≤ 128 MiB. D = 3 halves
the halo, and with it the overhead. Research-c notes that D = 3 (about 70 px context) suffices for single
rods 8–20 px wide.

### 2.8 Integration with webSMLM's GPU engine: helpers to reuse

**Existing helpers to reuse:**

| helper | where | use |
|---|---|---|
| `getGpuEngine()` / `initGpuEngine()` | `webSMLM.html:11699`, `11910` | Singleton engine. `engine.limits` (`11930`), `engine.wg2D` (`11952–11955`) gives TX×TY, `engine.wg1D` (`11951`) gives elementwise WG. Never build a separate device. |
| `runStage(id, ctx, cpuFn, gpuFn, eligibility)` | `webSMLM.html:11758` | CPU/GPU choice, timing, `!!! GPU … failed — falling back to CPU` and A/B reporting for free. Add `seg: {label:'Segmentation model', lane:'worker'}` to `STAGE_META` (`11714`, id as in research-a). The eligibility function follows `simGpuEligibility()` (`13772`). |
| `runGpuExclusive(fn)` + `withGpuErrorScopes(device, label, fn)` | `webSMLM.html:12428`, `12434` | Serialise against render/fit/sim GPU work. Turn validation and out-of-memory errors into a throw, so `runStage` falls back. Same wrapper shape as `renderSuperResGpu` (`12447`), `gpuSimFrames` (`13804`) and `gpuPsfPlanes` (`13960`). |
| `engine.compilePipeline(key, code, 'main', constants, layout)` → `gpuCompilePipeline` / `buildGpuPipeline` | `webSMLM.html:11956`, `12069`, `12085` | Promise-cached by key plus override constants. Logs WGSL compile messages. Pass an explicit layout like `engine.fitLayout` (`11961`): one conv bind-group layout (uniform + 2 read-only + 1 storage) and one elementwise layout (uniform + 1 read-only + 1 storage), so per-op bind groups are portable across the three conv variants. |
| `engine.mkBuf` / `engine.write` / `engine.bindGroup` / `engine.submit` | `webSMLM.html:11976`, `11982`, `11986`, `11990` | Counted allocations, uploads and submits, so the run log shows churn. |
| `engine.passTimestamps(label)` / `engine.resolveTimestamps(enc)` / `gpuFlushTimestamps` | `webSMLM.html:12024`, `12031`, `11888` | One timestamp pair per tile (not per dispatch: the query set holds 128 passes). |
| `gpuDispatch2D(engine, threads)` | `webSMLM.html:13758` | Pool and upsample dispatch, `strideX`. |
| Device loss | `device.lost` → `engine.available=false` (`webSMLM.html:12062`). In-loop checks as PCFO (`17099`) and smFRET (`18779–18803`) do. | Check `engine.available` before each tile and throw a clear error, so `runStage` falls back to the CPU for the rest of the call. |
| created-buffers + `finally` destroy | `gpuPsfPlanesNow` (`webSMLM.html:13977–14028`), PCFO (`17104`) | Free per-call buffers even on a throw. |
| Persistent cache + `destroy…Cache()` | `_gpuAccumCache` / `destroyGpuAccumCache()` (`webSMLM.html:12414–12423`) | Keep `{modelSha, E_W, E_H, arena, bindGroups, weightBuf}` between live frames. Destroy it on model change, device loss or a size change. Per-frame cost is then upload, uniforms, one submit and one readback. |
| `fmtBytes` | `webSMLM.html:3721` | Refusal messages, e.g. "needs 410 MB on the GPU, over this adapter's 128 MB buffer limit". |

GPU flow per call, in outline:

```
segmentGpu(engine, model, img, W, H):
  runGpuExclusive(() => withGpuErrorScopes(engine.device, 'GPU segmentation', async () => {
    plan = segPlan(model, W, H, engine.limits)           // padded size, E, h, tiles; throws if one 2^D tile cannot fit
    cache = segGpuCache(engine, model, plan)             // pipelines (3 conv + pool + up), weights buffer, arena, bind groups
    for each tile t (two staging slots, read back t-1 while t runs):
      if (!engine.available) throw new Error('GPU device lost during segmentation …')
      write IN (t's extended window), write 27 op uniforms
      enc = createCommandEncoder(); pass = beginComputePass({timestampWrites: engine.passTimestamps('seg:tile')})
      for op of plan.ops: setPipeline; setBindGroup; dispatchWorkgroups(...)
      pass.end(); copy OUT -> staging[t&1]; engine.resolveTimestamps(enc); engine.submit([enc.finish()])
      await readBack(t-1) and paste its core into the output planes
    return {planes (n_out Float32Array W*H), stats}
  }))
```

The first use in a session pays for about 5 pipeline compiles. The fit-tuning comment puts that at
roughly 100–150 ms each (`webSMLM.html:12105`). Pre-warm them with `createComputePipelineAsync` (as
`buildGpuPipeline` already does) when the model loads, not on the first frame.

### 2.9 Numerics: expected difference against PyTorch CPU f32

Experiment [verified, numpy proxy]: one He-initialised T-ref network evaluated four ways on a 256×256
synthetic image with blobs and noise. The head was rescaled so the outputs look trained: logit std 6,
"distance" mean 10, std 8.

| Path | Arithmetic | Stands in for |
|---|---|---|
| `gemm32` | im2col + float32 sgemm (OpenBLAS: blocked FMA order) | PyTorch CPU f32 (oneDNN/GEMM) |
| `seq32` | direct conv in f32, fixed (ci, ky, kx) order, unfused multiply-add | the WGSL kernel |
| `js64` | f64 accumulation rounded to f32 at each store | the JS CPU reference |
| `ref64` | f64 throughout | exact |

| config | seq32 vs gemm32: max\|Δprob\| | max\|Δlogit\| | max\|Δdist\| (max rel) | p99\|Δprob\| | label flips at p=0.5 / 65,536 px |
|---|---|---|---|---|---|
| D=4, base 16, bilinear | 2.3e-5 | 1.3e-4 | 7.6e-5 (5.3e-5) | 7.4e-6 | 0 |
| D=4, base 32, bilinear | 2.0e-5 | 1.2e-4 | 8.4e-5 (4.3e-5) | 6.8e-6 | 0 |
| D=4, base 16, nearest | 3.4e-5 | 1.4e-4 | 1.2e-4 (7.8e-5) | 1.1e-5 | 1 |
| D=3, base 32, bilinear | 2.3e-5 | 1.4e-4 | 3.1e-4 (2.0e-4) | 8.0e-6 | 0 |

- **The JS reference** (`js64`) is 5–10× closer to exact than either f32 path. Its difference to `gemm32`
  (up to 2.6e-5 in probability) is PyTorch's own rounding.
- **The real WGSL kernel** on SwiftShader agreed with the JS reference to ≤ 4.8e-6 on O(1) outputs (§2.3).
- **Why the error stays bounded.** ReLU, max-pool, bilinear interpolation and concat are all continuous
  (Lipschitz), so rounding differences never jump. Only post-processing thresholds are discontinuous.
- **Remaining sources of difference.** WGSL may fuse multiply-adds and flush subnormals. Its `exp` accuracy
  is a few ULP, which is negligible in the sigmoid. Bilinear weights are exact.

Recommended tolerances:
- **Sigmoid outputs** (foreground; research-c's normalised distance): max |Δ| ≤ **1e-4**. This is safe,
  with a margin of about 3× over the worst case observed (3.4e-5). Also require p99 |Δ| ≤ 2e-5.
- **Unbounded linear outputs** (raw logits, pixel-unit distances): |Δ| ≤ **1e-4 + 1e-3·|ref|**. A plain
  1e-4 absolute is **not** safe: 3.1e-4 was observed at |d| ≈ 65.
- **Labels after thresholding or watershed:** never exact. Pixels within 1e-4 of a threshold can flip (1
  flip in 65,536 was observed). Compare with an object-matching metric instead, e.g. ≥ 99.9% pixel agreement
  and IoU ≥ 0.99 per matched object.
- **The real model decides.** Trained weights, and BatchNorm folded into them, can have a larger internal
  dynamic range than this proxy. The exporter should therefore measure the margin on the real model with
  the `seq32` proxy, and refuse to export if `seq32` vs PyTorch exceeds tolerance/3. It then writes the
  validated `parity.atol/rtol` and the self-test tensors into the file.

### 2.10 CPU JS reference and worker execution

**Implementation:**
- **Same layout and order as the GPU.** CHW tensors, same op list, same tile planner and halo.
- **Conv.** Accumulate in f64, *starting from the bias*, then over ci, ky, kx, and round to f32 on store.
  The naive per-pixel version is the test oracle. The production version streams rows: pad one input
  channel at a time into an (H+2)×(W+2) scratch, then for 4 output channels at once run
  `acc_j[y][x] += w_j · pad[y+ky][x+kx]`.
- **Determinism.** Both versions are **bit-identical** to each other [verified: max diff 0 on 4 layer
  shapes], so the CPU result does not depend on loop blocking or on the number of workers.
- **Measured single-thread speed** (Node 22, V8, Intel Xeon 2.1 GHz vCPU):

  | layer shape | naive | row-streaming, 1 output channel | row-streaming, 4 output channels |
  |---|---|---|---|
  | 32→32 @ 256² | 0.57 GFLOP/s | 1.17 GFLOP/s | 1.97 GFLOP/s |
  | 16→16 @ 512² | 0.54 | 1.04 | 2.05 |
  | 128→128 @ 64² | 0.58 | 1.03 | 1.93 |
  | 48→16 @ 256² | 0.59 | 1.11 | 2.09 |

- **Pool, upsample and head** are the obvious loops. `cpuUp` must reproduce the two PyTorch docstring
  examples (§2.1). A 3×3 delta image and the docstring tensors make good ping self-tests.

**Workers** (Web Worker gotcha, CLAUDE.md; `webSMLM.html:11042–11226`):
- **Use a dedicated worker family**, not the detect/fit pool (`getPool()`, `webSMLM.html:11232`). A worker
  has one `onmessage`, and callers reassign it per dispatch (e.g. `simulateFramesParallel`,
  `webSMLM.html:11669`; runCore `21995`). Live segmentation running during a Localize Run or live
  streaming would steal each other's handlers. This is the reasoning behind the separate PSF and sim pools
  (`webSMLM.html:11536–11545`); research-a §8 reaches the same conclusion.
- **Worker source.**
  - `SEG_WORKER_PRELUDE = "let _segNet=null;\nlet _segScratch=null;"`.
  - `segWorkerSource()` joins `segConv2dCHW.toString()`, `segMaxPool2.toString()`,
    `segUpsample2.toString()` and `segForwardTile.toString()` with an `onmessage` that branches on
    `d.ping` / `d.segInit` / `d.segTile`.
  - It ends with the same `missing`-name guard as `simWorkerSource()` (`webSMLM.html:11616–11619`).
  - No module-level constants may be read unless the prelude declares them. No backticks in comments inside
    the template literal.
- **Probing.** The pool is probed like `getSimWorkerPool()` (`webSMLM.html:11623`): ping, a 3 s timeout,
  then a `null` fallback to the main thread with a log line. For a single worker,
  `getRenderWorker()`/`dispatchRenderWorker()` (`webSMLM.html:11389`, `11381`, seq-keyed promises) is the
  template.
- **Protocol.**
  - `segInit` carries `{ops, layers, wts: Float32Array}` once per worker. The weights are cloned, not
    transferred, because the main thread keeps them for the GPU and the other workers. Postings to one
    worker are ordered, so no acknowledgement is needed (as `simInit`, `webSMLM.html:11572–11578`).
  - `segTile` carries `{seq, tile, tw, th, ox, oy, IW, IH}` with `tile` transferred. The reply is
    `{seq, out}` with `out` transferred.
  - No SharedArrayBuffer (`webSMLM.html:11045–11046`).
- **Parallelism.**
  - Tile-parallel: each worker runs the whole network on one tile. It is exact and deterministic, and reuses
    the GPU tile planner.
  - Pool size min(4, hardwareConcurrency − 1), and 2 when `isMemoryConstrainedDevice()`
    (`webSMLM.html:3495`).
  - Per-worker memory is the weights (7.5–30 MiB) plus the arena(E) of §2.5, e.g. 128 MiB at E = 512,
    base 16. So the CPU E comes from `effectiveMemBudgetBytes()` (`webSMLM.html:9081`) divided by the pool
    size.
  - A 244×242 frame is a single tile and runs on one worker.
  - Option for v2: split each layer's output rows across workers, with one message round-trip per layer, for
    small images.

## Part 3. Estimated latency

FLOPs (2 per MAC; 3×3 and 1×1 convs only; pools and upsamples < 0.5%):

| image (padded) | D=4 b16 | D=4 b24 | D=4 b32 | D=3 b16 | D=3 b32 |
|---|---|---|---|---|---|
| 244×242 → 256² (D=4) / 248² (D=3) | 7.0 G | 15.7 G | 27.8 G | 5.0 G | 19.9 G |
| 2048², untiled | 446 G | 1002 G | 1781 G | 340 G | 1356 G |
| 2048², GPU tiled (256 MiB, v1; overhead ×) | 785 G (×1.76) | 2075 G (×2.07) | 4880 G (×2.74) | 462 G (×1.36) | 2020 G (×1.49) |

Assumptions:
- **GPU throughput.** A hand-written shared-memory direct conv reaches 10–25% of FP32 peak (§2.3).
  - Integrated laptop GPU, e.g. Intel Iris Xe 96 EU, about 1.69 TFLOPS peak
    (<https://www.techpowerup.com/gpu-specs/iris-xe-graphics-g7-96eu.c3677>): 0.17–0.42 TFLOP/s.
  - Mid-range discrete laptop GPU, e.g. RTX 4050 Laptop, 9–12 TFLOPS peak depending on power limit
    (<https://www.notebookcheck.com/NVIDIA-GeForce-RTX-4050-Laptop-GPU-Grafikkarte-Benchmarks-und-Spezifikationen.675694.0.html>,
    <https://www.gpu-monkey.com/en/gpu-nvidia_geforce_rtx_4050_mobile_laptop_gpu>): 0.9–3 TFLOP/s.
  - Peak figures come from search-result summaries: these hosts were outside the session's allowed network,
    so the pages themselves were not opened.
- **Fixed GPU cost per call** of about 2–5 ms: 27 dispatches, uniform writes, one submit and a `mapAsync`
  readback. Per extra tile, about 1–3 ms (partly overlapped).
- **CPU.** Measured 0.55 GFLOP/s (naive) and about 2 GFLOP/s (blocked) on a 2.1 GHz cloud vCPU. A laptop
  core at 3–4.5 GHz should be about 1.3–2× faster. At 2048² the CPU also tiles for memory: assumed overhead
  ×1.3 (D = 3) to ×1.5–1.8 (D = 4, base 16) to ×1.5–2 (base 32).

| image, model | integrated laptop GPU | discrete mid-range laptop GPU | JS CPU, 1 thread (blocked; naive) |
|---|---|---|---|
| 244×242, D=4 b16 | 20–45 ms | 5–11 ms | 2–3.5 s; 7–13 s |
| 244×242, D=4 b32 | 70–170 ms | 12–35 ms | 7–14 s; 25–50 s |
| 244×242, D=3 b16 | 15–35 ms | 4–9 ms | 1.5–2.5 s; 5–9 s |
| 2048², D=4 b16 | 2–5 s | 0.3–0.9 s | 3–7 min; 10–25 min (÷ workers, tile-parallel) |
| 2048², D=4 b32 | 12–29 s (v1 arena); 7.5–18 s (v2) | 1.6–5.4 s; 1.0–3.5 s (v2) | 11–30 min |
| 2048², D=3 b16 | 1.1–2.8 s | 0.15–0.5 s | 2–4 min |

What follows from the estimates:
- **Live use.** A 244×242 frame with D = 4 base 16 is interactive on any WebGPU laptop: tens of
  milliseconds, dominated by fixed overhead on a discrete GPU.
- **The CPU fallback** takes seconds per small frame. It is fine for a one-off, not for live segmentation.
- **2048² frames** need the GPU, and preferably D = 3 or the v2 arena.
- **Session start-up.** The first call adds about 0.5–0.75 s of pipeline compiles, plus engine start-up and
  workgroup tuning (≤ `GPU_TUNE_BUDGET_MS` = 1.5 s) unless the session already used the GPU.
- **Browser coverage of the GPU path** (MDN BCD, <https://github.com/mdn/browser-compat-data/blob/main/api/GPU.json>):
  - Chrome 113+ on Windows, macOS and ChromeOS; Linux since 144, Intel Gen12+ GPUs only.
  - Chrome Android 121+.
  - Safari 26+.
  - Firefox 141+ on Windows only, and on Apple silicon macOS since 145/147. Not on Linux or Intel macOS,
    where the CPU path is what users get.

## Appendix A. Verification log (this session; throwaway scripts in the scratchpad, not committed)

Scratchpad root: `/tmp/claude-0/-home-user-webSMLM/29d3786e-9a19-5f42-9708-c879896382ac/scratchpad/`

1. `exp/st_probe.py` (safetensors 0.8.0): writer padding and ordering; non-string metadata rejected; extra
   top-level keys rejected; extra tensor fields, unpadded header, leading space, misaligned F32 and duplicate
   keys accepted; holes and trailing bytes rejected; lowercase dtype rejected; 5 MB metadata string accepted.
2. `exp/streader.mjs`: the §1.4 reader on all of item 1's files (same verdicts as Rust, except that a leading
   space is refused), plus the sniff on TIFF, BigTIFF, TIFF-BE, ND2, FITS and JSON magic bytes (all false).
3. `exp/f16check.mjs`: the fallback f16 table equals numpy for all 65,536 codes (NaN as NaN). Node 22 has no
   `Float16Array`.
4. `gpuprobe/probe.mjs`, `gpuprobe/engine.mjs`: Chrome 153 adapter vs device limits; webSMLM
   `engine.limits` = spec defaults; `isSecureContext` on file:// is true; SHA-256 "abc" vector.
5. `wgslproto/proto.html` + `run.mjs`: the §2.3–2.4 kernels on WebGPU (SwiftShader) against the JS
   reference (≤ 4.8e-6); tiled vs whole bit-identical with halo h; mismatches with h − 2^D.
6. `exp/write_segmodel.py` + `exp/verify_segmodel.mjs`: the two-pass writer; the JS reader verifies
   `model_sha256`, `data_sha256` and the manifest; f16 and int8 dequantisation match Python.
7. `exp/unet_budget.py`, `exp/unet_tiles.py`, `exp/halo_phase.py`, `exp/halo.mjs`: FLOPs, parameters, memory,
   receptive field and halo formulas, tiling overheads.
8. `exp/unet_numerics.py`: the summation-order experiment (§2.9).
9. `jsbench/conv.mjs`: single-thread JS conv throughput (§2.10).
10. Known-answer tests: both `nn.Upsample` bilinear docstring outputs reproduced by the JS `cpuUp`.

## Appendix B. Open items and risks for the spec writer

- **Real-GPU performance is unmeasured.** WebGPU here is SwiftShader, a CPU emulation: correct but not
  representative. Part 3 is an estimate; budget a benchmark on the owner's GPU (`tests/gpu/bench-*.mjs`
  pattern).
- **Compatibility-mode devices** (128 invocations): `engine.wg2D` becomes 8×8. The kernel generator must
  take TX/TY from it and re-check workgroup bytes; the tests should include an 8×8 instantiation.
- **Shallow levels underuse a big GPU.** On small tiles, deep levels give few workgroups: level 4 of a 256²
  tile is 16×16 px, i.e. 1×1×(Cout/8) workgroups. The FLOPs there are small, but on a discrete GPU the
  latency floor is dispatch count, not arithmetic.
- **Exporter duties** (refuse otherwise):
  - fold BatchNorm;
  - use `nn.Upsample(align_corners=False)`, never `UpsamplingBilinear2d`;
  - `json.dumps(allow_nan=False)`;
  - pad inputs to a multiple of 2^D;
  - write `selftest.*`;
  - check the parity margin with the `seq32` proxy (§2.9).
- **Duplicate tensor keys** cannot be detected by `JSON.parse`. The manifest key-set and the hash checks
  make a duplicate harmless rather than detected; this is acceptable.
- **The engine comment at `webSMLM.html:11928–11929`** ("Real adapter limits") is inaccurate given
  `webSMLM.html:11921`. It should be fixed in a separate commit, outside this feature's scope, together with
  the research-a / ledger note about 10 SSBO.
