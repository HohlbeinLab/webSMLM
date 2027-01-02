# webSMLM_Streaming — Micro-Manager plugin

A Micro-Manager 2.0 Java plugin that streams live camera frames (Snap, Live, MDA, or Album —
whatever Micro-Manager is currently acquiring) to a [webSMLM](../../webSMLM.html) browser tab over
WebSocket, so localizations render in real time as frames come off the camera. It's the "real
acquisition source" counterpart to [`tools/test_livestream_demo.py`](../../tools/test_livestream_demo.py),
which is a synthetic Python stand-in for testing the same wire protocol without a microscope.

**Streaming tests.** Earlier builds were tested against MM 2.0.3. The
TIFF chunk format was independently verified byte-correct via `tifffile`. User-tested against
a live MM session: **Live, Snap, and MDA all confirmed working** (Snap/MDA were initially broken,
then fixed — see *Corrections* below). **Album was confirmed broken** on that same test round and
has now been fixed too (see *Corrections* below) — re-test Album specifically in a live session is
the next step, see *Known limitations*.

## What it does

1. Adds a **webSMLM Streaming** entry to Micro-Manager's *Plugins* menu.
2. Opens a small settings window: **Host** (default `localhost`), **Port** (default `8765`),
   **Frames per chunk** (default `1`), and a **Start/Stop** button. Settings persist across MM
   restarts via MM's own per-user profile.
3. On **Start**, it opens a WebSocket server on `host:port` and starts watching for new frames:
   every currently-open display window's datastore, polled and refreshed twice a second, which
   covers Live, Snap, and MDA alike (see *Corrections* below for why this is polled rather than
   event-driven), **plus** the Album feature's own datastore, polled the same way but separately
   (Album doesn't go through a display window's own DataProvider the way Live/Snap/MDA do — see
   *Corrections* below). Frames are batched into groups of *Frames per chunk*; each full batch is
   encoded as an ImageJ-style TIFF and broadcast as one WebSocket binary message to each streaming
   client.
4. In webSMLM, open the **Live streaming** panel, set the WebSocket URL to `ws://<host>:<port>`
   (e.g. the default `ws://localhost:8765`), and click **Connect** — chunks start rendering as
   soon as MM produces frames.
5. **Stop** sends `{"cmd":"stop"}` to each streaming client, ends any ChatGPT session
   and shuts the server down.

## Optional ChatGPT plan access in 0.4.2

Open Micro-Manager on this computer, choose **Plugins → webSMLM Streaming**
and press **Start**. In webSMLM choose **Model settings → ChatGPT plan →
Connect**. The camera and live stream can stay off. Check the numbers
match in both windows before approving in Micro-Manager. The plugin opens
OpenAI in the default browser. Authorize an eligible account, then choose
a model in webSMLM. Messages use your ChatGPT plan.
Keep **Review local Synapse requests** off if you only want chat.

The browser uses `/synapse/chatgpt` on the local WebSocket server. The first
connection uses the **Live streaming → WebSocket URL** unless you enter a
different local address in **Change WebSocket URL**. After sign-in the browser
remembers the address. It only reconnects when you select **Connect**.
The plugin accepts loopback connections from a trusted local
file, a loopback web page or `https://hohlbeinlab.github.io`. Confirm the
request yourself since a file origin alone cannot identify your page.
This dedicated socket receives no TIFF broadcasts or device commands.

With **Share current analysis** and **Include current images** enabled by
default, model requests can send current settings, measurements, filtered
diagnostics and image snapshots to OpenAI. Automation can send tool results
in follow-up requests. Turn off **Include current images** for a text-only
model. The 0.4.0 plugin supports text only. From 0.4.1 the bridge advertises
`images: true` and accepts up to six inline PNGs in the current user message
(6 MiB combined data URLs, 4096 pixels per side). Previous turns carry
text only. WebSMLM sends no continuous camera feed to the model.

The bridge accepts up to twelve prior exchanges plus the instructions
and current question, with 256 Ki characters of text across all messages.
The 0.4.2 hello advertises `stream: true`. With `stream: true` in the
chat request body, the bridge forwards visible answer text as
`{id, delta}` packets as it arrives. When OpenAI reports a reasoning
item, the bridge can send `{id, phase: "thinking"}`. With low, medium,
high or xhigh effort it requests an automatic public summary unless
the account catalog reports that summaries are unsupported. Only public
[reasoning summary deltas](https://developers.openai.com/api/reference/resources/responses/streaming-events#response-reasoning_summary_text-delta)
can produce `{id, summary}`. Private reasoning and provider metadata
stay out of these packets. Treat all progress as display-only. The sole
`{id, result}` follows successful completion and contains the full answer.
Cancelling discards the partial response. A failed or truncated response
produces an error. Clients that omit `stream` receive only the final reply.

The plugin temporarily listens on `127.0.0.1` for
[OpenAI’s HTTP callback](https://developers.openai.com/siwc/token-sharing-open-source/sign-in).
It keeps registration metadata in Java Preferences and tokens in memory
only. Closing the socket ends the session. **Sign out** also requests
revocation. No Node.js or additional helper is needed.

Use `ChatGptBridgeTest`, `ChatGptAuthTest` and `ChatGptApiTest` to exercise
the connection with simulated services.

## Wire protocol

Identical to what `tools/test_livestream_demo.py` implements and `webSMLM.html`'s
`liveStreamWsConnect()`/`liveStreamPushChunkFile()` consume:

- The plugin is always the WebSocket **server**; webSMLM's browser tab is always the **client**.
- One chunk of frames = one WebSocket **binary** message, whose payload is the raw bytes of an
  ImageJ-style TIFF (produced here via `ij.io.FileSaver#saveAsTiff`, matching
  `tifffile.imwrite(..., imagej=True)` on the Python side — both a 1-frame and an N-frame chunk
  carry the same `ImageJ=1.xx` description tag `loadTiffFile()`'s fast path looks for). No length
  prefix, no wrapper — the WebSocket message boundary *is* the chunk boundary.
- No width/height/dtype/frame-count metadata is sent separately — the client decodes all of that
  from the TIFF bytes themselves.
- Ending a session without closing the socket: one WebSocket **text** message,
  `{"cmd":"stop"}`.
- The browser acknowledges chunks with `ack` and the final count with `stopAck`.
  These report received frames and do not implement backpressure.

### Synapse microscope controls

Install a local build of this version to use Synapse. Use a trusted
local page, keep the listener on localhost and enable **Review local
Synapse requests** before **Start**. Stop resets the option. Select
**Read microscope** in the assistant. The current configuration supplies
the device roles, property metadata, calibration and preset names.
See the [assistant guide](../../../docs/DOCUMENTATION.md#assistant) for
commands, scan behavior and interpretation.

Each request requires **Allow once** inside Micro-Manager. Verify stage
clearance, axis directions, calibration and illumination before allowing
a change. Live or a fresh snap can activate a shutter. The driver might
report neither a limit nor Z direction. A stopped request cannot undo
motion. Check the instrument after an interruption. Only one request
can be pending at a time. Both a loopback listener and loopback peer are
required. A local or file-style Origin is an extra filter. It cannot
establish the identity of the requesting page.

The text protocol uses `control <id> <operation> <argument>` and
`cancel <id>`. The ID is 24 lowercase hex characters. The result is
`result <id> <status>`. Existing on/off requests take zero distance.
Left/right/up/down take a positive XY step of 0.001–10 µm. Left means
negative X and up means positive Y. Replies include on, off, measured
`delta <dx> <dy>`, disabled, busy, refused or unconfirmed.

Synapse adds info, inspect, z, zoom, snap, exposure, camera, preset,
focus, tune and optimize. Requests with no argument use 0. Configuration
requests name a group or camera setting and value separated by =.
Successful replies start with `ok` and failures with `error`. For an image
the requesting socket also receives
`sample <id> <width> <height> <z-or-dash> <ms> <sharpness> <P99.9> <base64>`.
The payload is grayscale at the camera's full-scale range, reduced to
eight bits and at most 240 pixels on the long side. These previews are
separate from the broadcast TIFF stream. They never enter the loaded
dataset. There is no automatic retry or arbitrary device command.

The standalone `OperatorControlTest` and `SynapseTest` exercises use fake
devices. The MMCore DemoCamera adapter was also used for local integration
checks with simulated approval and a Snap/Live test adapter. Physical
control requires separate bench verification.

Currently only 8-bit and 16-bit grayscale cameras are supported (`Image.getBytesPerPixel()` of 1
or 2) — RGB/32-bit frames are rejected with a logged error rather than silently mis-encoded.

## Download

Choose **Model settings → ChatGPT plan → Download plugin (.jar)**.
The standalone HTML includes the same [0.4.2 JAR](dist/webSMLM_Streaming.jar)
as this folder. Close Micro-Manager before copying the file into `mmplugins/`.
Replace any older version. The browser's **Install in folder** action can
verify, back up and replace the file if the installation is writable.
Windows Program Files and macOS Applications may require a manual copy.
Reopen Micro-Manager and select **Plugins → webSMLM Streaming → Start**.

## Building

Use a local Micro-Manager 2.0 installation with `MMJ_.jar`, `MMCoreJ.jar`,
`ij.jar`, `scijava-common-*.jar` and `gson-*.jar`, a JDK (11+) and Maven 3.6+.

```sh
mvn package -Dmm.install.dir="C:\path\to\your\Micro-Manager-install"
```

The defaults are `C:\Program Files\Micro-Manager-2.0`, SciJava 2.83.3 and
Gson 2.2.4. Match the JAR names in `plugins/Micro-Manager/` with
`-Dscijava.version=2.77.0` or `-Dgson.version=2.2.4` as appropriate.
The output `target/webSMLM_Streaming.jar` includes Java-WebSocket. The plugin
uses the Micro-Manager installation’s copies of ImageJ, SciJava, Gson,
Guava and slf4j-api.

## Installing

The easy way: **Set up** (the dashboard's Diagnostics tab, or `npm --prefix tools run setup:mm -- apply`) copies the jar into
`mmplugins/` for you after you accept, using the package verified against `tools/setup-manifest.json`, and
`npm --prefix tools run live:microscope:uninstall` takes it back; see `tests/README.md`. By hand:
Copy `target/webSMLM_Streaming.jar` into your Micro-Manager installation's `mmplugins/` folder
(create it next to `plugins/` if it doesn't already exist) and restart Micro-Manager. The plugin
should then appear under *Plugins → webSMLM Streaming*.

## What was verified, and how

Every non-trivial Micro-Manager/ImageJ API call this plugin makes was checked with `javap`
against the real jars from a working MM 2.0.3 install before/after writing the code (not guessed
blind) — `org.micromanager.MenuPlugin`/`MMPlugin`, `Studio`, `UserProfile` +
`propertymap.MutablePropertyMapView` (the actual settings-persistence API — see *Corrections*
below), `Application#getMainWindow()`, `data.Image`, `data.DataProvider`/`Datastore`,
`data.DataProviderHasNewImageEvent`, `acquisition.AcquisitionStartedEvent`/`AcquisitionEndedEvent`,
`events.LiveModeEvent`, and `org.scijava.plugin.Plugin`/`SciJavaPlugin`. The whole plugin compiles
and packages cleanly against them (`mvn clean package`).

The TIFF-chunk encoding path was further checked independently of Micro-Manager entirely: a
standalone Java program built the same `ImageStack`→`ImagePlus`→`FileSaver` pipeline
`ImageJTiffChunkEncoder.encode` uses, for both a 1-frame and a 3-frame batch, and
the resulting bytes were decoded with Python's `tifffile` (the same library
`tools/test_livestream_demo.py` uses) — `is_imagej: True`, byte-exact pixel data, and correct
`(frames, height, width)` shape/dtype in both cases.

### Corrections made during verification (things that were wrong on the first pass)

- **Settings persistence**: `UserProfile.getSettings(Class)` returns a live, directly-mutable
  `org.micromanager.propertymap.MutablePropertyMapView` (`getString`/`putString`/`getInteger`/
  `putInteger`, writes take effect immediately) — there is no `PropertyMap settings; ...;
  profile.setSettings(cls, settings)` round trip as originally written; `StreamingConfigDialog`
  now reads/writes the mutable view directly.
- **Frame-arrival events**: Micro-Manager 2.0 has no single global "new image" event. Each
  `DataProvider` (a Live/Snap display's datastore, or an MDA run's `Datastore`) posts
  `DataProviderHasNewImageEvent` on **its own** event bus (`DataProvider#registerForEvents`), not
  on `Studio.events()`. The first version of `StreamingController` tried to track this via the
  global events that *announce* a new DataProvider (`LiveModeEvent`,
  `AcquisitionStartedEvent`/`AcquisitionEndedEvent`, both confirmed via bytecode inspection to be
  posted on `Studio.events()` by MM's real acquisition engine) — **user-tested and confirmed
  broken for Snap and MDA**. Root cause for Snap: MM lazily creates the Live/Snap display's
  datastore on the *first* Snap or Live-on of a session; `LiveModeEvent` only fires for a Live
  toggle, never for a plain Snap, so a plugin that was started before the user's first Snap never
  got a chance to register on it. MDA's root cause wasn't fully isolated (the events *are* posted
  correctly per bytecode), but rather than keep chasing individual event edge cases,
  `StreamingController` now uses one simpler, uniformly correct mechanism instead: poll
  `Studio.displays().getAllDataViewers()` every 500 ms (plus once synchronously on Start), and
  register/unregister on each viewer's `DataProvider` as the list changes. This list is backed by
  `DisplayManager#createDisplay`'s own `addViewer()` call (confirmed via bytecode) — every one of
  Live/Snap's and an MDA run's own display-creation paths goes through `createDisplay()`, so this
  one mechanism covers all three without needing to special-case any of them.
- **TIFF encoding**: `ij.io.FileSaver#saveAsTiffStack` refuses a single-slice `ImageStack`
  ("This is not a stack", returns `false`) — which is the *default* case here, since "Frames per
  chunk" defaults to `1`. Switched to the generic `FileSaver#saveAsTiff`, confirmed (via the
  `tifffile` check above) to write a correctly ImageJ-tagged TIFF for both a 1-slice and an
  N-slice stack.
- **Album**: after Live/Snap/MDA were all confirmed working in a live session, Album was
  user-confirmed **not** streaming. Root cause, confirmed via `javap` against the real MM 2.0.3
  jars: `Studio.album()` returns an `org.micromanager.Album`, backed by its own
  `org.micromanager.data.Datastore` — a completely separate object from anything
  `Studio.displays().getAllDataViewers()` surfaces, regardless of whether an Album window happens
  to be open. `pollDataProviders()` only ever walked the display-viewer list, so Album's datastore
  was never registered on at all. Fixed by polling `studio.album().getDatastore()` as a second,
  independent step every tick (`Datastore extends DataProvider`, so it registers on it exactly the
  same way as any display's own provider — no separate event-handling path needed).

## Known limitations

- **Album fix not yet re-verified in a live session.** Live, Snap, and MDA are all user-confirmed
  working. Album was user-confirmed broken (see *Corrections* above) and has been fixed by
  additionally polling `studio.album().getDatastore()`, verified so far only by a `javap`-confirmed
  API shape and a clean `mvn`/manual javac rebuild — not yet re-tested by actually clicking Album
  in a live MM session. Do that next: build, drop the jar into `mmplugins/`, launch MM, open
  *Plugins → webSMLM Streaming*, click Start, then press Album a few times, confirming chunks
  arrive and render in webSMLM's **Live streaming** panel.
- The display-polling mechanism (Live/Snap/MDA, not Album — Album's datastore is polled directly
  regardless of whether it has a window open, see *Corrections* above) only sees a datastore once
  MM has shown a display window for it, which is the default for Snap/Live/MDA but can be turned
  off (e.g. an MDA run with "Show" unchecked, or an entirely scripted/headless acquisition) — such
  a datastore currently won't be picked up. Not expected to matter for normal interactive use;
  worth knowing if a future report says "still not streaming" for a specifically headless
  acquisition.
- New frames can take up to ~500 ms (the poll interval) to start streaming after a *brand new*
  display window is created (the very first Snap or Live-on of a session, or the first frame of a
  fresh MDA run) — after that, the same display's `DataProvider` is already registered and every
  subsequent frame streams immediately. Lower `POLL_INTERVAL_MS` in `StreamingController` if this
  lag turns out to matter in practice.
- Only 8-bit and 16-bit grayscale cameras are supported (see *Wire protocol* above).
- Each chunk is round-tripped through a short-lived temp file (`FileSaver` writes to a path, not
  a stream) rather than encoded fully in memory — simple and known-correct, but adds one small
  local-disk write+read per chunk; revisit if chunk-rate profiling ever shows this as a
  bottleneck.
