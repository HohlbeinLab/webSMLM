# Code map for "live segmentation" (learned cell-segmentation model) in webSMLM

All lines refer to `/home/user/webSMLM/webSMLM.html` (27157 lines at time of writing) unless another file is named. Read-only research; nothing was edited. Note: the MODULE INDEX at `webSMLM.html:85-107` matches current banner lines at the time of reading (re-grep `MODULE:` at each build-letter bump).

---------------------------------------------------------------------------
## 1. Segmentation pipeline (MODULE: spt, banner `webSMLM.html:19977`)

### HTML controls (inside `details#sptBox`, `webSMLM.html:2558`)
| Item | Line | Notes |
|---|---|---|
| `#applySegmentation` checkbox | 2560 | Master switch. |
| `#segMethod` select | 2561 | `<select id="segMethod" class="sel"><option value="watershed">Watershed</option></select>` - the ONLY place the option list lives. |
| `#segSourceBtn` "Load source image" | 2563 | disabled until Apply segmentation is ticked. |
| `#segLoadBtn` "Load segm. image" | 2564 | same. |
| `#segSourceInfo` status text | 2566 | "Source: loaded image/movie (when available)". |
| `#segLoadRow` (Show image + opacity slider) | 2567-2575 | shown/hidden by the Apply handler. |
| Watershed-specific rows `#segHMinRow`, `#segThresholdRow`, `#segPeakFloodingRow`, `#segInvertRow` | 2576-2579 | Direct children of `details.sim`, `padding-left:40px`, `display:none` by default. |
| `#segAreaMinRow`, `#segAreaMaxRow` | 2582-2583 | Min/Max cell area gate (tracking only). |
| Hidden file inputs `#segFile`, `#segSourceFile` | 1803-1804 | `accept=".tif,.tiff,.nd2,.fits,.fit"`. |
| `#segmentationFileInput` (headless conduit) | 1816 | used by `tools/webSMLM-cli.mjs --segmentation`. |

### PARAMS entries (`webSMLM.html:3026-3034`)
`segAreaMin`, `segAreaMax` (Infinity default), `segMethod` (`type:'enum'`, **no `options` key**), `segHMin`, `segThreshold`, `segPeakFlooding`, `segInvert` (bool), `segOpacity`. Lines 3029-3034.

### Functions
| Function | Line | Behaviour / invariants |
|---|---|---|
| `hWatershedLabels(src,w,h,{hMin,threshold,peakFlooding,invert})` | 20710 | See section 2. |
| globals `segmentedImageData`, `segmentedImageLabels` (`{arr,w,h,source,coversField,csvOutside,csvBounds}`), `segSource`, `segSourceLoading`, `segSourceImage` (`{name,img,w,h}`), `segDefaultsFor`, `segJob`, `segPending` | 20869-20870 | `segmentedImageLabels.arr` is what tracking/CSV use; `segmentedImageData` = per-cell `{id,cx,cy,areaPx}` (21070 `computeSegmentedImageData`, sorted by id). |
| `cachedSegDisplaySource()` | 20872 | Source image shown under the mask (separate image, else cached Data projection when stack+key match). |
| `currentSegSourceKey(st)` | 20892 | `` `${stackProjCap}:${alex ? firstFrame+':'+alexProjChannel : 'all'}` ``. Cache key for the Data projection. |
| `currentWatershedSourceKey(st)` | 20895 | `segSourceImage || currentSegSourceKey(st)`; compared by identity/string in the stale-checks of `runAutoSegmentation`. |
| `setSegmentationDefaults(img,key)` | 20896 | Once per key (`segDefaultsFor`): writes `segHMin` = 5 % of (hi-lo), `segThreshold` = lo, `segPeakFlooding`=100, `segInvert`=false. Watershed-specific; a model method should not call it. |
| `ensureSegSource(st)` | 20908 | Computes/caches the Data projection (`computeStackProjection`, 23019) into `segSource={stack,key,img,used,w,h}`; de-duplicates concurrent calls via `segSourceLoading`; returns null if stack/key changed meanwhile. |
| `clearSegmentationResult(restoreRaw=false)` | 20927 | Clears mask globals + overlay state; with `true` redraws raw frame. |
| `clearSegmentationForNewData()` | 20943 | `segJob++`, drops source/mask, unticks Apply, disables the 2 buttons, hides all seg rows (list of 7 ids at 20948). Called from load/rotate/crop/sim: 23411, 24660, 24692, 25308. **Any new model-specific rows must be added to this id list and to the list at 21430.** |
| `acceptSegmentation(img,w,h,source,resetAreaMax=true)` | 20952 | Single commit point: invalidates SPT/cell ids if present, `drawSegmentedImage`, CSV field update, log "Segmented image: N cell(s)", enables Show image + Show segm. `source` is a free string: `'watershed'` or `'imported'`. |
| `runAutoSegmentation(resetAreaMax=false)` | 21003 | The auto path (watershed). Captures `st=stack`, `job=++segJob`; sets `segPending`; source = `segSourceImage` else `await ensureSegSource(st)`; `await tick()`; guards (`job!==segJob || stack!==st || !applySegmentation.checked || source.key!==currentWatershedSourceKey(st)`) both BEFORE and AFTER the compute; runs `hWatershedLabels` with `paramValue(segHMin/segThreshold/segPeakFlooding/segInvert)`; `acceptSegmentation(...,'watershed', resetAreaMax || !segmentedImageLabels || segmentedImageLabels.source==='imported')`. Errors: `!!! Watershed failed: ...` ; `finally` clears `segPending` and, if not committed, `clearSegmentationResult(true)`. **Not method-dispatched: it hard-codes watershed.** |
| `drawSegmentedImage(labelArr,w,h,source)` | 21083 | Sets `segmentedImageLabels`, `segmentedImageData`, `coversField`; paints into `rawFull` via `paintSegmentedMask` (21104) / `paintSegSource` (21120, grey source blended with shuffled label colours at `segOpacity`). |
| `loadSegmentationSource(file)` | 21320 | "Load source image" handler. `++segJob`, `loadTiffFile`, requires `image.n===1`, size must equal stack, finite pixels, sets `segSourceImage`, `setSegmentationDefaults`, `runAutoSegmentation(true)` if Apply ticked. Error: `!!! Load source image failed: ...`. |
| `loadSegmentedImage(file)` | 21343 | "Load segm. image" handler: frame 0 -> `acceptSegmentation(img,w,h,'imported')`. Exposed to the terminal (shadow at 24735). |
| `showSegmentationSourceWhileHeld()` / `restoreSegmentationAfterHold()` / `updateSegOpacity()` | 21381 / 21403 / 21416 | Show-image hold, opacity slider. |
| `segmentationAlignmentNote()` | 21028 | Advisory text after accept. |

### Event wiring (`webSMLM.html:21426-21460`)
```
$('applySegmentation') 'change'   21426  show/hide rows (list at 21430), runAutoSegmentation() or segJob++/clear
for(const id of ['segMethod','segHMin','segThreshold','segPeakFlooding','segInvert'])  21436-21437
  $(id).addEventListener('change', ()=>{ if(applySegmentation.checked) runAutoSegmentation(); });
['alexEnabled','alexFirstFrame','alexProjToggleBtn'] 21438-21441  re-run only if mask is null or source==='watershed'
$('segLoadBtn')/'segSourceBtn' click -> file inputs   21442-21443
$('segSourceFile')/'segFile' change                   21444-21453
$('segOpacity') input/change                          21460-21461
```
Hard-coded `source==='watershed'` comparisons are at 21019 (`'imported'`) and 21440 (`'watershed'`): a new source tag (for example `'model'`) must be considered at both.

### Epoch / job guards
- `segJob` (module counter) is the guard for every seg async action: incremented by `runAutoSegmentation`, `loadSegmentationSource`, `loadSegmentedImage`, Apply-off, `clearSegmentationForNewData`. Each async step re-checks `job===segJob` (and `stack===st`) after every `await`.
- `_sessionEpoch`/`newEpoch()`/`staleEpoch()` (CLAUDE.md, pipeline) are NOT used by the seg code; `segJob` is its own guard.
- Interactive Track discards a result if the mask changes mid-run (CLAUDE.md spt notes).

---------------------------------------------------------------------------
## 2. `hWatershedLabels` (`webSMLM.html:20710`) - exact contract

```js
function hWatershedLabels(src,w,h,{hMin,threshold,peakFlooding,invert=false}){
  if(!Number.isSafeInteger(w)||...||src.length!==w*h) throw new Error('Watershed needs a non-empty 2D image.');
  if(!Number.isFinite(hMin)||hMin<0||!Number.isFinite(threshold)||!Number.isFinite(peakFlooding)||peakFlooding<0||peakFlooding>100) throw ...
  const n=w*h, raw=new Float32Array(n), value=new Int32Array(n);
  ...  // any non-finite pixel throws
  if(lo===hi) return new Int32Array(n);        // flat image -> all background
  for(i){ const v=Math.fround(invert ? lo+hi-Math.fround(src[i]) : src[i]);
    raw[i]=v; value[i]=Math.trunc(v); // Fiji converts to FloatType, then IntType before flooding.
  }
```
Facts:
- **Input**: any array-like of length w*h (Float32Array / Uint16Array / ...), *intensity image where cells are BRIGHT* (peaks = seeds). `invert:true` flips (`lo+hi-v`) for dark cells.
- **Output**: `Int32Array(w*h)`; **0 = background, 1..N = cell labels** (consecutive; assigned in hierarchy-node order, not raster order). Source for the labels: final loop at the end of the function (`out[p]=labels[root]` only if `leaf && root && raw[p]>=threshold && raw[p]>=peakThreshold[root]`).
- **Flooding is on `value = Math.trunc(float32(v))` (Int32)**: sub-unit dynamic range collapses. A probability or distance map in [0,1] or small floats MUST be scaled (for example x1000, or x65535) before the call, otherwise everything truncates to 0 and `lo===hi`-like behaviour/empty result follows. `hMin` is compared against integer-valued dynamics, so it is in the SAME scaled units as the scaled image. Seeds are local maxima with `value>min` (pixels at the global integer minimum are never seeds and are never flooded: `value[q]>=min` test).
- **threshold**: pixel units of the (possibly inverted) float image; a pixel is labelled only if `raw>=threshold` (and `raw>=peakThreshold[root]`), and regions whose `peak<threshold` get label 0. **hMin (seed dynamics)**: region-tree cut; a node is kept as its own cell when `criterion<=hMin` where criterion = min dynamics of its two children, i.e. maxima whose height above the saddle is <= hMin are merged into a neighbour. **peakFlooding** (0-100 %): `peakThreshold = threshold + (peak-threshold)*(1-pf/100)`; 100 = flood down to `threshold`, lower = only upper part of each cell.
- Connectivity: maxima with 8-neighbour plateau union, flooding with 4-neighbour (face) connectivity, FIFO tie-order (Fiji parity; pinned by `tests/cpu/test-watershed.mjs`).
- Cost: roughly O(n log levels) plus a `Map` of level buckets; fine for several MP.

**Feeding a distance map masked by a foreground probability**: it works as-is *if* the caller does the wrapping: (1) multiply/scale to a large integer-ish dynamic range (for example `d*1000`), (2) set pixels where `fg < tau` to a constant at/below the lowest meaningful value (for example 0 - they become `<=min` and are never seeds/flooded) or alternatively pass `threshold = scaled tau` so those pixels are excluded from the output, (3) choose `hMin` in scaled units, (4) `invert:false` (bright centres = seeds), `peakFlooding:100`. No signature change needed; a thin wrapper (say `watershedFromDistance(dist,fg,w,h,{tau,scale,hMin})`) that builds the masked scaled Float32Array is enough. Caveat: if the masked map is constant it returns all-zeros silently (check `lo===hi` yourself). The default `setSegmentationDefaults` (hMin = 5 % of range, threshold = min) is for raw brightfield and should not be applied to model outputs.

---------------------------------------------------------------------------
## 3. Imported mask, headless `segmentationFile`, `linkTracksPerCell`

| Item | Line | Notes |
|---|---|---|
| Interactive import | `loadSegmentedImage` 21343, `acceptSegmentation(...,'imported')` | Frame 0 of any TIFF/ND2/FITS. Size mismatch is only a `!!!` warning (not an error) when stack is loaded. |
| Headless | `analyze()` at 26751-26768 | `if(cfg.segmentationFile){ segStack=await loadTiffFile(cfg.segmentationFile,onLog); frame 0; size mismatch -> '!!!' warning; segCtx={labels:{arr:segImg,w,h}, areaMin:cfg.segAreaMin, areaMax:cfg.segAreaMax} }`, then `sptCore(locs,cfg.pxnm,cfg,{...},segCtx)` (sptCore at 20262). DOM-free: does NOT touch `segmentedImageLabels`. Only used when `cfg.sptTrack`. **There is no headless watershed or headless model segmentation**: headless only consumes a finished label image. |
| Terminal/file resolution | `resolveTerminalConfig` 24732 (`['file','calibrationFile','segmentationFile']` 24739), `resolveTerminalFileValue` 24720 | filename strings -> registered Files. |
| CLI | `tools/webSMLM-cli.mjs`: usage line 29, doc 128-131, `SPECIAL` set 182 (`'segmentation'`), `segPath` 210, upload via `page.setInputFiles('#segmentationFileInput', segPath)` 356-357, in-page `config.segmentationFile = document.getElementById(segFileInputId).files[0]` 383, call 436. Any other `--key value` that matches a PARAMS id is passed through generically (so `--segMethod`, `--segHMin` would parse but have no headless effect today). |
| `segIndexForLoc(L,w,h)` | 20110 | Pixel-edge frame: `floor(L.y+LOC_PX_EDGE)*w + floor(L.x+LOC_PX_EDGE)`; -1 outside. Mask pixel (x,y) covers [x,x+1)x[y,y+1) in camera pixels. Model output must be in **source-image pixel grid (same w,h as the camera/brightfield image)**. |
| `cellIdForLoc(L,segLabels)` | 20117 | `segLabels={arr,w,h}`; `Math.round(arr[i])`, >0 -> id else -1. Works with Int32Array/Float32Array/Uint16Array. |
| `linkTracksPerCell(locs,px,config,segLabels,areaMin,areaMax,onProgress)` | 20125 | Recomputes areas from `segLabels` via `computeSegmentedImageData`; locs outside any qualifying cell get `cell_id=-1, track_id=-1`; tracks each cell separately with id offset. Only needs `{arr,w,h}`. |

---------------------------------------------------------------------------
## 4. Load data dispatch and a new binary file type

Flow: `#loadBtn` click -> `#file` input (`accept=".tif,.tiff,.nd2,.fits,.fit,.csv,.smlm,.hdf5,.h5,.yaml,.yml,.json"`, line 1802) -> `$('file').addEventListener('change')` (24828) -> `loadFiles(fs)` (24781).

`loadFiles` (24781-24813) routes **by extension only**:
1. any `.json` -> `loadJsonFile` (24815) [mixing with others refused];
2. `.yaml/.yml` stripped (Picasso metadata);
3. `LOC_TABLE_RE=/\.(csv|smlm|hdf5|h5)$/i` (24579) -> `loadCsvFile`;
4. **everything else -> `loadMovieFiles(movieFiles)`** (23589) -> `loadTiffFile` (6582) or `loadTiffFilesAuto` (6790, multi-file; filters by magic bytes with `isTiffFile` 6700).

`loadTiffFile` (6582) sniffs by magic: `isNd2File` (6290), `isFitsFile` (6424), `isBigTiffFile` (6706), then UTIF (requires t256/t257). An unknown binary (for example safetensors) falls through to `loadTiff(await file.arrayBuffer(),...)` (6927), which throws `not a readable TIFF file (no valid image dimensions found ...)` (6932); `loadMovieFiles` catches it and logs `!!! Load data failed: ...`. **Worse: `loadMovieFiles` has already called `clearAnalysisOutputs(); setSimMovie(null)` and set `stackName` BEFORE decoding (23596-23597), so a misrouted model file would wipe the current analysis.** There is no drag-and-drop handler (grep found none).

`loadJsonFile` (24815) routes by `o.format`: `webSMLM-smfret-traces`, `webSMLM-settings` (or key `values`), `webSMLM-astig-calibration`, `webSMLM-groundtruth`; unknown -> `!!! Load data: ... not a JSON file webSMLM recognises`.

Safetensors routing: a `.safetensors` extension (or the header sniff: bytes 8..9 are `{` and u64 LE header length < file size) must be intercepted in `loadFiles` BEFORE the `movieFiles` fallthrough (insert next to the `isJson` branch, 24786-24792). Mixed selection should be refused the same way as the JSON case. Also add the extension to the `#file` `accept` (1802). A dedicated "Load model" button with its own hidden input (like `#segFile`, 1803) is the other entry; both should call one top-level `loadSegModelFile(file)`. Terminal shadow list at 24733-24738 would need a `loadSegModelFile` shadow so logged filename strings resolve (`resolveTerminalFileValue` 24720) plus `registerTerminalFile(f)` (3576).

---------------------------------------------------------------------------
## 5. PARAMS

- Registry `const PARAMS = {` at **2778**, to the closing `};` at 3447. Entry shape: `id: {type, id (DOM id or null), label, min, max, step, default, int, [options], [blankAtDefault]}`.
- Types handled in all four switches: `number` (default), `bool`, `enum`, `text`.
  - `paramValue(id)` **3455**: bool -> `el.checked`; enum -> `el.value`; text -> `el.value`; number -> `parseFloat`, fallback default, `Math.round` if `int`. For `id:null` entries it reads `paramOverrides[id]` (3451) else default.
  - `syncParamControls()` **3505**: for each entry with a DOM id writes bool `.checked=def`, enum/text `.value=def`, number min/max/step/value. Called at 3521 (right after `$` is defined).
  - `buildConfigFromParams()` 3468; `defaultConfig()` 26438 (PARAMS defaults); `loadSettingsJson` 24062 (enum/text: `el.value=v[id]` then dispatches `change`; for `id:null`: `paramOverrides[id]=String(v[id])`); `runAutorun` 26939 (enum/text from URL string); `resolveTerminalConfig` 24732 (backfills every PARAMS id from live values - so a new PARAMS id is included in every logged/terminal `analyze()` automatically).
- **Enum option lists**: `options:[...]` in PARAMS exist for some entries (for example `detFilter` 2781, `method` 2816, `renderMode` 2875, `driftMethod` 2930) but **nothing in the code reads `spec.options`** (grep for `.options` outside the vendored pako line finds no use). The real list is the `<option>` elements in the HTML. `segMethod` has no `options` key at all. Consequence: adding `<option value="model">Learned model</option>` to `#segMethod` (2561) is what makes it selectable; setting `$('segMethod').value='model'` on an unknown value yields an empty select. Add `options:['watershed','model']` to the PARAMS entry (3029) as documentation anyway, matching the convention.
- `text` type example: `simulation_psfZernikeCustom` (raw string). A model path/name should NOT be a PARAMS entry (a File cannot be a param); keep the loaded model in a module global and let the file be a `config.*File` for headless use.
- Settings round trip: a new `segModel*` PARAMS number/bool/enum entry needs no extra wiring (Save/Load settings, terminal, autorun all iterate PARAMS).

---------------------------------------------------------------------------
## 6. Live streaming (MODULE: liveStreaming, banner 22559)

- Entry points exposed at `window.webSMLM.liveStream = {pushChunk, end, isActive}` (**26919**); `window.webSMLM = {analyze, analyzeBatch, defaultConfig}` at 26916.
- Chunk arrival: external bridge sets a file into `#liveStreamChunkInput` (1819) then calls `liveStreamPushChunk()` (22745) -> `liveStreamPushChunkFile(file)` (**22663**); or the opt-in outbound WebSocket (`liveStreamWsConnect` 22763; binary message = TIFF bytes of one chunk). First chunk arms the session via `startLiveStreamingSession()` (**22612**; state in `liveStreamState` 22570). Each chunk: `loadTiffFile(file,quietLog)` -> `runCore(cfg,chunkStack,...)` -> `liveStreamState.allLocs.push` -> `lastResult={...}` -> adaptive `rerender()`. Raw frames kept in `liveStreamState.rawFrames` (capped by `readBudget()`).
- **No brightfield / source image ever arrives in streaming.** Chunks are SMLM frames only (the file name `liveStreamChunkInput` accepts one TIFF per call). `stack` (global) is NOT set while streaming, so `ensureSegSource(stack)` / `runAutoSegmentation` have no source unless the user separately loaded one with "Load source image" (`segSourceImage`, which requires only `segSourceImage`, not `stack`; `loadSegmentationSource` itself works with `stack===null`).
- `startLiveStreamingSession` does NOT call `clearSegmentationForNewData()` (so a previously made mask/source can survive into a session); `lastResult` is replaced with `{locs: allLocs, w, h, px, mag, det}` each chunk (22685), i.e. a mask can be applied by downstream code via `segmentedImageLabels` + `cellIdForLoc`.
- Hook candidates for "a new source image arrived": (a) `loadSegmentationSource` (21320) right after `segSourceImage=...` (the only existing path for an out-of-band image); (b) a new bridge function `window.webSMLM.liveStream.pushSourceImage` next to 26919 plus its own hidden input (pattern: `#liveStreamChunkInput`, 1819, and `liveStreamPushChunk` 22745) which funnels into the same code as (a); (c) `liveStreamPushChunkFile` after the first-chunk branch (22671, `chunkCount===0`) if the source should be derived from the first frames (a Data projection of a chunk, like `ensureSegSource`). Streaming Stop (`endLiveStreamingSession`, 22830) is the place to run any final segmentation.

---------------------------------------------------------------------------
## 7. GPU engine (MODULE: gpu, banner 11686)

| Item | Line | Notes |
|---|---|---|
| `_gpuEngine`, `getGpuEngine()` | 11698-11701 | Lazy singleton; `window.getGpuEngine` (top-level function) is used by `tests/lib/launch.mjs checkGpu`. |
| `initGpuEngine()` | **11910** | `navigator.gpu.requestAdapter({powerPreference:'high-performance'})`, requestDevice with optional features `subgroups`/`timestamp-query` only. Returns `{available:false}` on any failure (logs `(WebGPU unavailable: ...)`). |
| Limits object | 11930-11943 | `engine.limits` = `maxComputeWorkgroupSizeX/Y`, `maxComputeWorkgroupsPerDimension`, `maxComputeInvocationsPerWorkgroup`, `maxComputeWorkgroupStorageSize`, `maxStorageBufferBindingSize`, `maxStorageBuffersPerShaderStage`, `maxBufferSize`, `min/maxSubgroupSize`. Also `engine.wg1D` (11951), `engine.wg2D` (11952-11956), `engine.features`, `engine.adapterInfo`. |
| Helpers on engine | 11957-12000 | `compilePipeline(key,code,entry,constants,layout)` -> `gpuCompilePipeline` (12069, caches the PROMISE per key+constants in `engine._pipelines`, evicts on failure; `buildGpuPipeline` 12084 logs WGSL warnings, `createComputePipelineAsync`, `layout||'auto'`); `mkBuf(size,usage,label)` (counts stats); `write(buf,off,data)`; `bindGroup(desc)`; `submit(cmds)` (busy accounting); `fitLayout(n)`; `passTimestamps(label)`/`resolveTimestamps(enc)`. |
| Probe | 12036-12056 | trivial "double a float" pipeline end to end with `pushErrorScope('validation')`. |
| Device loss | **12062** | `device.lost.then(info=>{log(...); engine.available=false;})` - no retry; every long GPU loop must re-check `engine.available` (examples 15593, 17099, 18786). |
| `runStage(id,ctx,cpuFn,gpuFn,gpuEligibility)` | **11758** | `ctx={useGpu,stageTimings,onLog}`. GPU chosen iff `ctx.useGpu` && `gpuFn` && (`gpuEligibility(ctx)` -> bool or `{eligible,reason}`). A throwing `gpuFn` logs `!!! GPU <label> failed (...) - falling back to CPU for this stage.` and runs `cpuFn`; timing recorded by `recordStage` (11746) into `stageTimings[id]={ms,calls,path,gpuFailed,reasons,cpuCalls,gpuCalls,fallbackCalls}`. The A/B table is `logStageTable` (11830) driven by `STAGE_META` (**11713-11731**): add `{label,lane}` for a new stage id (for example `seg: {label:'Segmentation model', lane:'worker'}`). `executionFromStages` 11733. |
| Crossover constants | 11830-11850 | `GPU_RENDER_CROSSOVER`, `GPU_FIT_CROSSOVER`, `renderGpuEligibility()`: pattern for a size-based eligibility. |
| `tuneGpuWorkgroup(engine)` | **12109** | Only tunes `engine.wg1D` using the spherical-fit kernel (budget 1500 ms); any new kernel with `override WG` just uses `engine.wg1D`. |
| `runGpuExclusive(fn)` / `withGpuErrorScopes(device,label,fn)` | **12428 / 12434** | Serialises all GPU jobs through `_gpuTaskTail`; wraps `out-of-memory` + `validation` error scopes and rethrows as `${label} failed - ...`. Every GPU public function should be `runGpuExclusive(()=>withGpuErrorScopes(engine.device,'GPU X',()=>xNow(...)))`, as `renderSuperResGpu` (12447) and `pcfoTilePointsGpu` (17023) do. |
| `gpuStorage7` | not a global: local consts at **21641** (in `runCore`) `gpuEngine.available && gpuEngine.limits.maxStorageBuffersPerShaderStage>=7`; comment at 13624. SwiftShader test config reports 10 SSBO/stage; the WebGPU spec default minimum is 8; Safari/Metal can be lower - always test `limits.maxStorageBuffersPerShaderStage` before binding many buffers. |
| Buffer-size checks | 12453 (`N*4 > engine.limits.maxStorageBufferBindingSize` -> throw to CPU fallback); 17030-17035 (`maxBytes=Math.min(maxStorageBufferBindingSize,maxBufferSize,128*1048576)` and workgroup-storage check `N*8>maxComputeWorkgroupStorageSize`); chunking by `maxStorageBufferBindingSize/16` at 12493. Default desktop limit is 128 MiB per storage binding: weights tensors bigger than this must be split across bindings or kept on the CPU path. |

### Two representative kernels (patterns to copy)
1. **Render accumulate** `WGSL_RENDER_ACCUMULATE` (12159) + `renderSuperResGpuNow` (12448): `override WG: u32 = 64u;` 1-D kernel, uniform params struct (floats), `var<storage, read>` input, atomics; `engine.compilePipeline('render-accumulate', WGSL, 'main', {WG:engine.wg1D})` (12477); upload with `engine.mkBuf` + `device.queue.writeBuffer`; bind group from `pipe.getBindGroupLayout(0)`; `dispatchWorkgroups(Math.ceil(cnt/engine.wg1D))`; chunked by `maxComputeWorkgroupsPerDimension*wg1D`; buffers tracked in a `created` set and destroyed in `finally`.
2. **PCFO FFT chain** `WGSL_PCFO_FILL/FFT/TRANSPOSE/POWER` (16943-17020) + `pcfoTilePointsGpu` (17023): multi-pass compute with `override N/LOG_N/WG/WGX/WGY`, `var<workgroup>` scratch (workgroup storage size checked), 2-D dispatch (`engine.wg2D`), ping-pong storage buffers, one encoder with several passes, `copyBufferToBuffer` to a MAP_READ staging buffer, `mapAsync`, `.slice(0)` the mapped range, `finally { created.forEach(b=>b.destroy()) }`, and a final `if(!engine.available) throw`. This is the closest template for conv/matmul layers of a segmentation network (batch of tensors ping-ponging between two buffers).
- WGSL string rules (CLAUDE.md): no backticks / `${` in comments inside template literals; WGSL strings cannot share functions; GPU results are f32 so CPU/GPU agree to ~1e-6 not bit-exact; never use `atomicCompareExchangeWeak` (Safari 27).

---------------------------------------------------------------------------
## 8. Workers (MODULE: workers, banner 11042)

| Item | Line | Notes |
|---|---|---|
| `WORKER_PRELUDE` | **11050** | Array of source lines declaring module-level state/constants the stringified functions need. |
| `workerSource()` | **11069** | Builds the body from `fn.toString()` of every detect/fit helper, then an `onmessage` dispatcher (`d.ping`, `d.ftmFrame` 11114, `d.ftmChunk` 11128, `d.gpuDetect` 11144, default frame-batch detect+fit). The `ping` self-test (11112+) exercises each function so a missing helper fails the probe. Guard at 11217-11222: collects `_xxx` identifiers in the body and throws `worker prelude is missing: ...` if not in the prelude. |
| `getPool()` | **11232** | Creates the blob URL, probes one worker with `{ping:1}` (3 s timeout), then `min(12,hardwareConcurrency)` workers (2 on memory-constrained devices); null -> callers run single-threaded. One `onmessage` per worker: never two job types on the pool at once (CLAUDE.md gotcha). |
| Render worker | `RENDER_WORKER_PRELUDE` 11284; `renderWorkerSource()` 11276; `getRenderWorker()` 11389; `dispatchRenderWorker(worker,payload,transfer)` 11381 (seq-keyed promise map; `wireRenderWorker` 11366) | **Best template for a single dedicated worker with promise-based requests.** |
| `fftWorkerSource()` | **11415** | Example of shipping a helper family: `[FFT_WORKER_STATE, _fftPrepare.toString(), ..., fft1d.toString()].join('\n')`; included wholesale by `psfWorkerSource()` (11434+) and the sim pools. |
| PSF pool | `psfWorkerSource` 11434, `getPsfWorkerPool` | no prelude; ping-less variants. |
| Sim pool | `simWorkerSource`/`SIM_WORKER_PRELUDE`/`getSimWorkerPool` (~11536-11645) | per-worker `simInit` context message + round-robin `simBatch` (see `simulateFramesParallel` 11655 for the dispatch loop with `BATCH` from `workerBatchMin/Max/Target`). |
| CellField worker | `getCellFieldWorker` / block's `workerSource()` at 4331 | a self-contained worker whose results come back as one transferred Float64Array; closest precedent for "model weights live inside the worker". |

How to add a compute function safely: (1) write it as a plain top-level function that reads no module state (or declare that state in a new prelude); (2) give it its own worker family (new `xxxWorkerSource()` + `getXxxWorker()` with ping self-test and `null` fallback to the main thread) rather than touching the detect/fit pool; (3) include helper functions explicitly by `.toString()` and add the same "missing `_name`" guard; (4) transfer typed arrays (`postMessage(msg,[buf])`) and keep weights loaded once per worker via an init message (like `simInit`); (5) no backticks in comments inside the template literal; (6) keep the CPU reference in the main file so tests can compare main-thread vs worker vs GPU.

---------------------------------------------------------------------------
## 9. Top-level function convention, terminal, command logging

- Standing rule (CLAUDE.md): every actionable control calls one plain top-level function; never real logic in the anonymous listener. For seg: `runAutoSegmentation()`, `loadSegmentationSource(f)`, `loadSegmentedImage(f)` are the existing examples; a new `loadSegModel(f)`, `segmentWithModel()` must follow.
- Terminal: `runTerminalStatement(text)` **24764** uses direct `eval()` in file scope (async IIFE), with local shadows at 24765-24771 for `analyze`, `loadFiles`, `loadCsvFile`, `loadCalibrationJson`, `loadSettingsJson`, `loadSegmentedImage` (resolving filename strings via `resolveTerminalFileValue` 24720 to registered files). New file-taking functions need a shadow line added there, else logged `loadX("name")` commands fail from a recalled line. `resolveTerminalConfig` 24732.
- `registerTerminalFile(f)` **3576** (filename -> File map, `_lastTerminalFile`); call wherever a File enters (see `segFile` handler at 21448: `registerTerminalFile(f)` BEFORE `loadSegmentedImage`; note the source-image handler at 21444 does not call it).
- `logCmd(config, jsOverride)` **3684** pushes `{type:'cmd'}` to `logHistory`; JS style prints `jsOverride` else `analyze({...})` (`jsCommandFor` 3662); CLI style always renders `cliCommandFor(config)` (3647: `node webSMLM-cli.mjs --k v`). `overrideWithFields(config, call)` **3669**: prefixes the call with `$('id').value=...;`/`.checked=...;` for every config key that is a real DOM id (non-file inputs), assignments on one line, call on the next. Examples of use: `loadMovieFiles` 23605-23606 (`logCmd(cmdCfg, overrideWithFields(cmdCfg, 'loadFiles(["name"])'))`), `loadSettingsJson` 24067 (`logCmd({file:f.name}, 'loadSettingsJson("name")')`).
- Note the seg functions currently do NOT `logCmd` anything (grep: no `logCmd` in 20900-21460). A learned-segmentation action should log e.g. `logCmd({segMethod:'model'}, overrideWithFields({segMethod:'model',...}, 'runAutoSegmentation(true)'))`.
- Log message conventions (CLAUDE.md): refused `!!! <Button>: <what's missing> - <fix>`; failed `!!! <Button> failed: <reason>`; plain info no marker; headless `throw new Error('analyze(): ...')`.

---------------------------------------------------------------------------
## 10. Docs, hints, index, version, changelog

| Item | Location | Notes |
|---|---|---|
| Authored manual | `docs/DOCUMENTATION.md` | Only source of the RTD manual. `### Single-particle tracking (spt) {#spt}` at **1969**; segmentation prose at **2099-2153** ("Apply segmentation", watershed behaviour, `config.segmentationFile` at 2153); params table `### ... {#spt-params}` at **3643**, segmentation rows at **3660-3666** (`segMethod` row at 3662 currently "Watershed"); `## 3 Parameters` 2258, `## 4 Settings JSON` 3741, `## 8 Headless API` **4140** (config keys incl. `segmentationFile`, line ~358 mention), controls->terminal table row for `Load segm. image` at **448**; `## 9 References` 4883 (add model citation); `## 10 Changelog` 4958. |
| Hint markers | `<!-- HINT:spt -->` ... `<!-- /HINT:spt -->` at `docs/DOCUMENTATION.md:3678-3692` (raw HTML). Synced into the `.hint` div `id="hint-spt"` at `webSMLM.html:2608` by `node tools/sync_hints.mjs` (`--check` for drift). The `<span class="pill">module: spt</span>` at the top of the div is fixed markup. Paragraph order in a hint follows sidebar field order (CLAUDE.md). Never hand-edit the div. |
| `tools/sync_hints.mjs` | header 1-30 | matching by `id="hint-<name>"` / marker pair name. |
| MODULE INDEX | `webSMLM.html:85-107` | refresh from `grep -n "MODULE:"` banners with every build-letter bump (only the banner lines: 2769, 3784, 4012, 7077, 8060, 8316, 8973, 11042, 11686, 14033, 14653, 15065, 16096, 17263, 17869?, 19977, 21475, 22559, 25739, 26430 at time of reading). |
| Version pill | `webSMLM.html:1764` `<span class="pill">v0.13.5-dev · build 2026-11-01a</span>` | |
| Version log line | `webSMLM.html:25646` `` log(`webSMLM v0.13.5-dev · build 2026-11-01a — acknowledgement ...`) `` (update text every bump) | |
| `CITATION.cff` | line 12 `version: 0.13.5-dev` | changes on release only (dev marker stays). |
| CHANGELOG | `CHANGELOG.md`: a markdown table, newest first, columns `Version | Date | DOI | Summary`; one row per release, summary is a long bold headline sentence followed by details; DOI `—` for patch, `✓` for minor. The 0.13.4 row covers the watershed. A new feature gets a new top row (or extends the open 0.13.5 row if present - none exists yet, top row is 0.13.4). |
| Header banner for third-party code | `webSMLM.html` head comment (lines ~1-30) | CLAUDE.md: any inlined third-party code needs its licence in the head banner (relevant if a model architecture/weights reader borrows code). |
| In-app Quick guide / README | hand-authored, unaffected unless the guided workflow changes. |
| Other docs touched by a feature | `CLAUDE.md` (spt paragraph, gpu/workers if new kernels), `docs/REFACTOR_PLAN.md` (forward-looking only). |

---------------------------------------------------------------------------
## 11. Existing tests touching segmentation

| Test | What it covers | Launch |
|---|---|---|
| `tests/cpu/test-watershed.mjs` (61 lines) | Calls `hWatershedLabels` directly via `page.evaluate`: one-peak case, intensity-scale invariance (`low`/`high`/inverted `dark`), then pixel-parity vs golden Cas12a masks (`cas12a-segmentation` H=45, `cas12a-scrambled` H=25) using `resolveDatasetFile` (skips with a message when data absent) and `#analyzeFileInput`/`#segmentationFileInput`. | `launchPage()` |
| `tests/cpu/test-watershed-ui.mjs` (573 lines) | Full UI: generate a mask (`generated.cells`), data projection source, invert, separate source image (`segSourceImage?.name`, `areaMax===1024`), mask/source blend (`preview.mixed`), reconstruction overlay opacity, CSV-only pixel-size round trips (100 -> 119 -> 100 nm/px keeps full mask), CSV outside-field handling. Final line `Watershed UI checks passed.` | `launchPage()` |
| Registered in `tests/run-suite.mjs:51-52` as `watershed` / `watershed-ui`; `tools/package.json` `"all": "node ../tests/run-suite.mjs"`. |
| Baseline per ledger | both PASS under `xvfb-run -a` here; Cas12a data cases skipped (data absent). |

`tests/lib/launch.mjs`: `launchPage({headless=false})` - Playwright `chromium.launch({headless, channel:'chrome'})`, falling back to bundled Chromium; viewport 1600x1000 (deliberately > 860 px high so `isMemoryConstrainedDevice()` is false); opens `file://.../webSMLM.html`, waits for `window.webSMLM.analyze`; page console errors are printed. **Headed by default, so in this container use `xvfb-run -a node tests/cpu/test-watershed.mjs`** (or pass `{headless:true}`). `checkGpu(page)` calls `window.getGpuEngine()`; WebGPU in this container needs SwiftShader launch args (ledger). Tests import `playwright` through `tools/` (`createRequire` at launch.mjs:20). New tests: `tests/{cpu,gpu,io}/test-*.mjs`, reuse `tests/lib/`, `writeResults()`, add to `tests/run-suite.mjs` only if aggregate.

---------------------------------------------------------------------------
## 12. Recommended insertion points

| Piece | Where | Why |
|---|---|---|
| Model file reader (safetensors header + tensor views) | New section in **MODULE: in/out** (after `loadFitsFile`, ~6600-6700, i.e. next to `isNd2File`/`isFitsFile` sniffers) or immediately before the SPT segmentation block (just above `hWatershedLabels`, 20700) as `parseSafetensors(buf)` + `isSafetensorsFile(f)` (sniff: u64 LE header length, byte 8 === `{`) | Pure, DOM-free, testable in node-extracted form. Keep it a plain function so it can also be stringified into a worker. |
| `loadFiles` routing + `accept` | `loadFiles` (24781) new branch next to the `.json` branch; `#file` accept at 1802; optional `#segModelFile` hidden input beside 1803 | Prevents the unknown-binary fall through to `loadMovieFiles`, which would wipe analysis state before failing (23596). |
| Load model button + model status line | `details#sptBox` under `#segMethod` (2561), as direct child of `details.sim` (CLAUDE.md indent rule), shown only when `segMethod==='model'` (new row ids joined into the lists at 20948 and 21430) | Same pattern as `segSourceBtn`/`segSourceInfo`. Handler = one top-level `loadSegModel(file)` which `registerTerminalFile`s and `logCmd`s. |
| `segMethod` option | Add `<option value="model">...</option>` at 2561; add `options:['watershed','model']` to PARAMS 3029 | HTML list is authoritative; PARAMS `options` is documentation only. |
| PARAMS entries (model-specific knobs: foreground threshold, scale, hMin for the post-watershed, tile size/overlap, `useGpu` reuse) | After `segOpacity` at 3034, each with a DOM id (`segModel*`) | Auto-wired into settings JSON, terminal, autorun, `defaultConfig`. Do NOT store the model blob in PARAMS. |
| `segmentWithModel(img,w,h,opts)` | Top-level function in MODULE: spt, directly above `runAutoSegmentation` (21003) | Returns `{fg, dist}` or final `Int32Array` labels; DOM-free so headless can reuse. |
| Dispatch in `runAutoSegmentation` | Branch on `paramValue('segMethod')` at the compute step (21015): `watershed` -> `hWatershedLabels(source.img,...)`; `model` -> `await segmentWithModel(...)` then `hWatershedLabels` on the scaled, fg-masked distance map via a small wrapper; keep the pre- and post-compute `job===segJob` guards; tag `acceptSegmentation(..., 'model', ...)` and update the `'watershed'`-tag test at 21440 (ALEX re-run) and the `'imported'` test at 21019. Skip `setSegmentationDefaults` (20896/20913/21330) for the model method. | One guarded commit point; consistent stale-result handling. |
| CPU interpreter | Plain top-level functions (conv/norm/activation/upsample) near `segmentWithModel`; keep no module-level state | Enables worker stringification and deterministic reference for GPU parity tests. |
| Worker version | New dedicated worker family in MODULE: workers after `fftWorkerSource` (11415): `segWorkerSource()` / `getSegWorker()` with ping self-test and null fallback; mirror the render worker (`dispatchRenderWorker` 11379, seq promises). Weights shipped once by an init message, input tiles transferred. | One-onmessage-per-worker gotcha; must not share the detect/fit pool. |
| WGSL kernels | MODULE: gpu, after the PCFO kernels (~17020) or just before `// -- GPU render path` (12150) as `WGSL_SEG_*` consts, public entry `segmentModelGpu(engine,...)` wrapped as `runGpuExclusive(()=>withGpuErrorScopes(engine.device,'GPU segmentation',...))` | Follows PCFO/render precedents; pipelines via `engine.compilePipeline`; ping-pong buffers; check `maxStorageBufferBindingSize` and `maxStorageBuffersPerShaderStage` before binding; per-layer dispatch in one encoder. |
| Stage record | `STAGE_META` (11713): `seg: {label:'Segmentation model', lane:'worker'}`; call via `runStage('seg', ctx, cpuFn, gpuFn, eligibility)` | Gives CPU/GPU fallback, timing in the A/B table, and `!!! GPU ... failed` logging for free. |
| Headless / CLI | `analyze()` segmentation block (26751-26768): allow `cfg.segModelFile` (File) or `cfg.segmentationModel` to produce `segImg` through the same DOM-free `segmentWithModel` when no `segmentationFile`; `resolveTerminalConfig` file list (24739); CLI: add `'segModel'` to `SPECIAL` (tools/webSMLM-cli.mjs:182), a `#segModelFileInput` hidden input beside 1816, upload at ~356 and `config.segModelFile=` at ~383; documented near cli lines 128-131 | Mirrors `segmentationFile` exactly; keeps `analyze()` DOM-free (it must not touch `segmentedImageLabels`). |
| Live streaming hook | `loadSegmentationSource` (21320) tail and/or a new `window.webSMLM.liveStream.pushSourceImage` beside 26919 | Only existing path for an out-of-band image; streaming has no `stack`. |
| Terminal shadow + logging | add `loadSegModel` shadow in `runTerminalStatement` (24765-24771); `logCmd`/`overrideWithFields` in the run action | Recalled logged commands must run. |
| Tests | `tests/cpu/test-segmodel.mjs` (reader + CPU interpreter + wrapper into `hWatershedLabels`), `tests/gpu/test-segmodel-gpu.mjs` (GPU vs CPU, small-limit case), register in `tests/run-suite.mjs` (near 51-52) | Same `launchPage` pattern; `xvfb-run -a` here. |
| Docs | `docs/DOCUMENTATION.md`: spt prose 2099-2153, param rows 3660-3666 (+ new rows), `HINT:spt` 3678-3692 then `node tools/sync_hints.mjs`, §8 headless 4140, §9 references 4883; `CHANGELOG.md` top row; `CLAUDE.md` spt + gpu paragraphs; bump build letter at 1764 and 25646 and refresh MODULE INDEX 85-107 in the same commit | Required by project conventions. |

### Risks flagged for the spec writer (labelled as analysis, not speculation about code that exists)
1. `hWatershedLabels` truncates to Int32 before flooding (value = `Math.trunc`), so unscaled [0,1] maps break; scale first.
2. `loadMovieFiles` clears state before decoding; model files must be intercepted earlier.
3. `source==='watershed'` / `'imported'` string tags at 21019 and 21440 drive re-run and area-max reset behaviour.
4. PARAMS `options` is not enforced; the HTML option list is.
5. Row-id lists at 20948 and 21430 must stay in sync when adding rows (otherwise rows stay visible after unticking Apply or loading new data).
6. The mask must be on the source image's pixel grid (`segIndexForLoc`, size mismatch only warns).
7. Weights larger than the default 128 MiB storage-binding limit need splitting or a CPU path (`maxStorageBufferBindingSize`, 12453 pattern).
