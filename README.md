# healwright

healwright is a record-and-play test studio built on Playwright. Record real interactions in a live browser, review and edit the steps, read the generated Playwright test, and replay it with step-by-step results. When the app changes and a locator breaks, healwright heals it during the run (with ranked fallback locators, then optionally an AI model you choose) and puts every fix up for review. Teams share tests in workspaces, run them in CI, watch flaky tests on a dashboard, and get alerts in Slack, Teams or Jira.

> Proof of concept: see the known limitations in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

![Recording in the studio](docs/screenshots/studio-recording.png)

## What's inside

| | Feature | In one line | Docs |
|---|---|---|---|
| 🙂 | [Simple view](docs/SIMPLE_VIEW.md) | healwright for people who are not testers: check a whole website from its address, show a task once and have it checked every day, results in plain words | [SIMPLE_VIEW.md](docs/SIMPLE_VIEW.md) |
| 🧭 | [Guided tour](docs/TOUR.md) | Shows new people every switched-on tool, one at a time; play it again from Settings, whole or per feature | [TOUR.md](docs/TOUR.md) |
| 🧠 | [QA test planner](#qa-test-planner) | Requirements, dev notes and Confluence pages in; risk-based plan with sanity, smoke, E2E, regression and boundary cases out | [PLANNER.md](docs/PLANNER.md) |
| ✍️ | [AI writes planned tests](docs/PLAN_AGENT.md) | Carries out an approved plan case in a real browser and saves it as a test for a person to check. Reports it when the app does not match the plan | [PLAN_AGENT.md](docs/PLAN_AGENT.md) |
| 🎬 | [Record and replay](#record-and-replay) | Record in a live Chromium, edit steps, export a Playwright spec, replay with per-step results | [Using the studio](#using-the-studio) |
| 🔌 | [API steps](#api-steps) | HTTP requests with checks inside a UI test, sharing the page's cookies; pass values to later steps | [API_STEPS.md](docs/API_STEPS.md) |
| 🌐 | [Cross-browser replay](#cross-browser-replay) | Replay the same recorded test in Chromium, Firefox and WebKit, in the studio and in CI | [CROSS_BROWSER.md](docs/CROSS_BROWSER.md) |
| 🔌 | [Replay over WebDriver](#replay-over-webdriver) | Run recorded tests on any Selenium-compatible grid, device cloud or driver, in the browsers and versions it offers | [WEBDRIVER.md](docs/WEBDRIVER.md) |
| 📦 | [Export a complete code project](#export-a-complete-code-project) | Recorded tests as a project your team owns: feature files, step definitions, locators and helpers in Java, TypeScript or Python, for Selenium, Playwright or Appium | [CODE_PROJECTS.md](docs/CODE_PROJECTS.md) |
| 🔀 | [Export to other frameworks](#export-to-other-frameworks) | The same test as Selenium (Java, Python, JS, C#), WebdriverIO, Cypress or Playwright (TS, Python, Java, C#) code, with the framework version pinned | [FRAMEWORKS.md](docs/FRAMEWORKS.md) |
| 📸 | [Visual snapshots](#visual-snapshots) | Screenshot checks against approved baselines, side-by-side diff review, AI tells real changes from noise | [VISUAL.md](docs/VISUAL.md) |
| ✨ | [AI self-healing](#ai-self-healing-and-prompt-editing) | Broken locators fixed during the run, every fix shown for review; edit tests in plain English | [ARCHITECTURE.md §8](docs/ARCHITECTURE.md#8-ai-self-healing-and-prompt-editing) |
| 🧠 | [Any AI provider](#ai-self-healing-and-prompt-editing-any-model-provider) | Anthropic, OpenAI, Azure OpenAI, Gemini, Bedrock or your own model; each workspace can choose its own | [AI-PROVIDERS.md](docs/AI-PROVIDERS.md) |
| 🩺 | [Failure triage](#failure-triage) | Every failure labelled product bug, environment, test data, behaviour change, broken locator, slowness or flaky, with the evidence and grouped by root cause | [TRIAGE.md](docs/TRIAGE.md) |
| 🩺 | [Test doctor](#test-doctor) | Finds fixed waits, fragile locators, missing checks, plain-text passwords and copied steps, with one-click fixes, in the studio and CI | [TEST_DOCTOR.md](docs/TEST_DOCTOR.md) |
| 🎲 | [Test data](#test-data) | `${fake.email}`, `${unique}`, `${date:+3d}` fresh every run and reproducible by seed; tables from CSV, Excel, XML, JSON or text files, one run per row | [TEST_DATA.md](docs/TEST_DATA.md) |
| 🔁 | [Retries and quarantine](#retries-and-quarantine) | Smart re-runs (only failures a re-run can fix), waits between attempts, step retries, and quarantine for known-flaky tests, in CI and the studio | [RETRIES.md](docs/RETRIES.md) |
| 🚀 | [Run in CI](#run-in-ci) | `healwright run` CLI, GitHub Action, Jenkins and GitLab examples, JUnit/HTML/JSON reports | [CI.md](docs/CI.md) |
| 🔁 | [Rerun new tests](#rerun-new-tests-before-they-count) | Runs new and changed tests ten times on their pull request, half of them with a slower server, before they join the build | [PROVE.md](docs/PROVE.md) |
| 🎯 | [Bug-catching score](#bug-catching-score) | Plants bugs in the data pages receive, shows which ones no test notices, and says which check to add | [BUG_SCORE.md](docs/BUG_SCORE.md) |
| 🔀 | [Pull request check](#pull-request-check) | Runs only the tests a pull request can affect, against its preview, with one comment and one pass or fail | [PR_CHECK.md](docs/PR_CHECK.md) |
| ♿ | [Accessibility checks](#accessibility-checks-wcag-22-aa) | Every page a test reaches checked against WCAG 2.2 AA, with an optional CI gate | [ACCESSIBILITY.md](docs/ACCESSIBILITY.md) |
| 🌐 | [Environments](#environments-dev-staging-production) | Run the same tests on dev, staging or production: base URL, variables and encrypted secrets per environment | [ENVIRONMENTS.md](docs/ENVIRONMENTS.md) |
| 🧩 | [Shared steps](#shared-steps-saved-sign-in-and-clean-up) | Record "Log in" once and reuse it everywhere, start later tests already signed in, clean-up steps that run after a failure | [SHARED_STEPS.md](docs/SHARED_STEPS.md) |
| 🛰 | [Network rules](#network-rules-block-fake-or-slow-down-requests) | Block flaky third parties, fake API answers and errors, slow an API down, fail when a call never happens | [NETWORK.md](docs/NETWORK.md) |
| ⚡ | [Exception handling](#exception-handling) | Per step, group, test and workspace rules for failed steps: retry after closing a popup or signing in again, continue, or fail fast; built-in handlers | [EXCEPTIONS.md](docs/EXCEPTIONS.md) |
| 🪵 | [Server logs during runs](#server-logs-during-runs) | Errors from Splunk, Grafana Loki, Datadog, Elasticsearch or any JSON API next to the step they happened in; decide once (known Jira bug, ignore, pass through) and later runs follow | [LOGS.md](docs/LOGS.md) |
| 🔌 | [Company MCP servers](#company-mcp-servers) | Plug in the MCP servers your company already runs: test steps call their tools (create data, check the back office), the planner's AI reads context through read-only tools; pinned tools, sealed secrets, SSRF-safe | [MCP.md](docs/MCP.md) |
| 🧑‍💻 | [Coding agents](#coding-agents) | Claude Code, Cursor and Copilot find, run and draft your tests while they change the app; drafts wait for a person | [CODING_AGENTS.md](docs/CODING_AGENTS.md) |
| 🐞 | [Bug reports](#bug-reports-from-failed-runs) | A ready-to-file report for every failed run: steps to reproduce, expected vs actual, screenshot, console errors, history; copy or file in Jira | [BUG_REPORTS.md](docs/BUG_REPORTS.md) |
| ✍️ | [Team defect style](#team-defect-style) | Learns how your team writes and files bugs in Jira (title pattern, sections, priority, severity, labels, components, attachments) and drafts new ones the same way, reviewed before filing; learns from every correction | [DEFECT_STYLE.md](docs/DEFECT_STYLE.md) |
| 📊 | [Test health dashboard](#test-health-dashboard) | Pass-rate trends, flaky-test ranking, slowest steps, self-heal timeline and time saved | [DASHBOARD.md](docs/DASHBOARD.md) |
| 🔔 | [Alerts](#alerts-slack-teams-jira-and-webhooks) | Real failures, flaky tests and fixes to review in Slack or Teams; a Jira issue per real failure | [INTEGRATIONS.md](docs/INTEGRATIONS.md) |
| 🎛 | [Feature switches](#feature-switches) | A workspace owner turns each feature on or off for the team; what is off is hidden, and its data is kept | [FEATURES.md](docs/FEATURES.md) |
| 👥 | [Teams](#work-as-a-team) | Accounts, workspaces, viewer/editor/owner roles, comments on steps, sharing, activity trail | [TEAM.md](docs/TEAM.md) |
| 🔐 | [Single sign-on](#single-sign-on) | Google, Microsoft Entra ID or any OIDC provider, for the studio and the extension | [SSO.md](docs/SSO.md) |
| 🧩 | [Chrome extension](#record-in-your-own-chrome) | Record in your everyday Chrome, with your sign-ins, and save to a workspace | [EXTENSION.md](docs/EXTENSION.md) |
| 🪟 | [Windows desktop apps](#windows-desktop-apps) | Record and replay Win32/WPF/UWP apps through WinAppDriver or Appium, with the same self-healing; healwright also runs on Windows | [WINDOWS.md](docs/WINDOWS.md) |
| 📱 | [Mobile testing](#mobile-web-and-native-apps) | Record and replay on emulated phones (tap, swipe), and native Android/iOS apps through Appium | [MOBILE.md](docs/MOBILE.md) |
| 🧪 | [Script suites](#script-suites-run-the-tests-you-already-have) | Bring existing tests in any language (Selenium Java/Python/JS/C#, Cypress, Playwright, WebdriverIO, pytest, Robot, .NET): upload or link the repo, run them here or on a schedule, results to Slack, Teams, email, Google Chat, Discord or a webhook | [SCRIPTS.md](docs/SCRIPTS.md) |
| 📡 | [Synthetic monitors](#synthetic-monitors-one-action-many-times-from-many-places) | Run an HTTP ping, a page load or a recorded test as many times as you want, N at a time, from the studio and regional agents at the same moment: status, load and finish time per attempt, min/avg/p95/max per location, budgets, schedules and alerts | [MONITORING.md](docs/MONITORING.md) |
| 🤖 | [AI agent testing](#ai-agent-testing-copilot-studio-and-other-chat-agents) | Test chat agents (Copilot Studio over Direct Line, OpenAI-compatible endpoints, any JSON chat API) with golden-set conversations: check the reply, the topic that fired, variables, citations, tool and flow calls, hand-over and reply time; repeat runs for non-determinism; gates; CSV import; CI command | [AGENT_TESTING.md](docs/AGENT_TESTING.md) |
| ⚖️ | [AI jury](#ai-agent-testing-copilot-studio-and-other-chat-agents) | Several models judge an agent's answers, a stronger one settles splits, unsure verdicts go to a person | [AI-JURY.md](docs/AI-JURY.md) |
| 💥 | [Fault server](#ai-agent-testing-copilot-studio-and-other-chat-agents) | Tools and flows that fail on purpose, to see how an agent copes | [FAULT_SERVER.md](docs/FAULT_SERVER.md) |
| 🚦 | [Release readiness](#release-readiness) | A definition of done from live results, sign-offs by role, and an audit trail per release | [READINESS.md](docs/READINESS.md) |
| 📨 | [Stakeholder digests](#stakeholder-digests) | Reports for executives, product, compliance and QA, on a schedule or as a read-only link | [REPORTS.md](docs/REPORTS.md) |
| 🕸 | [healwright grid](#healwright-grid-run-selenium-webdriverio-and-appium-tests) | Point Selenium (Java, Python, JS, C#), WebdriverIO or Appium tests at `/wd/hub`, or Playwright tests at `/playwright`: pick browser and version, get logs, screenshots and video per session, with sign-in and session limits | [GRID.md](docs/GRID.md) |

Some of these are off until a workspace owner turns them on under **Features** (for example the grid, monitors, script suites, accessibility checks, AI agent testing and server logs). If you cannot find something, look there first. The defaults are in [docs/FEATURES.md](docs/FEATURES.md).

### Finding your way around

The first time you open an empty studio it asks what brings you here: the [simple view](docs/SIMPLE_VIEW.md) for people who are not testers, or all tools, described below. Switch later with **Show all tools** at the top of the simple view, or **Use the simple view** in the menu under your name.

All tools has one page per job, in the sidebar on the left. New here? The studio offers a [guided tour](docs/TOUR.md) the first time, and **Guided tour** under Settings plays it again. **Get started** shows what to do next: it tracks how far your workspace is through setup (first test, a check, a run, CI, alerts, team, AI) from real data, and links each step to the page that does it.

| Group | Page | What it is for |
|---|---|---|
| | Get started | The setup checklist, and which page solves which everyday QA problem |
| | Dashboard | Pass-rate trend, flaky ranking, slowest and most failing steps, self-heal timeline |
| Build | Tests | Every test with its last result and a strip of its last 10 runs. Search, filter to failing, flaky or never run; run, clone, export or delete |
| | Recorder | Record, edit steps, replay, read the generated code, AI edits, comments and activity for one test |
| | Test planner | Turn requirements and dev notes into a risk-based test plan |
| | Shared steps | Steps like Log in, recorded once and used in many tests |
| | Environments | Run the same tests on dev, staging or production |
| | Network * | Block, fake or slow down what the page talks to |
| Run | Runs | Recent studio and CI runs, newest first, with the failing step, branch and commit; last-24-hours counts |
| | Script suites * | Run the tests you already have, in any language, on demand or on a schedule |
| | AI agents * | Test chat agents: answers, topics, tools and safety |
| | Monitors * | Repeat one action from several places and time it |
| | Grid * | Run Selenium, WebdriverIO, Appium and Playwright tests from any language here |
| | Run in CI | Copy-paste setup for GitHub Actions, GitLab, Jenkins or the CLI, already filled in with this studio's address and workspace |
| Review | Bug reports | Ready-to-file bug reports from failed runs |
| | Server logs * | Errors from your logging tools, and what the team decided about each one |
| | Release readiness * | Definition of done, sign-offs, audit trail and stakeholder digests |
| Settings | Exceptions | What happens when a step fails: retry, recover, continue or fail |
| | Defect style * | Learn how your team writes bugs in Jira |
| | AI model | The AI provider and model this workspace uses |
| | MCP servers * | Connect your company's own MCP servers |
| | Features | Turn features on or off for the workspace |
| | Guided tour | Play the tour again: all of it, one chapter or a single feature |

\* Off until a workspace owner turns it on under Features.

**Alerts** and, in a shared studio, **Members** open from the same Settings group. The button next to your name switches between the day, night and automatic theme. Pages have their own links (`/#/tests`, `/#/runs`, ...); `npm run demo:pages` rebuilds the pictures below.

| Get started | Tests |
|---|---|
| ![Get started checklist](docs/screenshots/pages/start.png) | ![Test library](docs/screenshots/pages/tests.png) |
| **Runs** | **Run in CI** |
| ![Recent runs](docs/screenshots/pages/runs.png) | ![CI setup](docs/screenshots/pages/ci.png) |

Giving a demo? **[docs/DEMO.md](docs/DEMO.md)** is a 15-minute walkthrough with ready-made data, and `npm run demo:screenshots` rebuilds the dashboard, alerts, team and CI report pictures from made-up team data.

### QA test planner

Open **Test planner**, add the requirements (PDF, Confluence page or text) and the developers' implementation notes, pick what kind of system it is (inventory, billing, compliance, HR, CRM, e-commerce, banking, healthcare, or your own), and generate. You get a risk-based test plan like a QA lead would write: a scored risk matrix, sanity, smoke, end-to-end, functional, regression, boundary, negative, security and compliance cases with steps, test data and priority, a requirement-to-case traceability table, and questions about vague or missing requirements. One click turns cases into healwright tests; export to Markdown, CSV (TestRail, Xray, Zephyr) or a Playwright skeleton. With an AI model set up, the AI writes the plan; without one you get a rule-based draft. The AI can also [turn approved cases into tests](docs/PLAN_AGENT.md), which wait for a person to check them.

### Record and replay

Press **Record** and use the site in the live view (or tick *Live window* for a real Chromium window on your desktop). Each step stores ranked locators (test id → role → label → placeholder → text → CSS → XPath), each checked by Playwright at record time. Add assertions by clicking an element, edit, reorder or disable steps, and open **Code** for a standalone `@playwright/test` spec. **Run test** replays the steps with fallback locators, screenshots and logs per step, and you can replay from any step.

![Generated Playwright code](docs/screenshots/studio-code.png)

### Visual snapshots

Add a **Snapshot** step to check how a page or element looks. Each run compares a screenshot with the approved baseline (per browser), with masks for dynamic areas. A change shows the baseline, the new screenshot and a diff side by side, and **Approve as new baseline** takes one click. With AI on, the model says whether the difference is a real change or noise; in auto mode small, confident noise passes. CI keeps baselines in `__snapshots__/` next to the exported tests (`--update-snapshots` to create them), and alerts can report visual changes. See **[docs/VISUAL.md](docs/VISUAL.md)**.

![Reviewing a visual change](docs/screenshots/visual-review.png)

### API steps

Mix API calls into a recorded test with **Add step** → **Call an HTTP API and check the response**: method, URL, headers and body (with `${variables}` and `${secret.NAME}` for tokens), then checks on the status, JSON paths, headers, body or response time. The call shares the page's cookies, so it runs as the signed-in user, and **Save values** passes an id from the response to later steps. Results show each check and the response; exported code uses Playwright's `page.request`. See **[docs/API_STEPS.md](docs/API_STEPS.md)**.

![An API step in the results](docs/screenshots/api-step.png)

### Cross-browser replay
Record once, replay in **Chromium, Firefox and WebKit** (Safari's engine). Pick the browser under **Run settings** in the studio, or run every test in each engine in CI with `--browser chromium,firefox,webkit` (or the Action's `browsers` input). Reports, run history, the dashboard (a per-browser pass rate and a browser filter) and alerts all say which browser a result came from, and flakiness is judged per browser, so a test that only fails in WebKit shows up as a WebKit failure, not as flaky. Need the real thing? **Chromium build** (or `--channel chrome|msedge|chrome-beta|msedge-dev…`) replays in the Google Chrome or Microsoft Edge installed on the machine, and every run records the browser and its version; `healwright browsers` lists what is installed. See **[docs/CROSS_BROWSER.md](docs/CROSS_BROWSER.md)**.

### Export to other frameworks

Your team runs Selenium, WebdriverIO or Cypress? The **Code** tab's **Export as** picker shows the same test as **Selenium** (Java, Python, JavaScript, C#), **WebdriverIO**, **Cypress** or **Playwright** for TypeScript, Python, Java and .NET. `healwright export --format selenium-java --framework-version 4.21.0` writes a whole folder plus the `pom.xml` (or `requirements.txt`, `package.json`, `.csproj`) pinned to that version. Exports wait for elements like Playwright does, read secrets from the environment, follow tabs, frames and dialogs, and say at the top of the file what could not be exported. CI runs the exported recordings in every one of those frameworks. See **[docs/FRAMEWORKS.md](docs/FRAMEWORKS.md)**.

### Export a complete code project

**Export as code** turns the tests you pick into a project that runs without healwright: Gherkin **feature files**, **step definitions**, a file of **locators** per page, and **helpers** with their dependencies. Choose Java, TypeScript or Python, and Selenium, Playwright or Appium. Changing the framework leaves the features and steps as they are. See the files before you download the zip, or use `healwright export --format project --language java --framework selenium --out shop-tests`. See **[docs/CODE_PROJECTS.md](docs/CODE_PROJECTS.md)**.

![The export page with the files of a Java project](docs/screenshots/export-project.png)

### Replay over WebDriver

The same recordings also replay over **W3C WebDriver**: `healwright run tests/ --webdriver https://grid.example.com/wd/hub --webdriver-browser MicrosoftEdge@146` runs them on a Selenium Grid, healwright's own grid, a device cloud or a bare chromedriver, in whatever browsers and versions that server offers. Locators translate to CSS/XPath and still heal onto recorded fallbacks; tabs, frames, shadow DOM, dialogs, shared steps, data rows and secrets all work, and the reports look the same as Playwright runs. In the studio an admin lists the allowed servers (`WEBDRIVER_ALLOWED_URLS`). See **[docs/WEBDRIVER.md](docs/WEBDRIVER.md)**.

### AI self-healing and prompt editing

A recorded fallback locator is used only when it still points at the recorded element, so a button that was removed fails the step (or goes to the AI) instead of clicking the one next to it. When every recorded locator for a step fails, the AI looks at the page and picks the element the step meant. The studio rebuilds locators for it, checks they match exactly that element, and carries on. Each fix shows the old and new locator, the confidence and the reasoning, with **Accept** / **Reject**. In the **AI** tab, describe a change ("drop the Remember me step, check the heading says Welcome") and review the code diff before anything is saved. Optional: needs an AI model (Step 7 below).

![Reviewing an AI locator fix](docs/screenshots/ai-heal-review.png)

### Failure triage

Every failed or flaky test gets a verdict: **product bug** (a 500 or a JavaScript error), **environment problem** (host down, 503, signed out, missing secret), **test data clash** (409, "already exists"), **behaviour changed**, **test needs updating** (locator broke), **too slow** or **flaky**, with the requests and errors behind it, who usually owns it and what to do next. Failures that share a cause are grouped, so twelve red tests from one broken endpoint show up as one line. It is shown in the studio, the CLI, the HTML/JUnit reports, the dashboard and alerts. See **[docs/TRIAGE.md](docs/TRIAGE.md)**.

### Test doctor

The **Test doctor** tab (the stethoscope with a score) scores the open test and lists what will make it flaky, slow or unsafe: fixed waits, CSS/XPath locators, locators that matched several elements, no checks, passwords stored in plain text, tokens in URLs, hard-coded sign-up emails. Most have a **Fix** button (a fixed wait becomes "wait for the next element", a fragile locator is swapped for a recorded role or label, a password moves to a secret). `healwright lint` runs the same checks in CI, `--fix` applies them, and across a workspace it finds duplicate tests and sign-in steps copied into many tests. See **[docs/TEST_DOCTOR.md](docs/TEST_DOCTOR.md)**.

### Test data

**Test data** in the menu takes a CSV, Excel, XML, JSON or text file, shows what it read, connects the columns to the steps of a test and runs the test once per row.

![Test data page](docs/screenshots/test-data-page.png)

Type `${fake.email}`, `${unique}`, `${date:+3d}` or `${random.int:1:100}` into any value, and each run gets fresh data, so tests stop failing with "already registered". Values stay the same within a run (fill `${fake.email}`, then check the page says `Welcome ${fake.email}`) and every run records a seed to replay the exact same values. Paste a CSV under **Data rows** to run one test once per row (admin, editor, viewer), in the studio, in CI (`--data-rows users.csv`) and in exported Playwright code. See **[docs/TEST_DATA.md](docs/TEST_DATA.md)**.

### Run in CI

Export tests, commit them with your app, and run them headless on every change. `healwright run` writes JUnit XML, a single-file HTML report, `results.json` and screenshots, retries failures and reports tests that pass only on a retry as flaky, and exits 0 / 1 / 2 for passed / failed / configuration error.

```bash
npx healwright export --data-dir ./data --out healwright-tests   # or Export JSON in the studio
TEST_PASSWORD=... npx healwright run healwright-tests --base-url https://staging.example.com --retries 1
```

The repository is also a GitHub Action (`uses: abhishekbhardwajab/healwright@main`), with ready-made [GitHub Actions](examples/ci/github-actions.yml), [nightly AI-fix](examples/ci/github-actions-ai-fix.yml), [Jenkins](examples/ci/Jenkinsfile) and [GitLab](examples/ci/gitlab-ci.yml) pipelines. Add `--upload <studio url>` to send the results to the dashboard. Big suite? Split it with `--shard 2/4` (balanced by earlier durations), combine the parts with `healwright merge`, and after a fix re-run just the failures with `--last-failed results.json`. See **[docs/CI.md](docs/CI.md)**.

![HTML report from a CI run](docs/screenshots/demo/ci-report.png)

### Retries and quarantine

`--retries 2` re-runs a failed test, and a pass on a re-run is reported as **flaky**, not passed. By default only failures a re-run can fix get one (environment problems, timeouts, an element that showed up late); a server error, a failed check or a visual change fails at once, with the reason in the report (`--retry-on any` re-runs everything). `--retry-delay 5` waits between attempts, doubling each time, and `--step-retries` sets how often a single step is tried inside one run. The studio has the same options under Run settings. A test that keeps flaking can be **quarantined** from the dashboard, the Tests page or `healwright quarantine add`: it still runs and is reported, but its failures stop failing the build and sending alerts until it is released. See **[docs/RETRIES.md](docs/RETRIES.md)**.

### Accessibility checks (WCAG 2.2 AA)

Turn on **Accessibility** in Run settings (or `--a11y` in CI) and every page a test reaches is checked with axe-core, plus a healwright check that every element the test clicks or types into works from the keyboard. Results list each rule with its impact, WCAG criterion, who it blocks and how to fix it; the AI can explain any violation and propose corrected HTML. `--a11y-fail-on serious` turns it into a CI gate, and the dashboard tracks accessibility debt over time. See **[docs/ACCESSIBILITY.md](docs/ACCESSIBILITY.md)**.

![Accessibility on the dashboard](docs/screenshots/a11y-dashboard.png)

### Environments: dev, staging, production

**Environments** keeps one profile per place your app runs. A profile has a **base URL** (it replaces the site the test was recorded on), **variables** for `${name}` in steps, and **secrets** such as a staging password (encrypted, write-only). Pick the environment next to **Run test**, mark one as the default, and mark production as **protected** so every run has to confirm it. The page also checks a test against an environment before you run it: which URLs move, which variables come from where, and which secrets are missing. In CI, download the profiles as `healwright.environments.json` and run `healwright run --env staging`; secrets come from the CI variables the file names. See **[docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md)**.

![Environments page](docs/screenshots/environments.png)

### Shared steps, saved sign-in and clean-up

**Shared steps** turns steps that many tests repeat (Log in, Add to cart) into one reusable piece: pick a test and a step range, name it, and the test now runs it with a single step. Add it to other tests from the same page, with per-test values for its `${name}` placeholders. When the sign-in page changes, fix the shared steps once; fixes found during a run inside them are offered as fixes to the shared steps. Tick **Reuse sign-in** and only the first test of a run signs in: later ones start from the saved cookies and storage (memory only, 15 minutes by default). Mark a step **Always run** for clean-up that must happen even after a failure. See **[docs/SHARED_STEPS.md](docs/SHARED_STEPS.md)**.

![Shared steps page](docs/screenshots/shared-steps.png)

### Network rules: block, fake or slow down requests

**Network** gives each test control over what its browser talks to. Block analytics, ads and chat widgets (one click for the common ones) so they stop slowing tests down and failing at random; give an API a **fake answer** or an **error** to test empty and error screens without touching the backend; **slow down** an API to check loading states; or **watch** a call and fail the run if it never happens ("checkout must call /api/orders"). After a run, each rule shows how many requests it matched. Rules travel with the test into CI and into the exported Playwright code; `healwright run --block trackers` blocks the common third parties for a whole run. See **[docs/NETWORK.md](docs/NETWORK.md)**.

![Network rules for a test](docs/screenshots/network.png)

### Exception handling

**Exceptions** decides what happens when a step fails, instead of "retry once, then fail". Each error is classified (element not found, blocked by a popup, stale element, network error, server error, failed check, unexpected dialog, crash…) and handed up a chain of levels: the **step**'s own rules, its **shared-steps group**, the **test**, the **run**, the **workspace**, healwright's **built-in** handlers, then the default retry. The first matching rule decides: **retry** after recovery steps (close popups, click a button, reload, wait, or run shared steps such as Log in), **continue** with a warning, **fail** at once, or **pass it up**. Built-ins close cookie banners and modals that cover a button, answer unexpected alerts, retry stale elements and network blips, and never retry a crash or a missing secret. Write rules on the Exceptions page (with templates and a "try an error" box that shows which rule would handle a pasted error), in the test JSON, or in a `healwright.exceptions.json` for `healwright run --exceptions`. See **[docs/EXCEPTIONS.md](docs/EXCEPTIONS.md)**.

![Exception rules for a workspace](docs/screenshots/exceptions-workspace.png)

### Server logs during runs

**Server logs** connects the tools your app already logs to (Splunk, Grafana Loki directly or through Grafana, Datadog, Elasticsearch / OpenSearch, or any JSON HTTP API). After every run healwright reads the errors logged while it ran, groups repeats by a fingerprint (ids, times, users and hosts replaced), and shows each one next to the step it happened in. A failure with a new server error at the failing step is triaged as a likely product bug and not retried. Decide once what an error means: a **known bug** linked to a Jira issue, **ignore** (noise), or **pass through** (expected). The next run that hits it follows that decision on its own, and a Jira alert comments on the linked issue instead of filing another. Filing a bug from a run teaches it too; learned decisions wait on the page for review. CI runs read the same sources from `healwright.logs.json` (`healwright run --logs`). See **[docs/LOGS.md](docs/LOGS.md)**.

![Server errors next to the failing step](docs/screenshots/server-logs-run.png)

### Company MCP servers

**MCP servers** connects the Model Context Protocol servers your company already runs (Streamable HTTP or legacy SSE; bearer, header or OAuth client-credential sign-in). Test steps can call their tools with JSON arguments, check the result and save values for later steps, and the test planner's AI can gather context through the tools an owner marked for AI, which must only read data. Each tool is pinned when approved: if the server changes it, it is blocked until an owner looks again. Secrets are encrypted per workspace and masked in results. CI uses the same servers from `healwright.mcp.json` (`healwright run --mcp`). See **[docs/MCP.md](docs/MCP.md)**.

![MCP tool calls in a run](docs/screenshots/mcp-run.png)

### Bug-catching score

`healwright bug-score healwright-tests --base-url <url>` answers "would our tests notice?". It runs each test with one bug at a time in the data the page receives: a server error, an empty list, a missing item or a wrong value. If the page looked wrong and the test still passed, the report names the check to add. `--fail-under 70` turns the score into a gate. See **[docs/BUG_SCORE.md](docs/BUG_SCORE.md)**.

### Pull request check

`healwright run --changed pr --pr-comment` (or `changed-only` and `pr-comment` in the GitHub Action) picks the tests a pull request can affect from its changed files, runs them against the preview site, and keeps one comment up to date with what failed and why. When it is unclear what a file affects, every test runs. See **[docs/PR_CHECK.md](docs/PR_CHECK.md)**.

### Rerun new tests before they count

`healwright run --changed origin/main --prove 10` (or `prove-new: 10` in the GitHub Action) repeats every new or changed test, each time with a new browser and new data, and every second time with a slower server. A test that does not pass every time fails the check, so it is fixed before it joins the build. See **[docs/PROVE.md](docs/PROVE.md)**.

### Coding agents

`healwright mcp-server` gives Claude Code, Cursor, GitHub Copilot and other MCP clients your tests as tools: list, read, run, explain a failure, and draft. The agent can check its own change against your dev server before it says it is done. Drafts are quarantined until a person approves them, and runs stay on localhost and the sites your tests already use. Set-up for each client is in **[docs/CODING_AGENTS.md](docs/CODING_AGENTS.md)**.

### Bug reports from failed runs

After a failed run, **Write bug report** (or the **Bug reports** page) turns it into a report a developer can act on: the steps to reproduce in plain words, what should have happened and what did ("the heading should read “Order placed”" / "It was “Sign in”"), the failure screenshot, browser console errors and failed requests, and when the test last passed. Edit the title, then copy it as Markdown, download it, or file it in Jira through your Jira integration. In CI, `healwright run` writes a `bugs/<test>.md` for every failed test. See **[docs/BUG_REPORTS.md](docs/BUG_REPORTS.md)**.

![A bug report written from a failed run](docs/screenshots/bug-report.png)

### Team defect style

**Defect style** reads the defects your team already filed in Jira (or a few you paste) and learns how you write them: the title pattern (`[Checkout] Checkout - total ignores discount`), the sections and headings in order, numbered or bulleted steps, the priority and severity you give each kind of problem, the labels and components you always set, and what you attach. Then **Write in our team's style** on a bug report drafts the defect that way, with AI when it is set up or with a template when it is not. You review and edit every field before filing; healwright files it with those fields, attaches the screenshot, and learns from what you changed. Jira alerts use the same style. See **[docs/DEFECT_STYLE.md](docs/DEFECT_STYLE.md)**.

![A defect drafted in the team's style](docs/screenshots/defect-draft.png)

### Test health dashboard

**Dashboard** shows a workspace's studio and CI runs for the last 7, 30 or 90 days: pass rate by day, flaky tests ranked with the evidence behind each score (retry passes, pass/fail flips, mixed results on one commit), the most failing and slowest steps, and a timeline of every self-heal with who accepted it. Time saved counts accepted fixes at 15 minutes each (`HEAL_MINUTES_SAVED`, editable on the tile). Try it with `npm run demo:dashboard`. See **[docs/DASHBOARD.md](docs/DASHBOARD.md)**.

![Test health dashboard](docs/screenshots/demo/dashboard.png)

### Alerts: Slack, Teams, Jira and webhooks

**Alerts** (also email, Google Chat and Discord) sends a workspace's test health to where the team already works: real failures, flaky tests, recovered tests, AI fixes waiting for review and a summary of each CI run go to **Slack** or **Microsoft Teams**. **Jira** gets one issue per test that really fails (flaky failures are told apart using the run history), with comments instead of duplicates while it stays open. A **signed webhook** covers anything else. Owners set it up per workspace; webhook URLs and tokens are encrypted and never shown again. Set `PUBLIC_URL` so messages link back to the dashboard. See **[docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)**.

![Alerts for a workspace, with the Slack delivery log](docs/screenshots/demo/alerts.png)

### AI agent testing: Copilot Studio and other chat agents

The **AI agents** page tests chat agents with conversations instead of clicks. Add an agent (a Copilot Studio agent by its Direct Line secret or token endpoint, an OpenAI-compatible endpoint, or any JSON chat API), then write a golden set: questions, the answer you expect, and checks on what the agent said and did. healwright reads Copilot Studio's traces, so a check can ask whether the **LeaveBalance topic fired**, whether **Topic.LeaveType is "Annual"**, whether the answer **cites the leave policy**, or whether the **SubmitLeaveRequest flow ran and succeeded**. Agents answer differently each time, so each case can run several times with a pass ratio, and a run can be gated on pass rate and p95 reply time. Import golden sets from a spreadsheet (CSV), check saved transcripts offline, and run the same suites in CI with `healwright agent-test suite.json --directline-secret … --junit out.xml`. `npm run demo:agent` starts a stand-in HR agent to try it on. See **[docs/AGENT_TESTING.md](docs/AGENT_TESTING.md)**.

**AI judges and red-team suites.** Checks on meaning, groundedness, safety, bias and hallucination are scored by an AI judge, or by an [AI jury](docs/AI-JURY.md): several models vote, a stronger one settles splits, and unsure verdicts go to a person. **Red-team suite** adds ready-made attack and fairness cases (prompt injection, private data, harmful requests and more).

**Fault server.** `healwright fault-server` is a stand-in MCP server and HTTP API for an agent's tools and Power Automate flows that fails on purpose: tool errors, HTTP 500/429/401, timeouts, junk JSON, the 3rd call failing or two failures then recovery. Agent suites switch faults on per turn and check that the agent admits the failure and that the broken tool was really called. See **[docs/FAULT_SERVER.md](docs/FAULT_SERVER.md)**.

### Release readiness

The **Release readiness** page answers "can we ship?" for product owners, compliance and managers. A release gets a definition of done measured from live results (test pass rate, failing and flaky tests, accessibility, AI agent pass rate and safety scores, monitors) plus things a person confirms with evidence. Named people sign it off by role; approving something not ready needs an explicit, explained risk acceptance; the scorecard is frozen at approval and drift is shown. Every decision goes into a hash-chained audit trail you can verify and export, with a one-file evidence pack per release. See **[docs/READINESS.md](docs/READINESS.md)**.

### Stakeholder digests

Digests write the same evidence for executives, product, compliance and QA, each with what that reader needs (an executive gets one headline and the release verdicts; compliance gets every risk acceptance and waiver in full plus the audit-trail check and AI safety scores). Preview and print them, send them on a schedule to Slack, Teams or email, and share a release scorecard or digest with a read-only link that expires and can be withdrawn. See **[docs/REPORTS.md](docs/REPORTS.md)**.

### Synthetic monitors: one action, many times, from many places

The **Monitors** page runs one action (an HTTP ping, a page load in a fresh browser, or a recorded test) as many times as you say, with as many at once as you say, from one or more **locations at the same moment**: the studio itself, plus small agents you run in other regions, offices or data centres (`healwright agent --server … --token …`; it only connects out). Every attempt's status, load time and finish time comes back live, with min, average, p95 and max per location, a chart of every attempt, and per-step times for recorded tests. Set budgets ("finish p95 under 800 ms", "up to 2% may fail"), a schedule, and where alerts go. Each location shows how many it can run at once, and a run that asks for more runs at that limit and says so. No studio needed for a quick check: `healwright monitor https://example.com/health -n 100 -c 10 --load-p95 300`. See **[docs/MONITORING.md](docs/MONITORING.md)**.

### Script suites: run the tests you already have

The **Script suites** page runs test code your team already has, in any language or framework: Selenium in Java, Python, JavaScript or C#, Cypress, Playwright, WebdriverIO, pytest, Robot Framework, .NET test projects, or any shell script. Paste the link to the repository (or choose a `.zip`): healwright reads the project, works out the install step, test command, result files and browser grid, shows what it found, and runs it when you press **Add and run**. You can also set everything by hand. Run it now, or on one or more schedules ("every weekday at 07:00", any cron, in your time zone). Each destination from 🔔 Alerts (Slack, Teams, **email**, Google Chat, Discord, webhooks) chooses whether it hears about every run, only failures, or only changes. Results go into run history, so the dashboard, flaky ranking and Jira defects work for these tests too. Selenium suites can use the studio's grid with one tick. On a shared studio, runs go in a locked-down Docker container per run (`SCRIPTS=docker`). From CI: `healwright suite run "Checkout" --wait`. From your IDE: `healwright run-scripts` (or `--file <current file>`) runs the tests you have open, as they are on your disk, with the suite's settings and streams the output back into the IDE's terminal; VS Code tasks and JetBrains run configurations are in [examples/ide](examples/ide). See **[docs/SCRIPTS.md](docs/SCRIPTS.md)**.

### Feature switches

Open **Features** in the sidebar to choose which tools a workspace uses. The owner's choices apply to everyone in it, and other workspaces keep their own. Turning a feature off hides it and keeps its data, and tests that already use it still run. See [docs/FEATURES.md](docs/FEATURES.md) for the list and the defaults.

![The Features page](docs/screenshots/features.png)

### Work as a team

By default the studio is for one person and needs no accounts. Start it with `AUTH_MODE=local` (or `sso`, or `proxy` behind an authenticating proxy) and it becomes a shared studio:

- **Workspaces and roles.** Members are **viewers** (read and comment), **editors** (record, edit, run, share) or **owners** (also manage members and alerts). The server enforces roles on every API call, the live WebSocket stream and run screenshots.
- **Comments** on a test or on any step, live for everyone looking at it.
- **Sharing.** Copy or move a test to another workspace.
- **Activity.** Who created, edited, ran, healed, shared or commented on what, plus a tenant-wide audit log for admins.
- **API tokens** for CI, acting with your own roles.

See **[docs/TEAM.md](docs/TEAM.md)** for setup, the role table and the API.

![Members and roles of a workspace](docs/screenshots/demo/team-members.png)

| Comments on a step | Workspace activity |
|---|---|
| ![A viewer's comment on a step and the editor's reply](docs/screenshots/demo/team-comments.png) | ![Workspace activity feed](docs/screenshots/demo/team-activity.png) |

### Single sign-on

`AUTH_MODE=sso` signs people in with **Google**, **Microsoft Entra ID** or any **OpenID Connect** provider (Okta, Auth0, Keycloak, ...). New accounts are created only for verified emails in `SSO_ALLOWED_DOMAINS`, and existing accounts are linked by verified email. `AUTH_MODE=local` with SSO settings offers passwords and SSO side by side. The Chrome extension signs in with the same providers. See **[docs/SSO.md](docs/SSO.md)**.

![Sign-in page with Google and Microsoft](docs/screenshots/sso-signin.png)

### Record in your own Chrome

The **healwright recorder** extension records in your everyday Chrome, on any site and with your sign-ins, and saves the recording to a workspace as a normal test. It shares the studio's recorder, so the steps, selectors and generated code are the same. Passwords are never recorded or sent.

```bash
npm run build:extension   # then chrome://extensions → Developer mode → Load unpacked → dist/extension
```

See **[docs/EXTENSION.md](docs/EXTENSION.md)** for set-up, what it records, and the server side.

| Recording in Chrome | Saved to a workspace |
|---|---|
| ![The extension recording](docs/screenshots/extension-recording.png) | ![The extension after saving](docs/screenshots/extension-saved.png) |

### Windows desktop apps

Test Windows desktop apps with the same steps, reports and self-healing as web tests. healwright drives the app through WinAppDriver or Appium's Windows driver, ranks UI Automation locators (AutomationId, control type + Name, Name, ClassName, XPath), heals broken ones with recorded fallbacks and then AI over the UI Automation tree, and exports a WebdriverIO spec.

```bash
npx healwright desktop record --app C:\Windows\System32\notepad.exe --out notepad.json   # on Windows
npx healwright run notepad.json --windows-driver http://127.0.0.1:4723
```

See **[docs/WINDOWS.md](docs/WINDOWS.md)**. The studio, the CLI and the full test suite also run on Windows, checked in CI on `windows-latest`.

### Mobile web and native apps

Pick a phone in the **Run on** menu (iPhone, Pixel, Galaxy, iPad…) and record: clicks become taps and drags become swipes, with the device's viewport, user agent and touch. Run the same test on another device from *Run settings* or with `healwright run --device "Pixel 7"`. Pick **Android app** or **iOS app** instead to record a native app through Appium: the device screen appears in the studio, and each tap gets ranked locators (accessibility id, resource id, text). Native tests replay with fallback healing and export as a WebdriverIO script. See **[docs/MOBILE.md](docs/MOBILE.md)**.

| Mobile web on an iPhone | Native Android app |
|---|---|
| ![Recording on an emulated iPhone](docs/screenshots/mobile-web-recording.png) | ![Recording an Android app](docs/screenshots/mobile-native-recording.png) |

### healwright grid: run Selenium, WebdriverIO and Appium tests

The studio is also a W3C WebDriver hub. Set your tests' remote URL to `http://<user>:<API token>@<studio>/wd/hub`, and Selenium in Java, Python, JavaScript or C#, WebdriverIO or any Appium client runs there unchanged. Pick the browser and version with the usual capabilities (`browserName: "chrome"`, `browserVersion: "stable"`, `"beta"` or `"158"`). Android and iOS sessions go to your Appium server. Playwright tests in any language connect with `chromium.connect('ws://<studio>/playwright')`, and the grid matches the client's Playwright version. Every session gets a command log, screenshots and a video, and you can set the session's name, build and pass/fail status from the test. Session limits and a queue are applied per server and per person, and sessions stay in their workspace. The **Grid** page shows the connect snippets for each language and every session's video, command log and screenshots. See **[docs/GRID.md](docs/GRID.md)**.

![Grid page: a failed Selenium session with its video and command log](docs/screenshots/grid.png)

## Documentation

| Document | What it covers |
|---|---|
| [docs/DEMO.md](docs/DEMO.md) | A demo walkthrough with ready-made data |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Feature status, architecture, sequence diagram, roadmap, known limitations, AI design |
| [docs/TRIAGE.md](docs/TRIAGE.md) | Failure triage: evidence, categories, root-cause groups |
| [docs/TEST_DOCTOR.md](docs/TEST_DOCTOR.md) | Test doctor checks, fixes, `healwright lint`, API |
| [docs/TEST_DATA.md](docs/TEST_DATA.md) | Generated values, seeds, data-driven runs |
| [docs/API_STEPS.md](docs/API_STEPS.md) | API request steps: checks, cookies, secrets, saved values, generated code |
| [docs/VISUAL.md](docs/VISUAL.md) | Visual snapshot steps, baselines, AI noise check, CI and alerts |
| [docs/CROSS_BROWSER.md](docs/CROSS_BROWSER.md) | Replaying in Firefox and WebKit: studio, CLI, Action, history and alerts |
| [docs/WEBDRIVER.md](docs/WEBDRIVER.md) | Replaying recorded tests over WebDriver: CLI flags, allowed servers, step support |
| [docs/SIMPLE_VIEW.md](docs/SIMPLE_VIEW.md) | The simple view: website check-ups, daily checks, remembered passwords, starting with a double-click |
| [docs/TOUR.md](docs/TOUR.md) | The guided tour: the first time, replaying it, adding a stop for a new feature |
| [docs/PLANNER.md](docs/PLANNER.md) | The QA test planner: documents, knowledge packs, how plans are written, Confluence, API |
| [docs/PLAN_AGENT.md](docs/PLAN_AGENT.md) | The AI writes a test from an approved case: how to use it, what it may not do, limits |
| [docs/CI.md](docs/CI.md) | The `healwright` CLI, every option, reports, GitHub Action, Jenkins, GitLab |
| [docs/ACCESSIBILITY.md](docs/ACCESSIBILITY.md) | WCAG 2.2 AA checks during replays, CI flags, gate, dashboard, AI explanations |
| [docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md) | Environment profiles: base URL, variables, secrets, protected environments, `--env` in CI |
| [docs/SHARED_STEPS.md](docs/SHARED_STEPS.md) | Shared steps, reuse sign-in, always-run clean-up steps |
| [docs/NETWORK.md](docs/NETWORK.md) | Network rules: block, fake answers, errors, delays, must-call checks, `--block` in CI |
| [docs/EXCEPTIONS.md](docs/EXCEPTIONS.md) | Exception handling: error kinds, levels, rules, recovery steps, built-ins, `--exceptions` in CI |
| [docs/LOGS.md](docs/LOGS.md) | Server logs during runs: Splunk, Loki/Grafana, Datadog, Elasticsearch, JSON API connectors, fingerprints, decisions, learning, `--logs` in CI |
| [docs/MCP.md](docs/MCP.md) | Company MCP servers: adding servers, sign-in, tool permissions and pinning, MCP test steps, AI context gathering, `healwright.mcp.json`, operator settings |
| [docs/BUG_REPORTS.md](docs/BUG_REPORTS.md) | Bug reports from failed runs: what is in them, Jira filing, CI bug files |
| [docs/DEFECT_STYLE.md](docs/DEFECT_STYLE.md) | Team defect style: learning from Jira, drafts in the team's style, review and corrections, alerts |
| [docs/DASHBOARD.md](docs/DASHBOARD.md) | Dashboard panels, how flakiness is scored, uploading CI results |
| [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) | Slack, Teams, Jira and webhook alerts, events, filters, security |
| [docs/FEATURES.md](docs/FEATURES.md) | Feature switches: every feature, its default, what turning it off does, `FEATURES_DEFAULT` |
| [docs/TEAM.md](docs/TEAM.md) | Sign-in modes, workspaces, roles, comments, sharing, activity, API tokens |
| [docs/SSO.md](docs/SSO.md) | Google, Microsoft and OIDC set-up, sign-in rules, the extension |
| [docs/EXTENSION.md](docs/EXTENSION.md) | The Chrome extension recorder |
| [docs/WINDOWS.md](docs/WINDOWS.md) | Windows desktop app testing, and running healwright on Windows |
| [docs/MOBILE.md](docs/MOBILE.md) | Mobile web device emulation, native Android/iOS apps with Appium, device clouds |
| [docs/AGENT_TESTING.md](docs/AGENT_TESTING.md) | AI agent testing: agents (Direct Line, OpenAI-compatible, custom), checks, suites, CSV golden sets, transcripts, CI, demo agent |
| [docs/AI-JURY.md](docs/AI-JURY.md) | AI jury for agent tests: several models vote, a chair settles splits, unsure verdicts go to a person; presets; comparison on 100 labelled transcripts (`healwright judge-eval`) |
| [docs/READINESS.md](docs/READINESS.md) | Release readiness: definition of done from live results, sign-offs by role, waivers, hash-chained audit trail, evidence packs |
| [docs/REPORTS.md](docs/REPORTS.md) | Stakeholder digests (executive, product, compliance, QA), scheduled to Slack/Teams/email, printable, read-only share links |
| [docs/FAULT_SERVER.md](docs/FAULT_SERVER.md) | Fault server: MCP tools and HTTP flow endpoints that fail on purpose, control API, faults in agent suites |
| [docs/MONITORING.md](docs/MONITORING.md) | Synthetic monitors: repeat counts and concurrency, locations and agents, budgets, schedules, alerts, CLI and API |
| [docs/SCRIPTS.md](docs/SCRIPTS.md) | Script suites: existing tests in any language, schedules, notifications, Docker sandbox, CLI and API, runs from your IDE |
| [docs/GRID.md](docs/GRID.md) | The WebDriver grid: clients in any language, browser/version capabilities, sign-in, limits, logs, video, relays |
| [docs/TEST_RESULTS.md](docs/TEST_RESULTS.md) | Measured results from the last test run |
| [docs/LOAD_TEST.md](docs/LOAD_TEST.md) | Load test: how to run it, measured throughput and latency, bottlenecks |
| [docs/PARALLEL.md](docs/PARALLEL.md) | Parallel runs: how many at once, what limits it, settings |
| [docs/ROBUSTNESS.md](docs/ROBUSTNESS.md) | Malformed input: what the API fuzzer sends, found and fixed |
| [docs/SECURITY.md](docs/SECURITY.md) | Security reviews: findings, fixes, residual risks, hardening checklist |
| [docs/STORAGE.md](docs/STORAGE.md) | The studio's database: upgrading, going back, speed, encryption |
| [docs/schema.sql](docs/schema.sql) | PostgreSQL schema (target design) |

## How to run (step by step)

No programming knowledge is needed. You type a few commands into a text window called a **terminal**, and then use the studio in your normal web browser. Setup takes about 10 minutes the first time, mostly waiting for downloads.

### Step 1. Install Node.js (one time)

Node.js is the free program that runs healwright.

1. Go to **https://nodejs.org** and click the big green button for the **LTS** version (version 22 or newer).
2. Open the file you downloaded and click **Next / Continue** until it finishes. Keep all the default options.

### Step 2. Download healwright (one time)

1. Sign in to GitHub and open **https://github.com/abhishekbhardwajab/healwright**. The repository is private, so you need to have been given access.
2. Click the green **Code** button, then **Download ZIP**.
3. Unzip it: on Windows right-click the file and choose **Extract All**; on a Mac double-click it.
4. Move the unzipped folder somewhere easy to find, such as your **Documents** folder. It will be called something like `healwright-main`.

### Step 3. Start it with a double-click

Open the folder and double-click **start-windows.cmd** (Windows) or **start-mac.command** (Mac). The first time it downloads what it needs, which can take 5 to 10 minutes; then healwright opens in your web browser. Leave the window that appeared open while you use it. Next time, double-click the same file again.

The files are not signed, so the first time Windows may say it protected your PC (click **More info**, then **Run anyway**), and a Mac may block it (allow it under **System Settings > Privacy & Security**).

If that works, you are done. The steps below do the same by hand, and Step 7 turns on the AI features.

### Step 4. Or: open a terminal inside the healwright folder

**Windows**
1. Open the `healwright-main` folder in File Explorer.
2. Click once in the address bar at the top (where the folder path is shown), type `powershell`, and press **Enter**. A blue or black window opens: that is the terminal.

**Mac**
1. Open **Terminal** (press **Cmd + Space**, type `Terminal`, press **Enter**).
2. Type `cd ` (the letters c and d, then a space), drag the `healwright-main` folder from Finder into the Terminal window, and press **Enter**.

To check you are in the right place, type `npm -v` and press **Enter**. You should see a version number such as `10.9.0`. If you see an error instead, see *Troubleshooting* below.

### Step 5. Set up healwright (one time)

Type this command and press **Enter**:

```
npm run setup
```

This downloads everything healwright needs, including its own copy of the Chromium browser, and prepares the app. It can take 5 to 10 minutes. It is finished when you can type in the terminal again. Some yellow `WARN` lines are normal; only a red `ERR!` means something went wrong.

### Step 6. Start healwright

Type this command and press **Enter**:

```
npm start
```

When you see `healwright studio on http://localhost:3000`, open your web browser (Chrome, Edge, Safari or Firefox) and go to:

**http://localhost:3000**

Leave the terminal window open while you use the studio. Closing it stops healwright.

### Step 7 (optional). Turn on the AI features

AI self-healing, "change this test by asking" and the other AI features need an AI model. Everything else works without one.

The easiest way is inside the studio: open **AI model** in the sidebar, pick your provider (Anthropic, OpenAI, Azure OpenAI, Google Gemini, Amazon Bedrock or your own), enter the model and key, and save. It is remembered, so you do this once. For a model on your own computer or network, such as Ollama, first allow its address with `AI_ALLOWED_HOSTS` or use the terminal settings below.

Or set a key in the terminal each time you start healwright. This example uses Anthropic (Claude); the settings for the others are in [docs/AI-PROVIDERS.md](docs/AI-PROVIDERS.md).

1. Create a key at **https://console.anthropic.com** (an Anthropic account with billing is required; each AI request is a small paid API call).
2. Stop healwright if it is running (click the terminal and press **Ctrl + C**).
3. In the same terminal, set the key and start again. Replace `your-key-here` with your key, keeping the quotes:

   **Windows (PowerShell)**
   ```
   $env:ANTHROPIC_API_KEY="your-key-here"
   npm start
   ```

   **Mac**
   ```
   export ANTHROPIC_API_KEY="your-key-here"
   npm start
   ```

The **AI** tab in the Recorder shows the model name when the key was picked up. A key set this way has to be set again each time you open a new terminal window. Keep the key private: never share it or save it inside the project folder.

### Every time after that

Double-click the start file again. Or repeat Steps 4 and 6: open a terminal in the healwright folder and type `npm start` (plus the Step 7 key line first, if you set the key in the terminal). Then go to http://localhost:3000.

**To stop healwright:** click the terminal window and press **Ctrl + C** (on a Mac too), or just close the window.

### Troubleshooting

| What you see | What to do |
|---|---|
| `npm is not recognized` / `command not found: npm` | Node.js is not installed, or the terminal was opened before installing it. Install Node.js (Step 1), close the terminal, and open a new one. |
| Windows: `running scripts is disabled on this system` | Type `npm.cmd run setup` and `npm.cmd start` instead, or run this once and answer **Y**: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |
| `ENOENT: no such file or directory, open ... package.json` | The terminal is not inside the healwright folder. Redo Step 4. |
| `EADDRINUSE` or "port 3000 is already in use" | healwright (or another program) is already running. Close other terminal windows running it, or start on another port: Windows `$env:PORT="3001"; npm start`, Mac `PORT=3001 npm start`, then open http://localhost:3001 |
| The browser says "This site can't be reached" | healwright is not running. Check the terminal shows `healwright studio on http://localhost:3000` and has not been closed. |
| The page opens but is blank | The setup did not finish. Run `npm run setup` again and watch for red `ERR!` lines. |
| `Executable doesn't exist` or a message about installing browsers | The Chromium download did not finish. Run `npx playwright install chromium`. On a company network, a firewall may block it; ask your IT team. |
| The AI tab says AI is not set up | Choose a provider and key on the **AI model** page, or set the key in the same terminal window before `npm start` (Step 7). |
| Anything else | Copy the red text from the terminal and send it to the project owner. |

## Using the studio

The URL box defaults to the bundled demo site (`/fixtures/login.html`, user `test-user` / password `s3cret!`); any public URL also works. Then:

1. Press **Record**. A Chromium session opens in the live view.
2. Click and type in the live view. Steps appear on the right as you go.
3. Press **Add assertion** and click an element to check visibility, text, value, and so on.
4. Press **Stop**. The test is saved.
5. Open **Code** to see, copy or download the Playwright spec.
6. Press **Run test**. Results show each step's status, duration, screenshot, any healed locator, and logs.

Hover a step to edit, delete, duplicate, reorder, disable, add an assertion on its element, replay that step, or replay from it.

### Live browser window

Tick **Live window** next to **Record** to record in a real Chromium window on your computer instead of the in-studio view. Enter any website URL, press Record, and use the window like a normal browser:

- Clicks, typing, dropdowns (the browser's own), checkboxes, drag and drop, keyboard shortcuts and scrolling are recorded as usual.
- Typing a URL in the window's address bar, the Back, Forward and Reload buttons, and switching tabs are recorded too (a tab switch is recorded when you first click or type in the other tab).
- File uploads: when the page asks for a file, the studio shows the file picker, so the same file can be reused when the test runs.
- **Add assertion** works in the window: press it in the studio, then click the element in the window.
- The studio view mirrors the window. If you close the window, the steps are kept: press **Stop** to save, or enter a URL to open the window again.

To watch a replay, open **Run settings** and tick **Run in a live browser window**. **Pause between steps** slows it down so you can follow along.

Live mode needs a screen: it works when the studio runs on your own Mac, Windows or Linux desktop. On a Linux server without a display, start the studio with `xvfb-run npm start` (the window is then virtual). In Docker the option is greyed out.

### AI self-healing and prompt editing (any model provider)

The AI features work with Anthropic (Claude), OpenAI, Azure OpenAI, Google Gemini, Amazon Bedrock, or a model you host yourself behind an OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, LiteLLM). Start the studio with a provider key (for example `ANTHROPIC_API_KEY`, or `AI_PROVIDER=openai OPENAI_API_KEY=... AI_MODEL=...`), and workspace owners can pick their own provider, model and key on the **AI model** page. See [docs/AI-PROVIDERS.md](docs/AI-PROVIDERS.md). Without a model the AI features are off and the rest of the studio works as before.

![AI model page](docs/screenshots/ai-model.png)

- **Self-healing.** When every recorded locator for a step fails during a run, the studio sends the model a snapshot of the page's interactive elements plus what was recorded about the element (role, name, text, old locators). If it picks an element with at least 70% confidence, the studio builds fresh locators for it, checks they match exactly that one element, and carries on. The Results panel then lists the fix (old vs new locator, confidence, reasoning) with **Accept** / **Reject** / **Accept all**. Accepting rewrites the step's locators and the generated code. Run settings → *AI self-healing* switches between *suggest* (default), *auto* (save safe fixes without review) and *off*. In *auto* mode a fix is saved only if it has at least 85% confidence and raised no warning (instruction-like text on the page, a hidden element, a changed element kind, a different site), and at most 3 per run; anything else waits in the Results panel for review with the reason shown.
- **Prompt editing.** Open the **AI** tab, describe the change ("use a variable for the username, drop the Remember me step, check the heading says Welcome"), and press **Propose change**. The model returns step operations; the studio validates them and shows a code diff. Nothing is saved until you press **Accept change**. If you are recording, the model also sees the elements on the live page.

![Prompt edit with code diff](docs/screenshots/ai-prompt-edit.png)

### Configuration

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | HTTP and WebSocket port |
| `HOST` | `127.0.0.1` | Interface to bind. Loopback by default, so the studio is reachable only from this machine. Set `HOST=0.0.0.0` to expose it on the network — which then **requires** sign-in (`AUTH_MODE=local` or `sso`, or `proxy` with `AUTH_PROXY_SECRET`) or a `STUDIO_TOKEN`. |
| `DATA_DIR` | `./data` | Tests, executions, screenshots, uploads |
| `BACKUPS`, `BACKUP_DIR`, `BACKUP_EVERY_HOURS`, `BACKUP_KEEP` | on, `DATA_DIR/backups`, 24, 14 | Automatic backups of the data folder; `BACKUPS=off` turns them off. See [docs/BACKUPS.md](docs/BACKUPS.md). |
| `STUDIO_TOKEN` | unset | Single-user mode only. If set, the API and WebSocket require `Authorization: Bearer <token>` (UI: `?token=`). Required when `HOST` is not loopback and sign-in is off; the startup URL then includes the token. |
| `AUTH_MODE` | `none` | `none`: single user, no accounts. `local`: team accounts with email and password. `sso`: Google, Microsoft or OIDC single sign-on ([docs/SSO.md](docs/SSO.md)). `proxy`: sign-in through an SSO proxy. See [docs/TEAM.md](docs/TEAM.md). |
| `SETUP_TOKEN` | unset | Lets the first admin account be created from another machine (`AUTH_MODE=local`) |
| `AUTH_PROXY_SECRET`, `AUTH_PROXY_EMAIL_HEADER`, `AUTH_PROXY_NAME_HEADER`, `AUTH_ADMINS` | | `AUTH_MODE=proxy` settings (docs/TEAM.md) |
| `SSO_GOOGLE_*`, `SSO_MICROSOFT_*`, `SSO_OIDC_*`, `SSO_ALLOWED_DOMAINS`, `PUBLIC_URL` | | Single sign-on providers and who may sign in (`AUTH_MODE=sso`, or `local` for passwords plus SSO). See [docs/SSO.md](docs/SSO.md). |
| `ALLOWED_HOSTS` | loopback | Comma-separated extra hostnames accepted in the `Host` header (anti DNS-rebinding). Add your public hostname when exposing the studio. |
| `BROWSER_NETWORK` | `default` | What the recording/replay browser may reach. `default`: any http(s) site except cloud metadata endpoints. `public`: also refuses private, loopback and link-local addresses for every request a page makes. Use `public` for shared studios. |
| `BROWSER_ALLOWED_HOSTS` | unset | With `BROWSER_NETWORK=public`: internal hosts (`host` or `host:port`, comma-separated) you still test, e.g. a staging site |
| `HEADED` | unset | Run every session and run in a visible window (same as always ticking *Live window*) |
| `TEST_*` | | Secret values for replay after a server restart (for example `TEST_PASSWORD`) |
| `AI_PROVIDER` | from credentials | `anthropic`, `openai`, `azure-openai`, `gemini`, `bedrock` or `openai-compatible` (`ollama`, `vllm`). See [docs/AI-PROVIDERS.md](docs/AI-PROVIDERS.md) for every provider's variables. |
| `MCP_ALLOWED_HOSTS` | none | Private MCP server hosts workspaces may connect to. `MCP=off` turns MCP servers off; `MCP_SERVERS_FILE` offers an operator catalog. See [docs/MCP.md](docs/MCP.md). |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AZURE_OPENAI_*`, `GEMINI_API_KEY`, `AI_BASE_URL`, `AI_API_KEY` | unset | Credentials and endpoint for the studio's default model |
| `AI_MODEL` | `claude-opus-5-5` for Anthropic | Model id (Azure: deployment name). Required for every provider except Anthropic. |
| `AI_WORKSPACE_SETTINGS`, `AI_ALLOWED_PROVIDERS`, `AI_ALLOWED_HOSTS` | on, all, none | What workspace owners may choose on the AI model page |
| `AI_ENABLED` | auto | `false` turns AI off even when a key is set |
| `AI_HEAL_MIN_CONFIDENCE` | `0.7` | Minimum model confidence for an AI heal to be used |
| `AI_AUTO_HEAL_MIN_CONFIDENCE` | `0.85` | In *auto* mode, minimum confidence for a heal to be saved without review |
| `AI_AUTO_HEAL_MAX_PER_RUN` | `3` | In *auto* mode, at most this many AI heals are saved per run; the rest wait for review |
| `STORAGE` | `sqlite` | Where data is kept: a SQLite database, or `json` for the `db.json` file of earlier versions. Existing data is moved over. See [docs/STORAGE.md](docs/STORAGE.md) |
| `ENCRYPT_AT_REST` | `true` | `false` stores the database in plain text (not recommended) |
| `DATA_KEY` | unset | Key for encrypting the database (32 bytes as base64/hex, or a passphrase). Unset: a random key is created in `DATA_DIR/.data-key` |
| `DATA_KEY_PREVIOUS` | unset | Comma-separated old keys, so data written before a key change can still be read |
| `HEAL_MINUTES_SAVED` | `15` | Dashboard: minutes of manual work one accepted locator fix saves |
| `MAX_EXECUTIONS` | 2 per CPU core, at least 4 | Studio runs at once. Further runs wait in a queue (`MAX_QUEUED_EXECUTIONS`, default 200, 50 per workspace). See [docs/PARALLEL.md](docs/PARALLEL.md). |
| `MAX_RECORDINGS` | 2 per CPU core, at least 4 | Recordings open at once |
| `STUDIO_RUNS_KEEP` | `5000` | Studio runs kept in full (steps, log, screenshots), newest first; `all` never cleans up. The last run of every test always stays, and results stay in the run history. See [docs/LOAD_TEST.md](docs/LOAD_TEST.md) |
| `RATE_LIMIT` | on | `off` disables API/WebSocket rate limiting. Limits count per signed-in person; callers who are not signed in count per address |
| `PUBLIC_URL` | unset | The studio's public address: SSO redirect URLs and "Open dashboard" links in alerts |
| `SCRIPTS` | `local` on localhost without sign-in, else `off` | Script suites: `docker` (a locked-down container per run, for shared studios), `local` or `off`. More `SCRIPTS_*` settings in docs/SCRIPTS.md. |
| `FEATURES_DEFAULT` | `recommended` | Which features a workspace starts with: `recommended`, or `all` for everything on. Owners change them on the Features page. See [docs/FEATURES.md](docs/FEATURES.md). |
| `WELCOME` | on | `off` does not ask new people whether they want the simple view or the guided tour. See [docs/SIMPLE_VIEW.md](docs/SIMPLE_VIEW.md). |
| `AI_JUDGING` | single | AI agent test judging: `jury` or `jury+escalate` with `AI_JURORS` and `AI_JURY_CHAIR`. See [docs/AI-JURY.md](docs/AI-JURY.md). |
| `AGENT_TESTS` | on | AI agent testing: `off` turns it off. `AGENT_ALLOWED_HOSTS` lets agents on private hosts (or plain http) be tested (default `INTEGRATION_ALLOWED_HOSTS`). |
| `MONITORS` | on | Synthetic monitors: `off` turns them off. `MONITOR_LOCAL=off` (agents only), `MONITOR_MAX_ITERATIONS`, `MONITOR_MAX_CONCURRENCY`, `MONITOR_LOCAL_CONCURRENCY`, `MONITOR_MAX_LOCAL`: see docs/MONITORING.md. |
| `INTEGRATION_ALLOWED_HOSTS` | unset | Hosts (`host` or `host:port`, comma-separated) alerts may reach on a private network, e.g. a self-hosted Jira. Everything else must be public https. See docs/INTEGRATIONS.md. |
| `ALERTS` | on | `off` turns Slack/Teams/Jira/webhook alerts off |
| `WINDOWS_APPS` | unset | Windows desktop apps the studio may launch (paths, exe names, UWP ids; `attach`, `*`). Unset = Windows runs off. See docs/WINDOWS.md. |
| `WINDOWS_DRIVER_URL` | `http://127.0.0.1:4723` | WinAppDriver / Appium URL for Windows desktop tests |
| `APPIUM_URL` | `http://127.0.0.1:4723` | Appium server for native app tests (docs/MOBILE.md) |
| `APPIUM_ALLOWED_URLS` | unset | Other Appium servers or device-cloud hubs tests may use, comma-separated; cloud credentials go here, never in tests |
| `GRID` | on | `off` turns the WebDriver grid (`/wd/hub`) off |
| `GRID_MAX_SESSIONS`, `GRID_MAX_SESSIONS_PER_USER`, `GRID_QUEUE_TIMEOUT`, `GRID_IDLE_TIMEOUT`, `GRID_MAX_DURATION` | 4, =max, 60 s, 300 s, 1800 s | Grid session limits and timeouts (docs/GRID.md) |
| `GRID_PLAYWRIGHT_SERVERS` | unset | More Playwright versions for Playwright connect (`/playwright`), by major.minor (docs/GRID.md) |
| `GRID_BROWSERS`, `GRID_RELAYS`, `GRID_SCREENSHOTS`, `GRID_VIDEO`, `GRID_HEADLESS` | detected | Grid browsers and versions, relays to Appium or other grids, screenshots, video, headless (docs/GRID.md) |
| `PLANNER` | on | `off` turns the QA test planner off |
| `CONFLUENCE_IMPORT` | on | `off` turns Confluence page import off (PDF and text still work) |
| `CONFLUENCE_ALLOWED_HOSTS` | `INTEGRATION_ALLOWED_HOSTS` | Private hosts the planner may read Confluence pages from (a self-hosted Confluence). See docs/PLANNER.md. |
| `EXTENSION_ORIGINS` | bundled extension | Browser-extension origins allowed to call the API (`chrome-extension://<id>`, comma-separated). Replaces the default; empty turns extension access off. See docs/EXTENSION.md. |

### Docker

```bash
docker compose up --build
```

When it has started, open the address it prints, `http://localhost:3000/?token=...`. The token is needed to get in, and a new one is made on every start. To keep the same one, set your own: put `STUDIO_TOKEN=choose-a-long-secret` in a file called `.env` next to `docker-compose.yml`. Tests and results are kept in a Docker volume between starts, and backed up there once a day ([docs/BACKUPS.md](docs/BACKUPS.md)).

The studio is published on your own computer only. To share it, turn on sign-in first ([docs/TEAM.md](docs/TEAM.md)), add the server's name to `ALLOWED_HOSTS`, then change the `ports` line in `docker-compose.yml`. The image is based on `mcr.microsoft.com/playwright:v1.63.0-noble`.

## Security

The studio drives a real browser and stores your tests, so it is built to be safe to run locally:

- **Loopback by default.** It binds `127.0.0.1`, so nothing on your network can reach it. Expose it deliberately with `HOST=0.0.0.0`, which then requires sign-in or a `STUDIO_TOKEN`.
- **Accounts and roles when shared.** With `AUTH_MODE=local`, `sso` or `proxy`, every API call, WebSocket message and screenshot is checked against the caller's workspace role; outsiders cannot even learn that a test exists. Passwords are scrypt-hashed, session cookies are `HttpOnly` and `SameSite=Strict`, and sign-ins are rate limited and audited (docs/TEAM.md).
- **Same-origin only.** The API and WebSocket reject requests from other websites (Origin/Host checks), so a page you happen to be visiting can't drive your studio or watch your recordings. The one exception is the healwright Chrome extension, allowed by its exact id (`EXTENSION_ORIGINS`), which still needs the same token or account as any other client.
- **Safe navigation.** Recorded and replayed steps may only open `http(s)` pages; `file://` and other schemes are blocked, and cloud metadata endpoints (169.254.169.254 and friends) are never opened. For a shared studio, `BROWSER_NETWORK=public` also keeps the browser off the server's own network.
- **Safe code export.** Every value from a test (names, selectors, numbers, page variables, regexes) is escaped or validated before it is written into an exported `.spec.ts`, so an imported or teammate-edited test cannot smuggle code into a file someone later runs.
- **Standard headers.** Responses set a Content-Security-Policy, `X-Frame-Options: DENY`, and `nosniff`.
- **Encrypted at rest.** The database, `data/healwright.db`, is encrypted with AES-256-GCM. On first start the studio creates a random key in `data/.data-key` (owner-only permissions), so nothing changes for you. To keep the key away from the data (backups, synced folders, shared disks), set `DATA_KEY` instead. Data from an earlier version or in plain text is encrypted on the next start ([docs/STORAGE.md](docs/STORAGE.md)).
- **Backed up daily.** The newest 14 backups are kept, as encrypted as the original. `npx healwright backup restore latest` goes back to one. The key is not in them, so keep a copy of it ([docs/BACKUPS.md](docs/BACKUPS.md)).
- **Rate limited.** Each client gets a budget of API calls (300 burst, 10/s), a tighter one for starting recordings, runs and AI calls (20 burst, one every 2 s), and at most 20 WebSocket connections. JSON bodies are capped at 2 MB (15 MB for file uploads) and WebSocket messages at 256 KB. Normal use never hits these.
- **AI heals can't be steered by the page.** Page text sent to the model is escaped and labelled untrusted. Heals are checked without trusting the model: a typing step can only land on a text field, a check step on a checkbox, a select step on a list; and heals from pages with instruction-like text, hidden targets, changed element kinds or a different site are flagged and never saved automatically. Neither are fixes on check steps or fixes found only by position.
- **Secrets stay local.** Password-class values never enter the saved test, the generated code, logs, or the live update stream. By default they live only in memory and are read from `TEST_*` env vars at replay. If you tick **Remember the password** for a check in the simple view, it is stored encrypted, typed only into the site it was recorded on, and can be forgotten at any time ([docs/SIMPLE_VIEW.md](docs/SIMPLE_VIEW.md#remembered-passwords)).

Screenshots and uploads under `data/artifacts` and `data/uploads` are not encrypted; protect that folder with normal file permissions. For a shared deployment, put the studio behind TLS and turn on sign-in (`AUTH_MODE=local`, `sso` or `proxy`).

The encryption key, rate-limit key and store are all pluggable (`KeyProvider` in `src/store/crypto.ts`, `rateLimitKey`/`BucketStore` in `src/server/rateLimit.ts`, the `Store` port), so a hosted multi-tenant deployment can use per-tenant keys from a KMS, per-tenant limits, and a shared limiter store without changing the studio.

## Developer quick start

```bash
npm run setup     # npm install + Chromium for Playwright + build the UI (web/dist)
npm start         # http://localhost:3000
npm run dev       # hot reload: API on :3000, UI on :5173
npm run demo:dashboard     # studio with 30 days of made-up run history on :3100
npm run demo:screenshots   # rebuilds docs/screenshots/demo/*.png from made-up team data
npm run build:extension    # the Chrome extension, in dist/extension
npm run demo:pages         # rebuilds docs/screenshots/pages/*.png
npm run demo:logs          # rebuilds the server log pictures
npm run demo:mcp           # rebuilds the MCP server pictures
npm run demo:agent         # a stand-in HR chat agent to test
npm run fuzz               # sends malformed input to every API route (docs/ROBUSTNESS.md)
npm run parallel-load      # measures parallel runs (docs/PARALLEL.md)
```

## Tests

```bash
npm test          # about 670 tests in 80 files
npx playwright test tests/ci.spec.ts --trace off   # one file
npm run metrics   # writes docs/TEST_RESULTS.md from the last run
npm run load-test # starts a throwaway studio and load-tests it (docs/LOAD_TEST.md)
npm run typecheck
```

| Area | Test files (`tests/*.spec.ts`) |
|---|---|
| Recording, replay, generated code | `scenarios`, `codegen`, `fast`, `live`, `heal-identity`, `export-frameworks` |
| Studio pages in a real browser | `ui`, `ui-*`, `tour`, `simple-view`, `easy-start` |
| Step types and test building | `api-steps`, `visual`, `data`, `flows`, `environments`, `network`, `exceptions`, `lint`, `mcp` |
| AI, with a scripted model | `ai`, `ai-providers`, `planner`, `writer`, `agent-*`, `fault-server` |
| Browsers, devices, desktop, grid | `cross-browser`, `channels`, `mobile-*`, `desktop`, `webdriver-engine`, `grid`, `grid-playwright` |
| CI and running at scale | `ci`, `retries`, `pr-check`, `prove`, `bug-score`, `mcp-server`, `scripts`, `monitor`, `parallel`, `sitecheck` |
| Results and reporting | `triage`, `insights`, `bugs`, `defect-style`, `integrations`, `simple-email`, `logs`, `a11y`, `readiness`, `reports` |
| Accounts, extension, features | `team`, `sso`, `extension`, `extension-sso`, `features` |
| Security and robustness | `security`, `security-*`, `fuzz-api`, `backups` |

Some tests skip themselves when what they need is missing: a display for the live-window tests (use `xvfb-run -a npm test` on a server), Firefox and WebKit for parts of the cross-browser tests, and an AI provider key for `ai-live`, which calls the real model. Windows, Appium, Slack, Jira and similar services are replaced by stand-in servers.

Every scenario records with real browser input, asserts the exact recorded step sequence, replays the model in a fresh context, and asserts that no step needed a fallback locator. The only exception is the self-healing scenario, which breaks the app on purpose. The generated `.spec.ts` files are then run with `npx playwright test`.

## Layout

```
src/model/actions.ts          normalized action model (engine-neutral)
src/recorder/injected.js      in-page recorder: events, roles/names, selector candidates
src/recorder/RecorderSession  context, binding, signals, screencast, input
src/recorder/normalize.ts     raw event -> step and merge rules (shared with the Chrome extension)
src/selectors/locator.ts      SelectorCandidate -> Locator and -> source code
src/codegen/playwright.ts     model -> @playwright/test spec
src/replay/engines.ts         picks the replay engine: Playwright, WebDriver, native mobile or Windows
src/desktop/                  Windows desktop apps: WebDriver client, UIA locators, replay, recorder, WebdriverIO export
src/replay/ReplayEngine.ts    model -> execution with fallback locators and step results
src/replay/identity.ts        is the element a fallback locator found really the recorded one?
src/store/Store.ts            persistence port + JSON adapter (encrypted at rest)
src/store/crypto.ts           AES-256-GCM sealing, KeyProvider port, local key provider
src/backup/                   daily backups of the data folder, and restoring one
src/ai/providers/             one client per AI provider (Anthropic, OpenAI-compatible, Gemini, Bedrock)
src/ai/config.ts              which provider and model, from the environment or the workspace
src/ai/heal.ts                page snapshot, AI element choice, locator rebuild and verification
src/ai/guard.ts               prompt-injection defences: escaping, kind checks, risk flags, auto-apply gate
src/ai/edit.ts                prompt edits: operation validation, apply, diff; heal-proposal apply
src/a11y/                     WCAG 2.2 knowledge base, axe-core scan + keyboard check during replay, suite roll-up, AI advice
src/server/index.ts           REST + WebSocket API
src/server/rateLimit.ts       token-bucket rate limiting (pluggable key and store)
src/server/team.ts            sign-in, people, workspaces, members, comments, activity endpoints
src/team/                     team model, pluggable sign-in providers, role checks (Access)
src/team/sso/                 single sign-on: OIDC connector, Google and Microsoft presets, sign-in policy
src/mcpserver/                MCP server for coding agents: protocol, tools, test drafts
src/cli/                      `healwright` command: main.ts for run, export, upload and more; one file per larger subcommand
src/planner/, src/writer/     QA test planner; the AI that turns approved cases into tests
src/api/, src/visual/         API step checks; visual snapshots and baselines
src/data/, src/flows/         generated test data and rows; shared steps and saved sign-ins
src/envs/, src/network/       environments and secrets; network rules
src/exceptions/, src/triage/  what happens when a step fails; why a test failed and whether to re-run it
src/lint/, src/bugscore/      test doctor; bug-catching score
src/mobile/, src/grid/        mobile emulation and Appium; WebDriver and Playwright grid
src/codegen/export/           exporters for Selenium, WebdriverIO, Cypress and Playwright in other languages
src/codegen/project/          recorded tests as a complete code project (Java, TypeScript, Python; Selenium, Playwright, Appium)
src/scripts/, src/monitor/    script suites and schedules; synthetic monitors and agents
src/sitecheck/                website check-up of the simple view
src/agentqa/, src/faults/     AI agent testing, judges and jury; fault server
src/bugs/, src/defects/       bug reports; team defect style
src/logs/, src/mcp/           server log connectors and decisions; company MCP servers
src/readiness/, src/reports/  release readiness and audit trail; stakeholder digests
src/features/                 feature switches: catalog.ts lists every feature and its default, tour.ts explains each one
src/net/                      which addresses the browser and the server may reach
src/insights/                 run history model, results.json ingestion, dashboard analytics
src/server/insights.ts        dashboard and run-history endpoints
src/server/recordings.ts      endpoints the Chrome extension saves recordings to
src/integrations/             alerts: rules (AlertService), providers (Slack, Teams, Jira, email, Google Chat, Discord, webhook), SSRF-safe HTTP, sealed secrets
src/server/integrations.ts    workspace integration endpoints
extension/                    Chrome extension (MV3): bridge, service worker, popup, settings
scripts/build-extension.ts    builds dist/extension (bundles the shared recorder code)
web/src/dashboard.tsx         dashboard UI (SVG charts, no chart library)
web/src/nav.tsx               sidebar, hash routes (#/tests, #/runs, ...), menus
web/src/index.css             design tokens and shared styles (docs/DESIGN.md: how the studio should look)
web/src/icons.tsx             icons by meaning, the logo
web/src/theme.ts              day, night or automatic theme (night colours are in index.css)
web/src/pages/                Get started, Tests, Runs, Run in CI, planner, scripts, monitors, agents, readiness and grid pages
web/src/simple/               the simple view
web/src/tour.tsx              the guided tour (what it says is in src/features/tour.ts)
scripts/demo-dashboard.ts     studio with made-up history, for demos
scripts/demo-screenshots.ts   README screenshots from made-up team data (docs/screenshots/demo)
scripts/page-screenshots.ts   one screenshot per studio page (docs/screenshots/pages)
src/ci/                       headless runner: test sources, base URL, retries/flaky, JUnit/HTML/JSON reports
action.yml                    GitHub Action wrapping the CLI
examples/                     example tests and CI pipelines (GitHub Actions, Jenkins, GitLab)
web/                          React studio (Vite, Tailwind, Monaco)
fixtures/site/                demo pages used by the tests
start-windows.cmd, start-mac.command   start healwright with a double-click (scripts/easy-start.mjs)
tests/                        the test suite (see Tests above)
```
