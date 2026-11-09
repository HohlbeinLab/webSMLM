# Builder check: docs/design/live-segmentation.md

I read the spec and checked it against `webSMLM.html` at build 2026-11-01a (`d85d7c2`). Below are eight questions I would need answered before I could plan this well, most important first. I have not repeated the seven owner questions in §16.2. They still need answers, and questions 1 and 3 below depend on §16.2.1.

---

## 1. What owner data exists today, and when does the rest arrive?

**Question.** How many owner brightfield images exist now, and in how many strain/day/slide groups? Which of them have human instance labels from annotator A, and which from annotator B? Do the defocus series (`owner/defocus.csv`) and the `[microscope]` metadata (condenser NA, wavelength, camera gain and offset) exist? Are G4's "blind human annotations" the same images as the `labels_A`/`labels_B` files in §13.7, or a separate set that arrives in Phase 3?

**Why it changes the plan.** The kit has two different v1 paths, and the spec does not say which one will actually run.
- **No real labelled train/val data:**
  - training uses synthetic data only;
  - `best.pt` and the post-processing defaults are chosen on synthetic val (§13.10, §13.11.6);
  - `calibrate` and style matching never see real input;
  - `prepare` needs at least 3 groups or a hand-filled split column;
  - gate 4 cannot be measured until the annotations exist.
- **Real labelled data:** the full pipeline in §13 runs.

The answer decides three things:
- what Phase 2 can be expected to deliver;
- whether the optics-calibration and style-matching code is built and tested against real data or only against fixtures;
- whether a v1 model file can exist before Phase 3.

## 2. Which sections and gates belong to which phase and STOP, and which gates block a release?

**Question.** The spec uses Phases 1–3, STOPs 0–3, gates 2–7 and "Task 0.4" from the master plan but never maps them to its sections. I need to know:
- which sections make up each phase;
- what is presented at each STOP;
- which steps the owner runs on the Windows PC (`download --pin`, `train`, the §12 latency bench "reported at STOP 1") and which the builder runs in the cloud;
- whether the runtime (§3–§10) can be released before any model passes gate 4, or whether the feature ships only with a model that meets the §13.12 targets.

**Why it changes the plan.** This sets the order of the plan and what is delivered at each review. The cloud has no GPU and cannot reach Zenodo or download.pytorch.org. So every check that needs real data or real hardware (gates 4–7 and G8) needs a scheduled hand-off to the owner. If the runtime may only ship together with a model, gate 4 is on the critical path of the whole release.

## 3. What is the OOD reference built from when there are no licensable real training images?

**Question.** §11.2.5 builds `ood.reference` from real train-split windows, with at most 25% synthetic windows, and calibrates the threshold on real val windows. There will be no real train windows if any of these hold:
- §16.2.1 is answered "no";
- the owner's data does not exist yet (Q1);
- DeepBacs and microbeSEG stay test-only.

In that case, which of these applies?
- The owner's test-only images, or the unlabelled `raw_unlabelled/` images, may supply the reference and the calibration, even though `ood.reference` ships inside the MIT-licensed file (anti-goal 3).
- A 100% synthetic reference is acceptable.
- Real in-domain data is a precondition for shipping.

**Why it changes the plan.** The spec has a no-real-data fallback for model selection and for the post-processing grid, but none for the OOD reference. A reference and threshold calibrated only on synthetic images will most likely flag real brightfield. That breaks gate 6 (at most 10% of held-out real test images flagged) and G6's "no warning in-domain". Each answer leads to a different `export/ood.py` and a different licence rule in `prepare`/`export`.

## 4. Does gate 6 count the pixel-size warning, or must the feature detector catch scale errors by itself?

**Question.** Every "brightfield declared at 3× the wrong pixel size" negative in §11.2.6 falls outside the 65–160 nm range, so the §11.1 pixel-size warning already flags it. Two things are unclear:
- Does "100% flagged" mean either warning, or the §11.2 feature distance alone?
- Does anti-goal 1 ("never silent on an off-scale image") also cover a wrong pixel size that lies inside the range? For example, 65 nm data declared as 150 nm is a 2.3× scale error, and §11.1 does not see it.

I also need to know whether a gate-6 miss blocks shipping or is only reported at a STOP.

**Why it changes the plan.**
- **Either warning counts:** the 3× negatives are trivially flagged, and the OOD work is the kNN detector as specified.
- **The feature detector must catch in-range scale errors itself:** a kNN on pooled bottleneck features is unlikely to manage this, because the network is trained with 0.7–1.4× scale augmentation precisely so that it tolerates scale. A dedicated check would be needed, for example predicted cell width against `cell_stats.json`. That means a new `ood` field and a new metric, i.e. a change to the contract-1 schema, which must be settled before the format is frozen.

## 5. What exactly is the gate 5 reference, and what counts as a pass?

**Question.** §13.12 compares per-cell D "against sptPALM-Python with the owner's Omnipose masks". But the Cas12a masks in `tests/lib/datasets.mjs` come from the Fiji watershed macro. I need to know:
- Do Omnipose masks for the two Cas12a fields exist? Where are they, and which Omnipose model and settings made them?
- Are the sptPALM-Python D values supplied as files, or must the kit run sptPALM-Python? It is not in the §13.2 layout or in either environment.
- What assignment-agreement fraction and what median |ΔD|/D count as a pass? Neither G5 nor the provisional ship targets give numbers.

**Why it changes the plan.** The answer decides:
- whether `eval --downstream` needs a third environment or only reads files;
- whether the §13.12 Omnipose baseline settings must match the owner's lab practice;
- whether gate 5 can fail at all.

As written, gate 5 compares webSMLM's tracker on model masks with sptPALM-Python's tracker on Omnipose masks. That changes two variables at once, so a mismatch could not be traced to the masks.

## 6. What convention do the human annotations follow?

**Question.** Is there an annotation guide, or does the builder write one for annotators A and B? In particular:
- Is a constricted, dividing cell one instance or two, and from what constriction depth?
- Are cells cut by the image edge labelled?
- Is debris labelled as background?
- Is there a minimum size?

**Why it changes the plan.** The synthetic generator labels a cell with a septum as one cell up to 80% constriction (§13.9.1). The "merges + splits ≤ 3 per 100 cells" ship target (§13.12) is very sensitive to that choice. If the annotators split at visible septa, the synthetic targets and the human test labels disagree by construction, and the model loses on exactly the metric G4 cares about. The answer sets:
- the synthetic septum rule;
- the `distance` target near septa;
- possibly an annotation-guide deliverable.

## 7. Does "live" segmentation have to cover the Micro-Manager path?

**Question.** §10 adds `pushSourceImage` only for the Playwright bridge. The Micro-Manager plugin (`tools/micromanager_plugin/webSMLM_Streaming`) streams over the WebSocket path, which carries chunk TIFFs only. Two things need deciding:
- Should the plugin capture and send a brightfield source image? That would mean a WebSocket protocol addition plus Java work, rebuilt on the owner's machine. Or is a manual **Load source image** enough for v1?
- When during an acquisition does the brightfield arrive: before the first chunk, between chunks, or after the last?

**Why it changes the plan.** "Live" is in the work's name, but §1 never mentions acquisition. The answer adds or removes a Java/WebSocket work package. It also decides where the §10 size check goes. `liveStreamState.w/h` are 0 until the first chunk has been localized, so the refusal in §10 cannot apply to a source pushed before the stream starts, which is the likely order. The check would have to move to the first chunk.

## 8. May the mask-parity gate allow floating-point ties?

**Question.** Consider a browser-vs-PyTorch label difference that comes only from "tie" pixels: pixels whose map value lies within the §4.6 tolerance of `fgThreshold`, of an integer flooding level, or of a seed's dynamics at `S·hMin`. Is that a gate-2 failure? If it is, may `SEG_DW_SCALE` or the comparison be changed?

**Why it changes the plan.** `hWatershedLabels` floods on `trunc(1000·dist)`. A GPU-vs-CPU difference of 2e-5 to 3.4e-5, which is inside §4.6's tolerance, moves up to a few percent of foreground pixels to another integer level. The consequences:
- septum boundaries between touching cells can move by a pixel, which on a ~200-px cell is close to the IoU 0.99 limit;
- a seed whose dynamics sits within one level of 200 (h_min 0.2) can flip the instance count.

If ties are exempt, `check` and the parity tests need a tie-aware comparator. If they are not, the GPU path may fail G2 with no bug to fix, and either S or the gate has to change before the runtime work is planned.
