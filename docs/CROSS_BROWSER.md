# Cross-browser replay: Chromium, Firefox and WebKit

Tests are recorded once, in Chromium, and can be replayed in **Chromium**,
**Firefox** and **WebKit** (the engine behind Safari). The recorded steps are
browser-neutral: the same ranked locators, fallbacks and AI healing work in
every engine.

## Install the engines

Chromium comes with `npm run setup`. Firefox and WebKit are separate Playwright
downloads (about 100 MB each), installed once per machine:

```bash
npx playwright install --with-deps firefox webkit
```

The studio and the CLI check what is installed. An engine that is missing is
shown as *not installed* in the studio and refused by the CLI with the command
above, so a run never starts half way.

## In the studio

Open **Run settings** and pick a **Browser**. **▶ Run test** then replays in that
engine. The results panel shows which browser (and its version) each run used,
and the run is filed under that browser in the test's history.

Two things stay Chromium-only:

- **Recording** (the live view streams Chromium over CDP; the Chrome extension
  records in Chrome).
- **Running one step inside the recording session** (▷ on a step), because it
  reuses the session's browser. Full runs use the picked browser.

*Run in a live browser window* works in every engine (it needs a display).

## In CI

```bash
npx healwright run healwright-tests --browser chromium,firefox,webkit
npx healwright run healwright-tests --browser all          # the same
HEALWRIGHT_BROWSERS=firefox npx healwright run healwright-tests
```

Every test runs once per browser. Each run is a separate result: retries,
flaky detection and the exit code work per test *and* browser, and `--workers`
spreads the test × browser runs over the pool. With `--ai-healing auto
--update-tests`, only the first browser in the list writes fixes back to the
test files, so two engines never edit one file at once.

Reports name each result with its browser when a run covers more than one
engine (or a non-Chromium one): `Checkout [WebKit]` in JUnit, the HTML report,
the GitHub job summary and annotations. JUnit also carries a `browser`
property per test case. `results.json` gains `browser` on each test and
`options.browsers` on the run; older readers that ignore them keep working.

GitHub Action:

```yaml
- uses: abhishekbhardwajab/healwright@main
  with:
    tests: healwright-tests
    browsers: chromium,firefox,webkit   # installed by the action
```

For Jenkins and GitLab, install the extra engines in the job (the official
Playwright Docker image already has all three) and pass `--browser`.

## Run history, dashboard and alerts

- Every run record stores its `browser` (records without one are Chromium).
  CI uploads keep one record per test and browser.
- The dashboard shows a **By browser** table (pass rate, runs, tests, outcomes
  per engine) as soon as the history holds more than one engine, and a
  **Browser** filter that narrows every panel to one engine. The recent CI runs
  table lists the browsers each upload covered.
- **Flakiness is judged per browser.** A test that always passes in Chromium and
  always fails in WebKit is a WebKit bug, not a flip-flopping test, so it shows
  as failing in WebKit rather than as flaky. Flaky rows name their browser.
- Alerts name the browser (`Checkout [WebKit]: failed at step 3`), and keep
  per-browser state: a Chromium pass does not mark a WebKit failure as
  recovered, and cool-downs are per test and browser.

API: `GET /api/workspaces/:id/insights?browser=firefox` and
`GET /api/workspaces/:id/runs?browser=webkit` filter by engine;
`GET /api/status` lists the engines and whether each is installed.

## Hosted (multi-tenant) notes

The browser is part of the run record (`browser` column next to `source` in a
SQL adapter) and of the `RunQuery` filter, so a hosted store can index it. A
hosted worker pool can run one engine per worker image; the runner only needs
the engine name.

## Limits

- Tested headless against the bundled fixture site. The repository's CI runs
  the cross-browser suite with all three engines installed.
- WebKit on Linux is close to, but not the same as, Safari on macOS. For real
  Safari, run the CLI on a Mac with `--browser webkit`.
- Real mobile devices are not covered; viewport size comes from the test.
