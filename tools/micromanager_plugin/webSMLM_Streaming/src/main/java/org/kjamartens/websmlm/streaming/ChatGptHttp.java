package org.kjamartens.websmlm.streaming;

import javax.net.ssl.HttpsURLConnection;
import java.io.BufferedReader;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** One in-flight HTTPS call at a time. Never route plan credentials to browser-supplied URLs. */
class ChatGptHttp implements AutoCloseable {
    private static final String AUTH = "https://auth.openai.com/";
    static final String MODELS = "https://api.openai.com/v1/models";
    static final String RESPONSES = "https://api.openai.com/v1/responses";
    private final AtomicReference<HttpsURLConnection> active = new AtomicReference<>();
    private volatile boolean closed;

    /** Only known provider codes and status codes are safe to pass back to the browser. */
    static final class Failure extends IOException {
        private static final long serialVersionUID = 1L;
        final int status;
        final String code;

        Failure(int status, Object error) {
            super("ChatGPT request failed.");
            if (error instanceof Map) error = ((Map<?,?>)error).get("code");
            String name = error instanceof String ? (String)error : "";
            switch (name) {
                case "subscription_sharing_usage_limit_exceeded": status = 429; break;
                case "subscription_sharing_usage_unavailable":
                case "subscription_sharing_user_unavailable": status = 503; break;
                case "subscription_sharing_unsupported_capability": status = 400; break;
                case "subscription_sharing_invalid_user": status = 401; break;
                case "subscription_sharing_user_not_eligible":
                case "subscription_sharing_route_not_supported":
                case "chatpass_v2_scope_not_authorized":
                case "chatpass_v2_invalid_authorization_context": status = 403; break;
                case "invalid_grant": case "invalid_refresh_token": case "invalid_client":
                case "token_expired": case "refresh_token_expired": case "refresh_token_invalidated":
                case "refresh_token_reused": break;
                default: name = "";
            }
            this.status = status;
            this.code = name;
        }
    }

    // Test seam. Production connections always use the platform TLS trust store and hostname checks.
    HttpsURLConnection open(URL url) throws IOException {
        return (HttpsURLConnection)url.openConnection();
    }

    String request(String url, String bearer, String type, String body) throws IOException {
        return request(url, bearer, type, body, null);
    }

    String request(String url, String bearer, String type, String body, ChatGptApi.Progress progress) throws IOException {
        boolean stream = RESPONSES.equals(url);
        boolean api = stream || MODELS.equals(url);
        boolean post = body != null;
        if (api) {
            if (post != stream || bearer == null || bearer.length() > 65536
                    || !bearer.matches("[!-~]+") || (post && !"application/json".equals(type)))
                throw new IOException("Invalid plan request.");
        } else {
            boolean allowed = post
                ? ((AUTH + "api/accounts/oauth/token").equals(url) || (AUTH + "api/accounts/oauth/revoke").equals(url))
                    && type != null && type.matches("(?i)application/x-www-form-urlencoded(; ?charset=UTF-8)?")
                : (AUTH + ".well-known/jwks.json").equals(url);
            if (!allowed || bearer != null) throw new IOException("Invalid authorization request.");
        }
        checkCancelled();
        HttpsURLConnection conn = open(new URL(url));
        if (!active.compareAndSet(null, conn)) throw new IOException("A ChatGPT request is already in progress.");
        try {
            checkCancelled();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(stream ? 60000 : 15000);
            conn.setRequestProperty("Accept", stream ? "text/event-stream" : "application/json");
            if (api) conn.setRequestProperty("Authorization", "Bearer " + bearer);
            if (post) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                if (bytes.length > (stream ? 8 * 1024 * 1024 : 256 * 1024)) throw new IOException("Request too large.");
                conn.setDoOutput(true);
                conn.setRequestMethod("POST");
                conn.setRequestProperty("Content-Type", type);
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = conn.getOutputStream()) {
                    checkCancelled();
                    out.write(bytes);
                }
            }
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                Object error = null;
                if (status >= 400 && conn.getErrorStream() != null) {
                    try (BufferedReader in = reader(conn.getErrorStream(), 65536, 15)) {
                        error = ChatGptJson.parse(text(in)).get("error");
                    } catch (IllegalArgumentException | IOException ignored) {
                        // An empty or malformed error body still carries a useful HTTP status.
                    }
                }
                throw new Failure(status, error);
            }
            if (status == 204) return "";
            try (BufferedReader in = reader(conn.getInputStream(), stream ? 8_000_000 : 2_000_000, stream ? 90 : 20)) {
                String result = stream ? ChatGptApi.readSse(in, progress == null ? null : (field, value) -> {
                    // Closing HTTP cannot discard events already in the reader's buffer.
                    checkCancelled();
                    progress.emit(field, value);
                }) : text(in);
                checkCancelled();
                return result;
            }
        } finally {
            active.compareAndSet(conn, null);
            conn.disconnect();
        }
    }

    private static String text(BufferedReader in) throws IOException {
        StringBuilder text = new StringBuilder();
        char[] buf = new char[4096];
        int n;
        while ((n = in.read(buf)) != -1) text.append(buf, 0, n);
        return text.toString();
    }

    private BufferedReader reader(InputStream stream, int limit, int seconds) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        InputStream bounded = new FilterInputStream(stream) {
            private int remaining = limit;
            @Override public int read(byte[] b, int off, int len) throws IOException {
                checkCancelled();
                if (System.nanoTime() - deadline >= 0) throw new InterruptedIOException("ChatGPT request timed out.");
                int count = super.read(b, off, Math.min(len, remaining + 1));
                if (count > remaining) throw new IOException("Response too large.");
                if (count > 0) remaining -= count;
                return count;
            }
        };
        return new BufferedReader(new InputStreamReader(bounded, StandardCharsets.UTF_8.newDecoder()));
    }

    private void checkCancelled() throws InterruptedIOException {
        if (closed || Thread.currentThread().isInterrupted()) throw new InterruptedIOException("ChatGPT request cancelled.");
    }

    @Override public void close() {
        closed = true;
        HttpsURLConnection conn = active.getAndSet(null);
        if (conn != null) conn.disconnect();
    }
}
