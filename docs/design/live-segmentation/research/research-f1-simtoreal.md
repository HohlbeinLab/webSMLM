# Research F1: synthetic data and sim-to-real for bacterial segmentation (SyMBac citation graph)

Scope: how to build a generator (SyMBac-style scene + physics microscope) whose synthetic brightfield or phase-contrast
images train a compact U-Net (<= 2 M parameters; outputs: foreground map + per-instance normalised distance map; instances
by watershed) that then works on real images.

## 0. Sources and access

- **Primary SyMBac source**: the owner-supplied PDF of Hardo, Noka & Bakshi, BMC Biol 2022;20:263 (PMID 36447211,
  DOI 10.1186/s12915-022-01453-6, PMC9710168), read in full, including Methods, figure captions, Tables 1-3 and the
  47-item reference list. Facts below labelled "SyMBac" come from it unless marked otherwise. Preprint v1:
  "Accurate Segmentation of Bacterial Cells using Synthetic Training Data", bioRxiv 2021-07-21,
  DOI 10.1101/2021.07.21.453284 (bioRxiv API). Correction: PMID 40234834, DOI 10.1186/s12915-025-02208-9. It fixes the
  Fig. 4b legend, where the two traces were labelled the wrong way round. The corrected reading is that the SyMBac-trained
  DeLTA trace is the less noisy one.
- **SyMBac Additional file 1** (Sections 1-13: PSF definitions, camera model, image optimisation, and Section 8, which
  compares the camera noise model with ad hoc noise matching) was **not readable**, because bmcbiol.biomedcentral.com
  does not resolve here. Only the section titles (from the PDF) are used. Anything that depends on it is marked
  UNVERIFIED.
- **SyMBac code**: the PyPI wheel `symbac-0.5.2-py3-none-any.whl` (files.pythonhosted.org) was unpacked into the
  scratchpad and read, never executed. File:line references below point into that wheel (`SyMBac/...`). The PyPI README
  says: "**Update 2025** Please see the `SyMBac_2` repo". `SyMBac_2` was not readable (GitHub access is limited to this
  repo).
- Other papers: PubMed metadata and PMC full text, as cited. These hosts do not resolve here: pmc.ncbi.nlm.nih.gov web
  pages, biomedcentral, readthedocs, eutils (403), github (outside the allowed repo). PubMed has no "cited-by" link
  type, so the forward citations were found with PubMed text searches, the related-articles list and WebSearch. **The
  forward list is therefore incomplete**: a paper that cites SyMBac only in its reference list is invisible unless its
  full text is in PMC and mentions SyMBac by name.

## 1. Citation map

### 1a. Backward: what SyMBac cites (PDF reference numbers), filtered to what matters for us

| Ref | Paper | ID | Why it matters |
|---|---|---|---|
| [25] | Yin, Kanade, Chen. Understanding the phase contrast optics to restore artifact-free microscopy images for segmentation. Med Image Anal 2012;16:1047-62 | PMID 22386070, DOI 10.1016/j.media.2011.12.006 | The phase-contrast image model SyMBac uses. The PSF is δ minus an "obscured Airy pattern" set by the phase-ring outer radius R and width W. Halo and shade-off come from the diffracted wave leaking into the phase ring. SyMBac cites it as the phase-contrast PSF ("obscured Airy disk [25]") |
| [26] | Zhang, Zerubia, Olivo-Marin. Gaussian approximations of fluorescence microscope PSF models. Appl Opt 2007;46:1819-29 | PMID 17356626, DOI 10.1364/ao.46.001819 | PSF approximations. Key caveat: "no accurate Gaussian approximation exists for 3D WFFM PSFs", so a Gaussian is acceptable in-focus in 2D but not as a defocus model |
| [27] | Mannan & Langer. What is a good model for depth from defocus? CRV 2016, 273-280 | not in PubMed; DOI not verified | Cited with [25,26] for the PSF and defocus treatment. SyMBac code applies defocus as a Gaussian blur of the kernel (Section 2 below) |
| [41] | Aguet et al. Super-resolution orientation estimation and localization of fluorescent dipoles using 3-D steerable filters. Opt Express 2009;17:6829-48 | PMID 19365511, DOI 10.1364/oe.17.006829 | The "3D PSF model" option ("The 3D PSF is provided based on the model given by [41]") |
| [39] | van der Walt et al. scikit-image. PeerJ 2014;2:e453 | DOI 10.7717/peerj.453 (from memory; not verified here) | Cited for the camera-noise implementation (Additional file 1, Section 6) |
| [40] | Willenbockel et al. Controlling low-level image properties: the SHINE toolbox. Behav Res Methods 2010;42:671-84 | PMID 20805589, DOI 10.3758/BRM.42.3.671 | Origin of the "rotational Fourier spectrum matching" and histogram specification ("specifying the (rotational average of the) Fourier amplitude spectra ... exact histogram specification"). SyMBac ships a port (`SyMBac/pySHINE.py`) |
| [43] | Perlin. An image synthesizer. ACM SIGGRAPH Comput Graph 1985;19:287-96 | not in PubMed | Background texture of agar pads (2D extension) |
| [42] | Rudge et al. Computational modeling of synthetic microbial biofilms (CellModeller). ACS Synth Biol 2012;1:345-52 | PMID 23651288, DOI 10.1021/sb300031n | Physics back end for 2D colonies |
| [24] | Blomqvist. Pymunk 6.0.0 | software | Rigid-body physics for the mother machine |
| [29] | Falk et al. U-Net: deep learning for cell counting, detection, and morphometry. Nat Methods 2019;16:67-70 | PMID 30559429, DOI 10.1038/s41592-018-0261-2 | The U-Net family |
| [30] | Lugagne, Lin, Dunlop. DeLTA. PLoS Comput Biol 2020;16:e1007673 | PMID 32282792, DOI 10.1371/journal.pcbi.1007673 | U-Net that SyMBac retrains; source of the human/semi-automatic training set ("1% error rate") |
| [31] | Cutler et al. Omnipose (cited as a bioRxiv preprint; published Nat Methods 2022;19:1438-48) | PMID 36253643, DOI 10.1038/s41592-022-01639-4 | Second retrained network; its distance-field target is closest to ours |
| [32] | Stringer et al. Cellpose. Nat Methods 2021;18:100-6 | PMID 33318659, DOI 10.1038/s41592-020-01018-x | Omnipose's parent; residual-capacity remark (SyMBac Table 2 caption) |
| [34] | Panigrahi et al. MiSiC. eLife 2021;10:e65151 | PMID 34498586, DOI 10.7554/eLife.65151 | Prior use of "synthetic" rods mixed with real data. SyMBac: it "does not accurately reflect the optics, physics, or biology" |
| [35] | Zhang et al. BCM3D: Non-invasive single-cell morphometry in living bacterial biofilms. Nat Commun 2020;11:6151 | PMID 33262347, DOI 10.1038/s41467-020-19866-8 | Prior simulation-trained bacterial segmentation (3D fluorescence) |
| [16] | Smit et al. ColiCoords. PLoS One 2019;14:e0217524 | PMID 31216308, DOI 10.1371/journal.pone.0217524 | Cell-size estimation from masks. Note: SyMBac cites "[15, 16]" (napari, ColiCoords) for "geometric effects in the microscopic 2D projection of 3D objects". This looks like a citation-numbering slip; the physics claim itself is developed in the 2024 follow-up (1b) |
| [3], [28] | Bakshi et al. Nat Microbiol 2021;6:783-91; Ullman et al. Phil Trans R Soc B 2013;368 | DOIs in the PDF | Real test datasets (mother machine; 2D turbidostat) |
| [45], [46] | Hardo. Zenodo datasets | DOI 10.5281/zenodo.7265884, 10.5281/zenodo.6567752 (from the PDF; zenodo blocked here) | Published synthetic and real data (reproducibility) |

### 1b. Forward: works citing or using SyMBac (2023-2026) found here

| Paper | ID | Relation | Why it matters |
|---|---|---|---|
| Hardo, Li, Bakshi. Quantitative microbiology with widefield microscopy: navigating optical artefacts for accurate interpretations. npj Imaging 2024;2:26 | PMID 39234390, DOI 10.1038/s44303-024-00024-4, PMC11368818 | Bakshi lab follow-up; uses SyMBac as a "virtual microscopy platform" | Quantifies the projection and diffraction biases in boundaries; human-annotator bias; pretrained-vs-synthetic-retrained Omnipose width; light bleedthrough between neighbouring cells |
| Hickl et al. Segmentation of dense and multi-species bacterial colonies using models trained on synthetic microscopy images. PLoS Comput Biol 2025;21:e1012874 | PMID 40184377, DOI 10.1371/journal.pcbi.1012874 | Cites SyMBac and benchmarks a SyMBac-trained model; critiques the need for "explicit computational models of cell growth and of the imaging apparatus" | CycleGAN style transfer from crude shapes, with no physics, as the alternative to SyMBac |
| Abbott et al. Stress history establishes a transient tolerant state ... (Hi-DFA). Adv Sci 2026;13:e21993 | PMID 42153993, DOI 10.1002/advs.202521993, PMC13336005 | Bakshi lab production pipeline | Omnipose "initially trained on synthetic microscopy images generated by SyMBac, then fine-tuned on curated well-segmented data from applying the SyMBac trained model to experimental microscopy images" |
| Thiermann et al. Tools and methods for high-throughput single-cell imaging with the mother machine (napari-MM3). eLife 2024;12 | PMID 38634855, DOI 10.7554/eLife.88463, PMC11026091 | Recommends "generation of synthetic training data ()" (reference text stripped in PMC; SyMBac is the likely target, UNVERIFIED) | "What you put is what you get": label bias propagates into the network |
| Correction to SyMBac. BMC Biol 2025;23:99 | PMID 40234834 | erratum | Fig. 4b legend swap |
| Li & Bakshi. Quantitative single-cell imaging of efflux pump heterogeneity ... Methods Enzymol 2025;724:503-35 | PMID 41309184, DOI 10.1016/bs.mie.2025.08.029 | Bakshi lab; "novel machine-learning-based image processing pipeline" on **brightfield** mother-machine data | Use of SyMBac UNVERIFIED (no full text) |
| Wedd et al. Single-cell imaging of the lytic phage life cycle in bacteria. Cell Syst 2026 | PMID 42956749, DOI 10.1016/j.cels.2026.101763 | Bakshi lab | Segmentation method UNVERIFIED (no full text) |

Parallel work (same period, relevant, but not found to cite SyMBac):
- CellSium (Sachs et al., Bioinform Adv 2022, PMID 36699390, DOI 10.1093/bioadv/vbac053). Phase-contrast microcolony
  simulator. Its introduction says synthetic images "have not been exploited for microbial image analysis, in particular
  in the field of phase contrast microscopy", so it does not appear to know SyMBac.
- BCM3D 2.0 (Zhang/Toma et al., npj Biofilms Microbiomes 2022, PMID 36529755, DOI 10.1038/s41522-022-00362-4,
  PMC9760640). Simulation-trained; per-cell normalised distance target.
- Kruitbosch et al. (Bioinformatics 2022, PMID 34893817, DOI 10.1093/bioinformatics/btab835, PMC8825468). Fully
  synthetic brightfield yeast.

### 1c. One more hop (where it matters for the design)

- From Yin 2012 → nothing further needed: it is self-contained on phase-contrast image formation.
- Omnipose (PMID 36253643) → its targets (distance field + boundary + flow), its augmentation list, and its "IoU > 0.8 =
  indistinguishable by eye" threshold.
- Cellpose3 (PMID 39939718, DOI 10.1038/s41592-025-02595-5): degradation-based training for robustness to "noise,
  blurring or undersampling".
- Zhong et al., Benchmarking robustness of DNNs in segmentation of fluorescence microscopy images, BMC Bioinformatics
  2024;25:269 (PMID 39164632, DOI 10.1186/s12859-024-05894-4): synthetic, controlled corruptions as a robustness
  assay, confirmed on real images.
- DECODE (Speiser et al., Nat Methods 2021;18:1082-90, PMID 34480155, DOI 10.1038/s41592-021-01236-x): the
  simulation-only-training precedent in this repository's own domain (SMLM); "outperformed all other fitters on 12 out of
  12 datasets".

## 2. Evidence table

Abbreviations: GT = ground truth, TP/FP/FN = true/false positives/negatives, PQ = panoptic quality, BF = brightfield,
PC = phase contrast.

| Paper | How synthetic data were made | Realism matching | Synthetic/real mix | Architecture and size | Measured sim-to-real result | Lesson |
|---|---|---|---|---|---|---|
| **SyMBac** (PMID 36447211) | Agent-based growth (adder/sizer/timer + variability, lysis probability) in pymunk rigid-body scenes with trench geometry. Cells are 3D spherocylinders "morphed to simulate cell bending", orthographically projected to an OPL image. GT masks are saved at this stage. Rendered at "typically 3×" the real pixel size and convolved with PC PSF (obscured Airy, [25]) or fluorescence Airy, or a 3D PSF [41]. Gaussian apodisation of the PSF plus "simulated defocus". Camera shot + read noise. Device and media contribute their own OPL images. 2D variant: CellModeller, Perlin texture, extra phase objects, "a very small constant offset" added to the PSF "to modulate the amount of shade-off and halo" | Interactive, side-by-side tuning against one real image, with intensity-error and variance-error plots for cells, device and inter-cell space. Histogram matching, noise matching, rotational Fourier spectrum matching [40], manual corrections. Black-box optimisers avoided "due to the very noisy error landscape". Then parameters are "uniformly sampled ±5% around the chosen parameters" (defocus, apodisation, noise levels): "not data augmentation as it is traditionally understood". Augmentation disabled except rotations and flips | 100 % synthetic training. Real data used only as a style reference and for testing | DeLTA U-Net (size not stated in the paper) and Omnipose. DeLTA: "4000 images of single trenches, for 400 epochs". Omnipose: "100 images of 40 trenches, for 4000 epochs". 2D models: "5000 unique synthetic images" each | Identification error (spurious peaks in the growth sawtooth). Table 1: 100× oil NA 1.45 [30]: DeLTA pretrained 0.93 %, DeLTA-SyMBac 1.1 %, Omnipose-SyMBac 0.25 %. 100× oil NA 1.49 [3]: 1.8 %, 0.47 %, 0.12 %. 60× air NA 0.95: pretrained "N/A" (no masks), 0.35 %, 0.28 %. Precision "40 nm along the length and 19 nm along the width". Human-trained DeLTA shows "2.5× higher variation in cell width" (Fig. 4b caption) | Physics-plus-style-fitted synthetic data alone reaches or beats human-trained models, and enables low-NA air objectives where pretrained models fail. Size coverage matters (Table 2 below) |
| **SyMBac code v0.5.2** (PyPI wheel) | `PSF.py`: PC kernel = [2J1(rr)/rr − 2(R−W)²/R²·J1((R−W)²/R²·rr)/rr] × Gaussian apodisation, with rr = r·2π·NA/(n·λ). Sign set so the kernel sums to ±1; `+ offset`. Condenser table (W, R in mm): Ph1 (0.45, 3.75), Ph2 (0.8, 5.0), Ph3 (1.0, 9.5), Ph4 (1.5, 14.0), PhF (1.5, 19.0). Fluorescence = (2J1(rr)/rr)². 3D = `psfmodels.make_psf(model="scalar")`. `renderer.py`: defocus = `gaussian_filter(kernel, defocus)`; linear "halo" intensity ramp along the trench; camera = `poisson(img/sensitivity) + normal(baseline, dark_noise)`, else ad hoc Poisson + Gaussian(`noise_var`). `drawing.py`: per-cell Perlin "cell texture" | `match_histograms` (skimage) + SHINE `sfMatch`/`lumMatch`. New `auto_optimise.py`: Optuna TPE then CMA-ES (`seed=42`) on a composite loss over histogram EMD, radial PSD, GLCM, region contrast and moments. Matching steps are fixed off during the search "so the metrics evaluate the raw physics, not post-processing cheats"; histogram matching is switched on for generation | n/a | n/a | n/a | The later code automates what the paper did by hand, and evaluates physics before cosmetic matching. Use the same order |
| **Hardo, Li, Bakshi 2024** (PMID 39234390) | SyMBac virtual microscope. Emitters inside 3D spherocylinders. Layer-by-layer convolution with a theoretical, effective or measured PSF, rendered at 0.0038 µm/px ("263 slices" for a 1 µm wide cell). Projection and diffraction toggled independently. Camera: "baseline intensity of 100, a sensitivity of 2.9 analogue-digital units/electron, and a dark noise variance of 8" (in code, `dark_noise` is used as a standard deviation) | n/a (mechanistic study) | Omnipose retrained on 200 synthetic images (4000 epochs), tested on synthetic and real | Omnipose | Membrane-stain width (515 nm, 1.45 NA): 1 µm cell underestimated by "approximately 20%", 0.5 µm by "40%". Real assay: patch width 0.94 ± 0.066 µm; pretrained Omnipose 1.2 ± 0.10 µm; synthetic-retrained 0.94 ± 0.062 µm. Pretrained model "generates substantially larger masks for isolated cells than for cells within clusters". Light bleedthrough: isolated cell appears "only 30% as bright"; cells in a 100-cell colony "2–2.5 times brighter than isolated cells"; ">10 μm" spacing needed for "<1%" | Learning the true boundary works on real data. Biases depend on size, wavelength and neighbourhood, so they are not a constant offset |
| **Hickl et al. 2025** (PMID 40184377) | "bright rectangles with circular caps" (rods) or disks on a dark background. Alignment and clustering varied; a "maximum overlap parameter". Sizes and densities from hand-measured real cells. Gaussian noise (sd 0.1). No optics | CycleGAN on 256×256 patches, 400 epochs, discriminator learning rate adapted to its accuracy. Generator chosen by lowest FID every 10 epochs | 100 % synthetic (GAN-processed) | Omnipose. Training: 126 images 512×512 (P. aeruginosa monolayer); 226 (confocal) and 441 (BF) images 256×256 (mixtures) | Against human masks, 13 images, 1533 cells: cell count "99 ± 3%" of GT, "84%" TP. Versus Bact_fluor_omni: TP "11 percentage points higher", PQ "16 percentage points higher", mean IoU "12% higher". Versus a SyMBac-trained model: equal TP and FN, but SyMBac "produces a large number of false positives, suggesting significant oversegmentation"; mean IoU "3% higher". BF 40× mixtures: "89% and 87%" of cells identified | Style transfer can stand in for optics when the score is human masks. Risks: "hallucinated" faint cells, and the boundary follows whatever the GAN draws. The SyMBac comparison used a model "intended to be a bespoke model for a particular set of experimental and imaging conditions" (authors' caveat) |
| **Thiermann et al. 2024** (PMID 38634855) | no synthetic data; label-bias experiment | n/a | Omnipose trained separately on Otsu masks and on U-Net masks | Omnipose; MM3 U-Net "five levels" | Otsu masks are "5–10% larger"; the model trained on larger masks outputs larger masks. "10% should be taken as a conservative lower bound for uncertainty when comparing absolute spatial measurements of bacterial cell size" (pixel 0.065 µm) | Label convention becomes model output (WYPIWYG). Suggests centre-based targets + watershed/random walker |
| **Hi-DFA, Abbott et al. 2026** (PMID 42153993) | SyMBac (PC, mother-machine variant "MMX") | Not stated | Synthetic pre-training, then fine-tuning on curated outputs of the SyMBac model on real images | Omnipose | Used at 40× 0.95 NA and 20× 0.75 NA + 1.5×; ">100, 000 individual cell lineages" | Even the originating lab adds a real-data self-training step in production. Effect on boundary bias not reported |
| **CellSium** (PMID 36699390) | Agent-based; polygon cells; pymunk placement. "Halo" made by "Gaussian blurring of the image (A2–A4)"; uneven illumination; additive and multiplicative noise; optional Gaussian-PSF fluorescence | "similar intensity distribution compared to real images" | 100 % synthetic: 128 images, 512 × 512, 0.09 µm/pixel, 0–512 cells/frame | YOLOv5; Mask R-CNN (MMDetection) | One real test image (Trainable-Weka + hand-corrected): mAP 0.994 (YOLOv5) and 0.987 (Mask R-CNN). The second mAP column (0.667; 0.465/0.470) is presumably the stricter IoU range (header subscripts lost in PMC) | Heuristic halo works for detection. Boundary accuracy not assessed; test set is tiny |
| **BCM3D 2.0** (PMID 36529755) | CellModeller biofilms; fluorophores in cytoplasm or membrane, convolved with **measured** PSFs; measured background; Poisson + Gaussian read noise ("3.04 photons per pixel on average") | SBR matched to real (10 manual signal + 10 background regions) | 100 % synthetic ("ten to twenty simulated biofilm images with randomly selected cell densities and SBR", half cytosolic, half membrane) | 3D U-Net with residual blocks, "depth of 2, ... 32 initial feature maps"; "Increasing U-Net depth or numbers of initial features didn't produce superior results" | Simulated: ">95%" counting accuracy for SBR > 1.3 and density < 65 %; ">90%" at SBR = 1.3. Real: on par with or better than baselines vs manual 2D-slice annotations; ~82 % of experimental objects rod-shaped | Closest target design to ours (below). A small network suffices. Cell-size mismatch gives "over- or under-segmentation errors" |
| **BCM3D 1.0** (PMID 33262347) | Simulated biofilms "with experimentally realistic SBRs, cell densities, labeling methods, and cell shapes" | SBR | 100 % synthetic | 3D CNN + LCuts | Higher accuracy than state of the art (abstract) | Precedent for physics simulation-only training in bacteria |
| **Kruitbosch et al. 2022** (PMID 34893817), BF yeast | "20.000 512 × 512 images, each with 100 randomly arranged synthetic cells": black/white elliptical rings, blurred, piecewise-affine deformed. Gaussian random field (correlation 2 px), noise sd "0.002 outside and 0.03 inside". Microfluidic pillars included | Rough estimates from real images | 100 % synthetic | Mask R-CNN (U-Net rejected: too many FPs and too much post-processing) | Mean IoU vs YeaZ GT: Mask R-CNN 75.7–84.6 vs YeaZ 80.2–88.0. YeaZ was "trained on more than 10 000 high-quality segmented yeast cells". Pillars in training let the model "ignore the structures of the microfluidic chip" | Crude BF models transfer for counting. Boundary IoU lags a real-trained model by a few points. Platform structures must be in the synthetic data |
| **MiSiC** (PMID 34498586) | Real BF annotations (350 images, n = 34807 cells) "enriched with synthetic representations of rod-shaped bacteria of varying length but fixed 10 pixels width" | Input converted to a Hessian shape-index map at scales [1, 1.5, 2] so that intensity and modality drop out. Inputs must be rescaled to ~10 px cell width, and "counterintuitively, synthetic noise must be added" | mixed | U-Net | Jaccard ≥ 0.8 up to IoU threshold 0.6 for PC, BF and fluorescence | Modality-invariant input is one alternative to modality-specific physics. Scale normalisation is critical |
| **Omnipose** (PMID 36253643) | Real annotated data: 4,833 images, ~700,900 cells, 14 species; 47,000 annotated (27,500 train / 19,500 test) | "image augmentations that simulate variations in image intensity, noise, gamma, clipping, magnification, and bit depth" | real | Distance field + boundary + flow | "IoU values ... greater than 0.8 marking the point at which masks become indistinguishable from ground truth by the expert human eye". Cells "5–50 pixels across" at ~0.1 µm/px; flow undefined below 3 px width | Distance-field targets beat centre-flow targets on elongated cells. Low-level augmentations are the minimum domain randomisation |
| **Yin et al. 2012** (PMID 22386070) | (image model, not a generator) linear PC model; background as a second-order polynomial ("due to the lens aberration") | n/a | n/a | n/a | Bead OPL from restoration: "maximum absolute error is 1.06 pixel and the mean absolute error is 0.16 pixel". Wrong ring parameters → large error; "stable around the correct parameters". Floating beads "appear brighter because they are out-of-focus" | The condenser and phase-ring parameters set the halo, and the physics is checkable on beads. Defocus flips local contrast |

## 3. What made synthetic-trained models transfer, or fail, for bacteria

### 3.1 Image-formation effects with evidence that they matter

1. **Phase-contrast PSF with ring/annulus geometry (halo + shade-off).** SyMBac builds the PC PSF from objective NA,
   medium index, wavelength, pixel size and "phase-contrast ring and annulus dimensions", and calls these "easy to
   find" (PMID 36447211). Yin et al. show the halo and shade-off follow from the ring leakage term, and that wrong ring
   parameters break the OPL recovery (PMID 22386070). CellSium imitates the halo with Gaussian blurs and still detects
   cells, but reports no boundary accuracy (PMID 36699390). **Essential for boundary accuracy; a heuristic is enough for
   detection only.**
2. **Rendering above the camera sampling.** SyMBac renders and convolves at "typically 3×" the pixel size, because
   otherwise "the PSF convolution results would be corrupted by low-resolution artefacts" (PMID 36447211). The 2024 study
   used 0.0038 µm/px (PMID 39234390).
3. **Long-range PSF tails (colony-scale shade-off, cell-cell optical crosstalk).** In 2D colonies, SyMBac adds a small
   constant PSF offset to tune shade-off and halo, and reproduces "contrast shade-off effects near the centre of the
   monolayer colony, and background halo and darker cells near the edge of the colony" (PMID 36447211). In fluorescence,
   the long-range tail moves ~70 % of a cell's light elsewhere (PMID 39234390). A measured PSF over a small crop or a
   phase-retrieved PSF did not reproduce the long-range effect; an ad hoc "effective PSF" did. Even then, real
   bleedthrough "exceeds that of the simulated colonies" (PMID 39234390). **Essential for dense packing; hard to get
   exactly right, so randomise it.**
4. **Defocus.** SyMBac randomises defocus (kernel blur) within ±5 % (PMID 36447211; `renderer.py`, `gaussian_filter(kernel,
   defocus)`). A Gaussian is a poor model of widefield defocus in 3D (PMID 17356626). In PC, defocus changes the
   sign and brightness of local contrast (beads "appear brighter", PMID 22386070). **Needed, ideally as a pupil-phase
   defocus rather than a blur.**
5. **Projection through cell thickness (3D object, 2D image).** It produces size-dependent boundary shifts, opposite in
   sign for membrane and cytoplasmic labels, that 2D deconvolution cannot undo (PMID 39234390). For PC and BF the OPL
   projection carries this (SyMBac `raster_cell`: OPL ∝ √(R² − x²) across the cell, `drawing.py`).
6. **Wavelength.** "phase-contrast images collected with blue emission filters exhibit significantly sharper features
   and narrower profiles than those collected with red emission filters" (PMID 39234390). Randomise λ over the
   illumination band, or fit it.
7. **Camera noise and background texture.** SyMBac uses a Poisson + read-noise camera, or ad hoc noise plus noise
   matching. Additional file 1 Section 8 compares the two; its result is UNVERIFIED. Agar texture uses Perlin noise;
   per-cell texture is new in v0.5.2 (`apply_cell_texture`). BCM3D uses measured background and noise (PMID 36529755).
   MiSiC must add noise or smooth rescaled inputs give FPs (PMID 34498586).
8. **Platform structures.** Pretrained Omnipose "fails to properly segment the image, attaching masks to the mother
   machine trench geometry". Retraining on SyMBac data removes this (Fig. 3b, PMID 36447211). Pillars in synthetic
   training stop FPs on chip features (PMID 34893817).
9. **Size and shape coverage** (SyMBac Table 2, identification error; rows = test data, columns = training data
   Large / Small / Combined):
   - DeLTA: Exponential 0.10 % / 2.4 % / 0.14 %; Stationary 1.6 % / 0.40 % / 0.80 %; Full growth curve 0.95 % / 1.4 % /
     0.47 %.
   - Omnipose: Exponential 0.09 % / 0.37 % / 0.09 %; Stationary 0.89 % / 0.12 % / 0.20 %; Full 0.45 % / 0.25 % / 0.12 %.
   - Other evidence: BCM3D warns that unrepresentative diameters and lengths cause over- or under-segmentation
     (PMID 36529755). Hickl's round-only S. aureus model missed oval or dividing cells (PMID 40184377).
   - "model performance does not scale with the number of images of each cell type it sees, but rather by the raw cell
     count in each image" (PMID 36447211).

Not covered by evidence found here: **brightfield physics for bacteria**. SyMBac models PC and fluorescence only. BF
transfer evidence is crude-model or GAN based: Kruitbosch yeast (PMID 34893817), Hickl 40× BF mixtures
(PMID 40184377), MiSiC shape index (PMID 34498586). Reasoning, not from these papers: an unstained bacterium is a weak
phase object, so in-focus BF contrast is small and real BF contrast comes mostly from defocus (phase-to-intensity
conversion) and absorption. A BF generator should therefore propagate the OPL as a complex field through a defocused
pupil, not blur an intensity mask. Treat this as untested and make it an ablation (Section 6).

### 3.2 How much domain randomisation

- SyMBac fits to the target and then randomises narrowly: "±5%" uniform (PMID 36447211). In code, per sample: media,
  cell and device intensity multipliers, apodisation σ, scene index, and a random on/off for histogram, noise and Fourier
  matching (`renderer.py:1196-1229`). For 2D it samples "a large variety of parameters ... variable background noises,
  shade-off and halo amounts, and cell positions" (ranges not given in the paper).
- BCM3D draws random cell densities and SBRs over 10-20 volumes (PMID 36529755). Omnipose uses broad intensity, noise,
  gamma, clipping, magnification and bit-depth augmentation (PMID 36253643).
- No paper found here measured randomisation breadth against real-data accuracy. The only quantified signal is Table 2:
  specialist datasets fail across size regimes, while a combined dataset is a good compromise. **Gap: the breadth needs
  our own ablation.**
- SyMBac rejects non-physical augmentation: "Data augmentation can corrupt the image-object relation with unrealistic
  transformations. The only augmentations we allow are rotations and flipping" (PMID 36447211). For a boundary-accurate
  model, intensity, gamma and noise augmentations are safe; geometric warps or rescales that change the image without
  changing the mask are not.

### 3.3 Is style matching to target images needed?

- SyMBac: yes, to one real image. Histogram matching is the default (`match_histogram=True` in `render_synthetic`);
  Fourier and noise matching are optional (PMID 36447211; code).
- The later SyMBac optimiser fits physics with matching off, then turns histogram matching on for generation
  (`auto_optimise.py:220-275`, `apply_to_renderer`). This order keeps the physics honest.
- Hickl: CycleGAN alone, with no physics, beat Bact_fluor_omni and the SyMBac model against human masks
  (PMID 40184377). That evaluation rewards human-like boundaries, not true ones (Section 4).
- CellSium checks only histogram similarity (PMID 36699390).
- Conclusion: matching low-order statistics (histogram, radial power spectrum) to a few real frames is cheap and widely
  used. A GAN can reach realistic texture without physics, but it can move edges and hallucinate cells, so it is
  unsuitable when the target is the true boundary unless the generator is constrained to keep edges fixed (untested).

### 3.4 Typical failure modes

| Failure | Evidence |
|---|---|
| Boundary bias inherited from labels | Pretrained Omnipose 1.2 ± 0.10 µm vs 0.94 ± 0.066 µm true (PMID 39234390); Otsu masks "5–10% larger" propagate through training (PMID 38634855); humans "consistently undersegmented cells, especially in small stationary phase cells" (SyMBac Fig. 1e) |
| Context-dependent bias | Pretrained model draws larger masks for isolated cells than for clustered ones (PMID 39234390) |
| Merged neighbours or over-splitting | Low U-Net probability thresholds give connected masks, needing seeded watershed with seeds at "P > 0.999" (PMID 36447211); SyMBac model over-segments dense P. aeruginosa monolayers (PMID 40184377); over- and under-segmentation rise at low SBR and high density (PMID 36529755) |
| Device structures segmented as cells | PMID 36447211 (Fig. 3b), PMID 34893817 |
| Debris and dead cells | FPs "mainly from dirt in the background" (PMID 22386070); "dead cells or debris may be detected as cells" (PMID 34498586); a size filter at 50 px removed most small FPs (PMID 34893817) |
| Out-of-distribution size or shape | PMID 36447211 Table 2; PMID 36529755; PMID 40184377 |
| Generator artefacts | GAN "additional, faint cells that are absent in the original masks" (PMID 40184377) |

## 4. Ground truth relative to the true boundary under diffraction

**SyMBac's claim.** Human or threshold annotation of micron-sized cells cannot find the true boundary, because "The
comparable size of the PSF ... corrupts the images", and "Inaccuracies in the ground truth of training data cause
deep-learning models to misinterpret the relations between the object and its image, resulting in systematically
artefactual mask predictions". Synthetic GT is the true geometry, so "the model learns the true position of the cell
irrespective of imaging artefacts" (PMID 36447211).

**How SyMBac defines GT in practice.** The mask is taken from the OPL render "before" any PSF ("From the simulated images
at this stage, we also save the ground truth images"). In code, the mask is `cell > 0` of the OPL raster (`drawing.py`,
`raster_cell` docstring), rendered at the upsampled grid, then downsampled with `rescale(..., order=0,
anti_aliasing=False)`, i.e. nearest neighbour (`renderer.py:779-781`). A full-resolution `superres_masks` copy is also
saved (`renderer.py:1164-1170`). So GT = the projected footprint of the cell's outer surface, rasterised by a
nearest-neighbour rule. For DeLTA, SyMBac "always generates binary masks which are not touching". For Omnipose, masks
"are allowed to touch", which matters for small cells: an empty border "would be a significant fraction of the area of a
small cell".

**Implications for our distance-map target.**
- Define the per-instance normalised distance on the **true** footprint. Compute it on the supersampled mask, not the
  camera-grid mask, then area-average to camera pixels.
  - Why: at 0.065 µm/px a 1 µm wide cell is ~15 px wide, so one pixel per side is ~13 % of the width. That is the size
    of the biases in question (5-10 % in PMID 38634855; "approximately 20%" in PMID 39234390).
  - Quantisation and the downsampling rule (nearest neighbour vs coverage ≥ 0.5) would otherwise set the learned
    boundary. Pick one rule, document it, and keep it in the generator and in the evaluator.
- Precedent for this exact target: BCM3D 2.0 normalises "to the maximum value of that cell", raises to "the third power"
  for a steeper peak, and blurs (kernel 5). A second "proximity enhanced cell boundary" channel separates touching cells
  before seeded watershed (PMID 36529755). Omnipose pairs a distance field with a boundary map (PMID 36253643).
  Thiermann et al. recommend targets "which lead the model to recognize cell interiors or centers" plus watershed
  (PMID 38634855).
- With sigmoid outputs, normalised distance in [0, 1] fits directly. The foreground threshold and the seed threshold for
  the watershed should be chosen on **independent synthetic validation data** by maximising Jaccard against true GT, as
  SyMBac does ("this value can range between 0.6 and 0.99"; PMID 36447211). The real images have no true labels.
- The septum between touching cells is unresolved optically; only the simulation knows the split. Over- and
  under-splitting must therefore be checked on synthetic hold-out data and, on real time-lapse data, with growth-curve
  consistency (SyMBac's "identification error rate": share of timepoints with spurious peaks in the length-derivative
  sawtooth).

**Implications for evaluation: expect disagreement with human or watershed masks, and design for it.**
- A correct true-boundary model will differ from human, Otsu or watershed masks by a **size-, wavelength- and
  neighbourhood-dependent** offset (PMID 39234390). IoU against such masks therefore mixes segmentation error with label
  convention.
  - Reported sizes: pretrained Omnipose (human-trained) is ~0.26 µm wider than truth (1.2 vs 0.94 µm, PMID 39234390);
    classical vs U-Net masks differ by 5-10 % (PMID 38634855).
  - Hickl's win over the SyMBac model was measured against human masks (PMID 40184377), so it does not answer the
    true-boundary question.
- Recommended evaluation stack:
  - (i) Primary: synthetic hold-out with true GT, generated with **different seeds and shifted parameter ranges** from
    training.
  - (ii) Real data: instance detection metrics at IoU 0.5. A 1 px per-side offset on a 15 px wide cell still gives IoU
    ≈ 13/15 ≈ 0.87 (arithmetic, not from a paper), so detection scores are robust to the convention. Report the boundary
    convention separately: signed mean contour distance, and the erosion/dilation by k px that maximises IoU against the
    human masks.
  - (iii) Physics-anchored real assays, from SyMBac and its follow-up:
    - isolated-vs-cluster width agreement, as in the "aligned space-filling patches" assay (PMID 39234390);
    - width stability frame to frame (SyMBac Fig. 4b: human-trained model has "2.5× higher variation in cell width");
    - stationary-phase length jitter (40 nm / 19 nm precision method; PMID 36447211);
    - growth-curve identification error (PMID 36447211).
  - (iv) Never fine-tune on human masks if true size is the goal ("what you put is what you get", PMID 38634855). If a
    Hi-DFA-style self-training step is used (PMID 42153993), curate by accept/reject only, never by redrawing boundaries.

## 5. Reproducibility practice seen in these works

| Work | Practice | Gaps |
|---|---|---|
| SyMBac (PMID 36447211 + code v0.5.2) | Datasets on Zenodo (10.5281/zenodo.7265884, 10.5281/zenodo.6567752), docs, GitHub, GPL-2.0, notebooks. `generate_training_data` first builds a per-sample parameter dict (`render_sample_parameters`: per-image multipliers, apodisation σ, scene number, match flags). `dry_run=True` returns it and it can be passed back in: a manifest. Optional `seed` → `np.random.seed(seed)`. Files are `synth_00000.png` plus `masks/` and `superres_masks/` (`renderer.py:1092-1256`). AutoOptimiser seeds Optuna with 42 | Camera noise in the training path uses `np.random.default_rng(2)`, re-created on every call (`renderer.py:763`). Every image gets the same noise stream, and the global seed does not control it. The reference-image choice uses Python `random.choice`, also not covered by the seed. Rendering is threaded (`backend="threading"`). Physics config: `THREADED` pymunk gives "non-deterministic results, even with random seed set" (`physics/config.py:158`). The paper states camera "dark noise variance of 8" (PMID 39234390), while the code uses `dark_noise` as a standard deviation. Internal inconsistencies in the paper: the Bakshi data are "NA 1.49" in Table 1 but "NA = 1.30" in Table 3; the text claims "18× better identification accuracy" for a 100× dataset, while Table 1 gives 1.8 % vs 0.47 % (≈ 3.8×). Not reconciled |
| CellSium (PMID 36699390) | Zenodo DOI 10.5281/zenodo.6193033, PyPI/Anaconda, Docker; "All files to reproduce the evaluation are available in the GitHub repository" | Seeds not described in the readable text |
| Kruitbosch (PMID 34893817) | Generator and benchmarks on GitHub; "Google Colab scripts that reproduce all the results" | Seeds not described |
| Omnipose (PMID 36253643) | "All segmentation results and figures ... can be programmatically reproduced using the figure scripts"; inference is deterministic | (real data) |
| Hickl (PMID 40184377) | Omnipose dev version pinned by date ("installed development version April 30th, 2024"); GAN selected by FID | Seeds not described |
| BCM3D 2.0 (PMID 36529755) | Full architecture and training schedule; best weights by validation set | Seeds not described |

Recommended practice for our generator. Partly from the above; points marked "repo" come from this repository's
CLAUDE.md, not from the literature.
- A per-sample manifest (JSON) with every physical parameter, plus generator version and seed, as SyMBac's
  `render_sample_parameters` does. Write it to disk always, not only on `dry_run`.
- One explicit seed tree: a scene seed, an optics-randomisation seed and a noise seed, with counter-based noise so that
  workers, batch order and GPU threads give identical pixels. The repo already does this for its SMLM simulator
  (`makeSimNoiseRng()`, pcg4d; repo CLAUDE.md "Randomness and the byte-identity rule").
- A dataset checksum. Train/validation/test split by seed range, never by shuffling files.

## 6. Recommendations for our generator, each tied to evidence

1. **Scene.**
   - Spherocylinders with bending and division pinching (SyMBac `raster_cell` pinching; Fig. 1/6), packed by a physics
     step so neighbours touch without overlapping (SyMBac pymunk / CellModeller).
   - Length and width distributions span both small (stationary) and large cells (Table 2).
   - Budget by **cell count**, not image count (PMID 36447211).
   - Include the real platform: trench, pad edge, pillars (PMID 36447211 Fig. 3b; PMID 34893817).
   - Include debris and out-of-focus or tilted cells as labelled background (failure table in 3.4).
2. **Optics, PC.**
   - Render the OPL at ≥ 3× supersampling (PMID 36447211).
   - Convolve with a ring/annulus phase PSF (Yin 2012 model; SyMBac kernel and condenser table), with apodisation and a
     long-range offset or tail term (2D colonies; PMID 39234390).
   - Model defocus as pupil phase rather than Gaussian blur where feasible (PMID 17356626; PMID 22386070). Model the
     wavelength band (PMID 39234390).
   - Add a low-order polynomial background or illumination gradient (PMID 22386070; CellSium uneven illumination).
3. **Optics, BF.** Coherent or partially coherent propagation of the OPL phase through a defocused pupil (reasoning;
   untested in this literature). Until validated, also train a variant with ring-like edge patterns
   (PMID 34893817 style) and compare.
4. **Camera.** Poisson(photons) + Gaussian read noise + baseline + gain, quantised (SyMBac camera; BCM3D measured
   noise). Randomise per image, never with a fixed noise seed (SyMBac `default_rng(2)` issue).
5. **Matching.** Fit physical parameters to 1-3 real frames with matching off, using histogram EMD + radial PSD + GLCM
   (SyMBac `auto_optimise.py`/`metrics.py`). Then optionally apply histogram matching at generation. Avoid GAN
   restyling for boundary-accurate training (PMID 40184377: hallucinations; edges unconstrained).
6. **Randomisation.** Around the fitted point, randomise every physical parameter. Start wider than SyMBac's ±5 %,
   because we target unknown real setups, and pick the width by ablation. Add only photometric augmentations
   (intensity, gamma, noise, bit depth: PMID 36253643; PMID 39939718), plus rotations and flips (PMID 36447211).
7. **Targets.**
   - True-footprint mask from the supersampled render, with one documented downsampling rule.
   - Per-instance distance normalised to the cell maximum, computed on the supersampled mask (PMID 36529755; Section 4).
   - Touching masks allowed (PMID 36447211). If merged neighbours persist, consider a third, boundary/proximity output
     channel (PMID 36529755; PMID 36253643).
8. **Thresholds and checkpoint selection on synthetic validation data.** SyMBac selects the probability threshold
   (Jaccard) and checkpoints on synthetic data, with growth-curve error on real time-lapse data (PMID 36447211).
9. **Model size.** BCM3D found depth 2 / 32 features enough, and that "Increasing U-Net depth or numbers of initial
   features didn't produce superior results" (PMID 36529755). Our ≤ 2 M budget is plausible. Verify with ablation A12.

### Ablation list (what to vary to prove the generator is good enough)

Score every arm on:
- (S) synthetic hold-out: true-GT IoU, boundary distance, split/merge rate;
- (R) real: detection F1 at IoU 0.5 vs human masks, boundary offset vs human masks, and the physics assays of Section 4
  (isolated-vs-cluster width, width jitter, growth-curve identification error).

| # | Factor | Arms | Evidence motivating it |
|---|---|---|---|
| A1 | PSF model | Gaussian blur / Airy / ring-annulus phase PSF ± apodisation | PMID 22386070; PMID 36447211; CellSium heuristic PMID 36699390 |
| A2 | Long-range PSF tail / offset | off / SyMBac-style constant offset / effective-PSF tail | PMID 36447211 (2D); PMID 39234390 (bleedthrough) |
| A3 | Defocus | none / Gaussian-kernel blur / pupil-phase defocus; narrow vs wide range | PMID 17356626; PMID 22386070 |
| A4 | Wavelength and condenser | fixed / randomised λ band / randomised ring geometry (Ph1-PhF) | PMID 39234390; SyMBac condenser table |
| A5 | Noise | none / ad hoc Gaussian / Poisson + read camera model | SyMBac Add. file Sections 6/8 (UNVERIFIED); PMID 36529755; PMID 34498586 |
| A6 | Style matching | none / histogram / histogram + radial spectrum / CycleGAN | PMID 36447211; PMID 20805589; PMID 40184377 |
| A7 | Randomisation breadth | ±5 % / ±20 % / broad, around the fitted point | PMID 36447211 (±5 %); gap in the literature |
| A8 | Size/shape coverage | large only / small only / combined | PMID 36447211 Table 2 |
| A9 | GT convention | true footprint / ±1 px erosion/dilation / coverage rule vs nearest neighbour | PMID 38634855 (WYPIWYG); PMID 39234390 |
| A10 | Distance target form | plain normalised / cubed + blur (BCM3D) / plus boundary channel | PMID 36529755; PMID 36253643 |
| A11 | Augmentation | rotation/flip only / plus photometric / plus geometric warps | PMID 36447211 (warps corrupt the mapping); PMID 36253643 |
| A12 | Model capacity | ~0.5 M / ~1 M / ~2 M parameters | PMID 36529755 |
| A13 | Data volume | cells seen: 10^4 / 10^5 / 10^6 | PMID 36447211 (cell count, not image count) |
| A14 | Context | with / without platform structures, debris, out-of-focus cells | PMID 36447211 Fig. 3b; PMID 34893817; PMID 22386070 |
| A15 | Real-data step | synthetic only / synthetic + curated self-training (accept/reject) | PMID 42153993 |
| A16 | BF physics | defocused coherent propagation / ring-pattern heuristic / shape-index input | reasoning; PMID 34893817; PMID 34498586 |
| A17 | Seeds | 3 generator seeds × 3 training seeds per winning arm (report spread) | reproducibility (Section 5) |

Stopping rule (proposal): the generator is "good enough" when, on real data, (a) detection F1 at IoU 0.5 plateaus across
A1-A7, (b) the isolated-vs-cluster width difference and frame-to-frame width jitter are no worse than the synthetic
hold-out predicts, and (c) the boundary offset against human masks is stable in sign and size across seeds (A17). Stable
means it reflects the label convention, not model variance.
