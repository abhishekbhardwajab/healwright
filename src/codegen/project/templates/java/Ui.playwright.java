package __PACKAGE__.support;

import static com.microsoft.playwright.assertions.PlaywrightAssertions.assertThat;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.microsoft.playwright.*;
import com.microsoft.playwright.assertions.LocatorAssertions;
import com.microsoft.playwright.assertions.PageAssertions;
import com.microsoft.playwright.options.BoundingBox;
import com.microsoft.playwright.options.Cookie;
import com.microsoft.playwright.options.KeyboardModifier;
import com.microsoft.playwright.options.LoadState;
import com.microsoft.playwright.options.MouseButton;
import com.microsoft.playwright.options.WaitForSelectorState;
import java.net.HttpCookie;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/**
 * Everything the steps do, in one place: opening pages, clicking, typing,
 * checking. Playwright waits until an element is ready and repeats a check
 * until it holds, for UI_TIMEOUT seconds at most. The browser starts with the
 * first step that needs it.
 */
public class Ui {
    private Playwright playwright;
    private Browser browser;
    private BrowserContext context;
    private final Browser.NewContextOptions options = new Browser.NewContextOptions().setViewportSize(1280, 800);
    private boolean touch;
    private double timeout = Double.parseDouble(Settings.get("UI_TIMEOUT", "10")) * 1000;
    private final Map<Integer, Page> tabs = new HashMap<>();
    private int current = 1;
    private final Deque<Runnable> cleanUp = new ArrayDeque<>();
    private final List<Consumer<BrowserContext>> networkRules = new ArrayList<>();
    private final Map<String, Integer> requests = new HashMap<>();
    private int downloads;
    /** What to do with the next dialog: null = none expected. */
    private Boolean acceptDialog;
    private String dialogAnswer;

    // ---------------------------------------------------------------- start and stop

    private BrowserContext context() {
        if (context != null) return context;
        playwright = Playwright.create();
        String name = Settings.get("BROWSER", "chromium").toLowerCase();
        BrowserType type = name.equals("firefox") ? playwright.firefox() : name.equals("webkit") ? playwright.webkit() : playwright.chromium();
        BrowserType.LaunchOptions launch = new BrowserType.LaunchOptions().setHeadless(Settings.isOn("HEADLESS", true));
        // An installed browser instead of the one Playwright downloads: BROWSER=chrome or edge, or CHROME_BIN=/path/to/chrome.
        if (name.equals("chrome")) launch.setChannel("chrome");
        if (name.equals("edge")) launch.setChannel("msedge");
        if (type == playwright.chromium() && Settings.get("CHROME_BIN", null) != null) launch.setExecutablePath(Path.of(Settings.get("CHROME_BIN", null)));
        String args = Settings.get("CHROME_ARGS", "").trim();
        if (type == playwright.chromium() && !args.isEmpty()) launch.setArgs(List.of(args.split("\\s+")));
        browser = type.launch(launch);
        if (type == playwright.firefox()) options.setIsMobile(false);
        context = browser.newContext(options);
        context.setDefaultTimeout(timeout);
        networkRules.forEach(r -> r.accept(context));
        context.onPage(page -> {
            page.onDownload(d -> downloads++);
            page.onDialog(this::answerDialog);
        });
        tabs.put(1, context.newPage());
        return context;
    }

    private Page page() {
        context();
        return tabs.get(current);
    }

    /**
     * The element, or, when its locator finds nothing for a while, what its
     * backup locator finds: a small change in the page does not break the test.
     */
    private Locator at(Element el) {
        Locator main = el.locator().apply(page());
        if (el.backup() == null || main.count() > 0) return main;
        try {
            main.first().waitFor(new Locator.WaitForOptions().setState(WaitForSelectorState.ATTACHED).setTimeout(timeout / 3));
            return main;
        } catch (TimeoutError e) {
            Locator backup = el.backup().apply(page());
            if (backup.count() != 1) return main;
            System.out.println("Please check the locator of " + el + ": it finds nothing. Used its backup.");
            return backup;
        }
    }

    /** The size of the page. Before the first page opens. */
    public void setWindow(int width, int height) {
        options.setViewportSize(width, height);
    }

    /** Acts as a phone or tablet: screen size, touch and user agent. Before the first page opens. */
    public void useDevice(int width, int height, double scale, String userAgent) {
        options.setViewportSize(width, height).setDeviceScaleFactor(scale).setUserAgent(userAgent).setIsMobile(true).setHasTouch(true);
        touch = true;
    }

    public void close() {
        if (playwright != null) playwright.close();
        playwright = null;
    }

    public byte[] failurePicture() {
        try {
            return context == null ? null : page().screenshot();
        } catch (PlaywrightException e) {
            return null;
        }
    }

    // ---------------------------------------------------------------- waiting

    private void eventually(String what, BooleanSupplier check) {
        long end = System.nanoTime() + (long) (timeout * 1_000_000);
        while (!check.getAsBoolean()) {
            if (System.nanoTime() > end) throw new AssertionError(what + " (waited " + timeout / 1000 + " s)");
            page().waitForTimeout(100);
        }
    }

    /** Runs steps with a longer (or shorter) wait. */
    public void withTimeout(int ms, Runnable steps) {
        double before = timeout;
        timeout = ms;
        context().setDefaultTimeout(timeout);
        try {
            steps.run();
        } finally {
            timeout = before;
            context().setDefaultTimeout(timeout);
        }
    }

    /** Runs steps that may fail, such as closing a banner that is not always there. */
    public void optionally(Runnable steps) {
        try {
            steps.run();
        } catch (AssertionError | PlaywrightException e) {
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
        page().navigate(fullAddress(address));
    }

    public String fullAddress(String address) {
        if (!address.startsWith("/")) return address;
        String base = Settings.get("BASE_URL", null);
        if (base == null) throw new IllegalStateException("BASE_URL is not set (settings.env)");
        return base.replaceAll("/+$", "") + address;
    }

    public void goBack() {
        page().goBack();
    }

    public void goForward() {
        page().goForward();
    }

    public void reload() {
        page().reload();
    }

    public void waitForPage() {
        page().waitForLoadState();
    }

    public void pause(int ms) {
        page().waitForTimeout(ms);
    }

    // ---------------------------------------------------------------- mouse and touch

    public void click(Element el) {
        at(el).click();
    }

    public void clickHolding(Element el, List<String> keys) {
        at(el).click(new Locator.ClickOptions().setModifiers(keys.stream().map(k -> KeyboardModifier.valueOf(k.toUpperCase())).toList()));
    }

    public void tap(Element el) {
        if (touch) at(el).tap();
        else at(el).click();
    }

    public void doubleClick(Element el) {
        at(el).dblclick();
    }

    public void rightClick(Element el) {
        at(el).click(new Locator.ClickOptions().setButton(MouseButton.RIGHT));
    }

    public void hover(Element el) {
        at(el).hover();
    }

    public void drag(Element el, Element onto) {
        at(el).dragTo(at(onto));
    }

    public void scrollTo(int x, int y) {
        page().evaluate("([x, y]) => window.scrollTo(x, y)", List.of(x, y));
    }

    public void scrollInside(Element el, int x, int y) {
        at(el).evaluate("(e, [x, y]) => e.scrollTo(x, y)", List.of(x, y));
    }

    /** Moves a finger over the middle of the screen: up, down, left or right. */
    public void swipe(String direction, int distance) {
        List<?> size = (List<?>) page().evaluate("[innerWidth, innerHeight]");
        swipe(((Number) size.get(0)).doubleValue() / 2, ((Number) size.get(1)).doubleValue() / 2, direction, distance);
    }

    public void swipeOn(Element el, String direction, int distance) {
        at(el).scrollIntoViewIfNeeded();
        BoundingBox b = at(el).boundingBox();
        swipe(b.x + b.width / 2, b.y + b.height / 2, direction, distance);
    }

    /** Real touch input, sent the way a phone does (Chromium only). */
    private void swipe(double x, double y, String direction, int distance) {
        double dx = direction.equals("left") ? -distance : direction.equals("right") ? distance : 0;
        double dy = direction.equals("up") ? -distance : direction.equals("down") ? distance : 0;
        CDPSession cdp = page().context().newCDPSession(page());
        finger(cdp, "touchStart", x, y);
        for (int i = 1; i <= 15; i++) {
            finger(cdp, "touchMove", Math.max(1, x + dx * i / 15), Math.max(1, y + dy * i / 15));
            page().waitForTimeout(16);
        }
        page().waitForTimeout(120); // hold still before lifting, or the page keeps sliding
        finger(cdp, "touchEnd", -1, -1);
        cdp.detach();
    }

    private static void finger(CDPSession cdp, String type, double x, double y) {
        JsonArray points = new JsonArray();
        if (x >= 0) {
            JsonObject p = new JsonObject();
            p.addProperty("x", Math.round(x));
            p.addProperty("y", Math.round(y));
            points.add(p);
        }
        JsonObject event = new JsonObject();
        event.addProperty("type", type);
        event.add("touchPoints", points);
        cdp.send("Input.dispatchTouchEvent", event);
    }

    // ---------------------------------------------------------------- keyboard and forms

    /** Replaces what is in a field. */
    public void fill(Element el, String text) {
        at(el).fill(text);
    }

    public void clear(Element el) {
        at(el).clear();
    }

    /** Presses a key or a combination: Enter, Control+A, Shift+ArrowDown. */
    public void press(String keys) {
        page().keyboard().press(keys.equals("Space") ? " " : keys);
    }

    public void pressIn(Element el, String keys) {
        at(el).press(keys.equals("Space") ? " " : keys);
    }

    /** Chooses an option of a dropdown, by its text or its value. */
    public void choose(Element el, String option) {
        at(el).selectOption(option);
    }

    public void chooseAll(Element el, List<String> options) {
        at(el).selectOption(options.toArray(new String[0]));
    }

    public void tick(Element el) {
        setTicked(at(el), true);
    }

    public void untick(Element el) {
        setTicked(at(el), false);
    }

    private static void setTicked(Locator box, boolean on) {
        box.waitFor(new Locator.WaitForOptions().setState(WaitForSelectorState.ATTACHED));
        if (box.isVisible()) box.setChecked(on);
        else if (box.isChecked() != on) box.evaluate("e => e.click()"); // a styled checkbox often hides the real one
    }

    /** Attaches a file from the test-files folder. */
    public void attach(Element el, String file) {
        attachAll(el, List.of(file));
    }

    public void attachAll(Element el, List<String> files) {
        at(el).setInputFiles(files.stream().map(f -> {
            Path p = Path.of("test-files", f);
            if (!Files.exists(p)) throw new IllegalStateException("Put the file " + f + " in the test-files folder");
            return p;
        }).toArray(Path[]::new));
    }

    // ---------------------------------------------------------------- tabs and dialogs

    /** Waits for the tab the last step opened, and works in it from now on. */
    public void newTab(int number) {
        eventually("No new tab opened", () -> context().pages().stream().anyMatch(p -> !tabs.containsValue(p)));
        tabs.put(number, context().pages().stream().filter(p -> !tabs.containsValue(p)).findFirst().orElseThrow());
        current = number;
        page().waitForLoadState(LoadState.DOMCONTENTLOADED);
    }

    public void switchToTab(int number) {
        if (!tabs.containsKey(number) && number > 1) {
            newTab(number);
            return;
        }
        current = number;
        page().bringToFront();
    }

    public void closeTab(int number) {
        tabs.remove(number).close();
        current = tabs.containsKey(1) ? 1 : tabs.keySet().iterator().next();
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

    /** A dialog nobody announced is dismissed, so the page does not hang. */
    private void answerDialog(Dialog dialog) {
        boolean accept = Boolean.TRUE.equals(acceptDialog);
        acceptDialog = null;
        if (!accept) dialog.dismiss();
        else if (dialogAnswer != null) dialog.accept(dialogAnswer);
        else dialog.accept();
    }

    // ---------------------------------------------------------------- checks

    private LocatorAssertions expect(Element el, String how) {
        LocatorAssertions a = assertThat(at(el));
        return how.contains("not") ? a.not() : a;
    }

    public void checkVisible(Element el) {
        expect(el, "is").isVisible(new LocatorAssertions.IsVisibleOptions().setTimeout(timeout));
    }

    public void checkHidden(Element el) {
        assertThat(el.locator().apply(page())).isHidden(new LocatorAssertions.IsHiddenOptions().setTimeout(timeout));
    }

    public void checkEnabled(Element el, boolean enabled) {
        expect(el, "is").isEnabled(new LocatorAssertions.IsEnabledOptions().setEnabled(enabled).setTimeout(timeout));
    }

    public void checkTicked(Element el, boolean ticked) {
        expect(el, "is").isChecked(new LocatorAssertions.IsCheckedOptions().setChecked(ticked).setTimeout(timeout));
    }

    /** how: is, contains, matches (a regular expression), and "is not", "does not contain", "does not match". */
    public void checkText(Element el, String how, String expected) {
        LocatorAssertions.HasTextOptions o = new LocatorAssertions.HasTextOptions().setTimeout(timeout);
        if (how.contains("contain")) expect(el, how).containsText(expected, new LocatorAssertions.ContainsTextOptions().setTimeout(timeout));
        else if (how.contains("match")) expect(el, how).hasText(Pattern.compile(expected), o);
        else expect(el, how).hasText(expected, o);
    }

    public void checkValue(Element el, String how, String expected) {
        LocatorAssertions.HasValueOptions o = new LocatorAssertions.HasValueOptions().setTimeout(timeout);
        if (how.contains("match")) expect(el, how).hasValue(Pattern.compile(expected), o);
        else expect(el, how).hasValue(expected, o);
    }

    public void checkAttribute(Element el, String name, String how, String expected) {
        LocatorAssertions.HasAttributeOptions o = new LocatorAssertions.HasAttributeOptions().setTimeout(timeout);
        if (how.contains("match")) expect(el, how).hasAttribute(name, Pattern.compile(expected), o);
        else expect(el, how).hasAttribute(name, expected, o);
    }

    public void checkAddress(String how, String expected) {
        PageAssertions a = how.contains("not") ? assertThat(page()).not() : assertThat(page());
        PageAssertions.HasURLOptions o = new PageAssertions.HasURLOptions().setTimeout(timeout);
        if (how.contains("match")) a.hasURL(Pattern.compile(expected), o);
        else a.hasURL(fullAddress(expected), o);
    }

    public void checkTitle(String how, String expected) {
        PageAssertions a = how.contains("not") ? assertThat(page()).not() : assertThat(page());
        PageAssertions.HasTitleOptions o = new PageAssertions.HasTitleOptions().setTimeout(timeout);
        if (how.contains("match")) a.hasTitle(Pattern.compile(expected), o);
        else a.hasTitle(expected, o);
    }

    public void checkCount(Element el, boolean equal, int count) {
        LocatorAssertions a = assertThat(el.locator().apply(page()));
        (equal ? a : a.not()).hasCount(count, new LocatorAssertions.HasCountOptions().setTimeout(timeout));
    }

    /** A file was downloaded since the last check. */
    public void checkDownload() {
        eventually("No file was downloaded", () -> downloads > 0);
        downloads--;
    }

    // ---------------------------------------------------------------- pictures

    /** Saves target/screenshots/NAME.png. */
    public void screenshot(String name) {
        page().screenshot(new Page.ScreenshotOptions().setPath(picture(name)));
    }

    public void screenshotOf(Element el, String name) {
        at(el).screenshot(new Locator.ScreenshotOptions().setPath(picture(name)));
    }

    private static Path picture(String name) {
        return Path.of("target", "screenshots", name.replaceAll("[^\\w.-]+", "-") + ".png");
    }

    // ---------------------------------------------------------------- network
    // address: a pattern such as **/api/orders*, or /a regular expression/. method: GET, POST..., or empty for all.

    public void blockRequests(String address, String method) {
        rule(address, method, Route::abort);
    }

    public void answerRequests(String address, String method, int status, String contentType, String body) {
        rule(address, method, r -> r.fulfill(new Route.FulfillOptions().setStatus(status).setContentType(contentType).setBody(body)));
    }

    public void delayRequests(String address, String method, int ms) {
        rule(address, method, r -> {
            page().waitForTimeout(ms);
            r.fallback();
        });
    }

    public void watchRequests(String address, String method) {
        rule(address, method, Route::fallback);
    }

    public void checkRequested(String address) {
        eventually("No request to " + address + " was made", () -> requests.getOrDefault(address, 0) > 0);
    }

    private void rule(String address, String method, Consumer<Route> then) {
        Consumer<Route> handler = route -> {
            if (!method.isEmpty() && !route.request().method().equals(method)) {
                route.fallback();
                return;
            }
            requests.merge(address, 1, Integer::sum);
            then.accept(route);
        };
        java.util.regex.Matcher regex = Pattern.compile("^/(.+)/([a-z]*)$").matcher(address);
        boolean isRegex = regex.matches();
        Consumer<BrowserContext> install = c -> {
            if (isRegex) c.route(Pattern.compile(regex.group(1), regex.group(2).contains("i") ? Pattern.CASE_INSENSITIVE : 0), handler);
            else c.route(address, handler);
        };
        if (context == null) networkRules.add(install);
        else install.accept(context);
    }

    // ---------------------------------------------------------------- cookies (shared with Api)

    public String cookiesFor(String url) {
        return context().cookies(url).stream().map(c -> c.name + "=" + c.value).collect(Collectors.joining("; "));
    }

    /** Cookies an API answer set: a sign-in through the API signs in the browser too. */
    public void addCookies(String url, List<String> setCookie) {
        URI at = URI.create(url);
        for (String line : setCookie) for (HttpCookie c : HttpCookie.parse("Set-Cookie: " + line)) {
            Cookie cookie = new Cookie(c.getName(), c.getValue()).setDomain(at.getHost()).setPath(c.getPath() == null ? "/" : c.getPath()).setHttpOnly(c.isHttpOnly()).setSecure(c.getSecure());
            if (c.getMaxAge() == 0) cookie.setExpires(1);
            context().addCookies(List.of(cookie));
        }
    }
}
