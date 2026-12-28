# Mobile testing

healwright tests mobile in two ways:

| | Mobile web | Native apps |
|---|---|---|
| What | Your website as a phone or tablet sees it | An Android or iOS app |
| Runs in | Playwright (Chromium) with a device profile | Appium, over W3C WebDriver |
| Needs | Nothing extra | An Appium server and an emulator, simulator, real device or device cloud |
| Record | In the studio: click = tap, drag = swipe | In the studio: the device screen is shown; click = tap, drag = swipe, type = text |
| Export | `@playwright/test` spec with `devices['…']` | WebdriverIO (Appium) script |

Both produce normal healwright tests: same step list, same results panel, self-healing fallbacks, CI runner, dashboard and alerts.

![Recording on an emulated iPhone](screenshots/mobile-web-recording.png)

## Mobile web

1. In the studio, open the **Run on** picker next to the URL bar and choose a phone or tablet (featured: recent iPhones, Pixels, Galaxies, iPads; *More devices* lists all of Playwright's profiles). Tick **Landscape** to rotate it.
2. Press **● Record**. The page loads with the device's viewport, user agent, pixel ratio and touch support, so responsive layouts and touch handlers behave as on the phone.
3. Use the page in the view. A click is sent as a real touch **tap**; a drag is a finger **swipe**. Page scrolls are still recorded as scrolls.

Steps:

- **Tap**: replays with `locator.tap()`. On a desktop browser it falls back to a click.
- **Swipe** (`left`/`right`/`up`/`down`, distance in px): recorded on the gesture surface (a carousel or slider, recognised by `touch-action`, a clipping overflow or carousel-like names), not the slide under the finger. Replayed as real touch input in Chromium (CDP), synthetic touch events elsewhere, and a mouse drag on desktop.

The test keeps its device. To run it somewhere else without changing it:

- Studio: *Run settings → Run on device*.
- CLI: `healwright run tests/ --device "Pixel 7"`, `--device "iPhone 15 landscape"`, or `--device desktop` to turn emulation off. `--device list` prints every profile. `HEALWRIGHT_DEVICE` sets a default.

Every run records which device it used (results panel, run history, CLI output, `results.json`).

## Native apps (Android and iOS)

### Set up Appium once

```bash
npm i -g appium
appium driver install uiautomator2   # Android
appium driver install xcuitest       # iOS (macOS with Xcode)
appium                               # listens on http://127.0.0.1:4723
```

Start an emulator (Android Studio) or simulator (Xcode), or plug in a device.

### Record

1. **Run on → Android app** (or iOS app). The app settings open with a capabilities template:
   - Android: `appium:appPackage` + `appium:appActivity` start an installed app; `appium:app` installs an `.apk`.
   - iOS: `appium:bundleId` starts an installed app; `appium:app` installs an `.app`/`.ipa`.
   - Keys without a prefix get `appium:` added. `platformName` and the automation driver (UiAutomator2 / XCUITest) are filled in.
2. Press **● Record**. The device screen appears in the view and refreshes after each action.
   - **Click** an element: the element under the point is found in the app's UI hierarchy, gets ranked locators, and a `tap` step is recorded.
   - **Drag**: a `swipe`, on the scrollable list or carousel under the finger when there is one. The mouse wheel swipes too.
   - **Type** after tapping a text field: a `fill` step. Password fields become secrets (never stored; set `TEST_PASSWORD` or similar to replay elsewhere).
   - **◀** (or Escape) presses the Android back button. The URL bar takes an optional deep link (`myapp://cart`).
   - **✔ Add assertion**, then click an element: assert its text, visibility, enabled or checked state.
3. **■ Stop** saves the test. **Code** shows a WebdriverIO script you can run outside healwright.

![Recording an Android app](screenshots/mobile-native-recording.png)

### Locators

Ranked best first, each checked for uniqueness against the same screen:

1. Accessibility id (Android `content-desc`, iOS `name`), score 95
2. Resource id (`com.app:id/login`), score 90; generated-looking ids score lower
3. Text (`//*[@text='LOG IN']`, iOS `@label`), not for text fields, whose text is what was typed
4. Class + text
5. Position in the hierarchy, last resort

Replay tries them in order, like web tests: when the primary stops matching and a fallback still matches exactly one element, the step passes and a fix is proposed for review. A fallback that is only a position must find an element with the recorded name. AI healing is web-only for now.

### What native tests can do

tap, fill, clear, press (`Back`, `Home`, `Enter`, …), check/uncheck, swipe, deep link (`navigate`), back, wait (time, element visible/hidden), and assertions on elements: visible, hidden, text, value, attribute, enabled/disabled, checked, count. Web-only steps (URL/title assertions, tabs, uploads, hover) fail with a clear message instead of guessing; hover is a long press.

### Servers, device clouds and security

The studio only talks to Appium servers an admin configured:

| Env var | Default | Meaning |
|---|---|---|
| `APPIUM_URL` | `http://127.0.0.1:4723` | The default server |
| `APPIUM_ALLOWED_URLS` | unset | Comma-separated extra servers (a device lab, a device cloud hub). Put cloud credentials here, as `https://user:key@hub…/wd/hub`. |

A test may name one of those servers by its credential-free URL. A test can never carry credentials, and a server that is not on the list is refused, so importing a test cannot make the studio send requests into your network. Credentials are sent in a header and never shown in logs or errors.

### CI

Native tests run with the same `healwright run` command; the runner picks the Appium engine from the test's platform. The CI machine needs Appium and a device (an Android emulator on a Linux runner, or a device cloud via `APPIUM_URL`).

## API

- `GET /api/devices`: device profiles and the Appium servers the studio may use.
- `POST /api/sessions` accepts `device: { name, landscape? }`, or `platform: "android" | "ios"` with `app: { serverUrl?, capabilities }`.
- `POST/PUT /api/tests` accept the same fields (validated); `null` clears one.
- `POST /api/tests/:id/run` accepts `options.device` to override the device for one run.

## Limits and next steps

- Clean-up steps, shared steps, `${variables}`, generated data (`${fake.email}`), data rows and failure triage work as they do for web tests. Reusing a saved sign-in, and recovery steps other than waiting, are web-only.
- Native recording refreshes the screen every 1.5 s and after each action (screenshots, not a video stream).
- AI healing and the AI editor's page snapshot are web-only; native AI healing would send the UI hierarchy instead of the DOM.
- The CLI runs one device per run (`--device`); a device matrix in one run would follow the cross-browser matrix.
- Not tested here against a real emulator: this repository's tests use a fake Appium server that speaks W3C WebDriver. Run `npm test` with a real `APPIUM_URL` for a live check.
