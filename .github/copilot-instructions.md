# Review instructions for webSMLM

webSMLM is a single-molecule localization microscopy tool that runs entirely in the browser. The app is one file,
`webSMLM.html` (HTML, CSS, JavaScript, WGSL and two bundled decoders). `CLAUDE.md` describes the code and its
conventions; read the section of the module a change touches before commenting on it.

## Look for

- Wrong results that raise no error: units (camera pixels or nm, ADU or photons, frames from 0 or 1), the half-pixel
  shift `LOC_PX_EDGE` (only at display, import and export), NaN or missing fields, off-by-one in frame ranges.
- Code that exists twice and must change together: CPU and WGSL versions of the fitters, renderer and simulator
  noise; the detection filters in JavaScript and in `tools/detect-wasm/detect.ts`.
- Web Workers are built from stringified functions: every helper and module-level value such a function uses must
  be in the worker source or its prelude, and every new parameter on both sides of a `postMessage`. A new
  per-localization field goes into `packFit()`, `unpackFit()` and `FIT_RECORD`.
- State after an `await`: a newer load or Run may have replaced the data (`staleEpoch(myEpoch)`); every
  `busyStart()` needs its `busyEnd()` in a `finally`.
- Whether an action button is enabled is decided only in `BUTTON_RULES`; no other code sets `.disabled` on those.
- Browser features beyond the baseline need a feature check and a fallback (Chrome, Edge, Firefox, Safari).
- The app makes no network request by itself, apart from the model download the user confirms. File contents and
  file names never reach `innerHTML` unescaped.
- Memory: files and localization lists can be very large (10 million rows and more).

## Don't suggest

- Splitting the file, adding a build system, a framework, TypeScript or npm packages to the app.
- Edits inside generated blocks: insiliscope CellField, detection WebAssembly, DME smoother weights.
- Reordering floating-point sums or replacing f64 by f32 in code whose comments promise identical results.
- Style, naming or formatting changes, or removing the `eval()` of the log terminal, which is intended.

## Comments

Report a problem only with a concrete case in which it goes wrong: the input or state, and the wrong result. Say so
when you are not sure. One comment per problem; leave out praise and summaries of the change.
