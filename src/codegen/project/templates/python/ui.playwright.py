import re
import time
from contextlib import contextmanager
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import Error, TimeoutError, expect, sync_playwright

from support.settings import is_on, setting


class Ui:
    """Everything the steps do, in one place: opening pages, clicking, typing,
    checking. Playwright waits until an element is ready and repeats a check
    until it holds, for UI_TIMEOUT seconds at most. The browser starts with the
    first step that needs it."""

    def __init__(self):
        self._playwright = None
        self._context = None
        self._options = {"viewport": {"width": 1280, "height": 800}}
        self._timeout = float(setting("UI_TIMEOUT", "10")) * 1000
        self._tabs = {}
        self._current = 1
        self._clean_up = []
        self._network_rules = []
        self._requests = {}
        self._downloads = 0
        self._next_dialog = None  # what to do with the next dialog: (accept, answer)

    # ---------------------------------------------------------------- start and stop

    def _start(self):
        if self._context:
            return self._context
        self._playwright = sync_playwright().start()
        name = setting("BROWSER", "chromium").lower()
        headless = is_on("HEADLESS", True)
        if name in ("firefox", "webkit"):
            browser = getattr(self._playwright, name).launch(headless=headless)
        else:
            # An installed browser instead of the one Playwright downloads: BROWSER=chrome or edge, or CHROME_BIN=/path/to/chrome.
            browser = self._playwright.chromium.launch(
                headless=headless, channel={"chrome": "chrome", "edge": "msedge"}.get(name),
                executable_path=setting("CHROME_BIN"), args=setting("CHROME_ARGS", "").split())
        if name == "firefox":
            self._options.pop("is_mobile", None)  # Firefox does not know it
        self._context = browser.new_context(**self._options)
        self._context.set_default_timeout(self._timeout)
        for rule in self._network_rules:
            rule(self._context)
        self._context.on("page", self._watch)
        self._tabs[1] = self._context.new_page()
        return self._context

    def _watch(self, page):
        page.on("download", self._downloaded)
        page.on("dialog", self._answer_dialog)

    def _downloaded(self, _):
        self._downloads += 1

    @property
    def _page(self):
        self._start()
        return self._tabs[self._current]

    def _at(self, el):
        """The element, or, when its locator finds nothing for a while, what its
        backup locator finds: a small change in the page does not break the test."""
        main = el.locator(self._page)
        if not el.backup or main.count():
            return main
        try:
            main.first.wait_for(state="attached", timeout=self._timeout / 3)
            return main
        except TimeoutError:
            backup = el.backup(self._page)
            if backup.count() != 1:
                return main
            print(f"    Please check the locator of {el}: it finds nothing. Used its backup {backup}")
            return backup

    def set_window(self, width, height):
        """The size of the page. Before the first page opens."""
        self._options["viewport"] = {"width": width, "height": height}

    def use_device(self, width, height, scale, user_agent):
        """Acts as a phone or tablet: screen size, touch and user agent. Before the first page opens."""
        self._options = {"viewport": {"width": width, "height": height}, "device_scale_factor": scale, "user_agent": user_agent, "is_mobile": True, "has_touch": True}

    def close(self):
        if self._playwright:
            self._playwright.stop()
        self._playwright = None

    def failure_picture(self):
        try:
            return self._context and self._page.screenshot()
        except Error:
            return None

    # ---------------------------------------------------------------- waiting

    def _eventually(self, what, check):
        end = time.monotonic() + self._timeout / 1000
        while not check():
            assert time.monotonic() < end, f"{what} (waited {self._timeout / 1000:g} s)"
            self._page.wait_for_timeout(100)

    @contextmanager
    def with_timeout(self, ms):
        """Runs steps with a longer (or shorter) wait."""
        before = self._timeout
        self._timeout = ms
        self._start().set_default_timeout(ms)
        try:
            yield
        finally:
            self._timeout = before
            self._context.set_default_timeout(before)

    @contextmanager
    def optionally(self):
        """Runs steps that may fail, such as closing a banner that is not always there."""
        try:
            yield
        except (AssertionError, Error) as e:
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
        self._page.goto(self.full_address(address))

    def full_address(self, address):
        if not address.startswith("/"):
            return address
        base = setting("BASE_URL")
        assert base, "BASE_URL is not set (settings.env)"
        return base.rstrip("/") + address

    def go_back(self):
        self._page.go_back()

    def go_forward(self):
        self._page.go_forward()

    def reload(self):
        self._page.reload()

    def wait_for_page(self):
        self._page.wait_for_load_state()

    def pause(self, ms):
        self._page.wait_for_timeout(ms)

    # ---------------------------------------------------------------- mouse and touch

    def click(self, el):
        self._at(el).click()

    def click_holding(self, el, keys):
        self._at(el).click(modifiers=keys)

    def tap(self, el):
        if self._options.get("has_touch"):
            self._at(el).tap()
        else:
            self._at(el).click()

    def double_click(self, el):
        self._at(el).dblclick()

    def right_click(self, el):
        self._at(el).click(button="right")

    def hover(self, el):
        self._at(el).hover()

    def drag(self, el, onto):
        self._at(el).drag_to(self._at(onto))

    def scroll_to(self, x, y):
        self._page.evaluate("([x, y]) => window.scrollTo(x, y)", [x, y])

    def scroll_inside(self, el, x, y):
        self._at(el).evaluate("(e, [x, y]) => e.scrollTo(x, y)", [x, y])

    def swipe(self, direction, distance):
        """Moves a finger over the middle of the screen: up, down, left or right."""
        width, height = self._page.evaluate("[innerWidth, innerHeight]")
        self._move_finger(width / 2, height / 2, direction, distance)

    def swipe_on(self, el, direction, distance):
        self._at(el).scroll_into_view_if_needed()
        box = self._at(el).bounding_box()
        self._move_finger(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, direction, distance)

    def _move_finger(self, x, y, direction, distance):
        """Real touch input, sent the way a phone does (Chromium only)."""
        dx, dy = {"up": (0, -distance), "down": (0, distance), "left": (-distance, 0)}.get(direction, (distance, 0))
        cdp = self._page.context.new_cdp_session(self._page)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": round(x), "y": round(y)}]})
        for i in range(1, 16):
            cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": max(1, round(x + dx * i / 15)), "y": max(1, round(y + dy * i / 15))}]})
            self._page.wait_for_timeout(16)
        self._page.wait_for_timeout(120)  # hold still before lifting, or the page keeps sliding
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        cdp.detach()

    # ---------------------------------------------------------------- keyboard and forms

    def fill(self, el, text):
        """Replaces what is in a field."""
        self._at(el).fill(text)

    def clear(self, el):
        self._at(el).clear()

    def press(self, keys):
        """Presses a key or a combination: Enter, Control+A, Shift+ArrowDown."""
        self._page.keyboard.press(keys)

    def press_in(self, el, keys):
        self._at(el).press(keys)

    def choose(self, el, option):
        """Chooses an option of a dropdown, by its text or its value."""
        self._at(el).select_option(option)

    def choose_all(self, el, options):
        self._at(el).select_option(options)

    def tick(self, el):
        self._set_ticked(el, True)

    def untick(self, el):
        self._set_ticked(el, False)

    def _set_ticked(self, el, on):
        box = self._at(el)
        box.wait_for(state="attached")
        if box.is_visible():
            box.set_checked(on)
        elif box.is_checked() != on:
            box.evaluate("e => e.click()")  # a styled checkbox often hides the real one

    def attach(self, el, file):
        """Attaches a file from the test-files folder."""
        self.attach_all(el, [file])

    def attach_all(self, el, files):
        for f in files:
            assert Path("test-files", f).exists(), f"Put the file {f} in the test-files folder"
        self._at(el).set_input_files([str(Path("test-files", f)) for f in files])

    # ---------------------------------------------------------------- tabs and dialogs

    def new_tab(self, number):
        """Waits for the tab the last step opened, and works in it from now on."""
        def fresh():
            return next((p for p in self._start().pages if p not in self._tabs.values()), None)
        self._eventually("No new tab opened", fresh)
        self._tabs[number] = fresh()
        self._current = number
        self._page.wait_for_load_state("domcontentloaded")

    def switch_to_tab(self, number):
        if number not in self._tabs and number > 1:
            self.new_tab(number)
            return
        self._current = number
        self._page.bring_to_front()

    def close_tab(self, number):
        self._tabs.pop(number).close()
        self._current = 1 if 1 in self._tabs else next(iter(self._tabs))

    def accept_next_dialog(self):
        self._next_dialog = (True, None)

    def answer_next_dialog(self, answer):
        self._next_dialog = (True, answer)

    def dismiss_next_dialog(self):
        self._next_dialog = (False, None)

    def _answer_dialog(self, dialog):
        """A dialog nobody announced is dismissed, so the page does not hang."""
        accept, answer = self._next_dialog or (False, None)
        self._next_dialog = None
        if accept:
            dialog.accept(answer) if answer is not None else dialog.accept()
        else:
            dialog.dismiss()

    # ---------------------------------------------------------------- checks

    def _check(self, target, how, name, *args, **options):
        """how: is, contains, matches (a regular expression), and "is not", "does not contain", "does not match"."""
        getattr(expect(target), ("not_" if "not" in how else "") + name)(*args, timeout=self._timeout, **options)

    def check_visible(self, el):
        self._check(self._at(el), "is", "to_be_visible")

    def check_hidden(self, el):
        self._check(el.locator(self._page), "is", "to_be_hidden")

    def check_enabled(self, el, enabled):
        self._check(self._at(el), "is", "to_be_enabled", enabled=enabled)

    def check_ticked(self, el, ticked):
        self._check(self._at(el), "is", "to_be_checked", checked=ticked)

    def check_text(self, el, how, expected):
        self._check(self._at(el), how, "to_contain_text" if "contain" in how else "to_have_text", _pattern(how, expected))

    def check_value(self, el, how, expected):
        self._check(self._at(el), how, "to_have_value", _pattern(how, expected))

    def check_attribute(self, el, name, how, expected):
        self._check(self._at(el), how, "to_have_attribute", name, _pattern(how, expected))

    def check_count(self, el, equal, count):
        self._check(el.locator(self._page), "is" if equal else "is not", "to_have_count", count)

    def check_address(self, how, expected):
        self._check(self._page, how, "to_have_url", re.compile(expected) if "match" in how else self.full_address(expected))

    def check_title(self, how, expected):
        self._check(self._page, how, "to_have_title", _pattern(how, expected))

    def check_download(self):
        """A file was downloaded since the last check."""
        self._eventually("No file was downloaded", lambda: self._downloads > 0)
        self._downloads -= 1

    # ---------------------------------------------------------------- pictures

    def screenshot(self, name):
        """Saves reports/screenshots/NAME.png."""
        self._page.screenshot(path=_picture(name))

    def screenshot_of(self, el, name):
        self._at(el).screenshot(path=_picture(name))

    # ---------------------------------------------------------------- network
    # address: a pattern such as **/api/orders*, or /a regular expression/. method: GET, POST..., or empty for all.

    def block_requests(self, address, method):
        self._rule(address, method, lambda route: route.abort())

    def answer_requests(self, address, method, status, content_type, body):
        self._rule(address, method, lambda route: route.fulfill(status=status, content_type=content_type, body=body))

    def delay_requests(self, address, method, ms):
        def later(route):
            self._page.wait_for_timeout(ms)
            route.fallback()
        self._rule(address, method, later)

    def watch_requests(self, address, method):
        self._rule(address, method, lambda route: route.fallback())

    def check_requested(self, address):
        self._eventually(f"No request to {address} was made", lambda: self._requests.get(address, 0) > 0)

    def _rule(self, address, method, then):
        def handler(route):
            if method and route.request.method != method:
                route.fallback()
                return
            self._requests[address] = self._requests.get(address, 0) + 1
            then(route)
        regex = re.match(r"^/(.+)/([a-z]*)$", address)
        where = re.compile(regex[1], re.I if "i" in regex[2] else 0) if regex else address
        if self._context:
            self._context.route(where, handler)
        else:
            self._network_rules.append(lambda context: context.route(where, handler))

    # ---------------------------------------------------------------- cookies (shared with Api)

    def cookies_for(self, url):
        return "; ".join(f"{c['name']}={c['value']}" for c in self._start().cookies(url))

    def add_cookies(self, url, set_cookie):
        """Cookies an API answer set: a sign-in through the API signs in the browser too."""
        for line in set_cookie:
            for name, c in SimpleCookie(line).items():
                gone = c["max-age"] == "0" or "1970" in c["expires"]
                self._start().add_cookies([{
                    "name": name, "value": c.value, "domain": urlparse(url).hostname, "path": c["path"] or "/",
                    "httpOnly": bool(c["httponly"]), "secure": bool(c["secure"]), "expires": 1 if gone else -1}])


def _pattern(how, expected):
    return re.compile(expected) if "match" in how else expected


def _picture(name):
    return Path("reports", "screenshots", re.sub(r"[^\w.-]+", "-", name) + ".png")
