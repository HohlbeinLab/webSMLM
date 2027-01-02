# Tests and benchmarks

The test harness drives `webSMLM.html` through Playwright and keeps test-only
dependencies in `tools/`. Tests stay outside the application so they exercise
the same browser API and UI-facing paths as normal use.

The assistant checks in `io/test-assistant*.mjs` use generated movies and simulated
services. The context test compares recorded settings and results with the browser.
The live test pushes TIFF chunks during an independent simulation. The tools test
checks panel pixels, ROI measurements, typed edits, review, undo, automated
follow-ups, stale replies and live detection boundaries. The stream and streaming
tests cover fragmented SSE, partial rendering and cancellation. The history and
export tests reopen IndexedDB chats and standalone reports with embedded figures.
Check the bundled manual
with `node tools/sync_assistant_guide.mjs --check` from the repository root.

## Setup

Install the tools dependencies once:

```sh
npm --prefix tools install
```

`tests/lib/launch.mjs` uses installed Chrome by default, then bundled Chromium
if Chrome is missing. Set `WEBSMLM_BROWSER=firefox` to use Playwright's Firefox
build, `WEBSMLM_BROWSER=webkit` its WebKit (a Safari-like engine); install either separately with
`node tools/node_modules/playwright/cli.js install firefox|webkit`.
Those patched builds run the automated checks, while `tests/harness/test-native-firefox.mjs`
checks release Firefox and ESR directly (Node 22+ and a native Firefox install
required). Use `WEBSMLM_NATIVE_FIREFOX=firefox-esr` to select ESR, and
`WEBSMLM_NATIVE_HEADLESS=0 WEBSMLM_NATIVE_GPU=1` to exercise actual WebGPU.

## Dashboard

Start the local dashboard from the repository root:

```sh
npm --prefix tools run dashboard
# or: cd tools && bun run dashboard
```

It opens a loopback-only control panel for the same package scripts documented
below. Select an individual command or a predefined run, then use **Run
selected**. A predefined run (called a suite in code) is one maintained list of
tests and benchmarks executed in order; choosing one replaces overlapping child
selections so work is not repeated.

**Standard run** (`all`) covers every normal automated group with bounded workloads.
**Everything available** (`everything`) adds the physical simulation regime
matrix plus optional Picasso comparisons on the independent fixture, fixed-seed
simulator, and EPFL high-density truth when that dataset is ready.
`everything:full` also uses larger workloads and adds the
EPFL low-density comparison when ready. Setup, dataset downloads, and live
hardware always remain separate explicit actions. A missing optional dataset is
recorded as skipped with its download instruction; it does not fail unrelated
tests.

The dashboard also provides one-click JavaScript/Chromium and Python/Picasso
setup, a WebGPU probe, per-dataset source and download controls, live command output, result
tables, charts, JSON inspection, and generated HTML reports.
Downloads remain opt-in and are offered one dataset at a time. Active downloads
show percent complete, transferred size, throughput, and ETA in the dataset row
and command log. The dashboard lists only datasets with a working public source
and downloader; private fixtures remain available to local command-line tests.
Each command names the real dataset it uses and whether it is ready. A missing
dataset is recorded as **Skipped**, with a reason and a request to download the
public dataset or provide the documented private fixture; it is not a failure.

Analytics and Results are run-based, not GPU-specific. Select one saved run to
see its GPU, CPU, I/O, livestream, validation, harness, and dataset groups.
Aggregate suites expand into individual test and benchmark rows with their own
pass/fail/skip status, duration, generated artifacts, and captured log. Runs do
not merge with earlier runs. The latest 25 are kept in the single generated
`tests/results/dashboard-runs.json` file.

Results and Reports follow the same selected run. The artifact table never
shows unrelated files from older runs, names the command that produced each
file, and opens JSON details or that run's HTML report. The controller keeps a
run-specific copy of mutable `*-latest.json` and `*.html` outputs so a later run
cannot silently replace the report shown for an earlier selection. Commands
that produce only status and logs show a clear empty-artifact message.

The controller binds to `127.0.0.1`, accepts only package scripts and manifest
datasets from fixed allowlists, and requires a random session token for command
and result endpoints. It has no arbitrary command or path input. Only one
command queue runs at a time.

## Layout

- `tests/gpu/` holds the tests and benchmarks that need (or A/B) WebGPU; see
  [GPU testing](gpu/README.md).
- `tests/cpu/` holds CPU-only correctness and science tests and benchmarks
  (smFRET, MLE variance, viewport render, point-cloud display, CellField worker, drift, calibration,
  sSMLM, SPT, segmentation).
- `tests/io/` holds file-format and loading tests (BigTIFF, rotate, save
  simulated movie, state clearing, multi-file load).
- `tests/livestream/` holds the live-streaming benchmarks and the manual
  Micro-Manager hardware checklist.
- `tests/harness/` holds tests of the harness itself (report generation, the
  dataset registry, the cross-tool report).
- `tests/validation/` holds the optional webSMLM/Picasso cross-validation
  harness; see [validation](validation/README.md).
- `tests/data/` holds the dataset tooling (`download.mjs`, `bench.mjs`).
- `tests/run-suite.mjs` is the aggregate runner over all groups.
- `tests/dashboard.html` and `tests/dashboard-server.mjs` provide the local
  visual runner and analytics view.
- `tests/lib/` contains shared launch, data-path, dataset-registry, comparison,
  result, and HTML report helpers.
- `temp/` contains local real datasets. It is git-ignored and must not contain
  required source files.
- `tests/results/` contains generated JSON, remembered local data paths, and
  latest HTML reports. It is also git-ignored.

## Set up: what the simulated microscope needs, done for you after you accept

The simulated microscope needs Python 3.12 and the kit's environment (to make the sample movie), the inSiliScope module the movie
generator uses, the sample movie itself, and the streaming plugin in Micro-Manager. Nothing of this is bundled: **sample movies are
never downloaded, they are made on your computer.** **Set up** does the missing parts for you, after you accept:

- In the dashboard, Diagnostics: **Set up…** at the top (everything that is missing) or **Set up…** on a red row. A window lists, in
  words, what will be downloaded (from where, how big, which sha256 is required), what will be installed and where, and how to undo
  it. **Accept** runs exactly that plan and the log says what was done.
- In a terminal: `npm --prefix tools run setup:mm -- plan` (what is missing; changes nothing), `... -- apply` (shows the plan, asks
  y/N, does it), `... -- undo`. The simulation scripts ask the same question when something is missing; without a terminal (as when
  the dashboard runs them) they only say where the button is. `--yes` or `WEBSMLM_SETUP_YES=1` accept for an unattended run.

What it can do: Python 3.12.10 from python.org for your user only (no administrator rights, PATH and file associations are not
changed; into `%LOCALAPPDATA%\webSMLM\python312`); the kit's environment (`setup --torch cpu`, the kit downloads its packages from
PyPI); the inSiliScope module (`download --only insiliscope-viewer-module`; saying yes accepts its licence, which the plan shows);
the sample movie (computed here, about 20 minutes and 2.4 GB); the plugin JAR (the verified package in `dist/`, with a
local build as fallback), copied into Micro-Manager's `mmplugins` folder while Micro-Manager is closed.

The Python installer and plugin package are pinned in `tools/setup-manifest.json` by size and SHA-256.
Release downloads also pin the address. Who may serve them
(python.org; github.com for this repository's releases) and who must have signed the installer ("Python Software Foundation") are
fixed in the code (`TRUST` in `tests/lib/mm-setup.mjs`), so the manifest cannot widen them. Only https, every redirect included; a
download that does not match, or that stalls, is removed. The installer's Windows code signature must be valid and name the signer,
and the file is hashed again right before it runs; undo runs only that same file, from Set up's own downloads folder. The plugin
jar is looked into (the plugin classes are there) and handed on; Set up does not unpack it, Micro-Manager loads it, so the hash pin
is what protects a released jar, and a jar you built yourself is not pinned (the plan shows its sha256). Not covered: the kit's own
downloads (the PyPI packages of `setup` are not hash-pinned; the inSiliScope module is checked by the kit against
`tools/segmodel/datasets.toml`). Nothing is written or run before you accept, and the plan is made again after your answer and
refused if it changed. The dashboard answers only requests whose Host is its own address and refuses a foreign Origin.

What it does not do: install Micro-Manager itself (get it from micro-manager.org), give your user write access to Program Files
(if Windows refuses it says so and changes nothing), or delete the large things on undo (the kit environment, the module and the
sample movie are named, not removed). The install steps are for Windows; elsewhere it says what to install.

The maintainer's side: `npm --prefix tools run plugin:release -- --tag vX.Y.Z` builds the jar, uploads it to an existing release
after asking, downloads it back to compare, then pins it in the manifest (commit the manifest); it never creates a release or a tag.
Test: `tests/harness/test-mm-setup.mjs` (no network, nothing installed; the real dashboard page in Chromium).

## Simulated microscope in Micro-Manager (what it puts outside the project, and how to take it back)

`npm --prefix tools run live:microscope` (and the two simulated live experiments, `live:sim-experiment` and
`live:sim-experiment:watch`) open the real Micro-Manager 2.x with a simulated microscope in it, with no click. The first run
puts two things **outside** the project, only while Micro-Manager is closed, and says so in its log:

- a Micro-Manager user profile, `webSMLM-simulation` (one profile file and one entry in
  `%LOCALAPPDATA%\Micro-Manager\UserProfiles\Index.json`, with a copy of `Index.json` kept next to it); your own profiles are not touched;
- the plugin jar `webSMLM_Streaming.jar` in Micro-Manager's `mmplugins` folder (a jar that was there is copied to
  `temp/sim-microscope/jar-backup/` first; what was installed is recorded in `temp/sim-microscope/installed.json`).

The hardware configuration, the command files and the logs stay in `temp/sim-microscope/`, inside the project.

To take it all back, close Micro-Manager (File > Exit) and run

```
npm --prefix tools run live:microscope:uninstall
```

(also in the dashboard, "Take back the simulated microscope's install"). It removes the profile file, its `Index.json`
entry and the copy of `Index.json`, and the jar when a run copied it there (a jar of your own that was replaced is put back; a jar
that was never recorded, or changed since, is left and named). It **refuses while Micro-Manager is open** (Micro-Manager rewrites
`Index.json` when it ends and would bring the profile back) and when Windows cannot say whether it is open; it never closes
Micro-Manager. The next run puts the profile and the jar there again.

If a run says it cannot tell whether Micro-Manager is open, close Micro-Manager and run again; when Windows keeps not answering
and you know it is closed, set `WEBSMLM_MM_CLOSED=1`. If it cannot copy the jar (the `mmplugins` folder is under Program Files),
it stops at once with the error and the remedy: give your user write access to that folder once, or copy the jar by hand while
Micro-Manager is closed. `npm --prefix tools run livestream:test:sim-mm-start` opens the real Micro-Manager twice to check the
start-up (old commands are not run again, a taken streaming port is reported); run it by hand, it is not in the suite.

## Running tests

Package scripts work with npm or Bun. Script names are prefixed by group
(`gpu:`, `cpu:`, `io:`, `livestream:`, `harness:`, `validation:`). From the
repository root:

```sh
npm --prefix tools test                       # fast gate: every test, no benchmarks
npm --prefix tools run all                    # standard: every group, bounded workloads
npm --prefix tools run all:full               # standard coverage, full-size workloads
npm --prefix tools run everything             # standard run plus optional Picasso validation
npm --prefix tools run everything:full        # everything available, full-size workloads
npm --prefix tools run cpu:all                # one group (gpu/cpu/io/livestream/harness)
npm --prefix tools run cpu:test:smfret-anchored-bg
npm --prefix tools run validation:compare
npm --prefix tools run validation:bench:regimes # physical regimes scored against truth
npm --prefix tools run gpu:test:simulation       # simulator correctness
npm --prefix tools run gpu:test:sim-memory       # simulated-movie memory accounting
npm --prefix tools run gpu:bench:simulation      # bounded simulator benchmark

cd tools
bun run all
```

Run one module directly when developing a test:

```sh
node tests/gpu/bench-fit.mjs
node tests/run-suite.mjs --only=bench-fit,bench-render
node tests/run-suite.mjs --cpu --io          # group flags combine; none = every group
WEBSMLM_BROWSER=firefox node tests/run-suite.mjs --tests-only --cpu --io --validation --gpu
WEBSMLM_BROWSER=firefox node tests/harness/bench-browser-stages.mjs
node tests/harness/test-native-firefox.mjs
```

In PowerShell, set environment variables with `$env:WEBSMLM_BROWSER='firefox'`
before the command. Set `WEBSMLM_TEST_NO_OPEN=1` in WSL or CI to keep the
suite from opening its HTML report in a GUI browser. `bench-browser-stages.mjs`
uses one seeded dataset, repeats PCFO, fit, render, and FRC three times, and
writes timings under `tests/results/`.

`run-suite.mjs` flags: `--gpu --cpu --io --livestream --harness --validation` (groups),
`--tests-only`, `--benches-only`, `--full`, `--everything`, `--live-hardware`, and
`--only=a,b` (script basenames without `.mjs`, or roster names), and `--browser=chrome|firefox|webkit`
(sets `WEBSMLM_BROWSER`; the dashboard's `browsers:test:firefox` and `browsers:test:webkit` scripts use it).

## Real-data datasets

The dataset registry is `tests/lib/datasets.mjs`. It includes every real-data
fixture documented in `experimental_data/README.md`: STORM, GATTA-PAINT, the
five EPFL stacks, sSMLM, smFRET, NPC beads, both public sptPALM Cas12a
conditions, and BigTIFF.
`data:list` labels each entry as an automated download or private fixture. Public
downloads remain opt-in; private fixtures are not shown in the dashboard, and no
normal test or suite downloads large data.

Entries with known `sha256`/`bytes` are verified after the fetch (a mismatch
exits non-zero). Archives without a published checksum report that verification
was skipped. The EPFL ZIPs are extracted and flattened to the manifest paths.
The sSMLM archive is about 19.3 GB and STORM is over 5 GB, so start those only
when there is sufficient disk space and time.

```sh
npm --prefix tools run data:list
npm --prefix tools run data:download -- storm3d
npm --prefix tools run data:download:storm3d
npm --prefix tools run data:download:gatta80r
npm --prefix tools run data:download -- epfl-as-beads
npm --prefix tools run data:download -- epfl-as-hd
npm --prefix tools run data:download -- epfl-as-ld
npm --prefix tools run data:download -- epfl-bp250
npm --prefix tools run data:download -- epfl-dh
npm --prefix tools run data:download -- npc-beads
npm --prefix tools run data:download -- ssmlm
npm --prefix tools run data:download:cas12a-targeting
npm --prefix tools run data:download:cas12a-scrambled
npm --prefix tools run bench:dataset -- storm3d
npm --prefix tools run bench:dataset:storm3d
npm --prefix tools run bench:dataset:storm3d:cpu
npm --prefix tools run bench:dataset:storm3d:gpu
npm --prefix tools run bench:dataset:gatta80r
npm --prefix tools run bench:dataset:gatta80r:cpu
npm --prefix tools run bench:dataset:gatta80r:gpu
npm --prefix tools run bench:dataset:epfl-as-hd:cpu
npm --prefix tools run bench:dataset:epfl-as-ld:gpu
npm --prefix tools run bench:dataset:cas12a-targeting
npm --prefix tools run bench:dataset:cas12a-scrambled
```

## Real-data paths

Real-data tests resolve each required file in this order:

1. Its documented default location under `temp/`.
2. `WEBSMLM_TEST_DATA_<KEY>`, where the test prints the exact key.
3. A previously remembered path in `tests/results/.data-paths.json`.
4. An interactive path prompt when stdin is a terminal.

If no valid path is available, the test skips instead of failing. Suite and CI
runs do not prompt. See `experimental_data/README.md` for source datasets and
scientific acquisition parameters.

The live-segmentation test on a private mother-machine set
(`tests/io/test-live-mothermachine.mjs`) does not use the resolution order above
or its skip rule: it reads its two inputs through its own variables and
arguments, and skips when an input is absent but fails when it is present and
wrong. The set lives outside the repo (never copied into it) and the model's
default is under `temp/`; both are read-only:

- `WEBSMLM_MOTHER_MACHINE_DIR`: the folder with the 175 frames `t000.tif` …
  `t174.tif` (CTC `train/02`; default `~/projects/bacterial_segmentation_dataset/CTC/CTC/train/02`,
  the usual checkout). A folder that does not exist skips the rows with
  a named reason; one that exists but holds no frames fails.
- The shipped segmentation model R_v1: `--model <abs>`, else
  `WEBSMLM_SEGMODEL_FILE`, else its run export under `temp/segmodel/runs/`. A
  missing model skips rows 3 and 4; a missing file given with `--model` exits 2.

## Creating a test

Use `test-*.mjs` for a quick correctness gate and `bench-*.mjs` for timing,
real data, or a larger integration workflow. Reuse helpers from `tests/lib/`
and keep application dependencies out of the harness.

For a real-data test, add the dataset/file role to
`tests/lib/datasets.mjs`, then call `resolveDatasetFile(datasetKey, role)` from
`tests/lib/data.mjs`. The manifest owns paths, environment keys, parameters,
download metadata, and supported scenarios. Exit successfully with a clear
skip message when resolution returns `null`. Keep `resolveDataFile()` for a
one-off external fixture that does not belong in the shared registry.
Add complete `source` and `download` metadata only when the public archive and
destination layout have been verified. Those entries automatically receive
Source and Download controls in the dashboard; entries without `download` stay
available to local CLI tests but are intentionally hidden from that list.

Save structured output with:

```js
import { writeResults } from '../lib/report.mjs';

writeResults('bench-example', {
  parameters,
  measurements,
  verdict,
});
```

`writeResults(name, data, options?)` writes
`tests/results/<name>-<timestamp>.json`. A standalone run also generates and
opens a scoped HTML report. The suite sets `WEBSMLM_TEST_SUITE`, collects the
result files from that run, and opens one aggregate report instead. Pass a
specialized `reportWriter` only when the default GPU report is not appropriate,
as the Picasso harness does.

The suite also stores a bounded log on each command record. Keep important
diagnostics on stdout/stderr so the dashboard can show the exact output for the
selected test without combining it with another run.

Set `WEBSMLM_TEST_NO_OPEN=1`, or run under `CI=1`, to create reports without
opening a browser. Suite runs update `gpu-latest.json` and `gpu-report.html`;
Picasso runs update `picasso-latest.json` and `picasso-report.html`.

When adding a package command, point it at the test module from
`tools/package.json`. User-facing scripts appear in the dashboard automatically;
setup, generic argument-taking, lifecycle, and dashboard scripts stay outside
the selectable command list. Add a module to the roster in
`tests/run-suite.mjs` only when it belongs in the aggregate suite; preserve
direct execution for focused debugging. New JSON files in `tests/results/`
appear automatically, with a generic table when no specialized summary exists.

See [GPU testing](gpu/README.md) and
[Picasso cross-validation](validation/README.md) for harness-specific details.

`WEBSMLM_HEADLESS=1` keeps the tests and benchmarks that show a browser window by default from doing so.
`WEBSMLM_BROWSER_ARGS` (space-separated) passes extra flags to the Chrome/Chromium `tests/lib/launch.mjs` starts (not to Firefox or WebKit) — e.g. on a headless
Linux machine without a display, `--enable-unsafe-webgpu --enable-features=Vulkan` gives WebGPU through SwiftShader (correctness
checks only, not GPU speed).

On Windows laptops with two GPUs, Chrome's WebGPU adapter follows the Windows per-app graphics setting (Settings → Display →
Graphics, or `HKCU\Software\Microsoft\DirectX\UserGpuPreferences`), not `powerPreference` or command-line flags; the
benchmarks print the adapter they got.
