package org.kjamartens.websmlm.sim;

import java.io.DataInputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * The simulated microscope's side of the wire, with no Micro-Manager classes so a plain Java program can test it:
 * one GET to the render server of the test harness (tests/lib/sim-microscope.mjs) with the microscope's state in the
 * query string, answered with raw little-endian 16-bit pixels and the image size in the X-Width / X-Height headers.
 */
public final class SimMicroscopeClient {
    /** The answer: image size and its pixels (the 16-bit counts as signed shorts, as Micro-Manager holds them). */
    public static final class Frame {
        public final int width;
        public final int height;
        public final short[] pixels;

        Frame(int width, int height, short[] pixels) {
            this.width = width;
            this.height = height;
            this.pixels = pixels;
        }
    }

    private SimMicroscopeClient() {
    }

    /** base: "http://127.0.0.1:8766"; query: "x=1.5&y=0&z=0&..." (already URL-safe: numbers and names only). */
    public static Frame fetch(String base, String query, int connectMs, int readMs) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/frame?" + query).openConnection();
        c.setConnectTimeout(connectMs);
        c.setReadTimeout(readMs);
        try {
            int code = c.getResponseCode();
            if (code != 200) {
                throw new IOException("the microscope server answered HTTP " + code);
            }
            int w = Integer.parseInt(c.getHeaderField("X-Width"));
            int h = Integer.parseInt(c.getHeaderField("X-Height"));
            byte[] raw = new byte[w * h * 2];
            try (DataInputStream in = new DataInputStream(c.getInputStream())) {
                in.readFully(raw);
            }
            short[] px = new short[w * h];
            ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(px);
            return new Frame(w, h, px);
        } finally {
            c.disconnect();
        }
    }

    /** java.util.Arrays.hashCode of the pixels: what a test compares with the harness's own hash of the frame it sent. */
    public static int hash(short[] pixels) {
        return java.util.Arrays.hashCode(pixels);
    }

    /** Command line for the harness's tests: SimMicroscopeClient BASE QUERY prints "width height javaHash". */
    public static void main(String[] args) throws Exception {
        Frame f = fetch(args[0], args[1], 2000, 10000);
        System.out.println(f.width + " " + f.height + " " + hash(f.pixels));
    }
}
