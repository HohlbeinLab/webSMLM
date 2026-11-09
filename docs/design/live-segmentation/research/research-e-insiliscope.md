# Research E: inSiliScope with the SyMBac approach for the synthetic bacteria generator

**Sources**
- inSiliScope clone at `/home/user/ext/insiliscope`, commit 8d9dccc (VERSION 0.1.0, `VERSION:1`; core C ABI 18,
  `core/include/insiliscope/insiliscope.h:67`). Read only: nothing was built, executed, imported or modified.
- Paths with no prefix are relative to that clone. `webSMLM:` means `/home/user/webSMLM`. "Spec" means
  `webSMLM:docs/design/live-segmentation.md`.
- "Paper p.N" is Hardo, Noka and Bakshi, BMC Biol 20:263 (2022), from the owner's PDF. The article is CC BY 4.0 (p.1);
  the SyMBac code is GPL-2.0 (p.15).
- The docs website is blocked here; `docs/*.md` in the clone is its source.
- Statements that no repo test or doc confirms are marked **INFERENCE**.

## 0. Short answers

1. **What it simulates.** A deterministic "infinite" field of adherent eukaryotic cells, plus DNA-origami nanorulers,
   a bead-only coverslip and a fluorescent slide. It images them in fluorescence (SMLM blinks, widefield) and in
   **brightfield**. The brightfield model is:
   - scalar multislice wave optics;
   - partially coherent Koehler illumination (an Abbe sum over condenser source points);
   - a detection pupil with Zernike aberrations, and defocus.

   Brightfield contrast comes only from the refractive index (and optional absorption) of the simulated compartments.
   There is **no phase contrast and no DIC**.
2. **Bacteria.** There is no bacterial or rod structure. There is no plug-in or import of masks, meshes or OPL maps
   into the world model. However, one existing, world-free entry point takes custom geometry: `isc_bf_begin_phase` in
   the viewer's WASM module takes caller-made phase/attenuation screens and renders brightfield from them. That is the
   cheapest bridge: zero upstream change.
3. **Interfaces.**
   - The CLI must be compiled; releases ship no CLI binary.
   - The **viewer module `web/insiliscope_module.js` is prebuilt, committed and loads under Node**. It is the
     no-compile route for Windows.
   - The Micro-Manager adapter is a GPL DLL with a stateful live sample: unsuitable for datasets.
   - There are no Python bindings.
   - webSMLM's embedded block is an old (ABI 5) geometry-only build. It has no optics, camera or brightfield.
4. **Seeds.**
   - World and per-frame noise use counter-based `pcg4d`. The fixed-pattern camera maps use `std::mt19937_64`.
     Seeds are 32-bit.
   - RNG and packing are bit-exact between native and WASM. The render engine uses the host libm, so its output is
     bit-reproducible within one build artifact.
   - Per-scene seeds should come from the same `pcg4d`.
5. **Licence.**
   - All project source, the viewer module and the webSMLM block are BSD-3.
   - Only the Micro-Manager DLL is GPL-3 (PSFGenerator).
   - The FPbase spectra embedded in the engine and viewer module are CC BY-SA 4.0.
   - Our MIT kit may call, bundle (with notices) and derive from the BSD-3 parts. It should not use the GPL DLL.
   - No licence term restricts generated training data.
6. **Masks.** inSiliScope emits no instance masks or label maps. Our kit owns the geometry, so it rasterises the masks
   from the same capsules on the engine's own grid mapping; registration is exact by construction (section 6).
7. **Recommendation.**

   | Stage | Source |
   |---|---|
   | Geometry (SyMBac approach: capsules, packing, colonies) | New Python |
   | Brightfield optics | inSiliScope's brightfield engine, via Node and the pinned viewer module (`isc_bf_begin_phase`) |
   | Phase contrast | A small **upstream** inSiliScope change (annular source plus phase ring), or interim kit code; owner decides |
   | Illumination and style matching | New Python |
   | Camera | webSMLM's `applySimCameraNoise()`, called in the same Node process instead of ported |
   | Masks | Python, from the geometry |

   Seed flow: `pcg4d(dataset seed, scene, stage)`.

---------------------------------------------------------------------------------------------------

## 1. What inSiliScope simulates

| Aspect | What is modelled | Cite |
|---|---|---|
| Design rule | Every cell and molecule is a pure function of `(seed, address)`; any window can be made alone, in any order, on any platform | `README.md:7-11`; `docs/samples/cell-field/world-model.md:1-20` |
| Samples | Cell field (default), DNA-origami nanorulers, bead sample, fluorescent slide. Optional fiducial beads (gold, TetraSpeck, FluoSpheres, nanodiamonds) on any of them | `docs/samples/index.md:10-19`; `README.md:39-46` |
| Cells | Plane cut into 26 µm chunks, at most one jittered candidate cell per chunk, occupancy draw. Outline: an ellipse (elongation, rotation) of geometric-mean diameter 25-35 µm, angular harmonics plus a fractal wiggle (D = 1.35). Jacobi packing that moves cells and never shrinks them, on fixed 8x8-chunk blocks | `world-model.md:22-49`; `core/src/params.h:11-19` |
| Nucleus | Shaped ellipsoid, long axis 8-12 µm, lobes, kidney bend, wider base, 0.4-0.9 µm above the coverslip | `docs/samples/cell-field/structures.md:6-28`; `params.h:21-33` |
| Cytoplasm | Height-field dome (rim 0.2-0.5 µm, middle 2-3.5 µm), relaxed by a screened Poisson solve | `structures.md:37-46` |
| Microtubules | 3D correlated random walks from nucleus to edge, riding the cytoplasm ceiling; 13_3 protofilament dye lattice, 25 nm tube | `structures.md:52-103` |
| NPCs, lamina | Nup96 pores (64 sites, 8 per µm² of envelope); lamina points (unlabelled by default) | `structures.md:117-165` |
| Labels | Binder plus linker linkage model. Modes dSTORM, PALM, DNA-PAINT, WideField; FPbase-based dye library; lasers, dichroics, filters, camera QE curves | `structures.md:109-115, 167-177`; `README.md:51-55`; `docs/physics/dyes-and-light-path.md:9-45` |
| Photophysics | Per-dye schedules as pure functions of the address; activation, ON/OFF, bleaching; DNA-PAINT binding; widefield photon budget; illumination history (Micro-Manager only) | `docs/physics/photophysics.md:3-30, 56, 79, 106` |
| Illumination (fluorescence) | Laser spot in the back focal plane (epi, HILO, TIRF); Gaussian/flat/flat-top beam profile; structured illumination (coherent beams, frame program) | `dyes-and-light-path.md:123, 162`; `README.md:56-60` |
| Fluorescence PSF | Default `GibsonLanniZernike`: scalar Gibson-Lanni plus OSA Zernike 0-27, chirp-Z evaluator (the same model as webSMLM's, equal to its JS to the last float32 bit at a 64-sample pupil); Gaussian (σ = 0.21λ/NA). RichardsWolf and GibsonLanni (PSFGenerator, JVM) are adapter-only. Cubic placement, oversampling 6 | `docs/physics/optics.md:14-40, 63-72, 136-144` |
| Approximations in SMLM frames | Blink halo cut (3e-6 at Realistic) and minimum blink photons (50), both by `Renderer.Quality` | `optics.md:86-126, 230-232` |
| Widefield | Dye planes convolved with the PSF plane at their defocus, by FFT on a world-anchored grid; GPU path (WebGPU, D3D11) | `optics.md:146-179` |
| **Brightfield** | Below | `spec/BRIGHTFIELD.md`; `optics.md:181-228` |
| Camera | QE → dark current → Poisson → Gaussian read noise (with a per-pixel spread) → gain (PRNU 0.5 %) → static per-pixel offset → 16-bit clamp. EMCCD: CIC, Gamma(n, 1) gain register (√2 excess noise), read noise divided by the EM gain. Kinetix22 and iXon 897 presets | `docs/physics/camera.md:3-49` |
| Background | Flat photons/s × the illumination field × a fade 0.3 + 0.7·e^(−t/τ) | `camera.md:68-88` |
| Drift | Directed drift (speed, direction, slow wander as Ornstein-Uhlenbeck processes) plus a random walk; presets Off to Extreme; counter-based per (seed, frame); a true-drift CSV written by the CLI | `camera.md:90-182` |
| Validation | Golden vectors (RNG and geometry bit-for-bit, native and WASM); `world_checks` (order, tiling, 8 threads = 1); dye statistics; splat vs reference; widefield GPU vs CPU (≤ 3e-4 rms); brightfield vs first-order theory (~1e-5), empty field = 1; chirp-Z PSF vs webSMLM JS (0) and vs the Java class (~1e-12); adapter pixel hashes | `docs/physics/validation.md:5-20` |
| Known deviations | Halo cut; `std::pow` mesh "near"; brightfield sees only cytoplasm, nucleus and microtubules (scalar, monochromatic, flat Koehler); widefield Gaussian PSF has no defocus; drift is interpolated in z | `validation.md:22-35` |

### 1.1 Brightfield in detail (`spec/BRIGHTFIELD.md`, dated 2026-10-01, line 1)

**Rule and contrast source**
- Contrast comes only from structures the world simulates: the cytoplasm height field, the nucleus and the
  microtubules. No invented texture is added (`spec/BRIGHTFIELD.md:11-14`).
- The sample property behind the contrast is the **refractive index difference**, plus an optional absorption.
  Per slice `k` (thickness `dz`) the renderer forms a phase screen and an amplitude from the core's volume fractions
  `f_c`, `f_n`, `f_m`:
  - phase: `phi_k = k0 dz [ f_c (n_c − n_m) + f_n (n_n − n_m) + f_mt (n_mt − n_c) ]`;
  - amplitude: `a_k = exp(−µ dz (f_c + f_n)/2)`.
  - The volume fractions come from `isc_optical_volume_in_window` (`BRIGHTFIELD.md:33-43`; code
    `adapter/inSiliScope/Simulation/BrightfieldRender.cpp:266-296`).
- Default indices: medium 1.337, cytoplasm 1.35, nucleus 1.35, microtubule 1.48; absorption µ = 0
  (`BRIGHTFIELD.md:40-43`; `optics.md:183-189`).

**Illumination**
- Koehler, partially coherent.
- The condenser NA (default 0.4) is sampled by N equal-area Fibonacci-disk source points (Abbe's method).
- Each source is a tilted plane wave snapped to the FFT grid.
- Monochromatic (550 nm default). Flat field. (`BRIGHTFIELD.md:45-47`; `BrightfieldRender.cpp:369-383`.)
- Condenser NA 0 means coherent (`adapter/inSiliScope/Simulation/ScopeMovie.cpp:393`).

**Propagation**
- Multislice: phase screen, then an angular-spectrum step `exp(i kz dz)`; evanescent waves are dropped.
- A one-slice "thin" mode exists. Its screen sits at the phase-weighted mean height (`BRIGHTFIELD.md:49-52`;
  `BrightfieldRender.cpp:253-300`).

**Imaging**
- Detection pupil `|k| ≤ k0 NA`, carrying the PSF's Zernike aberrations (default on).
- Refocus by `exp(i kz (z_obj − Z))`, with Z = the focal-plane height above the coverslip.
- `|.|²` per source, binned to camera pixels and averaged over sources; the empty field gives 1.
  (`BRIGHTFIELD.md:54-58`; `optics.md:5-7, 197-206`; `BrightfieldRender.cpp:396-415, 528-537`.)
- A weak phase object shows contrast only out of focus, with opposite signs above and below focus
  (`optics.md:221-223`).

**Photons and camera**
- Intensity × `bf-photons-per-px-per-sec` (80,000) × exposure, then the camera chain, at the QE curve's value at the
  lamp wavelength.
- Fluorescence background and illumination profile do not apply (`BRIGHTFIELD.md:57-60`).

**Grid**
- Pitch ≤ λ/(4 n_medium), i.e. 0.103 µm at 550 nm.
- Margin of 3-6 µm with a cosine taper on its outer half, so the periodic grid wraps without a phase jump.
- FFT sizes are 2^a 3^b 5^c (`BRIGHTFIELD.md:62-67`; `BrightfieldRender.cpp:200-208, 301-328`).

**Quality and cost**
- Levels 1-4 set sources (6/12/24/48), slice step (thin/0.5/0.5/0.25 µm), geometry samples and margin.
- At level 3, 256 px takes 0.55 s in the CLI on 12 threads, 0.7 s in the viewer on one core
  (`BRIGHTFIELD.md:89-110`).

**Determinism.** Each source's image is a pure function of its index, summed in source order: bit-identical for any
thread count. Frames differ only by camera noise (`BRIGHTFIELD.md:69-70`).

**PRNU.** Brightfield puts thousands of photons per pixel, so the default PRNU was lowered to 0.5 %
(`BRIGHTFIELD.md:112-119`).

**Checks**
- Weak phase grating vs first-order theory to ~1e-5; empty field exactly 1; serial = parallel; optical-volume tiling.
- No numeric comparison with waveorder or with real data yet (`BRIGHTFIELD.md:121-132`).

**Limits.** Forward-only scalar multislice, monochromatic, flat Koehler field, no condenser aberrations or field
diaphragm, CellField only, **no phase-contrast or DIC optics**. The doc notes both "would be a pupil/source change on
the same engine: annulus + phase ring, or two sheared sources" (`BRIGHTFIELD.md:156-159`; roadmap
`docs/roadmap.md:14-17`).
- `BRIGHTFIELD.md:158` also says "no drift", but the newer `docs/physics/camera.md:171-178` describes brightfield
  drift as a shifted grid spectrum. The spec file predates that.

**Phase contrast: absent** (`BRIGHTFIELD.md:158-159`; `roadmap.md:16-17` lists it as future work).

---------------------------------------------------------------------------------------------------

## 2. Bacteria and custom geometry

**No bacterial structure exists.**
- The sample registry has four specimens (`docs/samples/index.md:10-15`; `core/include/insiliscope/insiliscope.h:115-118`).
- I searched for `bacteri`, `e. coli`, `rod-shaped`, `spherocylind` and `capsule` over all `*.md`, `*.cpp`, `*.h`,
  `*.json`, `*.js`, `*.mjs` and `*.py` files, excluding the generated module: zero hits.

**The cell field cannot be tuned into bacteria.**
- There is one candidate cell per chunk (`world-model.md:24-26`).
- Every cell has an 8-12 µm nucleus (`params.h:21`).
- Outlines are blobby ellipses with a fractal edge (`world-model.md:28-37`).
- Micro-Manager's `CellDiameterMinUm` floor is 5 µm (`docs/micro-manager.md:278`).

**There is no plug-in or import mechanism.**
- Extensions are compile-time C++ in `core/`, keyed by `(seed, address, channel)`, behind the C ABI
  (`docs/extending.md:3-14, 16-31, 33-53`).
- The world cannot load masks, meshes or OPL maps.

**The existing hook: brightfield from caller-supplied screens (world-free).**
- `isc_bf_begin_phase(spec, slices, zTopUm, objectZUm, phase, atten, n, …)` is a WASM export of the viewer module
  (`cli/scope_wasm.cpp:456-475`, exported at `cli/CMakeLists.txt:71`).
- It calls `BrightfieldMovie::BeginFromPhase` (`ScopeMovie.cpp:6628-6641`), which uses a scene of its own, "no world"
  (`ScopeMovie.cpp:6599`; `scope_wasm.cpp:456`).
- `MakeScopeSetup` only gathers settings and creates no world (`ScopeMovie.cpp:1521-1694`).

The screen contract (`BrightfieldRender.h:94-108`; checked at `BrightfieldRender.cpp:344-349`):
- `phase[k·Nx·Ny + i] = k0·dz·Δn` of slice `k`, with `k = 0` the lowest slice and `dz = zTop/slices`.
- `atten` is the amplitude factor per element; empty means 1.
- `objectZ` is the height of the lowest screen.
- Nx and Ny must be what `Update` would choose: `FastSize(W·up + 2·margin, 2)` (`BrightfieldRender.cpp:200-208`).
- **No taper is applied on this path**: compare `BrightfieldRender.cpp:350-355` with `301-328`.
- After `begin`, `isc_bf_info` returns sources, slices, Nx, Ny, zTop and objectZ (`scope_wasm.cpp:477-496`).
- Images come from `isc_bf_source_image` (noise-free float, per source) or `isc_bf_movie` (uint16 ADU with the
  camera chain) (`scope_wasm.cpp:509-560`).
- The viewer uses this path to split a movie across workers, and Node checks that it equals the single-worker movie
  frame for frame (`tests/web/bf_split_check.mjs:1-6, 35-53`).

### 2.1 Options, smallest first

| Option | Where | What | Effort / trade-off |
|---|---|---|---|
| **A. No upstream change** | Kit | Build Nx×Ny×slices screens from our capsules and call `isc_bf_begin_phase` | A screen builder (~150 lines Python, new) plus a Node bridge. Brightfield only |
| **B. Phase contrast upstream** | inSiliScope `adapter/inSiliScope/Simulation/` (BSD-3; **not** the CellField block) | Annular condenser source in place of the Fibonacci disk (`BrightfieldRender.cpp:369-383`); a phase ring γ·e^{iπ/2} in the detection pupil (`:396-415`); new `bf-*` options and MM rows (`extending.md:79-92`; `spec/MM_DEVICES.md:175-180`); a ctest like the weak-grating check | **INFERENCE**: ~100-200 lines of C++ plus registry and docs. Optional extras on the same pass: an illumination map for brightfield (a listed limit, `BRIGHTFIELD.md:157`) and `--bf-screens-in` for the CLI (today it only writes screens: `cli/insiliscope_cli.cpp:77, 236`) |
| C. A `Bacteria` specimen in the core | inSiliScope `core/` | The full new-sample recipe (`extending.md:33-53`): address-deterministic capsule field, params, ABI queries for capsule geometry (needed for masks), an optical-volume channel (today 3 fixed channels, `insiliscope.h:445-458`), golden re-freeze, MM device, viewer layer, block option | Large. Gains bacteria in fluorescence/SMLM, Micro-Manager and webSMLM. Conflicts with SyMBac-style colony growth, which is sequential and stateful (paper p.11-13), while every world piece must be a pure function of `(seed, address, channel)` (`extending.md:3-4`); colonies would have to be chunk-local. Not needed for training data |
| D. Python optics only | Kit | Borrow the equations, not the code. This is what spec §13.9 step 4 already does (spec:1378-1390) | Duplicates `BrightfieldScene` in a weaker form: thin object only, no Zernike pupil. It needs its own validation. Faster on the GPU (**INFERENCE**) |

Verdict: **A now; B for phase contrast.** D only as an interim phase-contrast path, validated against A in the
brightfield limit (section 7.5).

---------------------------------------------------------------------------------------------------

## 3. Interfaces

### 3.1 CLI (`cli/insiliscope_cli.cpp`)

It renders headless movies to 16-bit TIFF through the same render code as the adapter and the viewer
(`insiliscope_cli.cpp:1-14`). Every engine option `--<name> <value>` comes from `ScopeMovieOptions()`
(`insiliscope_cli.cpp:43-44, 183-190`).

**Flags** (`insiliscope_cli.cpp:38-83, 109-191`)

| Group | Flags |
|---|---|
| Output | `--out`, `--help`, `--version` |
| Option sources | `--spec <file>` (name=value per line, as Micro-Manager's `Renderer.WriteScopeSpecTo` writes it); `--settings <f.isc.json>[:part,…]` |
| Overrides | `--p.<core param>`, `--zern.<j>`, `--mt-dye.<field>`, `--dye<N>.<field>`, `--sim-beams` |
| Geometry only | `--geometry-json/-um/-detail` |
| Diagnostics | `--setup-json`, `--presets-json`, `--photons-out` (float32 photons before the camera), `--history-before`, `--psf-out`, `--splat-out/--splat-at`, `--dyes-json/-rect/-z/-t`, `--density-out/-z/-up`, `--bf-screens-out`, `--nucleus-json` |
| Server mode | `--serve`: one command per stdin line, tab-separated arguments, each answered `@@isc-done <code>`, caches kept warm (`:368-392`) |

**Key options** (defaults; `ScopeMovie.cpp` line)

| Area | Options |
|---|---|
| Seeds | `seed` 42 (180), `world-seed` −1 (181) |
| Field of view | `x`, `y` (184-185); `z` 0.5 = focal height, µm (186); `size` 128, square, capped at 2048 (187, 797); `frames` 1000, capped at 100,000 (188, 798); `exposure-ms` 50 (189); `pixel-nm` 100 (201) |
| Objective and sample | `na` 1.4 (203); `specimen` 0-3 (206); cell-field geometry `chunk-um`, `occupancy`, `cell-diam-*`, `packing` (307-314) |
| Camera | `camera-preset`, `qe-curve`, `qe`, `camera-type`, `dark-per-sec`, `gain`, `offset`, `offset-std`, `read-noise`, `gain-std-pct`, `read-noise-std-pct`, `em-gain`, `cic`, `bit-depth` (359-372) |
| Light | `modality` 0 fluorescence / 1 brightfield (373); `light-trans` (375) |
| Brightfield | `bf-quality`, `bf-sources`, `bf-upscale`, `bf-sub`, `bf-slice-um`, `bf-margin-um`, `bf-condenser-na`, `bf-wavelength-nm`, `bf-photons-per-px-per-sec`, `bf-aberrations`, `bf-n-medium`, `bf-n-cytoplasm`, `bf-n-nucleus`, `bf-n-microtubule`, `bf-absorption-per-um` (387-401) |
| PSF | `immersion-index` (402); `psf-model`, `psf-zernike-preset` (403-404) |

**Spec text.** `k=v` tokens separated by space, comma, semicolon or newline (`ScopeMovie.cpp:772-793`).

**Settings file** `<name>.isc.json`:
- `{"format":"insiliscope-settings","version":1,"made":{…},"parts":{instrument, settings, sample, measurement (with
  the light history), view}}`.
- Values are keyed by engine option name; enumerations are stored by name (`docs/dev/SAVE_SETTINGS.md:22-53`;
  `cli/settings_file.h:2-6, 33-42`).
- The reader refuses other formats and warns on newer versions (`cli/settings_file.cpp:215-223`).

**TIFF output**
- Little-endian baseline TIFF, one uncompressed grey page per frame, uint16 ADU or float32.
- Offsets are 32-bit, so no BigTIFF and a 4 GB ceiling (`cli/tiff_writer.h:1-3, 11-53`).
- Page 1's description carries the spec summary and version. For brightfield it lists seed, world seed, x, y, z,
  quality, sources, slices, grid, NA, condenser NA, λ, indices and photons (`insiliscope_cli.cpp:310-311`;
  `ScopeMovie.cpp:6529-6539`).
- Side files: `<name>.drift.csv` (frame, dx, dy, dz in nm) and `<name>.pattern.csv` (`insiliscope_cli.cpp:322-356`).

**Availability.** It must be built with CMake (`BUILDING.md:16-28`; `README.md:35` "script it: build
`insiliscope_cli`"). **Releases do not ship it**: the assets are the DLL, the configs, the licences,
`cellfield_block.js`, the gallery and benchmarks (`.github/workflows/release.yml:206-219`).

### 3.2 WASM and the web build

There are two WASM targets.

**1. Viewer module `insiliscope_scope_web`**
- Contents: the core C ABI plus the render engine: `isc_scope_movie`, `isc_wf_*`, `isc_bf_*`, `isc_live_*`, …
  (`cli/CMakeLists.txt:51-75`).
- It is committed as `web/insiliscope_module.js` (2.5 MB, Emscripten 6.0.10, C ABI 18, header with its sha256;
  `web/insiliscope_module.js:1-5`; `web/README.md:6-14`).
- Build properties:
  - single-threaded; no pthreads under Emscripten (`core/CMakeLists.txt:29`);
  - SIMD128 (`cli/CMakeLists.txt:58`);
  - heap up to 4 GB (`cli/CMakeLists.txt:66-68`).
- **It loads under Node** with no build step: set `globalThis.self`, evaluate the module text twice, then
  `await createInsiliscope()` (`tests/parity/wasm_scope.mjs:1-15`).
- The repo's own Node tests drive the viewer's worker code on it (`tests/web/bf_split_check.mjs:8-21`).
- `isc_scope_movie(spec, out, …)` takes a spec string and returns uint16 frames (`scope_wasm.cpp:137-181`).

**2. webSMLM block `insiliscope_block`**
- Contents: the core plus `isc_drift_trajectory` only, synchronous, ~100 KB (`cli/CMakeLists.txt:77-96`).
- Output is `dist/cellfield_block.js` (`BUILDING.md:35`), shipped in releases (`release.yml:216-217`).
- **No renderer.**

A third artifact: CI uploads the bare core WASM (`ci.yml:88-93`), but not the viewer module.

### 3.3 Micro-Manager device adapter

**Requirements.** Micro-Manager 2.0 nightly (21 February 2026 or later, device interface 75); Windows x64; the DLL is
GPL-3.0 (`docs/micro-manager.md:7-19`). Python access goes through pymmcore-plus (`:34-43`; `tools/isc_mm.py:1-20`).

**Devices.** A hub (`Hub`) plus 18 peripherals (`docs/micro-manager.md:61-81`; ownership rules
`spec/MM_DEVICES.md:18-34`):

| Device | Type | What it is |
|---|---|---|
| `Camera` | Camera | Simulated sCMOS/EMCCD |
| `XYStage` | XYStage | Moves the field of view |
| `ZStage` | Stage | Focal-plane height, µm |
| `Objective` | State | NA, immersion, magnification, aberrations |
| `EmissionPath` | Magnifier | Sets the pixel size |
| `FilterCube` | State | Excitation filter, dichroic and emission filter as one choice |
| `ExcitationFilter`, `Dichroic`, `EmissionFilter` | State (Advanced) | Filter wheels |
| `Lasers` | Shutter | Epi light |
| `TransmittedLamp` | Shutter | Brightfield light |
| `SampleHolder` | State | Specimen, drift, background, medium |
| `CellField`, `Nanorulers`, `FluorescentSlide` | Generic | Specimens |
| `Fiducials` | Generic | Bead overlay |
| `Fluorophores` | Generic | Dyes |
| `Renderer` | Generic | Numerics, quality, GPU, caches |

`ZStage` and `FilterCube` have no rows beyond Micro-Manager's standard properties (`docs/micro-manager.md:59`).

**Every property** is listed with tier, default, range or values, meaning and line in **Appendix A**: 300 tiered
properties plus 12 test rows, from `docs/micro-manager.md:49-521`, which is itself generated from the property
registry (`:52`).
- Tiers: pre-init, Basic (≤ 35), Advanced, Expert. Test rows exist only with `ISC_TEST=1`
  (`MM_DEVICES.md:138-153`; `docs/micro-manager.md:502-519`).

**Brightfield-relevant rows**
- `TransmittedLamp`: `IntensityPhotonsPerPxPerSec` 80,000 (0-1e9), `CondenserNA` 0.4 (0-1.5), `WavelengthNm` 550
  (300-1000), `UseObjectiveAberrations` (`docs/micro-manager.md:222-225`).
- `SampleHolder.MediumIndex` 1.337 (`:235`).
- `CellField.IndexCytoplasm`, `IndexNucleus`, `IndexMicrotubule` (`:284-286`); `AbsorptionPerUm` (`:322`).
- `Renderer.BrightFieldQuality`, `Sources`, `Upscaling`, `GeometrySamples`, `SliceUm` (`:484-488`).

**Why it is unsuitable for datasets**
- The live sample accumulates illumination history (bleaching).
- Its drift continues across acquisitions at wall-clock rate (`camera.md:161-166`; `MM_DEVICES.md:134-136`).
- Deterministic stacks exist only through `Test_*` rows, which "never" serve user reproduction (`MM_DEVICES.md:148`).
- It has no custom geometry, and it is the GPL DLL.

### 3.4 Python bindings

None. There is no `ctypes`, `cffi`, `pybind11`, `nanobind` or `PyInit_` anywhere in the clone. A "Python wheel for the
CLI/ABI, npm package for the WASM core" is a roadmap item (`docs/roadmap.md:31`). The `tools/*.py` scripts are
Micro-Manager test drivers.

### 3.5 What a Windows Python pipeline can call reproducibly without compiling C++

| Route | Prebuilt? | Custom geometry? | Verdict |
|---|---|---|---|
| **Node ≥ 20 + `web/insiliscope_module.js` at a pinned commit** (download plus sha256 check) | Yes, committed in the repo (`web/insiliscope_module.js:1-5`) | Yes, via `isc_bf_begin_phase` | **Recommended.** Node is already a kit requirement (spec:1220-1222). Deterministic, thread-count independent. One core per process, so run a pool |
| Node + the CellField block in `webSMLM.html` | Yes | No | Unusable: ABI 5, geometry only, no optics (section 7.1) |
| Native `insiliscope_cli.exe` | **No** (not in releases, `release.yml:206-219`); CMake + MSVC (`BUILDING.md:26-27`) | No phase-screen input | Faster (multithreaded native). Could be built once in a webSMLM CI job from a pinned commit (BSD-3 binary plus notice), but needs an upstream `--bf-screens-in` |
| Micro-Manager adapter + pymmcore-plus | Yes (release DLL) | No | No: GPL, stateful, needs Micro-Manager nightly |
| Python bindings | None | — | — |

---------------------------------------------------------------------------------------------------

## 4. Randomness and seeds

**World.**
- `pcg4d(seed, x, y, channel)` is a counter-based hash on four uint32 words. A draw depends only on its address, so
  results do not depend on order, threads or caches (`world-model.md:6-20`; `core/src/rng.h:1-41`).
- `HashStream` gives sequential draws still addressed by base·4096 + i (`rng.h:43-52`).
- New structures must use `Pcg4d(seed ^ SALT, cx, cy, channel)` with a fresh channel (`extending.md:18-19`).

**Seed derivation inside the engine** (spec option `seed` = `Hub.RandomSeed`, default 42)

| Seed | Derivation | Cite |
|---|---|---|
| World | `seed ^ 0x43454C4C` ("CELL") unless `world-seed ≥ 0` | `ScopeMovie.cpp:180-181, 1614-1617` |
| Per-frame camera noise | `seed ^ 0x9E3779B9`; then counter-based `pcg4d(noiseSeed, frame, pixel, counter)`: Box-Muller, Knuth Poisson to mean 60 then normal, Marsaglia-Tsang Gamma, a port of webSMLM's `makeSimNoiseRng` and `simNoise*` | `ScopeMovie.cpp:823`; `SMLMCounterRng.h:6-22, 57-138`; `SMLMNoise.cpp:129-133` |
| Fixed-pattern maps (offset, PRNU gain, per-pixel read noise) | `std::mt19937_64(seed)` in W·H order, `std::uniform_real_distribution` + Box-Muller. A pure function of seed and camera settings, but **not** counter-based | `ScopeMovie.cpp:817-824`; `SMLMNoise.cpp:17-35, 67-109`; `camera.md:51-53` |
| Drift | `seed ^ 0x44524654` ("DRFT"), counter-based per frame | `Drift.cpp:24-27`; `camera.md:157-160` |
| Brightfield sources | No randomness: a deterministic Fibonacci disk | `BrightfieldRender.cpp:369-383` |

**Width.** World and noise seeds are uint32 (`ScopeMovie.cpp:823, 1616-1617`). `seed` is cast to `long`
(`ScopeMovie.cpp:1525`), which is **32-bit on Windows and on wasm32**. Keep every seed in [0, 2^31 − 1].

**Bit reproducibility**
- Core:
  - RNG and packing match bit for bit between native and WASM, against goldens frozen from V8.
  - Cytoplasm-mesh and microtubule lines are "near" (≤ 1e-13 µm in WASM; MSVC expected near), because of
    `std::pow` (`spec/PORT.md:123-132`; `world-model.md:55-66`).
  - Transcendentals go through fdlibm; no FMA contraction, no fast-math (`core/CMakeLists.txt:40`).
- Render engine:
  - It uses the host libm (e.g. `std::log`/`std::cos` in `CounterGauss`, `SMLMCounterRng.h:95-99`; the Zernike pupil
    `std::cos`/`sin`, `BrightfieldRender.cpp:411-412`). Last bits may differ between native platforms.
  - CPU vs GPU noise: ≥ 99.8 % of pixels identical (`camera.md:63-66`).
  - Within one build it is thread-count independent (`BRIGHTFIELD.md:69-70`).
- **INFERENCE:** the same `.wasm` under Node gives the same bits on Windows, Linux and macOS. WASM arithmetic is
  deterministic apart from NaN payloads; the build uses `-ffp-contract=off` and plain `-msimd128`, with no relaxed
  SIMD flag found (`core/CMakeLists.txt:40`; `cli/CMakeLists.txt:58`). No repo test checks this across OSes, so the
  kit should hash one fixed scene in `test`/`check`.
- Versioning: `ISC_WORLD_VERSION`/`isc_world_version()` exist (`insiliscope.h:76`; `extending.md:114-117`). A
  `world_version` stamped into every output is planned (`extending.md:119-129`; `roadmap.md:29`). A change that
  moves cells is "a breaking change for seeds" (`extending.md:125`). So **pin the commit and the module sha256**.

**Per-scene seeds from one dataset seed** (kit, new, ~15 lines)

```
D = dataset seed (uint64; lo = D & 0xffffffff, hi = D >> 32)
s(stage, i) = pcg4d(lo, i, STAGE[stage], hi).a & 0x7fffffff
STAGE = {geometry: 1, optics: 2, illumination: 3, camera: 4, style: 5, split: 6}   # never reuse a number
```

- The same `pcg4d` exists as `isc_pcg4d` in the module (`insiliscope.h:79`) and as webSMLM's `pcg4dInto`
  (`webSMLM:webSMLM.html:4058-4065`), which allows a 3-way parity unit test.
- Draw stage values with `numpy.random.Generator(PCG64(s))`. numpy pins its bit streams per version, but distribution
  algorithms may change between versions; the spec's `numpy==2.5.4` pin (spec:1176) covers it.
- The camera stage seed is the noise seed passed to `applySimCameraNoise` (frame 0) and also seeds the kit's
  counter-based offset and PRNU maps.

---------------------------------------------------------------------------------------------------

## 5. Licence

| Part | Licence | Cite | MIT kit may… |
|---|---|---|---|
| All source written for the project (core, `adapter/inSiliScope/Simulation/` engine incl. brightfield and noise, CLI, viewer, tools) unless a file says otherwise | BSD-3-Clause | `LICENSE:3-4, 12-38`; e.g. `BrightfieldRender.h:23`, `SMLMCounterRng.h:27` | **Call** yes. **Bundle** yes, keeping the copyright and licence text in docs/distribution (`LICENSE:20-25`), without using the names for endorsement (`:27-29`). **Derive** (port equations or code) yes, with the notice kept in the derived file |
| Viewer module `web/insiliscope_module.js`, webSMLM block | BSD-3 (plus Emscripten runtime MIT/UIUC; fdlibm BSD-style) | `README.md:110-111`; `THIRD_PARTY_NOTICES.md:63-64, 69-72` | As above |
| Micro-Manager DLL `mmgr_dal_inSiliScope.dll` | **GPL-3.0**: links PSFGenerator (GPL-3.0) via an embedded jar; JNI headers are GPL-2.0 with the Classpath Exception | `LICENSE:6-7`; `THIRD_PARTY_NOTICES.md:3-13, 36-37`; `.github/workflows/build-dll.yml:37-65` | Do not bundle or link it; not needed. (Docs disagree on whether the released DLL contains PSFGenerator: `optics.md:27-29` says neither JVM model; `build-dll.yml` embeds it when the download succeeds) |
| FPbase spectra, QE curves and filters (`data/dyes/fpbase_spectra.json`, `DyeLibraryData.inc`, `web/dye_library.js` "and the builds that embed them") | **CC BY-SA 4.0** | `THIRD_PARTY_NOTICES.md:75-83`; `DyeLibraryData.inc:1-4`; the engine links `DyeLibrary.cpp` (`cli/CMakeLists.txt:14`), so the **viewer module contains this data** | If the kit vendors the module, ship it as a separate component with BY-SA attribution. Better: fetch it at `setup`/`download` from the pinned commit with a sha256 check, so the kit repo holds no copy. Physics: use `isc_bf_source_image` (transmission only, no camera, no QE curve), or `qe-curve=Custom`, so no FPbase curve enters the numbers (`ScopeMovie.cpp:360-361`) |
| webSMLM-derived parts in inSiliScope (pcg4d, noise chain, chirp-Z, Zernike presets, …) | MIT | `THIRD_PARTY_NOTICES.md:39-61` | Our own origin |
| SyMBac | Code GPL-2.0; paper CC BY 4.0 | paper p.15, p.1; spec:1349 | Ideas from the paper only, as the spec already rules |

**Training data.** Neither `LICENSE` nor `THIRD_PARTY_NOTICES.md` attaches any condition to program output. BSD-3
governs redistribution of source and binaries only (`LICENSE:17-25`). Confirmed: no constraint on images or labels
generated with it. This is a reading of the texts, not legal advice. The only soft point is the CC BY-SA QE scalar when
the module's camera chain is used, and the design above avoids it.

---------------------------------------------------------------------------------------------------

## 6. Ground-truth outputs

**inSiliScope emits no instance masks or label maps.**
- The CLI has no such output (`insiliscope_cli.cpp:38-83`).
- Ground-truth export is a roadmap item (`roadmap.md:28`; `docs/dev/SAVE_SETTINGS.md:138-159`, "a later task").
- What it does expose:
  - cell outlines as JSON (`--geometry-json`, `insiliscope_cli.cpp:56-59, 248-261`);
  - outline polygons in the cell-local frame plus the packing pose (`isc_cell_outline`, `isc_cells_in_window`,
    `insiliscope.h:389-393, 136`);
  - per-voxel volume fractions, not instance ids (`isc_optical_volume_in_window`, `insiliscope.h:445-458`);
  - the brightfield screens (`--bf-screens-out`).
- For its own eukaryotic field, masks could be rasterised from the outlines; that is not our case.

**For our bacteria, the kit owns the geometry.** It rasterises masks from the same capsule records that produced the
screens. To match the engine's rendering exactly, follow its grid mapping:

1. **FOV origin** = (x − W·p/2, y − H·p/2), with p the pixel size (`ScopeMovie.cpp:1642-1645`).
2. **Grid pitch** = p/up, where up = `UpscaleFor` (the quality's or `bf-upscale`'s value, raised until the pitch is
   ≤ λ/4n) (`BrightfieldRender.h:121-125`; `.cpp:221-223`).
3. **Margin** is an integer number of cells (`.cpp:205`). Grid origin = FOV origin − margin·pitch (`.cpp:240`).
4. **Binning.** Camera pixel (i, j) is the mean of grid cells `[margin + i·up + a, margin + j·up + b]`, a, b < up
   (`BrightfieldRender.cpp:528-537`). Camera-pixel edges therefore coincide with grid-cell edges.
5. **Sampling.** With `bf-upscale = 2` (= spec `s_opt`) and spec `s_geom = 4`, each optics cell is 2×2 geometry
   samples and each camera pixel 4×4.
   - Labels: the spec's ≥ 50 %-of-16 rule (spec:1371-1373).
   - Screens: the box mean of the same samples. The engine likewise samples its own world at sub×sub points per
     cell (`BRIGHTFIELD.md:33-35`).
6. **Heights.** A capsule of radius r lies with its axis at height r.
   - At lateral distance d from the axis, its vertical extent is r ± √(r² − d²).
   - Slice fraction = overlap/dz; zTop = the largest diameter in the field; objectZ = dz/2 (as `Update` does:
     `BrightfieldRender.cpp:250-252`).
   - phase = k0·dz·f·(n_cell − n_m); atten = exp(−µ·dz·f/2), with µ the intensity absorption
     (`BrightfieldRender.cpp:286, 295`).
7. **Taper.** Apply the engine's cosine ramp to the outer half of the margin (`BrightfieldRender.cpp:301-328`; the
   phase path does not do it), or keep cells out of that half.
8. **Drift.** Keep it off. Brightfield drift shifts the image by a phase ramp (`camera.md:171-178`), and the masks
   would have to follow.

**Result.** Image and masks share one geometry record (`meta.json`), with exact sub-pixel registration. A kit test
should check the centroid of an isolated cell's contrast against its mask centroid (**INFERENCE**: within ~0.05 px at
defocus 0).

---------------------------------------------------------------------------------------------------

## 7. Reuse inventory (owner directive)

### 7.1 What the embedded block exports, against the full repository

**The block in webSMLM.html**
- Header: inSiliScope commit 57d9595, Emscripten 6.0.10, **core C ABI 5** (`webSMLM:webSMLM.html:4181-4194`).
- Wrapper exports: `{buildWindow, dispose, workerSource, defaults, abiVersion}` (`webSMLM.html:4333`).
  - `buildWindow` returns microtubule dye sites in a window, `nCells` and `nMt` (`:4301-4327`).
  - `DEFAULTS` holds webSMLM's tuned cell field (`:4198-4216`).
- Raw WASM exports, read from the module string (`:4335`):
  - `_isc_abi_version`, `_isc_pcg4d`, `_isc_hash_unit`, `_isc_params_new/free/set`, `_isc_pack_window`;
  - `_isc_world_new/free`, `_isc_cells_in_window`, `_isc_sites_in_window`, `_isc_density_in_window`,
    `_isc_density3d_in_window`, `_isc_events_in_window`;
  - `_isc_world_prefetch`, `_isc_world_set_dye_cache`, `_isc_world_set_kinetics`;
  - `_isc_cell_outline`, `_isc_cell_mesh`, `_isc_cell_microtubules`.
- Missing: the optical volume (ABI 6+), PSF, camera, brightfield and drift.

**Upstream block today (ABI 18)**
- The wrapper adds `specimen` (CellField/Nanorulers) and `driftTrajectory`
  (`tools/make_cellfield_block.mjs:202-228, 240-258`).
- The module is the core plus `isc_drift_trajectory` (`cli/CMakeLists.txt:77-96`). Its raw export list includes
  `_isc_optical_volume_in_window` (`core/CMakeLists.txt:54`), but **no renderer**.

**Brightfield and transmitted light exist only in the full engine** (`adapter/inSiliScope/Simulation/BrightfieldRender.*`,
`ScopeMovie.cpp`). The engine is built into the CLI, the DLL and the viewer module (`cli/CMakeLists.txt:51-75`), never
into the block.

**webSMLM's own simulator (MIT, this repo)**

| Item | Where |
|---|---|
| `readSimCameraModel()` (reads PARAMS, DOM-bound) | `webSMLM.html:4823-4827` |
| `applySimCameraNoise(img, offsetMap, gain, readNoiseE, noiseSeed, frame, cam)` (pure) | `:4834-4861` |
| `makeSimNoiseRng`, `simNoiseGauss/Poisson/Gamma`, `pcg4dInto` | `:4058-4100` |
| WGSL mirror of the noise functions (`WGSL_SIM_NOISE_FNS`) | `:13659` |
| Zernike/Gibson-Lanni chirp-Z PSF (`psfCzt1d` … `getOrBuildPsfKernelStack`) | `:5558-6002` |
| `mulberry32` | `:16799` |
| `simulateFramesSerial/Parallel/Gpu` | `:4874, 11655, 13901` |
| `encodeTiff16` | `:14201` |
| `hWatershedLabels` | `:20710` |

The offset map is drawn inline from the movie's mulberry32 stream (`:5204-5205`); it is not a function. webSMLM has
**no transmitted-light or phase-contrast renderer**: its PSF is a fluorescence intensity PSF.

### 7.2 Which generator stages existing code can serve

| Stage | Existing code | Serves rods in brightfield/phase contrast? | Verdict |
|---|---|---|---|
| Geometry: rods, packing, colonies | inSiliScope: eukaryotic cells and origami only. webSMLM: `buildStructure()` = microtubules, NPC, filaments+ring, planes, shells (`webSMLM.html:4136`) | No | **New** (kit) |
| Object/screens | inSiliScope's screen formula and taper (`BrightfieldRender.cpp:281-296, 301-328`) | Contract only | New small code following the contract |
| Brightfield optics | inSiliScope `BrightfieldScene` via `isc_bf_begin_phase` | **Yes** | **Reuse** |
| Phase-contrast optics | None anywhere (`BRIGHTFIELD.md:158-159`) | No | Upstream extension (B), or interim kit code |
| Illumination non-uniformity | inSiliScope brightfield is flat (`BRIGHTFIELD.md:157`). webSMLM `buildSimIllumination()` is a laser beam profile with peak 1 (`webSMLM.html:4696`) | Partly (centred vignette only) | New (tiny: random low-pass field plus ramp) |
| PRNU (static gain pattern) | inSiliScope has it (`camera.md:14-15, 22-24`); webSMLM does not | — | Kit multiplies a counter-based map into the expected photons (1 line) |
| Camera | webSMLM `applySimCameraNoise` (sCMOS clipped at bit depth; EMCCD with QE/CIC/Gamma). inSiliScope `ApplyNoiseChain` adds dark current, PRNU and per-pixel read noise, but clamps sCMOS at 65535 only and is not exported alone (`SMLMNoise.cpp:111-185, 171`) | Yes | **Reuse webSMLM's** (section 7.3) |
| RNG/seeds | `pcg4d` in both (`rng.h:18-34`; `webSMLM.html:4058-4065`) | Yes | Reuse the algorithm: a 10-line Python mirror with a parity test |
| Style matching, 8-bit export | None | — | New |
| Masks | None | — | New (from geometry) |
| TIFF I/O | Kit uses tifffile (spec:1176) | — | Fine |

### 7.3 How the Windows Python pipeline calls them without duplication

| Route | Cost | Benefit | Verdict |
|---|---|---|---|
| **R1. Node bridge:** one Node process per Python worker loads (a) the pinned inSiliScope viewer module and (b) named pure functions sliced from `webSMLM.html` (`applySimCameraNoise` + its RNG, `hWatershedLabels`, later `segPostDistanceWatershed`, `segResample`) | A ~200-line `.mjs` bridge with a JSON-lines protocol modelled on the CLI's `--serve` (`insiliscope_cli.cpp:368-392`); buffers through temp `.f32` files. Name-based extraction breaks on renames, which a `check` contract test catches. Precedent: inSiliScope's own tests slice `iscEngine` out of `web/index.html` and run it on the module under Node (`tests/web/bf_split_check.mjs:16-21`) | No compile; no duplicated optics, camera or post-processing; deterministic; Node is already required. **INFERENCE** cost, from `BRIGHTFIELD.md:94-99` (256 px, quality 3, 0.7 s on one core): a 640-px grid is ~6× the pixels, about 3-5 s per scene per core. Bacteria are ~1 µm tall (2-4 slices against 3-6 µm cells), so somewhat faster. 6000 scenes on 12 processes ≈ 0.5-1 h | **Recommended** |
| R2. Playwright driving `webSMLM.html` (the harness pattern, `tests/lib/simulate.mjs:1-12`) | Chromium per worker; large arrays cross the browser bridge (CDP) as JSON | Calls app code with zero extraction | webSMLM has no brightfield/phase-contrast renderer, so this serves camera and post-processing only. Keep it for `check` |
| R3. Node + the block in `webSMLM.html` | — | — | Block has no optics and is ABI 5 (section 7.1). No |
| R4. Native `insiliscope_cli` | Owner or CI compiles (CMake/MSVC); needs upstream `--bf-screens-in` | Multithreaded native, faster | Fallback if R1 is too slow |
| R5. Upstream bacteria and brightfield exposed **in the webSMLM block**, synced with `tools/sync_cellfield.mjs` (`webSMLM:CLAUDE.md:25-36`; `webSMLM:docs/CELLFIELD_SYNC.md:57-79`) | Grows the ~100 KB synchronous block (`cli/CMakeLists.txt:77-81`) towards the 2.5 MB engine inside `webSMLM.html`, for a feature the app does not run. Requires the core-specimen work (option C). The sync must also jump ABI 5 → 18+ with a call-site review | Bacteria in webSMLM's own Simulate movie | **Not for the kit.** A separate, later app feature if wanted |
| R6. Micro-Manager adapter + pymmcore-plus | GPL DLL, Micro-Manager nightly, stateful sample | — | No |

### 7.4 What must be genuinely new code (kit)

1. Capsule geometry, scattered packing and colony grow/divide/push-apart (spec:1352-1369), from the SyMBac paper's
   ideas: `geometry.py`.
2. Rasteriser: labels on the 4× lattice; per-slice volume fractions; screens with Δn, κ and taper (`raster.py`,
   `screens.py`).
3. Node bridge (`tools/segmodel/node/isc_bridge.mjs`) and its Python client (`synth/bridge.py`).
4. Illumination field, PRNU map, offset map (counter-based), 8-bit export, style matching (`illum.py`, `style.py`).
5. Seed derivation and manifest (`seeds.py`, `generate.py`).
6. `calibrate` objective, rendering through the bridge.
7. Phase contrast: either upstream C++ (option B) or interim kit optics (section 7.5).

### 7.5 Duplications in the current spec and how to avoid them

| Spec item | Duplicates | Fix |
|---|---|---|
| §13.9 step 4, own Abbe brightfield/phase-contrast imaging (spec:1378-1390) | inSiliScope `BrightfieldScene` (sources, pupil, defocus, multislice) | Brightfield through R1. Phase contrast: upstream option B; until then a kit implementation that must reproduce inSiliScope's brightfield on identical screens when its ring is off and its source is the disk (parity test, tolerance ~1e-4 of cell contrast). Delete it once B lands |
| §13.9 step 6, camera "the same model as `applySimCameraNoise()`" (spec:1400-1409) | webSMLM `applySimCameraNoise` and RNG (`webSMLM.html:4058-4100, 4834-4861`) | Call it in R1. Kit supplies the offset map and the PRNU-scaled expected electrons. No Python port |
| §13.2 `eval/postprocess.py` "h_watershed_labels() port" (spec:1158, 615-616); test row "JS hWatershedLabels vs kit port" (spec:521) | `hWatershedLabels` (`webSMLM.html:20710`) | Run the JS original (and the new `segPostDistanceWatershed`, spec §6.2) through R1 for val, eval and the export grid search. Remove the port and its parity row. Latency is acceptable (≤ 2 s at 4 MP, spec:1097) |
| §13.2 `eval/pipeline.py` "the full runtime pipeline in Python" (spec:1159) | Runtime normalise/resample/tile/post in JS (spec §5-6) | Only the torch forward stays in Python; pre- and post-processing go through R1, so eval measures the shipped code |
| §5 `percentile_linear`, normalise, `segResample` numpy mirrors (spec:552-553, 557-559, 579-581; parity row spec:520) | Runtime JS | **Keep** the Python mirrors only for the training loader, where intensity augmentation precedes normalisation (spec:1433-1436). JS is the single source of truth and the mirrors are tested against it. `prepare` (one-off resampling of real images) and `eval` call the JS via R1 |
| Seeding "(run seed, image index)" (spec:1417-1418); seed in `[run]` (spec:1227) while synth data is shared by synth hash (spec:1118) | — (unspecified hashing) | Use the section 4 `pcg4d` recipe; move the seed to `[synth] seed` |
| Style matching (spec:1410-1415) | none | New, as specified |

---------------------------------------------------------------------------------------------------

## 8. Recommendation

### 8.1 SyMBac Methods (paper) mapped to our stages

| SyMBac step | Paper | Ours | From |
|---|---|---|---|
| Agent-based growth/division (adder, sizer, timer) in a pymunk rigid-body scene with trench geometry; lysis probability | p.11 | Scattered packing plus colony mode (spec:1358-1364); no trench | New Python |
| 2D colonies via CellModeller (~20 simulations from single cells, ~1000 unique cell images, heavy parameter sampling; 5000 images per model) | p.12-13 | Colony mode, U(20, 200) cells; `n_images` 6000 (spec:1236) | New Python |
| Spherocylinder revolved to 3D, bent, orthographic projection ∝ OPL; **masks saved at this stage** | p.12 | Capsule volume → per-slice fractions → inSiliScope multislice screens (a full 3D volume instead of one OPL projection). Masks from the same geometry | Kit + inSiliScope contract |
| Render at 3× the camera resolution, PSF at 3×, subsample | p.12 | `s_geom` 4; `bf-upscale` 2 (the pitch must be ≤ λ/4n anyway) | Kit + engine |
| Phase-contrast PSF = obscured Airy disk; fluorescence PSF = Airy; optional 3D PSF; Gaussian apodisation G(σ1) and Gaussian "defocus" G(σ2) | p.12; Fig. 7 p.13 | Physical partially coherent imaging: condenser NA, a real focus Z, Zernike-aberrated pupil. Keep an optional extra Gaussian blur σ, which `calibrate` already fits (spec:1419) | inSiliScope (phase contrast via B) |
| Trench and media OPL intensities I_t, I_m | Fig. 7 p.13 | Not applicable (no device); medium = `bf-n-medium`; debris discs (spec:1367-1369) | Kit |
| Perlin texture for agar pads | p.13 | Thickness texture (spec:1374-1375) | Kit |
| Small constant PSF offset to tune shade-off and halo | p.13 | Emerges from phase-contrast physics (ring transmission γ, width w; spec:1386-1389) | Upstream B |
| Camera: shot noise plus read noise | p.12; Fig. 7 | webSMLM `applySimCameraNoise` plus PRNU | R1 |
| Image optimisation: intensity histogram, noise and rotational Fourier-spectrum matching; manual tuning; black-box optimisers avoided (noisy landscape) | p.12 | Style matching (spec:1410-1415); `calibrate` uses Nelder-Mead on a real defocus series (spec:1419-1422), a different, data-driven objective | Kit |
| Sample defocus, apodisation and noise ±5 % (uniform) around the chosen parameters during generation, "not data augmentation" | p.12 | Priors ±10 % around calibration (spec:1396-1397) | Kit |
| Augmentation limited to rotation and flips | p.14 | Spec adds blur, illumination, gamma, noise and requantisation (spec:1242-1244). SyMBac argues these can corrupt the image-object relation: worth an ablation | Owner choice |
| Probability threshold chosen by Jaccard on an independent synthetic set; seeded watershed | p.14 | Export grid search over fg/h (spec:1245) | Kit |
| Balance training by cell count, not image count, across sizes | p.14 | Sampler weight by cell count (not in the spec yet) | Kit |
| Brightfield | Not in SyMBac (fluorescence and phase contrast only; research-c-models.md:104) | inSiliScope brightfield | R1 |

### 8.2 Architecture and data flow

```
dataset seed D ──pcg4d──> per scene i: s_geom, s_opt, s_ill, s_cam, s_sty           (seeds.py)
Python worker (multiprocessing spawn, spec:1197-1199), per scene i:
 1 geometry.py(s_geom, cell_stats)  -> capsules {p0, p1, r, dn, kappa, septum}, debris
 2 raster.py                        -> labels (camera grid, from the 4x lattice, majority rule)
                                       volume fractions per slice (2x optics grid)
                                       screens: phase, atten (+ cosine taper)
 3 priors(s_opt)                    -> engine spec text: "modality=BrightField size=W frames=1
                                       pixel-nm=100 na=.. bf-condenser-na=.. bf-wavelength-nm=..
                                       bf-n-medium=.. z=<focus um> bf-quality=3 bf-upscale=2
                                       bf-margin-um=.. bf-aberrations=.. psf-zernike-preset=.. zern.j=.."
 4 bridge: op=grid   (isc_bf_begin + isc_bf_info, specimen=Slide: no cells)  -> Nx, Ny, slices rule
   bridge: op=bf     isc_bf_begin_phase(spec, slices, zTop, objectZ, phase, atten)
                     -> isc_bf_source_image x N, mean in source order -> T (float32, empty = 1)
 5 illum.py(s_ill)                  -> lambda_e = T * (1 + a*g + b*ramp) * (1 + PRNU_map) * B
 6 bridge: op=camera applySimCameraNoise(lambda_e, offsetMap(s_cam), gain, readNoise,
                     noiseSeed = s_cam, frame 0, {type, qe, emGain, cic, bitDepth}) -> ADU
 7 style.py(s_sty)                  -> optional 8-bit export; spectrum + histogram matching
 8 write image.tif, labels.tif, meta.json; manifest line
```

Each Python worker owns one single-threaded Node process (WASM, `core/CMakeLists.txt:29`). The module text is loaded
once per process.
- Grid query: the `specimen=Slide` trick should be cheap, since there are no cells, `MaxCellHeight` is 0 and one
  slice results (`SampleSource.cpp:395-403`; `BrightfieldRender.cpp:243-252`). This is **INFERENCE**; verify it in a
  kit test. Fallback: mirror `GridFor`/`FastSize` (`BrightfieldRender.cpp:200-208`; `Fft2d.cpp:284`).

### 8.3 Seed flow and manifest fields

**Dataset level**
- `dataset_seed`, `synth_hash`, kit commit.
- `insiliscope.commit`, `.version`, `.abi` (`isc_abi_version()`), `.world_version` (`isc_world_version()`),
  `.module_sha256`.
- `websmlm.html_sha256` and build string (for the camera and post-processing functions).
- Node version, numpy version, the `[synth]` config text.

**Per scene (`meta.json`)**
- `scene_index`; `seeds{geometry, optics, illumination, camera, style}`.
- The exact engine spec text.
- `grid{nx, ny, upscale, margin_cells, slices, z_top_um, object_z_um, sources}`, read from `isc_bf_info`.
- Optics draws: λ, NA_o, NA_c, n_m, focus z, Zernike j → waves.
- Per cell: `{label, p0, p1, r, dn, kappa_amp, septum_depth}`; debris.
- Illumination `{a, b, direction}`.
- Camera `{type, gain, read_noise, offset, offset_std, bits, em_gain, qe, cic, flux_B, prnu_pct}`.
- Style `{applied, reference_id}`.
- sha256 of `image.tif` and `labels.tif`.

A scene is reproducible from `dataset_seed` plus the pinned versions. Its `meta.json` alone suffices to re-render it.

### 8.4 Trade-offs

- **Speed.** Single-threaded WASM is slower than a torch-GPU Abbe implementation (**INFERENCE**: probably 10×+).
  `calibrate`'s Nelder-Mead needs hundreds of renders; mitigate with `bf-quality` 2 and small crops during the fit.
  If generation time hurts, switch to route R4 (native CLI plus upstream `--bf-screens-in`) with identical physics.
- **Coupling.** `isc_bf_*` is the viewer's internal worker-split API (`scope_wasm.cpp:438-562`), not a published
  interface. Pin the commit and sha256; `check` runs a contract test (ABI number, grid, a hashed fixed scene).
- **Phase contrast depends on upstream (B)**, or the kit carries interim optics.
- **Fidelity.** Multislice with an aberrated pupil beats the thin-object model. inSiliScope's brightfield is validated
  analytically (weak grating) but not against waveorder or real images (`BRIGHTFIELD.md:121-132`). Our `calibrate`
  against the owner's defocus series is the first data check.
- **Source sampling.** A Fibonacci disk with N = 6/12/24/48 by quality (`BrightfieldRender.cpp:369-383`;
  `BRIGHTFIELD.md:94-99`), not the spec's 21 Fermat points. `bf-sources` sets N directly (0-1024; `ScopeMovie.cpp:388`).
- **Camera.** webSMLM's model plus a kit PRNU map, not inSiliScope's full chain. Dark current is negligible at
  brightfield flux; per-pixel read-noise spread can be added the same way if wanted.
- **Licensing** is clean: BSD-3 notice; fetch the module rather than vendor it (CC BY-SA data).

### 8.5 Minimal changes to spec §13

1. **§13.9 title and intro:** "Synthetic generator: geometry after SyMBac (own code), optics from inSiliScope's
   brightfield engine (pinned viewer module), camera from webSMLM's `applySimCameraNoise`."
2. **§13.9 step 2:** add per-slice volume fractions (capsule heights; `slice_um`), the screen contract (section 2) and
   the taper. Define `s_opt` ≡ `bf-upscale`. Labels are unchanged.
3. **§13.9 step 3:** replace the thin object `o = exp(−κt)·exp(i·2π/λ·Δn·t)` with multislice screens.
   - `phase = k0·dz·f·Δn`, `atten = exp(−µ·dz·f/2)`.
   - State κ as intensity absorption µ (amplitude κ = µ/2); the spec's κ is amplitude.
4. **§13.9 step 4:**
   - Brightfield: call inSiliScope via the bridge; drop the hand-written Abbe sum.
   - Sources = `bf-quality`/`bf-sources`; detection pupil with Zernike aberrations (`bf-aberrations`, presets).
   - Focus convention: Z = focal-plane height above the coverslip (`optics.md:5-7`).
   - Phase contrast: decision B (upstream), or an interim kit implementation with the brightfield-limit parity test.
   - Priors stay; they map to `bf-wavelength-nm`, `na`, `bf-n-medium`, `bf-condenser-na`, z.
5. **§13.9 step 5:** keep. Add PRNU ~ U(0, 1) %; inSiliScope notes PRNU matters in brightfield
   (`BRIGHTFIELD.md:112-119`).
6. **§13.9 step 6:** call `applySimCameraNoise` in the bridge (no Python port). The kit makes the counter-based offset
   map from the camera seed. EMCCD QE and CIC are handled by the function.
7. **§13.9 seeding (spec:1417-1418):**
   - the `pcg4d` stage-channel recipe;
   - seeds < 2^31;
   - `[synth] seed` (moved from `[run]`);
   - the manifest fields of section 8.3.
8. **§13.2 layout:**
   - `synth/optics.py` → `synth/screens.py` + `synth/bridge.py`;
   - new `tools/segmodel/node/isc_bridge.mjs`;
   - `eval/postprocess.py` drops the `hWatershedLabels` port and calls the bridge;
   - `eval/pipeline.py` keeps only the torch forward.
9. **§13.1/13.3/13.4:** Node becomes required for `synth`, `calibrate`, `eval` and `train`'s val (not only `check`).
   `setup` reports it, and its absence fails those steps with the existing remedy message.
10. **§13.6 registry:** a non-dataset entry `insiliscope-viewer-module`.
    - URL of `web/insiliscope_module.js` at the pinned commit; sha256.
    - Licence: "BSD-3-Clause; embeds FPbase data CC BY-SA 4.0"; allowed use `generator`.
    - `download` fetches it to `<work>/vendor/`.
11. **§13.5 config:** `[synth]` gains `seed`, `bf_quality`, `bf_upscale`, `bf_sources`, `slice_um`, `margin_um`,
    `node_workers`, `prnu_pct`. `s_opt` is replaced by `bf_upscale`.
12. **§13.9 calibrate:** renders through the bridge at reduced quality. Fitted (NA_c, z0, Δn, λ, σ) as now.
13. **§13.14 `check` / §14 tests:**
    - bridge contract (module sha256, ABI, grid query);
    - empty screens → T ≡ 1;
    - a fixed scene's ADU hash;
    - `pcg4d` parity: Python = `isc_pcg4d` = `pcg4dInto`;
    - mask/image registration test;
    - phase-contrast interim parity (if used).
    - Drop the "JS hWatershedLabels vs kit port" row (spec:521).
14. **§16 open questions:** (a) phase contrast via upstream B: who, and when? Ship brightfield first? (b) Accept
    SyMBac's minimal augmentation as an ablation arm? (c) Sample by cell count?

---------------------------------------------------------------------------------------------------

## 9. Caveats

- Speed figures marked INFERENCE are scaled from `BRIGHTFIELD.md:94-99`; none was measured here (nothing was run).
- Cross-OS bit identity of one `.wasm` file under Node is reasoned, not tested by the repo.
- The `specimen=Slide` grid query is reasoned from the code paths, not run.
- `isc_bf_*` signatures can change upstream without a public deprecation; the pin and the contract test are the guard.
- Docs disagree on PSFGenerator in the released DLL (`optics.md:27-29` vs `build-dll.yml:37-65`), and on brightfield
  drift (`BRIGHTFIELD.md:158` vs `camera.md:171-178`). Neither matters for the kit.
- webSMLM's embedded block (57d9595, ABI 5) lags upstream (ABI 18). Syncing it is a separate webSMLM task and not
  needed for the kit.
- The SyMBac paper's Additional file 1 (implementation details, sections 2-13) is not in the PDF and was not read.
- The Micro-Manager property list in Appendix A is generated from `docs/micro-manager.md`. Descriptions are trimmed at
  ~115 characters; long value lists are shortened with their count; the line number points to the full row.

---------------------------------------------------------------------------------------------------

## Appendix A: every Micro-Manager device and property (from `docs/micro-manager.md`)

The device list is in section 3.3 (`docs/micro-manager.md:61-81`). `ZStage` and `FilterCube` have only Micro-Manager's
standard properties (Position; State/Label), which the doc does not list (`:59`). Tier "pre-init" means set before the
devices initialize. Units are in each row's text.

**Hub** (docs/micro-manager.md:83)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `Detail` | pre-init | Basic | `Advanced`, `Basic`, `Expert` | set before the devices initialize | 89 |
| `RandomSeed` | pre-init | 42 |  | set before the devices initialize | 90 |
| `Version` | Basic | 0.1.0 |  | the release (read-only) | 91 |

**Camera** (docs/micro-manager.md:93)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `FovSize` | pre-init | 256x256 | `1024x1024 (slow, ~4x the memory of 512)`, `128x128`, `256x256`, `512x512 (slower)` | set before the devices initialize | 99 |
| `CameraPreset` | Basic | Kinetix22 | `Kinetix22`, `iXonUltra897`, `Custom` | A camera model: sets the sensor type, QE curve, noise values, gain and sensor pixel. | 100 |
| `PixelSizeNm` | Advanced (read-only) | 97.45127436 |  | The pixel size in the sample: SensorPixelUm / (objective x emission magnification). | 101 |
| `SensorPixelUm` | Advanced | 6.5 | 0.5 .. 50 | The sensor's physical pixel pitch (um); the camera preset sets it. | 102 |
| `CameraType` | Advanced | sCMOS | `sCMOS`, `EMCCD` | The noise chain: sCMOS (per-pixel maps) or EMCCD (gain register, CIC); the camera preset sets it. | 103 |
| `QuantumEfficiency` | Advanced | 0.85 | 0.01 .. 1 | The QE where the QE curve is Flat (and for BrightField without a curve). | 104 |
| `QeCurve` | Advanced | Kinetix22 | `Kinetix22`, `iXonUltra897`, `Custom` | The QE curve the detected fractions use (a camera's FPbase curve, or Custom = flat). | 105 |
| `GainElectronsPerADU` | Advanced | 0.25 | 0.0001 .. 100 | Conversion gain, electrons per ADU, per photoelectron (an EMCCD's includes its EM gain). | 106 |
| `OffsetADU` | Advanced | 100 | 0 .. 10000 | The camera offset (ADU). | 107 |
| `OffsetStdADU` | Advanced | 0.5 | 0 .. 500 | The pixel-to-pixel spread of the offset (ADU, a static pattern). | 108 |
| `ReadNoiseElectrons` | Advanced | 1.2 | 0 .. 100 | Read noise, electrons RMS (an EMCCD's before the gain register). | 109 |
| `DarkCurrentElectronsPerSec` | Advanced | 1.03 | 0 .. 100 | Dark current, electrons per pixel per second. | 110 |
| `sCMOS_GainStdPctPerPixel` | Expert | 0.5 | 0 .. 50 | sCMOS only: pixel-to-pixel spread of the gain, % (a static pattern). | 111 |
| `sCMOS_ReadNoiseStdPctPerPixel` | Expert | 20 | 0 .. 100 | sCMOS only: pixel-to-pixel spread of the read noise, %. | 112 |
| `EMCCD_CicElectrons` | Expert | 0.002 | 0 .. 1 | EMCCD only: clock-induced charge, electrons per pixel per frame. | 113 |
| `EMCCD_EmGain` | Expert (read-only) | 4 |  | EMCCD only: the EM gain, the preset's pre-amplifier sensitivity / the gain (read-only). | 114 |
| `BitDepth` | Expert | 16 | 8 .. 16 | The ADC's bit depth (the EMCCD path clips to it). | 115 |

**XYStage** (docs/micro-manager.md:117)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `StageSpeedUmPerSec` | Advanced | 5000 | 1 .. 100000 | Speed of a stage move, um/s. | 123 |
| `StageSettleMs` | Advanced | 20 | 0 .. 10000 | Time the stage stays busy after arriving, ms. | 124 |
| `StageLimitUm` | Advanced | 1000000 |  | Travel limit, +/- um around the origin. | 125 |

**Objective** (docs/micro-manager.md:127)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `ZernikePreset` | Basic | MixedRealisticObjective | `None`, `AstigmatismWeak`, `AstigmatismModerate`, `AstigmatismStrong`, `ComaWeak`, ... (13 values) | The objective's aberrations: a named Zernike set (sets ZernikeCoefficients). | 133 |
| `NA` | Advanced | 1.4 | 0.1 .. 1.7 | Numerical aperture (setting it by hand makes the turret position Custom). | 134 |
| `ImmersionIndex` | Advanced | 1.518 | 1 .. 2 | Refractive index of the immersion medium. | 135 |
| `Magnification` | Advanced | 100 | 1 .. 250 | The objective's magnification (the pixel size follows; with the tube length, the pupil's geometry: a beam's spot ... | 136 |
| `PsfKernelHalfWidthNm` | Advanced | 7000 | 100 .. 20000 | Half-width of the rendered PSF window (nm; a minimum, grown to cover the first Airy ring). | 137 |
| `PsfZRangeUm` | Advanced | 7 | 0.1 .. 20 | The z span of the PSF kernel (um): dyes further from focus use its end plane. | 138 |
| `PsfZStepUm` | Advanced | 0.1 | 0.01 .. 1 | The z step of the PSF kernel's planes (um). | 139 |
| `TubeLengthMm` | Expert | 200 | 50 .. 500 | The tube lens' focal length (mm): the objective's focal length is it over the magnification, the back focal ... | 140 |
| `ZernikeCoefficients` | Expert | 0 0 0 0 0.05 0.08 0 0.06 0 0 0 0 0.07... |  | The pupil's Zernike coefficients, OSA 0-27, in waves, space-separated (GibsonLanniZernike). | 141 |
| `WorkingDistanceUm` | Expert | 150 | 0 .. 9999 | Working distance (um; the JVM GibsonLanni model only). | 142 |

**EmissionPath** (docs/micro-manager.md:144)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `EmissionMagnification` | Basic | 0.667 | 0.1 .. 10 | Magnification between the objective and the camera (tube lens / relay; goes with the camera). | 150 |

**ExcitationFilter** (docs/micro-manager.md:152)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `CustomLoNm` | Expert | 635 | 300 .. 900 | The Custom excitation filter's lower edge (nm). | 158 |
| `CustomHiNm` | Expert | 645 | 300 .. 900 | The Custom excitation filter's upper edge (nm). | 159 |

**Dichroic** (docs/micro-manager.md:161)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `CustomEdgeNm` | Expert | 650 | 300 .. 900 | The Custom dichroic's edge (nm; a long pass). | 167 |

**EmissionFilter** (docs/micro-manager.md:169)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `CustomLoNm` | Expert | 657.5 | 300 .. 900 | The Custom emission filter's lower edge (nm). | 175 |
| `CustomHiNm` | Expert | 694.5 | 300 .. 900 | The Custom emission filter's upper edge (nm). | 176 |

**Lasers** (docs/micro-manager.md:178)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `Laser405KWcm2` | Basic | 0 | 0 .. 10 | Intensity of this laser line at the sample, kW/cm^2 (0 = off). | 184 |
| `Laser488KWcm2` | Basic | 0 | 0 .. 10 | Intensity of this laser line at the sample, kW/cm^2 (0 = off). | 185 |
| `Laser561KWcm2` | Basic | 1 | 0 .. 10 | Intensity of this laser line at the sample, kW/cm^2 (0 = off). | 186 |
| `Laser640KWcm2` | Basic | 1 | 0 .. 10 | Intensity of this laser line at the sample, kW/cm^2 (0 = off). | 187 |
| `Laser730KWcm2` | Basic | 0 | 0 .. 10 | Intensity of this laser line at the sample, kW/cm^2 (0 = off). | 188 |
| `Preset` | Basic | Auto | `None`, `Auto`, `dSTORM-640`, `dSTORM-561`, `dSTORM-488`, ... (19 values) | A light path (lasers + filter cube). Auto: the labelled targets' dyes' presets together (each laser line at its ... | 189 |
| `IlluminationProfile` | Basic | Gaussian | `Flat`, `Gaussian`, `FlatTop` | The excitation beam's cross-section: Flat, Gaussian or FlatTop (a disc with a soft edge). | 190 |
| `IlluminationFwhmPct` | Basic | 100 | 10 .. 300 | The beam's FWHM (Gaussian, FlatTop), % of the field of view's width. | 191 |
| `BfpPosition` | Basic | 0.95 | 0 .. 1.2 | Where the laser spot sits in the objective's back focal plane: 0 = its centre (epi), 1 = the critical angle; ... | 192 |
| `Pattern` | Basic | Off | `Off`, `SIM2D`, `SIM3D`, `LatticeSIM2D`, `LatticeSIM3D`, `Custom` | Structured illumination: the light as coherent beams in the back focal plane, the fringes stepping with the frame. ... | 193 |
| `IlluminationRegime` | Advanced (read-only) | HILO |  | Epi, HILO, TIRF, or Clipped (the spot beyond the pupil edge: no light) (read-only). | 194 |
| `IlluminationDepthNm` | Advanced (read-only) | 14973.57262 |  | TIRF: the evanescent field's 1/e intensity depth at the first label's main line; HILO: the sheet's thickness on ... | 195 |
| `CustomLineNm` | Advanced | 0 | 0 .. 1000 | Wavelength of an extra laser line (nm). | 196 |
| `CustomLineKWcm2` | Advanced | 0 | 0 .. 10 | Intensity of the extra line, kW/cm^2. | 197 |
| `ChamberHeightUm` | Advanced | 100 | 0 .. 1000 | Depth of the imager solution over the coverslip (um): the DNA-PAINT free-imager background is its column of light ... | 198 |
| `PatternPolarization` | Advanced | S | `S`, `P`, `Circular`, `LinearX`, `Unpolarized` | Every beam's polarization: S (across its plane of incidence: full fringe contrast; the lattice's x and y pairs ... | 199 |
| `PatternAnchor` | Advanced | Focus | `Focus`, `Coverslip` | The plane the beams are in phase at, which the pattern's axial structure is fixed to: Focus (a grating or SLM ... | 200 |
| `PatternPhases` | Advanced | 0 | 0 .. 64 | Phase steps per orientation (0 = the type's: 3, 5, 9, 13). | 201 |
| `PatternAngles` | Advanced | 0 | 0 .. 12 | Orientations per cycle, 180 / n degrees apart (0 = the type's: 3 for SIM2D and SIM3D, 1 for the lattices). | 202 |
| `PatternOrder` | Advanced | AngleMajor | `AngleMajor`, `PhaseMajor` | The frame program's order: AngleMajor (every phase of an orientation, then the next orientation) or PhaseMajor. | 203 |
| `PatternAngle0Deg` | Advanced | 0 | -180 .. 180 | The first orientation, degrees from the x axis. | 204 |
| `PatternPhase0` | Advanced | 0 | -100 .. 100 | Added to the phase index (fractional allowed): the pattern's starting phase. | 205 |
| `PatternCentreAmp` | Advanced | 1 | 0 .. 10 | The centre beam's field amplitude over the side beams' (SIM3D, LatticeSIM3D; 1, an estimate). | 206 |
| `PatternFrame` | Advanced (read-only) | 0 |  | The sample's pattern frame counter: the index the next taken frame has in the frame program (every taken frame ... | 207 |
| `PatternRestart` | Advanced | Sequence | `Sequence`, `Never` | When the pattern frame counter restarts at 0: at every sequence start (Live, an acquisition: its frames aligned ... | 208 |
| `PatternState` | Advanced (read-only) | no pattern |  | The frame program's state the next taken frame has: 'angle a phase p, frame f of N' (read-only). | 209 |
| `PatternPeriodNm` | Advanced (read-only) | -1 |  | The lateral fringe period of the pattern at the first label's main line (nm; the largest of several; -1 without a ... | 210 |
| `SpotRadiusUm` | Advanced (read-only) | 19.22916107 |  | The beam's spot in the back focal plane: the Gaussian spot's 1/e^2 radius (um) that makes the envelope of ... | 211 |
| `PatternPhaseDriftTurnsPerSqrtSec` | Expert | 0 | 0 .. 10 | Each beam's phase takes a random walk: its RMS after 1 s (turns; per seed and frame, as the sample drift). 0 = ... | 212 |
| `PatternPhaseDriftTurnsPerSec` | Expert | 0 | -100 .. 100 | Each beam's phase drifts at its phase step x this (turns/s): the pattern slides along its stepping direction. 0 = ... | 213 |
| `Beams` | Expert | 0.95 0 0 0 0 1 0 -999 0 0 0 |  | Every beam of the illumination, one row per beam, rows separated by ';', columns separated by spaces: ux uy spot ... | 214 |

**TransmittedLamp** (docs/micro-manager.md:216)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `IntensityPhotonsPerPxPerSec` | Basic | 80000 | 0 .. 1000000000 | Photons per pixel per second through an empty field. | 222 |
| `CondenserNA` | Advanced | 0.4 | 0 .. 1.5 | Condenser numerical aperture (the partial coherence of the illumination). | 223 |
| `WavelengthNm` | Advanced | 550 | 300 .. 1000 | The lamp's (filtered) wavelength, nm. | 224 |
| `UseObjectiveAberrations` | Expert | 1 | 0 .. 1 | 1: the detection pupil carries the objective's Zernike aberrations. | 225 |

**SampleHolder** (docs/micro-manager.md:227)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `DriftPreset` | Basic | Off | `Off`, `Low`, `Medium`, `High`, `Extreme`, `Custom` | How much the sample drifts: sets the xy and z drift speeds (0, 2, 5, 25, 250 nm/s) and random walks (0, 0.4, 1, 5, ... | 233 |
| `TimeWhileIdle` | Basic | Running | `Running`, `Paused` | Between acquisitions: Running = the sample drifts on and an opened lasers' shutter keeps lighting it (bleaching, ... | 234 |
| `MediumIndex` | Advanced | 1.337 | 1 .. 2 | Refractive index of the medium over the coverslip (BrightField; the critical angle of Lasers.BfpPosition). | 235 |
| `DriftXySpeedNmPerSec` | Advanced | 0 | 0 .. 1000 | Directed sample drift in xy, mean speed (nm/s). | 236 |
| `DriftZSpeedNmPerSec` | Advanced | 0 | 0 .. 1000 | Directed sample drift in z, mean speed (nm/s); its direction: DriftZDirection. | 237 |
| `DriftXyNmPerSqrtSec` | Advanced | 0 | 0 .. 200 | Random-walk drift in x and y: RMS displacement after 1 s (nm), per axis. | 238 |
| `DriftZNmPerSqrtSec` | Advanced | 0 | 0 .. 200 | Random-walk drift in z: RMS displacement after 1 s (nm). | 239 |
| `BackgroundPhotonsPerSec` | Advanced | 0 | 0 .. 200000 | Uniform background (autofluorescence, out-of-focus light), photons per pixel per second. | 240 |
| `BackgroundDecaySec` | Advanced | 0 | 0 .. 100000 | The background fades to 30% with this time constant (s; 0 = no fade). | 241 |
| `DriftXyAngleDeg` | Expert | -1 | -1 .. 360 | Direction of the directed xy drift (deg; -1 = random per seed). | 242 |
| `DriftZDirection` | Expert | Random | `Random`, `Up`, `Down` | Direction the z drift starts in: Up = away from the coverslip, Down = towards it, Random = per seed. | 243 |
| `DriftXyAngleWanderDeg` | Expert | 180 | 0 .. 180 | The xy drift direction swings slowly within +/- this (deg; 180 = any direction). | 244 |
| `DriftZAngleWanderDeg` | Expert | 90 | 0 .. 180 | The z drift swings within +/- this (deg): speed x cos(angle); 90 = between full speed and still, 180 = also back. | 245 |
| `DriftSpeedWanderPct` | Expert | 0 | 0 .. 100 | RMS wander of the drift speeds, % of the mean. | 246 |
| `DriftWanderTimeSec` | Expert | 60 | 0.1 .. 100000 | Correlation time of the wanders (s). | 247 |
| `PsfSampleIndex` | Expert | 1.518 | 1 .. 2 | Refractive index of the sample medium in the Gibson-Lanni PSF (= immersion: no mismatch). | 248 |
| `PsfSampleDepthNm` | Expert | 0 | -100000 .. 100000 | Depth of the emitters below the coverslip in the Gibson-Lanni PSF (nm). | 249 |

**CellField** (docs/micro-manager.md:251)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `Microtubules_Mode` | Basic | DNA-PAINT | `dSTORM`, `PALM`, `DNA-PAINT`, `WideField` | How the microtubules' dye emits (each target has its own): dSTORM, PALM, DNA-PAINT or WideField. A change sets the ... | 257 |
| `Microtubules_Label` | Basic | Typical | `Typical`, `ATTO655`, `ATTO542`, `Cy3B`, `Custom`, ... (9 values) | The label: Typical (the usual dye for this target's Mode), any dye with data in that mode (Dye1-3: the custom dyes ... | 258 |
| `NuclearPores_Mode` | Basic | DNA-PAINT | `dSTORM`, `PALM`, `DNA-PAINT`, `WideField` | How the nuclear pores' dye emits (each target has its own): dSTORM, PALM, DNA-PAINT or WideField. A change sets ... | 259 |
| `NuclearPores_Label` | Basic | Typical | `Typical`, `ATTO655`, `ATTO542`, `Cy3B`, `Custom`, ... (9 values) | The label: Typical (the usual dye for this target's Mode), any dye with data in that mode (Dye1-3: the custom dyes ... | 260 |
| `Microtubules_LabelingPct` | Advanced | 70 | 0 .. 100 | Labelled fraction of the microtubules' sites, % (a mode change sets its suggestion). | 261 |
| `Microtubules_ImagerNanoMol` | Advanced | 1 | 0 .. 10000 | DNA-PAINT imager concentration in the buffer, nanomolar: binding events per site per second = k_on x c, so it sets ... | 262 |
| `Microtubules_BoundTimeSec` | Advanced | 0.05 | 0.001 .. 100 | DNA-PAINT: mean time an imager stays bound to a docking site, s (exponential; half-time = 0.693 x this). A ... | 263 |
| `Microtubules_KonPerMolarPerSec` | Advanced | 1000000 | 0 .. 1000000000 | DNA-PAINT: imager association rate k_on, per molar per second; binding events per site per second = k_on x the ... | 264 |
| `Microtubules_Binder` | Advanced | IgG2-PAINT | `Legacy`, `IgG2-STORM`, `IgG1-STORM`, `IgG2-PAINT`, `IgG1-PAINT`, ... (9 values) | How the microtubules' dye is attached: the probe (antibodies, nanobody, SNAP/Halo tag, FP fusion; with or without ... | 265 |
| `NuclearPores_LabelingPct` | Advanced | 60 | 0 .. 100 | Labelled fraction of the nuclear pores' sites, % (a mode change sets its suggestion). | 266 |
| `NuclearPores_ImagerNanoMol` | Advanced | 2.5 | 0 .. 10000 | DNA-PAINT imager concentration in the buffer, nanomolar: binding events per site per second = k_on x c, so it sets ... | 267 |
| `NuclearPores_BoundTimeSec` | Advanced | 0.05 | 0.001 .. 100 | DNA-PAINT: mean time an imager stays bound to a docking site, s (exponential; half-time = 0.693 x this). A ... | 268 |
| `NuclearPores_KonPerMolarPerSec` | Advanced | 1000000 | 0 .. 1000000000 | DNA-PAINT: imager association rate k_on, per molar per second; binding events per site per second = k_on x the ... | 269 |
| `NuclearPores_Binder` | Advanced | SNAP-Halo | `Legacy`, `IgG2-STORM`, `IgG1-STORM`, `IgG2-PAINT`, `IgG1-PAINT`, ... (9 values) | How the nuclear pores' dye is attached: the probe (antibodies, nanobody, SNAP/Halo tag, FP fusion; with or without ... | 270 |
| `NuclearLamina_Mode` | Advanced | DNA-PAINT | `dSTORM`, `PALM`, `DNA-PAINT`, `WideField` | How the nuclear lamina' dye emits (each target has its own): dSTORM, PALM, DNA-PAINT or WideField. A change sets ... | 271 |
| `NuclearLamina_Label` | Advanced | None | `Typical`, `ATTO655`, `ATTO542`, `Cy3B`, `Custom`, ... (9 values) | The label: Typical (the usual dye for this target's Mode), any dye with data in that mode (Dye1-3: the custom dyes ... | 272 |
| `NuclearLamina_LabelingPct` | Advanced | 70 | 0 .. 100 | Labelled fraction of the nuclear lamina' sites, % (a mode change sets its suggestion). | 273 |
| `NuclearLamina_ImagerNanoMol` | Advanced | 2.5 | 0 .. 10000 | DNA-PAINT imager concentration in the buffer, nanomolar: binding events per site per second = k_on x c, so it sets ... | 274 |
| `NuclearLamina_BoundTimeSec` | Advanced | 0.05 | 0.001 .. 100 | DNA-PAINT: mean time an imager stays bound to a docking site, s (exponential; half-time = 0.693 x this). A ... | 275 |
| `NuclearLamina_KonPerMolarPerSec` | Advanced | 1000000 | 0 .. 1000000000 | DNA-PAINT: imager association rate k_on, per molar per second; binding events per site per second = k_on x the ... | 276 |
| `NuclearLamina_Binder` | Advanced | IgG2-PAINT | `Legacy`, `IgG2-STORM`, `IgG1-STORM`, `IgG2-PAINT`, `IgG1-PAINT`, ... (9 values) | How the nuclear lamina' dye is attached: the probe (antibodies, nanobody, SNAP/Halo tag, FP fusion; with or ... | 277 |
| `CellDiameterMinUm` | Advanced | 25 | 5 .. 100 | Smallest cell diameter, um. | 278 |
| `CellDiameterMaxUm` | Advanced | 35 | 5 .. 100 | Largest cell diameter, um. | 279 |
| `Occupancy` | Advanced | 0.33 | 0.05 .. 1 | Fraction of the coverslip covered by cells. | 280 |
| `MicrotubuleDensityPerUm2` | Advanced | 0.9 | 0 .. 2 | Microtubule density, per um^2 of cell. | 281 |
| `NuclearPoreDensityPerUm2` | Advanced | 8 | 0 .. 30 | Nuclear pore complexes per um^2 of nuclear envelope, over the whole envelope (8; measured 5-8.6 in HeLa and U2OS ... | 282 |
| `NuclearLaminaDensityPerUm2` | Advanced | 2000 | 100 .. 10000 | Nuclear lamina points per um^2 of nuclear envelope, uniform by area (2000, an estimate: a random stand-in for the ... | 283 |
| `IndexCytoplasm` | Advanced | 1.35 | 1 .. 2 | Refractive index of the cytoplasm (BrightField). | 284 |
| `IndexNucleus` | Advanced | 1.35 | 1 .. 2 | Refractive index of the nucleus (BrightField). | 285 |
| `IndexMicrotubule` | Advanced | 1.48 | 1 .. 2 | Refractive index of a microtubule (BrightField). | 286 |
| `Microtubules_BinderNm` | Expert | -1 | -1 .. 1000 | The probe's length from the binding site, outward along the structure's axis, nm (-1 = the Binder preset's). | 287 |
| `Microtubules_BinderFlexNm` | Expert | -1 | -1 .. 1000 | The probe's flexibility: its end lies in a ball of this radius, nm (-1 = the preset's). | 288 |
| `Microtubules_LinkerMinNm` | Expert | -1 | -1 .. 1000 | Shortest chemical linker from the probe to the dye, nm (-1 = the preset's). | 289 |
| `Microtubules_LinkerMaxNm` | Expert | -1 | -1 .. 1000 | Longest linker, nm (uniform in volume between the two; -1 = the preset's). | 290 |
| `NuclearPores_BinderNm` | Expert | -1 | -1 .. 1000 | The probe's length from the binding site, outward along the structure's axis, nm (-1 = the Binder preset's). | 291 |
| `NuclearPores_BinderFlexNm` | Expert | -1 | -1 .. 1000 | The probe's flexibility: its end lies in a ball of this radius, nm (-1 = the preset's). | 292 |
| `NuclearPores_LinkerMinNm` | Expert | -1 | -1 .. 1000 | Shortest chemical linker from the probe to the dye, nm (-1 = the preset's). | 293 |
| `NuclearPores_LinkerMaxNm` | Expert | -1 | -1 .. 1000 | Longest linker, nm (uniform in volume between the two; -1 = the preset's). | 294 |
| `NuclearLamina_BinderNm` | Expert | -1 | -1 .. 1000 | The probe's length from the binding site, outward along the structure's axis, nm (-1 = the Binder preset's). | 295 |
| `NuclearLamina_BinderFlexNm` | Expert | -1 | -1 .. 1000 | The probe's flexibility: its end lies in a ball of this radius, nm (-1 = the preset's). | 296 |
| `NuclearLamina_LinkerMinNm` | Expert | -1 | -1 .. 1000 | Shortest chemical linker from the probe to the dye, nm (-1 = the preset's). | 297 |
| `NuclearLamina_LinkerMaxNm` | Expert | -1 | -1 .. 1000 | Longest linker, nm (uniform in volume between the two; -1 = the preset's). | 298 |
| `ChunkSizeUm` | Expert | 26 | 4 .. 200 | Size of a packing block, um. | 299 |
| `FocusHeightUm` | Expert | 0 | -10 .. 10 | Extra focus offset above the coverslip, um. | 300 |
| `ZRangeUm` | Expert | 7 | 0 .. 50 | Total z slab around the focal plane whose dyes are rendered, um (0 = all). | 301 |
| `NucBaseMinUm` | Expert | 0.4 | 0 .. 2 | Nucleus base height, minimum (um). | 302 |
| `NucBaseMaxUm` | Expert | 0.9 | 0 .. 2 | Nucleus base height, maximum (um). | 303 |
| `NucIrregMin` | Expert | 0.03 | 0 .. 0.3 | Nucleus outline irregularity, minimum. | 304 |
| `NucIrregMax` | Expert | 0.2 | 0 .. 0.3 | Nucleus outline irregularity, maximum. | 305 |
| `NucBendMin` | Expert | 0 | 0 .. 1 | Nucleus kidney bend, minimum. | 306 |
| `NucBendMax` | Expert | 0.3 | 0 .. 1 | Nucleus kidney bend, maximum. | 307 |
| `NucSmooth` | Expert | 2.5 | 0 .. 4 | Nucleus outline smoothness (spectral exponent). | 308 |
| `NucThickIrreg` | Expert | 0.1 | 0 .. 0.4 | Nucleus thickness irregularity. | 309 |
| `NucAsym` | Expert | 0.5 | -0.9 .. 0.9 | Nucleus base widening. | 310 |
| `NucWidestMin` | Expert | 0.2 | 0 .. 1 | Height of the nucleus' widest point, minimum (fraction). | 311 |
| `NucWidestMax` | Expert | 0.4 | 0 .. 1 | Height of the nucleus' widest point, maximum (fraction). | 312 |
| `MicrotubuleStartDecayPct` | Expert | 1.6 | 0.05 .. 10 | Microtubule starts: decay length, % of the cell radius. | 313 |
| `MicrotubuleEndDecayPct` | Expert | 20 | 0.5 .. 50 | Microtubule ends: decay length, % of the cell radius. | 314 |
| `MicrotubuleDirKappa` | Expert | 1.5 | 0 .. 10 | Microtubule direction concentration (von Mises kappa). | 315 |
| `NuclearPoreMinDistNm` | Expert | 180 | 0 .. 500 | Smallest centre distance of two pores, nm (180; a pore is about 120 across). | 316 |
| `NuclearPoreRadiusNm` | Expert | 53.5 | 20 .. 150 | Radius of a pore's Nup96 rings, nm. | 317 |
| `NuclearPoreRingSepNm` | Expert | 50 | 0 .. 150 | Distance between a pore's cytoplasmic and nucleoplasmic ring, nm. | 318 |
| `NuclearPoreCornerSpreadNm` | Expert | 12 | 0 .. 30 | Diameter of the arc of 4 Nup96 at each of a ring's 8 corners, nm. | 319 |
| `NuclearLaminaPoreExclusionNm` | Expert | 40 | 0 .. 300 | Diameter of the lamina-free disc around each nuclear pore's centre, nm (40). | 320 |
| `Packing` | Expert | On | `On`, `Off` | Relax the cells into a packed field (Off: their seeded positions). | 321 |
| `AbsorptionPerUm` | Expert | 0 | 0 .. 100 | Absorption of the cell material, per um (0 = unstained). | 322 |
| `Microtubules_Orientation` | Expert | Free | `Free`, `Fixed`, `Random` | Dipole orientation of the microtubules' dyes. | 323 |
| `Microtubules_OrientPolarDeg` | Expert | 90 | 0 .. 180 | Fixed dipole: polar angle. | 324 |
| `Microtubules_OrientAzimuthDeg` | Expert | 0 | -360 .. 360 | Fixed dipole: azimuth. | 325 |
| `Microtubules_WobbleConeDeg` | Expert | 0 | 0 .. 90 | Dipole wobble cone half-angle. | 326 |
| `Microtubules_Motion` | Expert | Static | `Static` | The dyes' motion. | 327 |
| `NuclearPores_Orientation` | Expert | Free | `Free`, `Fixed`, `Random` | Dipole orientation of the nuclear pores' dyes. | 328 |
| `NuclearPores_OrientPolarDeg` | Expert | 90 | 0 .. 180 | Fixed dipole: polar angle. | 329 |
| `NuclearPores_OrientAzimuthDeg` | Expert | 0 | -360 .. 360 | Fixed dipole: azimuth. | 330 |
| `NuclearPores_WobbleConeDeg` | Expert | 0 | 0 .. 90 | Dipole wobble cone half-angle. | 331 |
| `NuclearPores_Motion` | Expert | Static | `Static` | The dyes' motion. | 332 |
| `NuclearLamina_Orientation` | Expert | Free | `Free`, `Fixed`, `Random` | Dipole orientation of the nuclear lamina' dyes. | 333 |
| `NuclearLamina_OrientPolarDeg` | Expert | 90 | 0 .. 180 | Fixed dipole: polar angle. | 334 |
| `NuclearLamina_OrientAzimuthDeg` | Expert | 0 | -360 .. 360 | Fixed dipole: azimuth. | 335 |
| `NuclearLamina_WobbleConeDeg` | Expert | 0 | 0 .. 90 | Dipole wobble cone half-angle. | 336 |
| `NuclearLamina_Motion` | Expert | Static | `Static` | The dyes' motion. | 337 |

**Nanorulers** (docs/micro-manager.md:339)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `Docking_Mode` | Basic | DNA-PAINT | `dSTORM`, `PALM`, `DNA-PAINT`, `WideField` | How the docking strands' dye emits (each target has its own): dSTORM, PALM, DNA-PAINT or WideField. A change sets ... | 345 |
| `Docking_Label` | Basic | Typical | `Typical`, `ATTO655`, `ATTO542`, `Cy3B`, `Custom`, ... (9 values) | The label: Typical (the usual dye for this target's Mode), any dye with data in that mode (Dye1-3: the custom dyes ... | 346 |
| `Design` | Basic | Nanoruler | `Nanoruler`, `TUDelftLogo` | The DNA-origami design (data/origami/designs.json): Nanoruler = a 13 nm rod with three spots of docking strands ... | 347 |
| `SpacingNm` | Basic | 80 | `640`, `320`, `160`, `80`, `40`, ... (8 values) | Distance between neighbouring spots of docking strands, nm; the origami grows or shrinks with it (the nanoruler ... | 348 |
| `DensityPerUm2` | Basic | 1.2 | 0 .. 50 | Molecules per um^2 of coverslip, before the minimum spacing thins them. | 349 |
| `StrandsPerSpot` | Basic | 5 | 1 .. 5 | Docking strands per spot: ring positions 1..N of the nanoruler's 5 carry one (a 2D origami has 1). | 350 |
| `Docking_LabelingPct` | Advanced | 80 | 0 .. 100 | Labelled fraction of the docking strands' sites, % (a mode change sets its suggestion). | 351 |
| `Docking_ImagerNanoMol` | Advanced | 20 | 0 .. 10000 | DNA-PAINT imager concentration in the buffer, nanomolar: binding events per site per second = k_on x c, so it sets ... | 352 |
| `Docking_BoundTimeSec` | Advanced | 0.2885390082 | 0.001 .. 100 | DNA-PAINT: mean time an imager stays bound to a docking site, s (exponential; half-time = 0.693 x this). A ... | 353 |
| `Docking_KonPerMolarPerSec` | Advanced | 1000000 | 0 .. 1000000000 | DNA-PAINT: imager association rate k_on, per molar per second; binding events per site per second = k_on x the ... | 354 |
| `Bending` | Advanced | On | `On`, `Off` | On: the rod bends in the coverslip plane as a worm-like chain (PersistenceLengthNm); Off: rigid. | 355 |
| `PersistenceLengthNm` | Advanced | 1500 | 10 .. 100000 | Bending persistence length, nm (an estimate: measured helix bundles 740 nm - 8.2 um). | 356 |
| `MinSpacingNm` | Advanced | 0 | 0 .. 5000 | No two molecule centres closer than this, nm (0 = no thinning). | 357 |
| `AttachHeightNm` | Advanced | 7 | 0 .. 1000 | Height of the rod's bottom above the glass (the surface coating), nm. | 358 |
| `LinkerNm` | Advanced | 3 | 0 .. 50 | A dye lies within this distance of its strand's anchor, outward, nm. | 359 |
| `Roll` | Advanced | Uniform | `Uniform`, `Fixed` | How each rod landed about its own axis: Uniform = a random roll each, Fixed = RollDeg. | 360 |
| `RollDeg` | Advanced | 0 | -360 .. 360 | The fixed roll (Roll = Fixed), deg. | 361 |
| `KeepHeights` | Expert | Off | `On`, `Off` | Off (2D): every strand at the rod axis height; On: the ring's own heights (3D, not validated yet). | 362 |
| `Docking_Orientation` | Expert | Free | `Free`, `Fixed`, `Random` | Dipole orientation of the docking strands' dyes. | 363 |
| `Docking_OrientPolarDeg` | Expert | 90 | 0 .. 180 | Fixed dipole: polar angle. | 364 |
| `Docking_OrientAzimuthDeg` | Expert | 0 | -360 .. 360 | Fixed dipole: azimuth. | 365 |
| `Docking_WobbleConeDeg` | Expert | 0 | 0 .. 90 | Dipole wobble cone half-angle. | 366 |
| `Docking_Motion` | Expert | Static | `Static` | The dyes' motion. | 367 |

**Fiducials** (docs/micro-manager.md:369)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `Type` | Basic | Gold | `Gold`, `TetraSpeck`, `FluoSpheresOrange`, `FluoSpheresRed`, `FluoSpheresDarkRed`, ... (7 values) | The bead (data/fiducials, balinovic2019): Gold (100 nm, photoluminescence + scattered laser light), TetraSpeck ... | 375 |
| `DensityPerUm2` | Basic | 0 | 0 .. 100 | Beads per um^2 of coverslip, placed at random (Poisson: doublets happen); 0 = no beads. | 376 |
| `Height` | Basic | OnTop | `Coverslip`, `OnTop`, `Layer` | Where the beads sit: Coverslip (on the glass, also under cells), OnTop (on the sample's surface; not on the bead ... | 377 |
| `AggregationPct` | Basic | 0 | 0 .. 90 | The chance a bead is stuck to the next one, %: clumps of touching beads, n beads with probability (1 - p) p^(n-1) ... | 378 |
| `DiameterNm` | Advanced | 100 | 10 .. 2000 | Mean bead diameter, nm (brightness ~ d^3: the dyes scale with the volume; the image is the PSF of the solid ... | 379 |
| `DiameterCvPct` | Advanced | 12 | 0 .. 50 | Bead-to-bead diameter spread, % (normal; an estimate). | 380 |
| `LayerUm` | Advanced | 10 | 0 .. 1000 | The gel layer's thickness (Height = Layer), um. | 381 |
| `PsfZRangeUm` | Advanced | 14 | 0.1 .. 40 | Span of the beads' PSF z stack, um (Objective.PsfZRangeUm is the molecules'): a bead far off focus, on top of the ... | 382 |
| `FarDefocus` | Expert | On | `On`, `Off` | On: a bead beyond its PSF z stack is a blur growing with the defocus (a Gaussian matched to the stack's last ... | 383 |
| `BleachHalfTimeSec` | Expert | 288 | 0 .. 1000000000 | A bead's fluorescence half-time at BleachRefKWcm2 at its dye's excitation peak, s (an estimate: 288 s; ~ 1 / the ... | 384 |
| `BleachRefKWcm2` | Expert | 1 | 1e-06 .. 1000 | The intensity the half-time is given at, kW/cm^2. | 385 |
| `DyeCount` | Expert | -1 | -1 .. 1000000000 | Equivalent dyes (eps 1e5, QY 0.5) per bead of the type's reference diameter, every component; -1 = the type's ... | 386 |
| `BlockingOD` | Expert | 8 | 0 .. 12 | The emission path blocks a laser line by at least this optical density (gold's scattered laser light; ideal ... | 387 |

**FluorescentSlide** (docs/micro-manager.md:389)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `ThicknessUm` | Basic | 5 | 0 .. 1000 | The dye layer's thickness on the coverslip, um (5 um: the light of every height reaches the camera, collected ... | 395 |
| `Dye` | Basic | Mix | `Mix`, `AF647`, `AF532`, `Cy5`, `ATTO655`, ... (15 values) | The layer's dye: Mix (TetraSpeck's four components, blue, green, orange and dark red, each at ... | 396 |
| `ConcentrationMicroMolar` | Basic | 10 | 0 .. 10000 | Each dye's concentration in the layer, uM (an estimate: 10 uM, ~8800 photons per pixel per 50 ms frame at the ... | 397 |
| `BleachHalfTimeSec` | Basic | 900 | 0 .. 1000000000 | The layer's fluorescence half-time at 1 kW/cm^2 at its dye's excitation peak, s (an estimate: 900 s; ~ 1 / the ... | 398 |

**Fluorophores** (docs/micro-manager.md:400)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `Microtubules_EffectiveDye` | Advanced (read-only) | ATTO655 (DNA-PAINT) |  | The dye and mode the microtubules' label resolves to (Typical: the usual dye for the mode; read-only). | 406 |
| `Microtubules_DetectedPct` | Advanced (read-only) | 70.20774444 |  | The microtubules' dye: % of its emission the light path detects (read-only). | 407 |
| `Microtubules_EmissionNm` | Advanced (read-only) | 697.8311128 |  | The microtubules' dye: effective detected wavelength, nm (the PSF's; read-only). | 408 |
| `Microtubules_PhotonsPerSecOn` | Advanced (read-only) | 74270.55856 |  | The microtubules' dye: detected photons per second while ON (read-only). | 409 |
| `NuclearPores_EffectiveDye` | Advanced (read-only) | Cy3B (DNA-PAINT) |  | The dye and mode the nuclear pores' label resolves to (Typical: the usual dye for the mode; read-only). | 410 |
| `NuclearPores_DetectedPct` | Advanced (read-only) | 49.42111786 |  | The nuclear pores' dye: % of its emission the light path detects (read-only). | 411 |
| `NuclearPores_EmissionNm` | Advanced (read-only) | 607.3777953 |  | The nuclear pores' dye: effective detected wavelength, nm (the PSF's; read-only). | 412 |
| `NuclearPores_PhotonsPerSecOn` | Advanced (read-only) | 136746.8708 |  | The nuclear pores' dye: detected photons per second while ON (read-only). | 413 |
| `NuclearLamina_EffectiveDye` | Advanced (read-only) | Cy3B (DNA-PAINT) |  | The dye and mode the nuclear lamina' label resolves to (Typical: the usual dye for the mode; read-only). | 414 |
| `NuclearLamina_DetectedPct` | Advanced (read-only) | 0 |  | The nuclear lamina' dye: % of its emission the light path detects (read-only). | 415 |
| `NuclearLamina_EmissionNm` | Advanced (read-only) | 0 |  | The nuclear lamina' dye: effective detected wavelength, nm (the PSF's; read-only). | 416 |
| `NuclearLamina_PhotonsPerSecOn` | Advanced (read-only) | 0 |  | The nuclear lamina' dye: detected photons per second while ON (read-only). | 417 |
| `Docking_EffectiveDye` | Advanced (read-only) | ATTO655 (DNA-PAINT) |  | The dye and mode the docking strands' label resolves to (Typical: the usual dye for the mode; read-only). | 418 |
| `Docking_DetectedPct` | Advanced (read-only) | 0 |  | The docking strands' dye: % of its emission the light path detects (read-only). | 419 |
| `Docking_EmissionNm` | Advanced (read-only) | 0 |  | The docking strands' dye: effective detected wavelength, nm (the PSF's; read-only). | 420 |
| `Docking_PhotonsPerSecOn` | Advanced (read-only) | 0 |  | The docking strands' dye: detected photons per second while ON (read-only). | 421 |
| `Dye1_Source` | Expert | AF647 | `AF647`, `AF532`, `Cy5`, `ATTO655`, `ATTO542`, ... (14 values) | The library dye this custom dye starts from. | 422 |
| `Dye1_FluorescentPct` | Expert | 100 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 423 |
| `Dye1_Qy` | Expert | 0.33 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 424 |
| `Dye1_ExtCoeff` | Expert | 270000 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 425 |
| `Dye1_OnSec` | Expert | 0.02650544377 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 426 |
| `Dye1_OffSec` | Expert | 52.9843821 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 427 |
| `Dye1_BleachProb` | Expert | 0.07142857143 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 428 |
| `Dye1_InitialOnSec` | Expert | 2 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 429 |
| `Dye1_Activation405` | Expert | 60 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 430 |
| `Dye1_SpontActivation` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 431 |
| `Dye1_Primed` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 432 |
| `Dye1_PrePhotonBudget` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 433 |
| `Dye1_PhotonCv` | Expert | 0.5 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 434 |
| `Dye1_PhotonBudget` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 435 |
| `Dye2_Source` | Expert | mEos3.2 | `AF647`, `AF532`, `Cy5`, `ATTO655`, `ATTO542`, ... (14 values) | The library dye this custom dye starts from. | 436 |
| `Dye2_FluorescentPct` | Expert | 60 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 437 |
| `Dye2_Qy` | Expert | 0.55 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 438 |
| `Dye2_ExtCoeff` | Expert | 32200 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 439 |
| `Dye2_OnSec` | Expert | 0.05 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 440 |
| `Dye2_OffSec` | Expert | 0.5 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 441 |
| `Dye2_BleachProb` | Expert | 0.5 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 442 |
| `Dye2_InitialOnSec` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 443 |
| `Dye2_Activation405` | Expert | 1 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 444 |
| `Dye2_SpontActivation` | Expert | 1e-05 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 445 |
| `Dye2_Primed` | Expert | 0.01 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 446 |
| `Dye2_PrePhotonBudget` | Expert | 200000 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 447 |
| `Dye2_PhotonCv` | Expert | 0.5 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 448 |
| `Dye2_PhotonBudget` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 449 |
| `Dye3_Source` | Expert | mEGFP | `AF647`, `AF532`, `Cy5`, `ATTO655`, `ATTO542`, ... (14 values) | The library dye this custom dye starts from. | 450 |
| `Dye3_FluorescentPct` | Expert | 80 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 451 |
| `Dye3_Qy` | Expert | 0.6 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 452 |
| `Dye3_ExtCoeff` | Expert | 56000 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 453 |
| `Dye3_OnSec` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 454 |
| `Dye3_OffSec` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 455 |
| `Dye3_BleachProb` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 456 |
| `Dye3_InitialOnSec` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 457 |
| `Dye3_Activation405` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 458 |
| `Dye3_SpontActivation` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 459 |
| `Dye3_Primed` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 460 |
| `Dye3_PrePhotonBudget` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 461 |
| `Dye3_PhotonCv` | Expert | 0 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 462 |
| `Dye3_PhotonBudget` | Expert | 100000 |  | A field of this custom dye (a library value until edited; 0 where it does not apply). | 463 |

**Renderer** (docs/micro-manager.md:465)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|
| `Quality` | Basic | Realistic | `Fast`, `Realistic`, `Exhaustive`, `Custom` | Speed vs fidelity: Fast, Realistic (the reference settings) or Exhaustive. Custom: set by hand. | 471 |
| `UseGpu` | Advanced | On | `On`, `Off` | Render on the GPU (Direct3D 11) where a path exists; GpuStatus says which is used. | 472 |
| `GpuStatus` | Advanced (read-only) | Not used yet |  | What the camera renders on, or why the CPU (read-only). | 473 |
| `DiskCache` | Advanced | Cells | `Off`, `Cells`, `CellsAndPsf` | Keep packed cells (and the PSF kernel, ~200 MB) in the per-user cache directory between sessions. | 474 |
| `PsfModel` | Expert | GibsonLanniZernike | `Gaussian`, `RichardsWolf`, `GibsonLanni`, `GibsonLanniZernike` | The PSF model (GibsonLanniZernike: scalar Gibson-Lanni + Zernike pupil; RichardsWolf/GibsonLanni: JVM). | 475 |
| `PsfOversampling` | Expert | 6 | 1 .. 16 | PSF kernel samples per camera pixel (at most: PsfMaxSampleNm lowers it for a small pixel). | 476 |
| `PsfMaxSampleNm` | Expert | 15 | 0 .. 1000 | The PSF kernel's samples are made only as fine as keeps them at most this far apart, nm: samples per pixel = ... | 477 |
| `PsfInterp` | Expert | Cubic | `Nearest`, `Linear`, `Cubic`, `Fft` | Sub-pixel placement of the PSF (Fft: exact, slow, CPU only). | 478 |
| `PsfHaloCut` | Expert | 3e-06 | 0 .. 0.001 | Blink splats leave out camera pixels below this share of the emitter's photons (Quality: Fast 1e-5, Realistic ... | 479 |
| `PsfPupilSamples` | Expert | 0 | 0 .. 1024 | GibsonLanniZernike pupil samples per axis (0: as many as the kernel window needs; 64: webSMLM's, folds light back ... | 480 |
| `PsfGeneratorJavaHome` | Expert |  |  | JRE/JDK root for the JVM PSF models (empty: auto-detect; read once per process). | 481 |
| `WideFieldUpscaling` | Expert | 1 | 1 .. 4 | Mean-field grid cells per pixel (WideField-mode populations). | 482 |
| `WideFieldZPlaneNm` | Expert | 25 | 5 .. 500 | Mean-field dye planes, nm apart. | 483 |
| `BrightFieldQuality` | Expert | 3 | 1 .. 4 | BrightField level 1-4 (sources, samples, slice step unless set below). | 484 |
| `BrightFieldSources` | Expert | 0 | 0 .. 1024 | Condenser source points (0 = the quality's). | 485 |
| `BrightFieldUpscaling` | Expert | 0 | 0 .. 8 | BrightField grid cells per pixel, a minimum (0 = the quality's). | 486 |
| `BrightFieldGeometrySamples` | Expert | 0 | 0 .. 16 | Geometry samples per grid cell (0 = the quality's). | 487 |
| `BrightFieldSliceUm` | Expert | -1 | -1 .. 5 | Multislice step, um (0 = one thin screen, -1 = the quality's). | 488 |
| `MeanFieldDensityPerUm2` | Expert | 20 | 0 .. 1000000 | Continuous populations denser than this render mean-field. | 489 |
| `MeanFieldSlabNm` | Expert | 500 | 0 .. 10000 | The density's z slab, nm. | 490 |
| `MeanFieldMaxEmitters` | Expert | 5000 | 0 .. 1000000000 | Populations with more emitters than this render mean-field. | 491 |
| `BlinkBinnedDensityPerUm2` | Expert | 12.5 | 0 .. 1000000000 | A frame's blinks render binned (the same blinks on a sub-pixel grid, FFT-convolved: approximate SMLM, the cost per ... | 492 |
| `BlinkBinnedMaxEmitters` | Expert | 1000000000 | 0 .. 1000000000 | And binned above this many ON emitters in the frame. | 493 |
| `BlinkBinnedUpscale` | Expert | 2 | 1 .. 8 | Cells of the binned grid per pixel, per axis (a blink is snapped to +-half a cell). | 494 |
| `BlinkMinPhotons` | Expert | 50 | 0 .. 1000000 | A blink with fewer detected photons than this in a frame is not splatted in that frame (Quality: Fast 100, ... | 495 |
| `BeadClumpsAsOne` | Expert | On | `On`, `Off` | On: a clump of fiducial beads is drawn as one bead of their volume at their centre of mass with their light ... | 496 |
| `PatternOnContinuousDyes` | Expert | Off | `On`, `Off` | Under a structured pattern (Lasers.Pattern): On, the blink modes' continuous dyes (dSTORM's initial ON, PALM's pre ... | 497 |
| `BlinkMeanFieldDensityPerUm2` | Expert | 1000000000 | 0 .. 1000000000 | A frame's blinks render mean-field (no blinks drawn: each dye's expected ON time; the blinking itself is lost) ... | 498 |
| `BlinkMeanFieldMaxEmitters` | Expert | 1000000000 | 0 .. 1000000000 | And mean-field above this many expected ON emitters in the z range. 1e9 = never. | 499 |
| `WriteScopeSpecTo` | Expert |  |  | Set to a file path: writes the engine spec of the current settings and stage pose there (insiliscope_cli --spec ... | 500 |

**For tests only** (docs/micro-manager.md:502)

| Property | Tier | Default | Range / values | Meaning (trimmed) | Line |
|---|---|---|---|---|---|

**For tests only** (docs/micro-manager.md:502; created only with the environment variable `ISC_TEST=1`, never by `Detail`)

| Device | Property | Meaning | Line |
|---|---|---|---|
| `Camera` | `Test_AcqMode` | (no help text) | 509 |
| `Camera` | `Test_DriftNm` | (no help text) | 510 |
| `Camera` | `Test_EndOfStackReached` | (no help text) | 511 |
| `Camera` | `Test_GenerateStack` | (no help text) | 512 |
| `Camera` | `Test_LivePrefetchMs` | (no help text) | 513 |
| `Camera` | `Test_LiveRenderMs` | (no help text) | 514 |
| `Camera` | `Test_ProfileCollect` | (no help text) | 515 |
| `Camera` | `Test_ProfileWriteTo` | (no help text) | 516 |
| `Camera` | `Test_StackGenerationStatus` | (no help text) | 517 |
| `Camera` | `Test_StackLength` | (no help text) | 518 |
| `Renderer` | `Test_GpuStatus` | GpuStatus at any Detail (read-only). | 519 |
| `Renderer` | `Test_WriteRegistryTo` | Set to a file path: writes every row of the property registry there as JSON (the reference docs). | 520 |
