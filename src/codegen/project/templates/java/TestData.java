package __PACKAGE__.support;

import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The data of one scenario. Text in feature files can use ${names}: values
 * from the "test data" table, values saved from an API answer, and made-up
 * data such as ${fake.email}, ${unique} or ${date:+3d}. A made-up value stays
 * the same for the whole scenario.
 */
public class TestData {
    private static final Pattern NAME = Pattern.compile("\\$\\{([^{}]+)}");
    private static final Pattern ESCAPE = Pattern.compile("\\\\(u[0-9a-fA-F]{4}|[\\\\\"nrt])");
    private static final String LETTERS = "abcdefghijklmnopqrstuvwxyz";
    private static final String DIGITS = "0123456789";

    private final Map<String, String> values = new HashMap<>();
    private final Map<String, String> made = new HashMap<>();

    /** The "test data" table. An environment variable TEST_NAME replaces the value of name. */
    public void fromTable(Map<String, String> table) {
        table.forEach((name, value) -> {
            String variable = "TEST_" + name.replaceAll("([a-z])([A-Z])", "$1_$2").replaceAll("\\W+", "_").toUpperCase();
            values.put(name, Settings.get(variable, value == null ? "" : unescape(value)));
        });
    }

    public void set(String name, String value) {
        values.put(name, value);
    }

    /** Text from a feature file: escapes (\n, \", \u00e9) and ${names} filled in. */
    public String text(String written) {
        return resolve(unescape(written));
    }

    /** Fills in ${names}. A name nobody knows is left as it is. */
    public String resolve(String text) {
        return replace(text, name -> values.containsKey(name) ? replace(values.get(name), this::make) : make(name));
    }

    /** A password or other secret: only ever read from the environment or the .env file. */
    public String secret(String name) {
        String v = Settings.get(name, null);
        if (v == null) throw new IllegalStateException("The secret " + name + " is not set. Set the environment variable " + name + ", or add " + name + "=... to the .env file.");
        return v;
    }

    private static String replace(String text, java.util.function.Function<String, String> value) {
        Matcher m = NAME.matcher(text);
        StringBuilder out = new StringBuilder();
        while (m.find()) {
            String v = value.apply(m.group(1));
            m.appendReplacement(out, Matcher.quoteReplacement(v == null ? m.group() : v));
        }
        return m.appendTail(out).toString();
    }

    private static String unescape(String s) {
        Matcher m = ESCAPE.matcher(s);
        StringBuilder out = new StringBuilder();
        while (m.find()) {
            String e = m.group(1);
            String v = switch (e.charAt(0)) {
                case 'n' -> "\n";
                case 'r' -> "\r";
                case 't' -> "\t";
                case 'u' -> String.valueOf((char) Integer.parseInt(e.substring(1), 16));
                default -> e;
            };
            m.appendReplacement(out, Matcher.quoteReplacement(v));
        }
        return m.appendTail(out).toString();
    }

    // ---- made-up data

    private String make(String expression) {
        if (expression.startsWith("secret.")) return secret(expression.substring(7));
        String known = made.get(expression);
        if (known != null) return known;
        String[] main = expression.split("#", 2);
        String person = main.length > 1 ? main[1] : "";
        String[] parts = main[0].split(":", 2);
        String arg = parts.length > 1 ? parts[1] : "";
        String v = generate(parts[0], arg, person);
        if (v != null) made.put(expression, v);
        return v;
    }

    private String generate(String name, String arg, String person) {
        return switch (name) {
            case "unique" -> random(8, LETTERS + DIGITS);
            case "uuid" -> UUID.randomUUID().toString();
            case "timestamp" -> String.valueOf(System.currentTimeMillis());
            case "date" -> date(arg);
            case "random.int" -> {
                String[] range = arg.isEmpty() ? new String[] {"0", "100"} : arg.split(":");
                long from = Long.parseLong(range[0].trim());
                long to = range.length > 1 ? Long.parseLong(range[1].trim()) : 100;
                yield String.valueOf(ThreadLocalRandom.current().nextLong(from, to + 1));
            }
            case "random.digits" -> random(arg.isEmpty() ? 6 : Integer.parseInt(arg), DIGITS);
            case "random.string" -> random(arg.isEmpty() ? 8 : Integer.parseInt(arg), LETTERS + DIGITS);
            case "random.pick" -> pick(arg.split("\\|"));
            case "fake.firstName" -> person("first", person);
            case "fake.lastName" -> person("last", person);
            case "fake.fullName" -> person("first", person) + " " + person("last", person);
            case "fake.email" -> (person("first", person) + "." + person("last", person) + "." + person("tag", person)).toLowerCase() + "@example.com";
            case "fake.username" -> (person("first", person) + "_" + person("tag", person)).toLowerCase();
            case "fake.password" -> random(1, LETTERS.toUpperCase()) + random(7, LETTERS) + random(3, DIGITS) + "!";
            case "fake.phone" -> "+1 " + random(3, "23456789") + "-555-01" + random(2, DIGITS);
            case "fake.company" -> pick("Acme", "Globex", "Initech", "Umbrella", "Hooli") + " " + pick("Ltd", "Inc", "GmbH", "LLC");
            case "fake.street" -> random(3, "123456789") + " " + pick("Maple", "Oak", "Cedar", "Lake", "Hill") + " " + pick("Street", "Avenue", "Road");
            case "fake.city" -> pick("Springfield", "Riverton", "Lakeside", "Fairview", "Greenville");
            case "fake.zip" -> random(5, DIGITS);
            case "fake.country" -> pick("Canada", "India", "Germany", "Brazil", "Japan", "Kenya");
            case "fake.word" -> pick("alpha", "bravo", "delta", "nova", "orbit", "pixel", "river");
            case "fake.sentence" -> "The " + pick("quick", "quiet", "bright") + " " + pick("river", "orbit", "pixel") + " " + pick("moves", "glows", "waits") + " today.";
            case "fake.cardNumber" -> "4242424242424242";
            default -> null;
        };
    }

    /** Name, email and user name of one #person belong together. */
    private String person(String part, String person) {
        return made.computeIfAbsent("person." + part + "#" + person, k -> switch (part) {
            case "first" -> pick("Ava", "Liam", "Mia", "Noah", "Zoe", "Arjun", "Sofia", "Kenji", "Amara", "Omar");
            case "last" -> pick("Smith", "Garcia", "Chen", "Patel", "Okafor", "Rossi", "Kim", "Novak", "Silva", "Brown");
            default -> random(6, LETTERS + DIGITS);
        });
    }

    private static String date(String arg) {
        String[] parts = arg.split(":", 2);
        LocalDateTime d = LocalDateTime.now();
        Matcher m = Pattern.compile("^\\s*([+-]?\\d+)\\s*([dwmy]?)\\s*$").matcher(parts[0]);
        if (m.find()) {
            long n = Long.parseLong(m.group(1));
            d = switch (m.group(2)) {
                case "w" -> d.plusWeeks(n);
                case "m" -> d.plusMonths(n);
                case "y" -> d.plusYears(n);
                default -> d.plusDays(n);
            };
        }
        String out = parts.length > 1 ? parts[1] : "YYYY-MM-DD";
        for (String[] t : List.of(new String[] {"YYYY", "yyyy"}, new String[] {"MM", "MM"}, new String[] {"DD", "dd"}, new String[] {"HH", "HH"}, new String[] {"mm", "mm"})) {
            out = out.replace(t[0], d.format(DateTimeFormatter.ofPattern(t[1])));
        }
        return out;
    }

    private static String random(int length, String from) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < length; i++) out.append(from.charAt(ThreadLocalRandom.current().nextInt(from.length())));
        return out.toString();
    }

    private static String pick(String... from) {
        return from[ThreadLocalRandom.current().nextInt(from.length)];
    }
}
