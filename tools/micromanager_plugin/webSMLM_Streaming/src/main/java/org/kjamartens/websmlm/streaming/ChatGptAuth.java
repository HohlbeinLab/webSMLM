package org.kjamartens.websmlm.streaming;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.math.BigInteger;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.RSAPublicKeySpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import java.util.prefs.BackingStoreException;
import java.util.prefs.Preferences;

import static java.nio.charset.StandardCharsets.UTF_8;

/**
 * Direct plan authorization for one operator-approved connection.
 * https://developers.openai.com/siwc/token-sharing-open-source/sign-in
 * Only public registration metadata survives a session. No token goes to the socket.
 */
final class ChatGptAuth {
    private static final String ISSUER = "https://auth.openai.com";
    private static final String RESOURCE = "https://api.openai.com/v1";
    private static final String PLAN = "chatgpt.tokens.use.direct";
    private static final String DYNAMIC = "dynamic_agent_client";
    private static final String CALLBACK = "/auth/callback";
    private static final SecureRandom RNG = new SecureRandom();

    interface Transport { String request(String url, String form) throws IOException; }
    private final Transport transport;
    private final Preferences preferences;
    private volatile Session active;
    private CompletableFuture<Map<String,String>> pending;

    ChatGptAuth() {
        this((url, form) -> {
            try (ChatGptHttp http = new ChatGptHttp()) {
                return http.request(url, null, form == null ? null : "application/x-www-form-urlencoded", form);
            }
        }, null);
    }

    ChatGptAuth(Transport transport, Preferences preferences) {
        this.transport = transport;
        this.preferences = preferences;
    }

    private static final class Account {
        final String client, subject, label;
        Account(String client, String subject, int index) {
            this.client = client;
            this.subject = subject;
            this.label = "ChatGPT " + index + " \u00b7 " + client.substring(Math.max(0, client.length() - 6));
        }
    }

    // One stable host ID and one mapping per issued client, including distinct workspaces
    // with the same email. Do not retain ID tokens or email addresses as sign-in hints.
    private final class Registry {
        final Preferences store = preferences != null ? preferences : Preferences.userNodeForPackage(ChatGptAuth.class);
        final List<Account> saved = new ArrayList<>();
        final String host;

        Registry() throws BackingStoreException, IOException {
            host = store.get("chatgpt.host", "urn:uuid:" + UUID.randomUUID());
            require(host.matches("urn:uuid:[0-9a-f-]{36}"));
            store.put("chatgpt.host", host);
            store.flush();
            for (int i = 1; ; i++) {
                String record = store.get("chatgpt.account." + i, null);
                if (record == null) break;
                String[] parts = record.split(" ");
                require(parts.length == 2 && validClient(parts[0]) && parts[1].matches("[\\w-]{43}"));
                saved.add(new Account(parts[0], parts[1], i));
            }
        }

        Account remember(String client, String subject) throws IOException, BackingStoreException {
            for (Account old : saved) {
                if (old.client.equals(client)) {
                    require(old.subject.equals(subject));
                    return old;
                }
            }
            int index = saved.size() + 1;
            store.put("chatgpt.account." + index, client + " " + subject);
            store.flush();
            return new Account(client, subject, index);
        }
    }

    String[] accounts() throws IOException {
        try {
            return new Registry().saved.stream().map(account -> account.label).toArray(String[]::new);
        } catch (Exception e) {
            throw new IOException("Cannot read ChatGPT registrations on this computer.");
        }
    }

    boolean connected() { return active != null; }
    String account() { Session session = active; return session == null ? null : session.account.label; }

    // Never block a socket callback on HTTP shutdown, a token exchange or a preferences flush.
    synchronized void cancel() {
        if (pending != null) pending.cancel(false);
        pending = null;
    }

    void signIn(String label, Consumer<String> openUrl) throws IOException {
        CompletableFuture<Map<String,String>> result = new CompletableFuture<>();
        synchronized (this) {
            if (pending != null || active != null) throw new IOException("ChatGPT is already in use.");
            pending = result;
        }
        try {
            Registry registry = new Registry();
            Account selected = null;
            for (Account account : registry.saved) if (account.label.equals(label)) selected = account;
            require(label == null || selected != null);
            String state = random(), nonce = random(), verifier = random();
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 4);
            String authority = "127.0.0.1:" + server.getAddress().getPort();
            String redirect = "http://" + authority + CALLBACK;
            Map<String,String> callback;
            try {
                server.createContext(CALLBACK, exchange -> callback(exchange, authority, state, result));
                server.start();
                String params = form("response_type", "code", "client_id", selected == null ? DYNAMIC : selected.client,
                    "ext_agent_host_id", registry.host, "nonce", nonce, "state", state, "redirect_uri", redirect,
                    "resource", RESOURCE, "scope", "openid profile email offline_access resource.invoke " + PLAN,
                    "code_challenge", hash(verifier), "code_challenge_method", "S256");
                if (selected == null) params += "&agent_name_hint=webSMLM";
                require(!result.isCancelled());
                openUrl.accept(ISSUER + "/api/accounts/authorize?" + params);
                callback = result.get(5, TimeUnit.MINUTES);
            } finally {
                server.stop(0);
            }
            require(!callback.containsKey("error"));
            String code = callback.get("code");
            String client = callback.getOrDefault("client_id", selected == null ? "" : selected.client);
            require(validClient(client) && (selected == null || selected.client.equals(client)));
            require(code != null && !code.isEmpty());
            synchronized (this) { require(pending == result); }
            Map<String,Object> tokens = exchange(form("grant_type", "authorization_code", "client_id", client,
                "code", code, "code_verifier", verifier, "redirect_uri", redirect, "resource", RESOURCE));
            Session session = new Session();
            try {
                session.update(tokens);
                synchronized (this) { require(pending == result); }
                String subject = identity(string(tokens, "id_token"), client, nonce);
                synchronized (this) { require(pending == result); }
                session.account = registry.remember(client, subject);
                synchronized (this) {
                    require(pending == result);
                    active = session;
                    pending = null;
                }
            } catch (Exception failure) {
                revoke(client, session.refresh);
                throw failure;
            }
        } catch (TimeoutException e) {
            throw new IOException("ChatGPT sign-in timed out. Try again.");
        } catch (Exception e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            throw new IOException("ChatGPT sign-in cancelled or unverified. Check plan access and try again.");
        } finally {
            synchronized (this) { if (pending == result) pending = null; }
        }
    }

    private static void callback(HttpExchange x, String authority, String state,
                                 CompletableFuture<Map<String,String>> result) throws IOException {
        Map<String,String> data = new HashMap<>();
        boolean valid = false;
        try {
            require("GET".equals(x.getRequestMethod()) && CALLBACK.equals(x.getRequestURI().getRawPath()));
            require(authority.equals(x.getRequestHeaders().getFirst("Host")));
            String query = x.getRequestURI().getRawQuery();
            require(query != null && query.length() < 16384);
            for (String field : query.split("&")) {
                String[] pair = field.split("=", 2);
                require(pair.length == 2 && data.put(URLDecoder.decode(pair[0], "UTF-8"),
                    URLDecoder.decode(pair[1], "UTF-8")) == null);
            }
            valid = state.equals(data.get("state")) && ISSUER.equals(data.getOrDefault("iss", ISSUER));
        } catch (IOException | IllegalArgumentException ignored) {
            // Malformed or unsolicited requests must not consume the pending attempt.
        }
        try {
            x.getResponseHeaders().set("Cache-Control", "no-store");
            x.getResponseHeaders().set("Referrer-Policy", "no-referrer");
            x.getResponseHeaders().set("Content-Type", "text/html; charset=utf-8");
            String nonce = random();
            x.getResponseHeaders().set("Content-Security-Policy",
                "default-src 'none'; script-src 'nonce-" + nonce + "'; frame-ancestors 'none'");
            byte[] html = ("<!doctype html><title>webSMLM</title><script nonce='" + nonce + "'>history.replaceState(null,'','/')</script>"
                + (valid ? "Return to webSMLM to check sign-in. You may close this tab." : "Invalid callback.")).getBytes(UTF_8);
            x.sendResponseHeaders(valid ? 200 : 400, html.length);
            x.getResponseBody().write(html);
        } finally {
            x.close();
            if (valid) result.complete(data);
        }
    }

    private static final class Session {
        Account account;
        String access, refresh;
        long expires;
        boolean renewable = true;

        void update(Map<String,Object> tokens) throws IOException {
            if (tokens.containsKey("refresh_token")) refresh = string(tokens, "refresh_token");
            if (access == null || tokens.containsKey("scope")) {
                require(Arrays.asList(string(tokens, "scope").split(" ")).contains(PLAN));
            }
            if (tokens.containsKey("token_type")) require("Bearer".equalsIgnoreCase(string(tokens, "token_type")));
            long lifetime = seconds(tokens, "expires_in");
            require(lifetime > 0);
            access = string(tokens, "access_token");
            require(access.matches("[!-~]+"));
            expires = System.currentTimeMillis() / 1000 + lifetime;
        }
    }

    private Map<String,Object> exchange(String body) throws IOException {
        return ChatGptJson.parse(transport.request(ISSUER + "/api/accounts/oauth/token", body));
    }

    // Only a single thread may exchange a rotating refresh token. Sign-out immediately
    // invalidates this session and waits on the worker for any rotation to finish.
    String accessToken() throws IOException {
        Session session = active;
        if (session == null) throw new IOException("Sign in to ChatGPT.");
        synchronized (session) {
            require(active == session);
            if (session.expires <= System.currentTimeMillis() / 1000 + 30) {
                if (!session.renewable || session.refresh == null) throw new ChatGptHttp.Failure(401, null);
                try {
                    Map<String,Object> tokens = exchange(form("grant_type", "refresh_token", "client_id",
                        session.account.client, "refresh_token", session.refresh, "resource", RESOURCE));
                    // Stop using a replacement that drops plan access. Retain the latest refresh
                    // token only for sign-out, never retry a rejected rotating token.
                    session.renewable = false;
                    session.update(tokens);
                    session.renewable = true;
                } catch (ChatGptHttp.Failure e) {
                    if (e.status >= 500 || e.status == 429) throw e;
                    session.renewable = false;
                    throw new ChatGptHttp.Failure(401, null);
                } catch (IOException | IllegalArgumentException e) {
                    if (!session.renewable) throw new ChatGptHttp.Failure(401, null);
                    throw new IOException("Cannot refresh ChatGPT access. Try again.");
                }
            }
            require(active == session);
            return session.access;
        }
    }

    boolean disconnect() {
        Session session;
        synchronized (this) {
            cancel();
            session = active;
            active = null;
        }
        if (session == null) return true;
        synchronized (session) { return revoke(session.account.client, session.refresh); }
    }

    private boolean revoke(String client, String refresh) {
        if (refresh == null) return true;
        // Pinned revocation_endpoint from https://auth.openai.com/.well-known/openid-configuration.
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                if (attempt > 0) Thread.sleep(500);
                transport.request(ISSUER + "/api/accounts/oauth/revoke",
                    form("client_id", client, "token", refresh, "token_type_hint", "refresh_token"));
                return true;
            } catch (ChatGptHttp.Failure e) {
                if (e.status < 500) return false;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            } catch (IOException ignored) { /* retry a transient failure once */ }
        }
        return false;
    }

    private String identity(String token, String client, String nonce) throws GeneralSecurityException, IOException {
        String[] parts = token.split("\\.", -1);
        require(parts.length == 3);
        Base64.Decoder decoder = Base64.getUrlDecoder();
        Map<String,Object> header = ChatGptJson.parse(new String(decoder.decode(parts[0]), UTF_8));
        require("RS256".equals(header.get("alg")) && !header.containsKey("crit"));
        String kid = string(header, "kid");
        Map<String,Object> jwks = ChatGptJson.parse(transport.request(ISSUER + "/.well-known/jwks.json", null));
        Map<?,?> match = null;
        for (Object item : (List<?>)jwks.get("keys")) {
            Map<?,?> k = (Map<?,?>)item;
            if (kid.equals(k.get("kid")) && "RSA".equals(k.get("kty"))
                    && (!k.containsKey("use") || "sig".equals(k.get("use")))
                    && (!k.containsKey("alg") || "RS256".equals(k.get("alg")))) {
                require(match == null);
                match = k;
            }
        }
        require(match != null);
        BigInteger n = new BigInteger(1, decoder.decode(string(match, "n")));
        BigInteger e = new BigInteger(1, decoder.decode(string(match, "e")));
        require(n.bitLength() >= 2048);
        Signature signature = Signature.getInstance("SHA256withRSA");
        signature.initVerify(KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(n, e)));
        signature.update((parts[0] + "." + parts[1]).getBytes(UTF_8));
        require(signature.verify(decoder.decode(parts[2])));

        Map<String,Object> claims = ChatGptJson.parse(new String(decoder.decode(parts[1]), UTF_8));
        require(ISSUER.equals(claims.get("iss")) && nonce.equals(claims.get("nonce")));
        Object aud = claims.get("aud"), azp = claims.get("azp");
        require(client.equals(aud) || (aud instanceof List && ((List<?>)aud).contains(client)
            && (((List<?>)aud).size() == 1 || client.equals(azp))));
        require(azp == null || client.equals(azp));
        long now = System.currentTimeMillis() / 1000;
        require(seconds(claims, "exp") > now && seconds(claims, "iat") <= now + 5);
        if (claims.containsKey("nbf")) require(seconds(claims, "nbf") <= now + 5);
        return hash(string(claims, "sub"));
    }

    private static String random() {
        byte[] bytes = new byte[32];
        RNG.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private static String hash(String value) throws GeneralSecurityException {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(
            MessageDigest.getInstance("SHA-256").digest(value.getBytes(UTF_8)));
    }

    private static String form(String... pairs) throws IOException {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < pairs.length; i += 2) {
            if (i > 0) out.append('&');
            out.append(pairs[i]).append('=').append(URLEncoder.encode(pairs[i + 1], "UTF-8"));
        }
        return out.toString();
    }

    private static boolean validClient(String client) {
        return !DYNAMIC.equals(client) && client.matches("[A-Za-z0-9._-]{1,256}");
    }

    private static String string(Map<?,?> obj, String key) throws IOException {
        Object value = obj.get(key);
        require(value instanceof String && ((String)value).length() <= 65536 && !((String)value).trim().isEmpty());
        return (String)value;
    }

    private static long seconds(Map<?,?> obj, String key) throws IOException {
        Object value = obj.get(key);
        require(value instanceof Number && ((Number)value).doubleValue() >= 0 && ((Number)value).doubleValue() < 1e12);
        return ((Number)value).longValue();
    }

    private static void require(boolean valid) throws IOException {
        if (!valid) throw new IOException("ChatGPT authorization could not be verified.");
    }
}
