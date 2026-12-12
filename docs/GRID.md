# healwright grid: run your existing Selenium, WebdriverIO, Appium and Playwright tests

The studio is also a **W3C WebDriver hub**. Point any WebDriver client at it and your tests run on the healwright server's browsers, or on Android and iOS devices through Appium. You keep your test code, language and framework, and you get a log, screenshots and a video of every session, plus session limits and sign-in.

```
remote URL:  http://<user>:<API token>@<studio host>/wd/hub
```

Selenium 4 clients that expect a Grid at the root work too: `http://<host>/session` is the same endpoint.

## Quick start

Start the studio (`npm start`), then run a test from any language.

**Python (Selenium)**

```python
from selenium import webdriver

options = webdriver.ChromeOptions()
options.set_capability("healwright:options", {"name": "Checkout", "build": "nightly-42"})
driver = webdriver.Remote("http://localhost:3000/wd/hub", options=options)
driver.get("https://shop.example.com")
driver.execute_script('healwright_executor: {"action": "setSessionStatus", "arguments": {"status": "passed"}}')
driver.quit()
```

**Java (Selenium)**

```java
ChromeOptions options = new ChromeOptions();
options.setCapability("healwright:options", Map.of("name", "Checkout", "build", "nightly-42"));
WebDriver driver = new RemoteWebDriver(new URL("http://localhost:3000/wd/hub"), options);
```

**JavaScript (selenium-webdriver)**

```js
const driver = await new Builder().usingServer('http://localhost:3000/wd/hub').forBrowser('chrome')
  .withCapabilities({ 'healwright:options': { name: 'Checkout' } }).build();
```

**C# (Selenium)**

```csharp
var options = new ChromeOptions();
options.AddAdditionalOption("healwright:options", new Dictionary<string, object> { ["name"] = "Checkout" });
var driver = new RemoteWebDriver(new Uri("http://localhost:3000/wd/hub"), options);
```

**WebdriverIO** (`wdio.conf.js`)

```js
export const config = {
  protocol: 'http', hostname: 'localhost', port: 3000, path: '/wd/hub',
  capabilities: [{ browserName: 'chrome', 'wdio:enforceWebDriverClassic': true, 'healwright:options': { name: 'Checkout' } }],
};
```

**Appium (any client)**: send `platformName: "Android"` or `"iOS"` with your usual `appium:` capabilities. The session goes to the Appium server at `APPIUM_URL` (see [Relays](#relays-appium-other-grids-device-labs)).

Tests exported from the studio with **Export as** (Selenium Java/Python/JavaScript/C#, WebdriverIO) already read `SELENIUM_REMOTE_URL` / `WDIO_GRID_URL`. Set them to the grid address and they run here unchanged. See [FRAMEWORKS.md](FRAMEWORKS.md).

## Playwright tests: connect to the grid

Playwright clients in any language connect over WebSocket to `ws://<studio>/playwright` (`wss://` behind TLS):

```ts
// JavaScript / TypeScript
const browser = await chromium.connect('ws://studio.example.com/playwright', {
  headers: { Authorization: `Bearer ${process.env.HEALWRIGHT_TOKEN}`, 'x-healwright-options': JSON.stringify({ name: 'Checkout', build: 'nightly-42' }) },
});
```

```python
# Python
browser = p.chromium.connect("ws://studio.example.com/playwright?name=Checkout&build=nightly-42",
                             headers={"Authorization": f"Bearer {token}", "x-playwright-launch-options": '{"channel": "chrome"}'})
```

Java (`BrowserType.ConnectOptions().setHeaders(...)`) and .NET (`new BrowserTypeConnectOptions { Headers = ... }`) work the same way. With `@playwright/test`, set `use: { connectOptions: { wsEndpoint, headers } }` in `playwright.config.ts`, and every test runs on the grid.

- **Sign-in**: an API token, sent as `Authorization: Bearer …` or in `?token=`.
- **Session options**: name, build, project and workspace go in the `x-healwright-options` header (JSON) or as query parameters.
- **Browser**: `chromium.connect`, `firefox.connect` or `webkit.connect` picks the browser, where the server has it. `x-playwright-launch-options` can set `channel` (`chrome`, `msedge`, plus beta/dev/canary), `headless`, `slowMo` and `timeout`. Any other launch option (`executablePath`, `args`, `env`…) is ignored.
- **Versions**: Playwright needs the server's major.minor version to match the client's. The grid reads the client's version and sends the connection to a Playwright server of that version. It ships one version, the Playwright that healwright uses. Add more with `GRID_PLAYWRIGHT_SERVERS`, each one either a local `playwright-core` install, started when first needed, or the address of a `playwright run-server` running elsewhere (for example the official Docker image of that version):

  ```bash
  GRID_PLAYWRIGHT_SERVERS='{"1.65": "/opt/playwright-1.65/node_modules/playwright-core/cli.js", "1.60": "ws://pw-160.internal:3000/"}'
  ```

  A client of a version the grid does not run gets a clear refusal (HTTP 428) that lists the versions it does run. `/api/grid/status` lists them too.
- **Session log**: each Playwright call is logged (open URL, fill, click, expect…) with its selector, the time it took and any error. Typed text is recorded as a character count. Screenshots and video are not recorded for Playwright sessions; use Playwright's own `video` and `trace` options, which save on the client.
- **Status**: `page.evaluate('healwright_executor: {"action": "setSessionStatus", "arguments": {"status": "passed"}}')` works as it does for WebDriver.
- **Limits and safety**: limits, the queue, idle and duration timeouts, stopping from the Grid page, and the `page.goto` check against `BROWSER_NETWORK` (cloud metadata is always refused) all apply.

## Sign-in

| Studio sign-in (`AUTH_MODE`) | What the grid needs |
|---|---|
| `none` (single user, local machine) | Nothing. With `STUDIO_TOKEN` set, the token. |
| `local`, `sso`, `proxy` | A personal API token (Settings > API tokens). |

Put the token in the remote URL as the password: `http://ana:hwt_…@studio.example.com/wd/hub`. Clients send it as HTTP Basic auth, and the user name is ignored. A token alone also works as the user name (`http://hwt_…@host/wd/hub`), and so does an `Authorization: Bearer` header.

Each session belongs to a **workspace**. That is the caller's default workspace, unless the client names one:

```json
"healwright:options": { "workspace": "Checkout team" }
```

You can give the workspace's name or id. Starting a session needs the editor role there. Only people in that workspace can send commands to the session or see it in the dashboard. Everyone else gets `invalid session id`, the same answer as for a session that does not exist.

## Choosing a browser and version

Use the standard capabilities:

| Capability | Examples | Meaning |
|---|---|---|
| `browserName` | `chrome`, `chromium`, `MicrosoftEdge` (`edge`, `msedge`) | Which browser |
| `browserVersion` | *(unset)*, `latest`, `stable` | The stable channel, else the newest |
| | `beta`, `dev`, `canary` | That release channel, where installed |
| | `158`, `158.0.8127` | A version prefix |
| | `latest-1`, `latest-2` | One or two major versions back |
| `platformName` | *(unset)*, `any`, `linux` | Browsers run on the server's own OS |
| | `Android`, `iOS` | Goes to an Appium relay |

If nothing matches, the session is refused with the list of what the grid offers, for example `No chrome 99 on this grid. Available: chromium 158.0.8127.88, chrome 158.0.8127.88 (stable)`. `firstMatch` alternatives are tried in order.

**What the grid offers.** By default it offers Playwright's Chromium build, and Google Chrome and Microsoft Edge (stable, beta, dev) where they are installed. These are driven by the `chromedriver` and `msedgedriver` found through `CHROMEDRIVER` / `MSEDGEDRIVER`, the `CHROMEWEBDRIVER` / `EDGEWEBDRIVER` folders that GitHub runners set, or the `PATH`. To offer several versions side by side, list them, each with its matching driver:

```bash
GRID_BROWSERS='[
  {"browserName":"chrome","version":"131.0.6778.85","binary":"/browsers/chrome-131/chrome","driver":"/browsers/chrome-131/chromedriver"},
  {"browserName":"chrome","version":"158.0.8127.88","channel":"stable","binary":"/opt/google/chrome/chrome","driver":"/usr/local/bin/chromedriver"}
]'
```

Browser versions are read from the binaries once. They show in `GET /wd/hub/status`, in `GET /api/grid/status` and on every session.

Each session gets its own driver process and a fresh browser profile. The browser runs headless unless the client sends `"healwright:options": {"headless": false}` and the server has a display.

Client browser options (`goog:chromeOptions`, `ms:edgeOptions`) are passed through where they stay inside the session: `args`, `prefs`, `excludeSwitches`, `mobileEmulation`, `perfLoggingPrefs` and `windowTypes`. Anything that would reach outside the session on a shared server is dropped: flags (with or without dashes) that launch programs, name files or folders, set a proxy or the resolver, open debugging channels, load extensions or plugins or turn off web security; start-up URLs and paths; preferences that name download or save folders; `binary`, `extensions`, `debuggerAddress`, `localState`, `minidumpPath` and `detach`. Pages open only over http(s), `about:blank` and `data:` (never `file:`), and Chrome DevTools pass-through (`/goog/cdp/execute`) is off unless `GRID_ALLOW_CDP=true`. See docs/SECURITY.md, Review 3. Like Playwright, the server runs browsers without Chromium's own sandbox by default, because many Linux hosts and containers block what it needs; set `GRID_CHROMIUM_SANDBOX=true` to keep it where the host allows.

## The healwright:options capability

| Key | Purpose |
|---|---|
| `name` | Session name in the dashboard |
| `build` | Groups sessions of one CI run (filter with `?build=`) |
| `project` | Free-text project label |
| `workspace` | Workspace name or id (see Sign-in) |
| `video` | `false` turns the video off for this session |
| `screenshots` | `actions` (default), `errors` or `off` |
| `headless` | `false` for a visible window (needs a display) |
| `relay` | Send the session to this relay by name |

## Telling the grid how the test went

The hub sees commands, not your assertions. Set the result from the test with a script call that never reaches the browser:

```
healwright_executor: {"action": "setSessionStatus", "arguments": {"status": "passed" | "failed", "reason": "…"}}
healwright_executor: {"action": "setSessionName", "arguments": {"name": "…"}}
healwright_executor: {"action": "setBuild", "arguments": {"build": "…"}}
healwright_executor: {"action": "annotate", "arguments": {"data": "Signed in", "level": "info" | "warn" | "error"}}
healwright_executor: {"action": "getSessionDetails"}
```

Without a status, a session that the client ends normally is `done`.

## Session log, screenshots and video

Every command is logged with a readable name ("Open URL", "Find element", "Click", "Type"…), a short detail, the HTTP status, the time it took and the WebDriver error if there was one. The log never stores typed text (it records "13 characters"), cookie values or script arguments. URLs are stored without credentials, and capabilities are stored with passwords, keys and tokens masked.

A `find element` that misses is logged but not counted as an error, because waits poll like that.

- **Screenshots**: `actions` takes one after commands that can change the page (open URL, click, type, back/forward, script, pointer actions, alerts, window switch) and after every failed command. Pointer actions and scripts are limited to one every 400 ms, and a session keeps at most 300. `errors` takes them only after failures.
- **Video**: local Chrome, Chromium and Edge sessions are recorded as WebM (5 fps, 1280×720, follows window switches). This needs `ffmpeg` on the PATH, in `FFMPEG_PATH`, or the copy Playwright installs. Relay sessions are not recorded.

## The Grid page

Open **Grid** in the studio's sidebar (under Workspace).

- **Connect**: the remote URL for this studio, with ready-to-copy snippets for Python, Java, JavaScript, C#, WebdriverIO and Appium.
- **This grid offers**: the browsers, versions and relays this grid can run.
- **Health**: running and waiting sessions against the limit.
- **Sessions**: the workspace's sessions, newest first. You can filter by status (running now, passed, failed, could not start, timed out, stopped) and by build. The list refreshes every 2 s while anything is running.
- **Session detail**:
  - the video;
  - the command log, with timings and failures highlighted, and an "Only failed" switch;
  - the screenshot taken after a command (📷);
  - the test's annotations and the requested capabilities.
  - Editors can stop a running session or delete a finished one.

Links to a session (`#/grid?session=<id>`) can be shared with anyone in the workspace.

![The Grid page](screenshots/grid.png)

## Limits and the queue

| Env var | Default | |
|---|---|---|
| `GRID_MAX_SESSIONS` | 2 per CPU core (at least 4) | Sessions at once on this server (all users); more wait in the queue |
| `GRID_MAX_SESSIONS_PER_USER` | = max | Sessions at once per person |
| `GRID_QUEUE_TIMEOUT` | 60 s | How long a new session waits for a free slot |
| `GRID_IDLE_TIMEOUT` | 300 s | A session with no command for this long is ended (`timeout`) |
| `GRID_MAX_DURATION` | 1800 s | Hard limit on a session's length |
| `GRID_SCREENSHOTS` | `actions` | `actions`, `errors` or `off` |
| `GRID_VIDEO` | on | `off` turns videos off |
| `GRID_ALLOW_CDP` | false | `true` lets local grid sessions use Chrome DevTools commands (`/goog/cdp/execute`). Only for a single-user grid you trust: they reach past the grid's file and network checks |
| `GRID_CHROMIUM_SANDBOX` | false | `true` keeps Chromium's sandbox on for grid browsers (needs user namespaces; not as root) |
| `GRID_HEADLESS` | true | `false`: visible windows by default (needs a display) |
| `GRID_RELAYS` | unset | Other WebDriver servers (below) |
| `GRID_PLAYWRIGHT_SERVERS` | unset | More Playwright versions for `/playwright` (above) |
| `GRID` | on | `off` turns the grid off |

When the grid is full, new-session requests wait in a first-come, first-served queue. A request that cannot fit yet, for example because that person is at their own limit, does not hold up the others. A request that is still waiting after the queue timeout fails with `session not created` and a message explaining why. Sessions that were refused or timed out also appear in the dashboard, with the reason.

Session records are kept per tenant under `DATA_DIR/grid/<tenant>/<session>/` (`session.json`, `commands.jsonl`, screenshots, `video.webm`). The newest 500 finished sessions per tenant are kept. A hosted deployment can pass its own `GridSessionStore`, for example one backed by object storage, through `startServer({ grid: { store } })`.

## Relays: Appium, other grids, device labs

A relay is another WebDriver server that the hub hands sessions to. The hub still forwards every command, so the log, limits, sign-in and dashboard work the same way.

```bash
# Android and iOS sessions go to this Appium server (added automatically when APPIUM_URL is set):
APPIUM_URL=http://127.0.0.1:4723

# Any number of relays, picked by capabilities or by name (healwright:options.relay):
GRID_RELAYS='[
  {"name":"device-lab","url":"https://user:key@devices.example.com/wd/hub","match":{"platformName":["android","ios"]},"maxSessions":10},
  {"name":"firefox-node","url":"http://10.0.0.7:4444","match":{"browserName":["firefox"]}}
]'
```

Credentials in a relay URL are sent as a header and never shown, either in the dashboard or by `/api/grid/status`.

## Network safety

Navigations in local grid browsers are checked against `BROWSER_NETWORK`, the same policy as the studio's own browsers. Cloud metadata endpoints are always refused, and with `BROWSER_NETWORK=public`, private and loopback addresses are refused too. Grid browsers also never resolve the metadata host names. Two gaps remain. Requests a page makes by itself (scripts, frames, fetches) are not filtered for grid sessions. A link clicked to a private IP literal is not checked either. On a shared server, run grid browsers in a network that can only reach what your tests need.

## Endpoints

| | |
|---|---|
| `POST /wd/hub/session`, `…/session/<id>/…` | WebDriver (W3C) |
| `WS /playwright` | Playwright connect (any client language) |
| `GET /wd/hub/status` | Grid status (`value.ready`, browsers, relays, limits) |
| `GET /api/grid/status` | The same, for the studio's Grid page |
| `GET /api/grid/sessions?status=&build=&workspace=&limit=` | Sessions you can see, newest first (`status=active` for running and queued) |
| `GET /api/grid/sessions/<id>` | Session and its command log |
| `GET /api/grid/sessions/<id>/video` | WebM video |
| `GET /api/grid/sessions/<id>/screenshots/<file>` | Screenshot PNG |
| `POST /api/grid/sessions/<id>/stop` | Ends a running session (editor) |
| `DELETE /api/grid/sessions/<id>` | Deletes a finished session's record and files (editor) |

## Not yet

- WebDriver BiDi (`webSocketUrl`) is not proxied. Clients fall back to classic WebDriver; for WebdriverIO, set `'wdio:enforceWebDriverClassic': true`. Selenium's CDP features (`se:cdp`) are not proxied either.
- Firefox, Safari and IE are not started locally: add a relay for them.
- Video only for local Chromium-family WebDriver sessions.
- Playwright's `exposeNetwork` (reaching the client's own localhost through the connection) is passed to the Playwright server as is, which then tunnels that traffic to the client.
