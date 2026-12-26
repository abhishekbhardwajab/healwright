# Feature switches

Every feature can be turned on or off per workspace, on the **Features** page. The exceptions are recording and replaying, which are always on, and sign-in, which is decided by whoever runs the server. Only a workspace owner can change the switches. Everyone else in the workspace can see them.

![The Features page](screenshots/features.png)

## What "off" means

- The feature's pages, tabs, buttons and run settings disappear, and its API answers `403` with who can turn it on.
- Its data is kept. Turn the feature on again and it is all there.
- Tests that already use it still run. For example, a test recorded on an emulated phone keeps replaying on that phone, but nobody can pick a new phone.
- Schedules that belong to it pause, and nothing is sent or read on its behalf.

Some features need others: turning on AI jury also turns on AI model and AI agent testing. If you later turn off something that is needed, the features that depend on it stop until it is back on.

## The features

"Default" is what a workspace has until its owner chooses.

### Basics

| Feature | Id | Default | What it does | When it is off |
|---|---|---|---|---|
| Record and edit tests | `record` | Always on | Record in a browser, then edit the steps. |  |
| Replay tests and see past runs | `replay` | Always on | Run a test and read each step's result. |  |
| Get started checklist | `start` | On | Tracks how far the workspace is through setup. |  |
| Guided tour | `tour` | On | Shows new people around, one feature at a time. It can be played again from Settings. See [TOUR.md](TOUR.md). | Nobody is offered the tour. |
| Simple view | `simple` | On | A plain screen for people who are not testers. Each person chooses which view they see. See [SIMPLE_VIEW.md](SIMPLE_VIEW.md). | Everybody sees all tools. |
| Remembered passwords | `remember` | On | Keeps a password typed while recording, encrypted, when the person asks for it. | Nothing new is kept, and passwords already kept are not used. |

### Building tests

| Feature | Id | Default | What it does | When it is off |
|---|---|---|---|---|
| Test planner | `planner` | On | Turns requirements and dev notes into a risk-based test plan. |  |
| Test data | `data` | On | Tables from CSV, Excel, XML, JSON or text files, one run per row, and fresh fake values on every run. |  |
| Shared steps | `flows` | On | Steps like Log in, recorded once and used in many tests. |  |
| API steps | `api` | On | Call an HTTP API inside a test and check the answer. |  |
| Visual snapshots | `visual` | On | Compare a page with an approved screenshot. |  |
| Environments | `environments` | On | Run the same tests on dev, staging or production. | Runs keep using the workspace's default environment. |
| Network rules | `network` | Off | Block, fake or slow down requests the page makes. |  |
| Test doctor | `doctor` | On | Finds fragile or risky steps, with one-click fixes. |  |
| Export as code | `export` | On | One test as Selenium, Cypress, WebdriverIO and more, or many tests as a complete Java, TypeScript or Python project. | Playwright code stays available. |
| Chrome extension recorder | `extension` | Off | Record in your own Chrome and save to this workspace. | The extension can no longer save recordings here. |
| Company MCP servers | `mcp` | Off | Call tools on your company's MCP servers in tests, and let the AI read context through them. | Nothing is sent to MCP servers: MCP steps fail with a clear message and the planner cannot use them. |

### Running tests

| Feature | Id | Default | What it does | When it is off |
|---|---|---|---|---|
| Other browsers | `browsers` | On | Replay in Firefox, WebKit, Chrome or Edge. |  |
| Emulated phones | `phones` | Off | Record and replay web pages on phone and tablet screens. |  |
| Android and iOS apps | `native` | Off | Test native apps through Appium. |  |
| Windows desktop apps | `windows` | Off | Test Windows programs through a Windows driver. |  |
| Replay on Selenium servers | `webdriver` | Off | Replay on a Selenium grid or device cloud. |  |
| Retries and quarantine | `retries` | On | Re-run failures a re-run can fix, and set known-flaky tests aside. | Tests already in quarantine stay there. |
| Exception handling | `exceptions` | On | Rules for what happens when a step fails. | Rules already saved still apply. |
| Accessibility checks | `a11y` | Off | Check pages against WCAG while a test runs. |  |
| Run in CI | `ci` | On | Run tests on every push and send the results here. | Result uploads from CI are refused. |
| Script suites | `scripts` | Off | Run the tests you already have, in any language, on demand or on a schedule. | Schedules pause. |
| Grid | `grid` | Off | Point Selenium, Appium or Playwright tests at this studio. | New sessions are refused, unless script suites are on (they use it). |
| Synthetic monitors | `monitors` | Off | Repeat one action from several places and time it. | Schedules pause. |
| Website check-up | `sitecheck` | On | Give an address and get a list of what is broken, without recording anything. |  |

### AI

| Feature | Id | Default | What it does | When it is off |
|---|---|---|---|---|
| AI model | `ai` | On | The AI provider and model this workspace uses. | Nothing from this workspace is sent to an AI model. |
| Self-healing by AI | `heal` | On | When a step cannot find its element, AI finds it and suggests a fix. Needs AI model. | Healing with recorded fallback locators still works. AI no longer reviews screenshot changes. |
| Edit tests in plain English | `aiEdit` | On | Describe a change and review it before it is saved. Needs AI model. |  |
| AI writes planned tests | `writer` | On | Carries out an approved plan case in a browser and saves it as a test for you to review. Needs AI model and Test planner. |  |
| AI agent testing | `agents` | Off | Test chat agents: answers, topics, tools and safety. |  |
| AI jury | `jury` | Off | Several models judge an agent's answers instead of one. Needs AI model and AI agent testing. | One model judges. |

### Results and reporting

| Feature | Id | Default | What it does | When it is off |
|---|---|---|---|---|
| Failure triage | `triage` | On | Says why a test likely failed and who should look. |  |
| Dashboard | `dashboard` | On | Pass rates, flaky tests and self-heal history. |  |
| Bug reports | `bugs` | On | A ready-to-file report for every failed run. |  |
| Team defect style | `defects` | Off | Learns how your team writes bugs in Jira and drafts new ones the same way. Needs Bug reports and Alerts. |  |
| Alerts | `alerts` | On | Failures and reports sent to Slack, Teams, Jira or email. | Nothing is sent. |
| Server logs | `logs` | Off | Errors from Splunk, Grafana and others next to the step they happened in. | Runs stop reading your logging tools. |
| Release readiness | `readiness` | Off | A definition of done, sign-offs and an audit trail per release. |  |
| Stakeholder digests | `digests` | Off | Reports for executives, product, compliance and QA, on a schedule or as a link. Needs Release readiness. | Schedules pause and shared links stop opening. |

### Team

| Feature | Id | Default | What it does | When it is off |
|---|---|---|---|---|
| Accounts, workspaces and roles | `accounts` | Set by the server | People sign in, and each has a role. |  |
| Single sign-on | `sso` | Set by the server | Sign in with Google, Microsoft or your own provider. Needs Accounts, workspaces and roles. |  |

## Defaults and upgrades

- `FEATURES_DEFAULT=recommended` (the default) uses the table above. `FEATURES_DEFAULT=all` starts every workspace with everything on.
- On the first start after upgrading, each existing workspace keeps the off-by-default features it already has data for. A workspace with monitors keeps Synthetic monitors, for example.
- To change a default for everyone, edit its `default` in `src/features/catalog.ts`. The server, the Features page and the navigation all read that file.
- A server-wide setting such as `GRID=off` or `MONITORS=off` always wins: the switch then shows that the feature is off on this server.
- Code that embeds `startServer()` gets everything on unless it passes `featureDefaults: 'recommended'`.

## API

```bash
# Read: any member of the workspace
curl "$STUDIO/api/workspaces/default/features" -H "Authorization: Bearer $TOKEN"

# Change: owners only. Features you leave out stay as they are.
curl -X PUT "$STUDIO/api/workspaces/default/features" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"features":{"monitors":true,"planner":false}}'

# Back to the defaults
curl -X PUT "$STUDIO/api/workspaces/default/features" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"reset":true}'
```

Changes appear in the workspace's activity feed.

## Adding a feature

Add an entry to `src/features/catalog.ts`, check it with `features.on(workspaceId, id)` or `features.require(workspaceId, id)` on the server (whole API paths are listed in `src/server/features.ts`), and use `useFeatures()` in the web app. If it is off by default, add a line to `src/features/usage.ts` so that workspaces already using it keep it.
