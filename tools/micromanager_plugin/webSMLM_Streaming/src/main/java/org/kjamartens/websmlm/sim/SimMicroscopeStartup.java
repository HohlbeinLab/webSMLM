package org.kjamartens.websmlm.sim;

import java.awt.Rectangle;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.List;
import java.util.Properties;
import java.util.function.Consumer;

import mmcorej.CMMCore;

import org.kjamartens.websmlm.streaming.StreamingController;
import org.micromanager.PropertyMaps;
import org.micromanager.Studio;
import org.micromanager.data.DataManager;

/**
 * What Micro-Manager's start-up script calls so the simulated microscope needs no click: {@code SimMicroscopeStartup.run(mm, root)}.
 * It reads root/chain.properties (written by the test harness), then
 * (1) starts the webSMLM streaming server (the same one Plugins > webSMLM Streaming > Start starts),
 * (2) puts the simulated-microscope processor into the application pipeline and enables it for Live and Snap,
 * (3) switches Live mode on, and
 * (4) starts a background thread that carries out commands the harness appends to root/commands.txt (the calls a person makes in
 *     Micro-Manager's own windows: stage, focus, exposure, binning, ROI, presets, Live, Snap) and keeps root/state.txt current.
 * Micro-Manager is never closed from here. Running it twice does nothing the second time.
 */
public final class SimMicroscopeStartup {
    private static boolean started = false;
    private static StreamingController controller = null;

    private SimMicroscopeStartup() {
    }

    public static synchronized void run(final Studio studio, String rootPath) {
        if (started) {
            studio.logs().logMessage("webSMLM simulated microscope: already started");
            return;
        }
        started = true;
        final File root = new File(rootPath);
        try {
            Properties p = new Properties();
            File cfg = new File(root, "chain.properties");
            if (cfg.exists()) {
                try (FileInputStream in = new FileInputStream(cfg)) {
                    p.load(in);
                }
            }
            SimMicroscopePlugin.serverUrl = p.getProperty("simUrl", SimMicroscopePlugin.serverUrl);
            SimMicroscopePlugin.lampDevice = p.getProperty("lampDevice", SimMicroscopePlugin.lampDevice);
            SimMicroscopePlugin.lampProperty = p.getProperty("lampProperty", SimMicroscopePlugin.lampProperty);
            final Consumer<String> log = new Consumer<String>() {
                @Override
                public void accept(String s) {
                    studio.logs().logMessage("webSMLM simulated microscope: " + s);
                }
            };
            log.accept("starting from " + root + ", render server " + SimMicroscopePlugin.serverUrl);

            if (Boolean.parseBoolean(p.getProperty("serve", "true"))) {
                controller = new StreamingController(studio, log);
                controller.start(p.getProperty("host", "localhost"), Integer.parseInt(p.getProperty("port", "8765")),
                        Integer.parseInt(p.getProperty("batch", "1")), new Consumer<Integer>() {
                            @Override
                            public void accept(Integer n) {
                                log.accept(n + " webSMLM client(s) connected");
                            }
                        }, new Consumer<String>() {
                            @Override
                            public void accept(String s) {
                            }
                        });
            }

            DataManager dm = studio.data();
            SimMicroscopePlugin plugin = new SimMicroscopePlugin();
            plugin.setContext(studio);
            dm.addConfiguredProcessor(plugin.createConfigurator(PropertyMaps.emptyPropertyMap()), plugin);
            int idx = dm.getApplicationPipelineConfigurators(false).size() - 1;
            dm.setApplicationPipelineStepEnabled(idx, true);
            dm.setLivePipelineStepEnabled(idx, true);
            dm.notifyPipelineChanged();
            log.accept("the simulated microscope is step " + idx + " of the pipeline, enabled for Live and Snap");

            if (Boolean.parseBoolean(p.getProperty("autoLive", "true"))) {
                studio.live().setLiveModeOn(true);
            }
            Thread t = new Thread(new Executor(studio, root, log), "webSMLM-simulated-microscope");
            t.setDaemon(true);
            t.start();
        } catch (Exception e) {
            started = false;
            studio.logs().logError(e, "webSMLM simulated microscope: start-up failed");
            writeState(root, "startup_error=" + String.valueOf(e).replace('\n', ' ') + "\nend=1\n");
        }
    }

    private static void writeState(File root, String text) {
        try (FileOutputStream out = new FileOutputStream(new File(root, "state.txt"))) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            // the harness reads the next one
        }
    }

    /** Carries out commands.txt lines "id command args..." once each, in order, and answers in commands.ack. */
    private static final class Executor implements Runnable {
        private final Studio studio;
        private final File root;
        private final Consumer<String> log;
        private int lastId = 0;
        private long lastState = 0;

        Executor(Studio studio, File root, Consumer<String> log) {
            this.studio = studio;
            this.root = root;
            this.log = log;
        }

        @Override
        public void run() {
            while (true) {
                try {
                    runCommands();
                    long now = System.currentTimeMillis();
                    if (now - lastState > 500) {
                        lastState = now;
                        publishState();
                    }
                    Thread.sleep(50);
                } catch (InterruptedException e) {
                    return;
                } catch (Exception e) {
                    log.accept("the command loop: " + e);
                }
            }
        }

        private void runCommands() throws IOException {
            File f = new File(root, "commands.txt");
            if (!f.exists()) {
                return;
            }
            List<String> lines = Files.readAllLines(f.toPath(), StandardCharsets.UTF_8);
            for (String line : lines) {
                // "id TAB command TAB argument TAB argument ..." (tabs, because device and preset names have spaces)
                String[] w = line.trim().split("\t");
                if (w.length < 2) {
                    continue;
                }
                int id;
                try {
                    id = Integer.parseInt(w[0]);
                } catch (NumberFormatException e) {
                    continue;
                }
                if (id <= lastId) {
                    continue;
                }
                lastId = id;
                String reply;
                try {
                    execute(w[1], java.util.Arrays.copyOfRange(w, 2, w.length));
                    reply = id + " ok\n";
                } catch (Exception e) {
                    reply = id + " error " + String.valueOf(e).replace('\n', ' ') + "\n";
                    log.accept("command " + line.trim() + " failed: " + e);
                }
                try (FileWriter ack = new FileWriter(new File(root, "commands.ack"), true)) {
                    ack.write(reply);
                }
            }
        }

        /** The calls a person makes in Micro-Manager's windows. Camera changes stop Live around them, as the main window does. */
        private void execute(String cmd, String[] a) throws Exception {
            CMMCore core = studio.core();
            boolean cameraChange = cmd.equals("exposure") || cmd.equals("binning") || cmd.equals("roi")
                    || (cmd.equals("property") && a.length > 0 && a[0].equals(core.getCameraDevice()));
            boolean wasLive = studio.live().getIsLiveModeOn();
            if (cameraChange && wasLive) {
                studio.live().setLiveModeOn(false);
            }
            try {
                switch (cmd) {
                    case "xy":
                        core.setXYPosition(Double.parseDouble(a[0]), Double.parseDouble(a[1]));
                        core.waitForDevice(core.getXYStageDevice());
                        break;
                    case "z":
                        core.setPosition(Double.parseDouble(a[0]));
                        core.waitForDevice(core.getFocusDevice());
                        break;
                    case "exposure":
                        core.setExposure(Double.parseDouble(a[0]));
                        break;
                    case "binning":
                        core.setProperty(core.getCameraDevice(), "Binning", a[0]);
                        break;
                    case "roi":
                        if (a.length > 0 && a[0].equals("reset")) {
                            core.clearROI();
                        } else {
                            core.setROI(Integer.parseInt(a[0]), Integer.parseInt(a[1]), Integer.parseInt(a[2]), Integer.parseInt(a[3]));
                        }
                        break;
                    case "property":
                        core.setProperty(a[0], a[1], a[2]);
                        break;
                    case "config":
                        core.setConfig(a[0], a[1]);
                        break;
                    case "live":
                        studio.live().setLiveModeOn(a[0].equals("on"));
                        wasLive = a[0].equals("on");
                        break;
                    case "snap":
                        studio.live().snap(true);
                        break;
                    default:
                        throw new IllegalArgumentException("unknown command " + cmd);
                }
            } finally {
                if (cameraChange && wasLive) {
                    studio.live().setLiveModeOn(true);
                }
            }
        }

        private void publishState() {
            StringBuilder s = new StringBuilder();
            s.append("alive=").append(System.currentTimeMillis()).append('\n');
            try {
                CMMCore core = studio.core();
                String cam = core.getCameraDevice();
                Rectangle roi = core.getROI();
                s.append("x=").append(core.getXPosition()).append("\ny=").append(core.getYPosition()).append("\nz=").append(core.getPosition()).append('\n');
                s.append("exposureMs=").append(core.getExposure()).append('\n');
                s.append("binning=").append(core.getProperty(cam, "Binning")).append('\n');
                s.append("roi=").append(roi.x).append(' ').append(roi.y).append(' ').append(roi.width).append(' ').append(roi.height).append('\n');
                s.append("live=").append(studio.live().getIsLiveModeOn()).append('\n');
                s.append("clients=").append(controller == null ? -1 : controller.getClientCount()).append('\n');
            } catch (Exception e) {
                s.append("device_error=").append(String.valueOf(e).replace('\n', ' ')).append('\n');
            }
            s.append("processed=").append(SimMicroscopePlugin.PROCESSED.get()).append("\npassedThrough=").append(SimMicroscopePlugin.PASSED_THROUGH.get())
                    .append("\nlastError=").append(SimMicroscopePlugin.lastError.replace('\n', ' ')).append("\nend=1\n");
            writeState(root, s.toString());
        }
    }
}
