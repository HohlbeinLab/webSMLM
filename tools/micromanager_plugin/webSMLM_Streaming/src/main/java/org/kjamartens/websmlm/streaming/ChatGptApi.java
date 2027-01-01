package org.kjamartens.websmlm.streaming;

import java.io.BufferedReader;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;

import static org.kjamartens.websmlm.streaming.ChatGptJson.*;

/**
 * Account-specific plan endpoints: https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
 * Translate the browser's text-only chat format, never arbitrary provider requests.
 */
final class ChatGptApi {
    private static final List<String> EFFORTS = Arrays.asList("none", "minimal", "low", "medium", "high", "xhigh");
    private static final int MAX_ANSWER = 100_000;

    static String models(ChatGptHttp http, String bearer) throws IOException {
        String result = http.request(ChatGptHttp.MODELS, bearer, null, null);
        List<Map<String,Object>> choices = new ArrayList<>();
        for (Object item : list(parse(result).get("models"))) {
            Map<?,?> m = map(item);
            if (!"list".equals(m.get("visibility"))) continue;
            String id = slug(m.get("slug"));
            Object label = m.get("display_name");
            Map<String,Object> option = obj("id", id, "name",
                label instanceof String && ((String)label).length() <= 200 ? label : id);
            Object levels = m.get("supported_reasoning_levels");
            if (levels instanceof List) {
                List<String> supported = new ArrayList<>();
                for (Object level : list(levels)) {
                    Object effort = level instanceof Map ? map(level).get("effort") : level;
                    if (EFFORTS.contains(effort) && !supported.contains(effort)) supported.add((String)effort);
                }
                option.put("reasoning", obj("supported_efforts", supported));
            }
            choices.add(option);
        }
        return stringify(obj("data", choices));
    }

    static String chat(ChatGptHttp http, String bearer, Map<String,Object> body) throws IOException {
        List<?> messages = list(body.get("messages"));
        if (messages.size() < 2 || messages.size() > 8 || messages.size() % 2 != 0) throw invalid();
        List<Map<String,Object>> input = new ArrayList<>();
        Map<String,Object> payload = obj("model", slug(body.get("model")), "input", input,
                "store", false, "stream", true);
        int size = 0;
        for (int i = 0; i < messages.size(); i++) {
            Map<?,?> msg = map(messages.get(i));
            String role = i == 0 ? "system" : i % 2 == 1 ? "user" : "assistant";
            if (!role.equals(msg.get("role")) || !(msg.get("content") instanceof String)) throw invalid();
            String text = (String)msg.get("content");
            if (text.trim().isEmpty() || (size += text.length()) > 128 * 1024) throw invalid();
            if (i == 0) payload.put("instructions", text);
            else input.add(obj("role", role, "content", text));
        }
        Object effort = body.get("reasoning_effort");
        if (effort != null) {
            if (!EFFORTS.contains(effort)) throw invalid();
            payload.put("reasoning", obj("effort", effort));
        }
        String text = http.request(ChatGptHttp.RESPONSES, bearer, "application/json", stringify(payload));
        return stringify(obj("choices", Collections.singletonList(obj("message", obj("content", text)))));
    }

    /** Do not release partial text or actions if the stream fails, stalls or ends without completion. */
    static String readSse(BufferedReader in) throws IOException {
        StringBuilder data = new StringBuilder(), answer = new StringBuilder();
        String line;
        while ((line = in.readLine()) != null) {
            if (line.startsWith("data:")) {
                data.append(line.substring(5)).append('\n');
                if (data.length() > 2_000_000) throw invalid();
            }
            if (!line.isEmpty() || data.length() == 0) continue;
            String event = data.toString().trim();
            data.setLength(0);
            if ("[DONE]".equals(event)) break;
            Map<String,Object> e = parse(event);
            Map<?,?> response = e.get("response") instanceof Map ? map(e.get("response")) : Collections.emptyMap();
            Object type = e.get("type");
            if ("response.failed".equals(type) || "response.incomplete".equals(type) || "error".equals(type)) {
                Object error = response.get("error");
                if (error == null) error = e.containsKey("error") ? e.get("error") : e.get("code");
                throw new ChatGptHttp.Failure(502, error);
            }
            if ("response.output_text.delta".equals(type)) append(answer, e.get("delta"));
            if ("response.completed".equals(type)) {
                if (response.containsKey("status") && !"completed".equals(response.get("status"))) throw invalid();
                if (answer.length() == 0 && response.get("output") instanceof List) {
                    for (Object item : list(response.get("output"))) {
                        Object parts = map(item).get("content");
                        if (!(parts instanceof List)) continue;
                        for (Object part : list(parts)) {
                            if ("output_text".equals(map(part).get("type"))) append(answer, map(part).get("text"));
                        }
                    }
                }
                if (!answer.toString().trim().isEmpty()) return answer.toString();
                throw invalid();
            }
        }
        throw new IOException("ChatGPT stream ended before completion.");
    }

    private static void append(StringBuilder answer, Object text) throws IOException {
        if (!(text instanceof String) || answer.length() + ((String)text).length() > MAX_ANSWER) throw invalid();
        answer.append(text);
    }

    private static String slug(Object value) throws IOException {
        if (!(value instanceof String) || !((String)value).matches("[a-zA-Z0-9._:-]{1,200}")) throw invalid();
        return (String)value;
    }

    private static Map<?,?> map(Object value) throws IOException {
        if (!(value instanceof Map)) throw invalid();
        return (Map<?,?>)value;
    }

    private static List<?> list(Object value) throws IOException {
        if (!(value instanceof List)) throw invalid();
        return (List<?>)value;
    }

    private static IOException invalid() {
        return new IOException("Invalid ChatGPT plan request or response.");
    }
}
