#!/usr/bin/env node
// webSMLM headless CLI — Layer 2 of the v0.10.0 pipeline (docs/REFACTOR_PLAN.md
// step 6). Drives a real, TRUE headless Chromium via Playwright: uploads a
// local file directly (page.setInputFiles(), no HTTP server / CORS / fetch()
// needed at all — unlike autorun's ?fileUrl=, which only exists because a
// URL can't otherwise name a local file), calls window.webSMLM.analyze()
// straight through page.evaluate(), and writes the result to --out. No
// Downloads-folder polling, no fixed filenames, no guessing whether headless
// downloads work — the result comes back as a normal function return value
// over the same CDP connection Playwright already holds open.
//
// Setup (once):
//   cd tools && npm install
// (npm install's postinstall runs `playwright install chromium` for you —
// downloads the browser binary Playwright drives, separate from any browser
// you already have installed.)
//
// Usage:
//   node webSMLM-cli.mjs --file /path/to/stack.tif --pxnm 99.2 --method gaussmle
//   node webSMLM-cli.mjs --file stack.tif --method mle3d --calibration calib.json --pxnm 160 --gain 0.1248 --camoffset 100
//   node webSMLM-cli.mjs --file stack.tif --method mle3d --calibration beadstack.tif --calStep 10 --pxnm 160
//   node webSMLM-cli.mjs --calibration beadstack.tif --calibrationOnly --calStep 10 --pxnm 160 --out ./calib-out
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --correctDrift --computeFRC --headed --out ./somewhere/else
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --estimateGainOffset --method gaussmle
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --cropX0 100 --cropY0 0 --cropX1 600 --cropY1 400
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --sSmlmPair --sSmlmDistMin 2200 --sSmlmDistMax 2800
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --correctDrift --sptTrack --frametime 0.05
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --correctDrift --computeNeNA --computeFRC --exportPlots
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --sptTrack --segmentation mask.tif --segAreaMin 50 --segAreaMax 5000
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --sptTrack --segmentationModel cells.safetensors --segmentationSource brightfield.tif
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --exportHistograms photons,sigma,bg
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --sptTrack --exportTrackData
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --exportSmlm --exportPicasso   (also result.smlm / result.hdf5)
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --sSmlmPair --exportSSmlmCandidates
//   node webSMLM-cli.mjs --calibration beadstack.tif --calibrationOnly --exportCalibrationPoints
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --estimateGainOffset --exportPcfoTiles
//   node webSMLM-cli.mjs --file stack.tif --pxnm 100 --smfretLocateSOI --smfretAvgFrames 100 --sSmlmPreview --exportPlots
//
// --exportTrackData/--exportSSmlmCandidates/--exportCalibrationPoints/
// --exportPcfoTiles each write a companion .ndjson file (newline-delimited
// JSON — one compact object per line) alongside the usual output:
// spt_tracks.ndjson (one line per track: track_id/n_locs/D_coeff/mean_x/
// mean_y/first_frame/last_frame/msd_per_lag — the last is that track's own
// MSD-vs-lag curve, otherwise only visible pooled into the ensemble mean
// via the interactive MSD-vs-lag plot), sSmlm_candidates.ndjson (every
// candidate pair in the configured distance/angle window, before the
// directional accept/reject pass — dist/angle/rawAngle), calibration_beads.
// ndjson (every detected bead point across the calibration z-stack), and
// pcfo_tiles.ndjson (every tile's signal/noise-variance point PCFO's own
// regression fits). Each requires the flag it augments (sptTrack/sSmlmPair/
// calibrationOnly-or-a-fresh-calibration/estimateGainOffset respectively) —
// on its own it does nothing, there being no dataset to export from. Chosen
// as NDJSON rather than one big JSON array specifically so a real dataset's
// worth of records (a track/candidate/bead-point count that can run into
// the thousands to low millions) streams to disk in bounded batches as
// they're computed, never fully buffered in the page's own memory or in
// this script's page.evaluate() return value (docs/DOCUMENTATION.md §8 has
// the full design rationale and schema).
//
// result.csv itself is ALWAYS streamed the same way (config.exportCsvRows,
// set unconditionally below, not a CLI flag) — no --exportCsvRows needed:
// every run produces a CSV, unlike the four optional exports above, and a
// real ~50,000-frame/~12M-localization dataset (measured this session)
// would otherwise put ~1GB+ of CSV text through the return value's own JSON
// blob, or even past V8's own per-string character ceiling entirely
// (2^29-24 — see CSV_TEXT_MAX_CHARS's own comment in webSMLM.html). Written
// to result.csv via the SAME recordStreams/writeRecordBatch() machinery as
// the four NDJSON exports, just without the JSON encoding — see the 'csv'
// special case there.
//
// --calibration accepts EITHER a *.json (used as-is, today's behaviour) or a
// *.tif/*.tiff bead z-stack — dispatched on file extension. A .tif builds a
// fresh calibration via calibrationCore() before the main run (and writes it
// out as <name>_calib.json alongside the usual output, so it can be reused
// without rebuilding). --calibrationOnly builds/writes just the calibration
// and skips localizing entirely — --file is not required in that mode.
// --calFirst/--calLast/--calStep/--calRef control the calibration range/
// step/z=0 reference, same meaning as the interactive Calibrate controls;
// anything not given falls back to a default (whole stack / PARAMS.calStep
// =10nm / PARAMS.calRef=auto) with a warning logged to log.txt/the
// terminal — a silently-wrong z-step in particular would otherwise produce
// a badly wrong calibration with no indication anything was defaulted.
//
// --out defaults to a "webSMLM-out" folder NEXT TO --file (or --calibration
// in --calibrationOnly mode) — not the current working directory you happen
// to run this from — pass --out explicitly to put it somewhere else.
//
// Any other --key=value is passed straight through as a PARAMS override
// (docs/DOCUMENTATION.md §2) — e.g. --winr=6 --gain=0.5. Bare flags (no
// value) become `true` — useful for --correctDrift/--computeNeNA/
// --computeFRC/--calibrationOnly/--estimateGainOffset/--sSmlmPair/
// --sSmlmPreview/--smfretLocateSOI/--sptTrack and any PARAMS bool.
// --smfretLocateSOI (MODULE: smFRET, docs/DOCUMENTATION.md §8, experimental)
// averages the first --smfretAvgFrames frames (a PARAMS override, default
// 100) into one composite, detects real emitter positions on it once, and
// fits each — the headless equivalent of clicking Localize SOI. Mutually
// exclusive with the normal per-frame Localize (replaces it, same as the
// interactive button replaces whatever the current result was) — every
// resulting site shares one frame:0, so piping straight into --sSmlmPair
// below works the same way Preview pairs/Pair does on real SOI data
// interactively.
// --sSmlmPreview (MODULE: sSMLM, docs/DOCUMENTATION.md §8) runs the same
// WIDE, fixed diagnostic scan (distance 0–6000 nm, or wider still if
// --sSmlmDistMax already exceeds that, at any angle) clicking Preview pairs
// does, ignoring --sSmlmDistMin/--sSmlmAngleCenter/--sSmlmAngleTol entirely
// — summary.json's "sSmlmPreview" field records {nCandidates, scanMax}.
// Not mutually exclusive with --sSmlmPair — request either, both, or
// neither. --exportPlots (below) additionally renders the same distance-
// histogram image "Save plot/image" would, with the configured
// --sSmlmDistMin/--sSmlmDistMax drawn as markers.
// --sSmlmPair pairs 0th/1st-order spectral SMLM localizations after
// Localize (MODULE: sSMLM, docs/DOCUMENTATION.md §8) — the headless
// equivalent of clicking Pair. --sSmlmDistMin/--sSmlmDistMax/
// --sSmlmAngleCenter/--sSmlmAngleTol/--sSmlmRequireNarrower (ordinary PARAMS
// overrides) configure the window; pairing throws if the input already has
// real 3D z or is already-paired output (summary.json's "sSmlmPair" field
// records nPairs/meanDistance/stdDistance either way).
// --sptTrack links localizations into trajectories and computes a per-track
// diffusion coefficient after Localize (MODULE: spt, docs/DOCUMENTATION.md
// §8) — the headless equivalent of clicking Track. Unlike --sSmlmPair, runs
// AFTER --correctDrift/--computeNeNA/--computeFRC (a per-track D benefits
// from drift-corrected coordinates; pass --correctDrift first if you want
// that). --sptSearchRange/--sptMemory/--frametime/--sptLocError/
// --sptTrackLenMin (ordinary PARAMS overrides) configure it; result.csv
// gains track_id/D_coeff columns (summary.json's "spt" field records
// nTracks/nQualify/meanD/medianD). --frametime was --sptFrameTime before
// v0.12.1-dev — the old flag still works (aliased inside analyze() itself,
// with a deprecation warning), but use --frametime going forward.
// --segmentation <mask.tif/.tiff/.nd2> switches --sptTrack to cell-by-cell
// tracking (MODULE: spt's "Apply segmentation?" + Load segm. image,
// docs/DOCUMENTATION.md §8) — a track can never cross a cell boundary.
// Frame 0 only (a segmentation mask is a single image); a size mismatch
// against --file logs a warning but still proceeds. --segAreaMin/
// --segAreaMax (ordinary PARAMS overrides, default 50/no limit) and
// --segExcludeBorder (default true: cells touching the image border) gate which
// cells' localizations actually get tracked. With or without --sptTrack,
// result.csv gains cell_id/cell_area columns for every localization (-1 = in
// no cell).
// --segmentationModel <model.safetensors> --segmentationSource <image.tif> segment
// the single 2D source image with a learned model (tools/segmodel) instead of
// reading a mask: the headless equivalent of Load model + Load source image +
// Apply. Both flags go together and exclude --segmentation (a ready-made mask).
// The model runs whenever it is given; with --sptTrack its cells feed per-cell
// tracking like --segmentation's. --out gains segmentation.tif (uint16 labels)
// and summary.json a "segmentation" entry (cell count, model, timings; never
// the labels). --segModelFgThreshold/--segModelHMin/--segModelInvert (flip the image
// before the network, on top of the model's own setting) are ordinary PARAMS overrides.
// --estimateGainOffset runs PCFO gain/offset estimation (docs/DOCUMENTATION.md
// §2 Fit / §8) on --file itself before localizing, overriding --gain/--camoffset
// with the estimate (summary.json's "pcfo" field records what was found; falls
// back to whatever --gain/--camoffset were passed if PCFO can't fit, e.g. too
// few usable tiles) — the headless equivalent of clicking "Estimate", "Transfer
// estimates", then "Localize". --pcfoFrames/--pcfoK/--pcfoRnstd (PARAMS
// overrides) tune it.
// --cropX0/--cropY0/--cropX1/--cropY1 (any subset — an omitted bound defaults
// to that edge of the full frame) replace --file with just that native-pixel
// sub-rectangle before anything else touches it — the headless equivalent of
// the raw-panel crop tool: Localize (and PCFO, if also requested) only ever
// see the cropped region, both faster (smaller frames) and reproducible
// (logged, not a manual click). Throws if the resulting region is under 8x8 px.
// --exportPlots renders whichever of drift/NeNA/FRC/PCFO/calibration were
// actually requested this run (--correctDrift/--computeNeNA/--computeFRC/
// --estimateGainOffset/--calibration <bead-stack.tif>) as BOTH a PNG and an
// SVG, written as <name>_plot.png/.svg for each (e.g. drift_plot.svg,
// nena_plot.png) — one flag for everything available, not a toggle per
// plot. The raw frame/reconstruction stay PNG-only as always (no vector
// form at real localization counts); the calibration plot needs a FRESH
// build this run (--calibration a .tif/.tiff, not a .json).
// --exportHistograms photons,sigma,bg (comma-separated column names — no
// spaces) renders the shared column histogram for each named column headlessly,
// written as hist_<column>_plot.png/.svg (writePlots() below is already
// generic over any key in result.plots, so this needed no changes there).
// Deliberately independent of --exportPlots: usable with or without it.
// An unknown/all-non-finite column logs a warning inside analyze() itself
// and is silently skipped, not a hard error.
// --tableFilters "intensity > 1000,tempClusteringXY < 150" (comma-separated
// clauses — no commas WITHIN a clause, since the filter grammar itself never
// needs one) replays the "View data/filtering" table's own committed filters
// (typed clauses, the crop tool, temporal clustering) headlessly, in order —
// the exact array a real interactive session's own logCmd() already records
// each time a filter is committed. Applied last, after any drift/pairing/
// tracking, so it reshapes the CSV/reconstruction/exportHistograms output
// but not the drift/NeNA/FRC numbers (computed on the full result earlier).
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync, createWriteStream } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

// ---- argv parsing: --key value / --key=value / bare --flag => true ----
const SPECIAL = new Set(['file', 'calibration', 'segmentation', 'segmentationModel', 'segmentationSource', 'out', 'headed']);
const argv = process.argv.slice(2);
const opts = { headed: false };   // opts.out is resolved below, once filePath is known
const configOverrides = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  let key, val;
  const eq = a.indexOf('=');
  if (eq !== -1) { key = a.slice(2, eq); val = a.slice(eq + 1); }
  else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { key = a.slice(2); val = argv[++i]; }
  else { key = a.slice(2); val = true; }
  if (SPECIAL.has(key)) opts[key] = val;
  else configOverrides[key] = val;
}

const calibrationOnly = configOverrides.calibrationOnly === true || configOverrides.calibrationOnly === '1' || configOverrides.calibrationOnly === 'true';

if (!opts.file && !calibrationOnly) {
  console.error('error: --file <path-to-tiff> is required (unless --calibrationOnly)');
  process.exit(1);
}

const filePath = opts.file ? resolve(opts.file) : null;
const calibPath = opts.calibration ? resolve(opts.calibration) : null;
const calibIsJson = calibPath ? /\.json$/i.test(calibPath) : false;
const calibIsTiff = calibPath ? /\.tiff?$/i.test(calibPath) : false;
const calibrationJson = calibIsJson ? JSON.parse(readFileSync(calibPath, 'utf8')) : null;
const segPath = opts.segmentation ? resolve(opts.segmentation) : null;
const segModelPath = opts.segmentationModel ? resolve(opts.segmentationModel) : null;
const segSourcePath = opts.segmentationSource ? resolve(opts.segmentationSource) : null;

if (segPath && segModelPath) {
  console.error('error: give --segmentation (a mask) or --segmentationModel (a model), not both');
  process.exit(1);
}

if (calibrationOnly && !calibIsTiff) {
  console.error('error: --calibrationOnly needs --calibration <bead-stack.tif> (a .tif/.tiff to build a calibration from, not a .json)');
  process.exit(1);
}

// Default: next to the INPUT file (or the calibration stack, in
// --calibrationOnly mode), not the shell's current working directory —
// otherwise where output lands silently depends on where you happened to
// invoke this from, easy to lose track of. --out overrides explicitly.
const outDir = opts.out ? resolve(opts.out) : join(dirname(filePath || calibPath), 'webSMLM-out');
mkdirSync(outDir, { recursive: true });

// file:// works fine here — unlike autorun's fetch(fileUrl), setInputFiles()
// goes through the browser's native file-input machinery, not a network
// request, so there's no origin/CORS concern either way. One tradeoff: the
// worker pool's probe (getPool()) is known to fail on file:// in some
// browsers (a pre-existing, already-handled case — see MODULE: workers) and
// falls back to single-threaded; serve webSMLM.html over http instead if
// worker-pool speed matters more than avoiding a local server for a run.
const htmlUrl = pathToFileURL(join(repoRoot, 'webSMLM.html')).href;

// Tags for the two live-progress channels forwarded from inside
// page.evaluate() (see below) — page.on('console') is real-time, unlike
// the eventual page.evaluate() return value, which only arrives once the
// whole run is done. Anything else logged by the page (a real console
// error, e.g.) passes through unprefixed.
const PROGRESS_TAG = ' WEBSMLM_PROGRESS ';
const LOG_TAG = ' WEBSMLM_LOG ';
// Third channel: --exportTrackData/--exportSSmlmCandidates/
// --exportCalibrationPoints/--exportPcfoTiles (docs/DOCUMENTATION.md §8)
// stream per-record datasets — too large to buffer into the eventual
// page.evaluate() return value (see that value's own trimming comments
// below for why) — as {kind, batch} JSON, one console.log per BATCH (not
// per record). recordStreams below appends each batch straight to a
// per-kind .ndjson file, so nothing here holds more than one batch (2000
// records, per makeRecordEmitter()'s own default) in memory at once either.
const RECORD_TAG = ' WEBSMLM_RECORD ';
const RECORD_FILENAMES = {
  spt_tracks: 'spt_tracks.ndjson',
  sSmlm_candidates: 'sSmlm_candidates.ndjson',
  calibration_beads: 'calibration_beads.ndjson',
  pcfo_tiles: 'pcfo_tiles.ndjson',
  csv: 'result.csv',
  smlm: 'result.smlm',
  hdf5: 'result.hdf5',
  segtif: 'segmentation.tif',
};
// --exportSmlm / --exportPicasso / --segmentationModel: the file arrives as base64 chunks, written as bytes.
const BINARY_KINDS = new Set(['smlm', 'hdf5', 'segtif']);
const recordStreams = new Map();   // kind -> {stream, count}
function writeRecordBatch(kind, batch) {
  let entry = recordStreams.get(kind);
  if (!entry) {
    const name = RECORD_FILENAMES[kind] || `${kind}.ndjson`;
    const stream = createWriteStream(join(outDir, name));
    // 'csv': each batch item is already one of buildCsvText()'s own
    // complete, newline-terminated multi-row chunks (webSMLM.html,
    // MODULE: export) — written verbatim, not as an NDJSON record. A real
    // CSV file needs its own header row (already the very first chunk),
    // not a JSON schema line.
    if (kind !== 'csv' && !BINARY_KINDS.has(kind)) stream.write(JSON.stringify({ _schema: `webSMLM.${kind}.v1` }) + '\n');
    entry = { stream, count: 0 };
    recordStreams.set(kind, entry);
  }
  if (kind === 'csv') { for (const chunk of batch) entry.stream.write(chunk); }
  else if (BINARY_KINDS.has(kind)) { for (const chunk of batch) entry.stream.write(Buffer.from(chunk, 'base64')); }
  else for (const rec of batch) entry.stream.write(JSON.stringify(rec) + '\n');
  entry.count += batch.length;
}
// Node's own fs.WriteStream buffers internally and flushes async — 'finish'
// fires once everything queued has actually been written, so callers must
// await this per stream before the process exits or the tail of a large
// file can be silently truncated.
function closeRecordStreams() {
  return Promise.all([...recordStreams.values()].map(({ stream }) =>
    new Promise(resolve => { stream.end(resolve); })));
}

// A standard, in-place terminal progress bar (\r-overwrite, no new line per
// update) — driven by onProgress, which fires as often as the run
// naturally yields (during drift correction that's once per segment, often
// many times a second — the bar itself is fine with that, \r is cheap).
// Shows the most recent onLog line next to the bar as a "currently
// running" status (e.g. "Run: 161 frames · Gaussian MLE 3D
// fit..." or "Drift correction (AIM): 100-frame segments, ..."), since
// those onLog lines already read as a phase description. \x1b[K (erase to
// end of line) after the content clears any leftover characters from a
// longer previous render, so a shorter status string doesn't leave stale
// text trailing it. Truncated to terminal width: an untruncated line that's
// wider than the terminal WRAPS, and \r then only returns to the start of
// the wrapped row, not the true line start — every high-frequency update
// (again, drift correction is the worst case) then staircases down the
// screen as a new "line" instead of overwriting, exactly the bug this bar
// exists to avoid. columns is undefined when stdout isn't a TTY (piped/
// redirected); 80 is a reasonable fallback there, though wrapping can't
// actually happen in that case anyway.
const BAR_WIDTH = 30;
let barActive = false, currentPhase = '';
function renderProgress(pct) {
  const p = Math.max(0, Math.min(100, pct));
  const filled = Math.round(BAR_WIDTH * p / 100);
  const bar = '#'.repeat(filled) + '-'.repeat(BAR_WIDTH - filled);
  const suffix = currentPhase ? `  ${currentPhase}` : '';
  let line = `  [${bar}] ${p.toFixed(0).padStart(3)}%${suffix}`;
  const width = (process.stdout.columns || 80) - 1;   // 1-col margin: some terminals wrap AT the last column too
  if (line.length > width) line = line.slice(0, Math.max(0, width - 1)) + '…';
  process.stdout.write(`\r${line}\x1b[K`);
  barActive = true;
}
function printLine(text) {
  if (barActive) { process.stdout.write('\n'); barActive = false; }
  console.log(text);
}

console.log(`Launching Chromium (${opts.headed ? 'headed' : 'headless'})...`);
const browser = await chromium.launch({ headless: !opts.headed });
const page = await browser.newPage();
page.on('console', msg => {
  const text = msg.text();
  if (text.startsWith(PROGRESS_TAG)) renderProgress(+text.slice(PROGRESS_TAG.length));
  else if (text.startsWith(LOG_TAG)) {
    const line = text.slice(LOG_TAG.length);
    currentPhase = line.trim();
    printLine(line);
  }
  else if (text.startsWith(RECORD_TAG)) {
    const { kind, batch } = JSON.parse(text.slice(RECORD_TAG.length));
    writeRecordBatch(kind, batch);
  }
  else if (msg.type() === 'error') printLine('  [page error] ' + text);
});

try {
  await page.goto(htmlUrl);
  await page.waitForFunction(() => window.webSMLM && window.webSMLM.analyze);

  if (filePath) {
    console.log(`Uploading ${filePath}...`);
    await page.setInputFiles('#analyzeFileInput', filePath);
  }
  if (calibIsTiff) {
    console.log(`Uploading calibration stack ${calibPath}...`);
    await page.setInputFiles('#calibrationFileInput', calibPath);
  }
  if (segPath) {
    console.log(`Uploading segmentation image ${segPath}...`);
    await page.setInputFiles('#segmentationFileInput', segPath);
  }
  if (segModelPath) {
    console.log(`Uploading segmentation model ${segModelPath}...`);
    await page.setInputFiles('#segmentationModelInput', segModelPath);
  }
  if (segSourcePath) {
    console.log(`Uploading segmentation source image ${segSourcePath}...`);
    await page.setInputFiles('#segmentationSourceInput', segSourcePath);
  }

  console.log('Running analyze()...');
  const result = await page.evaluate(async ({ rawConfig, calibrationJson, calibIsTiff, hasSeg, hasSegModel, hasSegSource, fileInputId, calFileInputId, segFileInputId, segModelInputId, segSourceInputId, progressTag, logTag, recordTag }) => {
    const config = {};
    for (const key in rawConfig) {
      const spec = PARAMS[key];
      const raw = rawConfig[key];
      if (spec) {
        config[key] = spec.type === 'bool' ? (raw === '1' || raw === 'true' || raw === true)
                     : (spec.type === 'enum' || spec.type === 'text') ? String(raw) : +raw;
      } else if (key === 'correctDrift' || key === 'computeNeNA' || key === 'computeFRC' || key === 'calibrationOnly' || key === 'estimateGainOffset' || key === 'sSmlmPair' || key === 'sSmlmPreview' || key === 'smfretLocateSOI' || key === 'sptTrack' || key === 'exportPlots' || key === 'exportTrackData' || key === 'exportSSmlmCandidates' || key === 'exportCalibrationPoints' || key === 'exportPcfoTiles') {
        config[key] = raw === '1' || raw === 'true' || raw === true;
      } else if (key === 'exportSmlm' || key === 'exportPicasso') {
        if (raw === '1' || raw === 'true' || raw === true) (config.exportLocFormats = config.exportLocFormats || []).push(key === 'exportSmlm' ? 'smlm' : 'hdf5');
      } else if (key === 'calFirst' || key === 'calLast' || key === 'cropX0' || key === 'cropY0' || key === 'cropX1' || key === 'cropY1') {
        config[key] = +raw;
      } else if (key === 'exportHistograms' || key === 'tableFilters') {
        config[key] = String(raw).split(',').map(s => s.trim()).filter(Boolean);
      }
    }
    const fileEl = document.getElementById(fileInputId);
    if (fileEl.files.length) config.file = fileEl.files[0];
    if (calibrationJson) config.calibrationJson = calibrationJson;
    if (calibIsTiff) config.calibrationFile = document.getElementById(calFileInputId).files[0];
    if (hasSeg) config.segmentationFile = document.getElementById(segFileInputId).files[0];
    if (hasSegModel) config.segmentationModel = document.getElementById(segModelInputId).files[0];
    if (hasSegSource) config.segmentationSource = document.getElementById(segSourceInputId).files[0];
    // Forward both live via console.log — page.on('console') on the Node
    // side (real-time) sees these as the run progresses, unlike the
    // eventual return value below, which only arrives once fully done.
    // onProgress is forwarded unthrottled: the Node side renders it as an
    // in-place bar (cheap to update often, unlike printing a new line per
    // tick); onLog carries only real diagnostic/summary text, no
    // percentage lines — the bar is the only place progress shows.
    config.onProgress = pct => console.log(progressTag + pct);
    config.onLog = m => console.log(logTag + m);
    // config.exportTrackData/exportSSmlmCandidates/exportCalibrationPoints/
    // exportPcfoTiles (docs/DOCUMENTATION.md §8) stream per-record datasets
    // through onRecord in bounded batches (makeRecordEmitter(), webSMLM.html)
    // — forwarded live the SAME way onProgress/onLog already are, deliberately
    // NOT accumulated into this function's own return value: that return value
    // crosses the DevTools Protocol as one JSON blob (see the pcfo/sSmlmPair
    // trimming comments below), so a large array there would just reintroduce
    // the exact problem those trims exist to avoid. One JSON.stringify per
    // BATCH (not per record) keeps the console-message count reasonable even
    // for a real dataset's worth of tracks/candidates/bead points.
    config.onRecord = (kind, batch) => console.log(recordTag + JSON.stringify({ kind, batch }));
    // Always on for the CLI, not user-facing — see this file's own top-of-file
    // comment on why result.csv itself is unconditionally streamed the same
    // way the four optional NDJSON exports above are opted into.
    config.exportCsvRows = true;
    const r = await window.webSMLM.analyze(config);
    if (config.calibrationOnly) return { calibrationOnly: true, calibJsonText: r.calibJsonText, logText: r.logText, plots: r.plots };
    // Trim: locs itself can be large and is redundant with result.csv (now
    // streamed via onRecord, see config.exportCsvRows above) for file
    // output — keep only what a CLI run actually needs to write out. r.csvText/
    // r.csvParts are both undefined here since exportCsvRows routed the CSV
    // through onRecord instead of the return value.
    return {
      nLocalizations: r.locs.length, settingsText: r.settingsText,
      logText: r.logText, reconstructionPng: r.reconstructionPng, timings: r.timings,
      drift: r.drift, nena: r.nena, frc: r.frc, calibJsonText: r.calibJsonText,
      // pts (one point per tile per sampled frame) is redundant with the log's
      // gain/offset/R² summary and can run into the thousands — trimmed here
      // the same way locs itself is dropped in favor of csvText above.
      pcfo: r.pcfo ? { gain: r.pcfo.gain, gainStd: r.pcfo.gainStd, offset: r.pcfo.offset, offsetStd: r.pcfo.offsetStd, r2: r.pcfo.r2 } : null,
      // sSmlmPair.locs is redundant with csvText's own "dist [nm]" column —
      // trimmed the same way pairCore's own locs array is above.
      sSmlmPair: r.sSmlmPair ? { nPairs: r.sSmlmPair.nPairs, nInput: r.sSmlmPair.nInput, meanDistance: r.sSmlmPair.meanDistance, stdDistance: r.sSmlmPair.stdDistance } : null,
      // spt is already a small summary (no per-track arrays) — analyze()
      // itself only returns {nTracks, nQualify, meanD, medianD}, so unlike
      // sSmlmPair/pcfo above there's nothing further to trim here.
      spt: r.spt,
      // segmentation.labels (the cell mask, w*h values) is redundant with
      // segmentation.tif, streamed through onRecord — dropped here like locs.
      segmentation: r.segmentation ? { ...r.segmentation, labels: undefined } : null,
      // sSmlmPreview is already a small summary too ({nCandidates, scanMax}
      // — analyze() never returns the raw candidate array itself), nothing
      // further to trim.
      sSmlmPreview: r.sSmlmPreview,
      plots: r.plots,
    };
  }, { rawConfig: configOverrides, calibrationJson, calibIsTiff, hasSeg: !!segPath, hasSegModel: !!segModelPath, hasSegSource: !!segSourcePath, fileInputId: 'analyzeFileInput', calFileInputId: 'calibrationFileInput', segFileInputId: 'segmentationFileInput', segModelInputId: 'segmentationModelInput', segSourceInputId: 'segmentationSourceInput', progressTag: PROGRESS_TAG, logTag: LOG_TAG, recordTag: RECORD_TAG });

  // Flush every record stream (fs.WriteStream buffers internally) before
  // reporting what was written — otherwise the tail of a large .ndjson file
  // can still be in flight when the process exits.
  await closeRecordStreams();
  // 'csv' excluded here — its own count is buildCsvText()'s CHUNK count
  // (~5000 rows each), not a row count, which would read as a bizarrely
  // small "record" total; result.csv gets its own explicit line below,
  // using result.nLocalizations (the real row count) instead.
  const recordFiles = [...recordStreams.entries()].filter(([kind]) => kind !== 'csv' && !BINARY_KINDS.has(kind)).map(([kind, { count }]) =>
    `${RECORD_FILENAMES[kind] || kind + '.ndjson'} (${count.toLocaleString()} record${count === 1 ? '' : 's'})`);

  const calibOutName = (calibPath ? basename(calibPath).replace(/\.(ome\.)?tiff?$/i, '') : 'webSMLM') + '_calib.json';

  // --exportPlots: result.plots is {drift?, nena?, frc?, pcfo?, calibration?},
  // each a {pngDataUrl, svgText} pair — only keys for what was actually
  // computed this run are present. Writes <key>_plot.png/.svg for each.
  function writePlots(plots) {
    if (!plots) return [];
    const written = [];
    for (const key of Object.keys(plots)) {
      const { pngDataUrl, svgText } = plots[key];
      const pngName = `${key}_plot.png`, svgName = `${key}_plot.svg`;
      writeFileSync(join(outDir, pngName), Buffer.from(pngDataUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
      writeFileSync(join(outDir, svgName), svgText);
      written.push(pngName, svgName);
    }
    return written;
  }

  if (result.calibrationOnly) {
    writeFileSync(join(outDir, 'log.txt'), result.logText);
    writeFileSync(join(outDir, calibOutName), result.calibJsonText);
    const plotFiles = writePlots(result.plots);
    const extra = [...plotFiles, ...recordFiles];
    printLine(`Done: calibration written to ${join(outDir, calibOutName)}${extra.length ? ` (+ ${extra.join(', ')})` : ''}`);
  } else {
    // result.csv itself was already written incrementally via onRecord/
    // writeRecordBatch() (config.exportCsvRows, set unconditionally above) —
    // fully flushed by closeRecordStreams() before this point, nothing left
    // to write here.
    writeFileSync(join(outDir, 'settings.json'), result.settingsText);
    writeFileSync(join(outDir, 'log.txt'), result.logText);
    const pngData = result.reconstructionPng.replace(/^data:image\/png;base64,/, '');
    writeFileSync(join(outDir, 'reconstruction.png'), Buffer.from(pngData, 'base64'));
    if (result.calibJsonText) writeFileSync(join(outDir, calibOutName), result.calibJsonText);
    const plotFiles = writePlots(result.plots);
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify({
      nLocalizations: result.nLocalizations, timings: result.timings,
      drift: result.drift, nena: result.nena, frc: result.frc, pcfo: result.pcfo,
      sSmlmPair: result.sSmlmPair, sSmlmPreview: result.sSmlmPreview, spt: result.spt,
      segmentation: result.segmentation,
    }, null, 2));

    const extra = [...plotFiles, ...recordFiles, ...[...BINARY_KINDS].filter(k => recordStreams.has(k)).map(k => RECORD_FILENAMES[k])];
    // timings is null for a CSV input (analyze() skips Localize entirely — no
    // Run to time, see webSMLM.html's own analyze() comment on isCsv).
    const timingNote = result.timings ? ` in ${Math.round(result.timings.runMs)} ms` : '';
    printLine(`Done: ${result.nLocalizations.toLocaleString()} localizations${timingNote} written to ${join(outDir, 'result.csv')}${extra.length ? ` (+ ${extra.join(', ')})` : ''}`);
  }
} catch (err) {
  if (barActive) { process.stdout.write('\n'); barActive = false; }
  console.error('Failed:', err && err.message || err);
  process.exitCode = 1;
} finally {
  await browser.close();
}
