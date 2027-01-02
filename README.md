# webSMLM

A browser-based tool for **single-molecule localization microscopy (SMLM)**. It loads a
raw image stack, detects and localizes single emitters, and reconstructs a
super-resolution image in the browser. Image analysis stays local. The optional
assistant can send questions, measurements and image snapshots to a model you choose.

> Status: proof-of-concept. Not a validated replacement for established SMLM
> packages, but a fast, zero-install way to try localization on your own data.

[![Launch webSMLM](https://img.shields.io/badge/Launch-webSMLM-brightgreen?logo=googlechrome&logoColor=white)](https://hohlbeinlab.github.io/webSMLM/webSMLM.html)
[![License: MIT](https://img.shields.io/badge/License-MIT-lightgrey.svg)](https://opensource.org/licenses/MIT)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.21445041.svg)](https://doi.org/10.5281/zenodo.21445041)
[![Documentation Status](https://readthedocs.org/projects/websmlm/badge/?version=latest)](https://websmlm.readthedocs.io/en/latest/?badge=latest)

## Quick start

**Option A — just run it.** Download `webSMLM.html` and open it in any modern
browser (double-click works; no internet, no install, no server). Everything
needed is inside that one file.

**Option B — hosted.** Open the published version, served via GitHub Pages:
<https://hohlbeinlab.github.io/webSMLM/webSMLM.html>.

This README's **Guided workflow** below covers the essentials. For the full
reference — every button, control, parameter and module, plus the settings/
calibration/CSV file formats and the headless API — see the
[webSMLM documentation on Read the Docs](https://websmlm.readthedocs.io/en/latest/).
The app's own **Quick guide** button (sidebar) has the same walkthrough
in-app, plus acknowledgements and licence.

## Guided workflow

1. **Get data.** Click **Load data** for a real `.tif`/`.tiff` stack (or
   a native Nikon `.nd2` or camera-generated `.fits` file — the same button
   also accepts a CSV previously written by **Save data**), or **Simulate
   movie** for a test dataset with a known answer (open **Simulation 2D-3D SMLM** to
   choose the structure, density and physics; **Compare to GT** then grades
   your analysis against it).
2. **Set detection & fit.** Pick a **Fit method** first — the relevant
   parameters follow it. **Phasor** is the simplest and fastest fit (no iteration);
   **Gaussian (LS)** and **Gaussian (MLE)** are more precise, with
   MLE reporting a proper per-localization CRLB uncertainty and covering
   spherical, elliptical, 3D-astigmatic and rotated-elliptical (sSMLM)
   variants — see the **Fit method** popup and the full docs for when to use
   which. Adjust **Threshold (k·σ_noise)** if too many/few spots are boxed in
   the raw view, and set **σ_PSF** to match your spot size.
3. **Localize.** The raw view refreshes live with detected ROIs (green boxes)
   and accepted localizations as the run progresses; the right panel builds
   the super-resolution image.
4. **Explore the result.** Set **Pixel size (nm)** (e.g. 100 or 160) — it
   defines the physical scale for the scale bar and export. Change
   **Magnification**/**σ_render** to re-render instantly (no refit). Scroll
   or pinch to zoom, drag to pan, double-click/tap to reset.
5. **Optional extras.** Each remaining sidebar section is a self-contained
   add-on, opened as needed: **Gain, offset & 3D calibration** calibrates
   real camera photon units and fits an astigmatic width-vs-z
   curve for 3D localization; **Drift correction & precision** removes
   sample drift (AIM or cross correlation) and reports NeNA/FRC; **Pairing
   of localisations** pairs 0th/1st-order localizations from a diffraction
   grating (or a prism-split donor/acceptor pair); **Time traces and FRET**
   finds sites of interest, pairs donor/acceptor channels and reads out
   DD/DA/AA intensity-vs-time traces; **Single-particle tracking** links
   per-frame localizations into trajectories and estimates diffusion
   coefficients; optionally load a separate source image there for watershed
   cell segmentation of the same field of view. Adjust the shared segmentation
   opacity in both image panels, or hold **Show image** to compare the source
   image with localizations in the reconstruction.
   For localization CSVs, set Pixel size to the image's camera pixel size.
   The full image mask defines cell counts and areas, including cells with
   no localizations. The reconstruction includes the image and CSV positions
   beyond its right or lower edge; those points remain visible without cell
   labels. Changing Pixel size moves CSV positions relative to the fixed mask
   without reloading either file. Track stops while points fall outside.
   At a minimum Intensity threshold, watershed may label background too;
   review the overlay before Track. Re-run Track after a Pixel size change.

## Simulation

**Simulate movie** generates synthetic data with a known ground truth, entirely in the
browser: a labelled 3D structure (microtubule networks in whole cells, nuclear pore
complexes, filaments, a tilted plane, a uniform volume or a spherical shell), molecules
that blink and bleach, a structured background, an sCMOS or EMCCD camera, and a
physically modelled vectorial PSF (Gibson-Lanni + Zernike aberrations, including
astigmatism and extended-depth presets). **Compare to GT** then scores a Localize
result against the truth — detection, lateral and axial error, per molecule and per
depth, and measured precision against both the fit's own CRLB and the theoretical
bound for the true emitters — and **Calib. 3D stack** simulates a matching bead stack
for 3D calibration. The simulated camera is copied into the Localisation fields, the
ground truth can be saved and loaded (**Save/Load ground truth**), and the movie
itself saved as a 16-bit TIFF (**Save sim. movie**). Seeded runs are exactly
reproducible; rendering runs on the GPU when available.
Step-by-step instructions and worked recipes:
[Simulation guide](https://websmlm.readthedocs.io/en/latest/content/02-module-reference.html#websmlm-simulation-guide).

## Live streaming (experimental)

For real-time acquisition rather than a saved file: an external process pushes
frame chunks in as they're acquired, each localized and rendered into the
reconstruction live, with no full stack ever loaded upfront. Two ways in:

- **WebSocket** — hook into a tab you already have open, in any browser. A
  local script (`tools/test_livestream_demo.py`) opens a WebSocket server;
  the page only ever connects *out* to it, opt-in, when you click **Connect**
  in the sidebar's **Memory & streaming** section — webSMLM never listens for
  incoming connections itself.
- **`tools/webSMLM-livestream-bridge.mjs`** — a fully automated/headless
  session (e.g. a Micro-Manager/pycromanager acquisition via a Gladoscopy RT
  node): a Playwright-driven bridge launches its own browser and feeds chunks
  in via `window.webSMLM.liveStream.pushChunk()`, no manual clicking at all.

Either way, the top-level **Stop** button ends the session; results (drift
correction, NeNA/FRC, CSV export, the locs table) are available while
streaming is still active, the same as after a normal Localize. See the
in-app **Memory & streaming** section's own "more info…" popup, or
[the full reference](https://websmlm.readthedocs.io/en/latest/) §2/§8, for
details.

## AI assistant (experimental)

Open **AI assistant** in the top right and ask “What is FRC?” or
“Walk me through webSMLM”. Load a movie and try “Summarize this movie”,
“Auto analyse this movie”, “Compare drift”, “Segment cells” or
“Track particles”. These commands run locally. Click a result image to
enlarge it or expand a step to inspect its inputs and log.

“Open live view” connects to the configured local stream. The optional
[Micro-Manager plugin](tools/micromanager_plugin/webSMLM_Streaming/README.md)
version 0.4.2 supports **Synapse · microscope**. Choose **Read microscope** to
see the current camera, stages, calibration and presets. Try “Optimize
microscope image” to compare exposure and focus using fresh frames. XYZ,
camera settings, Live and supported optical presets need local operator
approval. The plugin starts with control off. No language service is
needed for device commands or image comparisons.

**Offline guide** is the default. To connect a model, open **Model settings**.
None of the connections requires Node.js or a separate assistant program.

- **OpenAI-compatible** connects to a running local model server or HTTPS
  gateway. For private answers, choose a local preset and check that the
  server keeps requests on this computer. Most local servers leave the API
  key blank. Choose **List models** or enter a model ID.
- **ChatGPT plan** uses **webSMLM Streaming 0.4.2** in Micro-Manager
  on this computer. Close Micro-Manager, then choose **Download plugin (.jar)**
  in Model settings. Copy the [packaged JAR](tools/micromanager_plugin/webSMLM_Streaming/dist/webSMLM_Streaming.jar)
  into the installation's `mmplugins` folder, replacing any previous version.
  Reopen Micro-Manager, choose **Plugins → webSMLM Streaming → Start** and
  leave the camera off if you only need chat. Choose **Connect** at the bottom,
  match the number, authorize an eligible plan on OpenAI's page and choose a model.
- **OpenRouter** uses separate credits. Choose **Sign in & list models**
  and approve access in the OpenRouter tab. A hosted page connects automatically.
  For an HTML file opened from disk, enter the one-time code shown by OpenRouter.
  **Disconnect** forgets the key in this tab. You can also
  [revoke the key at OpenRouter](https://openrouter.ai/keys).

Choose **Done** to apply settings. With a draft, **Save & send** sends it.
**Back** or **Esc** returns to chat without applying edits or sending the draft.

Try “Measure frame 8”, “Show PSF for localization 3” or “Check memory”.
During acquisition, “Simulate a movie” generates a separate movie. Save it
immediately or open it after acquisition. Your live panels keep updating.
Answers stream when supported. **Send** becomes **Stop** during a request.
Expand tool names for details. **Model settings → Auto-run tools** defaults
on with analysis sharing. Turn it off and choose **Done** for manual review.
The browser remembers your choice.

Open **Chat history** to resume a conversation or **Export** it as an offline
HTML file with figures, references and measurements. **New conversation**
keeps your previous chats. Chats and images are saved in this browser's
IndexedDB. Export important conversations before clearing site data.

See the [assistant guide](docs/DOCUMENTATION.md#assistant) for what each check
measures, how to connect a model and how to end a session.

## Data & privacy

The static page makes no model requests on load. Offline commands and live
monitoring stay in the browser. Each optional connection has a separate control. You can
download the bundled segmentation model after a warning, connect a live stream,
or enable a language service.

**A third party may receive and store what you write.** Sign-in and listing
models contact the selected service. Check the recipient in the composer.
Once enabled, **Send**, **Enter** or **Save & send** sends model questions
immediately. Recognized local commands stay in the tab.
The model request includes your question, instructions, guide excerpts and up to 12
recent text exchanges from that thread (24,000 characters). **Share current analysis with each question** and **Include
current images** default on for a new connection. Review these in Model settings.
This can send displayed panels, raw frame previews, settings, measurements and
diagnostic categories. Auto-run can send selected pixel values, localization
rows and trace samples in follow-ups. No camera feed is uploaded in the background.
A local server can forward requests. **ChatGPT plan** sends prompts through
Micro-Manager to OpenAI and uses your plan limits. OpenRouter routes prompts to a model
provider with its own data policy. Leave out confidential details and identifiers.

## Advanced: scripting & headless analysis

*(Not everyone needs this; skip it if clicking through the UI already works
for you.)* webSMLM also exposes a scriptable pipeline, for
batch-processing files or driving a run without opening the app by hand.
Full reference: [`docs/DOCUMENTATION.md`](docs/DOCUMENTATION.md) §8.

- **In the browser console**, `window.webSMLM.analyze(config)` runs the
  whole load → detect/fit → drift pipeline and returns the CSV/log/settings
  text and a reconstruction PNG directly — no clicking through the UI.
- **A URL can trigger a run**: `webSMLM.html?autorun=1&fileUrl=...&pxnm=160`
  runs `analyze()` the moment the page loads, using the query string as
  settings; `&download=1` also saves the results as files.
- **`tools/`** has three command-line options for running this from outside
  the browser entirely, in increasing order of setup: `browser_sweep.py`
  (Python, standard library only) or `browser-sweep.sh` (bash) both drive a
  real, visible browser through a sweep of parameter values; `webSMLM-cli.mjs`
  (Node.js + [Playwright](https://playwright.dev)) runs a single analysis
  fully headless — no browser window ever opens — and is the most reliable
  of the three. See each script's header comment for setup and usage.

## Tests and benchmark dashboard

Run `npm --prefix tools run dashboard` to open the local test dashboard. It can
check requirements, run individual tests or predefined runs, download supported public
datasets into `temp/`, stream logs, and inspect saved results and reports. The
same commands remain available from `tools/package.json`; see
[`tests/README.md`](tests/README.md) for setup and the short checklist for adding
tests, benchmarks, result files, and datasets.

## Roadmap

Past releases — including implementation detail and notable rejected
approaches — are logged in [`CHANGELOG.md`](CHANGELOG.md); forward-looking
notes are kept in [`docs/REFACTOR_PLAN.md`](docs/REFACTOR_PLAN.md).

## Distribution & citation

This project is distributed as a single file. It lives at
[github.com/HohlbeinLab/webSMLM](https://github.com/HohlbeinLab/webSMLM), is
served via **GitHub Pages** at <https://hohlbeinlab.github.io/webSMLM/>, and is
archived on **Zenodo** with a citable DOI ([10.5281/zenodo.21445041](https://doi.org/10.5281/zenodo.21445041)).

To cite webSMLM, use the concept DOI above (it always resolves to the latest
version) or the metadata in [`CITATION.cff`](CITATION.cff) — GitHub's *Cite this
repository* button reads it automatically. Please also cite the phasor SMLM
paper it implements (Martens et al., 2018 — see
[`docs/DOCUMENTATION.md` §9](docs/DOCUMENTATION.md) for this and every other
algorithm reference).

Each new **GitHub release** is picked up by Zenodo automatically and gets its own
version DOI; pushing to `main` redeploys the Pages site.

## License

© 2026 **Hohlbein et al.**, licensed under the
[MIT License](https://opensource.org/licenses/MIT) — see [`LICENSE`](LICENSE).
Versions 0.1.0–0.11.2 remain available under their original CC BY 4.0 terms;
this MIT license applies going forward.

Bundled third-party decoders retain their own MIT licenses:
[UTIF.js](https://github.com/photopea/UTIF.js) and
[pako](https://github.com/nodeca/pako). The simulator's microtubule cell field is the
[inSiliScope](https://github.com/kjamartens/inSiliScope) world model of Koen J.A. Martens
(BSD-3-Clause, no GPL code), embedded as a generated block. The watershed segmentation
ports [Interactive-H-Watershed](https://github.com/mpicbg-scicomp/Interactive-H-Watershed)
(BSD-3-Clause). Both BSD notices are in the head comment of `webSMLM.html`.
