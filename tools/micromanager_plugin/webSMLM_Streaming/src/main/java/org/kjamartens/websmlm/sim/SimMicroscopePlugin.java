package org.kjamartens.websmlm.sim;

import java.awt.Rectangle;
import java.util.concurrent.atomic.AtomicLong;

import mmcorej.CMMCore;

import org.micromanager.PropertyMap;
import org.micromanager.PropertyMaps;
import org.micromanager.Studio;
import org.micromanager.data.Image;
import org.micromanager.data.Processor;
import org.micromanager.data.ProcessorConfigurator;
import org.micromanager.data.ProcessorContext;
import org.micromanager.data.ProcessorFactory;
import org.micromanager.data.ProcessorPlugin;
import org.scijava.plugin.Plugin;
import org.scijava.plugin.SciJavaPlugin;

/**
 * A data processor for Micro-Manager's Live and Snap pipeline that replaces each camera frame with the one the simulated
 * microscope (tests/lib/sim-microscope.mjs in the webSMLM repository, running in the test harness) renders for the state of the
 * devices at that moment: XY stage, focus drive, exposure, gain, binning, ROI and the lamp. The camera's own picture is thrown
 * away; if the render server does not answer, the camera's frame goes through unchanged (and is counted).
 * {@link SimMicroscopeStartup} switches it on without a click; it also shows up in Tools > Data Processing Pipeline.
 */
@Plugin(type = ProcessorPlugin.class)
public class SimMicroscopePlugin implements ProcessorPlugin, SciJavaPlugin {
    public static final String NAME = "webSMLM simulated microscope";

    /** Counters the start-up's state file reports. */
    static final AtomicLong PROCESSED = new AtomicLong();
    static final AtomicLong PASSED_THROUGH = new AtomicLong();
    static volatile String lastError = "";
    static volatile String serverUrl = "http://127.0.0.1:8766";
    /** Device that holds the lamp level (a State device whose position is the intensity step) and its property; none if absent. */
    static volatile String lampDevice = "LED";
    static volatile String lampProperty = "State";

    private Studio studio_;

    @Override
    public void setContext(Studio studio) {
        studio_ = studio;
    }

    @Override
    public ProcessorConfigurator createConfigurator(PropertyMap settings) {
        return new Configurator();
    }

    @Override
    public ProcessorFactory createFactory(PropertyMap settings) {
        final Studio studio = studio_;
        return new ProcessorFactory() {
            @Override
            public Processor createProcessor() {
                return new SimProcessor(studio);
            }
        };
    }

    @Override
    public String getName() {
        return NAME;
    }

    @Override
    public String getHelpText() {
        return "Replaces every Live and Snap frame with the simulated microscope's picture for the stage, focus, exposure, gain, binning, ROI and lamp.";
    }

    @Override
    public String getVersion() {
        return "0.1.0";
    }

    @Override
    public String getCopyright() {
        return "K.J.A. Martens, 2026";
    }

    /** Nothing to configure: the microscope's settings are the devices'. */
    static final class Configurator implements ProcessorConfigurator {
        @Override
        public void showGUI() {
        }

        @Override
        public void cleanup() {
        }

        @Override
        public PropertyMap getSettings() {
            return PropertyMaps.emptyPropertyMap();
        }
    }

    static final class SimProcessor implements Processor {
        private final Studio studio;
        private volatile long lastLogMs = 0;

        SimProcessor(Studio studio) {
            this.studio = studio;
        }

        @Override
        public org.micromanager.data.SummaryMetadata processSummaryMetadata(org.micromanager.data.SummaryMetadata summary) {
            return summary;
        }

        @Override
        public void processImage(Image image, ProcessorContext context) {
            try {
                CMMCore core = studio.core();
                String cam = core.getCameraDevice();
                Rectangle roi = core.getROI();
                String q = "x=" + core.getXPosition() + "&y=" + core.getYPosition() + "&z=" + core.getPosition()
                        + "&exp=" + core.getExposure() + "&gain=" + number(core, cam, "Gain", 0) + "&bin=" + (int) number(core, cam, "Binning", 1)
                        + "&rx=" + roi.x + "&ry=" + roi.y + "&rw=" + roi.width + "&rh=" + roi.height
                        + "&w=" + image.getWidth() + "&h=" + image.getHeight()
                        + "&lamp=" + (int) number(core, lampDevice, lampProperty, -1);
                SimMicroscopeClient.Frame f = SimMicroscopeClient.fetch(serverUrl, q, 500, 5000);
                Image out = studio.data().createImage(f.pixels, f.width, f.height, 2, 1, image.getCoords(), image.getMetadata());
                PROCESSED.incrementAndGet();
                context.outputImage(out);
            } catch (Exception e) {
                PASSED_THROUGH.incrementAndGet();
                lastError = e.toString();
                long now = System.currentTimeMillis();
                if (now - lastLogMs > 10000) {
                    lastLogMs = now;
                    studio.logs().logMessage("webSMLM simulated microscope: the render server did not answer, the camera frame goes through (" + e + ")");
                }
                context.outputImage(image);
            }
        }

        @Override
        public void cleanup(ProcessorContext context) {
        }

        /** A numeric device property, or the fallback when the device or property is absent or not a number. */
        private static double number(CMMCore core, String device, String property, double fallback) {
            try {
                if (device == null || device.isEmpty() || !core.hasProperty(device, property)) {
                    return fallback;
                }
                return Double.parseDouble(core.getProperty(device, property));
            } catch (Exception e) {
                return fallback;
            }
        }
    }
}
