package org.kjamartens.websmlm.streaming;

import org.micromanager.Studio;
import org.java_websocket.WebSocket;

import javax.swing.*;
import java.util.concurrent.FutureTask;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

// Explicit, operator-reviewed requests only. No configuration strings, scripts or arbitrary properties.
final class OperatorControl {
    private static final Pattern REQUEST = Pattern.compile(
        "control ([a-f0-9]{24}) (on|off|left|right|up|down) (\\d{1,2}(?:\\.\\d{1,3})?)");
    private static final Pattern SCOPE = Pattern.compile(
        "control ([a-f0-9]{24}) (info|inspect|focus|exposure|tune|snap|z|zoom|preset|camera|optimize) ([^\\p{Cntrl}]{1,140})");
    private final Studio studio;
    private volatile WebSocket pending;
    private String pendingId;
    private volatile boolean cancelled;
    private final Device device;
    private final Consumer<String> log;
    private volatile boolean active = true;

    interface Device {
        boolean acquiring();
        boolean live();
        void live(boolean on);
        String stage();
        boolean busy(String id) throws Exception;
        double x(String id) throws Exception;
        double y(String id) throws Exception;
        void move(String id, double dx, double dy) throws Exception;
    }

    OperatorControl(Studio studio, Consumer<String> log) {
        this.studio = studio;
        this.log = log;
        this.device = new Device() {
            public boolean acquiring() { return studio.acquisitions().isAcquisitionRunning(); }
            public boolean live() { return studio.live().isLiveModeOn(); }
            public void live(boolean on) { studio.live().setLiveModeOn(on); }
            public String stage() { return studio.core().getXYStageDevice(); }
            public boolean busy(String id) throws Exception { return studio.core().deviceBusy(id); }
            public double x(String id) throws Exception { return studio.core().getXPosition(id); }
            public double y(String id) throws Exception { return studio.core().getYPosition(id); }
            public void move(String id, double dx, double dy) throws Exception {
                studio.core().setRelativeXYPosition(id, dx, dy);
                studio.core().waitForDevice(id);
            }
        };
    }

    static boolean localOrigin(String origin) {
        return "null".equals(origin) || (origin != null &&
            origin.matches("https?://(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::[0-9]{1,5})?"));
    }

    static String run(String request, Device d, BooleanSupplier valid,
                      java.util.function.Predicate<String> approve) throws Exception {
        Matcher m = REQUEST.matcher(request);
        if (!m.matches() || !valid.getAsBoolean()) return "refused";
        String op = m.group(2);
        double step = Double.parseDouble(m.group(3));
        if (d.acquiring()) return "busy";
        if (op.equals("on") || op.equals("off")) {
            if (step != 0) return "refused";
            boolean on = op.equals("on");
            if (d.live() != on) {
                if (!approve.test("Turn camera Live " + op + "? This can operate the shutter or illumination.")
                        || !valid.getAsBoolean() || d.acquiring()) return "refused";
                d.live(on);
            }
            return d.live() == on ? op : "unconfirmed";
        }
        if (!(step > 0 && step <= 10)) return "refused";
        String stage = d.stage();
        if (stage == null || stage.isEmpty() || d.busy(stage)) return "busy";
        double x = d.x(stage), y = d.y(stage);
        double dx = op.equals("left") ? -step : op.equals("right") ? step : 0;
        double dy = op.equals("down") ? -step : op.equals("up") ? step : 0;
        if (!Double.isFinite(x+y)) return "refused";
        if (!approve.test("Move " + stage + " by X " + dx + ", Y " + dy + " µm?\nCurrent X " + x + ", Y " + y
                + " µm. Verify clearance, calibration and stage axes first.")) return "refused";
        if (!valid.getAsBoolean() || d.acquiring() || !stage.equals(d.stage()) || d.busy(stage)
                || x != d.x(stage) || y != d.y(stage) || !valid.getAsBoolean()) return "refused";
        d.move(stage, dx, dy);
        double actualX = d.x(stage)-x, actualY = d.y(stage)-y;
        return Double.isFinite(actualX+actualY) ? "delta " + actualX + " " + actualY : "unconfirmed";
    }

    void disable() { active = false; }

    private boolean approve(String text) {
        Object[] choices = {"Cancel", "Allow once"};
        JOptionPane pane = new JOptionPane(text, JOptionPane.WARNING_MESSAGE, JOptionPane.DEFAULT_OPTION,
                null, choices, choices[0]);
        JDialog dialog = pane.createDialog("webSMLM · local device request");
        Timer expiry = new Timer(20000, e -> dialog.dispose());
        expiry.setRepeats(false);
        expiry.start();
        try { dialog.setVisible(true); return choices[1].equals(pane.getValue()); }
        finally { expiry.stop(); dialog.dispose(); }
    }

    // Keep MMCore I/O and waitForDevice off both the WebSocket reader and Swing's UI thread.
    private boolean ask(String text, BooleanSupplier valid) {
        FutureTask<Boolean> answer = new FutureTask<>(() -> valid.getAsBoolean() && approve(text));
        SwingUtilities.invokeLater(answer);
        try { return answer.get(); }
        catch (Exception ex) { return false; }
    }

    synchronized void accept(WebSocket client, String message) {
        if (message.startsWith("cancel ")) {
            if (client == pending && message.substring(7).equals(pendingId)) cancelled = true;
            return;
        }
        boolean scope = SCOPE.matcher(message).matches();
        Matcher m = (scope ? SCOPE : REQUEST).matcher(message);
        if (!m.matches()) return;
        String id = m.group(1);
        if (pending != null) { client.send("result " + id + " busy"); return; }
        pending = client;
        pendingId = id;
        cancelled = false;
        long deadline = System.nanoTime() + (scope ? 75000000000L : 21000000000L);
        java.util.concurrent.CompletableFuture.runAsync(() -> {
            BooleanSupplier valid = () -> active && !cancelled && client.isOpen() && System.nanoTime() < deadline;
            String result;
            try {
                if (scope) {
                    Synapse transaction = new Synapse(new MMOptics(studio), valid, text -> ask(text, valid),
                        sample -> { if(valid.getAsBoolean()) client.send("sample " + id + " " + sample); });
                    result = transaction.run(m.group(2),m.group(3));
                    if(result.length()>60000)result=result.substring(0,60000)+"\n… Use Inspect device for a shorter list.";
                } else {
                    result = run(message, device, valid, text -> ask(text, valid));
                }
            } catch (Exception ex) { result = "unconfirmed"; }
            finally { pending = null; }
            log.accept("Device request " + m.group(2) + " · " + result.split("\\n",2)[0]);
            if (client.isOpen()) client.send("result " + id + " " + result);
        });
    }
}
