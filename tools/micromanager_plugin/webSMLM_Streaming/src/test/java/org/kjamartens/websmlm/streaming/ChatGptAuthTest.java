package org.kjamartens.websmlm.streaming;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.prefs.AbstractPreferences;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.kjamartens.websmlm.streaming.ChatGptJson.*;

/** Real loopback callbacks with an in-memory registration store and simulated OpenAI HTTPS endpoints. */
public final class ChatGptAuthTest {
    private static final String ISSUER = "https://auth.openai.com", PLAN = "chatgpt.tokens.use.direct";
    private static final String CLIENT = "oaiapp_fixture_123456";

    private static void check(boolean ok) {
        if (!ok) throw new AssertionError();
    }

    private static final class Memory extends AbstractPreferences {
        final Map<String,String> values = new HashMap<>();
        Memory() { super(null, ""); }
        protected String getSpi(String key) { return values.get(key); }
        protected void putSpi(String key, String value) { values.put(key, value); }
        protected void removeSpi(String key) { throw new UnsupportedOperationException(); }
        protected void removeNodeSpi() { throw new UnsupportedOperationException(); }
        protected String[] keysSpi() { return values.keySet().toArray(new String[0]); }
        protected String[] childrenNamesSpi() { return new String[0]; }
        protected AbstractPreferences childSpi(String name) { throw new UnsupportedOperationException(); }
        protected void syncSpi() {}
        protected void flushSpi() {}
    }

    private static String encoded(byte[] bytes) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private static String json64(Object object) {
        return encoded(stringify(object).getBytes(UTF_8));
    }

    private static Map<String,String> query(String body) throws IOException {
        Map<String,String> params = new HashMap<>();
        for (String item : body.split("&")) {
            String[] pair = item.split("=", 2);
            check(params.put(pair[0], URLDecoder.decode(pair[1], "UTF-8")) == null);
        }
        return params;
    }

    static final class Provider implements ChatGptAuth.Transport {
        final KeyPair signing;
        final Memory registry = new Memory();
        final ChatGptAuth auth = new ChatGptAuth(this, registry);
        Map<String,String> request;
        String fault = "", lastRevoked, host;
        int exchanges, rotations, revocations;

        Provider() throws Exception {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
            generator.initialize(2048);
            signing = generator.generateKeyPair();
        }

        String token() throws Exception {
            long now = System.currentTimeMillis() / 1000;
            Map<String,Object> claims = obj("iss", ISSUER, "sub", "fixture-identity", "aud", CLIENT, "iat", now,
                    "exp", now + 60, "nonce", request.get("nonce"));
            if (claims.containsKey(fault)) claims.put(fault, "exp".equals(fault) ? now - 1 : "other");
            String input = json64(obj("kid", "fixture", "alg", "RS256")) + "." + json64(claims);
            Signature signature = Signature.getInstance("SHA256withRSA");
            signature.initSign(signing.getPrivate());
            signature.update(input.getBytes(UTF_8));
            return input + "." + ("signature".equals(fault) ? "invalid" : encoded(signature.sign()));
        }

        public String request(String url, String body) throws IOException {
            if (url.equals(ISSUER + "/.well-known/jwks.json")) {
                check(body == null);
                RSAPublicKey key = (RSAPublicKey) signing.getPublic();
                return stringify(obj("keys", Collections.singletonList(obj("kid", "fixture", "kty", "RSA", "use", "sig",
                    "n", encoded(key.getModulus().toByteArray()), "e", encoded(key.getPublicExponent().toByteArray())))));
            }
            Map<String,String> fields = query(body);
            check(CLIENT.equals(fields.get("client_id")));
            if (url.equals(ISSUER + "/api/accounts/oauth/revoke")) {
                revocations++;
                check("refresh_token".equals(fields.get("token_type_hint")));
                lastRevoked = fields.get("token");
                if ("revoke".equals(fault)) throw new IOException("Synthetic failure");
                return "";
            }
            check(url.equals(ISSUER + "/api/accounts/oauth/token"));
            check(fields.get("resource").equals("https://api.openai.com/v1"));
            if ("refresh_token".equals(fields.get("grant_type"))) {
                rotations++;
                check(!fields.containsKey("scope") && fields.get("refresh_token").equals("fixture-refresh"));
                if ("plan-lost".equals(fault)) return stringify(obj("access_token", "limited-access",
                    "refresh_token", "limited-refresh", "scope", "openid", "expires_in", 3600));
                return stringify(obj("access_token", "new-access", "refresh_token", "new-refresh", "expires_in", 3600));
            }
            check("authorization_code".equals(fields.get("grant_type")) && "fixture-code".equals(fields.get("code")));
            check(fields.get("redirect_uri").equals(request.get("redirect_uri")));
            exchanges++;
            try {
                String challenge = encoded(MessageDigest.getInstance("SHA-256").digest(fields.get("code_verifier").getBytes(UTF_8)));
                check(challenge.equals(request.get("code_challenge")));
                if ("interrupted".equals(fault)) auth.cancel();
                return stringify(obj("id_token", token(), "scope", "scope".equals(fault) ? "openid" : "openid " + PLAN,
                    "access_token", "fixture-access", "refresh_token", "fixture-refresh", "expires_in", 20));
            } catch (Exception e) { throw new AssertionError(e); }
        }

        void callback(String query, int code) throws IOException {
            HttpURLConnection c = (HttpURLConnection)new URL(request.get("redirect_uri") + "?" + query).openConnection();
            c.setConnectTimeout(2000);
            c.setReadTimeout(2000);
            check(c.getResponseCode() == code);
            check("no-store".equals(c.getHeaderField("Cache-Control")));
            c.disconnect();
        }

        void open(String url) {
            check(url.startsWith(ISSUER + "/api/accounts/authorize?"));
            try {
                Map<String,String> previous = request;
                request = query(URI.create(url).getRawQuery());
                String redirect = request.get("redirect_uri"), state = request.get("state");
                check(redirect.matches("http://127\\.0\\.0\\.1:[0-9]+/auth/callback"));
                check(!request.containsKey("code_verifier") && request.get("code_challenge_method").equals("S256"));
                check(request.get("scope").contains(PLAN) && request.get("resource").equals("https://api.openai.com/v1"));
                if (host == null) host = request.get("ext_agent_host_id");
                check(host.equals(request.get("ext_agent_host_id")) && host.startsWith("urn:uuid:"));
                if (previous != null) {
                    for (String field : new String[]{"state","nonce","code_challenge"}) {
                        check(!request.get(field).equals(previous.get(field)));
                    }
                }
                boolean fresh = request.get("client_id").equals("dynamic_agent_client");
                if (fresh) check("webSMLM".equals(request.get("agent_name_hint")));
                else check(request.get("client_id").equals(CLIENT) && !request.containsKey("agent_name_hint"));
                if ("cancel".equals(fault)) { auth.cancel(); return; }
                if ("launch".equals(fault)) throw new IllegalStateException();
                callback("state=wrong&code=fixture-code", 400);
                callback("state=" + state + "&state=wrong&code=fixture-code", 400);
                String params = "state=" + state + "&code=fixture-code";
                if ("denied".equals(fault)) params += "&error=access_denied";
                if ("client".equals(fault)) params += "&client_id=other";
                else if (fresh) params += "&client_id=" + CLIENT;
                callback(params, 200);
            } catch (IOException e) { throw new AssertionError(e); }
        }

        void reject(String label, String reason) throws IOException {
            fault = reason;
            try {
                auth.signIn(label, this::open);
                throw new AssertionError("Unexpected authentication for " + reason);
            } catch (IOException expected) {
                check(!auth.connected() && auth.account() == null && !expected.getMessage().contains("fixture"));
            }
            fault = "";
        }
    }

    public static void main(String[] args) throws Exception {
        Provider p = new Provider();
        ChatGptAuth auth = p.auth;
        check(auth.accounts().length == 0);
        for (String failure : new String[]{"launch","cancel","denied"}) p.reject(null, failure);
        check(p.exchanges == 0);
        for (String failure : new String[]{"scope","exp","iss","aud","nonce","signature","interrupted"}) p.reject(null, failure);
        check(auth.accounts().length == 0);
        auth.signIn(null, p::open);
        check(auth.connected() && auth.accounts().length == 1);
        String label = auth.account();
        check(label.equals(auth.accounts()[0]));
        check(!p.registry.values.toString().contains("fixture-"));
        CompletableFuture<?> first = CompletableFuture.runAsync(() -> {
            try { check("new-access".equals(auth.accessToken())); }
            catch (IOException e) { throw new AssertionError(e); }
        });
        check("new-access".equals(auth.accessToken()));
        first.get(3, TimeUnit.SECONDS);
        check(p.rotations == 1);
        check(auth.disconnect() && !auth.connected() && p.lastRevoked.equals("new-refresh"));
        p.reject(label, "sub");
        p.reject(label, "client");
        check(auth.accounts().length == 1);
        auth.signIn(label, p::open);
        check(auth.account().equals(label) && p.request.get("client_id").equals(CLIENT));
        p.fault = "plan-lost";
        for (int i = 0; i < 2; i++) {
            try {
                auth.accessToken();
                throw new AssertionError("Used a token without plan access");
            } catch (ChatGptHttp.Failure e) { check(e.status == 401); }
        }
        check(p.rotations == 2);
        p.fault = "revoke";
        int count = p.revocations;
        check(!auth.disconnect() && !auth.connected() && p.revocations == count + 2);
        check("limited-refresh".equals(p.lastRevoked));
        System.out.println("Loopback authorization, PKCE, verified identity, plan scope, cancellation, refresh and sign-out passed.");
    }
}
