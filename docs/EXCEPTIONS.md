# Exception handling: what happens when a step fails

Before this feature, a failed step had one answer: retry it `stepRetries` times (once by default), then fail the test. Every failure got the same treatment, whether a cookie banner covered a button (worth closing and retrying), the session expired (sign in again, then retry), an optional element was missing (carry on), or the browser crashed (retrying is pointless).

Now each failure is **classified** and handed to a **chain of handler levels**. Each level can hold rules you write; the first rule that matches decides what happens.

![Exceptions page, workspace rules](screenshots/exceptions-workspace.png)

## The levels

Tried in this order, most specific first:

| Level | Where the rules live | Applies to |
|---|---|---|
| **Step** | `onError` on the step | That step only |
| **Group** | `onError` on a shared-steps (`useFlow`) step, and the shared steps' own `exceptions` | Every step inside the group. Rules with `appliesTo: "flow"` retry the whole group as one |
| **Test** | `exceptions` on the test | Every step of the test |
| **Run** | `options.exceptions` on `POST /api/tests/:id/run` | One run |
| **Workspace** | Exceptions page, `PUT /api/workspaces/:id/exceptions`, or `healwright run --exceptions file.json` | Every test in the workspace (or the CI run) |
| **Built-in** | healwright's own handlers (below), switched on or off per workspace | Everything |
| **Default** | `stepRetries` (1 by default) | Anything no rule handled: the old behaviour |

Above all of these, a test that still failed can be run again as a whole (`--retries`, or *Re-run failed test* in the studio): see [RETRIES.md](RETRIES.md).

If no rule at a level matches, the error goes up to the next level. A rule with action **pass-up** runs its recovery steps and screenshot and then lets the next level decide on purpose ("note it, take a screenshot, let the workspace decide").

## Error kinds

| Kind | Typical error |
|---|---|
| `element-not-found` | No recorded locator matched, after fallbacks and AI healing |
| `element-blocked` | `<div class="modal">` intercepts pointer events (popup, cookie banner, overlay) |
| `element-detached` | Element is not attached to the DOM, stale element |
| `element-not-ready` | Element is not visible, enabled, editable or stable |
| `timeout` | Timeout exceeded |
| `navigation` | Opening, reloading or leaving a page failed |
| `network` | `net::ERR_CONNECTION_REFUSED`, DNS, TLS, reset |
| `server-error` | The app answered 5xx while the step ran (API steps and page requests) |
| `assertion`, `api-check`, `visual` | A check, API check or visual snapshot failed |
| `dialog` | An alert, confirm or prompt nobody recorded opened during the step (or the one before) |
| `tab-closed`, `crash` | The tab, page, browser or app session went away |
| `config` | Missing secret, upload file or setting: a retry cannot help |
| `unknown` | Anything else |

An error can have several kinds (a page load that timed out is `timeout` and `navigation`). A rule matches when **any** of its kinds is present.

## A rule

```json
{
  "name": "Signed out: sign in again",
  "match": { "kinds": ["element-not-found", "element-not-ready"], "url": "/login", "target": "orders", "message": "/session|sign in/i", "stepTypes": ["click"] },
  "action": "retry",
  "retries": 1,
  "delayMs": 0,
  "whenExhausted": "fail",
  "recovery": [{ "do": "runFlow", "flowId": "flow-login" }],
  "screenshot": true
}
```

- **match**: every condition given must hold; an empty match catches everything. `message` and `url` are case-insensitive substrings or a `/regex/flags` (patterns that could freeze the server, like `(a+)+`, are refused). `target` matches the element's name, role, text and recorded selectors.
- **action**: `retry` (up to `retries` more attempts, at most 5, waiting `delayMs` doubled each time), `continue` (the step stays failed and is marked *continued*, but the test does not fail on it), `fail` (fail at once, no default retry), or `pass-up`.
- **whenExhausted** (retry rules): `fail` (default), `continue`, or `pass-up` to let the next level try something else (for example: the step rule retries twice, then the test rule reloads the page and tries once more).
- **recovery**: steps run before the retry (or before continuing): `dismissOverlays`, `click` (a Playwright selector, clicked only when present), `pressKey`, `reload`, `goBack`, `navigate`, `waitForLoad`, `wait`, `runFlow` (shared steps, e.g. Log in). A recovery step that fails is noted, and the rest still run. Recovery steps do not get exception handling of their own (no loops).
- **appliesTo**: `step` (default) or `flow`: on a shared-steps group, handle the failure of the **whole group** (run all its steps again).

Retries are counted per rule and per step. A run handles at most `maxHandledPerRun` errors (25 by default, workspace setting); after that every error fails, so a broken page cannot loop for ever.

## Built-in handlers

| Handler | Default | What it does |
|---|---|---|
| Crashed browser or app: fail at once | on | `crash`, `tab-closed` are not retried |
| Setup problem: fail at once | on | `config` errors are not retried |
| Popup or banner in the way | on | `element-blocked`: press Escape, click the close / "no thanks" / reject button of a dialog, fixed layer or modal/popup/banner container ("Accept" and "OK" only inside a cookie or consent banner, never in the app's own dialogs; never a button in the page's normal flow), retry up to 2 times |
| Unexpected dialog | on | Unrecorded alerts are dismissed (or accepted, workspace setting) and logged; a step that failed because of one is retried once |
| Stale element | on | `element-detached`: retry twice after 250 ms |
| Network blip on page load | on | `network`/`navigation` on navigate, reload, back, forward and API steps: retry after 1 s, then 2 s |
| Slow page | on | `element-not-found`, `element-not-ready`, `timeout`: wait for network idle, retry once |
| Failed checks: do not retry | off | `assertion`, `api-check`, `visual` fail at once (checks already wait their whole timeout) |
| Server error: fail at once | off | `server-error` is reported as is instead of retried |

A built-in that retries never retries fewer times than your step retries setting would (with `stepRetries: 3`, a stale element is retried 3 times), and "Slow page", which stands in for the default retry, is off when step retries are 0. Waiting for network idle stops after 5 s, for pages that poll or keep a socket open.

Android, iOS, Windows desktop and WebDriver-engine (Selenium grid) runs use the same chain (on the WebDriver engine a whole group is not re-run); of the recovery steps only `wait` (and `pressKey` on Windows) apply there, and web-only built-ins are left out.

## In the studio

Open **⚡ Exceptions** (sidebar, under Workspace):

- **Workspace rules**: add rules or start from a template (optional element, close a popup, signed out → sign in again, network back-off, stuck page → reload, server error → fail fast); switch built-ins on and off; choose how unexpected dialogs are answered and the per-run limit; **Download for CI** saves `healwright.exceptions.json`.
- **Test and step rules**: pick a test, then "the whole test" or one step. On a shared-steps step the rules are group rules; on a shared-steps test they travel with the flow into every test that uses it. **Last run** shows which errors were handled, by which level and rule, and what recovery did.
- **Try an error**: paste an error from a run and see how it is classified, every level and rule in order (matching ones highlighted), and the rule that decides. It uses the unsaved rules on the page, so you can check a rule before saving it. Nothing runs.

The recorder's step list shows **on error: N rules** on steps that have rules, and run results show **⚡ handled N** or **⚡ continued** (hover for the details).

![Exceptions page, test rules and last run](screenshots/exceptions-test.png)

## In CI

```bash
healwright run tests/ --exceptions healwright.exceptions.json   # default: ./healwright.exceptions.json when present
healwright run tests/ --no-builtin-handlers                     # only your rules and the default retry
```

The file is a workspace policy (`{ "rules": [...], "builtins": {...}, "unexpectedDialogs": "dismiss", "maxHandledPerRun": 25 }`) or just a list of rules. `HEALWRIGHT_EXCEPTIONS` names the file too. With the GitHub Action, commit `healwright.exceptions.json` at the folder the action runs in, or pass `args: --exceptions path/to/file.json`. Test and step rules are part of the test JSON, so exported tests carry them. `results.json` keeps every step's `exceptions` and `continued`, and run history records them.

## API

- `GET /api/exceptions/catalog`: kinds, levels, recovery steps, built-ins, limits.
- `GET` / `PUT /api/workspaces/:id/exceptions` (viewer / editor): the workspace policy. Shared steps used by `runFlow` must be in the same workspace.
- `POST /api/workspaces/:id/exceptions/explain` `{ error, stepType?, target?, url?, testId?, stepIndex?, policy? }`: the classification and decision, without running anything.
- `exceptions` on `POST /api/tests` and `PUT /api/tests/:id`; `onError` on any step (validated, 400 naming the step and rule); `options.exceptions` and `options.builtinHandlers: false` on `POST /api/tests/:id/run`.
- Every `StepResult` has `exceptions: [{ attempt, kinds, error, level, source, ruleId, ruleName, action, outcome, recovery, screenshot }]` and `continued`; executions have `exceptionsHandled`.

## Not (yet) covered

- Exported framework code (Playwright, Selenium, Cypress…) does not include the rules; the exported test JSON does.
- `dismissOverlays` looks at the main page, not inside iframes.
- Retries of a whole test (`--retries`) are a separate, outer level; a test that passes only after a rule retried a step is **not** reported as flaky (the step result shows what was handled).
