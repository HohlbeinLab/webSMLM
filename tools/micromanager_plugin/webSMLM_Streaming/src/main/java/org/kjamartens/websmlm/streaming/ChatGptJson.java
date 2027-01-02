package org.kjamartens.websmlm.streaming;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;

import java.io.IOException;
import java.io.StringReader;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Use Micro-Manager's Gson. Reject duplicate claims, excessive nesting and trailing objects. */
final class ChatGptJson {
    private static final Gson JSON = new GsonBuilder().disableHtmlEscaping().serializeNulls().create();

    static String stringify(Object value) {
        return JSON.toJson(value);
    }

    static Map<String,Object> obj(Object... pairs) {
        Map<String,Object> map = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) map.put((String)pairs[i], pairs[i + 1]);
        return map;
    }

    static Map<String,Object> parse(String json) {
        return parse(json, 2_000_000);
    }

    @SuppressWarnings("unchecked")
    static Map<String,Object> parse(String json, int limit) {
        if (json == null || json.length() > limit) throw invalid();
        try (JsonReader in = new JsonReader(new StringReader(json))) {
            if (in.peek() != JsonToken.BEGIN_OBJECT) throw invalid();
            Map<String,Object> result = (Map<String,Object>) read(in, 0);
            if (in.peek() != JsonToken.END_DOCUMENT) throw invalid();
            return result;
        } catch (IOException | RuntimeException e) {
            // Parser diagnostics may contain provider data or credentials.
            throw invalid();
        }
    }

    private static Object read(JsonReader in, int depth) throws IOException {
        if (depth > 32) throw invalid();
        switch (in.peek()) {
            case BEGIN_OBJECT:
                Map<String,Object> map = new LinkedHashMap<>();
                in.beginObject();
                while (in.hasNext()) {
                    String name = in.nextName();
                    if (map.size() >= 4096 || map.containsKey(name)) throw invalid();
                    map.put(name, read(in, depth + 1));
                }
                in.endObject();
                return map;
            case BEGIN_ARRAY:
                List<Object> items = new ArrayList<>();
                in.beginArray();
                while (in.hasNext()) {
                    if (items.size() >= 4096) throw invalid();
                    items.add(read(in, depth + 1));
                }
                in.endArray();
                return items;
            case NUMBER:
                String value = in.nextString();
                if (value.length() > 64) throw invalid();
                return new BigDecimal(value);
            case STRING: return in.nextString();
            case BOOLEAN: return in.nextBoolean();
            case NULL: in.nextNull(); return null;
            default: throw invalid();
        }
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid JSON object.");
    }
}
