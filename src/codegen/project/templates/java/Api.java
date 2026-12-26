package __PACKAGE__.support;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.IntNode;
import tools.jackson.databind.node.LongNode;
import tools.jackson.databind.node.StringNode;

/** Calls the app's API from a scenario, signed in as the browser is (the cookies are shared both ways). */
public class Api {
    private static final Pattern PATH = Pattern.compile("\\[(\\d+)]|\\[\\s*['\"]([^'\"]*)['\"]\\s*]|([^.\\[\\]]+)");
    private final Ui ui;
    private final TestData data;
    private final HttpClient http = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NORMAL).connectTimeout(Duration.ofSeconds(30)).build();
    private HttpResponse<String> answer;
    private long tookMs;

    public Api(Ui ui, TestData data) {
        this.ui = ui;
        this.data = data;
    }

    /** headers: "Name: value". bodyType: json, form, text, or empty to guess. */
    public void send(String method, String address, List<String> headers, String bodyType, String body, boolean withCookies) {
        String url = ui.fullAddress(address);
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url.replace(" ", "%20"))).timeout(Duration.ofSeconds(60));
        boolean typed = false;
        for (String h : headers) {
            String[] nameValue = h.split(":\\s*", 2);
            request.header(nameValue[0].trim(), nameValue[1]);
            typed = typed || nameValue[0].trim().equalsIgnoreCase("content-type");
        }
        boolean sendsBody = !body.isEmpty() && !method.equals("GET") && !method.equals("HEAD");
        if (sendsBody && !typed) {
            boolean json = bodyType.equals("json") || bodyType.isEmpty() && body.trim().matches("(?s)[\\[{].*");
            request.header("Content-Type", json ? "application/json" : bodyType.equals("form") ? "application/x-www-form-urlencoded" : "text/plain");
        }
        if (bodyType.equals("form")) body = encodeForm(body);
        String cookies = withCookies ? ui.cookiesFor(url) : "";
        if (!cookies.isEmpty()) request.header("Cookie", cookies);
        request.method(method, sendsBody ? HttpRequest.BodyPublishers.ofString(body) : HttpRequest.BodyPublishers.noBody());
        long start = System.nanoTime();
        try {
            answer = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        } catch (IOException e) {
            throw new AssertionError(method + " " + url + " failed: " + e, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new AssertionError("interrupted", e);
        }
        tookMs = (System.nanoTime() - start) / 1_000_000;
        if (withCookies) ui.addCookies(url, answer.headers().allValues("set-cookie"));
    }

    private static String encodeForm(String body) {
        StringBuilder out = new StringBuilder();
        for (String pair : body.split("&")) {
            String[] kv = pair.split("=", 2);
            if (out.length() > 0) out.append('&');
            out.append(encode(kv[0])).append('=').append(kv.length > 1 ? encode(kv[1]) : "");
        }
        return out.toString();
    }

    private static String encode(String s) {
        return s.matches(".*%[0-9a-fA-F]{2}.*") ? s : URLEncoder.encode(s.replace('+', ' '), StandardCharsets.UTF_8);
    }

    public void checkOk() {
        if (answer.statusCode() >= 400) throw new AssertionError("The API answered " + answer.statusCode() + ": " + shorten(answer.body()));
    }

    /** kind: status, header, json, body or time. path: the header's name, or data.items[0].id. */
    public void check(String kind, String path, String op, String expected) {
        JsonNode actual = read(kind, path);
        String text = text(actual);
        JsonNode want = parse(expected);
        boolean there = actual != null && !actual.isNull();
        boolean ok = switch (op) {
            case "exists" -> there;
            case "notExists" -> !there;
            case "equals" -> actual != null && same(actual, want, expected);
            case "notEquals" -> actual == null || !same(actual, want, expected);
            case "contains" -> actual != null && contains(actual, want, expected);
            case "notContains" -> actual == null || !contains(actual, want, expected);
            case "matches" -> actual != null && Pattern.compile(expected).matcher(text).find();
            case "lessThan" -> there && Double.parseDouble(text) < Double.parseDouble(expected);
            case "greaterThan" -> there && Double.parseDouble(text) > Double.parseDouble(expected);
            case "length" -> there && (actual.isArray() ? actual.size() : text.length()) == Integer.parseInt(expected);
            default -> throw new IllegalArgumentException("Unknown check " + op);
        };
        if (!ok) throw new AssertionError("API answer: " + kind + (path.isEmpty() ? "" : " " + path) + " " + op + " " + expected + " failed; it was " + (actual == null ? "missing" : shorten(text)));
    }

    /** Keeps a value of the answer: ${name} in later steps. */
    public void save(String name, String from, String path) {
        JsonNode v = read(from, path);
        if (v == null) throw new AssertionError("The API answer has no " + from + " " + path + " to save as " + name);
        data.set(name, text(v));
    }

    private JsonNode read(String kind, String path) {
        return switch (kind) {
            case "status" -> IntNode.valueOf(answer.statusCode());
            case "time" -> LongNode.valueOf(tookMs);
            case "body" -> StringNode.valueOf(answer.body());
            case "header" -> answer.headers().firstValue(path).map(v -> (JsonNode) StringNode.valueOf(v)).orElse(null);
            default -> json(path);
        };
    }

    private JsonNode json(String path) {
        JsonNode at;
        try {
            at = JsonMapper.shared().readTree(answer.body());
        } catch (JacksonException e) {
            return null;
        }
        Matcher m = PATH.matcher(path.trim().replaceFirst("^\\$\\.?", ""));
        while (m.find()) {
            if (at == null || at.isNull()) return null;
            String key = m.group(2) != null ? m.group(2) : m.group(3);
            if ("length".equals(key) && at.isArray()) at = IntNode.valueOf(at.size());
            else if (key == null) at = at.isArray() ? at.get(Integer.parseInt(m.group(1))) : null;
            else at = at.isObject() ? at.get(key) : null;
        }
        return at;
    }

    private static JsonNode parse(String s) {
        try {
            return s.isBlank() ? StringNode.valueOf(s) : JsonMapper.shared().readTree(s);
        } catch (JacksonException e) {
            return StringNode.valueOf(s);
        }
    }

    private static boolean same(JsonNode a, JsonNode want, String raw) {
        return a.equals(want) || text(a).equals(raw);
    }

    private static boolean contains(JsonNode a, JsonNode want, String raw) {
        if (!a.isArray()) return text(a).contains(raw);
        for (JsonNode x : a) if (same(x, want, raw)) return true;
        return false;
    }

    private static String text(JsonNode v) {
        return v == null ? "" : v.isValueNode() ? v.asString() : v.toString();
    }

    private static String shorten(String s) {
        return s.length() > 300 ? s.substring(0, 300) + "..." : s;
    }
}
