# Windows: desktop app testing, and running healwright on Windows

healwright tests **Windows desktop apps** (Win32, WinForms, WPF, UWP) as well as web pages. A Windows test is a normal healwright test with `"platform": "windows"`: the same step list, variables, secrets, run history, flaky scoring, alerts, CI reports and **the same two-stage self-healing**. Only the driver underneath changes.

healwright itself also runs on Windows (studio, CLI, the whole test suite). CI checks both on `windows-latest` on every pull request.

## How it works

```
 healwright (studio or CLI, any OS)
   │  W3C WebDriver over HTTP
   ▼
 Windows driver on a Windows machine      WinAppDriver 1.2, or Appium 2 with the
   │  UI Automation (UIA)                  "windows" or "novawindows" driver
   ▼
 The app under test (notepad.exe, your WPF app, a UWP app id…)
```

| Piece | File |
|---|---|
| WebDriver client (W3C, with WinAppDriver's JSON Wire fallbacks) | `src/desktop/webdriver.ts` |
| UIA tree parsing, control type → role, locator ranking | `src/desktop/uia.ts` |
| Replay engine with fallback + AI healing | `src/desktop/DesktopReplayEngine.ts` |
| Engine picked by `test.platform` | `src/replay/engines.ts` |
| Recorder (PowerShell + UI Automation events) and event → step conversion | `src/desktop/record-uia.ps1`, `src/desktop/recorder.ts` |
| WebdriverIO export | `src/desktop/codegen.ts` |
| `healwright desktop …` commands | `src/desktop/cli.ts` |

## Quick start (on a Windows PC)

1. **Start a Windows driver** (one of):
   - **WinAppDriver**: turn on *Developer Mode* (Settings → For developers), install [WinAppDriver 1.2.1](https://github.com/microsoft/WinAppDriver/releases), run `WinAppDriver.exe`. It listens on `http://127.0.0.1:4723`.
   - **Appium 2**: `npm i -g appium && appium driver install --source=npm appium-windows-driver && appium` (or the `novawindows` driver, which needs no WinAppDriver or Developer Mode).
2. Check it: `npx healwright desktop doctor`
3. **Record**: `npx healwright desktop record --app C:\Windows\System32\notepad.exe --out notepad.json`
   Use the app, then press Enter in the terminal (or close the app).
4. **Replay**: `npx healwright run notepad.json` (reports in `healwright-report/`, as for web tests).
5. Optional: `npx healwright desktop code notepad.json > notepad.e2e.ts` exports a WebdriverIO spec.

Attach to an app that is already open instead of launching it: `--window "Untitled - Notepad"` when recording; `"healwright:attachWindow": "Notepad"` in the test's capabilities.

## The test file

```json
{
  "name": "Notepad: type and check text",
  "platform": "windows",
  "app": { "capabilities": { "app": "C:\\Windows\\System32\\notepad.exe", "healwright:closeApp": false } },
  "variables": { "who": "Windows" },
  "actions": [
    { "type": "fill", "value": "Hello from healwright on ${who}",
      "target": { "tagName": "Edit", "role": "textbox", "accessibleName": "Text Editor", "selectors": [
        { "strategy": "accessibilityId", "value": "15", "score": 95 },
        { "strategy": "role", "value": "Edit", "options": { "name": "Text Editor" }, "score": 85 },
        { "strategy": "className", "value": "Edit", "score": 55 } ] } }
  ]
}
```

Full examples: [`examples/windows/`](../examples/windows).

`app.capabilities` takes the usual Windows driver capabilities (`app`, `appArguments`, `appWorkingDir`, `ms:waitForAppLaunch`…; healwright adds `appium:` prefixes for Appium and sends plain names to WinAppDriver) plus:

| Capability | Meaning |
|---|---|
| `healwright:attachWindow` | Attach to an open window whose title contains this text (no launch) |
| `healwright:closeApp` | `false` leaves the app open after the run (default: close its window) |

Driver URL: `app.serverUrl`, else `--windows-driver`, else `WINDOWS_DRIVER_URL`, else `APPIUM_URL`, else `http://127.0.0.1:4723`.

## Locators and self-healing

Each element gets ranked UI Automation locators, best first, scored for uniqueness at record time:

| Strategy | Example | Score (unique) |
|---|---|---|
| `accessibilityId` (AutomationId) | `num1Button` | 95 (40 if it looks runtime-generated, e.g. `42.1234.5`) |
| `role` = control type + Name | `//Button[@Name="Sign in"]` | 85 |
| `name` | `Sign in` | 75 |
| `className` | `Edit` | 55 |
| `xpath` (positional) | `/Window/Pane[2]/Edit` | 30 |

Replay heals in the same two stages as web tests:

1. **Recorded fallbacks.** If the primary locator finds nothing, the next one that matches exactly one element is used, and a fix is proposed for review. A fallback that is only a position (XPath) or a class must find a control with the recorded name. A fallback must still land on a control the step can use: a *fill* on a text box, not on the label next to it. Wrong-kind matches are skipped.
2. **AI healing** (with `ANTHROPIC_API_KEY`). The UIA tree is read from the driver (page source), turned into the same element snapshot the web healer uses, and Claude picks the element. The same deterministic guard applies (action/element compatibility, prompt-injection flags, confidence bars, auto-apply limits), and every new locator is verified against the live app before it is used or proposed.

Accepted fixes rewrite the step's locators, exactly like web heals.

## Supported steps

click, double click, right click, hover, fill (variables and secrets), clear, press keys (`Control+S`, `Alt+F4`…), select in a combo box, check / uncheck, drag to, wait (time, element visible/hidden), switch / close window, and assertions: visible, hidden, enabled, disabled, checked, text, contains text, value, attribute, count, window title.

Not applicable to desktop apps: navigate / back / forward / reload, URL assertions, file uploads, scroll.

## The recorder

`healwright desktop record` runs `src/desktop/record-uia.ps1` with Windows PowerShell. It subscribes to UI Automation events of the watched app (no keyboard or mouse hooks):

| UIA event | Step |
|---|---|
| Invoke (buttons, menu items, links) | click |
| Value changed (text fields) | one fill with the final text |
| Value changed on a password field | fill with a secret variable (`APP_PASSWORD`); the text is never captured |
| Toggle state | check / uncheck |
| Selection (combo box item / radio / tab / list item) | select / check / click |
| New window of the app (dialogs) | later steps remember the window they belong to |

Keys like Enter or shortcuts are not captured (no keyboard hook): add *press* steps in the studio's step editor. The step editor also takes the new locator kinds (`accessibilityId`, `name`, `className`).

## In the studio

*🪟 Windows app* (next to Record) starts a Windows test: set the app path (or a window title to attach to), import a recorded JSON or add steps, and **Run**. The Code tab shows the WebdriverIO export.

The studio server runs Windows tests only when you allow it:

| Env var | Meaning |
|---|---|
| `WINDOWS_APPS` | Apps the server may launch: full paths, exe names or UWP ids, comma separated. `attach` allows attaching to open windows, `*` allows anything. **Unset = Windows runs are off.** |
| `WINDOWS_DRIVER_URL` | The driver the server uses. A test's own `serverUrl` is ignored on the server, so a shared test cannot point the server at another host. |

Shells (`cmd`, `powershell`, `wscript`…) never get arguments unless `WINDOWS_APPS` contains `args`.

## Running healwright itself on Windows

Everything works the same on Windows 10/11 and Windows Server: `npm run setup`, `npm start`, `npm test`. Notes:

- Live browser window mode needs no `xvfb` on Windows.
- `DATA_DIR/.data-key` is created with owner-only permissions on Linux/macOS; on Windows it inherits the folder's ACL, so keep `DATA_DIR` in your user profile, or set `DATA_KEY`.
- Replacing a data file retries briefly when antivirus or an indexer holds it open.

## CI

`.github/workflows/ci.yml` has two Windows jobs:

- **Windows - type check, build and tests**: the whole suite on `windows-latest`.
- **Windows desktop apps (WinAppDriver + Notepad)**: runs `scripts/windows/desktop-e2e.ps1` (you can run it on your own PC too), which installs WinAppDriver, replays `examples/windows/notepad.json` (one step self-heals on purpose), records Notepad with the UIA recorder while healwright types into it, converts the recording, replays it, and exports it as WebdriverIO.

The rest of the desktop code is covered on every OS by `tests/desktop.spec.ts` against a fake Windows driver (`tests/fake-windows-driver.ts`).

## Limits and next steps

- Clean-up steps, shared steps, `${variables}`, generated data (`${fake.email}`), data rows and failure triage work as they do for web tests. Reusing a saved sign-in, and recovery steps other than waiting and pressing a key, are web-only.
- WinAppDriver is no longer actively developed; Appium's `novawindows` driver is the forward path and needs no Developer Mode. Both speak the same protocol to healwright.
- The recorder sees what UIA reports. Custom-drawn controls without UIA support (some games, canvas-style UIs) record nothing; use image-based steps there (not built yet).
- Recording from the studio UI (instead of the CLI) needs a small agent on the Windows machine; for now record with the CLI and import the JSON.
