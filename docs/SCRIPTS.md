# Script suites: run the tests you already have

Most teams already own test code: Selenium in Java, Python, JavaScript or C#,
Cypress, Playwright, WebdriverIO, pytest, Robot Framework, a shell script that
calls an API. **Script suites** run that code on the healwright studio, on
demand or on a schedule, put the results in run history (dashboard, flaky
ranking, failure alerts), and send a summary to the places the team reads:
**Slack, Microsoft Teams, email, Google Chat, Discord or any webhook**.

Nothing has to be rewritten or recorded again.

## How it works

1. **Paste the link.** On the **Script suites** page press **Add your tests**
   and paste the link to your repository: the address of its page, of a branch
   or folder in it, or the clone address. No repository? Choose a `.zip` or
   `.tar.gz` of the project instead. For a private repository, healwright asks
   for a read-only access token.
2. **Check what was found.** healwright reads the project and lists the suites
   in it, with the command, install step, result files and container image
   already filled in. Untick what you do not want. Under **How it will run** you
   can change the name, install step and command, and under **Settings your
   tests read** you can fill in the variables your code expects.
3. **Press Add and run.** The first run starts and its results appear below.
4. **Schedule it.** Press **Edit** on the suite and add one or more schedules ("Every weekday 07:00", or any
   cron expression) in your time zone.
5. **Send the results.** Pick destinations from the workspace's **🔔 Alerts**
   settings and, for each, when it hears about a run: **every run**, **only
   when it fails**, or **only when the result changes** (broke, or fixed).

Each run shows its status, every test case with its error, the full output,
the commit (git suites), and which destinations were told.

![What healwright found in a repository](screenshots/suite-import.png)

### What healwright recognises

| Project | How it knows |
| --- | --- |
| Java with Maven or Gradle | `pom.xml`, `build.gradle(.kts)`. A Maven profile that picks other tests (`-Papi`) becomes a suite of its own |
| Playwright, Cypress, WebdriverIO, Jest, Vitest, Mocha, Cucumber | `package.json`, its lockfile and scripts. Other tools run through `npm test` |
| pytest, Robot Framework, Behave | `requirements*.txt`, `pyproject.toml`, `Pipfile`, `.robot` files |
| .NET | test projects (`Microsoft.NET.Test.Sdk`) |
| Anything else | `run-tests.sh` or `test.sh` at the top, or **Set it up by hand** |

- **Browsers.** Selenium projects get the studio's browser grid when it is
  available. If the code reads the address from another variable, such as
  `HUB_URL`, that variable is filled in too. If it reads none, a note says so.
- **Missing programs.** Without containers, tests run on the studio's own
  machine. If Maven, Node.js or Python is not installed there, healwright says so
  before you run.
- **Safety.** Looking at a project only reads files: nothing from it is run or
  kept, and only owners can do it. The same git rules apply as for a run.
- It works from the files alone, so check the first run. Tests that need a
  database or a site of their own still need those.

### Setting it up by hand

**Set it up by hand** opens the full form: pick a runtime, change the install
step and command, and list the result files, e.g.
`**/target/surefire-reports/*.xml`. healwright reads JUnit XML (written by
practically every framework), TRX (`dotnet test`) and its own `results.json`.
With no result files, the exit code decides pass or fail.


| Framework | Install step | Command | Result files |
| --- | --- | --- | --- |
| Selenium Java / TestNG / JUnit (Maven) | | `mvn -B test` | `**/target/surefire-reports/*.xml` |
| Selenium Java (Gradle) | | `gradle test --no-daemon` | `**/build/test-results/**/*.xml` |
| Selenium Python / pytest | `pip install -r requirements.txt` | `python -m pytest --junitxml=results/junit.xml` | `results/*.xml` |
| Robot Framework | `pip install -r requirements.txt` | `robot --xunit results/junit.xml tests` | `results/*.xml` |
| Playwright (JS/TS) | `npm ci` | `npx playwright test --reporter=junit` with `PLAYWRIGHT_JUNIT_OUTPUT_NAME=results/junit.xml` | `results/*.xml` |
| WebdriverIO | `npm ci` | `npx wdio run wdio.conf.js` (junit reporter, `outputDir: 'results'`) | `results/*.xml` |
| Cypress | `npm ci` | `npx cypress run --reporter junit --reporter-options "mochaFile=results/junit-[hash].xml"` | `results/*.xml` |
| Jest | `npm ci` | `npx jest --ci --reporters=default --reporters=jest-junit` | `junit.xml` |
| Selenium C# / NUnit / xUnit / MSTest | | `dotnet test --logger "trx;LogFileName=results.trx" --results-directory results` | `results/*.trx` |
| Node's own test runner | | `node --test --test-reporter=junit --test-reporter-destination=results/junit.xml` | `results/*.xml` |
| Anything else | | `./run-tests.sh` | none: exit code 0 = passed |

Re-runs reported by the framework (Surefire's `rerunFailingTestsCount`,
`flakyFailure`, or a test reported failed then passed) count as **flaky**, not
failed, everywhere in healwright.

## Selenium and WebdriverIO suites: use the grid

Tick **Give it this studio's browser grid** and the run gets
`SELENIUM_REMOTE_URL` (and `HEALWRIGHT_GRID_URL`) pointing at this studio's
WebDriver grid, with a short-lived credential already in it. Tests that build a
`RemoteWebDriver` from that variable run unchanged, and every session shows up
on the **Grid** page with its command log, screenshots and video:

```java
new RemoteWebDriver(URI.create(System.getenv("SELENIUM_REMOTE_URL")).toURL(), new ChromeOptions());
```

```python
webdriver.Remote(command_executor=os.environ["SELENIUM_REMOTE_URL"], options=webdriver.ChromeOptions())
```

The credential is a temporary token for the person who started the run (or
the suite's last editor, for scheduled runs) and is deleted when the run ends.
It only opens grid sessions, and only in the suite's workspace: the studio API,
its WebSocket and run files refuse it, so code in the suite (or in the
repository it checks out) cannot use it to read other workspaces.

## Variables and secrets

- **Variables** (`BASE_URL=https://staging.example.com`) are plain settings.
- **Secret variables** (passwords, API keys, `GIT_TOKEN`) are encrypted with
  the tenant's data key, bound to the suite, never returned by the API, and
  masked as `••••` in the output, in test errors and in messages.
- A schedule can add its own variables (e.g. a nightly run against
  production with `TARGET=prod`).
- The run sees **nothing of the studio's own environment**: no `DATA_KEY`, no
  AI provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...), no cloud credentials. Only `PATH`, locale, proxy and
  CA-certificate settings are passed through on the local executor, plus
  anything an administrator lists in `SCRIPTS_PASS_ENV`.
- healwright sets `CI=true`, `HEALWRIGHT=1`, `HEALWRIGHT_RUN_ID`,
  `HEALWRIGHT_SUITE` and `HEALWRIGHT_TRIGGER` (`manual`, `schedule`, `api`).

## Where suites run (executors)

Running a suite runs its code, so where it runs is an administrator's choice:

| `SCRIPTS=` | What happens | Use it for |
| --- | --- | --- |
| `docker` | Every run in a fresh container from the suite's image: all Linux capabilities dropped, `no-new-privileges`, memory / CPU / process limits, its own `/tmp`, only the run's work folder mounted, network as configured (`SCRIPTS_DOCKER_NETWORK=none` cuts it off entirely). | Any shared studio. **Recommended.** |
| `local` | A child process on the studio machine, in its own process group (the whole tree is killed at the time limit), its own `HOME` and temp folder, with a scrubbed environment. No isolation from the machine itself. | One person on their own machine. |
| `off` | Script suites are switched off. | |

Default: `local` when the studio is on localhost with no sign-in (one person,
their own scripts); **off** otherwise. On a shared studio, `SCRIPTS=local`
refuses to start unless `SCRIPTS_ALLOW_LOCAL=true` is also set.

A hosted deployment plugs in its own executor (a Kubernetes Job, an ECS task, a
microVM) through the `ScriptExecutor` interface in `src/scripts/executor.ts`,
and its own file storage through `SuiteSourceStore` in `src/scripts/sources.ts`.

Default images per runtime: `node:22-bookworm`, `python:3.12-slim`,
`maven:3.9-eclipse-temurin-21`, `gradle:8-jdk21`, `mcr.microsoft.com/dotnet/sdk:8.0`,
`cypress/included:latest`, `ubuntu:24.04`. Set the suite's image for anything
else, e.g. `mcr.microsoft.com/playwright:v<your version>-noble` for Playwright
suites that start their own browsers, or `selenium/standalone-chrome`.

### Other safeguards

- **Who can do what.** Viewers see suites, runs and output. Editors can run a
  suite and stop a run. Only **owners** add or change suites, upload files,
  and set commands, schedules, secrets and destinations, because a suite's
  command is code that runs on the platform. When an editor starts a run, they
  can change the values of the suite's own variables but not add new ones: a
  run gets the suite's secrets, and a variable such as `BASH_ENV`,
  `NODE_OPTIONS` or `LD_PRELOAD` would make the owner's command run other code.
- **Docker runs** get their variables from a file the container reads (and
  deletes) at start, never through the environment of the `docker` command on
  the host, where `LD_PRELOAD`, `PATH` or `DOCKER_HOST` would act on the host.
- **Uploads** are unpacked in memory and refused if any entry is an absolute
  path, goes outside the folder (`..`), is a link or device, or if the archive
  expands past the size limits (zip bombs). `node_modules`, `.git` and similar
  folders are left out.
- **Git**: https only (http for hosts in `SCRIPTS_GIT_ALLOWED_HOSTS`), no
  private addresses unless allow-listed, credentials passed in a header (not
  the URL or the command line), no hooks, no submodules, no redirects, no
  protocols other than https, shallow clone.
- **Result files** are read only if they are regular files inside the run
  folder: a link the run created (to `/etc/passwd`, to the studio's data) is
  ignored. XML is parsed without DTDs or external entities.
- **Network.** With the default `bridge` network a run can reach whatever the
  Docker host can, including cloud metadata addresses (169.254.169.254) and
  internal services. On a cloud VM or a shared studio, give runs a Docker
  network whose egress is filtered, or `SCRIPTS_DOCKER_NETWORK=none` for suites
  that only need the grid on the same host. Git names are checked when the
  suite is saved and again before each clone, but git resolves the name itself,
  so a host that changes its DNS answer in between is not caught: keep
  `SCRIPTS_GIT_ALLOWED_HOSTS` short.
- **Every run starts clean** in its own folder, deleted afterwards (the output
  log is kept).
- **Limits**: a time limit per suite (default 30 minutes, at most
  `SCRIPTS_MAX_TIMEOUT_MINUTES`), `SCRIPTS_MAX_RUNNING` runs at once, 20
  waiting per workspace, 100 suites per workspace, output capped at 5 MB per
  run, 200 runs of history per suite.

## Schedules

Five-field cron (`minute hour day-of-month month day-of-week`) with lists,
ranges, steps and names (`*/15 9-17 * * mon-fri`), or `@hourly`, `@daily`,
`@weekly`, `@monthly`. Each schedule has an IANA time zone, so "07:00
Europe/London" stays 07:00 when the clocks change; the hour the clocks go back
runs once, and a time skipped when they go forward is skipped.

- A schedule does not start a run while the previous run of the same suite is
  still going; it records "skipped" with the reason instead.
- If the studio was down at the scheduled time, that run is skipped (no burst
  of catch-up runs when it comes back) and the next one is planned.
- Turning a suite off keeps its history and stops its schedules.

## Notifications

Destinations are the workspace's integrations (🔔 Alerts): **Slack**,
**Microsoft Teams**, **email** (any SMTP server: Microsoft 365, Google
Workspace, Amazon SES, SendGrid, a company relay), **Google Chat**,
**Discord** and **signed webhooks** (for PagerDuty, Opsgenie, ServiceNow or
your own bot). The message says pass or fail, the totals, why it failed, the
first failing tests with their errors, whether it was scheduled, the commit,
and links to the run.

Two ways to subscribe:

- **Per suite**: in the suite, tick a destination and choose *every run*,
  *only failures* or *only when the result changes*.
- **Every suite**: turn on the **Script suite results** event on an
  integration in 🔔 Alerts.

Script runs also land in run history like CI runs, so the usual alerts apply
to them too: a **Jira** integration files one issue per test that really
fails (not flaky ones) and comments on it while it stays open. A destination
already told about the run by its suite does not get a second message for the
same failures.

Webhook payloads have `kind: "suite.run"` and a `suite` object:

```json
{
  "version": 1, "kind": "suite.run", "title": "❌ Checkout regression failed (41/42 passed)",
  "suite": {
    "suiteId": "suite-…", "suiteName": "Checkout regression", "runId": "srun-…",
    "status": "failed", "trigger": "schedule", "schedule": "Every weekday at 07:00",
    "durationMs": 184000, "exitCode": 1, "commit": "9f2c1e…",
    "totals": { "total": 42, "passed": 41, "failed": 1, "skipped": 0, "flaky": 0 },
    "failures": [{ "name": "com.acme.CheckoutIT › refunds", "error": "NoSuchElementException: …" }],
    "previous": "passed"
  },
  "links": { "suiteRun": "https://healwright.example.com/#/scripts?run=srun-…" }
}
```

## From the command line or CI

```bash
export HEALWRIGHT_URL=https://healwright.example.com HEALWRIGHT_TOKEN=hwt_…
healwright suite list
healwright suite upload "Checkout regression" ./e2e        # packs the folder, skips node_modules/target/.git
healwright suite run "Checkout regression" --wait --env TARGET=staging
# exit code: 0 passed, 1 failed, 2 could not run
```

## From your IDE: run the scripts you have open

Developers can run the tests in the project they have open, as they are on
their disk (uncommitted changes included), on the studio with one command. No
upload step, no change to the suite:

```bash
healwright run-scripts                                   # the folder holding .healwright.json (or here)
healwright run-scripts --file tests/test_login.py        # one test file
healwright run-scripts ./e2e --suite "Checkout regression" --command "mvn -B test -Dtest=LoginIT"
```

What happens:

1. The CLI packs the folder (leaving out `node_modules`, `.git`, `target`,
   `build`, `dist`, virtualenvs, anything in `exclude`, and `.env` files) and
   sends it to `POST …/suites/:sid/local-runs`.
2. The studio runs it once with the suite's settings: runtime, image, setup,
   result files, variables, time limit, grid. The run gets its own folder and
   runs in the same executor (the Docker sandbox on a shared studio) as every
   other run. The suite's own files are not touched.
3. The output streams back to the terminal (the IDE's terminal panel) as it
   runs, then the result and failed tests are printed with a link to the run.
   Exit code 0 passed, 1 failed, 2 could not run. Ctrl+C (or the IDE's stop
   button) cancels the run on the studio too.

`.healwright.json` in the project root holds the shared settings, so the
command needs no options. Commit it with the tests; it never holds the token
(set `HEALWRIGHT_TOKEN`, an API token from the Team page):

```json
{
  "server": "https://healwright.example.com",
  "workspace": "default",
  "suite": "Checkout regression",
  "fileCommand": "python -m pytest {file} --junitxml=results/junit.xml",
  "exclude": ["reports", "**/*.mp4"]
}
```

`--file` puts the file's path inside the project (forward slashes, as the
sandbox sees it) where `{file}` is in `fileCommand` (or `--command`), and in
`HEALWRIGHT_FILE`. Other keys: `command`, `setup`, `label`, `env`, `history`,
`notify`.

Ready-made IDE set-ups are in [`examples/ide`](../examples/ide):

| IDE | File | Gives you |
| --- | --- | --- |
| VS Code | `vscode/tasks.json` (copy to `.vscode/`), `vscode/keybindings.json` | Tasks "run all tests" (default test task), "run current file", "run all and share results"; Ctrl+Alt+H for the current file |
| IntelliJ IDEA, PyCharm, WebStorm, Rider… | `jetbrains/healwright_run_all.run.xml` (copy to `.run/`) | A run configuration in the toolbar |
| Any JetBrains IDE | `jetbrains/External Tools.xml` | Right-click a test file > External Tools > "healwright: run this file" |
| Anything else | | Any command runner: `healwright run-scripts --file <path>` |

Rules for runs from local files:

- **Roles.** Editors and owners can start them; viewers cannot. With
  `SCRIPTS=local` (no containers) only owners can, because the files run as
  the studio's own user on its machine. An owner can
  turn them off per suite (Edit suite > "Developers may run these settings on
  the files open in their IDE", or `localRuns: false`).
- **Secrets.** The suite's secret variables go only to runs an owner starts.
  An editor's files could print them, so their runs get none and the log says
  so. Owners can leave them out too with `--no-secrets`.
- **Quiet by default.** A developer's run is work in progress: it stays out of
  run history (dashboard, flaky ranking), does not change the suite's "last
  run", is not compared for "changed" notifications, does not hold up
  schedules, and notifies nobody. `--history` and `--notify` opt in.
- Every run shows "from IDE" and its label (folder and git branch by default)
  on the Scripts page, and the activity log records who started it with which
  command.

## API

| Method | Path | Role | |
| --- | --- | --- | --- |
| GET | `/api/scripts/runtimes` | any | Runtimes, executor, limits |
| POST | `/api/scripts/cron` | any | `{cron, timezone}` → description and next 5 times |
| GET | `/api/workspaces/:id/suites` | viewer | Suites (no secrets) |
| POST | `/api/workspaces/:id/suites` | owner | Create |
| POST | `/api/workspaces/:id/suite-inspect` | owner | `{url, token?}` → the suites and variables found, or `{needsToken}`. Saves nothing |
| POST | `/api/workspaces/:id/suite-inspect/files?name=x.zip` | owner | The same for an archive sent as the raw body |
| GET / PATCH / DELETE | `/api/workspaces/:id/suites/:sid` | viewer / owner / owner | Read (with file list), change, delete |
| PUT | `/api/workspaces/:id/suites/:sid/files?name=x.zip` | owner | Upload the archive as the raw body |
| POST | `/api/workspaces/:id/suites/:sid/runs` | editor | Run now; `{env}` changes the suite's variables (owners may add new ones) |
| POST | `/api/workspaces/:id/suites/:sid/local-runs?command=&setup=&label=&env=NAME=value&history=1&notify=1&secrets=0` | editor (owner with `SCRIPTS=local`) | Run the archive in the body (local files) once with the suite's settings |
| GET | `/api/workspaces/:id/script-runs?suiteId=&limit=` | viewer | Runs, newest first |
| GET | `/api/workspaces/:id/script-runs/:rid` | viewer | One run with tests and output tail |
| GET | `/api/workspaces/:id/script-runs/:rid/log?offset=N` | viewer | Full output (text); with `offset`, only the bytes after N, and `x-log-size` / `x-run-active` headers for following a run |
| POST | `/api/workspaces/:id/script-runs/:rid/cancel` | editor | Stop |

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `SCRIPTS` | `local` on localhost without sign-in, else `off` | `docker`, `local` or `off` |
| `SCRIPTS_ALLOW_LOCAL` | unset | `true` allows `SCRIPTS=local` on a shared studio |
| `SCRIPTS_MAX_RUNNING` | 2 | Suite runs at once |
| `SCRIPTS_MAX_TIMEOUT_MINUTES` | 180 | Upper limit for a suite's time limit |
| `SCRIPTS_MAX_UPLOAD_MB` | 100 | Largest upload |
| `SCRIPTS_PASS_ENV` | unset | Host variables runs may see (comma-separated, e.g. `PIP_INDEX_URL`) |
| `SCRIPTS_GIT_ALLOWED_HOSTS` | unset | Private git hosts (`host` or `host:port`), e.g. a self-hosted GitLab |
| `SCRIPTS_GRID_URL` | `http://127.0.0.1:<port>/wd/hub` for local runs | Grid address as runs see it (for docker: e.g. `http://host.docker.internal:3000/wd/hub` with `SCRIPTS_DOCKER_ADD_HOSTS=host.docker.internal:host-gateway` and the studio listening on that interface) |
| `SCRIPTS_DOCKER_NETWORK` | `bridge` | `none`, `host` or a named network |
| `SCRIPTS_DOCKER_MEMORY`, `SCRIPTS_DOCKER_CPUS` | `2g`, `2` | Per-run limits |
| `SCRIPTS_DOCKER_USER` | image default | Run as `uid:gid` |
| `SCRIPTS_DOCKER_ADD_HOSTS` | unset | Extra `--add-host` entries |
| `SCRIPTS_DOCKER_BIN` | `docker` | Or `podman` |

## Not done yet

- Runs from local files keep the sent files in the studio's own run folder
  until the run starts; a multi-instance hosted deployment needs them in
  object storage (like suite files) so any worker can pick the run up.
- No VS Code or JetBrains plugin yet: the IDE set-ups are tasks, run
  configurations and external tools calling the CLI. Results do not show in
  the IDE's test explorer.

- Artifacts from runs (screenshots, HTML reports, videos the suite writes) are
  not kept; only the output and parsed results are.
- No matrix runs (the same suite across several browsers or environments in
  one go); add one suite per variant for now.
- Schedules run on the studio process; a multi-instance hosted deployment needs
  a shared lock so only one instance fires each schedule.
- Allure, Mochawesome and Cucumber JSON are not read directly (their tools all
  write JUnit XML as well).
- Interactive buttons in Slack/Teams messages ("re-run") need a public callback
  URL and are not built.
