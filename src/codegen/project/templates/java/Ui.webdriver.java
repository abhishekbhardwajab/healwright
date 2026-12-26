package __PACKAGE__.support;

//#if appium
import io.appium.java_client.AppiumDriver;
import io.appium.java_client.android.AndroidDriver;
import io.appium.java_client.ios.IOSDriver;
//#endif
import java.io.IOException;
import java.net.HttpCookie;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.openqa.selenium.*;
//#if selenium
import org.openqa.selenium.chrome.ChromeDriver;
import org.openqa.selenium.chrome.ChromeOptions;
import org.openqa.selenium.edge.EdgeDriver;
import org.openqa.selenium.edge.EdgeOptions;
import org.openqa.selenium.firefox.FirefoxDriver;
import org.openqa.selenium.firefox.FirefoxOptions;
import org.openqa.selenium.chromium.ChromiumOptions;
import org.openqa.selenium.remote.LocalFileDetector;
//#endif
//#if appium
import org.openqa.selenium.remote.DesiredCapabilities;
//#endif
import org.openqa.selenium.interactions.Actions;
import org.openqa.selenium.interactions.Interactive;
import org.openqa.selenium.interactions.PointerInput;
import org.openqa.selenium.interactions.Sequence;
//#if selenium
import org.openqa.selenium.remote.RemoteWebDriver;
//#endif
//#if appium
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;
//#endif

/**
 * Everything the steps do, in one place: finding elements, waiting for them,
 * clicking, typing, checking. Every action waits until the element is ready
 * and every check is repeated until it holds, for UI_TIMEOUT seconds at most.
 * The __WHAT__ starts with the first step that needs it.
 */
public class Ui {
    private static final Map<String, Keys> KEYS = Map.ofEntries(
        Map.entry("Enter", Keys.ENTER), Map.entry("Tab", Keys.TAB), Map.entry("Escape", Keys.ESCAPE), Map.entry("Backspace", Keys.BACK_SPACE),
        Map.entry("Delete", Keys.DELETE), Map.entry("Insert", Keys.INSERT), Map.entry("ArrowUp", Keys.ARROW_UP), Map.entry("ArrowDown", Keys.ARROW_DOWN),
        Map.entry("ArrowLeft", Keys.ARROW_LEFT), Map.entry("ArrowRight", Keys.ARROW_RIGHT), Map.entry("Home", Keys.HOME), Map.entry("End", Keys.END),
        Map.entry("PageUp", Keys.PAGE_UP), Map.entry("PageDown", Keys.PAGE_DOWN), Map.entry("Space", Keys.SPACE), Map.entry("Control", Keys.CONTROL),
        Map.entry("ControlOrMeta", System.getProperty("os.name").startsWith("Mac") ? Keys.META : Keys.CONTROL), Map.entry("Shift", Keys.SHIFT), Map.entry("Alt", Keys.ALT), Map.entry("Meta", Keys.META),
        Map.entry("F1", Keys.F1), Map.entry("F2", Keys.F2), Map.entry("F3", Keys.F3), Map.entry("F4", Keys.F4), Map.entry("F5", Keys.F5), Map.entry("F6", Keys.F6),
        Map.entry("F7", Keys.F7), Map.entry("F8", Keys.F8), Map.entry("F9", Keys.F9), Map.entry("F10", Keys.F10), Map.entry("F11", Keys.F11), Map.entry("F12", Keys.F12));
    //#if appium
    private static final Map<String, Integer> ANDROID_KEYS = Map.ofEntries(
        Map.entry("Home", 3), Map.entry("Enter", 66), Map.entry("Backspace", 67), Map.entry("Delete", 112), Map.entry("Tab", 61), Map.entry("Escape", 111),
        Map.entry("AppSwitch", 187), Map.entry("VolumeUp", 24), Map.entry("VolumeDown", 25), Map.entry("Search", 84));
    //#endif
    /** Inputs whose value cannot be typed key by key in every browser. */
    private static final List<String> SET_BY_SCRIPT = List.of("date", "time", "datetime-local", "month", "week", "color", "range");
    private static final String SET_VALUE = "const [e, v] = arguments; const p = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value'); if (p && p.set) p.set.call(e, v); else e.textContent = v;"
        + " e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));";
    /** Finds elements inside web components (open shadow DOM). */
    private static final String IN_SHADOW = "const [css, xpath] = arguments; const out = new Set(); const walk = (root) => { if (css) root.querySelectorAll(css).forEach((e) => out.add(e));"
        + " else if (root.host) for (const c of root.children) { const r = document.evaluate(xpath.replace(/^\\/\\//, 'descendant-or-self::'), c, null, 7, null); for (let i = 0; i < r.snapshotLength; i++) out.add(r.snapshotItem(i)); }"
        + " root.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) walk(e.shadowRoot); }); }; walk(document); return [...out];";

    private WebDriver driver;
    private boolean nativeApp;
    private Duration timeout = Duration.ofMillis((long) (Double.parseDouble(Settings.get("UI_TIMEOUT", "10")) * 1000));
    private final Map<Integer, String> tabs = new HashMap<>();
    private final Deque<Runnable> cleanUp = new ArrayDeque<>();
    private final List<HttpCookie> cookiesToAdd = new ArrayList<>();
    private String cookieHost;
    /** What to do with the next dialog: null = none expected. */
    private Boolean acceptDialog;
    private long lastAction;
    private String dialogAnswer;
    //#if selenium
    private int width = 1280;
    private int height = 800;
    private Map<String, Object> device;
    private Path downloads;
    private int downloadsSeen;
    //#endif

    // ---------------------------------------------------------------- start and stop

    private WebDriver driver() {
        if (driver == null) {
            driver = start();
            if (!nativeApp) tabs.put(1, driver.getWindowHandle());
        }
        return driver;
    }

    //#if selenium
    private WebDriver start() {
        String remote = Settings.get("SELENIUM_REMOTE_URL", null);
        String browser = Settings.get("BROWSER", "chrome").toLowerCase();
        MutableCapabilities options;
        if (browser.equals("firefox")) {
            FirefoxOptions o = new FirefoxOptions();
            if (Settings.isOn("HEADLESS", true)) o.addArguments("-headless");
            options = o;
        } else if (browser.equals("edge")) options = chromium(new EdgeOptions());
        else options = chromium(new ChromeOptions());
        WebDriver d;
        if (remote != null) {
            RemoteWebDriver r = new RemoteWebDriver(URL(remote), options);
            r.setFileDetector(new LocalFileDetector());
            d = r;
        } else if (options instanceof FirefoxOptions o) d = new FirefoxDriver(o);
        else if (options instanceof EdgeOptions o) d = new EdgeDriver(o);
        else d = new ChromeDriver((ChromeOptions) options);
        if (device == null) {
            // The size of the page, not of the window around it.
            d.manage().window().setSize(new Dimension(width, height));
            List<?> inner = (List<?>) ((JavascriptExecutor) d).executeScript("return [innerWidth, innerHeight];");
            d.manage().window().setSize(new Dimension(2 * width - ((Number) inner.get(0)).intValue(), 2 * height - ((Number) inner.get(1)).intValue()));
        }
        return d;
    }

    private <T extends ChromiumOptions<T>> T chromium(T options) {
        if (Settings.isOn("HEADLESS", true)) options.addArguments("--headless=new");
        for (String arg : Settings.get("CHROME_ARGS", "").split("\\s+")) if (!arg.isEmpty()) options.addArguments(arg);
        if (Settings.get("CHROME_BIN", null) != null) options.setBinary(Settings.get("CHROME_BIN", null));
        try {
            Files.createDirectories(Path.of("target"));
            downloads = Files.createTempDirectory(Path.of("target").toAbsolutePath(), "downloads-");
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
        options.setExperimentalOption("prefs", Map.of("download.default_directory", downloads.toString(), "download.prompt_for_download", false, "profile.password_manager_leak_detection", false));
        if (device != null) options.setExperimentalOption("mobileEmulation", device);
        return options;
    }

    /** The size of the page. Before the first page opens. */
    public void setWindow(int width, int height) {
        this.width = width;
        this.height = height;
    }

    /** Acts as a phone or tablet: screen size, touch and user agent. Before the first page opens. */
    public void useDevice(int width, int height, double scale, String userAgent) {
        device = Map.of("deviceMetrics", Map.of("width", width, "height", height, "pixelRatio", scale, "touch", true, "mobile", true), "userAgent", userAgent);
    }
    //#endif
    //#if appium
    private WebDriver start() {
        return connect("browser");
    }

    /** Starts the app described in capabilities/NAME.json. */
    public void openApp(String name) {
        nativeApp = true;
        driver = connect(name);
    }

    private AppiumDriver connect(String name) {
        Map<String, Object> capabilities = new HashMap<>(json(readFile(Path.of("capabilities", name + ".json"))));
        // APPIUM_CAPABILITIES='{"appium:deviceName": "Pixel 9"}' changes some of them for one run.
        capabilities.putAll(json(Settings.get("APPIUM_CAPABILITIES", "{}")));
        DesiredCapabilities wanted = new DesiredCapabilities(capabilities);
        java.net.URL server = URL(Settings.get("APPIUM_URL", "http://127.0.0.1:4723"));
        String platform = String.valueOf(capabilities.get("platformName"));
        if (platform.equalsIgnoreCase("ios")) return new IOSDriver(server, wanted);
        if (platform.equalsIgnoreCase("android")) return new AndroidDriver(server, wanted);
        return new AppiumDriver(server, wanted);
    }

    private static Map<String, Object> json(String text) {
        return JsonMapper.shared().readValue(text, new TypeReference<Map<String, Object>>() { });
    }

    private static String readFile(Path file) {
        try {
            return Files.readString(file);
        } catch (IOException e) {
            throw new IllegalStateException("Cannot read " + file, e);
        }
    }
    //#endif

    private static java.net.URL URL(String address) {
        try {
            return URI.create(address).toURL();
        } catch (IOException e) {
            throw new IllegalArgumentException("Not an address: " + address, e);
        }
    }

    public void close() {
        if (driver != null) driver.quit();
        driver = null;
    }

    public byte[] failurePicture() {
        try {
            return driver == null ? null : ((TakesScreenshot) driver).getScreenshotAs(OutputType.BYTES);
        } catch (WebDriverException e) {
            return null;
        }
    }

    // ---------------------------------------------------------------- finding and waiting

    /** The elements that match now, in the right frame. */
    private List<WebElement> findAll(Element el) {
        WebDriver d = driver();
        if (!nativeApp) {
            d.switchTo().defaultContent();
            for (By frame : el.frames()) d.switchTo().frame(d.findElement(frame));
        }
        List<WebElement> found = d.findElements(el.by());
        if (found.isEmpty() && el.shadow()) found = inShadowDom(el.by());
        if (el.index() >= 0) return found.size() > el.index() ? List.of(found.get(el.index())) : List.of();
        return found;
    }

    @SuppressWarnings("unchecked")
    private List<WebElement> inShadowDom(By by) {
        By.Remotable.Parameters p = ((By.Remotable) by).getRemoteParameters();
        boolean css = p.using().equals("css selector");
        return (List<WebElement>) script(IN_SHADOW, css ? p.value() : null, css ? null : p.value());
    }

    /**
     * The element, or, when its locator has found nothing for a while, what its
     * backup locator finds: a small change in the page does not break the test.
     */
    private WebElement find(Element el, long since) {
        List<WebElement> found = findAll(el);
        if (found.isEmpty() && el.backup() != null && System.nanoTime() - since > timeout.toNanos() / 3) {
            found = driver().findElements(el.backup());
            if (!found.isEmpty()) System.out.println("Please check the locator of " + el + ": it finds nothing. Used its backup " + el.backup());
        }
        if (found.isEmpty()) throw new NoSuchElementException("not on the " + (nativeApp ? "screen" : "page"));
        if (found.size() > 1) for (WebElement e : found) if (e.isDisplayed()) return e;
        return found.get(0);
    }

    /** Does something with an element as soon as it is ready for it. */
    private void with(Element el, String what, Consumer<WebElement> action) {
        long start = System.nanoTime();
        long end = start + timeout.toNanos();
        while (true) {
            try {
                action.accept(find(el, start));
                break;
            } catch (NotFoundException | StaleElementReferenceException | InvalidElementStateException e) {
                // Not there yet, covered, moving or just redrawn: try again until the time is up.
                if (System.nanoTime() > end) throw new AssertionError("Could not " + what + " " + el + " within " + seconds() + ": " + reason(e), e);
                sleep(100);
            }
        }
        lastAction = System.nanoTime();
        answerDialog();
    }

    /** Repeats a check until it holds. */
    private void eventually(String what, BooleanSupplier check, java.util.function.Supplier<String> actual) {
        long end = System.nanoTime() + timeout.toNanos();
        while (true) {
            try {
                if (check.getAsBoolean()) return;
            } catch (NotFoundException | StaleElementReferenceException | JavascriptException e) {
                // the page is still changing
            }
            if (System.nanoTime() > end) {
                String last = actual.get();
                throw new AssertionError(what + " (waited " + seconds() + ")" + (last == null ? "" : "; it was: " + last));
            }
            sleep(100);
        }
    }

    private static String reason(Exception e) {
        return e.getMessage().lines().findFirst().orElse("").replaceAll(";? For documentation on this error.*", "");
    }

    private String seconds() {
        return timeout.toMillis() / 1000.0 + " s";
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
        }
    }

    private Object script(String js, Object... args) {
        return ((JavascriptExecutor) driver()).executeScript(js, args);
    }

    /** Runs steps with a longer (or shorter) wait. */
    public void withTimeout(int ms, Runnable steps) {
        Duration before = timeout;
        timeout = Duration.ofMillis(ms);
        try {
            steps.run();
        } finally {
            timeout = before;
        }
    }

    /** Runs steps that may fail, such as closing a banner that is not always there. */
    public void optionally(Runnable steps) {
        try {
            steps.run();
        } catch (AssertionError | WebDriverException e) {
            System.out.println("Skipped an optional step: " + e.getMessage().lines().findFirst().orElse(""));
        }
    }

    /** Runs steps when the scenario ends, even after a failure. */
    public void atTheEnd(Runnable steps) {
        cleanUp.push(steps);
    }

    public void runCleanUp() {
        while (!cleanUp.isEmpty()) cleanUp.pop().run();
    }

    // ---------------------------------------------------------------- pages

    /** Opens an address. "/login" is a page of BASE_URL. */
    public void open(String address) {
        String url = fullAddress(address);
        settle();
        driver().get(url);
        if (addWaitingCookies()) driver().get(url);
    }

    /** A click may just have started to load a page (signing in, for example): let that finish first. */
    private void settle() {
        long since = (System.nanoTime() - lastAction) / 1_000_000;
        if (driver == null || since > 300) return;
        sleep(300 - since);
        waitForPage();
    }

    public String fullAddress(String address) {
        if (!address.startsWith("/")) return address;
        String base = Settings.get("BASE_URL", null);
        if (base == null) throw new IllegalStateException("BASE_URL is not set (settings.env)");
        return base.replaceAll("/+$", "") + address;
    }

    public void goBack() {
        driver().navigate().back();
    }

    public void goForward() {
        driver().navigate().forward();
    }

    public void reload() {
        driver().navigate().refresh();
    }

    public void waitForPage() {
        eventually("The page did not finish loading", () -> "complete".equals(script("return document.readyState;")), () -> null);
    }

    public void pause(int ms) {
        sleep(ms);
    }

    // ---------------------------------------------------------------- mouse and touch

    public void click(Element el) {
        with(el, "click", WebElement::click);
    }

    public void clickHolding(Element el, List<String> keys) {
        with(el, "click", e -> {
            Actions a = new Actions(driver());
            keys.forEach(k -> a.keyDown(KEYS.get(k)));
            a.click(e);
            keys.forEach(k -> a.keyUp(KEYS.get(k)));
            a.perform();
        });
    }

    public void tap(Element el) {
        click(el);
    }

    public void doubleClick(Element el) {
        with(el, "double-click", e -> {
            if (nativeApp) {
                touch(center(e), center(e), 50);
                touch(center(e), center(e), 50);
            } else new Actions(driver()).doubleClick(intoView(e)).perform();
        });
    }

    /** In an app: press and hold. */
    public void rightClick(Element el) {
        with(el, "right-click", e -> {
            if (nativeApp) touch(center(e), center(e), 1000);
            else new Actions(driver()).contextClick(intoView(e)).perform();
        });
    }

    public void hover(Element el) {
        with(el, "hover over", e -> new Actions(driver()).moveToElement(intoView(e)).perform());
    }

    public void drag(Element el, Element onto) {
        with(el, "drag", from -> {
            WebElement to = find(onto, System.nanoTime());
            new Actions(driver()).moveToElement(intoView(from)).clickAndHold().pause(Duration.ofMillis(100)).moveToElement(to, 2, 2).moveToElement(to).pause(Duration.ofMillis(100)).release().perform();
        });
    }

    public void scrollTo(int x, int y) {
        script("window.scrollTo(arguments[0], arguments[1]);", x, y);
    }

    public void scrollInside(Element el, int x, int y) {
        with(el, "scroll", e -> script("arguments[0].scrollTo(arguments[1], arguments[2]);", e, x, y));
    }

    /** Moves a finger over the middle of the screen: up, down, left or right. */
    public void swipe(String direction, int distance) {
        Dimension size = driver().manage().window().getSize();
        Point middle = nativeApp ? new Point(size.width / 2, size.height / 2) : point(script("return [innerWidth / 2, innerHeight / 2];"));
        touch(middle, moved(middle, direction, distance), 400);
    }

    public void swipeOn(Element el, String direction, int distance) {
        with(el, "swipe on", e -> {
            Point from = center(nativeApp ? e : intoView(e));
            touch(from, moved(from, direction, distance), 400);
        });
    }

    private static Point moved(Point from, String direction, int by) {
        return switch (direction) {
            case "up" -> new Point(from.x, Math.max(1, from.y - by));
            case "down" -> new Point(from.x, from.y + by);
            case "left" -> new Point(Math.max(1, from.x - by), from.y);
            default -> new Point(from.x + by, from.y);
        };
    }

    private void touch(Point from, Point to, int ms) {
        PointerInput finger = new PointerInput(PointerInput.Kind.TOUCH, "finger");
        Sequence s = new Sequence(finger, 0)
            .addAction(finger.createPointerMove(Duration.ZERO, PointerInput.Origin.viewport(), from.x, from.y))
            .addAction(finger.createPointerDown(0))
            .addAction(finger.createPointerMove(Duration.ofMillis(ms), PointerInput.Origin.viewport(), to.x, to.y))
            .addAction(finger.createPointerUp(0));
        ((Interactive) driver()).perform(List.of(s));
    }

    private Point center(WebElement e) {
        if (!nativeApp) return point(script("const r = arguments[0].getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];", e));
        Rectangle r = e.getRect();
        return new Point(r.x + r.width / 2, r.y + r.height / 2);
    }

    private static Point point(Object xy) {
        List<?> p = (List<?>) xy;
        return new Point(((Number) p.get(0)).intValue(), ((Number) p.get(1)).intValue());
    }

    private WebElement intoView(WebElement e) {
        script("arguments[0].scrollIntoView({ block: 'center', inline: 'center' });", e);
        return e;
    }

    // ---------------------------------------------------------------- keyboard and forms

    /** Replaces what is in a field. */
    public void fill(Element el, String text) {
        with(el, "type into", e -> {
            String type = nativeApp ? "" : String.valueOf(e.getDomProperty("type")).toLowerCase();
            if (SET_BY_SCRIPT.contains(type) || !nativeApp && text.codePoints().anyMatch(c -> c > 0xFFFF || c == '\t')) {
                script(SET_VALUE, e, text);
                return;
            }
            e.clear();
            if (!text.isEmpty()) e.sendKeys(text);
        });
    }

    public void clear(Element el) {
        with(el, "clear", WebElement::clear);
    }

    /** Presses a key or a combination: Enter, Control+A, Shift+ArrowDown. */
    public void press(String keys) {
        //#if appium
        if (nativeApp && (keys.equals("Back") || keys.equals("GoBack") || keys.equals("BrowserBack"))) {
            driver().navigate().back();
            return;
        }
        if (driver() instanceof AndroidDriver && nativeApp && ANDROID_KEYS.containsKey(keys)) {
            script("mobile: pressKey", Map.of("keycode", ANDROID_KEYS.get(keys)));
            return;
        }
        //#endif
        List<CharSequence> parts = keys(keys);
        Actions a = new Actions(driver());
        parts.subList(0, parts.size() - 1).forEach(a::keyDown);
        a.sendKeys(parts.get(parts.size() - 1));
        parts.subList(0, parts.size() - 1).forEach(a::keyUp);
        a.perform();
        answerDialog();
    }

    public void pressIn(Element el, String keys) {
        List<CharSequence> parts = keys(keys);
        with(el, "press " + keys + " in", e -> e.sendKeys(parts.size() == 1 ? parts.get(0) : Keys.chord(parts.toArray(new CharSequence[0]))));
    }

    private static List<CharSequence> keys(String keys) {
        List<CharSequence> out = new ArrayList<>();
        // "Shift++" is Shift and the plus key.
        for (String k : keys.split("\\+(?!$)")) if (!k.isEmpty()) out.add(KEYS.containsKey(k) ? KEYS.get(k) : k);
        return out.isEmpty() ? List.of("+") : out;
    }

    /** Chooses an option of a dropdown, by its text or its value. */
    public void choose(Element el, String option) {
        chooseAll(el, List.of(option));
    }

    public void chooseAll(Element el, List<String> options) {
        with(el, "choose in", e -> {
            Object problem = script("const [e, wanted] = arguments; const hits = new Set(); const all = [...e.options]; const norm = (s) => s.replace(/\\s+/g, ' ').trim();"
                + " for (const w of wanted) { const o = all.find((o) => o.value === w) || all.find((o) => norm(o.label) === norm(w) || norm(o.text) === norm(w)); if (!o) return w; hits.add(o); }"
                + " for (const o of all) if (e.multiple) o.selected = hits.has(o); else if (hits.has(o)) o.selected = true;"
                + " e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return null;", e, options);
            if (problem != null) throw new NoSuchElementException("there is no option \"" + problem + "\"");
        });
    }

    public void tick(Element el) {
        setTicked(el, true);
    }

    public void untick(Element el) {
        setTicked(el, false);
    }

    private void setTicked(Element el, boolean on) {
        with(el, on ? "tick" : "untick", e -> {
            if (isTicked(e) == on) return;
            try {
                e.click();
            } catch (ElementNotInteractableException hidden) {
                // A styled checkbox often hides the real one.
                if (nativeApp) throw hidden;
                script("arguments[0].click();", e);
            }
            if (isTicked(e) != on) throw new InvalidElementStateException("clicking it did not change it");
        });
    }

    private boolean isTicked(WebElement e) {
        if (nativeApp) return "true".equals(attribute(e, "checked")) || "1".equals(attribute(e, "value"));
        return Boolean.TRUE.equals(script("const e = arguments[0]; return e.checked === true || e.getAttribute('aria-checked') === 'true';", e));
    }

    /** Attaches a file from the test-files folder. */
    public void attach(Element el, String file) {
        attachAll(el, List.of(file));
    }

    public void attachAll(Element el, List<String> files) {
        String paths = files.stream().map(f -> {
            Path p = Path.of("test-files", f).toAbsolutePath();
            if (!Files.exists(p)) throw new IllegalStateException("Put the file " + f + " in the test-files folder");
            return p.toString();
        }).collect(Collectors.joining("\n"));
        with(el, "attach a file to", e -> e.sendKeys(paths));
    }

    // ---------------------------------------------------------------- tabs and dialogs

    /** Waits for the tab the last step opened, and works in it from now on. */
    public void newTab(int number) {
        eventually("No new tab opened", () -> {
            for (String handle : driver().getWindowHandles()) {
                if (tabs.containsValue(handle)) continue;
                tabs.put(number, handle);
                return true;
            }
            return false;
        }, () -> null);
        switchToTab(number);
    }

    public void switchToTab(int number) {
        if (!tabs.containsKey(number) && number > 1) {
            newTab(number);
            return;
        }
        driver().switchTo().window(tabs.get(number));
    }

    public void closeTab(int number) {
        switchToTab(number);
        driver().close();
        tabs.remove(number);
        driver().switchTo().window(tabs.containsKey(1) ? tabs.get(1) : tabs.values().iterator().next());
    }

    public void acceptNextDialog() {
        acceptDialog = true;
        dialogAnswer = null;
    }

    public void answerNextDialog(String answer) {
        acceptDialog = true;
        dialogAnswer = answer;
    }

    public void dismissNextDialog() {
        acceptDialog = false;
    }

    /** After an action: answers the dialog that a step announced. */
    private void answerDialog() {
        if (acceptDialog == null) return;
        boolean accept = acceptDialog;
        acceptDialog = null;
        Alert[] open = new Alert[1];
        eventually("No dialog opened", () -> {
            open[0] = driver().switchTo().alert();
            return true;
        }, () -> null);
        if (accept && dialogAnswer != null) open[0].sendKeys(dialogAnswer);
        if (accept) open[0].accept();
        else open[0].dismiss();
    }

    // ---------------------------------------------------------------- checks

    public void checkVisible(Element el) {
        long start = System.nanoTime();
        eventually("Expected to see " + el, () -> findAll(el).stream().anyMatch(WebElement::isDisplayed) || find(el, start).isDisplayed(), () -> null);
    }

    public void checkHidden(Element el) {
        eventually("Expected not to see " + el, () -> {
            try {
                return findAll(el).stream().noneMatch(WebElement::isDisplayed);
            } catch (NotFoundException e) {
                return true; // its frame is gone
            }
        }, () -> null);
    }

    public void checkEnabled(Element el, boolean enabled) {
        long start = System.nanoTime();
        eventually("Expected " + el + " to be " + (enabled ? "enabled" : "disabled"), () -> find(el, start).isEnabled() == enabled, () -> null);
    }

    public void checkTicked(Element el, boolean ticked) {
        long start = System.nanoTime();
        eventually("Expected " + el + (ticked ? "" : " not") + " to be ticked", () -> isTicked(find(el, start)) == ticked, () -> null);
    }

    /** how: is, contains, matches (a regular expression), and "is not", "does not contain", "does not match". */
    public void checkText(Element el, String how, String expected) {
        checkEach(el, "the text of " + el, how, normal(expected), e -> {
            // What is on the screen (CSS may change capitals), and what is in the page.
            String shown = normal(e.getText());
            return nativeApp ? List.of(shown) : List.of(normal((String) script("return arguments[0].textContent;", e)), shown);
        });
    }

    public void checkValue(Element el, String how, String expected) {
        checkEach(el, "the value of " + el, how, expected, e -> {
            String v = nativeApp ? attribute(e, "value") : e.getDomProperty("value");
            return List.of(v != null ? v : nativeApp ? e.getText() : "");
        });
    }

    public void checkAttribute(Element el, String name, String how, String expected) {
        checkEach(el, "the " + name + " attribute of " + el, how, expected, e -> {
            String v = nativeApp ? attribute(e, name) : e.getDomAttribute(name);
            return List.of(v == null ? "" : v);
        });
    }

    public void checkAddress(String how, String expected) {
        String want = how.contains("match") || !expected.startsWith("/") ? expected : fullAddress(expected);
        check("the address", how, want, () -> List.of(driver().getCurrentUrl()));
    }

    public void checkTitle(String how, String expected) {
        check("the page title", how, normal(expected), () -> List.of(normal(driver().getTitle())));
    }

    public void checkCount(Element el, boolean equal, int count) {
        int[] last = {0};
        eventually("Expected the number of " + el + (equal ? "" : " not") + " to be " + count, () -> {
            last[0] = findAll(el).size();
            return (last[0] == count) == equal;
        }, () -> String.valueOf(last[0]));
    }

    private void checkEach(Element el, String what, String how, String expected, java.util.function.Function<WebElement, List<String>> read) {
        long start = System.nanoTime();
        check(what, how, expected, () -> read.apply(find(el, start)));
    }

    private void check(String what, String how, String expected, java.util.function.Supplier<List<String>> read) {
        boolean not = how.contains("not");
        String[] last = {null};
        eventually("Expected that " + what + " " + how + " \"" + expected + "\"", () -> {
            List<String> actual = read.get();
            last[0] = "\"" + actual.get(0) + "\"";
            return actual.stream().anyMatch(a -> how.contains("contain") ? a.contains(expected) : how.contains("match") ? Pattern.compile(expected).matcher(a).find() : a.equals(expected)) != not;
        }, () -> last[0] == null ? "not found" : last[0]);
    }

    private static String normal(String s) {
        return s == null ? "" : s.replace('\u00a0', ' ').trim().replaceAll("\\s+", " ");
    }

    private static String attribute(WebElement e, String name) {
        try {
            return e.getAttribute(name);
        } catch (WebDriverException unknown) {
            return null;
        }
    }

    //#if selenium
    /** A file finished downloading since the last check. */
    public void checkDownload() {
        int[] count = {0};
        eventually("No file was downloaded", () -> {
            try (Stream<Path> files = Files.list(downloads)) {
                count[0] = (int) files.filter(f -> !f.toString().matches(".*\\.(crdownload|tmp|part)")).count();
            } catch (IOException e) {
                return false;
            }
            return count[0] > downloadsSeen;
        }, () -> null);
        downloadsSeen = count[0];
    }
    //#endif

    // ---------------------------------------------------------------- pictures

    /** Saves target/screenshots/NAME.png. */
    public void screenshot(String name) {
        save(name, ((TakesScreenshot) driver()).getScreenshotAs(OutputType.BYTES));
    }

    public void screenshotOf(Element el, String name) {
        with(el, "take a picture of", e -> save(name, e.getScreenshotAs(OutputType.BYTES)));
    }

    private static void save(String name, byte[] png) {
        try {
            Path file = Path.of("target", "screenshots", name.replaceAll("[^\\w.-]+", "-") + ".png");
            Files.createDirectories(file.getParent());
            Files.write(file, png);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    // ---------------------------------------------------------------- cookies (shared with Api)

    public String cookiesFor(String url) {
        String host = URI.create(url).getHost();
        String here = driver == null || nativeApp ? null : URI.create(driver.getCurrentUrl()).getHost();
        if (!Objects.equals(host, here)) return cookiesToAdd.stream().map(c -> c.getName() + "=" + c.getValue()).collect(Collectors.joining("; "));
        return driver.manage().getCookies().stream().map(c -> c.getName() + "=" + c.getValue()).collect(Collectors.joining("; "));
    }

    /** Cookies an API answer set: a sign-in through the API signs in the browser too. */
    public void addCookies(String url, List<String> setCookie) {
        if (setCookie.isEmpty()) return;
        cookieHost = URI.create(url).getHost();
        for (String line : setCookie) for (HttpCookie c : HttpCookie.parse("Set-Cookie: " + line)) {
            cookiesToAdd.removeIf(x -> x.getName().equals(c.getName()));
            cookiesToAdd.add(c);
        }
        if (driver != null) addWaitingCookies();
    }

    /** A browser only takes cookies for the site it is on, so they may have to wait for the next page. */
    private boolean addWaitingCookies() {
        if (nativeApp || cookiesToAdd.isEmpty() || !Objects.equals(URI.create(driver.getCurrentUrl()).getHost(), cookieHost)) return false;
        for (HttpCookie c : cookiesToAdd) {
            driver.manage().deleteCookieNamed(c.getName());
            if (c.getMaxAge() != 0) driver.manage().addCookie(new Cookie.Builder(c.getName(), c.getValue()).path(c.getPath() == null ? "/" : c.getPath()).isHttpOnly(c.isHttpOnly()).isSecure(c.getSecure()).build());
        }
        cookiesToAdd.clear();
        return true;
    }
}
