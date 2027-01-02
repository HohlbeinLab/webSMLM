# webSMLM — Documentation

A detailed reference for every button, control, parameter and module —
complementary to the in-app **Quick guide**, which stays deliberately sparse
(a quick walkthrough, not a manual). This file is the place for the detail
that doesn't belong in a UI popover: exact defaults, min/max/step, what each
control actually does under the hood, and the on-disk file formats.

**Scope note:** this describes behaviour, not implementation — it should stay
accurate without needing a rewrite on every internal refactor. When editing
`webSMLM.html`, prefer expanding this file over adding a long inline comment;
a comment should only explain a non-obvious *why*, not *what* (see
`CLAUDE.md`). If a described default/range drifts out of sync with the
`PARAMS` registry, `PARAMS` is authoritative — this file describes it, not
the other way round.

**This file is also the source for the app's own in-app "more info…"
popups** (the `.hint` divs next to each sidebar control group — a third,
separate layer from both this manual and the sparse Quick guide modal).
Each popup's content lives inside a `<!-- HINT:<name> --> ... <!-- /HINT:<name>
-->` marker below, kept in sync with `webSMLM.html` by `tools/sync_hints.mjs`
— edit the marker, then run the script; never hand-edit a `.hint` div
directly (see `CLAUDE.md`'s **Documentation build** section for the full
mechanism).

References below point at `webSMLM.html`'s own `id=`/function names, which
stay stable across versions — exact line numbers aren't given, since they
drift as the file grows.

---

## 1 · Exploring the user interface

### Header

Two small buttons live top-left of the whole page, outside the header
itself: `sideToggle` (⇤, collapse/re-open the sidebar — floats as an
overlay on re-open so toggling never resizes the canvases) and `sidePin`
(📌, dock a floating sidebar back into the normal layout).

The top right of the header holds three controls outside Save/Load Settings.

- A **colour theme** switch — three small icon buttons
  (`themeLightBtn`/`themeDarkBtn`/`themeContrastBtn`, ☀/☾/◐), one click
  each to switch between dark (the app's original look), light, and a
  high-contrast theme. Persisted via `localStorage` (`webSMLM_theme`),
  wrapped in `try`/`catch` — a blocked/unavailable store falls back to
  dark (this app's only theme before this existed) on read, and silently
  keeps working for the rest of the session (just not remembered next
  visit) on write; no error ever surfaces either way.
- `layoutToggleBtn` ("Stack panels"/"Side by side"), which switches the
  two main data panels between side-by-side and stacked (full-width, one
  above the other), overriding the automatic choice `initScrub()` makes
  from the loaded stack's own aspect ratio. Hidden below the ~860px mobile
  breakpoint, where the panels are already forced to one column
  unconditionally — the toggle would have nothing left to switch there.
- **AI assistant** opens a guide and local analysis tools. Model connections are optional.

A second, unrelated `localStorage` key (`webSMLM_lastVersion`) tracks which
release this browser last saw, independent of theme — see **Log window**
below for what it does.

### AI assistant (experimental) {#assistant}

**AI assistant** opens beside the analysis panels. The plus button shows
suggested tasks. Use **Add a local image** beside it to see which views
are available. **Esc** closes the viewer, the image menu or the assistant. **New
conversation** starts a separate thread. **Chat history** (the clock icon)
lists the chats saved in this browser. Search for the first question, then
choose a chat to continue it. Opening a chat leaves the current movie and
settings unchanged. Earlier tool buttons do not run again. After reloading,
reconnect to the same model with matching sharing settings to continue with
its recent exchanges.

**Export** saves a single HTML file you can open offline. It includes the
conversation, tool details, shared images, figures, guide references and
available analysis snapshots. Inspect these files for sensitive information
before sharing. To keep original pixels and localization tables, save the
movie and results separately. The live preview records the last displayed
view, while a captured figure is saved as its own image.

Saved chats use IndexedDB in the current browser profile. Clearing site data,
closing a private window, storage limits or changing where you open the page
can make history unavailable. Export important experiments before doing so.
The × next to a chat asks for confirmation before deleting that chat.

The offline guide searches built-in help,
control descriptions, parameter labels and sections 2–8 of the bundled manual. Check its named section if an
excerpt only answers part of your question.

Try “Walk me through webSMLM”, “Open segmentation” or “What does NeNA do?”
**Show me** highlights the control. For analysis, type a direct request and
press **Enter** or **Send**. **Shift+Enter** adds a line. Recognized commands
run locally even with a model connected. Open a step in the conversation to
see inputs, elapsed time and recent log entries. **Cancel** stops queued
steps. A running operation may need to finish or reach a stopping point.

| Type this | What you get |
|---|---|
| Summarize this movie | Dimensions, counts, the sharpest usable sampled frame and a projection |
| Show frame 8 and the projection / Show both panels | Snapshots of the requested views |
| Set threshold to 4.5 | A validated change and an **Undo** button |
| Set photons to 500 then simulate 50 frames with background 5 | Simulation with those inputs and the current remaining settings |
| Estimate readout noise | A robust temporal noise estimate in ADU from up to eight frame pairs |
| Estimate gain and offset | The existing camera estimator and plot |
| Auto analyse this movie | Detection check, localization and drift comparison when supported |
| Compare drift / Correct drift / Compute precision | Held-out AIM comparison, supported correction or NeNA precision |
| Track particles then show tracks | Tracking, plot and trajectories on their own |
| Segment cells / Show mask | Apply the selected method or view the existing mask alone |
| Find sites of interest then pair DD + DA then extract time traces | smFRET analysis using the sidebar settings |
| Pair spectral localizations | sSMLM pairing using the selected mapping |
| Show logs | The last ten local log entries |
| Show all settings / Check memory | Active controls, estimates, recorded GPU paths, fallback and latency |
| Measure frame 8 / Show PSF for localization 3 | Pixel statistics or the original spot crop with available fitted widths |
| Preview PSF / Run 3D calibration | Simulated optical kernel or a fit to a bead stack |
| Estimate COMET drift / Correct drift with AIM | A separate drift estimate or a correction of the measured frame range |
| Show trace 2 / Preview spectral pairs | Samples from a site or candidate spectral pair distances |

A slash in the table separates alternatives. Chain up to eight analysis
steps with “then”. Use “Show” or “Set” with a parameter ID from the
reference for detailed settings. The current mode, valid range and step
still apply. Check simulation settings before running. When estimating
read noise, use independent dark frames. Light, blinking and motion add
variance. This check leaves the camera settings alone.

Choose your own files in the system picker. A replacement that could
discard current results may ask for confirmation. A task stops when a
required control is unavailable. **Send** becomes **Stop** during a request.
When the provider supports streaming, the answer appears as it arrives.
The chat shows public summaries when supplied. Expand a tool name to see
its details and timing. To review each proposed plan before it runs, turn
off **Auto-run tools** in **Model settings** and choose **Done**.
Click a preview to enlarge it. These images are rendered
locally for inspection. Use the normal export controls for full-resolution
data. The page retains up to 24 static previews and 240 conversation
entries in the active view. Reopen the chat in History to see older entries.

#### Checking a movie

1. Check pixel size, gain, offset, fit method and frame range. A 3D fit
   needs a matching bead calibration. These values depend on the acquisition.
2. **Check focus** samples up to 17 evenly spaced raw frames
   in the selected range. On a central crop up to 192 × 192 pixels, it
   divides the summed squared two-pixel differences in x and y by four
   times the summed squared deviations from the mean. It skips flat fields
   and fields with little neighbouring-pixel correlation. Use **Show frame**
   to inspect the highest score. Compare like scenes only. Noise, blinking,
   sample motion and the chosen crop all affect the result. A sharpness
   peak gives neither a z coordinate nor a direction to move a stage.
3. For Wavelet or DoG, webSMLM counts candidate peaks on the crops and on
   their reflections in intensity about the mean. It tries k from 3 to 6
   by 0.5. The first level with at least five peaks total, at least as
   many peaks as usable frames and at most 5% as many reflected peaks is
   suggested. This heuristic assumes roughly symmetric background noise.
   The reflected count can include filter artefacts and does not estimate
   the true false-positive rate. Inspect the green boxes and accepted spots.
   Box filtering, fixed beads and temporal median filtering need manual settings.
4. **Auto analyse** sets k when supported and asks before replacing results.
   Without a supported threshold it stops. Otherwise it runs Localize and
   compares drift settings if enough localizations are available.

**Compare drift settings** also works on imported frame localizations.
It takes up to 24,000 regularly sampled original points, deterministically
holding out about one third. AIM fits x/y on the remainder with the current
search radius. The comparison needs at least 120 training and 50 held-out
points, a frame span of 15 to 100,000 and a search radius up to 300 nm.
It tries several segment lengths including the current one when it gives
3–64 segments. The score is the cosine similarity of early and late held-out
point counts in 30 nm bins, averaged over four grid offsets. A gain above
0.02 over the uncorrected score offers **Correct x/y**. The images use the
same field for all windows, with early points in cyan and late points in
red. The score measures overlap. Use NeNA separately for precision. This rule is
exploratory. A changing or moving specimen can score better after an
incorrect correction. The button or “Correct drift” recalculates the
recommended AIM correction from the full table
with 100% sampling and z correction off, replacing any previous correction.
Inspect the drift plot before exporting.

#### Watching a live acquisition

Choose **Watch live frames** to follow a stream, or type “Open live view”
to connect to the configured local WebSocket. The browser localizes
incoming chunks and can run live segmentation. The monitor scores the
newest frame in each chunk and updates one inline preview up to five times
per second. The displayed time covers the central image check only. Camera,
transfer, decoding, localization and segmentation have separate costs.

Type “Auto-tune live view” or tick **Set k once** before streaming.
The first frame can set a supported threshold for that session. It leaves
the sidebar alone and keeps the configured value if evidence is weak.
**Stop watching** ends monitoring. **Stop** ends the browser stream.
Neither switches off the camera. No language model runs in this loop.

Ask questions while frames arrive. The active stream owns the main panels.
The assistant can measure a retained frame, project the retained interval,
estimate gain and offset without applying them, or compute NeNA, FRC and drift
from accumulated localizations. A live drift correction applies through its
reported interval. Run it again to include later arrivals. Cross correlation
requires all raw frames for the interval. Use a saved movie for temporal median
filtering and analyses that need an uninterrupted full stack.

Detection edits apply from the next processed chunk. The log records the
first frame of each new setting and scrub-back uses the matching detector.
**Auto analyse** can choose a supported threshold from the retained frames.
Camera calibration and fit methods stay fixed for an active session.
“Simulate a movie” uses a separate simulation and ground truth even while
waiting for the first camera frame. **Save sim. movie** saves it immediately.
Use **Show movie** after acquisition to view it in the main panels.

#### Synapse and Micro-Manager

Open **AI assistant → Synapse · microscope**. For this build, copy the
local **webSMLM Streaming 0.4.2** JAR into Micro-Manager’s `mmplugins`
folder while Micro-Manager is closed. Keep just one version in that folder.
Restart Micro-Manager, select the microscope’s usual hardware configuration
and open **Plugins → webSMLM Streaming**. Keep the listener on localhost,
select **Review local Synapse requests**, then press **Start**. The box
starts off each session. Streaming alone works with the box off.
Use only trusted local pages.

Start Micro-Manager on the microscope computer. Synapse connects to
the running plugin directly, without Node.js or a language model.

Use **Read microscope** first. The plugin reads the currently loaded devices
and their assigned roles at runtime. The operator reviews each request in
Micro-Manager. Status, camera previews and measured values return to the
requesting local tab. Opening a device connection for a single command
does not replace the current movie. Replies from a language service cannot
issue hardware commands.

| Example request | Action |
|---|---|
| Microscope status | Shows assigned camera, exposure, XY and Z, reported limits, direction and pixel calibration. Expand **Devices and presets** for details. |
| Inspect camera / Inspect Z / Inspect device Filter | Lists property names, access, reported ranges and choices. Selected controls also include the current value. |
| Open live view | Connects the webSMLM frame receiver. |
| Start camera live / Stop camera live | Requests a change to the Micro-Manager camera Live state. Stopping the browser stream leaves the camera alone. |
| Move X +1 µm / Move Y -1 µm / Move Z +0.1 µm | Requests a relative change in drive coordinates. X/Y accept 0.001–10 µm per axis request, Z accepts signed steps from 0.001 µm. Steps over 1 µm require a finite reported range consistent with the position readback. |
| Zoom in / Zoom out / Zoom to 2x | Changes the Snap/Live display. An optical magnification change requires a supported motorized device and a configured preset. |
| Use preset Filter = Green | Uses a named preset containing only supported state selectors or magnifiers. Replace the example with names from the status report. |
| Set camera Binning to 2 / Set camera Gain to 5 | Checks the assigned camera, writable property and enumerated choices or numeric limits. Pixel type, readout mode, rate, speed and pixel clock are also recognized when advertised. |
| Set exposure to 12 ms / Snap a frame | Sets and reads back exposure or takes one fresh image with a preview. |
| Optimize exposure / Improve focus | Runs one of the checks below. |
| Optimize microscope image | Checks exposure and focus under one approval, with at most eight snaps. |

Send one device command at a time. Stop acquisitions and camera Live
before requesting fresh images, Z motion or optical and camera changes.
Stop the browser stream before changing camera properties or presets
after acquiring frames. Verify the pixel size, gain, calibration and
orientation again after changing optics or binning.

**Focus and exposure goals.** Use a single 8–16 bit grayscale camera and
a stationary field with measurable structure. The exposure check uses
the central crop’s 99.9th intensity percentile. It tries to bring this near
70% of the reported range with one trial between half and twice the
initial exposure and at most 1000 ms, within reported driver limits.
An unsuccessful trial restores the starting value when the device state
can still be verified. This heuristic does not determine an optimal dose
or compensate for bleaching, camera offset or changes in illumination.

“Improve focus” samples five Z planes in 0.1 µm steps centered on the current
coordinate. “Improve focus with 0.05 µm steps” selects another increment
from 0.001 to 0.25 µm. The score uses two-pixel differences normalized by
contrast on a central crop up to 256 × 256 pixels. A new plane must be
an interior peak with usable structure, exceed the baseline by 5% and
both neighbors by 2%, and pass a fresh verification snap. Flat fields,
clipping, edge peaks or weak improvements leave the original Z selected
when the scan completes normally. The inline previews show acquisition
order. Expand **Frame measurements** to compare Z, exposure, sharpness and
intensity across frames. Scores measure relative sharpness on this field only.

**Instrument checks.** Z direction can be unknown. Positive means an
increasing coordinate on the assigned drive. Check the proposed range
and objective clearance before approving. A missing driver limit says
nothing about mechanical clearance. The plugin checks targets against available
position bounds. Where Z limits are absent or cannot be verified it
restricts each requested Z step to at most 1 µm. Snaps and Live can activate a shutter
or illumination. Continuous focus must be released in Micro-Manager
before a Z scan. The bridge checks for changes between steps and avoids
further motion on cancellation or loss of state. Check the actual position
and exposure after an interruption. **Stop** cannot undo an issued command.
Use the instrument’s stop control for immediate intervention.

See the [Micro-Manager configuration guide](https://micro-manager.org/Micro-Manager_Configuration_Guide),
[MMCore reference](https://micro-manager.org/apidoc/MMCore/latest/class_c_m_m_core.html),
[Snap/Live API](https://micro-manager.org/apidoc/mmstudio/2.0/org/micromanager/SnapLiveManager.html),
[display API](https://micro-manager.org/apidoc/mmstudio/2.0/org/micromanager/display/DisplayWindow.html)
and [autofocus manual](https://micro-manager.org/Autofocus_manual) for
the underlying roles and operations. Synapse implements its own bounded
image comparison. It does not invoke an arbitrary autofocus plugin.

#### Optional language service

Open **Model settings**. The **Offline guide** works without a connection.
If you select another option, check who will receive your message before
sharing it. Leave out identifying details, credentials and confidential data.

**Local models and gateways.** For privacy, we recommend a model running on
your computer. Start your server and choose **HTTP · local or gateway** or
**OpenAI-compatible · HTTP**. Both open the same settings. The presets fill in
editable addresses. No server starts and no model is downloaded by webSMLM.

| Server | Suggested API base |
|---|---|
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | `http://127.0.0.1:11434/v1` |
| [LM Studio](https://lmstudio.ai/docs/developer/openai-compat) | `http://127.0.0.1:1234/v1` |
| [Unsloth Studio](https://github.com/unslothai/unsloth/blob/main/studio/backend/routes/inference.py) | `http://127.0.0.1:8888/v1` |
| [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) | `http://127.0.0.1:8080/v1` |
| [vLLM](https://docs.vllm.ai/en/stable/serving/online_serving/openai_compatible_server/) | `http://127.0.0.1:8000/v1` |

Use the address shown by your server. To use a different service, choose
**Custom server or HTTPS gateway**. Enter the base path only. webSMLM appends
`/models` for discovery and `/chat/completions` for messages. If listing is
unsupported, enter the exact model ID. Plain HTTP is limited to loopback.
Leave **Server API key** blank unless your server or gateway asks for a key.
Use a restricted key issued by that server. webSMLM sends it as a bearer token
only to the address shown. Keep cloud provider keys and account passwords
out of this field. Changing the server clears the key and model. Check sharing
again before sending to a new destination.
**Back** or **Esc** discards unsaved edits and returns to chat with the
previous model, context and draft. **Done** applies changes. If you have
a draft, **Save & send** also sends it. Disconnecting or signing out takes
effect immediately.

Check that the server runs your selected model locally with external
forwarding disabled. A loopback address identifies the first destination
only. For example, set `OLLAMA_NO_CLOUD=1` in the Ollama server environment
and restart Ollama to [disable its cloud features](https://docs.ollama.com/faq).
Browser access requires the server to allow the page origin and any
authorization header. If opening a file directly fails, serve the page
locally and allow that specific origin. Avoid permissive cross-origin settings.

**ChatGPT plan.** Use an eligible account with **webSMLM Streaming 0.4.2**
on the same computer. Update older plugins first. No Node.js or separate
assistant program is required. Messages go to OpenAI and use your plan limits.

1. In **Model settings → ChatGPT plan**, install webSMLM Streaming 0.4.2
   once. Close Micro-Manager first. Choose **Download plugin (.jar)** and copy
   `webSMLM_Streaming.jar` into `mmplugins` inside the Micro-Manager folder.
   Keep only one version. **Where do I put the file?** shows Windows, macOS
   and Linux instructions. No build is required.
   If **Install in folder** is available, choose the installation or its
   `mmplugins` folder. This checks the existing JAR and backs it up before
   an approved replacement. Use the download if the browser blocks writes.
2. Reopen Micro-Manager, open **Plugins → webSMLM Streaming** and press **Start**
   on localhost. Leave **Review local Synapse requests** off for chat alone.
   The plugin address must match the one shown in the setup panel
   (default `ws://localhost:8765`). You can keep the camera off.
3. Use a trusted local file, localhost or the
   [webSMLM site](https://hohlbeinlab.github.io/webSMLM/webSMLM.html).
   Choose **Model settings → ChatGPT plan → Connect** at the bottom.
   Your browser may ask to connect to this computer.
   If the connection fails, keep Micro-Manager running and check that
   **Change WebSocket URL** matches the plugin. Retry after it starts.
4. Compare the number in webSMLM with the number in Micro-Manager. Approve
   only if they match and you initiated the request. The plugin opens OpenAI
   in your browser. Select your account and approve plan access.
5. Return to webSMLM. The models load automatically. Choose a model and
   select **Done** or **Save & send**.

The plugin handles [OpenAI’s temporary local callback](https://developers.openai.com/siwc/token-sharing-open-source/sign-in).
It keeps tokens in Java memory and saves registration metadata in Java
Preferences. The browser remembers the working loopback address and plugin
version. The chat socket is separate from the camera stream and device commands.
The older 0.4.0 bridge supports text and analysis only. Version 0.4.1 adds
images. Install 0.4.2 and restart Micro-Manager to stream answers.
Closing the connection ends the local session. **Sign out** also
requests revocation from OpenAI.

**OpenRouter.** Sign in from HTTPS, localhost or a trusted local HTML file.
No Micro-Manager installation is required.

1. Choose **OpenRouter** and **Sign in & list models**. The new tab uses
   [OpenRouter's PKCE sign-in](https://openrouter.ai/docs/guides/overview/auth/oauth).
   Review the requested access, credit limit and expiry. webSMLM suggests
   one hour. You can change the expiry before approving. OpenRouter uses
   separate credits from a ChatGPT subscription.
2. Approval happens in the OpenRouter tab. If a browser blocks that tab,
   use **Open OpenRouter**. Hosted pages return automatically. For a local
   file, paste the one-time code shown by OpenRouter into webSMLM within
   ten minutes. Keep your API key private. After connecting, choose a
   model or enter its ID. OpenRouter routes prompts to a model
   provider. Check the provider's [data policy](https://openrouter.ai/docs/guides/privacy/data-collection)
   before sharing sensitive information.
3. webSMLM keeps the key in memory in the current tab. **Disconnect**
   forgets it. To revoke access at the provider, remove the key from
   [OpenRouter keys](https://openrouter.ai/keys).

**Choosing a model.** Check the destination. For an OpenAI-compatible
server, choose **List models**
or enter the model ID. Leave **Reasoning effort** at its default unless
your model supports another value. Choose **Done** to apply your settings.
With a draft, **Save & send** also sends it immediately. **Use offline guide**
returns to local tools.

**Send** and **Enter** send a question to the enabled service immediately
when it is not a recognized local task. The composer shows the destination.
The service receives the selected model and reasoning preference, your
question, instructions, matching guide excerpts, allowed action names and
up to 12 recent text exchanges for the same model, destination and sharing
mode (24,000 characters in total). **Share
current analysis with each question** defaults on. **Review analysis details**
shows the settings, working controls, measurements, compute estimates and
diagnostic categories. The snapshot distinguishes configured values from
recorded fit settings. Full logs, file names and server credentials are excluded.
Turn off sharing for a general question.

**Include current images** defaults on with a compatible bridge. Turn it off
for a text-only model. Each request can carry up to six PNGs, including current
panel views (up to 900 pixels on the long edge), a contrast-scaled raw frame
(up to 768 pixels) and the newest retained frame when paused on an earlier one.
The image menu attaches an extra view or a separate PNG, JPEG, WebP or TIFF
picture (first frame) to the next model question. Pasting an image works too.
These attachments leave the current movie and camera unchanged. Review images
for sensitive labels. PNG brightness is for display. Pixel measurements use
the source values in ADU. Incoming frames are sampled locally while monitoring
or sharing. No model request is triggered by arrival of a frame.

**Auto-run tools** is on by default and the browser remembers your choice.
It requires analysis sharing. It authorizes up to two rounds of browser
analysis and two follow-up requests per model question. Each round permits up to 16 settings
and six named actions. Follow-ups include updated views when enabled and can
include numeric results such as 32 localization rows, 64 samples per trace
channel or a patch of up to 256 pixel values per tool. A provider may store or
forward this information, even with a local API address. Existing prompts to
replace results still apply. Inspect the reported frame ranges and check
scientific assumptions before using the results.

The page renders headings, emphasis, lists, tables, code and common math
expressions using native MathML. Model answers can be wrong. The page may
run a limited set of local checks from a model response to a task. Model
text cannot operate the microscope, open files or run terminal commands.

### Sidebar — action buttons

| Button | id | Does |
|---|---|---|
| **Load data** | `loadBtn` | Opens a file picker accepting EITHER a movie (one multi-frame TIFF or BigTIFF, a native Nikon `.nd2`, a FITS file, or Ctrl/Cmd+click several files to combine them into one stack, natural-sorted by filename — either several single-frame TIFFs, one file = one frame, e.g. a per-frame camera dump, OR several multi-frame files (TIFF, ND2 or FITS, not mixed) from ONE continuous acquisition, each file = a chunk of frames; which one is auto-detected from the first file's own frame count) OR a single localization file — a CSV written by **Save data** (or ThunderSTORM), an `.smlm` archive (ShareLoc.XYZ), or a Picasso `.hdf5` (optionally Ctrl/Cmd+click its `.yaml` with it; see [§6](#6-csv-export-format)) — OR a single JSON file webSMLM saved — smFRET traces (**Save traces**), settings (**Save settings**) or a 3D calibration — told apart by the file's own `format` field (older settings/calibration files without one are recognised by their contents). Movie vs. localization file (`.csv`/`.smlm`/`.hdf5`) vs. JSON is detected by file extension; mixing types in one selection is refused with a logged error — pick one type at a time. See **in/out**/**pipeline** below. |
| **Simulate movie** | `genBtn` | Generates a synthetic stack from the *Simulation* module — no file needed, useful for a quick smoke-test or teaching demo. |
| **Load settings** | `loadSetBtn` | Opens a `.json` file (as saved by **Save settings**) and applies every recognised `{id: value}` pair to the `PARAMS` registry — unknown/legacy keys are logged and ignored, not errored on. |
| **Save settings** | `saveSetBtn` | Dumps the *current* value of every `PARAMS` entry (not just ones with a page control) to a `webSMLM_settings.json` file — see [§4](#4-settings-json-format). |
| **Localize** | `runBtn` | Runs detection + fitting over the Localisation frame range (**First/Last frame**, the whole stack by default) of the loaded/simulated movie, then renders the reconstruction — the main action. Disabled until a stack is loaded. |
| **Stop** | `stopBtn` | Requests an early stop of a running **Localize**, **Correct drift** or **3D calibration**, or ends a live-streaming session. Localize keeps whatever localizations were gathered so far (a partial result is still valid). If Localize fails on the way, for example because the file can't be read further, it keeps them too, but marks the result as incomplete: frames may be missing in between. Drift correction previews the partial curve but doesn't apply it. Calibration discards everything instead — a calibration fit needs the WHOLE configured z-range, so a partial one would be silently biased, not just smaller; press **Calibrate** again to restart with a narrower/correct frame range. |
| **Save data** | `saveBtn` | Saves the table of the current (filtered) localizations, including their track and cell numbers after **Track** or a segmentation. You are first asked for the file type: a ThunderSTORM-compatible CSV, a `.smlm` (ShareLoc) or a Picasso `.hdf5` — see [§6](#6-csv-export-format). Disabled until there are localizations. |
| **Save plot/image** | `saveImgBtn` | Asks which window to save and as what file type, one row per window; each click saves one file. The raw frame or reconstruction saves as a supersampled PNG; a plot (calibration/drift/NeNA/FRC/PCFO/line-profile/histogram) as PNG or as SVG (a vector graphic: sharp at any size and editable). **Both windows** saves two files. With a single image on screen there is nothing to ask and it is saved as PNG at once. Chrome and Edge then ask where to save; Firefox and Safari download the file directly (enable the browser's “Ask where to save each file” setting to choose the location). |
| **View data/filtering** | `tableBtn` | Opens the sortable, filterable localizations table — see [§5](#5-table--filter-grammar). Disabled until there are localizations; during **Live streaming** this enables as soon as any localization has arrived, same as **Correct drift**/NeNA/FRC — see [§2](#table)'s "Available during Live streaming" note for what's restricted (committing a new filter) vs. not (browsing/sorting/histograms). Loading a CSV back in (via **Load data** above) works exactly as after a Run — table, reconstruction, NeNA/FRC/drift/re-export all function on it, using only what's in the CSV plus the *current* Pixel size / Magnification controls; there's no raw frame data, so `stack` is left untouched and re-detection/live preview stay unavailable for CSV-loaded data — see [§6](#6-csv-export-format). |
| **Quick guide** | `helpBtn` | Opens the in-app quick-reference modal (guided workflow, acknowledgements, licence). Shares its row with **View data/filtering**. |

**Which folder the file dialogs start in** (Chrome and Edge): every load and save dialog opens in the folder of the data
loaded last: a movie, a localization file or smFRET time traces, opened with **Load data** or dropped on it. Loading settings, a
calibration, a mask or a model does not change it, nor does a simulated movie. **Load settings**, **Load calibration…** and
**Load model…** return to the folder each of them used last, if any. Before any data is loaded, the browser chooses the folder.

**Empty image panels** are grey and say what to do next, for example *Load data, or press Simulate movie.*

**Greyed-out buttons**: a button can be clicked only when it has what it needs. Hover over a greyed-out one and its
tooltip starts with the reason, for example *Needs localizations: run Localize*. While something is being calculated,
all action buttons are locked except **Stop** (where the step can be stopped), **Save settings** and **Save plot/image**. While
a file is being read, **Load data** stays usable too: a newer choice replaces the one still loading. A file that cannot be read
changes nothing: the movie and localizations loaded before stay.

**Drag and drop**: every Load button — **Load data**, **Load settings**, **Load calibration…**, **Load ground truth**, **Load source image** and **Load segm. image** — also takes files dragged onto it. While files are dragged over the page, the buttons that can take a drop (enabled, on screen, not inside a closed section) get a dashed outline, and the one nearest the cursor grows into a larger drop pad that names its target; the pad follows the cursor from button to button and closes when the cursor is away from all of them (the cursor then shows "no drop"). A drop hands the files to that button's own file input, so the result is exactly that of choosing them in the dialog. **Load data** takes several files at once; the other buttons take one (if several are dropped the first loads and a `!!!` line in the Log says so), and a folder is refused. A drop anywhere else loads nothing, and the browser no longer opens the file in place of webSMLM.

**Keyboard hotkeys**: hold **Alt** (the same physical key macOS labels
Option/⌥) to show numbered hints over these 10 buttons, in on-screen order —
tap the matching digit to click one. Add **Shift** and the same 10 digits
instead toggle one of the 10 collapsible module sections below open/closed,
scrolling to and focusing its header so the next Tab press lands on that
section's first field. A hint only appears for a button that's currently
enabled or a section currently on screen; the digit each one maps to never
changes based on that, so it stays predictable across sessions. **Alt+T**
(either Shift state) jumps straight to the log terminal (below). Three more
fixed letter bindings, which also work with or without Shift and show their
own hint badges whenever Alt is held, reach a few frequently-used fields
directly: **Alt+P** jumps to and selects **Pixel size (nm)**, **Alt+F** to
**Frame time (s)**, and **Alt+S** clicks the **Stack panels**/**Side by
side** toggle.

### Sidebar — Pixel size (nm) / Frame time (s) {#sidebar-pxnm-frametime}

`pxnm` and `frametime` sit as two plain, always-visible rows directly below
the action buttons/progress bar — deliberately NOT inside any collapsible
module. `pxnm` used to live inside **Localisation** (collapsed by
default) alongside Gain/Camera offset; pinned out here instead (v1/first
pass, expected to be refined further) since it's easy to forget it's there
while buried in a closed section, despite feeding the scale bar, z, and
every exported CSV coordinate — see [§3](#render-params) for the full
parameter entry. Gain/Camera offset stay inside **Localisation**
for now.

Changing **Pixel size (nm)** re-renders a shown reconstruction and repaints a shown plot; if the plot
is the **FRC** or **NeNA** it is recomputed, because their results are in nm (for FRC also the curve and the
sampling pixel).

`frametime` (labelled **Frame time (s)**, renamed from `sptFrameTime` in
v0.12.1-dev) joined it for the same reason: a per-dataset acquisition
property exactly like pixel size. It sets the time axis of the smFRET time
traces (and `time_s` in saved traces) and the diffusion coefficients, MSD
and track durations of **Single-particle tracking**; it is never taken
from the file (a frame interval found in the metadata is only logged as a
hint). See [§3](#spt-params) for the full parameter entry and
[§8](#8-headless-api-window-websmlm) for the temporary `sptFrameTime`
back-compat alias (headless `config`, saved Settings JSON, and `?autorun=`
URLs with the old key all still work, with a deprecation warning logged,
until external scripts/settings have had time to migrate).

### Sidebar — collapsible modules

Each is a `<details>` element; opening one doesn't affect the others. All
carry their own **more info…** button, opening a popup with in-context help
(a shared `#infoModal`, same mechanism as the localizations table popup,
rather than expanding inline — inline hint text at the sidebar's own
font-size/contrast was hard to read for anything longer than a line or two)
— this section summarizes what's *in* each, not what the help text already
says.

- **Localisation** (`locBox`) — **Real-time update**, then
  Gain/Camera offset/**Get estimate** (moved to the top, right below it —
  the module's three most-consulted controls), then fit method, detection
  filter, FTM, frame range; one shared "more info…" popup covers all of it
  (`pxnm` itself moved out to its own always-visible sidebar row, see
  above). See [§3](#detect-params)/[§3](#fit-params)/[§3](#export-params).
- **Rendering of localisations** (`renderBox`) — magnification, colour map, and
  (3D/sSMLM-paired results only) depth/distance colouring. See
  [§3](#render-params)/[§2](#render).
- **Drift correction & precision** (`driftBox`) — **Correct drift**/**Show
  drift** (AIM or Cross correlation), plus **NeNA**/**FRC** underneath —
  one section, one shared "more info…" popup (two independent JS modules,
  `drift` and `locprecision`, that turned out to be workflow-sequential
  enough — correct drift, then measure how good the corrected result is —
  to combine in the sidebar). See
  [§3](#drift-params)/[§2](#drift)/[§2](#locprecision).
- **Memory, rotation, GPU & streaming** (`memBox`) — `memBudgetGB`/`memgb`/`chunkmb`,
  plus **Use GPU acceleration** (`useGpu`, declared/read by **fit** and also
  consumed by **render**/**locprecision**'s own FRC — physically placed
  here, not under any one of those three, since it's genuinely shared).
  See [§3](#in-out-params)/[§2](#in-out).
- **Gain, offset & 3D calibration** (`calibBox`) — two calibrations done once per
  setup, before the main Localize. The upper fields and **Estimate** read camera gain
  and offset from the loaded recording; the lower ones, **Calibrate** and
  **Save calib.** need a bead z-stack. See
  [§3](#pcfo-params)/[§2](#fit)/[§2](#3d-calibration)/[§7](#7-calibration-json-format).
- **(Advanced) Simulation 2D-3D SMLM** (`simBox`) — only relevant when using **Simulate
  movie**: structure, blinking, background, camera and a physical (vectorial Zernike) PSF, plus
  **Compare to GT**. It sits right below **Gain, offset & 3D calibration**, which simulations use often (Calib. 3D
  stack → Calibrate), so that module isn't buried under the Simulation sub-groups. "(Advanced)": a model
  with real assumptions, so its results hold for the simulated physics, not automatically for real data. Start with the [Simulation guide](#simulation-guide); reference in
  [§2](#simulation) and [§3](#simulation-params).
- **(Advanced) Pairing of localisations** (`sSmlmBox`) — pairs 0th/1st-order
  localizations from a diffraction grating (or a prism-split donor/acceptor
  pair, for smFRET); enabled as soon as there are localizations (Run or
  **Load data**), not gated on a specific fit method. The sidebar label's
  "(Advanced)" prefix flags this as one specific, scope-limited method
  (directional pairing on a single configured bearing/tolerance), not a
  general-purpose technique — same prefix on **Time traces and FRET** and
  **Single-particle tracking** below, for the same reason. See
  [§3](#ssmlm-params)/[§2](#ssmlm).
- **(Advanced) Time traces and FRET** (`smfretBox`) — **Localize
  SOI**/**Pair DD + DA**/**Get traces**; enabled as soon as a movie is
  loaded, not gated on any Localize result. The **Analyse FRET** checkbox
  (default on, right below **Average # of frames**) is this module's own
  discoverability switch — unticking it disables **Pair DD + DA** while
  leaving everything else (plain intensity-vs-time traces, with
  **Alternating-laser excitation** on and no pairing, DD and AA both)
  fully usable — see [§2](#smfret) for the full explanation. Same
  "(Advanced)" reasoning as **Pairing of localisations** above. See
  [§3](#smfret-params)/[§2](#smfret).
- **(Advanced) Segmentation - Bacteria** (`segBox`) — makes a labelled cell mask with
  Watershed or a learned model, from the loaded image/movie or a separately
  loaded image (or a stack, averaged into its projection) aligned to the
  localization field; tracking uses it when **Apply segmentation to filter tracks** is ticked.
- **(Advanced) Single-particle tracking** (`sptBox`) — links localizations into
  trajectories and computes a per-track diffusion coefficient; its first row,
  **Apply segmentation to filter tracks**, makes Track work per cell; enabled as soon as there are localizations, same gating as
  Pairing of localisations.
  See [§3](#spt-params)/[§2](#spt).

### Main data panels

`#canvases` (the grid wrapping both) gets a `.stacked` class — switching it
from side-by-side (`minmax(0,1fr) minmax(0,1fr)` columns) to a single column —
whenever the loaded stack's `h/w < 0.5` (the default suggestion, applied via
`applyLayout()` — called from `initScrub()` alongside the `--frame-ar`
custom property both canvases share); a very wide/short frame would
otherwise render tiny twice over (squeezed to half width on top of already
being short). The **Stack panels**/**Side by side** button
(`layoutToggleBtn` — see **Header** above) overrides this: once
clicked, `layoutOverride` (true/false) takes over from the `h/w<0.5`
heuristic and sticks across further loads this session, rather than every
new movie silently resetting the user's own choice — `applyLayout()` is the
single place that resolves override-vs-heuristic into the actual class. A
`ResizeObserver` on `#canvases` (not just a `window` `resize` listener,
which only fires for actual viewport changes) redraws both panels' backing
stores whenever their on-screen box size changes for *any* reason — this
toggle, the sidebar dock/float/collapse buttons, or an actual window resize.

**Panel size.** The raw and reconstruction panels are as wide as their half of
the window and as tall as the image's aspect ratio makes them, but never taller
than the visible window: `--panel-max-h` (set by `updatePanelMaxHeight()` at
startup, on every resize and layout change, and once the fonts have loaded) is
the window height minus what sits above the canvases and the title row below
them, at least 320 px, and both canvases get the same cap, so they stay the same
height. A tall image (a cropped strip, a 39×337 label image) is therefore fitted
inside a panel-wide box of that capped height, centred, with black bars, instead
of making the panels and the page several screens tall; the canvas's backing
store follows the capped box. Zoom and pan work as before and a window resize
fits the whole image again. Plots keep their minimum height (320 px, 480 px for
the smFRET trace), very wide frames still stack the panels, and a narrow window
shows one panel per row.

A line plot or histogram drawn on either canvas (the raw/SR panel plot
pattern below) does NOT resize the panel itself — the canvas always keeps
tracking `--frame-ar` exactly like a real frame/reconstruction view, so a
panel's height never changes depending on whether it (or its sibling) is
currently showing a frame or a plot. Instead, `setupPlot(cv,true)` (every
plot-drawing function passes `true`; the frame/reconstruction drawers
don't) letterboxes a fixed 4/3 sub-rectangle centred within the panel's own
(unchanged) box — filling the whole canvas with the plot's own background
colour first so the letterbox bars are invisible, then translating so the
plot's own drawing code (unaware of any of this) draws into the sub-rect as
if it were the whole canvas. 4/3 matches matplotlib's own default figure
size. Each canvas's own controls (`#scrubRow`/`#srFilterNote`) are wrapped
with it in a `.panel-body` div, which is top-aligned (NOT
centered) — since raw/sr canvases are now always exactly the same height,
centering each panel's own canvas+controls group independently used to
shift the two canvases out of alignment with each other by roughly half of
whichever trailing control only one panel has (raw's `#scrubRow` has no sr
equivalent when `#srFilterNote` is hidden). Top-aligning
keeps both canvases flush against their own title row always, so they start
at the same y regardless of what trailing content either panel has.

Every plot function reads its colours from `plotColors()` rather than a
hardcoded hex value: dark on screen (`#161b22` background, matching the
app's own permanently-dark chrome — there's no separate light/dark app
theme to switch between), light (`#f6f8fa`, the original palette) only for
`exportPanel()`'s "plot" branch — which flips the shared `_plotExportMode`
flag, calls the panel's own `_replotRaw`/`_replotSr` to redraw once in
light colours, snapshots that, then flips back and redraws again so the
on-screen view is left exactly as it was. A saved PNG is meant for a
paper/report, where a white background reads better; the live view stays
dark to match the rest of the UI.
- **Raw frame** (`raw` canvas) — the loaded stack's current frame with
  detected ROIs (green) and accepted localizations (magenta crosshairs)
  overlaid; doubles as a **plot surface** for FRC/NeNA/drift/calibration
  curves and column histograms when there's nothing to show as a frame
  (`rawIsPlot`/`rawPlotName`). `measureBtn`/`cropBtn` (line-profile and crop
  tools) live in the *reconstruction* panel's header but draw their overlay
  on whichever panel is currently a live reconstruction. `rawFtmBtn`,
  inline in the panel title next to "Raw frame" (shown only while
  `ftmEnabled` is checked, its own label reading "Show FTM corrected" /
  "Show raw"), toggles the panel between the raw frame and its live
  FTM-corrected preview — the title itself stays fixed at "Raw frame" — see
  [§3](#3-parameters-params-registry)'s FTM section. Hovering shows a
  crosshair + readout of the pixel under the cursor — `x=`/`y=` (native pixel
  index, 0-based) and its value in ADU, plus the photon-converted equivalent
  once `gain`/`camoffset` are set away from the uncalibrated 1/0 default
  (`rawPixelData`, the array `drawRaw()` was actually given — raw camera data,
  or FTM-corrected when the raw/FTM toggle is on — kept separately from
  `rawFull`, which is only a lossy min/max-normalized 8-bit render). Reuses
  the same hover mechanism as the plot surfaces above (`registerPlotHover`/
  `drawPlotHover`); no readout while zoomed out past fit and hovering the
  letterboxed border outside the actual frame. `rawCropBtn`, inline in this
  panel's own title (enabled as soon as a stack is loaded, unlike `cropBtn`
  below), is a **second, unrelated crop tool** — click two corners to
  **replace the loaded `stack`** with just that native-pixel region
  (`makeCroppedStack()`, MODULE: in/out) rather than filtering an existing
  result: Localize, scrubbing, FTM, calibration, PCFO all then only ever see
  the cropped region, the same way they'd see any smaller loaded file — real
  speed-up, not a display filter, and logged (`Cropped to x…`). Same
  click-two-corners/toggle-to-undo interaction as `cropBtn`, but deselecting
  restores the *original* stack (kept in `originalStack` while a crop is
  active) rather than removing a table filter — see
  [§2](#2-module-reference)'s **in/out** entry and
  [§8](#8-headless-api-window-websmlm)'s `cropX0`/`cropY0`/`cropX1`/`cropY1`
  for the headless equivalent. Cropping/uncropping also re-estimates the
  Contrast slider below (see next) against the newly active stack, so it
  never keeps showing the range sampled from the frame size that was active
  before the crop. A crop or an uncrop keeps the segmentation on and
  segments the new region ([§2](#segmentation), *Crop and the segmentation*).

  **Play** (`rawPlayBtn`, the triangle just left of `rawCropBtn`, enabled
  whenever the crop tool is) plays the movie in real time at **Frame time
  (s)**: each screen refresh shows the frame that is due by the clock, so
  frames are skipped when drawing (with **Real-time update** on, re-detecting
  and re-fitting every frame) is slower than the movie. It starts from the
  current frame (from the first one when at the last), stops at the last
  frame, and pauses on a second click, when you scrub (slider, frame number,
  wheel) or when a plot, the PSF preview or a segmentation image takes the
  panel. Editing Frame time while playing changes the speed at once.
  Terminal: `toggleMoviePlayback()`, `playMovie()`, `stopMovie()`.

  **Contrast** (below the Frame scrubber, Picasso-style) is a fixed
  [black,white] ADU display range — two overlapping range-slider handles
  (`#rawBlack`/`#rawWhite`) — applied identically to every frame, rather
  than the auto-stretch-per-frame most viewers default to (which makes
  brightness visibly shift as you scrub and lets one dead/hot pixel dominate
  a single frame's own min/max). It's initialised once per loaded stack from
  a bounded random sample of frames (for the slider's own outer bound) and
  frame 0's own actual min/max (for the initial handle positions); dragging
  either handle redraws instantly from the last-fetched frame's pixel data,
  no re-fetch. **Auto** (`rawContrastAutoBtn`, `autoRawContrast()`) resets both handles back to
  that same estimate on demand. On the **Show FTM corrected** view it takes the
  corrected frame on screen instead (its own min/max: the background is removed
  and the values sit just above Camera offset), and switching between Show FTM
  corrected and Show raw sets the newly shown view's range. Purely a display convenience, local to the
  current session — deliberately **not** a `PARAMS` entry, not part of
  Save/Load Settings, and not exposed to the headless `analyze()` config
  (same carve-out as UI theme/panel-layout choice, [§3](#3-parameters-params-registry)).
- **SMLM reconstruction** (`sr` canvas) — the accumulated super-resolution
  render, or (before a Run) a quick averaged data projection, or the 3D
  calibration curve plot (`srIsPlot`). `calViewBtn` (next to the panel
  title, alongside every other reconstruction-panel view toggle — see
  below) cycles that plot between σ-width, phasor-magnitude, and
  phasor-ratio views (3D calibration only), labelled with whichever view
  clicking it switches TO.

### Log window

Every module writes its progress/results/warnings here (`log`) — the one
place to check what a Run, Calibrate, drift correction, NeNA/FRC, or a file
load actually did. `clearLogBtn`/`exportLogBtn` (grouped with the "Log"
title on the left of its own title bar) clear it or save it as a `.txt`
file; `layoutToggleBtn` sits on the right of the same title bar (see
**Header** above for what it does — it's placed here in the layout only for
spacing, not because it's log-specific). The single shared progress bar
(`#bar`/`#prog`, below the action buttons) is fed by every long-running
operation (Localize, Calibrate, drift, NeNA, FRC, file loads).

Lines that start with a bold red `!!!` are refusals, failures and warnings, and say what to do:
`!!! <Button>: <what is missing> — <how to fix it>` when an action cannot run (for example
`!!! Compare to GT: no localisations — run Localize or load them with Load data.`),
`!!! <Button> failed: <reason>` when it ran and failed, and `!!! <caveat and what to do>` when it ran
with a caveat. Everything else is information. The marker is plain text in an exported or copied log.

On every load, the page also compares the release number in the `<h1>`
pill against whichever version this browser last saw (`localStorage`'s
`webSMLM_lastVersion` — see **Header** above) and, if different, logs one
line — `webSMLM updated: vA.B.C → vX.Y.Z` — linking to the GitHub
changelog; a brand-new visitor just has the current version silently
recorded, no message. Ignores the `-dev`/build-letter suffix, so this only
fires on a genuine release change, not routine local development reloads.

**The log doubles as an interactive JavaScript terminal.** Directly below the
log text (now a fixed 12 lines tall, with its own scrollbar for anything
older) is a one-line, auto-growing input box, the same width as the log box
above it and outlined in the accent colour (no leading prompt glyph — the
outline itself marks it as a distinct, actionable control) — **Alt+T**
(either Shift state) jumps straight to it from anywhere on the page, the
same way Alt+1–0 reaches the top-level action buttons. Because almost every
action already logs a directly-runnable `analyze({...})` call, you can type
or paste a statement there and press **Enter** to run it live, in the page's
own context — including a line copied out of an exported `.txt` log from a
previous session. If what you ran returns a fresh set of localizations (the
same shape `analyze()` itself returns), the reconstruction, table, export,
drift/NeNA/FRC, and sSMLM/spt buttons all update immediately, exactly as if
you'd loaded that result interactively — this is what makes editing and
re-running a logged command actually useful, rather than just a curiosity.
**↑/↓** (only when the cursor sits on the input's first/last line, so moving
around inside a multi-line paste is unaffected) recalls previous statements
to edit before re-running — both ones typed here and every action's own
logged command, so arrow-up after a Localize or a committed filter brings
back that exact call, ready to tweak a parameter and rerun. On a touch
device with no physical arrow keys, two small **▲ History**/**▼ History**
buttons appear below the terminal (narrow-viewport layouts only) and do the
same thing. **Shift+Enter**
inserts a newline for a genuinely multi-line statement instead of running
early.

Most logged commands describe only what ONE action changed, not a full,
self-sufficient re-run — a committed filter or a crop, for instance, never
carries `file:` at all, since interactively they just act on whatever movie
is already loaded. Recalling one of those alone still works: the terminal
automatically fills in the file you most recently loaded or ran (and, if a
`file:`/`calibrationFile:`/`segmentationFile:` value refers to a file that's
still loaded this session by name, substitutes the real file back in for
it) — so "recall a crop or a filter, tweak a value, rerun" acts on your
current data the same way the crop tool or filter box already do, with no
need to re-select anything. If the referenced file genuinely isn't loaded
this session anymore, you'll get a clear error naming it rather than a
cryptic one.

**Any sidebar setting a recalled command doesn't mention works the same
way.** Only the "Load data" command itself logs `pxnm`/`frametime`
explicitly, and most other commands (a crop, drift correction, NeNA/FRC,
sSMLM, spt, …) only ever log the handful of fields that ONE action actually
changed — never the whole settings panel. Recalling one of those from the
terminal still uses every OTHER setting exactly as currently configured
(method, PSF, thresholds, gain/offset, pixel size, frame time, and so on),
read live at the moment you press Enter, not whatever happened to be set
when that command was first logged. This is what makes correcting Pixel
size (nm) against a file's own metadata *after* loading, then recalling and
rerunning an earlier command, safe — the rerun picks up your correction
automatically, and likewise for switching fit method or any other setting
in between. Type a field explicitly into the terminal yourself (`pxnm:160`,
`psf:1.6`, …) and it overrides this, same as any other key in the command.

One thing to know about `analyze({...})` itself, if you type it fresh rather
than recall a logged line: for a movie file, it always runs the complete
load → detect/fit pipeline in one call — there's no "just crop," "just
correct drift," or "just estimate gain/offset" mode, since it's a one-shot,
no-interactive-session convenience built for CLI/pure scripting use. Typing
`analyze({cropX0:...})` yourself, for instance, will always ALSO run a full
Localize afterward. You mostly don't need to think about this, though: the
handful of actions where the button itself never Localizes anything — the
raw-panel crop tool, PCFO gain/offset estimation, drift correction, NeNA,
FRC, sSMLM preview/pairing, spt tracking, and **Load data itself** —
already log the RIGHT thing to recall (e.g. `applyCropToRaw(x0,y0,x1,y1)`,
`correctDrift()`, `loadFiles(["movie.tif"])`, not an `analyze({...})`
line), so arrow-up after any of those just works, no substitution needed
and no surprise multi-minute re-Localize on a large stack.

**Load data (a `.csv`) and Simulate movie never had this issue at all**: a
`.csv` file takes a completely separate path inside `analyze()` that never
reaches the Localize step, so recalling a Load data command was always
exactly faithful; Simulate movie logs no command in the first place (there's
no `analyze()` equivalent for it), so there's nothing to recall via the
terminal for it either way — just call `runSimulation()` directly. This is
the general pattern covered next.

### Every GUI action has a matching terminal function

Nearly every button, checkbox, and control in this app is backed by one
plain, named JavaScript function — the exact same function the button's own
click handler calls — reachable from the terminal exactly the way
`analyze()` is. Typing that function's name reproduces the GUI action
precisely: same result, same log output, acting on whatever's currently
loaded. This is genuinely a design rule of the codebase, not a coincidence —
see the box below.

A representative sample (module order matches [§2](#2-module-reference)):

| GUI action | Terminal function | Notes |
|---|---|---|
| Load data | `loadFiles(fileList)` | a `File` array/`FileList`; auto-detects movie vs. localization file (`.csv`/`.smlm`/`.hdf5`, a `.yaml` goes with its `.hdf5`) vs. JSON (a JSON goes through `loadJsonFile(file)`, which routes by its `format` field) |
| Load calibration… | `loadCalibrationJson(file)` | |
| Load settings | `loadSettingsJson(file)` | |
| Simulate movie | `runSimulation()` | no args — reads the current Simulation |
| Calib. 3D stack | `runCalibrationSimulation()` | no args — a bead z-stack, with calStep/calRef set for **Calibrate** |
| Preview PSF | `previewPsf()` | no args — builds (or reuses the cached) kernel from the Simulation → Point spread function section |
| Save ground truth | `saveGroundTruth()` | the ground truth as JSON (format `webSMLM-groundtruth`: blinks column-wise, per-frame drift, movie size, and the PSF settings, background field and camera the theoretical CRLB needs) |
| Load ground truth | `loadGroundTruth(file)` | attaches a saved ground truth to the loaded movie (a File, or the name of one picked this session) |
| View ground truth / Hide ground truth | `toggleGtLocalizations()` | needs a ground truth (Simulate movie, or Load ground truth) |
| Show movie | `showSimulatedMovie()` | shows the last simulated movie again, with its ground truth (clears the current results) |
| Save sim. movie | `saveSimulatedMovie()` | the last simulated movie/bead stack as a 16-bit TIFF, plus a movie's ground truth as CSV |
| Move view (microtubules) | `moveMtView(dxUm,dyUm)` / `moveMtViewStep(sx,sy)` | pans the microtubule window; applies on the next Simulate movie |
| **Localize** | `run()` | no args — reads the current sidebar settings live |
| **Stop** | `requestStop()` | ends a live-streaming session, else asks a running Localize/drift correction/3D calibration to stop |
| Raw-panel crop tool | `applyCropToRaw(x0,y0,x1,y1)` / `uncropRaw()` | native-pixel bounds; does NOT localize |
| Raw-panel Play | `toggleMoviePlayback()` / `playMovie()` / `stopMovie()` | real time at Frame time (s), skipping frames the display can't keep up with |
| Rotate movie | `applyMovieRotation()` | reads `#rotateMovie`; re-wraps the loaded movie and clears all results |
| Reconstruction-panel crop tool | `commitSrCrop(x0,y0,x1,y1)` | **nm** bounds (not px) — a `_tableFilters` clause, not a stack crop |
| **Calibrate** | `runCalibration()` | |
| Fix bead x,y (checked/unchecked) | `locateBeadsForCalib()` / `clearCalFixedXY()` | |
| **Correct drift** | `correctDrift()` | |
| Compute NeNA / Compute FRC | `computeNeNA()` / `computeFRC()` | |
| Estimate gain/offset (PCFO) | `estimateGainOffset()` | |
| **Compare to GT** | `computeTruthScore()` | simulated data only; `cycleTruthPlotMode()` flips its raw-panel view |
| Preview pairs / Pair & plot sSMLM / Unpair | `previewSSmlmPairs()` / `runSSmlmPair()` / `unpairSSmlm()` | no standalone "Fit dist. & angle" any more — Preview pairs auto-fits internally |
| Show spectral/standard | `toggleSSmlmColorView()` | |
| Show data projection / Show reconstruction | `toggleDataProjection()` | needs a reconstruction and the loaded movie |
| Tilt/rotate view / Exit tilt view | `toggleView3D()` (`enterView3D()`, `exitView3D()`, `setView3D(tilt,rot)`, `resetView3dAngles()`, `setView3dField()`) | needs a reconstruction with z |
| **Track** (spt) | `runSptTrack()` | |
| *(no button)* | `exportSptSummary()` | saves one row per track as CSV (`track_id`, `n_locs`, `D_coeff`, mean x/y, first/last frame); **Save data** has `track_id` and `D_coeff` for every localization |
| Show track data | `openTrackTable()` | |
| Load segm. image | `loadSegmentedImage(file)` | |
| Remember loaded models | `setRememberSegModels(on)` / `forgetSegModels()` / `loadSavedSegModel(key)` | off deletes the models kept in this browser |
| Load model… (Segmentation method's last entry) | `pickSegModelFile()` / `loadSegModel(file)` | a learned segmentation model (`.safetensors`, [§2](#segmodel)); it is added to **Segmentation method** and selected; **Load data** routes such a file here too |
| Apply segmentation | `applySegmentationNow()` | segments by the rule of [§2](#segmentation) and keeps the segmentation on (a changed setting segments again) |
| Live segmentation (movies) | `$('segLiveEnabled').checked=…` + `changeSegLiveEnabled()` | |
| Segmentation method | `selectSegMethod(value)` | `'watershed'` or `'model:<key>'` of a loaded model (the key is in the option's tooltip and the `Model:` log line); re-runs the segmentation once **Apply segmentation** has switched it on |
| Segmentation source (removed: automatic) | `selectSegSource(value)` | does nothing but log one line saying so; what is segmented follows the rule of [§2](#spt) (a loaded source image, else one-frame data once, else for a model on a movie the frame shown, live). The read-only `segLiveInfo()` returns the live state (frame, cache, pending run, shown mask) and `segLiveStop()` ends live mode |
| Localize SOI (smFRET) | `locateSmfretSOI()` | |
| Pair DD + DA (smFRET) | `pairSmfretSites()` | no args — dispatches to `getSmfretPairingFromDonor()` (Dist. + angle) or `alignSmfretChannels()` (Channels), whichever Pairing method selects |
| Get traces (smFRET) | `getSmfretTimeTraces()` | `getSmfretTimeTraces(true)` (the settings-toggle listeners' own call) keeps showing the current site/zoom instead of resetting to site 1; no standalone "E(S) histogram" button any more — a fresh run shows it automatically once a real DD+DA pairing exists (`showSmfretEHist()` itself still exists, terminal-callable, for re-showing it without recomputing traces) |
| Plot traces (smFRET) | `plotSmfretTraces()` | no args — re-shows the existing traces (and the E(S) histogram when paired) without re-extracting; needs Get traces or a loaded traces file first |
| Load data with a saved traces `.json` | `loadSmfretTraces(file)` (or `loadFiles([file])`) | reconstructs a saved trace session (including the pooled E(S) histogram thresholds, if the file has them) from a previously-exported JSON file — see `config.file`'s own paragraph above for how the terminal resolves a bare filename string back to a real File |
| Save traces (smFRET) | `exportSmfretTraces()` | no args — needs Get traces to have produced a result first |
| Show alignment/SOI composite (smFRET) | `toggleSmfretAlignOverlay()` | no args — only enabled once a "Channels" **Pair DD + DA** run has built the alignment overlay |
| Fix SOI x,y (unchecked) | `clearSmfretFixSOI()` | |
| Show raw frame/time trace (smFRET) | `toggleSmfretTraceMode()` | |
| Committing a table filter | `commitFilter()` / `resetFilters()` | reads `#tableFilter`'s current text |
| Save data | `saveLocalisations()` (asks: CSV, `.smlm` or Picasso `.hdf5`) / `exportCSV()` / `exportSmlm()` / `exportPicasso()` | the last three skip the choice |
| Save settings | `saveSettingsJson()` | |
| Save calibration | `exportCalibration()` | |
| Save plot/image | `saveImageClicked()` / `exportPanel('sr'\|'raw', 'png'\|'svg')` / `saveBothPanels('png'\|'svg')` | the type applies to plots (default PNG); an image is always PNG. `saveBothPanels()` saves left then right |
| Redraw the reconstruction | `rerender(true)` | after changing `mag`/`lut`/`renderMode`/etc. by hand |
| Redraw the point-cloud view | `pcRedraw()` | after changing `pcMaxPoints` by hand; `renderAs` needs `rerender(true)` |
| Connect (live streaming) | `liveStreamWsConnect()` | |
| Clear localizations (live streaming) | `clearLiveStreamingLocalizations()` | |

Pure display/cosmetic toggles (theme buttons, LUT/colour-map pickers, which
plot mode is showing, panel layout) are deliberately left out of this table
— they're one-line flag flips with no analysis behind them, not worth a
terminal shortcut. Everything that actually computes or changes data has an
entry here or follows the same `functionName(args)` pattern once you know
where to look — [§2](#2-module-reference) names the function behind almost
every control already.

A no-arg function like `estimateGainOffset()` reads its parameters straight
from the sidebar rather than taking them as arguments, so the logged command
sets each field to the value that was actually used, right before the call,
e.g.
```
$('pcfoFrames').value=200; $('pcfoK').value=0.9; $('pcfoRnstd').value=2.89; estimateGainOffset()
```
Recalling this (↑) loads the WHOLE line — field assignments and all — into
the terminal box already editable: change any number, press Enter, and it
sets that field then re-runs the action with it, no separate copy-paste
step. Setting a field this way doesn't fire its own `change` listeners
(the trailing call is what actually runs the action) — the same
"set the field, then call the action" idiom **Get from NeNA** already uses
for `sptLocError`. A key with no matching sidebar field (a bookkeeping
flag, a crop tool's own local coordinates, a loaded file's name) is left
out of the assignments and only affects the call's own arguments if it's
one already — e.g. `applyCropToRaw(120, 80, 640, 480)` needs no field
assignments at all, since crop bounds aren't sidebar fields to begin with.

A few things to know: the terminal only runs **JavaScript** — a line logged
in CLI style (`node webSMLM-cli.mjs --file ...`) won't work here; switch the
log to JS style first if you're copying from an exported log. A result run
this way has no live movie behind it, so raw-frame scrubbing stays
unavailable afterward — the same limitation a loaded CSV already has.
Pasting a whole block of several logged commands runs each one in sequence,
so an early line referencing a file that truly can't be resolved (a name no
longer loaded this session, or a calibration/segmentation file never loaded
at all) will stop the block with an error rather than skip ahead —
recalling and running one statement at a time is the intended way to use
it. And because this runs real code with full access to the page, treat it
the same way you'd treat any browser DevTools console: it's exactly as
powerful, and exactly as much your own responsibility.

---

## 2 · Module reference

Mirrors the `MODULE:` banners in `webSMLM.html`, in source order. Each entry
is what to know before touching that module, not a restatement of its code.

### PARAMS registry (`params`) {#params}

See [§3](#3-parameters-params-registry). `paramValue(id)` is
the only correct way to read a parameter (handles the DOM-control vs.
`paramOverrides` vs. registry-default fallback, plus int rounding).

### Load data (`in/out`) {#in-out}

TIFF parsing. Bit depth (8/16/32-bit integers, signed or unsigned, and 32-bit
floats) and endianness are handled
automatically; 16-bit is preserved, never flattened to 8-bit. Files read whole may
be compressed (deflate, LZW, PackBits, JPEG). Anything else, such as 64-bit
data, Zstandard or JPEG 2000 compression, or pages of different size, is refused with the
reason rather than read wrongly; saving the file uncompressed in Fiji usually helps.
Reduced-size preview pages are left out. TIFF
headers are parsed first to get frame count/dimensions, then the decoded
working-set size is estimated (`frames × width × height × 4 bytes`)
against `memgb` to decide in-memory vs. streamed loading (`memgb`
budget); large (above ~4 GB) ImageJ stacks — where 32-bit TIFF offsets
can no longer address further, so the whole stack is written as a single
directory entry with every frame laid out contiguously after it — are
indexed arithmetically from that entry, unlike ordinary/multi-IFD
(Micro-Manager MMStack) stacks, which walk the IFD chain frame by frame —
never fully loaded, read via `File.slice()`. **BigTIFF** files (the 64-bit-offset
variant, header magic 43, either byte order) are supported at any size: they always
take this streamed IFD walk (uncompressed only; a compressed BigTIFF gives a clear
error). A frame's strips and the frames themselves may be stored in any order, but all pages must
have the same size and format. `loadMovieFilesAuto()` handles a multi-file
selection, auto-detecting which of two cases it is from the first
(naturally-sorted) file's own frame count: exactly 1 frame → every file is
one frame (`loadTiffSequence()` for TIFF, natural-sorted and concatenated — e.g. a
per-frame camera dump; files more than 1.5 times larger than the first are looked into, and if one
holds several frames the next case applies); more than 1 → every file is its own chunk of ONE
continuous acquisition split across files purely by size (`makeConcatStack()`,
each file loaded normally via `loadTiffFile()` so it keeps whichever
strategy — in-memory/sliced/streamed — its own size calls for, then
concatenated end-to-end). No separate control for which case applies; it's
inferred automatically. The files are all TIFF, all ND2 or all FITS; a mix is
refused. Multi-file candidates are filtered by sniffing the
real TIFF magic bytes (`isTiffFile()`), not the filename extension — a
file merely *named* `.tif` isn't required, and a file that IS TIFF-formatted
underneath loads correctly regardless of its extension (`#file`'s `accept`
also lists `.nd2`, since a real sample turned out to be a mislabeled TIFF
export — see `docs/REFACTOR_PLAN.md`'s ND2 entry); genuinely unparseable
content fails with a clear error (`loadTiff()` validates the raw
ImageWidth/ImageLength tags before trusting a decode) rather than
producing `NaN`-sized buffers downstream. Genuine native Nikon `.nd2`
binaries (not just the TIFF-in-disguise case above) are also supported —
`isNd2File()` sniffs the real magic bytes and `loadTiffFile()` dispatches
to a dedicated `loadNd2File()` parser, reaching the interactive `#file`
input, calibration file loading, and headless `analyze()`'s
`cfg.file`/`cfg.calibrationFile` alike with no extra wiring. Single
channel, 16-bit, uncompressed only; multi-channel or other bit depths
throw a clear unsupported-format error. Native **FITS** (`.fits`/`.fit`,
**experimental**) is supported the same way — `isFitsFile()` sniffs the
real `SIMPLE` magic and `loadTiffFile()` dispatches to `loadFitsFile()`,
reaching all the same call sites — for a camera-generated 2D image or 2D+
frame-axis data cube (a single-molecule movie exported by camera control
software such as Andor Solis, not an astronomical multi-extension file);
NAXIS other than 2/3, or a BITPIX outside the FITS standard's own 5 sample
formats, throws a clear unsupported-format error. No pixel size/frame time
is stored in this format — only camera/acquisition metadata (model, gain,
exposure, temperature) is logged. Pixels without a value (NaN or infinite in
32-bit float TIFFs and FITS, `BLANK` in FITS) are filled with the median of
their frame, with a warning. See **in/out** in `CLAUDE.md` for
the file-format details. The temporal median filter (optional,
`ftmEnabled`) never replaces the loaded stack: corrected frames are computed
when they are needed — see [§3](#3-parameters-params-registry)'s FTM table.
`makeCroppedStack(rawStack,x0,y0,x1,y1)` is the raw-panel crop tool's
(`rawCropBtn`) own wrapper, same idea: every fetched frame is sliced to
the `[x0,x1)×[y0,y1)` sub-rectangle, with that corner becoming the new
`(0,0)` — deliberately a full stack *replacement*, not a search-region
restriction threaded through detection/fitting, so nothing downstream
needs a coordinate offset added back; a smaller `stack` is indistinguishable
from having loaded a smaller file to begin with. No caching layer — each
fetch re-slices from whatever `rawStack` already does, so "uncrop"
(`originalStack`, kept only while a crop is active) and re-scrubbing both
just re-fetch from the original, same as the first load did. Composes for
free with everything above it (FTM wraps whatever `stack` currently is,
so cropping first then enabling FTM correctly runs the temporal median
over the smaller frames too) since nothing else in the codebase assumes a
particular frame size.

### Simulation 2D-3D SMLM (`simulation`) {#simulation}

The built-in synthetic stack generator ("Simulate
movie"). Demo/validation/teaching data, not a core analysis path. Emitters
follow a Poisson-process arrival/exponential-lifetime model over a
physical areal density (`dens`), run through a forward camera model
(shot noise → read noise → gain → fixed-pattern offset), decoupled from
the fit-side `gain`/`camoffset` so ground truth and the fit's assumed
camera can be matched or intentionally mismatched — see
[§3](#3-parameters-params-registry)/Simulation. Stores the true per-frame
drift (`simTrueDrift`) for scoring drift correction and the true emitter
events (`groundTruthEvents`), which **Compare to GT**
([§2](#validation)) compares the localizations against.

**Structure type** (`simulation_structureType`) picks the object emitters
attach to. *Microtubules* (in cells) is the default.

| Structure | Geometry | What it measures |
|---|---|---|
| Tilted plane | z ramps linearly with x across the frame | bias, axial compression and the fold-back point, in one picture |
| Uniform 3D | x, y and z all uniform | unbiased accuracy-versus-depth statistics |
| Sphere shell | hollow sphere, radius `simulation_structureSize` | axial scale errors, visually — a sphere reconstructing flat (see the depth-mismatch scenario in [§2](#validation)) |

For accuracy figures, prefer **Uniform 3D**; for diagnosis, **Tilted plane**.

**3D** (`simulation_3d`) means exactly one thing: whether z varies. It is on
by default and has no sidebar control; a settings file or `paramOverrides`
can still switch it off, which flattens every z to 0 and leaves the lateral
geometry unchanged. With it on *and* the Zernike PSF selected, each emitter is splatted from the
**nearest kernel z-plane**, so its depth is quantized to ± half the z step —
2.9 nm RMS at the 10 nm default, two orders below the fit's own axial error.
A two-plane linear blend was implemented and removed on measurement: blending
two PSF *intensities* is not interpolating the PSF's *width*, which is what an
astigmatic fit reads z from, so it cost 1.74× the simulation time for no
measurable gain at a fine z step and was measurably worse at a coarse one. The
rule left behind has no exceptions: a finer z step is more accurate, at a cost
paid once per kernel build and cached rather than per emitter per frame.

The PSF build reports how far either side of focus that PSF encodes z
**single-valued**, measured per plane with the same elliptical-Gaussian
fitter 3D calibration uses. Beyond it σ_y/σ_x turns back, two z values share
one width pair, and no width-based 3D fit can tell them apart — so Simulate
movie warns when the chosen structure reaches past it. At NA 1.4 / 660 nm
that limit is roughly ±450 nm (astigmatism weak), ±475 nm (moderate) and
±550 nm (strong), and zero for an unaberrated or purely spherical-aberrated
PSF, both being axisymmetric.

### Simulation guide: step by step {#simulation-guide}

This is the hands-on companion to the reference above: what **Simulate movie** builds, in what
order, which fields matter for which question, and worked recipes for the tests it was made for.
Every field named here is in the sidebar's **Simulation 2D-3D SMLM** section; exact ranges and defaults are in
[§3](#simulation-params).

#### What one Simulate movie does

Each click runs the same pipeline, top to bottom. Knowing the order tells you which field affects
what:

1. **Structure.** Candidate sites — `[x, y, z]` points — for the chosen **Structure type**, over a
   square **1.1× the camera field** (so drift has something to bring into view), centred on the
   camera. Every structure is simulated in 3D.
2. **Labelling.** A seeded keep/drop removes (100 − **Labeling efficiency**)% of the sites. A
   removed site never lights up, in any frame.
3. **Molecules and blinking.** Molecules activate at random labelled sites as a Poisson process, at
   the rate that keeps the **Emitter density** (Sample) ON per µm² per frame on average. Each
   blinks — ON (mean **ON lifetime**), dark (mean **Dark lifetime**), ON again — until it bleaches,
   with **Bleach prob. per blink** after each blink. Each blink gets a log-normal photon rate around
   **Photons/emitter/frame** (spread **Photon rate spread (CV)**), scaled by the **Illumination**
   profile at its position. Every blink becomes one ground-truth event.
4. **Frames.** For each frame, every blink that overlaps it is drawn with photons = rate × the
   fraction of the frame it was on, at its position plus the frame's drift offset, from the PSF
   kernel plane nearest its own depth (Zernike model) or as a σ = 1.3 px spot (Gaussian model).
5. **Out-of-focus emitters** (only if **Out-of-focus emitters** > 0): a second blinking population
   on the same structure, from just beyond the depth the PSF encodes single-valued (at least 0.3 µm)
   out to **Out-of-focus depth**, drawn with the real defocused PSF. In the movie, never in the score.
6. **Background.** **Background (photons/px)** is the mean over the field; **Cell contrast**,
   **Out-of-focus haze** (Background) and **Fade time constant** reshape it in space and time, and the
   illumination attenuates it. (Cell contrast is not applied to Microtubules.)
7. **Camera.** Poisson shot noise on signal + background, then the sCMOS path (read noise,
   **Simulated gain**, a fixed per-pixel offset map) or the EMCCD path (quantum efficiency,
   clock-induced charge, gain register). Both end in whole ADU clipped at **Bit depth**, as a
   real camera delivers them, so the movie is exactly like a loaded one (and saves losslessly as
   a 16-bit TIFF).
8. **Ground truth** is kept for this page session: every blink, the true drift, and a point per
   blink for **View ground truth**. It is dropped when you load, crop or rotate a movie; a simulation made
   with **Rotate movie** set has none (the truth is not rotated with the frames).

After a simulation the analysis **Pixel size (nm)** at the top of the sidebar is set to **Simulated
pixel size**, and the Localisation camera fields to the simulated camera: **Gain**, **Camera offset**,
**Excess noise F²** (2 for an EMCCD, else 1) and the **Readout noise σ** the shape test allows for (read
noise plus the offset spread, in photons). **Show movie** restores the values of the movie it brings back.
Change them afterwards to simulate a wrong analysis gain; left at other values, photon counts and
precisions come out on the wrong scale (positions are unaffected).

#### Quick start: your first scored movie

1. Open **Simulation 2D-3D SMLM**. The defaults give a realistic 2000-frame movie of microtubules in cells
   (Realistic physics, high density, astigmatic Zernike PSF). For a first try set **Frames to simulate** to 300,
   and under Sample set **Movie seed** to any non-zero number (e.g. 7) so the run can be
   repeated exactly.
2. Click **Simulate movie**. The log reports the PSF kernel, how long rendering took and where (GPU
   or CPU workers), and "Stack ready".
3. In **Localisation**, set **Gain** to 0.34 and **Camera offset** to 100, and pick a 3D method
   (e.g. *MLE elliptical* with a calibration — see recipe B) or a 2D one.
4. Click **Localize**.
5. Click **Compare to GT** (Simulation). The log gives recall, precision, Jaccard, the lateral (and
   axial) error as median and percentiles, a per-molecule summary and the photon level at which
   detection crosses 50%; the raw panel shows the first plot, and the toggle in its title cycles
   **Show z error / Show fitted vs true / Show Jaccard vs z / Show lateral hist. / Show axial hist. /
   Show vs photons / Show vs radius / Show photometry / Show vs CRLB** (each view appears only when its data
   exists — no z views for a 2D fit; Show vs CRLB appears for every method, since the theoretical CRLB of
   the true emitters needs no uncertainty from the fit).
6. Click **View ground truth** to see the true positions rendered like a reconstruction, with your current
   **Colour map** (it is never changed; if the ground truth has depth and **Colour by depth (z)** is off, the log
   says so); **Hide ground truth** returns to your result.

#### Reproducibility and comparisons

- **Movie seed = 0** gives a new random movie every click. **Any other value** reproduces the
  structure, labelling, blinking, drift and camera noise exactly — on the CPU workers, the single-
  threaded fallback and the GPU alike (a pixel's noise depends only on its seed, frame and position).
- To compare two **analysis** settings, simulate once and Localize twice — the movie stays loaded.
- To compare two **simulation** settings on otherwise identical data, keep the seed and change one
  field. Background, haze and out-of-focus emitters draw from their own random streams, so
  switching them on never moves an in-focus emitter.
- **Save settings** stores every simulation field (**Custom Zernike** included, as text); **Load
  settings** restores them, presets included.
- Every Simulate movie is logged as a runnable command (`runSimulation()` preceded by every
  non-default simulation field); recall it in the log terminal with ↑ to re-run it.

#### Choosing a structure

| Structure | Use it for | Notes |
|---|---|---|
| Microtubules (in cells) — default | Realistic dense cellular data | insiliscope cell field; every dye on the 13-protofilament lattice is a site; optical section at **Focus height** ± **Structure Z range** |
| Nuclear pores | Resolution and labelling tests on a known geometry | Nup96-SNAP standard: 8-fold ring, 53.5 nm radius, two rings 50 nm apart, 32 copies per ring; **Number of NPCs** |
| Filaments (and a ring) | A familiar demo; drift and rendering checks | z follows the same sine as y (a z error looks like a y error); 1-D crowding inflates the lateral spread |
| Uniform 3D | **Accuracy figures** | x, y, z independent and uniform — the fair object for numbers you quote |
| Tilted plane | **Diagnosing 3D**: bias, axial compression, fold-back | z ramps linearly across x — errors show as a bent line |
| Sphere shell | Seeing an axial scale error | radius = **Structure size**; a flattened sphere means a wrong z scale |

**Microtubules.** **Move view** (Sample, below Focus height) pans the window across the sample by
the chosen step (1, 5 or 10 µm; ↑ is towards the top of the image); the dyes are fixed in the world,
so panning back returns the same cells. **Cell field seed** (Sample) picks another world; 0 draws a
new random one every Simulate movie (logged, so a good one can be typed back in). Each seed starts at a
fixed, well-covered view, independent of the Movie seed: the world origin if a 3×3 probe of 2 µm
sub-windows finds dyes in at least 5 of 9, else the first such position from a seed-fixed list within
±500 µm (the best of 16 otherwise; about a second per try, cached). **Move view** offsets from there.
**Focus height** is how far above the coverslip the optical section sits (cells are 0.2–0.5 µm thick at the rim and 2–3.5 µm in the middle).
The cell-field module has 2 GB of memory: at the default densities, fields up to about 30×30 µm (FOV × pixel size, plus the
10 % margin) fit with any seed and 40×40 µm with most, and Simulate movie says so when one doesn't.
Cell and microtubule densities have no sidebar field (settings JSON / `paramOverrides`). A new
region takes a few seconds to generate.

**NPC.** With **Labeling efficiency** at 70%, about 45 of 64 sites per pore carry a label — lower it
to see how an incomplete ring reconstructs. Ring geometry (radius, corner spread, ring separation,
linker lengths, spacing, curvature) is set by the published values and changeable only through a
settings file or `paramOverrides`.

#### Depth

Every structure has depth: emitters are spread over ±**Structure Z range** (for Microtubules,
around Focus height) and each is drawn from the PSF plane nearest its own z (depth rounding ±½ PSF z
step: 2.9 nm RMS at the 10 nm default). Keep **PSF z range** (Point spread function → Performance) at least as
large, or emitters beyond it are clamped to the last plane (the log counts them).

The log warns when the structure reaches beyond the depth over which the PSF's width ratio encodes
z single-valued (roughly ±450–550 nm for the astigmatism presets at NA 1.4). Beyond it a width-based
3D fit can put an emitter on the wrong side of focus. The default ±750 nm deliberately goes past
it; set Structure Z range to ~400 nm to stay inside, or to 0 for a flat, 2D-like sample. A truly 2D
simulation (all z = 0, one PSF plane) is `paramOverrides.simulation_3d = false`.

#### The PSF

1. **PSF model**: keep **Zernike** unless you want the fastest possible flat movie; the
   Gaussian model has no depth dependence.
2. **Optics**: **NA** and **Wavelength** here; refractive indices, **Emitter depth into sample**
   (spherical aberration from imaging into a lower-index sample; the focal shift is compensated so
   the z sweep stays centred on the true focus) and working distance under Point spread function.
3. **Aberration preset**: *Astigmatism* is the standard 3D encoding (moderate is the default);
   *coma*, *spherical*, *trefoil* and *mixed* are for robustness tests. The engineered presets trade
   precision at focus for range:

   | preset | z-CRLB at focus | single-valued z range | lateral CRLB at focus |
   |---|---|---|---|
   | Astig. mod. (moderate astigmatism) | 10.1 nm | ±500 nm | 2.6 nm |
   | Saddle point | 12.6 nm | ±700 nm | 5.8 nm |
   | Depth ±1 µm | 23.6 nm | ±1000 nm | 6.3 nm |
   | Depth ±1.3 (µm) | 23.9 nm | ±1300 nm | 10.3 nm |

   (3000 photons, 5 background photons/px, 100 nm pixels.) **Custom Zernike** (Point spread function)
   takes 15 or 28 comma-separated coefficients in milliwaves, OSA order, and overrides the preset.
   Fitting the engineered presets well needs a PSF-model fitter, which is not part of this release.
4. **Kernel grid** (Point spread function → Performance): **PSF z range/step**, **lateral oversampling** (4 is
   plenty), **kernel width** (6 µm, wide enough for a defocused PSF). Finer or wider costs build time
   once; the kernel is cached until an optical field changes.
5. **Placement**: **PSF placement interpolation** = Cubic (default). Nearest and Linear are faster
   and slightly rougher; FFT (slow), an exact phase shift, is a reference.
6. Click **Preview PSF**. The raw panel shows the kernel with a z-plane slider in place of the frame
   slider; the log reports the single-valued z range and the **Cramér-Rao bound** on x, y and z at
   the current photon and background settings — the precision no fitter can beat. While it is
   shown, a changed PSF setting rebuilds it at the same z. Click again (**Hide PSF**) to return to the movie.

#### Physics detail and the Fluorophore fields

**Physics detail** writes seven fields at once; editing any of them switches it to **Custom**:

| field | Basic | Realistic (default) | Full |
|---|---|---|---|
| Bleach prob. per blink | 1 (one blink) | 0.2 (~5 blinks) | 0.2 |
| Photon rate spread (CV) | 0 | 0.5 | 0.5 |
| Background (photons/px) | 0 | 10 | 10 |
| Cell contrast (×) | 1 | 3 | 3 |
| Out-of-focus haze (weight) | 0 | 1 | 1 |
| Fade time constant (frames) | 0 | 150 | 150 |
| Out-of-focus emitters (×) | 0 | 0 | 1 |

Basic is the original model (one blink per molecule at constant brightness, flat dark background).
Realistic costs almost nothing extra; Full roughly doubles the rendering time.

- **Emitter density** (top) is a preset for **Emitter density (µm⁻²·frame⁻¹)** under Sample: Low
  0.05 (PSFs essentially never overlap), Medium 0.2, High 0.5 (typical SMLM, the default), Very high
  2 (single-emitter fitting visibly breaks).
- **Photons/emitter/frame** — the photon rate of a blink that fills a whole frame.
- **ON lifetime** — mean blink length in frames; below 1, many emitter-frames are dim slivers.
- **Dark lifetime** — mean gap between blinks of one molecule.
- **Illumination** — **Gaussian** (default, **Beam width** 70% of the field), **Flat** or
  **Flat-top**. Peak 1: the typed photons and background are the beam-centre values; the log
  reports the average cost.

#### Background

- **Background (photons/px)** is always the field mean; the rest only shapes it.
- **Cell contrast** — a soft-edged cell this many times brighter inside than out (not for
  Microtubules).
- **Out-of-focus haze** / **Haze blur σ** (Background) — the structure's own projected
  density, blurred wide.
- **Fade time constant** — the background bleaches towards a 30% floor (the case FTM is for).
- **Out-of-focus emitters** / **Out-of-focus depth** — blinking light at the PSF's own scale, which is
  what actually produces false positives.

A smooth background costs the detector almost nothing (the band-pass removes it) but costs precision
through shot noise; out-of-focus emitters cost both.

#### Camera

- **Camera type**: **sCMOS/CCD** (default) or **EMCCD**. Here too: **FOV (pixels)**, **Simulated
  pixel size**, **Read noise σ**, and for EMCCD **Quantum efficiency** and **EM gain**; simulated
  gain, offset, offset std, clock-induced charge and bit depth are under Camera.
- The EMCCD gain register doubles the variance (the √2 excess noise of a real EMCCD); EM gain decides
  how far read noise is pushed below the signal.
- **Analysing EMCCD data**: set **Excess noise F²** (Localisation) to **2**. Positions do not change,
  but the reported precision becomes honest (CRLB coverage of the true error 0.66 at F² = 1, 0.93 at
  F² = 2). Set it before **Get estimate**: PCFO measures the gain (photons/ADU) divided
  by F² and multiplies it by this setting.

#### Drift and field of view

**Drift (px, total)** (Sample) moves the sample in a straight line in a random direction; the true
drift is stored, and **Correct drift** afterwards logs its residual against it. The structure is
built at 1.1× the camera field, so drift brings structure in from the edges.
`paramOverrides.simulation_structureFov` (log terminal, pixels) sets the structure size directly:
larger lets more drift in, smaller leaves an empty border. Density stays per µm² of *sample*.

#### Comparing to the ground truth

**Compare to GT** is enabled after a Localize on a movie simulated in this session; its settings are
under **Ground-truth comparison**.

- **Matching** is per frame, one localization to one true emitter, **lateral only**, within **Match
  radius** (250 nm), so the axial error cannot bias its own pairing.
- **What counts**: an emitter-frame counts only if it delivered at least **Min photons/frame** and
  lies outside **Edge exclusion** (−1 = the Run's own detection border). Dimmer or edge
  emitter-frames and all out-of-focus emitters are *don't care*. Only frames the Run covered are
  scored, and positions are scored before drift correction against the drifted truth.
- **Reported**: recall, precision, Jaccard; lateral and axial error (median, percentiles, bias,
  RMSE — read the median, the axial error is heavy-tailed); isolated vs crowded (**Crowding
  radius**); per molecule (found at least once, times found, error of the averaged position); the
  **effective z range** (widest depth span with recall ≥ 50%); the photon level at 50% detection;
  the SMLM-challenge efficiency.
- **Beyond position** (all over the counted matched pairs):
  - **Jaccard vs depth** — recall, precision and Jaccard per z bin. Hits and misses are binned by
    true z; a false positive has no true z, so it is binned by its *fitted* z (clamped into the
    edge bin if fitted outside the truth range). Per-bin precision and Jaccard therefore mix two
    depth axes; per-bin recall does not.
  - **Jaccard vs match radius** — the same frames re-matched at 10–500 nm with the same matcher and
    don't-care rules; the point at the configured radius equals the headline numbers exactly. A
    curve still rising at the configured radius means loosely placed hits are being counted.
  - **Photometry** — fitted ÷ true photons (median, 16–84% range, robust spread) and fitted vs true
    on log axes. *True* is what reached the camera that frame (before QE); a Gaussian model also
    misses the tails of a realistic PSF, so a ratio a few % under 1 is expected. The log warns when
    Localisation **Gain**/**Camera offset** differ from the simulated camera — then photometry and
    every CRLB number reflect that mismatch, not the fitter.
  - **Precision vs CRLB** — per true-photon bin: measured spread (robust σ about the bin's median,
    x and y pooled — bias excluded, so this is precision, not accuracy; solid) against the median
    reported CRLB (dotted; only for methods that report one — not phasor) and the **theoretical CRLB**
    of the true emitters (dash-dot); lateral pink, axial blue. The log gives the pair-weighted mean
    ratios measured/reported and measured/theoretical. Check (in-focus Gaussian PSF, no read noise,
    matched gain, MLE spherical): measured/reported 1.13, photometry 0.98.
  - **Theoretical CRLB** — the best precision any unbiased localiser could reach on those emitters,
    from the Fisher information of the simulator's own image model: the true PSF (the Zernike kernel
    plane at the emitter's true z, binned to camera pixels, or the Gaussian), the true photons and
    true local background (field × fade), and the camera (Poisson after QE plus read noise as extra
    variance, Huang et al. 2013; an EMCCD's gain register doubles the variance). Parameters x, y,
    photons, background (plus z for a 3D simulation), the others marginalised; averaged over four
    sub-pixel emitter positions. Light of out-of-focus emitters is not counted as background. The PSF
    is rebuilt from the settings stored with the ground truth (a cache hit if unchanged), so it also
    works for a ground truth loaded with Load ground truth. Checks: with no background the Gaussian
    bound is σ/√N; an EMCCD gives √2 × the Poisson bound; with a Gaussian PSF it matches the MLE's
    own reported CRLB to 1–2 %, and on sparse emitters Gauss MLE reaches 1.11× of it (phasor on the
    astigmatic Zernike PSF 1.40×). A reported CRLB *below* the theoretical line means the fit claims
    precision no estimator could have (e.g. a Gaussian fit on an aberrated PSF at low photon counts).
- **Convention** = **SMLM 2016** reproduces the SMLM Challenge 2016's rules (3D cylinder 250 nm ×
  ±500 nm, dimmest 25% not counted, border cut from both sides); **Custom…** shows the rules.

#### Recipes

**A. Benchmark a 2D fit method.** Structure *Uniform 3D*, **Structure Z range** 0, fixed
seed, Realistic physics, density Medium. Simulate once; then per **Fit method**: Localize, Compare to
GT, note recall, lateral median and the 50%-detection photons. Repeat at density High for crowding.

**B. Astigmatic 3D, end to end, with a simulated calibration.**
1. Point spread function: Zernike, *Astig. mod.* (moderate astigmatism); Point spread function → Performance: PSF z range ±1000, step 10.
2. Click **Calib. 3D stack**: a bead z-stack from the same kernel, with 3D calibration's **z-step** and
   **z = 0 reference frame** filled in (the true focus is the centre frame).
3. **3D calibration → Calibrate.**
4. Structure *Uniform 3D* (or *Tilted plane* to diagnose), Structure Z range ±400. Simulate
   movie.
5. Fit method *MLE elliptical*, Localize, Compare to GT. Read the axial median, the effective z
   range and the *fitted vs true* plot; compare with the z-CRLB from Preview PSF.

**C. The calibration/sample depth mismatch.** Calibrate at **Emitter depth into sample** = 0 (recipe
B, steps 1–3), then set the depth to 2000 nm and simulate a movie without recalibrating. The axial
scale drops to ~0.65 while detection barely changes — the failure that silently corrupts real 3D
data. With *Sphere shell* it shows as a flattened sphere. (Numbers in [§2](#validation).)

**D. EMCCD data.** Camera type *EMCCD*; set Localisation **Gain**/**Camera offset** to the simulated
values and **Excess noise F²** to 2; compare lateral error and CRLB coverage with an sCMOS run of the
same seed.

**E. Drift correction.** **Drift (px, total)** 5, simulate, Localize, **Correct drift** (AIM or cross
correlation); the log compares the estimate with the true drift (RMS residual in nm).

**F. Background and false positives.** Physics detail *Full*. Localize and compare: the log counts
localizations from out-of-focus emitters. Try **Fade time constant** with and without FTM.

**G. NPC resolution.** Structure *Nuclear pore complex*, Structure Z range small (e.g. 100),
labelling 50–100%, density Medium. Localize and inspect single pores next to **View ground truth**.

#### Performance

Frames render on a simulation worker pool, or on the GPU when **Use GPU acceleration** is on (the
default where WebGPU is available): 4–17× faster than 8 CPU workers on an integrated laptop GPU,
with the same pixels for a given seed. The PSF kernel is built once (PSF worker pool, or GPU) and
cached; changing an optical or Performance field rebuilds it. Out-of-focus emitters roughly double
the time; the Gaussian model is fastest.

#### From the log terminal

- `runSimulation()`, `runCalibrationSimulation()`, `previewPsf()`, `toggleGtLocalizations()`,
  `computeTruthScore()` run the matching buttons with the current sidebar values.
- `paramOverrides.simulation_structureFov = 200`, `paramOverrides.simulation_3d = false`, and the
  NPC/microtubule geometry keys set fields without a sidebar control (then `runSimulation()`).
- `moveMtView(dxUm, dyUm)` pans the microtubule window.
- There is no headless `analyze()` path that *generates* a movie; `analyze({scoreVsTruth:true, …})`
  scores against a movie simulated earlier in the same page session.

#### Limits worth knowing

- Ground truth lives only in the page session and is dropped on load, crop or rotation.
- The Gaussian model is depth-independent; FFT placement and the Gaussian model do not use the GPU.
- Not modelled: per-pixel sCMOS gain/read-noise maps, triplet states, fixed dipoles, field-dependent
  aberrations.

### Localisation (`detect`) {#detect}

Per-frame band-pass, one of three filters selectable via
`detFilter`: wavelet (default), DoG, or uniform box — each thresholded
differently (see [§3](#3-parameters-params-registry)/Detect). `detectSpots()`
is the single dispatch point used by both the main thread and workers. The
filters and the search for maxima run in a small bundled WebAssembly module
(source: `tools/detect-wasm/detect.ts`), with the JavaScript versions as the
fallback; both give identical results. DoG blurs each frame at a small scale (0.8×σ_PSF) and a large scale
(3×σ_PSF), subtracting the large-scale blur from the small-scale one —
`DoG = G(0.8σ) − G(3σ)` — removing flat background/slow gradients while
keeping PSF-sized spots; candidates are then strict 8-neighbour local
maxima above `background + k·σ_noise` of the filtered image (σ_noise is the
filtered image's own spread, not σ_PSF). A completely flat frame has no
candidates.

**Noise estimate** (`detection_noise`, wavelet and DoG) sets where that
background and σ_noise come from:

- **Mean and SD** (default): the mean and standard deviation of all filtered
  pixels. The spots are part of them, so the threshold rises with the density
  and brightness of the spots.
- **Median**: the median, and the distance from it down to the 15.87 %
  quantile, which is one standard deviation for Gaussian noise. Spots are in
  the upper tail and hardly change either. On a frame without spots both
  settings give the same threshold.

In simulated movies (spherical MLE fit, wavelet and DoG), **Median** at k = 5
gave about as many false localizations as **Mean and SD** at k = 4 and found
more of the true ones: slightly more at 0.03 spots per µm² and frame, 1.6–2.3
times as many at 0.3. On the two astigmatic test movies of the 2016 SMLM
challenge (elliptical fit, wavelet) recall went from 36 to 46 % (high density)
and from 77 to 80 % (low density) at a similar precision (98 to 97 % and
96 to 98 %). The extra
localizations are dimmer or closer to a neighbour, so their precision is
lower on average. Two things to know:

- *Unevenly lit frames.* One threshold holds for the whole frame. If a bright
  area covers a small part of it, **Median** follows the dark surroundings and
  is too low inside the bright area and on its outline. Crop to the area, or
  stay with **Mean and SD**.
- *Temporal median filtering* cuts the corrected frames off at the camera
  offset, which makes the lower tail narrower than the noise. Start at k = 7
  instead of 5.

### Localisation (`fit`) {#fit}

Phasor (fast, non-iterative), Gaussian least-squares, and
Gaussian Poisson-MLE 2D/3D (`gaussianMLEspheric`/`gaussianMLEelliptic`, the
default). All convert ADU→photons via `gain`/`camoffset` before fitting.
MLE fitters (and the LS ones — `gaussianFit`/`gaussianFitElliptical`) reject
a candidate outright (return `null`) rather than keeping a degenerate
result: not converged within the iteration budget, amplitude pinned at the
enforced floor (background mistaken for a spot), a width pinned at its
0.5 or 6 px bound (MLE only), a non-finite CRLB
(singular Fisher matrix, MLE only), or the converged position drifting more
than `FIT_MAX_DRIFT_SIGMA_MULT` (2) times the seed σ_PSF from where it
started — deliberately independent of **Fit radius** (`winr`), which used
to also set this bound and so coupled "how much context to fit" to "how
strict the quality gate is"; see [§3](#fit-params) for the full story and
the reported issue it fixes. The CPU and GPU MLE fits share this rule
(`mleFitAccepted()`), so **Use GPU acceleration** does not change which fits
are kept. `gaussianMLEelliptic` also
returns `lpsx`/`lpsy` (fit precision of the σx/σy widths), consumed by
`zFromWidths()` to estimate `lpz` — an approximate z-precision via error
propagation through the calibration curve's local slope (not a true joint
CRLB, since z isn't a parameter of the pixel-level fit). A fifth method,
**MLE rotated** (rotated elliptical Gaussian; `gaussmleEll`, `gaussianMLEellipticangled()`),
fits an independent σx/σy at either a FREE or a FIXED rotation angle,
chosen by the **3D localisation** checkbox (`localize3D`, shown for this
method and `mle3d`, default checked — see
[§3](#3-parameters-params-registry)): checked = FREE angle (a genuine
per-emitter rotation, recovered by the fit itself — useful as an
astigmatism-axis-alignment diagnostic against real 3D calibration bead
data) plus z from a loaded `gaussian_width` calibration, exactly like
`mle3d`; unchecked = angle FIXED at the sSMLM pairing step's own
calibrated dispersion bearing (`sSmlmAngleCenter`,
[§3/sSMLM](#ssmlm-params)),
no z — the original sSMLM-only path, for a spectrally-elongated 1st-order
PSF. The menu's **MLE elliptical** is `mle3d` (`gaussianMLEelliptic()`, axis-
aligned) and **MLE spherical** is `gaussmle` (`gaussianMLEspheric()`), named
as Picasso's SPHERICAL/ELLIPTIC/ROTATED. `mle3d` also respects `localize3D`: unchecked, it runs the same
axis-aligned elliptical fit with no calibration requirement and no z —
just a 2D elliptical fit reporting σx/σy directly (see the CSV
`sigma_x`/`sigma_y [nm]` columns, [§6](#6-csv-export-format)). Either
way, use **Pair & plot sSMLM** afterward to get real per-axis widths for
both the 0th and 1st order of an sSMLM pair, not just the plain
symmetric-σ proxy every other method reports.
**Shape test** (`shapeTest`/`shapeTestThr`, MLE methods only, **on** by default at −1) is a
second gate after the fit, from Smith et al. (*Nat. Methods* 7, 373, 2010): a fit is dropped when its
mean per-pixel log-likelihood ratio over the fit window, (1/N) Σ [x·ln(μ/x) − μ + x] (x = 0 → −μ), is below
the threshold. This is the *Stirling form* of their likelihood (SI eq. 7 with ln x! replaced by x ln x − x),
which is what their CUDA code and Picasso compute; the exact Poisson likelihood is never above −1 even for
a perfect model, so it could not carry a fixed threshold. The value is stored per localization as `llr`
(CSV column `llr`, a column in View data/filtering). Measured on webSMLM's own fitters, a correct single
emitter scores −0.44…−0.53 whatever the photons (100–3000), background (1–10) or window (7×7, 9×9) — none
fall below −1 — while a second emitter of equal brightness 4.5 px away (just outside the window) is caught in
99 % of fits at 1000 photons. It therefore removes mostly windows with a neighbour in reach, not pairs closer
than a fixed distance (a pair closer than ~2 px fits as one wide spot and is caught only about half the time);
a larger window sees more neighbours. It also fires when the model does not describe the data: sCMOS read
noise is allowed for by adding its variance (Readout noise σ, Gain, offset &amp; 3D calibration; none with an EMCCD,
whose read noise sits behind the gain) to data and model alike (Huang et al. 2013) — without it 41 % of clean
fits at 2.9 e⁻ fell below −1, with it none; a Gaussian fitted to an aberrated PSF (astigmatism, double helix)
scores below −1 at high photon counts, so switch the test off there. The same quantity is computed identically
on the CPU, the worker pool and the GPU (agreeing to ~1e-6); `result.shapeTest` / the log report how many fits
it dropped. Compare to GT scores what is left, so dropped detections of real emitters count as misses.
The statistic assumes pixel values in photons, so it needs a sensible **Gain**/**Camera offset**: on raw
camera counts left at the defaults (1 photons/ADU, 0 ADU) the median score is tens below −0.5 (−38.7 on a
raw EMCCD movie) and every fit would be dropped. **Shape test** is therefore greyed out, and not applied
(the log says so; every fit is kept), as long as Gain is 1 and Camera offset 0; set them (and Excess noise F²,
2 for an EMCCD) with **Get estimate** to use it. A camera that is set but wrong is caught too: Localize fits
a few frames spread over the movie first, and when their median is below −3 — far beyond the −1.2 or so that
crowding or a PSF mismatch reach — it skips the test, logs why, keeps the fits and unticks Shape test (the
live preview does the same); correct the settings and tick it again. When it is on and drops more than half
of the fits, the log says to check those settings.
`gaussianMLEspheric`/`gaussianMLEelliptic`/`gaussianMLEellipticangled` all share one
Fisher-scoring Newton driver (`mleFit()`) rather than three
independently-coded copies. On the built-in synthetic model at 900
photons/emitter, Phasor reaches ~19 nm precision and Gaussian LS ~16 nm
(figures for that synthetic model specifically — real data depends on
your own photon count, background and PSF; Phasor's speed advantage over
either Gaussian method is covered in the **Fit method** popup above).
`pcfoCore()` is a
separate, one-off tool living in this module: Rieger–Heintzman PCFO
gain/offset estimation from a loaded/simulated stack directly (no
calibration acquisition needed) — see
[§3/Gain-offset estimation (PCFO)](#pcfo-params). Its
interactive wrapper is `estimateGainOffset()` (the **Estimate** and
**Get estimate** buttons, which do the same: estimate, fill `gain`/`camoffset`
through `applyPcfoEstimate()` and draw the plot); `pcfoCore()` itself is DOM-free,
same `*Core(config, stack,
hooks)` split as `runCore`/`driftCore`/`calibrationCore`, reachable
headlessly via `config.estimateGainOffset` ([§8](#8-headless-api-window-websmlm)).

### Rendering (`render`) {#render}

Accumulates localizations into an offscreen buffer `srFull`;
a `view` (zoom/pan) transform draws the visible region + scale bar. Colour
maps, blur and display scaling apply without refitting. `srIsRecon` tracks
whether `srFull` is the real per-localization reconstruction (vs. the
pre-Run data projection or a calibration bead composite) — gates the crop
tool and the nm-per-pixel conversion (`srNmPerPx()`).

**Show data projection** (below the reconstruction panel, once a reconstruction exists and the
movie is still loaded) switches the panel to the **Data projection** — the average of the raw
frames shown before Localize (under ALEX, of the excitation the projection toggle shows) — and
**Show reconstruction** switches back. The reconstruction is kept, not re-rendered, and the view
keeps the same field of view in both, so a region can be compared directly with the raw data.
Changing a rendering setting, or anything else that takes the panel, returns to the
reconstruction.

**Tilt/rotate view** (button left of Show data projection, for results with z) turns the
reconstruction into a turntable. Zoom to the region of interest first: the field of view on screen
is frozen when the view is entered, and only the localizations inside it are shown. **Tilt** (0–180°)
tips the view about the horizontal axis (0° = the normal top view, 90° = side view with z vertical,
180° = from below) and **Rotate** (0–360°) turns it about the vertical axis through the centre of
the field shown on screen (pan or zoom within the frozen field and the pivot moves to the new centre
with the next angle change); Shift-drag the image to orbit, **Reset angles** returns to the top view, and **Set FoV**
(at Tilt 0°/Rotate 0° only) freezes what is on screen now. Colour stays the world z, so
the z range fields still act as a slab. Positions and precision are projected, the image is an
ordinary reconstruction (any render mode, blur and magnification), and Tilt 0°/Rotate 0° equals the
normal render of the field. While a slider moves, at most 500 000 localizations are drawn; the full
render follows on release. Crop, line profile, tracks and segmentation overlays are off while tilted;
**Exit tilt view** restores the reconstruction and view. Every action is logged as a runnable command (the sliders once, on release: `setView3D(60, 45)`). Terminal: `enterView3D()`,
`setView3D(tilt, rotate)`, `exitView3D()`.

`renderSuperRes()`'s accumulator buffers are DENSE — one value per
super-resolution pixel across the *whole* `(w×mag)×(h×mag)` grid,
regardless of how many localizations there actually are (500 locs and 5
million locs allocate the identical buffer size for a given frame size +
Magnification) — so memory scales as **O(frame area × mag²)**, entirely
decoupled from data volume. `checkRenderSize()` runs before any
allocation: either side above `CANVAS_MAX_DIM` (16384 px, a hard
per-browser canvas limit) or an estimated peak footprint (the count
accumulator + an optional z-accumulator with `zcolor` + the blur scratch
with `rblur>0` + the `ImageData` output + the canvas backing store) plus
the localizations and loaded movie above the memory ceiling (`memBudgetGB`,
§3, else 80% of the browser's reported heap limit where it reports one)
is too large for one image.

**Viewport reconstruction.** In the panel, a reconstruction that is too
large for one image is never held whole, so **Magnification has no upper
limit from the frame size**. The panel keeps an *overview* (every k-th
reconstruction pixel of the whole image, at most 4096 px per side) and,
about 150 ms after you stop zooming or panning, renders the visible region
plus a margin at screen resolution (a *patch*) and draws it over the
overview. Both are evaluated straight from the localizations at just those
pixels, giving exactly the values the whole-image render would have there
(to float rounding), in every render mode. Pan and zoom only redraw the
two images, so they stay as smooth as before; rendering cost depends on the
number of localizations and screen pixels, not on the magnification. With
**Use GPU acceleration** on, both are rendered on the GPU (the localizations stay
there between renders), which also takes over images that are too large for the
GPU's single-buffer limit instead of falling back to the CPU. The
display maximum (**Display max percentile**) comes from the overview's
pixels, a uniform sample of the whole image. **Save plot/image** renders
the current view at up to 16384 px per side, and the line profile renders
its line's bounding box. This mode runs on the CPU (render worker); the
info line under the panel shows the full size and "drawn per view".
`analyze()` still needs one PNG (`reconstruction.png`), so it lowers
`config.mag` to `floor(16384 / longer frame side)` (logged) and keeps the
size check's error.

**Point cloud display.** With **Render as** = Point cloud (the default is Bitmap) the
panel is drawn from the localizations themselves at the panel's own
resolution (one value per screen pixel) every time the view changes. The
image rendered at the Magnification (the *bitmap*, whole-image or viewport
as above) is still made and stays underneath: **Save plot/image**, the line
profile, the crop tool, the tilt/rotate view and `analyze()`/the CLI use it,
so their output is the same in both modes. The localizations are indexed
once per set (after a Run, a filter, a drift correction): a grid of square
cells over the field of view (1 camera pixel, or the smallest power of two
that keeps it at about one million cells) with the localizations sorted by
cell, so a view reads only the cells it overlaps plus a splat's reach. Each
screen pixel holds the density per reconstruction pixel, so at one screen
pixel per reconstruction pixel the point cloud equals the bitmap
(*Precision*: the same pixel-integrated Gaussian, its σ capped
at 6 reconstruction pixels of the current Magnification; *Fixed blur*:
binned at the screen pixel and blurred with the same σ in nm, without the
bitmap's mirrored image edges). Zoomed in, a localization stays a smooth
Gaussian instead of growing blocks; zoomed out, a screen pixel shows the mean
density under it. *Dithered* is drawn as *Precision* (its grain only exists to make the bitmap cheap). Colours use the
bitmap's display maximum, taken over the whole image, so the brightness does
not change while you zoom. With **Use GPU acceleration** the index lives on
the GPU and every pan or zoom step is redrawn there; without it the render
worker redraws the view about 150 ms after it settles, and the previous
frame is shown scaled meanwhile. **Max points drawn** (default 2 million)
bounds the work per frame: with more localizations in view, only a fixed
random subset of that many is drawn (each localization's rank is a hash of
its position and frame), each weighted by in-view/drawn so the total
brightness is unchanged, and the subset does not flicker between frames.
The index costs about 36 bytes per localization (24 on the GPU), counted in
the Mem readout.

During a Run (and between chunks of live streaming) the reconstruction is
updated as a point cloud only: each live update adds the new localizations
to the index (to the GPU, or to the render worker, only the new ones are
sent) and redraws the view, and no bitmap is rendered until the Run ends,
so the Run is not slower than with Render as = Bitmap. The new
localizations go to an unsorted *tail* that every frame draws by brute
force (a tail localization counts as in view when its cell is one of the
cells the view reads, so the in-view count, the Max points drawn subset and
the image are those of an index built from all of them at once); once the
tail would pass half the sorted part (or 65,536 localizations) it is sorted
in, which over a Run costs about three times one sort of the final count.
The brightness scale during the Run comes from the bitmap's own rule
(Display max percentile) applied to every k-th pixel of the image (k = 1,
i.e. exact, up to about a million pixels), accumulated from the new
localizations only, so it follows the data smoothly; the final render
replaces it with the bitmap's. Meanwhile Save plot/image and the line
profile render from the point cloud. Live streaming does the same at its
render cadence; the idle and the final render make the bitmap.

The count accumulator (`acc`) is a `Uint16Array`, not `Float32Array` — a
per-pixel hit count is always a non-negative integer, so this halves
that buffer's footprint at no precision cost; `zacc` (a *sum* of z
values in nm, genuinely fractional) stays `Float32Array`. A plain
`Uint16Array` silently *wraps* past 65535 on overflow rather than
clamping, which would otherwise corrupt density data on an extreme
pile-up (many tens of thousands of localizations landing on the exact
same reconstructed pixel) — the increment is guarded explicitly
(`if(acc[idx]<65535) acc[idx]++`, else count it as saturated) and a
single warning is logged per render if any pixel actually saturates,
rather than risking that silent corruption.

### Worker dispatch (`workers`) {#workers}

Frame-parallel detect/fit. Workers are **not** separate
files: `workerSource()` builds worker code by stringifying the exact
functions the main thread uses, so any module-level `let`/`const` a
stringified function reads must also be re-declared in `WORKER_PRELUDE`, or
the worker throws and silently falls back to single-threaded. Batch sizing
is controlled by the `workerBatch*`/`workerMin*` params above.

### Localisation (`export`) {#export}

ThunderSTORM-compatible CSV, see [§6](#6-csv-export-format).
`photons`/`bg`/`bgstd` are already true photon units by the time they
reach export (conversion happens inside the fit) — export does no further
conversion, only warns when gain/offset look like they were never set.

### 3D calibration (`3D calibration`) {#3d-calibration}

Astigmatic σ_x/σ_y-vs-z curves from a bead z-stack;
astigmatism is the only 3D method implemented (Double Helix/Biplane would
live here too, per `docs/REFACTOR_PLAN.md`). Every bead is fit by the same
MLE fit as the data (σ_x/σ_y; on a real PSF a least-squares fit gives
slightly different widths, hence a wrong z) and by phasor (magnitude ratio),
so **Gain** and **Camera offset** should be set before **Calibrate**. A saved
calibration file can carry both models, tagged, with a guard stopping a 3D fit from running
against the wrong one. **Fix bead x,y** (`calFixedXY`) freezes each bead's
lateral position from a composite of the calibration range before fitting
widths per frame — see [§7](#7-calibration-json-format).

### Drift correction (`drift`) {#drift}

Three drift-ESTIMATION methods (`driftMethod`), sharing one
downstream "apply the estimated per-frame shift to localizations"
implementation (`driftCore()`) regardless of which produced it.

**AIM** (adaptive intersection maximization), point-based, no
FFT, 2D+z — needs real localizations to already exist. Segments
localizations in time (`driftSeg`), grid-searches the
shift that maximizes coincident localizations against the accumulated
reference (`driftRoi`), then a parabolic sub-pixel peak refine. Two
internal rounds run automatically on every **Correct drift** click (not a
user-facing repeat step): round 1 chains each segment to the previous
one's own already-corrected position; round 2 re-checks every segment
against a SINGLE combined reference built from all segments together, so a
chain-accumulated round-1 error can still get caught. Round 2 scores each
segment with a leave-one-out reference (`subFrom()`/`addTo()` around
`bestShift()` in `aimDrift2D()`/`aimDriftZ()`) — earlier, the reference
included the segment's own contribution, which always scored as the best
possible match regardless of whether round 1 had actually gotten that
segment right, silently reducing round 2 to a no-op
([issue #9](https://github.com/HohlbeinLab/webSMLM/issues/9), Hazen
Babcock). AIM's own final per-frame drift is zero-MEAN referenced (an
arbitrary but self-consistent constant offset across the whole result,
irrelevant to a reconstruction's own image quality).

With **Correct z too (3D)**, a second pass (`aimDriftZ()`) searches the z shift
the same way after x and y are corrected. It counts coincidences in voxels
(60 nm in x/y, 40 nm in z), so z is only compared between localizations of the
same structure; z values outside the calibrated range are left out. A segment
with fewer than a quarter of the median number of localizations (frames before
the laser came on, a gap) is pooled with its neighbours, in x/y and in z.

**Cross correlation** (**Cross-corr.** in the menu; `correlationDrift2D()`), image-based — works
directly off the raw movie, no Localize needed to ESTIMATE the drift
(applying a correction still needs existing localizations, same as AIM).
Averages `driftSeg` raw frames into one representative image per segment
(rounded up to the next even number if odd — an odd segment length can bias
this method under any strictly period-2 frame alternation baked into the
raw movie itself, e.g. ALEX; a log line notes it when the rounding actually
changes anything), then finds each segment's own (dx,dy) shift relative to
the FIRST segment
via FFT-based cross-correlation (`fft2d()`, the same radix-2 implementation
FRC already uses, applied here to a zero-padded, mean-subtracted camera
frame rather than a rendered reconstruction) with a parabolic sub-pixel
peak refine, mirroring AIM's own. Deliberately a single round against a
fixed reference, not AIM's own two-round refinement — re-doing that would
need sub-pixel-shifting and re-summing whole images per iteration rather
than just re-weighting point counts in a hash map. Unlike AIM, this
method's own per-frame drift is anchored EXACTLY to frame 0 (never
zero-mean re-referenced) — segment 0 is always the fixed reference by
construction, so frame 0's own drift is always exactly zero, a real,
absolute anchor rather than an arbitrary one; this is what makes it usable
as a genuine "where does a fixed reference position sit right now"
lookup, e.g. by **Time traces and FRET**'s own **Apply drift correction**
(see [§2](#smfret)), which then counts the drift from the mean of the frames
the sites of interest were found in.

**COMET** (`cometDrift()`, **experimental**; start from: Max drift ≈ 1.5× the total drift, Frames per window 20, Min
localizations per window 1000, Smoothing 11–25, Final length scale auto), point-based like AIM, after Reinkensmeier et al. (bioRxiv 2026,
see [§9](#9--references--further-reading)): the localizations are cut into time windows of **Frames per
window** (`driftCometSeg`) frames and one drift vector per window — x, y and, when every localization has
z, z — is found by maximising the overlap of all localizations, i.e. minimising
`−Σᵢⱼ exp(−dᵢⱼ²/(4σ²))/σ` over every pair in different windows closer than **Max drift (nm)** (`driftCometRadius`),
which must exceed the TOTAL drift of the acquisition, peak to peak — unlike AIM's per-segment **Search radius** —
because only windows whose localizations lie within that distance can be compared (a value below the real drift range
gives a poor, noisy curve; the log warns when the estimate spans more than 60% of it). `dᵢⱼ` is the pair's distance after each localization is moved by its own window's
drift; adjacent frame blocks are merged until a window holds **Min localizations per window** (`driftCometMinLocs`, default
250; about 250 or more keeps the curve smooth, 0 uses **Frames per window** exactly); the minimiser is a limited-memory BFGS, and σ is lowered from radius/3 to **Final length scale (nm)**
(`driftCometSigma`) in steps of 1.5 (coarse to fine). The pair radius shrinks with σ (6.5σ, never above Max drift and
never below 40 nm): once the coarse stages have placed the windows only nearby localizations still overlap, so each
later stage re-pairs on the shifted coordinates and needs little or no thinning. After every stage a moving average
over **Smoothing (windows)** (`driftCometSmooth`, default 5; 1 = off) neighbouring windows suppresses the noise of
short windows, which cuts the error several-fold on smooth drift but blurs real fast drift. The per-window drift is interpolated to every frame with
a natural cubic spline and, like AIM's, zero-mean referenced. Unlike AIM it stays stable down to a few tens of
localizations per window (AIM breaks down below ~3 frames of a dense movie), so fast drift or vibration can be
followed with short windows, and it estimates z together with x and y in one 3D problem (AIM corrects
x and y first, then z), at a cost of O(pairs) per cost evaluation (seconds for 10⁴–10⁵ localizations).
Settings: the **final length scale** should match the localization precision — much smaller values fit noise
(empty, shown as "auto", the default, or 0, uses the mode of the per-localization precision, else 10 nm); **Max pairs (millions)**
(`driftCometMaxPairs`, 8 bytes per pair; 5 M on a memory-constrained device, and at most 40% of the memory
budget) caps the pair list, above which a deterministic random share of the localizations is used (the log says
so). Stop discards the run. With **Use GPU acceleration** (and at least 500,000 pairs) the cost and
gradient run on the GPU, one thread per localization over a spatial grid, so no pair list is stored and the
cap is twice as high; it matches the CPU result to well below a nanometre and is 6–17× faster
(about 1.4 s against 23 s for 40 million pairs; each cost evaluation scales with the pair count, a run needs roughly 40–150 of them, and the log reports the time of the first); otherwise the main thread does the work, yielding to the UI. The
progress bar covers the pair search and each length scale. Test: `tests/gpu/test-comet-drift.mjs`.

**DME** (`dmeDrift()`, **experimental**, 2D), drift estimation by entropy minimization (Cnossen et al., *Opt. Express* 29, 27961
(2021)) with a learned temporal prior. It maximises `mean_i log(1 + Σ_j exp(−|uᵢ−uⱼ|²/2))` over all pairs in different frames
closer than 3 kernel widths (`u` = drift-corrected position / kernel width; the kernel width is the mode of the per-localization
precision), a bound on the entropy of the corrected localizations. **Temporal model** (`driftDmeMode`): **Fixed bins** (default) is the
classic DME: a Catmull-Rom spline with one knot per **Frames per bin** (`driftDmeFpb`; empty = about 20 000 localizations per
bin), started from AIM and from zero drift (the start with the higher score at the coarsest kernel is continued), kernel 4 → 2 → 1
× the precision with 4/2/1× coarser knots, L-BFGS at each level. **Learned prior** adds, on top, per-segment
Newton measurements of the drift (gradient and 2×2 curvature of the score for shifting one segment) that a small 1D
convolutional network (42.5 k parameters, stored as int8, trained on simulated measurement sequences; weights in the generated *DME smoother
weights* block, `tools/dme/export_smoother_weights.py`) turns into a drift curve, in 5 passes at kernel 4, 2, 1, 1, 1×. As in the
released Python DME v2 (`dme_prior_estimate()`, 2D), the result is chosen without ground truth by a spatial cross-fit (the drift
estimated on one half of an 8×8-tile checkerboard is scored on the other half's localizations and vice versa) among: a drift
value per frame without a temporal prior (only with at least 30 localizations per frame), bins at the automatic frames per bin
and a tenth of it, and the learned prior started from those bins with segments of 1, 2, 3, 6, 12, 24, 48, 96 or 192 frames
(those with at least 30 localizations per segment and at least 24 segments). The AIM + zero multi-start runs only for the first
fit on each half; every later fit on that half starts from the previous fit, and the final fit on all localizations starts from
the mean of the two halves' fits at the chosen frames per bin. On dense or very precise localizations (DECODE, SIMFLUX) it tracks drift on scales of hundreds of frames that fixed bins
average out; on sparse ones the cross-fit falls back to bins. Score kernels: a static cell grid (cell = 4 kernel widths) rebuilt
once any frame's drift moved by more than half a kernel width, one GPU thread per localization in cell order (no pair list, no
atomics), equal to the CPU to ~1e-5. On the GPU the grid is built on the GPU too (count per cell, prefix scan, scatter, and a
per-cell sort that makes the order deterministic), from localizations uploaded once per run; the network runs on the GPU too. Without the GPU, at most 300 000 localizations are used
(a deterministic share). Stop discards the run. Test: `tests/gpu/test-dme-drift.mjs`.

DME runtime in Chrome (`tests/gpu/bench-dme-drift.mjs`, simulated, 10 000 frames; RTX 4060 laptop GPU / Radeon 780M
integrated GPU):

| localizations | Fixed bins | Learned prior |
|---|---|---|
| 100 k | 0.7 / 0.7 s | 4.9 / 5.6 s |
| 300 k | 1.4 / 1.7 s | 7.7 / 8.8 s |
| 1 M | 6.2 / 5.5 s | 21 / 22 s |
| 3 M | 20 / 19 s | 55 / 62 s |

On the CPU, 100 k localizations take 39 s (bins) and 336 s (learned). With the grid built in JavaScript (build 2026-11-08a),
1 M took 8 s and 37–46 s. One score evaluation of 1 M localizations now takes 16 ms (RTX 4060) or 30 ms (Radeon 780M). The
AIM start (`aimDrift2D()`, CPU) is about half of a fixed-bins run; the learned prior runs it twice (once per checkerboard
half). Since build 2026-11-14a the learned prior also tries the per-frame candidate and 1–3-frame segments when there are
enough localizations; that work takes about the time saved by the single multi-start per half (Radeon 780M: 5.6 s at 100 k,
23 s at 1 M, against 5.6 s and 22 s in the table).

### Ground-truth scoring (`validation`) {#validation}

Compares the localizations against the simulator's own ground truth — the
question a synthetic dataset exists to answer, and one webSMLM recorded the
data for but never asked. **Compare to GT** (a button at the top of Simulation; its
settings are the **Ground-truth comparison** sub-section) is enabled only for data generated in the same session; there is no ground
truth for a loaded file.

Reports detection quality (recall, precision, Jaccard), lateral bias and
RMSE, and — for a 3D run — axial bias and RMSE, with a left-panel plot in
three views: axial bias against **true** depth with a ±RMS band and the
lateral RMS alongside, fitted-z against true-z with the *y = x* line, and a
lateral-error histogram. The fitted-versus-true view is where a
non-invertible z shows itself: the cloud stops following the diagonal and
folds back.

Matching is per frame, **lateral only**, one localization to one emitter,
within **Match radius**. Matching on z as well would pair towards whichever
candidate has the flattering z and bias the axial error towards zero — the
very quantity being measured. It also means a 2D fit method, or a 2D
simulation, produces the same detection and lateral figures through the same
code, simply without the axial ones.

Positions are compared **before** drift correction, against ground truth
that carries the simulated drift, so the score describes the *fitter*
whatever drift correction did or did not do afterwards; drift correction has
its own ground-truth score in [§2](#drift).

**What counts.** A ground-truth emitter-frame is one of three things, not two. It is *counted*
when it delivered at least **Min photons/frame** (300) in that frame and lies outside the **Edge
exclusion** zone the fitter cannot reach (−1 = the Run's own detection border): matched is a hit,
unmatched a miss. Otherwise it is *don't care* — detecting it is neither a hit nor a false
positive, missing it is not a miss — and out-of-focus haze emitters are always don't-care.
Matching still runs against **all** ground truth first and classifies afterwards; filtering first
would turn a genuine detection of a dim emitter into a false positive. Setting Min photons and Edge
exclusion to 0 reproduces the pre-2026-09-19 numbers exactly.

**Per molecule.** Alongside the per-emitter-frame figures, the score groups matched pairs by the
simulator's own `moleculeId` and reports what fraction of counted molecules were found *at least
once*, how many times each was found, and how far off the **average** of those localizations
lands. That last number is the gain repeat blinks actually buy, which a per-frame median cannot
show. Measured on the 2D reference run: molecule recall 87.0% against 81.6% per frame, 1.8
detections per molecule, and the averaged position 4.63 nm off against 5.03 nm per single frame —
short of the 1/√1.8 the counting argument suggests, because most molecules are found once and the
median over molecules is dominated by them.

**Effective z range.** In 3D the score also reports the widest *contiguous* depth span where
recall stays at or above 50% — the honest answer to "how deep does this work", and one neither the
axial median nor the RMSE can give, since both are computed over the emitters that *were* found
and therefore improve as the fitter gives up. It is shaded in the **z error vs depth** view.
Contiguous rather than the union of good bins on purpose: two good bands either side of a dead
zone is a different and worse thing than one deep band.

It is a *detection* criterion, not an accuracy one, and the two genuinely differ: on one
astigmatic run the effective range came to ±559 nm while the same PSF encodes z single-valued only
to ±460 nm (the figure `buildPsfKernelStack()` reports). Between those two numbers emitters are
still found, but two depths share one width pair, so their z can fold to the wrong side. Read the
effective range together with that one.

**Two conventions.** **Convention** = `SMLM 2016` writes four ordinary settings
that together reproduce the rules the challenge's own assessment code uses (Sage et al.,
*Nat. Methods* 16, 387, 2019), so webSMLM's Jaccard and RMSE can be laid beside published numbers:
candidates sorted by 3D distance inside a 250 nm × ±500 nm cylinder instead of laterally; the
photon threshold as *the dimmest 25% of emitter-frames* instead of a fixed count; and the border
cut from truth **and** localizations before matching instead of settled afterwards. The defaults
stay webSMLM's own.

Measured on one scored 2D run, the same localizations score **Jaccard 0.812** our way and **0.976**
the challenge's way, and almost all of that gap is the threshold: the 25% quantile lands at 541
photons here, while our absolute default counts everything above 100 — including the emitter-frames
the detector cannot see (its 50% point is ~440 photons). Switching only the matcher moves Jaccard
0.812 → 0.817 but raises the lateral RMSE 15.9 → 20.3 nm, because the full candidate list rescues
pairs the nearest-neighbour matcher dropped and those rescued pairs are the far ones. Switching
only the border handling changed 2 localizations.

**Why `lateral` remains the default.** A hand-built case makes the trade concrete: two truths, and
localizations 0.02 px away laterally but 600 and 900 nm off in z, plus one 0.1 px away and 50 nm
off. Lateral matching reports 2 hits with axial errors of 600 and 900 nm; the cylinder refuses
those pairs and reports 1 hit with an axial error of 50 nm. Neither is wrong — but the cylinder's
axial gate flatters the axial error by construction (pairs that would have been scored as bad z
become misses instead), which is exactly the number a 3D method is being judged on. Read the
challenge convention for comparability, the default for measuring your own fitter.

Only the frames the Localize run covered are scored: its **First/Last frame to fit** range, or up to
its last localization if it was stopped (for a loaded CSV, which has no run behind it, the frames
the localizations span). Before build 2026-09-19f the whole movie was always scored, so a run
restricted to part of it counted every emitter outside that part as missed.

This matters because an emitter's ON period almost never lines up with frame boundaries, so a
large share of emitter-frames are slivers holding tens of photons. But it is only half the story
of the ~77% recall every fit method used to show, and the **Show vs photons** view (recall and
median lateral error against the photons an emitter put into the frame, log-spaced) shows the
other half: on the default detector (wavelet, k = 4, background 5 photons/px) detection crosses
50% at about **440 photons** — the log reports this figure for every score — and reaches 96–99%
only above ~600. Emitters between the counting threshold and that point are too dim to find but
bright enough to count; they are a real sensitivity limit, which the threshold deliberately does
not hide.

An **isolated/crowded** split reports emitters that had another counted emitter ON within
**Crowding radius** (300 nm) in the same frame separately: on one run, 5.0 nm median lateral at
82% recall isolated against 23.0 nm at 50% crowded — overlapping PSFs going through a
single-emitter fit. The **challenge efficiency** of Sage *et al.*, *Nat. Methods* 16, 387 (2019)
— E = 100 − √((100 − Jaccard%)² + α²·RMSE²), α = 1 nm⁻¹ lateral, 0.5 nm⁻¹ axial — is reported for
comparability with published benchmarks only, since it leans on RMSE (next paragraph).

**Read the median, not the RMSE.** The axial error distribution has heavy
tails: a few localizations land past the PSF's fold-back or on a clamped
calibration edge and are wrong by hundreds of nm. On a typical run the worst
1% of pairs — 4 out of 385 — contributed 62% of the sum of squares, and across
seeds the RMSE swung between 67 and 420 nm while the median barely moved.
Both are reported, along with a count of gross axial failures, but the RMSE on
its own describes the failures rather than the method.

#### The scenario worth running: calibration/sample depth mismatch

The single most useful thing this scoring reveals needs no new settings, only
a deliberate mismatch — and it reproduces the failure that silently corrupts
real 3D data. Calibrate on beads at the coverslip (**Emitter depth into
sample** = 0, then *Calib. 3D stack* → *Calibrate*), then raise the depth
to, say, 2000 nm and simulate a movie there. Imaging into a lower-index sample
through higher-index immersion shifts and aberrates the PSF, and the
calibration no longer describes it:

| | calibration = sample | sample 2 µm deeper |
|---|---|---|
| axial scale (fitted z vs true z) | 0.99 | **0.65** |
| median axial error | 22 nm | **243 nm** |
| Jaccard | 0.76 | 0.72 |

The z scale is 35% wrong while detection looks nearly unaffected — nothing in
an ordinary analysis would flag it. Note the measured 0.65 is well below the
paraxial `ns/ni` = 0.88: the Gibson-Lanni model's focal shift is not simply
that ratio, and the added aberration degrades the width→z mapping on top of
the scale error. Run the same scenario with **Sphere shell** to see it
rather than read it: the sphere reconstructs as a flattened ellipsoid.

### Localization precision (NeNA & FRC) (`locprecision`) {#locprecision}

NeNA (nearest-neighbour precision, Endesfelder fit)
and FRC (Fourier ring correlation image resolution, 1/7 threshold).
Marked **experimental**. On one real 2D movie both agree with Picasso 1.0 when the data
are split and linked in the same way (NeNA 2.8 against 2.9 nm, FRC 21.0 against 21.1 nm);
Picasso always splits single localizations at random, so its own FRC value can be lower
(see the two halves below). FRC's sampling grid size is derived from a 3-tier fallback (NeNA
precision σ/2 → per-localization-precision histogram mode → reconstruction
pixel size), with NeNA rejected if it is more than ten times larger than the mode tier and the
positions do not support it. They support it when close pairs are more frequent in
consecutive frames than chance, lie further apart than the reported precision allows,
and do not spread over the next frames: the reported precision is then wrong, usually
because of a wrong **Gain**. Otherwise NeNA has fitted the spacing between molecules (as
after merging repeats) or their motion, and the Log says which.

The field of view does not have to be cropped for FRC. It is cut into
half-overlapping tiles of a few µm, each binned at the fine sampling pixel and
windowed on its own, and the tiles' ring sums are added into one curve: tiles
with many localizations count more, empty ones not at all. A very large field
uses a random-like sample of its tiles, chosen in proportion to their
localizations (the Log says how many). The sampling pixel is refined when the
resolution comes within 4 pixels, and the tiles are enlarged when it exceeds a
tenth of a tile. The result is an average over the field; crop to a region to
get the resolution of that region.

Repeated detections of one molecule are first linked into events (`frcLink`,
on by default), as in Nieuwenhuizen et al. (2013) and Picasso: up to 3 dark
frames, within 3 × the median localization precision (3 × the NeNA precision for
fits without one, such as phasor). Repeats correlate at every spatial frequency
whatever the structure, so a small number of molecules that stay on for
hundreds of frames can hold the curve above 1/7 for the whole field. The linked
events are used for FRC only; the localizations are unchanged. Localizations
already merged by temporal clustering in the table are not linked again.
Molecules that blink on again after a longer pause remain separate events.

The two halves are blocks of 500 consecutive frames by default, as in
Nieuwenhuizen et al. (2013): of every two neighbouring blocks one goes to each
half, chosen at random (three such splits give the ± value). Splitting single
localizations at random (`frcSplit: 'random'`) puts the repeats of a molecule
that is on for several frames into both halves, where they correlate whatever
the structure; with linking the two splits give nearly the same value, provided the
linking distance is about right. With Gain still at 1 the localization precision comes out
far too small and most repeats would stay unlinked, so when its median is more than twice
better than NeNA's, NeNA's is used and a `!!!` line in the log says so. Residual drift
between blocks worsens the blocks' value, as it blurs the image.

For results with z, `frc3d` adds two numbers from the same halves, now as 3D
images: cubes of 128³ voxels, windowed and transformed, at most 64 of them
(a density-weighted sample in a larger volume, so expect a few per cent of
variation between similar regions). The **axial** curve averages the
frequencies within 20° of the z axis, the **FSC** (Fourier shell correlation)
every direction. The lateral value is the ordinary 2D FRC: a frequency even
slightly out of the plane already mixes in the poorer axial precision. An axial
resolution coarser than a third of the z range is reported as not measurable.
The plot shows the three curves on a logarithmic frequency axis.

### Pairing of localisations (`sSMLM`) {#ssmlm}

Spectrally resolved SMLM: a diffraction grating in the
emission path splits each emitter into a 0th (undispersed) and a 1st-order
PSF, offset by a wavelength-dependent distance at a fixed, known
orientation; pairing them per frame recovers the emitter position, with
the distance itself a wavelength proxy. Ported from
[`HohlbeinLab/sSMLMAnalyzer`](https://github.com/HohlbeinLab/sSMLMAnalyzer)
(ImageJ/Java + MATLAB) — see Martens, Gobes, Archontakis, Brillas,
Zijlstra, Albertazzi & Hohlbein, *Nano Lett.* **22**(21), 8618–8625 (2022),
[10.1021/acs.nanolett.2c03140](https://doi.org/10.1021/acs.nanolett.2c03140).
`sSmlmCandidates(locs, px, distMin, distMax, angleCenter, angleTol,
onProgress)` enumerates same-frame candidate pairs within the given
distance window and within `angleTol` of `angleCenter` OR
`angleCenter+180°` (either point could turn out to be the upstream one —
see below), returning both the undirected line angle/deviation (`angle`,
`dAngle`, `sAngle` — what **Preview pairs**' diagnostic histogram plots)
and the raw, unfolded, directed bearing (`rawAngle`) `pairCore` needs.

Role assignment (which point of a candidate is 0th vs 1st order) is
**directional, not brightness-based** — an earlier version required the
paired point to be dimmer (physically plausible: the grating splits each
emitter's intensity), but real-data investigation found photon count
barely correlates with which side of a pair is which (≈50/50 even at
confident intensity gaps, most likely PSF-overlap/crowding corrupting
photon estimates at real emitter densities — a hypothesis that a genuinely
symmetric ±1st-order signal explained the same data was also tested and
ruled out, since the "wrong-side" population's intensity-*ratio* profile
turned out statistically indistinguishable from the real side, which a
genuinely weaker physical order shouldn't produce). `sSmlmAngleCenter` is
therefore a genuine SIGNED bearing (full ±180°) — the 1st order's fixed
direction from its 0th order, the same for every emitter in the image,
counted counter-clockwise as the image is seen (0° = right, 90° = up; the
polar plot and the rotated elliptical fit count the same way) —
rather than an undirected line. `pairCore(locs, px, config, hooks)`
classifies each candidate by comparing its `rawAngle` to `angleCenter`:
whichever point is upstream on that bearing is the 0th-order candidate,
the other its 1st. A point only qualifies as 0th order if it has **at
least one** such outgoing candidate **and zero** candidates on the
*opposite* bearing (which would mean it looks like it could itself be
sitting where a 1st order would be, i.e. more likely someone else's 1st
order than a genuine 0th) — self-disqualifying, no external reference
signal needed. Closest-to-expected-bearing wins any remaining ties when a
single downstream point is claimed by more than one qualifying upstream
candidate. This was verified against the real reference dataset to
recover *more* pairs than the old brightness-gated approach (64.0% vs
59.0%), with only ~5% of points landing in the genuinely ambiguous
"candidate on both sides" bucket it correctly excludes — and a
mean-position sanity check (mean of all accepted 0th-order positions vs.
mean of all their matched 1st-order positions) reproduces the configured
~2500 nm/~2° separation almost exactly, confirming the pairs found are
self-consistent rather than an artifact. PSF width (σ) showed only an
imperfect ~65–70% correlation with role (consistent with the 1st order's
spectral smearing broadening its PSF relative to the undispersed 0th) —
too unreliable to gate on, so it isn't used as a filter at all, only
reported (`sigma1st`, below).
**Stray-pair filter** (`pairNeighbourFilter()`, `sSmlmMinNeighbours`/`sSmlmNeighbourDist`,
off at 0): after pairing, a pair is kept only if at least that many other
pairs, all frames together, lie within the distance of its 0th order; the
result's `nStray` counts the dropped ones. It is `sSMLMAnalyzer`'s "Remove
Lone Points" (default there 7 within 100 nm; its code asks for one neighbour
more than its manual says, webSMLM follows the manual). With simulated lines and
random background, 3 within 100 nm keeps 99.6 % of the true pairs and 1.5 % of the
chance pairs.
**2-point pairs only for now**
(0th+1st) — multi-order chaining, and FFT-based automatic angle/distance
detection (`sSMLMAnalyzer`'s `AngleAnalyzer.java` renders localizations to
an image and 2D-FFTs it to find the dominant periodic peak), are tracked
as follow-ups in `docs/REFACTOR_PLAN.md`, not implemented here — the
**Preview pairs** distance/angle histograms cover the same "find my
window" need more simply for a first version, verified against a real
~2M-localization reference dataset (`experimental_data/README.md`) before
building the rest around it. A localization that finds no partner within
the window is dropped from the result entirely — the output only ever
contains accepted pairs. Each accepted pair's reported position is the
**0th order's own** x/y, not the midpoint between the two: the 0th order
is undispersed, so its centroid already IS the emitter's true image
position, while the 1st order sits a wavelength-dependent (i.e.
emitter-to-emitter varying) distance away — averaging the two would blur
position by up to half that spectrally-varying offset instead of reporting
it precisely. Each paired row also carries `sigma1st` — the 1st order's own
`sigma` (`locs[e.down].sigma`, threaded through rather than discarded), exported as
a `sigma1st [nm]` CSV column (see §6) and shown as a `sigma1st` table
column (see §5) whenever present — not a directional/long-axis width, since
no 2D fit method computes one, but the closest available proxy for how much
wider the spectrally-smeared 1st order looks vs. the 0th. Every paired row
also keeps the 1st order's own raw position and the pair's own directed
compass bearing, as `x2`/`y2`/`pairAngle` — previously computed at the
candidate stage purely to derive `dist`/the angle deviation, then
discarded; now threaded through `pairCore()` alongside `dist`. Named
`pairAngle` and not `angle`, deliberately: a plain `angle` field already
exists on a loc from `gaussianMLEellipticangled`'s own fitted ellipse
rotation, in RADIANS — reusing the name for this DEGREES-valued pair
bearing would silently corrupt that column for any result that also
carries a real per-loc ellipse angle. `x2 [nm]`/`y2 [nm]`/`pairAngle [deg]`
are optional CSV/table columns, present whenever any loc carries them (see
§5/§6) — this is what lets smFRET's own **Get traces** read a real,
independently-known acceptor position for **DA**/**AA** once a pairing
exists (see **Time traces and FRET** below), rather than only ever having
the 0th order's own position to work with. Pairing stores
the inter-order distance in its OWN `dist` field — deliberately **never**
`z`, an earlier design that aliased `z` was reverted (2026-08-17) so a
future 3D-fit + sSMLM combination could carry real depth AND spectral
distance on the same loc without one overwriting the other; `pairCore()`
never even sets `z`. The **render** module's `renderSuperRes()`/`zRange()`
take an explicit `colorField` (`'z'` or `'dist'`) instead of hardcoding
`.z`, so the same depth-coded path colours by either; the interactive
wrapper and `analyze()` (see §8) each derive it as `hasZ ? 'z' : (hasDist ?
'dist' : null)` — only one is ever reachable today, but the seam is real.
This split also fixed a genuine bug: drift correction's "Correct z too
(3D)" option used to key off the same check the colour toggle used, so a
paired result could show it and — if ticked — silently 1-D-"correct" its
spectral `dist` as if it were spatial depth; drift's z-row/gate is keyed on
real `z` alone now, never `dist`, which can't happen once the fields are
genuinely independent. **`pairCore()` itself throws** (not just the
interactive wrapper — every caller, headless included, gets the same
protection) if the input already has real 3D `z`, OR already has a `dist`
field (i.e. is already-paired output); the second guard is new alongside
the split — with `z` no longer touched by pairing, re-pairing an
already-paired result can no longer be caught as a side effect of the
z-guard the way it used to be. `runSSmlmPair()`/`unpairSSmlm()` swap
`lastResult.locs` for the paired/original set. Three
module-level variables track pairing state: `sSmlmOriginalLocs` is the TRUE
raw/unpaired backup, captured once on the first successful Pair (the same
pattern the raw-panel crop tool uses for `originalStack`) — it is also the
*authoritative pairing input*: Preview/Pair always compute from
`sSmlmOriginalLocs || lastResult.locs`, never from `lastResult.locs`
directly, since that may currently BE the already-paired subset (pairing
or previewing against an already-paired set would search for 1st-order
companions among points that no longer have any).
`sSmlmPairedLocs` is the most recent successful Pair result, replaced on
every re-Pair without touching `sSmlmOriginalLocs`. `sSmlmShowingRaw`
tracks which of the two is currently assigned to `lastResult.locs`. The
**table** module's `locTableData()` shows `dist` and `z` as independent,
optional columns (present whenever any loc has a finite value), not one
aliasing/relabelling the other. **Pair & plot sSMLM** also turns on `zcolor`
and sets `zmin`/`zmax` to the *configured* `sSmlmDistMin`/`sSmlmDistMax`
(not `rerender()`'s usual 1st–99th-percentile auto-fit) — every accepted
pair's distance is already within that window by construction, so it's the
natural colour-scale range, and it re-syncs on every Pair (e.g. after
narrowing the window post-calibration-fix).

The button itself (labelled **Pair & plot sSMLM**, renamed to make clear it
does both) is split internally into a pure(ish) pairing step, `pairSSmlm(cfg,
myEpoch)` — runs `pairCore()` and applies the result to
`sSmlmOriginalLocs`/`sSmlmPairedLocs`/`lastResult.locs`, nothing else — and
the interactive wrapper `runSSmlmPair()`, which calls it then does the
"plot" half described above (z-range, LUT switch, rerender). Likewise
**Preview pairs** splits into `previewSSmlmPairsCore()` (the candidate scan
+ automatic distance/angle fit) and the wrapper `previewSSmlmPairs()` (which
additionally shows the histogram). This split exists so the **smFRET**
module's own **Pair DD + DA** button ([§2](#smfret)) can preview-and-pair
the sites of interest *silently* — no raw/SR panel view switch, no LUT/
z-range/rerender — reusing exactly these two DOM-light halves rather than a
separate implementation.
`syncSSmlmZRangeFromDist()` keeps this live even *without* re-pairing: a
`change` listener on `sSmlmDistMin`/`sSmlmDistMax` re-applies the same
`zmin`/`zmax` assignment and calls `rerender(true)` whenever those fields
change while the paired ("spectral") view is showing — a no-op before the
first Pair, and while the "standard" (raw) view is toggled on, since
neither has a colour scale to update. A "Show spectral"/"Show standard"
button inline in the reconstruction panel title (`sSmlmColorBtn`, same
pattern as the raw panel's FTM toggle) genuinely swaps which loc set is
drawn — `lastResult.locs = sSmlmShowingRaw ? sSmlmOriginalLocs :
sSmlmPairedLocs`, plus `zcolor` set to match — not just the colour flag;
"Show standard" shows the literal unpaired reconstruction (the same data
Unpair would restore), without discarding the pairing the way Unpair does,
so toggling back to "Show spectral" is instant. The Colour map switches
too, the same `sSmlmPrevLut` stash/restore **Pair & plot sSMLM**/**Unpair** already use:
switching to "Show spectral" stashes whatever Colour map Standard was
using and sets it to `hsvBlue`; switching back to "Show standard" restores
it — without this, the unpaired (standard) reconstruction, which has no
colourable field at all, rendered through `hsvBlue` as a confusing
blue-dominant density map instead of a plain one. Paired locs are already
`lastResult.locs` while shown, so the top-level **View data/filtering**
button works on them directly — no separate table for sSMLM. **Headless**
(v0.11.1): `config.sSmlmPair` runs pairing right after Localize, before
drift/NeNA/FRC; `config.sSmlmPreview` (v0.12.1-dev) runs Preview pairs' own
wide diagnostic scan independently of it — see §8 for both.

### Time traces and FRET (`smFRET`) {#smfret}

Single-molecule FRET (donor/acceptor pair analysis) — **experimental**,
still v1 in scope (no E_raw/S_raw computation yet, see the end of this
section), but the actual pairing/read-out workflow — sites of interest
(SOI) detection, donor/acceptor pairing, ALEX-aware time traces, and a
cross-channel verification step — is now a complete, real pipeline,
extensively verified against real prism/polychroic ALEX data. First
sketched in `docs/REFACTOR_PLAN.md` ("Determine positions of interest = the
existing 'Fix bead x,y' pattern"). Not squeezed into the sSMLM or 3D
calibration modules — a genuinely different optical setup from sSMLM's own
diffraction-grating 0th/1st-order pairs (real data motivating this: a prism
+ polychroic beam-splitter splitting the emission spectrum, giving a pair
that is NOT a 0th/1st order in sSMLM's sense) and a different purpose from
3D calibration's own bead-position fixing — even though **Localize SOI**
reuses the exact same underlying mechanism, and pairing itself reuses
**Pairing of localisations**' own directional distance+bearing-angle
matching directly (see below).

**Analyse FRET** (`smfretFretEnabled`, default checked, right below **Average of frames**) makes explicit that this module is also a plain time-traces
tool, not only a FRET one — requested after noticing that analysing time
traces without ever pairing a FRET pair was "somewhat hidden" behind a
module named only for FRET. Unticking it disables/greys out **Pair DD + DA**
(the one control that only makes sense once a real donor/acceptor pair is
actually wanted); every other control — **Localize SOI**, **Get (FRET)
data**, **Plot/Save traces** — stays fully usable regardless, since
none of them require a pairing to produce something meaningful. With
**Alternating-laser excitation** on and **Analyse FRET** off (no pairing),
**Get traces** still
plots real **DD** and **AA** (AA falls back to sampling at the site's own
position — see that control's own paragraph below) — there is simply no
donor→acceptor distance/bearing to derive an **E**/**S** value from, so the
**E(S) histogram** stays unavailable, exactly as it already is for any
other unpaired result. The three trace buttons carry a "(FRET)" in
brackets specifically to flag that pairing is optional, not a
prerequisite, without a more disruptive rename.

**Localize SOI** (`locateSmfretSOI()`, wrapping the pure `smfretSOICore()`)
averages the first **Average # of frames** frames (from frame 1, or —
with **Alternating-laser excitation** checked — only the donor- or only
the acceptor-excitation half, see below) of the loaded movie into one
stable composite via `averageFrames()`/`averageFramesByParity()`, runs
`detectSpots()` once on that composite, and fits each detected maximum via
`gaussianFitElliptical()` — byte-for-byte the same "average, then detect
once" approach `locateBeadsForCalib()` (3D calibration module) already
implements, not a reimplementation. `smfretSOICore()` is the pure,
DOM-free half — reused not just by the headless API but by **Link
channels** below, which calls it fresh, on demand, against the acceptor
channel specifically. The FIRST run is a manual button click; once an SOI
composite is showing, changing **Average # of frames** or any detection/fit
setting that would affect it (Threshold, σ_PSF, Window radius, detection
filter/its own threshold field, Exact ±3σ box) re-runs it automatically —
the same "always reflects the current settings" convention
`locateBeadsForCalib()`'s own listeners use, gated on `smfretSOI!==null`.
Real SOI signals are commonly faint, so this live feedback matters in
practice — finding them at all often needs the threshold hand-tuned down
from whatever a bright, well-separated dataset's default would suggest.
Results land in `smfretSOI` (`{x,y,sx,sy,sigma,photons,bg,bgstd,frame:0}`
per site — the fitter's own full output, not just position) and are shown
the same way a bead composite is: the composite image fills the
reconstruction (right) panel as `srFull`, with `srSpots`/`srLocs` driving
the ROI-box/fit-crosshair overlay (`drawSpotOverlays()`, MODULE: render) —
a reference view, not a real per-localization reconstruction
(`setSrRecon(false)`). Each site's 1-based index is drawn next to its ROI
box, same visual style as the **single particle tracking** module's own
track numbers (dark backing box, white text, size scaling with zoom) —
this numbering appears only on the SOI composite, not on 3D calibration's
own bead composite even though both share the same `drawSpotOverlays()`
call. Once a **Pair DD + DA** (or **Pairing of localisations**' own
**Preview pairs**/**Pair & plot sSMLM**) has actually committed a pairing,
every SOI entry that became part of a pair has its own ROI box/crosshair
recoloured dark orange instead — see the **Pairing** paragraph below for
the marking mechanism (`markSmfretSoiPairedKeys()`), which colours rather
than filters, so an unpaired site's box never simply vanishes.

Every successful run — the first click, or a later auto-rerun — also
writes `smfretSOI` into `lastResult` (`{locs:smfretSOI, w, h, px, mag,
det:null, fromSmfretSOI:true}`, the same minimal shape a loaded CSV uses
for locs with no real per-frame Run behind them), enabling **View
data/filtering**, **Save data**, and — the actual point — **Pairing
of localisations**' own **Preview pairs**/**Pair & plot sSMLM** (or the
**Pair DD + DA** shortcut below, which drives exactly those two
functions): sSMLM's directional distance+bearing-angle matching (built for
a diffraction grating's 0th/1st order) works just as well for a
dual-view/polychroic-split donor/acceptor pair, which is
translation-dominated the same way — no separate pairing implementation
needed. Every SOI site shares the SAME `frame:0` (an arbitrary constant,
not a real per-frame index) specifically so `sSmlmCandidates()`'s own
per-frame grouping treats the WHOLE SOI set as one pool, comparing every
candidate against every other one — correct for a position set with no
real temporal structure of its own. This replaces whatever `lastResult`
held before (a real Localize run, a loaded CSV, or an earlier SOI pass)
with no confirmation prompt, same convention `run()`'s own pre-Localize
reset uses — but it does warn (naming what's being cleared) the first time
it overwrites a REAL prior result, not on every routine auto-rerun
re-clearing its own previous SOI pass. Unchecking **Fix sites of interest
(SOI)** (below) discards this `lastResult` (and any pairing built from it)
the same way it discards the sites themselves — but loading a *different*
movie does NOT: only `smfretSOI` itself (positions genuinely scoped to the
OLD stack's own pixels) is cleared on a fresh load, the checkbox's own
state is left alone, since a plain load has no consequence for it until
**Localize SOI** actually runs again.
The panel's own zoom/pan is only reset on an actual frame-size change —
each auto-rerun keeps whatever view a user already zoomed/panned to,
the same "keep zoom while scrubbing" behaviour the raw (left) panel's
own live preview already has, so hand-tuning a threshold while zoomed
in on one faint candidate doesn't keep snapping back out to the full
field of view.
**Average # of frames** is clamped to the loaded movie's own frame count at
use (`Math.min(stack.n,...)`), the same convention `calFirst`/`calLast`
already use, rather than a dynamic HTML `max` attribute.

**Fix sites of interest (SOI)** (`smfretFixSOI`, default checked) is a
STATUS flag, not an independent on/off switch — every successful
`locateSmfretSOI()` run (explicit click or an auto-rerun above) checks it,
marking the current positions as the fixed reference **Get traces**
below will fit. Checking it by hand does nothing on its own (there's no
way to tell "just auto-checked" from "user clicked it", and the only state
worth reacting to is losing the positions, not gaining them); unchecking
it discards `smfretSOI` and any `smfretTraces` already built from it,
restores the reconstruction panel's general overview, and hides the site
scrubber (see below) in favour of the ordinary Frame one — the same
"uncheck to discard and restore the general view" convention 3D
calibration's own **Fix bead x,y** checkbox already uses, just without
that checkbox's own check-to-trigger direction. It also discards
`lastResult` itself (and any pairing built from it, above) whenever
`lastResult` is still the SOI result this module wrote — never a real
Localize/CSV-loaded result that happened to still be current, which SOI
already claimed the moment it first ran.

**Get traces** (`getSmfretTimeTraces()`) extracts every `smfretSOI`
site's intensity — using its known x,y only to pick which window to look
at, never re-detected by scanning the whole frame — in EVERY frame of the
loaded movie, by one of two methods selected by **Aperture photometry (no
fit)** (`smfretApertureMode`, default unchecked):

Unchecked (default): the standard 2D spherical Gauss MLE fitter,
`gaussianMLEspheric()` (MODULE: fit — the same fitter an ordinary Localize
run uses), **seeded** at the site's own rounded position but with x,y left
**free** to fit, not held fixed. An earlier version held x,y fixed
(`gaussianFitEllipticalFixedXY()`, still used unmodified by 3D calibration's
own **Fix bead x,y** mode) — changed on reported feedback: fixing position
only makes sense for calibration's own bright, well-isolated beads, where
the position is already known precisely; a faint smFRET candidate has no
such guarantee, since **Localize SOI**'s own position is only a
composite-image estimate, and on a frame where the molecule is genuinely OFF
there is no real PSF there to fit no matter where x,y starts. Seeding (not
fixing) x,y lets the fitter's own accept/reject logic do the right thing:
it rejects a fit that doesn't converge, collapses onto pure background,
converges to an implausibly narrow OR implausibly wide σ, or drifts too far
from its seed — precisely "no real molecule in this frame's window" —
instead of forcing a shape onto flat noise the way the fixed-position
least-squares fit did (diagnosed against real data: isolated single-frame
spikes with no corresponding brightness in the raw pixels at all). A REJECTED
fit reports **zero** intensity at that frame — a real, physically meaningful
judgement that no molecule was on, not missing data. Only a site too close to
a given frame's own edge (no window to even attempt a fit on) leaves a genuine
gap (`NaN`) rather than aborting the whole trace.

Checked: `apertureIntensity()` uses a published, previously-validated method
(pSMLM-3D's own Supplementary Information §S11, itself adapting Preus,
Hildebrandt & Birkedal 2016 — see [§9](#9-references-further-reading)) rather
than an ad-hoc box sum: a CIRCULAR signal disk (distance from the site's
rounded position ≤ `r=(win-1)/2`, the same half-width the fit would use) is
summed directly, and a separate, non-overlapping annulus just outside it
(`r` to `r+2.5` px) estimates the background via its 56th percentile (not a
mean or median). No iterative fit at all, so it always succeeds once a site
is far enough from the edge — there's no convergence to fail — at the cost of
not reporting a per-frame width. Recommended if a trace from the default
method still shows an implausible spike.

Both methods report properly gain/camoffset-corrected true photon units.
Many sites × many frames — most of
which won't contain a real localization for a given faint site, since
extraction still runs there regardless — can take a while, so this
reports real progress on the shared progress bar rather than leaving it
static for the whole run, the same convention **Track**/**Pair & plot
sSMLM**/**Correct drift**/**Calibrate** already use. Results land in `smfretTraces`
(`{x,y,photonsDD,photonsAA,photonsDA}` per site, each a `Float64Array(stack.n)`
or `null` when that channel doesn't apply — `photonsDD` is always present)
and replace the raw (left)
panel's live frame display with a plot of one site's own intensity-vs-frame
curve (`drawSmfretTrace()`) — the same "left panel doubles as a plot
surface" pattern drift/NeNA/FRC already use (`rawFull=null`,
`setRawPlot(true)`), using the whole panel (not letterboxed): while the
trace is shown the panel is at least 480 px tall, and square instead of a
tall frame's shape; a raw frame restores the frame's shape. The
y-axis uses the same matplotlib-style offset notation (`axisScale()`) the
PCFO plot already relies on for its own large-value axis — full 5-6 digit
tick labels otherwise visually collide with the rotated "intensity" axis
title. Every extraction path (fits and aperture photometry) reports
`(raw − Camera offset) × Gain`, so the axis reads **intensity (photons)**
once a gain is set, and **intensity (ADU)** with the uncalibrated gain 1; ticks instead show small 1-2 digit numbers plus a single
`×10ⁿ` multiplier drawn once near the axis, at the same font size as the
tick labels/axis titles themselves. The x-axis is **time (s)**, computed
from **Frame time (s)** (`frametime`, starting from 0), not a raw frame
number — hovering the plot shows both the time and the underlying frame
index. While a
trace is showing, the raw panel's own Frame scrubber (`#scrubRow`) is
replaced by a dedicated **site** scrubber (`#smfretTraceScrubRow`) — mouse
wheel over its slider, or dragging the slider itself, steps through SITES
instead of frames, the same "another feature owns the raw panel" pattern
`liveStreamOwnsRawPanel()` already established for its own scrubber
(`smfretOwnsRawPanel()`, checked by the shared `scrubByWheel` routing). A
**"Show raw frame"/"Show time trace"** toggle next to the panel title
switches back and forth between the trace plot and the live raw frame (with
its own ordinary Frame scrubber) without discarding the computed traces —
useful for checking a trace against the actual frame it came from; switching
back to the trace returns to whichever site was showing before.

Before any pairing exists, only **DD** (at the SOI's own position) can be
sampled at all — there's no independently known acceptor position yet.
Once a site IS paired (**Pair DD + DA** below, or **Pairing of localisations**' own **Preview pairs**/**Pair & plot sSMLM**), its real acceptor
position is already known from the pairing itself, so **DD** splits into
**DD** (at the donor position) and **DA** (at the paired acceptor
position, both read during donor-excitation frames — DA needs no ALEX at
all, a continuous single-laser setup still has every frame count as donor
excitation); with ALEX also on, **AA** is read at that SAME acceptor
position too, during direct-acceptor-excitation frames — the physically
correct channel/timing for direct acceptor excitation. `showAA`
(`getSmfretTimeTraces()`'s own gate on whether `photonsAA` is even
computed) is simply `alex && paired` — DA is unconditionally the leading
position for AA; there is currently no independent-AA-localization or
unpaired-own-position fallback (dropped, simplified, v0.12.1-dev — "DA is
the leading position for time traces to obtain time traces in the AA
channel").

The Time trace plot inserts small **ROI** thumbnails (DD/DA/AA, only the
ones that exist for the current site) in the same canvas: in a column to
the right of the plots when the panel is wide (width ≥ 1.25 × height; up to
96 px each), otherwise in a strip below the E/S plot's x-axis — a contrast-stretched
crop of the real camera pixels around each channel's own extraction
position, one FIXED representative frame per channel (the first
donor-excitation frame for DD/DA, the first acceptor-excitation frame for
AA), not scrubbed with the main Frame slider. Each crop carries a magenta
crosshair at the EXACT fitted sub-pixel position used for that channel's
own extraction (not just the crop's rough centre), so a quick look answers
both "does this sit on a real molecule" and "did the fit actually land
where it should." Drawn directly onto the real raw-panel canvas (never
through the SVG-recording redirection **Save plot/image** uses for the
seven genuinely vector-shaped plots — a raster crop has no meaningful
vector form, same reasoning the raw frame/reconstruction are already
excluded from SVG export for) by an async, fire-and-forget
`drawSmfretRoiThumbnails()`, called at the end of every `drawSmfretTrace()`;
it guards against a scrub-away or a mode switch happening while its own
frame fetches are still in flight, so a slow fetch can't paint stale
insets over whatever the panel has moved on to. Update automatically when
scrubbing between sites.

Below the DD/DA/AA plot (and above the ROI thumbnail strip), a second
stacked plot shares the SAME time x-axis and shows the CURRENTLY SELECTED
site's own **E** (orange) and, once ALEX and AA data are both present,
**S** (teal) as a function of time, fixed to the conventional [0,1] range
— the per-site, time-resolved complement to the pooled, population-level
**E(S) histogram** below. Per-sample E/S use the same rule
`smfretPoolE()`/`smfretPoolES()` use for the pooled histogram
(`smfretDexValid()`): with a fit, DD and DA must each be > 0 (a
rejected-fit 0 on one channel would otherwise force E to exactly 0 or 1);
with aperture photometry and **Set negative intensities to zero**
unticked, every frame is a measurement, so only DD + DA > 0 is required,
E and S may leave [0,1] with the noise, and plot B shows −0.5…1.5 (the
histograms count, but don't draw, samples outside their range) — no gaps
from a slightly negative channel. There is no burst-selection threshold — this is a diagnostic trace of one
site, not a burst-selected population. Before a pairing exists (no DA), it
shows a placeholder message instead of an empty plot.

**Headless**: `config.smfretLocateSOI` (v0.12.1-dev) runs the same
`smfretSOICore()` the interactive button calls — see [§8](#8-headless-api-window-websmlm)
for the full config/result shape. **Get traces** has no headless
equivalent yet.

**Alternating laser excitation (ALEX)** — step one of the "ALEX frame-role
bookkeeping" prerequisite `docs/REFACTOR_PLAN.md`'s own smFRET/ALEX sketch
calls out as needed before any DD/DA/AA/AD sorting can happen: just which
frames get direct donor- vs. direct acceptor-excitation, nothing more yet. **Alternating
laser excitation?** (default unchecked) reveals **First frame** — **Donor exc.**
or **Acceptor exc.** (direct excitation of the donor or the acceptor), i.e. which physical laser
the loaded movie's own first frame corresponds to. It affects TWO views in
the reconstruction panel, which share one toggle/state since they're
mutually-exclusive views of the same parity-restricted averaging: the
**Data projection** shown before any Localize/Calibration result exists
(`showStackProjection()`), and smFRET's own **SOI composite** once
**Localize SOI** has run (`locateSmfretSOI()`). Checked, the panel title
gains a toggle button (labelled with whichever state clicking it switches
TO — **Donor dir. exc.**/**Acceptor dir. exc.** for Data projection,
**DD+DA**/**AA** for the SOI composite) that averages only the even- or
only the odd-indexed frames (`averageFramesByParity()`, MODULE: in/out — a
parity-strict sibling of `averageFrames()`, which can't be reused directly
since its own evenly-spaced subsampling doesn't respect frame parity)
instead of the whole stack, so the two excitation channels can be
inspected — or, for the SOI composite, localized — separately. Checking
**Alternating-laser excitation** after a composite already exists
recomputes it automatically, rather than leaving it stale until some other
setting happens to trigger a refresh. Whenever either composite is showing,
a **Contrast** slider also appears next to the panel title, at the same
fixed `[black,white]` stretch the raw panel's own Contrast control uses —
useful since a real composite's own intensity range is rarely known in
advance. The raw (left) panel and every other analysis path (a real
Localize run, Get traces's own extraction, …) are untouched — this
family of controls only ever affects which frames get averaged into a
preview/detection composite, not per-localization channel sorting.

Toggling the SOI-composite channel view alone (**DD+DA**/**AA**) never
discards an already-committed pairing — `locateSmfretSOI()` takes a `preservePairing` flag,
set only from this toggle's own call site, that bails out right after
refreshing the composite/overlay but BEFORE resetting any pairing state;
re-detecting the SAME channel on the SAME frames with the SAME settings is
deterministic, so the existing dark-orange marking still matches the fresh
composite by value with no extra work. Toggling back and forth is
therefore a free, non-destructive way to compare the two channels without
losing anything already computed — a real, explicit **Localize SOI**
click is the only thing that genuinely starts over.

**Pairing a donor candidate to its acceptor partner** reuses **Pairing
of localisations**' own directional distance+bearing-angle matching
directly — `pairCore()`'s translation-dominated dual-view/polychroic case
is exactly the same math as sSMLM's own diffraction-grating case, just a
different physical origin for the offset — with zero pairing-specific code
of its own. **Pair DD + DA** (`getSmfretPairingFromDonor()`) is a
smFRET-side shortcut over that module's **Preview pairs** +
**Pair & plot sSMLM**, run directly against the current sites of interest:
it fits the distance/angle window (the SAME auto-fit **Preview pairs**
itself runs — see **Pairing of localisations** above), redraws the raw
(left) panel with the resulting Distances/Angles histogram, and commits
the pairing (writing each site's paired acceptor position/distance into
`lastResult.locs`) — but skips that module's own RECONSTRUCTION-panel side
effects entirely (no colour-map switch, no z-range change, no re-render),
so it never disturbs whichever composite or time trace the reconstruction
(right) panel currently shows. With ALEX ticked, it always pairs the
**direct donor excitation** channel's own sites, refusing with a log
message if the sites of interest were found on the acceptor-excitation
composite instead; the same holds for **Channels**. The window it pairs with is always read AFTER its own
internal fit has actually run, not before — an earlier version captured it
first, so a first click always paired against a stale/default window and a
second click (now benefiting from the first click's own fit) produced far
more pairs; fixed by reordering, verified against the real reference
dataset. If the SOI composite is still showing when pairing succeeds,
every site that became the ACCEPTOR (DA) side of a pair has its own ROI
box/crosshair recoloured dark orange (`markSmfretSoiPairedKeys()`, shared
by this button and the live re-pair below so both colour the overlay
identically) — the matching donor (DD) site is left in
its usual colour, since orange marks "this is the acceptor half of a
confirmed pair," not "this site paired at all." Every site stays visible
regardless, so it's easy to see how many (and which) actually paired,
rather than the unpaired majority disappearing. This method's own pairs
always draw orange, never the gold channel matching uses for an
AA-sourced match (below) — every acceptor position here comes from the
SAME donor-excitation composite that's on screen, so there's no
cross-image ambiguity to flag. Once it succeeds, **Get
time traces** above
automatically reads the resulting paired positions and splits DD into
DD/DA, exactly as if **Pair & plot sSMLM** had been clicked in the other
module.

**Position donor** (`smfretDonorAngle`, shown while **Pairing method** is
**Dist. + angle**, with or without ALEX) answers what the
doubled-bearing pairing data can't answer on its own: which of the two
candidate bearings — always exactly 180° apart — points from donor toward
acceptor (role assignment in `pairCore()` is directional, see **Pairing of
localisations** above). Greyed out until an angle fit has run (**Preview
pairs** or **Pair DD + DA**) and again when the pairs are dropped; its two
options are frozen at that fit (`refreshSmfretDonorAngleOptions()`).
Picking one (`applySmfretDonorAngle()`) sets **Primary angle** in that
module, pairs again (including the PSF widths per channel, which swap with
the roles) and measures existing time traces again. To find the right
direction, use the geometry of the setup, or single traces: acceptor
bleaching makes the donor brighter, donor bleaching darkens both. With ALEX,
compare the AA signal of the two.

**Simplified, v0.12.1-dev** ("let's simplify... Drop 'Link DD/DA/AA'
entirely... DA is the leading position for time traces to obtain time
traces in the AA channel. drop for now all other options.") — an earlier
round's independent-AA-confirmation step (**Link DD/DA/AA**, plus the
**Filter SOIs** setting that gated it) is gone: Get traces now always
samples AA at the DA-established acceptor position directly once paired,
with no separate verification pass and no unpaired-own-position guess. A
future, more general re-introduction of independent AA confirmation is a
plausible follow-up, not attempted this round.

Genuinely still open (see `docs/REFACTOR_PLAN.md` for the full sketch): the
FULL accurate-FRET correction step on top of the raw E/S values already
computed and exported (leakage/crosstalk, direct excitation, γ-factor —
raw, uncorrected E/S are already shown in the **E(S) histogram** and saved
by **Save traces**, this is only the correction layer on top);
per-localization ALEX frame-role tagging on a GENERAL, non-smFRET-SOI
localization set (today's DD/DA/AA splitting only applies to `smfretSOI`
sites via **Get traces**); a genuine period/pattern control for
>2-frame ALEX cycles (today's is a fixed 1st-frame + period-2 alternation
only); a "Donor vs acceptor" control exposing `pairCore()`'s own
directional 0th/1st-order role classification under smFRET's own
donor/acceptor terminology for the **Dist. + angle** pairing
method (**Channels** already has its own separate **Position
donor?** disambiguation); and a headless/NDJSON equivalent for **Get FRET
data** itself (`config.smfretLocateSOI` alone doesn't cover it).
The core donor/acceptor pairing pipeline described above, by contrast, is
no longer a mechanical-only proof of concept — it has been run and
verified end to end against real prism/polychroic and dual-view ALEX
acquisition data throughout its development.

### Single-particle tracking (`spt`) {#spt}

Links per-frame
localizations into trajectories and computes a per-track diffusion
coefficient. A trackpy-**inspired** variant (same `search_range`/`memory`
terminology and linking philosophy as the Python `trackpy` package), not a
literal port of its source — there's no way to call real Python trackpy
from a static HTML page. Ported from the user's own `sptPALM-Python`
pipeline (L. lactis sptPALM, Martens et al., *Nat. Commun.* 10, 3552,
2019): `tracking_sptPALM.py`'s `tp.link_df(search_range=…, memory=…)`
call, and `diff_coeffs_from_tracks_fast.py`'s `diff_coeffs_per_track()`
for D. Each frame's track↔candidate bipartite graph (edges within
**SPT search range**, gated by **SPT memory** for gap-bridging) is split
into small connected clusters ("subnetworks" — trackpy's own term) and
each solved via the Hungarian/Kuhn–Munkres algorithm for the assignment
with the smallest sum of squared displacements, in which a track that is
left without a link counts as search range² (Crocker & Grier, *J. Colloid
Interface Sci.* 179, 298, 1996; trackpy uses the same rule, and on
simulated diffusion both make the same links). This keeps crossing
trajectories from swapping identity in the common case, and a particle
that appears or disappears next to others from pulling their links onto
the wrong neighbours. Solving is exact for clusters of up to 120
localizations; a pathologically dense frame falls back to a faster
nearest-neighbor assignment instead (logged once), a real, documented
scope limit real single-molecule SPT data isn't expected to hit. Every
localization gets a `track_id` (even length-1 tracks); track-length
filtering happens only at the diffusion-coefficient step. **Track** is
idempotent and safe to re-run any time — it only sets/overwrites
`track_id`/`D_coeff`, never drops or replaces rows, so there's no
original-vs-tracked state to manage the way sSMLM's Pair/Unpair needs.
One D (µm²/s) is computed per track with at least **SPT min track
length** localizations, from the gap-corrected mean of ALL of that
track's own single-frame squared displacements — an average, not a
linear MSD-vs-lag-time fit, as in the reference pipeline's own
`diff_coeffs_per_track()` — corrected for **SPT localization
error**: D = MSD/(4·frame time) − e·error²/frame time. Here e is 1 for a
track without gaps. With **Memory** a step over a gap is divided by the
number of frames it spans, and with it the localization error it contains,
so e is the mean of 1/(frames per step) over the track's steps; without it,
an immobile molecule with gaps would get a negative D. Unlike the reference
pipeline there is no max-track-length truncation: an earlier webSMLM
version capped each track's MSD to its first N localizations for equal
per-track weighting in a length-resolved histogram, but that view isn't
built (yet), so every qualifying track's MSD now uses all of its own
steps. A near-immobile or very-short track can compute a non-positive D
(a real artifact of the localization-error correction, not a bug) —
**Track** excludes these from the plotted histogram (logging the excluded
count) rather than clamping them into one bin, which would pool unrelated
tracks into a fake spike. **Track** immediately plots a histogram of D
(on a log axis in µm²/s — D commonly spans orders of magnitude between
bound/slow and free/fast populations, matching the reference pipeline's
own logarithmic default) in the raw panel, reusing the table module's own
`computeHist()`/`drawHistogram()`; **Show histograms** redraws it later
without re-tracking (merges what used to be two separate buttons — see the
paragraph after the next one for the toggle that replaced the second one).
**D plot min/max** (µm²/s, defaults 0.004–10 from the
reference pipeline's own histogram range) constrain the D histogram's
own display window only — tracks outside it are excluded from the plot
the same way non-positive D is, but the logged mean/median D always cover
every qualifying track. Editing **Frame time** (the pinned sidebar field
next to **Pixel size (nm)**, not inside this section — see [§1](#sidebar-pxnm-frametime))
or **Localization error** after **Track** has run rescales every already-computed D (D is exactly
linear in 1/frame time once the underlying per-track MSD is fixed), and so does **Pixel size (nm)**
(D goes with its square; not for a CSV, whose positions are in nm). **Search range** was then applied
at the old pixel size, so the log asks for a new **Track**. All of this happens —
including the D shown in the table/CSV, table filters on it and the D histogram if it's
currently open — without needing to click **Track** again; only
**Search range**/**Memory**/**Min track length** actually change which
tracks or steps exist, so only those still require a fresh **Track**.
A toggle button next to the raw panel's own title — labelled **Diffusion**
or **Track length** (whichever the click would switch TO) — swaps between
the D histogram above and the track-length one: it plots the distribution
of every linked track's length (regardless of whether it met **SPT min
track length**) with a log-scaled count axis — track counts fall off
steeply with length, so a linear axis would flatten the useful range into
a sliver. There is one bar per length (several lengths per bar when the
longest track has more than about 75 localizations), and a length that occurs
once still has a small bar — overlaid with an exponential decay fit (a photobleaching-limited
survival model, count ~ e<sup>−L/τ</sup>) whose lifetime τ is logged and
shown on the plot in both localizations and seconds (via **Frame time** —
an approximation once **Memory** &gt; 0, since a bridged gap still counts
as one "loc" of length despite spanning more than one frame). **Show
histograms** opens on the D view by default; if a fresh **Track** run has
no track meeting **Min track length** for a D estimate, it opens on the
track-length view instead. A vertical marker shows the
CURRENT **Min track length** threshold and moves live as that field is
edited, without needing a fresh **Track** click — the underlying bars don't
move (every linked track is plotted regardless of whether it qualifies),
only the marker does. Use this histogram to judge whether **SPT min track
length** is set sensibly for a given dataset.
`track_id`/`D_coeff` become independent,
optional table/CSV columns (§5/§6) the same way sSMLM's `dist`/`sigma1st`
do, so the existing filter grammar works on tracking data for free.
Headless exposure ([§8](#8-headless-api-window-websmlm)'s
`config.sptTrack`, shipped alongside the rest of v0.11.2) runs **Track**
after drift/NeNA/FRC, not before, since a per-track D benefits from
drift-corrected coordinates and tracking never drops rows the way
sSMLM's pairing does. **Show tracks** (v0.11.7) plots a subset of tracks
directly on the **SMLM reconstruction** — a thin polyline per track, a small
filled circle marking its own start point (diameter = 2× the line
thickness, same colour as the line), and its `track_id` in white on a
semi-transparent backing box for legibility, growing larger the further you
zoom in. Magenta by default. Click a track (anywhere along its own line) to
select it — it highlights magenta in colour-by-D mode, or the same green
the raw panel's own ROI boxes use otherwise. Only tracks meeting **Min
track length** are eligible (blocking the shortest tracks relieves most of
the plotting burden on a dense dataset on its own); **Show tracks (%)**
(default 10%) then samples a further, fixed percentage of the remainder —
deterministically, via a fixed-seed PRNG draw per `track_id` (not derived
from the data), so the same dataset always shows the same track
identities at a given percentage: raising the percentage only reveals
MORE tracks rather than reshuffling which ones were already shown, and
raising **Min track length** only ever removes tracks. Line
thickness tracks the reconstruction's own effective resolution rather
than a fixed screen size — one reconstruction pixel's on-screen width at
the current zoom (`"Pixel size (nm)"/"Magnification"` nm, physically),
so tracks read thin zoomed out and more visible zoomed in, capped at 6px
(with smooth rounded turns) so zooming in a long way to inspect one
track doesn't grow it into an oversized,
spiky shape. **Colour tracks/graphs by mean D** (checked by default)
colours the tracks, the bars of the D histogram and the dots of the MSD plot by
the D of the track, with **Colour map (tracking)** (default **Fire (hot)**) on a log
scale over **D plot min/max** (the axis of the D histogram; a D outside the
range, or ≤ 0, takes the colour of the nearest end) — a track with no qualifying D estimate draws a neutral grey, and
a colour-scale legend (centred along the panel's right edge) appears while
it's checked. Turning the overlay on also
switches the reconstruction's own colour map to **Grey**, so the tracks'
own colouring isn't visually competing with a coloured density map — the
same convention the reference pipeline's own track-visualisation figure
uses (plain grayscale background, coloured tracks on top). A toggle next
to the **SMLM reconstruction** title (**Show tracks**/**Hide
tracks**) switches the overlay on/off without re-plotting; ported from
the visual design (not the code — this is a from-scratch canvas overlay,
not a matplotlib port) of the user's own `sptPALM-Python` pipeline's
`plot_single_cell_analysis_sptPALM.py` (`plot_tracks_in_cells()`, which
colours tracks by D via matplotlib's `hot` colormap the same way) and
`plot_cells_locs_sptPALM.py` (magenta for in-track localizations).
**Show track data** (v0.11.7) opens a sortable, filterable table of the
per-track summary — see below for the filter grammar. No
length-RESOLVED D histogram (D binned by track length — distinct from the
plain track-length histogram above) yet — see `docs/REFACTOR_PLAN.md`.

### Segmentation - Bacteria (`spt`) {#segmentation}

The sidebar's **(Advanced) Segmentation - Bacteria** section, from top to bottom: **Load source
image** and **Load segm. image**, **Segmentation method** (with **Load model…** as its
last entry), **Remember loaded models** (only once a model is loaded or remembered), the
selected method's own settings (indented; for a model including **Live segmentation
(movies)**), **Invert intensity**, **Min./Max. cell area (px)**,
**Apply segmentation** and **Show image**, and **Segmentation opacity**. **Apply
segmentation to filter tracks** is the first row of **Single-particle tracking**
(default off): ticked, it opens this section and **Track** stays greyed out until a
mask is there. The code lives in MODULE: spt.

**Apply segmentation** (`applySegmentationNow()`) generates a labelled mask with the
selected method and switches the segmentation on: from then on a changed setting
segments again by itself, until new data is loaded. It is greyed out with nothing to
segment. **Watershed** uses the loaded image's pixels,
or the same sampled average **Data projection** shown for a movie (the selected
excitation channel when ALEX is on). **Load source image** and **Load segm. image**
work at any time. Load source image optionally supplies
a separate TIFF/ND2/FITS image for watershed, while the movie
or CSV remains the localization data. A loaded image is shown in the left panel
as **Source image**, in a panel of its shape, until a segmentation or a frame takes the panel. A file of several frames is averaged into its
projection, the same sampled average as the **Data projection** (up to the
Data-projection frame sample cap, all frames, no ALEX parity); that average is shown
in the left panel as **Source image projection**, a red `!!! Caution` line in the
log says so, and it is the source for every further segmentation and per-cell
tracking (it is not a single frame). Some cameras write an outermost row or
column that does not belong to the image; when one differs strongly from its
neighbour, the segmentation leaves it out: it is shown blank (black, or white with
**Invert intensity**), no cell includes it, and a log line names it. The movie itself, and so
Localize, keeps the recorded pixels. Once loaded, that image always takes
priority until the data is rotated or a simulation replaces it (a crop cuts it with the region). Loading
a movie or a localization file afterwards keeps it, with the mask made from it (or an imported
mask), **Apply segmentation** and the cell-area limits, so you can segment first and load the
movie second; one of another pixel size than the new movie is dropped with a `!!!` line. A mask
made from the previous movie (its Data projection, a live frame) is dropped with it, and so is one
made from a cropped source image: the image is kept whole, so click **Apply segmentation** again. It does not
replace the Data projection view or the localization stack. When a movie is
loaded, its width and height must match the source image exactly.
For CSV localizations, no raw stack exists, so the source image supplies the
mask's pixel grid; its coordinates must correspond to the CSV positions.
Loading another dataset or rotating clears both the source image and the
mask; a crop keeps them, cut to the region (*Crop and the segmentation*,
below).

**Seed dynamics (H)** suppresses shallow peaks (larger H tends to merge
cells), **Intensity threshold** excludes dim pixels in the source's original
intensity units, **Peak flooding** controls how far peaks grow toward that
threshold, and **Invert intensity** makes dark cells bright peaks. Each method has its own
**Invert intensity** (Watershed's and the model's); the one of the selected method also flips
the image as shown (Source image, the grey under the cells, Show image, the overlay), so
what you see is what is segmented; the source pixels stay unchanged. Each new
source starts at H = 10% of its pixel range, threshold = its minimum,
flooding = 100%, inversion off. The source pixels are cached, so changing a
control reruns watershed without rereading the movie or source file. A
stack average or inversion changes the input pixels relative to the
single-image ImageJ macro; visible cell contrast is still required.

**Load segm. image**, beside **Load source image**, remains a manual override:
it loads an integer-labelled mask (0 = background, positive integers = cell
numbers) and replaces the generated result. Changing a watershed control
generates a new mask from the selected source. The segmentation view blends
labelled cell colours over that source at the **Segmentation opacity** setting:
0% shows the grayscale source, 100% makes labelled cells opaque, and the
background stays visible at either setting. Replacing or regenerating the mask
clears previous interactive Track results; click **Track** again after the mask
changes. The same slider controls the coloured mask in the SMLM reconstruction.
Hold **Show image** with a pointer or keyboard to see the original source in
both panels, with reconstruction localizations still visible over it. The
same source pixels occupy the same camera coordinates as the mask. Release to
restore the segmentation at the same opacity and zoom. Changing a watershed control keeps
the opacity setting. The grayscale preview spans the source image's own
minimum and maximum pixel values; this display scaling does not change the
watershed input. The slider value is saved with settings. A toggle next to
the raw panel title cycles the left panel through the segmented image, its
source (the loaded source image, e.g. bright field, else the Data projection;
skipped when neither matches the mask) and the cell-area histogram; the
button names the next step. If an imported mask has no matching source image, its opaque mask still
works, but the blend and hold preview require a matching source image.
`segmentedImageData` (id, centre of mass and area in px per cell) drives
that histogram and **Min./Max. cell area (px)** (default 50/∞; inclusive
bounds; blank Max. means no upper limit). One rule serves two things: a cell is
**tracked** only when its area is inside the limits, and a cell is **drawn**
(the Segmented image on the raw panel, the reconstruction overlay **Show
segm.**, the live mask) only when it is inside them too, so what you see is what
**Track** tracks. The counts read "N of M segmented cells kept": both numbers are regions
of the segmentation, M all of them and N those that pass this rule. Cells the segmentation missed are in neither. **Exclude cells at the border** (default on)
belongs to the same rule: a cell with a pixel on the outermost line of the image is cut
off, so its length, area and tracks are biased, and it is neither shown nor tracked; the log says how
many were left out. This also holds after a crop and for a loaded mask. Untick it when cells are
larger than the image. Changing a limit
repaints and recounts at once, without running the network or the watershed
again; press **Track** again to re-track with the new limits. The area
histogram shows the kept cells in the full colour and those left out (outside the limits or at the border) dimmed,
with a legend that counts both, marks Min. and Max. as dashed lines and follows a limit change at once. Its axis ends a
little above (20%) a Max. you entered; before that, a region far larger than the
cells (a watershed's background) is left off the axis. The legend counts what is
left off ("1 larger not shown"). The
default Min. of 50 px hides slivers under 50 px on screen as well as in
tracking. Until you enter a value, Max. cell area follows the largest cell of
each new mask, so no cell starts hidden. A value you enter stays, whatever is
segmented or loaded next; empty the field to let it follow the mask again. If Min. exceeds Max., no
cell is drawn and **Track** reports the invalid range. When Apply is checked but
no mask is ready, **Track** reports the problem and stops; with only a live mask
it says that mask is a display only and points to **Load source image** and
**Load segm. image**. The headless API still uses [§8](#8-headless-api-window-websmlm)'s
`config.segmentationFile` for cell-by-cell tracking.

**Segmentation method** (`segMethod`, default **Watershed**) chooses what makes
the mask from the source image: **Watershed** (above) or a learned model.
**Load model…** (the last entry of **Segmentation method**, `pickSegModelFile()` →
`loadSegModel()`; the menu keeps the previous method) adds a segmentation model file, a `.safetensors` file
written by `tools/segmodel` (Segmentation model file, [contract 1](#segmodel) or [contract 2](#segmodel-contract2)),
to the list and selects it; **Load data** accepts such a file too. Loading a
model never clears the movie, the localizations or any output, and never
segments by itself. At most four models are loaded at once: loading a fifth unloads the least
recently selected one (logged). The bundled model (rod-shaped bacteria, bright
field) is the file in
[`models/segmentation`](https://github.com/HohlbeinLab/webSMLM/tree/main/models/segmentation) of the repository. When
webSMLM is opened from a web address (GitHub Pages or any web server that also serves that folder) a small
**Download `<name>`** button under Load model offers it (`loadBundledSegModel()`). The click first shows a warning: the
download is a network request to the site the page came from (GitHub Pages for the online version), about 4 MB.
The download sends no loaded data. Only if you accept is the file requested, then
loaded and checked exactly like Load model; declining or closing the dialog requests nothing. The Segmentation method list
never starts a download. The model is remembered (below), and the button is gone once it is loaded or remembered. A page
opened from a file on your disk cannot fetch it and shows no button: download the file from the repository and use Load
model, as the tooltip and the "no model selected" message say. If the download fails the log says so
(`!!! … could not download …`) and nothing is loaded.
**Remember loaded models** (`segRememberModels`, on by default, a per-browser
preference, not a PARAMS setting; shown once a model is loaded or remembered) keeps each model loaded with Load model in
this browser's storage (IndexedDB; nothing is uploaded, at most four, the oldest
dropped). After a reload such a model is listed under Segmentation method as
"… (saved)"; choosing it loads and checks the file exactly as Load model does
(`loadSavedSegModel(key)`). Switching it off deletes the remembered models
(`forgetSegModels()`; loaded models stay until the reload); switching it on again
keeps the models loaded now as well. In a private window
or with site data blocked nothing is remembered. What a
model segments is automatic (*What is segmented*, below), and its result is an
ordinary labelled mask once committed: the preview, the
cell-area histogram, **Show image**, **Segmentation opacity**, the
reconstruction overlay, **Min./Max. cell area** and per-cell **Track** all work
as for watershed, and **Load segm. image** still overrides either. While a model
is selected the watershed rows give way to three model rows. **Invert
intensity** (`segModelInvert`, default off) flips the image's intensities
before the network, for images whose cells are brighter, not darker, than their
surroundings, the opposite of the model's training images; it is applied on top
of the model's own setting (a model that already inverts its input is turned
back), it re-runs the network, and it is part of the cached maps' key. A model is
trained on one polarity, so the flip can help or hurt, and the out-of-range
warning (below) may not notice a wrong polarity: judge the mask by eye.
**Foreground threshold** (`segModelFgThreshold`) is the probability above which a pixel
belongs to a cell, **Seed dynamics (distance)** (`segModelHMin`) the seed
dynamics on the model's distance map (larger merges touching cells, smaller
splits them); 0 or blank means the model's own value, shown as the grey
placeholder (for example `0.50`). The cell-size floor `min_area_um2` is part of the model file and
has no control. Changing either of these two rows, or **Pixel size (nm)** within the model's
range, re-runs only this post-processing from the cached network output, in a
background worker (below); the
cache is dropped by new data, a new source image and the model's unloading, and
left unused when the size factor (see below) differs, which runs the network
again. Choosing a model with Apply ticked runs it at once. A network run logs
its command (the three model rows and `selectSegMethod('model:<key>')`; its
`analyze()` form names the model and source files and the movie as `file:`); it
carries no crop or rotation, and no `file:` for a multi-file or simulated movie,
so a headless re-run needs the same files at the same geometry.

A model is trained across a **pixel-size range**, shown in the `Model:` log line and
the option's tooltip. Inside it the image is used at its native resolution and
nothing is logged. Outside it the image is resampled to the nearer bound
(an info line gives the factor and the size used), the mask is mapped back to
the source's own pixels, and a Pixel size more than 4× outside the range is
refused with a `!!!` line (check **Pixel size (nm)**). Pixel size must be a
positive number. Changing Pixel size re-runs a model mask when Apply is ticked,
unless the mask is an imported one. Every network run also scores how far the
image's features lie from the model's training images (a nearest-neighbour
distance over pooled bottleneck features of the model's `window_px` windows;
the median over windows). Above the model's threshold a `!!!` line says the image looks unlike
the training images and the masks may be wrong, and the `Last run:` log line adds
`out of range — see log`. This warning never blocks, changes or hides the
result; a gross Pixel size error outside the range is what it is there to catch,
and a threshold calibrated on synthetic images may also fire on real in-domain
images. A re-run from the cache keeps the flag in the `Last run:` line only.

The segmentation **status lines are written to the log**, not shown in the panel,
each once per change: `Segmenting: <what is segmented>` (the loaded image, the Data
projection, a source image, with the crop's region), `Model: <name>
<version> · <min>–<max> nm/px · <n> M parameters · <key>` when a model is chosen
again after another method (loading one has its own "loaded" line) and, after a run,
`Last run: <n> of <m> segmented cells kept · GPU (<vendor architecture>) | CPU
workers | main thread <ms> ms · cell splitting <ms> ms`, with `· resampled ×<f>`
when the image was resampled (also when **Min. cell area** / **Max. cell area**
changes the count). Type `segModelInfoText()` or `segSourceText()` in the log
terminal to read the current text, with `· computing…` while a run is in flight. The
GPU is named by its WebGPU adapter (vendor and architecture, for example `intel
xe-lpg` or `nvidia lovelace`), so a slow integrated chip is visible at once.
**Cell splitting** is the model's own post-processing: it cuts touching cells
apart from the network's maps: the foreground and distance maps (the log's
"distance-watershed"), or those two and the flow maps for a model whose
post-processing is "flow-tracking"; it is not the **Watershed** method, which is a separate
choice in **Segmentation method**. After a re-run from the cache the network
time is that of the run which made the maps. The network
runs in tiles on the GPU when **Use GPU acceleration** is ticked and the model
passed its load-time GPU self-test, else on a pool of segmentation workers (up
to four, one on a memory-constrained device), else on the main thread with a
`!!!` note that the page may pause. A model whose OOD feature is also a
sigmoid-masked output, or whose output channel is read both with and without a
sigmoid, runs on the CPU (one info line). With **Use GPU acceleration** ticked a
run that still ends up on the CPU says so before it starts, with the reason, in a
`!!!` line: the browser has no WebGPU or found no usable GPU (turn on hardware
acceleration in its settings, or use a current Chrome or Edge), the GPU device was
lost, or the model does not fit the GPU's buffer limits (a failed GPU self-test
and an unsupported graph log their own line). WebGPU offers the page one adapter and
no way to choose another; webSMLM asks for the high-performance one, which on a
laptop with two GPUs is normally the discrete one. A run that is still going
about 0.7 s after it started shows a small **busy panel** at the bottom of the
window ("Segmenting with <model> — GPU (<adapter>) | CPU — <why> · <n>%"); a
faster run shows nothing. A settings file or an autorun
`segMethod` that names a model which is not loaded keeps the current method and
logs `!!! Segmentation method: "<value>" is not available here — kept
"<current>". For a segmentation model, click Load model first.`

**What is segmented is automatic** (there is no source control). The **info
line** under **Segmentation method** says what is being segmented right now, by
this rule. **Watershed** segments a loaded source image, else the Data
projection. A **model** segments a loaded source image (once); else, for
one-frame data, the frame (once: the projection of one frame is the frame);
else, for a movie of several frames, the frame shown, live. A mask segmented
once is committed: the preview, the cell-area histogram, **Show image**,
**Segmentation opacity**, the reconstruction overlay, **Min./Max. cell area** and
per-cell **Track** all use it. The info line reads, for example, `Segmenting: the
loaded image (frame 1 of 1)`, `Segmenting: the frame shown, live (movie of 15
frames)`, `Segmenting: the Data projection (average of 15 frames)` or
`Segmenting: source image <name>`, followed by ` · cropped region x a–b, y c–d`
when the movie is cropped; before **Apply segmentation** it reads `Not segmented
yet — Apply segmentation would segment …`, and before anything is loaded
`Segmenting: nothing loaded yet`. A model on a movie of several frames segments the
frame shown, live, while **Live segmentation (movies)** is ticked (the default), and
the Data projection, once and committed, while it is unticked. To track from a model
on such a movie, untick it, load a source image of the same size (the model segments
it once and its mask is committed) or import a mask with **Load segm. image**. Headless `analyze()` has
no live mode (it names its source explicitly) and ignores `segSourceMode`, a key
that an older settings file, autorun URL or `analyze()` config may still carry:
it is ignored with one info line in all three, and a recalled
`selectSegSource(...)` command only logs that the source is automatic now.

**Live mode** runs while the segmentation is on (**Apply segmentation**), **Live
segmentation (movies)** is ticked, a model is selected, no
source image is loaded and either a movie of more than one frame is loaded or a
live-streaming session is running: the selected model segments the frame shown
while you move the **Frame** slider (in a session, the newest streamed frame as
the chunks arrive, see [Live streaming](#live-streaming)). Loading a source image
or a mask (**Load source image**, **Load segm. image**) ends live mode with one
log line (a loaded source image is then segmented once; a loaded mask stays
committed, and any model control change starts live mode again over it). Starting
live mode clears a committed Watershed or model mask, which belongs to another
method (a loaded mask stays). The live mask is a
display layer on the raw panel, drawn at **Segmentation opacity** over the frame
the slider shows and following zoom and pan; a plot, the Segmented image and the
Run's or calibration's preview frames show none. It is never the mask used for
the reconstruction overlay, the area histogram or per-cell **Track** (**Track**
says so when only a live mask exists), cells are numbered afresh on every frame,
so their colours change between frames, and it follows **Min./Max. cell area**
like every overlay.

Every frame's network output (its maps and out-of-range result) is kept in a
memory cache. Its size limit is the smaller of 512 MiB (64 MiB on a
memory-constrained device) and a quarter of the memory budget left after the
movie and the loaded models; the memory budget is **Total memory budget** when
set, else 80% of the browser's reported heap limit where it reports one, else
no limit. The cache's bytes are in the Mem readout. New data (a load, rotation
or simulation) ends live mode, empties the cache, switches the segmentation off
and drops a loaded source image, as for every segmentation mode; clicking **Apply
segmentation** again starts the rule over on the new movie. A crop empties the
cache too but keeps Apply ticked and restarts live mode on the cropped frames
(below). A frame already cached is shown at once, so scrubbing back to it, or
changing **Foreground threshold**, **Seed dynamics (distance)** or **Use GPU
acceleration**, runs no network again (**Invert intensity** does: the other
polarity's maps are cached under their own key, so flipping back is instant too).
The four frames on each side of the one shown are computed in the background
when the browser is idle. A frame being computed (after the slider has rested
for 80 ms) shows the nearest cached mask, up to 10 frames away, until its own
arrives; the log gets `Live: frame <i>/<n> · <k> of <m>
segmented cells kept · GPU (<adapter>) | CPU workers | main thread <ms> ms · cell splitting
<ms> ms · cached <c> frames (<MB> MB)` at most once every 10 s (never one line per
mask), with `· showing frame <j>'s mask` and `· out of range — see log` when they
apply; `segModelInfoText()` shows the current one, with `· computing…`. A frame's labels
equal those of the one-shot run on the same frame, on the same engine. The
out-of-range check works as for any run: the `Live:` line flags every flagged
frame and the log gets the `!!!` line once. The cell splitting that turns a
frame's maps into labels runs in a background worker, not on the page: on
2048×2048 maps of about 2,300 cells it takes 0.6 to 1.7 s there, while the page's
longest pause stays near 0.1 s (it copies the maps and repaints), against 1.4 to
1.9 s of frozen page when it ran on the main thread (8 to 21 ms at 244×242 px).
A newer request supersedes an older one that is still waiting, and the mask on
screen stays until the new one arrives; with no worker the same code runs on the
main thread. The one-shot **Watershed** runs in the worker too. Both give the
labels of the main-thread functions bit for bit.

**Crop and the segmentation.** Cropping with the raw-panel crop tool, and
deselecting it to restore the full frame, keeps the segmentation on and
the selected method or model, and segments the new region: the network sees only
the cropped pixels (the `Last run:` line shows the smaller time), live segmentation
restarts on the cropped frames, one-frame data gives one committed mask of the
region, and the Watershed takes the cropped Data projection. A loaded **source
image** or imported **mask** of the original movie's size is cut with the same
rectangle and restored in full when you uncrop, so it stays aligned (a second
crop cuts from the full plane, not from the first cut); one of any other size
cannot follow and is dropped with a `!!!` line saying why (load one of the
movie's size, or of the cropped size). The crop button stays usable while a mask
(or the **Show image** hold) is on the panel: it is disabled only while a plot, the PSF
preview or the area histogram owns the panel, or when no movie is loaded, and a mask never
switches the tool off, so with a mask shown you can crop with two corner clicks
and uncrop with one click on the button (with a Localize result it asks first).
Headless: `analyze({cropX0, cropY0,
cropX1, cropY1, …})` cuts a `segmentationSource` or `segmentationFile` of the
uncropped movie's size the same way (a source of the cropped size is used as it
is) and logs it.

**Zoom and pan stay** when a parameter changes. A committed mask replacing
another for an image of the same size (**Foreground threshold**, **Seed dynamics**,
**Invert intensity**, the Watershed's settings, a change of **Segmentation
method**) keeps the raw panel's zoom and pan, and the reconstruction panel keeps
its own, so you can tune a parameter while zoomed in on a region. The view is
fitted again only when the image size changes (new data, a crop or an uncrop) or
when nothing was shown before.

**Limits.** An image of more than 4096² = 16,777,216 px (also after resampling)
is refused. The load self-test of a model file (R14) runs a forward pass of the
file's own test input.
A model needing more than 1 M operations per input pixel is refused at load
(R13c), which limits that pass to about 6.6e10 multiply-accumulates (1e6 per
pixel at the largest 256×256 self-test): minutes, not hours, on one worker, and
on the main-thread fallback long enough to freeze the page.
Segmentation workers free their tile arena after every run and keep only the
weights of the model they last ran, which the memory figures count only while
that model is selected; the cached maps (about 8 bytes per source pixel, 16 for a `flow-tracking` model) and the
Data projection they keep alive are not in the Mem readout either. While it
runs, a segmentation also holds about ten full-size float planes of the image
(the float32 source, the normalised, resampled and padded input, the network
maps, the feature map, the foreground and distance planes and the labels),
about 640 MB at 4096², which no memory budget counts. The GPU cache (weights, staging
and a tile arena of up to 256 MiB, 128 MiB on a memory-constrained device) is
dropped when its model is unloaded or the GPU fails, not when **Use GPU
acceleration** is unticked, and a headless `analyze()` GPU run with a model
outside the registry takes the same single cache slot. A GPU network run shows
no progress-bar updates.

Once a segmentation image is loaded, **SMLM reconstruction**'s own panel
title gains a **Show segm.** button — blends the cells over the ordinary
reconstruction at the same opacity as the raw panel, with localization signal
restored on top. At 0% opacity the reconstruction is unchanged, so you can
visually confirm localizations line up
with the cells before running **Track** on them. Clicking again — now labelled
**Show overlay** — shows the localizations on the source image itself (a loaded
source image, e.g. bright field, else the Data projection), as holding **Show
image** does, but kept on; a third click (**Show recon.**) goes back. **Show
overlay** is offered once there are localizations and a source image of the
mask's size; otherwise the second click goes straight back. The overlay draws one mask pixel per camera
pixel, from the shared top-left origin; per-cell tracking reads those exact
mask pixels. Zooming or cropping the reconstruction does not change that
registration. Before Localize the same button blends the cells over the Data
projection shown in that panel (and again after **Show data projection**), without
the localization pass on top, so with one-frame data and a model the overlay is
available as soon as the mask is committed; cells outside the **Min./Max. cell
area** limits are not drawn. A live mask on a movie of several frames has no
reconstruction overlay. A separate watershed source image must match a loaded
movie's dimensions.

Watershed itself uses the source image's pixel values and does not need Pixel
size. A CSV stores localization positions in nm but contains no camera field
size or reliable camera-pixel calibration, so set **Pixel size (nm)** to the
acquisition's camera pixel size to map those positions onto the mask. You can
change Pixel size after loading: webSMLM rescales the loaded CSV's pixel-valued
positions and widths and checks them against the same mask. The source image,
mask and opacity remain loaded. The reconstruction field includes both the
mask and the CSV's nonnegative extent, with no padding added at the image
boundary. Points beyond the image's right or lower edge are visible but
receive no cell label. The raw preview,
reconstruction overlay, cell count, area histogram, and per-cell tracking use
every original mask pixel and full cell area, including cells with no
localizations. The mask is never stretched or trimmed to the localization
bounds. A localization is assigned to the image pixel containing its unrounded
camera-pixel coordinate, matching the displayed mask; background pixels have
label 0 and cannot produce cell tracks. At the minimum Intensity threshold,
watershed may instead label every pixel, including visible image background.
The app warns when that happens; raise the threshold or load a mask with
0-valued background if those pixels should be excluded. At partial opacity the
raw panel blends labels over the grayscale source, while the reconstruction
blends them over SMLM signal on black, so colours can look different despite
the same label boundaries. Out-of-field CSV positions remain visible in the
reconstruction but cannot be assigned to a cell; **Track** reports the
count and stops until the coordinate calibration is corrected. Changing Pixel
size updates the reconstruction without reloading either file and clears a
previous per-cell Track result; click **Track** again after calibration. The
outermost localization is not a reliable way to infer camera pixel size: a
sparse acquisition may not reach the image edge. Within a cell, colours may
cover pixels with no detection because cells are contiguous image regions.
Physical nm positions are preserved across changes, and Pixel size still
calibrates the reconstruction scale bar.

In the bundled Cas12aScrambled part 1 CSV, positions at 119 nm/pixel span
x=3.75–240.31 and y=3.71–238.34 within the 244×242 source image. The observed
edge margin is about 3.7 pixels on each side. The published
[ThunderSTORM MLE macro](https://github.com/HohlbeinLab/sptPALM-Python/blob/452da48a9e4400b75abd11178d74e45bad80ecfc/ImageJ_Fiji_Macros/Macro_thunderSTORM.ijm)
specifies a four-pixel fitting radius, consistent with this margin; the CSV
alone cannot establish the exact processing settings. Image pixels in that
margin remain valid mask pixels. A region with no localizations cannot form a
track, and cropping the mask to the observed CSV range would alter cell areas.

The reconstruction shown in this mode also floors the alpha of any pixel
with real signal, however faint — a sparse, isolated localization is only
barely non-black to begin with (every colour map starts near-black by
design), so without a floor it could end up both dim-coloured and nearly
transparent at once and effectively disappear against a bright cell colour.

With **Apply segmentation to filter tracks** ticked and a mask there, **Track** (`sptCore()`'s `segCtx` path,
`linkTracksPerCell()`) links each qualifying cell's own localizations
SEPARATELY — a track can never cross a cell boundary — rather than one
whole-field-of-view `linkTracks()` pass, matching the user's own
`sptPALM-Python` pipeline's `apply_cell_segmentation_sptPALM.py`/
`tracking_sptPALM.py` (`use_segmentations` branch); localizations in no cell
are not tracked (`track_id` `-1`). Each cell's own local track numbering is
offset so `track_id` stays globally unique across the whole result.

**The cell number of every localization.** As soon as there is a mask, every
localization has a `cell_id`, with or without **Track**: the mask's label of the cell it
lies in, counted from 1 (a loaded mask keeps its own labels), or `-1` for none
(background, outside the mask, or a cell outside **Min./Max. cell area**; the same
convention as `track_id` and the `sptPALM-Python` pipeline), and that
cell's `cell_area [px]` (`-1` for none). Both are columns of **View data/filtering**
(`cell_id > 0` keeps what lies in cells, `cell_id = 5` one cell, `cell_id = -1` the rest) and of **Save
localisations**. A new mask, other area limits and a drift correction renumber the
localizations, and a filter on `cell_id` is applied again. After a per-cell
**Track** the localizations keep the numbers their tracks were linked with, until the
next **Track** or mask. Merged events (temporal clustering) get the cell of their
averaged position. The track table and its CSV (`exportSptSummary()`) have a `cell_id` too
(`-1` for a track of the whole field that crosses a cell's border). The live
per-frame mask of a model numbers nothing: it is a display, and its labels change from
frame to frame. One mask holds for the whole movie, so cells that grow, move or divide
during it are not followed, and `cell_id` says nothing about generations.

### Segmentation model file (contract 1) {#segmodel}

*Module:* **segmodel** — loaded and run from the Segmentation - Bacteria section ([§2](#segmentation)); the
design is `docs/design/live-segmentation.md`. webSMLM ships no model. A model
file is one self-contained, checksummed `.safetensors` file written by
`tools/segmodel`; the app validates it completely at load, runs it with its own
interpreter (CPU) or WebGPU kernels, and never executes code from it. A file
that fails any check is refused with a `!!! Load model: …` line and nothing is
loaded.

**Byte layout.** A little-endian `u64` header length N (the high 32 bits 0,
2 ≤ N ≤ 100,000,000); N bytes of UTF-8 JSON that start with `{` and are padded
with spaces so that 8 + N is a multiple of 8; then the tensors, little-endian, C
order, contiguous, with no gap or overlap, up to the end of the file. The header
is one JSON object: `__metadata__` (string → string) and one
`{dtype, shape, data_offsets}` entry per tensor (offsets relative to byte
8 + N). Tensor dtypes are F32, F16 and I8; others (BF16 included) are refused.
The file is at most 256 MiB, checked on `file.size` before reading. The name is
`<model id>-<model version>.safetensors`. A file is recognised by its header
alone (`stSniff()`, `isSegModelFile()`), which cannot be mistaken for TIFF,
BigTIFF, ND2, FITS, JSON or CSV, so **Load data** routes it before any movie
loader and a model is never decoded as a movie.

**`__metadata__` keys.** `format` (`webSMLM-segmodel`), `contract` (`1`),
`model` (the JSON text of the description), `model_sha256` (SHA-256 of that
text's UTF-8 bytes), `data_sha256` (SHA-256 of the data bytes) and an optional
`producer` (ignored: the app never reads it). Unknown keys are ignored. The model **key** is the
first six hex digits of `model_sha256` followed by the first six of
`data_sha256`: the identity in the interface, the logs, the caches and the
`segMethod` value `model:<key>`. The description's `tensors` object must equal
the header's tensor entries. Without `crypto.subtle` (a page opened over plain
`http://`) the hashes are not verified and a `!!!` line says so.

**Description (`model`).** `schema`, `id`, `name`, `version` (semver),
`created`, `task` (`instance-segmentation`), `description` (optional),
`licence` (`spdx`, `url`), `citation` (optional list of `{text, doi}`, logged
at load), `training_data` (provenance), `input` (`channels` 1; `modality`;
`pixel_size_nm` with `min`, `max` and an optional `nominal`; `normalisation`:
percentile `lo`/`hi`, `clip`, `invert`; `pad`: `multiple` = 2^D and mode
`reflect`), `graph` (`ops`, `outputs`), `postprocess` (`id` and `params`:
`distance-watershed` with `fg_threshold`, `h_min`, `min_area_um2`; `flow-tracking`
with those three and `iters`, `min_sink_count`, `sink_dist_min`; every parameter of
the id is required), `ood` (the
feature op, `window_px`, `k`, `metric`, `threshold`, `margin`, `n_reference`,
`n_calibration`), `metrics` (informational), `parity` (`atol` > 0, `rtol` ≥ 0;
used capped at 1e-3 and 1e-2) and `tensors`. Unknown keys are refused inside `input`, `graph`, the ops,
the outputs, `postprocess`, `ood` and `parity` and ignored elsewhere. Header
strings contain no control characters, and `id`, `name`, `description`,
`licence.spdx` and the citation texts no `!!!`; they are shown with
`textContent` only and cut to 120 characters inside refusal lines.

**Tensors.** `<op>.weight` (`[cout, cin, k, k]`, F32/F16/I8), `<op>.weight_scale`
(`[cout]`, present exactly for an I8 weight; the weight is the integer times its
channel's scale), `<op>.bias` (`[cout]`), `selftest.input` (`[1, cin, h, w]`,
`h` and `w` multiples of 2^D from 32 to 256, already normalised and padded),
`selftest.output` (`[1, n_outputs, h, w]`, the reference's result after the
output activations), `ood.mean` and `ood.std` (`[C]`, C ≤ 512, every `std` > 0)
and `ood.reference` (`[n_reference, C]`, F16 or F32). Any other name is refused,
and so is a `selftest.*` tensor of more than 8 × 256² values, an `ood.mean` or
`ood.std` of more than 512 or an `ood.reference` of more than 1024 × 512, before
anything is decoded. Everything is decoded once to float32 and must be finite.

**Refusals by code** (a load checks them roughly in this order, but the
post-processing, tensor-name and parameter-count checks run before the graph is
compiled, so a file with several faults can show a different first message than
the numbering suggests). Sizes in these lines are rounded to whole MB (GB above
1 GiB), so a small amount reads `0 MB`:

| # | Refused when |
|---|---|
| R0 | the file is over 256 MiB (the size reads in whole MB) |
| R1 | the bytes are not a valid safetensors file (the reason is in the line) |
| R2 | it is safetensors but its `format` is not `webSMLM-segmodel` |
| R3 | its `contract` is neither 1 nor 2 ([contract 2](#segmodel-contract2)) |
| R4 | the `model` text is not valid JSON |
| R5 | `model_sha256`, `data_sha256` or the tensor table does not match |
| R6 | a field is missing, of the wrong type or out of range (the JSON path and the problem are in the line) |
| R7 | an op is not `conv2d`, `maxpool2d`, `upsample2d` or `concat` |
| R8 | an op parameter is unsupported (`k` not 1 or 3, `align_corners` true, …; the fix is in the line) |
| R9 | the graph breaks a rule (below) |
| R10 | the post-processing id is not `distance-watershed` or `flow-tracking` (the line lists both), one of its parameters is unknown for that id (the line names the id), or `flow-tracking` lacks one of the outputs it reads (the line names it) |
| R11 | a tensor name, dtype, shape or size is wrong |
| R12 | a weight is not finite |
| R13 | more than 33,554,432 parameters (33.5 M); or the working memory of its smallest tile (the self-test tile when that is larger) is over the per-worker arena budget; or the weights (once on the main thread and once per segmentation worker) do not fit the memory budget |
| R13c | more than 1,000,000 multiply-accumulates per input pixel (1 M): the sum over convs of `cin·cout·k²/4^level` (the reference model needs about 0.053 M) |
| R14 | the CPU self-test of the file's own input differs from `selftest.output` beyond `parity` (the tolerances are capped at 1e-3 and 1e-2) |

**Operations and graph rules.** The ops are in topological order (1–256 nodes).
`conv2d`: `k` 1 or 3, stride 1, zero padding (k − 1)/2, activation `none`, `relu`
or `sigmoid`. `maxpool2d`: kernel 2, stride 2, one level down. `upsample2d`: ×2,
`nearest` or `bilinear` with `align_corners` false, one level up. `concat`:
channel concatenation of two or more inputs at the same level. The graph has one
input, depth D ≤ 6 and `input.pad.multiple` = 2^D. Every tensor feeds at most one
concat; a concat's inputs come from a conv, pool or upsample; no op reads and
writes the same concat. Every op contributes to an output or the OOD feature.
Every output comes from a conv at level 0 that no other op reads, an output with
a `sigmoid` needs its conv's activation `none`, its channel is below
min(`cout`, 32), and the OOD feature op has at most 512 channels. The
post-processing needs the outputs `foreground` and `distance`; `flow-tracking` also
`flow_y` and `flow_x` (found by name).

**Running it.** The image is normalised by its `lo`/`hi` percentiles on the
native grid (a flat image is refused), inverted and clipped as the file says,
resampled into the trained pixel-size range when Pixel size lies outside it,
padded on the right and bottom by reflection to a multiple of 2^D (an image
smaller than 2^D px is refused), run through the network, cropped, resampled
back, and scored for the out-of-range warning. The network runs in tiles whose
halo is the exact dependency range of every output and of the OOD feature,
rounded up to a multiple of 2^D (112 px for the v1 topology: depth 4, 16 base
channels), so a tiled result is bit-identical to an untiled one on the same
path; the tile size is the largest multiple of 2^D whose working memory fits
(GPU arena 256 MiB, 128 MiB on a memory-constrained device; CPU 192 MiB per
worker, 64 MiB there, less what the memory budget leaves). **Post-processing
`distance-watershed`**: the pixels with `foreground` ≥ the threshold take the
`distance` map (× 1000) as height, the same H-watershed as **Watershed** floods
it (seed dynamics `h_min` × 1000, threshold 0, peak flooding 100), cells with an
area below `min_area_um2` (µm², at the current Pixel size) are removed, and the
labels are renumbered 1…N in raster order of their first pixel. **Post-processing
`flow-tracking`** (a model with the outputs `foreground`, `distance`, `flow_y` and
`flow_x`; the flows are 5× the unit vector pointing from a pixel to its cell's
centre, `flow_y` along the rows downwards, `flow_x` along the columns): the pixels
with `foreground` ≥ the threshold each follow the bilinearly interpolated flow for
`iters` steps (1–2000; a pixel stops when the flow there is nearly zero) and the end
points are counted per pixel. A pixel that more than `min_sink_count` (1–10000) end
points reach, and that is the largest in its 5×5 neighbourhood, is a sink; the
sinks grow five rounds over pixels reached by more than two end points, and each
foreground pixel takes the label of the sink region holding its end point. A sink
whose region's largest `distance` is below `sink_dist_min` (0–1) is dropped, and
touching cells whose seed dynamics (the lower of the two peak `distance` values
minus the best `distance` along their contact) are at most `h_min` are merged
(the sidebar's **Seed dynamics (distance)** is `h_min`). A foreground pixel left
without a label takes that of a labelled neighbour within two pixels, cells below
`min_area_um2` are removed and the labels are renumbered as above. It uses doubles
and a fixed pixel order, so the labels are the same on every machine, thread and
repeat. Results agree between paths to float32 rounding:
each path against the reference within 1e-4 on the sigmoid maps and 1e-4 + 1e-3·|value| on the
others, and end-to-end labels equal up to max(1, ⌊1 %⌋) cells (IoU ≥ 0.95
per matched cell), because a label can flip at a tie.

**How the training kit's flow targets differ from Cellpose.** The flows a
`flow-tracking` model is trained on (`tools/segmodel`, `train/flows.py`) are a port of
Cellpose 4.2.1.1's `masks_to_flows_gpu` (BSD-3-Clause; centre, heat diffusion, iteration
count, normalisation and the 5× scale are Cellpose's, and agree with it to 3e-8 away from
contacts), with two differences. (1) The gradient of the heat reads only a cell's own
heat: a neighbouring pixel that belongs to another cell or to the background counts 0.
Cellpose 4.2.1.1 reads the whole image's heat, so at a contact it reads the touching
cell's; on a dense rod colony that turns 36–37 % of the contact pixels into flows that
point into the neighbour (round trip from ground-truth maps through `flow-tracking`:
F1 at IoU 0.9 is 0.8476, against 0.9946 with the own-heat gradient). The own-heat gradient
is the definition of the Cellpose paper and of Cellpose 1.x. (2) The targets are computed
on the augmented training crop, not on the full image before augmenting, so the diffusion
count and the centre of a cell cut by the crop edge come from the crop. The first
difference is pinned by `tools/segmodel/tests/test_flows.py` and
`test_flow_roundtrip.py`; the measurements and the comparison with Cellpose are in
`docs/superpowers/notes/cellpose-flows-verification.md`.

**Versioning.** A new op, op parameter, dtype or required field needs a new
contract number (an older reader refuses the file with R3; [contract 2](#segmodel-contract2) is
the second one); a changed
post-processing algorithm needs a new post-processing id (R10); retraining,
new weights, defaults or metrics change only the model `version`.

`tools/segmodel` writes these files and runs the reference forward pass; see its
`README.md`. The three fixture files under `tests/fixtures/segmodel/` are valid
examples of the format (a depth-2 F16 file, a depth-3 I8 file with a third
output, and a depth-2 file with four outputs and the post-processing
`flow-tracking`); `tests/io/test-segmodel-format.mjs` and, for R10o (a missing flow output), `tests/cpu/test-segmodel-flow-model.mjs` trigger every refusal
above.

### Segmentation model file (contract 2) {#segmodel-contract2}

*Module:* **segmodel** — the design is `docs/superpowers/specs/2026-12-11-segmodel-v3-design.md` §4.
Contract 2 extends [contract 1](#segmodel) with five operations (normalisation, sums and products,
attention in space and in time), models of any size, and models that read several frames. webSMLM
reads both contracts and loads both with **Load model…**. Whatever this section does not mention is as in contract 1: the byte
layout, the metadata keys, the post-processing, the out-of-range reference, the checksums and the
form of a refusal. No contract-2 model is published yet.

**Header.** `contract` is `2` and `schema` is `webSMLM-segmodel/2`. The description has three more
fields:

| Field | Content |
|---|---|
| `input.frames` (required) | `{count, interval_s}`. `count` ≥ 1 is the number of frames the model reads: the current one and the `count` − 1 frames before it. `interval_s` is `null` for one frame and `{min, max}` in seconds (0 < min ≤ max) for several: the frame intervals the model was made for. It is checked for form only, not compared with **Frame time (s)**. Every frame is normalised on its own |
| `tiling` (required) | `{canonical_tile, halo}` in pixels, both multiples of 2^D, with `canonical_tile` ≥ 2·`halo` + 2^D. The size of the tiles the model runs in and their overlap (below). The training kit derives `halo` from the reach of the convolutions, the upsampling and the `radius` of `tattn`; webSMLM uses both numbers as given |
| `scope` of an op (optional) | `frame` or `clip` (the default). A `frame` op runs once on every available frame, a `clip` op once, on the current frame |

`metrics` may carry `tile_seam`, the mean absolute difference between the maps in canonical tiles and in
one large tile. It is informational, like all of `metrics`.

**Size.** The limits of contract 1 on file size, parameters, operations per pixel, number of ops,
channels and depth do not apply. A contract-2 model is limited by memory (below) and by the format: at most
16 levels, a header of at most 100 MB, at most 8 outputs, sigmoid and other output channels below
min(`cout`, 32), at most 512 channels in the OOD feature, and contract 1's size limits on the `ood.*` and
`selftest.*` tensors (for `selftest.input` 8 × 256² values over all frames).

**Operations.** The four of contract 1, and:

| Op | Inputs and keys | Result |
|---|---|---|
| `instance_norm` | one input; `act` `none`, `relu` or `sigmoid` | per channel, over the whole tile: γ·(x − μ)/√(σ² + 1e-5) + β, then `act`. σ² is the biased variance (divided by the number of pixels), so a constant channel gives `act`(β) |
| `add` | two inputs with the same level and channel count; `act` `none` or `relu` | the sum, then `act` |
| `mul` | two inputs at the same level; the second has the first's channel count, or one channel for all | the product |
| `attn` | one input of 3C + 1 channels: q, k and v (C each) and a gate g; `heads`, a divisor of C; `window`, 0 or a power of two | C channels: for every pixel and head the average of v over the pixels j of its window, with the weights softmax(q·k_j/√(C/`heads`) + log σ(g_j)). `window` 0 is the whole tile; otherwise the tile is divided, from its top left corner, into windows of `window` × `window` pixels of the op's level, cut at the tile's edge |
| `tattn` | two inputs at the same level: q (C channels), and k, v and a gate g (2C + 1 channels); `heads`, a divisor of C; `radius` ≥ 0 | C channels for the current frame: the same average over the pixels at most `radius` away in x and y, in every available frame, with a learned bias per head and frame age added to the logit |

The gate is a soft mask: a very negative g takes a pixel out of the average. Pixels outside the tile
are never part of it. Only the attention itself is an operation: its projections, residual sums and feed-forward layers
are 1×1 `conv2d` and `add` ops of the graph.

**Graph rules** that differ from contract 1:

- The members of a `concat` may come from any op except `input` and another `concat`.
- The OOD feature is a `conv2d`, at any level and of either scope; its map is the current frame's.
- An output is still a `conv2d` at level 0 that no other op reads, and it has the scope `clip`.
- A `frame` op reads only `input` and other `frame` ops. A `clip` op that reads a `frame` op gets the
  current frame's result.
- `tattn` has the scope `clip` and both its inputs are `frame` ops. An op that a `tattn` reads can be a `concat`,
  but not a member of one, and it cannot be the OOD feature or an output.

The scope rules also hold for a model of one frame.

**Tensors.** `<instance_norm>.weight` (γ) and `<instance_norm>.bias` (β), each `[C]`, F32 or F16;
`<tattn>.bias_t`, `[heads, count]`, F32, column 0 for the current frame and column a for the frame a
steps earlier. `add`, `mul` and `attn` have none. `selftest.input` is `[count, 1, h, w]`, oldest frame first, the
last one the current frame; `h` and `w` are multiples of 2^D from 32 to 256 and at most
`canonical_tile`. `selftest.output` is the result with all frames available.

**Tiles and memory.** The mean and variance of `instance_norm` and a window over the whole tile depend
on the tile, so unlike in contract 1 the tiles are part of the result: every contract-2 model runs in tiles of
`canonical_tile` with the overlap `halo` on every device, on the GPU, in the CPU workers and on the main
thread alike. An image no larger than the tile is one tile. A tile is never made smaller to save memory. If its working
memory is over the hard limit, the model is refused at load or the run before it starts, with a line that names both numbers.
On the CPU the hard limit is the memory budget (**Total memory budget**, or 80 % of the browser's reported heap limit) less what is in
use: the weights held by the workers, and the larger of the used JavaScript heap and the movie and models that webSMLM
holds. A browser that does not report its heap (Firefox, Safari) has a limit only when **Total memory budget** is set, and
only what webSMLM holds is subtracted from it. On a page opened as a file, Chrome's heap figure can be out of date: the limit
then rests on webSMLM's own estimate, and if a model is refused although there is memory, raise **Total memory
budget**. Below the hard limit, a large tile means fewer workers at a time, not another result. On the GPU the
limit is 1 GiB for a tile, with every single buffer inside the device's limit; a model over it runs on the CPU, in the
same tiles.

**On the GPU.** The weights are spread over as many buffers as needed, so their total size does not
matter. The CPU takes over, with one `!!!` line that gives the reason, when the weights of a single op exceed
one buffer (128 MiB at WebGPU's default limits), when an attention head has more than 128 channels
(C/`heads`), when a `tattn` reads more than 32 frames, or when the model fails its GPU self-test.

**Several frames on one image.** Segmentation in webSMLM works on one image: **Apply segmentation**,
the live mode and `analyze()` run a model of several frames with the current frame as the only
available one. `tattn` then averages over that frame alone, which is the same as the model's
one-frame version. **Load model…** and `analyze()` say so once, in a `!!!` line with the number of frames the model reads.
A frame that does not have the size of its tile stops the run with an error that names the frame and both lengths.

**Self-test at load.** It runs all frames of `selftest.input` in a segmentation worker and has no limit
on its duration; a line in the log says that it runs. If another action starts in the meantime (a movie load, **Localize**),
the model is not added and a line asks to load it again. The worker still finishes the
self-test it began. `analyze()` runs the self-test on the main thread.

**Accuracy.** webSMLM's tests hold every operation and example file, on each path, to the reference (PyTorch)
and to the other paths within 1e-4 on
sigmoid maps (99 % of the pixels within 2e-5) and within 1e-4 + 1e-3·|value| on the others. Rounding grows with
the depth of a network, so a very deep one without `add` operations can differ more on the GPU. The GPU self-test
holds the outputs to the file's `parity` tolerance and the feature map to 1e-4 + 1e-3·|value|, whatever `parity`
says; a model that misses either runs on the CPU. The CPU workers and
the main thread give the same bits; GPU and CPU do not. With an `instance_norm` or an `attn` in the graph, a result in
tiles differs from one in a single large tile, which is why the tile size is part of the file.

**Refusals** that differ from contract 1:

| # | Refused when |
|---|---|
| R0, R13 (parameters), R13c | never: these limits are contract 1's |
| R3 | `contract` is neither 1 nor 2 |
| R6 | also: `input.frames` or `tiling` is missing or invalid, or a `scope` is not `frame` or `clip` |
| R7 | the op is unknown to this build (the line lists the ops it runs) |
| R8 | also: `add`, `mul` or `tattn` without exactly two inputs; an unsupported `act`, `heads`, `window` or `radius` |
| R9 | the graph breaks a rule above or a channel count does not fit, or a level is above 16 |
| R11 | also: a tensor of `instance_norm` or `tattn` is missing or has the wrong shape or dtype (I8 is refused); an op without weights has one; the self-test image is larger than `canonical_tile` (the line names both). The line ends with what contract 2 accepts for that tensor |
| R13 (memory) | the canonical tile needs more working memory than the hard limit, or the weights do not fit the memory budget |

`python tools/segmodel/segmodel.py fixtures --contract2 --out DIR` writes seven small example files with random
weights, the ones in `tests/fixtures/segmodel/` (`c2-*.safetensors`); `tests/cpu/test-segmodel-c2.mjs` and
`tests/gpu/test-segmodel-c2-gpu.mjs` check the rules and numbers of this section.

### Pipeline (`pipeline`) {#pipeline}

Top-level orchestration wiring the UI buttons to the
modules; `run()` is the Localize entry point.

### View data/filtering (`table`) {#table}

The sortable, cumulatively-filterable localizations table
("View data/filtering") and per-column histograms, see
[§5](#5-table--filter-grammar). `getBaseLocs()` is the single place that
decides whether the table's base row set is raw `lastResult.locs` or
`clusterEvents()`-derived merged events; everything downstream (render,
export, NeNA, FRC) is unaware of the distinction.

**Available during Live streaming** (enabled as soon as any localization
has arrived, same condition as **Correct drift**/NeNA/FRC). Sorting, browsing and per-column histograms all work on
whatever has accumulated so far, since they read `_tableData`/
`_tableFiltered` directly and need no filter to work at all. *Committing a
new filter* (typing an expression and pressing Enter, or the reconstruction
panel's own crop tool — see `cropBtn`, [§2](#render)) is refused with a
logged message while a session is active: a committed filter restricts
`renderLocs` to a one-time snapshot that is never re-applied as later
chunks arrive, which would otherwise silently freeze the visible
reconstruction while the real, growing dataset kept moving underneath it.
**Reset** (typing `reset`) always stays available, since clearing is never
harmful. Stop the session first to filter/crop normally.

---

## 3 · Parameters (`PARAMS` registry)

Single source of truth for every analysis/render/export tunable —
`webSMLM.html`'s `params` module (`const PARAMS = {...}`, search for it
directly; this table mirrors it). `id: null` means no page control yet — only
settable via a loaded settings JSON (`paramOverrides`), the same mechanism
the headless config (`window.webSMLM.analyze(config)`, see
[§8](#8-headless-api-window-websmlm)) also uses. Deliberately excluded from this
registry: pure CSS/layout, and per-dataset working state that resets from the
loaded stack rather than being a reusable default (`calFirst`, `calLast`,
`zmin`, `zmax`).

### Memory, rotation, GPU & streaming (`in/out`) {#in-out-params}

*Module:* **in/out** — see [§2](#in-out); live streaming's own `window.webSMLM.liveStream` API
(see [§8](#live-streaming) for the full reference) is combined into this one sidebar section too,
since **Enable live streaming** sits directly below the memory-budget controls that also govern
its own raw-frame history cache.

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `memBudgetGB` | Total memory budget (GB) | number | 0.1 | none | 0.5 | ∞ on desktop/laptop, **0.5** on a memory-constrained device |
| `memgb` | Budget raw movies (GB) | number | 0 | 64 | 0.5 | 3 on desktop/laptop, **0** on a memory-constrained device |
| `chunkmb` | Stream heap chunk (MB) | number | 50 | 2000 | 50 | 500 on desktop/laptop, **250** on a memory-constrained device |
| `rotateMovie` | Rotate movie | enum | — | — | — | `'0'` (`'90'`, `'180'`, `'270'`) |

Two separate settings:

- **Total memory budget (GB)** (`memBudgetGB`) is an overall safety ceiling.
  `checkLocsMemory()` (a growing Localize run), `checkRenderSize()` (the reconstruction buffers), and
  `checkTableSize()` (the locs table/crop filter) all compare their own real, combined memory
  estimates against it. With no budget set (blank/∞, the desktop default), on a browser that reports its own heap limit (Chrome/Edge, via
  `performance.memory.jsHeapSizeLimit`), they fall back to 80% of that real number instead, so a
  genuinely oversized operation still refuses with a clear message rather than risking an out-of-memory
  tab crash. Safari (no such API) still gets no automatic ceiling here — set one by hand if needed.
- **Budget raw movies (GB)** (`memgb`) is unrelated to the ceiling above — it only ever governs
  whether a loaded movie is decoded and cached whole in RAM (fast re-runs) or streamed frame-by-
  frame from disk instead (bounded memory, slower re-runs), via `readBudget()`.

**A memory-constrained device (a phone/tablet — `Math.min(innerWidth,innerHeight)<=860`, orientation-
independent) gets a stricter starting profile for all three fields, not the desktop values above** —
real-world mobile crash reports showed that an opt-in-only ceiling protects nobody who never thinks
to set it, and a phone genuinely doesn't have the headroom a desktop does regardless of how good the
memory accounting is:

- **Total memory budget** defaults to **0.5 GB** (a real, enforced ceiling from the very first load,
  not something a mobile user has to already know to turn on — lowered from an initial 1 GB after
  real-world reports of crashes even at that value).
- **Budget raw movies** defaults to **0 GB** — `readBudget()`'s own effective threshold then floors
  at 0, so **every** movie load on a memory-constrained device takes the streamed, chunk-at-a-time
  path (never the whole-file-cached one), regardless of file size.
- **Stream heap** defaults to **250 MB** — a smaller working set per streamed chunk, since streaming
  is now the *only* path on these devices, not an occasional fallback for an unusually large file.

A **simulated** movie is cached whole (it has no file to stream from), so it counts toward the Mem readout
and Localize's memory checks like a cached movie, and on a memory-constrained device **Simulate movie**
refuses a movie larger than half the Total memory budget (the rest is left for the PSF kernel, the
localizations and the render); the simulation and PSF worker pools are capped at 2 there, since each
worker holds its own copy of the kernel planes.

Only the INITIAL default changes (a later resize/rotation doesn't re-trigger it); a loaded settings
JSON's own value for any of these three fields always overrides its default, mobile or not.

**Even with this profile applied, no client-side JS can fully guarantee no OOM tab-kill** on a
sufficiently large/dense movie — mobile browsers give a page no way to detect memory pressure in
advance, and simply reload it blank with no JS-visible error at all. **Loading a movie on a
memory-constrained device shows a one-time pop-up** (`maybeShowMemWarning()`, at most once per page
load — a crash reloads the page anyway, which naturally re-arms it) restating the three settings
above with their current live values, and pointing at what to try next if analysis keeps failing:
lower **Total memory budget** further, narrow the analysed frame range (**First frame**/**Last
frame**), lower **Magnification**, or use a smaller/cropped file. A button on the pop-up itself
(**Open Memory, rotation, GPU & streaming**) scrolls to and expands that sidebar section directly.

**Requirements.** The browser includes a WebSocket client. A separate
bridge supplies the images. With Micro-Manager 2.0, use the webSMLM Streaming
plugin, which includes Java-WebSocket. This stream needs no Node.js.
The optional Python demo uses Python, NumPy, tifffile and websockets.
The separate headless browser bridge uses Node.js and Playwright.
Streaming alone does not grant microscope control.

**Enable live streaming** (`liveStreamEnabled`, a plain UI-reveal checkbox, not a `PARAMS` entry —
same "pure display/layout" carve-out as UI theme/sidebar collapse state) shows/hides **WebSocket
URL** and the **Connect**/**Clear** buttons below it, unchecked by default so this rarely-used,
still-**experimental** path stays out of the way until opted into. Live streaming itself has no
`PARAMS` entries of its own beyond this — the render cadence reuses `srPreviewMs`/`srPreviewMaxMs`
([§3](#pipeline-tuning-params)'s "reconstruction live-preview interval", the same adaptive interval
`runCore()`'s own live preview uses), rather than a separate manual "Render every N frames" setting
an earlier version had. That setting's behaviour depended on external chunk granularity a bridge
controls, not this app — the same N meant completely different things depending on whether a
bridge pushed one frame per chunk or a hundred — so it was removed once cadence tracked actual
elapsed time instead.

**In-app "more info…" popup** (`hint-memory` in `webSMLM.html`; synced by
`tools/sync_hints.mjs` — edit here, then run the script, never edit the
`.hint` div directly):

<!-- HINT:memory -->
<ul>
  <li><b>Total memory budget</b> — an overall safety ceiling, blank (∞) by default on desktop/laptop. With no number set, nothing here warns or auto-stops on memory use. On a phone/tablet-class device this defaults to <b>0.5 GB</b> instead — a real, enforced ceiling from the first load, not something you have to already know to turn on. The existing graceful warn/stop behaviour (a growing Localize run, the reconstruction buffers, the locs table) compares its own real, combined memory estimate against whatever value is set here.</li>
  <li><b>Budget raw movies</b> — a separate setting: if the decoded stack fits within it, keep it all in RAM; re-runs then skip decoding entirely. Beyond it, frames are decoded as the analysis reaches them and discarded (“streaming”), so memory stays bounded but re-runs re-decode. Unrelated to the Total memory budget above. Defaults to 3 GB on desktop/laptop, but <b>0 GB</b> on a phone/tablet-class device — meaning every movie load there streams frame-by-frame, never caching a whole file in memory.</li>
  <li><b>Heap</b> — chunk size for streaming, used only when every frame must go through the TIFF decoder (contiguous ImageJ stacks decode one frame at a time and ignore this). Defaults to 500 MB, or 250 MB on a phone/tablet-class device, since streaming is the only load path there.</li>
  <li><b>Rotate movie</b> — rotates every raw frame by 0° (default), 90°, 180° or 270° clockwise, e.g. to lay a tall dual-view (FRET) camera split side by side. Applies to the movie loaded now (in memory or streamed) and to every movie or simulation loaded later; changing it clears all results (localizations, reconstruction, drift, smFRET, tracking) and any raw crop, which is then set on the rotated frames. Headless: <code>rotateMovie</code> in the <code>analyze()</code> config, applied before <code>cropX0…</code>. Live-streamed chunks are not rotated.</li>
  <li><b>Use GPU acceleration</b> — runs the heaviest calculations on the graphics card (WebGPU) instead of the processor; on by default. It is a speed option, not an analysis setting, and has nothing to do with streaming: it sits here because several modules share it.
    <br><b>On the GPU</b>: phasor and all MLE fits, rendering (fixed and precision modes, large zoomed reconstructions, the point cloud), COMET and DME drift correction, the gain/offset estimate, the simulation (movies and PSF), the MLE fits of smFRET time traces, and segmentation with a model. <b>Always on the processor</b>: spot detection, temporal median filtering, least-squares fits, AIM, cross correlation, NeNA and FRC.
    <br>Without WebGPU in the browser the processor does everything; Localize and the bitmap rendering also use it when the job is too small to gain, and the Log says so. Results agree to within rounding (32-bit on the GPU, 64-bit on the processor); a few fits right at the acceptance limits can differ.
    <br><b>Untick it</b> when the graphics driver causes errors or the Log reports a lost GPU device, to compare timings, or to get the processor's reference results.</li>
  <li>Loading a movie on a phone/tablet-class device also shows a one-time pop-up (once per page load) restating these three settings and suggesting what to try next if analysis keeps crashing.</li>
</ul>
<p><i>Live streaming (below) is new and still <b>experimental</b> — real and used, but younger and less battle-tested than the rest of the app.</i></p>
<p><b>Enable live streaming</b> reveals <b>WebSocket URL</b> and the <b>Connect</b>/<b>Clear</b> buttons — hidden otherwise, since this path is rarely used compared to a normal file load. Lets an external process push frame chunks into webSMLM as they're acquired, localized and rendered here live, without a full stack ever being loaded upfront. Two ways in:</p>
<ul>
<li><b>WebSocket</b> (for hooking into a tab you already have open, in any browser) — a local process you run (e.g. <code>tools/test_livestream_demo.py</code>) opens a WebSocket <i>server</i>; this page only ever <i>connects out</i> to it as a client, opt-in, when you click <b>Connect</b> — webSMLM never listens for incoming connections itself. <b>Connect</b> arms the session using whatever pxnm/gain/method/etc. the sidebar is currently set to at that moment. The connection dropping unexpectedly also ends the session, without closing this tab. Each binary WebSocket message is treated as one chunk's raw TIFF bytes; a text message <code>{"cmd":"stop"}</code> also finalizes the session, leaving the connection itself open.</li>
<li><b>tools/webSMLM-livestream-bridge.mjs</b> (for a fully automated/headless session, e.g. a Gladoscopy RT node) — a Playwright-driven bridge that launches and owns its own browser window, feeding chunks in via <code>window.webSMLM.liveStream.pushChunk()</code>. This path never touches Connect either — the session arms itself automatically on the very first pushed chunk, using whatever pxnm/gain/method/etc. the sidebar is set to at that moment, and <code>window.webSMLM.liveStream.end()</code> ends it — <b>Enable live streaming</b> doesn't need to be checked for this path at all, since it never reaches for the Connect button this checkbox reveals.</li>
</ul>
<p>The top-level <b>Stop</b> button (used to interrupt a Localize/drift/calibration run) is the one control that ends an active streaming session from either path — closing the WebSocket first if one is open — so there's one consistent way to end a session regardless of how it was started, including the bridge path, which has no Connect of its own to click. (An earlier version of this sidebar had a separate Disconnect button; folded into Stop and removed, since Stop does everything it did and also covers the bridge path.)</p>
<p>Each chunk is localized independently (no cross-chunk context) and appended to a running total, so temporal median filtering (FTM) — which needs surrounding frames a chunk doesn't have — is not available in streaming mode; routine per-chunk log lines are also suppressed (only genuine warnings still reach the log) so a fast, small-chunk session — down to one frame per chunk — doesn't flood it, replaced by a single compact "N frames received since streaming start" milestone line each time the reconstruction repaints. That repaint (and milestone line) is throttled adaptively by elapsed time, not a frame count — frequent while cheap, self-throttling once the growing dataset makes a render expensive — the same mechanism a normal Localize run's own live preview uses.</p>
<p>The <b>Raw frame</b> panel gets its own Frame scrubber during streaming, just like a loaded movie — it auto-follows the newest incoming frame by default; dragging it back inspects history (any accepted localizations for that frame still overlay, from the running total) and stops auto-following until you drag it back to the newest frame. Unlike a loaded file, raw pixel data can't all stay in memory forever for an open-ended acquisition — only the most recent frames are kept, sized from <b>Budget raw movies (GB)</b> (this same section) the same way a loaded stack's own frame cache is; scrubbing further back than that shows a note instead of a frame, though every accepted localization from the whole acquisition remains in the reconstruction regardless of whether its raw frame is still retained.</p>
<p><b>Clear localizations</b> discards every localization/frame accumulated so far — the reconstruction, the raw-frame scrub history, the table/CSV export state — and restarts the reconstruction from empty, WITHOUT stopping the session or closing the connection: new chunks keep arriving and accumulating (from frame 1 again) right through the click. Use it to throw away a bad start (focus drift, wrong sample, a settings mistake) partway through an open-ended acquisition without having to reconnect. It's also available once a session has ended, to clear a finished run's leftovers before a fresh <b>Connect</b>/first pushed chunk.</p>
<p><b>Correct drift</b>/<b>NeNA</b>/<b>FRC</b> become available as soon as any localizations have been accumulated, and can be run at any point — including while the session is still active — the same as after a normal Localize. Re-running <b>Correct drift</b> mid-stream always re-estimates from scratch across everything accumulated so far, so it stays safe to re-run as more chunks arrive, but localizations that arrive <i>after</i> a click won't retroactively pick up that correction until it's run again. Temporal median filtering (FTM), by contrast, genuinely isn't available in streaming mode (no cross-chunk context, see above) — for that, run a full accurate Localize on the complete saved acquisition file afterwards (e.g. via <code>tools/webSMLM-cli.mjs</code>).</p>
<!-- /HINT:memory -->

### Simulation 2D-3D SMLM (`simulation`) {#simulation-params}

*Module:* **simulation** — see [§2](#simulation).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `frames` | Frames to simulate | number (int) | 50 | — | 50 | 5000 |
| `simulation_structureType` | Structure type | enum (`microtubules`, `nup`, `filaments_ring`, `tiltedPlane`, `uniform3D`, `shell`) | — | — | — | `microtubules` |
| `simulation_densityPreset` | Emitter density | enum (`low` 0.05, `med` 0.2, `high` 0.5, `veryhigh` 2, `custom`) | — | — | — | `high` |
| `simulation_realism` | Physics detail | enum (`min` Basic, `med` Realistic, `max` Full, `custom`) | — | — | — | `med` |
| `dens` | Emitter density (µm⁻²·frame⁻¹) | number | 0 | 5 | 0.01 | 0.5 |
| `simulation_labelEfficiency` | Labeling efficiency (%) | number (int) | 0 | 100 | 1 | 70 |
| `simulation_zRange` | Structure Z range (±nm) | number | 0 | 5000 | 10 | 750 |
| `simulation_mt_focusZ` | Focus height (nm) | number | 0 | 10000 | 10 | 250 |
| `simulation_nup_count` | Number of NPCs | number (int) | 1 | 500 | 1 | 100 |
| `simulation_structureSize` | Structure size (nm) — the spherical shell's radius | number | 10 | 5000 | 10 | 500 |
| `driftpx` | Drift (px, total) | number | 0 | 30 | 0.5 | 0 |
| `phot` | Photons/emitter/frame | number (int) | 0 | 50000 | 50 | 2000 |
| `simulation_illumProfile` | Illumination | enum | `flat`, `gaussian`, `sigmoid` | | | `gaussian` |
| `simulation_illumFwhmPct` | Beam width (% of FOV) | number | 10 | 300 | 5 | 70 |
| `simlifetime` | ON lifetime (frames, mean) | number | 0.1 | 20 | 0.1 | 1 |
| `simulation_blinkBleachProb` | Bleach prob. per blink | number | 0.01 | 1 | 0.01 | 0.2 |
| `simulation_offLifetime` | Dark lifetime (frames, mean) | number | 0.1 | 5000 | 1 | 20 |
| `simulation_photCV` | Photon rate spread (CV) | number | 0 | 2 | 0.05 | 0.5 |
| `simbg` | Background (photons/px) | number | 0 | 500 | 1 | 10 |
| `simulation_bgCellContrast` | Cell contrast (×) — not applied to Microtubules | number | 1 | 20 | 0.5 | 3 |
| `simulation_hazeRatio` | Out-of-focus emitters (×) | number | 0 | 10 | 0.1 | 0 |
| `simulation_hazeDepth` | Out-of-focus depth (±nm) | number | 300 | 2000 | 50 | 1500 |
| `simulation_bgDecayFrames` | Fade time constant (frames) | number | 0 | 100000 | 10 | 150 |
| `simulation_cameraType` | Camera type | enum | `scmos`, `emccd` | | | `scmos` |
| `simulation_fov` | FOV (pixels) | number (int) | 32 | 1024 | 8 | 128 |
| `simulation_pxnm` | Simulated pixel size (nm) | number | 10 | 500 | 1 | 100 |
| `simulation_readnoise` | Read noise σ (e⁻) | number | 0 | 200 | 0.1 | 2.7 |
| `simulation_qe` | Quantum efficiency (EMCCD) | number | 0.05 | 1 | 0.01 | 0.9 |
| `simulation_emGain` | EM gain (×, EMCCD) | number | 1 | 2000 | 10 | 300 |
| `simulation_psfModel` | PSF model | enum (`gaussian`, `zernike`) | — | — | — | `zernike` |
| `simulation_psfZernikePreset` | Aberration preset | enum (`none`, `astigWeak`, `astigModerate`, `astigStrong`, `comaWeak`, `comaStrong`, `sphericalWeak`, `sphericalStrong`, `trefoilModerate`, `mixedRealistic`, `saddlePoint`, `extendedRange`, `extendedRangeStrong`) | — | — | — | `astigModerate` |
| `simulation_psfNA` | Numerical aperture (NA) | number | 0.5 | 1.7 | 0.01 | 1.49 |
| `simulation_psfWavelength` | Wavelength (nm) | number | 300 | 900 | 1 | 660 |

**Further settings**, each in its sub-group (in italics), below that sub-group's divider line (*Performance*: the Point spread function sub-group's second divider):

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `simulation_mt_seed` | *Sample:* Cell field seed (0 = random) (Microtubules) | number | -2147483647 | 2147483647 | 1 | 0 |
| `simulation_seed` | *Sample:* Movie seed (0 = random) | number | 0 | 2147483647 | 1 | 0 |
| `simulation_gain` | *Camera:* Simulated gain (photons/ADU) | number | 0.001 | 1000 | 0.01 | 0.34 |
| `simulation_offset` | *Camera:* Simulated offset (ADU) | number | 0 | 65535 | 1 | 100 |
| `simulation_offset_std` | *Camera:* Offset std. deviation (ADU, per-pixel) | number | 0 | 200 | 0.5 | 3 |
| `simulation_cic` | *Camera:* Clock-induced charge (e⁻/px), EMCCD | number | 0 | 1 | 0.001 | 0.002 |
| `simulation_bitDepth` | *Camera:* Bit depth (both camera types) | number | 8 | 16 | 1 | 16 |
| `simulation_psfNs` | *PSF:* Sample refractive index (n_sample) | number | 1 | 1.7 | 0.001 | 1.33 |
| `simulation_psfNi` | *PSF:* Immersion refractive index (n_immersion) | number | 1 | 1.7 | 0.001 | 1.518 |
| `simulation_psfDepth` | *PSF:* Emitter depth into sample (nm) | number | 0 | 5000 | 10 | 0 |
| `simulation_psfTi0` | *PSF:* Working distance (µm) | number | 100 | 250 | 1 | 150 |
| `simulation_psfZernikeCustom` | *PSF:* Custom Zernike (mWave) — 15 or 28 comma-separated values; blank = use the preset | text | — | — | — | blank |
| `simulation_bgHazeWeight` | *Background:* Out-of-focus haze (weight) | number | 0 | 10 | 0.1 | 1 |
| `simulation_bgHazeWidth` | *Background:* Haze blur σ (nm) | number | 100 | 5000 | 50 | 800 |
| `simulation_psfZRange` | *Performance:* PSF z range (±nm) | number | 50 | 2000 | 10 | 750 |
| `simulation_psfZStep` | *Performance:* PSF z step (nm) | number | 1 | 100 | 1 | 10 |
| `simulation_psfOversample` | *Performance:* PSF lateral oversampling (×) | number (int) | 4 | 8 | 1 | 4 |
| `simulation_psfKernelWidth` | *Performance:* PSF kernel width (nm) | number | 500 | 6000 | 50 | 6000 |
| `simulation_psfInterp` | *Performance:* PSF placement interpolation | enum (`nearest`, `linear`, `cubic`, `fft`) | — | — | — | `cubic` |

No sidebar control (Settings JSON, `paramOverrides`, or the log terminal):

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `simulation_3d` | 3D simulation | bool | — | — | — | on |
| `simulation_structureFov` | Structure FOV (pixels) — without an override the structure is built at round(1.1 × FOV) | number (int) | 32 | 4096 | 8 | (1.1 × FOV) |
| `simulation_psfMaskType` | PSF phase mask — hidden for now, to be revisited | enum | `none`, `doubleHelix` | | | `none` |
| `simulation_psfMaskModes` | Mask GL modes | number | 2 | 8 | 1 | 5 |
| `simulation_psfMaskWaist` | Mask beam waist (pupil radii) | number | 0.2 | 2 | 0.05 | 1.0 |
| `simulation_mt_x` | View offset X (µm) from the seed's start — moved by **Move view** | number | -1000000 | 1000000 | 1 | 0 |
| `simulation_mt_y` | View offset Y (µm) from the seed's start — moved by **Move view** | number | -1000000 | 1000000 | 1 | 0 |
| `simulation_mt_density` | Microtubule density (per µm² of cell footprint) | number | 0 | 2 | 0.005 | 0.9 |
| `simulation_mt_cellDensity` | Cell density (occupancy — fraction of chunks holding a cell) | number | 0.05 | 1 | 0.01 | 0.33 |
| `simulation_nup_radius` | NPC ring radius (nm) | number | 20 | 150 | 0.5 | 53.5 |
| `simulation_nup_cornerSpread` | Corner sub-point spread (nm) | number | 0 | 30 | 0.5 | 12 |
| `simulation_nup_ringSeparation` | Axial ring separation (nm) | number | 0 | 150 | 1 | 50 |
| `simulation_nup_linkerLengthMin` | Linker length, min (nm) | number | 0 | 30 | 0.5 | 2 |
| `simulation_nup_linkerLengthMax` | Linker length, max (nm) | number | 0 | 30 | 0.5 | 5 |
| `simulation_nup_minSpacing` | Min. NPC-NPC spacing (nm) | number | 0 | 2000 | 10 | 200 |
| `simulation_nup_curvature` | Membrane curvature amplitude (nm) | number | 0 | 2000 | 10 | 150 |

The sidebar's Simulation panel keeps the everyday choices at the
top — **Structure type**, **Frames to simulate**, **Emitter density** (a preset) and
**Physics detail** (a preset), plus a grid of **Preview PSF**, **Calib. 3D
stack**, **Load ground truth**, **Save ground truth**, **View ground truth** and **Compare to GT** — and puts the detail in collapsible
sub-groups: **Sample**, **Fluorophore**, **Background**, **Camera**, **Point spread function**,
**Ground-truth comparison** (the settings for Compare to GT); in Sample, Background, Camera and Point spread function
the rarely changed settings sit below a divider line (the point spread function's kernel grid below a second one,
*Performance*). Each has its own "more info…" popup, and every field has a
hover tip. Rows that only apply to one structure, camera type or PSF model
are shown only when they apply. After a successful "Simulate movie", **View
GT** renders the true simulated emitter positions — one point per simulated
blink — into the reconstruction panel the same way a real reconstruction is
drawn, for comparing what "Localize" actually recovers against the known
ground truth.

**In-app "more info…" popups** (synced by `tools/sync_hints.mjs` — edit here,
then run the script, never edit a `.hint` div directly):

**Sample** (`hint-simulation-type`):

<!-- HINT:simulation-type -->
<p><b>Emitter density</b> is a physical areal density — the average number of ON emitters per µm² in
any frame — independent of how finely the structure is sampled; the <b>Emitter density</b> preset at
the top of the panel writes it. <b>Labeling efficiency</b> removes that share of structure sites
before anything blinks: an unlabelled site never lights up, in any frame, as with real labels
(antibodies, SNAP/Halo, fluorescent proteins) that never reach 100% of their target. Emitters then
arrive as a Poisson process at randomly chosen labelled sites.</p>
<p><b>Structure Z range</b> is the half-height of the structure. Every simulation is 3D, so each
emitter keeps its own depth and is rendered with the PSF at that depth. For <b>Microtubules</b> it is
the optical section: only dyes within ±this of <b>Focus height</b> (nm above the coverslip, the surface
the cells lie on) are imaged. The default ±750 nm reaches past the ±500 nm or so over which an
astigmatic PSF encodes depth one-to-one; beyond that a width-based 3D fit can put an emitter on the
wrong side of focus.</p>
<p><b>Microtubules</b> is a window onto an effectively infinite, seed-addressed sample of cells
with nuclei, each carrying a microtubule network (the
<a href="https://github.com/kjamartens/insiliscope" target="_blank" rel="noopener">insiliscope</a> world model, compiled to WebAssembly).
Every microtubule is a 25 nm cylinder with the 13-protofilament lattice, and each lattice site carries
a binder + dye at a random 2–5 nm linker offset; <b>each dye is one emitter site</b>. <b>Move view</b>
(below Focus height) pans the window by the chosen step; a dye's position does not change when the
window moves, so panning back returns the same cells. Which cell field is used is set by
<b>Cell field seed</b> (0 = random; each seed starts at a fixed, well-covered view); the view offset and the cell and microtubule densities have no sidebar field —
set them from a settings file or the log terminal (<code>paramOverrides.simulation_mt_x</code> etc.).</p>
<p><b>Drift (px, total)</b> — total sample drift over the movie, in a random direction and linear in
time; 0 = none. The true drift is kept for scoring drift correction. The <b>Movie seed</b> that makes
placement, blinking, drift direction and camera noise reproducible is further down in Sample.</p>
<p><b>Nuclear pores</b> (Structure type; nuclear pore complex, NPC). Models the endogenously SNAP-tagged Nup96 nuclear pore complex (NPC) reference standard from
Thevathasan <i>et al.</i>, "Nuclear pores as versatile reference standards for quantitative
superresolution microscopy", <i>Nat. Methods</i> 16, 1045–1053 (2019),
<a href="https://doi.org/10.1038/s41592-019-0574-9" target="_blank" rel="noopener">doi:10.1038/s41592-019-0574-9</a>:
an 8-fold symmetric ring of 32 Nup96 (8 corners of 4, on a 12 nm half-circle arc), radius 53.5 nm,
two such rings 50 nm apart along the pore axis, viewed top-down (pore axis along the optical axis).
Each of the 64 attachment points carries its dye 2–5 nm away in a random direction. The NPCs are
scattered at least 200 nm apart on a gently curved membrane patch (150 nm bowl). <b>Number of NPCs</b>
is the one sidebar field; the geometry is fixed at these values and can be changed only from a
settings file or the log terminal (<code>simulation_nup_radius</code>, <code>_ringSeparation</code>,
<code>_cornerSpread</code>, <code>_linkerLengthMin/Max</code>, <code>_minSpacing</code>,
<code>_curvature</code>), following the parametrized approach of Wanninger <i>et al.</i> ("CIR4MICS"),
<i>Bioinformatics</i> 39(10), btad587 (2023),
<a href="https://doi.org/10.1093/bioinformatics/btad587" target="_blank" rel="noopener">doi:10.1093/bioinformatics/btad587</a>.</p>
<p><b>Cell field seed</b> (Microtubules) picks which cell field is simulated; the same seed
always gives the same cells and start view, and 0 picks a random one each Simulate movie. <b>Movie seed</b>: 0 gives a fresh movie every Simulate movie; any other
value makes emitter placement, blinking, drift direction and camera noise exactly reproducible, so two
runs that differ in one setting can be compared pixel for pixel.</p>
<!-- /HINT:simulation-type -->

**Fluorophore** (`hint-simulation-fluorophore`):

<!-- HINT:simulation-fluorophore -->
<p>A <b>molecule</b> activates at a random time (drawn from well before frame 0, so the movie
starts in equilibrium rather than with everything switching on at once) and then blinks: an
exponentially-distributed ON period (mean = <b>ON lifetime</b>) ends either in bleaching, with
probability <b>Bleach prob. per blink</b>, or in a dark period (exponential, mean = <b>Dark
lifetime</b>) followed by another blink. A bleach probability of 1 makes every molecule blink exactly
once (the <b>Basic</b> physics detail); the default 0.2 gives five blinks on average.
<b>Photons/emitter/frame</b> is scaled by the fraction of a frame the emitter was actually on, so a
half-frame overlap emits half the photons; <b>Photon rate spread (CV)</b> makes each blink's rate
log-normal around that value (0 = every blink equally bright). <b>Emitter density</b> keeps meaning
the mean number of emitters ON per µm² per frame whatever the kinetics — molecules simply activate
less often when each one blinks more.</p>
<p><b>Illumination</b> makes an emitter's brightness depend on where it sits, as a real beam does: a
<b>Gaussian</b> beam or a soft-edged <b>Flat-top</b> disc of <b>Beam width</b> percent of the field of
view. The field is an attenuation with peak 1, so Photons/emitter/frame and Background (photons/px)
become the values at the beam <i>centre</i> and nothing is ever brighter than what you typed; the log
reports what the profile costs on average (0.37× for a 60% Gaussian). The background is attenuated by
the same beam, which is why the detector does not simply get worse: on one scored run the
50%-detection point <i>fell</i> from 440 to 227 photons, because the background fell with the signal —
while recall went 81.6% → 78.2% and the lateral error 5.0 → 9.1 nm, both from the emitters at the edge
now being dim.</p>
<!-- /HINT:simulation-fluorophore -->

**Background** (`hint-simulation-background`):

<!-- HINT:simulation-background -->
<p><b>Background (photons/px)</b> is the mean over the whole field of view, Poisson like the signal;
the other fields only reshape it in space and time. <b>Cell contrast</b> draws a soft-edged cell that
many times brighter inside than outside (autofluorescence); it is not applied to the
<b>Microtubules</b> structure, whose real cells will drive it in a later update. A static
<b>out-of-focus haze</b> (the labelled structure's own projected density, blurred wide — a stand-in
for light from far above and below the focal plane) is set further down (<b>Out-of-focus haze</b>, <b>Haze blur σ</b>).
<b>Fade time constant</b> lets the
background bleach down to a 30% floor over the movie, which is what a temporal-median (FTM) correction
exists for. <b>Out-of-focus emitters</b> goes further: a second, blinking population on the same
structure, 0.3–2 µm out of focus (<b>Out-of-focus depth</b>), rendered with the real defocused PSF — so
it needs the Zernike PSF model, and it is the one setting here with a real cost, roughly
tripling the simulation time at a ratio of 1. Those emitters are in the movie but never in the score.
A smooth background costs the <i>detector</i> almost nothing — the band-pass removes it before
thresholding — but it costs <i>precision</i>, through the extra shot noise.</p>
<p><b>Out-of-focus haze</b> adds the labelled structure's own projected density,
blurred to <b>Haze blur σ</b>, relative to the flat/cell part — a static stand-in for light from far
above and below the focal plane.</p>
<!-- /HINT:simulation-background -->

**Camera** (`hint-simulation-camera`):

<!-- HINT:simulation-camera -->
<p><b>FOV</b> and <b>Simulated pixel size</b> set the simulated camera's square field of view and its
pixel size. The pixel size is copied into the analysis <b>Pixel size (nm)</b> after a movie is
generated; the two are separate so a mismatch can be simulated on purpose.</p>
<p><b>Read noise</b>, <b>Simulated gain/offset</b> and <b>Offset std. deviation</b>
forward-model the sensor: Gaussian read noise (σ in electrons) is added to the photon count before the
gain conversion, then a fixed per-pixel offset map is added. Simulate movie copies them into the Localisation <b>Gain</b>/<b>Camera
offset</b>/<b>Excess noise F²</b>/<b>Readout noise σ</b> fields, which stay independent afterwards, so a wrong analysis gain can be simulated too. For a clean
self-consistency test with <b>Gain/offset estimation</b>'s readout-noise field, combine read noise and
offset std in quadrature (√(read_noise²+offset_std²), offset std converted to photons via this
panel's gain) — a static per-pixel offset pattern looks identical to read noise in a single frame.</p>
<p><b>Camera type</b> picks the sensor model. <code>sCMOS/CCD</code> is the path above.
<code>EMCCD</code> sends photoelectrons (<b>Quantum efficiency</b>, plus <b>Clock-induced
charge</b>) through an electron-multiplying register, modelled as a Gamma draw: compounded with the
Poisson draw that gives the pixel variance <i>twice</i> its mean, which is the √2 excess noise a real
EMCCD has. <b>EM gain</b> only decides how far the register pushes read noise below the signal, and
<b>Bit depth</b> (both camera types) rounds ADU to whole numbers and clips at saturation. Measured on a flat field:
variance/mean = 2.00 on EMCCD against 1.08 on sCMOS at the same 100 photons/px. On a scored run the
cost was 1.34× the lateral error (5.69 vs 4.25 nm per axis) — less than the √2 the excess noise alone
would give, because the register also makes read noise negligible. When you simulate EMCCD data, set
<b>Excess noise F²</b> to 2 in Localisation settings, or the fit's own uncertainty will claim a
precision it does not have.</p>
<p><b>Simulated gain</b> and <b>Simulated offset</b> are the simulated camera's own,
separate from the Gain/Camera offset used for localization. <b>Offset std. deviation</b> is the fixed per-pixel
spread of the offset map, the static pattern a real sCMOS has. <b>Clock-induced charge</b> applies to the EMCCD model only; <b>Bit depth</b> to both: the
ADU are rounded to whole numbers and clipped at 2<sup>bits</sup> − 1.</p>
<!-- /HINT:simulation-camera -->

**Engineered PSFs and what they buy.** The Zernike basis runs to 28 terms (every mode up to
n = 6; the first 15 are unchanged, so older presets and settings files mean exactly what they
did). Three presets put astigmatism at successive orders (primary, secondary, tertiary) to stretch
the depth over which z is recoverable, and the trade is monotone — measured at 3000 photons,
5 background photons/px, 100 nm pixels:

| preset | z-CRLB at focus | single-valued z range | lateral CRLB at focus |
|---|---|---|---|
| `astigModerate` (for reference) | 10.1 nm | ±500 nm | 2.6 nm |
| `saddlePoint` | 12.6 nm | ±700 nm | 5.8 nm |
| `extendedRange` | 23.6 nm | ±1000 nm | 6.3 nm |
| `extendedRangeStrong` | 23.9 nm | ±1300 nm | 10.3 nm |

They are named for that behaviour and **not** called tetrapods: the published tetrapod and
saddle-point masks come from numerical optimisation over dozens of modes and show a four-lobed
shape these do not reproduce (measured: one lobe at focus, three at ±1.5 µm).

**Double helix** is a real phase mask rather than a Zernike sum — `simulation_psfMaskType`, added
to the pupil on top of whatever Zernike coefficients are set. It is built the way the original is:
a superposition of Gauss-Laguerre modes along the line l = 2p + 1 in the modal plane, of which
only the phase is kept (Pavani & Piestun, *Opt. Express* 16, 3484 (2008)). Those modes share a
Gouy phase that advances linearly with defocus, which is why the two lobes **rotate** with z
instead of blurring: measured 60° over ±800 nm at the default 5 modes and a waist of 1.0 pupil
radii, with the sign of z in the direction of rotation. About 11% of the light sits in the two
lobes, well below a real fabricated mask — the price of a phase-only analytic construction.
A cheaper first attempt (concentric zones of increasing vortex charge) was replaced by this one.
It was reported as "measured and rejected" in build 2026-09-20e, but that measurement ran through
the worker path while the mask was being dropped there, so it measured an unaberrated PSF and
proves nothing about it; the Gauss-Laguerre construction is here because it is the published one.

**Fitting them.** None of the Gaussian fitters here can read z from a PSF with no meaningful
width (double helix, extended depth). A PSF-model fitter (`psfmle`) and the detection-merge step
it needs are being developed separately on the `psf_fitting` branch and are not part of this
build.

**On the double helix: a mask that silently never reached the kernel.** `buildPsfPlanesParallel()` and the PSF worker each spell the optical
parameters out by hand instead of forwarding the config, and **neither listed the mask fields**,
so every kernel built through the worker pool — the default path — came back unaberrated. The
tell was there to be read earlier: six different mask settings all reported the same z-CRLB, and
a kernel built with the mask was byte-identical to one built without it. With the parameters
forwarded, the sign of z is encoded decisively: the expected log-likelihood ratio between +z and
−z at ±400 nm and 5000 photons is **516**, where an unaberrated PSF gives exactly 0.

**The yardstick: `psfZCramerRao()`.** Every PSF build now also reports the Cramér-Rao lower bound
on x, y and z, computed from the kernel itself under the current photon and background settings,
with N and background marginalised as nuisance parameters exactly as a real fit must. It asks only
how much the image changes per nanometre of defocus, so unlike `zUsableNm` — which follows
σ_y/σ_x and is meaningless for a double helix (it reports 0) — it applies to any PSF shape. No
estimator can beat it, so it is what a fitter should be judged against: the astigmatic 3D run
scored an axial median of 23.4 nm against a bound of ~10 nm, i.e. the width-based fit gives away a
factor of 2.4.

**Point spread function** (`hint-simulation-psf`):

<!-- HINT:simulation-psf -->
<p><b>PSF model</b> — <code>Zernike</code> (default) is a Gibson-Lanni + Zernike-pupil
optical model; every emitter is rendered from its kernel at the emitter's own depth.
<code>Gaussian</code> is a fixed σ = 1.3 px spot: fast, but it carries no depth information.</p>
<p><b>Aberration preset</b> (at the top of the panel) sets the objective's aberrations —
<b>None</b> (no aberrations) for plain 2D data — astigmatism (the standard way to encode
depth), coma, spherical, trefoil or a realistic mix, at a few strengths — order-of-magnitude values,
not calibrated ones. <b>Saddle point</b> and <b>Depth ±1 µm</b>/<b>Depth ±1.3</b> stack astigmatism at higher orders
to lengthen the depth range over which z is readable, at the cost of precision at focus.
<b>NA</b> and <b>Wavelength</b> set the objective and the dye. The pupil is turned into an image with
a chirp-Z transform, which matches an ideal Airy disk out to the edge of the kernel. The refractive
indices, emitter depth, working distance and a custom Zernike vector follow further down; the
kernel numerics under Performance.</p>
<p><b>Preview PSF</b> (top of the panel) builds this (cached) kernel and shows it as a z-scrollable
stack in the raw panel: its z-plane slider takes the place of the Frame slider, and Contrast
stretches each plane to its own range (Auto) until you move a handle. A changed PSF setting updates it
at the same z. Click it again (<b>Hide
PSF</b>) to return to the movie; <b>Calib. 3D stack</b> renders a bead z-stack from the same kernel and fills in
the 3D calibration fields. Both need the Zernike model. With <b>Use GPU acceleration</b> checked, the per-frame splat and camera noise
of both run on the GPU (4–17× faster than the CPU workers on an integrated laptop GPU), drawing
exactly the same random numbers as the CPU. FFT phase-shift placement and the Gaussian PSF model
always run on the CPU.</p>
<p>Zernike model: <b>Sample</b>/<b>immersion refractive index</b> and <b>Emitter depth into
sample</b> (where the focal plane sits above the coverslip) set the depth-induced aberration; the focal
shift is compensated, so the kernel's z range is centred on the emitter's actual focus. <b>Working
distance</b> is the Gibson-Lanni model's nominal coverslip-to-objective distance. <b>Custom Zernike</b>
overrides the aberration preset with 15 or 28 comma-separated milliwave coefficients (OSA indices 0–14
or 0–27; 1000 = one full wave).</p>
<p><b>Performance</b> (Zernike model). <b>PSF z range</b> is the half-range of the kernel's z stack;
keep it at least as large as Structure Z range, since emitters outside it are clamped to the nearest
plane. <b>PSF z step</b> is the plane spacing: each emitter uses the nearest plane, so its depth is
quantized to ± half the step (2.9 nm RMS at 10 nm). <b>PSF lateral oversampling</b> and <b>PSF kernel
width</b> set the kernel's resolution and size; light outside the kernel is lost. <b>PSF placement
interpolation</b> sets how an emitter's exact sub-pixel position is read off the oversampled kernel
before it is summed (photon-conserving) down to camera pixels: cubic (default), linear, nearest, or an
exact but slow FFT phase shift kept for comparison.</p>
<!-- /HINT:simulation-psf -->

**Section overview** (`hint-simulation`, the popup under the top-level fields):

<!-- HINT:simulation -->
<p>"Simulate movie" builds a fully synthetic ground-truth stack — emitters on a labelled 3D structure,
physically modelled blinking, a vectorial PSF, background and a camera noise model — for validating
and teaching the rest of the pipeline against known-correct answers.</p>
<p>The top of the panel holds the everyday choices: <b>Structure type</b>, <b>Frames to simulate</b>, <b>Aberration
preset</b> (Zernike PSF model; <b>None</b> for 2D data, an astigmatism or extended-depth
preset for 3D localization — details under Point spread function), <b>Emitter density</b> (a preset; the exact value is under
Sample) and <b>Physics detail</b>. <b>Frames to simulate</b> has no upper limit: the movie takes 4 bytes per
pixel per frame in memory (a 5000-frame, 128×128 movie ~330 MB) plus roughly 0.4 kB per blink, so Simulate movie refuses a movie over the memory
budget (Memory, rotation, GPU &amp; streaming) and warns from 1 GB, with the TIFF size Save sim. movie
would write. Physics detail is a preset for how much physics — and compute — the simulation
spends: <b>Basic</b> blinks every molecule once at constant brightness on a flat, dark background;
<b>Realistic</b> adds repeated blinking with bleaching, brightness spread, a fading background and
out-of-focus haze, at almost no cost; <b>Full</b> also adds blinking out-of-focus emitters rendered with
the defocused PSF, roughly doubling the time. It only writes fields under Fluorophore and Background,
and editing any of them switches it to Custom.</p>
<p>The buttons: <b>Preview PSF</b> shows the PSF kernel as a z-stack in the raw panel; <b>Calib. 3D
stack</b> simulates a bead z-stack from the same kernel for 3D calibration; <b>Save ground truth</b> writes the
simulated movie's ground truth (every blink with position, z, on/off times and photons, plus the simulated drift) as a
JSON file, and <b>Load ground truth</b> attaches such a file to the movie now loaded (for example the TIFF from Save sim.
movie in a later session; same size, not rotated or cropped), so View ground truth and Compare to GT work on it again
with identical scores (<b>Load data</b> accepts the file too); <b>View ground truth</b> shows the
true emitter positions of the last simulated movie in the reconstruction panel; <b>Compare to GT</b>
scores a Localize result against them (settings under Ground-truth comparison); <b>Show movie</b>
brings the last simulated movie and its ground truth back after Calib. 3D stack or a crop replaced it
(it stays in memory until the next Simulate movie or a loaded movie); <b>Save sim. movie</b>
saves the simulated movie (or bead stack) as a 16-bit TIFF with its pixel size and frame time, and a
movie's ground truth as a CSV: one row per emitter per frame it was on, with its position in the
movie (drift included) and without the drift, z, photons in that frame and molecule id, in the same
units and frame numbering as <b>Save data</b>. Loading the TIFF back gives exactly the same
frames.</p>
<p>The sub-groups hold the detail: <b>Sample</b>, <b>Fluorophore</b>, <b>Background</b>,
<b>Camera</b>, <b>Point spread function</b> and <b>Ground-truth comparison</b>, each with its own "more info…". In
Sample, Background, Camera and Point spread function the everyday settings come first and the rarely changed ones follow
below a divider line (the point spread function's kernel grid below a second one, <b>Performance</b>). Every field
also has a hover tip.</p>
<!-- /HINT:simulation -->

`dens` is a **physical areal density** (ON emitters/µm²/frame), not tied to
how densely the internal ground-truth structure (`buildStructure()`) happens
to sample candidate points. Emitters arrive as a Poisson process over the
whole field of view at randomly chosen structure sites; each turns on
**exactly once** (no repeated blinking) — a fractional start time (drawn
from up to 5×`simlifetime` before frame 0, so the exponential's early tail
can already be mid-event at frame 0) and an exponentially-distributed ON
duration (mean = `simlifetime`). `phot` is per-emitter, per (fully-occupied)
frame — an emitter's actual output in a given frame scales by its overlap
fraction with that frame, so e.g. a half-frame overlap emits half `phot`.
`simbg` is a **per-pixel** rate (every pixel gets `simbg` photons of
background independently, every frame — not a total budget spread across
the frame), Poisson like the signal.

The forward **camera model** — decoupled from the fit-side `gain`/
`camoffset` (the [Export](#export-params) fields), so
simulated ground truth and the fit's assumed camera can be matched (for a
clean self-test) or intentionally mismatched (to test robustness) — applies,
per pixel, in this order: Poisson shot noise on (background + PSF signal) →
Gaussian read noise (`simulation_readnoise`, electrons) added before the
gain conversion → `simulation_gain` converts photons+read-noise to ADU → a
**fixed per-pixel offset map** (`simulation_offset` mean, `simulation_offset_std`
Gaussian spread, generated once per stack and reused every frame — modelling
real sensor fixed-pattern offset noise) is added → clamped ≥ 0.

`simulation_cameraType` = `emccd` replaces the first two steps with an EMCCD sensor:
photons → photoelectrons (`simulation_qe`) plus `simulation_cic` spurious electrons, Poisson →
the electron-multiplying register as a Gamma(shape = electrons, scale = 1) draw → read noise
referred back through the register (`simulation_readnoise`/`simulation_emGain`) → integer ADU,
clipped at 2^`simulation_bitDepth` − 1. Compounding Poisson with Gamma gives a variance of
**twice** the mean — the √2 excess noise factor a real gain register has (Hirsch et al.,
*PLoS ONE* 8(1):e53671, 2013) — measured here as variance/mean = 2.00 against 1.08 on the sCMOS
path at 100 photons/px. Scale 1 rather than a literal EM gain in electrons is a deliberate
normalisation: it keeps `simulation_gain` meaning one thing end to end (photons/ADU) and keeps
ADU comparable between the two sensor types, so `simulation_emGain` matters only where it
physically does at these settings — by how far it pushes read noise below the signal.

On the analysis side, `cameraExcessNoise` (F²) tells the fitter about it: `runCore()` hands the
fitters `gain/F²` and scales the returned photon counts back by F², so positions are unchanged,
photon counts stay in real photons, and the CRLB (`lpx`/`lpy`/`lpz`) widens by exactly √F² —
which is what makes it honest. Measured on one scored run (3000 photons, uniform 3D): the EMCCD
cost 1.34× the lateral error of the sCMOS path (5.69 vs 4.25 nm per axis — less than √2, because
the register also makes read noise negligible), and the CRLB's coverage of that error went from
0.66 at F² = 1 to 0.93 at F² = 2. Leaving F² at 1 on EMCCD data does not change where the
molecules land; it makes the reported precision claim about 30% better than the truth.
`simulation_pxnm` is this panel's own pixel size (kept separate from the
shared `pxnm` render/load control so **Simulation 2D-3D SMLM** is
self-contained); the shared `pxnm` control is synced to it automatically
after a stack is generated, so the scale bar / a re-run config stay
consistent. Ground-truth emitter events (`x,y,tStart,tEnd,photonsTotal`) are
stored in `groundTruthEvents` for comparison against recovered
localizations. `driftpx` (as before) accumulates linearly over all frames in
a random direction; the true per-frame drift is stored (`simTrueDrift`) for
scoring drift correction. See the **simulation** module.

### Ground-truth scoring (`validation`) {#validation-params}

*Module:* **validation** — see [§2](#validation).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `validation_matchRadius` | Match radius (nm) | number | 20 | 2000 | 10 | 250 |
| `validation_zBins` | Score z bins | number (int) | 4 | 100 | 1 | 20 |
| `validation_minPhotons` | Score: min photons/frame | number | 0 | 100000 | 10 | 300 |
| `validation_border` | Score: edge exclusion (px, -1 = auto) | number (int) | -1 | 100 | 1 | -1 |
| `validation_crowdRadius` | Score: crowding radius (nm) | number | 0 | 5000 | 10 | 300 |
| `validation_preset` | Convention | enum | `webSMLM`, `challenge2016`, `custom` | | | `webSMLM` |
| `validation_matchMode` | Score: matching | enum | `lateral`, `cylinder3D` | | | `lateral` |
| `validation_axialTol` | Score: axial tolerance (nm) | number | 20 | 5000 | 10 | 500 |
| `validation_photonMode` | Score: photon threshold | enum | `absolute`, `quantile` | | | `absolute` |
| `validation_photonQuantile` | Score: dimmest % not counted | number | 0 | 90 | 5 | 25 |
| `validation_borderMode` | Score: edge handling | enum | `dontcare`, `exclude` | | | `dontcare` |

**In-app "more info…" popup** (`hint-validation` in `webSMLM.html`, the
**Ground-truth comparison** sub-section of Simulation; synced by `tools/sync_hints.mjs` —
edit here, then run the script, never edit the `.hint` div directly):

<!-- HINT:validation -->
<p><b>Compare to GT</b> (the button at the top of Simulation) compares a Localize result against the simulator's own ground truth — so it works only on data made with <b>Simulate movie</b> in this session. It reports detection (recall, precision, Jaccard), lateral and axial error against true depth, a per-molecule view, and the depth range over which at least half the emitters are found.</p>
<ul>
  <li><b>Convention</b> — webSMLM's own rules (default), or the SMLM Challenge 2016 assessment rules so the numbers can be laid beside published ones. Pick <b>Custom…</b> to set the individual rules yourself.</li>
  <li><b>Match radius</b> — how close (laterally) a localization must be to a true emitter in the same frame to count as its detection. Matching is lateral-only by default, so the axial error being measured cannot bias its own pairing.</li>
  <li><b>Min photons/frame</b> and <b>Edge exclusion</b> — emitter-frames too dim, or too close to the edge, to be found are "don't care": detecting one is not a false positive, missing one is not a miss.</li>
  <li><b>Crowding radius</b> splits the result into isolated and crowded emitters; <b>Score z bins</b> sets the depth resolution of the plots.</li>
</ul>
<p>The raw-panel toggle cycles the plot between z error vs depth, fitted vs true z, Jaccard vs depth, the lateral and axial (signed) error histograms, recall vs photons, Jaccard vs match radius, fitted vs true photons, and measured precision vs the reported CRLB and the theoretical CRLB (the best any localiser could do on these emitters, from the true PSF, photons, background and camera, so it also shows for phasor, which reports no CRLB). Each plot's legend names every mark; a box in its corner gives the numbers and how to read it. Median and percentiles are the headline numbers, not RMSE — the axial error has heavy tails. Set Localisation <b>Gain</b>/<b>Camera offset</b> to the simulated camera's values, or photometry and the CRLB comparison measure that mismatch instead of the fitter.</p>
<!-- /HINT:validation -->

**Match radius** is how close, laterally, a localization must be to a
ground-truth emitter in the same frame to count as its detection. 250 nm is
a couple of PSF widths: loose enough not to reject genuine but imprecise
localizations, tight enough not to pair unrelated emitters at the densities
the simulator produces. **Score z bins** splits the true-z axis for the
bias/RMS curve — too few hides where accuracy falls off, too many leaves
each bin too sparse to mean anything.

### Localisation (`detect`) {#detect-params}

*Module:* **detect** — see [§2](#detect).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `detFilter` | Detection filter | enum | — | — | — | `wave` (options: `wave`, `dog`, `box`) |
| `detection_wavelet_thr` | Wavelet threshold (k·σ_noise) | number | 1 | 8 | 0.5 | 4 |
| `detection_DoG_thr` | DoG threshold (k·σ_noise) | number | 1 | 8 | 0.5 | 4 |
| `detection_noise` | Noise estimate (wavelet and DoG): where background and σ_noise come from | enum | — | — | — | `mean` (options: `mean`, `median`) |
| `detection_box_thr` | Uniform box filter threshold (intensity) | number | 0 | 65535 | 1 | 25 |
| `detection_DoG_exactbp` | Exact band-pass (DoG only) | bool | — | — | — | false |
| `psf` | σ_PSF — PSF width (px) | number | 0.8 | 5 | 0.1 | 1.3 |
| `winr` | Fit radius (px) — window size = 2·winr+1; **no page control**, mirrors `winr2d`/`winr3d` below — see [§2](#fit) | number (int) | 2 | 20 | 1 | 3 |
| `winr2d` | Fit radius 2D (px) | number (int) | 2 | 10 | 1 | 3 |
| `winr3d` | Fit radius 3D (px) — max 20 for engineered PSFs (double helix, extended depth) | number (int) | 2 | 20 | 1 | 4 |

The in-app "more info…" popup for these fields (`hint-detectfit`) is shared
with **Fit** below — one popup covers `liveUpdate` through `winr` as a
single control group in the sidebar.

### Localisation (`fit`) {#fit-params}

*Module:* **fit** — see [§2](#fit).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `method` | Fit method | enum | — | — | — | `gaussmle` (options: `phasor`, `phasor3d`, `gaussls`, `gaussmle`, `mle3d`, `gaussmleEll` — UI labels "Phasor 2D", "Phasor 3D", "LSQ 2D", "MLE spherical", "MLE elliptical", "MLE rotated") |
| `localize3D` | 3D localisation | bool | — | — | — | true (only shown/meaningful for `mle3d`/`gaussmleEll` — see §2/fit) |
| `fitFirstFrame` | First frame (1-based, inclusive) | number (int) | 1 | — | 1 | 1 |
| `fitLastFrame` | Last frame (1-based, inclusive) | number (int) | 1 | — | 1 | `Infinity` (blank field — see below) |
| `mleEps` | MLE convergence tolerance (px) | number | 1e-6 | 0.1 | 0.0001 | 0.001 |
| `shapeTest` | Shape test | bool | — | — | — | true (MLE methods only — see §2/fit) |
| `shapeTestThr` | Min. log-lik. ratio | number | -20 | 0 | 0.1 | -1 |
| `ftmEnabled` | Temporal median filtering | bool | — | — | — | false |
| `ftmWindow` | Window size | number (int) | 3 | 2000 | 1 | 50 |

**In-app "more info…" popup** (`hint-detectfit` in `webSMLM.html`, shared
with **Detect** above, and now also **export**'s own Gain/Camera offset
fields (merged in — see that section's own note below, there is no
separate `hint-export` any more); synced by `tools/sync_hints.mjs` — edit
here, then run the script, never edit the `.hint` div directly):

<!-- HINT:detectfit -->
<ul>
  <li><b>Gain (photons/ADU)</b>/<b>Camera offset (ADU)</b> convert every pixel to true photon units before fitting — with gain 1 the exported “intensity [photon]” is really <b>ADU</b> (analog-to-digital unit, the camera's raw pixel count before any photon conversion), and the uncertainty column (∝ 1/√N) is not physically meaningful. A single scalar gain suits <b>EMCCD</b>; on <b>sCMOS</b> gain, offset and read noise vary per pixel, so a scalar is only an approximation — see <code>docs/REFACTOR_PLAN.md</code>. <b>Get estimate</b> fills both fields in from a PCFO estimate (the same as <b>Estimate</b> under Gain, offset &amp; 3D calibration) — it never runs on its own, so these fields keep whatever you last set until you click it.</li>
  <li><b>Excess noise F²</b> — 1 for sCMOS/CCD, 2 for an EMCCD at high gain, whose gain register makes each pixel's variance F² times its mean. The fit then runs in F²-photon units: positions do not move, photon counts stay in real photons, and the reported precision widens by √F² to match the real spread.</li>
</ul>
<p><b>Fit method</b> — σ_noise below is the spread of the filtered image, not the PSF width.</p>
<ul>
  <li><b>Phasor 2D/3D</b> — closed form, no iteration: the fastest fit (about 2–3× faster per candidate than MLE spherical on the CPU), though a whole Localize takes about as long, because detection and reading the movie then set the time. No per-localization uncertainty; 3D needs a phasor-magnitude calibration.</li>
  <li><b>LSQ 2D</b> — a Gaussian fitted by ordinary least squares; slightly better precision than phasor at nearly its speed.</li>
  <li><b>MLE spherical</b> (default) — a Gaussian fitted by maximum likelihood (MLE): Poisson-optimal, one symmetric σ, reports a real CRLB uncertainty; cost ≈ LS.</li>
  <li><b>MLE elliptical</b> / <b>MLE rotated</b> — the same with independent σx/σy (axis-aligned, or at a rotation angle) instead of one symmetric σ; see <b>3D localisation</b> below.</li>
</ul>
<p><b>3D localisation</b> (only shown for the two elliptical methods above) — <b>checked</b> (default): a free rotation angle recovered per emitter, plus z from a loaded calibration, same as <b>MLE elliptical</b>. <b>Unchecked</b>: a calibration-free fit with no z — for <b>MLE elliptical</b> this is a plain 2D elliptical fit; for the rotated method the angle is instead fixed to the sSMLM pairing step's own dispersion bearing (Pairing of localisations → Primary angle).</p>
<p><b>Fit radius 2D</b>/<b>Fit radius 3D</b> set the fit window half-width used for a 2D vs. a genuinely 3D fit respectively — whichever one is relevant switches in automatically as you change method/<b>3D localisation</b>, so there's no separate "current Fit radius" field to keep in sync by hand.</p>
<p><b>Shape test</b> (MLE methods only, on by default) drops a fit whose shape does not match the Gaussian model: the mean log-likelihood ratio per pixel over the fit window (Smith et al. 2010, Stirling form) must be at least <b>Min. log-lik. ratio</b>. A correct single-emitter fit scores about −0.5 whatever its photons or background, so the default −1 leaves a wide margin; a second emitter reaching into the window, or a PSF the model does not describe, scores far lower. Mostly it removes windows with a neighbour in reach, not pairs closer than a fixed distance. sCMOS read noise (<b>Readout noise σ</b> under Gain, offset &amp; 3D calibration) is allowed for; for an aberrated PSF fitted with a Gaussian (astigmatism, double helix) switch it off. The score is kept as <code>llr</code> in the table and CSV. It assumes photon units: it is greyed out and not applied while Gain is 1 and Camera offset 0, and a camera that is set but wrong makes it skip itself and untick the box (the log says so) rather than dropping every fit.</p>
<p><b>Detection filter</b> — Wavelet and DoG both band-pass the frame (suppress smooth background, enhance PSF-sized spots); candidates are local maxima above <b>k·σ_noise</b> (of equal neighbouring pixels, as in a saturated spot, only one counts). The three filters respond very differently, so <b>re-tune the threshold</b> when switching between them.</p>
<p><b>Noise estimate</b> (Wavelet and DoG) — <b>Mean and SD</b> (default) takes background and σ_noise from all filtered pixels, spots included, so many or bright spots raise the threshold and dim ones are missed. <b>Median</b> uses the median and the lower half of the distribution, which spots hardly change: more dim spots in crowded frames. Start at k = 5 (with <b>Temporal median filtering</b> at 7) and compare. In a frame with a small bright area it also finds the outline of that area.</p>
<ul>
  <li><b>Wavelet</b> (default) — the à trous cubic-B-spline wavelet used by ThunderSTORM: no σ (scale is fixed by the wavelet levels), roughly 2× faster to filter, and the recommended choice.</li>
  <li><b>DoG</b> — a band-pass made of a difference of Gaussians whose scale is tuned by σ_PSF; its <b>Exact band-pass</b> option replaces the fast box approximation of the background with a true Gaussian (~2× slower, but exactly reproducible — on the GATTA-PAINT test stack it changes 0.38% of detections).</li>
  <li><b>Uniform box</b> — a difference of two box (uniform) averages sized off σ_PSF, following Huang, Schwartz, Byars &amp; Lidke (2011); unlike the other two it thresholds on a plain <b>intensity</b> value, not k·σ_noise, so its default (25) needs re-tuning to your camera's counts.</li>
</ul>
<p><b>Temporal median filtering</b> (FTM) is a per-pixel background correction — for a given frame, each pixel's value across a <b>window</b> of nearby frames (centred on that frame; clamped, not shrunk, at the very first/last few frames, so every frame still gets a full-width window) has its <b>median</b> subtracted — a robust estimate of that pixel's slowly-varying background at this point in time. Since a blinking emitter occupies far less than half the window at any one pixel, the median tracks the background, not the signal, so what's left after subtraction is mostly signal above background. Checking this box:</p>
<ul>
  <li>Adds a <b>raw / FTM-corrected</b> toggle next to the raw panel title, computing the correction live for whichever frame you're scrubbed to.</li>
  <li>Makes <b>Localize itself run on FTM-corrected frames</b> — processed in worker-parallel chunks when a worker pool is available, main-thread otherwise; either way the whole stack is never held twice (raw + corrected) in memory at once.</li>
</ul>
<p><b>Values that would go negative after subtraction are floored at the camera offset instead</b> (a background estimate briefly above the true noise floor is expected, not an error) — this keeps the corrected pixel in the same units the fit's own gain/offset conversion expects, so photon counts aren't double-corrected. It's still <i>not</i> quite the same noise distribution the fit functions otherwise assume (Poisson-MLE in particular models a Poisson-distributed background around some positive mean; a hard floor truncates that slightly, which can bias fitted background/photon counts and reported uncertainty low in very dim regions). Choose the <b>window size</b> so the "signal occupies less than half the window" assumption above actually holds for your data (too small and the median starts tracking — and cancelling — real signal); the loaded stack must have at least that many frames.</p>
<p><small>The technique originates with
<a href="https://doi.org/10.1038/nmeth.2448" target="_blank" rel="noopener">Nieuwenhuizen et al.,
<i>Nat. Methods</i> 10, 557–562 (2013)</a>; ported here from the Hohlbein Lab's own newer
implementation, <a href="https://github.com/HohlbeinLab/FTM2" target="_blank" rel="noopener">FTM2</a>
(<a href="https://doi.org/10.1098/rsta.2020.0164" target="_blank" rel="noopener">Jabermoradi et al.,
<i>Phil. Trans. R. Soc. A</i> 380(2220), 20200164, 2022</a>).</small></p>
<!-- /HINT:detectfit -->

**Fit radius, and why `winr` itself has no page control.** `winr` is the
value every fitter actually uses; `winr2d`/`winr3d` are the two fields
actually shown in the sidebar, and `applyWinrDefault()` (MODULE: pipeline)
keeps `winr` mirroring whichever one is relevant as the 2D/3D context
changes (`currentIs3d()` — real z coming out, not just a 3D-capable method
selected: `mle3d`/`gaussmleEll` with **3D localisation** unchecked still
counts as 2D here). A symmetric 2D PSF at this codebase's typical σ_PSF
(~1.3 px) is well-fit by a narrower window than an astigmatic 3D PSF, whose
elongated axis needs more pixels not to get truncated/biased near the edges
of the calibrated z-range — one global default couldn't serve both well.
`winr`'s own sidebar row is present in the DOM (`style="display:none"`) but
never shown — kept only so the existing PARAMS/live-preview/worker wiring
built around `$('winr')` needs no changes; edit **Fit radius 2D**/**Fit
radius 3D** directly instead; they now double as "the active value for that
mode", not just a remembered default for a separate visible field (dropped
in v0.12.1-dev once having all three on screen at once — reported — read as
confusingly redundant, since two of the three always showed the identical
number anyway). The auto-apply is still internally **non-clobbering** (only
overwrites `winr` if its current value still equals whatever the mechanism
itself last wrote there, tracked in `_winrAutoSetValue`) — with no UI path
left to manually edit `winr` itself, this now just means editing the
*inactive* one of `winr2d`/`winr3d` has no visible effect until you actually
switch into that context, which is what you'd want. This whole mechanism is
also a real fix for a reported issue: `winr` used to *also* set the
accept/reject drift tolerance every fitter applies (see the next paragraph)
— changing it to get more/less fit context silently changed how strict that
gate was too, with a non-obvious, data-dependent direction. Headless
`analyze()` callers set `winr` directly in `config`, same as always (still
a real, settable field, just without a page control — the same convention
[§3](#fit-params) already uses for parameters with no dedicated control) —
the auto-apply mechanism is interactive-UI-only, with no headless
equivalent (matching every other `updateMethodUI()`-driven auto-default,
e.g. the LUT auto-selection).

**The accept/reject drift gate no longer depends on Fit radius at all.**
Every fitter (`gaussianFit`, `gaussianFitElliptical`, `gaussianMLEspheric`,
`gaussianMLEelliptic`, `gaussianMLEellipticangled`) rejects a converged fit
whose position drifted too far from its seed — previously bounded by `r`
(Fit radius itself), so widening the window to feed a fit more background
context also loosened (or, via harder convergence in a busier/crowded
window, sometimes effectively tightened) how strict that rejection was, a
real reported confusion: the same visual set of spots gave different
accepted counts at Fit radius 3 vs 4, with no reliable direction. The bound
is now `FIT_MAX_DRIFT_SIGMA_MULT` (2) times the *seed* σ_PSF — never the
fit's own output sx/sy, which would be circular — a physically meaningful
"did this converge near where it should" test that's independent of window
size. A shared internal constant, not a live setting, since all 5 fitters
are stringified into the detect/fit worker and a genuinely tunable value
would need threading through that worker's own dispatch protocol; could
become a real `PARAMS` entry later if 2× ever proves wrong for real data.
The GPU fits apply the same bound.

`fitLastFrame` defaults to `Infinity`, not a finite placeholder: an
`<input type=number>` sanitizes a non-finite value to a blank field, and a
blank field reads back (via `paramValue()`'s `isFinite` fallback) as "the
whole stack" — so if `initScrub()`'s per-load reset were ever skipped, or a
user manually clears the field, the safe fallback is no restriction, never a
silent restriction down to (near-)nothing. Both fields reset to `1`/the
loaded stack's frame count on every new load. Restricting the range means
the skipped frames are never even fetched/decoded, not just excluded from
the result afterward — see the **pipeline** module / `runCore()`.

**`ftmEnabled`/`ftmWindow` — temporal median filtering (FTM)** — see the
popup above for what checking it does (the raw/FTM-corrected toggle,
`rawFtmBtn`, and Localize itself running on corrected frames). Both share
the same underlying correction: for a given frame, each
pixel's value across a `ftmWindow`-frame window of context (centred on that
frame; clamped, not shrunk, at the two ends of the stack, so every frame
still gets a full-width window) has its **median** subtracted, then
**floored at `camoffset`** (not 0) and has `camoffset` added back — see
"gain/camoffset interaction" below for why. Requires the loaded stack to
have at least `ftmWindow` frames — falls back to raw data, with a logged
warning, otherwise. Can be checked at any time — before, during, or after
loading a stack — with no load-time coupling.

An earlier design ran this once over the *whole* stack right after loading
and replaced `stack` itself; it was reverted because it needed the raw and
corrected copies fully materialized in memory at the same time, which
doesn't work for a stack too big to hold both — see
`docs/REFACTOR_PLAN.md`. Both current paths avoid that by never holding
more than a bounded amount of raw/corrected data at once:

- **Scrubbing preview** (`ftmFrame()`/`ftmFrameParallel()`) computes exactly
  one frame at a time, fetching only that frame's own `ftmWindow`-wide
  context. Parallelizes **spatially** across the worker pool (row bands, no
  overlap/border margin needed, since each pixel's computation depends only
  on its own value across the context window, never on neighbouring
  pixels). Measured (500-frame synthetic stacks, window 50, 8 workers): ~23
  ms at 128×128, ~35 ms at 256×256, ~130 ms at 512×512, ~510 ms at
  1024×1024 — fine for occasional scrubbing at smaller frame sizes, but
  noticeably laggy for rapid dragging on large frames. `showFrame()`
  substitutes the corrected frame in place of the raw one (via
  `rawFtmView`, the toggle's on/off state) before running the same
  detect/live-preview logic every other branch already uses — ROI boxes
  and live-fit crosshairs on the corrected preview reflect it too. The raw
  panel **title stays fixed at "Raw frame"** regardless of the toggle
  state — only the button's own label changes; unchecking `ftmEnabled`
  hides the button and resets the toggle back to raw.
- **Localize** processes the stack in **chunks**, sized from the
  `chunkmb` "Stream heap chunk" budget (half of it, since a chunk's raw
  context and corrected output are both resident at once) rather than a
  fixed constant, so chunking scales with frame size and the user's own
  memory tuning. Two implementations share the same per-pixel sliding-
  window median algorithm (`ftmSeriesGlobal` — O(window) per step, not a
  full resort), chosen by whether `runCore()` is using the worker pool at
  all for this Run:
  - **No worker pool** (`makeFtmStack()`): wraps the stack so its existing
    serial frame-fetch calls transparently receive FTM-corrected data,
    chunked and cached so a run of nearby requests is served from one
    chunk computation instead of redundantly re-fetching/re-sorting
    nearly the same context each time. Runs on the main thread — nothing
    else is contending for it in this path.
  - **Worker pool in use**: a dedicated **barrier-phased loop** inside
    `runCore()`, alternating a full-pool-parallel **FTM-correction phase**
    (`ftmChunkParallel()`, row-band split, same reasoning as the scrubbing
    preview) with a full-pool-parallel **detect/fit phase** (the same
    frame-batch dispatch the non-FTM path uses) for each chunk in turn,
    with a hard barrier between the two phases on every chunk — the pool
    is never asked to do both jobs at once. This matters because each
    worker has exactly **one** `onmessage` slot, not a job queue: without
    the barrier, an FTM-correction reply and a detect/fit reply could
    clobber each other's handler mid-flight.

  Both implementations need to fetch a *little* more context than
  `±ftmWindow/2` around a chunk's core frames whenever that chunk's core
  range comes close enough to either end of the **whole stack** (not the
  Run's own `fitFirstFrame`/`fitLastFrame` range) that a frame's own
  window would otherwise be clamped further than the chunk's own edge
  padding accounts for — the same per-frame clamp `ftmSeriesGlobal`
  applies internally, just computed once for the chunk's own worst-case
  frame instead of the chunk's own start/end. Without it the
  last frames of a stack lose part of their background window, which biases
  their photon counts by a few percent (test: `tests/cpu/test-ftm-median.mjs`).

  **Memory**: `chunkmb`'s `/2` split assumes only a chunk's raw context and
  corrected output need to coexist — true for the FTM-correction phase
  itself, but the barrier-phased worker loop used to keep the (by then dead)
  context array reachable through the *following* detect/fit dispatch phase
  too (same `while`-loop iteration/closure), which has its own separate
  memory cost (structured-clone `postMessage` per batch) — so real peak
  memory could run over the intended `chunkmb` budget for the back half of
  every chunk. Root cause of a real mobile OOM at `chunkmb=1000` (§3's
  default moved back to 500 after this was found); fixed by dropping the
  context reference the moment the corrected output is in hand, before the
  detect/fit phase's own allocations start. `runCore()` also logs an
  estimated peak-memory figure right after the chunk-size line (`~chunkmb`
  MB for FTM's own working set, plus the already-decoded stack's size if
  `memgb` let the whole thing cache in RAM — a **separate** budget that
  adds on top of `chunkmb`, not a shared ceiling with it) with an advisory
  above ~800 MB combined — gated on `memBudgetGB` (the opt-in Total memory
  budget) staying at/below 8 GB, OR still at its own unset default (nobody's
  told us they have headroom yet), so a desktop user who's deliberately
  raised it past 8 GB isn't nagged every Run once they've already said they
  have headroom.
  This is visibility only, not prevention: a mobile tab killed for memory
  pressure gets **no** JS-visible error at all (no exception, no `onerror`,
  the page just reloads blank) — there is no reliable way to detect or head
  off an OOM kill from inside the page, only to avoid approaching the
  ceiling in the first place and explain what happened when a Run
  mysteriously stops with no further log line.

Runs on raw ADU data in both paths, before gain/camoffset conversion
inside the fit functions. Those functions convert every pixel via
`(raw−camoffset)×gain`; since FTM-corrected pixels are *already*
background-subtracted, floor-at-0 would let that conversion subtract
`camoffset` a **second** time, systematically undercounting photons by
`camoffset×gain`. Flooring/re-adding `camoffset` instead (see above)
makes the fit's own `−camoffset` cancel back out, leaving just `×gain` on
the true signal-above-background — floored at 0 in photon space, same as
intended. The floor is still not quite the same noise distribution the
Poisson-MLE fitters otherwise assume (which models a Poisson-distributed
background around some *positive* mean), which can bias fitted
background/photon counts and reported uncertainty low in very dim
regions.

**Log output**: when FTM is active, a Run's log gains a
`Temporal median filtering ON (window=N) — Localize runs on FTM-corrected
frames.` line up front, and the timing breakdown gains an `FTM filter` line
— wall time spent computing chunks, not time spent waiting on another
already-in-flight chunk (serial path) or on the barrier-phased pool
(worker path) — alongside `frame access`/`detect`/`fit`, also returned as
`timings.ftmMs` from `runCore()`. In the worker path, the `↑ N workers ·
X% utilisation` line covers the detect/fit phase only (its wall-clock
denominator excludes the separately barrier-phased FTM stage, which is
reported on its own line instead) — folding the two together would make a
run with substantial FTM time look artificially starved.

### Gain, offset & 3D calibration (`fit`, `3D calibration`) {#pcfo-params}

*Modules:* **fit** ([§2](#fit)) and **3D calibration** ([§2](#3d-calibration)).

Gain and offset estimation (PCFO), from the recording to be analysed:

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `pcfoFrames` | Frames sampled (loc. data) | number (int) | 1 | 5000 | 10 | 200 |
| `pcfoK` | k_thresh (spatial freq.) | number | 0.1 | 1 | 0.05 | 0.9 |
| `pcfoRnstd` | Readout noise σ (e⁻) | number | 0 | 200 | 0.01 | 2.89 |

3D calibration, from a bead z-stack; **First frame calibration file** and **Last frame calibration file**
(`calFirst`/`calLast`) are not `PARAMS` entries, as they belong to the loaded stack:

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `calStep` | Calibration z-step (nm) | number | 0.1 | — | 1 | 10 |
| `calRef` | Calibration z = 0 reference frame (0 = auto) | number (int) | 0 | — | 1 | 0 |
| `calFixedXY` | Fix bead x,y | bool | — | — | — | false |

**In-app "more info…" popup** (`hint-calibration` in `webSMLM.html`; synced by
`tools/sync_hints.mjs` — edit here, then run the script, never edit the
`.hint` div directly):

<!-- HINT:calibration -->
<p><b>Gain and offset</b> (upper fields, <b>Estimate</b>): estimates camera gain (photons/ADU) and offset (ADU) directly from the loaded stack via the
Rieger–Heintzman photon-conversion-factor method (PCFO; Heintzmann, Relich, Nieuwenhuizen, Lidke &amp;
Rieger, <a href="https://arxiv.org/abs/1611.05654" target="_blank" rel="noopener">arXiv:1611.05654</a>) —
no separate calibration acquisition needed. Tiles a sample of frames, measures mean signal vs.
high-spatial-frequency (noise-only) variance per tile, and fits gain/offset by linear regression, and
draws a diagnostic signal-vs-noise-variance scatter + fitted line (R²) on the raw panel so the underlying
linearity assumption can be checked visually rather than trusted blindly. Tiles far from the line (hot
pixels, saturation) are left out of the fit and drawn in grey. <b>Estimate</b> also
fills in <b>Gain</b> and <b>Camera offset</b> under Localisation; <b>Get estimate</b>, underneath those
two fields, does exactly the same. The replaced values are written to the log. For an EMCCD, set
<b>Excess noise F²</b> under Localisation (to 2) first: the movie alone gives the gain divided by F², and
Estimate multiplies it back.</p>
<ul>
  <li><b>Frames sampled (loc. data)</b> — how many seeded-random frames to average over.</li>
  <li><b>k_thresh</b> — spatial-frequency cutoff (fraction of Nyquist) above which content is assumed
  noise-only; 0.9 follows the Rieger–Heintzman default.</li>
  <li><b>Readout noise σ</b> — camera dark-frame std, in electrons; set to 0 if unknown/negligible. Must
  include ANY spatially-white, frame-invariant noise, not just true per-frame read noise — a static
  per-pixel offset pattern (fixed-pattern noise) looks identical to read noise in a single frame's
  Fourier content, so it biases the fitted offset the same way if left out. If both are present, combine
  them in quadrature (√(read_noise²+offset_std²), in photon-equivalent units); the default (2.89) matches
  the Simulation panel's own default read noise (2.7 e⁻) and per-pixel offset std (3 ADU) combined this
  way, for a clean self-test.</li>
</ul>
<p>Tile size isn't a setting — it's chosen automatically from the field of view (aiming for a ~4×4 grid,
rounded to a power of two since the noise-variance estimate needs an FFT, floored at 64px, and never below
2×2) so there's nothing to re-tune per stack.</p>
<p>With <b>Use GPU acceleration</b> (Memory, rotation, GPU &amp; streaming) the tile FFTs run on the GPU,
up to eight frames per readback. webSMLM measures how long a GPU readback takes in your browser and
uses the CPU instead when the readbacks would cost more than the job takes on the CPU (small jobs in
Firefox, whose readbacks are slow). Results match to f32 precision; the Log reports which path ran and
how long it took. If a job is slower with GPU enabled on your device, turn off <b>Use GPU
acceleration</b> or sample fewer frames (50 can give the same gain on clean data).</p>
<p><b>3D calibration</b> (lower fields, <b>Calibrate</b>): needs a different movie, a bead z-stack (stage scanned through focus), loaded with <b>Load data</b>. Uses the detection settings under Localisation. Crop the range (<b>First/Last frame calibration file</b>) to ~±500 nm around focus for a good fit.</p>
<ul>
  <li>Detects every spot per frame.</li>
  <li>Fits an elliptical Gaussian → σ_x / σ_y vs z, with the same MLE fit the 3D methods use on the data: set <b>Camera gain</b> and <b>Camera offset</b> first. Files saved before version 0.14.3 hold least-squares widths, with which z from the MLE methods can be off by tens of nm; calibrate again to correct it.</li>
  <li>Fits σ = a(z−c)² + b to each axis.</li>
</ul>
<p><b>Fix bead x,y</b> — at large defocus the PSF can flatten, ring or split into two maxima, so per-frame detection can jitter or mis-pick the centre and corrupt the width curve. Ticking this:</p>
<ul>
  <li>Averages every frame in the range into one composite (shown in the raw panel).</li>
  <li>Runs detection once on that stable image, fixing each bead's x,y from it — re-run automatically whenever the range, threshold, σ_PSF, fit radius or filter changes.</li>
  <li>Calibrate then only fits amplitude/σx/σy/background per frame at those fixed positions, so x,y — the two most failure-prone degrees of freedom — never move.</li>
</ul>
<!-- /HINT:calibration -->

Implementation detail of the gain and offset estimate beyond the popup above: tiles are pooled and
fitted by plain least squares without the tiles that don't belong to the line
(`pcfoRegress()`): starting from the median slope of random pairs of tiles,
tiles further than 5 robust standard deviations from the line, relative to the
noise expected at their signal, are dropped and the line is fitted again until
nothing changes. A tile is never dropped for being brighter than the others: in a
dim field of view the few bright tiles determine the slope. The slope gives
gain, the intercept (combined with `pcfoRnstd`) gives offset; R² and the
± (standard error, leave-one-out jackknife) refer to the tiles used. The
diagnostic scatter (`drawPcfoPlot()`, the same left-panel-plot pattern as
calibration/FRC/NeNA curves) logs a low-linearity warning when R² < 0.3 (too
low a photon count is the most common cause; saturation, non-uniform
illumination or non-Poissonian noise are less common ones). Noise variance
(ADU²) commonly runs into the hundreds of thousands, where full tick labels
used to visually collide with the axis's own rotated name; both axes scale
into small (1 digit + 1 decimal) numbers plus a single `×10ⁿ` multiplier
instead (`axisScale()`, render module — see **render** in `CLAUDE.md`). See
the **fit** module (`pcfoCore()`) and
[§8](#8-headless-api-window-websmlm) (`config.estimateGainOffset`) for the
headless equivalent.

### Rendering of localisations (`render`) {#render-params}

*Module:* **render** — see [§2](#render).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `pxnm` | Pixel size (nm) | number | 1 | 2000 | 1 | 100 |
| `mag` | Magnification | number (int) | 1 | 25 | 1 | 10 |
| `renderAs` | Render as | enum | — | — | — | `bitmap` (options: `pointCloud`, `bitmap`) |
| `pcMaxPoints` | Max points drawn (millions) | number | 0.01 | 100 | 0.5 | 2 |
| `renderMode` | Render mode | enum | — | — | — | `fixed` (options: `precision`, `fixed`, `dither`) |
| `useGpu` | Use GPU acceleration | bool | — | — | — | true |
| `rblur` | Render blur σ_render (px) | number | 0 | 1 | 0.05 | 0.25 |
| `lut` | Colour map | enum | — | — | — | `fire` (options: `fire`, `inferno`, `viridis`, `turbo`, `hsvBlue`, `grey`) |
| `lutpct` | Display max percentile | enum | — | — | — | `99.9` (options: `99.9`, `99.5`, `99`, `100`) |
| `zcolor` | Colour by depth (z) | bool | — | — | — | false |

**In-app "more info…" popup** (`hint-render` in `webSMLM.html`; synced by
`tools/sync_hints.mjs` — edit here, then run the script, never edit the
`.hint` div directly):

<!-- HINT:render -->
<ul>
  <li><b>Render as</b> — <b>Bitmap</b> (default) renders one image at the <b>Magnification</b> and enlarges it when you zoom in; <b>Point cloud</b> redraws the localizations in view at screen resolution whenever you pan or zoom, so the image stays sharp at any zoom level, at some cost per view and about 36 bytes per localization (24 on the GPU). With <b>Use GPU acceleration</b> the point cloud follows the view live; without it, it is redrawn shortly after the view settles and the previous image is shown scaled until then. At one screen pixel per reconstruction pixel both look the same, and the brightness scale is the bitmap's, taken over the whole image, so it does not change while zooming. <b>Save plot/image</b>, the line profile, the crop tool, the tilt/rotate view and command-line runs always use the bitmap. During <b>Localize</b> the reconstruction updates as a point cloud of the localizations found so far (pan and zoom work as after the Run) and no bitmap is made until the Run ends, so the Run is not slowed down; meanwhile its brightness scale is estimated from a sample of the image's pixels, and Save plot/image and the line profile use the point cloud. A point cloud draws <b>Dithered</b> like <b>Precision</b>.</li>
  <li><b>Max points drawn (millions)</b> (point cloud) — with more localizations in view, a fixed random subset of this many million is drawn, each weighted so the total brightness stays the same; the subset does not change while you pan, and zooming in brings back every localization once fewer are in view.</li>
  <li><b>Render mode</b> — <b>Fixed blur</b> (default) applies one uniform blur over the whole reconstruction, controlled by <b>Render blur σ_render</b> below (which only appears in this mode) — cost scales with the buffer's own area, not the number of localizations. <b>Precision</b> instead renders each localization as its own Gaussian, as wide as its localization precision and pixel-integrated so its total mass is conserved regardless of how small the fitted precision is (even a sigma well under 1 super-resolution pixel correctly concentrates almost all of its weight into the one pixel containing the true position, rather than being lost) — the more scientifically informative choice, but slower on a very large/dense dataset since cost scales with localization count. An unrealistically tiny fitted precision (most commonly from an uncalibrated Gain/Camera offset, which distorts the photon count the precision estimate is derived from) is still a sign the underlying calibration is off, even though it no longer breaks the render itself. <b>Live streaming</b> switches this to <b>Precision</b> automatically when a session starts (still changeable by hand afterward). <b>Dithered</b> is a much faster stochastic approximation of the same per-localization-Gaussian idea, best suited to very large/dense datasets where the exact per-localization rendering gets slow — it looks grainier on sparse data, so it isn't the default either.</li>
  <li><b>Colour map</b> — Inferno/Viridis are perceptually uniform; Fire is the classic SMLM look.</li>
  <li><b>Display max</b> clips the brightest pixels so a single hot spot can't dim the rest.</li>
  <li><b>Colour by depth (z)</b> (3D results) sets each pixel's hue from the mean z and its brightness from density; <b>z min / z max</b> set the colour range and render anything outside it black — narrow the window to optically section through the volume. After clicking <b>Pair &amp; plot sSMLM</b>, this same toggle reads "Colour by distance (sSMLM)" and colours by inter-order spectral distance instead of real z.</li>
</ul>
<p>All render settings apply instantly — no refit. Scroll/pinch to zoom, drag to pan, double-click/tap to reset.</p>
<p><b>Tilt/rotate view</b> (3D results, button under the reconstruction) freezes the field of view on screen and turns it into a turntable: <b>Tilt</b> 0–180° (0° top view, 90° side view, 180° from below) and <b>Rotate</b> 0–360°; Shift-drag to orbit. Zoom to the region first — only localizations inside the frozen field are shown.</p>
<!-- /HINT:render -->

**Choosing Magnification relative to localization precision.** `mag` (with
`pxnm`) sets the super-resolution pixel size (`pxnm`/`mag`) — too coarse a
pixel actively limits the resolution a reconstruction can show, independent
of how good the underlying localizations are. Nieuwenhuizen et al. (2013,
*Nat. Methods* 10, 557–562, §5.2 "Discretization" of the Supplementary
Information) derive this quantitatively for FRC-measured resolution:
binning into a pixel of size `l` acts as a low-pass filter on the FRC,
equivalent (at the resolution frequency) to inflating the effective
localization uncertainty from σ to a larger σ_eff via a `sinc(πql)` factor
(their Eq. S.79–S.80). Requiring the resulting resolution loss stay under
10% (their Eq. S.81–S.83) gives their stated conclusion: keep pixel size
`l` < R/4, where R ≈ 2πσ is the FRC resolution implied by precision σ —
i.e. **keep the super-resolution pixel size smaller than ≈1.57× the
dataset's typical localization precision** (R/4 = 2πσ/4 = πσ/2). Above
that, the pixel grid itself — not the fits — is what's limiting
resolution, regardless of `renderMode` below.
The same section (§5.3 "Data visualization") also shows that any
*isotropic linear* filter applied on top of binning — `fixed`'s own uniform
blur (`rblur`) included — does not change the FRC-measured resolution
(verified there to ~10⁻⁴, negligible against the FRC's own variance): FRC
depends only on the correlation between two half-datasets, not on the
magnitude of the frequency components a linear filter suppresses. A
*non-linear* visualization (their point, not this app's), by contrast,
cannot both stay unbiased (linear in localization density) and improve the
FRC over plain binning.

**Render mode.** `precision` renders each localization as its own bounded
(±3σ) 2D Gaussian, sized by its OWN fitted precision (`lpx`/`lpy`, the CRLB
from an MLE fit; a method with no true CRLB, e.g. phasor, falls back to
`rblur` for that localization) — the same convention Picasso's own default
renderer uses (`_draw_gaussian_loc`, `picasso/render.py`; Schnitzbauer,
Strauss, Schlichthaerle, Schueder & Jungmann, *Nat. Protoc.* 12, 1198–1228,
2017). This is a known trade-off, not a free improvement: rendering a
localization's own precision AS its display width convolves the true
structure with an extra Gaussian of that same width on top of the
localization error already inherent in it, which Martens, Turkowyd &
Endesfelder's SMLM analysis review (2022, *Front. Bioinform.* 1, 817254,
Module 6 "Image Generation") describes as "a loss of visual resolution …
resulting in a √2 resolution loss" relative to the precision alone — the
same review's Nyquist-Shannon argument for `mag` above this paragraph is
also theirs. The rendered σ is capped at 6 super-resolution pixels
regardless of magnification or how poor a single fit's precision is — the
±3σ bound alone only trims a *given* Gaussian's negligible tail, it doesn't
stop σ itself (∝ precision × magnification) from growing arbitrarily large
for a badly-localized outlier, which otherwise dominates render time out of
proportion to its share of the dataset. `fixed` is the original behaviour:
bin every localization into the reconstruction grid, then apply one uniform
blur (`rblur`) to the whole buffer — cost scales with the buffer's pixel
area, not the dataset, so it can get disproportionately expensive at high
magnification even for a sparse dataset, independent of precision quality;
per Nieuwenhuizen et al. above, this uniform blur is at least harmless to
the FRC-measured resolution, whatever its cost.

`dither` is a stochastic alternative to `precision`, for datasets large and
dense enough that the per-localization Gaussian's own cost (∝ σ², so ∝
magnification²) adds up: instead of rendering a localization's full
Gaussian into a window, it draws ONE random offset from a normal
distribution with that localization's own σ and bins the result to the
nearest pixel — O(1) per localization, independent of σ or magnification,
the same cost class as `fixed`'s plain counting pass. This is the classical
averaged-shifted-histogram / Monte-Carlo kernel-density argument (Scott,
*Ann. Statist.* 13(3), 1024–1040, 1985; the randomized-shift refinement:
Bourel, Fraiman & Ghattas, *Comput. Stat. Data Anal.* 79, 149–164, 2014): each
localization contributes one sample from its own posterior, and with many
independent localizations the pooled histogram converges to the same
density the analytic Gaussian sum computes exactly — without ever
evaluating one. Measured 10–24× faster than the capped `precision` splat on
a real, dense dataset (4.2M localizations), with a structurally faithful
reconstruction. The trade-off is visible single-sample grain that only
resolves into a smooth shape once many localizations overlap — on a sparse
dataset a single jittered dot doesn't converge to anything and looks like
noise rather than the soft blob `precision` still renders correctly there,
which is why `dither` isn't the default — including for **Live streaming**'s
own repeating cadence render (see [§8](#live-streaming)): an early version
of this feature forced that specific render to `dither` regardless of this
setting, on the reasoning that it repeats for the life of a session and
speed matters more there than any single render's grain — reverted after
testing, since a session looks grainy for as long as it stays small, which
is exactly the part of a live acquisition a user watches most closely.
`renderMode` is fully respected everywhere, including mid-session — switch
to `dither` by hand once a stream has grown large/dense enough that render
speed matters more than per-render grain. (Starting a live-streaming session
does set `renderMode` to `precision` at that moment — the sidebar's own
general default is `fixed`, see [§3](#render-params) — but this is a starting
value, not a lock: switching to `fixed`/`dither` afterward, including mid-
session, works exactly as it would for a normal Localize result.) The random
offsets are seeded
(not `Math.random()`), so the same localizations always dither identically
— panning/zooming or reopening the same dataset doesn't flicker.

`useGpu` (on by default) is a WebGPU accelerator for supported heavy stages: fitting
(MLE and Phasor), reconstruction rendering, COMET and DME drift correction, the
gain/offset estimate and the simulation.
Each stage decides independently whether the GPU is available and large
enough to be worth using; otherwise it logs a CPU fallback and keeps the same
result shape. GPU arithmetic is f32, so outputs are expected to be
scientifically equivalent, not byte-identical, to the CPU f64 path;
candidates near an MLE fitter's own accept/reject boundary can differ
slightly (Phasor has no such boundary — it never rejects a candidate, on
either path).

The simulator has a GPU path too, taken whenever `useGpu` is on: the
splat + camera-noise stage of Simulate movie and Calib. 3D stack.
Camera noise is drawn from a
counter-based generator (pcg4d, addressed by seed, frame, pixel and draw
count) that the CPU and the GPU compute identically, so a seeded movie is
reproducible on either path and the two agree to float rounding: on 100% of
pixels within 1e-3 ADU for sCMOS, and on all but a rare pixel one count
apart for EMCCD. The `tests/gpu/bench-simulation.mjs` benchmark measured the
GPU 4-17x faster than the CPU worker pool on an integrated Intel Iris Xe.

**Its own checkbox physically sits in [Memory, rotation, GPU & streaming's](#in-out-params) sidebar
section, not here** — same "controls live somewhere other than their own declaring module"
precedent as `ftmEnabled`/`ftmWindow` above — since `useGpu` is shared by fit, render,
drift and the simulation, not specific to any one of them.

`hsvBlue` is a closed-loop full HSV hue cycle (240°, blue → cyan → green →
yellow → red → magenta → violet → 240° again, saturation/value pinned to 1)
matching a colour scheme used in the sSMLM paper's own figures — the only
cyclic map here, so the two ends of the mapped range deliberately land on
the same hue rather than two different ones; **Pair & plot sSMLM** (see
**sSMLM**) auto-selects it. The on-canvas colour-scale strip (`drawDepthBar()`) anchors
to the actual DATA's own right edge and vertical centre rather than a fixed
canvas corner — sSMLM's paired result usually only plots a sparse subset of
the full field of view, so a fixed corner could leave the bar floating in
empty space, disconnected from the content it's meant to label. The extent
is cached once per render (`srFull._locMaxXpx`/`_locMidYpx`, in native px)
and converted through the current zoom/pan on each draw, rather than
rescanning every localization on every pan/zoom redraw; falls back to the
bare top-right corner if there's no cached extent (e.g. a plot, not a real
reconstruction).

### Worker dispatch (`workers`) {#workers-params}

No page control — settings-JSON only.

*Module:* **workers** — see [§2](#workers).

| id | Label | Min | Max | Step | Default |
|---|---|---|---|---|---|
| `workerMinFrames` | Minimum frame count before parallelizing | 1 | — | 1 | 64 |
| `workerMinPxFrame` | Minimum pixels/frame before parallelizing | 1 | — | 1000 | 20000 |
| `workerMinTotalPx` | Minimum total volume (px) before parallelizing | 1 | — | 1,000,000 | 30,000,000 |
| `workerBatchTarget` | Target batches per worker | 1 | 64 | 1 | 24 |
| `workerBatchMin` | Minimum batch size (frames) | 1 | 256 | 1 | 8 |
| `workerBatchMax` | Maximum batch size (frames) | 1 | 1024 | 1 | 32 |

Dispatch condition: `frames ≥ workerMinFrames AND (pixels/frame ≥
workerMinPxFrame OR total pixels ≥ workerMinTotalPx)` — `workerMinFrames` is
a hard floor (short stacks always stay single-threaded, not worth the
overhead), while the per-frame-size and total-volume checks are an *or*, so
a many-small-frame stack (e.g. thousands of 64×64 frames) still parallelizes
via the volume threshold even though no single frame crosses the per-frame
one. See the **workers** module.

`workerBatchTarget`/`workerBatchMax` also bound how often the raw-panel live
preview can refresh during a worker-parallel Run: a batch's fit results only
become available once the whole batch completes, so batch size is a hard
floor on preview freshness independent of `rawPreviewMs` below.

### Localisation (`export`) {#export-params}

Camera ADU→photon conversion fields specifically.

*Module:* **export** — see [§2](#export).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `gain` | Camera gain (photons/ADU) | number | 0.001 | 1000 | 0.01 | 1 |
| `camoffset` | Camera offset (ADU) | number | 0 | 65535 | 1 | 0 |
| `cameraExcessNoise` | Excess noise F² (EMCCD) — 1 for sCMOS/CCD, 2 for an EMCCD at high gain (see **fit**) | number | 1 | 4 | 0.05 | 1 |

**In-app "more info…" popup**: `hint-export` no longer exists as its own
div — Gain/Camera offset now sit right below **Real-time update**, at the
TOP of Localisation (moved there, along with **Get estimate**,
requested — the three most-consulted controls in the whole module), and
their own "more info…" content was merged into `hint-detectfit` (shared with
**Detect**/**Fit method** above) rather than keeping a second button in the
same collapsed section — see that section's own marker for the current text.

Applied inside every fit function itself — `(raw−camoffset)×gain` — before
the pixel is used, so `photons`/`bg`/`bgstd` downstream (table, CSV, MLE's
CRLB) are already true photon units. See the **fit** module.

### Drift correction & precision (NeNA & FRC) (`drift`) {#drift-params}

*Module:* **drift** — see [§2](#drift); NeNA/FRC are a separate JS module,
**locprecision** — see [§2](#locprecision) — combined into this one sidebar
section since the two are workflow-sequential (correct drift, then measure
the corrected result's own precision/resolution).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `samplePct` | Sampling (AIM & NeNA) % | number (int) | 5 | 100 | 5 | 100 |
| `driftSeg` | Average # of frames | number (int) | 5 | 2000 | 5 | 100 |
| `driftMethod` | Drift correction method | enum (`aim`, `correlation`, `comet`, `dme`) | — | — | — | `aim` |
| `driftCometSeg` | Frames per window | number (int) | 1 | 2000 | 1 | 5 |
| `driftCometRadius` | Max drift (nm) | number | 20 | 5000 | 10 | 400 |
| `driftCometMinLocs` | Min localizations per window | number (int) | 0 | 100000 | 50 | 250 |
| `driftCometSmooth` | Smoothing (windows) | number (int) | 1 | 99 | 2 | 5 |
| `driftCometSigma` | Final length scale (nm) | number | 0 | 50 | 0.5 | empty = auto (from the localization precision; 0 means the same) |
| `driftCometMaxPairs` | Max pairs (millions) | number (int) | 1 | 400 | 1 | 20 |
| `driftDmeMode` | Temporal model | enum (`learned`, `bins`) | — | — | — | `bins` |
| `driftDmeFpb` | Frames per bin | number (int) | 0 | 20000 | 1 | empty = auto (about 20 000 localizations per bin; 0 means the same) |
| `driftRoi` | Drift search radius (nm) | number | 10 | 1000 | 10 | 120 |
| `driftZ` | Correct z too (3D) | bool | — | — | — | true |
| `frcSplit` | FRC halves | enum (`blocks`, `random`) | — | — | — | `blocks` |
| `frcLink` | Link repeats for FRC | bool | — | — | — | true |
| `frc3d` | FRC in z too (3D) | bool | — | — | — | true (results with z only) |

**In-app "more info…" popup** (`hint-drift` in `webSMLM.html`; synced by
`tools/sync_hints.mjs` — edit here, then run the script, never edit the
`.hint` div directly):

<!-- HINT:drift -->
<p><b>Sampling (AIM &amp; NeNA) %</b> is a shared speed/precision trade for AIM's own shift search and NeNA — each deterministically subsamples once via its own independent random stream (100% = no change, the default; an already-small segment or dataset is never subsampled further) — useful on a large dataset where either is slow. It does <b>not</b> affect FRC: FRC's own resolution number is fundamentally a function of localization density, not just noisier with fewer points, so subsampling it would silently report the (much worse) resolution of a sparser dataset rather than a faster measurement of the real one — FRC always runs on the full loc set regardless of this setting.</p>
<p>Four drift-estimation methods, picked by <b>Drift correction method</b> (<b>COMET</b> and <b>DME</b>, below, are the third and fourth). <b>AIM</b> (adaptive intersection maximization; Ma et al., <i>Sci. Adv.</i> 2024, after <code>picasso/aim.py</code>; see <a href="https://websmlm.readthedocs.io/en/latest/content/09-references-further-reading.html" target="_blank" rel="noopener">References &amp; further reading</a>) is point-based — it needs real localizations to already exist, so <b>Localize first, then Correct drift.</b> <b>Cross correlation</b> is image-based instead: it works directly off the raw movie (no Localize needed to ESTIMATE the drift — Correct drift itself still needs existing localizations to apply the correction TO), averaging <b>Average # of frames</b> raw frames into one representative image per segment and finding each segment's own shift relative to the first by FFT cross-correlation. Both still apply the same way once estimated: corrected coordinates are used by the render and CSV, the raw coordinates are kept.</p>
<ul>
  <li><b>Average # of frames</b> is shared by AIM and Cross correlation — smaller segments track faster drift more closely but are noisier to estimate.</li>
  <li><b>AIM</b>'s own settings, shown only when it's selected: <b>Search radius (nm)</b> must exceed the drift increment per segment — shrink the segment for faster drift; <b>Correct z too (3D)</b> then estimates the z drift in the same way, comparing z only between localizations at the same x/y position (3D results only). Segments with few localizations compared with the others, such as frames before the laser came on, are pooled with their neighbours.</li>
  <li><b>Cross correlation</b> (<b>Cross-corr.</b>) has no additional settings of its own — no search radius (the whole frame is searched via FFT) and no z (a raw camera frame has no separate z channel to correlate against).</li>
  <li><b>COMET</b> (experimental; Reinkensmeier et al., bioRxiv 2026) maximises the overlap of all localizations over time windows of <b>Frames per window</b>, in x, y and z at once, and stays stable with only a few tens of localizations per window, where AIM does not. <b>Max drift (nm)</b> must exceed the total drift of the whole acquisition, peak to peak (not AIM's per-segment search radius — too small a value gives a poor, noisy result and the log warns); <b>Min localizations per window</b> merges short windows until each holds that many (about 250 or more keeps the curve smooth); <b>Smoothing (windows)</b> averages the drift over that many neighbouring windows (1 = off; smooth drift gains a lot, fast drift is blurred); <b>Final length scale (nm)</b> should match the localization precision (empty, "auto", = estimated from it); <b>Max pairs (millions)</b> caps the work and memory (a random share of the localizations is used above it). Slower than AIM on the CPU (seconds rather than a fraction of a second); the GPU brings it close.</li>
  <li><b>DME</b> (experimental; Cnossen et al., <i>Opt. Express</i> 2021) maximises a bound on the entropy of all drift-corrected localizations (2D). <b>Temporal model</b>: <b>Fixed bins</b> (default) is the classic DME (one spline knot per <b>Frames per bin</b>; empty = about 20 000 localizations per bin). <b>Learned prior</b> measures the drift of short segments and smooths them with a small trained network; the segment length (1–192 frames), plain bins, or (with at least 30 localizations per frame) a drift value per frame without prior, whichever fits best, is chosen from the data by fitting one half of the field and scoring the other half, so it adapts to fast drift (vibration, steps) when the data support it and falls back to bins when they do not; on real data it can add a few nm of fast drift that the data do not support, so check it against Fixed bins. Uses the localization precision as kernel width; much faster with <b>Use GPU acceleration</b> (without it, at most 300 000 localizations are used).</li>
  <li>Each run re-estimates from scratch, so settings can be swept and compared, and any method can be tried on the same result. Table filters and merged repeats are applied again to the corrected positions. Tracks keep their links and get a new D; the log asks for a new <b>Track</b>.</li>
  <li><b>Show drift</b> plots drift vs. frame by default; a small toggle in the raw panel's own title bar ("Show x/y path") switches to a single x/y trajectory instead, coloured by frame (time) using the current reconstruction colour map.</li>
</ul>
<ul>
  <li><b>NeNA</b> estimates the mean per-localization precision from the nearest-neighbour distance distribution — data-driven, and the honest single number for the phasor fit (which has no per-localization uncertainty). It assumes the labelled structure is <b>static</b>: consecutive-frame displacements must be localization error, not motion. A <b>diffusing probe</b> — e.g. Nile Red and similar solvatochromic dyes that partition into and move within membranes — adds diffusion to the distance and <b>inflates σ</b>. Fixed-target methods like <b>DNA-PAINT</b> (imager binding a static docking strand, as in the GATTAquant nanorulers) satisfy the assumption.</li>
  <li><b>FRC</b> reports image resolution at the <b>1/7</b> threshold by splitting the localisations into two halves and correlating their images over Fourier rings. <b>FRC halves</b> sets how: <b>Frame blocks</b> (default) puts whole blocks of 500 frames (shorter in movies under 10 000 frames) into one half or the other, so a molecule that stays on for several frames is not compared with itself; <b>Random locs</b> splits every localization by itself, which, without linking, reports a better resolution the longer the molecules stay on. <b>Link repeats for FRC</b> (on by default) first merges the detections of a molecule in successive frames (up to 3 dark frames, within 3 × the localization precision) into one event; without it, a few molecules that stay on or stick to the surface can make the whole field look better resolved than it is. Compare only values made with the same settings. It works on the whole field of view, however large: the field is analysed in tiles of a few µm whose correlations are added up, so the result is an average over the field (crop to get the value of one region)</li>
  <li><b>FRC in z too (3D)</b> (results with z; a few seconds longer) adds the <b>axial</b> resolution, from the frequencies within 20° of the z axis, and the <b>FSC</b> (Fourier shell correlation), one number for all directions together. For astigmatic data the axial value is several times the lateral one; quote lateral and axial, as the FSC hides that difference. Localizations at the edge of the z calibration are left out.</li>
</ul>
<p>FRC folds in labelling density and drift while NeNA does not, so reporting both is diagnostic (they disagree when drift remains). Results go to the Log — run localisations first.</p>
<p><i>NeNA and FRC are new in 0.8.0 and still <b>experimental</b> — cross-check against established tools before relying on the numbers.</i></p>
<!-- /HINT:drift -->

### Pairing of localisations settings (`sSMLM`) {#ssmlm-params}

Spectrally resolved SMLM, diffraction-grating pair finding.

*Module:* **sSMLM** — see [§2](#ssmlm).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `sSmlmDistMin` | Pair distance min (nm) | number | 0 | 10000 | 50 | 2200 |
| `sSmlmDistMax` | Pair distance max (nm) | number | 0 | 10000 | 50 | 2800 |
| `sSmlmBgProfile` | Field of view shape | enum (`rect`, `circle`) | — | — | — | `rect` |
| `sSmlmAngleCenter` | sSMLM pair primary angle (deg) | number | -180 | 180 | 1 | 0 |
| `sSmlmAngleTol` | sSMLM pair angle tolerance (± deg) | number | 0 | 90 | 1 | 5 |
| `sSmlmMinNeighbours` | Remove stray pairs (min. neighbours) (0 = off) | number | 0 | 1000 | 1 | 0 |
| `sSmlmNeighbourDist` | Neighbour distance (nm) | number | 1 | 10000 | 10 | 100 |

**In-app "more info…" popup** (`hint-sSMLM` in `webSMLM.html`; synced by
`tools/sync_hints.mjs` — edit here, then run the script, never edit the
`.hint` div directly):

<!-- HINT:sSMLM -->
<p>Pairs 0th/1st-order localizations from a diffraction grating placed in the emission path — each emitter appears twice per frame, offset by a wavelength-dependent distance at a <b>fixed, known bearing</b> (not just orientation — <b>Primary angle</b> is a genuine direction, counted counter-clockwise as you see the image: 0° = the 1st order lies to the right of the 0th order, 90° = above it). A point qualifies as a 0th order only if it has a candidate on that bearing AND no candidate on the opposite bearing (which would mean it's more likely someone else's 1st order) — this needs no brightness signal, since real data shows brightness alone doesn't reliably tell 0th from 1st order here. The paired position is the <b>0th order's own</b> — undispersed, so its centroid is the true emitter position — not the midpoint between the two (that would blur position by up to half the per-emitter spectral offset). The inter-order distance is stored in its own <b>dist</b> field (never <b>z</b> — kept independent so a future 3D-fit result could carry real depth and spectral distance at once), so the depth-coding render option (Rendering → Colour by depth/distance) shows it directly as a wavelength proxy with no other change needed. The 1st order's own raw position and the pair's own directed bearing are also kept, as <b>x2</b>/<b>y2</b>/<b>pairAngle</b> — a pair's full geometry, not just distance and the 0th order's own position. Localizations that don't find an unambiguous pair within the window are dropped from the result entirely.</p>
<p>Localizing with <b>MLE rotated</b> first (Fit method, above — <b>3D localisation</b> unchecked fixes its angle to Primary angle below, exactly this section's own bearing) gives BOTH orders a genuine per-axis σx/σy after <b>Pair &amp; plot sSMLM</b>, instead of the single symmetric-σ proxy (<code>sigma1st</code>) every other method reports for the spectrally-smeared 1st order.</p>
<p><b>Field of view shape</b> (Rectangle/Circle, default Rectangle) is used only by the automatic fit of <b>Preview pairs</b>. Two unrelated localizations also have a distance, and how often each distance occurs by chance depends on the area the localizations fill: a full camera frame or a round field stop. The fit subtracts these random pairs to find the peak of the real ones. The choice hardly matters as long as the field is much larger than the pair distance. Changing it fits again. See <a href="https://websmlm.readthedocs.io/en/latest/content/09-references-further-reading.html" target="_blank" rel="noopener">References &amp; further reading</a> for the two background formulas' own citations.</p>
<p><b>Remove stray pairs (min. neighbours)</b> and <b>Neighbour distance (nm)</b> are for sSMLM of <b>STORM or DNA-PAINT data</b>. They remove stray pairs: two unrelated localizations that happen to lie at the right distance and angle. Such pairs are spread at random, while real ones pile up on the structure, which is sampled many times. A pair stays only if at least that many other pairs, from all frames together, lie within the distance. <b>0</b> (default) switches the filter off; 3 to 7 pairs within 100 nm is a good start. The log says how many pairs were kept. If real, sparse parts of the structure disappear, lower the number or raise the distance. For sparse targets with few blinks each, leave it at 0. Two limits: a chance pair on top of the structure stays, and a molecule that blinks many times in one place counts as its own neighbour. Correct the drift before pairing, because drift spreads the pairs out. Pairing for smFRET does not use the filter.</p>
<p><b>Preview pairs</b> computes the candidate pool AND immediately fits it (no separate button needed — Pair distance min/max/Primary angle/Angle tolerance below are filled in automatically, so they already reflect this dataset's own real peak instead of generic defaults): Pair distance min/max from a fitted background-plus-Gaussian-signal model (<b>Field of view shape</b> picks whether the background assumes a rectangular or circular region), Primary angle/Angle tolerance from the angle histogram's own peak (its half-max width) — all four are starting points you can still widen by hand; changing <b>Field of view shape</b> re-fits automatically too. <b>Show histograms</b> draws the underlying data: a distance histogram (every candidate pair in range, any angle) by default, or a polar (rose) angle histogram restricted to the current distance window via the toggle next to the raw panel's own title (labelled <b>Distances</b>/<b>Angles</b>, whichever it would switch to). Both histograms are accumulated across ALL frames (only same-frame localizations are ever compared to each other — the accumulation just pools every frame's own candidates into one plot); both also overlay their own fitted curve. Narrow the fields further by typing, or by dragging the marker lines directly on either plot (two vertical lines on <b>Distances</b>; a magenta Primary-angle line plus two red tolerance lines, rotating around the origin, on <b>Angles</b>) — then click <b>Pair &amp; plot sSMLM</b> to commit.</p>
<p><b>Pair &amp; plot sSMLM</b> replaces the current localizations with one row per accepted pair (refuses if the current result already has real 3D <b>z</b> from an astigmatic fit method, or is already-paired output) and switches the reconstruction's own Colour map to the HSV (loop) scheme automatically. <b>Unpair</b> restores the original, unpaired localizations, AND restores whichever Colour map was selected before Pair switched it — not left on HSV (loop) regardless of what it replaced.</p>
<p><i>2-point pairs only (0th+1st) for now — multi-order chaining is not yet implemented, see <code>docs/REFACTOR_PLAN.md</code>.</i> Ported from <a href="https://github.com/HohlbeinLab/sSMLMAnalyzer" target="_blank" rel="noopener">HohlbeinLab/sSMLMAnalyzer</a> — see <a href="https://websmlm.readthedocs.io/en/latest/content/09-references-further-reading.html" target="_blank" rel="noopener">References &amp; further reading</a>.</p>
<!-- /HINT:sSMLM -->

`sSmlmAngleCenter` ("Primary angle" in the UI) is a genuine SIGNED bearing
(the 1st order's fixed direction from its 0th order), not an undirected
line — see §2's **sSMLM** entry for why. The distance/angle defaults match
the deposited reference dataset's own grating dispersion
(`experimental_data/sSMLM_Fig2_locs.csv`) — a different setup's dispersion
sits elsewhere, so don't trust these blind. **Preview pairs** fetches
candidates over a WIDE, fixed scan — distance 0–6000 nm (wider still if
Pair distance max is already past that) at any angle — ignoring the
Distance/Angle fields entirely. The **Distances** view reuses the table
module's own `computeHist()`/`drawHistogram()` (fed candidate values
instead of a table column); the **Angles** view renders as a dedicated
polar (rose) plot, `drawSSmlmAnglePolar()`, not that shared cartesian
histogram — angle data wraps at 360°, which a linear x-axis handles
poorly (see below). **Show histograms** (one button, merging what used to
be two —
a toggle next to the raw panel's own title, labelled **Distances** or
**Angles**, switches between the two views; **Distances** shown first)
plots the full wide scan with the *currently configured* Pair distance min/max
overlaid as vertical reference lines (read live, so editing the fields
and re-clicking moves the lines without a fresh Preview) — showing the
whole distance picture, not just whatever's inside the window, makes it
visible whether the window is actually sitting on the real peak. On the
**Distances** view, those two lines are directly draggable (hover turns the
cursor into a resize arrow) — dragging one live-updates the Pair distance min/
max field and redraws the histogram continuously, only firing the field's
own `change` event (and whatever else reacts to it) once on release, not
on every pointer move. The
**Angles** view, by contrast, *does* restrict to the currently configured
distance window (also read live) — the angle signal is only sharp within
the real peak, so pooling in the wide scan's off-peak distances would just
dilute it with background — and renders as a **polar (rose) histogram**,
letterboxed SQUARE rather than the app's usual 4:3 (a circle wastes space
in a non-square box), instead of a cartesian bar chart: fixed 2° bins around the full circle,
0°=right/90°=top, increasing counterclockwise (standard math convention),
each bin's own outer radius scaled by its count, drawn as one continuous
stepped outline rather than individual pie-slice wedges. It plots each
candidate's bearing AND its exact reverse (`rawAngle`/`rawAngle+180`, both
taken mod 360°): a candidate's *raw* single bearing depends on which of
its two points happens to have the smaller array index, an accident of
row order that (verified against the real reference CSV) is not evenly
split and would otherwise make the two peaks look wildly, misleadingly
unequal; plotting both directions makes them come out equal, as an
undirected diagnostic should — the two resulting peaks land opposite each
other on the circle (180° apart) rather than being awkwardly split across
a wrap point the way a linear axis would show them. It also overlays its
own fitted curve — a flat background plus a Gaussian signal bump, fit on
the doubled-bearing data FOLDED to its true 180° period first (the two
peaks are genuine mirrors of the same underlying signal, not independent —
folding merges them so the fit explains both at once instead of locking
onto whichever looks marginally taller and treating the other as
unexplained). (This plot has no
interactive hover the way the Distances view does — a deliberate v1 scope
limit — but its own three marker lines ARE draggable, see below.) Both histograms accumulate same-frame
candidates across every frame in the stack (never cross-frame pairs) —
one pooled plot, not one frame's worth. **Preview pairs**' own automatic
fit (there is no separate "Fit" button — see the hint above) sets BOTH
windows the moment it runs, and re-runs whenever **Field of view shape**
changes too. Pair distance min/max come from a two-component mixture
fit against the (always-wide) distance histogram: a theoretical
**background** term — the closed-form PDF of the distance between two
independent, uniformly random, unpaired points confined to the region the
localizations actually occupy (a rectangle or a circle, per **Field of
view shape**; see [§9](#9-references-further-reading) for the Philip 2007/
MathWorld citations) — plus a **Gaussian signal** term on top, the real
distance between an emitter's spectrally-split 0th/1st-order images. Fit
via Levenberg-Marquardt (only 4 free parameters — the background shape's
own size is derived from the localization bounding box, not fit), it sets
Pair distance min/max to the fitted peak ±3σ (a generous starting window, not a
real-data-validated constant the way the angle half-max-doubling below
is — clamped by whichever is tighter of a fixed 10000 nm ceiling or the
localization bounding box's own diagonal, since no two localizations can
be farther apart than that) and overlays the fitted curve on the distance
histogram itself. Without a peak (a fitted window wider than half of the scanned range) the
fields stay as they are and the log says so; a peak so weak that it can be chance is used, with a warning to check it. **Pair distance min/max are capped at 10000 nm** — a fixed
ceiling matching a diffraction-grating or wedge-prism setup's own
sub-µm-to-few-µm dispersion; a dual-view/image-splitter TIRF rig, whose
donor/acceptor channels sit tens of micrometers apart on the same sensor,
needs **Pairing method: Channels** instead (no such cap) —
this histogram-based method's own wide diagnostic scan (**Preview
pairs**, which always covers at least 6000 nm or the current Distance
max, whichever is larger) is tuned for the small-separation case, and
scaling it to the data's full physical extent instead diluted a
genuinely small real peak across an unnecessarily large search range.
Primary angle/Angle tolerance are then estimated directly from that same
(now correctly windowed) doubled-bearing data: peak-bin detection (2°
bins) + half-max-width walk, DOUBLED as a safety margin (the raw half-max
width alone measured ~1° on the real reference dataset, vs. the ~5° that
actually worked well by hand) — a simple, defensible estimate (not a full
Gaussian fit, matching the bar this app's other auxiliary estimates like
PCFO/NeNA set), still usually conservative, meant as a starting point you
can widen further by hand rather than a final answer. Both histograms
also overlay the currently configured window: the distance histogram
draws vertical Pair distance min/max marker lines; the angle plot draws three
dashed lines through the origin — a magenta one at Primary angle itself,
and two red ones at Primary angle ± Angle tolerance — each a full
diameter, so the red pair together bound the accepted wedge on both sides
of the circle by construction, drawn a little past the histogram's own
outer edge (rather than stopping exactly at it) for an easier drag target.
All three lines are directly draggable
(hover turns the cursor into a grab hand), same idea as the Distances
view's own draggable min/max lines but rotational instead of linear:
dragging the magenta line sets Primary angle to wherever you drag it;
dragging either red line sets Angle tolerance from how far you dragged it
from the (live) Primary angle — the OTHER red line moves with it,
mirrored, since both are always drawn at the same distance from centre;
a red line can be dragged arbitrarily close to the magenta one but never
past or onto it. Both refresh live as
you edit any of the four fields while that histogram is on screen (or
immediately after **Preview pairs**' own automatic fit runs), no manual
re-click needed. Narrow these fields (by hand or via the fit) to the real
peak, then commit with **Pair & plot sSMLM**. See
[§2](#2-module-reference)'s **sSMLM** entry for the full pairing algorithm
and why this workflow — rather than automatic angle detection — was chosen
for the first implementation.

### Time traces and FRET settings (`smFRET`) {#smfret-params}

**Experimental** — see [§2](#smfret) for the full write-up (v1 scope, what
`Localize SOI` reuses from 3D calibration, what's not implemented yet).

*Module:* **smFRET** — see [§2](#smfret).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `smfretFretEnabled` | Analyse FRET | bool | — | — | — | true |
| `smfretAvgFrames` | Average # of frames | number (int) | 1 | 100000 | 10 | 100 |
| `alexEnabled` | Alternating-laser excitation | bool | — | — | — | false |
| `alexFirstFrame` | First frame | enum (`dirDonorExc`, `dirAcceptorExc`) | — | — | — | `dirDonorExc` |
| `smfretFixSOI` | Fix sites of interest (SOI) | bool | — | — | — | true |
| `smfretApertureMode` | Aperture photometry (no fit) | bool | — | — | — | false |
| `smfretFloorZero` | Set negative intensities to zero | bool | — | — | — | true |
| `smfretAnchorBg` | Background from annulus | bool | — | — | — | true |
| `smfretApplyDrift` | Apply drift correction | bool | — | — | — | false |
| `smfretAlignTolPx` | Align channels match tolerance (px) | number (int) | 1 | 100 | 1 | 2 |
| `smfretPairMethod` | Pairing method | enum (`distAngle`, `channelMatch`) | — | — | — | `distAngle` |
| `smfretMinDex` | Min DD + DA for E/S histogram | number | 0 | — | 10 | 0 |
| `smfretMaxDex` | Max DD + DA for E/S histogram | number | 0 | — | 10 | ∞ (blank) |
| `smfretMinAA` | Min AA for E/S histogram | number | 0 | — | 10 | 1 |
| `smfretMaxAA` | Max AA for E/S histogram | number | 0 | — | 10 | ∞ (blank) |

**In-app "more info…" popup** (`hint-smfret` in `webSMLM.html`; synced by
`tools/sync_hints.mjs` — edit here, then run the script, never edit the
`.hint` div directly):

<!-- HINT:smfret -->
<p>Single-molecule FRET (donor/acceptor pair analysis), <b>experimental</b> and early — v1 is the first two steps: finding real emitter positions, then reading out their intensity over time.</p>
<p><b>Analyse FRET</b> (default checked, right below <b>Average # of frames</b>) makes explicit that this module also works as a plain time-traces tool, not only a FRET one — unticking it disables/greys out <b>Pair DD + DA</b> (the one control that only makes sense once a real donor/acceptor pair is wanted); <b>Localize SOI</b>, <b>Get traces</b> and <b>Plot/Save traces</b> all stay fully usable regardless. With <b>Alternating-laser excitation</b> on and <b>Analyse FRET</b> off, <b>Get traces</b> still plots real <b>DD</b> and <b>AA</b> — there's just no donor→acceptor pair to derive an E/S value from, so the <b>E(S) histogram</b> stays unavailable, same as for any other unpaired result.</p>
<p><b>Alternating-laser excitation</b> (default unchecked) is for movies where the excitation laser alternates frame-by-frame (ALEX) — checking it reveals <b>First frame</b>, picking whether the movie's own first frame is a direct donor- or direct acceptor-excitation frame. This also affects the <b>Data projection</b> view (shown before any Localize/Calibration result exists) and smFRET's own <b>SOI composite</b> (once Localize SOI has run) the same way: both share one toggle next to the panel title (named for whichever channel it would switch to) that averages only the even- or only the odd-indexed frames instead of the whole movie, so the two excitation channels can be inspected — or localized — separately. Once sites of interest exist, changing this box or <b>First frame</b> runs <b>Localize SOI</b> again: sites, pairs and traces found with the other setting are dropped.</p>
<p><b>Localize SOI</b> averages the first <b>Average # of frames</b> frames (from frame 1) into one stable composite — real molecule positions stay bright and stack up in an average the way transient noise doesn't — then detects and fits each real emitter ROI once on that composite, the same "average, then detect once" approach <b>3D calibration</b>'s own <b>Fix bead x,y</b> uses. Uses the current detection/fit settings (Localisation). Results ("sites of interest", SOI) are shown in the reconstruction panel: ROI boxes + fit crosshairs over the composite image, not a real reconstruction — and also become the current result everywhere else (<b>View data/filtering</b>, <b>Save data</b>, and <b>Pairing of localisations</b>' own <b>Preview pairs</b>/<b>Pair &amp; plot sSMLM</b>, useful for pairing a donor/acceptor SOI candidate the same way sSMLM pairs a 0th/1st order — see <b>Pair DD + DA</b> below for a shortcut that does this from right here), replacing whatever the current result was before. <b>Fix sites of interest (SOI)</b> is checked automatically once sites are found — it's a status flag, not something you need to check by hand — and unchecking it discards the sites, that result, and both panels return to normal. Loading a different movie does NOT uncheck it by itself (only Localize SOI itself has any real consequence for it). With <b>Alternating-laser excitation</b> checked, the log line also breaks the total down by channel: it reports the candidate count on the channel just localized AND runs a second, on-demand detect+fit pass on the OTHER channel purely to report its own independent count too (no pairing has run yet at this point, so there's no real donor/acceptor IDENTITY to split by — see below).</p>
<p>Once an SOI composite is showing, changing <b>Average # of frames</b> or any Localisation field that affects detection (Threshold, σ_PSF, Window radius, the detection filter or its own threshold, Exact ±3σ box) re-runs <b>Localize SOI</b> automatically, no re-click needed — real SOI signals are commonly faint, so expect to hand-tune the threshold down and watch the composite update live rather than getting everything on the first try. Zoom/pan is preserved across each auto-refresh (only resets on an actual frame-size change), the same as the raw frame panel's own live preview, so zooming in on one faint candidate while tuning the threshold doesn't keep snapping back out. Whenever either composite is showing, a <b>Contrast</b> slider appears next to the reconstruction panel too (same fixed black/white stretch as the raw panel's own). Each of the two channels (<b>DD+DA</b>/<b>AA</b>, or <b>Donor</b>/<b>Acceptor dir. exc.</b> before Localize SOI) remembers its own Contrast range independently — the first time a channel's composite is shown it's auto-estimated, but a by-hand adjustment sticks: toggling to the other channel and back does not silently reset it. Clicking <b>Auto</b> explicitly reverts the CURRENT channel back to auto-estimating on future toggles.</p>
<p><b>Pairing method</b> picks which of two genuinely different approaches <b>Pair DD + DA</b> below actually runs — they target different optical layouts, not overlapping options, so the right choice depends on your setup rather than being a quality trade-off. <b>Dist. + angle</b> (distances and angles, default) fits a Distance/Angle histogram — suits an OVERLAPPING-region setup (diffraction-grating/prism), where donor and acceptor images share the same general sensor area and are only distinguished by a small wavelength-dependent dispersion offset. <b>Channels</b> (channel matching) directly registers two independently-detected point sets instead — suits a spatially SEPARATED setup (dual-view/image-splitter), where a histogram-based fit can't tell a genuine peak apart from a purely geometric bias: in a field of view much wider than tall, random point pairs are naturally more likely to be oriented along the long axis regardless of any real signal, and that axis commonly coincides with the true physical donor→acceptor bearing for a horizontal split. Selecting <b>Channels</b> reveals <b>Align channels match tolerance (px)</b> (default 2), which controls how close a mapped point must land to a real one to count as a match ONCE THE GEOMETRIC TRANSFORM HAS CONVERGED — an initial coarse translation-only search only seeds a full affine fit (rotation + scale + shear + translation, refined over a few rounds of fit-then-re-match at progressively tighter tolerance), since a real optical dual-view/image-splitter path commonly has a small relative rotation or magnification difference between its two channels that a plain shift can't capture; the converged mapping is expected to hold to genuine sub-pixel-to-few-px accuracy, so widen this only if genuine matches are still being missed after that refinement, not to compensate for an uncorrected shift. Changing it re-runs <b>Pair DD + DA</b> automatically whenever a pairing already exists.</p>
<p><b>Pair DD + DA</b> runs whichever method <b>Pairing method</b> selects, using the current sites of interest. <b>Dist. + angle</b> uses the distance/angle window of <b>Pairing of localisations</b> (the note under <b>Pairing method</b> links to it): it runs that section's own candidate-fit-and-pair steps (the same computation <b>Preview pairs</b> then <b>Pair &amp; plot sSMLM</b> do): it fits the distance/angle window, redraws the raw (left) panel with the resulting Distances/Angles histogram, and commits the pairing (writing each site's paired acceptor position/distance) — but skips the reconstruction panel's own side effects (no colour-map switch, no z-range change, no re-render), so it doesn't disturb whichever composite or time trace the reconstruction (right) panel is currently showing. With <b>Alternating-laser excitation</b> ticked, this always pairs the <b>direct donor excitation</b> channel's own sites — refuses with a log message if the SOI composite currently showing is the acceptor-excitation one instead; without ALEX there's only one channel, so it just runs. <b>Channels</b> instead finds the x-position GAP between the two channels directly from where the sites of interest themselves are detected (not an assumed frame-half-width), splits into a DD region and a DA region, builds a "truth" pool for the acceptor side — DA candidates plus, with ALEX on, a fresh independent AA localization (DA alone without ALEX) — then searches for the initial displacement that brings the most DD points close to a real truth point, closer ones counting more (starting from half the frame width to the right), refines that shift into a full geometric transform (rotation + scale + shear on top of translation) by repeatedly fitting the mapping from the current matches and re-matching at a progressively tighter tolerance, and the final matches within the tolerance become the pairing directly, each donor and each acceptor used once, no separate histogram/window step needed. Unlike <b>Dist. + angle</b>, a successful <b>Channels</b> run DOES touch the reconstruction (right) panel: it automatically shows an <b>Alignment overlay</b> — the donor channel (green), warped through the just-fitted transform, composited over the acceptor/DA channel (magenta), so a genuinely well-registered feature reads white and a real misalignment shows as separated green/magenta fringes — a direct visual check of the transform's own quality. A new <b>Show alignment</b>/<b>Show SOI composite</b> toggle next to the panel title switches back to the ordinary SOI composite and back again without recomputing anything (also swapping <b>Show alignment</b> in for the SOI composite's own <b>DD+DA</b>/<b>AA</b> cycle button while the overlay is up, since that button's own cycle has nothing to do with the overlay). The overlay shares the SOI composite's own <b>Contrast</b> slider — dragging it re-stretches both the green and magenta channels together from cached, already-warped data, no need to recompute the transform. Either way, once a pairing succeeds and the SOI composite is still showing, every site that became the ACCEPTOR side of a pair has its own ROI box and crosshair recoloured — the matching donor site keeps its usual colour, since a coloured box marks "this is the confirmed acceptor," not just "this site paired." <b>Dist. + angle</b> always colours dark orange (every acceptor position there is another entry of the SAME donor-excitation composite that's on screen). <b>Channels</b> colours dark orange too when the match came from that same DA region, but a match sourced from the separate, independently-fit AA composite (only possible with ALEX on) instead colours gold — a real but purely geometric, nearest-neighbour match rather than one validated against data visible in the composite you're looking at, worth being able to tell apart at a glance. The match itself uses a small position tolerance (a few px) rather than requiring an exact coordinate match, since an AA-sourced position comes from a genuinely different image/fit pass than the composite's own site list — an acceptor position with no sufficiently close site of interest nearby (rare, but possible for a noisier AA fit) is left in its ordinary colour even though it IS part of a real pair. Every site stays visible regardless, so it's easy to see how many (and which) actually paired, rather than the unpaired majority disappearing — toggling the <b>DD+DA</b>/<b>AA</b> composite view next to the reconstruction title afterward does NOT lose this. Once it succeeds, <b>Get traces</b> below automatically reads the resulting paired positions and splits DD into DD/DA.</p>
<p><b>Position donor</b> (shown with <b>Dist. + angle</b>, with or without ALEX) sets which way the acceptor lies from the donor. The fitted pair angle leaves two candidate directions, always 180° apart, and the pairs alone can't tell which one is right. It becomes available once the angle has been fitted (<b>Pair DD + DA</b> or <b>Preview pairs</b>) and is greyed out again when the pairs are dropped (<b>Unpair</b>, a fresh <b>Localize SOI</b>, unticking <b>Fix sites of interest (SOI)</b>). Choosing the other direction sets <b>Primary angle</b>, pairs again with donor and acceptor swapped, and measures existing time traces again. Any other change of the pairs (a Distance or Angle field, <b>Pair DD + DA</b>, <b>Unpair</b>) drops the time traces of the old pairs: run <b>Get traces</b> again. To find the right one, use the layout of your setup, or look at single traces: when the acceptor bleaches the donor becomes brighter, when the donor bleaches both go dark. With ALEX, the right direction also gives the higher AA signal.</p>
<p><b>Get traces</b> extracts every site's intensity — its known x,y only picks which window to look at, never re-detected — in every frame of the loaded movie, then plots the resulting intensity-vs-time curve(s) in the raw (left) panel, 4:3 letterboxed like every other plot here, <b>zoomable along the x-axis</b> (mouse wheel/pinch, same as the line-profile plot; double-click to reset). It's available as soon as sites of interest exist — before any pairing, it plots just <b>DD</b> (green). Once paired (<b>Pair DD + DA</b> above), DD splits into <b>DD</b> and <b>DA</b> (magenta) — DA is the LEADING position: with <b>Alternating-laser excitation</b> also checked, <b>AA</b> (blue) is sampled at that same DA-established acceptor position too, on the direct-acceptor-excitation frames. There is currently no other option for where AA is sampled from. By default this fits a 2D Gaussian (seeded at the site, position free to move) at each frame. With <b>Analyse FRET</b> ticked, smFRET picks the fit itself rather than following the sidebar <b>Fit method</b>: after <b>Pair DD + DA</b> <b>Dist. + angle</b> (grating/prism — the acceptor spot is dispersed along the donor→acceptor direction) it fits a rotated elliptical Gauss MLE whose axes are locked to each site's own D→A direction, so the width plotted in the sigma-vs-time panel is the width ALONG D→A (the spectral dispersion) and the width across it is fitted separately, whatever the camera orientation; after <b>Channels</b> (dual-view, no dispersion) and before any pairing it fits a spherical Gauss MLE (one width). Locking the axes assumes the spot's principal axes lie along D→A (true when dispersion dominates); for a spot tilted relative to D→A (e.g. astigmatism), untick <b>Analyse FRET</b> and use the sidebar's <b>MLE rotated</b>, which fits the angle freely and projects its width onto D→A. With <b>Analyse FRET</b> unticked, the sidebar's <b>Fit method</b> is used (spherical, least-squares or rotated elliptical). Pairing also estimates each channel's own PSF width from its composite fits (logged as <i>PSF from pairing</i>: along × across D→A for <b>Dist. + angle</b>, one width for <b>Channels</b>, AA from its own fit when ALEX is on) and uses it — instead of the single sidebar σ_PSF — to seed each channel's per-frame fit and to bound its width at 2× that estimate; the sidebar σ_PSF itself is left unchanged (changing it would re-run Localize SOI and discard the pairing). The localizations table's own <code>sx0th</code>/<code>sy0th</code>/<code>sx1st</code>/<code>sy1st</code> come from a different fit — the pairing step's axis-aligned elliptical least-squares fit of the averaged SOI composite, independent of this setting — so they are camera-x/y widths of the time-averaged spot, not per-frame widths along D→A. Either way the per-frame fit runs on the GPU when <b>Use GPU acceleration</b> is on and enough sites × frames × channels exist to make it worthwhile, exactly as an ordinary Localize run would; check <b>Aperture photometry (no fit)</b> to instead use a published aperture-photometry method (a circular signal disk plus a separate background annulus, background estimated by its 56th percentile) with no fit to diverge — recommended if the default trace still shows an implausible spike. <b>Set negative intensities to zero</b> (default checked) floors that method's own background-subtracted result at 0; untick it to keep a genuinely negative computed value instead, better for fitting an intensity distribution (e.g. an OFF-state population centred near zero with a real negative tail) than an artificial floor allows — a rejected fit still reports 0 either way. <b>Background from annulus</b> (default checked; <b>MLE spherical</b> and <b>MLE rotated</b>) holds each frame's background at the same local annulus estimate aperture photometry uses and fits only position, photons and width. With background free, a small fit window lets the fit trade a wider, dimmer peak for a lower background, inflating the photon count (or, with the aperture cross-check, rejecting the frame); anchoring it removes most of these, at unchanged position precision and a few-% photon undercount comparable to aperture photometry. It runs on the GPU too when <b>Use GPU acceleration</b> is on. After a first fit, the annulus background is re-measured with the fitted spot's own signal subtracted and the spot is fitted once more — a wide or spectrally dispersed spot otherwise leaks real signal into the annulus along its long axis, making the background read high and the fitted width and photons come out low. For the rotated elliptical fit this keeps the width along the donor–acceptor direction (which carries the spectral dispersion) within a few % of the truth on synthetic grating-like spots, while accepting far more frames than a fit with free background. smFRET rejects any per-frame fit whose width on either axis exceeds 2× that channel's PSF estimate from pairing (2 × σ_PSF before pairing). Toggling any of these three (or <b>Apply drift correction</b>, below) while a trace is already showing re-extracts every site's data with the new setting but keeps showing the SAME site at the SAME x-zoom — only a fresh click of <b>Get traces</b> itself jumps back to site 1. While a time trace is showing, the frame scrubber below the panel is replaced by a <b>site</b> scrubber — mouse wheel (over its slider) or the bar below the panel scrolls through sites instead of frames — and a <b>Show raw frame</b>/<b>Show time trace</b> toggle next to the panel title switches back and forth between the plot and the live frame (with its own ordinary Frame scrubber) without discarding the computed traces. Below the DD/DA/AA plot, a second stacked plot — sharing the same time x-axis — shows the CURRENT site's own <b>E</b> (orange) and, once ALEX and AA data are both present, <b>S</b> (teal) as a function of time, on the conventional [0,1] range; before a pairing exists it shows a placeholder message instead. With a fit, a frame gives an E only when DD and DA are both above 0 (0 means a rejected fit). With aperture photometry and <b>Set negative intensities to zero</b> unticked, every frame is a measurement: E is computed whenever DD + DA &gt; 0, even with one channel slightly negative, so it can leave [0,1] with the noise (plot range −0.5…1.5; the histograms note how many samples fall outside their range). Raise <b>Min DD + DA</b> to drop the noisy low-intensity frames from the histograms.</p>
<p><b>Apply drift correction</b> (default OFF) estimates drift on the loaded movie and shifts each frame's own extraction window to follow it before reading DD/DA/AA intensities — useful when a site of interest's own position isn't perfectly stationary over a long acquisition. Uses whichever <b>Drift correction method</b>/settings are currently configured in <b>Drift correction</b>'s own sidebar section (see <a href="#drift-params">its own reference</a>): <b>Cross correlation</b> runs directly on the raw movie, no Localize needed just to estimate it; <b>AIM</b> needs real localizations first, so this runs one full, silent Localize pass across the whole movie behind the scenes (using the current detection/fit settings) — a real, sometimes substantial added cost, unlike Cross correlation. Either way, the drift is counted from the mean of the frames <b>Localize SOI</b> averaged, which is where a site's x,y belongs. A sample that moves by more than a pixel during those frames blurs the sites: the log then says so, and a lower <b>Average # of frames</b> helps.</p>
<p><b>Save traces</b> saves every site's own DD/DA/AA (whichever apply) intensity- and, when a real fit was used (not aperture photometry), width-vs-time trace as one JSON file, one record per site — each carrying its own <code>x</code>/<code>y</code> (and <code>x2</code>/<code>y2</code> once paired), a <code>time_s</code> array, <code>photonsDD</code>/<code>photonsDA</code>/<code>photonsAA</code>, and <code>sigmaDD</code>/<code>sigmaDA</code>/<code>sigmaAA</code> (whichever exist for that site). A gap (no fit attempted that frame, or a frame that wasn't this channel's own turn under ALEX) is written as JSON's native <code>null</code>. Does NOT save the pooled <b>E(S) histogram</b> data — that's directly recomputable from the saved DD/DA/AA arrays, so it was dropped as pure duplication. Enabled as soon as <b>Get traces</b> has produced a result. The file also records <code>frametime_s</code>, <code>alex_enabled</code>, <code>alex_first_frame</code>, <code>pixel_size_nm</code> (x, y and sigma are in camera pixels), <code>extraction_method</code> (which of the real extraction paths produced this file), <code>use_elliptical_width</code>, and <code>gain_photons_per_adu</code>/<code>camera_offset_adu</code>/<code>intensity_unit</code> (the intensities are <code>(raw − offset) × gain</code>: photons, or ADU with gain 1) — the settings needed to redraw the trace correctly, not just the raw numbers.</p>
<p><b>Plot traces</b> (greyed out until <b>Get traces</b> has run) re-shows the existing time traces in the left panel, and the <b>E(S) histogram</b> in the right one once paired, without re-extracting — handy after switching a panel to a raw frame or another plot. It keeps the site and zoom you last looked at.</p>
<p>Selecting a saved traces file with <b>Load data</b> reverses <b>Save traces</b> — loads a previously-exported file and shows its Time trace plot / <b>E(S) histogram</b> directly, with no raw movie, <b>Localize SOI</b> or pairing needed at all: the traces keep the excitation scheme and the pixel size of their file (a <b>Pixel size</b> entered afterwards counts instead); it restores <b>Frame time (s)</b>, <b>Alternating-laser excitation</b>/<b>First frame</b> (not while sites of interest are there, which those settings would detect again) and, when present, the <b>DD + DA</b>/<b>AA</b> range from the file (a missing/<code>null</code> max restores "no upper limit", not whatever the sidebar already had) so both plots redraw exactly as they looked when exported, then reconstructs everything the plots need from the file's own numbers alone. The one thing it can't restore is the <b>SOI composite</b> or the ROI thumbnails' own pixel crops — the composite image itself was never part of this file, only the fitted positions and intensities — so the reconstruction panel is left untouched, and thumbnails only render (and only look meaningful) if a movie happens to already be loaded that's genuinely the same one the traces came from.</p>
<p><b>E(S) histogram</b> pools every site's own DD/DA/AA samples across ALL time points into one population-level FRET histogram, drawn in the <b>reconstruction (right)</b> panel — deliberately not the raw (left) one, so it can sit alongside the Time trace plot (or the SOI composite) rather than replacing it. A real per-SITE trace naturally has too few points to histogram meaningfully on its own, so this deliberately mixes every site and every frame into one plot (the Time trace plot's own second E/S-vs-time subplot, above, is the per-site, time-resolved complement to this pooled, population-level one). Without ALEX (or without AA data), it's a 1D histogram of E = DA/(DD+DA). With ALEX and AA data, it's a 2D joint density plot of E vs. <b>S</b> = (DD+DA)/(AA+DD+DA) (the standard ALEX stoichiometry), rendered as hexagonally-tiled bins (no blurring — each hexagon's own fill colour, viridis, reflects its own sample count directly, no colour bar needed), with E's own 1D histogram (with its own count axis, extending the main plot's own left S-axis line upward) along the top and S's own (likewise, extending the main plot's own bottom E-axis line rightward) along the right — the classic ALEX "E-S" plot layout, sized so the two marginal histograms get real visual room rather than being squeezed into thin strips beside a dominant central density plot. <b>DD + DA</b> (and, in E/S mode, <b>AA</b>) — shown as dual-range slider rows underneath the reconstruction panel, styled the same as the raw panel's own <b>Contrast</b> slider (a min AND a max handle, paired min/max number boxes, no +/− steppers) — are per-SAMPLE burst-selection RANGES: a (site, time point) sample is only included once its own donor-excitation total (or, for AA, its own direct-acceptor-excitation) intensity clears the minimum AND stays under the maximum, the standard technique for excluding a sample too dim (or, once a max is set, too bright — e.g. a saturated pixel or outlier) for E (or S) to be a meaningful ratio rather than noise. <b>DD + DA</b> defaults to 0–∞ and <b>AA</b> to 1–∞ (no upper limit) — the Max box is simply left blank; clearing it manually reverts to no limit again. Both sliders' own ceiling is set from the actual loaded traces' observed intensity range, and dragging either handle (or typing a value into either box) redraws live. DD and DA are each also required strictly greater than 0 individually, not just their sum: a rejected/non-converged fit reports a real, meaningful 0 on just one channel, which would otherwise clamp E to exactly 0 or 1 and pile spurious samples at the histogram's own edges rather than dropping them. AA has no such hard rule — only its own <b>AA</b> range: the default minimum of 1 drops frames where the AA fit was rejected (AA = 0), and setting it to 0 includes them, placing them at S = 1 (the donor-only population). Showing either plot hides the SOI composite's own Contrast slider (meaningless here) and folds into the reconstruction panel's own donor/acceptor toggle (next to its title) as a THIRD stop — with <b>Alternating-laser excitation</b> on, that button now cycles DD+DA composite → AA composite → E/S histogram → back to DD+DA, so you can flip between all three without recomputing anything. With it off, the same button (below the plot) switches between the E histogram and the SOI composite. The panel is titled <b>E histogram</b> for the 1D plot and <b>E/S histogram</b> for the 2D one, and the toggle names whichever it leads to (<b>Show E</b> or <b>Show E/S</b>).</p>
<p>The Time trace plot shows small <b>ROI</b> thumbnails (DD/DA/AA, shown only for whichever channel actually exists for the current site) — in a column right of the plots when the panel is wide, otherwise in a strip below the E/S plot. The trace uses the whole panel (at least 480 px tall; square for a tall movie), so an extreme frame shape no longer squeezes the plots. Each thumbnail is a contrast-stretched crop of the real camera pixels around each channel's own extraction position, one FIXED representative frame per channel (the first donor-excitation frame for DD/DA, the first acceptor-excitation frame for AA), not scrubbed with the main Frame slider — each marked with a magenta crosshair at the EXACT fitted sub-pixel position used for that channel's own extraction, so you can check both that a position genuinely sits on a molecule and that the fit itself actually landed there. Update automatically when scrubbing between sites. The SOI composite (right panel) also highlights the currently-shown site directly — a blue circle around its DD position (and, once paired, a second one around its DA/AA position, joined by a line), so it's easy to see where in the composite the trace you're looking at actually came from while scrolling through sites.</p>
<p>A third stacked plot (sharing the same time x-axis as the two above it) shows the CURRENT site's own fitted PSF width — sigma, in nm — for DD/DA/AA over time, using the SAME colours as the intensity plot above so each channel reads consistently across both. Only available when a real fit actually ran: unavailable (a placeholder message instead) under <b>Aperture photometry (no fit)</b>, which has no fitted width to report at all, or for a session restored via <b>Load data</b> from a file saved before this plot existed. With the sidebar's <b>Fit method</b> set to the default spherical fitter, this is that fit's own single isotropic sigma per frame. Set to <b>MLE rotated</b> instead, each channel is independently fit with its own elliptical width (σx, σy) and rotation, and what's plotted is that ellipse's own EFFECTIVE width specifically along the site's donor→acceptor bearing (the fixed direction between its DD and DA/AA positions) — a rotated ellipse has no single width without picking a direction, and the donor↔acceptor axis is the one this app otherwise cares about (dipole orientation) — falling back to the ellipse's own plain mean width for an unpaired site (DD only), which has no such direction to project onto.</p>
<p><i>If <b>Average # of frames</b> is set higher than the loaded movie's own frame count, it's silently clamped to the whole movie.</i></p>
<!-- /HINT:smfret -->

### Segmentation - Bacteria (`spt`) {#segmentation-params}

*Module:* **spt** — the sidebar's **(Advanced) Segmentation - Bacteria** section; see [§2](#segmentation).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `segAreaMin` | Min. cell area (px) | number (int) | 0 | — | 1 (buttons 10) | 50 |
| `segAreaMax` | Max. cell area (px) | number (int) | 0 | — | 1 (buttons 50) | ∞ (shown in the empty field; then the largest cell of the mask until a value is entered) |
| `segExcludeBorder` | Exclude cells at the border | bool | — | — | — | true |
| `segMethod` | Segmentation method | enum (`watershed`, `model:<key>`) | — | — | — | Watershed |
| `segLiveEnabled` | Live segmentation (movies) | bool | — | — | — | true |
| `segHMin` | Seed dynamics (H) | number | 0 | — | any (buttons: about 2% of the source range) | 10% of source range on load |
| `segThreshold` | Intensity threshold | number | — | — | any (buttons: about 5% of the source range) | Source minimum on load, rounded down |
| `segPeakFlooding` | Peak flooding (%) | number | 0 | 100 | 1 (buttons 5) | 100 |
| `segInvert` | Invert intensity | bool | — | — | — | false |
| `segOpacity` | Segmentation opacity (%) | number (int) | 0 | 100 | 1 | 50 |
| `segModelFgThreshold` | Model foreground threshold | number | 0 | 1 | 0.05 (buttons 0.1) | 0 (blank = the model's own value) |
| `segModelHMin` | Model seed dynamics (distance) | number | 0 | 1 | 0.01 (buttons 0.05) | 0 (blank = the model's own value) |
| `segModelInvert` | Model invert intensity | bool | — | — | — | false |

`segMethod` is `watershed`, or `model:<key>` for a model loaded in this session
(the 12-hex-digit key of [§2](#segmodel)); a model is never itself a parameter.
A settings file or autorun value naming a model that is not loaded keeps the
current method and logs a `!!!` line. The three model rows are the sidebar's
**Foreground threshold**, **Seed dynamics (distance)** and **Invert intensity**
(the table gives their PARAMS labels), shown only while a model is selected. **Load model…**, the menu's last entry, is an action and never a `segMethod` value.
There is no Segmentation source entry: what is segmented follows one rule ([§2](#segmentation)),
and a `segSourceMode` key in a settings file, an autorun URL or an `analyze()`
config is ignored with one info line.

`segLiveEnabled` decides whether a model on a movie of several frames segments the frame shown, live, or the Data projection, once. The switch the **Apply segmentation** button turns on is not a setting: every load starts without a segmentation.

**In-app "more info…" popup** (`hint-segmentation` in `webSMLM.html`; synced by `tools/sync_hints.mjs` — edit here, then run the script, never edit the `.hint` div directly):

<!-- HINT:segmentation -->
<p>The <b>Segmentation - Bacteria</b> section makes a labelled cell mask (0 = background, 1, 2, 3, … = cells) from a bright-field image or the loaded data, with <b>Watershed</b> or a learned model; <b>Single-particle tracking</b> can then track each cell separately. Choose the method and its settings, load a source image if you have one, then click <b>Apply segmentation</b>. After that, a changed setting segments again by itself, and clicking <b>Apply segmentation</b> again segments at once. Loading another dataset or rotating clears the source image and the mask (a crop cuts them with the region).</p>
<p><b>Load source image</b> loads a separate image to segment, e.g. bright field, even while localizations come from the movie or CSV; its width and height must match a loaded movie. A stack is averaged into its projection (as the Data projection), shown in the left panel and used for all further segmentation; a red Caution line in the log says so. An outermost camera row or column that differs strongly from the rest is left blank and belongs to no cell (the log names it); the movie itself is not changed. A separate image always takes priority. <b>Load segm. image</b>, beside it, loads an integer-labelled mask (0 = background, positive integers = cells) instead of segmenting; it is used at once. Changing a watershed control segments the selected source again. Replacing the mask clears earlier Track results; click <b>Track</b> again.</p>
<p><b>Segmentation method</b> chooses what makes the mask: <b>Watershed</b> or a learned model. <b>Load model…</b>, the last entry of the menu (also <b>Load data</b>), opens the file picker and adds a <code>.safetensors</code> model file written by <code>tools/segmodel</code> to the list and selects it (the menu keeps the previous method if you cancel), without touching the loaded movie or any result. At most 4 stay loaded (the least recently selected is unloaded). The bundled model is in <a href="https://github.com/HohlbeinLab/webSMLM/tree/main/models/segmentation" target="_blank">models/segmentation</a> of the repository; on the web page a <b>Download</b> button below the menu fetches it from the same site, but only after a warning that this is a network request and you accept it. <b>Remember loaded models</b> (on by default; shown once a model is loaded or remembered) keeps a loaded model in this browser, so after a reload it is listed as <i>(saved)</i> and loaded when chosen; switching it off deletes the remembered models. What a model segments is automatic (see below) and gives an ordinary mask that the preview, <b>Show image</b>, the area limits and per-cell <b>Track</b> use as before; its rows replace the watershed rows, right below the menu. <b>Foreground threshold</b> is the probability from which a pixel belongs to a cell and <b>Seed dynamics (distance)</b> merges (larger) or splits (smaller) touching cells; 0 or blank uses the model's own value, shown as the placeholder, and changing them re-runs only the post-processing, in a background worker (the mask on screen stays until the new one is ready, and the page keeps responding). <b>Invert intensity</b> flips the image before the network, for cells brighter than their surroundings (the opposite of the training images): it can help or hurt, and the out-of-range warning may not notice a wrong polarity, so judge the mask by eye. A model is trained across a range of pixel sizes: inside it the image is used as it is, outside it is resampled to the nearer bound of the range (logged), and a <b>Pixel size (nm)</b> more than 4× outside is refused. When the image's features lie far from the model's training images a <code>!!!</code> line warns that the masks may be wrong; the result is never blocked or changed. The log shows the model and its last run (segmented cells kept, GPU with its adapter name / CPU workers / main thread, times: the network, and <b>cell splitting</b>, the model's own step that cuts touching cells apart; it is not the Watershed method).</p>
<p><b>Seed dynamics (H)</b> suppresses shallow peaks; larger values tend to merge cells. <b>Intensity threshold</b> excludes dim pixels in the source's own units. <b>Peak flooding</b> sets how far peaks grow toward that threshold (100% reaches it). <b>Invert intensity</b> makes dark cells bright peaks; the image is shown inverted too (Source image, the grey under the cells, Show image, the overlay), as is a model's own Invert intensity while that model is selected. Each source starts with H at 10% of its intensity range, threshold at its minimum (rounded down to a whole number), flooding at 100%, and inversion off. The − and + buttons (and the arrow keys) move in steps that fit the source: about 2% of its intensity range for H and 5% for the threshold (5 and 10 for an 8-bit image); any value can be typed. At that minimum, watershed may assign visible background to cells; raise the threshold or load a mask with 0-valued background if it should be excluded from Track. Changing a control regenerates the mask without rereading the source.</p>
<p><b>What Apply segmentation segments</b> follows one rule, and the log says what, right now (a <i>Segmenting: …</i> line each time it changes). <b>Watershed</b> segments a loaded source image, else the Data projection. A <b>model</b> segments a loaded source image (once); else, for one-frame data, the frame (once, committed: <b>Track</b>, <b>Show segm.</b> and the histogram use it); else, for a movie of several frames, the frame shown, live, while <b>Live segmentation (movies)</b> is ticked (the default), or the Data projection, once, while it is unticked. Live mode segments the frame while you move the <b>Frame</b> slider, with no source image; it needs <b>Apply segmentation</b>, <b>Live segmentation (movies)</b>, a model and a movie of several frames, or a live-streaming session (then it segments the newest streamed frame as the chunks arrive). Loading a source image or a mask ends it with one log line. The live mask is only a display layer on the raw panel, at <b>Segmentation opacity</b>: it is never the mask used for the reconstruction overlay or <b>Track</b> (to track from a model on a movie, load a source image of the same size or a mask, or untick <b>Live segmentation (movies)</b> to segment the Data projection). Each frame's network output is cached (up to 512 MiB, 64 MiB on a memory-constrained device; the Mem readout counts it), so going back to a frame or changing the model rows or <b>Use GPU acceleration</b> runs no network again, and the four frames on each side are computed when the browser is idle; a frame still being computed shows the nearest cached mask, named in the `Live:` log line. Turning each displayed frame's maps into labels (cell splitting) runs in a background worker, so the page keeps responding. The older <code>segSourceMode</code> setting is ignored with one info line; <code>analyze()</code> has no live mode.</p>
<p><b>Show image</b>, beside <b>Apply segmentation</b>: hold it to see the original source in both panels, with reconstruction localizations over it; release to restore the segmentation at the same opacity and zoom. <b>Segmentation opacity</b> blends cell colours over the grayscale source and the reconstruction: 0% shows the source or ordinary reconstruction alone; 100% gives opaque cell colours while localization signal remains visible. This display scaling does not change watershed pixel values. An imported mask with no matching source remains an opaque mask; the hold preview needs a matching source. The raw-panel toggle on the segmentation view cycles the segmented image, its source (the loaded source image, e.g. bright field, else the Data projection) and the cell-area histogram. <b>Min./Max. cell area (px)</b> (default 50 to no limit; inclusive) select the cells that are tracked <i>and</i> drawn, by one rule: what you see is what <b>Track</b> tracks, and the counts read "N of M segmented cells kept" (M is everything the segmentation found, N what passes these limits; cells it missed are in neither). <b>Exclude cells at the border</b> (on by default) also leaves out the cells the image border cuts off, whose length, area and tracks would be biased; untick it when cells are larger than the image. Changing a limit repaints at once, without running the model again; press <b>Track</b> again to re-track. The area histogram dims the cells outside the limits, marks Min. and Max. as dashed lines and follows a change at once; its axis ends just above a Max. you entered, and before that leaves off a region far larger than the cells, such as a watershed's background (counted in its label); the default Min. of 50 px hides slivers on screen too. Blank Max. means no upper limit; a new mask of another kind sets it to its largest cell. <b>Apply segmentation to filter tracks</b>, the first row of <b>Single-particle tracking</b>, makes <b>Track</b> link each cell separately with these limits. <b>Track</b> reports an invalid area range or a missing mask (with only a live mask it points to <b>Load source image</b> or <b>Load segm. image</b>).</p>
<p>Once a segmentation image is loaded, <b>SMLM reconstruction</b>'s panel title gains a <b>Show segm.</b> button — the full mask is blended over the ordinary reconstruction at the same opacity as the raw panel, with sparse localization signal kept visible. Click again, now <b>Show overlay</b>, for the localizations on the source image itself (a loaded source image such as bright field, else the Data projection), as while holding <b>Show image</b> but kept on (offered once there are localizations and a source image of the mask's size); <b>Show recon.</b> goes back. Before Localize the same button blends the cells over the Data projection (with one-frame data and a model as soon as the mask is committed); cells outside the area limits are not drawn. Both panels use the same image-pixel coordinates, and per-cell tracking reads those mask pixels. For CSV data, <b>Pixel size (nm)</b> converts positions in nm to image pixels; use the acquisition's camera calibration. Changing it moves localizations relative to the fixed image, but does not trim the mask, change cell areas or delete CSV rows. The reconstruction keeps all CSV points visible, including those outside the mask. Their count is reported, and <b>Track</b> stops until the coordinates are calibrated. After changing Pixel size, click <b>Track</b> again to recompute previous per-cell results. Watershed itself needs only image pixels; sparse localization bounds cannot establish the camera pixel size exactly.</p>
<p>CSV detections can leave an empty rim inside the image when localization fitting needs space near its edges. The mask still covers the source image's real pixels; an edge without detections cannot create tracks. The app reports the observed rim when it spans every edge. Keep the image mask at its native size rather than trimming it to the outermost detection.</p>
<p><b>Saving.</b> <b>Save data</b> as <code>.hdf5</code> also stores the mask and the image it was made from; <b>Load data</b> puts both back with the area limits, and keeps the file's cell and track numbers.</p>
<p><b>Crop and zoom.</b> Cropping (and restoring the full frame) keeps the segmentation on and segments the new region: the model sees only the cropped pixels, live mode restarts on the cropped frames, one-frame data gives one mask of the region. A loaded source image or mask of the original movie's size is cut with the same rectangle and restored on uncrop; one of any other size is dropped with a <code>!!!</code> line saying why. When a parameter changes (<b>Foreground threshold</b>, <b>Seed dynamics</b>, <b>Invert intensity</b>, the Watershed's settings, the method), the left panel keeps its zoom and pan, and the reconstruction panel its own; the view is fitted again only for a new image size.</p>
<!-- /HINT:segmentation -->

### Single-particle tracking (`spt`) {#spt-params}

*Module:* **spt** — see [§2](#spt).

`frametime` (renamed from `sptFrameTime` in v0.12.1-dev) has no page control
inside this module any more — it's a pinned, always-visible sidebar row
next to **Pixel size (nm)**, since it's a per-dataset acquisition property
like pixel size, shared with the smFRET time traces. See
[§1](#sidebar-pxnm-frametime) for the relocation
and the temporary `sptFrameTime` back-compat alias.

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `segFilterTracks` | Apply segmentation to filter tracks | bool | — | — | — | false |
| `sptSearchRange` | SPT search range (nm) | number | 10 | 5000 | 10 | 800 |
| `sptMemory` | SPT memory (frames) | number (int) | 0 | 20 | 1 | 0 |
| `frametime` | Frame time (s) | number | 0.0001 | 10 | 0.001 | 0.01 |
| `sptLocError` | SPT localization error (nm) | number | 0 | 500 | 1 | 35 |
| `sptTrackLenMin` | SPT min track length (locs) | number (int) | 2 | 1000 | 1 | 5 |
| `sptDPlotMin` | SPT D plot min (µm²/s) | number | 0.0001 | 1000 | 0.001 | 0.004 |
| `sptDPlotMax` | SPT D plot max (µm²/s) | number | 0.0001 | 1000 | 0.1 | 10 |
| `sptShowTracksPct` | Show tracks (%) | number | 0.1 | 100 | 1 | 10 |
| `sptTracksColorByD` | Colour tracks/graphs by mean D | bool | — | — | — | true |
| `sptLut` | Colour map (tracking) | enum | — | — | — | `fire` (options: `fire`, `inferno`, `viridis`, `turbo`, `hsvBlue`, `grey`) |

**In-app "more info…" popup** (`hint-spt` in `webSMLM.html`; synced by
`tools/sync_hints.mjs` — edit here, then run the script, never edit the
`.hint` div directly):

<!-- HINT:spt -->
<p><b>Apply segmentation to filter tracks</b> (first row, off by default): ticked, it opens <b>Segmentation - Bacteria</b>, and <b>Track</b> stays greyed out until a mask is there (<b>Apply segmentation</b> or <b>Load segm. image</b>). With it ticked, <b>Track</b> links each qualifying cell's own localizations SEPARATELY (a track can never cross a cell boundary), rather than one whole-field-of-view pass — ported from the user's own <code>sptPALM-Python</code> pipeline's <code>apply_cell_segmentation_sptPALM.py</code>/<code>tracking_sptPALM.py</code> (<code>use_segmentations</code> branch). Localizations in no cell are not tracked.</p>
<p>If there is a mask but <b>Apply segmentation to filter tracks</b> is off, <b>Track</b> links the whole field and the log warns how many tracks run from one cell into another.</p>
<p><b>Cell numbers</b>: as soon as there is a mask, every localization has a <code>cell_id</code> (the cell it lies in, counted from 1; −1 = none: background, or a cell outside <b>Min./Max. cell area</b>) and that cell's <code>cell_area [px]</code>, with or without <b>Track</b>. Both are columns of <b>View data/filtering</b> (try <code>cell_id &gt; 0</code>) and of <b>Save data</b>, and follow a new mask or other area limits. One mask holds for the whole movie: dividing cells and generations are not followed.</p>
<p>Links each frame's localizations onto the previous frames' active tracks — a trackpy-<b>inspired</b> variant (same <code>search_range</code>/<code>memory</code> terminology and linking philosophy as the Python <code>trackpy</code> package), not a literal port of its source, since there's no way to call real Python trackpy from a static HTML page. Frame-to-frame candidates within <b>Search range</b> are grouped into small connected clusters and each solved via an optimal assignment (smallest sum of squared steps, where a track left without a link counts as search range²), which keeps crossing trajectories from swapping identity in the common case. <b>Memory</b> lets a track skip up to that many frames with no detection and still be relinked when it reappears.</p>
<p>Every localization gets a <code>track_id</code> (even length-1 tracks); track-length filtering happens only at the diffusion-coefficient step. <b>Track</b> is safe to re-run any time — it only sets/overwrites <code>track_id</code>/<code>D_coeff</code>, never drops or replaces rows, so there's no separate "original vs. tracked" state to manage the way sSMLM's Pair/Unpair needs.</p>
<p>One diffusion coefficient (D, µm²/s) is computed per track with at least <b>Min track length</b> localizations, from the gap-corrected mean of ALL of that track's own single-frame squared displacements (an average, not a linear MSD-vs-lag-time fit) — corrected for <b>Localization error</b>: D = MSD/(4·frame time) − error²/frame time (for a track with gaps, a step over n frames contains only 1/n of the error per frame, and that much less is subtracted). Changing <b>Frame time</b> (pinned in the sidebar next to <b>Pixel size (nm)</b>, not inside this section) or <b>Localization error</b> after <b>Track</b> has run instantly rescales every already-computed D (and the shown histogram) from cached per-track MSDs, no re-tracking needed — only <b>Search range</b>/<b>Memory</b>/<b>Min track length</b> require a fresh <b>Track</b> click, since those change which tracks/steps exist in the first place. D also follows <b>Pixel size (nm)</b>, but <b>Search range</b> was then applied at the old one, so the log asks for a new <b>Track</b>.</p>
<p><b>Track</b> immediately plots a histogram of D (on a log axis in µm²/s — D commonly spans orders of magnitude between bound/slow and free/fast populations) in the raw panel; a track whose corrected D comes out non-positive (near-immobile/very-short tracks, where MSD can end up below the subtracted error term) is excluded from that histogram rather than pooled into a fake spike, with the excluded count logged. <b>D plot min/max</b> set the histogram's own display range (tracks outside it are likewise excluded from the plot only — the logged mean/median D always reflect every qualifying track, not just the plotted window); defaults match the reference pipeline's own histogram range. <b>Show histograms</b> redraws it later without re-tracking. A toggle next to the raw panel's own title (labelled <b>Diffusion</b> or <b>Track length</b>, whichever it would switch to) swaps to the underlying track-length distribution instead (every linked track, log-scaled count axis since it usually falls off steeply) with an overlaid exponential fit (count ~ e<sup>−L/τ</sup>, a photobleaching-limited survival model) — τ is logged in both locs and seconds (via <b>Frame time</b>); a marker shows the current <b>Min track length</b> and moves live as that field is edited (no re-Track needed — only the marker moves, the bars themselves don't depend on it), so use the histogram to judge whether it's set sensibly for this data. If a fresh <b>Track</b> run has no track meeting <b>Min track length</b> for a D estimate, <b>Show histograms</b> opens on the track-length view instead of an empty D plot.</p>
<p><b>Show tracks</b> plots a subset of tracks as lines directly on the <b>SMLM reconstruction</b> (thickness = one reconstruction pixel's own on-screen size at the current zoom, capped so zooming in a long way can't blow a track up into an oversized shape), a filled circle marking each track's own start point (diameter = 2x the line thickness, same colour as the line), and its track number in white on a semi-transparent grey backing box (matching the scale bar's own) for legibility — growing larger the further you zoom in — legible tracks require zooming in, since real data is usually dense. Only tracks meeting <b>Min track length</b> are eligible (the same threshold Track's own D estimate uses); <b>Show tracks (%)</b> (default 10%) then samples a fixed, reproducible percentage of those, so a dense dataset stays plottable — raising it never reshuffles the tracks already shown, it only reveals more, and the exact same track identities come up every time for a given dataset. <b>Colour tracks/graphs by mean D</b> (checked by default) colours each shown track by its own mean diffusion coefficient, and with it the bars of the D histogram and the dots of the MSD plot, all with <b>Colour map (tracking)</b> on one log scale over <b>D plot min/max</b> (a D outside the range, or ≤ 0, takes the colour of the nearest end; a colour-scale legend is centred along the panel's right edge — a track with no qualifying D estimate, e.g. too short, is drawn a neutral grey instead); uncheck it for plain magenta tracks and single-coloured graphs instead. Click a track (anywhere along its own line) to select it — it highlights magenta in colour-by-D mode, or the same green the raw panel's own ROI boxes use otherwise; click it again, or a different track, to change the selection. Turning the overlay on also switches the reconstruction to the <b>Grey</b> colour map, so the tracks' own colouring doesn't compete with a coloured density map. A toggle next to the <b>SMLM reconstruction</b> title (<b>Show tracks</b>/<b>Hide tracks</b>) switches the overlay on and off without re-plotting.</p>
<p><b>Show track data</b> opens a sortable, filterable table of the per-track summary — one row per track (<code>track_id</code>, <code>n_locs</code>, <code>D_coeff</code>, mean x/y, first/last frame), not one row per localization (see <b>View data/filtering</b> for that). Click a column header to sort by it; type a filter (e.g. <code>n_locs &gt; 10</code>, joinable with <code>and</code>/<code>or</code>) and press Enter to apply it — cumulative, removable filter chips, same grammar as the main table. A v1 kept deliberately simple for now (no histogram-of-column, no link back to the reconstruction yet).</p>
<p>Ported from the user's own <code>sptPALM-Python</code> pipeline (L. lactis sptPALM) — see <a href="https://websmlm.readthedocs.io/en/latest/content/09-references-further-reading.html" target="_blank" rel="noopener">References &amp; further reading</a>. No length-resolved D histogram yet — see <code>docs/REFACTOR_PLAN.md</code>.</p>
<!-- /HINT:spt -->

Defaults are ported from the user's own `sptPALM-Python` pipeline's
`set_parameters_sptPALM.py` (L. lactis sptPALM), converted from that
pipeline's µm convention to webSMLM's own nm convention for spatial params
(0.8 µm → 800 nm, 0.035 µm → 35 nm) — a different setup's own step sizes and
localization precision will sit elsewhere, so treat these as a starting
point, not a universal default. `frametime` is not auto-applied from the
loaded stack — set it to match your own movie's real acquisition interval.
A TIFF/ND2 file's own embedded frame interval, when present, is logged on
load (never auto-applied — see **in/out** in `CLAUDE.md`), which can help;
but treat it as one input, not the final word — the bundled
`experimental_data/` L. lactis test file is a real example of why: its
filename implies 50 ms/frame, but its own embedded `finterval` tag says
5 ms, an unresolved 10× discrepancy. See [§2](#2-module-reference)'s **spt**
entry for the full linking/diffusion-coefficient algorithm.

### Pipeline behaviour (`pipeline`) {#pipeline-behaviour-params}

*Module:* **pipeline** — see [§2](#pipeline).

| id | Label | Type | Min | Max | Step | Default |
|---|---|---|---|---|---|---|
| `liveUpdate` | Real-time update | bool | — | — | — | true |

### Pipeline: preview / export tuning (`pipeline`) {#pipeline-tuning-params}

No page control — settings-JSON only.

*Module:* **pipeline** — see [§2](#pipeline).

| id | Label | Min | Max | Step | Default |
|---|---|---|---|---|---|
| `rawPreviewMs` | Raw-panel live-preview interval (ms) | 16 | 2000 | 10 | 200 |
| `srPreviewMs` | Reconstruction live-preview interval (ms) | 50 | 5000 | 50 | 800 |
| `srPreviewMaxMs` | Reconstruction live-preview interval ceiling (ms) | 800 | 60000 | 1000 | 15000 |
| `stackProjCap` | Data-projection frame sample cap | 10 | 5000 | 10 | 300 |
| `exportMinLong` | PNG export minimum long edge (px) | 500 | 8000 | 100 | 2000 |

`rawPreviewMs` gates the raw (left) panel's live redraw during a Run —
time-based rather than a frame count, so updates land at a steady cadence
regardless of per-frame detect/fit cost. `srPreviewMs` is the shortest time
between two updates of the reconstruction (right panel). For large images or
many localizations it grows to three times what an update takes (the fastest
of the last three, at most `srPreviewMaxMs`), so the updates stay a small part
of a long Run. See the **pipeline** module / `run()`.

---

## 4 · Settings JSON format

Written by **Save settings**, read by **Load settings**.

```json
{
  "format": "webSMLM-settings",
  "version": 2,
  "appVersion": "0.12.5",
  "created": "2026-08-08T12:00:00.000Z",
  "values": { "pxnm": 160, "gain": 0.1248, "camoffset": 100, "winr": 4, "...": "..." }
}
```

- `values` is `{id: value}` for **every** `PARAMS` entry (not just ones with
  a page control) — the only way to set the no-page-control entries
  (`workerBatch*`, `srPreview*`, etc.) is a loaded file like this. Values are
  numbers, booleans, or strings (enums, and the one free-text entry,
  `simulation_psfZernikeCustom`: e.g. `"0,0,0,0,0,80,0,0,0,0,0,0,0,0,0"`; `""` =
  use the preset).
- `version` is the settings-file **format/schema** version (bumped only when
  the JSON's own wrapper shape changes) — a different thing from
  `appVersion` (v0.12.5-dev), the actual webSMLM release that wrote the
  file, parsed live from the running page's own version at save time.
- On load, unrecognised keys are logged (`"not recognised — ignored"`) and
  skipped rather than erroring — old files stay loadable across versions.
  One exception: a file with `sptFrameTime` (renamed to the global
  `frametime` in v0.12.1-dev — see [§1](#sidebar-pxnm-frametime)) has that
  key aliased to `frametime` before the loop runs, not silently dropped —
  a TEMPORARY back-compat step, removed once old saved files have had time
  to migrate (a fresh **Save settings** always writes `frametime`).
- **Version-mismatch advisory** (v0.12.5-dev): if the loaded file's own
  `appVersion` is NEWER than the running page's, a warning names both
  versions, lists the unrecognised key(s) that came with it, and points at
  the GitHub releases page — the usual real-world cause of an unrecognised
  key is a settings file saved by a newer webSMLM that added a setting this
  build doesn't have yet. An older file with no `appVersion` at all (saved
  before this check existed) still gets a softer "possibly saved by a newer
  version" advisory whenever it carries any unrecognised key, since there's
  no version number to be definite about. Either way this is advisory
  only — every recognised key still applies exactly as before; nothing is
  ever rejected or blocked because of a version mismatch.
- DOM-backed entries dispatch a real `change` event when set, so any
  existing listener (live preview, "Fix bead x,y" retrigger, …) reacts
  exactly as if the user had edited the control by hand.
- Today this only round-trips `{id: value}` — not `min`/`max`/`step`, which
  live solely in the hardcoded registry (see `docs/REFACTOR_PLAN.md` for the
  planned extension).

---

## 5 · Table & filter grammar

Opened by **View data/filtering**. Base row set is `getBaseLocs()` — raw
localizations, or (if a `tempClusteringXY`/`tempClusteringZ` clause is
active) merged events from `clusterEvents()`.

Building the table's rows is checked against the **Total memory budget (GB)**
setting first (`checkTableSize()`, ~200 bytes/row estimated — a small JS
object per row costs meaningfully more than its raw numeric fields once V8's
own per-object overhead is counted) — the same size-before-allocating
philosophy the **render** module's reconstruction buffers use, reusing the
same opt-in `memBudgetGB` control (default unset, so this is a no-op until
one is configured) rather than a second, separate one. If a huge
localization count would exceed a configured budget, the table doesn't open
(or, if already open, doesn't rebuild) and a log line explains why, rather
than risking a tab crash — raise the budget, or narrow the result with a filter/crop/
temporal-clustering clause first.

**Columns** (present depends on the result): `id`, `frame`, `x`, `y`, `z`
(a real 3D fit only), `dist` (sSMLM paired results only — the inter-order
distance; an INDEPENDENT column from `z`, not an alias of it — see §2
sSMLM), `sigma_xy`, `sigma_z` (MLE 3D only, an approximate z-precision —
not available for Phasor 3D), `sigma1st` (sSMLM paired results only — the
1st order's own sigma, see §2 sSMLM/§6), `intensity`, `offset`, `bkgstd`,
`uncertainty`, `nmerged` (only once clustering is active), `track_id` (once
**Track** has run — every localization gets one, see §2 spt), `D_coeff`
(µm²/s, only on localizations whose track met **SPT min track length**),
`cell_id` and `cell_area` (once there is a segmentation mask: the cell the
localization lies in, `-1` = none; e.g. `cell_id > 0`, see §2 segmentation),
`channel_id` (multicolour data only: the channel or dye, as the loaded file has it;
e.g. `channel_id = 1`, see [§6](#6-csv-export-format)).

**Filter syntax:** `field op value`, chained with `and`/`or`
(e.g. `intensity > 1000 and uncertainty < 20`); `op` ∈ `> < >= <= == = !=`.
Every column can be used, its name in upper or lower case.
Enter commits a clause; clauses stack cumulatively (ANDed as a whole).
Typing `reset` clears all of them. An autocomplete dropdown suggests
matching field names as you type (↑/↓ to move, Enter/Tab to accept),
sourced from the current table's own columns plus the three clustering
pseudo-fields below.

Every committed clause — a typed filter, the reconstruction panel's own crop
tool (below), or a clustering pseudo-field — logs a directly-replayable
command: the log window's most recent line always reads the FULL cumulative
list as `analyze({..., tableFilters:[...]})`/`--tableFilters "..."`, so an
entire filtering session can be reproduced headlessly in one call (see
[§8](#8-headless-api-window-websmlm)'s `config.tableFilters`).

**Clustering pseudo-fields** — `tempClusteringXY < N` (nm),
`tempClusteringZ < N` (nm), and `tempClusteringMemory <= N` (frames, or
`tempClusteringMemory <= inf` for no limit) are recognised specially
*before* the normal column grammar: rather than selecting a subset of
existing rows, they change the base row set itself, merging a blinking
molecule's own detections into higher-precision "events" (photon-weighted
position, summed photons, inverse-variance-combined uncertainty). One
value per pseudo-field — a new value replaces the old, doesn't stack.
`tempClusteringMemory` is the gap-frame tolerance: a chain may skip up to
that many frames with no detection and still be extended when the
molecule reappears (default 0 — strictly consecutive frames only, the
original behavior); it has no effect on its own — it only changes anything
once `tempClusteringXY` and/or `tempClusteringZ` is also set, since those
are what actually turn clustering on. A gap frame contributes nothing to
the position average (there's no detection there to weight in); a
long-gapped chain still matches a new candidate against its full
photon-weighted position history, unchanged from the no-gap case — apply
**Correct drift** first if using a large or unlimited memory on data with
real stage drift, since matching against a stale average gets less
reliable the longer a chain has gone unseen. `clusterEvents()` (table
module) has the full implementation notes.

**Crop tool** (SR panel, next to the line-profile tool) — click two corners
to push an x/y-range clause into the *same* `_tableFilters` array a typed
filter uses, so a crop affects reconstruction/export/NeNA/FRC identically to
any other filter. Disabled while the SR panel isn't showing a real
per-localization reconstruction (`srIsRecon`). Committing a crop also zooms/
pans the SR view to fit the cropped rectangle — the same "fit within" math
`fitZoom()` uses for the whole image, applied to the rect instead, so the
rectangle's longer axis (relative to the panel's own aspect ratio) reaches
that panel edge and the shorter one is letterboxed, rather than leaving the
crop sitting small inside the old, now mostly-empty view. Double-click/tap
the panel to return to the whole-image fit — removing the crop (deselecting
the tool, or **Reset filter**) restores the un-cropped data but leaves the
view zoomed/panned where the crop left it.

**Plot histogram of** — draws the selected column's distribution in the raw
(left) panel, over whatever rows currently pass the active filters.

---

## 6 · CSV export format

Written by **Save data** (`exportCSV()`), ThunderSTORM-compatible:

```
"id [webSMLM]","frame","x [nm]","y [nm]",["z [nm]",]"sigma [nm]"[,"sigma_x [nm]","sigma_y [nm]"],"intensity [photon]","offset [photon]","bkgstd [photon]","uncertainty [nm]"[,"sigma_z [nm]"][,"dist [nm]"][,"x2 [nm]","y2 [nm]"][,"pairAngle [deg]"][,"sigma1st [nm]"][,"sx0th [nm]","sy0th [nm]","sx1st [nm]","sy1st [nm]"][,"sx_AA [nm]","sy_AA [nm]"][,"n_merged [frames]"][,"track_id"][,"D_coeff [um^2/s]"][,"cell_id","cell_area [px]"][,"llr"]
```

- **Pixel convention.** Positions (`x`, `y`, `x2`, `y2`) use ThunderSTORM's
  convention: camera pixel *i* covers *i*–*i*+1 pixel sizes, so its centre is at
  (*i* + 0.5)·pixel size. Internally webSMLM's fitters (and Picasso) put pixel
  *i*'s centre at *i*; the half pixel (`LOC_PX_EDGE`) is added on export and
  removed on import, and the panels draw localizations with it, so the
  reconstruction lines up with the raw frame, the Data projection and a
  segmentation mask. The table's `x`/`y` and the SR crop use the exported
  values. The ground-truth CSV (**Save sim. movie**) and the per-track CSV
  (`exportSptSummary()`, `mean_x`/`mean_y`) use the same convention.
- `id [webSMLM]` marks a file written by webSMLM (since v0.13.4). ThunderSTORM
  reads it as its own `id` column (it drops a `[unit]` it doesn't know and
  renumbers ids anyway); other programs see an ordinary column name. A comment
  line would not do: ThunderSTORM takes the first line as the header and imports
  nothing.
- **Every column and every row is written.** Where a localization has no value,
  the cell says `NaN`: `D_coeff` of a track below the length filter, `z` of a
  failed 3D fit, `uncertainty` without photons above the background.
  ThunderSTORM, Python, R and MATLAB read `NaN` as a missing number; ThunderSTORM
  would skip a row with an empty cell. An optional column is left out only when
  no localization has a value for it.
- `z [nm]` only present for a real 3D result (a 3D fit method).
- `sigma [nm]` is kept under that literal name (not `sigma_xy`, which the
  in-app table uses) specifically for ThunderSTORM compatibility.
- `sigma_x [nm]`/`sigma_y [nm]` are present on EVERY localization (not just
  an sSMLM-paired subset) whenever the Run used an elliptical fit method
  (`mle3d`/`gaussmleEll`, see §2/fit) — the fitted per-axis width directly,
  independent of `sigma1st [nm]`/`sx0th [nm]` etc. below (those are
  sSMLM-**Pair**-specific). Round-trips through **Load data**.
- `llr` is present on every localization of an MLE fit: the shape-test statistic (mean log-likelihood
  ratio per pixel, §2/fit), about −0.5 for a good fit; the last column, so existing readers are unaffected.
  Round-trips through **Load data**.
- `sigma_z [nm]`, `dist [nm]`, `sigma1st [nm]`, `sx0th [nm]`/`sy0th [nm]`/
  `sx1st [nm]`/`sy1st [nm]`, `track_id`, `D_coeff [um^2/s]`, `cell_id`/
  `cell_area [px]` (each when available) and `n_merged [frames]` (when
  temporal clustering is active) are webSMLM-specific additions appended
  after the standard columns — safe for a strict ThunderSTORM reader to
  ignore.
- `cell_id`/`cell_area [px]` are present whenever there is a segmentation mask (see §2
  segmentation), with or without **Track**: the cell the localization lies in, `-1` for
  none (background, or a cell outside **Min./Max. cell area**), matching `sptPALM-Python`'s
  `apply_cell_segmentation_sptPALM.py`. Round-trips through **Load
  data**; loading a mask replaces a file's own numbers.
- `channel_id` is present when the localizations carry a channel (or dye) number.
  webSMLM does not assign channels itself yet; the number comes from the loaded file: a
  `channel_id` or `channel` column (CSV, `.smlm`, Picasso, whose `join` numbers the joined
  files from 0), or the position of its table in a `.smlm` with several tables (from 0; the log
  names them). Numbers are kept as they are, `-1` means none. Localizations of different
  channels are never merged (temporal clustering, the linking step of FRC) and never linked
  into one track; the track table and its CSV (`exportSptSummary()`) have a `channel_id` too.
- `dist [nm]` is sSMLM-**Pair**-specific: the inter-order distance
  (see §2 sSMLM) — an INDEPENDENT column from `z [nm]`, never a substitute
  for it; `pairCore()` never sets `z`, so a paired-only export has `dist`
  but not `z`. Round-trips through **Load data** (`parseCsvLocs()`).
- `x2 [nm]`/`y2 [nm]` (the 1st order's own raw position) and
  `pairAngle [deg]` (the pair's own directed 0th→1st bearing, same
  convention as **Primary angle**) are sSMLM-**Pair**-specific, added
  alongside `dist [nm]` — a pair's own full geometry, not just its distance
  and the 0th order's own position. `pairAngle` is deliberately a distinct
  name from the existing `angle [deg]` column above (that one is
  `gaussianMLEellipticangled`'s own per-loc ellipse rotation — a completely
  different measurement that can appear on the same paired row). Round-trips
  through **Load data** (`parseCsvLocs()`).
- `sigma1st [nm]` is sSMLM-**Pair**-specific: the 1st order's own `sigma`
  (see §2 sSMLM), carried through from `pairCore()` rather than the pair's
  reported `sigma [nm]`, which is still the 0th order's. Not a directional/
  long-axis width for most methods — every method except `mle3d`/`gaussmleEll`
  fits one symmetric `sigma`; this is the closest available proxy for how
  much wider the spectrally-smeared 1st order looks in that case. Round-trips
  through **Load data** (`parseCsvLocs()`) like `sigma_z`/`dist`/`n_merged` do.
- `sx0th [nm]`/`sy0th [nm]`/`sx1st [nm]`/`sy1st [nm]` are also sSMLM-
  **Pair**-specific, but only present when the Run used an elliptical fit
  method (`mle3d`/**MLE rotated** — `gaussmleEll`) — a real per-axis width
  for BOTH orders (not just a proxy for the 1st the way `sigma1st` is),
  since those methods fit an independent σx/σy for every localization, not
  just a symmetric `sigma`. Round-trips through **Load data** the same way.
- `sx_AA [nm]`/`sy_AA [nm]` (smFRET, ALEX only): a paired site's own
  AA-channel width, from a SEPARATE fit on the acceptor-excitation
  composite matched onto the pairing by nearest position — genuinely new
  information, not derivable from `sx0th`/`sx1st` above (those come from
  the donor-excitation composite's own pairing step, which never looks at
  the acceptor-excitation channel at all). Blank for a row with no nearby
  acceptor-excitation signal, or when ALEX is off. Round-trips through
  **Load data** the same way.
- `track_id` and `D_coeff [um^2/s]` are spt-**Track**-specific (see §2 spt)
  — independent optional columns, present whenever any localization has
  them; `track_id` is on every tracked localization, `D_coeff` only on
  those whose track met **SPT min track length**. `um^2` (not `µm²`) is
  deliberately plain ASCII in the header, matching ThunderSTORM's own
  ASCII-only unit-bracket convention elsewhere in this format. Both
  round-trip through **Load data** (`parseCsvLocs()`).
- Exports the *currently filtered* subset (`renderLocs||lastResult.locs`),
  the same set the reconstruction shows — logged explicitly when a filter is
  active, together with the unfiltered total.
- `intensity`/`offset`/`bkgstd` are already true photon units (gain/offset
  applied inside the fit) — if gain is still 1 and offset 0 (i.e. never set),
  a warning is logged that the exported "photon" values are really raw ADU.

**Other file types** — **Save data** also writes:

- **`.smlm`** (`exportSmlm()`; ShareLoc / the SMLM file format 0.2): a ZIP with
  `manifest.json` and one binary table, the CSV's columns in the same units (nm,
  photons, degrees) and the same pixel convention (positions in ThunderSTORM's
  pixel-edge frame, frames from 1). Every column is a 32-bit float except the
  frame; a missing value is NaN. The table is deflate-compressed. The archive
  stays below 4 GB (no ZIP64).
- **Picasso `.hdf5`** (`exportPicasso()`): Picasso's own layout, a compound
  dataset `/locs` (`frame` as uint32, `channel` as int32, the rest float32) and the JSON metadata
  embedded as `/metadata` (Picasso 0.11 and later open it without a `.yaml`;
  older versions also need one). Columns: `frame` (from 0), `x`, `y`, `sx`, `sy`,
  `lpx`, `lpy` in camera pixels with pixel centres at *i* (Picasso's convention,
  so no half pixel is added), `photons`, `bg`, `z`/`lpz` in nm for a 3D
  result, and `channel` when the localizations have a `channel_id`. Lengths in camera
  pixels are the layout of Picasso before 1.0; Picasso 1.0 recognises it and converts to nm
  when it opens the file. Picasso discards any row with an empty cell when it opens a file, so a
  column that is missing for some localizations is left out whole, and the log
  says so; localizations at a negative x or y are discarded by Picasso as well.
  After **Track** or a segmentation, the file also has `track_id` and `cell_id`
  (int32, −1 = none) and `cell_area`; Picasso opens a file with extra
  columns. `D_coeff` is left out unless every
  localization has one, because short tracks have none. The other fields without
  a Picasso column (angle, pairing, `llr`, …) are listed in the log: save a CSV or
  `.smlm` to keep them. The metadata holds the pixel size, the camera frame size,
  the number of frames and **Frame time (s)** as set when saving.

  With a segmentation mask, the file also holds everything about the cells, so that one
  file describes the movie for programs that analyse the tracks and for **Load data**. Picasso ignores these parts, and drops
  them when it saves the file again. A file without a mask has none of them.

  | In the file | Content |
  |---|---|
  | `/segmentation` | The mask, int32, rows × columns, row 0 at the top. 0 = background, otherwise the number used in `cell_id`. It holds every cell, also those outside **Min./Max. cell area** or at the border, which have no localizations of their number. |
  | `/segmentation_source` | The image the mask was made from, float32, same size; for an imported mask, the loaded source image. NaN = a pixel without data (a camera row or column left blank). Left out if there is no such image. |
  | `/metadata`, first entry, key `webSMLM` | How the mask and the tracks were made, see below. |

  ```json
  "webSMLM": {
    "layout": 1,
    "segmentation": { "method": "watershed", "min_cell_area_px": 50, "max_cell_area_px": 900, "exclude_border_cells": true },
    "tracking": { "search_range_nm": 800, "memory_frames": 0, "min_track_length": 5, "per_cell": true }
  }
  ```

  `method` is `watershed`, `imported` or `model` with the model's name and version; `max_cell_area_px`
  is `null` without a limit. `tracking` says how the tracks in the file were linked, whatever the
  settings are when it is saved; it is left out without tracks, and when webSMLM doesn't know (tracks
  loaded from a CSV). A localization at (`x`, `y`) lies in the mask pixel in column floor(x + 0.5) and row
  floor(y + 0.5). Both arrays are stored in one block, uncompressed. The mask is the one
  **Track** uses, never the live mask of single frames.

Both load back through **Load data** (§1). The files are written by
`buildSmlmBlob()` and `buildPicassoBlob()`; the HDF5 file is a minimal writer
of the structure `h5py` produces, checked against `h5py` and Picasso 0.11.3 and 1.0.0
(`tests/io/test-save-loc-formats.mjs`).

**Loading it back** — **Load data** (`parseCsvFile()`, in 16 MB pieces, so the file size is limited only by
the memory for its localizations) is the reverse: reads
the header to find which optional columns are present, then rebuilds a full
`lastResult` usable exactly like a completed Run's. Every CSV is read in
ThunderSTORM's pixel convention (above). A CSV saved by webSMLM before v0.13.4
(no `id [webSMLM]`) did not add the half pixel; it loads half a camera pixel
down and right of where it was measured (distances, precision and tracking are
unaffected), and Load data says so in the log. A CSV exported by Picasso
(`picasso hdf2ts`) is recognised by its unquoted header and ids starting at 0;
Picasso keeps its own pixel centres (at *i*·pixel size) and frames from 0 in that
export, so such a file is read without the half pixel and with frames from 0
(logged). Rows without a valid frame, x or y are skipped and counted in the log
(all formats). Two things don't survive
the round trip losslessly:
- `lpx`/`lpy` (the two separate CRLB/precision components) collapse to a
  single combined `uncertainty [nm]` in the CSV; loading sets
  `lpx = lpy = uncertainty/px`, which reproduces the *same* combined value if
  re-exported, but the original x/y asymmetry (and whether it came from a
  real CRLB or the LS/phasor formula estimate) is gone.
- There's no camera frame size in a CSV, so the internal `w`/`h` (used only
  to size the reconstruction canvas) are derived from the loaded data's own
  bounding box (a +10 px margin on the high side only). Loc `x`/`y` are
  **never shifted** — `(0,0)` always means the same physical camera pixel it
  meant in the original file/session, so a re-export after loading a CSV
  back in reports exactly the same `x`/`y` values as the original. This
  matters beyond cosmetics: a segmentation image (§2 spt) loaded separately
  is expressed in that same original coordinate frame, and needs the
  localizations to stay there too for the two to overlay correctly. An
  earlier version DID re-centre the bounding box (shifting every loc so the
  low/high margins matched) purely for a tidier look on a CSV-only load with
  no raw frame to compare against — reverted once the segmentation overlay
  made that assumption wrong: the shifted coordinates no longer lined up
  with an externally-supplied segmentation image.

**Other localization formats** — **Load data** also reads **`.smlm`** archives
([smlm-file-format](https://github.com/imodpasteur/smlm-file-format) 0.2, the
format of ShareLoc.XYZ; Ouyang et al., *Nat. Methods* **19**, 1331–1333 (2022),
[doi:10.1038/s41592-022-01659-0](https://doi.org/10.1038/s41592-022-01659-0) —
see [§9](#9-references-further-reading)). All formats go through one column mapper
(`makeLocColumnMapper()`), so a column means the same in every format:
ThunderSTORM names with a `[unit]` (`x [nm]`), the same names after ShareLoc's
renaming (`sigma_nm_`, `intensity_photon_`), and the `.smlm` standard names
(`x_precision`, `y_precision`, `z_precision`, `background`). Columns webSMLM has
no use for (`id`, `chi2`, …) are listed in the log and dropped. An angle is read in
degrees unless its unit is `rad`. Where a table has both one precision for x and y
(`uncertainty`) and one per axis (`lpx`, `lpy`), the latter are used.

- An `.smlm` file is a ZIP (deflate or stored, ZIP64 supported) holding
  `manifest.json` and binary tables. Rows are stored one after another, each
  column little-endian in manifest order. The spec text doesn't say so; the
  reference Python reader and real ShareLoc files do. Table entries are
  decompressed as a stream (`DecompressionStream`, or the bundled pako in older
  browsers), so the archive is never held in memory whole.
- Data types `uint8/16/32`, `int8/16/32`, `float32/64`; a column with a shape
  other than 1 (an image patch per row) is skipped. A per-column `offset` from
  the file's entry is added to the stored value.
- Lengths default to nm; a column's declared unit (`um`, `angstrom`, `px`, …)
  is converted. As for a CSV, the current **Pixel size (nm)** converts them to
  camera pixels.
- Frame numbers are taken as 1-based and positions in ThunderSTORM's pixel
  convention (pixel centres at (*i* + 0.5)·pixel size), as for a CSV; ShareLoc's
  tables are mostly ThunderSTORM exports. The spec says neither.
- Several tables (channels) become one list with a `channel_id` column: the position of the
  table in the manifest, from 0, unless the table has a channel column of its own; the log
  names them. Image entries (widefield, masks) are ignored.
- Before reading, the row count in `manifest.json` is checked against the
  memory budget (`LOC_ROW_BYTES` per localization).

**Picasso `.hdf5`** ([Picasso](https://github.com/jungmannlab/picasso),
Schnitzbauer et al., *Nat. Protoc.* **12**, 1198–1228 (2017); see
[§9](#9-references-further-reading)) is read by a small HDF5 reader of webSMLM's
own (`readHdf5Table()`), which covers the layout Picasso writes through h5py:
HDF5 file-format version 0/1, a `/locs` table of named numeric columns stored in
one block, and `/metadata`, a JSON string (Picasso 0.11 and later). It was
checked value by value against h5py on files from Picasso 0.9.1 to 1.0.0.
Chunked or compressed tables, newer HDF5 file-format versions and files written
by `pandas.to_hdf()` are refused with a message.

- Units as in Picasso, which changed them in version 1.0. A file from 1.0 carries the
  attribute `picasso_format` and has every length in nm: `x`, `y`, `sx`, `sy`, `lpx`, `lpy`
  are divided by the file's `Pixelsize`. An older file has them in camera pixels. `z` and
  `lpz` are in nm in both, frames count from 0. A file with a newer major format number than 1
  is refused with a message, since its units are unknown. Picasso puts pixel *i*'s centre at
  x = *i*, as webSMLM's fitters do, so no half pixel is added or removed.
  `sigma` is √(sx·sy), and `channel` becomes `channel_id`. Other columns (`net_gradient`,
  `ellipticity`, `group`, …) are listed in the log and dropped.
- Metadata: the embedded `/metadata`, else a `.yaml` selected together with the
  `.hdf5` in **Load data** (matched by file name; older Picasso writes only the
  `.yaml`). As in Picasso, a key is taken from the last document that has it.
  `Pixelsize` sets **Pixel size (nm)** (logged) and `Width`/`Height` the field
  size. Without metadata, the current Pixel size is used and a `!!!` warning
  says how to add it.
- Positions stay in camera pixels: changing **Pixel size** later rescales the
  nm values (scale bar, export), not where the localizations are, unlike a CSV
  whose positions are in nm. Only a 1.0 file without a `Pixelsize` behaves like a CSV.
- A segmentation in the file (see **Other file types** above) is put back: the mask, its source image,
  **Min./Max. cell area** and **Exclude cells at the border**. The localizations keep the file's cell
  and track numbers. It belongs to these localizations: loading other data drops it, and it replaces a
  mask or source image loaded before. If the mask can't be read, the localizations are loaded without it and the log
  says why. `analyze()` does not use a mask inside `config.file`: give it as `segmentationFile`.

---

## 7 · Calibration JSON format

Written by **Save calib.** (`exportCalibration()`), read by **Load
calibration…** for a 3D fit method.

```json
{
  "format": "webSMLM-astig-calibration", "version": 2, "created": "...",
  "source_file": "...", "fixed_xy": false,
  "pixel_size_nm": 160, "z_step_nm": 10, "frames": { "first": 1, "last": 80 },
  "z_ref_nm": 0, "z_range_nm": { "min": -400, "max": 400 }, "n_points": 1234,
  "sigma_fit": "mle",
  "calibration_methods": [
    { "id": "phasor_magnitude", "label": "...", "used_by": ["phasor3d"], "model": "phasor_z_from_ratio" },
    { "id": "gaussian_width", "label": "...", "used_by": ["ls3d","mle3d"], "model": "sigma_x_nm/sigma_y_nm" }
  ],
  "sigma_x_nm": { "a": "...", "c": "...", "b": "...", "A": "...", "B": "...", "C": "..."},
  "sigma_y_nm": { "a": "...", "c": "...", "b": "...", "A": "...", "B": "...", "C": "..."},
  "phasor_ratio": { "a": "...", "c": "...", "b": "...", "A": "...", "B": "...", "C": "..."},
  "phasor_z_from_ratio": { "coef": "[...]", "basis": "ratio", "rmin": "...", "rmax": "...", "rms_nm": "..."},
  "note": "..."
}
```

- Can carry **both** calibration models at once (Phasor's magnitude-ratio
  model and the Gaussian-width model MLE 3D uses) — every bead is fit both
  ways regardless of which method calibration was run for, so a single file
  covers either downstream method. `calibration_methods` is an array of
  `{id, label, used_by, model}` objects, one per model actually present.
- `sigma_x_nm`/`sigma_y_nm`/`phasor_ratio` each pack the same quadratic fit
  twice: `a`/`c`/`b` is the vertex form `σ(z) = a(z−c)² + b` (nm, `z`
  relative to the σx=σy focal crossing) that `zFromWidths()` actually
  consumes; `A`/`B`/`C` is the same curve in raw polynomial form.
- `sigma_fit` names the fit the widths come from: `mle` (as the 3D methods
  use on the data; pixel-integrated Gaussian) or `ls` (too few beads had an
  MLE fit). A file without it was written before 0.14.3 and holds
  least-squares widths: it loads with a warning.
- Loading infers which models are present even from an older file with no
  `calibration_methods` list (checks for the model blocks themselves), and
  warns if the currently-selected fit method needs a model the file doesn't
  contain.
- Can also be **built headlessly**, from a bead z-stack instead of clicking
  **Calibrate** — see `config.calibrationFile`/`--calibration <stack>.tif` in
  §8 below.

---

## 8 · Headless API (`window.webSMLM`)

The Layer 1 entry point of the scriptable/headless pipeline
(`docs/REFACTOR_PLAN.md`). Runs the whole load → detect/fit → drift →
CSV/log/settings pipeline in one call, without touching a DOM control, a
dialog, or a Blob-download — every result comes back as in-memory data, for
a driving script (a headless-Chromium automation, Layer 2) or a future
URL-param autorun (Layer 0) to write to disk or inspect directly.

```js
const result = await window.webSMLM.analyze({
  file: fileObjectOrHandle,        // or files: [File, ...] for a multi-file sequence
  pxnm: 160, gain: 0.1248, camoffset: 100, method: 'mle3d',
  calibrationJson: parsedCalibJson,   // required for phasor3d/mle3d — see §7
  correctDrift: true, computeNeNA: true, computeFRC: true,
});
```

- `config` is **partial** — only values that differ from the `PARAMS`
  registry defaults need to appear; `defaultConfig()` (also exposed) fills
  the rest with `PARAMS[id].default`, no DOM read at all.
- `config.useGpu` is the headless form of **Use GPU acceleration
  (experimental)**. It is opt-in and per-stage adaptive; unsupported or small
  workloads fall back to CPU and report that path in `result.execution`.
- `config.file`/`config.files` — a `File` or an array of `File`s (same
  multi-file support as Ctrl/Cmd+click **Load data**, including the
  auto-detected "several single-frame files" vs. "several chunks of one
  continuous acquisition" cases — see **in/out**), loaded via the existing
  `loadTiffFile`/`loadMovieFilesAuto`. One of the two is required.
- **`config.file` ending in `.csv`, `.smlm` or `.hdf5`/`.h5`** (v0.11.13;
  `.smlm` and Picasso `.hdf5` since v0.13.4; a Picasso file's own pixel size is
  logged, `pxnm` is not changed) — the headless equivalent of loading a localization file via
  **Load data** (same extension-only dispatch), not a movie at all: parsed
  directly via `parseLocTableFile()`, skipping Localize
  (and so `method`/`psf`/`winr`/…), `cropX0`–`cropY1`, `estimateGainOffset`,
  and any calibration entirely — none of those apply without raw pixel data.
  Everything downstream (`sSmlmPair`, `correctDrift`, `computeNeNA`/`FRC`,
  `sptTrack`, the CSV/reconstruction/plot exports) runs exactly as it would
  on Localize's own output, since none of it ever needed a `stack`, only
  `locs`/`pxnm`. The returned `timings` is `null` (there's no Run to time).
  Multi-file CSV concatenation isn't supported (matching the interactive
  load) — always use `config.file`, never `config.files`, for a CSV.
- `config.cropX0`/`config.cropY0`/`config.cropX1`/`config.cropY1` — not
  `PARAMS` entries (per-dataset pixel geometry, same treatment as `calFirst`/
  `calLast`). If any is given, `config.file`/`config.files` is immediately
  replaced with just that native-pixel `[x0,x1)×[y0,y1)` sub-rectangle
  (`makeCroppedStack()`, [§2](#2-module-reference)'s **in/out** entry) before
  anything else — `estimateGainOffset`, `runCore` — touches it, the headless
  equivalent of the raw-panel crop tool. An omitted bound defaults to that
  edge of the full frame (`0`/`0`/width/height). Throws if the resulting
  region is under 8×8 px.
- `config.calibrationJson` — a **parsed** calibration JSON object (§7), not
  a file/string. There's no interactive session's loaded calibration to fall
  back on headlessly, so a 3D method needs this explicitly; `analyze()`
  throws immediately (mirroring `run()`'s own precondition check) if the
  selected `method` needs a model the calibration doesn't contain.
- `config.calibrationFile`/`config.calibrationFiles` — a bead z-stack
  `File`/`File`s, alternative to `calibrationJson`: builds a **fresh**
  calibration via `calibrationCore()` (the same DOM-free extraction
  `runCore` got) before the main run, instead of loading one from JSON.
  `config.calFirst`/`config.calLast` (not `PARAMS` entries — per-dataset
  state, same exception as interactively) default to the whole calibration
  stack when omitted; `calStep`/`calRef`/`calFixedXY` are ordinary `PARAMS`
  fields. Anything not explicitly given gets an `onLog` warning naming the
  default used — a silently-wrong `calStep` in particular would otherwise
  produce a badly wrong calibration with no indication anything defaulted.
  `calFixedXY` needs an interactive `locateBeadsForCalib()` session's fixed
  bead positions and so isn't supported headlessly — leave it `false`.
- `config.calibrationOnly` — build/return only the calibration, skipping the
  main analysis entirely; `config.file`/`config.files` aren't required in
  this mode. Returns `{calib, calibJsonText, logText}` only (every other
  result field is omitted).
- `config.correctDrift` / `config.computeNeNA` / `config.computeFRC` —
  booleans, not `PARAMS` entries, gating optional pipeline stages.
- `config.scoreVsTruth` — boolean, not a `PARAMS` entry. Scores the
  localizations against the simulator's own ground truth
  (`scoreTruthCore()`, see **validation** in [§2](#validation)) and returns
  the result as `truthScore`; with `exportPlots` it also renders
  `plots.truthScore`. Only meaningful for data generated in the same
  session — a loaded file has no ground truth — so it is skipped silently
  rather than erroring. `validation_matchRadius`/`validation_zBins` are
  ordinary `PARAMS` fields and configure it.
  `config.correctDrift`'s own ESTIMATION method is the ordinary `PARAMS`
  field `driftMethod` (`'aim'`/`'correlation'`/`'comet'`, default `'aim'`) — with
  `driftMethod:'correlation'`, the raw movie itself is needed to estimate
  the drift (image-based, not point-based), so this combination throws a
  clear error against a `.csv` input (which has no raw frame data at all —
  see `config.file`'s own paragraph below) rather than silently falling
  back to AIM.
- `config.smfretLocateSOI` (v0.12.1-dev, **experimental**) — boolean, not a
  `PARAMS` entry. The headless equivalent of clicking **Localize SOI**
  (smFRET module, see **smFRET** in `CLAUDE.md`): averages the first
  `config.smfretAvgFrames` frames (an ordinary `PARAMS` field, default 100)
  into one composite, detects real emitter positions on it once, and fits
  each — `smfretSOICore()`, the same DOM-free core the interactive button
  calls. **Mutually exclusive with the normal per-frame Localize** — set,
  it REPLACES that step entirely (same as clicking the interactive button
  replaces whatever the current result was); requires `config.file`/
  `config.files` (a real stack — unlike a `.csv` input, there's no raw pixel
  data to average without one). Every resulting site shares one `frame:0`
  (an arbitrary shared constant, not a real per-frame index) specifically so
  `config.sSmlmPreview`/`config.sSmlmPair` below can be piped straight after
  it, comparing every site against every other one — the same mechanism
  that lets a donor/acceptor SOI pair be found with sSMLM's own existing
  pairing, no new pairing code needed (`docs/REFACTOR_PLAN.md`'s smFRET/ALEX
  sketch). `result.locs` (and therefore `result.csvText`/
  `result.reconstructionPng`) are the SOI positions; `result.timings` is
  `null` (no per-frame Run to time, same as a `.csv` input). Two optional
  extra fields (v0.12.1-dev) make the averaged composite ALEX-aware, the
  same way the interactive **Alternating-laser excitation** toggle does:
  `config.alexEnabled`/`config.alexFirstFrame` (ordinary `PARAMS` fields)
  plus `config.smfretSoiChannel` (`'donor'`/`'acceptor'`, **not** a `PARAMS`
  field — there's no interactive session to fall back on headlessly, so it
  must be passed explicitly). Omitting `smfretSoiChannel` always averages the
  WHOLE requested frame range regardless of `alexEnabled` — the original
  behaviour, so no existing headless caller's result changes.
- `config.sSmlmPreview` (v0.12.1-dev) — boolean, not a `PARAMS` entry. The
  headless equivalent of clicking **Preview pairs** (MODULE: sSMLM): the
  same WIDE, fixed diagnostic scan (distance 0–6000 nm, or wider still if
  `config.sSmlmDistMax` already exceeds that, at any angle) the interactive
  button runs, ignoring `config.sSmlmDistMin`/`sSmlmAngleCenter`/
  `sSmlmAngleTol` entirely. Not mutually exclusive with `config.sSmlmPair`
  below — request either, both, or neither; computed on the same raw
  (pre-pairing) locs `sSmlmPair` would use. `result.sSmlmPreview` records
  `{nCandidates, scanMax}` (`null` if not requested). `config.exportPlots`
  (below) additionally renders the same distance-histogram image "Save
  plot/image" would once Preview pairs has run interactively — the
  configured `sSmlmDistMin`/`sSmlmDistMax` drawn as markers — into
  `result.plots.sSmlmPreviewDist`.
- `config.sSmlmPair` (v0.11.1) — boolean, not a `PARAMS` entry. Runs
  `pairCore()` (spectral SMLM pairing, see **sSMLM** in `CLAUDE.md`) right
  after Localize, before drift/NeNA/FRC — the headless equivalent of
  clicking **Pair & plot sSMLM**. `config.sSmlmDistMin`/`sSmlmDistMax`/`sSmlmAngleCenter`/
  `sSmlmAngleTol`/`sSmlmMinNeighbours`/`sSmlmNeighbourDist` (ordinary `PARAMS` fields) configure
  the window. `pairCore()` itself throws — propagating as a rejected
  `analyze()` promise, same "throws immediately" precedent as this API's
  other preconditions — if the localizations already have real 3D `z` (a 3D
  fit method) or already have a `dist` field (already-paired output).
  `result.sSmlmPair` records `{nPairs, nStray, nInput, meanDistance, stdDistance}`
  (`null` if `sSmlmPair` wasn't requested); on success `result.locs` (and
  therefore `result.csvText`/`result.reconstructionPng`) reflect the
  *paired* set, same as an interactive Pair replacing `lastResult.locs`.
- `config.sptTrack` (v0.11.2) — boolean, not a `PARAMS` entry. Runs
  `sptCore()` (single particle tracking, see **spt** in `CLAUDE.md`) — the
  headless equivalent of clicking **Track**. Unlike `sSmlmPair`, runs AFTER
  `correctDrift`/`computeNeNA`/`computeFRC` rather than before: tracking
  never drops rows (`track_id`/`D_coeff` are added columns, every
  localization keeps its own row), so there's no row-count reason to run it
  early the way pairing's own row reduction motivates, but a per-track
  diffusion coefficient benefits from drift-corrected coordinates.
  `config.sptSearchRange`/`sptMemory`/`frametime`/`sptLocError`/
  `sptTrackLenMin` (ordinary `PARAMS` fields) configure it — `frametime`
  (renamed from `sptFrameTime` in v0.12.1-dev; the old key is still
  accepted, aliased with a deprecation warning, see below) is a global
  `PARAMS` entry, not spt-specific, despite `sptTrack` being its only
  current consumer. `result.spt`
  records `{nTracks, nQualify, meanD, medianD}` (`null` if `sptTrack` wasn't
  requested) — deliberately a small summary, not `sptCore()`'s own full
  `diffCoeffs`/`trackIds`/`trackLengths` arrays (`trackMSD` in particular is
  a `Map`, not JSON-serialisable — would silently become `{}` under
  `JSON.stringify()` if returned as-is); `result.locs`/`result.csvText`
  gain `track_id`/`D_coeff` columns the same way an interactive Track adds
  them to `lastResult.locs`, row count unchanged.
- `config.sptFrameTime` — **deprecated alias**, TEMPORARY. `sptFrameTime`
  was renamed to the global `frametime` in v0.12.1-dev ([§1](#sidebar-pxnm-frametime)).
  `analyze()` still accepts the old key: if `config.sptFrameTime` is set and
  `config.frametime` isn't, it's applied as `frametime` and a deprecation
  warning is logged. The same alias covers `tools/webSMLM-cli.mjs`'s
  `--sptFrameTime` (the CLI forwards raw `--key value` pairs straight into
  `config`, so no separate CLI-side change was needed) and a bookmarked
  `?autorun=1&sptFrameTime=...` URL. A saved Settings JSON with the old key
  gets the same treatment on load ([§4](#4-settings-json-format)). Remove
  once external scripts/settings have had time to migrate — new Save
  settings/Save data always write the new `frametime` key.
- `config.segmentationFile` (v0.11.6) — a `File`, not a `PARAMS` entry. Every
  localization gets its `cell_id`/`cell_area` from it (`-1` = in no cell), with or
  without `sptTrack`, so `tableFilters` can use `cell_id > 0`. Its
  presence also switches `sptTrack` (above) from one whole-field-of-view
  tracking pass to cell-by-cell tracking, the headless equivalent of
  **Load segm. image** with **Apply segmentation to filter tracks** ticked (headless,
  giving the file is enough) — a track can
  never cross a cell boundary. Loaded the same way `config.file`/
  `config.calibrationFile` are; only frame 0 is read (a segmentation mask is
  a single image). A size mismatch against the loaded movie logs a warning
  but still proceeds. `config.segAreaMin`/`segAreaMax` (ordinary `PARAMS`
  fields, default 50/no limit) and `config.segExcludeBorder` (default `true`: cells
  that touch the image border are left out) gate which cells' localizations actually get
  tracked and numbered.
- `config.segmentationModel` and `config.segmentationSource` — a `File` or
  `Blob` each (or a filename registered in the log terminal), not `PARAMS`
  entries: the segmentation model file ([§2](#segmodel)) and the 2D image
  it segments (a TIFF/ND2/FITS file; a file of several frames is averaged into its
  projection, up to `stackProjCap` frames, with a `!!! Caution` line in the log).
  Headless runs never compute a Data projection, so **both are required
  together** (`segmentationSource` alone is ignored, with a `!!!` line in the
  log), and `segmentationModel`
  cannot be combined with `segmentationFile`; `config.file` is still required.
  The headless equivalent of **Load model…** + **Load source image** +
  **Apply segmentation**: it runs whenever `segmentationModel` is given, with or
  without `sptTrack`; its labels give the `cell_id`/`cell_area` columns and, with
  `sptTrack`, per-cell tracking, exactly as `segmentationFile`'s do.
  `config.segModelFgThreshold`, `config.segModelHMin`, `config.segModelInvert`,
  `config.pxnm` and `config.useGpu` are the ordinary `PARAMS` controls. `result.segmentation` is
  `{method: 'model', model: {name, version, key, file}, w, h, nCells, labels,
  ood: {score, threshold, flagged}, resample, path, msNetwork, msPost}`: `labels`
  is an `Int32Array` of `w`×`h`, `resample` is `null` or `{fromNm, toNm, f}`, and
  `path` is `'gpu'`, `'cpu-workers'` or `'cpu-main'`. The out-of-range warning and
  the resampling line go to `onLog`. `analyze()` throws `analyze(): give
  segmentationFile or segmentationModel, not both`, `analyze(): segmentationModel
  needs segmentationSource (the 2D brightfield image to segment)`, and
  `analyze(): segmentationModel <file>: <reason>` for a model refusal or a failed
  run (the `!!!` marker is dropped); a source of another size than the movie logs
  the usual size warning (with `cropX0`/`cropY0`/`cropX1`/`cropY1` a source of the uncropped
  movie's size is cut with the crop, and logged). The model is local to the call: the interactive model
  list, mask, method selection and log are never touched (only the segmentation
  workers and the single GPU cache slot are shared). The source is the image as
  given (never rotated by `analyze()`; cut with the crop only when it has the
  uncropped movie's size), and with `config.onRecord` the
  labels also stream as the binary record kind `segtif` (see the CLI below).
- `config.estimateGainOffset` — boolean, not a `PARAMS` entry. Runs
  `pcfoCore()` (PCFO gain/offset estimation, [§3/Gain-offset estimation
  (PCFO)](#pcfo-params)) on the SAME stack `config.file`/
  `config.files` just loaded, **before** the main run, then overrides
  `config.gain`/`config.camoffset` with the estimate — the headless
  equivalent of clicking **Estimate**, then **Localize**.
  `pcfoFrames`/`pcfoK`/`pcfoRnstd` are ordinary `PARAMS` fields tuning it. If
  PCFO can't fit (too few usable tiles — e.g. a very small frame), `config.gain`/
  `config.camoffset` are left as given (or their `PARAMS` defaults) and
  `result.pcfo` is `null`, same as the interactive button leaving the fields
  untouched on failure. Not available in `config.calibrationOnly` mode (no
  stack is loaded there).
- `config.exportPlots` — boolean, not a `PARAMS` entry. Renders whichever of
  drift/NeNA/FRC/PCFO/calibration/sSMLM-preview-distance were actually
  computed this call (i.e. `correctDrift`/`computeNeNA`/`computeFRC`/
  `estimateGainOffset`/`calibrationFile`(`s`)/`sSmlmPreview` were also set)
  as BOTH a PNG and an SVG, returned in `result.plots` — one flag for
  everything available this run, not a toggle per plot. No visible browser window is needed (same headless-safe
  rendering `reconstructionPng` already uses, via a detached `<canvas>`/an
  SVG recorder — see **render** in `CLAUDE.md`). The raw frame/reconstruction
  are never included (no vector form at real localization counts, same
  reasoning as the interactive **Save plot/image** button); the line-profile
  plot is inherently interactive (a user-drawn line, no reconstruction
  geometry to draw one on headlessly) with no headless equivalent to render
  from. The calibration plot needs a FRESH build this call (`calibrationFile`/
  `calibrationFiles`) — a bare `calibrationJson` only carries the derived
  model, not the point cloud the plot needs. Works in `config.calibrationOnly`
  mode too (renders just the calibration plot, if requested).
- `config.exportHistograms` — an array of column names (e.g.
  `['photons','sigma','bg']`), not a `PARAMS` entry. Renders the shared
  column histogram (the same one **View data/filtering**'s own "Plot
  histogram of:" draws interactively) for each named column, added into
  `result.plots` as `hist_<column>` — e.g. `plots.hist_photons`. Deliberately
  independent of `config.exportPlots`: usable with or without it. Any column
  present on a localization works (`photons`/`bg`/`bgstd`/`sigma`/`x`/`y`/`z`/
  `dist`/`sigma_x`/`sigma_y`/`track_id`/`D_coeff`/etc., depending on which
  fit method and optional steps — sSMLM pairing, spt tracking — actually ran);
  a column that's absent or entirely non-finite this run logs a warning and
  is silently skipped rather than throwing. `x`/`y`/`z`/`dist`/`sigma`/
  `sigma_x`/`sigma_y` are converted to nm before histogramming, matching the
  CSV/table's own convention (they're stored in raw pixel units internally);
  every other column is histogrammed as-is.
- `config.tableFilters` — an array of filter-grammar strings (e.g.
  `['intensity > 1000', 'tempClusteringXY < 150']`), not a `PARAMS` entry.
  The headless equivalent of the **View data/filtering** table's own
  committed filters — typed clauses, the SR-panel crop tool, and
  `tempClusteringXY`/`Z`/`Memory` (see [§5](#5-table-filter-grammar) for the
  grammar) — applied in order, exactly as if each had been typed and
  committed interactively one at a time. Every interactive filter commit
  (including a crop) already logs a directly-replayable `tableFilters` array
  via `logCmd()` — copy the most recent one from the log to reproduce an
  entire filtering session headlessly, in whatever order it was built up.
  Applied LAST in the pipeline (after `sSmlmPair`/`correctDrift`/`sptTrack`),
  reshaping `result.locs` itself — so the CSV, the reconstruction PNG, and
  `exportHistograms` all see the filtered set, but `drift`/`nena`/`frc`
  above still reflect the FULL, unfiltered result (matching the typical
  interactive order: measure/correct/pair/track on everything, filter
  afterward for the final output). An unparseable clause throws, same as any
  other invalid config value.
- `config.exportTrackData`/`config.exportSSmlmCandidates`/
  `config.exportCalibrationPoints`/`config.exportPcfoTiles` — booleans, not
  `PARAMS` entries. Each streams a per-record dataset (per-track MSD curves,
  sSMLM candidate pairs, calibration bead points, PCFO tile points
  respectively) through `config.onRecord(kind, batch)` in bounded batches,
  rather than into this function's own return value — see **Streaming
  per-record exports** below for the full design and NDJSON schema, and why
  the return value specifically was the wrong place for this. Each flag
  requires the analysis step it augments to also run this call
  (`sptTrack`/`sSmlmPair`/a fresh calibration build or `calibrationOnly`/
  `estimateGainOffset` respectively) — on its own it does nothing, there
  being no dataset yet to stream records from.
- `config.exportCsvRows` — boolean, not a `PARAMS` entry. Streams
  `buildCsvText()`'s own already-chunked CSV text (§2's **export** module,
  ~5000 rows/chunk) through `config.onRecord('csv', [chunk])` instead of
  returning `csvText`/`csvParts` below — for a headless caller whose own
  return-value channel (a DevTools-Protocol JSON blob, for a Playwright-
  driven script) shouldn't carry a truly huge CSV (a real ~12-million-
  localization dataset produces a CSV well past a gigabyte). Unlike the four
  export flags above, this needs no companion analysis step — every run
  already produces `locs`, hence a CSV. `tools/webSMLM-cli.mjs` sets this
  unconditionally (not a `--exportCsvRows` CLI flag) and writes each
  streamed chunk straight to `result.csv`, verbatim (not NDJSON-wrapped —
  see **Streaming per-record exports** below).
- `config.exportLocFormats` — optional array, `['smlm']`, `['hdf5']` or both
  (not a `PARAMS` entry): also builds the Save data files (§6) of the
  same localizations as the CSV. With `onRecord` they stream as
  `onRecord('smlm' | 'hdf5', [base64 chunk])` (the CLI writes `result.smlm` /
  `result.hdf5`; `--exportSmlm`, `--exportPicasso`); without it
  `analyze()` returns them as Blobs in `locFiles.smlm` / `locFiles.hdf5`.
  With `segmentationFile` or `segmentationModel`, the `.hdf5` holds the mask too.
  Any other entry throws. On a CSV, `.smlm` or Picasso input, `pxnm` converts
  the nm values to pixels (the page's Pixel size field is not consulted).
- `config.onRecord(kind, batch)` — optional, paired with the five flags
  above. `kind` is one of `'spt_tracks'`/`'sSmlm_candidates'`/
  `'calibration_beads'`/`'pcfo_tiles'`/`'csv'` (and `'smlm'`/`'hdf5'` for
  `exportLocFormats`, one base64 string per batch); `batch` is a plain array —
  up to 2000 plain objects for the first four (`makeRecordEmitter()`'s
  default batch size — not load-bearing, just a write/memory tradeoff), or
  a single already-formatted multi-row CSV text chunk for `'csv'` (which
  reuses `buildCsvText()`'s own chunking directly rather than re-batching
  through `makeRecordEmitter()`). Called zero or more times per export flag
  as the underlying computation produces records — never accumulated
  anywhere in-page, so a real dataset's worth of tracks/candidates/bead
  points/CSV rows (thousands to low millions) never needs to fit in one JS
  array or cross back through this function's own return value at all. A
  caller with no `onRecord` gets no records for these flags, silently — no
  error, since "didn't ask for the records" and "asked but got zero" need to
  look the same.
- `config.onProgress(pct)` — optional, called the same way `setProg()` would
  be interactively (0–100), for a driving script's own progress reporting.
- `config.onLog(msg)` — optional, called for every line `analyze()` would
  otherwise only collect into `logText` — a driving script can watch the run
  live instead of waiting for the whole thing to finish and reading
  `result.logText` after the fact. Every hook inside the pipeline
  (`loadTiffFile`/`loadMovieFilesAuto`, `runCore`, `driftCore`,
  `frcResolution`, `calibrationCore`) defaults to the real interactive
  `log()`/`setProg()` when not given one explicitly, so nothing that would
  show in the interactive Log window goes missing headlessly — `analyze()`
  just always supplies its own collector, whether or not you also supply
  `onLog`. `onLog` carries diagnostics/summaries only, not progress — a
  numeric-only percentage adds nothing once read back as text (tried, then
  reverted: it just repeated the same handful of numbers for every phase
  with no other information), so `onProgress` is the only progress channel.

**Returns** `{locs, csvText, csvParts, logText, settingsText, timings, shapeTest, performance, execution, reconstructionPng, drift, nena, frc, w, h, px, mag, calib, calibJsonText, pcfo, sSmlmPair, spt, plots}`:
- `shapeTest` is `{enabled, threshold, readNoiseVar, fits, rejected}` for the Run's shape test (§2/fit):
  the MLE fits made and the number it dropped (`null` for a CSV input, which has no Run). Set
  `shapeTest: false` in the config to keep every fit.
- `performance` is a phase-timing object for the whole `analyze()` call
  (`inputMs`, `localizationMs`, `postprocessMs`, `csvMs`, `renderMs`,
  `pngEncodeMs`, `plotsMs`, etc.).
- `execution` records whether GPU was requested/available plus each measured
  stage's CPU/GPU path and fallback reason.
- `plots` is `null` unless `config.exportPlots` and/or `config.exportHistograms`
  were set; otherwise an object with only the keys for what was actually
  computed/requested this run — e.g. `{drift, nena}` if only
  `correctDrift`/`computeNeNA` were requested, plus `hist_photons` etc. for
  each column named in `exportHistograms`. Each value is `{pngDataUrl,
  svgText}`: `pngDataUrl` is a `data:image/png;base64,...` URL like
  `reconstructionPng`; `svgText` is a ready-to-write SVG document string (no
  encoding needed).
- `pcfo` is `{gain, gainStd, offset, offsetStd, r2, pts, fit}` (`pcfoCore()`'s
  return shape) when `estimateGainOffset` was requested and PCFO found
  enough usable tiles to fit, else `null`. `gain` includes the factor F²
  (`cameraExcessNoise`), `fit.gain` is the raw slope in ADU/photon. `gain`/`offset` are what
  `config.gain`/`config.camoffset` were overridden to (so already reflected
  in `settingsText`/every downstream photon-unit conversion); `pts` is the
  full per-tile signal/noise-variance point cloud PCFO fit, for a driving
  script that wants to build its own diagnostic plot.
- `calib`/`calibJsonText` are only non-null when `calibrationFile`/
  `calibrationFiles` was given — a freshly-built calibration is worth
  writing out for reuse (`calibJsonText` is the same `*.calib.json` text
  `buildCalibJson()`/**Save calib.** produces), unlike one that was already
  loaded from an existing `calibrationJson`.
- `csvText`/`settingsText`/`logText` are ready-to-write strings — the same
  three artifacts (§4, §6) a UI session produces by hand via Save
  settings/Save data/Export log, assembled without ever touching those
  buttons. `csvText` is `null` instead of a truncated/broken string once the
  full CSV would exceed a safe per-string character count (measured
  directly against both Node's and Chrome's own V8: `2**29-24 =
  536,870,888` is the real hard ceiling — `CSV_TEXT_MAX_CHARS` in
  `webSMLM.html` stays a margin below that) — `csvParts` (below) is always
  present regardless, so a caller doesn't lose the data, only the
  single-string convenience. Also `null` (both `csvText` and `csvParts`)
  when `config.exportCsvRows` streamed the CSV via `onRecord` instead — see
  that flag above.
- `csvParts` is the same array `buildCsvText()` returns internally — ~5000-
  row string chunks, never joined into one string by this function.
  Interactive **Save data** already builds its CSV export this same way
  (`new Blob(parts, {...})`, MODULE: export) — a headless caller with a
  genuinely huge result should do the same rather than relying on `csvText`,
  which this function may leave `null` (see above) specifically for that
  case.
- `reconstructionPng` is a `data:image/png;base64,...` URL, rendered via
  `renderSuperRes()` — which already creates its own detached `<canvas>`
  internally, so this needs no page canvas element at all, headless or not.
- `frc.z3` = `{axial, shell, zRangeNm}` for results with z (`frc3d`), or `{err}`.
- `nena`/`frc` are the **numeric** result objects only (`nenaPrecision()`/
  `frcResolution()`'s return shape) when requested — **no plot image yet**;
  `drawFrcPlot`/`drawNenaPlot` are still tied to the interactive `#raw`
  canvas, so a plot PNG for either is a follow-up, not implemented here.
- `drift` is `driftCore()`'s return value (`{drift, nFrames, ms}`) when
  `correctDrift` was requested — `locs` already reflects the corrected
  positions (drift correction mutates in place), so `csvText`/the
  reconstruction/NeNA/FRC all see corrected coordinates automatically, same
  as the interactive pipeline.
- `sSmlmPair` is `{nPairs, nStray, nInput, meanDistance, stdDistance}` when
  `sSmlmPair` was requested, else `null` — `locs` already reflects the
  *paired* set (fewer rows, each carrying `dist` instead of the raw pair's
  two separate rows), so `csvText`/`reconstructionPng`/any subsequent
  `correctDrift`/`computeNeNA`/`computeFRC` all see the paired result
  automatically, same as the interactive pipeline. Runs BEFORE those other
  optional stages (see **sSMLM** in `CLAUDE.md`).
- `spt` is `{nTracks, nQualify, meanD, medianD}` when `sptTrack` was
  requested, else `null` — `locs` already reflects the tracked result
  (`track_id`/`D_coeff` added, row count unchanged), so `csvText` gains
  those two columns automatically. Runs AFTER `correctDrift`/`computeNeNA`/
  `computeFRC` (see **spt** in `CLAUDE.md`), the opposite order from
  `sSmlmPair`.

`window.webSMLM.analyzeBatch(files, config)` loops `analyze()` over
multiple files with the same config (no per-file override yet). Sequential,
not parallel — `getPool()`'s worker pool is memoised process-wide, so
concurrent `analyze()` calls would contend for the same workers rather than
speeding anything up. Fails fast: one bad file rejects the whole batch.

### Live streaming (Micro-Manager camera bridge, `window.webSMLM.liveStream`) {#live-streaming}

Marked **experimental** — real and used, but younger and less battle-tested
than the rest of the app.

A different shape from `analyze()`: rather than one complete, DOM-free batch
run, `window.webSMLM.liveStream` lets an external process push frame *chunks*
in one at a time — e.g. a persistent bridge script
(`tools/webSMLM-livestream-bridge.mjs`) driving a live Micro-Manager/
pycromanager acquisition (a Gladoscopy RT node, for instance) — with each
chunk localized and the growing reconstruction rendered live in the page's
own `SMLM reconstruction` panel, exactly as an interactive **Localize** run
would. Unlike `analyze()`, this is **not** DOM-free, and there is no separate
"start" step or `config` object passed in from outside: a session arms itself
automatically the moment streaming actually begins — the sidebar's
**Connect** button for the WebSocket path, or the very first `pushChunk()`
call for this bridge path — using whatever pxnm/gain/camoffset/method/mag/
lut/etc. the page's own controls are currently set to at that moment. Once
armed:

- `window.webSMLM.liveStream.isActive()` — `true` once a session has armed
  itself (the first successful `pushChunk()` call, or **Connect**), `false`
  before that and after `end()`/**Stop**.
- `window.webSMLM.liveStream.pushChunk()` — reads whatever file the caller
  has just placed into the hidden `#liveStreamChunkInput` (e.g. via
  Playwright's `page.setInputFiles('#liveStreamChunkInput', {name, mimeType,
  buffer})`, no temp file needed), arming a new session first if none is
  active yet, localizes the file as one chunk, appends the result to the
  running total (frame numbers offset so they stay meaningful across the
  whole streamed acquisition), and repaints the reconstruction — throttled
  adaptively by elapsed time (`srPreviewMs`/`srPreviewMaxMs`,
  [§3](#pipeline-tuning-params)), the same mechanism a normal Localize
  run's own live preview uses, so a long acquisition with many small chunks
  doesn't pay a full redraw on every single one. Returns
  `{chunkFrames, chunkLocs, totalFrames, totalLocs}`.
- `window.webSMLM.liveStream.end()` — same as clicking the top-level **Stop**
  button: logs a summary and leaves the current reconstruction on screen.
- `window.webSMLM.liveStream.pushSourceImage(file?)` — the brightfield image to
  segment during a session, with the model selected in **Segmentation method**
  ([§2](#segmodel)). It takes a `File`/`Blob` (a `Blob` without a name is called
  `live-source.tif`) or else reads the hidden `#liveStreamSourceInput`, loads the
  image like **Load source image** (one frame; the newest source wins, a push
  replaces a loaded source image and the other way round) and, when **Apply
  segmentation** is ticked, segments it once (a source image is never segmented
  per chunk; with none loaded, the newest streamed frame is segmented live, see
  below), and a mask that changes mid-session renumbers `cell_id` as any new mask does,
  per-cell tracking using it at the next **Track**. While a session is armed the
  image must have the streamed frames' width and height; those are known only
  once the first chunk is localized, so a source pushed earlier is checked at
  that chunk and dropped with a `!!!` line on a mismatch. The call returns
  `{name, w, h, cells, accepted}` and never rejects for a refused, failed or
  superseded source (the log says why): `accepted` is false when the source in
  use did not change (among overlapping calls only the newest call's value
  means anything), and a source dropped at the first chunk can only be logged.
  The bridge script takes it as `{"cmd":"source","nBytes":N}` followed by the N
  bytes of one single-frame TIFF, and replies `{"ok":true, name, w, h, cells,
  accepted:true}`, or `{"ok":false, "error":"source image not accepted — see the
  webSMLM log"}` for a refused source.

**Live segmentation of the stream.** With the segmentation on (**Apply segmentation**),
**Live segmentation (movies)** ticked, a model
selected and no source image loaded, the newest streamed frame is segmented as the
chunks arrive ([§2](#segmodel), **Live mode**): its mask is drawn over the frame
the streaming scrubber shows. Frames that arrive while a segmentation is still
running supersede it, so the newest wins and a frame that was overtaken has no
mask; a frame already segmented is shown at once when you scrub back to it (the
raw-frame history is capped by **Budget raw movies**). The model runs on the GPU,
the segmentation workers or the main thread as for any model run, and does not
wait for the localization of later chunks. A session's start and
**Clear** empty the mask cache, because frame numbers start again; **Stop** keeps the streamed frames and their masks, so scrubbing back through them still segments them, until **Clear**, a new session or other data is loaded. A source image
pushed into the session still ends live mode with one log line and is segmented
once: use it when another image than the streamed frames should be segmented, for
instance a brightfield image taken beside a fluorescence stream. The streamed
frames are localized too (a brightfield frame gives meaningless localizations);
to measure the segmentation on its own, raise the detection threshold so that no
spot is found.

Each chunk is localized independently — there is no cross-chunk context, so
temporal median filtering (FTM) is not available in streaming mode. Drift
correction, NeNA and FRC, by contrast, only ever need `lastResult.locs` and
don't care whether the session that produced it is still open — all three
become available as soon as any localizations have accumulated, and can be
re-run at any point, including while streaming is still active (Correct
drift always re-estimates from scratch across everything accumulated so
far, so re-running it mid-stream is safe; localizations that arrive
*after* a click don't retroactively pick up that correction until it's
run again). FTM genuinely isn't available in streaming mode — for that,
run a full accurate `analyze()`/**Localize** on the complete saved
acquisition afterwards (e.g. via `tools/webSMLM-cli.mjs`).

### Simulated live experiment (test dashboard) {#sim-experiment}

A way to watch the live segmentation of a stream, and to measure it, without a
microscope. A movie of growing and dividing rod cells is made from a **seed**,
streamed into webSMLM over the WebSocket the way Micro-Manager's plugin does, and
segmented with a model of your choice. It is a test and a benchmark on the test
dashboard (`npm --prefix tools run dashboard`, group **Simulated live
experiment**: a **Seed** box and a **Segmentation model** list, newest version
first), or on the command line:

```
node tests/livestream/sim-experiment.mjs --mode watch --seed 424242 --model <file.safetensors>
node tests/livestream/sim-experiment.mjs --mode auto  --seed 424242
```

**The movie** comes from the training kit: `python tools/segmodel/segmodel.py
timelapse --seed S` (it needs Python 3.11+ with the kit's environment, Node.js and
the pinned inSiliScope module; without them the experiment prints `SKIP` and says
what to run). It is rendered by the same optics and camera as the training images
(same rod shapes, brightfield contrast, noise model), so it looks like them. Cells
elongate exponentially, divide at about twice their birth length into two
daughters, push each other apart (a crowded colony keeps its cells nearly
disjoint) and wash out past the edge of the field. The kit writes, per frame, the
16-bit image, the instance labels, the same instances carrying each cell's
persistent id, and the lineage (`timelapse.json`). The same seed and settings give
byte-identical files; a finished movie is found, not made again (cached under
`temp/segmodel/data/timelapse/`). The default movie (120 frames of 512×512 pixels
at a pixel size drawn from the seed within the models' 65–160 nm range, 4 cells
growing to about 50) takes about 100 s on 8 CPU cores and 180 MB. Options:
`--frames`, `--dt-min` (biology minutes between two frames, default 2),
`--doubling-min` (minutes a cell takes to double its length, default 60),
`--px-nm`, `--founders`, `--focus-drift-um`, `--illum-drift-deg`, `--out`.

**Seeds to avoid.** Do not use **20261110** or **20261111**: the models' training
and validation scenes were made from the first number and their test scenes from
the second, so a movie made with either can repeat a scene the model saw and
flatter the score. Any other number is fine (the default is 424242). The help text,
the dashboard and one warning line say so; nothing refuses the number.

**Two clocks.** The movie's biology time (minutes per frame, set when the movie is
made, and `--stride`, the movie frames per streamed frame) is separate from the
playback rate (`--fps`, streamed frames per second). The mock Micro-Manager has no
backpressure, like the plugin: frames go out on schedule whether or not the page
keeps up, and the queue (chunks sent minus chunks acknowledged) is recorded.

**Two routes** (`--route live|source|both`). `live`: webSMLM segments the newest
streamed frame itself, as the chunks arrive (see **Live segmentation of the
stream** above); this is what a real stream gets. `source`: every streamed frame is
also pushed as a source image with `window.webSMLM.liveStream.pushSourceImage` and
segmented once. A source image cannot travel over the real WebSocket protocol (it
carries only TIFF chunks and a stop command), so only this harness can use that
route; it is kept to compare the two. `auto` compares both on the baseline and the
two frame-rate rows, `watch` uses `live`.

**Watch mode** opens a visible webSMLM window and a second small window, the mock
Micro-Manager: pause and resume, frames per second, skip frames, perturb the
frames from now on (noise, brightness drift, flicker, defocus blur) and set a wrong
Pixel size. Change any webSMLM control by hand meanwhile. Nothing is scored; a
status line runs in the terminal; Ctrl+C ends it.

**Auto mode** runs a fixed plan on a fresh page per row (`--list-rows` names them):
the model's own defaults, **Foreground threshold** 0.35 and 0.65, **Seed dynamics**
0.3 and 0.7, **Invert intensity**, **Use GPU acceleration** off, **Pixel size** −20 %,
+20 %, −50 % and +70 % (inside the model's trained range a different Pixel size
changes nothing, outside it the image is resampled), 0.5 and 10 frames per second,
and perturbations that move the data away from the training images (noise, a
brightness drift, flicker, defocus blur). Each frame is scored against the ground
truth with the kit's definitions (instance F1 at IoU 0.5, mAP over IoU 0.50–0.95,
foreground IoU, count error), and the run records the latency from the frame being
sent to its mask being shown, the frames skipped (the newest wins), the queue
depth, the GPU adapter and the heap. The result is a JSON file and an HTML report in
`tests/results/`. Accuracy is deterministic for a seed, model and settings; timing
is not, so the two are reported apart. The informational bands in
`tests/livestream/sim-experiment-bands.json` were written before the first run and
never tuned: they are a reading aid ("within" or "outside" beside each number),
not a pass or fail. Localization of the streamed brightfield frames is switched off
(uniform box filter at its maximum threshold) unless `--localise` is given.

**What it does not show.** A model scored on images made like its own training
data shows that it agrees with that data, not that it works on a real microscope:
read the perturbed rows for robustness, and stream real frames: `--real deepbacs`
(the 15 held-out DeepBacs *E. coli* brightfield test frames with their human masks,
cut from the dataset zip the kit already downloaded, every second pixel of each
axis: 512×512 at 158 nm/px, the presentation the number in the model file is for;
they are not a time series; scored against that number, which the app reproduces),
`--real deepbacs-px79` (the same frames as given, 1024×1024 at 79 nm/px: a 2×
enlargement that looks unlike any native image of that pixel size, and over-segments),
`--real mothermachine` (a private mother-machine set, read in place and
never copied; timing and counts only) or `--movie <folder>` (`image/NNNNN.tif`,
optionally `labels/NNNNN.tif` for scores and `movie.json` `{pixel_size_nm, dt_min}`).
A missing set prints `SKIP` with what to do. The mock tests webSMLM's side of the
protocol, not the Java plugin: a real Micro-Manager needs a demo or playback camera
device, see `tests/livestream/live-hardware-checklist.mjs`. Lineage is not scored:
the app does not track cells from frame to frame. On a CPU a stream of 1 frame per
second cannot be followed (several seconds per frame): rows that skip more than
half of their frames get a note recommending a lower `--fps`.

### Streaming per-record exports (NDJSON)

Some analysis steps produce a per-record dataset too detailed for a summary
number and too large/structured for a CSV row: a track's own MSD-vs-lag
curve, an sSMLM candidate pair, a calibration bead point, a PCFO tile point.
`analyze()`'s existing return value is the wrong place for these — it
crosses the DevTools Protocol as one JSON blob when driven by
`tools/webSMLM-cli.mjs`/Playwright, so a large array there doesn't just cost
in-page memory, it costs one large, slow round-trip; this is exactly why
`pcfo.pts`/`sSmlmPair.locs` are already trimmed out of the CLI's own return
handling before this feature existed (see its source comments). A real
dataset's worth of tracks, sSMLM candidates, or bead points can run from
thousands to low millions of rows, so simply adding them back — even behind
an opt-in flag — would reintroduce the exact problem the trim avoided.

The fix is to never put them in the return value at all. `config.onRecord`
is a fourth live channel (alongside `onProgress`/`onLog`), called with
`(kind, batch)` as each dataset is computed — `batch` is capped at 2000
records — so nothing here ever holds more than one batch in memory, and the
CLI never buffers a large array to hand back over CDP:

| `kind` | Requires | One record per | Fields |
|---|---|---|---|
| `spt_tracks` | `sptTrack` | qualifying track | `track_id`, `n_locs`, `D_coeff` (`null` if under `sptTrackLenMin`), `mean_x`, `mean_y` (nm), `first_frame`, `last_frame` (1-indexed), `cell_id` (with a segmentation), `channel_id` (multicolour data), `msd_per_lag` (`[{lag, tamsd}]`, µm² — that track's own MSD-vs-lag curve, otherwise only ever visible pooled into the interactive MSD-vs-lag plot's ensemble mean, see **spt** in `CLAUDE.md`) |
| `sSmlm_candidates` | `sSmlmPair` | candidate pair in the configured distance/angle window | `dist` (nm), `angle` (folded 0–180°), `rawAngle` (directed −180–180°) — the WIDER candidate pool `pairCore()`'s directional accept/reject pass filters down to real pairs, not the paired result itself (that's already in `csvText`'s own `dist [nm]` column) |
| `calibration_beads` | a fresh calibration build (`calibrationFile`/`Files`, or `calibrationOnly`) | detected bead per calibration frame | `fi` (0-indexed frame), `x`, `y` (px), `sx`, `sy` (least-squares elliptical widths, px), `sx_mle`, `sy_mle` (MLE widths, which the width model uses; null = no fit), `pr` (phasor magnitude ratio), `mx`, `my` (phasor magnitudes), `rrel` (fit relative residual) |
| `pcfo_tiles` | `estimateGainOffset` | image tile per sampled frame | `imsig` (mean tile signal, ADU), `noisevar` (high-frequency noise variance, ADU²) — the same points PCFO's own gain/offset regression fits |

**`csv` is a fifth `onRecord` kind, deliberately outside this table** — it
carries `buildCsvText()`'s own already-chunked CSV **text** (one complete,
newline-terminated ~5000-row string per batch, `batch=[chunk]`), not a JSON
record, and requires only `config.exportCsvRows` (every run already has
`locs` to export; no companion analysis-step flag needed the way the four
above each need one). It exists for the same reason as the other four —
`analyze()`'s return value crossing the DevTools Protocol as one JSON
blob — but at a scale the others were designed for from the start and CSV
export wasn't: a real ~12-million-localization dataset (measured directly
this session) produces CSV text past 1 GB, comfortably over both a
reasonable return-value size AND V8's own hard per-string character
ceiling (`csvText` handles the latter case on its own — see `analyze()`'s
own Returns section above — but only `exportCsvRows` avoids the return
value entirely). `tools/webSMLM-cli.mjs` sets it unconditionally (there is
no `--exportCsvRows` flag) and writes each streamed chunk straight into
`result.csv` **verbatim** — no `JSON.stringify()`, no NDJSON schema
line — since a real CSV file needs its own header row (already the first
chunk `buildCsvText()` produces), not a JSON marker line.

Each of the other four is deliberately **export-only** — none round-trips back into a load
path the way CSV/settings/calibration JSON do; there's no "load calibration
bead points" or "load PCFO tiles" feature, and none is planned. The schema
is intentionally narrow (a handful of numeric fields) rather than mirroring
every internal field these computations touch — `i`/`j` (sSMLM candidates'
own indices into that one call's transient locs snapshot, meaningless
outside it) are dropped, for instance.

`tools/webSMLM-cli.mjs` is the reference consumer: `--exportTrackData`/
`--exportSSmlmCandidates`/`--exportCalibrationPoints`/`--exportPcfoTiles`
each supply `config.onRecord` themselves, forwarding every batch live via
`console.log()` (the same real-time channel `onProgress`/`onLog` already
use — `page.on('console')` sees it well before `analyze()`'s own return
value arrives) to a Node-side listener that appends straight to a
newline-delimited JSON file (NDJSON — one compact JSON object per line, not
one big array) via `fs.createWriteStream()`: `spt_tracks.ndjson`,
`sSmlm_candidates.ndjson`, `calibration_beads.ndjson`, `pcfo_tiles.ndjson`.
The CLI sets `config.exportCsvRows` unconditionally alongside these (not a
flag the user passes) and routes the `'csv'` kind through the SAME
listener, into `result.csv` itself rather than a `.ndjson` file — the one
kind written verbatim instead of JSON-per-line, per its own entry above.
Every one of these is written alongside the usual `settings.json`/`log.txt`/
`summary.json`/etc. output. NDJSON
over a single JSON array specifically because it's writable AND readable
incrementally (a consumer — `pandas.read_json(path, lines=True)`, or a
line-by-line reader for anything larger — never needs the whole file parsed
at once) and stays valid when partial (every complete line parses on its
own; a single JSON array is invalid until its closing `]` lands, so a killed
process leaves nothing usable). Each file's first line is a schema marker
(`{"_schema":"webSMLM.<kind>.v1"}`), the same versioning precedent
`buildCalibJson()`/`buildSettingsJson()`'s own `format`/`version` fields set.
A plain in-page `analyze()` call (no CLI, e.g. from a browser console or
`?autorun=`) can supply its own `onRecord` the same way — collecting into an
array, `IndexedDB`, or its own `FileSystemWritableFileStream` — nothing here
is CLI-specific except the file-writing itself.

**Deliberately out of scope for this first pass** (`docs/REFACTOR_PLAN.md`):
tuning the 2000-record batch size against a real large dataset; a single
combined `analysis.ndjson` with a `kind` tag per line instead of four
separate files; and dedicated interactive "Save track data (detailed
JSON)"-style UI buttons — the CLI/`analyze()` side was the priority (advanced
users doing real analysis reach for scripting over the GUI well before a
dataset gets large enough for this to matter), and the interactive path can
follow the same `onRecord`/`FileSystemWritableFileStream` mechanism later if
wanted.

### URL-param autorun (Layer 0)

`webSMLM.html?autorun=1&fileUrl=https://.../stack.tif&pxnm=160&method=mle3d&...`
runs `analyze()` automatically once the page finishes loading — no console,
no driving script, works by just opening the link in any browser.

- Every query-string key that matches a `PARAMS` id becomes that config
  field, type-coerced the same way the registry describes it (`number` →
  `+val`, `bool` → `val==='1'||val==='true'`, `enum` → the string as-is).
  Unrecognised keys are silently ignored, same tolerance as a loaded
  settings JSON.
- `correctDrift`/`computeNeNA`/`computeFRC`/`estimateGainOffset`/`sSmlmPair`/
  `sptTrack`/`exportPlots` work as `=1`/`=true` flags too, same as passing
  them to `analyze()` directly. `cropX0`/`cropY0`/`cropX1`/`cropY1` work as
  plain numeric params the same way.
- `fileUrl` (required to actually run) and `calibrationJson` come from
  **`fileUrl`/`calibrationUrl`** query params instead — both must be
  fetchable URLs, not local paths (the browser has no way to name a local
  file in a URL for security reasons; a driving script gets around this
  entirely by supplying the file via `page.setInputFiles()` and calling
  `analyze()` directly instead of using autorun). Both are fetched as a
  `Blob`/parsed JSON respectively — a `Blob` is a drop-in for `analyze()`'s
  `config.file`, since the loaders only need `.size`/`.slice()`/
  `.arrayBuffer()`, all of which `Blob` has.
- The result isn't rendered into the page — it's logged (`result.logText`)
  and stashed on `window.webSMLM.lastAutorunResult` for inspection from the
  console or read back by a driving script via `page.evaluate()`.
- `&download=1` also writes five files under **fixed filenames**, every
  run, to the Downloads folder — the same three artifacts a UI session
  produces by hand (`webSMLM_autorun_settings.json`, `_result.csv`,
  `_log.txt`) plus a timing/config summary (`_result.json`: config used +
  `nLocalizations` + `timings`) and the reconstruction
  (`_reconstruction.png`, `result.reconstructionPng` decoded to a real
  file). Written sequentially in that order, so a poller can watch for the
  PNG (written last) as a proxy for "all five are done" — `saveBlob()`'s
  `<a download>` fallback returns right after triggering the click, not
  once the browser has actually finished writing the file. This is for a
  plain script that can't reach into the page's JS heap the way
  `page.evaluate()` can, but *can* poll the filesystem — see
  `tools/browser-sweep.sh` (bash) or `tools/browser_sweep.py` (stdlib-only
  Python, arguably the easier one to read — its `webbrowser` module
  abstracts the per-OS launch command the bash version hand-rolls), both
  parameter-sweep drivers that open a real browser once per value, wait for
  these files, and collect them into a working folder. Works dialog-free in
  every browser: `saveBlob()`'s `showSaveFilePicker()` path (Chrome/Edge)
  requires a user gesture, which autorun doesn't have, so it rejects and
  falls through to a plain `<a download>` automatically.
- `?autorun=0`/`?autorun=false` (or omitting it) skips autorun entirely —
  the page behaves exactly as it always has.

### Command-line tools (`tools/`)

Three scripts drive webSMLM from outside the browser entirely — none of
them touch `webSMLM.html` itself, which stays dependency-free either way.

**`tools/webSMLM-cli.mjs`** (Layer 2) — the recommended one: a real,
**true-headless** Chromium via [Playwright](https://playwright.dev), no
browser window ever opens. Uploads the input file directly
(`page.setInputFiles()` — no HTTP server, no `fetch()`, no CORS concern at
all, unlike autorun's `?fileUrl=`) and calls `analyze()` straight through
`page.evaluate()`, so the result comes back as a normal return value —  no
Downloads-folder polling, no fixed filenames, no guessing whether headless
downloads work.

```bash
cd tools
npm install                # once — also downloads Chromium for Playwright to drive
node webSMLM-cli.mjs --file /path/to/stack.tif --pxnm 160 --method gaussmle
```

Writes `result.csv`, `settings.json`, `log.txt`, `reconstruction.png` and
`summary.json` (localization count + timings + drift/NeNA/FRC/PCFO results)
to `--out` — which defaults to a `webSMLM-out` folder **next to `--file`**,
not wherever the shell happens to be, unless given explicitly. `--exportPlots`
also writes `<key>_plot.png`/`<key>_plot.svg` for each of drift/NeNA/FRC/
PCFO/calibration that was actually requested this run (see
`config.exportPlots` above) — e.g. `--correctDrift --computeNeNA
--exportPlots` writes `drift_plot.png`/`.svg` and `nena_plot.png`/`.svg`.
`--exportHistograms photons,sigma,bg` (comma-separated column names, no
spaces) writes `hist_<column>_plot.png`/`.svg` for each — independent of
`--exportPlots`, usable with or without it (see `config.exportHistograms`
above). Any
`--key=value` not listed in the script's header comment is passed straight
through as a `PARAMS` override (§3) — e.g. `--winr=6 --gain=0.1248
--camoffset=100`; `--correctDrift`/`--computeNeNA`/`--computeFRC`/
`--estimateGainOffset`/`--sSmlmPair`/`--sptTrack`/`--exportPlots`/
`--exportTrackData`/`--exportSSmlmCandidates`/`--exportCalibrationPoints`/
`--exportPcfoTiles` are bare
boolean flags — the fourth of these runs PCFO gain/offset estimation on `--file` itself before
localizing and overrides `--gain`/`--camoffset` with the estimate
(`summary.json`'s `pcfo` field records what was found:
`gain`/`gainStd`/`offset`/`offsetStd`/`r2`, `pts` trimmed since it's
redundant with the log's own summary line and can run into the thousands);
`--pcfoFrames`/`--pcfoK`/`--pcfoRnstd` (`PARAMS` overrides) tune it — see
[§8](#8-headless-api-window-websmlm)'s `config.estimateGainOffset`.
`--sSmlmPair` pairs 0th/1st-order spectral SMLM localizations right after
Localize (`--sSmlmDistMin`/`--sSmlmDistMax`/`--sSmlmAngleCenter`/
`--sSmlmAngleTol`, ordinary `PARAMS` overrides,
configure the window; `summary.json`'s `sSmlmPair` field records
`nPairs`/`nStray`/`nInput`/`meanDistance`/`stdDistance`) — see
[§8](#8-headless-api-window-websmlm)'s `config.sSmlmPair`. `--sptTrack`
links localizations into trajectories and computes a per-track diffusion
coefficient, AFTER `--correctDrift`/`--computeNeNA`/`--computeFRC` (the
opposite order from `--sSmlmPair` — a per-track D benefits from drift-
corrected coordinates) — `--sptSearchRange`/`--sptMemory`/
`--frametime`/`--sptLocError`/`--sptTrackLenMin` (ordinary `PARAMS`
overrides — `--frametime` was `--sptFrameTime` before v0.12.1-dev; the old
flag still works, aliased with a deprecation warning, see
[§8](#8-headless-api-window-websmlm)'s `config.sptFrameTime`) configure it;
`result.csv` gains `track_id`/`D_coeff` columns,
and `summary.json`'s `spt` field records `nTracks`/`nQualify`/`meanD`/
`medianD` — see [§8](#8-headless-api-window-websmlm)'s `config.sptTrack`.
`--segmentation <mask.tif/.tiff/.nd2/.fits>` switches `--sptTrack` to cell-by-cell
tracking — a track can never cross a cell boundary. Only frame 0 is read (a
segmentation mask is a single image); a size mismatch against `--file` logs
a warning but still proceeds. `--segAreaMin`/`--segAreaMax` (ordinary
`PARAMS` overrides, default 50/no limit) and `--segExcludeBorder` (default `true`, cells
that touch the image border are left out) gate which cells' localizations
actually get tracked. With or without `--sptTrack`, `result.csv` gains the
`cell_id`/`cell_area` columns (`-1` = in no cell) — see
[§8](#8-headless-api-window-websmlm)'s `config.segmentationFile`.
`--segmentationModel <model.safetensors>` with `--segmentationSource <image.tif>`
segments that single 2D image with a learned model ([§2](#segmodel)) instead of
reading a ready-made mask: the two go together, and giving `--segmentation` as
well exits with an error before anything is launched. The model runs whenever it
is given, with or without `--sptTrack` (which then tracks per cell, as
`--segmentation` does); `--segModelFgThreshold`/`--segModelHMin`/`--segModelInvert`
(and `--pxnm`) are ordinary `PARAMS` overrides. With `--out` the CLI also writes
`segmentation.tif` (uint16 labels, at most 65,535 cells; above that a `!!!` line
says it was not written) and `summary.json` gains a `segmentation` entry (the
`result.segmentation` fields without `labels`). A model's refusal ends the
run with the `analyze(): segmentationModel <file>: …` error — see
[§8](#8-headless-api-window-websmlm)'s `config.segmentationModel`.
`--exportTrackData`/`--exportSSmlmCandidates`/`--exportCalibrationPoints`/
`--exportPcfoTiles` each write a companion `.ndjson` file
(`spt_tracks.ndjson`/`sSmlm_candidates.ndjson`/`calibration_beads.ndjson`/
`pcfo_tiles.ndjson`) alongside the usual output — the CLI's own reference
implementation of `config.onRecord`, forwarding every batch live via
`console.log()` to a Node-side `fs.createWriteStream()` per file, so nothing
here buffers a real dataset's worth of records in memory either. Each
requires the flag it augments (`--sptTrack`/`--sSmlmPair`/a fresh
calibration build or `--calibrationOnly`/`--estimateGainOffset`
respectively) to actually have something to export from. See **Streaming
per-record exports** under [§8](#8-headless-api-window-websmlm) for the full
schema each file's records carry and the design rationale (why NDJSON, why
not just add these to the existing return value).
`--cropX0`/`--cropY0`/`--cropX1`/`--cropY1` (any subset — an omitted bound
defaults to that edge of the full frame) replace `--file` with just that
native-pixel sub-rectangle before anything else touches it, the headless
equivalent of the raw-panel crop tool — see
[§8](#8-headless-api-window-websmlm)'s `config.cropX0` for the full behaviour.
`--headed` opens a real (non-headless) window — note that the
window itself stays visually idle throughout, since `analyze()` never
touches the DOM while running, by design (that's what makes it safe to run
headless in the first place). Progress and log lines instead stream to the
**terminal** live as the run progresses, via `page.on('console')` —
real-time, unlike `page.evaluate()`'s return value, which only arrives once
the whole run is done — so `--headed` is really only useful for confirming
the page loaded without error or for manually opening DevTools mid-run, not
for watching progress. Two channels, both forwarded live: an in-place
(`\r`-overwriting, terminal-width-truncated) progress bar driven by every
`onProgress` call, with the most recent `onLog` line shown next to it as a
"currently running" status; every `onLog` line (file-load diagnostics, the
`Run:`/timing summary, warnings) is also printed on its own line as it
arrives and lands verbatim in `log.txt`, so the terminal view and the saved
log always match — `onLog` carries no percentage text, `onProgress`/the bar
is the only place progress shows.

`--calibration <path>` **overloads on file extension**: a `.json` supplies
`config.calibrationJson` (used as-is), a `.tif`/`.tiff` supplies
`config.calibrationFile` — a bead z-stack `analyze()` builds a **fresh**
calibration from before the main run (via `calibrationCore()`), then also
writes it out as `<name>_calib.json` alongside the usual output, so it can
be reused without rebuilding:

```bash
node webSMLM-cli.mjs --file stack.tif --method mle3d --calibration calib.json --pxnm 160 --gain 0.1248 --camoffset 100
node webSMLM-cli.mjs --file stack.tif --method mle3d --calibration beadstack.tif --calStep 10 --pxnm 160
```

`--calFirst`/`--calLast`/`--calStep`/`--calRef` set the calibration
range/step/z=0 reference (same meaning as the interactive Calibrate
controls); anything not given defaults (whole stack / `PARAMS.calStep`
=10 nm / `PARAMS.calRef`=auto) with a warning printed/logged, since a
silently-wrong `--calStep` in particular would otherwise produce a badly
wrong calibration with no indication anything defaulted. `--calibrationOnly`
builds/writes just the calibration and skips localizing entirely — `--file`
isn't required in that mode:

```bash
node webSMLM-cli.mjs --calibration beadstack.tif --calibrationOnly --calStep 10 --pxnm 160 --out ./calib-out
```

**`tools/browser_sweep.py`** (stdlib-only Python) and **`tools/browser-sweep.sh`**
(bash, with OS detection for macOS/Linux/Windows) — simpler alternatives
that need no `npm install`, but drive a real *visible* browser (no true
headless mode) through a sweep of one parameter's values (e.g. fit radius),
via `?autorun=1&download=1&...` + polling the Downloads folder for the
files it writes (see above). Good for "try several settings and compare
timings" without installing anything; reach for the CLI instead for a
single run, true headless operation, or CI.

### Test and benchmark dashboard

Run `npm --prefix tools run dashboard` from the repository root for the local
visual test controller. It exposes the same package scripts as the command line,
keeps every run's status, log, parameters, JSON artifacts, and HTML reports
together, and diagnoses JavaScript, Chromium/WebGPU, Python/Picasso, and dataset
requirements before a run. Dataset downloads and setup actions are always
explicit; running a test never downloads data automatically.

Diagnostics also lists what the simulated microscope needs (Python 3.12, the kit's environment, the inSiliScope module, the sample
movie, the streaming plugin in Micro-Manager). **Set up…** on a red row, or at the top for everything, shows in words what would be
downloaded (from where, how big, which sha256 is required), installed and where, and how to undo it; nothing is done until you press
**Accept**. The files Set up itself downloads (the Python installer, the plugin release) are pinned in `tools/setup-manifest.json` and
checked (the kit's own downloads are the kit's); sample movies are never downloaded, they are made on your computer. The same plan is available in a terminal as `npm --prefix tools run setup:mm`; see
[`tests/README.md`](https://github.com/HohlbeinLab/webSMLM/blob/main/tests/README.md).

The validation set covers a fixed-seed physical regime matrix, independent
synthetic truth, a matched webSMLM/Picasso fixed-seed simulation, and the
published EPFL high/low-density truth. Reports separate accuracy against truth,
pairwise tool agreement, and runtime. Live acquisition is reported by the
webSMLM livestream benchmarks; Picasso is offline and is not presented as a
realtime peer. See
[`tests/README.md`](https://github.com/HohlbeinLab/webSMLM/blob/main/tests/README.md) and
[`tests/validation/README.md`](https://github.com/HohlbeinLab/webSMLM/blob/main/tests/validation/README.md) for commands and
the exact evidence limits.

---

## 9 · References & further reading

What this tool borrows from, and where to read more.

**Phasor localization**
- "Phasor based single-molecule localization microscopy in 3D (pSMLM-3D): an algorithm for MHz localization rates using standard CPUs," K. J. A. Martens, A. N. Bader, S. Baas, B. Rieger, J. Hohlbein, *J. Chem. Phys.* **148**, 123311 (2018). [doi:10.1063/1.5005899](https://doi.org/10.1063/1.5005899)
- "Integrating engineered point spread functions into the phasor-based SMLM framework," K. J. A. Martens et al., *Methods* (2020).

**Aperture photometry (smFRET)**
- The above pSMLM-3D paper's own Supplementary Information §S11 "Aperture photometry to assess intensity and background levels" describes the circular signal-disk + background-annulus + percentile-background method `apertureIntensity()` (MODULE: smFRET) ports.
- "Optimal Background Estimators in Single-Molecule FRET Microscopy," S. Preus, L. L. Hildebrandt, V. Birkedal, *Biophys. J.* **111**(6), 1278–1286 (2016). [doi:10.1016/j.bpj.2016.07.047](https://doi.org/10.1016/j.bpj.2016.07.047) — the original source the pSMLM-3D SI's own method adapts from.

**sSMLM pairing — distance-fit background model**
- Philip, J. *The Probability Distribution of the Distance Between Two Random Points in a Box.* Technical Report TRITA-MAT-07-MA-10, Dept. of Mathematics, Royal Institute of Technology (KTH), Stockholm, 2007. — the rectangle-profile background PDF `sSmlmBgPdfRect()` (MODULE: sSMLM) uses; this report is widely mis-cited as "1991" (a mixup with an unrelated AMS Mathematics Subject Classification footnote year on the same title page) — 2007 is correct, verified against the report's own internal references and report number.
- Solomon, H. *Geometric Probability*, SIAM, 1978, p. 129 — the circular-profile background PDF `sSmlmBgPdfDisk()` uses, via Wolfram MathWorld's ["Disk Line Picking"](https://mathworld.wolfram.com/DiskLinePicking.html) entry.

**File formats**
- W. Ouyang, J. Bai, M. K. Singh, C. Leterrier, P. Barthelemy, S. F. H. Barnett, T. Klein, M. Sauer, P. Kanchanawong, N. Bourg, M. M. Cohen, B. Lelandais, C. Zimmer, "ShareLoc — an open platform for sharing localization microscopy data," *Nat. Methods* **19**(11), 1331–1333 (2022). [doi:10.1038/s41592-022-01659-0](https://doi.org/10.1038/s41592-022-01659-0) — the ShareLoc.XYZ platform and its `.smlm` file format; please cite it when you use `.smlm` data.
- J. Schnitzbauer, M. T. Strauss, T. Schlichthaerle, F. Schueder, R. Jungmann, "Super-resolution microscopy with DNA-PAINT," *Nat. Protoc.* **12**(6), 1198–1228 (2017). [doi:10.1038/nprot.2017.024](https://doi.org/10.1038/nprot.2017.024) — Picasso, whose `.hdf5` localization files `parsePicassoLocs()` reads (Picasso source: <https://github.com/jungmannlab/picasso>, MIT).
- SMLM file format (`.smlm`), specification 0.2 and reference readers, imod-pasteur: <https://github.com/imodpasteur/smlm-file-format> — the format `parseSmlmLocs()` reads.

**Spot detection & thresholding**
- "ThunderSTORM: a comprehensive ImageJ plug-in for PALM and STORM data analysis and super-resolution imaging," M. Ovesný, P. Křížek, J. Borkovec, Z. Švindrych, G. M. Hagen, *Bioinformatics* **30**(16), 2389–2390 (2014). [doi:10.1093/bioinformatics/btu202](https://doi.org/10.1093/bioinformatics/btu202)
- "Wavelet analysis for single molecule localization microscopy," I. Izeddin et al., *Opt. Express* **20**(3), 2081–2095 (2012). [doi:10.1364/OE.20.002081](https://doi.org/10.1364/OE.20.002081)
- "Simultaneous multiple-emitter fitting for single molecule super-resolution imaging," F. Huang, S. L. Schwartz, J. M. Byars, K. A. Lidke, *Biomed. Opt. Express* **2**(5), 1377–1393 (2011). [doi:10.1364/BOE.2.001377](https://doi.org/10.1364/BOE.2.001377)

**Fitting & precision (why LS ≠ MLE)**
- "Precise nanometer localization analysis for individual fluorescent probes," R. E. Thompson, D. R. Larson, W. W. Webb, *Biophys. J.* **82**(5), 2775–2783 (2002). [doi:10.1016/S0006-3495(02)75618-X](https://doi.org/10.1016/S0006-3495(02)75618-X)
- "Optimized localization analysis for single-molecule tracking and super-resolution microscopy," K. I. Mortensen, L. S. Churchman, J. A. Spudich, H. Flyvbjerg, *Nat. Methods* **7**, 377–381 (2010). [doi:10.1038/nmeth.1447](https://doi.org/10.1038/nmeth.1447)
- "Fast, single-molecule localization that achieves theoretically minimum uncertainty," C. S. Smith, N. Joseph, B. Rieger, K. A. Lidke, *Nat. Methods* **7**, 373–375 (2010). [doi:10.1038/nmeth.1449](https://doi.org/10.1038/nmeth.1449)
- MLE implementation ported from **Picasso**'s `picasso/gaussmle.py` — see Picasso reference below.

**Gain/offset estimation (PCFO)**
- "Calibrating photon counts from a single image," R. Heintzmann, P. K. Relich, R. P. J. Nieuwenhuizen, K. A. Lidke, B. Rieger, *arXiv:1611.05654*. [arxiv.org/abs/1611.05654](https://arxiv.org/abs/1611.05654)

**Localization precision (NeNA)**
- "A simple method to estimate the average localization precision of a single-molecule localization microscopy experiment," U. Endesfelder, S. Malkusch, F. Fricke, M. Heilemann, *Histochem. Cell Biol.* **141**, 629–638 (2014). [doi:10.1007/s00418-014-1192-3](https://doi.org/10.1007/s00418-014-1192-3)

**Image resolution (FRC)**
- "Measuring image resolution in optical nanoscopy," R. P. J. Nieuwenhuizen, K. A. Lidke, M. Bates, D. L. Puig, D. Grünwald, S. Stallinga, B. Rieger, *Nat. Methods* **10**, 557–562 (2013). [doi:10.1038/nmeth.2448](https://doi.org/10.1038/nmeth.2448) — also the source for the Render mode section's ([§2](#render)) super-resolution-pixel-size-vs-precision guidance (§5.2 of its Supplementary Information).

**Rendering (Render mode)**
- "Super-resolution microscopy with DNA-PAINT," J. Schnitzbauer, M. T. Strauss, T. Schlichthaerle, F. Schueder, R. Jungmann, *Nat. Protoc.* **12**, 1198–1228 (2017). [doi:10.1038/nprot.2017.024](https://doi.org/10.1038/nprot.2017.024) — Picasso's own default per-localization Gaussian rendering, the model for `precision` mode's splat.
- "Raw Data to Results: A Hands-On Introduction and Overview of Computational Analysis for Single-Molecule Localization Microscopy," K. J. A. Martens, B. Turkowyd, U. Endesfelder, *Front. Bioinform.* **1**, 817254 (2022). [doi:10.3389/fbinf.2021.817254](https://doi.org/10.3389/fbinf.2021.817254) — histogram-vs-Gaussian rendering trade-offs, including the √2 resolution loss `precision` mode's own docs cite.
- "Averaged shifted histograms: effective nonparametric density estimators in several dimensions," D. W. Scott, *Ann. Statist.* **13**(3), 1024–1040 (1985). [projecteuclid.org/euclid.aos/1176349654](https://projecteuclid.org/euclid.aos/1176349654) — the statistical basis for `dither` mode: shift-and-bin converges to a kernel density estimate.
- "Random average shifted histograms," M. Bourel, R. Fraiman, B. Ghattas, *Comput. Stat. Data Anal.* **79**, 149–164 (2014). [doi:10.1016/j.csda.2014.05.004](https://doi.org/10.1016/j.csda.2014.05.004) — the randomized-shift refinement `dither` mode's single seeded jitter per localization is closer in spirit to.

**Temporal median filtering (FTM)**
- Originates with the Nieuwenhuizen et al. paper above; ported from the Hohlbein Lab's own newer implementation, [FTM2](https://github.com/HohlbeinLab/FTM2), used in "Enabling single-molecule localization microscopy in turbid food emulsions," A. Jabermoradi, S. Yang, M. I. Gobes, J. P. M. van Duynhoven, J. Hohlbein, *Phil. Trans. R. Soc. A* **380**(2220), 20200164 (2022). [doi:10.1098/rsta.2020.0164](https://doi.org/10.1098/rsta.2020.0164)

**Drift correction (AIM)**
- "Toward drift-free high-throughput nanoscopy through adaptive intersection maximization," H. Ma, M. Chen, P. Nguyen, Y. Liu, *Sci. Adv.* **10**(21), eadm7765 (2024). [doi:10.1126/sciadv.adm7765](https://doi.org/10.1126/sciadv.adm7765)
- Adapted from **Picasso**'s `picasso/aim.py` (parabolic sub-pixel peak fit replaces the FFT phase refinement; linear interpolation replaces the spline) — see Picasso reference below.

**Single-particle tracking (linking)**
- "Methods of digital video microscopy for colloidal studies," J. C. Crocker, D. G. Grier, *J. Colloid Interface Sci.* **179**(1), 298–310 (1996). [doi:10.1006/jcis.1996.0217](https://doi.org/10.1006/jcis.1996.0217)

**Nuclear pore complex (NPC) simulation**
- "Nuclear pores as versatile reference standards for quantitative superresolution microscopy," J. V. Thevathasan et al., *Nat. Methods* **16**, 1045–1053 (2019). [doi:10.1038/s41592-019-0574-9](https://doi.org/10.1038/s41592-019-0574-9)
- "CIR4MICS: simulating structurally variable nuclear pore complexes for microscopy," R. Wanninger et al., *Bioinformatics* **39**(10), btad587 (2023). [doi:10.1093/bioinformatics/btad587](https://doi.org/10.1093/bioinformatics/btad587)

**COMET drift**
- "Cost-function Optimized Maximal Overlap Drift Estimation for Single Molecule Localization Microscopy," L. Reinkensmeier, S. Aufmkolk, I. Farabella, A. Egner, M. Bates, bioRxiv (2026). [doi:10.64898/2026.03.27.714864](https://doi.org/10.64898/2026.03.27.714864). Reference implementation (MIT): [github.com/gpufit/comet](https://github.com/gpufit/comet); webSMLM's `cometDrift()` is written from the published description, not ported from that code.

**Cell segmentation (H_Watershed)**
- The browser watershed is a 2D port of the [Interactive-H-Watershed source at commit 03dd865](https://github.com/mpicbg-scicomp/Interactive-H-Watershed/tree/03dd86585ecb1bd44a8bd3c96be3f924c15c4e76/src/main/java/de/mpicbg/scf/InteractiveWatershed) (BSD-3-Clause; full copyright notice in `webSMLM.html`'s head comment). The [sptPALM ImageJ macro](https://github.com/HohlbeinLab/sptPALM-Python/blob/452da48a9e4400b75abd11178d74e45bad80ecfc/ImageJ_Fiji_Macros/Macro_CellSegmentation.ijm) is the workflow reference. Pixel comparisons require the same 2D image and settings: the published brightfield/mask pairs match this port at H=45/threshold=0 and H=25/threshold=0, respectively; the macro's current 47/1 defaults do not reproduce those archived masks.

**Cell segmentation by learned models (Segmentation method → Load model)**
- "U-Net: Convolutional networks for biomedical image segmentation," O. Ronneberger, P. Fischer, T. Brox, in *Medical Image Computing and Computer-Assisted Intervention — MICCAI 2015*, Lecture Notes in Computer Science, 234–241 (2015). [doi:10.1007/978-3-319-24574-4_28](https://doi.org/10.1007/978-3-319-24574-4_28) — the encoder–decoder architecture the model graphs express with `conv2d`, `maxpool2d`, `upsample2d` and `concat`.
- "Segmentation of nuclei in histopathology images by deep regression of the distance map," P. Naylor, M. Laé, F. Reyal, T. Walter, *IEEE Trans. Med. Imaging* **38**(2), 448–459 (2019). [doi:10.1109/TMI.2018.2865709](https://doi.org/10.1109/TMI.2018.2865709) — a distance map as the regression target for separating touching objects, which the `distance-watershed` post-processing seeds from.
- "Synthetic micrographs of bacteria (SyMBac) allows accurate segmentation of bacterial cells using deep neural networks," G. Hardo, M. Noka, S. Bakshi, *BMC Biol.* **20**, 263 (2022). [doi:10.1186/s12915-022-01453-6](https://doi.org/10.1186/s12915-022-01453-6) — training on synthetic micrographs only; the approach the training data of `tools/segmodel` follows (its code is not used).
- "BCM3D 2.0: accurate segmentation of single bacterial cells in dense biofilms using computationally generated intermediate image representations," J. Zhang, Y. Wang, E. D. Donarski, T. T. Toma, M. T. Miles, S. T. Acton, A. Gahlmann, *npj Biofilms Microbiomes* **8**, 99 (2022). [doi:10.1038/s41522-022-00362-4](https://doi.org/10.1038/s41522-022-00362-4) — simulation-trained segmentation with a per-cell normalised distance target and a seeded watershed.
- **inSiliScope** ([github.com/kjamartens/insiliscope](https://github.com/kjamartens/insiliscope)) — the simulation engine whose brightfield optics render the training images.
- "Omnipose: a high-precision morphology-independent solution for bacterial cell segmentation," K. J. Cutler, C. Stringer, T. W. Lo, L. Rappez, N. Stroustrup, S. B. Peterson, P. A. Wiggins, J. D. Mougous, *Nat. Methods* **19**, 1438–1448 (2022). [doi:10.1038/s41592-022-01639-4](https://doi.org/10.1038/s41592-022-01639-4) — the comparator the models are measured against; not used by webSMLM.
- "SC-MAPS: image-based deep learning for bacterial identification and antibiotic-susceptibility testing," A. Tiwari, P. Turner, C. Feehily, S. Chatzimichail, N. Stoesser, C. Nellåker, A. N. Kapanidis, medRxiv preprint (2026). [doi:10.64898/2026.10.23.26366325](https://doi.org/10.64898/2026.10.23.26366325) — the idea of flagging images by a nearest-neighbour distance between pooled network features and a reference set, which the out-of-range warning follows.

**Picasso** (reference implementation for the ported MLE and AIM drift code above, [github.com/jungmannlab/picasso](https://github.com/jungmannlab/picasso))
- "Super-resolution microscopy with DNA-PAINT," J. Schnitzbauer, M. T. Strauss, T. Schlichthaerle, F. Schueder, R. Jungmann, *Nat. Protoc.* **12**, 1198–1228 (2017). [doi:10.1038/nprot.2017.024](https://doi.org/10.1038/nprot.2017.024)

**Overview**
- "Single-molecule localization microscopy," M. Lelek et al., *Nat. Rev. Methods Primers* **1**, 39 (2021). [doi:10.1038/s43586-021-00038-x](https://doi.org/10.1038/s43586-021-00038-x)

**Acknowledgements**
- Aun Al Atiat contributed the Read the Docs build ([PR #6](https://github.com/HohlbeinLab/webSMLM/pull/6)), the cross-browser fallbacks and the PCFO GPU readback check ([PR #14](https://github.com/HohlbeinLab/webSMLM/pull/14)), the WebGPU limits documentation ([PR #15](https://github.com/HohlbeinLab/webSMLM/pull/15)), the interactive watershed segmentation ([PR #12](https://github.com/HohlbeinLab/webSMLM/pull/12)) and the test dashboard ([PR #11](https://github.com/HohlbeinLab/webSMLM/pull/11)), both in v0.13.4, and learned cell segmentation with live masks, its training kit and the simulated-microscope harness ([PR #18](https://github.com/HohlbeinLab/webSMLM/pull/18), v0.13.7), and drag-and-drop loading ([PR #19](https://github.com/HohlbeinLab/webSMLM/pull/19), v0.13.7), and the segmentation CPU-fallback warning, busy panel and bundled-model Download button ([PR #20](https://github.com/HohlbeinLab/webSMLM/pull/20), v0.13.8).
- Jelmer Cnossen contributed DME drift correction, ported from [qnano/drift-estimation](https://github.com/qnano/drift-estimation) with its learned temporal prior ([PR #16](https://github.com/HohlbeinLab/webSMLM/pull/16)), and the point-cloud reconstruction display, **Render as** = Point cloud ([PR #17](https://github.com/HohlbeinLab/webSMLM/pull/17)), both in v0.13.6.
- Florian Rost fixed live streaming restarting itself after Stop (v0.13.3).
- We thank the following people for providing directly or indirectly experimental data for testing purposes: Christophe Leterrier, Kristin Grußmayer, Jonathan Jeffet (Ebenstein lab), Roman Tsukanov (Enderlein lab), Jonas Ries, Michael Schlierf, Lorenzo Olivi, Sabina Caneva, Jarno Mäkelä, Ben Tumulero, Andrey Aristov (Zimmer lab),...

---

## 10 · Changelog

Per-release history — new features, fixes and notable implementation
detail for every shipped version — lives in
[`CHANGELOG.md`](https://github.com/HohlbeinLab/webSMLM/blob/main/CHANGELOG.md)
on GitHub, not duplicated here. This manual describes current behaviour
only; check the changelog for what changed and when.
