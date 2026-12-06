# Giving a healwright demo

A walkthrough for showing healwright to a customer or a team in about 15
minutes, with ready-made data. Everything runs on your own machine against the
demo pages bundled with healwright, so it works offline and touches no real
system.

## Before the demo (5 minutes, once)

1. Set up healwright as in the [README](../README.md#how-to-run-step-by-step) (`npm run setup`).
2. Optional, for the AI parts: set `ANTHROPIC_API_KEY` in the terminal you start the demo from.
3. Start the demo studio:

   ```bash
   npm run demo:dashboard
   ```

   It opens a studio on **http://localhost:3100** with 30 days of made-up run
   history for six tests ("Checkout with saved card", "Search and filter
   products", ...), with flaky tests and self-heals in it. Its data lives in
   `.tmp/demo-dashboard` and is reset each time you start it; your own `data/`
   folder is never touched.

Have a second terminal open in the healwright folder for the CI part.

## 1. Record a test (3 minutes)

*Story: anyone on the team can turn a manual check into an automated test.*

1. Open http://localhost:3100. The URL box points at the demo login page
   (`/fixtures/login.html`); if not, type `http://localhost:3100/fixtures/login.html`.
2. Press **● Record**. Type `test-user` and `s3cret!`, click **Login**.
3. Press **✔ Add assertion** and click the "Dashboard" heading → *visible*.
4. Press **■ Stop**. Point out the steps: each one has ranked locators that
   Playwright checked while you recorded, and the password is masked (it is
   never stored or sent anywhere).
5. Open **Code**: a standard Playwright test, ready to commit. No lock-in.
6. Press **▶ Run test**. Each step shows its status, time and a screenshot.

Talking point: tick **Live window** to record in a real browser window instead,
including tabs, uploads and the address bar.

## 2. Self-healing (3 minutes)

*Story: UI changes stop breaking the test suite.*

1. Record a second test on `http://localhost:3100/fixtures/dynamic.html`: type an
   email into **Work email**, click **Sign in**, stop.
2. "The developers renamed the button." Hover the first step, edit its URL to
   `http://localhost:3100/fixtures/dynamic.html?v=3` (where the button now says
   *Log in now*), and press **Save**.
3. **▶ Run test**. The click step still passes and is marked **healed**: the
   recorded role locator failed, and the next ranked locator found the button.
4. With an API key, show **✨ AI**: ask "check that the greeting says Hello" and
   walk through the proposed diff, then **Accept change**. When every recorded
   locator fails, Claude picks the element and the fix waits in **Results** for
   **Accept** / **Reject** (see the screenshot in the README).

## 3. The dashboard (3 minutes)

*Story: managers see test health and the time self-healing saves.*

Click **📊 Dashboard** (or open http://localhost:3100/?dashboard=default).

- **Pass rate** and **Runs by day**: the suite got healthier over the month as fixes were accepted.
- **Flaky tests**: "Search and filter products" and "Checkout with saved card"
  lead the ranking. Each score shows its evidence: retry passes, pass/fail flips,
  and commits where the same test both passed and failed.
- **Most failing / slowest steps**: where to look first.
- **Self-heal timeline** and **Time saved**: every fix, AI or fallback, with who
  accepted it. Click the minutes on the Time saved tile to use the customer's own estimate.

![Dashboard](screenshots/demo/dashboard.png)

## 4. CI (3 minutes)

*Story: the same tests run on every pull request, and the results come back.*

In the second terminal, run the two example tests against the demo studio and
upload the results:

```bash
TEST_PASSWORD='s3cret!' npx healwright run examples/healwright-tests \
  --base-url http://localhost:3100 --upload http://localhost:3100
```

(Windows PowerShell: `$env:TEST_PASSWORD='s3cret!'; npx healwright run examples/healwright-tests --base-url http://localhost:3100 --upload http://localhost:3100`)

- Open `healwright-report/index.html`: the single-file HTML report. JUnit XML and
  `results.json` sit next to it for any CI system.
- Refresh the dashboard: the run appears under **Recent CI uploads**.
- Show `examples/ci/` (GitHub Actions, nightly AI-fix pull request, Jenkins,
  GitLab) and `action.yml`: adding healwright to a pipeline is a few lines.

![HTML report](screenshots/demo/ci-report.png)

## 5. Teams, sign-in and alerts (2 minutes, from screenshots)

The demo studio runs in single-user mode, so show these from the README pictures
(or from a studio started with `AUTH_MODE=local`, see [TEAM.md](TEAM.md)):

- **Workspaces and roles**: viewers comment, editors record and run, owners manage members and alerts.
- **Comments on steps** and the **activity** feed: reviews happen where the test is.
- **Single sign-on** with Google, Microsoft or the customer's OIDC provider ([SSO.md](SSO.md)).
- **Alerts**: real failures to Slack or Teams, a Jira issue per real failure (not
  for flaky ones), fixes waiting for review ([INTEGRATIONS.md](INTEGRATIONS.md)).
- **Chrome extension**: record in your own Chrome with your own sign-ins ([EXTENSION.md](EXTENSION.md)).

## Rebuilding the screenshots

`npm run demo:screenshots` (after `npm run build`) starts a throwaway studio
with team accounts (Maya, an admin; Priya and Leo, editors; Tom, a viewer),
comments, a CI run with one failing test, and Slack, Jira and Teams alerts
delivered to a local stand-in. It writes the pictures to `docs/screenshots/demo/`.
Nothing leaves the machine.

## Good to know before a customer call

- healwright is a proof of concept: see the honest list of known limitations in
  [ARCHITECTURE.md](ARCHITECTURE.md#7-known-limitations-honest-list).
- Recording uses Chromium; replay runs in Chromium, Firefox or WebKit (docs/CROSS_BROWSER.md). Real mobile devices are not covered.
- The AI features are optional and each heal or edit is a paid Anthropic API call.
