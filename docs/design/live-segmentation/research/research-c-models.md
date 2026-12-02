# Research C: models, targets, synthetic data, metrics

Sources read read-only. Clones (shallow, not executed): omnipose `main` @ 3e909ad (`__version__ = "2.0.0"`, src/omnipose/__init__.py:3), DeLTA from https://gitlab.com/dunloplab/delta (note: github.com/delta-microscopy/DeLTA did not clone), SyMBac @ 5685ae7 (v0.5.2). Papers via PubMed full text (PMC9636021 Omnipose, PMC8797229 DeLTA 2.0, PMC9710168 SyMBac). www.nature.com, journals.plos.org and www.biorxiv.org do not resolve from this session (network allow-list); statements that needed them are marked UNVERIFIED. Paths below are relative to each repository's root.

## 1. Omnipose `bact_phase_omni`

### 1.1 Input preprocessing
| Item | Finding | Cite |
|---|---|---|
| Channels | Trained/evaluated with `channels=[0,0]` = convert to grayscale (mean over channels), second channel zero-padded: model has `nchan=2` | omnipose/docs/settings.rst:43; transforms/shape.py reshape(): `data.mean(axis=channel_axis)` then concat zeros |
| Normalisation | per-channel `normalize99`, then clip to [0,1]: `(Y-lo)/(hi-lo)` with lo/hi = 0.01 and 99.99 percentiles (NOT 1/99 despite stale docstring). Skipped for a channel if p99 <= p1 + 1e-3 | transforms/shape.py:121-136 (`normalize_img`); percentile values from omnipose v1.0.6 `utils.normalize99(Y, lower=0.01, upper=99.99)` (WebFetch of raw GitHub) and src/omnipose/data/norm.py:42-43 (0.01/99.99); models/eval.py:45 docstring says "1st/99th" (stale, UNVERIFIED which the 2.0 `ocdkit.array.normalize99` uses - ocdkit not readable; clone failed) |
| Invert | `invert=False` default; `--invert` flips `1-x` after normalisation | shape.py:134; cli/parser.py:31 |
| Scale convention | `rescale_factor = diam_mean / diameter` only if `diameter > 0`, else 1.0. bact/worm/plant models: `net_avg=False`; bacterial models default to NO rescaling (`--diameter 0`; CLI default 0.0). `--diameter 15` doubles the image vs 30 px reference | models/eval.py:194-195; cli/parser.py:79; docs/command.rst:46-50; docs/settings.rst:78-100 |
| Training scale | `bact_phase_omni` trained with `--diameter 0` (no rescaling), 4000 epochs, lr 0.1, RAdam, batch 16, nclasses 3. Paper: bacteria 0.5-5 um imaged at ~0.1 um/px -> cells 5-50 px across; "~100-300 px" per cell body area | docs/training.rst:200-204; PMC9636021 text. Exact median cell width of bact_phase UNVERIFIED (not in readable text); design for ~8-20 px cell width (0.065-0.1 um/px, 100x) |
| Tiles | network tile size `bsize=224` when `tile=True` (default False) | models/eval.py:11,27 |

### 1.2 Network outputs and post-processing
| Item | Finding | Cite |
|---|---|---|
| Outputs | flow field dP (2 ch, gradient of distance field, unit magnitude by eikonal), distance field `dt` at channel index `dim` (=2), optional boundary probability at index dim+1. Registry lists `bact_phase_omni` as `nclasses=3` (docs/models.rst:27) but settings.rst:16 and tests/test_inference.py:6 use `nclasses=4` -> which matches shipped weights is UNVERIFIED; `resolve_model_init_config` sets 3 automatically for named BD models | models/eval.py:386-388; models/helpers.py:70-79; models/registry.py:1-8 |
| Distance field | smooth distance transform (not plain FMM; FMM sensitive to pixelation); exact EDT used for boundaries and for niter estimate | PMC9636021 |
| Mask seed | hysteresis threshold on `dt`: low = `mask_threshold-1`, high = `mask_threshold`; default `mask_threshold=0.0`; lower -> more/larger masks, docs example uses 0.4 (`threshold=0.4` in the API snippet), CLI hint 0.3 | models/eval.py:386-388; docs/settings.rst:72-76, command.rst:~68 |
| Euler integration | on `dP/5` (network outputs are x5 scaled); `niter = int(2*(dim+1)*mean(dt[foreground]))` unless `--niter` given; "suppress" factor (+1 per step: step scaled by t/(t+1)) so pixels do not cluster into skeleton fragments; then DBSCAN-type clustering of final points (`cluster=True` for full quality) | models/eval.py:391-399; PMC9636021 (suppression factor, DBSCAN) |
| flow_threshold | default 0.4 = max mean squared error between network flow and flow recomputed from the mask; `0` disables (faster); docs say well-trained models do not need it | docs/settings.rst:50-66; scores.py:flow_error |
| Other | `min_size=15` px, `diam_threshold=12` (upscale before reconstruction when mean diameter below 12 px), `resample=True` (dynamics on resampled flows at true size), `exclude_on_edges` off | models/eval.py:202; cli/parser.py:88-98 |

### 1.3 Recommended settings, E. coli phase
`mask_threshold` 0.0 (try 0.3-0.4 if masks undersized), `flow_threshold` 0.0 (speed) or 0.4 (QC), `diameter` 0 (leave pixel size as imaged; if cells < ~8 px wide, rescale so width ~ 10-15 px: use `--diameter D --` relative to 30 ... i.e. factor 30/D, bacteria models were NOT trained rescaled, so upscaling is a heuristic), `channels=[0,0]`, `omni=True`, `cluster=True`, `resample=True`, `net_avg=False`. In the baseline, tune `mask_threshold` over {-1,0,0.3} on one validation image and report both default and tuned. SyMBac paper notes the published pretrained model produces artefacts in microfluidic trenches (PMC9710168) - relevant for baseline caveats.

### 1.4 Install and run on CPU
Python support: repo `requires-python >=3.11`; docs: "tested on Python 3.10, 3.11, 3.12; 3.12 recommended" (pyproject.toml:12; README.rst `_python_start`). Python 3.13 is NOT in the tested list -> UNVERIFIED (deps `numba>=0.61`, `edt`, `dbscan`, `mgen`, `ncolor>=1.4.3`, `ocdkit>=0.0.8` need 3.13 wheels). The sandbox has Python 3.13.18. PyPI release is 1.1.4 (2026-01-20; requires_dist includes legacy `aicsimageio`, `networkit`, `mahotas`, `colour-science`, `opencv-python-headless`; no `requires_python` set) per PyPI JSON; 2.0.0 exists only in GitHub main. Safest: use Python 3.12 in a venv (e.g. `uv venv --python 3.12`).

```sh
python3.12 -m venv ~/venvs/omni && source ~/venvs/omni/bin/activate
pip install --upgrade pip
pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu     # CPU wheels
pip install "omnipose==1.1.4"          # PyPI release (legacy); or for 2.0 dev:
# pip install "git+https://github.com/kevinjohncutler/omnipose.git@3e909ad"   # needs ocdkit from PyPI
# CLI (absolute path required; omit --use_gpu for CPU)
omnipose --dir /abs/path/tiffs --pretrained_model bact_phase_omni --nclasses 3 --nchan 2 \
  --diameter 0 --mask_threshold 0.0 --flow_threshold 0.0 --save_tif --no_npy --in_folders
```
Python API (docs/settings.rst:10-26):
```python
from omnipose import models; import tifffile, glob
m = models.OmniModel(gpu=False, model_type='bact_phase_omni', nclasses=3, nchan=2, dim=2)  # nclasses 3 vs 4: see 1.2
for f in sorted(glob.glob('/abs/tiffs/*.tif')):
    masks, flows, *rest = m.eval(tifffile.imread(f), diameter=None, channels=[0,0], mask_threshold=0.0,
                                 flow_threshold=0.0, omni=True, cluster=True, resample=True, net_avg=False)
```
(1.x returns `masks, flows, styles, diams`; 2.0 returns `masks, flows` - tests/test_inference.py:29. Check the installed version.) docs: `--dir` must be an absolute path (command.rst:~44). `--in_folders` writes masks to `<dir>/masks`.

Weights: downloaded on first use to `~/.cellpose/models/` (override with env `CELLPOSE_LOCAL_MODELS_PATH`) from `https://raw.githubusercontent.com/kevinjohncutler/omnipose-models/main/<name>` where name = `bact_phase_omnitorch_0` (`'%s%s_%d' % (model_type,'torch',0)`) - models/helpers.py:9-29. HEAD check: HTTP 200, 26,556,243 bytes (26.6 MB). Pre-download with curl to avoid a network call at run time.

## 2. DeLTA 2.0 segmentation U-Net
Repo: https://gitlab.com/dunloplab/delta (Keras 3; `requires-python >=3.12`, pyproject.toml:7).

| Item | Finding | Cite |
|---|---|---|
| Architecture | recursive U-Net: per level conv3x3-ReLU x2 (he_normal, padding `same`) -> MaxPool 2x2 (`same`); decoder: `UpSampling2D(2x2)` (nearest) -> **Conv 2x2**+ReLU -> concat with encoder skip -> conv3x3 x2. Final `Conv2D(1, 1, linear)` -> logits. Dropout optional (0 default) | delta/model.py:195-322 (`_unet`, `unet`) |
| Levels / filters | default 5 levels, filters 64,128,256,512,1024 = **31.0 M params** (my computation); `filters=` list overrides levels | model.py:299-302 |
| Input size | seg `(256, 32, 1)` mother machine (resized), `(512, 512, 1)` 2D; images >512 are tiled/cropped | model.py:331; delta/config.py:50-60; PMC8797229 |
| Loss | pixelwise-weighted BCE on logits: `w*(relu(z)-z*y+log1p(exp(-|z|)))`, mean over channel, then `1e6 * loss / sqrt(sum(w))`; background weight==0 is replaced by the model's own `sigmoid(logit)` (hard-negative emphasis). Adam lr 1e-4; seg trained 600 epochs x 300 steps, batch 1-2 (paper) | model.py:57-91, 365-369; PMC8797229 methods |
| Weight map (2D) | `seg_weights_2D`: skeletonise eroded cells and the closed "border" region between cells; weight = 1/(dist-to-skeleton+1)^2 gradient, skeleton pixels = classweights; interior min 1/255; background 0. Original U-Net map (w0=12, sigma=2, two nearest cells) also provided and was worse for bacteria (paper) | delta/data.py:912-964 (`seg_weights`), 1083-1140 |
| Normalisation | image -> float32 in [0,1] by dividing by 2^bitdepth-1 (no percentile stretch); resized with bilinear (skimage/cv2) | delta/imgops.py:384-417, 916 |
| Augmentation | shifts, scale, rotation, flips, illumination "voodoo" (y-gradient), histogram voodoo (elastic on histogram), Gaussian noise (sigma uniform 0..max), Gaussian blur 5x5, 90deg rotations | data.py:30-110; PMC8797229 |
| Training data format | folders `img/`, `seg/` (binary masks, cells may touch -> weights make the gap), `wei/` precomputed weight maps | data.py:967+ (`make_weights`) |
| Post-processing | `logits > 0`, morphological opening (square 5), min_area 20 px, connected components = instances | pipeline.py:1207; imgops.py postprocess; config.py:min_area |

Borrow for <= 2 M param net (ops only conv3x3/1x1+bias, ReLU, sigmoid, maxpool, upsample, concat):
- Replace DeLTA's Conv2x2-after-upsample with nearest upsample + conv3x3 (or just concat; conv2x2 is outside the op list).
- Filters `[16,32,64,128,256]` = 1.94 M params (DeLTA block structure, my count); `[16,32,64,128,192]` = 1.58 M; `[24,48,96,192]` = 1.08 M; `[16,32,64,128]` = 0.48 M. Receptive field of 5 levels with two 3x3 per level is ~140 px, ample for cells 8-20 px wide; 4 levels (~70 px) is probably enough for single cells but not for halo/long filaments.
- Two sigmoid heads (foreground, distance) via a 1x1 conv with 2 outputs; loss = weighted BCE (foreground, with DeLTA-style border/skeleton weight map or a simpler "gap between cells" up-weight) + L2/L1 or BCE on the distance target.
- Input: [0,1]-scaled or percentile-normalised (use Omnipose 0.01/99.99 so brightfield and phase share a range), plus the DeLTA-style augmentation list (illumination gradient, histogram warp, noise, blur).
- Pad to a multiple of 2^(levels-1) with reflect and crop; use `same` padding.

## 3. Distance map + watershed for touching rods
Regression target options, with references (the numerical details of the cited papers are from memory, not fetched: UNVERIFIED unless marked):
- **Deep Watershed Transform** (Bai and Urtasun, CVPR 2017, arXiv 1611.08303): regress a truncated, per-instance-normalised "energy" (distance to boundary, clipped at a level, quantised in the original) and cut it at a threshold; basins = instances.
- **Naylor et al. 2019, IEEE TMI 38(2):448, doi 10.1109/TMI.2018.2865709**: regress the per-instance EDT (normalised by the maximum within each instance to [0,1]) and use h-maxima-style marker extraction + watershed; reported as more robust than binary-mask boundary classes for touching nuclei.
- **StarDist** (Schmidt et al. MICCAI 2018; Weigert et al. WACV 2020): object probability = normalised EDT within the object, plus radial distances; the normalised-EDT target is what drives NMS ranking. Distance field in Omnipose is described as the StarDist-like "distance field" (PMC9636021 Discussion).
- **Cellpose** (Stringer 2021) regresses a diffusion flow to the median centre; **Omnipose** regresses the gradient of the (smooth) distance field and the distance itself, with the suppressed Euler integration; the Cellpose centre flow fragments elongated bacteria (PMC9636021).
Recommended for us (rods, 8-20 px wide): target `d = EDT(instance) / r_max_instance` per instance (0..1, scale-invariant so thin and wide cells share a range), optionally clip at about `min(EDT, 0.5*width)`... i.e. since a rod's ridge is already about half its width, per-instance max-normalisation gives a flat-topped ridge along the long axis; seeds then come from thresholding `d > 0.5-0.6` (shrinks touching cells apart at a septum, where d is low) with connected components (or h-maxima h~0.1) as markers, `watershed(-d, markers, mask=fg>0.5)`. Foreground channel = sigmoid mask; with touching cells, rasterise masks so neighbouring instances do not share pixels and compute EDT per instance (a separation line then gives d~0 at the contact). Add a 1-px "gap" down-weight/up-weight in the BCE as DeLTA does. In the baseline, the same watershed seeded from the app's EDT is the comparison.

## 4. SyMBac image formation (v0.5.2, GPL-2.0: re-implement, do not copy)
Paper: Hardo, Noka, Bakshi, BMC Biol 20:263 (2022), doi 10.1186/s12915-022-01453-6 (PMC9710168).

| Stage | What SyMBac does | Cite |
|---|---|---|
| 1 Growth sim | Cells = chains of pymunk rigid segments (`SEGMENT_RADIUS = cell_width*scale/2`, joints `JOINT_DISTANCE`), grow at `GROWTH_RATE=0.5*SEGMENT_RADIUS`, divide at `cell_max_length` (+Gaussian `max_length_std`, `width_std`); trench geometry confines them. Defaults: trench_width 1.3 um, cell_max_length 6.65 um (long cells; 1.65 short), cell_width 1.0 um (0.95 short), resize_amount 3 | SyMBac/simulation.py:36-49, 335-348; paper |
| 2 Rasterisation | `raster_cell(length,width,separation)`: image where each pixel = OPL (thickness) of a rod: cylinder profile `sqrt(R^2-(x-R)^2)` across the width + hemispherical caps, optional pinching at division; mask = OPL > 0. Drawn at `resize_amount` (3) x the camera pixel scale = **3x supersampling**, per-cell labels kept ("superres_mask"); final mask is a nearest-neighbour (`order=0`) 1/3 downscale. Sub-pixel position only via this supersampling | SyMBac/drawing.py:80-129; renderer.py:563-570 |
| 3 Scene OPL | media pixels `*media_multiplier` (75), cell OPL `*cell_multiplier` (1.7), device interior `*device_multiplier` (29); canvas padded by border-expansion coefficients (3) so PSF convolution has margin; halo gradient along y (`halo_top/bottom_intensity`, start/end); optional Perlin cell texture (`cell_texture_strength`, `cell_texture_scale=70`) | renderer.py:382-385, 454-470, 877-995, 579-581 |
| 4 PSF (phase contrast) | difference of two jinc (Airy) kernels: `kernel1 = 2J1(rr)/rr`, `rr = r*kaw`, `kaw = 2*NA/n*pi/lambda`; `kernel2 = 2*(R-W)^2/R^2 * J1(((R-W)^2/R^2)*rr)/rr` (phase annulus of radius R, width W); both multiplied by a 2D Gaussian apodisation `apo_sigma`; `kernel = (k1-k2)/max`, centre set to 1, sign/normalised to unit sum. Condenser (W,R,diam mm): Ph1 (0.45,3.75,24) Ph2 (0.8,5,24) Ph3 (1.0,9.5,24) Ph4 (1.5,14,24) PhF (1.5,19,25). Example: radius 50 px, lambda 0.75 um, NA 1.2, n 1.3, resize 3, 0.065 um/px, apo_sigma 10, Ph3. Fluorescence PSF = plain Airy `(2J1(rr)/rr)^2`. 3D fluo via `psfmodels` | SyMBac/PSF.py:49-65, 135-250, 280-300 |
| 5 Defocus, convolve | kernel blurred by `gaussian_filter(kernel, defocus=3.0)`; FFT convolution at 3x resolution, then `rescale(1/3, anti_aliasing=False)`; renormalise to [0,1] | renderer.py:105-134, 484-492 |
| 6 Image-adaptive matching (optional) | rotational Fourier spectrum match (`sfMatch`, pySHINE) to a real image, luminance match, `match_histograms` to the real image; random additional real images for Fourier match; parameter jitter `sample_amount` (uniform +-p) on multipliers and sigma; optional manual/optimiser tuning (`optimise_synth_image`) | renderer.py:507-526, 996-1090, 1060-1230 |
| 7 Camera | with `Camera(baseline, sensitivity, dark_noise)`: scale to real-image max, `/sensitivity` (e-/ADU), `Poisson`, `+ N(baseline, dark_noise)`; else ad-hoc `random_noise` Poisson then Gaussian `var=noise_var` (0.001); final rescale to [0,1], save 16-bit | renderer.py:528-561; PSF.py:12-45 (example baseline 100, sensitivity 2.9, dark_noise 8) |

~500-line numpy/scipy re-implementation scope (our own):
- Easy (<= 150 lines): rod geometry as capsules (two points + radius) rasterised at 3-4x supersampling into an integer label image and a thickness (OPL) image (`sqrt(r^2-d^2)` with d = distance to the capsule axis segment, which unifies cylinder and caps); random packing instead of physics: start with sedimented/placed capsules by sequential insertion with overlap rejection, or a simple grow-divide loop with pairwise push-apart relaxation (replaces pymunk); area-conserving exponential growth, division at length L ~ N(L, 0.1L).
- Easy (<= 80 lines): phase-contrast PSF from the two-jinc formula above (scipy.special.j1), Gaussian apodisation, Gaussian defocus, FFT convolution (scipy.signal.fftconvolve) at supersampled scale, then block-mean downsample for the image and mode/nearest for the label.
- Easy (<= 60 lines): camera model (shot noise on photon-scaled image, Gaussian read noise, baseline, quantisation), background gradient/halo, per-image intensity jitter, random defocus/apodisation/noise draws.
- Medium (<= 100 lines): image-adaptive matching - histogram matching (skimage.exposure.match_histograms) and a radial power-spectrum match of noise/texture to a real image; low-frequency illumination from a real-image blur. Skip Fourier phase tricks and the optimiser GUI.
- Skip: trench/microfluidic geometry, Perlin texture (use filtered Gaussian noise), colony renderer, live viewer, 3D PSFs.
Brightfield (out-of-focus) is not in SyMBac; use the same OPL model with a defocused amplitude PSF (bright/dark rim) - our design, UNVERIFIED against data.

## 5. Instance-segmentation metrics conventions
| Metric | Exact definition | Cite |
|---|---|---|
| IoU matrix | intersection over union between every (GT, pred) label pair, background removed | omnipose/src/omnipose/metrics/scores.py:83-122; cellpose metrics.py |
| Matching | one-to-one, Hungarian (`linear_sum_assignment`) on cost `-(IoU>=th) - IoU/(2*n_min)`; a matched pair is TP iff `IoU>=th` | cellpose metrics.py `_true_positive` (WebFetch of raw GitHub); same cost in scores.py:mask_ious |
| Cellpose/Omnipose AP | `fp = n_pred - tp`, `fn = n_true - tp`, **`AP = TP/(TP+FP+FN)`** (really the Jaccard-like "accuracy"; the source comments admit it is not precision). Default thresholds **[0.5, 0.75, 0.9]** per image, averaged over images | scores.py:83-122; cellpose metrics.py |
| StarDist | `matching(thresh=0.5, criterion='iou')`: precision=tp/(tp+fp), recall=tp/(tp+fn), **accuracy=tp/(tp+fp+fn)**, **F1=2tp/(2tp+fp+fn)**, panoptic_quality=sum_matched_IoU/(tp+fp/2+fn/2); `thresh` may be a sequence (the paper plots 0.1-0.9); `by_image=False` pools counts over the dataset | stardist/matching.py (WebFetch of raw GitHub) |
| Averaging convention | a "mAP over 0.5:0.05:0.95" (COCO / Kaggle DSB 2018) averages the per-threshold TP/(TP+FP+FN) over 10 thresholds; Cellpose/Omnipose papers instead plot the curve vs IoU 0.5..1.0 and quote 0.5/0.75/0.9 - report both, state which | DSB 2018 convention from memory: UNVERIFIED; Omnipose paper reports "average Jaccard index vs IoU threshold" (PMC9636021) |
| Splits / merges | NOT counted separately: one-to-one matching leaves the extra fragments as FP and the unmatched GT as FN. At IoU >= 0.5 a merge of two equal cells gives IoU <= 0.5 for both -> 2 FN + 1 FP; a split gives at most one TP (if one fragment covers > half) + FP. If we want them explicitly, compute from the IoU matrix: pred overlapping >= 2 GT with each overlap/GT >= 0.5 -> merge; GT covered by >= 2 preds -> split (our addition, state it) | stardist matching docs (WebFetch); logic is ours |
| Boundary metric | Cellpose/Omnipose `boundary_scores(masks_true, masks_pred, scales)`: outlines of both label images are dilated with a disc of radius `scale*mean_diameter(GT)` (scale e.g. 0.05-0.1), pixel-wise tp/fp/fn on outline pixels, precision, recall, F = 2PR/(P+R) | scores.py:30-52 |
| Pixel IoU / Jaccard | foreground Jaccard (DeLTA/SyMBac use it to choose the mask threshold); DeLTA also counts a cell correct if > 75 % of its pixels overlap GT | PMC9710168; PMC8797229 |
| Other | AJI (Kumar 2017): `sum_matched intersection / union(all pred, all GT)` as implemented in omnipose scores.py:54-80; edge-touching small masks removed from both GT and pred before IoU in the Omnipose paper | scores.py:54-80; PMC9636021 methods |

Proposed reporting for the baseline: per-image TP/FP/FN at IoU 0.5, 0.75, 0.9 and mAP over 0.5:0.05:0.95 (AP = TP/(TP+FP+FN)), F1@0.5, number of merges/splits (our definition), boundary F at scale 0.05 and 0.1 x mean cell width, and pixelwise foreground IoU; dataset-pooled and per-image averaged both given.

## Caveats / UNVERIFIED
- Omnipose 2.0 `ocdkit.array.normalize99` source not read (ocdkit clone failed); 0.01/99.99 percentiles are from 1.0.6 and data/norm.py.
- Whether shipped `bact_phase_omni_0` weights are 3- or 4-class; median training cell width in px.
- Python 3.13 compatibility of omnipose/ocdkit dependency wheels; 3.12 recommended by the maintainers.
- Literature in section 3 not fetched (hosts blocked); citations from memory.
