# Replay tests over WebDriver

By default a recorded web test replays in Playwright. With the WebDriver engine the same test replays over W3C WebDriver instead, on any Selenium-compatible server:

- healwright's own grid (`http://<studio>/wd/hub`), which adds logs, screenshots and video per session
- a Selenium Grid (3 or 4), or a device cloud's hub
- a bare driver: `chromedriver`, `msedgedriver`, `geckodriver`, `safaridriver`
- Appium with a mobile browser (`browserName: Chrome` on Android, `Safari` on iOS)

Use it to run your recordings on the browsers and versions a grid offers (Edge on Windows, Safari on a Mac, an old Chrome), or to check that a test behaves the same under Selenium as it does in Playwright before you export it.

The run reports exactly like a Playwright run: per-step results and screenshots, healing proposals, retries, triage, JUnit/HTML reports, run history. The run is marked `engine: "webdriver"`, and its device line says which browser and version the server gave you (`WebDriver: chrome 147.0.7727.55 linux`).

## From the command line

```bash
# Every test, on healwright's grid, in Chrome
healwright run tests/ --webdriver http://localhost:3000/wd/hub

# Edge 146 on Windows, on a remote grid with credentials in the URL
healwright run tests/ --webdriver https://user:key@grid.example.com/wd/hub \
  --webdriver-browser MicrosoftEdge@146 --webdriver-platform "Windows 11"

# A local chromedriver, with your own Chrome flags
healwright run tests/ --webdriver http://127.0.0.1:9515 --webdriver-caps '{"goog:chromeOptions":{"args":["--window-size=1280,900"]}}'
```

| Flag | Meaning |
|---|---|
| `--webdriver <url>` | The server. Credentials go in the URL; they are sent as a header and never logged. Default: `HEALWRIGHT_WEBDRIVER_URL`. |
| `--webdriver-browser <name[@version]>` | `chrome` (default), `MicrosoftEdge`, `firefox`, `safari`, `chromium`… with an optional version. Default: `HEALWRIGHT_WEBDRIVER_BROWSER`. |
| `--webdriver-platform <name>` | `platformName`, e.g. `linux`, `windows`, `mac`. |
| `--webdriver-caps <json or @file>` | Extra capabilities, merged last (vendor blocks such as `goog:chromeOptions` too). |

Chrome, Edge and Firefox run headless unless your capabilities already say otherwise. With `--webdriver`, `--browser` is ignored: the server decides which browsers exist.

## From the studio and the API

An admin lists the servers the studio may use, with their credentials:

```bash
WEBDRIVER_URL=http://localhost:3000/wd/hub            # the default server
WEBDRIVER_ALLOWED_URLS=https://user:key@grid.example.com/wd/hub,http://10.0.0.5:4444
```

Then a run can ask for it:

```http
POST /api/tests/<id>/run
{ "options": { "engine": "webdriver", "webdriver": { "url": "https://grid.example.com/wd/hub", "browserName": "firefox", "browserVersion": "140" } } }
```

`GET /api/devices` lists the allowed servers (without credentials) under `webdriver.servers`.

The studio never dials a server a request names unless an admin allowed it, and it refuses capabilities that configure the browser binary itself (`goog:chromeOptions`, `moz:firefoxOptions`, `ms:edgeOptions`…): on a server that runs a local driver they could start programs. Cloud options (`<vendor>:options`), `acceptInsecureCerts`, `pageLoadStrategy` and `timeouts` are allowed.

## How steps map

Recorded locators are translated to CSS and XPath with the same rules the Selenium exports use (see [FRAMEWORKS.md](FRAMEWORKS.md)), and every recorded candidate is tried in order: when the primary no longer matches, the step heals onto a fallback and the run proposes the fix, as in Playwright.

| Steps | Over WebDriver |
|---|---|
| Navigate, back, forward, reload | yes |
| Click, double click, right click, hover, tap, modifiers | yes (W3C actions) |
| Fill, clear, press (with shortcuts such as `Control+K`), select, check | yes; date, time, colour and range inputs are set by script |
| Upload | when the browser runs on the same machine (a local driver or a local grid node) |
| Scroll, drag (pointer drag; HTML5 drag events need the browser's support), swipe (touch pointer) | yes |
| Waits and all checks (text, value, attribute, visible, hidden, enabled, checked, count, URL, title) | yes, retried until the step timeout |
| New tabs and popups, iframes, open shadow DOM (CSS locators) | yes |
| alert / confirm / prompt | answered as recorded; an unexpected one is dismissed |
| Shared steps, variables, generated data, data rows, secrets | yes |
| API steps, visual snapshots | no: Playwright only (the step fails and says so) |
| Network rules, device emulation, accessibility scans | not applied (a warning in the run log) |
| AI healing | not yet: fallback-locator healing only |
