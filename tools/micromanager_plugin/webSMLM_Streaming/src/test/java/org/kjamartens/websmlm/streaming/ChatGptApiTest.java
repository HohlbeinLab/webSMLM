package org.kjamartens.websmlm.streaming;

import javax.net.ssl.HttpsURLConnection;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.Map;
import java.util.Random;
import java.awt.image.BufferedImage;
import javax.imageio.ImageIO;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.kjamartens.websmlm.streaming.ChatGptJson.*;

/** No external network or account. Exercise the real transport up to the HTTPS connection. */
public final class ChatGptApiTest {
    private static class Fake extends HttpsURLConnection {
        final ByteArrayOutputStream posted = new ByteArrayOutputStream();
        final InputStream input;
        boolean closed;
        Fake(URL url, int status, String body) {
            super(url);
            responseCode = status;
            input = new ByteArrayInputStream(body.getBytes(UTF_8)) {
                @Override public int read(byte[] b, int off, int len) {
                    return super.read(b, off, Math.min(7, len));
                }
            };
        }
        public void connect() { throw new AssertionError("Unexpected network access"); }
        public void disconnect() { closed = true; }
        public boolean usingProxy() { return false; }
        public String getCipherSuite() { return null; }
        public Certificate[] getLocalCertificates() { return null; }
        public Certificate[] getServerCertificates() { return null; }
        public InputStream getInputStream() { return input; }
        public InputStream getErrorStream() { return input; }
        public OutputStream getOutputStream() { return posted; }
        public int getResponseCode() { return responseCode; }
    }

    private static class Fixture extends ChatGptHttp {
        Fake sent;
        int status = 200, calls;
        String reply = "";
        @Override HttpsURLConnection open(URL url) {
            calls++;
            return sent = new Fake(url, status, reply);
        }
    }

    private interface Call { void run() throws IOException; }

    private static void rejected(Call call) throws IOException {
        try {
            call.run();
            throw new AssertionError("Unexpected success");
        } catch (IllegalArgumentException | IOException expected) {
            check(!expected.toString().contains("SECRET"));
        }
    }

    private static void check(boolean ok) {
        if (!ok) throw new AssertionError();
    }

    private static String event(String type, Object... fields) {
        Map<String,Object> data = obj(fields);
        data.put("type", "response." + type);
        return "event: response." + type + "\r\ndata: " + stringify(data) + "\r\n\r\n";
    }

    // A real, poorly compressible PNG larger than the text-only bridge's 256 KiB limit.
    static String snapshot() throws IOException {
        BufferedImage img = new BufferedImage(600, 500, BufferedImage.TYPE_BYTE_GRAY);
        Random rng = new Random(7);
        for (int y = 0; y < img.getHeight(); y++) {
            for (int x = 0; x < img.getWidth(); x++) img.getRaster().setSample(x,y,0,rng.nextInt(256));
        }
        ByteArrayOutputStream data = new ByteArrayOutputStream();
        ImageIO.write(img, "png", data);
        check(data.size() > 262144);
        return "data:image/png;base64," + Base64.getEncoder().encodeToString(data.toByteArray());
    }

    private static void testVision(Fixture http, String key) throws IOException {
        String png = snapshot();
        Map<String,Object> system = obj("role","system","content","S");
        Map<String,Object> text = obj("type","text","text","Question");
        Map<String,Object> image = obj("type","image_url","image_url",obj("url",png,"detail","SECRET"));
        Map<String,Object> user = obj("role","user","content",Arrays.asList(text,image));
        Map<String,Object> request = obj("model","gpt-demo","messages",Arrays.asList(system,user));
        check(ChatGptApi.chat(http,key,request).contains("Fallback"));
        Map<String,Object> posted = parse(http.sent.posted.toString("UTF-8"));
        check(posted.get("input").equals(Arrays.asList(obj("role","user","content",Arrays.asList(
                obj("type","input_text","text","Question"), obj("type","input_image","image_url",png,"detail","auto"))))));
        int calls = http.calls;
        for (String invalid : Arrays.asList("https://example.org/a.png", "data:image/png;base64,IA==",
                "data:image/png;base64,not!encoded", "file:///SECRET", png.replace("png","svg+xml"))) {
            image.put("image_url",obj("url",invalid));
            rejected(() -> ChatGptApi.chat(http,key,request));
        }
        image.put("image_url",obj("url",png));
        user.put("content",Collections.singletonList(image));
        rejected(() -> ChatGptApi.chat(http,key,request));
        user.put("content",Arrays.asList(text,image,image,image,image,image,image,image));
        rejected(() -> ChatGptApi.chat(http,key,request));
        user.put("content",Arrays.asList(text,image));
        request.put("messages",Arrays.asList(system,user,obj("role","assistant","content","A"),obj("role","user","content","Next")));
        rejected(() -> ChatGptApi.chat(http,key,request));
        check(http.calls == calls);
    }

    public static void main(String[] args) throws IOException {
        for (String bad : Arrays.asList("[]", "{\"x\":null,\"x\":0}", "{x:1}", "{} {}", "{\"x\":\"SECRET\"")) {
            rejected(() -> parse(bad));
        }
        Object nested = false;
        for (int i = 0; i < 34; i++) nested = obj("nested", nested);
        String deep = stringify(nested);
        rejected(() -> parse(deep));

        Fixture http = new Fixture();
        String key = "test-token";
        http.reply = stringify(obj("models", Arrays.asList(
            obj("visibility", "hidden", "slug", "hidden-id"),
            obj("visibility", "list", "slug", "gpt-demo", "display_name", "Example",
                    "supported_reasoning_levels", Arrays.asList(obj("effort", "high"), "unknown", "low")))));
        String models = ChatGptApi.models(http, key);
        check(models.equals("{\"data\":[{\"id\":\"gpt-demo\",\"name\":\"Example\","
            + "\"reasoning\":{\"supported_efforts\":[\"high\",\"low\"]}}]}"));
        check(http.sent.getURL().toString().equals(ChatGptHttp.MODELS) && http.sent.getRequestMethod().equals("GET"));
        check(!http.sent.getInstanceFollowRedirects() && http.sent.closed);
        check("Bearer test-token".equals(http.sent.getRequestProperty("Authorization")));

        Map<String,Object> body = obj("model", "gpt-demo", "reasoning_effort", "high",
            "stream", false, "store", true, "metadata", "SECRET",
            "messages", Arrays.asList(obj("role", "system", "content", "Rules"),
                obj("role", "user", "content", "Question", "extra", "SECRET")));
        String delta = event("output_text.delta", "delta", "Image Δ "),
               done = event("completed", "response", obj("status", "completed"));
        http.reply = ": keep-alive\r\n\r\n" + delta + event("output_text.delta", "delta", "5 µm") + done;
        String answer = ChatGptApi.chat(http, key, body);
        check(answer.equals("{\"choices\":[{\"message\":{\"content\":\"Image Δ 5 µm\"}}]}"));
        check(http.sent.getURL().toString().equals(ChatGptHttp.RESPONSES) && http.sent.getRequestMethod().equals("POST"));
        Map<String,Object> posted = parse(http.sent.posted.toString("UTF-8"));
        check(posted.equals(obj("model", "gpt-demo", "input", Arrays.asList(obj("role", "user", "content", "Question")),
                "store", false, "stream", true, "instructions", "Rules", "reasoning", obj("effort", "high"))));
        http.reply = event("completed", "response", obj("output", Arrays.asList(
                obj("content", Arrays.asList(obj("type", "output_text", "text", "Fallback"))))));
        check(ChatGptApi.chat(http, key, body).contains("Fallback"));
        testVision(http, key);

        for (String cut : Arrays.asList(delta, done, "data: [DONE]\n\n", delta + event("incomplete") + done,
                delta + event("failed") + done, delta + event("completed", "response", obj("status", "failed")),
                "data: SECRET\n\n", event("output_text.delta", "delta", new String(new char[100001])) + done)) {
            http.reply = cut;
            rejected(() -> ChatGptApi.chat(http, key, body));
        }
        http.reply = delta + event("failed", "response", obj("error",
                obj("code", "subscription_sharing_usage_limit_exceeded", "message", "SECRET")));
        try {
            ChatGptApi.chat(http, key, body);
            throw new AssertionError("Leaked partial answer");
        } catch (ChatGptHttp.Failure e) {
            check(e.status == 429 && !e.toString().contains("SECRET"));
        }
        http.status = 302;
        rejected(() -> ChatGptApi.models(http, key));
        check(!http.sent.getInstanceFollowRedirects());
        http.status = 403;
        http.reply = "{\"error\":{\"message\":\"SECRET\",\"code\":\"SECRET\"}}";
        try {
            ChatGptApi.models(http, key);
            throw new AssertionError("Missing permission error");
        } catch (ChatGptHttp.Failure e) {
            check(e.status == 403 && e.code.isEmpty() && !e.toString().contains("SECRET"));
        }
        http.status = 204;
        check(http.request("https://auth.openai.com/api/accounts/oauth/revoke", null,
                "application/x-www-form-urlencoded", "token=fixture").isEmpty());
        check(http.sent.getRequestProperty("Authorization") == null);

        int calls = http.calls;
        rejected(() -> http.request("https://api.openai.com/v1/models?url=other", key, null, null));
        rejected(() -> http.request("https://auth.openai.com/.well-known/jwks.json", key, null, null));
        rejected(() -> ChatGptApi.models(http, "token\r\nX-Other: value"));
        body.put("reasoning_effort", "unknown");
        rejected(() -> ChatGptApi.chat(http, key, body));
        body.remove("reasoning_effort");
        body.put("messages", Arrays.asList(obj("role","system","content","S"), obj("role","tool","content","T")));
        rejected(() -> ChatGptApi.chat(http, key, body));
        http.close();
        rejected(() -> ChatGptApi.models(http, key));
        check(http.calls == calls);
        System.out.println("ChatGPT transport, models, payload, SSE completion, errors and cancellation passed.");
    }
}
