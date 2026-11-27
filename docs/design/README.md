# Design notes

Background documents written while building features. They record the reasoning and the
alternatives considered at the time and are **not** kept in sync with the code: the current
behaviour is described in [`docs/DOCUMENTATION.md`](../DOCUMENTATION.md), and what changed when in
[`CHANGELOG.md`](../../CHANGELOG.md).

| File | What it is |
|---|---|
| [`VECTORIAL_PSF_SIMULATION.md`](VECTORIAL_PSF_SIMULATION.md) | How to sample and place an oversampled PSF when simulating (oversample once, interpolate, sum down to camera pixels) |
| [`VECTORIAL_ZERNIKE_PSF_IMPLEMENTATION.md`](VECTORIAL_ZERNIKE_PSF_IMPLEMENTATION.md) | The Gibson-Lanni + Zernike pupil model and where it plugs into the simulator |
| [`SIMULATION_PARITY_DEMOCAM.md`](SIMULATION_PARITY_DEMOCAM.md) | Snapshot comparison with the demoCam_SMLM_MM Micro-Manager simulator |
| [`live-segmentation.md`](live-segmentation.md) | **Binding design** for the live-segmentation work (learned cell-segmentation models, the model file contract, the training kit); revision 1, 2026-11-10. Unlike the notes above, it is kept in sync while that work is open. Working material in [`live-segmentation/`](live-segmentation/) |
| [`plans/live-segmentation-phase1.md`](plans/live-segmentation-phase1.md) | The task-by-task implementation plan of Phase 1 (the runtime in `webSMLM.html`: model loading, CPU and GPU inference, headless, live streaming, tests, documentation); its checkpoint is in [`live-segmentation/progress-ledger.md`](live-segmentation/progress-ledger.md) |
| [`plans/live-segmentation-phase2.md`](plans/live-segmentation-phase2.md) | The task-by-task implementation plan of Phase 2 (the training kit `tools/segmodel`: configuration and steps, sources and licences, the synthetic generator, training, tuning, evaluation, export, check and report) and the runbook of the Phase 3 runs; its checkpoint, and the Phase 3 checkpoint with the results of those runs, are in [`live-segmentation/progress-ledger.md`](live-segmentation/progress-ledger.md) |
