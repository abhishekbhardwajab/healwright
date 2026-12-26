# Test health dashboard: flaky tests and self-heal history

Click **📊 Dashboard** in the studio header (or open `/?dashboard=<workspace>`).
It shows one workspace's run history for the last 7, 30 or 90 days, from studio
runs, CI runs, or both.

![Dashboard](screenshots/dashboard.png)

| Panel | What it shows |
|---|---|
| Pass rate | Runs that passed (including passes on retry), and the change against the previous period of the same length |
| Runs | Studio and CI runs, and how many tests ran |
| Flaky tests | Tests with flaky behaviour (see below) |
| Self-heals | Locator fixes found during runs: accepted (and how many were applied automatically), rejected, waiting for review |
| Time saved | Accepted fixes × minutes per fix. The default is 15 minutes (`HEAL_MINUTES_SAVED`); anyone can change the figure on the tile to match their own estimate |
| Pass rate by day, Runs by day | Daily trend; hover for details, or open "Show as table" |
| Flaky tests table | Worst first, with the evidence behind each score |
| Most failing / slowest steps | Where runs break (with the last error), and the 95th-percentile duration of each step |
| Self-heal timeline | Each fix: test and step, the new locator, AI or fallback, confidence, who decided and when, why it was held for review |
| Recent CI uploads | Provider, branch, commit, outcome counts and a link to the CI run |

Click a test name to open it in the studio.

## How flakiness is scored

A test's flakiness score is the share of its runs in the period that showed flaky
behaviour, counting:

- **retry passes**: CI runs that failed and then passed on a re-run (`--retries`);
- **flips**: changes between pass and fail from one run to the next. A test that
  broke once and stayed broken (one flip) is a regression, not flakiness, so flips
  count only from the second one;
- **mixed commits**: commits on which the same test both passed and failed.

Tests need at least two runs (or one retry pass) to be ranked.

Flakiness is scored **per browser**: runs of the same test in Chromium, Firefox
and WebKit are kept apart, so a test that passes in one engine and fails in
another is not counted as flipping. When the history holds more than one engine
the dashboard adds a **By browser** table and a browser filter
([CROSS_BROWSER.md](CROSS_BROWSER.md)).

## Where the history comes from

- **Studio runs.** Every full run started in the studio is recorded when it
  finishes. Runs of a single step, "run from here" and stopped runs are left
  out, so they do not skew pass rates. Accepting or rejecting a heal updates the
  timeline.
- **CI runs.** `healwright run` writes `results.json`. Send it to the studio:

  ```bash
  # during the run
  STUDIO_TOKEN=hwt_... npx healwright run healwright-tests --retries 1 \
    --upload https://studio.example.com --workspace default
  # or afterwards, e.g. from a downloaded CI artifact
  npx healwright upload healwright-report/results.json --upload https://studio.example.com --workspace default
  ```

  With the GitHub Action, set `upload-url`, `workspace` and `token`. Or use
  **Upload results.json** on the dashboard. Uploading the same report twice adds
  it once. A failed upload is a warning: it never changes the CI exit code.

The upload copies only what the dashboard needs (outcome, step names, durations,
first error line, heal outcomes, CI commit/branch/link); logs and screenshots stay
in the CI report. Reports for another tenant, unknown versions and oversized
reports are refused.

## Roles

| | viewer | editor | owner / admin |
|---|---|---|---|
| See the dashboard and run history | ✓ | ✓ | ✓ |
| Upload CI results | | ✓ | ✓ |

People outside a workspace get 404 for its dashboard. In CI, use a personal API
token of an editor (Account menu → API tokens) when sign-in is on, or the
`STUDIO_TOKEN` in single-user mode. Uploads appear in the workspace's activity
trail (`ci.results_uploaded`).

History moves with a test that is moved to another workspace, and is deleted with
its workspace.

## API

| Method and path | Role | |
|---|---|---|
| `GET /api/workspaces/:id/insights?days=30&source=all\|studio\|ci&browser=all\|chromium\|firefox\|webkit&minutesPerHeal=15&tz=<minutes east of UTC>` | viewer | Everything the dashboard shows, as JSON |
| `GET /api/workspaces/:id/runs?testId=&source=&browser=&outcome=&q=&limit=100&cursor=` | viewer | Run records, newest first. `q` searches test names. When there are more, the `X-Next-Cursor` response header holds the `cursor` of the next page |
| `GET /api/workspaces/:id/runs/counts?since=<ms>&source=` | viewer | `{ total, passed, failed, flaky, ci }` |
| `GET /api/workspaces/:id/test-status` | viewer | The latest run and up to 10 recent results of every test, by test id |
| `GET /api/tests/:id/runs` | viewer | One test's history |
| `POST /api/workspaces/:id/runs` (body: results.json) | editor | Add a CI run; answers `{ runs, duplicate }` |

## Demo data

`npm run demo:dashboard` starts a studio on port 3100 with 30 days of made-up
history in a throwaway folder (`.tmp/demo-dashboard`), for demos and screenshots.
[DEMO.md](DEMO.md) walks through it.

| Flaky tests and steps | Self-heal timeline |
|---|---|
| ![Flaky tests, most failing and slowest steps](screenshots/dashboard/flaky-and-steps.png) | ![Self-heal timeline](screenshots/dashboard/heal-timeline.png) |
| **Recent CI uploads** | **Time saved** |
| ![Recent CI uploads](screenshots/dashboard/ci-uploads.png) | ![Time saved tiles](screenshots/dashboard/time-saved.png) |

A short clip of the dashboard: [screenshots/dashboard/demo.gif](screenshots/dashboard/demo.gif).

## Hosted (multi-tenant) notes

History goes through the `RunHistoryStore` part of the `Store` port. Every record
carries its `workspaceId`, every query is for one workspace, and a store instance
holds one tenant, so a shared database adapter binds `tenant_id` the same way it
does for tests (see `run_records`, `run_batches` and `heal_records` in
[schema.sql](schema.sql)). The numbers are computed by pure functions in
`src/insights/analytics.ts` over a list of records; a database adapter can feed
them a query result or replace them with SQL returning the same shape. The JSON
file store keeps the newest 50,000 run records per tenant.
