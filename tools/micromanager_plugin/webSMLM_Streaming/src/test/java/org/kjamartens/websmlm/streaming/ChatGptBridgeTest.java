package org.kjamartens.websmlm.streaming;

import org.java_websocket.client.WebSocketClient;
import org.java_websocket.handshake.ServerHandshake;
import java.io.IOException;
import java.io.BufferedReader;
import java.io.StringReader;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.ByteBuffer;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import static org.kjamartens.websmlm.streaming.ChatGptJson.*;
import static org.kjamartens.websmlm.streaming.ChatGptApiTest.event;

/** Exercise the real Java-WebSocket listener and OAuth loopback with a simulated account and no hardware. */
public final class ChatGptBridgeTest {
    private static void check(boolean ok) {
        if (!ok) throw new AssertionError();
    }

    private static final class Fixture extends ChatGptBridge {
        final ChatGptAuthTest.Provider provider;
        Fixture() throws Exception { provider = new ChatGptAuthTest.Provider(); }
        @Override ChatGptAuth createAuth() { return provider.auth; }
        @Override void signIn(Session session, String id) throws IOException {
            session.auth.signIn(null, provider::open);
        }
        @Override ChatGptHttp createHttp() {
            return new ChatGptHttp() {
                final CountDownLatch closed = new CountDownLatch(1);
                @Override public void close() {
                    super.close();
                    closed.countDown();
                }
                @Override String request(String url, String bearer, String type, String body, ChatGptApi.Progress progress)
                        throws IOException {
                    check("new-access".equals(bearer));
                    if (MODELS.equals(url)) {
                        return "{\"models\":[{\"slug\":\"example-model\",\"visibility\":\"list\",\"supported_reasoning_levels\":[\"low\"]}]}";
                    }
                    check(RESPONSES.equals(url));
                    Map<String,Object> input = parse(body, 8 * 1024 * 1024);
                    check(Boolean.FALSE.equals(input.get("store")) && Boolean.TRUE.equals(input.get("stream")));
                    check("example-model".equals(input.get("model")));
                    String sse = event("output_item.added", "item", obj("type","reasoning"))
                            + event("reasoning_text.delta","delta","SECRET")
                            + event("reasoning_summary_text.delta","delta","Checking the frame.")
                            + event("output_text.delta","delta","**Plugin ")
                            + event("output_text.delta","delta","reply**")
                            + event(body.contains("fixture-fail") ? "incomplete" : "completed");
                    return ChatGptApi.readSse(new BufferedReader(new StringReader(sse)), progress == null ? null : (field,value) -> {
                        progress.emit(field, value);
                        // Deliberately stall between two chunks until the browser cancels the HTTP call.
                        if ("**Plugin ".equals(value) && body.contains("fixture-cancel")) {
                            try { check(closed.await(5, TimeUnit.SECONDS)); }
                            catch (InterruptedException ex) { throw new IOException(ex); }
                        }
                    });
                }
            };
        }
    }

    private static final class Client extends WebSocketClient implements AutoCloseable {
        final LinkedBlockingQueue<String> data = new LinkedBlockingQueue<>();
        Client(int port, String path, String origin) throws Exception {
            super(new URI("ws://127.0.0.1:" + port + path));
            addHeader("Origin", origin);
            connectBlocking(5, TimeUnit.SECONDS);
        }
        public void onOpen(ServerHandshake handshake) {}
        public void onMessage(String message) { data.add(message); }
        public void onMessage(ByteBuffer bytes) { data.add("TIFF"); }
        public void onClose(int code, String message, boolean remote) { data.add("CLOSED"); }
        public void onError(Exception e) { data.add("ERROR"); }
        String next() throws Exception {
            String value = data.poll(6, TimeUnit.SECONDS);
            check(value != null && !value.contains("fixture-access") && !value.contains("new-access")
                    && !value.contains("refresh") && !value.contains("fixture-code"));
            return value;
        }
        String call(String id, String op, Object body) throws Exception {
            send(stringify(obj("id", id, "op", op, "body", body)));
            String reply = next();
            check(id.equals(parse(reply).get("id")));
            return reply;
        }
        void stream(String id, String question) throws Exception {
            Object body = obj("model","example-model","stream",true,"messages",new Object[]{
                obj("role","system","content","Answer briefly"),obj("role","user","content",question)
            });
            send(stringify(obj("id",id,"op","chat","body",body)));
            check(parse(next()).equals(obj("id",id,"phase","thinking")));
            check(parse(next()).equals(obj("id",id,"summary","Checking the frame.")));
            check(parse(next()).equals(obj("id",id,"delta","**Plugin ")));
            if ("fixture-cancel".equals(question)) {
                send(stringify(obj("id",id,"op","cancel")));
                return;
            }
            check(parse(next()).equals(obj("id",id,"delta","reply**")));
            String finalPacket = next();
            check(id.equals(parse(finalPacket).get("id")));
            if ("fixture-fail".equals(question)) check(parse(finalPacket).equals(obj("id",id,"error","http502")));
            else check(parse(finalPacket).containsKey("result") && finalPacket.contains("**Plugin reply**"));
        }
    }

    public static void main(String[] args) throws Exception {
        Fixture fixture = new Fixture();
        AtomicInteger subscribers = new AtomicInteger();
        StreamingWebSocketServer server = new StreamingWebSocketServer(new InetSocketAddress("127.0.0.1",0),
                null, subscribers::set, fixture);
        server.start();
        try {
            check(server.awaitStart(5000) == null);
            int port = server.getPort();
            if (args.length == 1 && "--fixture".equals(args[0])) {
                System.out.println("PORT " + port);
                System.in.read();
                return;
            }
            String path = ChatGptBridge.PATH;
            try (Client remote = new Client(port, path, "https://example.org")) {
                check("CLOSED".equals(remote.next()));
            }
            try (Client plan = new Client(port, path, "https://hohlbeinlab.github.io")) {
                Map<String,Object> hello = parse(plan.next());
                check("websmlm.chatgpt.v1".equals(hello.get("protocol")));
                check(Boolean.TRUE.equals(hello.get("images")));
                check(Boolean.TRUE.equals(hello.get("stream")));
                check(hello.get("pair").toString().matches("[0-9]{6}"));
                check(subscribers.get() == 0 && server.getClientCount() == 0);
                check(plan.call("1", "models", null).contains("error"));
                check(plan.call("2", "login", null).contains("\"connected\":true"));
                try (Client duplicate = new Client(port, path, "null")) {
                    check("CLOSED".equals(duplicate.next()));
                }
                try (Client camera = new Client(port, "/", "null")) {
                    camera.send("{\"cmd\":\"ack\",\"framesReceived\":7}");
                    for (int i=0; i<100 && server.getLastFramesReceived().isEmpty(); i++) Thread.sleep(20);
                    check(server.getClientCount() == 1 && server.getLastFramesReceived().containsValue(7));
                    server.sendChunk(new byte[] {1,2});
                    server.sendStop();
                    check(plan.call("3", "models", null).contains("example-model"));
                    check("TIFF".equals(camera.next()) && "{\"cmd\":\"stop\"}".equals(camera.next()));
                    check(plan.call("4", "chat", obj("model","example-model","messages",new Object[]{
                        obj("role","system","content","Answer briefly"),obj("role","user","content",new Object[]{
                            obj("type","text","text","Hello"),
                            obj("type","image_url","image_url",obj("url",ChatGptApiTest.snapshot()))
                        })
                    })).contains("Plugin reply"));
                    plan.stream("5","Hello");
                    plan.stream("6","fixture-fail");
                    plan.stream("7","fixture-cancel");
                    check(plan.call("8","models",null).contains("example-model"));
                    check(camera.data.isEmpty() && server.getLastFramesReceived().size() == 1);
                    check(plan.call("9", "logout", null).contains("\"revoked\":true"));
                    check(!fixture.provider.auth.connected());
                    check(plan.call("10","models",null).contains("error"));
                    server.stopChat();
                    check("CLOSED".equals(plan.next()) && camera.isOpen());
                }
            }
            System.out.println("ChatGPT callback, chat, streaming, cancellation, session ownership, camera isolation and sign-out passed.");
        } finally {
            server.stopChat();
            server.stop(1000);
        }
    }
}
