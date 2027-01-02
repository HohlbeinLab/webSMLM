package org.kjamartens.websmlm.streaming;

import org.java_websocket.WebSocket;

import java.awt.Desktop;
import java.io.IOException;
import java.net.URI;
import java.security.SecureRandom;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.swing.JComboBox;
import javax.swing.JDialog;
import javax.swing.JOptionPane;
import javax.swing.SwingUtilities;

import static org.kjamartens.websmlm.streaming.ChatGptJson.*;

/** One explicitly approved browser connection owns the plan. No model traffic on the camera channel. */
class ChatGptBridge {
    static final String PATH = "/synapse/chatgpt";
    private static final SecureRandom RANDOM = new SecureRandom();
    private Session current;
    private boolean stopped;

    ChatGptAuth createAuth() { return new ChatGptAuth(); }
    ChatGptHttp createHttp() { return new ChatGptHttp(); }

    void signIn(Session session, String id) throws Exception {
        String account = session.approve(id);
        if (!session.valid(id)) throw new IOException();
        session.auth.signIn(account, url -> {
            if (!session.valid(id)) throw new IllegalStateException();
            try {
                Desktop.getDesktop().browse(URI.create(url));
            } catch (IOException e) {
                throw new IllegalStateException();
            }
        });
    }

    static boolean allowedOrigin(String origin) {
        return OperatorControl.localOrigin(origin) || "https://hohlbeinlab.github.io".equals(origin);
    }

    // Java-WebSocket can call onClose while holding its internal connection lock.
    // Never call send/close while holding the bridge monitor (including during MM shutdown).
    private static void send(WebSocket ws, String text) {
        try {
            ws.send(text);
        } catch (org.java_websocket.exceptions.WebsocketNotConnectedException ignored) {
            // The peer disconnected after the response was prepared.
        }
    }

    void open(WebSocket ws, String origin) {
        String pair = null;
        synchronized (this) {
            if (!stopped && current == null) {
                current = new Session(ws, origin);
                pair = current.pair;
            }
        }
        if (pair == null) ws.close(1008, "Chat unavailable");
        else send(ws, stringify(obj("protocol", "websmlm.chatgpt.v1", "pair", pair, "images", true, "stream", true)));
    }

    void receive(WebSocket ws, String message) {
        try {
            // Only the approved session can submit large, image-bearing messages.
            int limit;
            synchronized (this) {
                if (current == null || current.ws != ws) return;
                limit = current.approved ? 7 * 1024 * 1024 : 262144;
            }
            Map<String,Object> request = parse(message, limit);
            String id = (String) request.get("id"), op = (String) request.get("op");
            if (id == null || !id.matches("[0-9]{1,9}") || op == null) throw new IOException();
            synchronized (this) {
                if (current == null || current.ws != ws) return;
                if ("cancel".equals(op)) {
                    if (!id.equals(current.active)) return;
                    if (current.signingIn) throw new IOException();
                    current.abort();
                    return;
                }
                if (!op.matches("login|models|chat|logout")) throw new IOException();
                if (Integer.parseInt(id) <= current.lastId) throw new IOException();
                current.lastId = Integer.parseInt(id);
                if (current.active == null) {
                    current.start(id, op, request.get("body"));
                    return;
                }
            }
            send(ws, stringify(obj("id", id, "error", "busy")));
        } catch (Exception e) {
            closed(ws);
            ws.close(1008, "Invalid or cancelled chat request");
        }
    }

    synchronized void closed(WebSocket ws) {
        if (current == null || current.ws != ws) return;
        Session s = current;
        current = null;
        s.abort();
        s.auth.cancel();
        SwingUtilities.invokeLater(() -> {
            if (s.dialog != null) s.dialog.dispose();
        });
        s.worker.execute(s.auth::disconnect);
        s.worker.shutdown();
    }

    void stop() {
        WebSocket ws;
        synchronized (this) {
            stopped = true;
            if (current == null) return;
            ws = current.ws;
            closed(ws);
        }
        ws.close(1001, "Streaming server stopped");
    }

    final class Session {
        final WebSocket ws;
        final String origin;
        final String pair = Integer.toString(100000 + RANDOM.nextInt(900000));
        final ChatGptAuth auth = createAuth();
        final Set<String> noSummaries = new HashSet<>(); // Account catalog, accessed on the session worker.
        final ExecutorService worker = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "webSMLM ChatGPT");
            t.setDaemon(true);
            return t;
        });
        JDialog dialog; // EDT only
        String active;
        int lastId;
        boolean signingIn, approved;
        ChatGptHttp http;

        Session(WebSocket ws, String origin) {
            this.ws = ws;
            this.origin = origin;
        }

        boolean valid(String id) {
            synchronized (ChatGptBridge.this) {
                return current == this && ws.isOpen() && id.equals(active);
            }
        }

        void abort() {
            if (active == null) return;
            active = null;
            ChatGptHttp pending = http;
            // HTTP disconnect can block, especially during a read. Never run it on the EDT or socket thread.
            Thread t = new Thread(pending::close, "webSMLM cancel chat");
            t.setDaemon(true);
            t.start();
        }

        void start(String id, String op, Object body) {
            active = id;
            signingIn = "login".equals(op);
            ChatGptHttp request = http = createHttp();
            worker.execute(() -> {
                String result = null, failure = null;
                try (ChatGptHttp ignored = request) {
                    if (!valid(id)) return;
                    result = run(id, op, body, request);
                } catch (ChatGptHttp.Failure e) {
                    failure = "http" + e.status;
                } catch (Exception e) {
                    // Neither raw OAuth errors nor provider response bodies belong in browser or MM logs.
                    failure = "login".equals(op) ? "signin" : "failed";
                }
                synchronized (ChatGptBridge.this) {
                    if (!valid(id)) return;
                    active = null;
                    if ("login".equals(op)) approved = failure == null && auth.connected();
                    if ("logout".equals(op)) approved = false;
                }
                if (failure != null) send(ws, stringify(obj("id", id, "error", failure)));
                else send(ws, "{\"id\":\"" + id + "\",\"result\":" + result + "}");
            });
        }

        @SuppressWarnings("unchecked")
        String run(String id, String op, Object body, ChatGptHttp request) throws Exception {
            if ("login".equals(op)) {
                if (auth.connected()) throw new IOException();
                signIn(this, id);
                return stringify(obj("connected", auth.connected(), "account", auth.account()));
            }
            if ("logout".equals(op)) return stringify(obj("revoked", auth.disconnect()));
            if (!auth.connected()) throw new IOException();
            String bearer = auth.accessToken();
            if (!valid(id)) throw new IOException();
            if ("models".equals(op)) return ChatGptApi.models(request, bearer, noSummaries);
            if (!(body instanceof Map)) throw new IOException();
            return ChatGptApi.chat(request, bearer, (Map<String,Object>) body, (field, value) -> {
                if (!valid(id)) throw new IOException("Chat cancelled.");
                send(ws, stringify(obj("id", id, field, value)));
            }, noSummaries);
        }

        private String approve(String id) throws Exception {
            String[] accounts = auth.accounts();
            int[] choice = {-1};
            SwingUtilities.invokeAndWait(() -> {
                if (!valid(id)) return;
                JComboBox<String> picker = new JComboBox<>(accounts);
                picker.addItem("Add ChatGPT account");
                Object[] message = {
                    "Connect this webSMLM tab to your ChatGPT plan?",
                    "Origin: " + ("null".equals(origin) ? "File or opaque origin" : origin),
                    "Only continue if webSMLM shows the same number: " + pair,
                    "This tab can send questions, analysis and images to OpenAI until you disconnect.",
                    "This does not grant microscope control.",
                    accounts.length == 0 ? "" : picker
                };
                Object[] options = {"Continue", "Cancel"};
                JOptionPane pane = new JOptionPane(message, JOptionPane.QUESTION_MESSAGE,
                        JOptionPane.DEFAULT_OPTION, null, options, options[1]);
                dialog = pane.createDialog("webSMLM · ChatGPT");
                try {
                    dialog.setVisible(true);
                    if (options[0].equals(pane.getValue())) choice[0] = picker.getSelectedIndex();
                } finally {
                    dialog.dispose();
                    dialog = null;
                }
            });
            if (choice[0] < 0) throw new IOException();
            return choice[0] == accounts.length ? null : accounts[choice[0]];
        }
    }
}
