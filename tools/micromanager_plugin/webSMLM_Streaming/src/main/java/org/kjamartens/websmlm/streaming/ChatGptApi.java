package org.kjamartens.websmlm.streaming;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.kjamartens.websmlm.streaming.ChatGptJson.*;

/**
 * Account-specific plan endpoints: https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
 * Translate chat text and inline PNGs from the current question, never arbitrary provider requests.
 */
final class ChatGptApi {
    private static final List<String> EFFORTS = Arrays.asList("none", "minimal", "low", "medium", "high", "xhigh");
    private static final List<String> SUMMARY_EFFORTS = Arrays.asList("low", "medium", "high", "xhigh");
    private static final int MAX_MESSAGES = 2 + 2 * 12; // Instructions, twelve exchanges and the new question.
    private static final int MAX_ANSWER = 100_000;
    private static final int MAX_TEXT = 256 * 1024;
    private static final int MAX_IMAGES = 6;
    private static final int MAX_IMAGE_CHARS = 6 * 1024 * 1024;
    private static final String PNG = "data:image/png;base64,";

    interface Progress {
        void emit(String field, String value) throws IOException;
    }

    static String models(ChatGptHttp http, String bearer) throws IOException {
        return models(http, bearer, new HashSet<>());
    }

    static String models(ChatGptHttp http, String bearer, Set<String> noSummaries) throws IOException {
        String result = http.request(ChatGptHttp.MODELS, bearer, null, null);
        noSummaries.clear();
        List<Map<String,Object>> choices = new ArrayList<>();
        for (Object item : list(parse(result).get("models"))) {
            Map<?,?> m = map(item);
            if (!"list".equals(m.get("visibility"))) continue;
            String id = slug(m.get("slug"));
            if (Boolean.FALSE.equals(m.get("supports_reasoning_summaries"))) noSummaries.add(id);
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
        return chat(http, bearer, body, null);
    }

    static String chat(ChatGptHttp http, String bearer, Map<String,Object> body, Progress progress) throws IOException {
        return chat(http, bearer, body, progress, Collections.emptySet());
    }

    static String chat(ChatGptHttp http, String bearer, Map<String,Object> body, Progress progress,
                       Set<String> noSummaries) throws IOException {
        List<?> messages = list(body.get("messages"));
        if (messages.size() < 2 || messages.size() > MAX_MESSAGES || messages.size() % 2 != 0) throw invalid();
        List<Map<String,Object>> input = new ArrayList<>();
        Map<String,Object> payload = obj("model", slug(body.get("model")), "input", input,
                "store", false, "stream", true);
        int size = 0;
        for (int i = 0; i < messages.size(); i++) {
            Map<?,?> msg = map(messages.get(i));
            String role = i == 0 ? "system" : i % 2 == 1 ? "user" : "assistant";
            if (!role.equals(msg.get("role"))) throw invalid();
            Object content = msg.get("content");
            if (i == messages.size() - 1 && content instanceof List) {
                content = currentQuestion(list(content), MAX_TEXT - size);
            } else {
                size += text(content).length();
                if (size > MAX_TEXT) throw invalid();
            }
            if (i == 0) payload.put("instructions", content);
            else input.add(obj("role", role, "content", content));
        }
        boolean streaming = Boolean.TRUE.equals(body.get("stream"));
        Object effort = body.get("reasoning_effort");
        if (effort != null) {
            if (!EFFORTS.contains(effort)) throw invalid();
            Map<String,Object> reasoning = obj("effort", effort);
            if (streaming && SUMMARY_EFFORTS.contains(effort) && !noSummaries.contains(payload.get("model")))
                reasoning.put("summary", "auto");
            payload.put("reasoning", reasoning);
        }
        String text = http.request(ChatGptHttp.RESPONSES, bearer, "application/json", stringify(payload),
                streaming ? progress : null);
        return stringify(obj("choices", Collections.singletonList(obj("message", obj("content", text)))));
    }

    private static String text(Object value) throws IOException {
        if (!(value instanceof String) || ((String)value).trim().isEmpty()) throw invalid();
        return (String)value;
    }

    private static List<Map<String,Object>> currentQuestion(List<?> parts, int remaining) throws IOException {
        if (parts.size() > 2 * MAX_IMAGES + 1) throw invalid();
        List<Map<String,Object>> content = new ArrayList<>();
        int count = 0, imageChars = 0;
        boolean hasText = false;
        for (Object item : parts) {
            Map<?,?> part = map(item);
            if ("text".equals(part.get("type"))) {
                String value = text(part.get("text"));
                if ((remaining -= value.length()) < 0) throw invalid();
                content.add(obj("type", "input_text", "text", value));
                hasText = true;
            } else if ("image_url".equals(part.get("type"))) {
                String url = text(map(part.get("image_url")).get("url"));
                if (++count > MAX_IMAGES || (imageChars += url.length()) > MAX_IMAGE_CHARS) throw invalid();
                validatePng(url);
                content.add(obj("type", "input_image", "image_url", url, "detail", "auto"));
            } else throw invalid();
        }
        if (!hasText) throw invalid();
        return content;
    }

    // Canvas snapshots only. No external URL fetching or pixel decompression in the microscope JVM.
    private static void validatePng(String url) throws IOException {
        if (!url.startsWith(PNG)) throw invalid();
        ByteBuffer data;
        try {
            data = ByteBuffer.wrap(Base64.getDecoder().decode(url.substring(PNG.length())));
        } catch (IllegalArgumentException ex) {
            throw invalid();
        }
        if (data.remaining() < 45 || data.getLong() != 0x89504E470D0A1A0AL ||
                data.getInt() != 13 || data.getInt() != 0x49484452) throw invalid();
        int width = data.getInt(), height = data.getInt();
        if (width <= 0 || height <= 0 || width > 4096 || height > 4096) throw invalid();
    }

    /** Progress is display-only. A failed, incomplete or cancelled stream never yields a result. */
    static String readSse(BufferedReader in, Progress progress) throws IOException {
        StringBuilder data = new StringBuilder();
        VisibleAnswer answer = new VisibleAnswer(progress);
        int summaryChars = 0;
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
            if ("response.output_text.delta".equals(type)) answer.add(e.get("delta"));
            if (progress != null && "response.output_item.added".equals(type) && e.get("item") instanceof Map
                    && "reasoning".equals(map(e.get("item")).get("type"))) {
                progress.emit("phase", "thinking");
            }
            // Only the provider's public summary event is displayable. Ignore reasoning text,
            // encrypted_content, tool arguments, annotations and all unknown event types.
            if (progress != null && "response.reasoning_summary_text.delta".equals(type)
                    && e.get("delta") instanceof String && summaryChars < 16000) {
                String delta = (String)e.get("delta");
                if (delta.length() > 16000 - summaryChars) delta = delta.substring(0, 16000 - summaryChars);
                if (!delta.isEmpty()) progress.emit("summary", delta);
                summaryChars += delta.length();
            }
            if ("response.completed".equals(type)) {
                if (response.containsKey("status") && !"completed".equals(response.get("status"))) throw invalid();
                if (answer.received == 0 && response.get("output") instanceof List) {
                    for (Object item : list(response.get("output"))) {
                        Map<?,?> m = map(item);
                        if (m.containsKey("type") && !"message".equals(m.get("type"))) continue;
                        if (m.containsKey("role") && !"assistant".equals(m.get("role"))) continue;
                        Object parts = m.get("content");
                        if (!(parts instanceof List)) continue;
                        for (Object part : list(parts)) {
                            if ("output_text".equals(map(part).get("type"))) answer.add(map(part).get("text"));
                        }
                    }
                }
                return answer.complete();
            }
        }
        throw new IOException("ChatGPT stream ended before completion.");
    }

    // Keep an incomplete marker across SSE boundaries. Never expose a hidden span in a partial packet.
    private static final class VisibleAnswer {
        final StringBuilder answer = new StringBuilder();
        final Progress progress;
        String pending = "";
        boolean hidden;
        int received;

        VisibleAnswer(Progress progress) { this.progress = progress; }

        void add(Object value) throws IOException {
            if (!(value instanceof String) || (received += ((String)value).length()) > MAX_ANSWER) throw invalid();
            String text = pending + value;
            pending = "";
            int before = answer.length();
            for (int i = 0; i < text.length(); i++) {
                if (text.charAt(i) == '<') {
                    String tag = hidden ? "</think>" : "<think>";
                    int n = Math.min(tag.length(), text.length() - i);
                    if (text.regionMatches(true, i, tag, 0, n)) {
                        if (n < tag.length()) {
                            pending = text.substring(i);
                            break;
                        }
                        hidden = !hidden;
                        i += n - 1;
                        continue;
                    }
                }
                if (!hidden) answer.append(text.charAt(i));
            }
            if (progress != null && before != answer.length()) progress.emit("delta", answer.substring(before));
        }

        String complete() throws IOException {
            if (!hidden && !pending.isEmpty()) {
                answer.append(pending);
                if (progress != null) progress.emit("delta", pending);
            }
            if (answer.toString().trim().isEmpty()) throw invalid();
            return answer.toString();
        }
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
