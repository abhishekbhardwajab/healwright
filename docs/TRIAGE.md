# Failure triage: why did it fail?

The first question after a red run is always the same: is it the app, the test, the data or the environment? healwright answers it for every failed or flaky test, in the studio, in CI reports, on the dashboard and in alerts.

![Root causes at the top of a CI report](screenshots/triage-report.png)

## What it looks at

While each step runs, the replay engine keeps a small, masked record of what the page and the network did:

| Evidence | Kept |
|---|---|
| HTTP responses with status 400 or more | page loads, `fetch` and XHR only (no images or fonts) |
| Failed requests | `net::ERR_*` errors; aborted sub-resources during navigation are ignored |
| Uncaught JavaScript errors | message only |
| `console.error` messages | first line; "Failed to load resource" is left to the HTTP record |

URLs are cut to origin and path (query strings often hold tokens), secrets are masked, and each step keeps at most 10 items. Triage reads the failing step and the two steps before it, because the click that sends a failing request is often a step earlier than the check that notices it.

## Categories

The rules run strongest evidence first: an unreachable host or a server error explains a missing element, never the other way round.

| Category | Typical evidence | Usually for | Next step |
|---|---|---|---|
| **Environment problem** | `net::ERR_CONNECTION_REFUSED`, DNS, TLS, a 502/503/504 page, 401/403, a missing secret | DevOps / QA | Check the environment, base URL, secrets; not a product or test failure |
| **Product bug** | 500 on a request, an uncaught JavaScript error, a 404 on an API | Developers | Report it with the request and the screenshot |
| **Test data clash** | 409 or 422, "already exists", "duplicate" on the page | QA | Use generated, unique data or reset it before the run |
| **Behaviour changed** | An assertion failed with no server errors ("expected Total: 10, got Total: 12") | QA | Update the expected value if intended; otherwise report a bug |
| **Test needs updating** | No locator found the element and the app showed no errors | QA | Re-pick the element or accept an AI fix |
| **Too slow** | A wait or the whole test timed out | QA | Wait for an element or URL instead of a fixed time; check the slowest steps |
| **Flaky** | Failed, then passed on a retry | QA | Explained with the first failure's category |

Each verdict has a confidence (high, medium, low), the reasons behind it and a signature. Failures with the same signature share a root cause: request paths are normalised (`/api/orders/123` and `/api/orders/456` are the same), so "12 tests failed" becomes "1 cause: Server error 500 on POST /api/orders (12 tests)".

## Where it shows

- **Studio**: a card under the failed step in the Results panel.
- **CLI**: a `why:` and `next:` line under each failed test, and a "Why tests failed" list of root causes at the end.
- **Reports**: a "Why tests failed" section at the top of `index.html`, the category in JUnit `<failure message>` and properties, the GitHub job summary and annotations, and `triage` on each test and on the run in `results.json`.
- **Dashboard**: a "Why tests fail" panel with runs by category and the top root causes across the period.
- **Alerts**: Slack and Teams lines end with `why: …`, Jira issues get a "Likely cause" row.

## Limits

- The rules read HTTP status codes and error text, not response bodies, so a 200 response with an error message inside is not seen (except "already exists"-style text in a failed assertion).
- A verdict is a strong hint, not proof: always look at the screenshot before filing a bug.
- An uploaded `results.json` keeps only a known category and bounded text; anything else is dropped.
