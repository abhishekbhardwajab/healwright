import json
import re
import time
from urllib.parse import quote_plus

import requests

MISSING = object()


class Api:
    """Calls the app's API from a scenario, signed in as the browser is (the cookies are shared both ways)."""

    def __init__(self, ui, data):
        self._ui = ui
        self._data = data
        self._answer = None
        self._took_ms = 0

    def send(self, method, address, headers, body_type, body, with_cookies):
        """headers: "Name: value". body_type: json, form, text, or empty to guess."""
        url = self._ui.full_address(address)
        sent = {name.strip(): value.strip() for name, value in (h.split(":", 1) for h in headers)}
        sends_body = body != "" and method not in ("GET", "HEAD")
        if sends_body and "content-type" not in (name.lower() for name in sent):
            is_json = body_type == "json" or (body_type == "" and body.lstrip()[:1] in ("{", "["))
            sent["Content-Type"] = "application/json" if is_json else "application/x-www-form-urlencoded" if body_type == "form" else "text/plain"
        cookies = self._ui.cookies_for(url) if with_cookies else ""
        if cookies:
            sent["Cookie"] = cookies
        if body_type == "form":
            body = _encode_form(body)
        start = time.monotonic()
        try:
            self._answer = requests.request(method, url, headers=sent, data=body.encode() if sends_body else None, timeout=60)
        except requests.RequestException as e:
            raise AssertionError(f"{method} {url} failed: {e}") from e
        self._took_ms = round((time.monotonic() - start) * 1000)
        if with_cookies:
            self._ui.add_cookies(url, [line for r in [*self._answer.history, self._answer] for line in r.raw.headers.getlist("set-cookie")])

    def check_ok(self):
        assert self._answer.status_code < 400, f"The API answered {self._answer.status_code}: {_shorten(self._answer.text)}"

    def check(self, kind, path, op, expected):
        """kind: status, header, json, body or time. path: the header's name, or data.items[0].id."""
        actual = self._read(kind, path)
        want = _parse(expected)
        there = actual is not MISSING and actual is not None

        def same(value):
            return value is not MISSING and (_equal(value, want) or _text(value) == expected)

        def contains():
            return any(same(x) for x in actual) if isinstance(actual, list) else actual is not MISSING and expected in _text(actual)

        ok = {
            "exists": lambda: there,
            "notExists": lambda: not there,
            "equals": lambda: same(actual),
            "notEquals": lambda: not same(actual),
            "contains": contains,
            "notContains": lambda: not contains(),
            "matches": lambda: actual is not MISSING and re.search(expected, _text(actual)) is not None,
            "lessThan": lambda: there and float(actual) < float(expected),
            "greaterThan": lambda: there and float(actual) > float(expected),
            "length": lambda: there and len(actual if isinstance(actual, list) else _text(actual)) == int(expected),
        }[op]()
        was = "missing" if actual is MISSING else _shorten(_text(actual))
        assert ok, f"API answer: {' '.join(x for x in (kind, path, op, expected) if x)} failed; it was {was}"

    def save(self, name, source, path):
        """Keeps a value of the answer: ${name} in later steps."""
        value = self._read(source, path)
        assert value is not MISSING, f"The API answer has no {source} {path} to save as {name}"
        self._data.set(name, _text(value))

    def _read(self, kind, path):
        if kind == "status":
            return self._answer.status_code
        if kind == "time":
            return self._took_ms
        if kind == "body":
            return self._body()
        if kind == "header":
            return self._answer.headers.get(path, MISSING)
        try:
            at = json.loads(self._body())
        except ValueError:
            return MISSING
        for index, quoted, name in re.findall(r"""\[(\d+)\]|\[\s*['"]([^'"]*)['"]\s*\]|([^.\[\]]+)""", re.sub(r"^\$\.?", "", path.strip())):
            key = index or quoted or name
            if isinstance(at, list):
                at = len(at) if key == "length" else at[int(key)] if key.isdigit() and int(key) < len(at) else MISSING
            else:
                at = at.get(key, MISSING) if isinstance(at, dict) else MISSING
        return at

    def _body(self):
        # JSON and most APIs are UTF-8, also when they do not say so.
        return self._answer.content.decode("utf-8", "replace")


def _encode_form(body):
    def encode(text):
        return text if re.search(r"%[0-9a-fA-F]{2}", text) else quote_plus(text.replace("+", " "))

    return "&".join("=".join(encode(x) for x in (pair.split("=", 1) + [""])[:2]) for pair in body.split("&"))


def _parse(text):
    try:
        return json.loads(text)
    except ValueError:
        return text


def _equal(a, b):
    # In Python True == 1; in an API answer they are different things.
    return a == b and isinstance(a, bool) == isinstance(b, bool)


def _text(value):
    return value if isinstance(value, str) else "" if value is MISSING else json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _shorten(text):
    return text if len(text) <= 300 else text[:300] + "..."
