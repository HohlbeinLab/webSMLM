# Research F2: training recipes, architectures and augmentation for bacterial instance segmentation

Scope: what published bacterial/cell instance-segmentation methods actually do in training (architecture,
targets, loss, normalisation, augmentation, crops, optimiser, inference, metrics), and what that implies for
a <= 2 M-parameter plain U-Net (conv3x3/1x1+bias, ReLU, sigmoid, maxpool 2x2, upsample x2, concat; BN folded)
with a foreground head and a per-instance max-normalised EDT head, seeded watershed, trained on synthetic
(SyMBac-style) brightfield/phase images at 65-160 nm/px on one 24 GB NVIDIA GPU under Windows/PyTorch.

## 0. Sources, access and tags

How each item was checked:

- **[V-text]**: read in PMC full text through the PubMed tools (methods and results sections).
- **[V-pdf]**: read in the SyMBac PDF the owner uploaded (all 16 pages, including the reference list).
- **[V-code]**: read in source code: local read-only clones (Omnipose @3e909ad, DeLTA gitlab @04be3da =
  v3.0.0, SyMBac @5685ae7), the installed omnipose 1.1.4/cellpose_omni in a local virtualenv, or files fetched read-only on 2026-11-03 from raw.githubusercontent.com
  (nnU-Net v2 `master`, StarDist `main`, micro-sam `master`, torch-em `main`). Code is a moving target:
  what it does now can differ from the paper.
- **[S]**: from a web-search result snippet only.
- **[U]**: UNVERIFIED, from memory or from an inaccessible page. Do not quote these without checking.
- **[calc]**: my own computation (script in the session scratchpad, not in the repo).

The hosts link.springer.com, nature.com, arxiv, biorxiv full text and zenodo are blocked from this session.
The U-Net (2015), StarDist (2018), EmbedSeg and nnU-Net papers were therefore not read in full. nnU-Net and
StarDist are covered from their code.

PMC full text loses superscripts. "10^-4" can appear as "10", for example. Where an exponent was lost, the
value is taken from code or marked [U].

### Reference keys

PubMed is the source for every PMID and DOI below.

| Key | Reference | IDs | Access |
|---|---|---|---|
| UNET | Ronneberger, Fischer, Brox, MICCAI 2015 | doi:10.1007/978-3-319-24574-4_28 | [U] (not in PubMed; host blocked) |
| DELTA1 | Lugagne, Lin, Dunlop, PLoS Comput Biol 2020;16:e1007673 | PMID 32282792, doi:10.1371/journal.pcbi.1007673 | [V-text] PMC7153852 |
| DELTA2 | O'Connor et al., PLoS Comput Biol 2022;18:e1009797 | PMID 35041653, doi:10.1371/journal.pcbi.1009797 | [V-text] PMC8797229 + [V-code] |
| CP1 | Stringer et al., Nat Methods 2021;18:100-106 | PMID 33318659, doi:10.1038/s41592-020-01018-x | no PMC; recipe via CP2/CP3 + [V-code] cellpose_omni |
| CP2 | Pachitariu & Stringer, Nat Methods 2022;19:1634-1641 | PMID 36344832, doi:10.1038/s41592-022-01663-4 | [V-text] PMC9718665 |
| CP3 | Stringer & Pachitariu, Nat Methods 2025;22:592-599 | PMID 39939718, doi:10.1038/s41592-025-02595-5 | [V-text] PMC11903308 |
| CPSAM | Pachitariu, Rariden, Stringer, bioRxiv 2025 (Cellpose-SAM) | doi:10.1101/2025.04.28.651001 | abstract only (bioRxiv API) |
| OMNI | Cutler et al., Nat Methods 2022;19:1438-1448 | PMID 36253643, doi:10.1038/s41592-022-01639-4 | [V-text] PMC9636021 + [V-code] |
| SD | Schmidt, Weigert, Broaddus, Myers, MICCAI 2018 (StarDist) | doi:10.1007/978-3-030-00934-2_30 [U: DOI from memory] | [V-code] stardist `main` |
| MISIC | Panigrahi et al., eLife 2021;10:e65151 | PMID 34498586, doi:10.7554/eLife.65151 | [V-text] PMC8478410 |
| DEEPBACS | Spahn et al., Commun Biol 2022;5:688 | PMID 35810255, doi:10.1038/s42003-022-03634-z | [V-text] PMC9271087 (supplementary tables not accessible) |
| NNUNET | Isensee et al., Nat Methods 2021;18:203-211 | PMID 33288961, doi:10.1038/s41592-020-01008-z | no PMC; [V-code] nnU-Net v2 `master` |
| EMBEDSEG | Lalit, Tomancak, Jug, Med Image Anal 2022;81:102523 | PMID 35926335, doi:10.1016/j.media.2022.102523 | abstract only |
| SYMBAC | Hardo, Noka, Bakshi, BMC Biol 2022;20:263 | PMID 36447211, doi:10.1186/s12915-022-01453-6 | [V-pdf] + [V-code] |
| SCHERR20 | Scherr et al., PLoS One 2020;15:e0243219 (KIT-Sch-GE) | PMID 33290432, doi:10.1371/journal.pone.0243219 | [V-text] PMC7723299 |
| MICROBESEG | Scherr et al., PLoS One 2022;17:e0277601 | PMID 36445903, doi:10.1371/journal.pone.0277601 | [V-text] PMC9707790 |
| NAYLOR | Naylor et al., IEEE TMI 2019;38:448-459 | PMID 30716022, doi:10.1109/TMI.2018.2865709 | abstract only |
| CAICEDO | Caicedo et al., Cytometry A 2019 | PMID 31313519, doi:10.1002/cyto.a.23863 | [V-text] PMC6771982 |
| USAM | Archit et al., Nat Methods 2025;22:579-591 (micro-SAM) | PMID 39939717, doi:10.1038/s41592-024-02580-4 | [V-text] PMC11903314 + [V-code] |
| NEURIPS | Ma et al., Nat Methods 2024;21:1103-1113 (multimodality cell seg challenge) | PMID 38532015, doi:10.1038/s41592-024-02233-6 | [V-text] PMC11210294 |
| HIRLING | Hirling et al., Nat Methods 2024;21:213-216 | PMID 37500758, doi:10.1038/s41592-023-01942-8 | [V-text] PMC10864175 |
| MM3 | Thiermann et al., eLife 2024;12:RP88463 (napari-MM3) | PMID 38634855, doi:10.7554/eLife.88463 | [V-text] PMC11026091 |
| HICKL | Hickl et al., PLoS Comput Biol 2025;21:e1012874 | PMID 40184377, doi:10.1371/journal.pcbi.1012874 | [V-text] PMC11970677 |
| ZHONG | Zhong, Li, Yang, BMC Bioinformatics 2024;25:269 | PMID 39164632, doi:10.1186/s12859-024-05894-4 | [V-text] PMC11334404 |
| JELLI | Jelli et al., Mol Microbiol 2023;119:659-676 | PMID 37066636, doi:10.1111/mmi.15064 | abstract only |
| MIAO | Miao et al., bioRxiv 2026 (foundation models on live microscopy) | PMID 42079124, doi:10.64898/2026.04.18.719315 | abstract only |
| TM8 | Anselmet et al., Curr Protoc 2026;6:e70369 (TrackMate 8) | PMID 42149368, doi:10.1002/cpz1.70369 | abstract only |
| YEASTUNET | "Analysis of the performance of U-Net neural networks for the segmentation of living cells" | arXiv 2210.01538 | [S] snippet only |
| LUO16 | Luo et al., NeurIPS 2016, effective receptive field | arXiv 1701.04128 [U] | [U] |

Forward and backward citation trail actually followed:

- SyMBac's reference list ([V-pdf] p. 15-16) leads to DeLTA1 (ref 30), Omnipose (31), Cellpose (32), MiSiC
  (34), BCM3D (35), U-Net (29, Falk 2019), DistNet (11), MM3 (12) and SAM (13).
- Citers of SyMBac, Omnipose and DeLTA reached through PubMed "related" and keyword searches: MM3 (2024),
  HICKL (2025), MICROBESEG (2022), JELLI (2023), NEURIPS (2024), USAM (2025), CP3 (2025), MIAO (2026),
  TM8 (2026).
- Distance-representation lineage: SCHERR20, then MICROBESEG and the KIT-GE entry in NEURIPS; NAYLOR; SD.

---

## 1. Recipe table

The table has two halves per method so the cells stay readable. "—" means not stated in the accessible text.

### 1a. Architecture, output representation, loss, input normalisation

| Paper | Architecture (levels, base ch, params) | Output representation | Loss (incl. touching-border weighting) | Input normalisation |
|---|---|---|---|---|
| UNET [U] | 4 poolings, 64→1024 ch, 2 valid conv3x3 per level; about 31 M params (DeLTA's re-implementation count, research-c) | 2-class softmax (cell / background) | pixel-weighted CE. Weight map w = w_c + w0·exp(−(d1+d2)²/2σ²) with w0 = 10, σ ≈ 5 px, emphasising thin background gaps between touching cells [U] | — |
| DELTA1 (PMID 32282792) [V-text] | "standard U-Net … 5 contraction/up-sampling levels", like the original | binary mask (sigmoid) | pixel-wise weighted BCE with U-Net weight maps, plus weight set to **zero on the 1-px cell contour** "to relax the constraint on learning of the exact contour" | — |
| DELTA2 (PMID 35041653) [V-text]+[V-code `delta/model.py`] | 5 levels, filters 64-128-256-512-1024 (31.0 M, research-c count); nearest upsample, then **conv2x2**, then concat | binary logits; instances = connected components after opening | weighted BCE. Custom skeleton weight maps: maximum on the cell skeleton and on the skeleton of the inter-cell border, reduced near borders; background weight replaced by the model's own prediction (hard-negative emphasis); loss normalised by the weight-map sum. The original U-Net map was worse on rods (S-figure, qualitative) | image ÷ (2^bitdepth − 1) to [0,1]; no percentile stretch (research-c, [V-code] `imgops.py`) |
| CP1/CP2 (PMID 33318659, 36344832) | U-Net with 2 residual blocks of 2 conv per scale, 4 scales nbase 32-64-128-256, style vector; **6.6 M params** [calc: CPnet([2,32,64,128,256], 3 out) = 6,600,843] | cell probability + 2 flow components (diffusion towards the median "centre") | MSE on flows (×5) + BCE on cell probability (CP3 Methods [V-text]) | 1st/99th percentile → [0,1] (OMNI text [V-text]); images rescaled so the mean diameter is 30 px (CP3 [V-text]) |
| CP3 (PMID 39939718) [V-text] | same U-Net (4 down + 4 up blocks, 4 conv per block, residual). "**Increasing the width of the layers or the depth of the network did not help** (results not shown)" | restoration net in front of the Cellpose segmenter | segmentation loss + perceptual loss on the restorer | 1st/99th percentile, clipped at 0 |
| CPSAM (doi:10.1101/2025.04.28.651001) | SAM ViT backbone in the Cellpose framework (large; outside our size class) | Cellpose flows | — | — |
| OMNI (PMID 36253643) [V-text]+[V-code] | Cellpose U-Net (6.6 M) + dropout before the dense layer | flow = gradient of a **smooth** distance field (×5), distance field (background set to −5), optional boundary logits (±5) | about 9 summed terms, each rescaled by `scale_to_tenths`: weighted MSE on flows, weighted MSE on distance with w = (1+mask)/2 (bg 0.5, cell 1, "uniform weight across cell appears to be best"), derivative, SSN, affinity, Euler, boundary and divergence terms ([V-code] `core/loss.py`, `core/flows.py:437`). Paper: weighting by distance and foreground-only averaging against class imbalance (cells 1-75 % of pixels) | **0.01/99.99 percentile**, because 1/99 "badly clipped" single cells in a wide field of media |
| SD (StarDist) [V-code] | U-Net depth 3, 32 base filters, 2 conv3x3 per level, no BN, then a 128-ch conv3x3 after the U-Net (`model2d.py:211-222`) | object probability = **per-instance max-normalised EDT** (`utils.edt_prob`: EDT / max over the instance), sigmoid; plus 32 ray distances | **BCE on the soft EDT target** (`base.py` `prob_loss`); MAE on distances, masked to the foreground and weighted 0.2, bg reg 1e-4 | example notebook: `normalize(x, 1, 99.8)` per image |
| MISIC (PMID 34498586) [V-text] | U-Net, ReLU, sigmoid output (details not stated) | 2 classes: cell body + contour | — | input replaced by **shape-index maps** of the Hessian at scales [1, 1.5, 2] → 3 channels in [−1, 1], intensity-invariant; images rescaled so cell width ≈ 10 px |
| DEEPBACS (PMID 35810255) [V-text] | ZeroCostDL4Mic U-Net, CARE, pix2pix, StarDist, SplineDist, multi-label U-Net | binary, StarDist polygons, or **cytosol + 1-px boundary** (ML-U-Net, then boundary subtraction and marker watershed) | — (in the notebooks) | images 2× rescaled "without interpolation … to match the receptive field of the network"; contrast enhanced, 8-bit |
| NNUNET [V-code v2 `master`] | PlainConvUNet, 2 conv per stage, base 32, ×2 per stage capped at 512 in 2D, pooling until the feature-map edge is 4 (`default_experiment_planner.py:50-66`) | softmax classes | **Dice + CE** (weights 1/1), deep supervision weights 1/2^i (`nnUNetTrainer.py:476-489`) | per-image z-score for non-CT (`ZScoreNormalization`) |
| EMBEDSEG (PMID 35926335) | abstract: spatial-embedding instance segmentation, 4 2D and 7 3D datasets; architecture [U] | embeddings + seed map [U] | [U] | [U] |
| SCHERR20 (PMID 33290432) [V-text] | U-Net, 1 encoder + **2 decoders**, stride-2 conv3x3 instead of max-pool, BN, 64→1024 maps, linear outputs | **cell distance** (per-cell EDT normalised to [0,1], neighbours treated as background) + **neighbour distance** (inverse normalised distance to the nearest other cell, grey-closed, cubed) | PyTorch **SmoothL1** on both outputs, summed | min-max to [−1, 1] |
| MICROBESEG (PMID 36445903) [V-text] | U-Net, 34 M (1 decoder) / 46 M (2 decoders), "automatically reduced to a minimum of 2 million and 3 million" when memory is short | boundary 3-class, or the Scherr distance pair | boundary: CE + channel-wise Dice; distance: smooth L1 | — |
| SYMBAC (PMID 36447211) [V-pdf] | trains DeLTA (U-Net) and Omnipose unchanged | DeLTA binary (masks made non-touching, weight maps); Omnipose (touching masks allowed) | as DeLTA / Omnipose | as the trained tool |
| USAM (PMID 39939717) [V-text]+[V-code] | SAM ViT-B encoder + UNETR conv decoder | foreground + **per-object normalised centre distance + boundary distance** | torch-em `DiceBasedDistanceLoss(mask_distances_in_bg=True)` (`micro_sam/training/training.py:322`): Dice on all three channels, distances masked in the background | — |
| NEURIPS winner MEDIAR [V-text] | SegFormer encoder + MA-Net decoder (transformer) | cell probability + 2 Cellpose-style gradient flows | BCE + MSE | 3-channel input; top teams scaled intensities to [0, 255] |
| HICKL (PMID 40184377) [V-text] | Omnipose (dev version 2024-04-30) | Omnipose | Omnipose | — |
| MM3 (PMID 38634855) [V-text] | U-Net, 5 levels, dropout 50 % | binary | BCE with pixel-wise border weights (U-Net/DeLTA style) | — |
| CAICEDO (PMID 31313519) [V-text] | U-Net, 8 conv + 3 max-pool per side, BN added | 3-class: background / interior / boundary | weighted CE with **10× weight on the boundary class** | — |

### 1b. Augmentation, crop/batch, optimiser/schedule, inference, reported bacterial metrics

| Paper | Augmentation (every transform, with ranges/probabilities) | Patch / batch | Optimiser, LR, schedule, length | Inference (tiling, TTA) | Reported metrics on bacteria |
|---|---|---|---|---|---|
| UNET [U] | shifts, rotations, grey-value variation, **elastic deformation**: random displacements on a coarse 3×3 grid, σ = 10 px, bicubic interpolation; dropout at the end of the contracting path [U] | large tiles, batch 1 [U] | SGD, momentum 0.99 [U] | overlap-tile with mirror extrapolation [U] | n/a |
| DELTA1 [V-text] | random shifting, scaling, rotation, flipping, elastic deformation, plus 2 contrast ops (histogram and illumination "voodoo") | mother-machine chamber crops; batch 10 | Adam, lr "10" (exponent lost; 1e-4 in code, [V-code] `cli.py`); 400 epochs × 250 steps | per chamber | seg error **0.06 % (2/3,422)**; leave-one-dataset-out on BACMMAN **0.22 % (4/1,785)**, Molyso **0.21 % (4/1,874)**; match = ≥ 90 % surface overlap |
| DELTA2 [V-text]+[V-code `scripts/train_seg.py`, `data.py`] | rotation U(−2°, +2°); zoom = 1 + Exp(mean 0.15/3) (code; the docstring says "clipped at +zoom", the code does not clip); h- and v-flip each p = 0.5; no 90° rotations; illumination voodoo (5-point PCHIP curve with values U(0.1, 0.9) along y); Gaussian noise σ = 0.03 (code adds fixed σ, the docstring says uniform 0..σ); Gaussian blur 5×5, σ = 1. Histogram voodoo (3 PCHIP control points U(0.1, 0.9)) is used for the ROI/tracking models; elastic (σ 10, 5 points) is optional | 2D: 512×512 (images > 512 cropped/tiled); batch 1 (paper), 2 (S-figure) | Adam 1e-4; **600 epochs × 300 steps**; early stop patience 50 on loss | logits > 0, opening (5×5), min area 20 px, CCs (research-c) | seg error "**0.01 %**" on **3,286** cells (printed value; one error would already be 0.03 %, so this is likely rounding or a typo). Criterion: > ¾ of pixels overlap; a merge counts 2 errors, a split 1; ±3 frames tolerance at division. Pixel 0.129 µm/px (1-100 px = 0.129-12.9 µm). 307 training examples from 60 movies. **A U-Net without the bottom two levels "runs twice as fast … and sacrifices very little accuracy"** (S-figure caption, no numbers) |
| CP1/CP2 [V-code `original_random_rotate_and_resize`]+[V-text CP2/CP3] | rotation U(0, 2π); h-flip p = 0.5 (flow sign fixed); scale (1 − s/2) + s·U(0,1) with s = 1 → 0.5-1.5; random 224×224 crop | 224×224; batch 8; images with < 5 ROI excluded | from scratch: **SGD, momentum 0.9, wd 1e-5, LR 0.2**, linear warm-up 0→0.2 over 10 epochs, halved every 10 epochs after epoch 400, **500 epochs**. Fine-tune (CP2): 300 epochs (offline) / 100 (human-in-the-loop), LR 0.1, wd 1e-4 | tiles 224, overlap 0.1, sigmoid taper mask (sig 7.5); optional TTA = 4 flips (`augment`, code); flow-error QC 0.4 | on Omnipose's bact_phase set only **81 % of Cellpose predictions exceed 0.8 IoU**; Cellpose cell error rate "above 15 % across all cells" (OMNI) |
| CP3 [V-text] | **degradations, each on 80 % of images**: Poisson noise (image × a gamma-distributed scale, α = 4); Gaussian blur σ ~ U(1, 10) × (diameter/30); downsampling by a random integer 2-7 (blur σ ≈ 0.4 × factor, decimate, bilinear back). Before that: resize 0.5-2×, crop 340; after: Cellpose rotation/flip/resize **0.75-1.25**, crop 224 | 224 | **AdamW**, linear warm-up 0 → 0.001 over 10 epochs, halved every 10 epochs over the last 100, 2,000 epochs. Dataset-specific/super-generalist segmenters: AdamW peak **0.005**, 2,000 / 5,000 epochs, 800 images per epoch | TTA on for comparisons; niter 2,000 for Omnipose phase images | test degradations were set to **halve AP@0.5**; generalist vs dataset-specific AP@0.5 **0.771 vs 0.786** |
| CPSAM (abstract) | robustness to "channel shuffling, cell size, shot noise, downsampling, isotropic and anisotropic blur" | — | — | — | MIAO (abstract): Cellpose-SAM "achieved strong performance on phase contrast images" |
| OMNI [V-text]+[V-code `transforms/augment.py:368-720`] (each intensity op p = 0.5) | rotation U(0, 2π); **anisotropic per-axis scale** in [1/2, 2], beta-distributed with mean 1 (scale_range 2.0 when not rescaling, as for bacteria); random pad mode (constant/nearest/mirror); blur σ ~ U(0, √2); percentile-clip jitter (lower/upper each triangular(0, 0, 0.1) %); illumination field (OpenSimplex at 2·mean diameter × triangular(1, 1, 10), or a linear ramp; floor factor triangular(0, 0, 1)^0.5); multiplicative Gaussian noise, var triangular(1e-8, 1e-8, 1e-2); **bit-depth reduction** (bit shift, ≥ 3 bits kept); border darkening ×U(0, 1); salt & pepper on 0.1 % of pixels; **gamma always**, triangular(0.75, 1, 2.5) in code (the paper says γ ∈ [0.5, 1.25]); flips per axis p = 0.5; crops re-drawn until foreground is present | tyx **224×224** (divisible by 8; docs: about half the image size, "larger tyx will just slow down training and possibly hurt generalizability"); batch 16 | **RAdam**, betas (0.99, 0.999), **LR 0.1 constant**, wd 1e-5, **4,000 epochs** (`docs/training.rst`: `--n_epochs 4000 --learning_rate 0.1 --diameter 0 --batch_size 16 --RAdam --nclasses 3`) | tiles optional (bsize 224); Euler integration + clustering; mask_threshold 0, flow_threshold 0.4 | error rate ≤ 5 % up to the 90th percentile of cell area (Cellpose > 15 %); JI vs IoU curves (figures); cells must be ≥ 3 px wide; "mean cell diameter of 60 px or smaller are handled well" |
| SD [V-code `examples/2D/2_training.ipynb`, `model2d.py`] | random axis permutation + flips (p = 0.5 per axis); intensity x·U(0.6, 2) + U(−0.2, 0.2); additive Gaussian noise σ = 0.02·U(0, 1) | **256×256, batch 4**; 90 % foreground-centred patches | **Adam 3e-4**, ReduceLROnPlateau ×0.5, patience 40; **400 epochs × 100 steps**; example grid (2, 2), 32 rays | `n_tiles` tiling; probability/NMS thresholds tuned on validation (`optimize_thresholds`) | DEEPBACS E. coli BF: best counting, "correctly identified **87 %** of the cells", but shape accuracy falls with axial ratio |
| MISIC [V-text] | synthetic rods (width 8-10 px, 2 % overlap threshold, Gaussian-smoothed + Gaussian noise), null images; **at inference, synthetic noise must be added** to rescaled images to avoid false positives | 256×256; training set 1,260 × 256 × 256 × 3 (263 hand-annotated BF images = 34,807 cells, + 200 real nulls, + 600 synthetic, + 200 synthetic nulls) | — | rescale to cell width ≈ 10 px + noise | 0.76 on 87 BF test images ("computed with … coefficient", name lost in the PMC text); JI ≥ 0.8 up to IoU 0.5 across species. **Synthetic-only training "was less performant"** (cell-throwing generator, no cell-cell packing physics) |
| DEEPBACS [V-text] | "mostly image rotation and flipping" | — (supplementary tables) | — | — | semantic IoU > 0.75 for all networks; StarDist 87 % counting; ML-U-Net best compromise for elongated-cell morphology; S. aureus StarDist recall **100 ± 1 %** (membrane) vs **87 ± 3 %** (BF, merges of defocused cells) |
| NNUNET [V-code `nnUNetTrainer.py:805-895`] | rotation p = 0.2 (±180° in 2D when patch aspect ≤ 1.5); scaling p = 0.2, (0.7, 1.4); **no elastic** (p_elastic_deform = 0); Gaussian noise p = 0.1, variance (0, 0.1); blur p = 0.2, σ (0.5, 1.0), per channel 0.5; brightness ×(0.75, 1.25) p = 0.15; contrast (0.75, 1.25) p = 0.15; **simulate low resolution** p = 0.25, scale (0.5, 1); gamma (0.7, 1.5) p = 0.1 on the inverted image, then inverted back (this is not a contrast inversion), and p = 0.3 normal, both retaining mean/std; mirroring on all axes; 33 % foreground oversampling | patch from the median image shape and VRAM (reference 8 GB; 2D reference batch 12); batch ≥ 2 and ≤ 5 % of the dataset | **SGD Nesterov, momentum 0.99, LR 0.01, wd 3e-5, poly decay (exponent 0.9); 1,000 epochs × 250 iterations** | sliding window, step 0.5, Gaussian importance map σ = tile/8, mirroring TTA (`predict_from_raw_data.py:43-45`) | none on bacteria in the paper |
| EMBEDSEG | [U] | [U] | [U] | [U] | "match or outperform" the state of the art on 4 2D + 7 3D datasets (abstract); none on bacteria |
| SCHERR20 [V-text] | flips p = 0.75; scaling, rotation, contrast, blur, noise each p = 0.3, applied in that order | 256×256 crops; batch 8 | Adam, LR "8 × 10" (exponent lost; [U] 8e-4); ×0.25 after 12 epochs without validation improvement, floor "6 × 10" [U]; stop after 28 epochs without improvement or 200 epochs; **11 models trained per method** to judge robustness | zero-pad; post-processing: Gaussian σ = 1.5, mask threshold 0.09, seeds = smoothed cell distance − (smoothed neighbour distance)² > 0.5, seeds < 3 px removed, seeded watershed | CTC (not bacteria): best for ≥ 3 of 4 cell types; boundary pixel fraction 10.51 ‰, border 0.11 ‰, neighbour-distance (> 0.5) 1.51 ‰. **Pitfall: "cell distance predictions of the elongated cells are sometimes uncertain and below the seed threshold. This results in missing cells"** |
| MICROBESEG [V-text] | flip, rotation, scaling, contrast, blur, noise | crops 128-1024 (test 320×320); batch 4 | Ranger (default) or Adam, LR reduced on plateau; epochs set automatically; 5 models per setting, median reported | — | phase contrast 100×, 2 species (names stripped in the PMC text), test 24 images of 320², 1,889 cells. **AJI+: distance 0.657 vs boundary 0.568** (30 min of annotation), **0.673 vs 0.596** (45 min); pretrained Omnipose **0.498** (detects background structures) |
| SYMBAC [V-pdf p. 12-14]+[V-code docs] | "**we opted to disable data augmentation** … the only augmentations we allow are rotations and flipping"; instead optical parameters (defocus, apodisation, noise …) sampled **uniformly ±5 %** around the fitted values | DeLTA: 4,000 single-trench images, 400 epochs. Omnipose: 100 images of 40 trenches each, 4,000 epochs (LR 0.1, batch 16, diameter 0). 2D: 20 CellModeller runs → about 1,000 cell images, **5,000 synthetic images per model**. "Performance does not scale with the number of images … but rather by the raw cell count" | as the tools | DeLTA: threshold chosen by Jaccard on an independent **synthetic** validation set (0.6-0.99), seeds P > 0.999 + watershed. Checkpoint chosen per epoch by growth-trace identification error | identification error, Table 1: 100× NA 1.45: DeLTA-pretrained 0.93 %, DeLTA-SyMBac 1.1 %, Omnipose-SyMBac 0.25 %; 100× NA 1.49: 1.8 %, 0.47 %, 0.12 %; 60× air NA 0.95: N/A, 0.35 %, 0.28 %. Table 2 (large/small/combined training): DeLTA exp 0.10/2.4/0.14 %, stat 1.6/0.40/0.80 %, full 0.95/1.4/0.47 %; Omnipose exp 0.09/0.37/0.09 %, stat 0.89/0.12/0.20 %, full 0.45/0.25/0.12 %. Precision **40 nm length, 19 nm width**. Human annotation IoU ≈ 0.8 (exponential) / ≈ 0.7 (stationary), Fig. 1e |
| USAM [V-text] | — | — | joint interactive + automatic training; 10,000 iterations for the representation comparison | seeded watershed (skimage) | LIVECell (not bacteria): **mSA distance 0.39 vs affinities 0.36 vs boundaries 0.31**; CellViT-style distance gradients "do not work well for touching objects" |
| NEURIPS [V-text] | top teams: global intensity (scaling, noise, blur) + spatial (rotation, zoom, flip). T1: **cell-wise random intensity perturbation**, exclusion of cell-boundary pixels to separate crowded cells. T3: **Mosaic** augmentation | patch sampling | pretrain on external sets, then fine-tune | **sliding window with importance map** | F1 at IoU 0.5 with boundary cells removed: T1 median **89.7 %**; BF median 91.4 %; phase median 93.6 %; Omnipose-pretrain and -scratch far lower (quoted gaps 58.9 % and 48.7 %) |
| HICKL [V-text] | synthetic rods + Gaussian noise σ = 0.1, then **cycleGAN** translation to the real look (256 patches, batch 42), generator chosen by lowest FID every 10 epochs | 126 synthetic 512² (monolayer); 226 synthetic 256² (mixed confocal) | Omnipose SI [U] | — | 13 images, 1,533 cells: counts 99 ± 3 % of GT, TP 84 %; vs Bact_fluor_omni +11 pp TP, +16 pp PQ, +12 % mean IoU; **vs a SyMBac-trained model: equal TP/FN but many more FP (over-segmentation) for SyMBac, IoU +3 %**; BF mixed colonies 89 % / 87 % identified |
| MM3 [V-text] | magnification change, zoom, rotation, Gaussian noise, blur, DeLTA elastic + 2 contrast ops | batch 8; 90/10 split | Adam lr "10" (exponent lost), patience 50 | threshold 0.5 | **WYPIWYG**: Otsu masks 5-10 % larger than U-Net masks; Omnipose trained on either mask set reproduced the bias; binary U-Nets give smaller cells "because the model must leave a gap between cells" |
| CAICEDO [V-text] | random crops, flips, 90° rotations, illumination variation; **elastic adds "little difference"** | — | — | — | nuclei (method reference): U-Net error 8.1 % vs DeepCell 14.0 %; accuracy plateau at about 20 images (about 2,000 nuclei) |

---

## 2. Model size vs accuracy, depth vs width, receptive field

### 2.1 Evidence found (no bacteria paper ablates parameter count quantitatively)

1. **DELTA2 (PMID 35041653), S-figure.** A U-Net without the bottom two levels "runs twice as fast as the
   original network … and sacrifices very little accuracy" (agar-pad E. coli, 0.129 µm/px; no numbers in the
   text). [calc] DeLTA's block structure with 3 levels at 64-128-256 has about 2.07 M params (counted with a
   conv3x3 after upsampling; DeLTA's conv2x2 gives slightly fewer) and a theoretical RF of about 50 px. At
   0.129 µm/px a 1 µm-wide cell is about 8 px wide. This is the closest published data point to our budget:
   about 2 M params and RF ≈ 6 cell widths, with little loss on rods.
2. **CP3 (PMID 39939718).** For the Cellpose U-Net (6.6 M [calc]), "Increasing the width of the layers or the
   depth of the network did not help (results not shown)". Data is diverse, not bacteria-specific.
3. **ZHONG (PMID 39164632), fluorescence organelles, semantic segmentation.** Sim_UNet keeps 3 encoder-decoder
   levels and a quarter of the kernels. It "achieves overall the best accuracy on clean images with the
   highest mIoU at 81.84 %". Under noise, however, UNet_3 (3 levels, full width) had the worst mIoU,
   48.31 %, and both reduced U-Nets "perform poorly" under space-invariant blur. Gaussian-noise augmentation
   "significantly improves SNR robustness". Reading: **small or shallow nets fit clean in-distribution data
   well but are less robust to degradation, so they need degradation augmentation.**
4. **StarDist defaults (SD code).** Depth 3, 32 base filters, no BN (about 1.4 M by a rough count [calc,
   layout approximate]). This is the configuration DEEPBACS used for bacteria (87 % counting on E. coli BF).
5. **MICROBESEG (PMID 36445903).** The authors let their U-Nets drop to "a minimum of 2 million and 3 million"
   params when memory is short (no accuracy numbers), so they treat 2-3 M as workable.
6. **YEASTUNET [S].** A 5,137,635-param model "showed better performance" than the 31,030,723-param original
   U-Net on living yeast cells. Snippet only, unverified.
7. **OMNI (PMID 36253643).** The 6.6 M Cellpose-style net with 3 poolings handles mean cell diameters
   ≤ 60 px "well during training". The RF limit is acknowledged but unquantified.
8. **Receptive field and scale.** DEEPBACS up-scaled E. coli BF 2× "to match the receptive field". MISIC
   needs cells ≈ 10 px wide. Cellpose rescales to a 30-px diameter (CP3). CAICEDO cites DeepCell: "the size
   of the receptive field has been shown to be a key parameter". The effective RF is much smaller than the
   theoretical one, roughly Gaussian (LUO16 [U]).

### 2.2 Our candidate grid [calc]

Plain U-Net in our op set: 2 × (conv3x3 + BN-folded + ReLU) per level, maxpool; decoder: upsample ×2,
concat, 2 × conv3x3; 1×1 head with 2 outputs. "D" = number of poolings, so a D=4/base-16 net has channels
16-32-64-128-256. RF is theoretical, for nearest upsampling; bilinear adds about 1 px per level. Memory is
for saved activations per 256² training sample in fp32, roughly ÷2 under bf16 autocast.

| D | base | params | MACs / px | RF (px) | act. mem / 256² sample |
|---|---|---|---|---|---|
| 3 | 16 | 487,026 | 40.5 k | 96 | 125 MiB |
| 3 | 24 | 1,095,146 | 91.0 k | 96 | 187 MiB |
| 3 | 32 | 1,946,338 | 161.6 k | 96 | 248 MiB |
| 4 | 16 | **1,962,354** (matches the spec draft) | 53.2 k | 200 | 132 MiB |
| 4 | 16, cap 128 | 1,224,818 | 48.6 k | 200 | — |
| 4 | 24, cap 128 | 1,537,898 | 91.8 k | 200 | — |
| 4 | 32, cap 128 | 1,946,594 | 151.3 k | 200 | — |
| 4 | 24 (uncapped) | 4,414,058 (over budget) | 119.5 k | 200 | 197 MiB |
| 5 | 16 | 7,862,130 (over budget) | 65.8 k | 408 | — |

Implications:

- **At an equal ~2 M budget, D=4/base-16 costs a third of the per-pixel compute of D=3/base-32** (53 k vs
  162 k MACs/px) and has twice the RF. For live inference in the browser, D=4/base-16 is the better default
  unless D=3/32 wins clearly on accuracy. [calc]
- **Object scale at the canonical 100 nm/px.** A 1 µm-wide, 2-5 µm-long E. coli is about 10 px wide and
  20-50 px long; filaments are longer. At native 65 nm/px it would be 15 × 31-77 px; at 160 nm/px,
  6 × 12-31 px.
  - The max-normalised EDT target depends only on the local width (max EDT ≈ half-width), so it needs
    ≥ 1 cell width of context.
  - Separating end-to-end neighbours needs the septum region.
  - Telling halo/debris from cells benefits from 1-2 cell lengths.
  - Omnipose's net (my approximate RF ≈ 184 px [calc]) handles diameters ≤ 60 px, an RF/size ratio of about
    3. Applying the same ratio to 50-px rods gives ≥ 150 px, which favours D=4 (RF 200). D=3 (RF 96) is
    plausible for typical cells but marginal for long cells and filaments. This is my inference, so test it
    (ablation P2).
- **Lower bound.** The evidence (items 1, 3, 4) suggests about 0.5-2 M params is enough for clean rods. The
  risk at the low end is robustness to blur, noise and contrast, not clean accuracy (ZHONG). Include
  D=3/base-16 (0.49 M) in the grid to locate the knee.

---

## 3. Distance-map regression specifics

### 3.1 Target definitions in the literature

| Method | Target | Normalisation | Background | Cite |
|---|---|---|---|---|
| StarDist object probability | EDT to the nearest non-object pixel, per instance | **÷ max within the instance** → [0, 1] | 0 | SD code `utils.py:78-95` |
| Scherr cell distance | EDT per cell, adjacent cells treated as background | per-cell → [0, 1] | 0 | SCHERR20 (PMID 33290432) |
| Scherr neighbour distance | inverse normalised distance to the nearest other cell, grey-closed, ^3 | per cell | 0 | SCHERR20 |
| micro-SAM | centre distance + boundary distance | "normalized per object" | masked in the loss | USAM (PMID 39939717) |
| Omnipose | smooth distance field (not FMM: "FMM is sensitive to boundary pixelation", artefacts reach deep into the cell) | none (pixels); flows ×5 | **−5** | OMNI (PMID 36253643) + code |
| Naylor | regression of the distance map | [U] | [U] | NAYLOR (PMID 30716022, abstract) |
| Ours (spec draft) | per-instance max-normalised EDT | [0, 1] | 0 | research-c |

### 3.2 Loss for the distance head

- **BCE on a sigmoid with soft targets.** StarDist trains its normalised-EDT probability exactly like this
  (SD `base.py` `prob_loss` = BCE). With a sigmoid output, the BCE gradient with respect to the logit is
  (p − y), so it does not vanish at saturation; MSE on a sigmoid output is scaled by p(1 − p). This is a
  standard argument, my reasoning. The BCE minimum is not 0 for soft targets: StarDist's KLD metric
  subtracts BCE(y, y). Log that version so curves are readable.
- **SmoothL1 on linear outputs:** SCHERR20 and MICROBESEG. **MSE:** Omnipose (unnormalised field, bg −5);
  MEDIAR (BCE + MSE). **Dice on distances, masked in the background:** micro-SAM code. **MAE:** StarDist's
  ray distances.
- **No published bacteria ablation compares BCE vs L1/L2 on a normalised EDT.** Put it in the grid (P1).
  The spec draft's choice (BCE with logits, weight v = 1 on fg/gap and 0.1 elsewhere) matches StarDist's
  practice.

### 3.3 Seed extraction and watershed

| Method | Seeds | Flooding |
|---|---|---|
| SCHERR20 | Gaussian σ = 1.5 on both maps; seeds = cell − neighbour² > 0.5; mask = cell > 0.09; drop seeds < 3 px | seeded watershed |
| USAM | connected regions with centre distance < τ and boundary distance > τ. "Boundary distances prevent merging narrow adjacent objects … centre distances prevent falsely splitting non-convex objects" | heightmap = distances, mask = thresholded fg |
| SYMBAC (DeLTA) | probability > 0.999 | watershed on the optimal threshold mask |
| StarDist | NMS on probability; thresholds tuned on validation | — |
| Spec draft | h-dynamics on S·dist (`hWatershedLabels`, hMin) inside fg ≥ τ | same |

**Tune thresholds on validation, never on test.** StarDist does it with `optimize_thresholds`, SyMBac on
synthetic validation (Jaccard), Scherr fixes them a priori.

### 3.4 Known pitfalls for thin rods and touching cells

1. **Pixelation of the EDT at small widths.** A 6-px-wide rod has integer EDT values {1, 2, 3} (boundary
   pixels = 1, not 0.5), so the normalised target jumps 0 → 0.33 → 0.67 → 1. OMNI moved to a smooth distance
   because pixelation artefacts "extend deep into the cell". Mitigation for synthetic data (my design):
   - compute the target at the generator's supersampling (SyMBac renders at 3× [V-pdf p. 12]) and
     block-mean it to camera pixels; or
   - use the analytic capsule distance, t = (r − |p − axis segment|)/r, clipped at the instance boundary
     assigned by the label image.
2. **Elongated cells produce low-confidence distance maps.** SCHERR20 lost elongated muscle stem cells
   because predicted distances fell below the seed threshold. Mitigation:
   - keep fg-connected components that got no seed as their own instance;
   - use h-dynamics (spec) rather than a fixed seed threshold;
   - ablate the seed parameters.
3. **Divisions and septa.** DELTA2 reports that the network "can fluctuate in its decision to split a cell
   undergoing division" and tolerates ±3 frames; DELTA1's error figure shows a GT-vs-prediction ambiguity at
   division. In synthetic GT, the moment a cell becomes two must match what the optics can show (pinch depth
   at division). Otherwise the model learns to split invisible septa: label noise of the WYPIWYG kind
   (MM3).
4. **Representations that fail on rods.**
   - Cellpose's centre flows fragment elongated and branched cells: 2.2 % of bact_phase cells have their
     median outside the cell (OMNI).
   - StarDist's star-convex polygons lose shape accuracy as the axial ratio grows (DEEPBACS).
   - CellViT-style distance gradients fail on touching objects (USAM).
   The per-instance EDT has none of these failure modes, because it is not star-convex and not
   centre-based.
5. **Binary masks + gap weights bias size.** Binary U-Nets "leave a gap between cells" and output smaller
   cells (MM3). The distance head plus watershed lets touching masks share a boundary, as Omnipose does, and
   SyMBac had to make DeLTA's masks non-touching. Keep the foreground target as the full instance union, so
   gap pixels between touching cells are foreground when the instances touch.
6. **Crop edges.** Compute EDT targets on the full synthetic scene before cropping. Otherwise crop borders
   become false boundaries. This is my design; Omnipose re-draws crops until foreground is present but
   computes flows after the warp.

### 3.5 Representation comparison with numbers

| Comparison | Numbers | Data | Cite |
|---|---|---|---|
| distance pair vs boundary 3-class | AJI+ **0.657 vs 0.568** (30 min annotation); **0.673 vs 0.596** (45 min) | bacteria, phase, 2 species | MICROBESEG |
| distances vs affinities vs boundaries | mSA **0.39 / 0.36 / 0.31** | LIVECell | USAM |
| neighbour + cell distances vs boundary, border, adapted border, J4, Dual U-Net | best on ≥ 3 of 4 cell types; boundary pixels 10.51 ‰ vs border 0.11 ‰ of all pixels | CTC | SCHERR20 |
| Omnipose (distance + gradient flows) vs Cellpose (centre flows) | error ≤ 5 % to the 90th area percentile vs > 15 %; mask reconstruction alone improves Cellpose only "modestly" | bacteria, phase | OMNI |
| multi-head distance + fg vs detection-then-segmentation | "conclusively demonstrated to be superior" | 4 modalities | NEURIPS |
| ML-U-Net (cytosol + boundary) vs binary U-Net vs StarDist | ML-U-Net best compromise; binary nets fail in crowded regions; StarDist best counting (87 %) | E. coli BF | DEEPBACS |
| 3-class U-Net (boundary ×10) vs DeepCell | error 8.1 % vs 14.0 % | nuclei | CAICEDO |
| distance regression vs other CNN approaches | "superior performance" | H&E nuclei | NAYLOR (abstract) |

**Verdict.** For touching rods, distance-type targets beat boundary classes in every head-to-head found
(MICROBESEG on bacteria, USAM, SCHERR20). Flows (Omnipose) are state of the art for bacteria but need
iterative Euler integration and clustering, which is outside our op set and our real-time budget.
Per-instance normalisation makes the seed threshold scale-free (SD, SCHERR20, USAM).

---

## 4. Augmentation for brightfield/phase bacteria

The evidence on effect sizes is thin: no bacteria paper ablates single transforms. What exists:

- CP3: degradations that halve AP@0.5 are recovered by restoration trained on them.
- ZHONG: noise augmentation "significantly improves SNR robustness".
- CAICEDO: elastic deformation makes "little difference".
- SYMBAC: specialist vs combined size training, Table 2. For example, DeLTA trained on small cells only had
  2.4 % error on the exponential-phase (large-cell) test vs 0.14 % when trained on the combined set;
  Omnipose 0.37 % vs 0.09 %.
- MISIC: synthetic-only training less performant; test-time noise needed.
- HICKL: a SyMBac model with ±5 % parameter sampling over-segments on another lab's images.

The general lesson is that **diversity matters more than size**: CP2 found that pretraining "diversity
matters more than size".

| Transform | Ranges and probabilities in the literature | Evidence of effect | Recommendation for us |
|---|---|---|---|
| Flips / 90° rotations | everyone; Omnipose flips p = 0.5 per axis; StarDist axis permutation + flips | standard | always, exact (no interpolation) |
| Arbitrary rotation | Cellpose/Omnipose U(0, 2π); nnU-Net ±180° p = 0.2; DeLTA ±2° (mother-machine orientation) | — | do it in the generator (random cell orientations) and skip interpolated label warps (Omnipose notes interpolation artefacts in transformed fields) |
| Scale | Cellpose 0.5-1.5 (CP1) / 0.75-1.25 (CP3); Omnipose anisotropic [1/2, 2]; nnU-Net 0.7-1.4 p = 0.2; DeLTA 1 + Exp(0.05); spec draft [0.7, 1.4] | SYMBAC Table 2: mixed-size training beats specialists overall; MISIC/Cellpose need fixed object size | sample the **native pixel size log-uniform in [65, 160] nm**, render, then resample to 100 nm with the app's resampler (this also covers the next row). Add a ±15 % biological size jitter |
| Low-resolution / undersampling | nnU-Net scale (0.5, 1) p = 0.25; CP3 decimation ×2-7 (80 %) | CP3: undersampling halves AP without restoration | implied by the native-px sampling above: a 160 nm image is upsampled 1.6× at inference, so training must see that |
| Gamma | Omnipose γ [0.5, 1.25] (paper) / triangular(0.75, 1, 2.5) (code), always; nnU-Net (0.7, 1.5) p = 0.3 (+0.1 on the inverted image); spec [0.7, 1.4] p = 0.3 | Omnipose: robustness to exposure/contrast (no number) | triangular(0.67, 1, 1.5), p = 0.5 |
| Brightness / contrast | nnU-Net ×(0.75, 1.25) p = 0.15 each; StarDist ×U(0.6, 2) + U(−0.2, 0.2) | — | p = 0.3 each, before percentile normalisation (so normalisation partly undoes it, which is the point) |
| Percentile-clip jitter | Omnipose: lower/upper triangular(0, 0, 0.1) %, p = 0.5 | — | yes, cheap; it matches the deployment normaliser |
| Bit depth / quantisation | Omnipose bit shift (≥ 3 bits); spec requant8 p = 0.2 | the real Cas12a test fields are **uint8** (measured on the fields) | p = 0.3: 8-bit, and 10/12-bit at random |
| Noise | Omnipose multiplicative Gaussian var ≤ 1e-2 p = 0.5; nnU-Net var (0, 0.1) p = 0.1; DeLTA σ = 0.03; StarDist σ = 0.02·U; CP3 Poisson (gamma-scaled) 80 %; MISIC needs noise | ZHONG: noise is the largest degradation; noise augmentation fixes SNR robustness | physical **Poisson-Gaussian** in the generator (photon budget log-uniform over about 2 decades, read noise, fixed-pattern offset) + post Gaussian σ = 0.02·U, p = 0.5 |
| Blur / defocus | Omnipose σ U(0, √2) p = 0.5; nnU-Net σ (0.5, 1) p = 0.2; DeLTA 5×5 σ = 1; CP3 σ U(1, 10)·d/30 (restoration); spec σ 0-1.5 p = 0.3 | DELTA2 added blur for "occasional out of focus frame"; DEEPBACS: defocus merges BF cells at high density | **signed defocus in the BF/phase PSF in the generator** (BF contrast changes with defocus; our modelling, unverified against data) + image blur σ U(0, 1.0) px, p = 0.3 |
| Illumination gradient / shading | DeLTA illumination voodoo (5-pt PCHIP U(0.1, 0.9)); Omnipose OpenSimplex or ramp p = 0.5; SyMBac halo top/bottom gradient; spec illum p = 0.5, amp 0-0.3 | DELTA1/DELTA2 motivation: condenser misalignment | p = 0.5, low-frequency field, amplitude ≤ 30 % |
| Histogram warp | DeLTA histogram voodoo (3 PCHIP points U(0.1, 0.9)) | DELTA1: approximates illumination changes between experiments | p = 0.3 |
| Halo / phase artefacts | SyMBac models halo, shade-off, edge halo optically (Fig. 2b) | SYMBAC: realism lets synthetic-only training work | in the generator (phase PSF), not as augmentation |
| Contrast inversion | Omnipose `--invert`; MICROBESEG notes phase images inverted for Cellpose and fluorescence inverted for Omnipose "for better results" | polarity matters for pretrained models | not by default: BF/phase polarity is physical. Ablate random inversion p = 0.5 (P3, A4) |
| Elastic | U-Net [U]; DeLTA optional (σ 10, 5 points); nnU-Net off | CAICEDO: "little difference" | off |
| Cell-wise intensity randomisation | NEURIPS T1 | part of the winning recipe (not isolated) | generator: per-cell OPL/refractive-index jitter ±10-20 % |
| Mosaic / cut-mix | NEURIPS T3 | — | skip (synthetic scenes already vary density) |

---

## 5. Evaluation conventions and dataset-split hygiene

### 5.1 Metric definitions in use

- **Cellpose/Omnipose "AP"** = TP/(TP + FP + FN) per image at an IoU threshold, with one-to-one matching,
  averaged over images (CP2 Methods [V-text]; research-c code).
- **DSB / micro-SAM mSA**: the same per-threshold ratio, averaged over IoU 0.50:0.05:0.95, then per image,
  then over images (USAM [V-text]).
- **CAICEDO**: F1 averaged over IoU 0.50-0.90 in steps of 0.05, per image, then over images. Merges = one
  prediction covering > 1 GT; splits = one GT covered by > 1 prediction; both detected at IoU ≥ 0.1.
- **NEURIPS**: F1 at IoU 0.5; "cells located in the boundaries" removed. **OMNI**: small masks at image
  boundaries removed from GT and prediction before IoU; IoU/JI per image, averaged with equal weight.
- **HIRLING**: "five different definitions for the 'average precision' (AP) and six different
  interpretations for the 'mean average precision' (mAP)" (the paper's body text later swaps the counts).
  - Leaderboards change with the choice.
  - "a fixed IoU threshold of 0.9 … is, in general, not useful".
  - Aggregated vs per-image averaging changes outcomes.
  - Always state the threshold range, step and averaging.
- **Error-rate styles** (bacteria):
  - DELTA1 matches at ≥ 90 % surface overlap.
  - DELTA2 matches at > ¾ pixel overlap, counts a merge as 2 errors and a split as 1, ±3 frames.
  - OMNI: errors per cell = surplus predictions with overlap ≥ 0.75, or 1 if none.
  - SYMBAC: identification error from spurious peaks in growth traces (temporal consistency, needs a movie).
- **Shape and size bias.** SYMBAC reports length/width precision (40 nm / 19 nm). MM3 shows a systematic
  5-10 % area bias between mask-generation methods, so report mean width/length/area error vs GT alongside
  IoU.
- **Others.** Boundary F-score (Cellpose `boundary_scores`, research-c); AJI+ (MICROBESEG); PQ (HICKL,
  StarDist matching).

### 5.2 Split hygiene

- **Hold out whole sources, not frames.**
  - DELTA1 evaluated leave-one-dataset-out.
  - DELTA2 measured its error rate on a held-out movie (van Vliet colony 150310-05) from a source whose other
    movies made up 53 % of training. That is held out by movie, not by source. It also showed a > 1,000-cell
    movie "generated in a different laboratory than any of the data that was included in the training set"
    (qualitative).
  - NEURIPS drew all test images "from new biological experiments, including … unseen tissues".
  - MICROBESEG's user annotated crops "from different experimental data than the experts used".
  - DEEPBACS took frames about 10 apart and made a separate test set. Frames of one movie are correlated:
    split by movie or field.
- **Three-way split, thresholds on validation only.** CAICEDO split 50/25/25 and tuned on train/val;
  StarDist tunes thresholds on validation; SYMBAC used an independent **synthetic** validation set for both
  threshold and checkpoint choice.
  - For us: synthetic val (held-out scene seeds), and the real public sets each split by acquisition into
    **dev** (ablation choice, post-processing grid) and **test** (reported once).
  - Using the real "test" sets to choose among ablations makes them dev sets. Say so if it happens.
- **Training-set balance** (SYMBAC): "performance does not scale with the number of images of each cell type
  but rather by the raw cell count", so balance by cell count, not image count, when mixing densities and
  sizes.
- **Run-to-run variance.** SCHERR20 trained 11 models per method; MICROBESEG reports the median of 5; CP2
  averaged 5 random subsets. Differences < 0.02 AP need ≥ 3 seeds.
- **Reference masks that are algorithm output** (the Cas12a Fiji masks) measure agreement, not accuracy
  (a ruling taken during the work). MM3 shows trained models reproduce their training masks' bias.

---

## 6. Recommended recipe for our constraints

Each choice is tagged with its evidence. "(spec)" marks where it matches the current draft (§13.3/§13.10 of
docs/design/live-segmentation.md); "Δ" marks a suggested change for the spec owner to consider. This file
does not edit the spec.

**Architecture.**
- D=4, base 16: 16-32-64-128-256, 2 × conv3x3 + BN (folded) + ReLU, maxpool 2, bilinear upsample with
  align_corners=False, concat, 1×1 head → 2 logits → sigmoid. 1,962,354 params [calc], RF 200 px, 53 k
  MACs/px. (spec)
- Evidence: DELTA2 (about 2 M reduced net, little loss); compute argument §2.2; RF ≥ 3× the largest object
  (Omnipose limit, my inference).
- Fallback if accuracy is equal: D=3/base-24 (1.10 M, RF 96).

**Pixel size.**
- Canonical 100 nm/px (spec).
- Generator samples the native pixel size log-uniform in [65, 160] nm and resamples to 100 nm with the
  deployment resampler. (Δ: replaces most of the generic scale aug.) Evidence: CP3 (undersampling halves AP),
  nnU-Net low-res sim, SYMBAC mixed sizes.
- Residual geometric scale aug U(0.85, 1.18), p = 0.5. (Δ: narrower than the spec's [0.7, 1.4]; with native-px
  sampling, ±40 % double-counts scale.)

**Normalisation.**
- Per-image percentile with a clip. Spec: 1/99, clip [−1, 2].
- Δ: OMNI found 1/99 "badly clipped" single cells in wide fields and moved to 0.01/99.99. Ablate 1/99 vs
  0.1/99.9 vs 0.01/99.99 (P5). Keep the percentile-clip jitter aug in either case.

**Targets.**
- fg = union of instance masks (touching instances share a boundary, no forced gap; MM3, SYMBAC).
- dist = per-instance max-normalised EDT (SD, SCHERR20), computed at ≥ 3× supersampling or analytically from
  the capsules, then block-meaned (pitfall §3.4.1).
- Computed on the full scene before cropping.

**Loss.**
- L = BCE(fg; w) + 1.0 · BCE(dist; v) (spec; SD for the dist BCE).
- w = 1 + 10·[gap/contact pixel] (spec w_gap 10; CAICEDO ×10 boundary class; U-Net w0 = 10 [U]).
- v = 1 on fg and contact pixels, 0.1 elsewhere (spec).
- Ablate (P1): no contact weight; L1/MSE on the dist sigmoid; Dice + BCE on fg (NNUNET, USAM).

**Augmentation.**
- Physics in the generator: defocus, photon budget, read noise, halo, per-cell OPL jitter. The SyMBac-style
  ±5 % sampling is too narrow (HICKL found a SyMBac model over-segments elsewhere), so widen to broad
  "domain randomisation".
- Then, per crop:
  - flips + rot90 (always);
  - gamma triangular(0.67, 1, 1.5), p 0.5;
  - brightness ×U(0.75, 1.25) p 0.3; contrast U(0.75, 1.25) p 0.3;
  - percentile-clip jitter p 0.5;
  - illumination field p 0.5 (amplitude ≤ 0.3);
  - histogram warp p 0.3;
  - Gaussian blur σ U(0, 1) px p 0.3;
  - additive Gaussian σ = 0.02·U p 0.5;
  - requantise to 8/10/12 bit p 0.3.
- No elastic (CAICEDO). Inversion only as an ablation.
- Sources: OMNI, NNUNET, DELTA2, SD, ZHONG, CP3. Spec values are mostly consistent; Δ adds histogram warp,
  percentile jitter and multi-bit-depth requantisation.

**Crops and batch.**
- 256×256 (spec; Cellpose/Omnipose 224, StarDist/Scherr/MiSiC 256, ≥ RF/2 of context per side at D=4),
  batch 32 (spec). Activations ≈ 4.2 GB fp32 at batch 32 [calc], so 24 GB has room; 384² is an ablation.
- Sample crops so ≥ 90 % contain cells (SD `foreground_only` 0.9; Omnipose re-draws empty crops).

**Optimiser.**
- AdamW, LR 1e-3, wd 1e-4, 1,000-step linear warm-up, cosine to 1e-5, grad clip 1.0, bf16 autocast (spec).
- Evidence: CP3 used AdamW with peak 1e-3 to 5e-3 and a 10-epoch warm-up. Scherr used Adam 8e-4 [U],
  StarDist 3e-4, DeLTA 1e-4. nnU-Net uses SGD 1e-2 with poly decay.

**Length.**
- 30,000 steps × 32 = 0.96 M crops (spec).
- For scale: Cellpose from scratch ≈ 500 epochs × 540/8 ≈ 34 k steps at batch 8 [calc]; DeLTA2 180 k steps
  at batch 1-2; nnU-Net 250 k at batch ≥ 2.
- Raise to 60 k only if synthetic-val AP is still rising at 30 k.

**Checkpoint choice.**
- Evaluate every 1,000 steps on synthetic val with mSA 0.5:0.05:0.95. Choose by synthetic val (SYMBAC
  practice), confirm on real dev.

**Post-processing.**
- Grid fg threshold × hMin on synthetic val, then real dev (spec grid). Min area 0.1 µm² (spec; DeLTA uses
  20 px, Omnipose min_size 15 px).
- Optional Gaussian σ ≈ 1 px on dist before seeding (SCHERR20 uses 1.5) as an ablation.
- Keep unseeded fg components as instances (§3.4.2).

**Inference.**
- Exact-halo tiling (research-d: tiled == untiled bit-exact, halo 112/96 px for D=4). No overlap blending
  needed; NEURIPS/nnU-Net/Cellpose blend because they lack an exact halo.
- No TTA live. Flip-TTA (×4 cost; CP1 `augment`, NNUNET mirroring) as an offline-only ablation.

**Windows / throughput.**
- DataLoader uses spawn on Windows. Omnipose's code: "spawn is CUDA-safe; fork can deadlock". Use
  persistent workers.
- Better: pre-render the synthetic set (spec n_images 6,000 at 512²) to memory-mapped arrays and do the
  intensity augmentation on the GPU, as Omnipose 2.0 moved warps and intensity ops to the GPU
  (`augment.py`), so the CPU is not the bottleneck.
- Measure steps/s in a 200-step smoke run before fixing the grid.

**Training-set size.**
- SYMBAC used 5,000 synthetic images per 2D model; HICKL used 126 images of 512². The spec's 6,000 × 512²
  scenes (at about 40-150 cells each) is ample.
- Balance by cell count across size and density bins (SYMBAC).

---

## 7. Prioritised ablation grid (24 GB GPU, about 1 day)

**Cost model (estimate, to be measured).**
- D4/16 at 256², batch 32: about 3.5 GMAC forward per sample → about 21 GFLOP forward + backward per sample
  [calc]; about 0.7 TFLOP per step.
- Small-channel convs are memory-bound, so assume 20-40 ms/step → 30 k steps ≈ 10-20 min of GPU time. The
  data pipeline will probably dominate.
- Budget **~25-35 min per 30 k-step run** and **~12-18 min per 15 k-step screening run**, including eval on
  synthetic val (1,000-step interval) and real dev at the end.

**Protocol.**
- One factor at a time from the default (§6).
- Screening at 15 k steps, 1 seed. A difference counts if it is ≥ 0.02 in mSA on synthetic val **and** has
  the same sign on real dev.
- Finalists at 30 k steps, 3 seeds.

| Priority | Factor | Arms (default first) | Runs | Why (evidence) |
|---|---|---|---|---|
| P1 | Representation / loss | (a) BCE fg w_gap 10 + BCE dist; (b) w_gap 0; (c) dist MSE on sigmoid; (d) dist SmoothL1 on sigmoid; (e) fg Dice + BCE | 5 | no bacteria ablation of the EDT loss exists (§3.2); gap weighting from UNET/CAICEDO/DELTA vs instance-aware targets (MM3) |
| P2 | Architecture (≤ 2 M) | D4/16 (1.96 M); D3/16 (0.49 M); D3/24 (1.10 M); D3/32 (1.95 M); D4/24-cap128 (1.54 M); D4/32-cap128 (1.95 M) | 6 | depth vs width at fixed budget; RF 96 vs 200 (§2); DELTA2 / ZHONG / SD small-net evidence |
| P3 | Augmentation sets | A3 default (physics + flips + intensity + noise/blur + illumination/histogram + requant); A0 physics + flips only (SyMBac-style); A1 = A0 + intensity; A2 = A1 + noise/blur; A4 = A3 + random inversion; A5 = A3 + elastic | 6 | SYMBAC (no aug) vs OMNI/NNUNET/DELTA (heavy aug); ZHONG noise robustness; CAICEDO elastic null |
| P4 | Pixel-size handling | native-px sampling + resample to 100 nm (default); fixed 100 nm + geometric scale [0.7, 1.4] (spec) | 2 | CP3 undersampling; NNUNET low-res sim |
| P5 | Normalisation | 1/99 (spec); 0.01/99.99 (OMNI); 0.1/99.9 | 3 | OMNI clipping of sparse fields |
| P6 | Crop / batch at equal pixels per step | 256 × 32 (default); 128 × 128; 384 × 14 | 3 | Omnipose tyx guidance; nnU-Net "as large as possible" |
| P7 | Post-processing (inference only, no training) | fg-threshold × hMin grid; dist pre-smoothing σ ∈ {0, 1, 1.5}; flip-TTA on/off; unseeded-component rescue on/off | 0 GPU-train | SCHERR20, SD, USAM, CP1/NNUNET TTA |
| F | Finalists | top 2 configs from P1-P6 × 3 seeds × 30 k steps (+ 60 k for the winner if val still rises) | 6-7 | variance (SCHERR20 11 models; MICROBESEG median of 5) |

**Total.** About 25 screening runs × ~15 min ≈ 6-7 h, plus finalists 7 × ~30 min ≈ 3.5-4 h, plus evaluation
and post-processing grids ≈ 2 h. That makes **≈ 12-14 h**, leaving slack in a 24 h window for reruns.

If the measured step time is 2× worse than estimated:
- drop P6's 128 arm and P2's D4/24-cap128;
- run P3/P5 at 10 k steps.

**Evaluation for every run.**
- Synthetic val: mSA 0.5:0.05:0.95, AP@0.5/0.75, F1@0.5, merges/splits (CAICEDO definition), width/length
  error in nm.
- Real dev: DeepBacs E. coli BF, microbeSEG phase, and Cas12a as *agreement* only.
- Per-image averaged and pooled, with the threshold range stated (HIRLING).
- Omnipose bact_phase_omni as the offline comparator on the same dev/test split (research-c).

---

## 8. Open items and UNVERIFIED claims

- U-Net 2015 training details (w0 = 10, σ ≈ 5 px, 3×3 elastic grid σ = 10 px, momentum 0.99, batch 1):
  memory only; link.springer.com and arXiv were blocked.
- StarDist 2018 DOI and paper results: not read. The recipe is from code (main branch, 2026-11-03).
- nnU-Net: the paper's DA table was not read; values are from v2 `master` code, which may differ from the
  2021 paper.
- EmbedSeg: abstract only; its recipe is unknown here.
- Scherr 2020 LR exponent ("8 × 10") and minimum LR ("6 × 10"): lost in PMC; 8e-4 is a guess.
- MM3 and DeLTA1 LR exponents lost in PMC; DeLTA's 1e-4 is from code.
- MiSiC's 0.76 accuracy: the metric's name was lost in PMC. MiSiC optimiser and epochs: not stated in the text.
- DeepBacs supplementary tables (hyperparameters, per-network precision/recall/IoU): not accessible.
- DeepBacs E. coli BF pixel size (≈ 160 nm) is my inference from a 16 µm EMCCD pixel at 100×.
- DeLTA2's printed "0.01 %" on 3,286 cells is internally odd (see 1b).
- NEURIPS: the printed IQR for T1 (36.7-82.4 %) does not contain the median (89.7 %); quoted as printed.
- Effect sizes of individual augmentations on bacteria: none published. All augmentation probabilities in §6
  are informed choices, to be validated by P3.
- Effective receptive field (LUO16): memory only.
- Timing estimates in §7: [calc] estimates, to be replaced by a measured smoke run on the owner's GPU.
