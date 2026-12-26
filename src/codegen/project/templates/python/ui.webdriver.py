import re
import sys
##if appium
import json
##else
import tempfile
##endif
import time
from contextlib import contextmanager
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import urlparse

##if appium
from appium import webdriver
from appium.options.common import AppiumOptions
##else
from selenium import webdriver
##endif
from selenium.common.exceptions import (ElementNotInteractableException, InvalidElementStateException, JavascriptException, NoAlertPresentException,
                                        NoSuchElementException, NoSuchFrameException, StaleElementReferenceException, WebDriverException)
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.actions.action_builder import ActionBuilder
from selenium.webdriver.common.actions.pointer_input import PointerInput
from selenium.webdriver.common.keys import Keys
##if selenium
from selenium.webdriver.remote.file_detector import LocalFileDetector
##endif

from support.settings import is_on, setting

KEYS = {
    "Enter": Keys.ENTER, "Tab": Keys.TAB, "Escape": Keys.ESCAPE, "Backspace": Keys.BACKSPACE, "Delete": Keys.DELETE, "Insert": Keys.INSERT,
    "ArrowUp": Keys.ARROW_UP, "ArrowDown": Keys.ARROW_DOWN, "ArrowLeft": Keys.ARROW_LEFT, "ArrowRight": Keys.ARROW_RIGHT,
    "Home": Keys.HOME, "End": Keys.END, "PageUp": Keys.PAGE_UP, "PageDown": Keys.PAGE_DOWN, "Space": Keys.SPACE,
    "Control": Keys.CONTROL, "ControlOrMeta": Keys.META if sys.platform == "darwin" else Keys.CONTROL, "Shift": Keys.SHIFT, "Alt": Keys.ALT, "Meta": Keys.META,
    **{f"F{n}": getattr(Keys, f"F{n}") for n in range(1, 13)},
}
##if appium
ANDROID_KEYS = {"Home": 3, "Enter": 66, "Backspace": 67, "Delete": 112, "Tab": 61, "Escape": 111, "AppSwitch": 187, "VolumeUp": 24, "VolumeDown": 25, "Search": 84}
##endif
# Inputs whose value cannot be typed key by key in every browser.
SET_BY_SCRIPT = ("date", "time", "datetime-local", "month", "week", "color", "range")
SET_VALUE = """const [e, v] = arguments; const p = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value'); if (p && p.set) p.set.call(e, v); else e.textContent = v;
  e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));"""
CHOOSE = r"""const [e, wanted] = arguments; const hits = new Set(); const all = [...e.options]; const norm = (s) => s.replace(/\s+/g, ' ').trim();
  for (const w of wanted) { const o = all.find((o) => o.value === w) || all.find((o) => norm(o.label) === norm(w) || norm(o.text) === norm(w)); if (!o) return w; hits.add(o); }
  for (const o of all) if (e.multiple) o.selected = hits.has(o); else if (hits.has(o)) o.selected = true;
  e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return null;"""
# Finds elements inside web components (open shadow DOM).
IN_SHADOW = r"""const [css, xpath] = arguments; const out = new Set(); const walk = (root) => { if (css) root.querySelectorAll(css).forEach((e) => out.add(e));
  else if (root.host) for (const c of root.children) { const r = document.evaluate(xpath.replace(/^\/\//, 'descendant-or-self::'), c, null, 7, null); for (let i = 0; i < r.snapshotLength; i++) out.add(r.snapshotItem(i)); }
  root.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) walk(e.shadowRoot); }); }; walk(document); return [...out];"""
# Not there yet, covered, moving or just redrawn: worth another try.
PASSING = (NoSuchElementException, NoSuchFrameException, StaleElementReferenceException, InvalidElementStateException, NoAlertPresentException)


class Ui:
    """Everything the steps do, in one place: finding elements, waiting for them,
    clicking, typing, checking. Every action waits until the element is ready
    and every check is repeated until it holds, for UI_TIMEOUT seconds at most.
    The __WHAT__ starts with the first step that needs it."""

    def __init__(self):
        self._browser = None
        self._native_app = False
        self._timeout = float(setting("UI_TIMEOUT", "10"))
        self._tabs = {}
        self._clean_up = []
        self._cookies_to_add = {}
        self._cookie_host = None
        self._next_dialog = None  # what to do with the next dialog: (accept, answer)
        self._last_action = 0
##if selenium
        self._window = (1280, 800)
        self._device = None
        self._downloads = None
        self._downloads_seen = 0
##endif

    # ---------------------------------------------------------------- start and stop

    @property
    def _driver(self):
        if self._browser is None:
            self._browser = self._start()
            self._tabs[1] = self._browser.current_window_handle
        return self._browser

##if selenium
    def _start(self):
        name = setting("BROWSER", "chrome").lower()
        remote = setting("SELENIUM_REMOTE_URL")
        if name == "firefox":
            options = webdriver.FirefoxOptions()
            if is_on("HEADLESS", True):
                options.add_argument("-headless")
        else:
            options = self._chromium(webdriver.EdgeOptions() if name == "edge" else webdriver.ChromeOptions())
        if remote:
            browser = webdriver.Remote(command_executor=remote, options=options)
            browser.file_detector = LocalFileDetector()
        else:
            browser = {"firefox": webdriver.Firefox, "edge": webdriver.Edge}.get(name, webdriver.Chrome)(options=options)
        if not self._device:
            # The size of the page, not of the window around it.
            width, height = self._window
            browser.set_window_size(width, height)
            w, h = browser.execute_script("return [innerWidth, innerHeight];")
            browser.set_window_size(2 * width - w, 2 * height - h)
        return browser

    def _chromium(self, options):
        if is_on("HEADLESS", True):
            options.add_argument("--headless=new")
        for arg in setting("CHROME_ARGS", "").split():
            options.add_argument(arg)
        if setting("CHROME_BIN"):
            options.binary_location = setting("CHROME_BIN")
        Path("reports").mkdir(exist_ok=True)
        self._downloads = Path(tempfile.mkdtemp(prefix="downloads-", dir="reports")).resolve()
        options.add_experimental_option("prefs", {
            "download.default_directory": str(self._downloads), "download.prompt_for_download": False, "profile.password_manager_leak_detection": False})
        if self._device:
            options.add_experimental_option("mobileEmulation", self._device)
        return options

    def set_window(self, width, height):
        """The size of the page. Before the first page opens."""
        self._window = (width, height)

    def use_device(self, width, height, scale, user_agent):
        """Acts as a phone or tablet: screen size, touch and user agent. Before the first page opens."""
        self._device = {"deviceMetrics": {"width": width, "height": height, "pixelRatio": scale, "touch": True, "mobile": True}, "userAgent": user_agent}
##else
    def _start(self):
        return self._connect("browser")

    def open_app(self, name):
        """Starts the app described in capabilities/NAME.json."""
        self._native_app = True
        self._browser = self._connect(name)

    @staticmethod
    def _connect(name):
        capabilities = json.loads(Path("capabilities", f"{name}.json").read_text(encoding="utf-8"))
        # APPIUM_CAPABILITIES='{"appium:deviceName": "Pixel 9"}' changes some of them for one run.
        capabilities.update(json.loads(setting("APPIUM_CAPABILITIES", "{}")))
        return webdriver.Remote(setting("APPIUM_URL", "http://127.0.0.1:4723"), options=AppiumOptions().load_capabilities(capabilities))
##endif

    def close(self):
        if self._browser:
            self._browser.quit()
        self._browser = None

    def failure_picture(self):
        try:
            return self._browser and self._browser.get_screenshot_as_png()
        except WebDriverException:
            return None

    # ---------------------------------------------------------------- finding and waiting

    def _find_all(self, el):
        """The elements that match now, in the right frame."""
        driver = self._driver
        if not self._native_app:
            driver.switch_to.default_content()
            for frame in el.frames:
                driver.switch_to.frame(driver.find_element(*frame))
        found = driver.find_elements(el.by, el.value)
        if not found and el.shadow:
            css = el.by == "css selector"
            found = driver.execute_script(IN_SHADOW, el.value if css else None, None if css else el.value)
        return found if el.index is None else found[el.index:el.index + 1]

    def _find(self, el, since=None):
        """The element, or, when its locator has found nothing for a while, what its
        backup locator finds: a small change in the page does not break the test."""
        found = self._find_all(el)
        if not found and el.backup and since and time.monotonic() - since > self._timeout / 3:
            found = self._driver.find_elements(*el.backup)
            if found:
                print(f"    Please check the locator of {el}: it finds nothing. Used its backup {el.backup[1]}")
        if not found:
            raise NoSuchElementException(f"not on the {'screen' if self._native_app else 'page'}")
        return next((e for e in found if e.is_displayed()), found[0]) if len(found) > 1 else found[0]

    def _with(self, el, what, action):
        """Does something with an element as soon as it is ready for it."""
        start = time.monotonic()
        while True:
            try:
                action(self._find(el, start))
                break
            except PASSING as e:
                if time.monotonic() - start > self._timeout:
                    reason = re.split(r"\n|;? For documentation on this error", e.msg or type(e).__name__)[0]
                    raise AssertionError(f"Could not {what} {el} within {self._timeout:g} s: {reason}") from e
                time.sleep(0.1)
        self._last_action = time.monotonic()
        self._answer_dialog()

    def _eventually(self, what, check, actual=lambda: None):
        """Repeats a check until it holds."""
        end = time.monotonic() + self._timeout
        while True:
            try:
                if check():
                    return
            except (*PASSING, JavascriptException):
                pass  # the page is still changing
            if time.monotonic() > end:
                last = actual()
                raise AssertionError(f"{what} (waited {self._timeout:g} s)" + ("" if last is None else f"; it was: {last}"))
            time.sleep(0.1)

    @contextmanager
    def with_timeout(self, ms):
        """Runs steps with a longer (or shorter) wait."""
        before = self._timeout
        self._timeout = ms / 1000
        try:
            yield
        finally:
            self._timeout = before

    @contextmanager
    def optionally(self):
        """Runs steps that may fail, such as closing a banner that is not always there."""
        try:
            yield
        except (AssertionError, WebDriverException) as e:
            print(f"    Skipped an optional step: {str(e).splitlines()[0]}")

    def at_the_end(self, steps):
        """Runs steps when the scenario ends, even after a failure."""
        self._clean_up.append(steps)

    def run_clean_up(self):
        while self._clean_up:
            self._clean_up.pop()()

    # ---------------------------------------------------------------- pages

    def open(self, address):
        """Opens an address. "/login" is a page of BASE_URL."""
        url = self.full_address(address)
        self._settle()
        self._driver.get(url)
        if self._add_waiting_cookies():
            self._driver.get(url)

    def _settle(self):
        """A click may just have started to load a page (signing in, for example): let that finish first."""
        since = time.monotonic() - self._last_action
        if self._browser and since < 0.3:
            time.sleep(0.3 - since)
            self.wait_for_page()

    def full_address(self, address):
        if not address.startswith("/"):
            return address
        base = setting("BASE_URL")
        assert base, "BASE_URL is not set (settings.env)"
        return base.rstrip("/") + address

    def go_back(self):
        self._driver.back()

    def go_forward(self):
        self._driver.forward()

    def reload(self):
        self._driver.refresh()

    def wait_for_page(self):
        self._eventually("The page did not finish loading", lambda: self._driver.execute_script("return document.readyState;") == "complete")

    def pause(self, ms):
        time.sleep(ms / 1000)

    # ---------------------------------------------------------------- mouse and touch

    def click(self, el):
        self._with(el, "click", lambda e: e.click())

    def click_holding(self, el, keys):
        def action(e):
            chain = ActionChains(self._driver)
            for k in keys:
                chain.key_down(KEYS[k])
            chain.click(e)
            for k in keys:
                chain.key_up(KEYS[k])
            chain.perform()
        self._with(el, "click", action)

    def tap(self, el):
        self.click(el)

    def double_click(self, el):
        def action(e):
            if self._native_app:
                at = self._center(e)
                self._touch(at, at, 50)
                self._touch(at, at, 50)
            else:
                ActionChains(self._driver).double_click(self._into_view(e)).perform()
        self._with(el, "double-click", action)

    def right_click(self, el):
        """In an app: press and hold."""
        def action(e):
            if self._native_app:
                self._touch(self._center(e), self._center(e), 1000)
            else:
                ActionChains(self._driver).context_click(self._into_view(e)).perform()
        self._with(el, "right-click", action)

    def hover(self, el):
        self._with(el, "hover over", lambda e: ActionChains(self._driver).move_to_element(self._into_view(e)).perform())

    def drag(self, el, onto):
        def action(e):
            to = self._find(onto)
            (ActionChains(self._driver).move_to_element(self._into_view(e)).click_and_hold().pause(0.1)
             .move_to_element_with_offset(to, 2, 2).move_to_element(to).pause(0.1).release().perform())
        self._with(el, "drag", action)

    def scroll_to(self, x, y):
        self._driver.execute_script("window.scrollTo(arguments[0], arguments[1]);", x, y)

    def scroll_inside(self, el, x, y):
        self._with(el, "scroll", lambda e: self._driver.execute_script("arguments[0].scrollTo(arguments[1], arguments[2]);", e, x, y))

    def swipe(self, direction, distance):
        """Moves a finger over the middle of the screen: up, down, left or right."""
        if self._native_app:
            size = self._driver.get_window_size()
            middle = (size["width"] // 2, size["height"] // 2)
        else:
            middle = tuple(self._driver.execute_script("return [Math.round(innerWidth / 2), Math.round(innerHeight / 2)];"))
        self._touch(middle, _moved(middle, direction, distance), 400)

    def swipe_on(self, el, direction, distance):
        def action(e):
            start = self._center(e if self._native_app else self._into_view(e))
            self._touch(start, _moved(start, direction, distance), 400)
        self._with(el, "swipe on", action)

    def _touch(self, start, end, ms):
        actions = ActionBuilder(self._driver, mouse=PointerInput("touch", "finger"), duration=ms)
        finger = actions.pointer_action
        finger.source.create_pointer_move(duration=0, x=start[0], y=start[1])
        finger.pointer_down()
        finger.source.create_pointer_move(duration=ms, x=end[0], y=end[1])
        finger.pointer_up()
        actions.perform()

    def _center(self, e):
        if self._native_app:
            return round(e.rect["x"] + e.rect["width"] / 2), round(e.rect["y"] + e.rect["height"] / 2)
        return tuple(self._driver.execute_script("const r = arguments[0].getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];", e))

    def _into_view(self, e):
        self._driver.execute_script("arguments[0].scrollIntoView({ block: 'center', inline: 'center' });", e)
        return e

    # ---------------------------------------------------------------- keyboard and forms

    def fill(self, el, text):
        """Replaces what is in a field."""
        def action(e):
            kind = "" if self._native_app else str(e.get_property("type")).lower()
            if kind in SET_BY_SCRIPT or not self._native_app and any(c == "\t" or ord(c) > 0xFFFF for c in text):
                self._driver.execute_script(SET_VALUE, e, text)
                return
            e.clear()
            if text:
                e.send_keys(text)
        self._with(el, "type into", action)

    def clear(self, el):
        self._with(el, "clear", lambda e: e.clear())

    def press(self, keys):
        """Presses a key or a combination: Enter, Control+A, Shift+ArrowDown."""
##if appium
        if self._native_app and keys in ("Back", "GoBack", "BrowserBack"):
            self._driver.back()
            return
        if self._native_app and keys in ANDROID_KEYS and str(self._driver.capabilities.get("platformName", "")).lower() == "android":
            self._driver.execute_script("mobile: pressKey", {"keycode": ANDROID_KEYS[keys]})
            return
##endif
        *held, last = _keys(keys)
        chain = ActionChains(self._driver)
        for k in held:
            chain.key_down(k)
        chain.send_keys(last)
        for k in held:
            chain.key_up(k)
        chain.perform()
        self._answer_dialog()

    def press_in(self, el, keys):
        self._with(el, f"press {keys} in", lambda e: e.send_keys(*_keys(keys)))

    def choose(self, el, option):
        """Chooses an option of a dropdown, by its text or its value."""
        self.choose_all(el, [option])

    def choose_all(self, el, options):
        def action(e):
            problem = self._driver.execute_script(CHOOSE, e, options)
            if problem is not None:
                raise NoSuchElementException(f'there is no option "{problem}"')
        self._with(el, "choose in", action)

    def tick(self, el):
        self._set_ticked(el, True)

    def untick(self, el):
        self._set_ticked(el, False)

    def _set_ticked(self, el, on):
        def action(e):
            if self._is_ticked(e) == on:
                return
            try:
                e.click()
            except ElementNotInteractableException:
                # A styled checkbox often hides the real one.
                if self._native_app:
                    raise
                self._driver.execute_script("arguments[0].click();", e)
            if self._is_ticked(e) != on:
                raise InvalidElementStateException("clicking it did not change it")
        self._with(el, "tick" if on else "untick", action)

    def _is_ticked(self, e):
        if self._native_app:
            return self._attribute(e, "checked") == "true" or self._attribute(e, "value") == "1"
        return self._driver.execute_script("const e = arguments[0]; return e.checked === true || e.getAttribute('aria-checked') === 'true';", e)

    def attach(self, el, file):
        """Attaches a file from the test-files folder."""
        self.attach_all(el, [file])

    def attach_all(self, el, files):
        for f in files:
            assert Path("test-files", f).exists(), f"Put the file {f} in the test-files folder"
        self._with(el, "attach a file to", lambda e: e.send_keys("\n".join(str(Path("test-files", f).resolve()) for f in files)))

    # ---------------------------------------------------------------- tabs and dialogs

    def new_tab(self, number):
        """Waits for the tab the last step opened, and works in it from now on."""
        def opened():
            fresh = [h for h in self._driver.window_handles if h not in self._tabs.values()]
            if fresh:
                self._tabs[number] = fresh[0]
            return bool(fresh)
        self._eventually("No new tab opened", opened)
        self.switch_to_tab(number)

    def switch_to_tab(self, number):
        if number not in self._tabs and number > 1:
            self.new_tab(number)
            return
        self._driver.switch_to.window(self._tabs[number])

    def close_tab(self, number):
        self.switch_to_tab(number)
        self._driver.close()
        del self._tabs[number]
        self._driver.switch_to.window(self._tabs.get(1) or next(iter(self._tabs.values())))

    def accept_next_dialog(self):
        self._next_dialog = (True, None)

    def answer_next_dialog(self, answer):
        self._next_dialog = (True, answer)

    def dismiss_next_dialog(self):
        self._next_dialog = (False, None)

    def _answer_dialog(self):
        """After an action: answers the dialog that a step announced."""
        if self._next_dialog is None:
            return
        accept, answer = self._next_dialog
        self._next_dialog = None
        self._eventually("No dialog opened", lambda: self._driver.switch_to.alert is not None)
        dialog = self._driver.switch_to.alert
        if accept and answer is not None:
            dialog.send_keys(answer)
        if accept:
            dialog.accept()
        else:
            dialog.dismiss()

    # ---------------------------------------------------------------- checks

    def _any_shown(self, el):
        return any(e.is_displayed() for e in self._find_all(el))

    def check_visible(self, el):
        start = time.monotonic()
        self._eventually(f"Expected to see {el}", lambda: self._any_shown(el) or self._find(el, start).is_displayed())

    def check_hidden(self, el):
        def hidden():
            try:
                return not self._any_shown(el)
            except (NoSuchElementException, NoSuchFrameException):
                return True  # its frame is gone
        self._eventually(f"Expected not to see {el}", hidden)

    def check_enabled(self, el, enabled):
        start = time.monotonic()
        self._eventually(f"Expected {el} to be {'enabled' if enabled else 'disabled'}", lambda: self._find(el, start).is_enabled() == enabled)

    def check_ticked(self, el, ticked):
        start = time.monotonic()
        self._eventually(f"Expected {el}{'' if ticked else ' not'} to be ticked", lambda: self._is_ticked(self._find(el, start)) == ticked)

    def check_text(self, el, how, expected):
        """how: is, contains, matches (a regular expression), and "is not", "does not contain", "does not match"."""
        start = time.monotonic()

        def read():
            e = self._find(el, start)
            # What is on the screen (CSS may change capitals), and what is in the page.
            shown = _normal(e.text)
            return [shown] if self._native_app else [_normal(self._driver.execute_script("return arguments[0].textContent;", e)), shown]
        self._check(f"the text of {el}", how, _normal(expected), read)

    def check_value(self, el, how, expected):
        start = time.monotonic()

        def read():
            e = self._find(el, start)
            value = self._attribute(e, "value") if self._native_app else e.get_property("value")
            return [str(value) if value is not None else e.text if self._native_app else ""]
        self._check(f"the value of {el}", how, expected, read)

    def check_attribute(self, el, name, how, expected):
        start = time.monotonic()
        self._check(f"the {name} attribute of {el}", how, expected, lambda: [self._attribute(self._find(el, start), name) or ""])

    def _attribute(self, e, name):
        if not self._native_app:
            return e.get_dom_attribute(name)
        try:
            return e.get_attribute(name)
        except WebDriverException:
            return None  # this kind of element does not have it

    def check_address(self, how, expected):
        self._check("the address", how, expected if "match" in how else self.full_address(expected), lambda: [self._driver.current_url])

    def check_title(self, how, expected):
        self._check("the page title", how, _normal(expected), lambda: [_normal(self._driver.title)])

    def check_count(self, el, equal, count):
        last = [0]

        def right():
            last[0] = len(self._find_all(el))
            return (last[0] == count) == equal
        self._eventually(f"Expected the number of {el}{'' if equal else ' not'} to be {count}", right, lambda: last[0])

    def _check(self, what, how, expected, read):
        last = ["not found"]

        def holds(actual):
            return expected in actual if "contain" in how else re.search(expected, actual) is not None if "match" in how else actual == expected

        def right():
            actual = read()
            last[0] = f'"{actual[0]}"'
            return any(holds(a) for a in actual) != ("not" in how)
        self._eventually(f'Expected that {what} {how} "{expected}"', right, lambda: last[0])

##if selenium
    def check_download(self):
        """A file finished downloading since the last check."""
        def finished():
            return sum(1 for f in self._downloads.iterdir() if f.suffix not in (".crdownload", ".tmp", ".part"))
        self._eventually("No file was downloaded", lambda: finished() > self._downloads_seen)
        self._downloads_seen = finished()

##endif
    # ---------------------------------------------------------------- pictures

    def screenshot(self, name):
        """Saves reports/screenshots/NAME.png."""
        _save(name, self._driver.get_screenshot_as_png())

    def screenshot_of(self, el, name):
        self._with(el, "take a picture of", lambda e: _save(name, e.screenshot_as_png))

    # ---------------------------------------------------------------- cookies (shared with Api)

    def _host(self):
        return urlparse(self._browser.current_url).hostname if self._browser and not self._native_app else None

    def cookies_for(self, url):
        here = self._host() == urlparse(url).hostname
        cookies = {c["name"]: c["value"] for c in self._browser.get_cookies()} if here else {name: c.value for name, c in self._cookies_to_add.items()}
        return "; ".join(f"{name}={value}" for name, value in cookies.items())

    def add_cookies(self, url, set_cookie):
        """Cookies an API answer set: a sign-in through the API signs in the browser too."""
        if not set_cookie:
            return
        self._cookie_host = urlparse(url).hostname
        for line in set_cookie:
            self._cookies_to_add.update(SimpleCookie(line))
        self._add_waiting_cookies()

    def _add_waiting_cookies(self):
        """A browser only takes cookies for the site it is on, so they may have to wait for the next page."""
        if not self._cookies_to_add or self._host() != self._cookie_host:
            return False
        for name, c in self._cookies_to_add.items():
            self._browser.delete_cookie(name)
            if c["max-age"] != "0" and "1970" not in c["expires"]:
                self._browser.add_cookie({"name": name, "value": c.value, "path": c["path"] or "/", "httpOnly": bool(c["httponly"]), "secure": bool(c["secure"])})
        self._cookies_to_add = {}
        return True


def _normal(text):
    return re.sub(r"\s+", " ", text or "").strip()


def _keys(keys):
    # "Shift++" is Shift and the plus key.
    return [KEYS.get(k, k) for k in re.split(r"\+(?!$)", keys) if k] if keys != "+" else ["+"]


def _moved(start, direction, by):
    x, y = {"up": (0, -by), "down": (0, by), "left": (-by, 0)}.get(direction, (by, 0))
    return max(1, start[0] + x), max(1, start[1] + y)


def _save(name, png):
    file = Path("reports", "screenshots", re.sub(r"[^\w.-]+", "-", name) + ".png")
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(png)
