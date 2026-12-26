# Running healwright tests in CI

Record tests in the studio, commit them next to your application's code, and
run them on every push and pull request. The `healwright` command runs saved
tests headlessly, writes JUnit, HTML and JSON reports, and exits with a code
your CI understands.

## 1. Export your tests

In the studio, export each test as JSON (**Export → JSON**), or export them all at once:

```bash
npx healwright export --data-dir ./data --out healwright-tests
```

Commit the `healwright-tests/` folder to your application's repository. The files
hold no secret values: password-class fields are saved as a variable name such as
`TEST_PASSWORD`, which CI provides as an environment variable.

## 2. Run them

```bash
npx healwright run healwright-tests --base-url http://localhost:3000
```

| Option | What it does |
|---|---|
| `<paths...>` | Test JSON files or folders (searched for `*.json`). A file may hold one test, an array, or `{ "tests": [...] }`. |
| `--data-dir <dir>` | Read tests straight from a studio data folder instead (read-only; encrypted stores need `DATA_KEY`). |
| `--server <url>` | Read tests from a running studio (`--token` or `STUDIO_TOKEN`). With sign-in on, use a personal API token: it sees the tests you can see (docs/TEAM.md). |
| `--base-url <url>` | Run against another environment. Every URL on the origin a test was recorded on (say `http://localhost:3000`) moves to this origin; other sites are left alone. Also `HEALWRIGHT_BASE_URL`. |
| `--browser <list>` | Run every test in each engine: `chromium` (default), `firefox`, `webkit`, or `all`; comma-separated or repeated. Each result is tagged with its browser. Also `HEALWRIGHT_BROWSERS`. See [CROSS_BROWSER.md](CROSS_BROWSER.md). |
| `--project`, `--grep`, `--grep-invert` | Choose which tests run. `--list` prints the selection. |
| `--tenant <id>` | The tenant (data scope) the tests belong to. Default `default`. |
| `--workers <n>` | Tests in parallel, each in its own browser context. |
| `--retries <n>` | Re-run a failed test. Passing on a re-run is reported as **flaky**. `--fail-on-flaky` makes that fail the build. |
| `--retry-on <which>` | `transient` (default): only re-run environment problems, timeouts and elements that never appeared; product bugs and failed checks fail at once. `any`: re-run every failure. See [RETRIES.md](RETRIES.md). |
| `--retry-delay <sec>` | Wait before a re-run, doubling each time (max 60). |
| `--step-retries <n>` | Tries of a failing step inside one run before it fails (default 1). |
| `--quarantine <mode>` | `run` (default): quarantined tests run but never fail the build. `skip` or `off`. Mark tests with `healwright quarantine add <files>` or in the studio. |
| `--test-timeout`, `--step-timeout` | Seconds per test attempt (300) and per step (10). |
| `--var name=value` | Non-secret test variables (`${name}` in step values). Secrets used by API steps (`${secret.NAME}`) come from environment variables, like recorded passwords. |
| `--data-rows <file>` | Run every selected test once per row of a `.csv`, `.txt`, `.xml`, `.json` or `.xlsx` file; columns become variables. See [TEST_DATA.md](TEST_DATA.md). |
| `--seed <seed>` | Seed for generated data (`${fake.email}`, `${unique}`…). Each run prints its seed; pass it back to reproduce the same values. Default `HEALWRIGHT_SEED` or random. |
| `--screenshots` | `on-failure` (default), `every-step` or `off`. |
| `--ai-healing` | `off` (default), `suggest` or `auto`. See below. |
| `--a11y`, `--a11y-fail-on <impact>` | WCAG 2.2 AA checks on every page the tests reach; optionally fail tests with violations at or above an impact. More flags in [ACCESSIBILITY.md](ACCESSIBILITY.md). |
| `--snapshot-dir <dir>` | Baselines for visual snapshot steps. Default: `__snapshots__/` next to the test files, or the studio's own with `--data-dir` / `--server`. See [VISUAL.md](VISUAL.md). |
| `--update-snapshots` | Make this run's screenshots the baselines. Without it, a snapshot step with no baseline fails. |
| `--report-dir <dir>` | Where reports go. Default `healwright-report/`. |

Secrets are only ever read from environment variables, never from flags, and
their values are masked in logs and reports. The run warns up front when one a
test needs is not set.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Every test passed (flaky tests count as passed unless `--fail-on-flaky`; quarantined tests never fail the build). |
| 1 | At least one test failed. |
| 2 | Nothing ran: bad options, no tests found, unreadable test files, unreachable studio. `--allow-no-tests` turns "no tests" into 0. |

### Reports

`healwright-report/` contains:

- `junit.xml`: one `<testsuite>` per project. Read by GitHub test-report actions, Jenkins' `junit` step and GitLab's `reports: junit`. Flaky tests carry a `flaky` property and the earlier attempt's log.
- `index.html`: a single-file report with every step, its status, failure screenshots, healed steps and locator fixes to review.
- `results.json`: the full result model (tenant, CI commit/branch/run link, every attempt). It is the format a hosted studio can ingest to build flaky-test and AI-fix history.
- `artifacts/`: screenshots.

![HTML report of a CI run with one failing test](screenshots/demo/ci-report.png)

On GitHub Actions the command also adds error/warning annotations, a job
summary, and step outputs (`total`, `passed`, `failed`, `flaky`, `healed-steps`,
`report-dir`). Commit, branch, pull request and run link are picked up from
GitHub Actions, Jenkins and GitLab automatically.

## 3. GitHub Actions

The repository is also a GitHub Action:

```yaml
- uses: abhishekbhardwajab/healwright@main
  with:
    tests: healwright-tests
    base-url: http://localhost:3000
    retries: 1
  env:
    TEST_PASSWORD: ${{ secrets.TEST_PASSWORD }}
```

It installs healwright and the browsers in its `browsers` input (default `chromium`; for example `chromium,firefox,webkit`), runs the tests, uploads the report as an
artifact (even when tests fail), and then fails the job if needed. All inputs are
listed in [`action.yml`](../action.yml). Complete workflows:

- [`examples/ci/github-actions.yml`](../examples/ci/github-actions.yml): start your app and run the tests on every push and pull request.
- [`examples/ci/github-pr-check.yml`](../examples/ci/github-pr-check.yml): run only the tests a pull request can affect, against its preview, with one comment ([PR_CHECK.md](PR_CHECK.md)).
- [`examples/ci/github-actions-ai-fix.yml`](../examples/ci/github-actions-ai-fix.yml): a nightly run with AI healing that opens a pull request with the locator fixes.

While the healwright repository is private, other repositories can use the
action only after you allow it under **Settings → Actions → General → Access**
in the healwright repository, or they can check it out with a token (shown at the
bottom of the example workflow).

## 4. Jenkins and GitLab

- [`examples/ci/Jenkinsfile`](../examples/ci/Jenkinsfile): runs in the official Playwright image; test failures mark the build **unstable** through the `junit` step, configuration errors fail it; the HTML report is published with the HTML Publisher plugin.
- [`examples/ci/gitlab-ci.yml`](../examples/ci/gitlab-ci.yml): the same for GitLab, with JUnit results shown in merge requests.

## 5. AI healing in CI

AI healing is off by default in CI, so a run is deterministic and costs nothing.
With `ANTHROPIC_API_KEY` set:

- `--ai-healing suggest`: when every recorded locator of a step fails, Claude finds the element, the run continues, and the fix is listed in the report for review. Test files are not changed.
- `--ai-healing auto --update-tests`: as above, and fixes that pass the same safety gate as the studio's auto mode (no risk flags, confidence at least `AI_AUTO_HEAL_MIN_CONFIDENCE`, at most `AI_AUTO_HEAL_MAX_PER_RUN` per run) are written back to the test's JSON file. Commit them through a pull request (see the AI-fix example), never straight to your main branch.

Only single-test JSON files are rewritten; files holding several tests are left alone.

## 6. Run history and the dashboard

Send each CI run to the studio so it shows up on the
[test health dashboard](DASHBOARD.md) (flaky tests, pass-rate trend, AI-fix
history):

```bash
STUDIO_TOKEN=hwt_... npx healwright run healwright-tests --retries 1 --upload https://studio.example.com --workspace default
npx healwright upload healwright-report/results.json --upload https://studio.example.com   # an existing report
```

`--upload` also reads `HEALWRIGHT_UPLOAD_URL`, and `--workspace` reads
`HEALWRIGHT_WORKSPACE`. The token needs the editor role in the workspace. A
failed upload prints a warning and does not change the exit code. With the
GitHub Action, set the `upload-url`, `workspace` and `token` inputs.

## 7. Faster feedback: shards, last failed, merge

**Split a big suite across machines.** Every machine gets the same test list and takes its part with `--shard i/n`. Pass an earlier `results.json` with `--durations` and the parts are balanced by how long each test took (longest first to the least-loaded shard), instead of by count.

```yaml
jobs:
  e2e:
    strategy: { matrix: { shard: [1, 2, 3] } }
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: abhishekbhardwajab/healwright@main
        with:
          tests: healwright-tests
          report-dir: healwright-report-${{ matrix.shard }}
          artifact-name: healwright-${{ matrix.shard }}
          args: --shard ${{ matrix.shard }}/3
  report:
    needs: e2e
    if: always()
    runs-on: ubuntu-latest
    steps:
      - uses: actions/download-artifact@v4
      - run: npx healwright merge healwright-*/results.json --report-dir healwright-report
```

`healwright merge <results.json...>` combines the parts into one `index.html`, `junit.xml` and `results.json` (screenshots are copied along) and exits like a normal run. A test that appears in several inputs keeps its latest result, so merging a re-run on top of the original gives the final picture.

**Re-run only what failed.** After a fix, `--last-failed healwright-report/results.json` runs just the tests that failed or were flaky in that report; nothing failed means nothing to run (exit 0).

```bash
npx healwright run healwright-tests --last-failed healwright-report/results.json --report-dir rerun
npx healwright merge healwright-report/results.json rerun/results.json --report-dir final
```

| Option | |
|---|---|
| `--shard <i/n>` | Run part i of n (1-based). |
| `--durations <results.json>` | Balance shards by earlier durations. |
| `--last-failed <results.json>` | Only tests that failed or were flaky there. |

## Multi-tenant notes

Nothing in the runner assumes a single user. Tests reach it through the same
`Store` port and per-tenant encryption scope the studio uses, or over the studio
API with a token; every report records the tenant; and `results.json` is a
stable, versioned format (`"version": 1`) for a hosted service to ingest.
