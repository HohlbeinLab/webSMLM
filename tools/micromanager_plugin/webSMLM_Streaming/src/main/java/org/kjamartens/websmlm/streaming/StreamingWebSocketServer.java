package org.kjamartens.websmlm.streaming;

import org.java_websocket.WebSocket;
import org.java_websocket.handshake.ClientHandshake;
import org.java_websocket.server.WebSocketServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * WebSocket server side of webSMLM's live-streaming protocol (see webSMLM.html's
 * liveStreamWsConnect() and tools/test_livestream_demo.py, which this class replaces with a real
 * Micro-Manager acquisition source).
 *
 * Wire protocol implemented here:
 *  - Each chunk of frames is sent as ONE binary WebSocket message: the raw bytes of an
 *    ImageJ-style TIFF stack. The WebSocket message boundary IS the chunk boundary -
 *    no length prefix, no wrapper.
 *  - A session is ended without closing the socket by sending a text message
 *    {"cmd":"stop"}.
 *  - webSMLM talks back over the same connection, purely advisory (no backpressure or
 *    retransmission - a slow/lossy client is still the caller's problem, not this
 *    class's): {"cmd":"ack","framesReceived":N,"chunkCount":C,"ok":bool} after every
 *    chunk it processes, and {"cmd":"stopAck","framesReceived":N,"chunkCount":C} once it
 *    has handled our own "stop" message - the authoritative final count, since webSMLM
 *    processes messages strictly in arrival order. onMessage() below parses these and
 *    stashes the latest count per connection so StreamingController can compare it
 *    against how many frames it actually sent and warn on loss.
 */
public class StreamingWebSocketServer extends WebSocketServer {

    // Matches the small, fixed-shape JSON webSMLM itself always produces for these two
    // message kinds (see webSMLM.html's liveStreamWsConnect()) - a hand-rolled scan rather
    // than pulling in a JSON library dependency for two integer fields.
    private static final Pattern FRAMES_RECEIVED_RE = Pattern.compile("\"framesReceived\"\\s*:\\s*(\\d+)");

    private final Set<WebSocket> clients = new CopyOnWriteArraySet<>();
    private final Set<WebSocket> localClients = new CopyOnWriteArraySet<>();
    private final ChatGptBridge chat;

    void stopChat() {
        chat.stop();
    }
    private volatile OperatorControl control;

    void setControl(OperatorControl next) {
        if (control != null) control.disable();
        control = next;
    }
    private final Map<WebSocket, Integer> lastFramesReceived = new ConcurrentHashMap<>();
    private final Consumer<String> logger;
    private final Consumer<Integer> onClientCountChanged;
    // Released by onStart() (listening) or by a fatal error before that (the bind failed); awaitStart() reads them.
    private final CountDownLatch startLatch = new CountDownLatch(1);
    private volatile Exception startFailure;

    public StreamingWebSocketServer(InetSocketAddress address, Consumer<String> logger,
                                     Consumer<Integer> onClientCountChanged) {
        this(address, logger, onClientCountChanged, new ChatGptBridge());
    }

    StreamingWebSocketServer(InetSocketAddress address, Consumer<String> logger,
                             Consumer<Integer> onClientCountChanged, ChatGptBridge chat) {
        super(address);
        this.chat = chat;
        this.logger = logger;
        this.onClientCountChanged = onClientCountChanged;
        setReuseAddr(true);
    }

    @Override
    public void onOpen(WebSocket conn, ClientHandshake handshake) {
        boolean local = getAddress().getAddress() != null && getAddress().getAddress().isLoopbackAddress()
                && conn.getRemoteSocketAddress() != null && conn.getRemoteSocketAddress().getAddress().isLoopbackAddress();
        String origin = handshake.getFieldValue("Origin");
        String path = handshake.getResourceDescriptor();
        // Same server and port, but never subscribe a chat tab to frames, ACKs or instrument control.
        if (path.startsWith("/synapse/")) {
            if (local && ChatGptBridge.PATH.equals(path) && ChatGptBridge.allowedOrigin(origin)) {
                chat.open(conn, origin);
            } else {
                conn.close(1008, "Chat unavailable");
            }
            return;
        }
        clients.add(conn);
        if (local && OperatorControl.localOrigin(origin)) localClients.add(conn);
        log("webSMLM client connected: " + conn.getRemoteSocketAddress());
        onClientCountChanged.accept(clients.size());
    }

    @Override
    public void onClose(WebSocket conn, int code, String reason, boolean remote) {
        if (!clients.remove(conn)) {
            chat.closed(conn);
            return;
        }
        localClients.remove(conn);
        lastFramesReceived.remove(conn);
        log("webSMLM client disconnected: " + conn.getRemoteSocketAddress());
        onClientCountChanged.accept(clients.size());
    }

    @Override
    public void onMessage(WebSocket conn, String message) {
        if (!clients.contains(conn)) {
            chat.receive(conn, message);
            return;
        }
        if (message.startsWith("control ") || message.startsWith("cancel ")) {
            if (message.length() > 200 || !localClients.contains(conn)) return;
            OperatorControl operator = control;
            if (operator != null) operator.accept(conn, message);
            else if (message.matches("control [a-f0-9]{24} .*")) conn.send("result " + message.split(" ")[1] + " disabled");
            return;
        }
        // The other text messages are "ack"/"stopAck" (see the
        // class Javadoc) - both carry a "framesReceived" field, which is all
        // StreamingController needs (it doesn't need to distinguish ack from stopAck;
        // it only reads this map after its own grace-period wait post-stop). Anything
        // else (a malformed message, or a future message kind) is ignored.
        Matcher m = FRAMES_RECEIVED_RE.matcher(message);
        if (m.find()) {
            try {
                lastFramesReceived.put(conn, Integer.parseInt(m.group(1)));
            } catch (NumberFormatException e) {
                // Ignore - a malformed count is no worse than no count at all.
            }
        }
    }

    @Override
    public void onError(WebSocket conn, Exception ex) {
        log("WebSocket error: " + ex.getMessage());
        // A bind that fails (the port is taken) is reported here with conn == null, on the server's own thread, after start() has already returned.
        if (conn == null && startLatch.getCount() > 0) {
            startFailure = ex;
            startLatch.countDown();
        }
    }

    @Override
    public void onStart() {
        log("webSMLM_Streaming server listening on " + getAddress());
        startLatch.countDown();
    }

    /** Waits until the server listens or fails to bind. Returns null when it listens, otherwise why it does not. */
    public Exception awaitStart(long ms) throws InterruptedException {
        if (!startLatch.await(ms, TimeUnit.MILLISECONDS)) {
            return new IOException("it was not listening " + ms + " ms after start");
        }
        return startFailure;
    }

    /** Broadcasts one TIFF-encoded chunk to every currently connected client. */
    public void sendChunk(byte[] tiffBytes) {
        if (clients.isEmpty()) {
            return;
        }
        ByteBuffer buf = ByteBuffer.wrap(tiffBytes);
        for (WebSocket ws : clients) {
            if (ws.isOpen()) {
                ws.send(buf.duplicate());
            }
        }
    }

    /** Ends the current streaming session for every connected client, without disconnecting them. */
    public void sendStop() {
        for (WebSocket ws : clients) {
            if (ws.isOpen()) {
                ws.send("{\"cmd\":\"stop\"}");
            }
        }
    }

    public int getClientCount() {
        return clients.size();
    }

    /** Defensive-copy snapshot of the latest confirmed frame count per connected client. */
    public Map<WebSocket, Integer> getLastFramesReceived() {
        return new HashMap<>(lastFramesReceived);
    }

    private void log(String msg) {
        if (logger != null) {
            logger.accept(msg);
        }
    }
}
