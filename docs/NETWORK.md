# Network rules: block, fake, fail, slow down or watch requests

UI tests talk to more than your app: analytics, ads, chat widgets, payment providers, and APIs owned by other teams. Those calls make tests slow and flaky, and some screens (an API error, an empty list, a slow spinner) are hard to reach on a real backend. Network rules let each test decide what its browser's requests do.

| Action | What happens | Typical use |
|---|---|---|
| **Block** | The request never leaves the browser. | Analytics, ads, chat widgets, A/B scripts. |
| **Fake answer** | Answered with your status, content type and body. | An empty list, a specific product, a payment provider in test. |
| **Return an error** | Answered with a 4xx/5xx (500 by default). | "Does the page show a friendly error?" |
| **Slow down** | Sent after a delay (ms). | Spinners, timeouts, and catching fixed sleeps in tests. |
| **Only watch** | Unchanged; counted. | With **Must call**: "checkout must call /api/orders". |

Any rule can be limited to one HTTP method and can be marked **Must call**: the run fails if no request matched it, even when every step passed.

## In the studio

Open **🛰 Network** in the sidebar (under Workspace), pick a test (the open one is preselected), and add rules, or start from a ready-made set:

- **Block analytics, ads and chat widgets** (Google Analytics / Tag Manager, DoubleClick, Meta pixel, Hotjar, Segment, Intercom, FullStory, Mixpanel)
- **An API returns a server error**, **An API returns an empty list**, **Slow API (3 s)**: edit the URL to point at your API.

Save, run the test, and come back: the **Last run** column shows how many requests each rule matched (hover for examples). The run log also says when each rule first matched.

Patterns are Playwright globs (`**/api/orders*`, `https://*.hotjar.com/**`) or a `/regular expression/`. Rules apply to every tab of the run. When two rules match, the later one wins.

## In code and CI

- Rules are part of the test (`network` in the test JSON), so they run the same in the studio and in `healwright run`.
- `healwright run --block "<glob>"` blocks a pattern in every test of the run (repeatable); `--block trackers` adds the ready-made tracker list.
- The exported Playwright spec starts with the same `page.context().route(...)` handlers and ends with `expect(...)` checks for **Must call** rules.

## Limits

50 rules per test, fake bodies up to 100 kB, delays up to 60 s. Rules are checked when a test is saved, imported or loaded by the CLI. Live replays in the recording browser do not apply rules.

## API

`network` on `PUT /api/tests/:id` / `POST /api/tests` (validated), `options.network` on `POST /api/tests/:id/run` (extra rules for one run), `GET /api/network/presets`. Each execution reports `network: [{ ruleId, url, action, hits, examples, expectCalled }]`.
