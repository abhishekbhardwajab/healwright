package __PACKAGE__.support;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;

/**
 * Settings, looked up in this order: environment variables, the .env file
 * (yours, never committed: passwords go there), settings.env (shared defaults).
 */
public final class Settings {
    private static final Map<String, String> FILES = new HashMap<>();

    static {
        load(Path.of("settings.env"));
        load(Path.of(".env"));
    }

    private Settings() {
    }

    private static void load(Path file) {
        if (!Files.exists(file)) return;
        try {
            for (String line : Files.readAllLines(file)) {
                int eq = line.indexOf('=');
                if (eq > 0 && !line.trim().startsWith("#")) FILES.put(line.substring(0, eq).trim(), line.substring(eq + 1).trim());
            }
        } catch (IOException e) {
            throw new IllegalStateException("Cannot read " + file, e);
        }
    }

    /** The setting, or the fallback when it is missing or empty. */
    public static String get(String name, String fallback) {
        String v = System.getenv(name);
        if (v == null) v = FILES.get(name);
        return v == null || v.isEmpty() ? fallback : v;
    }

    public static boolean isOn(String name, boolean fallback) {
        String v = get(name, fallback ? "1" : "0").toLowerCase();
        return !(v.equals("0") || v.equals("false") || v.equals("no"));
    }
}
